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
GROUP_CODE="${DESKPORT_GROUP_CODE:-}"
VNC_PORT="${DESKPORT_VNC_PORT:-}"
INSECURE_TLS="${DESKPORT_INSECURE_TLS:-${DESKPORT_INSECURE_SKIP_VERIFY:-}}"
TAGS="${DESKPORT_TAGS:-}"
CA_CERT_PATH="${DESKPORT_CA_CERT_PATH:-}"
HEARTBEAT_INTERVAL="${DESKPORT_HEARTBEAT_INTERVAL:-}"

# Интерактивный запрос параметров при ручной установке .deb/.rpm в терминале
if [ -z "$SERVER_URL" ] && [ -t 0 ] && [ -z "${DEBIAN_FRONTEND:-}" ]; then
  DEFAULT_URL="https://deskport.corp.local"
  DEFAULT_GROUP=""
  DEFAULT_PORT="5950"
  DEFAULT_INSECURE="n"
  READ_SRC="$CONFIG_PATH"
  if [ ! -f "$READ_SRC" ] && [ -f "$EXAMPLE_PATH" ]; then
    READ_SRC="$EXAMPLE_PATH"
  fi
  if [ -f "$READ_SRC" ] && command -v python3 >/dev/null 2>&1; then
    CURRENT_URL="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1])).get("serverUrl",""))' "$READ_SRC" 2>/dev/null || true)"
    CURRENT_GROUP="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1])).get("groupCode",""))' "$READ_SRC" 2>/dev/null || true)"
    CURRENT_PORT="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1])).get("vncPort",""))' "$READ_SRC" 2>/dev/null || true)"
    CURRENT_INSECURE="$(python3 -c 'import json,sys; print("y" if json.load(open(sys.argv[1])).get("insecureSkipVerify",False) else "n")' "$READ_SRC" 2>/dev/null || true)"
    if [ -n "$CURRENT_URL" ]; then
      DEFAULT_URL="$CURRENT_URL"
    fi
    DEFAULT_GROUP="$CURRENT_GROUP"
    if [ -n "$CURRENT_PORT" ]; then
      DEFAULT_PORT="$CURRENT_PORT"
    fi
    if [ "$CURRENT_INSECURE" = "y" ] || [ "$CURRENT_INSECURE" = "n" ]; then
      DEFAULT_INSECURE="$CURRENT_INSECURE"
    fi
  fi
  printf "Адрес сервера Дескпорт [%s]: " "$DEFAULT_URL"
  read -r INPUT_URL || true
  if [ -n "$INPUT_URL" ]; then
    SERVER_URL="$INPUT_URL"
  elif [ -n "$DEFAULT_URL" ]; then
    SERVER_URL="$DEFAULT_URL"
  fi
  if [ -z "$GROUP_CODE" ]; then
    if [ -n "$DEFAULT_GROUP" ]; then
      printf "Код группы компьютеров [%s]: " "$DEFAULT_GROUP"
    else
      printf "Код группы компьютеров (Enter — группа по умолчанию): "
    fi
    read -r INPUT_GROUP || true
    if [ -n "$INPUT_GROUP" ]; then
      GROUP_CODE="$INPUT_GROUP"
    fi
  fi
  if [ -z "$VNC_PORT" ]; then
    printf "Порт VNC (TCP) [%s]: " "$DEFAULT_PORT"
    read -r INPUT_PORT || true
    if [ -n "$INPUT_PORT" ]; then
      VNC_PORT="$INPUT_PORT"
    fi
  fi
  if [ -z "$INSECURE_TLS" ]; then
    printf "Пропускать проверку TLS-сертификата (y/n) [%s]: " "$DEFAULT_INSECURE"
    read -r INPUT_INSECURE || true
    if [ -n "$INPUT_INSECURE" ]; then
      INSECURE_TLS="$INPUT_INSECURE"
    fi
  fi
fi

# Обновление agent.json переданными параметрами
if [ -f "$CONFIG_PATH" ] && { [ -n "$SERVER_URL" ] || [ -n "$GROUP_CODE" ] || [ -n "$VNC_PORT" ] || [ -n "$INSECURE_TLS" ] || [ -n "$TAGS" ] || [ -n "$CA_CERT_PATH" ] || [ -n "$HEARTBEAT_INTERVAL" ]; }; then
  if command -v python3 >/dev/null 2>&1; then
    SERVER_URL="$SERVER_URL" GROUP_CODE="$GROUP_CODE" VNC_PORT="$VNC_PORT" INSECURE_TLS="$INSECURE_TLS" \
      TAGS="$TAGS" CA_CERT_PATH="$CA_CERT_PATH" HEARTBEAT_INTERVAL="$HEARTBEAT_INTERVAL" \
      python3 - "$CONFIG_PATH" <<'PYEOF'
import json, os, sys
path = sys.argv[1]
with open(path, "r", encoding="utf-8") as f:
    cfg = json.load(f)
server_url = os.environ.get("SERVER_URL", "").strip()
group_code = os.environ.get("GROUP_CODE", "").strip()
vnc_port = os.environ.get("VNC_PORT", "").strip()
insecure = os.environ.get("INSECURE_TLS", "").strip().lower()
tags = os.environ.get("TAGS", "").strip()
ca_cert = os.environ.get("CA_CERT_PATH", "").strip()
hb = os.environ.get("HEARTBEAT_INTERVAL", "").strip()
if server_url:
    cfg["serverUrl"] = server_url
if group_code:
    cfg["groupCode"] = group_code
if vnc_port.isdigit() and 1 <= int(vnc_port) <= 65535:
    cfg["vncPort"] = int(vnc_port)
if insecure in ("1", "true", "yes", "on", "y", "д", "да"):
    cfg["insecureSkipVerify"] = True
elif insecure in ("0", "false", "no", "off", "n", "н", "нет"):
    cfg["insecureSkipVerify"] = False
if tags:
    cfg["tags"] = tags
if ca_cert:
    cfg["caCertPath"] = ca_cert
if hb.isdigit() and int(hb) >= 10:
    cfg["heartbeatIntervalSeconds"] = int(hb)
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
    echo "ВНИМАНИЕ: сервер пока недоступен. Проверьте serverUrl в $CONFIG_PATH," >&2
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
