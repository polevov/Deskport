//go:build !windows

package main

import (
	"errors"
	"fmt"
	"log"
	"net"
	"os"
	"os/exec"
	"strings"
	"sync"
)

const indicatorGtkScript = `import os, sys, socket, json, threading, gi
gi.require_version('Gtk', '3.0')
from gi.repository import Gtk, Gdk, GLib, Pango

addr, port = sys.argv[1], int(sys.argv[2])
token = os.environ.get('DESKPORT_INDICATOR_TOKEN', '')
try:
    sock = socket.create_connection((addr, port), timeout=5)
    sock.settimeout(None)
except Exception:
    sys.exit(1)

def send(obj):
    try:
        sock.sendall((json.dumps(obj, ensure_ascii=False) + '\n').encode('utf-8'))
    except Exception:
        pass

send({'type': 'auth', 'token': token})

win = Gtk.Window(type=Gtk.WindowType.TOPLEVEL)
win.set_title('Дескпорт')
win.set_decorated(False)
win.set_keep_above(True)
win.set_skip_taskbar_hint(True)
win.set_skip_pager_hint(True)
win.set_accept_focus(False)
win.set_resizable(False)
try:
    win.set_type_hint(Gdk.WindowTypeHint.UTILITY)
except Exception:
    pass
win.connect('delete-event', lambda *a: True)
win.connect('destroy', lambda *a: Gtk.main_quit())

css = b'''
window { background-color: #0f172a; border: 1px solid #2a3b4b; }
label#dot { font-size: 12pt; }
label#status { color: #ffffff; font-family: "Segoe UI", "Noto Sans", sans-serif; font-size: 9pt; font-weight: 600; }
button { border: none; border-radius: 3px; padding: 3px 10px; color: #ffffff; font-size: 8pt; font-weight: 500; min-height: 0; min-width: 0; box-shadow: none; text-shadow: none; background-image: none; }
button.endbtn { background-color: #dc2626; }
button.endbtn:hover { background-color: #b91c1c; }
button.allowbtn { background-color: #059669; }
button.allowbtn:hover { background-color: #047857; }
button.rejectbtn { background-color: #334155; }
button.rejectbtn:hover { background-color: #1e293b; }
'''
provider = Gtk.CssProvider()
provider.load_from_data(css)
Gtk.StyleContext.add_provider_for_screen(Gdk.Screen.get_default(), provider, Gtk.STYLE_PROVIDER_PRIORITY_APPLICATION)

box = Gtk.Box(orientation=Gtk.Orientation.HORIZONTAL, spacing=8)
box.set_margin_start(12)
box.set_margin_end(10)
box.set_margin_top(4)
box.set_margin_bottom(4)
win.add(box)

dot = Gtk.Label()
dot.set_name('dot')
dot.set_valign(Gtk.Align.CENTER)
box.pack_start(dot, False, False, 0)

status = Gtk.Label()
status.set_name('status')
status.set_ellipsize(Pango.EllipsizeMode.END)
status.set_single_line_mode(True)
status.set_halign(Gtk.Align.START)
status.set_valign(Gtk.Align.CENTER)
box.pack_start(status, True, True, 0)

btn_allow = Gtk.Button(label='Разрешить')
btn_allow.get_style_context().add_class('allowbtn')
btn_allow.set_valign(Gtk.Align.CENTER)
box.pack_start(btn_allow, False, False, 0)

btn_reject = Gtk.Button(label='Отклонить')
btn_reject.get_style_context().add_class('rejectbtn')
btn_reject.set_valign(Gtk.Align.CENTER)
box.pack_start(btn_reject, False, False, 0)

btn_end = Gtk.Button(label='Завершить')
btn_end.get_style_context().add_class('endbtn')
btn_end.set_valign(Gtk.Align.CENTER)
box.pack_start(btn_end, False, False, 0)

btn_allow.connect('clicked', lambda *a: send({'type': 'approve'}))
btn_reject.connect('clicked', lambda *a: send({'type': 'reject'}))
btn_end.connect('clicked', lambda *a: send({'type': 'disconnect'}))

shown = False

def set_dot(color):
    dot.set_markup('<span foreground="%s">●</span>' % color)

def apply_state(msg):
    global shown
    mode = msg.get('mode', 'active')
    can_control = bool(msg.get('canControl'))
    if mode == 'approval':
        operator = msg.get('operator') or ''
        mode_label = 'управление' if can_control else 'только просмотр'
        status.set_text('Подключение: %s · %s' % (operator, mode_label))
        set_dot('#f59e0b')
        btn_allow.show()
        btn_reject.show()
        btn_end.hide()
        width = 540
    elif mode == 'locked':
        status.set_text('Ввод заблокирован')
        set_dot('#f59e0b')
        btn_allow.hide()
        btn_reject.hide()
        btn_end.hide()
        width = 210
    else:
        status.set_text('Удалённое управление' if can_control else 'Удалённый просмотр')
        set_dot('#34d399')
        btn_allow.hide()
        btn_reject.hide()
        if can_control:
            btn_end.show()
            width = 312
        else:
            btn_end.hide()
            width = 230
    win.set_size_request(width, 42)
    win.resize(width, 42)
    screen = Gdk.Screen.get_default()
    monitor = screen.get_primary_monitor()
    wa = screen.get_monitor_workarea(monitor)
    win.move(wa.x + wa.width - width - 12, wa.y + wa.height - 42 - 12)
    win.show()
    shown = True
    return False

def quit_app():
    Gtk.main_quit()
    return False

def reader():
    buf = b''
    while True:
        try:
            data = sock.recv(4096)
        except Exception:
            break
        if not data:
            break
        buf += data
        while b'\n' in buf:
            line, buf = buf.split(b'\n', 1)
            if not line.strip():
                continue
            try:
                msg = json.loads(line.decode('utf-8'))
            except Exception:
                continue
            typ = msg.get('type')
            if typ == 'state':
                GLib.idle_add(lambda m=msg: apply_state(m))
            elif typ == 'close':
                GLib.idle_add(quit_app)
                return
    GLib.idle_add(quit_app)

win.show_all()
win.hide()
threading.Thread(target=reader, daemon=True).start()
Gtk.main()
`

