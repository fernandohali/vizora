# DevOps: CI/CD do VIZORA

Cada push na branch `devops` roda o CI completo e, se ele passar, atualiza o servidor sozinho, com backup, health checks e rollback automático.

## Arquitetura

```mermaid
flowchart LR
  dev[Desenvolvedor] -->|PR| main[(main)]
  main -->|CI no PR e no push| ci[CI: GitHub-hosted]
  main -->|promoção: push fast-forward| devops[(devops)]
  devops --> wf[deploy.yml]
  wf --> ci2[CI reutilizado]
  ci2 -->|aprovado| job[Job deploy]
  job -->|fila de jobs via HTTPS de saída| runner[Runner self-hosted no servidor]
  runner --> script[scripts/deploy-remote.sh]
  script --> docker[Docker Compose: backend, frontend, IA, PostgreSQL, MediaMTX, recorder, túnel]
```

O servidor fica numa rede privada. O runner instalado nele busca jobs no GitHub por conexões de saída, então não há SSH nem porta aberta para a internet, e não existe chave SSH de produção no GitHub.

## Branches

| Branch | Função |
| --- | --- |
| `main` | Fonte oficial do código. Só recebe mudanças por pull request com o CI aprovado. |
| `devops` | Branch de implantação. Só recebe fast-forward vindo da `main`. Um push aqui atualiza a produção. |
| `feature/*`, `fix/*`, `hotfix/*` | Trabalho em andamento; sempre voltam à `main` por pull request. |

Ambas as branches principais estão protegidas: sem force push, sem exclusão e com o check `CI aprovado` obrigatório.

### Promover uma versão para produção

```bash
git fetch origin
git switch devops
git merge --ff-only origin/main
git push origin devops
```

Como o commit já passou no CI na `main`, a promoção é um avanço sem divergência. Se `devops` tiver commits que não estão na `main`, o `--ff-only` recusa; resolva na `main` primeiro. Para uma correção emergencial, abra `hotfix/*` a partir da `main`, passe pelo PR e promova do mesmo jeito.

## CI (`.github/workflows/ci.yml`)

Roda em pull requests para a `main`, em pushes na `main` e antes de cada deploy. Usa só runners do GitHub e nenhum secret de produção. O job `CI aprovado` só passa se todos passarem.

| Job | O que verifica |
| --- | --- |
| Lint | Ruff (sintaxe e nomes indefinidos), ShellCheck nos scripts, `docker compose config` do Compose base e do modelo de produção |
| Credenciais | Gitleaks nos commits novos do evento; bloqueia `.env`, chaves e o override de produção versionados |
| Backend | `tsc`, `prisma validate`, schema aplicado em banco vazio, compatibilidade do schema (sem DROP), 48 testes com PostgreSQL real, build, `npm audit` (alta/crítica) |
| Frontend | `tsc` + build do Vite, `npm audit` (alta/crítica) |
| IA | Testes (`pytest`, PyTorch em CPU), importação do `main.py`, relatório do `pip-audit`; modelos de rosto baixados e conferidos por SHA-256 |
| Imagens | Build das três imagens, tag = hash do commit (sem publicar) |

Limites conhecidos: o projeto não tinha ESLint, então o "lint" cobre erros reais de Python, shell e Compose, e a tipagem do TypeScript. O `pip-audit` só avisa, porque o `requirements.txt` não fixa versões. O CI não tem GPU, então a inferência em CUDA só é validada no servidor, pelos health checks.

### Migrations

O projeto usa `prisma db push`, sem pasta de migrations. O CI aplica o schema em banco vazio e compara o schema novo com o da base (`scripts/ci/check-schema-compat.sh`). Acréscimos de tabelas e colunas passam. `DROP` e mudança de tipo de coluna falham, porque o código anterior deixaria de funcionar e o rollback perderia dados. Para uma remoção planejada, faça backup, migre à mão e inclua `[schema-destrutivo-aprovado]` na mensagem de um commit do PR.

## CD (`.github/workflows/deploy.yml` + `scripts/deploy-remote.sh`)

Após o CI, o runner do servidor executa `scripts/deploy-remote.sh <pasta> devops`:

1. Trava para um deploy por vez e confere recursos: disco (mínimo 15 GB livres), memória, Docker, `docker compose config`, GPU, árvore Git limpa.
2. Registra o commit atual e quantas câmeras estão processando (linha de base).
3. Backup em `~/vizora-deploy-backups/<data>/`: dump do PostgreSQL, `.env`, override do Compose e JSONs de linhas/áreas. Mantém os 10 mais recentes.
4. Compara o commit atual com o novo e escolhe os serviços: `backend/` → backend, `frontend/` → frontend, `ai-service/` → ia, `recorder/`, `mediamtx/`. Mudança só em docs ou CI não reinicia nada. O servidor e o PostgreSQL nunca reiniciam por causa de um deploy comum.
5. Marca as imagens atuais como `rollback-<commit>`, faz o build só do que mudou e marca as novas com o hash do commit.
6. Sobe só os serviços afetados (`up -d --no-deps`). O backend aplica o schema (`prisma db push`, que recusa mudança destrutiva).
7. Health checks (`scripts/healthcheck.sh`) até 240 s: containers, PostgreSQL, backend, consulta do backend ao banco, IA, frontend, MediaMTX, câmeras processando (não menos que antes), uso da GPU e ausência de erros críticos nos logs.
8. Grava a auditoria e comenta o resultado no commit.

