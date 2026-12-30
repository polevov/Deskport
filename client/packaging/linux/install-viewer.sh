#!/usr/bin/env bash
set -euo pipefail

# Устанавливает Дескпорт и ярлык в меню «Интернет» (для установки из tar.gz)
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

VIEWER_BIN=""
for candidate in \
  "${SCRIPT_DIR}/deskport-vnc-viewer" \
  "${SCRIPT_DIR}/deskport-vnc-viewer-linux-x64" \
  "${SCRIPT_DIR}/deskport-vnc-viewer-linux-x32"; do
  if [ -f "${candidate}" ]; then
    VIEWER_BIN="${candidate}"
    break
  fi
done

if [ -z "${VIEWER_BIN}" ]; then
  echo "Ошибка: бинарник deskport-vnc-viewer не найден рядом со скриптом." >&2
  exit 1
fi

if [ "$(id -u)" -eq 0 ]; then
  BIN_DIR="/usr/local/bin"
  APP_DIR="/usr/share/applications"
  ICON_DIR="/usr/share/icons/hicolor/scalable/apps"
else
  BIN_DIR="${HOME}/.local/bin"
  APP_DIR="${HOME}/.local/share/applications"
  ICON_DIR="${HOME}/.local/share/icons/hicolor/scalable/apps"
fi

mkdir -p "${BIN_DIR}" "${APP_DIR}" "${ICON_DIR}"
install -m 0755 "${VIEWER_BIN}" "${BIN_DIR}/deskport-vnc-viewer"
install -m 0644 "${SCRIPT_DIR}/deskport-viewer.svg" "${ICON_DIR}/deskport-viewer.svg"

EXEC_BIN="${BIN_DIR}/deskport-vnc-viewer"
case "${EXEC_BIN}" in
  *" "*) EXEC_LINE="\"${EXEC_BIN}\"" ;;
  *) EXEC_LINE="${EXEC_BIN}" ;;
esac

SERVER_URL="${DESKPORT_SERVER_URL:-}"
INSECURE_TLS="${DESKPORT_INSECURE_TLS:-${DESKPORT_INSECURE_SKIP_VERIFY:-}}"
EXAMPLE_CFG="${SCRIPT_DIR}/agent.example.json"

if [ -f "${EXAMPLE_CFG}" ] && command -v python3 >/dev/null 2>&1; then
  if [ -z "${SERVER_URL}" ]; then
    SERVER_URL="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1])).get("serverUrl",""))' "${EXAMPLE_CFG}" 2>/dev/null || true)"
  fi
  if [ -z "${INSECURE_TLS}" ]; then
    INSECURE_TLS="$(python3 -c 'import json,sys; print("true" if json.load(open(sys.argv[1])).get("insecureSkipVerify",False) else "false")' "${EXAMPLE_CFG}" 2>/dev/null || true)"
  fi
fi

DESKTOP_ARGS="--gui"
if [ -n "${SERVER_URL}" ]; then
  ESCAPED_SERVER="$(printf '%s' "${SERVER_URL}" | tr -d '\r\n' | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g' -e 's/\$/\\$/g' -e 's/`/\\`/g' -e 's/%/%%/g')"
  DESKTOP_ARGS="${DESKTOP_ARGS} --server \"${ESCAPED_SERVER}\""
fi
if [ -n "${INSECURE_TLS}" ]; then
  case "$(printf '%s' "${INSECURE_TLS}" | tr '[:upper:]' '[:lower:]')" in
    1|true|yes|on|y|д|да) DESKTOP_ARGS="${DESKTOP_ARGS} --insecure=true" ;;
    0|false|no|off|n|н|нет) DESKTOP_ARGS="${DESKTOP_ARGS} --insecure=false" ;;
  esac
fi

cat > "${APP_DIR}/deskport-viewer.desktop" <<EOF
[Desktop Entry]
Version=1.0
Type=Application
Name=Deskport
Name[ru]=Дескпорт
GenericName=Remote Desktop Client
GenericName[ru]=Клиент удалённого рабочего стола
Comment=Корпоративный удалённый доступ Дескпорт (VNC/RFB TLS 1.3)
Comment[ru]=Корпоративный удалённый доступ Дескпорт (VNC/RFB TLS 1.3)
Exec=${EXEC_LINE} ${DESKTOP_ARGS}
TryExec=${EXEC_BIN}
Icon=deskport-viewer
Terminal=false
StartupNotify=true
StartupWMClass=deskport-viewer
Categories=Network;RemoteAccess;
Keywords=vnc;rfb;remote;desktop;deskport;дескпорт;удалённый;доступ;
EOF

if command -v update-desktop-database >/dev/null 2>&1; then
  update-desktop-database "${APP_DIR}" >/dev/null 2>&1 || true
fi
if command -v gtk-update-icon-cache >/dev/null 2>&1; then
  gtk-update-icon-cache -f -t "$(dirname "$(dirname "${ICON_DIR}")")" >/dev/null 2>&1 || true
fi

echo "Дескпорт установлен: ${BIN_DIR}/deskport-vnc-viewer"
echo "Ярлык добавлен в меню «Интернет»: ${APP_DIR}/deskport-viewer.desktop"
if [ -n "${SERVER_URL}" ]; then
  echo "Параметры по умолчанию: сервер=${SERVER_URL}, insecure=${INSECURE_TLS:-false}"
fi
