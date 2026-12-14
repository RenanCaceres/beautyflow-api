#!/usr/bin/env bash
# Atualiza a imagem devlikeapro/waha:latest, recria o container para renovar wa.version (auto-web),
# garante presenca offline (markOnline=false) e remove imagens antigas orfas.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
COMPOSE_FILE="$SCRIPT_DIR/docker-compose.yml"
ENV_FILE="$SCRIPT_DIR/waha.env"
LOCK_FILE="/tmp/beautyflow-waha-ops.lock"
WAHA_URL="${WAHA_URL:-http://127.0.0.1:3001}"
LOG_FILE="/home/renan/.pm2/logs/beautyflow-waha-maintenance.log"

log() {
  echo "[$(date '+%Y-%m-%d %H:%M:%S')] [UPDATE] $*"
}

rotacionar_log() {
  if [ -f "$LOG_FILE" ]; then
    local linhas
    linhas=$(wc -l < "$LOG_FILE" 2>/dev/null || echo 0)
    if [ "$linhas" -gt 2000 ]; then
      tail -n 1000 "$LOG_FILE" > "${LOG_FILE}.tmp" && mv "${LOG_FILE}.tmp" "$LOG_FILE"
    fi
  fi
}

ler_env() {
  local chave="$1"
  grep -E "^${chave}=" "$ENV_FILE" 2>/dev/null | head -n1 | cut -d= -f2- | tr -d '\r'
}

garantir_offline() {
  local api_key="$1"
  local sessao="$2"
  local enc_sessao
  enc_sessao=$(python3 -c "import sys,urllib.parse; print(urllib.parse.quote(sys.argv[1], safe=''))" "$sessao")

  local status=""
  for i in $(seq 1 45); do
    sleep 2
    local resp
    resp=$(curl -sS -m 5 -H "X-Api-Key: $api_key" "${WAHA_URL}/api/sessions/${enc_sessao}" 2>/dev/null || true)
    if [ -n "$resp" ]; then
      status=$(echo "$resp" | python3 -c "import sys,json; print(json.load(sys.stdin).get('status',''))" 2>/dev/null || true)
      if [ "$status" = "WORKING" ]; then
        curl -sS -m 5 -X POST \
          -H "Content-Type: application/json" \
          -H "X-Api-Key: $api_key" \
          -d '{"presence":"offline"}' \
          "${WAHA_URL}/api/${enc_sessao}/presence" >/dev/null 2>&1 || true
        log "Sessao '${sessao}' conectada em WORKING e marcada como offline (visto por ultimo preservado)."
        return 0
      elif [ "$status" = "SCAN_QR_CODE" ]; then
        log "AVISO: Sessao '${sessao}' aguardando leitura de QR Code."
        return 0
      elif [ "$status" = "FAILED" ]; then
        log "ERRO: Sessao '${sessao}' entrou em FAILED apos reinicio."
        return 1
      fi
    fi
  done

  log "AVISO: Timeout aguardando sessao '${sessao}' ficar WORKING (ultimo status: '${status:-indisponivel}')."
  return 1
}

exec 9>"$LOCK_FILE"
if ! flock -n 9; then
  log "Outra operacao de manutencao WAHA ja esta em andamento; pulando."
  exit 0
fi

rotacionar_log

if [ ! -f "$ENV_FILE" ]; then
  log "ERRO: Arquivo $ENV_FILE nao encontrado."
  exit 1
fi

API_KEY="$(ler_env WHATSAPP_API_KEY)"
SESSION="$(ler_env WHATSAPP_START_SESSION)"
SESSION="${SESSION:-Celular}"

OLD_IMG=$(docker inspect -f '{{.Image}}' beautyflow-waha 2>/dev/null || echo "")

log "Verificando atualizacao de devlikeapro/waha:latest..."
if ! docker compose -f "$COMPOSE_FILE" pull -q; then
  log "AVISO: Falha ao baixar imagem (sem internet/Docker Hub indisponivel). Mantendo container atual."
  exit 1
fi

NEW_IMG=$(docker image inspect -f '{{.Id}}' devlikeapro/waha:latest 2>/dev/null || echo "")
if [ "$OLD_IMG" != "$NEW_IMG" ]; then
  log "Nova imagem baixada (${NEW_IMG:0:19}). Recriando beautyflow-waha..."
else
  log "Imagem ja esta na ultima versao. Recriando beautyflow-waha para renovar wa.version (auto-web)..."
fi

docker compose -f "$COMPOSE_FILE" up -d --force-recreate >/dev/null

garantir_offline "$API_KEY" "$SESSION" || true

# Remove apenas imagens orfas (<none>) deixadas por updates anteriores, preservando outros containers
docker image prune -f >/dev/null 2>&1 || true
log "Manutencao semanal concluida."
