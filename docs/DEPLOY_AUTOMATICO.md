# Atualização do servidor

O deploy automático por SSH a partir de runners do GitHub foi substituído por um runner self-hosted dentro da rede privada, acionado por push na branch `devops`. A documentação completa (arquitetura, branches, CI, CD, rollback, secrets e troubleshooting) está em [DEVOPS.md](DEVOPS.md).

## Atualização manual

Se o runner estiver indisponível, rode no servidor, dentro do clone:

```bash
bash scripts/deploy-remote.sh "$PWD" devops
```

O script faz o mesmo que o pipeline: confere recursos, faz backup, atualiza só os serviços alterados, roda os health checks e volta à versão anterior se algum falhar.

## Preparação do servidor

1. Instale Git, Docker com o plugin Compose e `jq`.
2. Clone o repositório, crie o `.env` de produção (modelo em `.env.example`) e o `docker-compose.override.yml` (modelo em `docker-compose.override.example.yml`). Defina `COMPOSE_PROFILES=remote` no `.env` para manter o túnel Cloudflare.
3. Instale o runner com `scripts/setup-runner.sh`, conforme o DEVOPS.md.
