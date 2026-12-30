//go:build !windows

package main

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"image"
	"image/draw"
	_ "image/png"
	"log"
	"net/url"
	"os"
	"os/exec"
	"os/user"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

type desktopBackend interface {
	Size() (int, int)
	CaptureBGRA(dst []byte) ([]byte, int, int, error)
	PointerEvent(x, y int, mask byte)
	KeyEvent(down bool, keysym uint32)
	ListMonitors() ([]dpMonitorInfo, int)
	SelectMonitor(index int) (int, int, error)
	SetClipboardFiles(paths []string) error
	GetClipboardFiles() ([]string, error)
	LockScreen() error
	SetLocalInputBlocked(blocked bool) error
	RebootSystem() error
	Close()
}

type diffCaptureBackend interface {
	CaptureBGRADiff(dst []byte) (frame []byte, w, h int, unchanged bool, err error)
}

type linuxSessionInfo struct {
	display        string
	xauthority     string
	waylandDisplay string
	xdgRuntimeDir  string
	dbusAddress    string
	sessionID      string
	username       string
	home           string
	uid            uint32
	gid            uint32
	hasUID         bool
	isWayland      bool
}

func (s linuxSessionInfo) applyToCmd(cmd *exec.Cmd) {
	envMap := make(map[string]string)
	for _, kv := range os.Environ() {
		if idx := strings.IndexByte(kv, '='); idx > 0 {
			envMap[kv[:idx]] = kv[idx+1:]
		}
	}
	if s.display != "" {
		envMap["DISPLAY"] = s.display
	}
	if s.xauthority != "" {
		envMap["XAUTHORITY"] = s.xauthority
	}
	if s.waylandDisplay != "" {
		envMap["WAYLAND_DISPLAY"] = s.waylandDisplay
	}
	if s.xdgRuntimeDir != "" {
		envMap["XDG_RUNTIME_DIR"] = s.xdgRuntimeDir
	}
	if s.dbusAddress != "" {
		envMap["DBUS_SESSION_BUS_ADDRESS"] = s.dbusAddress
	}
	if s.home != "" {
		envMap["HOME"] = s.home
	}
	if s.username != "" {
		envMap["USER"] = s.username
		envMap["LOGNAME"] = s.username
	}
	env := make([]string, 0, len(envMap))
	for k, v := range envMap {
		env = append(env, k+"="+v)
	}
	cmd.Env = env

	if os.Geteuid() == 0 && s.hasUID && s.uid > 0 {
		cmd.SysProcAttr = &syscall.SysProcAttr{
			Credential: &syscall.Credential{
				Uid: s.uid,
				Gid: s.gid,
			},
		}
	}
}

func populateUserMeta(s *linuxSessionInfo) {
	if s.username != "" && !s.hasUID {
		if u, err := user.Lookup(s.username); err == nil {
			if uid, err := strconv.ParseUint(u.Uid, 10, 32); err == nil {
				s.uid = uint32(uid)
				s.hasUID = true
			}
			if gid, err := strconv.ParseUint(u.Gid, 10, 32); err == nil {
				s.gid = uint32(gid)
			}
			if s.home == "" {
				s.home = u.HomeDir
			}
		}
	}
	if s.hasUID && s.xdgRuntimeDir == "" {
		candidate := filepath.Join("/run/user", strconv.FormatUint(uint64(s.uid), 10))
		if st, err := os.Stat(candidate); err == nil && st.IsDir() {
			s.xdgRuntimeDir = candidate
		}
	}
	if s.xdgRuntimeDir != "" && s.dbusAddress == "" {
		bus := filepath.Join(s.xdgRuntimeDir, "bus")
		if _, err := os.Stat(bus); err == nil {
			s.dbusAddress = "unix:path=" + bus
		}
	}
}

func fileExistsNonEmpty(p string) bool {
	if p == "" {
		return false
	}
	st, err := os.Stat(p)
	return err == nil && !st.IsDir() && st.Size() > 0
}

func candidateXAuthFiles(s *linuxSessionInfo) []string {
	var raw []string
	if s.xauthority != "" {
		raw = append(raw, s.xauthority)
	}
	if s.xdgRuntimeDir != "" {
		raw = append(raw, filepath.Join(s.xdgRuntimeDir, "gdm", "Xauthority"))
		if matches, err := filepath.Glob(filepath.Join(s.xdgRuntimeDir, "*auth*")); err == nil {
			raw = append(raw, matches...)
		}
	}
	if s.home != "" {
		raw = append(raw, filepath.Join(s.home, ".Xauthority"))
	}
	if s.display != "" {
		raw = append(raw, filepath.Join("/run/lightdm/root", s.display))
	}
	if matches, err := filepath.Glob("/run/sddm/*"); err == nil {
		raw = append(raw, matches...)
	}
	if matches, err := filepath.Glob("/var/run/sddm/*"); err == nil {
		raw = append(raw, matches...)
	}
	if matches, err := filepath.Glob("/run/user/*/gdm/Xauthority"); err == nil {
		raw = append(raw, matches...)
	}
	if matches, err := filepath.Glob("/run/user/*/.mutter-Xwaylandauth.*"); err == nil {
		raw = append(raw, matches...)
	}
	if matches, err := filepath.Glob("/run/user/*/xauth_*"); err == nil {
		raw = append(raw, matches...)
	}
	raw = append(raw, "/root/.Xauthority")
	if matches, err := filepath.Glob("/home/*/.Xauthority"); err == nil {
		raw = append(raw, matches...)
	}
	seen := make(map[string]bool, len(raw))
	var out []string
	for _, c := range raw {
		if seen[c] || !fileExistsNonEmpty(c) {
			continue
		}
		seen[c] = true
		out = append(out, c)
	}
	return out
}

func findXAuthForSession(s *linuxSessionInfo) string {
	files := candidateXAuthFiles(s)
	if len(files) > 0 {
		return files[0]
	}
	return ""
}

