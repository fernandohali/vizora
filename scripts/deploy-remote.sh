#!/usr/bin/env bash
# Atualiza o servidor para origin/<branch> (padrão: devops) com backup, build
# somente dos serviços alterados, health checks e rollback automático.
#
# Uso: deploy-remote.sh /caminho/absoluto/UEFlux-IA [branch=devops]
#
# Variáveis opcionais:
#   UEFLUX_BACKUP_DIR            destino de backups e do log de auditoria
#   UEFLUX_KEEP_BACKUPS          quantos backups manter (padrão 10)
#   UEFLUX_HEALTH_TIMEOUT        segundos de espera pelos health checks (padrão 240)
#   UEFLUX_SIMULATE_HEALTH_FAIL  1 = força falha no health check (teste do rollback)
#   DEPLOY_ACTOR / DEPLOY_RUN_URL  informados pelo GitHub Actions (auditoria)
#
# Política de banco: o schema só recebe acréscimos (verificado no CI) e o
# `prisma db push` do backend recusa mudanças destrutivas. O rollback restaura
# código e imagens, NUNCA o dump do banco, para não apagar dados recentes.
set -Eeuo pipefail

deploy_path="${1:?Uso: deploy-remote.sh /caminho/absoluto/UEFlux-IA [branch]}"
branch="${2:-devops}"
backup_root="${UEFLUX_BACKUP_DIR:-$HOME/vizora-deploy-backups}"
keep_backups="${UEFLUX_KEEP_BACKUPS:-10}"
health_timeout="${UEFLUX_HEALTH_TIMEOUT:-240}"

[[ -d "$deploy_path/.git" ]] || { echo "Repositório Git não encontrado em: $deploy_path" >&2; exit 1; }
[[ -f "$deploy_path/docker-compose.yml" ]] || { echo "docker-compose.yml não encontrado em: $deploy_path" >&2; exit 1; }

# Rodar dentro do diretório carrega o override de produção e o .env do servidor.
cd "$deploy_path"

mkdir -p "$backup_root"
chmod 700 "$backup_root"
audit_log="$backup_root/deploy-log.jsonl"

# Um deploy por vez.
exec 9>"$backup_root/.deploy.lock"
flock -n 9 || { echo "Outro deploy está em andamento." >&2; exit 1; }

project="$(basename "$PWD" | tr '[:upper:]' '[:lower:]')"
started_at="$(date +%s)"
stamp="$(date +%Y%m%d-%H%M%S)"
backup_dir="$backup_root/$stamp"
mkdir -p "$backup_dir"
chmod 700 "$backup_dir"

previous_commit="$(git rev-parse HEAD)"
new_commit=""
services=()
want_all="false"
baseline_processing=0
result="falha"
rolled_back="false"
failure=""
stage="preparação"
tests_result="${UEFLUX_CI_RESULT:-aprovado pelo CI (job anterior)}"

log() { printf '[deploy %s] %s\n' "$(date +%H:%M:%S)" "$*"; }

write_audit() {
  local elapsed=$(( $(date +%s) - started_at ))
  jq -nc \
    --arg at "$(date -Is)" --arg branch "$branch" \
    --arg previous "$previous_commit" --arg commit "${new_commit:-$previous_commit}" \
    --arg author "$(git log -1 --format='%an' "${new_commit:-HEAD}" 2>/dev/null || true)" \
    --arg actor "${DEPLOY_ACTOR:-manual:$USER}" --arg run "${DEPLOY_RUN_URL:-}" \
    --arg services "${services[*]:-}" --arg tests "$tests_result" \
    --arg result "$result" --arg failure "$failure" --arg stage "$stage" \
    --argjson rolled_back "$rolled_back" --argjson seconds "$elapsed" \
    '{at:$at,branch:$branch,previous:$previous,commit:$commit,author:$author,actor:$actor,run:$run,
      services:$services,tests:$tests,result:$result,stage:$stage,failure:$failure,
      rolled_back:$rolled_back,seconds:$seconds}' >> "$audit_log"
}

