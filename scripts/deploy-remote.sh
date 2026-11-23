#!/usr/bin/env bash
set -Eeuo pipefail

deploy_path="${1:?Usage: deploy-remote.sh /absolute/path/to/UEFlux-IA}"

if [[ ! -d "$deploy_path/.git" ]]; then
  echo "No Git repository found at: $deploy_path" >&2
  exit 1
fi

if [[ ! -f "$deploy_path/docker-compose.yml" ]]; then
  echo "docker-compose.yml not found at: $deploy_path" >&2
  exit 1
fi

git -C "$deploy_path" fetch --prune origin main
git -C "$deploy_path" switch main
git -C "$deploy_path" merge --ff-only origin/main

docker compose \
  --project-directory "$deploy_path" \
  --file "$deploy_path/docker-compose.yml" \
  up -d --build

docker compose \
  --project-directory "$deploy_path" \
  --file "$deploy_path/docker-compose.yml" \
  ps

printf 'Deployed commit: '
git -C "$deploy_path" rev-parse --short HEAD
