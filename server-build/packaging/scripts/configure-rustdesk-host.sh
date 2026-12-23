#!/usr/bin/env bash
set -euo pipefail

# Deskport Host Provisioning Script for Linux (Ubuntu / Mint / Debian / openSUSE)
# Configures standard RustDesk client for closed-contour Deskport Server:
# - Sets ID/Relay/API/Key servers
# - Disables Direct IP access (direct-server = 'N') so all sessions pass deskport-hbbs RBAC
# - Configures either unattended permanent-password mode (no user popup)
#   or explicit user-confirmation mode (--require-confirm).

HOST=""
RELAY=""
NO_RELAY="false"
API_URL=""
PUB_KEY=""
UNATTENDED_PASSWORD=""
REQUIRE_CONFIRM="false"
ALLOW_DIRECT_IP="false"

usage() {
  cat <<'EOF'
Использование:
  sudo configure-rustdesk-host.sh \
    --host <IP_или_FQDN> \
    [--relay <IP_или_FQDN> | --no-relay] \
    --api <http(s)://адрес-дескпорт> \
    --key <публичный_ключ_id_ed25519.pub> \
    [--unattended-password <пароль_группы> | --require-confirm] \
    [--allow-direct-ip]

Примеры:
  # Неконтролируемый доступ без подтверждения пользователя:
  sudo configure-rustdesk-host.sh \
    --host 192.168.10.50 --relay 192.168.10.50 \
    --api http://192.168.10.50:3030 \
    --key "PUBLIC_KEY_HERE" \
    --unattended-password "GroupStrongPassword!"

  # Режим с обязательным подтверждением пользователя (для VIP/бухгалтерии):
  sudo configure-rustdesk-host.sh \
    --host 192.168.10.50 --relay 192.168.10.50 \
    --api http://192.168.10.50:3030 \
    --key "PUBLIC_KEY_HERE" \
    --require-confirm
EOF
}

while [ $# -gt 0 ]; do
  case "$1" in
    --host)
      HOST="${2:-}"
      shift 2
      ;;
    --relay)
      RELAY="${2:-}"
      shift 2
      ;;
    --no-relay)
      NO_RELAY="true"
      shift
      ;;
    --api)
      API_URL="${2:-}"
      shift 2
      ;;
    --key)
      PUB_KEY="${2:-}"
      shift 2
      ;;
    --unattended-password)
      UNATTENDED_PASSWORD="${2:-}"
      shift 2
      ;;
    --require-confirm)
      REQUIRE_CONFIRM="true"
      shift
      ;;
    --allow-direct-ip)
      ALLOW_DIRECT_IP="true"
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Неизвестный параметр: $1" >&2
      usage >&2
      exit 1
      ;;
  esac
done

if [ "$(id -u)" -ne 0 ]; then
  echo "Ошибка: запустите скрипт с правами root (через sudo)." >&2
  exit 1
fi

if [ -z "${HOST}" ] || [ -z "${API_URL}" ] || [ -z "${PUB_KEY}" ]; then
  echo "Ошибка: обязательные параметры --host, --api и --key не заданы." >&2
  usage >&2
  exit 1
fi

if [ "${NO_RELAY}" = "true" ]; then
  RELAY=""
elif [ -z "${RELAY}" ]; then
  RELAY="${HOST}"
fi

API_URL="${API_URL%/}"

if [ -n "${UNATTENDED_PASSWORD}" ] && [ "${REQUIRE_CONFIRM}" = "true" ]; then
  echo "Ошибка: нельзя одновременно указать --unattended-password и --require-confirm." >&2
  exit 1
fi

if ! command -v rustdesk >/dev/null 2>&1; then
  echo "Ошибка: клиент rustdesk не найден в PATH. Сначала установите штатный пакет RustDesk." >&2
  exit 1
fi

DIRECT_VAL="N"
if [ "${ALLOW_DIRECT_IP}" = "true" ]; then
  DIRECT_VAL="Y"
fi

APPROVE_MODE=""
VERIFICATION_METHOD=""
if [ -n "${UNATTENDED_PASSWORD}" ]; then
  APPROVE_MODE="password"
  VERIFICATION_METHOD="use-permanent-password"
elif [ "${REQUIRE_CONFIRM}" = "true" ]; then
  APPROVE_MODE="click"
  VERIFICATION_METHOD="use-temporary-password"