A atualização de drivers NVIDIA, CUDA, kernel e do Docker não faz parte do deploy. O volume do PostgreSQL, as gravações, os modelos (`ai-service/models`), as configurações de câmeras e o `.env` ficam fora do Git e nunca são tocados.

### Rollback automático

Falha em build, subida dos containers ou health check (incluindo API fora do ar, PostgreSQL sem resposta, IA que não inicia ou erro crítico no log) aciona o rollback: o código volta ao commit anterior, as imagens `rollback-<commit>` voltam a ser `latest`, só os serviços afetados são recriados e os health checks rodam de novo. O resultado entra na auditoria (`rolled_back: true`) e o job termina em falha.

**Banco de dados:** o rollback não restaura o dump, porque isso apagaria os registros feitos depois do backup. A estratégia é a compatibilidade: o CI só aceita schemas aditivos, e o código anterior ignora tabelas e colunas novas. O dump serve só para desastres, com decisão humana:

```bash
docker compose exec -T postgres pg_restore -U postgres -d ueflux_db --clean --if-exists < ~/vizora-deploy-backups/<data>/ueflux_db.dump
```

### Rollback manual

```bash
cd ~/CPDS/UEFlux-IA
git checkout --detach <commit-anterior>
for s in backend frontend ai-service; do docker tag ueflux-ia-$s:rollback-<commit-anterior> ueflux-ia-$s:latest; done
docker compose up -d --no-build
```

O commit anterior de cada deploy aparece em `deploy-log.jsonl` e na mensagem final do script.

## Runner self-hosted

1. No servidor, como o usuário que fará os deploys, gere o token e instale:

   ```bash
   RUNNER_TOKEN=$(gh api -X POST repos/fernandohali/UEFlux-IA/actions/runners/registration-token --jq .token) bash scripts/setup-runner.sh
   ```

2. Para iniciar no boot, rode como root o comando que o script imprime (`sudo ./svc.sh install <usuário> && sudo ./svc.sh start`).
3. O runner usa o rótulo `vizora-prod`. Confira em **Settings > Actions > Runners**.

O usuário do runner precisa executar `docker compose` e escrever no clone do projeto. Como o grupo `docker` equivale a acesso root à máquina, o ideal é um usuário exclusivo (por exemplo `vizora-deploy`) sem sudo, dono do clone ou membro de um grupo com acesso a ele e ao `.env`. Esse isolamento depende de um administrador criar o usuário.

### Por que o repositório público exige cuidado

Um runner self-hosted executa o código do workflow no servidor. Por isso: o deploy só roda em `push` na `devops` (nunca em `pull_request`), o job usa o environment `production`, restrito à branch `devops`, e as execuções de forks de colaboradores externos exigem aprovação manual. Não dê permissão de escrita a quem não deva poder publicar em produção.

## Secrets e configuração

Nenhum secret de produção fica no GitHub: o runner roda no próprio servidor e lê o `.env` local, que nunca é versionado. O GitHub só guarda:

| Item | Tipo | Uso |
| --- | --- | --- |
| `UEFLUX_DEPLOY_PATH` | Variable (opcional) | Pasta do clone no servidor (padrão `/home/sipesquisa/CPDS/UEFlux-IA`) |

Os segredos da aplicação (câmeras, painel, chave biométrica, token da IA) ficam só no `.env` do servidor, modelo em `.env.example`. A configuração de produção do Compose fica no `docker-compose.override.yml` do servidor (modelo em `docker-compose.override.example.yml`), separada da de desenvolvimento.

## Monitoramento e auditoria

- **Log de auditoria no servidor:** `~/vizora-deploy-backups/deploy-log.jsonl`, uma linha por deploy com data, commit anterior e novo, autor do commit, quem disparou, serviços atualizados, resultado dos testes, resultado, etapa e motivo da falha, se houve rollback e duração.
- **No GitHub:** resumo da execução, registro de deployment do environment `production` e comentário no commit com o resultado. O GitHub avisa por e-mail sobre falhas, conforme as notificações da conta.

```bash
tail -n 5 ~/vizora-deploy-backups/deploy-log.jsonl | jq .
```

## Troubleshooting

| Sintoma | Causa provável | O que fazer |
| --- | --- | --- |
| Job de deploy fica "Queued" | Runner offline | `systemctl status actions.runner.*` no servidor; veja **Settings > Actions > Runners** |
| "Outro deploy está em andamento" | Deploy anterior ainda rodando | Aguarde; confira `ps aux | grep deploy-remote` |
| "há alterações locais em arquivos rastreados" | Alguém editou arquivo no servidor | Salve a alteração num commit pelo fluxo normal ou descarte-a de forma consciente (`git diff` antes) |
| "origin/devops não contém a versão implantada" | `devops` foi reescrita ou divergiu | Reponha a `devops` a partir da `main` com fast-forward |
| CI falha em "Compatibilidade do schema" | PR remove ou altera tipo de coluna | Torne a mudança aditiva ou siga o procedimento de aprovação acima |
| Health check falhou e houve rollback | Veja `failure` no log de auditoria e `docker compose logs <serviço>` | Corrija na `main` e promova de novo |
| Câmeras não voltam a processar | Câmera IP fora da rede (independe do deploy) | Compare com a linha de base registrada no log do deploy |
