# Atualizacao automatica do servidor

O workflow `.github/workflows/deploy-main.yml` atualiza o servidor quando um commit chega a `main`. O job conecta por SSH, avanca o checkout com fast-forward e executa `docker compose up -d --build`. Tambem pode ser iniciado manualmente pela aba **Actions** no GitHub.

## Preparacao inicial do servidor

1. Instale Git, Docker com o plugin Docker Compose e SSH. O usuario de deploy precisa executar `docker compose` sem prompt interativo.
2. Clone este repositorio no diretorio definitivo do servidor, troque para a branch `main` e crie o `.env` de producao nesse diretorio. Mantenha `.env` e dados persistentes fora do Git.
3. Crie uma chave SSH dedicada para o deploy e cadastre a chave publica em `~/.ssh/authorized_keys` do usuario do servidor.
4. Confirme que esse usuario consegue executar `git fetch origin main` no clone. Se o repositorio for privado, configure uma chave de leitura do GitHub nesse usuario.

## Configuracao no GitHub

No repositorio, abra **Settings > Secrets and variables > Actions**.

Cadastre estes **secrets**:

- `UEFLUX_DEPLOY_SSH_KEY`: chave privada SSH dedicada.
- `UEFLUX_DEPLOY_KNOWN_HOSTS`: linha de chave de host verificada. `ssh-keyscan -H -p PORT HOST` pode coletar a chave; confira a impressao digital por um canal confiavel antes de salvar.

Cadastre estas **variables**:

- `UEFLUX_DEPLOY_HOST`: IP ou nome DNS do servidor.
- `UEFLUX_DEPLOY_USER`: usuario SSH de deploy.
- `UEFLUX_DEPLOY_PATH`: caminho absoluto do clone do repositorio no servidor.
- `UEFLUX_DEPLOY_PORT`: porta SSH; opcional, padrao `22`.

## Comportamento

O deploy usa `git merge --ff-only`, portanto commits locais ou alteracoes em arquivos rastreados no servidor fazem o job falhar sem sobrescreve-los. O arquivo `.env` ignorado pelo Git e os volumes nomeados do Docker permanecem no servidor. A remocao do bind mount de `backend/dist` no Compose garante que o container backend use o codigo compilado na imagem reconstruida.

O script `scripts/deploy-remote.sh` roda o Compose dentro do diretorio do projeto. Assim o `docker-compose.override.yml` de producao (rede do host, GPU, tunel e gravacao) e o `.env` sao carregados como numa execucao manual. Use `docker-compose.override.example.yml` como modelo e defina `COMPOSE_PROFILES=remote` no `.env` para manter o tunel Cloudflare.

Antes de atualizar, o script grava um dump do banco e o commit anterior em `~/vizora-deploy-backups/<data>/` e marca as imagens atuais como `rollback-<commit>`.

Consulte a execucao do job em **Actions** no GitHub; a etapa final informa o commit implantado, o backup e o comando de rollback.

O servidor de producao fica numa rede interna. O job do GitHub so consegue conectar se o SSH estiver acessivel de fora (por exemplo, por um tunel). Enquanto isso nao estiver configurado, rode o script manualmente no servidor.

## Atualizacao manual e rollback

No servidor:

```bash
bash scripts/deploy-remote.sh "$PWD"
```

Para voltar ao commit anterior:

```bash
git switch --detach <commit-anterior>
docker compose up -d --build
```

As tabelas novas criadas pelo `prisma db push` sao apenas acrescimos e nao atrapalham o codigo anterior. Para remove-las, use o SQL de reversao da funcionalidade (por exemplo, `backend/prisma/rollback_face_validation.sql`). Para voltar o banco inteiro, restaure o dump com `pg_restore --clean`.