fi

update_toml_file() {
  local target_file="$1"
  local owner_spec="$2"
  local target_dir
  target_dir="$(dirname "${target_file}")"
  mkdir -p "${target_dir}"

  if [ ! -f "${target_file}" ]; then
    printf "[options]\n" > "${target_file}"
  fi

  local tmp_file
  tmp_file="$(mktemp)"

  awk \
    -v host="${HOST}" \
    -v relay="${RELAY}" \
    -v api="${API_URL}" \
    -v pubkey="${PUB_KEY}" \
    -v direct="${DIRECT_VAL}" \
    -v approve="${APPROVE_MODE}" \
    -v verify="${VERIFICATION_METHOD}" \
    '
    function set_kv(k, v) {
      keys[k] = v
      seen[k] = 0
    }
    BEGIN {
      set_kv("custom-rendezvous-server", host)
      set_kv("relay-server", relay)
      set_kv("api-server", api)
      set_kv("key", pubkey)
      set_kv("direct-server", direct)
      if (approve != "") set_kv("approve-mode", approve)
      if (verify != "") set_kv("verification-method", verify)
      in_options = 0
      has_options = 0
    }
    function flush_missing() {
      for (k in keys) {
        if (!seen[k]) {
          printf "%s = '\''%s'\''\n", k, keys[k]
          seen[k] = 1
        }
      }
    }
    /^\[.*\]/ {
      if (in_options) {
        flush_missing()
        in_options = 0
      }
      if ($0 ~ /^\[options\]/) {
        in_options = 1
        has_options = 1
      }
      print $0
      next
    }
    {
      if (in_options) {
        matched = 0
        for (k in keys) {
          if ($0 ~ "^[[:space:]]*" k "[[:space:]]*=") {
            printf "%s = '\''%s'\''\n", k, keys[k]
            seen[k] = 1
            matched = 1
            break
          }
        }
        if (matched) next
      }
      print $0
    }
    END {
      if (!has_options) {
        print "[options]"
      }
      flush_missing()
    }
    ' "${target_file}" > "${tmp_file}"

  mv "${tmp_file}" "${target_file}"
  chmod 0600 "${target_file}"
  if [ -n "${owner_spec}" ]; then
    chown "${owner_spec}" "${target_file}"
  fi
}

echo "==> Применение конфигурации Дескпорт для RustDesk..."
update_toml_file "/root/.config/rustdesk/RustDesk2.toml" "root:root"

if [ -n "${SUDO_USER:-}" ] && [ "${SUDO_USER}" != "root" ]; then
  USER_HOME="$(getent passwd "${SUDO_USER}" | cut -d: -f6 || true)"
  if [ -n "${USER_HOME}" ] && [ -d "${USER_HOME}" ]; then
    USER_GROUP="$(id -gn "${SUDO_USER}" 2>/dev/null || echo "${SUDO_USER}")"
    update_toml_file "${USER_HOME}/.config/rustdesk/RustDesk2.toml" "${SUDO_USER}:${USER_GROUP}"
    chown -R "${SUDO_USER}:${USER_GROUP}" "${USER_HOME}/.config/rustdesk"
  fi
fi

if [ -n "${UNATTENDED_PASSWORD}" ]; then
  echo "==> Установка постоянного пароля неконтролируемого доступа..."
  rustdesk --password "${UNATTENDED_PASSWORD}" >/dev/null
fi

if command -v systemctl >/dev/null 2>&1 && systemctl list-unit-files | grep -q '^rustdesk\.service'; then
  echo "==> Перезапуск службы rustdesk.service..."
  systemctl restart rustdesk.service
fi

echo "==> Готово!"
echo "    ID-сервер:    ${HOST}"
echo "    Relay-сервер: ${RELAY:-отключён}"
echo "    API-сервер:   ${API_URL}"
echo "    Direct IP:    ${DIRECT_VAL}"
if [ -n "${UNATTENDED_PASSWORD}" ]; then
  echo "    Режим входа:  постоянный пароль без подтверждения пользователя (approve-mode=password)"
elif [ "${REQUIRE_CONFIRM}" = "true" ]; then
  echo "    Режим входа:  подтверждение пользователя на экране (approve-mode=click)"
fi
