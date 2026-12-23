#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"
OUT_DIR="${OUT_DIR:-${REPO_ROOT}/dist-hbbs-x64}"
RUSTDESK_SERVER_VERSION="${RUSTDESK_SERVER_VERSION:-1.1.14}"

mkdir -p "${OUT_DIR}"

echo "================================================================"
echo " Сборка патченого deskport-hbbs (OSS ${RUSTDESK_SERVER_VERSION} + D1 RBAC)"
echo " Выходной каталог: ${OUT_DIR}"
echo "================================================================"

DOCKER_BUILDKIT=1 docker build \
  --platform linux/amd64 \
  --build-arg "RUSTDESK_SERVER_VERSION=${RUSTDESK_SERVER_VERSION}" \
  --file "${SCRIPT_DIR}/Dockerfile.hbbs-build" \
  --target export-stage \
  --output "type=local,dest=${OUT_DIR}" \
  "${REPO_ROOT}"

chmod 0755 "${OUT_DIR}/hbbs" "${OUT_DIR}/hbbr"
sha256sum "${OUT_DIR}/hbbs" "${OUT_DIR}/hbbr" > "${OUT_DIR}/SHA256SUMS.txt"

echo "================================================================"
echo " Готово! Собраны бинарники:"
cat "${OUT_DIR}/SHA256SUMS.txt"
echo ""
echo " Быстрая установка на сервер (Ubuntu/Mint x64):"
echo "   sudo systemctl stop deskport-hbbs"
echo "   sudo install -m 0755 ${OUT_DIR}/hbbs /opt/deskport/bin/hbbs"
echo "   sudo systemctl start deskport-hbbs"
echo "   sudo journalctl -u deskport-hbbs -n 20 --no-pager"
echo "================================================================"
