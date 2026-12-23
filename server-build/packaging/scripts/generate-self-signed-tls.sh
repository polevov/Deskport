#!/usr/bin/env bash
set -euo pipefail

# Генерация локального корпоративного CA и TLS-сертификата с SAN (DNS + IP)
# для закрытого контура «Дескпорт».
#
# Пример запуска:
#   sudo bash /opt/deskport/nginx/generate-self-signed-tls.sh deskport.corp.local 192.168.10.50

SERVER_DNS="${1:-deskport.corp.local}"
SERVER_IP="${2:-192.168.10.50}"
TLS_DIR="${TLS_DIR:-/etc/deskport/tls}"
DAYS_CA="${DAYS_CA:-3650}"
DAYS_SERVER="${DAYS_SERVER:-825}"

if ! command -v openssl >/dev/null 2>&1; then
  echo "Ошибка: требуется утилита openssl (sudo apt install openssl)." >&2
  exit 1
fi

mkdir -p "${TLS_DIR}"
chmod 0750 "${TLS_DIR}"

CA_KEY="${TLS_DIR}/deskport-ca.key"
CA_CRT="${TLS_DIR}/deskport-ca.crt"
SRV_KEY="${TLS_DIR}/deskport-server.key"
SRV_CSR="${TLS_DIR}/deskport-server.csr"
SRV_CRT="${TLS_DIR}/deskport-server.crt"
EXT_CFG="${TLS_DIR}/san.ext"

if [ ! -f "${CA_KEY}" ] || [ ! -f "${CA_CRT}" ]; then
  echo "==> Создание локального корневого CA (${CA_CRT})"
  openssl req -x509 -newkey rsa:4096 -sha256 -days "${DAYS_CA}" -nodes \
    -keyout "${CA_KEY}" \
    -out "${CA_CRT}" \
    -subj "/CN=Deskport Internal Root CA/O=Deskport Corp"
  chmod 0600 "${CA_KEY}"
  chmod 0644 "${CA_CRT}"
else
  echo "==> Используется существующий CA: ${CA_CRT}"
fi

cat > "${EXT_CFG}" <<EOF
basicConstraints=CA:FALSE
keyUsage=digitalSignature,keyEncipherment
extendedKeyUsage=serverAuth
subjectAltName=DNS:${SERVER_DNS},IP:${SERVER_IP}
EOF

echo "==> Генерация серверного сертификата для DNS:${SERVER_DNS} и IP:${SERVER_IP}"
openssl req -newkey rsa:2048 -nodes \
  -keyout "${SRV_KEY}" \
  -out "${SRV_CSR}" \
  -subj "/CN=${SERVER_DNS}/O=Deskport Corp"

openssl x509 -req -in "${SRV_CSR}" \
  -CA "${CA_CRT}" -CAkey "${CA_KEY}" -CAcreateserial \
  -out "${SRV_CRT}" -days "${DAYS_SERVER}" -sha256 \
  -extfile "${EXT_CFG}"

chmod 0600 "${SRV_KEY}"
chmod 0644 "${SRV_CRT}"
rm -f "${SRV_CSR}" "${EXT_CFG}"

echo "================================================================"
echo " TLS-сертификаты готовы в ${TLS_DIR}:"
echo "   CA (импортировать на клиентские ПК): ${CA_CRT}"
echo "   Сертификат Nginx:                    ${SRV_CRT}"
echo "   Приватный ключ Nginx:                ${SRV_KEY}"
echo ""
echo " Установка CA на Ubuntu/Mint/Debian:"
echo "   sudo cp ${CA_CRT} /usr/local/share/ca-certificates/deskport-ca.crt"
echo "   sudo update-ca-certificates"
echo ""
echo " Установка CA на Windows (PowerShell от администратора):"
echo "   Import-Certificate -FilePath deskport-ca.crt -CertStoreLocation Cert:\\LocalMachine\\Root"
echo "================================================================"
