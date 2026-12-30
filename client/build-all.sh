#!/usr/bin/env bash
set -euo pipefail

VERSION="${VERSION:-2.0.0.2}"
BUILD_DATE="${BUILD_DATE:-$(date -u +%Y-%m-%dT%H:%M:%SZ)}"
DEFAULT_SERVER_URL="${DEFAULT_SERVER_URL:-https://deskport.corp.local}"
DEFAULT_VNC_PORT="${DEFAULT_VNC_PORT:-5950}"
DEFAULT_GROUP_CODE="${DEFAULT_GROUP_CODE:-}"
DEFAULT_TAGS="${DEFAULT_TAGS:-workstation}"
DEFAULT_HEARTBEAT_INTERVAL="${DEFAULT_HEARTBEAT_INTERVAL:-60}"
DEFAULT_CA_CERT_PATH="${DEFAULT_CA_CERT_PATH:-}"
DEFAULT_INSECURE_SKIP_VERIFY="${DEFAULT_INSECURE_SKIP_VERIFY:-false}"
DEFAULT_SILENT_MODE="${DEFAULT_SILENT_MODE:-true}"
DEFAULT_ADMIN_PASSWORD_HASH="${DEFAULT_ADMIN_PASSWORD_HASH:-}"
TARGETS="${TARGETS:-all}"
OUT_DIR="${OUT_DIR:-/out}"

parse_bool() {
  case "$(printf '%s' "$1" | tr '[:upper:]' '[:lower:]')" in
    1|true|yes|on) printf 'true' ;;
    *) printf 'false' ;;
  esac
}

json_escape() {
  printf '%s' "$1" | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g' -e 's/\t/\\t/g' -e 's/\r/\\r/g' | tr '\n' ' '
}

ld_escape() {
  printf '%s' "$1" | tr -d "'" | tr '\r\n' '  '
}

desktop_exec_escape() {
  printf '%s' "$1" | tr -d '\r\n' | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g' -e 's/\$/\\$/g' -e 's/`/\\`/g' -e 's/%/%%/g'
}

if ! printf '%s' "${DEFAULT_VNC_PORT}" | grep -Eq '^[0-9]+$' || [ "${DEFAULT_VNC_PORT}" -lt 1 ] || [ "${DEFAULT_VNC_PORT}" -gt 65535 ]; then
  echo "ПРЕДУПРЕЖДЕНИЕ: некорректный DEFAULT_VNC_PORT='${DEFAULT_VNC_PORT}', используется 5950" >&2
  DEFAULT_VNC_PORT="5950"
fi
if ! printf '%s' "${DEFAULT_HEARTBEAT_INTERVAL}" | grep -Eq '^[0-9]+$' || [ "${DEFAULT_HEARTBEAT_INTERVAL}" -lt 10 ]; then
  echo "ПРЕДУПРЕЖДЕНИЕ: некорректный DEFAULT_HEARTBEAT_INTERVAL='${DEFAULT_HEARTBEAT_INTERVAL}', используется 60" >&2
  DEFAULT_HEARTBEAT_INTERVAL="60"
fi

INSECURE_BOOL="$(parse_bool "${DEFAULT_INSECURE_SKIP_VERIFY}")"
SILENT_BOOL="$(parse_bool "${DEFAULT_SILENT_MODE}")"
INSECURE_NUM="0"
if [ "${INSECURE_BOOL}" = "true" ]; then
  INSECURE_NUM="1"
fi

SRC_DIR="/src"
WORK_DIR="/tmp/deskport-build"

rm -rf "${WORK_DIR}"
mkdir -p "${WORK_DIR}/bin" "${OUT_DIR}/windows" "${OUT_DIR}/ubuntu" "${OUT_DIR}/opensuse"

