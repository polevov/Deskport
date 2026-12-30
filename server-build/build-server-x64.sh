#!/usr/bin/env bash
set -euo pipefail

VERSION="${VERSION:-2.0.0.1}"
BUILD_DATE="${BUILD_DATE:-$(date -u +%Y-%m-%dT%H:%M:%SZ)}"
TARGETS="${TARGETS:-all}"
OUT_DIR="${OUT_DIR:-/out}"

SRC_DIR="/workspace"
PKG_DIR="${SRC_DIR}/server-build"
WORK_DIR="/tmp/deskport-server-build"
APP_STAGE="${WORK_DIR}/app"

rm -rf "${WORK_DIR}"
mkdir -p "${APP_STAGE}/db" "${APP_STAGE}/nginx" "${OUT_DIR}/windows" "${OUT_DIR}/ubuntu" "${OUT_DIR}/opensuse"

should_build() {
  local name="$1"
  if [ "${TARGETS}" = "all" ]; then
    return 0
  fi
  case " ${TARGETS} " in
    *" ${name} "*) return 0 ;;
    *) return 1 ;;
  esac
}

echo "================================================================"
echo " Сборка серверной части Дескпорт v${VERSION} (VNC-брокер + WS-прокси, x64)"
echo " Дата: ${BUILD_DATE} | Цели: ${TARGETS}"
echo "================================================================"

echo "==> 1/3 Сборка фронтенда (Vite SPA)"
(
  cd "${SRC_DIR}"
  npm run build
)

echo "==> 2/3 Сборка автономного серверного бандла (esbuild -> server.cjs)"
(
  cd "${SRC_DIR}"
  npx esbuild server.ts \
    --bundle \
    --platform=node \
    --target=node22 \
    --format=cjs \
    --minify \
    --external:vite \
    --external:pg-native \
    --external:cpu-features \
    --external:./crypto/build/Release/sshcrypto.node \
    --outfile="${APP_STAGE}/server.cjs"
)

cp -r "${SRC_DIR}/dist" "${APP_STAGE}/dist"
cp "${PKG_DIR}/db/schema.sql" "${APP_STAGE}/db/schema.sql"
cp "${PKG_DIR}/packaging/server.env.example" "${APP_STAGE}/server.env.example"
cp "${PKG_DIR}/packaging/nginx/deskport-https.conf.example" "${APP_STAGE}/nginx/deskport-https.conf.example"
install -m 0755 "${PKG_DIR}/packaging/scripts/generate-self-signed-tls.sh" "${APP_STAGE}/nginx/generate-self-signed-tls.sh"

cat > "${APP_STAGE}/BUILD_INFO.txt" <<EOF
Product: Deskport Server (LAN VNC/RFB Broker + WS Proxy + Console)
Version: ${VERSION}
Arch: x64 (amd64 / x86_64)
Built-At: ${BUILD_DATE}
Runtime: Node.js 20/22 LTS (x64)
EOF

build_windows_x64() {
  echo "==> Упаковка Windows x64 (.zip + NSIS setup .exe)"
  local stage="${WORK_DIR}/win-x64"
  mkdir -p "${stage}"
  cp -r "${APP_STAGE}/." "${stage}/"
  cp "${PKG_DIR}/packaging/windows/start-server.cmd" "${stage}/start-server.cmd"
  cp "${PKG_DIR}/packaging/windows/install-service.ps1" "${stage}/install-service.ps1"
  cp "${PKG_DIR}/packaging/windows/uninstall-service.ps1" "${stage}/uninstall-service.ps1"

  local zip_out="${OUT_DIR}/windows/deskport-server-${VERSION}-windows-x64.zip"
  (cd "${stage}" && zip -q -r "${zip_out}" .)
  echo "    [+] ${zip_out}"

  local setup_out="${OUT_DIR}/windows/deskport-server-${VERSION}-windows-x64-setup.exe"
  makensis -V2 \
    -DAPP_VERSION="${VERSION}" \
    -DSTAGE_DIR="${stage}" \
    -DOUT_FILE="${setup_out}" \
    "${PKG_DIR}/packaging/windows/deskport-server-installer.nsi"
  echo "    [+] ${setup_out}"
}

build_ubuntu_x64() {
  echo "==> Упаковка Linux Ubuntu x64 (.deb amd64 + .tar.gz)"
  local pkg_root="${WORK_DIR}/deb-amd64"
  mkdir -p \
    "${pkg_root}/DEBIAN" \
    "${pkg_root}/opt/deskport" \
    "${pkg_root}/usr/bin" \
    "${pkg_root}/etc/deskport" \
    "${pkg_root}/lib/systemd/system" \
    "${pkg_root}/var/lib/deskport"

  cp -r "${APP_STAGE}/." "${pkg_root}/opt/deskport/"
  install -m 0755 "${PKG_DIR}/packaging/deskport-server" "${pkg_root}/usr/bin/deskport-server"
  install -m 0644 "${PKG_DIR}/packaging/server.env.example" "${pkg_root}/etc/deskport/server.env.example"
  install -m 0644 "${PKG_DIR}/packaging/deskport-server.service" "${pkg_root}/lib/systemd/system/deskport-server.service"
  install -m 0755 "${PKG_DIR}/packaging/scripts/postinstall.sh" "${pkg_root}/DEBIAN/postinst"
  install -m 0755 "${PKG_DIR}/packaging/scripts/preremove.sh" "${pkg_root}/DEBIAN/prerm"

  cat > "${pkg_root}/DEBIAN/control" <<EOF
Package: deskport-server
Version: ${VERSION}
Section: admin
Priority: optional
Architecture: amd64
Recommends: nodejs (>= 20), postgresql-client
Maintainer: Deskport Infrastructure Team <infra@corp.local>
Description: Deskport Corporate Access & LAN VNC/RFB Broker Server (x64)
 Self-contained production server bundle (Express API + WS RFB Proxy + SPA + PostgreSQL schema)
 for Ubuntu x64 (amd64).
EOF

  local deb_out="${OUT_DIR}/ubuntu/deskport-server_${VERSION}_amd64.deb"
  dpkg-deb --root-owner-group --build "${pkg_root}" "${deb_out}" >/dev/null
  echo "    [+] ${deb_out}"

  local tar_out="${OUT_DIR}/ubuntu/deskport-server-${VERSION}-ubuntu-x64.tar.gz"
  tar -czf "${tar_out}" -C "${APP_STAGE}" . \
    -C "${PKG_DIR}/packaging" deskport-server deskport-server.service
  echo "    [+] ${tar_out}"
}

