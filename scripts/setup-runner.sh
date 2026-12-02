#!/usr/bin/env bash
# Instala o runner self-hosted do GitHub Actions no servidor de produção.
# O runner só faz conexões de saída (HTTPS) para o GitHub; o servidor não precisa
# expor SSH nem outra porta à internet.
#
# Uso (no servidor, como o usuário que executará os deploys):
#   RUNNER_TOKEN=<token de registro> bash scripts/setup-runner.sh
# O token vem de: gh api -X POST repos/fernandohali/UEFlux-IA/actions/runners/registration-token --jq .token
# (expira em 1 hora). Depois, para iniciar no boot, rode como root o comando que
# o script imprimir no final (sudo ./svc.sh install ...).
set -Eeuo pipefail

repo="${RUNNER_REPO:-fernandohali/UEFlux-IA}"
dir="${RUNNER_DIR:-$HOME/actions-runner}"
labels="${RUNNER_LABELS:-vizora-prod}"
version="${RUNNER_VERSION:-2.329.0}"
token="${RUNNER_TOKEN:?Defina RUNNER_TOKEN com o token de registro (não é gravado em disco)}"

mkdir -p "$dir"
cd "$dir"
if [[ ! -x ./config.sh ]]; then
  archive="actions-runner-linux-x64-${version}.tar.gz"
  curl -sSfL -o "$archive" "https://github.com/actions/runner/releases/download/v${version}/${archive}"
  tar -xzf "$archive"
  rm -f "$archive"
fi

./config.sh --unattended --replace \
  --url "https://github.com/${repo}" --token "$token" \
  --name "vizora-prod-$(hostname -s)" --labels "$labels" --work _work

echo
echo "Runner configurado em $dir. Para iniciar no boot (requer root):"
echo "  cd $dir && sudo ./svc.sh install $USER && sudo ./svc.sh start"
