#!/bin/sh
set -e

if command -v systemctl >/dev/null 2>&1; then
  systemctl stop deskport-agent.service >/dev/null 2>&1 || true
  systemctl disable deskport-agent.service >/dev/null 2>&1 || true
  systemctl daemon-reload >/dev/null 2>&1 || true
fi
