#!/usr/bin/env bash
# Health checks do VIZORA pós-deploy. Tenta até o tempo limite e sai com 0 só se
# todas as verificações passarem na mesma rodada.
# Uso: healthcheck.sh [tempo_limite_s=180] [cameras_processando_minimo=0]
#      healthcheck.sh --count   (imprime quantas câmeras estão processando)
# Roda dentro do diretório do projeto (usa `docker compose` do projeto).
set -uo pipefail

timeout_s="${1:-180}"
min_processing="${2:-0}"
backend_url="${UEFLUX_HEALTH_BACKEND:-http://127.0.0.1:4000}"
ai_url="${UEFLUX_HEALTH_AI:-http://127.0.0.1:8000}"
front_url="${UEFLUX_HEALTH_FRONTEND:-http://127.0.0.1:3000}"
mtx_url="${UEFLUX_HEALTH_MEDIAMTX:-http://127.0.0.1:8888}"

failures=()

# Quantas câmeras do portal estão processando quadros agora.
count_processing() {
  local n=0 cam
  for cam in $(curl -s -m 5 "$ai_url/health" 2>/dev/null | jq -r '.portal_cameras[]?' 2>/dev/null); do
    if curl -s -m 5 "$ai_url/portal/$cam/status" 2>/dev/null | jq -e '.status == "processing"' >/dev/null 2>&1; then
      n=$((n + 1))
    fi
  done
  echo "$n"
}

if [[ "${1:-}" == "--count" ]]; then
  count_processing
  exit 0
fi

fail() { failures+=("$1"); }

http_code() { curl -s -o /dev/null -m 5 -w '%{http_code}' "$1" 2>/dev/null || echo 000; }

check_round() {
  failures=()

  # 1. Containers esperados em execução (sem reinício em loop).
  local svc state
  while read -r svc state; do
    [[ "$state" == "running" ]] || fail "container $svc está '$state'"
  done < <(docker compose ps --format '{{.Service}} {{.State}}' 2>/dev/null)
  if docker compose ps --format '{{.Service}} {{.Status}}' 2>/dev/null | grep -qi 'restarting'; then
    fail "container reiniciando em loop"
  fi

  # 2. PostgreSQL aceita conexões.
  docker compose exec -T postgres pg_isready -U postgres -d ueflux_db >/dev/null 2>&1 || fail "postgres sem resposta"

  # 3. Backend responde e consegue consultar o banco (relatórios usam o PostgreSQL).
  [[ "$(http_code "$backend_url/health")" == "200" ]] || fail "backend /health"
  [[ "$(http_code "$backend_url/api/reports/summary?from=$(date +%F)&to=$(date +%F)")" == "200" ]] || fail "backend -> postgres (/api/reports/summary)"

  # 4. Serviço de IA no ar.
  if ! curl -s -m 5 "$ai_url/health" | grep -q '"online"'; then fail "ai-service /health"; fi

  # 5. Frontend servindo (200 ou 303 para a tela de login).
  case "$(http_code "$front_url/")" in 200|301|302|303) ;; *) fail "frontend" ;; esac

  # 6. MediaMTX respondendo (qualquer resposta HTTP).
  [[ "$(http_code "$mtx_url/")" != "000" ]] || fail "mediamtx"

  # 7. Câmeras processando na GPU (comparado ao que já processava antes do deploy).
  local processing
  processing="$(count_processing)"
  if [[ "$min_processing" -gt 0 && "$processing" -lt "$min_processing" ]]; then
    fail "câmeras processando: $processing (esperado >= $min_processing)"
  fi
  if [[ "$min_processing" -gt 0 ]] && command -v nvidia-smi >/dev/null 2>&1; then
    [[ "$(nvidia-smi --query-compute-apps=pid --format=csv,noheader 2>/dev/null | wc -l)" -ge 1 ]] || fail "nenhum processo usando a GPU"
  fi
  HEALTH_PROCESSING="$processing"

  # 8. Erros críticos recentes nos logs.
  if docker compose logs --since 2m backend 2>&1 | grep -Eq "P1001|P1000|Can't reach database|unhandledRejection|Uncaught Exception"; then
    fail "erro crítico no backend"
  fi
  if docker compose logs --since 2m ai-service 2>&1 | grep -q "Traceback (most recent call last)"; then
    fail "exceção no ai-service"
  fi

  [[ ${#failures[@]} -eq 0 ]]
}

HEALTH_PROCESSING=0
deadline=$(( $(date +%s) + timeout_s ))
while true; do
  if check_round; then
    echo "HEALTH_OK cameras_processando=$HEALTH_PROCESSING"
    exit 0
  fi
  if [[ $(date +%s) -ge $deadline ]]; then
    printf 'HEALTH_FAIL: %s\n' "${failures[@]}" >&2
    exit 1
  fi
  sleep 10
done
