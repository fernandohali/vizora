#!/usr/bin/env bash
# Falha se houver vulnerabilidade alta/crítica em dependências de produção que não
# esteja justificada em scripts/ci/audit-allowlist.txt (um GHSA por linha, com o motivo).
# Uso: audit.sh <pasta-do-pacote>
set -Eeuo pipefail

dir="${1:?Uso: audit.sh <pasta-do-pacote>}"
allowlist="$(dirname "$0")/audit-allowlist.txt"

report="$(cd "$dir" && npm audit --omit=dev --json || true)"

found="$(jq -r '
  [.vulnerabilities[]? | select(.severity == "high" or .severity == "critical")
   | .via[]? | select(type == "object") | select(.severity == "high" or .severity == "critical")
   | (.url | split("/") | last)] | unique[]' <<<"$report")"

allowed="$(grep -Eo '^GHSA-[a-z0-9-]+' "$allowlist" 2>/dev/null || true)"

blocking=""
for id in $found; do
  if ! grep -qx "$id" <<<"$allowed"; then
    blocking+="$id "
  else
    echo "Aceita (justificada em audit-allowlist.txt): $id"
  fi
done

if [[ -n "$blocking" ]]; then
  echo "::error::Vulnerabilidades altas/críticas sem justificativa em $dir: $blocking" >&2
  (cd "$dir" && npm audit --omit=dev || true)
  exit 1
fi
echo "Sem vulnerabilidades altas/críticas pendentes em $dir."