func runIndicatorHelper(_addr, _token string) int { return 0 }

// launchIndicatorHelper запускает GTK-окно индикатора в графической сессии пользователя.
func launchIndicatorHelper(addr, token string) (func(), error) {
	sess := discoverLinuxSession()
	if sess.display == "" && sess.waylandDisplay == "" {
		return nil, errors.New("графическая сессия (DISPLAY/WAYLAND_DISPLAY) недоступна")
	}
	bin, err := exec.LookPath("python3")
	if err != nil {
		return nil, fmt.Errorf("python3 не найден: %w", err)
	}
	host, port, err := net.SplitHostPort(addr)
	if err != nil {
		return nil, err
	}
	cmd := exec.Command(bin, "-c", indicatorGtkScript, host, port)
	sess.applyToCmd(cmd)
	if cmd.Env == nil {
		cmd.Env = os.Environ()
	}
	cmd.Env = append(cmd.Env, "DESKPORT_INDICATOR_TOKEN="+token)
	if err := cmd.Start(); err != nil {
		return nil, fmt.Errorf("запуск GTK-индикатора: %w", err)
	}
	var once sync.Once
	go func() {
		if err := cmd.Wait(); err != nil && !strings.Contains(err.Error(), "signal: killed") {
			log.Printf("session-indicator: процесс GTK завершился: %v", err)
		}
	}()
	cleanup := func() {
		once.Do(func() {
			if cmd.Process != nil {
				_ = cmd.Process.Kill()
			}
		})
	}
	return cleanup, nil
}
