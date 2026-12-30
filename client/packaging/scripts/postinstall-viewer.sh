#!/bin/sh
set -e

DESKTOP_FILE="/usr/share/applications/deskport-viewer.desktop"
SERVER_URL="${DESKPORT_SERVER_URL:-}"
INSECURE_TLS="${DESKPORT_INSECURE_TLS:-${DESKPORT_INSECURE_SKIP_VERIFY:-}}"

# Обновляем параметры запуска в ярлыке, если переданы переменные окружения при установке
if [ -f "$DESKTOP_FILE" ] && { [ -n "$SERVER_URL" ] || [ -n "$INSECURE_TLS" ]; }; then
  if command -v python3 >/dev/null 2>&1; then
    SERVER_URL="$SERVER_URL" INSECURE_TLS="$INSECURE_TLS" python3 - "$DESKTOP_FILE" <<'PYEOF'
import os, shlex, sys
path = sys.argv[1]
with open(path, "r", encoding="utf-8") as f:
    lines = f.readlines()

new_server = os.environ.get("SERVER_URL", "").strip()
new_insecure = os.environ.get("INSECURE_TLS", "").strip().lower()

def escape_desktop(val):
    return (val.replace("\\", "\\\\")
               .replace('"', '\\"')
               .replace("$", "\\$")
               .replace("`", "\\`")
               .replace(chr(37), chr(37) * 2))

out = []
for line in lines:
    if line.startswith("Exec="):
        cmd = line[len("Exec="):].strip()
        try:
            parts = shlex.split(cmd)
        except Exception:
            parts = ["/usr/bin/deskport-vnc-viewer", "--gui"]
        exe = parts[0] if parts else "/usr/bin/deskport-vnc-viewer"
        cur_server = ""
        cur_insecure = None
        i = 1
        while i < len(parts):
            p = parts[i]
            if p == "--server" and i + 1 < len(parts):
                cur_server = parts[i + 1]
                i += 2
                continue
            if p.startswith("--server="):
                cur_server = p.split("=", 1)[1]
            elif p == "--insecure":
                cur_insecure = True
            elif p.startswith("--insecure="):
                v = p.split("=", 1)[1].lower()
                cur_insecure = v in ("1", "true", "yes", "on")
            i += 1
        if new_server:
            cur_server = new_server
        if new_insecure in ("1", "true", "yes", "on", "y", "д", "да"):
            cur_insecure = True
        elif new_insecure in ("0", "false", "no", "off", "n", "н", "нет"):
            cur_insecure = False
        args = [exe, "--gui"]
        if cur_server:
            args.extend(["--server", '"' + escape_desktop(cur_server) + '"'])
        if cur_insecure is not None:
            args.append("--insecure=" + ("true" if cur_insecure else "false"))
        out.append("Exec=" + " ".join(args) + "\n")
    else:
        out.append(line)

with open(path, "w", encoding="utf-8") as f:
    f.writelines(out)
PYEOF
  elif [ -n "$SERVER_URL" ]; then
    ESCAPED_URL="$(printf '%s' "$SERVER_URL" | tr -d '\r\n' | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g' -e 's/\$/\\$/g' -e 's/`/\\`/g' -e 's/[&|]/\\&/g')"
    INSECURE_ARG=""
    case "$(printf '%s' "$INSECURE_TLS" | tr '[:upper:]' '[:lower:]')" in
      1|true|yes|on|y) INSECURE_ARG=" --insecure=true" ;;
      0|false|no|off|n) INSECURE_ARG=" --insecure=false" ;;
    esac
    sed -i "s|^Exec=.*|Exec=/usr/bin/deskport-vnc-viewer --gui --server \"${ESCAPED_URL}\"${INSECURE_ARG}|" "$DESKTOP_FILE"
  fi
fi

if command -v update-desktop-database >/dev/null 2>&1; then
  update-desktop-database /usr/share/applications >/dev/null 2>&1 || true
fi
if command -v gtk-update-icon-cache >/dev/null 2>&1; then
  gtk-update-icon-cache -f -t /usr/share/icons/hicolor >/dev/null 2>&1 || true
fi
exit 0