AGENT_LDFLAGS="-s -w \
  -X 'main.Version=$(ld_escape "${VERSION}")' \
  -X 'main.BuildDate=$(ld_escape "${BUILD_DATE}")' \
  -X 'main.DefaultServerURL=$(ld_escape "${DEFAULT_SERVER_URL}")' \
  -X 'main.DefaultVNCPort=$(ld_escape "${DEFAULT_VNC_PORT}")' \
  -X 'main.DefaultGroupCode=$(ld_escape "${DEFAULT_GROUP_CODE}")' \
  -X 'main.DefaultTags=$(ld_escape "${DEFAULT_TAGS}")' \
  -X 'main.DefaultHeartbeatInterval=$(ld_escape "${DEFAULT_HEARTBEAT_INTERVAL}")' \
  -X 'main.DefaultCACertPath=$(ld_escape "${DEFAULT_CA_CERT_PATH}")' \
  -X 'main.DefaultInsecureSkipVerify=${INSECURE_BOOL}' \
  -X 'main.DefaultSilentMode=${SILENT_BOOL}' \
  -X 'main.DefaultAdminPasswordHash=$(ld_escape "${DEFAULT_ADMIN_PASSWORD_HASH}")'"

VIEWER_LDFLAGS="-s -w \
  -X 'main.Version=$(ld_escape "${VERSION}")' \
  -X 'main.DefaultServerURL=$(ld_escape "${DEFAULT_SERVER_URL}")' \
  -X 'main.DefaultInsecureSkipVerify=${INSECURE_BOOL}'"

VIEWER_WIN_LDFLAGS="-H=windowsgui ${VIEWER_LDFLAGS}"

# Генерируем agent.example.json с фактическими значениями сборки,
# чтобы при установке .deb/.rpm/.exe не перезаписывать вшитые defaults заглушками.
GENERATED_CONFIG="${WORK_DIR}/agent.example.json"
cat > "${GENERATED_CONFIG}" <<EOF
{
  "serverUrl": "$(json_escape "${DEFAULT_SERVER_URL}")",
  "groupCode": "$(json_escape "${DEFAULT_GROUP_CODE}")",
  "vncPort": ${DEFAULT_VNC_PORT},
  "silentMode": ${SILENT_BOOL},
  "incomingOnly": true,
  "tlsEnabled": true,
  "adminSettingsPasswordHash": "$(json_escape "${DEFAULT_ADMIN_PASSWORD_HASH}")",
  "tags": "$(json_escape "${DEFAULT_TAGS}")",
  "heartbeatIntervalSeconds": ${DEFAULT_HEARTBEAT_INTERVAL},
  "caCertPath": "$(json_escape "${DEFAULT_CA_CERT_PATH}")",
  "insecureSkipVerify": ${INSECURE_BOOL}
}
EOF

# Генерируем deskport-viewer.desktop с фактическими значениями сборки
# (serverUrl и insecureSkipVerify), чтобы ярлыки .deb/.rpm/.tar.gz сразу имели нужные defaults.
VIEWER_DESKTOP_ARGS="--gui"
if [ -n "${DEFAULT_SERVER_URL}" ]; then
  VIEWER_DESKTOP_ARGS="${VIEWER_DESKTOP_ARGS} --server \"$(desktop_exec_escape "${DEFAULT_SERVER_URL}")\""
fi
VIEWER_DESKTOP_ARGS="${VIEWER_DESKTOP_ARGS} --insecure=${INSECURE_BOOL}"

GENERATED_VIEWER_DESKTOP="${WORK_DIR}/deskport-viewer.desktop"
cat > "${GENERATED_VIEWER_DESKTOP}" <<EOF
[Desktop Entry]
Version=1.0
Type=Application
Name=Deskport
Name[ru]=Дескпорт
GenericName=Remote Desktop Client
GenericName[ru]=Клиент удалённого рабочего стола
Comment=Корпоративный удалённый доступ Дескпорт (VNC/RFB TLS 1.3)
Comment[ru]=Корпоративный удалённый доступ Дескпорт (VNC/RFB TLS 1.3)
Exec=/usr/bin/deskport-vnc-viewer ${VIEWER_DESKTOP_ARGS}
TryExec=/usr/bin/deskport-vnc-viewer
Icon=deskport-viewer
Terminal=false
StartupNotify=true
StartupWMClass=deskport-viewer
Categories=Network;RemoteAccess;
Keywords=vnc;rfb;remote;desktop;deskport;дескпорт;удалённый;доступ;
EOF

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

