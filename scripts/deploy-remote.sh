#!/usr/bin/env bash
# Atualiza o servidor para a origin/main com backup e instruções de rollback.
# Uso: deploy-remote.sh /caminho/absoluto/UEFlux-IA
set -Eeuo pipefail

deploy_path="${1:?Uso: deploy-remote.sh /caminho/absoluto/UEFlux-IA}"

if [[ ! -d "$deploy_path/.git" ]]; then
  echo "Repositório Git não encontrado em: $deploy_path" >&2
  exit 1
fi

if [[ ! -f "$deploy_path/docker-compose.yml" ]]; then
  echo "docker-compose.yml não encontrado em: $deploy_path" >&2
  exit 1
fi

# Rodar dentro do diretório faz o Compose carregar o docker-compose.override.yml
# e o .env do servidor (inclusive COMPOSE_PROFILES), como numa execução manual.
cd "$deploy_path"

previous_commit="$(git rev-parse HEAD)"
stamp="$(date +%Y%m%d-%H%M%S)"
backup_dir="${UEFLUX_BACKUP_DIR:-$HOME/vizora-deploy-backups}/$stamp"
mkdir -p "$backup_dir"
chmod 700 "$backup_dir"

# Backup do banco antes de qualquer mudança (prisma db push roda ao subir o backend).
if docker compose ps --status running --services 2>/dev/null | grep -qx postgres; then
  docker compose exec -T postgres pg_dump -U postgres -Fc ueflux_db > "$backup_dir/ueflux_db.dump"
fi
echo "$previous_commit" > "$backup_dir/previous_commit.txt"
for image in ueflux-ia-backend ueflux-ia-frontend ueflux-ia-ai-service; do
  if docker image inspect "$image:latest" >/dev/null 2>&1; then
    docker tag "$image:latest" "$image:rollback-${previous_commit:0:7}"
  fi
done

git fetch --prune origin main
git switch main
git merge --ff-only origin/main

docker compose up -d --build
docker compose ps

printf 'Commit anterior: %s\n' "${previous_commit:0:7}"
printf 'Commit implantado: %s\n' "$(git rev-parse --short HEAD)"
printf 'Backup: %s\n' "$backup_dir"
printf 'Rollback: git -C %s switch --detach %s && docker compose up -d --build\n' "$deploy_path" "${previous_commit:0:7}"