build_opensuse_x64() {
  echo "==> Упаковка Linux openSUSE x64 (.rpm x86_64 + .tar.gz)"
  local rpm_top="${WORK_DIR}/rpm-x86_64"
  mkdir -p "${rpm_top}"/{BUILD,RPMS,SOURCES,SPECS,SRPMS}

  tar -czf "${rpm_top}/SOURCES/deskport-app.tar.gz" -C "${APP_STAGE}" .
  cp "${PKG_DIR}/packaging/deskport-server" "${rpm_top}/SOURCES/deskport-server"
  cp "${PKG_DIR}/packaging/server.env.example" "${rpm_top}/SOURCES/server.env.example"
  cp "${PKG_DIR}/packaging/deskport-server.service" "${rpm_top}/SOURCES/deskport-server.service"

  local post_script preremove_script
  post_script="$(cat "${PKG_DIR}/packaging/scripts/postinstall.sh")"
  preremove_script="$(cat "${PKG_DIR}/packaging/scripts/preremove.sh")"

  cat > "${rpm_top}/SPECS/deskport-server.spec" <<EOF
%global debug_package %{nil}
%define _build_id_links none

Name:           deskport-server
Version:        ${VERSION}
Release:        1
Summary:        Deskport Corporate Access & LAN VNC/RFB Broker Server (x64)
License:        GPL-3.0-or-later
BuildArch:      x86_64
AutoReqProv:    no

%description
Self-contained production server bundle (Express API + WS RFB Proxy + SPA + PostgreSQL schema)
for openSUSE x64 (x86_64).

%install
mkdir -p %{buildroot}/opt/deskport
mkdir -p %{buildroot}/usr/bin
mkdir -p %{buildroot}/etc/deskport
mkdir -p %{buildroot}/usr/lib/systemd/system
mkdir -p %{buildroot}/var/lib/deskport
tar -xzf %{_sourcedir}/deskport-app.tar.gz -C %{buildroot}/opt/deskport
install -m 0755 %{_sourcedir}/deskport-server %{buildroot}/usr/bin/deskport-server
install -m 0644 %{_sourcedir}/server.env.example %{buildroot}/etc/deskport/server.env.example
install -m 0644 %{_sourcedir}/deskport-server.service %{buildroot}/usr/lib/systemd/system/deskport-server.service

%files
/opt/deskport
%attr(0755, root, root) /usr/bin/deskport-server
%attr(0644, root, root) /etc/deskport/server.env.example
%attr(0644, root, root) /usr/lib/systemd/system/deskport-server.service
%dir %attr(0750, root, root) /etc/deskport
%dir %attr(0750, root, root) /var/lib/deskport

%post
${post_script}

%preun
if [ "\$1" -eq 0 ]; then
${preremove_script}
fi
EOF

  rpmbuild --quiet \
    --define "_topdir ${rpm_top}" \
    --target "x86_64-suse-linux" \
    -bb "${rpm_top}/SPECS/deskport-server.spec"

  local built_rpm
  built_rpm="$(find "${rpm_top}/RPMS" -name '*.rpm' | head -n 1)"
  local rpm_out="${OUT_DIR}/opensuse/deskport-server-${VERSION}-1.opensuse.x86_64.rpm"
  cp "${built_rpm}" "${rpm_out}"
  echo "    [+] ${rpm_out}"

  local tar_out="${OUT_DIR}/opensuse/deskport-server-${VERSION}-opensuse-x64.tar.gz"
  tar -czf "${tar_out}" -C "${APP_STAGE}" . \
    -C "${PKG_DIR}/packaging" deskport-server deskport-server.service
  echo "    [+] ${tar_out}"
}

echo "==> 3/3 Сборка целевых пакетов (x64)"
should_build "windows-x64"  && build_windows_x64
should_build "ubuntu-x64"   && build_ubuntu_x64
should_build "opensuse-x64" && build_opensuse_x64

echo "==> Генерация контрольных сумм SHA256SUMS.txt"
(
  cd "${OUT_DIR}"
  rm -f SHA256SUMS.txt
  find windows ubuntu opensuse -type f | sort | xargs -r sha256sum > SHA256SUMS.txt
)

cat "${OUT_DIR}/SHA256SUMS.txt"