compile_go() {
  local goos="$1"
  local goarch="$2"
  local pkg="$3"
  local ldflags="$4"
  local out_file="$5"
  if [ -f "${out_file}" ]; then
    return 0
  fi
  echo "==> Компиляция Go: GOOS=${goos} GOARCH=${goarch} ${pkg} -> $(basename "${out_file}")"
  (
    cd "${SRC_DIR}"
    CGO_ENABLED=0 GOOS="${goos}" GOARCH="${goarch}" \
      go build -trimpath -ldflags "${ldflags}" -o "${out_file}" "${pkg}"
  )
}

build_windows() {
  local goarch="$1"   # amd64 | 386
  local label="$2"    # x64 | x32
  local agent_bin="${WORK_DIR}/bin/deskport-agent-windows-${label}.exe"
  local viewer_bin="${WORK_DIR}/bin/deskport-vnc-viewer-windows-${label}.exe"

  compile_go windows "${goarch}" "." "${AGENT_LDFLAGS}" "${agent_bin}"
  compile_go windows "${goarch}" "./cmd/viewer" "${VIEWER_WIN_LDFLAGS}" "${viewer_bin}"

  local stage="${WORK_DIR}/win-${label}"
  mkdir -p "${stage}"
  cp "${agent_bin}" "${stage}/deskport-agent.exe"
  cp "${viewer_bin}" "${stage}/deskport-vnc-viewer.exe"
  cp "${GENERATED_CONFIG}" "${stage}/agent.example.json"
  cp "${SRC_DIR}/packaging/windows/install-service.ps1" "${stage}/install-service.ps1"
  cp "${SRC_DIR}/packaging/windows/uninstall-service.ps1" "${stage}/uninstall-service.ps1"

  local zip_out="${OUT_DIR}/windows/deskport-vnc-agent-${VERSION}-windows-${label}.zip"
  (cd "${stage}" && zip -q -r "${zip_out}" .)
  echo "    [+] ${zip_out}"

  cp "${agent_bin}" "${OUT_DIR}/windows/deskport-vnc-agent-${VERSION}-windows-${label}.exe"
  cp "${viewer_bin}" "${OUT_DIR}/windows/deskport-vnc-viewer-${VERSION}-windows-${label}.exe"

  local setup_out="${OUT_DIR}/windows/deskport-vnc-agent-${VERSION}-windows-${label}-setup.exe"
  (
    cd "${SRC_DIR}"
    makensis -V2 \
      -DAPP_VERSION="${VERSION}" \
      -DARCH_LABEL="${label}" \
      -DDEFAULT_SERVER_URL="${DEFAULT_SERVER_URL}" \
      -DDEFAULT_VNC_PORT="${DEFAULT_VNC_PORT}" \
      -DDEFAULT_GROUP_CODE="${DEFAULT_GROUP_CODE}" \
      -DDEFAULT_INSECURE_FLAG="${INSECURE_NUM}" \
      -DCONFIG_EXAMPLE_FILE="${GENERATED_CONFIG}" \
      -DBINARY_FILE="${agent_bin}" \
      -DOUT_FILE="${setup_out}" \
      packaging/windows/deskport-installer.nsi
  )
  echo "    [+] ${setup_out}"

  local viewer_setup_out="${OUT_DIR}/windows/deskport-vnc-viewer-${VERSION}-windows-${label}-setup.exe"
  (
    cd "${SRC_DIR}"
    makensis -V2 \
      -DAPP_VERSION="${VERSION}" \
      -DARCH_LABEL="${label}" \
      -DDEFAULT_SERVER_URL="${DEFAULT_SERVER_URL}" \
      -DDEFAULT_INSECURE_FLAG="${INSECURE_NUM}" \
      -DBINARY_FILE="${viewer_bin}" \
      -DOUT_FILE="${viewer_setup_out}" \
      packaging/windows/deskport-viewer-installer.nsi
  )
  echo "    [+] ${viewer_setup_out}"
}

