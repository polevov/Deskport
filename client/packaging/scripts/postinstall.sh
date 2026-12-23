#!/bin/sh
set -e

CONFIG_PATH="/etc/deskport/agent.json"
EXAMPLE_PATH="/etc/deskport/agent.example.json"
AGENT_BIN="/usr/bin/deskport-agent"

mkdir -p /etc/deskport /var/lib/deskport
chmod 750 /etc/deskport /var/lib/deskport

if [ ! -f "$CONFIG_PATH" ] && [ -f "$EXAMPLE_PATH" ]; then
  cp "$EXAMPLE_PATH" "$CONFIG_PATH"
  chmod 600 "$CONFIG_PATH"
fi

SERVER_URL="${DESKPORT_SERVER_URL:-}"
AGENT_TOKEN="${DESKPORT_AGENT_TOKEN:-}"
GROUP_CODE="${DESKPORT_GROUP_CODE:-}"
INSECURE_TLS="${DESKPORT_INSECURE_TLS:-}"

# Интерактивный запрос адреса сервера при ручной установке .deb/.rpm в терминале
if [ -z "$SERVER_URL" ] && [ -t 0 ] && [ -z "${DEBIAN_FRONTEND:-}" ]; then
  DEFAULT_URL="https://deskport.corp.local"
  if [ -f "$CONFIG_PATH" ] && command -v python3 >/dev/null 2>&1; then
    CURRENT_URL="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1])).get("serverUrl",""))' "$CONFIG_PATH" 2>/dev/null || true)"
    if [ -n "$CURRENT_URL" ]; then
      DEFAULT_URL="$CURRENT_URL"
    fi
  fi
  printf "Адрес сервера Дескпорт [%s]: " "$DEFAULT_URL"
  read -r INPUT_URL || true
  if [ -n "$INPUT_URL" ]; then
    SERVER_URL="$INPUT_URL"
  elif [ -n "$DEFAULT_URL" ]; then
    SERVER_URL="$DEFAULT_URL"
  fi
fi

# Обновление agent.json переданными параметрами
if [ -f "$CONFIG_PATH" ] && { [ -n "$SERVER_URL" ] || [ -n "$AGENT_TOKEN" ] || [ -n "$GROUP_CODE" ] || [ -n "$INSECURE_TLS" ]; }; then
  if command -v python3 >/dev/null 2>&1; then
    SERVER_URL="$SERVER_URL" AGENT_TOKEN="$AGENT_TOKEN" GROUP_CODE="$GROUP_CODE" INSECURE_TLS="$INSECURE_TLS" \
      python3 - "$CONFIG_PATH" <<'PYEOF'
import json, os, sys
path = sys.argv[1]
with open(path, "r", encoding="utf-8") as f:
    cfg = json.load(f)
server_url = os.environ.get("SERVER_URL", "").strip()
token = os.environ.get("AGENT_TOKEN", "").strip()
group_code = os.environ.get("GROUP_CODE", "").strip()
insecure = os.environ.get("INSECURE_TLS", "").strip()
if server_url:
    cfg["serverUrl"] = server_url
if token:
    cfg["enrollmentToken"] = token
if group_code:
    cfg["groupCode"] = group_code
if insecure in ("1", "true", "TRUE", "yes"):
    cfg["insecureSkipVerify"] = True
with open(path, "w", encoding="utf-8") as f:
    json.dump(cfg, f, ensure_ascii=False, indent=2)
    f.write("\n")
PYEOF
    chmod 600 "$CONFIG_PATH"
  elif [ -n "$SERVER_URL" ]; then
    ESCAPED_URL="$(printf '%s' "$SERVER_URL" | sed 's/[&|\\]/\\&/g')"
    sed -i "s|\"serverUrl\": *\"[^\"]*\"|\"serverUrl\": \"${ESCAPED_URL}\"|" "$CONFIG_PATH"
    chmod 600 "$CONFIG_PATH"
  fi
fi

# Проверка доступности сервера Дескпорт (/api/client/ping) при установке
if [ -x "$AGENT_BIN" ] && [ -f "$CONFIG_PATH" ]; then
  echo "Проверка подключения к серверу Дескпорт..."
  if "$AGENT_BIN" --check-server --config "$CONFIG_PATH"; then
    :
  else
    echo "ВНИМАНИЕ: сервер пока недоступен. Проверьте serverUrl и токен в $CONFIG_PATH," >&2
    echo "затем выполните: sudo deskport-agent --check-server --config $CONFIG_PATH && sudo systemctl restart deskport-agent" >&2
  fi
fi

if command -v systemctl >/dev/null 2>&1; then
  systemctl daemon-reload >/dev/null 2>&1 || true
  systemctl enable deskport-agent.service >/dev/null 2>&1 || true
  if [ -d /run/systemd/system ]; then
    systemctl restart deskport-agent.service >/dev/null 2>&1 || true
    echo "Служба systemd deskport-agent.service зарегистрирована, включена в автозапуск и запущена."
  else
    echo "Служба systemd deskport-agent.service включена в автозапуск (systemd сейчас не активен)."
  fi
fi