compose_up_services() {
  # Sem rebuild e sem recriar dependências: só os serviços informados.
  docker compose up -d --no-deps --no-build --force-recreate "$@"
}

rollback() {
  log "ROLLBACK para ${previous_commit:0:7} (código e imagens; o banco não é restaurado)"
  rolled_back="true"
  git checkout --quiet --detach "$previous_commit"
  local svc
  for svc in "${services[@]}"; do
    case "$svc" in
      backend|frontend|ai-service)
        if docker image inspect "$project-$svc:rollback-${previous_commit:0:7}" >/dev/null 2>&1; then
          docker tag "$project-$svc:rollback-${previous_commit:0:7}" "$project-$svc:latest"
        fi ;;
    esac
  done
  if [[ "$want_all" == "true" ]]; then
    docker compose up -d --no-build || true
  elif [[ ${#services[@]} -gt 0 ]]; then
    compose_up_services "${services[@]}" || true
  fi
  if bash scripts/healthcheck.sh 120 "$baseline_processing"; then
    log "Rollback concluído: versão anterior saudável."
  else
    log "ATENÇÃO: versão anterior também não passou nos health checks. Intervenção manual necessária."
    failure="$failure; rollback não recuperou o serviço"
  fi
}

on_error() {
  local code=$?
  trap - ERR
  [[ -n "$failure" ]] || failure="erro na etapa '$stage' (código $code)"
  log "FALHA: $failure"
  if [[ "$stage" == "build" || "$stage" == "atualização" || "$stage" == "health checks" ]]; then
    rollback
  fi
  write_audit
  exit 1
}
trap on_error ERR

# ---- 1. Pré-requisitos e recursos -------------------------------------------
stage="verificação de recursos"
log "Verificando recursos do servidor"
docker info >/dev/null
docker compose config -q
free_gb="$(df -BG --output=avail "$PWD" | tail -1 | tr -dc '0-9')"
[[ "$free_gb" -ge 15 ]] || { failure="pouco espaço em disco (${free_gb} GB livres)"; false; }
avail_mb="$(awk '/MemAvailable/ {print int($2/1024)}' /proc/meminfo)"
[[ "$avail_mb" -ge 1500 ]] || { failure="pouca memória disponível (${avail_mb} MB)"; false; }
if command -v nvidia-smi >/dev/null 2>&1; then
  nvidia-smi --query-gpu=name,driver_version --format=csv,noheader
fi
if [[ -n "$(git status --porcelain --untracked-files=no)" ]]; then
  failure="há alterações locais em arquivos rastreados no servidor"; false
fi

# ---- 2. Versão atual e linha de base ---------------------------------------
stage="registro da versão atual"
log "Versão atual: ${previous_commit:0:7}"
echo "$previous_commit" > "$backup_dir/previous_commit.txt"
baseline_processing="$(bash scripts/healthcheck.sh --count || echo 0)"
log "Câmeras processando antes do deploy: $baseline_processing"

# ---- 3. Backup --------------------------------------------------------------
stage="backup"
log "Backup em $backup_dir"
if docker compose ps --status running --services 2>/dev/null | grep -qx postgres; then
  docker compose exec -T postgres pg_dump -U postgres -Fc ueflux_db > "$backup_dir/ueflux_db.dump"
fi
[[ -f .env ]] && install -m 600 .env "$backup_dir/env.backup"
[[ -f docker-compose.override.yml ]] && install -m 600 docker-compose.override.yml "$backup_dir/docker-compose.override.yml"
if compgen -G "data/snapshots/*.json" >/dev/null; then
  mkdir -p "$backup_dir/snapshots-config"
  cp -p data/snapshots/*.json "$backup_dir/snapshots-config/"
fi
# Mantém apenas os backups mais recentes.
find "$backup_root" -mindepth 1 -maxdepth 1 -type d -name '[0-9]*-[0-9]*' | sort | head -n "-$keep_backups" | xargs -r rm -rf

# ---- 4. Nova versão e serviços afetados -------------------------------------
stage="atualização do código"
git fetch --prune origin "$branch"
new_commit="$(git rev-parse "origin/$branch")"
if ! git merge-base --is-ancestor "$previous_commit" "$new_commit"; then
  failure="origin/$branch não contém a versão implantada (divergência); deploy recusado"; false
fi
if [[ "$new_commit" == "$previous_commit" ]]; then
  log "Servidor já está em ${new_commit:0:7}; nada a fazer."
  result="sem alterações"
  write_audit
  exit 0
fi

mapfile -t changed < <(git diff --name-only "$previous_commit" "$new_commit")
declare -A want=()
for f in "${changed[@]}"; do
  case "$f" in
    backend/*) want[backend]=1 ;;
    frontend/*) want[frontend]=1 ;;
    ai-service/*) want[ai-service]=1 ;;
    recorder/*) want[recorder]=1 ;;
    mediamtx/*) want[mediamtx]=1 ;;
    docker-compose.yml|docker-compose.override.yml) want_all="true" ;;
  esac
done
for svc in backend ai-service frontend recorder mediamtx; do
  [[ -n "${want[$svc]:-}" ]] && services+=("$svc")
done
log "Arquivos alterados: ${#changed[@]}; serviços a atualizar: ${services[*]:-nenhum}; compose alterado: $want_all"

# Tag de rollback das imagens que serão reconstruídas.
for svc in backend frontend ai-service; do
  if [[ -n "${want[$svc]:-}" ]] && docker image inspect "$project-$svc:latest" >/dev/null 2>&1; then
    docker tag "$project-$svc:latest" "$project-$svc:rollback-${previous_commit:0:7}"
  fi
done

git checkout --quiet -B "$branch" "origin/$branch"

# ---- 5. Build e atualização --------------------------------------------------
stage="build"
build_list=()
for svc in backend ai-service frontend; do
  [[ -n "${want[$svc]:-}" ]] && build_list+=("$svc")
done
if [[ ${#build_list[@]} -gt 0 ]]; then
  log "Build: ${build_list[*]}"
  docker compose build "${build_list[@]}"
  for svc in "${build_list[@]}"; do
    docker tag "$project-$svc:latest" "$project-$svc:${new_commit:0:7}"
  done
fi

stage="atualização"
if [[ "$want_all" == "true" ]]; then
  log "docker-compose alterado: aplicando com 'up -d' (o Compose recria só o que mudou)"
  docker compose up -d
elif [[ ${#services[@]} -gt 0 ]]; then
  log "Atualizando: ${services[*]}"
  docker compose up -d --no-deps --no-build "${services[@]}"
else
  log "Nenhum serviço afetado (somente documentação/CI)."
fi
docker compose ps

# ---- 6. Health checks -------------------------------------------------------
stage="health checks"
if [[ ${#services[@]} -gt 0 || "$want_all" == "true" ]]; then
  if [[ "${UEFLUX_SIMULATE_HEALTH_FAIL:-0}" == "1" ]]; then
    log "SIMULAÇÃO: forçando falha de health check para testar o rollback"
    failure="falha simulada de health check"
    false
  fi
  bash scripts/healthcheck.sh "$health_timeout" "$baseline_processing" || { failure="health checks falharam"; false; }
fi

# ---- 7. Registro ------------------------------------------------------------
stage="registro"
result="sucesso"
write_audit
trap - ERR
log "Concluído: ${previous_commit:0:7} -> ${new_commit:0:7} em $(( $(date +%s) - started_at ))s"
printf 'Commit anterior: %s\nCommit implantado: %s\nBackup: %s\nRollback manual: git -C %s checkout --detach %s && docker compose up -d --no-build\n' \
  "${previous_commit:0:7}" "${new_commit:0:7}" "$backup_dir" "$deploy_path" "${previous_commit:0:7}"