build_ubuntu_deb() {
  local goarch="$1"
  local deb_arch="$2"
  local label="$3"
  local agent_bin="${WORK_DIR}/bin/deskport-agent-linux-${label}"
  local viewer_bin="${WORK_DIR}/bin/deskport-vnc-viewer-linux-${label}"

  compile_go linux "${goarch}" "." "${AGENT_LDFLAGS}" "${agent_bin}"
  compile_go linux "${goarch}" "./cmd/viewer" "${VIEWER_LDFLAGS}" "${viewer_bin}"

  local pkg_root="${WORK_DIR}/deb-${deb_arch}"
  mkdir -p \
    "${pkg_root}/DEBIAN" \
    "${pkg_root}/usr/bin" \
    "${pkg_root}/etc/deskport" \
    "${pkg_root}/lib/systemd/system" \
    "${pkg_root}/var/lib/deskport"

  install -m 0755 "${agent_bin}" "${pkg_root}/usr/bin/deskport-agent"
  install -m 0644 "${GENERATED_CONFIG}" "${pkg_root}/etc/deskport/agent.example.json"
  install -m 0644 "${SRC_DIR}/packaging/deskport-agent.service" "${pkg_root}/lib/systemd/system/deskport-agent.service"
  install -m 0755 "${SRC_DIR}/packaging/scripts/postinstall.sh" "${pkg_root}/DEBIAN/postinst"
  install -m 0755 "${SRC_DIR}/packaging/scripts/preremove.sh" "${pkg_root}/DEBIAN/prerm"

  cat > "${pkg_root}/DEBIAN/control" <<EOF
Package: deskport-agent
Version: ${VERSION}
Section: net
Priority: optional
Architecture: ${deb_arch}
Maintainer: Deskport Infrastructure Team <infra@corp.local>
Description: Deskport Corporate LAN VNC/RFB Host Agent (${label})
 Lightweight static incoming-only VNC host agent with TLS 1.3 and
 single-use ticket authentication for Ubuntu (${deb_arch}).
EOF

  local deb_out="${OUT_DIR}/ubuntu/deskport-agent_${VERSION}_${deb_arch}.deb"
  dpkg-deb --root-owner-group --build "${pkg_root}" "${deb_out}" >/dev/null
  echo "    [+] ${deb_out}"

  # Пакет графического просмотрщика с ярлыком в меню «Интернет» (Categories=Network;RemoteAccess;)
  local vpkg_root="${WORK_DIR}/deb-viewer-${deb_arch}"
  mkdir -p \
    "${vpkg_root}/DEBIAN" \
    "${vpkg_root}/usr/bin" \
    "${vpkg_root}/usr/share/applications" \
    "${vpkg_root}/usr/share/icons/hicolor/scalable/apps"

  install -m 0755 "${viewer_bin}" "${vpkg_root}/usr/bin/deskport-vnc-viewer"
  install -m 0644 "${GENERATED_VIEWER_DESKTOP}" "${vpkg_root}/usr/share/applications/deskport-viewer.desktop"
  install -m 0644 "${SRC_DIR}/cmd/viewer/deskport-viewer.svg" "${vpkg_root}/usr/share/icons/hicolor/scalable/apps/deskport-viewer.svg"
  install -m 0755 "${SRC_DIR}/packaging/scripts/postinstall-viewer.sh" "${vpkg_root}/DEBIAN/postinst"
  install -m 0755 "${SRC_DIR}/packaging/scripts/postinstall-viewer.sh" "${vpkg_root}/DEBIAN/postrm"

  cat > "${vpkg_root}/DEBIAN/control" <<EOF
Package: deskport-viewer
Version: ${VERSION}
Section: net
Priority: optional
Architecture: ${deb_arch}
Maintainer: Deskport Infrastructure Team <infra@corp.local>
Description: Deskport Corporate LAN VNC/RFB Operator Viewer (${label})
 Desktop viewer with login screen, unified search (FIO, IP, host, inventory)
 and built-in TLS 1.3 RFB client for Ubuntu (${deb_arch}).
EOF

  local vdeb_out="${OUT_DIR}/ubuntu/deskport-viewer_${VERSION}_${deb_arch}.deb"
  dpkg-deb --root-owner-group --build "${vpkg_root}" "${vdeb_out}" >/dev/null
  echo "    [+] ${vdeb_out}"

  cp "${viewer_bin}" "${OUT_DIR}/ubuntu/deskport-vnc-viewer-${VERSION}-linux-${label}"

  local tar_out="${OUT_DIR}/ubuntu/deskport-agent-${VERSION}-ubuntu-${label}.tar.gz"
  tar -czf "${tar_out}" \
    -C "${WORK_DIR}/bin" "deskport-agent-linux-${label}" "deskport-vnc-viewer-linux-${label}" \
    -C "${WORK_DIR}" agent.example.json deskport-viewer.desktop \
    -C "${SRC_DIR}/packaging" deskport-agent.service \
    -C "${SRC_DIR}/packaging/linux" install-viewer.sh \
    -C "${SRC_DIR}/cmd/viewer" deskport-viewer.svg
  echo "    [+] ${tar_out}"
}

