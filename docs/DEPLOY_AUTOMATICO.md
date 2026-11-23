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

Consulte a execucao do job em **Actions** no GitHub; a etapa final informa o commit implantado e o estado dos servicos Compose.
