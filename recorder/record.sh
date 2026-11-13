#!/usr/bin/env bash
# Gravador contínuo das câmeras (substitui um DVR).
#
# Copia o vídeo original de cada câmera, sem recodificar, em arquivos MP4 de
# RECORD_SEGMENT_SECONDS (alinhados ao relógio: 18:00, 18:15...). O MP4 é
# fragmentado: se o gravador cair no meio de um arquivo, o que já foi gravado
# continua tocando. Câmera que cai é reconectada sozinha.
#
# Limpeza: apaga arquivos com mais de RECORD_KEEP_HOURS e, se o disco ficar com
# menos de RECORD_MIN_FREE_GB livres, apaga os mais antigos primeiro.
#
# Câmeras: RECORD_CAMERAS_FILE, uma por linha "id<TAB>url_rtsp". Esse arquivo
# tem usuário/senha das câmeras e fica fora do Git (ver docs/GRAVACAO.md).
set -u

CONFIG=${RECORD_CAMERAS_FILE:-/recorder-config/cameras.tsv}
OUT=${RECORD_DIR:-/recordings}
SEGMENT=${RECORD_SEGMENT_SECONDS:-900}
KEEP_HOURS=${RECORD_KEEP_HOURS:-24}
MIN_FREE_GB=${RECORD_MIN_FREE_GB:-20}
CLEANUP_EVERY=${RECORD_CLEANUP_SECONDS:-600}

log() { echo "$(date '+%F %T') $*"; }
hide_password() { sed -u -E 's#//[^@/ ]*@#//***@#g'; }

record() {
  local cam=$1 url=$2
  trap - TERM INT  # só o processo principal avisa a parada; aqui o ffmpeg só é encerrado
  mkdir -p "$OUT/$cam"
  while true; do
    log "[$cam] gravando"
    ffmpeg -hide_banner -loglevel error -nostdin \
      -rtsp_transport tcp -timeout 15000000 -i "$url" \
      -map 0:v:0 -c copy \
      -f segment -segment_time "$SEGMENT" -segment_atclocktime 1 -reset_timestamps 1 -strftime 1 \
      -segment_format mp4 -segment_format_options movflags=+frag_keyframe+empty_moov+default_base_moof \
      "$OUT/$cam/%Y-%m-%d_%H-%M-%S.mp4" 2>&1 | hide_password | sed -u "s#^#[$cam] #"
    log "[$cam] conexão encerrada; nova tentativa em 5 s"
    sleep 5
  done
}

free_gb() { df -P "$OUT" | awk 'NR==2 {print int($4 / 1048576)}'; }

cleanup() {
  find "$OUT" -type f -name '*.mp4' -mmin +$((KEEP_HOURS * 60)) -print -delete \
    | sed -u "s#^#$(date '+%F %T') apagado (mais de ${KEEP_HOURS} h): #"
  while [ "$(free_gb)" -lt "$MIN_FREE_GB" ]; do
    oldest=$(find "$OUT" -type f -name '*.mp4' -printf '%T@ %p\n' | sort -n | head -1 | cut -d' ' -f2-)
    [ -n "$oldest" ] || break
    rm -f -- "$oldest"
    log "disco com menos de ${MIN_FREE_GB} GB livres: apagado $oldest"
  done
}

if [ ! -r "$CONFIG" ]; then
  log "arquivo de câmeras não encontrado: $CONFIG"
  exit 1
fi

trap 'log "parando"; kill 0; exit 0' TERM INT

count=0
while IFS=$'\t' read -r cam url; do
  case "$cam" in ''|'#'*) continue ;; esac
  [ -n "${url:-}" ] || { log "[$cam] sem URL; ignorada"; continue; }
  record "$cam" "$url" &
  count=$((count + 1))
done < "$CONFIG"
log "$count câmeras gravando em $OUT (arquivos de ${SEGMENT} s, guardados por ${KEEP_HOURS} h, mínimo de ${MIN_FREE_GB} GB livres)"

while true; do
  cleanup
  sleep "$CLEANUP_EVERY" &
  wait $!
done