build_opensuse_rpm() {
  local goarch="$1"
  local rpm_arch="$2"
  local label="$3"
  local agent_bin="${WORK_DIR}/bin/deskport-agent-linux-${label}"
  local viewer_bin="${WORK_DIR}/bin/deskport-vnc-viewer-linux-${label}"

  compile_go linux "${goarch}" "." "${AGENT_LDFLAGS}" "${agent_bin}"
  compile_go linux "${goarch}" "./cmd/viewer" "${VIEWER_LDFLAGS}" "${viewer_bin}"

  local rpm_top="${WORK_DIR}/rpm-${rpm_arch}"
  mkdir -p "${rpm_top}"/{BUILD,RPMS,SOURCES,SPECS,SRPMS}

  cp "${agent_bin}" "${rpm_top}/SOURCES/deskport-agent"
  cp "${GENERATED_CONFIG}" "${rpm_top}/SOURCES/agent.example.json"
  cp "${SRC_DIR}/packaging/deskport-agent.service" "${rpm_top}/SOURCES/deskport-agent.service"
  cp "${viewer_bin}" "${rpm_top}/SOURCES/deskport-vnc-viewer"
  cp "${GENERATED_VIEWER_DESKTOP}" "${rpm_top}/SOURCES/deskport-viewer.desktop"
  cp "${SRC_DIR}/cmd/viewer/deskport-viewer.svg" "${rpm_top}/SOURCES/deskport-viewer.svg"

  local post_script preremove_script viewer_post_script
  post_script="$(cat "${SRC_DIR}/packaging/scripts/postinstall.sh")"
  preremove_script="$(cat "${SRC_DIR}/packaging/scripts/preremove.sh")"
  viewer_post_script="$(cat "${SRC_DIR}/packaging/scripts/postinstall-viewer.sh")"

  cat > "${rpm_top}/SPECS/deskport-agent.spec" <<EOF
%global debug_package %{nil}
%global __os_install_post %{nil}
%define _build_id_links none

Name:           deskport-agent
Version:        ${VERSION}
Release:        1
Summary:        Deskport Corporate LAN VNC/RFB Host Agent (${label})
License:        GPL-3.0-or-later
BuildArch:      ${rpm_arch}
AutoReqProv:    no

%description
Lightweight static incoming-only VNC host agent with TLS 1.3 and
single-use ticket authentication for openSUSE (${rpm_arch}).

%install
mkdir -p %{buildroot}/usr/bin
mkdir -p %{buildroot}/etc/deskport
mkdir -p %{buildroot}/usr/lib/systemd/system
mkdir -p %{buildroot}/var/lib/deskport
install -m 0755 %{_sourcedir}/deskport-agent %{buildroot}/usr/bin/deskport-agent
install -m 0644 %{_sourcedir}/agent.example.json %{buildroot}/etc/deskport/agent.example.json
install -m 0644 %{_sourcedir}/deskport-agent.service %{buildroot}/usr/lib/systemd/system/deskport-agent.service

%files
%attr(0755, root, root) /usr/bin/deskport-agent
%attr(0644, root, root) /etc/deskport/agent.example.json
%attr(0644, root, root) /usr/lib/systemd/system/deskport-agent.service
%dir %attr(0750, root, root) /etc/deskport
%dir %attr(0750, root, root) /var/lib/deskport

%post
${post_script}

%preun
if [ "\$1" -eq 0 ]; then
${preremove_script}
fi
EOF

  cat > "${rpm_top}/SPECS/deskport-viewer.spec" <<EOF
%global debug_package %{nil}
%global __os_install_post %{nil}
%define _build_id_links none

Name:           deskport-viewer
Version:        ${VERSION}
Release:        1
Summary:        Deskport Corporate LAN VNC/RFB Operator Viewer (${label})
License:        GPL-3.0-or-later
BuildArch:      ${rpm_arch}
AutoReqProv:    no

%description
Desktop viewer with login screen, unified search (FIO, IP, host, inventory)
and built-in TLS 1.3 RFB client for openSUSE (${rpm_arch}).

%install
mkdir -p %{buildroot}/usr/bin
mkdir -p %{buildroot}/usr/share/applications
mkdir -p %{buildroot}/usr/share/icons/hicolor/scalable/apps
install -m 0755 %{_sourcedir}/deskport-vnc-viewer %{buildroot}/usr/bin/deskport-vnc-viewer
install -m 0644 %{_sourcedir}/deskport-viewer.desktop %{buildroot}/usr/share/applications/deskport-viewer.desktop
install -m 0644 %{_sourcedir}/deskport-viewer.svg %{buildroot}/usr/share/icons/hicolor/scalable/apps/deskport-viewer.svg

%files
%attr(0755, root, root) /usr/bin/deskport-vnc-viewer
%attr(0644, root, root) /usr/share/applications/deskport-viewer.desktop
%attr(0644, root, root) /usr/share/icons/hicolor/scalable/apps/deskport-viewer.svg

%post
${viewer_post_script}

%postun
${viewer_post_script}
EOF

  local rpm_rc_args=()
  if [ "${rpm_arch}" != "$(uname -m)" ]; then
    local host_arch
    host_arch="$(uname -m)"
    cat > "${rpm_top}/rpmrc" <<EOF
buildarch_compat: ${host_arch}: ${host_arch} amd64 ia32e em64t athlon i686 i586 i486 i386 noarch
arch_compat: ${host_arch}: ${host_arch} amd64 ia32e em64t athlon i686 i586 i486 i386 noarch
buildarch_compat: ${rpm_arch}: ${rpm_arch} i486 i386 noarch
arch_compat: ${rpm_arch}: ${rpm_arch} i486 i386 noarch
EOF
    rpm_rc_args=(--rcfile "/usr/lib/rpm/rpmrc:${rpm_top}/rpmrc")
  fi

  rpmbuild --quiet \
    "${rpm_rc_args[@]}" \
    --define "_topdir ${rpm_top}" \
    --target "${rpm_arch}-suse-linux" \
    -bb "${rpm_top}/SPECS/deskport-agent.spec"

  local built_rpm
  built_rpm="$(find "${rpm_top}/RPMS" -name "deskport-agent-*.rpm" | head -n 1)"
  local rpm_out="${OUT_DIR}/opensuse/deskport-agent-${VERSION}-1.opensuse.${rpm_arch}.rpm"
  cp "${built_rpm}" "${rpm_out}"
  echo "    [+] ${rpm_out}"

  rpmbuild --quiet \
    "${rpm_rc_args[@]}" \
    --define "_topdir ${rpm_top}" \
    --target "${rpm_arch}-suse-linux" \
    -bb "${rpm_top}/SPECS/deskport-viewer.spec"

  local built_vrpm
  built_vrpm="$(find "${rpm_top}/RPMS" -name "deskport-viewer-*.rpm" | head -n 1)"
  local vrpm_out="${OUT_DIR}/opensuse/deskport-viewer-${VERSION}-1.opensuse.${rpm_arch}.rpm"
  cp "${built_vrpm}" "${vrpm_out}"
  echo "    [+] ${vrpm_out}"

  cp "${viewer_bin}" "${OUT_DIR}/opensuse/deskport-vnc-viewer-${VERSION}-linux-${label}"

  local tar_out="${OUT_DIR}/opensuse/deskport-agent-${VERSION}-opensuse-${label}.tar.gz"
  tar -czf "${tar_out}" \
    -C "${WORK_DIR}/bin" "deskport-agent-linux-${label}" "deskport-vnc-viewer-linux-${label}" \
    -C "${WORK_DIR}" agent.example.json deskport-viewer.desktop \
    -C "${SRC_DIR}/packaging" deskport-agent.service \
    -C "${SRC_DIR}/packaging/linux" install-viewer.sh \
    -C "${SRC_DIR}/cmd/viewer" deskport-viewer.svg
  echo "    [+] ${tar_out}"
}

