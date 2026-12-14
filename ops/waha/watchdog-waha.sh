#!/usr/bin/env bash
# Monitora a sessao WAHA periodicamente. Se ficar travada em FAILED/STARTING/STOPPED ou inacessivel
# por 2 checagens consecutivas (ex.: WhatsApp aposentou wa.version no meio da semana),
# recria o container (com cooldown de 60 min) para renovar wa.version via auto-web.
# NUNCA reinicia se a sessao estiver em SCAN_QR_CODE e sempre reforca presenca offline.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
COMPOSE_FILE="$SCRIPT_DIR/docker-compose.yml"
ENV_FILE="$SCRIPT_DIR/waha.env"
LOCK_FILE="/tmp/beautyflow-waha-ops.lock"
STATE_FILE="/tmp/beautyflow-waha-watchdog.state"
WAHA_URL="${WAHA_URL:-http://127.0.0.1:3001}"
COOLDOWN_S="${WAHA_WATCHDOG_COOLDOWN_S:-3600}"
MAX_CONSECUTIVE_FAILS="${WAHA_WATCHDOG_FAILS:-2}"

log() {
  echo "[$(date '+%Y-%m-%d %H:%M:%S')] [WATCHDOG] $*"
}

ler_env() {
  local chave="$1"
  grep -E "^${chave}=" "$ENV_FILE" 2>/dev/null | head -n1 | cut -d= -f2- | tr -d '\r'
}

salvar_estado() {
  printf 'FAILS=%s\nLAST_RESTART=%s\nLAST_QR_WARN=%s\n' "$1" "$2" "$3" > "$STATE_FILE"
}

exec 9>"$LOCK_FILE"
if ! flock -n 9; then
  exit 0
fi

if [ ! -f "$ENV_FILE" ]; then
  log "ERRO: Arquivo $ENV_FILE nao encontrado."
  exit 1
fi

FAILS=0
LAST_RESTART=0
LAST_QR_WARN=0
if [ -f "$STATE_FILE" ]; then
  # shellcheck disable=SC1090
  source "$STATE_FILE" || true
fi

API_KEY="$(ler_env WHATSAPP_API_KEY)"
SESSION="$(ler_env WHATSAPP_START_SESSION)"
SESSION="${SESSION:-Celular}"
ENC_SESSION=$(python3 -c "import sys,urllib.parse; print(urllib.parse.quote(sys.argv[1], safe=''))" "$SESSION")
NOW=$(date +%s)

RESP=$(curl -sS -m 8 -H "X-Api-Key: $API_KEY" "${WAHA_URL}/api/sessions/${ENC_SESSION}" 2>/dev/null || true)
PARSED=$(echo "$RESP" | python3 -c "
import sys, json
try:
    d = json.load(sys.stdin)
    print(d.get('status', 'UNREACHABLE'), d.get('presence') or '')
except Exception:
    print('UNREACHABLE', '')
" 2>/dev/null || echo "UNREACHABLE ")

STATUS=$(echo "$PARSED" | awk '{print $1}')
PRESENCE=$(echo "$PARSED" | awk '{print $2}')

if [ "$STATUS" = "WORKING" ]; then
  if [ "$FAILS" -gt 0 ]; then
    log "Sessao '${SESSION}' recuperada (WORKING)."
  fi
  if [ "$PRESENCE" != "offline" ]; then
    curl -sS -m 5 -X POST \
      -H "Content-Type: application/json" \
      -H "X-Api-Key: $API_KEY" \
      -d '{"presence":"offline"}' \
      "${WAHA_URL}/api/${ENC_SESSION}/presence" >/dev/null 2>&1 || true
  fi
  salvar_estado 0 "$LAST_RESTART" "$LAST_QR_WARN"
  exit 0
fi

if [ "$STATUS" = "SCAN_QR_CODE" ]; then
  if [ $((NOW - LAST_QR_WARN)) -ge 21600 ]; then
    log "AVISO: Sessao '${SESSION}' em SCAN_QR_CODE — leitura manual do QR Code necessaria."
    LAST_QR_WARN=$NOW
  fi
  salvar_estado 0 "$LAST_RESTART" "$LAST_QR_WARN"
  exit 0
fi

FAILS=$((FAILS + 1))
log "Sessao '${SESSION}' indisponivel (status=${STATUS}, falhas consecutivas=${FAILS}/${MAX_CONSECUTIVE_FAILS})."

if [ "$FAILS" -lt "$MAX_CONSECUTIVE_FAILS" ]; then
  salvar_estado "$FAILS" "$LAST_RESTART" "$LAST_QR_WARN"
  exit 0
fi

ELAPSED=$((NOW - LAST_RESTART))
if [ "$ELAPSED" -lt "$COOLDOWN_S" ]; then
  log "Aguardando cooldown de reinicio (${ELAPSED}s/${COOLDOWN_S}s) para evitar loop."
  salvar_estado "$FAILS" "$LAST_RESTART" "$LAST_QR_WARN"
  exit 0
fi

log "Iniciando auto-recuperacao: atualizando/recriando beautyflow-waha para renovar wa.version..."
LAST_RESTART=$NOW
salvar_estado "$FAILS" "$LAST_RESTART" "$LAST_QR_WARN"

docker compose -f "$COMPOSE_FILE" pull -q >/dev/null 2>&1 || true
docker compose -f "$COMPOSE_FILE" up -d --force-recreate >/dev/null

RECOVERED=0
for i in $(seq 1 45); do
  sleep 2
  R2=$(curl -sS -m 5 -H "X-Api-Key: $API_KEY" "${WAHA_URL}/api/sessions/${ENC_SESSION}" 2>/dev/null || true)
  S2=$(echo "$R2" | python3 -c "import sys,json; print(json.load(sys.stdin).get('status',''))" 2>/dev/null || true)
  if [ "$S2" = "WORKING" ]; then
    curl -sS -m 5 -X POST \
      -H "Content-Type: application/json" \
      -H "X-Api-Key: $API_KEY" \
      -d '{"presence":"offline"}' \
      "${WAHA_URL}/api/${ENC_SESSION}/presence" >/dev/null 2>&1 || true
    log "Auto-recuperacao concluida! Sessao '${SESSION}' voltou para WORKING (presenca offline garantida)."
    RECOVERED=1
    break
  elif [ "$S2" = "SCAN_QR_CODE" ]; then
    log "AVISO: Apos reinicio, sessao '${SESSION}' pediu QR Code (SCAN_QR_CODE)."
    break
  fi
done

docker image prune -f >/dev/null 2>&1 || true

if [ "$RECOVERED" -eq 1 ]; then
  salvar_estado 0 "$LAST_RESTART" "$LAST_QR_WARN"
else
  log "AVISO: Sessao '${SESSION}' ainda nao atingiu WORKING apos auto-recuperacao."
fi
