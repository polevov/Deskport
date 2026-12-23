#!/bin/sh
set -e

if ! id -u deskport >/dev/null 2>&1; then
  if command -v useradd >/dev/null 2>&1; then
    useradd --system --home-dir /var/lib/deskport --shell /usr/sbin/nologin deskport 2>/dev/null || \
      useradd --system --home-dir /var/lib/deskport --shell /sbin/nologin deskport 2>/dev/null || true
  fi
fi

mkdir -p /etc/deskport /var/lib/deskport /var/lib/deskport/relay
chmod 750 /etc/deskport /var/lib/deskport /var/lib/deskport/relay

if [ ! -f /etc/deskport/server.env ] && [ -f /etc/deskport/server.env.example ]; then
  cp /etc/deskport/server.env.example /etc/deskport/server.env
  chmod 600 /etc/deskport/server.env
fi

if id -u deskport >/dev/null 2>&1; then
  chown -R deskport:deskport /var/lib/deskport || true
  chown root:deskport /etc/deskport || true
  if [ -f /etc/deskport/server.env ]; then
    chown root:deskport /etc/deskport/server.env || true
    chmod 640 /etc/deskport/server.env || true
  fi
fi

if command -v systemctl >/dev/null 2>&1; then
  systemctl daemon-reload >/dev/null 2>&1 || true
  systemctl enable deskport-hbbs.service deskport-hbbr.service deskport-server.service >/dev/null 2>&1 || true
  systemctl restart deskport-hbbs.service deskport-hbbr.service >/dev/null 2>&1 || true
fi

if [ -f /var/lib/deskport/relay/id_ed25519.pub ]; then
  echo "Deskport Relay Key (/var/lib/deskport/relay/id_ed25519.pub):"
  cat /var/lib/deskport/relay/id_ed25519.pub
  echo ""
fi