echo "================================================================"
echo " Сборка VNC-агента и просмотрщика Дескпорт v${VERSION}"
echo " Цели: ${TARGETS}"
echo " Сервер: ${DEFAULT_SERVER_URL} | Порт VNC: ${DEFAULT_VNC_PORT}"
echo " Группа: ${DEFAULT_GROUP_CODE:-<не задана>} | Теги: ${DEFAULT_TAGS:-<пусто>}"
echo " Heartbeat: ${DEFAULT_HEARTBEAT_INTERVAL} с | Silent: ${SILENT_BOOL} | Insecure TLS: ${INSECURE_BOOL}"
if [ -n "${DEFAULT_CA_CERT_PATH}" ]; then
  echo " CA-сертификат: ${DEFAULT_CA_CERT_PATH}"
fi
if [ -n "${DEFAULT_ADMIN_PASSWORD_HASH}" ]; then
  echo " Хэш пароля настроек: <задан>"
fi
echo "================================================================"

should_build "windows-x64"  && build_windows amd64 x64
should_build "windows-x32"  && build_windows 386 x32
should_build "ubuntu-x64"   && build_ubuntu_deb amd64 amd64 x64
should_build "ubuntu-x32"   && build_ubuntu_deb 386 i386 x32
should_build "opensuse-x64" && build_opensuse_rpm amd64 x86_64 x64
should_build "opensuse-x32" && build_opensuse_rpm 386 i586 x32

echo "==> Генерация SHA256SUMS.txt"
(
  cd "${OUT_DIR}"
  rm -f SHA256SUMS.txt
  find windows ubuntu opensuse -type f | sort | xargs -r sha256sum > SHA256SUMS.txt
)

cat "${OUT_DIR}/SHA256SUMS.txt"
