#!/usr/bin/env bash
# Bloqueia alterações de schema que apagam dados (DROP TABLE / DROP COLUMN).
# Compara o schema Prisma da revisão BASE com o atual. Alterações apenas aditivas
# passam; o código anterior continua funcionando com elas (base do rollback).
# Para uma remoção planejada, inclua [schema-destrutivo-aprovado] numa mensagem
# de commit do intervalo e faça backup/migração manual antes do deploy.
# Uso: check-schema-compat.sh <revisão-base>
set -Eeuo pipefail

base="${1:-}"
schema="backend/prisma/schema.prisma"

if [[ -z "$base" || "$base" =~ ^0+$ ]] || ! git cat-file -e "$base^{commit}" 2>/dev/null; then
  echo "Sem revisão base válida; nada a comparar."
  exit 0
fi
if ! git cat-file -e "$base:$schema" 2>/dev/null; then
  echo "Schema não existia na base; nada a comparar."
  exit 0
fi

old="$(mktemp --suffix=.prisma)"
trap 'rm -f "$old"' EXIT
git show "$base:$schema" > "$old"

cd backend
sql="$(npx --no-install prisma migrate diff --from-schema-datamodel "$old" --to-schema-datamodel prisma/schema.prisma --script)"
cd ..

echo "$sql"
if grep -Eiq '^\s*(DROP TABLE|DROP COLUMN|ALTER TABLE .* DROP COLUMN|ALTER COLUMN .* TYPE)' <<<"$sql"; then
  if git log --format=%B "$base..HEAD" | grep -q '\[schema-destrutivo-aprovado\]'; then
    echo "::warning::Alteração destrutiva de schema aprovada por marcador de commit."
    exit 0
  fi
  echo "::error::O schema remove ou altera tipo de colunas/tabelas. Use alterações aditivas ou aprove explicitamente." >&2
  exit 1
fi
echo "Schema compatível (apenas acréscimos)."