func readProcEnviron(pid string) map[string]string {
	raw, err := os.ReadFile(filepath.Join("/proc", pid, "environ"))
	if err != nil {
		return nil
	}
	out := make(map[string]string)
	for _, part := range bytes.Split(raw, []byte{0}) {
		if idx := bytes.IndexByte(part, '='); idx > 0 {
			out[string(part[:idx])] = string(part[idx+1:])
		}
	}
	return out
}

func readProcUID(pid string) (uid, gid uint32, ok bool) {
	st, err := os.Stat(filepath.Join("/proc", pid))
	if err != nil {
		return 0, 0, false
	}
	if sys, valid := st.Sys().(*syscall.Stat_t); valid {
		return sys.Uid, sys.Gid, true
	}
	return 0, 0, false
}

func discoverFromLoginctl() (linuxSessionInfo, bool) {
	bin, err := exec.LookPath("loginctl")
	if err != nil {
		return linuxSessionInfo{}, false
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	out, err := exec.CommandContext(ctx, bin, "list-sessions", "--no-legend").Output()
	if err != nil {
		return linuxSessionInfo{}, false
	}
	type cand struct {
		score int
		info  linuxSessionInfo
	}
	var cands []cand
	for _, line := range strings.Split(string(out), "\n") {
		fields := strings.Fields(line)
		if len(fields) == 0 {
			continue
		}
		sid := fields[0]
		sctx, scancel := context.WithTimeout(context.Background(), 1500*time.Millisecond)
		showOut, serr := exec.CommandContext(sctx, bin, "show-session", sid,
			"-p", "Name", "-p", "User", "-p", "Display", "-p", "Type",
			"-p", "Active", "-p", "Remote", "-p", "Class", "-p", "State").Output()
		scancel()
		if serr != nil {
			continue
		}
		kv := make(map[string]string)
		for _, l := range strings.Split(string(showOut), "\n") {
			if idx := strings.IndexByte(l, '='); idx > 0 {
				kv[l[:idx]] = strings.TrimSpace(l[idx+1:])
			}
		}
		typ := strings.ToLower(kv["Type"])
		if typ != "x11" && typ != "wayland" {
			continue
		}
		info := linuxSessionInfo{
			sessionID: sid,
			username:  kv["Name"],
			display:   kv["Display"],
			isWayland: typ == "wayland",
		}
		if uid, perr := strconv.ParseUint(kv["User"], 10, 32); perr == nil {
			info.uid = uint32(uid)
			info.hasUID = true
		}
		populateUserMeta(&info)
		if info.isWayland && info.xdgRuntimeDir != "" {
			if matches, gerr := filepath.Glob(filepath.Join(info.xdgRuntimeDir, "wayland-*")); gerr == nil {
				for _, m := range matches {
					if !strings.HasSuffix(m, ".lock") {
						info.waylandDisplay = filepath.Base(m)
						break
					}
				}
			}
		}
		score := 0
		if kv["Class"] == "user" {
			score += 100
		}
		if kv["Active"] == "yes" {
			score += 50
		}
		if kv["State"] == "active" {
			score += 20
		}
		if kv["Remote"] == "no" {
			score += 15
		}
		if typ == "x11" {
			score += 5
		}
		cands = append(cands, cand{score: score, info: info})
	}
	if len(cands) == 0 {
		return linuxSessionInfo{}, false
	}
	sort.Slice(cands, func(i, j int) bool { return cands[i].score > cands[j].score })
	best := cands[0].info
	best.xauthority = findXAuthForSession(&best)
	return best, true
}

func discoverFromProc() (linuxSessionInfo, bool) {
	entries, err := os.ReadDir("/proc")
	if err != nil {
		return linuxSessionInfo{}, false
	}
	priorities := map[string]int{
		"gnome-shell":      100,
		"plasmashell":      100,
		"xfce4-session":    95,
		"mate-session":     95,
		"cinnamon-session": 95,
		"cinnamon":         90,
		"lxqt-session":     95,
		"lxsession":        90,
		"fly-wm":           95,
		"sway":             95,
		"Hyprland":         95,
		"kwin_x11":         85,
		"kwin_wayland":     85,
		"mutter":           80,
		"Xwayland":         50,
		"Xorg":             40,
	}
	bestScore := -1
	var best linuxSessionInfo
	for _, e := range entries {
		if !e.IsDir() {
			continue
		}
		pid := e.Name()
		if pid[0] < '0' || pid[0] > '9' {
			continue
		}
		commBytes, err := os.ReadFile(filepath.Join("/proc", pid, "comm"))
		if err != nil {
			continue
		}
		comm := strings.TrimSpace(string(commBytes))
		prio, ok := priorities[comm]
		if !ok {
			continue
		}
		env := readProcEnviron(pid)
		if len(env) == 0 {
			continue
		}
		disp := strings.TrimSpace(env["DISPLAY"])
		wl := strings.TrimSpace(env["WAYLAND_DISPLAY"])
		if disp == "" && wl == "" {
			continue
		}
		score := prio
		if disp != "" {
			score += 10
		}
		if wl != "" {
			score += 5
		}
		uid, gid, hasUID := readProcUID(pid)
		if hasUID && uid >= 1000 {
			score += 20
		}
		if score <= bestScore {
			continue
		}
		info := linuxSessionInfo{
			display:        disp,
			xauthority:     strings.TrimSpace(env["XAUTHORITY"]),
			waylandDisplay: wl,
			xdgRuntimeDir:  strings.TrimSpace(env["XDG_RUNTIME_DIR"]),
			dbusAddress:    strings.TrimSpace(env["DBUS_SESSION_BUS_ADDRESS"]),
			username:       strings.TrimSpace(env["USER"]),
			home:           strings.TrimSpace(env["HOME"]),
			uid:            uid,
			gid:            gid,
			hasUID:         hasUID,
			isWayland:      wl != "" || strings.EqualFold(env["XDG_SESSION_TYPE"], "wayland"),
		}
		populateUserMeta(&info)
		best = info
		bestScore = score
	}
	if bestScore < 0 {
		return linuxSessionInfo{}, false
	}
	best.xauthority = findXAuthForSession(&best)
	return best, true
}

func discoverLinuxSession() linuxSessionInfo {
	envDisp := strings.TrimSpace(os.Getenv("DISPLAY"))
	envWL := strings.TrimSpace(os.Getenv("WAYLAND_DISPLAY"))
	if envDisp != "" || envWL != "" {
		info := linuxSessionInfo{
			display:        envDisp,
			xauthority:     strings.TrimSpace(os.Getenv("XAUTHORITY")),
			waylandDisplay: envWL,
			xdgRuntimeDir:  strings.TrimSpace(os.Getenv("XDG_RUNTIME_DIR")),
			dbusAddress:    strings.TrimSpace(os.Getenv("DBUS_SESSION_BUS_ADDRESS")),
			username:       strings.TrimSpace(os.Getenv("USER")),
			home:           strings.TrimSpace(os.Getenv("HOME")),
			isWayland:      envWL != "" || strings.EqualFold(os.Getenv("XDG_SESSION_TYPE"), "wayland"),
		}
		if uid := os.Geteuid(); uid > 0 {
			info.uid = uint32(uid)
			info.gid = uint32(os.Getegid())
			info.hasUID = true
		}
		populateUserMeta(&info)
		info.xauthority = findXAuthForSession(&info)
		return info
	}

	// Запущены как root/systemd без DISPLAY — ищем активную графическую сессию.
	if info, ok := discoverFromProc(); ok {
		// Если /proc нашёл Xwayland без DISPLAY, но loginctl знает точный Display, дополним.
		if linfo, lok := discoverFromLoginctl(); lok {
			if info.display == "" && linfo.display != "" {
				info.display = linfo.display
			}
			if info.waylandDisplay == "" && linfo.waylandDisplay != "" {
				info.waylandDisplay = linfo.waylandDisplay
			}
			if info.sessionID == "" {
				info.sessionID = linfo.sessionID
			}
			if !info.isWayland && linfo.isWayland {
				info.isWayland = true
			}
			info.xauthority = findXAuthForSession(&info)
		}
		return info
	}

	if info, ok := discoverFromLoginctl(); ok {
		return info
	}

	// Последний резерв: прямой поиск сокетов /tmp/.X11-unix/X* и /run/user/*/wayland-*
	var info linuxSessionInfo
	if socks, err := filepath.Glob("/tmp/.X11-unix/X*"); err == nil && len(socks) > 0 {
		sort.Strings(socks)
		num := strings.TrimPrefix(filepath.Base(socks[0]), "X")
		info.display = ":" + num
	}
	if wlSocks, err := filepath.Glob("/run/user/*/wayland-*"); err == nil {
		for _, ws := range wlSocks {
			if strings.HasSuffix(ws, ".lock") {
				continue
			}
			info.xdgRuntimeDir = filepath.Dir(ws)
			info.waylandDisplay = filepath.Base(ws)
			info.isWayland = true
			uidStr := filepath.Base(info.xdgRuntimeDir)
			if uid, perr := strconv.ParseUint(uidStr, 10, 32); perr == nil {
				info.uid = uint32(uid)
				info.hasUID = true
				if u, uerr := user.LookupId(uidStr); uerr == nil {
					info.username = u.Username
					info.home = u.HomeDir
					if gid, gerr := strconv.ParseUint(u.Gid, 10, 32); gerr == nil {
						info.gid = uint32(gid)
					}
				}
			}
			break
		}
	}
	populateUserMeta(&info)
	info.xauthority = findXAuthForSession(&info)
	return info
}

func decodePPMToBGRA(data []byte, dst []byte) ([]byte, int, int, error) {
	if len(data) < 11 || data[0] != 'P' || data[1] != '6' {
		return nil, 0, 0, errors.New("неподдерживаемый формат PPM (ожидается P6)")
	}
	pos := 2
	readToken := func() (string, error) {
		for pos < len(data) {
			b := data[pos]
			if b == ' ' || b == '\t' || b == '\r' || b == '\n' {
				pos++
				continue
			}
			if b == '#' {
				for pos < len(data) && data[pos] != '\n' {
					pos++
				}
				continue
			}
			break
		}
		start := pos
		for pos < len(data) {
			b := data[pos]
			if b == ' ' || b == '\t' || b == '\r' || b == '\n' || b == '#' {
				break
			}
			pos++
		}
		if pos == start {
			return "", errors.New("неожиданный конец заголовка PPM")
		}
		return string(data[start:pos]), nil
	}
	wTok, err := readToken()
	if err != nil {
		return nil, 0, 0, err
	}
	hTok, err := readToken()
	if err != nil {
		return nil, 0, 0, err
	}
	mTok, err := readToken()
	if err != nil {
		return nil, 0, 0, err
	}
	w, err := strconv.Atoi(wTok)
	if err != nil || w <= 0 {
		return nil, 0, 0, errors.New("некорректная ширина PPM")
	}
	h, err := strconv.Atoi(hTok)
	if err != nil || h <= 0 {
		return nil, 0, 0, errors.New("некорректная высота PPM")
	}
	maxVal, err := strconv.Atoi(mTok)
	if err != nil || maxVal != 255 {
		return nil, 0, 0, fmt.Errorf("неподдерживаемое maxVal PPM: %s", mTok)
	}
	if pos >= len(data) {
		return nil, 0, 0, errors.New("отсутствуют пиксели PPM")
	}
	// После maxVal ровно один пробельный символ.
	pos++
	needRGB := w * h * 3
	if len(data)-pos < needRGB {
		return nil, 0, 0, errors.New("усечённые пиксели PPM")
	}
	total := w * h * 4
	if cap(dst) < total {
		dst = make([]byte, total)
	} else {
		dst = dst[:total]
	}
	src := data[pos:]
	si, di := 0, 0
	pxCount := w * h
	for i := 0; i < pxCount; i++ {
		dst[di+0] = src[si+2] // B
		dst[di+1] = src[si+1] // G
		dst[di+2] = src[si+0] // R
		dst[di+3] = 0xFF      // A
		si += 3
		di += 4
	}
	return dst, w, h, nil
}

func decodePNGToBGRA(data []byte, dst []byte) ([]byte, int, int, error) {
	img, _, err := image.Decode(bytes.NewReader(data))
	if err != nil {
		return nil, 0, 0, err
	}
	b := img.Bounds()
	w, h := b.Dx(), b.Dy()
	if w <= 0 || h <= 0 {
		return nil, 0, 0, errors.New("пустое изображение PNG")
	}
	rgba, ok := img.(*image.RGBA)
	if !ok {
		rgba = image.NewRGBA(image.Rect(0, 0, w, h))
		draw.Draw(rgba, rgba.Bounds(), img, b.Min, draw.Src)
	}
	total := w * h * 4
	if cap(dst) < total {
		dst = make([]byte, total)
	} else {
		dst = dst[:total]
	}
	src := rgba.Pix
	for y := 0; y < h; y++ {
		sOff := y * rgba.Stride
		dOff := y * w * 4
		for x := 0; x < w; x++ {
			dst[dOff+0] = src[sOff+2] // B
			dst[dOff+1] = src[sOff+1] // G
			dst[dOff+2] = src[sOff+0] // R
			dst[dOff+3] = 0xFF
			sOff += 4
			dOff += 4
		}
	}
	return dst, w, h, nil
}

type cliCaptureMode int

const (
	cliCapNone cliCaptureMode = iota
	cliCapGrimPPM
	cliCapGnomeScreenshot
	cliCapSpectacle
	cliCapImportPPM
	cliCapScrot
)

func (m cliCaptureMode) String() string {
	switch m {
	case cliCapGrimPPM:
		return "grim (Wayland)"
	case cliCapGnomeScreenshot:
		return "gnome-screenshot (Wayland)"
	case cliCapSpectacle:
		return "spectacle (KDE Wayland)"
	case cliCapImportPPM:
		return "import (ImageMagick X11)"
	case cliCapScrot:
		return "scrot (X11)"
	default:
		return "none"
	}
}

func runCLICapture(ctx context.Context, sess linuxSessionInfo, mode cliCaptureMode, dst []byte) ([]byte, int, int, error) {
	cctx, cancel := context.WithTimeout(ctx, 4*time.Second)
	defer cancel()

	switch mode {
	case cliCapGrimPPM:
		bin, err := exec.LookPath("grim")
		if err != nil {
			return nil, 0, 0, err
		}
		cmd := exec.CommandContext(cctx, bin, "-c", "-t", "ppm", "-")
		sess.applyToCmd(cmd)
		out, err := cmd.Output()
		if err != nil {
			return nil, 0, 0, err
		}
		return decodePPMToBGRA(out, dst)

	case cliCapImportPPM:
		bin, err := exec.LookPath("import")
		if err != nil {
			return nil, 0, 0, err
		}
		cmd := exec.CommandContext(cctx, bin, "-window", "root", "-depth", "8", "ppm:-")
		sess.applyToCmd(cmd)
		out, err := cmd.Output()
		if err != nil {
			return nil, 0, 0, err
		}
		return decodePPMToBGRA(out, dst)

	case cliCapGnomeScreenshot, cliCapSpectacle, cliCapScrot:
		tmpDir, err := os.MkdirTemp("", "deskport-cap-*")
		if err != nil {
			return nil, 0, 0, err
		}
		defer func() { _ = os.RemoveAll(tmpDir) }()
		if os.Geteuid() == 0 && sess.hasUID && sess.uid > 0 {
			_ = os.Chown(tmpDir, int(sess.uid), int(sess.gid))
		}
		tmpFile := filepath.Join(tmpDir, "screen.png")
		var cmd *exec.Cmd
		switch mode {
		case cliCapGnomeScreenshot:
			bin, err := exec.LookPath("gnome-screenshot")
			if err != nil {
				return nil, 0, 0, err
			}
			cmd = exec.CommandContext(cctx, bin, "-p", "-f", tmpFile)
		case cliCapSpectacle:
			bin, err := exec.LookPath("spectacle")
			if err != nil {
				return nil, 0, 0, err
			}
			cmd = exec.CommandContext(cctx, bin, "-b", "-n", "-f", "-o", tmpFile)
		case cliCapScrot:
			bin, err := exec.LookPath("scrot")
			if err != nil {
				return nil, 0, 0, err
			}
			cmd = exec.CommandContext(cctx, bin, "-p", "-o", tmpFile)
		}
		sess.applyToCmd(cmd)
		if out, err := cmd.CombinedOutput(); err != nil {
			msg := strings.TrimSpace(string(out))
			if msg != "" {
				return nil, 0, 0, fmt.Errorf("%s: %s", mode.String(), msg)
			}
			return nil, 0, 0, fmt.Errorf("%s: %w", mode.String(), err)
		}
		data, err := os.ReadFile(tmpFile)
		if err != nil {
			return nil, 0, 0, err
		}
		return decodePNGToBGRA(data, dst)
	}
	return nil, 0, 0, errors.New("утилита захвата экрана не выбрана")
}

type linuxDesktop struct {
	mu               sync.Mutex
	ctx              context.Context
	sess             linuxSessionInfo
	sessAt           time.Time
	sessValid        bool
	x11              *x11Client
	x11Input         *x11Client
	cliMode          cliCaptureMode
	w                int
	h                int
	lastAttachAt     time.Time
	lastWarnMsg      string
	lastBtnMask      byte
	grabbedInput     []*os.File
	shmDisabledUntil time.Time
	closed           bool
}

func openDesktopBackend(ctx context.Context) (desktopBackend, error) {
	d := &linuxDesktop{
		ctx: ctx,
		w:   1280,
		h:   720,
	}
	d.mu.Lock()
	d.attachLocked(true)
	d.mu.Unlock()
	return d, nil
}

func (d *linuxDesktop) logWarnOnce(msg string) {
	if msg == "" || msg == d.lastWarnMsg {
		return
	}
	d.lastWarnMsg = msg
	log.Printf("linux-capture: %s", msg)
}

func (d *linuxDesktop) closeBackendLocked() {
	if d.x11Input != nil {
		d.x11Input.Close()
		d.x11Input = nil
	}
	if d.x11 != nil {
		d.x11.Close()
		d.x11 = nil
	}
	d.cliMode = cliCapNone
}

func (d *linuxDesktop) attachLocked(force bool) {
	if d.closed {
		return
	}
	if !force && time.Since(d.lastAttachAt) < 1500*time.Millisecond {
		return
	}
	d.lastAttachAt = time.Now()
	d.closeBackendLocked()

	sess := d.sess
	sessStale := !d.sessValid || force || time.Since(d.sessAt) > 30*time.Second ||
		(sess.display == "" && sess.waylandDisplay == "")
	if sessStale {
		sess = discoverLinuxSession()
		d.sess = sess
		d.sessAt = time.Now()
		d.sessValid = true
	}

	if sess.display == "" && sess.waylandDisplay == "" {
		d.logWarnOnce("графическая сессия (DISPLAY/WAYLAND_DISPLAY) не найдена — ожидание входа пользователя")
		return
	}

	// 1. Для Wayland-сессий пробуем нативные утилиты захвата (grim / gnome-screenshot / spectacle)
	if sess.isWayland && sess.waylandDisplay != "" {
		var wlModes []cliCaptureMode
		if _, err := exec.LookPath("grim"); err == nil {
			wlModes = append(wlModes, cliCapGrimPPM)
		}
		if _, err := exec.LookPath("gnome-screenshot"); err == nil {
			wlModes = append(wlModes, cliCapGnomeScreenshot)
		}
		if _, err := exec.LookPath("spectacle"); err == nil {
			wlModes = append(wlModes, cliCapSpectacle)
		}
		var probe []byte
		for _, mode := range wlModes {
			_, w, h, err := runCLICapture(d.ctx, sess, mode, probe)
			if err == nil && w > 0 && h > 0 {
				d.cliMode = mode
				d.w = w
				d.h = h
				d.lastWarnMsg = ""
				log.Printf("linux-capture: активирован захват %s (%dx%d, WAYLAND_DISPLAY=%s, user=%s)",
					mode.String(), w, h, sess.waylandDisplay, sess.username)
				return
			}
			if err != nil {
				log.Printf("linux-capture: %s недоступен: %v", mode.String(), err)
			}
		}
	}

	// 2. Основной путь для X11 (и резерв для XWayland): встроенный X11-клиент (без внешних зависимостей)
	if sess.display != "" {
		authCandidates := candidateXAuthFiles(&sess)
		if len(authCandidates) == 0 {
			authCandidates = []string{""}
		}
		var (
			xc      *x11Client
			lastErr error
			used    string
		)
		for _, authFile := range authCandidates {
			c, err := dialX11(sess.display, authFile, sess.uid, sess.gid, sess.hasUID)
			if err == nil {
				xc = c
				used = authFile
				break
			}
			lastErr = err
		}
		if xc != nil {
			if used != "" {
				sess.xauthority = used
				d.sess.xauthority = used
			}
			if time.Now().Before(d.shmDisabledUntil) {
				xc.DisableShm()
				log.Printf("x11-shm: временно отключён до %s после недавнего таймаута", d.shmDisabledUntil.Format("15:04:05"))
			}
			d.x11 = xc
			d.w, d.h = xc.Size()
			if inp, inErr := dialX11(sess.display, used, sess.uid, sess.gid, sess.hasUID); inErr == nil {
				d.x11Input = inp
			} else {
				// Не критично: ввод продолжит работать через соединение захвата.
				log.Printf("linux-capture: отдельное X11-соединение для ввода не открыто (%v)", inErr)
			}
			d.lastWarnMsg = ""
			log.Printf("linux-capture: подключено к X11 %s (%dx%d, bpp=%d, XTEST=%v, RANDR=%v, XFIXES=%v, auth=%q)",
				sess.display, d.w, d.h, xc.bpp, xc.hasXTest, xc.hasRANDR, xc.hasXFixes, used)
			return
		}
		if !sessStale {
			// Переподключение по кэшированной сессии не удалось — в следующий раз найдём сессию заново.
			d.sessValid = false
		}
		log.Printf("linux-capture: прямое подключение к X11 %s не удалось: %v", sess.display, lastErr)

		// 3. Резервные CLI-утилиты для X11 (если X11 auth отличается от MIT-MAGIC-COOKIE-1)
		var xModes []cliCaptureMode
		if _, lerr := exec.LookPath("import"); lerr == nil {
			xModes = append(xModes, cliCapImportPPM)
		}
		if _, lerr := exec.LookPath("scrot"); lerr == nil {
			xModes = append(xModes, cliCapScrot)
		}
		var probe []byte
		for _, mode := range xModes {
			_, w, h, cerr := runCLICapture(d.ctx, sess, mode, probe)
			if cerr == nil && w > 0 && h > 0 {
				d.cliMode = mode
				d.w = w
				d.h = h
				d.lastWarnMsg = ""
				log.Printf("linux-capture: активирован резервный захват %s (%dx%d, DISPLAY=%s)",
					mode.String(), w, h, sess.display)
				return
			}
		}
	}

	if sess.isWayland {
		d.logWarnOnce("Wayland-сессия обнаружена, но захват экрана недоступен (установите grim для wlroots или переключите сессию рабочего стола на X11/Xorg)")
	} else {
		d.logWarnOnce(fmt.Sprintf("не удалось захватить экран X11 %s (проверьте XAUTHORITY или выполните xhost +local:)", sess.display))
	}
}

func (d *linuxDesktop) Size() (int, int) {
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.w > 0 && d.h > 0 {
		return d.w, d.h
	}
	return 1280, 720
}

func (d *linuxDesktop) CaptureBGRA(dst []byte) ([]byte, int, int, error) {
	d.mu.Lock()
	if d.closed {
		d.mu.Unlock()
		return nil, 0, 0, errors.New("захват экрана остановлен")
	}
	if d.x11 == nil && d.cliMode == cliCapNone {
		d.attachLocked(false)
	}
	xc := d.x11
	mode := d.cliMode
	sess := d.sess
	w, h := d.w, d.h
	d.mu.Unlock()

	if xc != nil {
		frame, fw, fh, err := xc.CaptureBGRA(dst)
		if err == nil {
			d.mu.Lock()
			d.w, d.h = fw, fh
			d.mu.Unlock()
			return frame, fw, fh, nil
		}
		if isX11Timeout(err) {
			log.Printf("linux-capture: таймаут кадра X11 (%v), переподключение...", err)
		} else {
			log.Printf("linux-capture: ошибка кадра X11 (%v), переподключение...", err)
		}
		d.mu.Lock()
		if xc.ShmFailed() {
			d.shmDisabledUntil = time.Now().Add(2 * time.Minute)
		}
		d.attachLocked(false)
		d.mu.Unlock()
		return nil, 0, 0, err
	}

	if mode != cliCapNone {
		frame, fw, fh, err := runCLICapture(d.ctx, sess, mode, dst)
		if err == nil {
			d.mu.Lock()
			d.w, d.h = fw, fh
			d.mu.Unlock()
			return frame, fw, fh, nil
		}
		log.Printf("linux-capture: ошибка кадра %s (%v), переподключение...", mode.String(), err)
		d.mu.Lock()
		d.attachLocked(false)
		d.mu.Unlock()
		return nil, 0, 0, err
	}

	// Запасной фон #0c1f38 (если графическая сессия ещё не готова)
	if w <= 0 || h <= 0 {
		w, h = 1280, 720
	}
	total := w * h * 4
	if cap(dst) < total {
		dst = make([]byte, total)
	} else {
		dst = dst[:total]
	}
	for i := 0; i < total; i += 4 {
		dst[i+0] = 0x38 // B
		dst[i+1] = 0x1f // G
		dst[i+2] = 0x0c // R
		dst[i+3] = 0xff // A
	}
	return dst, w, h, nil
}

func (d *linuxDesktop) CaptureBGRADiff(dst []byte) ([]byte, int, int, bool, error) {
	d.mu.Lock()
	if d.closed {
		d.mu.Unlock()
		return nil, 0, 0, false, errors.New("захват экрана остановлен")
	}
	if d.x11 == nil && d.cliMode == cliCapNone {
		d.attachLocked(false)
	}
	xc := d.x11
	d.mu.Unlock()

	if xc != nil {
		frame, fw, fh, unchanged, err := xc.CaptureBGRADiff(dst)
		if err == nil {
			d.mu.Lock()
			d.w, d.h = fw, fh
			d.mu.Unlock()
			return frame, fw, fh, unchanged, nil
		}
		if isX11Timeout(err) {
			log.Printf("linux-capture: таймаут кадра X11 (%v), переподключение...", err)
		} else {
			log.Printf("linux-capture: ошибка кадра X11 (%v), переподключение...", err)
		}
		d.mu.Lock()
		if xc.ShmFailed() {
			d.shmDisabledUntil = time.Now().Add(2 * time.Minute)
		}
		d.attachLocked(false)
		d.mu.Unlock()
		return nil, 0, 0, false, err
	}

	frame, fw, fh, err := d.CaptureBGRA(dst)
	return frame, fw, fh, false, err
}

func (d *linuxDesktop) CaptureBranch() string {
	d.mu.Lock()
	xc := d.x11
	mode := d.cliMode
	d.mu.Unlock()
	if xc != nil {
		return xc.CaptureBranch()
	}
	if mode != cliCapNone {
		return mode.String()
	}
	return "placeholder"
}

func (d *linuxDesktop) PointerEvent(x, y int, mask byte) {
	d.mu.Lock()
	xc := d.x11
	if d.x11Input != nil {
		xc = d.x11Input
	}
	sess := d.sess
	prev := d.lastBtnMask
	d.lastBtnMask = mask
	d.mu.Unlock()

	if xc != nil && xc.hasXTest {
		xc.PointerEvent(x, y, mask)
		return
	}
	// Fallback через xdotool для X11, если XTEST недоступен
	if sess.display != "" && !sess.isWayland {
		if bin, err := exec.LookPath("xdotool"); err == nil {
			args := []string{"mousemove", strconv.Itoa(x), strconv.Itoa(y)}
			for bit := uint(0); bit < 5; bit++ {
				bm := byte(1 << bit)
				btn := strconv.Itoa(int(bit + 1))
				was := (prev & bm) != 0
				is := (mask & bm) != 0
				if bit >= 3 && is && !was {
					args = append(args, "click", btn)
				} else if is && !was {
					args = append(args, "mousedown", btn)
				} else if !is && was {
					args = append(args, "mouseup", btn)
				}
			}
			cmd := exec.Command(bin, args...)
			sess.applyToCmd(cmd)
			_ = cmd.Run()
		}
	}
}

func (d *linuxDesktop) KeyEvent(down bool, keysym uint32) {
	d.mu.Lock()
	xc := d.x11
	if d.x11Input != nil {
		xc = d.x11Input
	}
	sess := d.sess
	d.mu.Unlock()

	if xc != nil && xc.hasXTest {
		xc.KeyEvent(down, keysym)
		return
	}
	if sess.display != "" && !sess.isWayland {
		if bin, err := exec.LookPath("xdotool"); err == nil {
			action := "keyup"
			if down {
				action = "keydown"
			}
			var ksArg string
			if keysym >= 0x01000000 {
				ksArg = fmt.Sprintf("U%04X", keysym-0x01000000)
			} else {
				ksArg = fmt.Sprintf("0x%x", keysym)
			}
			cmd := exec.Command(bin, action, ksArg)
			sess.applyToCmd(cmd)
			_ = cmd.Run()
		}
	}
}

func (d *linuxDesktop) ListMonitors() ([]dpMonitorInfo, int) {
	d.mu.Lock()
	xc := d.x11
	w, h := d.w, d.h
	d.mu.Unlock()
	if xc != nil {
		return xc.ListMonitors()
	}
	if w <= 0 || h <= 0 {
		w, h = 1280, 720
	}
	return []dpMonitorInfo{
		{Index: 0, Label: "Монитор 1", X: 0, Y: 0, Width: w, Height: h, Primary: true},
	}, 0
}

func (d *linuxDesktop) SelectMonitor(index int) (int, int, error) {
	d.mu.Lock()
	xc := d.x11
	xi := d.x11Input
	w, h := d.w, d.h
	d.mu.Unlock()
	if xc != nil {
		nw, nh, err := xc.SelectMonitor(index)
		if err == nil {
			if xi != nil {
				_, _, _ = xi.SelectMonitor(index)
			}
			d.mu.Lock()
			d.w, d.h = nw, nh
			d.mu.Unlock()
		}
		return nw, nh, err
	}
	return w, h, nil
}

func (d *linuxDesktop) SetClipboardFiles(paths []string) error {
	if len(paths) == 0 {
		return errors.New("список файлов пуст")
	}
	var b strings.Builder
	for _, path := range paths {
		abs, err := filepath.Abs(strings.TrimSpace(path))
		if err != nil {
			continue
		}
		u := url.URL{Scheme: "file", Path: abs}
		b.WriteString(u.String())
		b.WriteString("\r\n")
	}
	uriList := b.String()
	if uriList == "" {
		return errors.New("некорректные пути файлов")
	}
	sess := discoverLinuxSession()
	if sess.waylandDisplay != "" {
		if bin, err := exec.LookPath("wl-copy"); err == nil {
			cmd := exec.Command(bin, "--type", "text/uri-list")
			sess.applyToCmd(cmd)
			cmd.Stdin = strings.NewReader(uriList)
			return cmd.Run()
		}
	}
	if sess.display != "" {
		if bin, err := exec.LookPath("xclip"); err == nil {
			cmd := exec.Command(bin, "-selection", "clipboard", "-t", "text/uri-list")
			sess.applyToCmd(cmd)
			cmd.Stdin = strings.NewReader(uriList)
			return cmd.Run()
		}
	}
	return errors.New("не найдена утилита буфера обмена (xclip или wl-copy)")
}

func (d *linuxDesktop) GetClipboardFiles() ([]string, error) {
	sess := discoverLinuxSession()
	var (
		out bytes.Buffer
		cmd *exec.Cmd
	)
	if sess.waylandDisplay != "" {
		if bin, err := exec.LookPath("wl-paste"); err == nil {
			cmd = exec.Command(bin, "--no-newline", "--type", "text/uri-list")
		}
	}
	if cmd == nil && sess.display != "" {
		if bin, err := exec.LookPath("xclip"); err == nil {
			cmd = exec.Command(bin, "-selection", "clipboard", "-o", "-t", "text/uri-list")
		}
	}
	if cmd == nil {
		return nil, nil
	}
	sess.applyToCmd(cmd)
	cmd.Stdout = &out
	if err := cmd.Run(); err != nil {
		return nil, nil
	}
	lines := strings.Split(strings.ReplaceAll(out.String(), "\r\n", "\n"), "\n")
	var paths []string
	for _, line := range lines {
		line = strings.TrimSpace(line)
		if line == "" || strings.HasPrefix(line, "#") || !strings.HasPrefix(line, "file://") {
			continue
		}
		u, err := url.Parse(line)
		if err != nil || u.Path == "" {
			continue
		}
		paths = append(paths, filepath.Clean(u.Path))
	}
	return paths, nil
}

func (d *linuxDesktop) LockScreen() error {
	sess := discoverLinuxSession()
	if bin, err := exec.LookPath("loginctl"); err == nil {
		if sess.sessionID != "" {
			if err := exec.Command(bin, "lock-session", sess.sessionID).Run(); err == nil {
				return nil
			}
		}
		if err := exec.Command(bin, "lock-session").Run(); err == nil {
			return nil
		}
	}
	if bin, err := exec.LookPath("xdg-screensaver"); err == nil {
		cmd := exec.Command(bin, "lock")
		sess.applyToCmd(cmd)
		return cmd.Run()
	}
	return errors.New("не найдена команда блокировки экрана (loginctl/xdg-screensaver)")
}

const linuxEVIOCGRAB = 0x40044590 // _IOW('E', 0x90, int)

func readSysfsHexLastWord(path string) (uint64, bool) {
	raw, err := os.ReadFile(path)
	if err != nil {
		return 0, false
	}
	fields := strings.Fields(string(raw))
	if len(fields) == 0 {
		return 0, false
	}
	v, err := strconv.ParseUint(fields[len(fields)-1], 16, 64)
	if err != nil {
		return 0, false
	}
	return v, true
}

func isPhysicalInputEventDevice(eventDir string) bool {
	devDir := filepath.Join(eventDir, "device")
	if nameBytes, err := os.ReadFile(filepath.Join(devDir, "name")); err == nil {
		name := strings.ToLower(strings.TrimSpace(string(nameBytes)))
		skipSubstrings := []string{
			"power button",
			"sleep button",
			"lid switch",
			"video bus",
			"pc speaker",
			"hda ",
			"hd-audio",
			"hdmi",
			"alsa",
			"accelerometer",
			"gyroscope",
			"joystick",
			"gamepad",
			"deskport",
		}
		for _, sub := range skipSubstrings {
			if strings.Contains(name, sub) {
				return false
			}
		}
	}

	evMask, ok := readSysfsHexLastWord(filepath.Join(devDir, "capabilities", "ev"))
	if !ok {
		return false
	}
	const (
		evKeyBit = uint64(1 << 1) // EV_KEY
		evRelBit = uint64(1 << 2) // EV_REL
		evAbsBit = uint64(1 << 3) // EV_ABS
	)
	if (evMask & evKeyBit) == 0 {
		return false
	}

	// Клавиатура: основной ряд клавиш Q..P (биты 16..25) или цифры 1..0 (биты 2..11).
	if keyMask, kok := readSysfsHexLastWord(filepath.Join(devDir, "capabilities", "key")); kok {
		if (keyMask&0x03FF0000) == 0x03FF0000 || (keyMask&0x00000FFC) == 0x00000FFC {
			return true
		}
	}
	// Мышь / трекбол: EV_KEY + EV_REL (REL_X, REL_Y).
	if (evMask & evRelBit) != 0 {
		if relMask, rok := readSysfsHexLastWord(filepath.Join(devDir, "capabilities", "rel")); rok && (relMask&0x03) == 0x03 {
			return true
		}
	}
	// Тачпад / сенсорный экран / планшет ВМ (QEMU/VirtualBox): EV_KEY + EV_ABS (ABS_X, ABS_Y).
	if (evMask & evAbsBit) != 0 {
		if absMask, aok := readSysfsHexLastWord(filepath.Join(devDir, "capabilities", "abs")); aok && (absMask&0x03) == 0x03 {
			return true
		}
	}
	return false
}

func (d *linuxDesktop) releaseInputGrabLocked() {
	for _, f := range d.grabbedInput {
		if f == nil {
			continue
		}
		_, _, _ = syscall.Syscall(syscall.SYS_IOCTL, f.Fd(), linuxEVIOCGRAB, 0)
		_ = f.Close()
	}
	d.grabbedInput = nil
}

func (d *linuxDesktop) SetLocalInputBlocked(blocked bool) error {
	d.mu.Lock()
	defer d.mu.Unlock()

	if !blocked {
		d.releaseInputGrabLocked()
		return nil
	}
	if len(d.grabbedInput) > 0 {
		return nil
	}
	if d.closed {
		return errors.New("захват экрана остановлен")
	}

	entries, err := filepath.Glob("/sys/class/input/event*")
	if err != nil || len(entries) == 0 {
		return errors.New("не найдены устройства ввода /dev/input/event* для блокировки")
	}
	sort.Strings(entries)

	var (
		grabbed  []*os.File
		permErr  bool
		lastErr  error
		matched  int
	)
	for _, eventDir := range entries {
		if !isPhysicalInputEventDevice(eventDir) {
			continue
		}
		matched++
		devPath := filepath.Join("/dev/input", filepath.Base(eventDir))
		f, oerr := os.OpenFile(devPath, os.O_RDONLY|syscall.O_NONBLOCK|syscall.O_CLOEXEC, 0)
		if oerr != nil {
			if errors.Is(oerr, os.ErrPermission) || errors.Is(oerr, syscall.EACCES) || errors.Is(oerr, syscall.EPERM) {
				permErr = true
			}
			lastErr = oerr
			continue
		}
		// В ядре Linux (drivers/input/evdev.c) аргумент EVIOCGRAB — значение (1=захват, 0=снять), не указатель.
		_, _, errno := syscall.Syscall(syscall.SYS_IOCTL, f.Fd(), linuxEVIOCGRAB, 1)
		if errno != 0 {
			if errno == syscall.EACCES || errno == syscall.EPERM {
				permErr = true
			}
			lastErr = fmt.Errorf("EVIOCGRAB %s: %v", devPath, errno)
			_ = f.Close()
			continue
		}
		grabbed = append(grabbed, f)
	}

	if len(grabbed) == 0 {
		if permErr {
			return errors.New("для блокировки ввода на Linux требуются права root (systemd) или доступ к /dev/input/event*")
		}
		if matched == 0 {
			return errors.New("не найдено физических клавиатур или мышей в /dev/input/event*")
		}
		if lastErr != nil {
			return fmt.Errorf("не удалось заблокировать устройства ввода: %w", lastErr)
		}
		return errors.New("не удалось заблокировать устройства ввода")
	}

	d.grabbedInput = grabbed
	log.Printf("linux-input: локальный ввод заблокирован (evdev grab: %d устр.)", len(grabbed))
	return nil
}

func (d *linuxDesktop) RebootSystem() error {
	if bin, err := exec.LookPath("systemctl"); err == nil {
		return exec.Command(bin, "reboot").Start()
	}
	if bin, err := exec.LookPath("shutdown"); err == nil {
		return exec.Command(bin, "-r", "now").Start()
	}
	return errors.New("не найдена команда перезагрузки (systemctl/shutdown)")
}

func (d *linuxDesktop) Close() {
	d.mu.Lock()
	defer d.mu.Unlock()
	d.closed = true
	d.releaseInputGrabLocked()
	d.closeBackendLocked()
}

func runDesktopHelper(_addr, _token string) error {
	return errors.New("флаг --desktop-helper поддерживается только на Windows")
}

func requestUserApproval(ctx context.Context, operator string, canControl bool, timeout time.Duration) (bool, string) {
	sess := discoverLinuxSession()
	if sess.display == "" && sess.waylandDisplay == "" {
		return false, "графическая сессия недоступна для показа запроса подтверждения"
	}
	timeoutSec := int(timeout.Seconds())
	if timeoutSec < 5 {
		timeoutSec = 30
	}
	modeLabel := "только просмотр"
	if canControl {
		modeLabel = "управление экраном и вводом"
	}
	title := "Дескпорт — запрос на подключение"
	msg := fmt.Sprintf("Оператор: %s\nРежим: %s\n\nРазрешить удалённое подключение к этому компьютеру?", operator, modeLabel)

	waitCtx, cancel := context.WithTimeout(ctx, time.Duration(timeoutSec)*time.Second)
	defer cancel()

	var cmd *exec.Cmd
	if bin, err := exec.LookPath("zenity"); err == nil {
		cmd = exec.CommandContext(waitCtx, bin,
			"--question",
			"--title="+title,
			"--text="+msg,
			"--ok-label=Разрешить",
			"--cancel-label=Отклонить",
			fmt.Sprintf("--timeout=%d", timeoutSec),
		)
	} else if bin, err := exec.LookPath("kdialog"); err == nil {
		cmd = exec.CommandContext(waitCtx, bin,
			"--title", title,
			"--yesno", msg,
		)
	} else if bin, err := exec.LookPath("xmessage"); err == nil {
		cmd = exec.CommandContext(waitCtx, bin,
			"-center",
			"-buttons", "Разрешить:0,Отклонить:1",
			"-default", "Отклонить",
			"-timeout", fmt.Sprintf("%d", timeoutSec),
			msg,
		)
	} else {
		return false, "не найдена утилита диалога (zenity/kdialog/xmessage)"
	}
	sess.applyToCmd(cmd)

	if err := cmd.Run(); err != nil {
		if errors.Is(waitCtx.Err(), context.DeadlineExceeded) {
			return false, fmt.Sprintf("истекло время ожидания ответа (%d сек.)", timeoutSec)
		}
		return false, "пользователь отклонил подключение"
	}
	return true, "разрешено пользователем"
}
