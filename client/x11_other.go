//go:build !windows

package main

import (
	"bytes"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

func x11EnvDuration(name string, fallback time.Duration) time.Duration {
	raw := strings.TrimSpace(os.Getenv(name))
	if raw == "" {
		return fallback
	}
	secs, err := strconv.ParseFloat(raw, 64)
	if err != nil || secs <= 0 {
		return fallback
	}
	return time.Duration(secs * float64(time.Second))
}

func x11EnvBool(name string) bool {
	switch strings.ToLower(strings.TrimSpace(os.Getenv(name))) {
	case "1", "true", "yes", "on":
		return true
	}
	return false
}

var (
	x11CaptureTimeout = x11EnvDuration("DESKPORT_X11_CAPTURE_TIMEOUT_SEC", 4*time.Second)
	x11AttachTimeout  = x11EnvDuration("DESKPORT_X11_ATTACH_TIMEOUT_SEC", 2*time.Second)
	x11ForceGetImage  = x11EnvBool("DESKPORT_X11_FORCE_GETIMAGE")
)

func isX11Timeout(err error) bool {
	var ne net.Error
	return errors.As(err, &ne) && ne.Timeout()
}

type x11VisualInfo struct {
	redMask   uint32
	greenMask uint32
	blueMask  uint32
}

type x11AuthEntry struct {
	family uint16
	addr   []byte
	number string
	name   string
	data   []byte
}

type x11KeyMapping struct {
	keycode byte
	shift   bool
}

type x11Client struct {
	mu           sync.Mutex
	conn         net.Conn
	seq          uint16
	display      string
	xauthPath    string
	root         uint32
	rootW        int
	rootH        int
	rootDepth    byte
	rootVisual   uint32
	bpp          int
	scanlinePad  int
	imgByteOrder byte // 0 = LSBFirst, 1 = MSBFirst
	visual       x11VisualInfo

	xtestMajor  byte
	hasXTest    bool
	randrMajor  byte
	hasRANDR    bool
	xfixesMajor byte
	hasXFixes   bool
	shmMajor    byte
	hasShm      bool
	shmSegID    uint32
	shmID       int
	shmData     []byte
	shmFailed   bool
	ridBase     uint32
	ridMask     uint32
	ridCounter  uint32
	isLocalUnix bool
	ownerUID    uint32
	ownerGID    uint32
	hasOwnerUID bool
	minKeycode  byte
	maxKeycode  byte
	keyMap      map[uint32]x11KeyMapping
	shiftKey    byte
	lastBtnMask byte
	hasBtnState bool

	replyBuf  []byte
	reqBuf    []byte
	prevFrame  []byte
	prevW      int
	prevH      int
	prevHasDst bool

	monitors      []dpMonitorInfo
	activeMonitor int // -1 = all monitors (full root screen)
	captureX      int
	captureY      int
	captureW      int
	captureH      int
	closed        bool
}

func pad4(n int) int {
	rem := n % 4
	if rem == 0 {
		return 0
	}
	return 4 - rem
}

func parseDisplaySpec(display string) (host string, displayNum string, socketPath string, err error) {
	d := strings.TrimSpace(display)
	if d == "" {
		return "", "", "", errors.New("пустая переменная DISPLAY")
	}
	// Unix socket path passed directly (e.g. /tmp/.X11-unix/X0)
	if strings.HasPrefix(d, "/") {
		base := filepath.Base(d)
		if strings.HasPrefix(base, "X") {
			return "", strings.TrimPrefix(base, "X"), d, nil
		}
		return "", "0", d, nil
	}
	colon := strings.LastIndexByte(d, ':')
	if colon < 0 {
		return "", "", "", fmt.Errorf("некорректный DISPLAY %q", display)
	}
	host = strings.TrimSpace(d[:colon])
	rest := d[colon+1:]
	if dot := strings.IndexByte(rest, '.'); dot >= 0 {
		rest = rest[:dot]
	}
	if _, convErr := strconv.Atoi(rest); convErr != nil {
		return "", "", "", fmt.Errorf("некорректный номер дисплея в %q", display)
	}
	if host == "" || host == "unix" {
		socketPath = filepath.Join("/tmp/.X11-unix", "X"+rest)
		return "", rest, socketPath, nil
	}
	return host, rest, "", nil
}

func readXAuthEntries(path string) ([]x11AuthEntry, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	var entries []x11AuthEntry
	r := bytes.NewReader(data)
	readField := func() ([]byte, error) {
		var l uint16
		if err := binary.Read(r, binary.BigEndian, &l); err != nil {
			return nil, err
		}
		if l == 0 {
			return nil, nil
		}
		b := make([]byte, l)
		if _, err := io.ReadFull(r, b); err != nil {
			return nil, err
		}
		return b, nil
	}
	for r.Len() >= 2 {
		var family uint16
		if err := binary.Read(r, binary.BigEndian, &family); err != nil {
			break
		}
		addr, err := readField()
		if err != nil {
			break
		}
		num, err := readField()
		if err != nil {
			break
		}
		name, err := readField()
		if err != nil {
			break
		}
		authData, err := readField()
		if err != nil {
			break
		}
		entries = append(entries, x11AuthEntry{
			family: family,
			addr:   addr,
			number: string(num),
			name:   string(name),
			data:   authData,
		})
	}
	return entries, nil
}

func pickXAuthCookies(path, host, displayNum string) [][]byte {
	if path == "" {
		return nil
	}
	entries, err := readXAuthEntries(path)
	if err != nil || len(entries) == 0 {
		return nil
	}
	hostname, _ := os.Hostname()
	isLocal := host == "" || host == "localhost" || host == "127.0.0.1" || host == "::1"

	var exact [][]byte
	var numOnly [][]byte
	var other [][]byte
	seen := make(map[string]bool)
	appendUnique := func(dst *[][]byte, data []byte) {
		key := string(data)
		if seen[key] {
			return
		}
		seen[key] = true
		*dst = append(*dst, data)
	}

	for _, e := range entries {
		if e.name != "MIT-MAGIC-COOKIE-1" || len(e.data) == 0 {
			continue
		}
		numMatch := e.number == "" || e.number == displayNum
		if !numMatch {
			appendUnique(&other, e.data)
			continue
		}
		if e.family == 65535 { // FamilyWild
			appendUnique(&exact, e.data)
		} else if isLocal && e.family == 256 { // FamilyLocal
			if hostname == "" || strings.EqualFold(string(e.addr), hostname) {
				appendUnique(&exact, e.data)
			} else {
				appendUnique(&numOnly, e.data)
			}
		} else if !isLocal && e.family == 0 && len(e.addr) == 4 && net.IP(e.addr).String() == host {
			appendUnique(&exact, e.data)
		} else if isLocal && e.family == 0 && len(e.addr) == 4 && net.IP(e.addr).IsLoopback() {
			appendUnique(&exact, e.data)
		} else {
			appendUnique(&numOnly, e.data)
		}
	}
	var res [][]byte
	res = append(res, exact...)
	res = append(res, numOnly...)
	res = append(res, other...)
	return res
}

func dialX11(display, xauthPath string, ownerUID, ownerGID uint32, hasOwnerUID bool) (*x11Client, error) {
	host, displayNum, socketPath, err := parseDisplaySpec(display)
	if err != nil {
		return nil, err
	}
	isLocalUnix := socketPath != ""

	// Формируем список кандидатов авторизации: сначала cookies из XAUTHORITY, затем без авторизации.
	type authCand struct {
		name string
		data []byte
	}
	var cands []authCand
	for _, cookie := range pickXAuthCookies(xauthPath, host, displayNum) {
		cands = append(cands, authCand{name: "MIT-MAGIC-COOKIE-1", data: cookie})
	}
	cands = append(cands, authCand{})

	var lastErr error
	for _, cand := range cands {
		var conn net.Conn
		if socketPath != "" {
			conn, err = net.DialTimeout("unix", socketPath, 3*time.Second)
		} else {
			portNum, _ := strconv.Atoi(displayNum)
			conn, err = net.DialTimeout("tcp", net.JoinHostPort(host, strconv.Itoa(6000+portNum)), 3*time.Second)
		}
		if err != nil {
			return nil, fmt.Errorf("подключение к X11 %s не удалось: %w", display, err)
		}

		c, hErr := handshakeX11(conn, display, xauthPath, cand.name, cand.data, isLocalUnix, ownerUID, ownerGID, hasOwnerUID)
		if hErr == nil {
			return c, nil
		}
		_ = conn.Close()
		lastErr = hErr
	}
	if lastErr == nil {
		lastErr = errors.New("не удалось авторизоваться на X11-сервере")
	}
	return nil, lastErr
}

func handshakeX11(conn net.Conn, display, xauthPath, authName string, authData []byte, isLocalUnix bool, ownerUID, ownerGID uint32, hasOwnerUID bool) (*x11Client, error) {
	_ = conn.SetDeadline(time.Now().Add(4 * time.Second))
	defer func() { _ = conn.SetDeadline(time.Time{}) }()

	reqLen := 12 + len(authName) + pad4(len(authName)) + len(authData) + pad4(len(authData))
	req := make([]byte, reqLen)
	req[0] = 'l' // LSBFirst
	binary.LittleEndian.PutUint16(req[2:4], 11)
	binary.LittleEndian.PutUint16(req[4:6], 0)
	binary.LittleEndian.PutUint16(req[6:8], uint16(len(authName)))
	binary.LittleEndian.PutUint16(req[8:10], uint16(len(authData)))
	off := 12
	copy(req[off:], authName)
	off += len(authName) + pad4(len(authName))
	copy(req[off:], authData)

	if _, err := conn.Write(req); err != nil {
		return nil, err
	}

	var hdr [8]byte
	if _, err := io.ReadFull(conn, hdr[:]); err != nil {
		return nil, err
	}
	addLen := int(binary.LittleEndian.Uint16(hdr[6:8])) * 4
	if addLen < 0 || addLen > 4*1024*1024 {
		return nil, fmt.Errorf("некорректная длина ответа X11 setup: %d", addLen)
	}
	body := make([]byte, addLen)
	if addLen > 0 {
		if _, err := io.ReadFull(conn, body); err != nil {
			return nil, err
		}
	}

	if hdr[0] != 1 {
		reasonLen := int(hdr[1])
		reason := ""
		if reasonLen > 0 && reasonLen <= len(body) {
			reason = strings.TrimSpace(string(body[:reasonLen]))
		}
		if reason == "" {
			reason = fmt.Sprintf("статус %d", hdr[0])
		}
		return nil, fmt.Errorf("отказ X11 %s: %s", display, reason)
	}
	if len(body) < 32 {
		return nil, errors.New("слишком короткий ответ X11 setup")
	}

	ridBase := binary.LittleEndian.Uint32(body[4:8])
	ridMask := binary.LittleEndian.Uint32(body[8:12])
	vendorLen := int(binary.LittleEndian.Uint16(body[16:18]))
	numScreens := int(body[20])
	numFormats := int(body[21])
	imgByteOrder := body[22]
	minKeycode := body[26]
	maxKeycode := body[27]

	if numScreens < 1 {
		return nil, errors.New("X11 не вернул ни одного экрана")
	}

	pos := 32 + vendorLen + pad4(vendorLen)
	if pos+numFormats*8+40 > len(body) {
		return nil, errors.New("усечённый ответ X11 setup (formats/screen)")
	}

	type pixFmt struct {
		depth byte
		bpp   byte
		pad   byte
	}
	formats := make([]pixFmt, numFormats)
	for i := 0; i < numFormats; i++ {
		formats[i] = pixFmt{
			depth: body[pos],
			bpp:   body[pos+1],
			pad:   body[pos+2],
		}
		pos += 8
	}

	root := binary.LittleEndian.Uint32(body[pos : pos+4])
	rootW := int(binary.LittleEndian.Uint16(body[pos+20 : pos+22]))
	rootH := int(binary.LittleEndian.Uint16(body[pos+22 : pos+24]))
	rootVisual := binary.LittleEndian.Uint32(body[pos+32 : pos+36])
	rootDepth := body[pos+38]
	numDepths := int(body[pos+39])
	pos += 40

	visual := x11VisualInfo{
		redMask:   0x00FF0000,
		greenMask: 0x0000FF00,
		blueMask:  0x000000FF,
	}
	for d := 0; d < numDepths && pos+8 <= len(body); d++ {
		numVis := int(binary.LittleEndian.Uint16(body[pos+2 : pos+4]))
		pos += 8
		for v := 0; v < numVis && pos+24 <= len(body); v++ {
			visID := binary.LittleEndian.Uint32(body[pos : pos+4])
			if visID == rootVisual {
				visual = x11VisualInfo{
					redMask:   binary.LittleEndian.Uint32(body[pos+8 : pos+12]),
					greenMask: binary.LittleEndian.Uint32(body[pos+12 : pos+16]),
					blueMask:  binary.LittleEndian.Uint32(body[pos+16 : pos+20]),
				}
			}
			pos += 24
		}
	}

	bpp := 32
	scanPad := 32
	for _, f := range formats {
		if f.depth == rootDepth {
			bpp = int(f.bpp)
			scanPad = int(f.pad)
			break
		}
	}
	if bpp != 16 && bpp != 24 && bpp != 32 {
		return nil, fmt.Errorf("неподдерживаемая глубина цвета X11: bpp=%d depth=%d", bpp, rootDepth)
	}
	if rootW <= 0 || rootH <= 0 {
		return nil, fmt.Errorf("некорректное разрешение X11: %dx%d", rootW, rootH)
	}

	c := &x11Client{
		conn:          conn,
		display:       display,
		xauthPath:     xauthPath,
		root:          root,
		rootW:         rootW,
		rootH:         rootH,
		rootDepth:     rootDepth,
		rootVisual:    rootVisual,
		bpp:           bpp,
		scanlinePad:   scanPad,
		imgByteOrder:  imgByteOrder,
		visual:        visual,
		shmID:         -1,
		ridBase:       ridBase,
		ridMask:       ridMask,
		isLocalUnix:   isLocalUnix,
		ownerUID:      ownerUID,
		ownerGID:      ownerGID,
		hasOwnerUID:   hasOwnerUID,
		minKeycode:    minKeycode,
		maxKeycode:    maxKeycode,
		keyMap:        make(map[uint32]x11KeyMapping),
		activeMonitor: -1,
		captureX:      0,
		captureY:      0,
		captureW:      rootW,
		captureH:      rootH,
	}

	if ok, major := c.queryExtensionLocked("XTEST"); ok {
		c.hasXTest = true
		c.xtestMajor = major
	}
	if ok, major := c.queryExtensionLocked("RANDR"); ok {
		c.hasRANDR = true
		c.randrMajor = major
		c.refreshMonitorsLocked()
	}
	c.initXFixesLocked()
	if c.isLocalUnix {
		c.initShmLocked()
	} else {
		log.Printf("x11-shm: отключён (не локальный unix-сокет X11: display=%s)", display)
	}
	if len(c.monitors) == 0 {
		c.monitors = []dpMonitorInfo{
			{Index: 0, Label: "Монитор 1", X: 0, Y: 0, Width: rootW, Height: rootH, Primary: true},
		}
	}
	c.loadKeyboardMappingLocked()
	return c, nil
}

func (c *x11Client) nextSeq() uint16 {
	c.seq++
	return c.seq
}

func (c *x11Client) readReplyLocked(wantSeq uint16) ([32]byte, []byte, error) {
	hdr, extra, err := c.readReplyIntoLocked(wantSeq, c.replyBuf)
	if len(extra) > 0 && cap(extra) >= cap(c.replyBuf) {
		c.replyBuf = extra
	}
	return hdr, extra, err
}

func (c *x11Client) readReplyIntoLocked(wantSeq uint16, buf []byte) ([32]byte, []byte, error) {
	var hdr [32]byte
	for {
		if _, err := io.ReadFull(c.conn, hdr[:]); err != nil {
			return hdr, nil, err
		}
		typ := hdr[0]
		seq := binary.LittleEndian.Uint16(hdr[2:4])
		if typ == 0 {
			errCode := hdr[1]
			minor := binary.LittleEndian.Uint16(hdr[8:10])
			major := hdr[10]
			if seq != wantSeq {
				// Игнорируем ошибку от более ранней void-команды (например, FakeInput)
				continue
			}
			return hdr, nil, &x11ProtocolError{code: errCode, major: major, minor: minor}
		}
		if typ == 1 {
			extraUnits := binary.LittleEndian.Uint32(hdr[4:8])
			if extraUnits > 32*1024*1024 {
				return hdr, nil, fmt.Errorf("слишком большой ответ X11: %d слов", extraUnits)
			}
			need := int(extraUnits) * 4
			var extra []byte
			if need > 0 {
				if cap(buf) < need {
					buf = make([]byte, need)
				}
				extra = buf[:need]
				if _, err := io.ReadFull(c.conn, extra); err != nil {
					return hdr, nil, err
				}
			}
			if seq == wantSeq {
				return hdr, extra, nil
			}
			continue
		}
		// Любое событие (32 байта) уже вычитано — пропускаем.
	}
}

func (c *x11Client) syncExpectNoErrorLocked(checkSeq uint16) error {
	var req [4]byte
	req[0] = 43 // GetInputFocus (лёгкий sync без побочных эффектов)
	binary.LittleEndian.PutUint16(req[2:4], 1)
	if _, err := c.conn.Write(req[:]); err != nil {
		return err
	}
	wantSeq := c.nextSeq()
	var hdr [32]byte
	var checkErr error
	for {
		if _, err := io.ReadFull(c.conn, hdr[:]); err != nil {
			return err
		}
		typ := hdr[0]
		seq := binary.LittleEndian.Uint16(hdr[2:4])
		if typ == 0 {
			if seq == checkSeq {
				checkErr = &x11ProtocolError{
					code:  hdr[1],
					major: hdr[10],
					minor: binary.LittleEndian.Uint16(hdr[8:10]),
				}
			}
			continue
		}
		if typ == 1 {
			extraUnits := binary.LittleEndian.Uint32(hdr[4:8])
			if extraUnits > 32*1024*1024 {
				return fmt.Errorf("слишком большой ответ X11: %d слов", extraUnits)
			}
			need := int(extraUnits) * 4
			if need > 0 {
				if cap(c.replyBuf) < need {
					c.replyBuf = make([]byte, need)
				}
				if _, err := io.ReadFull(c.conn, c.replyBuf[:need]); err != nil {
					return err
				}
			}
			if seq == wantSeq {
				return checkErr
			}
		}
	}
}

func (c *x11Client) nextXIDLocked() uint32 {
	c.ridCounter++
	step := c.ridMask & (^c.ridMask + 1)
	if step == 0 {
		step = 1
	}
	return c.ridBase | ((c.ridCounter * step) & c.ridMask)
}

func (c *x11Client) ShmFailed() bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.shmFailed
}

func (c *x11Client) DisableShm() {
	c.mu.Lock()
	c.shmFailed = true
	c.mu.Unlock()
}

func (c *x11Client) initShmLocked() {
	if x11ForceGetImage {
		log.Printf("x11-shm: принудительно отключён (DESKPORT_X11_FORCE_GETIMAGE), используется GetImage")
		return
	}
	ok, major := c.queryExtensionLocked("MIT-SHM")
	if !ok {
		log.Printf("x11-shm: расширение MIT-SHM недоступно на X-сервере, используется GetImage")
		return
	}
	var req [4]byte
	req[0] = major
	req[1] = 0 // X_ShmQueryVersion
	binary.LittleEndian.PutUint16(req[2:4], 1)
	_ = c.conn.SetDeadline(time.Now().Add(2 * time.Second))
	defer func() { _ = c.conn.SetDeadline(time.Time{}) }()
	if _, err := c.conn.Write(req[:]); err != nil {
		return
	}
	if _, _, err := c.readReplyLocked(c.nextSeq()); err != nil {
		return
	}
	c.shmMajor = major
	c.hasShm = true
}

func (c *x11Client) releaseShmLocked(sendDetach bool) {
	if c.shmSegID != 0 {
		if sendDetach && !c.closed && c.conn != nil {
			var req [8]byte
			req[0] = c.shmMajor
			req[1] = 2 // X_ShmDetach
			binary.LittleEndian.PutUint16(req[2:4], 2)
			binary.LittleEndian.PutUint32(req[4:8], c.shmSegID)
			_ = c.conn.SetWriteDeadline(time.Now().Add(500 * time.Millisecond))
			_, _ = c.conn.Write(req[:])
			_ = c.conn.SetWriteDeadline(time.Time{})
			_ = c.nextSeq()
		}
		c.shmSegID = 0
	}
	if len(c.shmData) > 0 {
		sysvShmDetach(c.shmData)
		c.shmData = nil
	}
	if c.shmID >= 0 {
		sysvShmRemove(c.shmID)
		c.shmID = -1
	}
}

func (c *x11Client) ensureShmLocked(need int) bool {
	if !c.hasShm || c.shmFailed || need <= 0 {
		return false
	}
	if len(c.shmData) >= need && c.shmSegID != 0 {
		return true
	}
	c.releaseShmLocked(true)

	shmID, data, err := sysvShmAlloc(need, c.ownerUID, c.ownerGID, c.hasOwnerUID)
	if err != nil {
		log.Printf("x11-shm: недоступен (%v), используется GetImage", err)
		c.shmFailed = true
		return false
	}
	segID := c.nextXIDLocked()
	var req [16]byte
	req[0] = c.shmMajor
	req[1] = 1 // X_ShmAttach
	binary.LittleEndian.PutUint16(req[2:4], 4)
	binary.LittleEndian.PutUint32(req[4:8], segID)
	binary.LittleEndian.PutUint32(req[8:12], uint32(shmID))
	req[12] = 0 // readOnly = false (Xorg пишет кадр в сегмент)

	_ = c.conn.SetDeadline(time.Now().Add(x11AttachTimeout))
	defer func() { _ = c.conn.SetDeadline(time.Time{}) }()
	if _, err := c.conn.Write(req[:]); err != nil {
		sysvShmDetach(data)
		sysvShmRemove(shmID)
		c.shmFailed = true
		return false
	}
	attachSeq := c.nextSeq()
	if err := c.syncExpectNoErrorLocked(attachSeq); err != nil {
		log.Printf("x11-shm: X_ShmAttach отклонён (%v), переключение на GetImage", err)
		sysvShmDetach(data)
		sysvShmRemove(shmID)
		c.shmFailed = true
		return false
	}
	// После успешного ShmAttach помечаем сегмент IPC_RMID — ядро Linux автоматически освободит его при выходе/сбое.
	sysvShmRemove(shmID)
	c.shmID = -1
	c.shmSegID = segID
	c.shmData = data
	log.Printf("x11-shm: активирован быстрый захват MIT-SHM (%d КБ)", need/1024)
	return true
}

func (c *x11Client) queryExtensionLocked(name string) (bool, byte) {
	p := pad4(len(name))
	reqLen := 2 + (len(name)+p)/4
	buf := make([]byte, reqLen*4)
	buf[0] = 98 // QueryExtension
	binary.LittleEndian.PutUint16(buf[2:4], uint16(reqLen))
	binary.LittleEndian.PutUint16(buf[4:6], uint16(len(name)))
	copy(buf[8:], name)

	_ = c.conn.SetDeadline(time.Now().Add(2 * time.Second))
	defer func() { _ = c.conn.SetDeadline(time.Time{}) }()
	if _, err := c.conn.Write(buf); err != nil {
		return false, 0
	}
	seq := c.nextSeq()
	hdr, _, err := c.readReplyLocked(seq)
	if err != nil {
		return false, 0
	}
	return hdr[8] != 0, hdr[9]
}

type x11ProtocolError struct {
	code  byte
	major byte
	minor uint16
}

func (e *x11ProtocolError) Error() string {
	return fmt.Sprintf("ошибка X11: code=%d major=%d minor=%d", e.code, e.major, e.minor)
}

func (c *x11Client) initXFixesLocked() {
	ok, major := c.queryExtensionLocked("XFIXES")
	if !ok {
		return
	}
	// XFixesQueryVersion (minor 0): запрашиваем версию 4.0 (GetCursorImage доступен с 2.0+)
	var req [12]byte
	req[0] = major
	req[1] = 0
	binary.LittleEndian.PutUint16(req[2:4], 3)
	binary.LittleEndian.PutUint32(req[4:8], 4)
	binary.LittleEndian.PutUint32(req[8:12], 0)

	_ = c.conn.SetDeadline(time.Now().Add(2 * time.Second))
	defer func() { _ = c.conn.SetDeadline(time.Time{}) }()
	if _, err := c.conn.Write(req[:]); err != nil {
		return
	}
	hdr, _, err := c.readReplyLocked(c.nextSeq())
	if err != nil {
		return
	}
	serverMajor := binary.LittleEndian.Uint32(hdr[8:12])
	if serverMajor < 2 {
		return
	}
	c.xfixesMajor = major
	c.hasXFixes = true
}

func blendPremulARGBCursorBGRA(dst []byte, dstW, dstH, drawX, drawY int, src []byte, srcW, srcH int) {
	dstStride := dstW * 4
	for sy := 0; sy < srcH; sy++ {
		dy := drawY + sy
		if dy < 0 {
			continue
		}
		if dy >= dstH {
			break
		}
		sRowOff := sy * srcW * 4
		dRowOff := dy * dstStride
		for sx := 0; sx < srcW; sx++ {
			dx := drawX + sx
			if dx < 0 {
				continue
			}
			if dx >= dstW {
				break
			}
			sp := sRowOff + sx*4
			// X11 LSBFirst CARD32 premultiplied ARGB лежит в памяти как [B, G, R, A]
			b := uint32(src[sp+0])
			g := uint32(src[sp+1])
			r := uint32(src[sp+2])
			a := uint32(src[sp+3])
			if a == 0 {
				continue
			}
			dp := dRowOff + dx*4
			if a == 255 {
				dst[dp+0] = byte(b)
				dst[dp+1] = byte(g)
				dst[dp+2] = byte(r)
				dst[dp+3] = 0xFF
				continue
			}
			invA := 255 - a
			nb := b + (uint32(dst[dp+0])*invA+127)/255
			ng := g + (uint32(dst[dp+1])*invA+127)/255
			nr := r + (uint32(dst[dp+2])*invA+127)/255
			if nb > 255 {
				nb = 255
			}
			if ng > 255 {
				ng = 255
			}
			if nr > 255 {
				nr = 255
			}
			dst[dp+0] = byte(nb)
			dst[dp+1] = byte(ng)
			dst[dp+2] = byte(nr)
			dst[dp+3] = 0xFF
		}
	}
}

var fallbackArrowCursor = []string{
	"B           ",
	"BB          ",
	"BWB         ",
	"BWWB        ",
	"BWWWB       ",
	"BWWWWB      ",
	"BWWWWWB     ",
	"BWWWWWWB    ",
	"BWWWWWWWB   ",
	"BWWWWWWWWB  ",
	"BWWWWWWWWWB ",
	"BWWWWWWBBBB ",
	"BWWBWWB     ",
	"BWBBWWB     ",
	"BB  BWWB    ",
	"B   BWWB    ",
	"     BWB    ",
	"     BBB    ",
}

func blendFallbackCursorBGRA(dst []byte, dstW, dstH, curX, curY int) {
	dstStride := dstW * 4
	for sy, row := range fallbackArrowCursor {
		dy := curY + sy
		if dy < 0 {
			continue
		}
		if dy >= dstH {
			break
		}
		dRowOff := dy * dstStride
		for sx := 0; sx < len(row); sx++ {
			ch := row[sx]
			if ch == ' ' {
				continue
			}
			dx := curX + sx
			if dx < 0 {
				continue
			}
			if dx >= dstW {
				break
			}
			dp := dRowOff + dx*4
			if ch == 'W' {
				dst[dp+0] = 0xFF
				dst[dp+1] = 0xFF
				dst[dp+2] = 0xFF
				dst[dp+3] = 0xFF
			} else {
				dst[dp+0] = 0x00
				dst[dp+1] = 0x00
				dst[dp+2] = 0x00
				dst[dp+3] = 0xFF
			}
		}
	}
}

func (c *x11Client) drawCursorOverlayLocked(dst []byte, x0, y0, w, h int) {
	if c.closed || w <= 0 || h <= 0 {
		return
	}
	if c.hasXFixes {
		// XFixesGetCursorImage (minor 4, xXFixesGetCursorImageReq = 4 байта)
		var req [4]byte
		req[0] = c.xfixesMajor
		req[1] = 4
		binary.LittleEndian.PutUint16(req[2:4], 1)
		if _, err := c.conn.Write(req[:]); err == nil {
			hdr, extra, rErr := c.readReplyLocked(c.nextSeq())
			if rErr == nil {
				cx := int(int16(binary.LittleEndian.Uint16(hdr[8:10])))
				cy := int(int16(binary.LittleEndian.Uint16(hdr[10:12])))
				cw := int(binary.LittleEndian.Uint16(hdr[12:14]))
				ch := int(binary.LittleEndian.Uint16(hdr[14:16]))
				xhot := int(binary.LittleEndian.Uint16(hdr[16:18]))
				yhot := int(binary.LittleEndian.Uint16(hdr[18:20]))
				if cw > 0 && ch > 0 && cw <= 512 && ch <= 512 && len(extra) >= cw*ch*4 {
					blendPremulARGBCursorBGRA(dst, w, h, cx-xhot-x0, cy-yhot-y0, extra, cw, ch)
					return
				}
			} else {
				var pe *x11ProtocolError
				if errors.As(rErr, &pe) {
					if pe.code == 1 || pe.code == 17 { // BadRequest / BadImplementation
						c.hasXFixes = false
					}
					// BadCursor и прочие ошибки протокола игнорируем и переходим на QueryPointer
				} else {
					// Ошибка сокета — не ломаем уже захваченный кадр, следующий GetImage обнаружит обрыв
					return
				}
			}
		} else {
			return
		}
	}

	// Резервный путь: QueryPointer (opcode 38) + встроенный курсор-стрелка
	var qp [8]byte
	qp[0] = 38
	binary.LittleEndian.PutUint16(qp[2:4], 2)
	binary.LittleEndian.PutUint32(qp[4:8], c.root)
	if _, err := c.conn.Write(qp[:]); err != nil {
		return
	}
	hdr, _, err := c.readReplyLocked(c.nextSeq())
	if err != nil || hdr[1] == 0 {
		return
	}
	cx := int(int16(binary.LittleEndian.Uint16(hdr[16:18])))
	cy := int(int16(binary.LittleEndian.Uint16(hdr[18:20])))
	blendFallbackCursorBGRA(dst, w, h, cx-x0, cy-y0)
}

func (c *x11Client) refreshMonitorsLocked() {
	if !c.hasRANDR {
		return
	}
	_ = c.conn.SetDeadline(time.Now().Add(2 * time.Second))
	defer func() { _ = c.conn.SetDeadline(time.Time{}) }()

	// RRQueryVersion (minor 0)
	var verReq [12]byte
	verReq[0] = c.randrMajor
	verReq[1] = 0
	binary.LittleEndian.PutUint16(verReq[2:4], 3)
	binary.LittleEndian.PutUint32(verReq[4:8], 1)
	binary.LittleEndian.PutUint32(verReq[8:12], 5)
	if _, err := c.conn.Write(verReq[:]); err != nil {
		return
	}
	if _, _, err := c.readReplyLocked(c.nextSeq()); err != nil {
		return
	}

	// RRGetScreenResourcesCurrent (minor 25)
	var resReq [8]byte
	resReq[0] = c.randrMajor
	resReq[1] = 25
	binary.LittleEndian.PutUint16(resReq[2:4], 2)
	binary.LittleEndian.PutUint32(resReq[4:8], c.root)
	if _, err := c.conn.Write(resReq[:]); err != nil {
		return
	}
	hdr, extra, err := c.readReplyLocked(c.nextSeq())
	if err != nil {
		return
	}
	configTS := binary.LittleEndian.Uint32(hdr[12:16])
	numCrtcs := int(binary.LittleEndian.Uint16(hdr[16:18]))
	if numCrtcs <= 0 || len(extra) < numCrtcs*4 {
		return
	}

	crtcs := make([]uint32, numCrtcs)
	for i := 0; i < numCrtcs; i++ {
		crtcs[i] = binary.LittleEndian.Uint32(extra[i*4 : i*4+4])
	}

	var mons []dpMonitorInfo
	for _, crtc := range crtcs {
		if crtc == 0 {
			continue
		}
		var crtcReq [12]byte
		crtcReq[0] = c.randrMajor
		crtcReq[1] = 20 // RRGetCrtcInfo
		binary.LittleEndian.PutUint16(crtcReq[2:4], 3)
		binary.LittleEndian.PutUint32(crtcReq[4:8], crtc)
		binary.LittleEndian.PutUint32(crtcReq[8:12], configTS)
		if _, err := c.conn.Write(crtcReq[:]); err != nil {
			continue
		}
		chdr, cextra, cerr := c.readReplyLocked(c.nextSeq())
		if cerr != nil || chdr[1] != 0 {
			continue
		}
		x := int(int16(binary.LittleEndian.Uint16(chdr[12:14])))
		y := int(int16(binary.LittleEndian.Uint16(chdr[14:16])))
		w := int(binary.LittleEndian.Uint16(chdr[16:18]))
		h := int(binary.LittleEndian.Uint16(chdr[18:20]))
		numOut := int(binary.LittleEndian.Uint16(chdr[28:30]))
		if w <= 0 || h <= 0 {
			continue
		}
		label := fmt.Sprintf("Монитор %d", len(mons)+1)
		if numOut > 0 && len(cextra) >= 4 {
			outID := binary.LittleEndian.Uint32(cextra[0:4])
			if outID != 0 {
				if name := c.getOutputNameLocked(outID, configTS); name != "" {
					label = name
				}
			}
		}
		mons = append(mons, dpMonitorInfo{
			Index:   len(mons),
			Label:   label,
			X:       x,
			Y:       y,
			Width:   w,
			Height:  h,
			Primary: x == 0 && y == 0,
		})
	}
	if len(mons) == 0 {
		return
	}
	sort.Slice(mons, func(i, j int) bool {
		if mons[i].Primary != mons[j].Primary {
			return mons[i].Primary
		}
		if mons[i].X != mons[j].X {
			return mons[i].X < mons[j].X
		}
		return mons[i].Y < mons[j].Y
	})
	hasPrimary := false
	for i := range mons {
		mons[i].Index = i
		if mons[i].Primary {
			hasPrimary = true
		}
	}
	if !hasPrimary {
		mons[0].Primary = true
	}
	c.monitors = mons
}

func (c *x11Client) getOutputNameLocked(outputID, configTS uint32) string {
	var req [12]byte
	req[0] = c.randrMajor
	req[1] = 9 // RRGetOutputInfo
	binary.LittleEndian.PutUint16(req[2:4], 3)
	binary.LittleEndian.PutUint32(req[4:8], outputID)
	binary.LittleEndian.PutUint32(req[8:12], configTS)
	if _, err := c.conn.Write(req[:]); err != nil {
		return ""
	}
	hdr, extra, err := c.readReplyLocked(c.nextSeq())
	if err != nil || hdr[1] != 0 || len(extra) < 4 {
		return ""
	}
	numCrtcs := int(binary.LittleEndian.Uint16(hdr[26:28]))
	numModes := int(binary.LittleEndian.Uint16(hdr[28:30]))
	numClones := int(binary.LittleEndian.Uint16(extra[0:2]))
	nameLen := int(binary.LittleEndian.Uint16(extra[2:4]))
	nameOff := 4 + (numCrtcs+numModes+numClones)*4
	if nameLen <= 0 || nameOff+nameLen > len(extra) {
		return ""
	}
	return strings.TrimSpace(string(extra[nameOff : nameOff+nameLen]))
}

func (c *x11Client) loadKeyboardMappingLocked() {
	if c.maxKeycode < c.minKeycode || c.minKeycode == 0 {
		return
	}
	count := int(c.maxKeycode) - int(c.minKeycode) + 1
	if count <= 0 || count > 248 {
		return
	}
	var req [8]byte
	req[0] = 101 // GetKeyboardMapping
	binary.LittleEndian.PutUint16(req[2:4], 2)
	req[4] = c.minKeycode
	req[5] = byte(count)

	_ = c.conn.SetDeadline(time.Now().Add(2 * time.Second))
	defer func() { _ = c.conn.SetDeadline(time.Time{}) }()
	if _, err := c.conn.Write(req[:]); err != nil {
		return
	}
	hdr, extra, err := c.readReplyLocked(c.nextSeq())
	if err != nil {
		return
	}
	perCode := int(hdr[1])
	if perCode <= 0 || len(extra) < count*perCode*4 {
		return
	}
	km := make(map[uint32]x11KeyMapping, count*2)
	var shiftKey byte
	for i := 0; i < count; i++ {
		kc := byte(int(c.minKeycode) + i)
		base := i * perCode * 4
		for col := 0; col < perCode; col++ {
			ks := binary.LittleEndian.Uint32(extra[base+col*4 : base+col*4+4])
			if ks == 0 {
				continue
			}
			if ks == 0xFFE1 && shiftKey == 0 { // Shift_L
				shiftKey = kc
			}
			if _, exists := km[ks]; !exists {
				// Колонки 1 и 3 требуют Shift в стандартных XKB-раскладках
				needShift := col == 1 || col == 3
				km[ks] = x11KeyMapping{keycode: kc, shift: needShift}
			}
		}
	}
	if shiftKey == 0 {
		shiftKey = 50 // стандартный X11 keycode Shift_L
	}
	c.keyMap = km
	c.shiftKey = shiftKey
}

func (c *x11Client) Size() (int, int) {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.captureW, c.captureH
}

func (c *x11Client) ListMonitors() ([]dpMonitorInfo, int) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.hasRANDR && !c.closed {
		c.refreshMonitorsLocked()
	}
	out := make([]dpMonitorInfo, len(c.monitors))
	copy(out, c.monitors)
	return out, c.activeMonitor
}

func (c *x11Client) SelectMonitor(index int) (int, int, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.closed {
		return 0, 0, errors.New("X11-соединение закрыто")
	}
	if index < 0 {
		c.activeMonitor = -1
		c.captureX = 0
		c.captureY = 0
		c.captureW = c.rootW
		c.captureH = c.rootH
		return c.captureW, c.captureH, nil
	}
	if index >= len(c.monitors) {
		return c.captureW, c.captureH, fmt.Errorf("монитор %d не найден", index)
	}
	m := c.monitors[index]
	cx, cy := m.X, m.Y
	cw, ch := m.Width, m.Height
	if cx < 0 {
		cx = 0
	}
	if cy < 0 {
		cy = 0
	}
	if cx+cw > c.rootW {
		cw = c.rootW - cx
	}
	if cy+ch > c.rootH {
		ch = c.rootH - cy
	}
	if cw <= 0 || ch <= 0 {
		return c.captureW, c.captureH, errors.New("некорректные границы монитора")
	}
	c.activeMonitor = index
	c.captureX = cx
	c.captureY = cy
	c.captureW = cw
	c.captureH = ch
	c.prevW, c.prevH = 0, 0
	return cw, ch, nil
}

func maskShiftBits(mask uint32) (shift uint, maxVal uint32) {
	if mask == 0 {
		return 0, 255
	}
	for (mask & 1) == 0 {
		mask >>= 1
		shift++
	}
	return shift, mask
}

func (c *x11Client) convertImageToBGRA(src, dst []byte, w, h, srcStride int, fastBGRX bool) {
	dstStride := w * 4
	bytesPerPx := c.bpp / 8
	rShift, rMax := maskShiftBits(c.visual.redMask)
	gShift, gMax := maskShiftBits(c.visual.greenMask)
	bShift, bMax := maskShiftBits(c.visual.blueMask)

	if fastBGRX && srcStride == dstStride {
		need := dstStride * h
		copy(dst[:need], src[:need])
		return
	}
	for ry := 0; ry < h; ry++ {
		sRow := src[ry*srcStride : ry*srcStride+w*bytesPerPx]
		dRow := dst[ry*dstStride : ry*dstStride+dstStride]
		if fastBGRX {
			copy(dRow, sRow)
			continue
		}
		for rx := 0; rx < w; rx++ {
			sp := rx * bytesPerPx
			var pix uint32
			switch bytesPerPx {
			case 4:
				if c.imgByteOrder == 0 {
					pix = binary.LittleEndian.Uint32(sRow[sp : sp+4])
				} else {
					pix = binary.BigEndian.Uint32(sRow[sp : sp+4])
				}
			case 3:
				if c.imgByteOrder == 0 {
					pix = uint32(sRow[sp]) | uint32(sRow[sp+1])<<8 | uint32(sRow[sp+2])<<16
				} else {
					pix = uint32(sRow[sp])<<16 | uint32(sRow[sp+1])<<8 | uint32(sRow[sp+2])
				}
			case 2:
				if c.imgByteOrder == 0 {
					pix = uint32(binary.LittleEndian.Uint16(sRow[sp : sp+2]))
				} else {
					pix = uint32(binary.BigEndian.Uint16(sRow[sp : sp+2]))
				}
			}
			dp := rx * 4
			dRow[dp+0] = byte(((pix & c.visual.blueMask) >> bShift) * 255 / bMax)
			dRow[dp+1] = byte(((pix & c.visual.greenMask) >> gShift) * 255 / gMax)
			dRow[dp+2] = byte(((pix & c.visual.redMask) >> rShift) * 255 / rMax)
			dRow[dp+3] = 0xFF
		}
	}
}

func (c *x11Client) readGetImageReplyIntoLocked(wantSeq uint16, dst []byte, need int) error {
	var hdr [32]byte
	for {
		if _, err := io.ReadFull(c.conn, hdr[:]); err != nil {
			return err
		}
		typ := hdr[0]
		seq := binary.LittleEndian.Uint16(hdr[2:4])
		if typ == 0 {
			if seq != wantSeq {
				continue
			}
			return &x11ProtocolError{
				code:  hdr[1],
				major: hdr[10],
				minor: binary.LittleEndian.Uint16(hdr[8:10]),
			}
		}
		if typ == 1 {
			extraUnits := binary.LittleEndian.Uint32(hdr[4:8])
			if extraUnits > 32*1024*1024 {
				return fmt.Errorf("слишком большой ответ X11: %d слов", extraUnits)
			}
			extraLen := int(extraUnits) * 4
			if seq != wantSeq {
				if extraLen > 0 {
					if cap(c.replyBuf) < extraLen {
						c.replyBuf = make([]byte, extraLen)
					}
					if _, err := io.ReadFull(c.conn, c.replyBuf[:extraLen]); err != nil {
						return err
					}
				}
				continue
			}
			if extraLen < need {
				if extraLen > 0 {
					if _, err := io.ReadFull(c.conn, dst[:extraLen]); err != nil {
						return err
					}
				}
				return fmt.Errorf("неполный ответ X11 GetImage: %d < %d", extraLen, need)
			}
			if _, err := io.ReadFull(c.conn, dst[:need]); err != nil {
				return err
			}
			rem := extraLen - need
			for rem > 0 {
				var drain [4096]byte
				chunk := rem
				if chunk > len(drain) {
					chunk = len(drain)
				}
				n, err := io.ReadFull(c.conn, drain[:chunk])
				if err != nil {
					return err
				}
				rem -= n
			}
			return nil
		}
	}
}

func (c *x11Client) CaptureBGRA(dst []byte) ([]byte, int, int, error) {
	frame, w, h, _, err := c.captureFrame(dst, false)
	return frame, w, h, err
}

func (c *x11Client) CaptureBGRADiff(dst []byte) ([]byte, int, int, bool, error) {
	return c.captureFrame(dst, true)
}

func (c *x11Client) captureFrame(dst []byte, comparePrev bool) ([]byte, int, int, bool, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.closed {
		return nil, 0, 0, false, errors.New("X11-соединение закрыто")
	}

	x0 := c.captureX
	y0 := c.captureY
	w := c.captureW
	h := c.captureH
	if w <= 0 || h <= 0 || x0 < 0 || y0 < 0 || x0+w > c.rootW || y0+h > c.rootH {
		return nil, 0, 0, false, fmt.Errorf("некорректная область захвата X11: %dx%d+%d+%d", w, h, x0, y0)
	}

	total := w * h * 4
	if cap(dst) < total {
		dst = make([]byte, total)
	} else {
		dst = dst[:total]
	}

	padBits := c.scanlinePad
	if padBits <= 0 {
		padBits = 32
	}
	srcStride := ((w*c.bpp + padBits - 1) / padBits) * (padBits / 8)
	dstStride := w * 4

	fastBGRX := c.bpp == 32 && c.imgByteOrder == 0 &&
		c.visual.redMask == 0x00FF0000 &&
		c.visual.greenMask == 0x0000FF00 &&
		c.visual.blueMask == 0x000000FF

	reusedDst := comparePrev && c.prevHasDst && len(dst) == total && c.prevW == w && c.prevH == h
	if cap(dst) < total {
		dst = make([]byte, total)
		reusedDst = false
	} else {
		dst = dst[:total]
	}

	prevShapeMatches := len(c.prevFrame) == total && c.prevW == w && c.prevH == h
	syncDiff := func(src []byte, copyChangedToDst bool) bool {
		if !comparePrev {
			if copyChangedToDst {
				copy(dst, src)
			}
			c.prevHasDst = false
			return false
		}
		if !prevShapeMatches {
			if copyChangedToDst {
				copy(dst, src)
			}
			if cap(c.prevFrame) < total {
				c.prevFrame = make([]byte, total)
			} else {
				c.prevFrame = c.prevFrame[:total]
			}
			copy(c.prevFrame, src)
			c.prevW, c.prevH = w, h
			c.prevHasDst = true
			return false
		}
		if copyChangedToDst && reusedDst {
			anyChanged := false
			for off := 0; off < total; off += dstStride {
				end := off + dstStride
				sRow := src[off:end]
				pRow := c.prevFrame[off:end]
				if bytes.Equal(sRow, pRow) {
					continue
				}
				anyChanged = true
				copy(pRow, sRow)
				copy(dst[off:end], sRow)
			}
			c.prevHasDst = true
			return !anyChanged
		}
		if bytes.Equal(src, c.prevFrame) {
			c.prevHasDst = reusedDst
			return true
		}
		if copyChangedToDst {
			copy(dst, src)
		}
		for off := 0; off < total; off += dstStride {
			end := off + dstStride
			sRow := src[off:end]
			pRow := c.prevFrame[off:end]
			if !bytes.Equal(sRow, pRow) {
				copy(pRow, sRow)
			}
		}
		c.prevHasDst = true
		return false
	}

	// 1. Быстрый путь MIT-SHM: один запрос ShmGetImage прямо в общую память (без пересылки 8–33 МБ по сокету).
	shmNeed := srcStride * h
	shmReady := c.ensureShmLocked(shmNeed)
	_ = c.conn.SetDeadline(time.Now().Add(x11CaptureTimeout))
	defer func() { _ = c.conn.SetDeadline(time.Time{}) }()
	if shmReady {
		var sreq [32]byte
		sreq[0] = c.shmMajor
		sreq[1] = 4 // X_ShmGetImage
		binary.LittleEndian.PutUint16(sreq[2:4], 8)
		binary.LittleEndian.PutUint32(sreq[4:8], c.root)
		binary.LittleEndian.PutUint16(sreq[8:10], uint16(int16(x0)))
		binary.LittleEndian.PutUint16(sreq[10:12], uint16(int16(y0)))
		binary.LittleEndian.PutUint16(sreq[12:14], uint16(w))
		binary.LittleEndian.PutUint16(sreq[14:16], uint16(h))
		binary.LittleEndian.PutUint32(sreq[16:20], 0xFFFFFFFF)
		sreq[20] = 2 // ZPixmap
		binary.LittleEndian.PutUint32(sreq[24:28], c.shmSegID)
		binary.LittleEndian.PutUint32(sreq[28:32], 0) // offset

		if _, err := c.conn.Write(sreq[:]); err != nil {
			return nil, 0, 0, false, err
		}
		_, _, err := c.readReplyLocked(c.nextSeq())
		if err == nil {
			if fastBGRX && srcStride == dstStride {
				buf := c.shmData[:total]
				c.drawCursorOverlayLocked(buf, x0, y0, w, h)
				unchanged := syncDiff(buf, true)
				return dst, w, h, unchanged, nil
			}
			c.convertImageToBGRA(c.shmData[:shmNeed], dst, w, h, srcStride, fastBGRX)
			c.drawCursorOverlayLocked(dst, x0, y0, w, h)
			unchanged := syncDiff(dst, false)
			return dst, w, h, unchanged, nil
		}
		if isX11Timeout(err) {
			c.shmFailed = true
		}
		var pe *x11ProtocolError
		if errors.As(err, &pe) && (pe.code == 10 || pe.code == 17 || pe.code >= 128) {
			log.Printf("x11-shm: ошибка ShmGetImage (%v), переключение на GetImage", err)
			c.releaseShmLocked(true)
			c.shmFailed = true
		} else {
			return nil, 0, 0, false, err
		}
	}

	// 2. Резервный путь GetImage с конвейеризацией (один Write всех полос + прямое чтение в dst без аллокаций).
	const maxStripBytes = 1536 * 1024
	stripRows := maxStripBytes / srcStride
	if stripRows < 16 {
		stripRows = 16
	}
	if stripRows > 256 {
		stripRows = 256
	}
	if stripRows > h {
		stripRows = h
	}

	type stripMeta struct {
		rowOff int
		rows   int
		seq    uint16
	}
	numStrips := (h + stripRows - 1) / stripRows
	reqTotal := numStrips * 20
	if cap(c.reqBuf) < reqTotal {
		c.reqBuf = make([]byte, reqTotal)
	}
	reqs := c.reqBuf[:reqTotal]
	strips := make([]stripMeta, 0, numStrips)

	for rowOff, si := 0, 0; rowOff < h; rowOff, si = rowOff+stripRows, si+1 {
		rows := stripRows
		if rowOff+rows > h {
			rows = h - rowOff
		}
		off := si * 20
		reqs[off+0] = 73 // GetImage
		reqs[off+1] = 2  // ZPixmap
		binary.LittleEndian.PutUint16(reqs[off+2:off+4], 5)
		binary.LittleEndian.PutUint32(reqs[off+4:off+8], c.root)
		binary.LittleEndian.PutUint16(reqs[off+8:off+10], uint16(int16(x0)))
		binary.LittleEndian.PutUint16(reqs[off+10:off+12], uint16(int16(y0+rowOff)))
		binary.LittleEndian.PutUint16(reqs[off+12:off+14], uint16(w))
		binary.LittleEndian.PutUint16(reqs[off+14:off+16], uint16(rows))
		binary.LittleEndian.PutUint32(reqs[off+16:off+20], 0xFFFFFFFF)
		strips = append(strips, stripMeta{rowOff: rowOff, rows: rows, seq: c.nextSeq()})
	}

	if _, err := c.conn.Write(reqs); err != nil {
		return nil, 0, 0, false, err
	}

	directRead := fastBGRX && srcStride == dstStride
	for _, st := range strips {
		need := srcStride * st.rows
		if directRead {
			dStart := st.rowOff * dstStride
			if err := c.readGetImageReplyIntoLocked(st.seq, dst[dStart:dStart+need], need); err != nil {
				return nil, 0, 0, false, err
			}
			continue
		}
		_, extra, err := c.readReplyLocked(st.seq)
		if err != nil {
			return nil, 0, 0, false, err
		}
		if len(extra) < need {
			return nil, 0, 0, false, fmt.Errorf("неполный ответ X11 GetImage: %d < %d", len(extra), need)
		}
		c.convertImageToBGRA(extra[:need], dst[st.rowOff*dstStride:], w, st.rows, srcStride, fastBGRX)
	}

	c.drawCursorOverlayLocked(dst, x0, y0, w, h)
	unchanged := syncDiff(dst, false)
	return dst, w, h, unchanged, nil
}

func (c *x11Client) sendFakeInputLocked(evType, detail byte, rootX, rootY int) error {
	if !c.hasXTest || c.closed {
		return nil
	}
	var req [36]byte
	req[0] = c.xtestMajor
	req[1] = 2 // FakeInput
	binary.LittleEndian.PutUint16(req[2:4], 9)
	req[4] = evType
	req[5] = detail
	binary.LittleEndian.PutUint32(req[12:16], c.root)
	binary.LittleEndian.PutUint16(req[24:26], uint16(int16(rootX)))
	binary.LittleEndian.PutUint16(req[26:28], uint16(int16(rootY)))
	_ = c.conn.SetWriteDeadline(time.Now().Add(500 * time.Millisecond))
	defer func() { _ = c.conn.SetWriteDeadline(time.Time{}) }()
	_, err := c.conn.Write(req[:])
	if err == nil {
		// XTEST FakeInput — полноценный X11-запрос (пусть и без ответа):
		// он увеличивает sequence number на стороне X-сервера.
		// Без этого счётчик расходится, и следующий readReplyLocked ждёт чужой seq до таймаута.
		_ = c.nextSeq()
	}
	return err
}

func (c *x11Client) PointerEvent(x, y int, mask byte) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if !c.hasXTest || c.closed {
		return
	}
	rx := c.captureX + x
	ry := c.captureY + y
	if rx < 0 {
		rx = 0
	} else if rx >= c.rootW {
		rx = c.rootW - 1
	}
	if ry < 0 {
		ry = 0
	} else if ry >= c.rootH {
		ry = c.rootH - 1
	}
	_ = c.sendFakeInputLocked(6, 0, rx, ry) // MotionNotify

	if !c.hasBtnState {
		c.lastBtnMask = 0
		c.hasBtnState = true
	}
	prev := c.lastBtnMask
	c.lastBtnMask = mask
	for bit := uint(0); bit < 7; bit++ {
		bm := byte(1 << bit)
		btn := byte(bit + 1)
		wasDown := (prev & bm) != 0
		isDown := (mask & bm) != 0
		if bit >= 3 {
			// Колёсико мыши: одиночный press+release при установке бита
			if isDown && !wasDown {
				_ = c.sendFakeInputLocked(4, btn, rx, ry)
				_ = c.sendFakeInputLocked(5, btn, rx, ry)
			}
			continue
		}
		if isDown && !wasDown {
			_ = c.sendFakeInputLocked(4, btn, rx, ry)
		} else if !isDown && wasDown {
			_ = c.sendFakeInputLocked(5, btn, rx, ry)
		}
	}
}

func unicodeCyrillicToX11Keysym(ks uint32) uint32 {
	if ks < 0x01000400 || ks > 0x0100045F {
		return ks
	}
	r := rune(ks - 0x01000000)
	// Стандартное соответствие X11 Cyrillic_* keysyms (0x06xx)
	switch {
	case r == 'Ё':
		return 0x06B3
	case r == 'ё':
		return 0x06A3
	case r >= 'А' && r <= 'Я':
		// X11 Cyrillic порядок идёт не строго по Unicode — таблица для точного соответствия
		tbl := [32]uint32{
			0x06E1, 0x06E2, 0x06F7, 0x06E7, 0x06E4, 0x06E5, 0x06F6, 0x06FA, // А-З
			0x06E9, 0x06EA, 0x06EB, 0x06EC, 0x06ED, 0x06EE, 0x06EF, 0x06F0, // И-П
			0x06F2, 0x06F3, 0x06F4, 0x06F5, 0x06E6, 0x06E8, 0x06E3, 0x06FE, // Р-Ч
			0x06FB, 0x06FD, 0x06FF, 0x06F9, 0x06F8, 0x06FC, 0x06E0, 0x06F1, // Ш-Я
		}
		return tbl[r-'А']
	case r >= 'а' && r <= 'я':
		tbl := [32]uint32{
			0x06C1, 0x06C2, 0x06D7, 0x06C7, 0x06C4, 0x06C5, 0x06D6, 0x06DA, // а-з
			0x06C9, 0x06CA, 0x06CB, 0x06CC, 0x06CD, 0x06CE, 0x06CF, 0x06D0, // и-п
			0x06D2, 0x06D3, 0x06D4, 0x06D5, 0x06C6, 0x06C8, 0x06C3, 0x06DE, // р-ч
			0x06DB, 0x06DD, 0x06DF, 0x06D9, 0x06D8, 0x06DC, 0x06C0, 0x06D1, // ш-я
		}
		return tbl[r-'а']
	}
	return ks
}

func (c *x11Client) KeyEvent(down bool, keysym uint32) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if !c.hasXTest || c.closed {
		return
	}
	m, ok := c.keyMap[keysym]
	if !ok {
		alt := unicodeCyrillicToX11Keysym(keysym)
		if alt != keysym {
			m, ok = c.keyMap[alt]
		}
	}
	if !ok && keysym >= 0x01000020 && keysym <= 0x0100007E {
		m, ok = c.keyMap[keysym-0x01000000]
	}
	if !ok && keysym >= 'A' && keysym <= 'Z' {
		if lm, lok := c.keyMap[keysym+32]; lok {
			m = x11KeyMapping{keycode: lm.keycode, shift: true}
			ok = true
		}
	}
	if !ok || m.keycode == 0 {
		return
	}
	evType := byte(3) // KeyRelease
	if down {
		evType = 2 // KeyPress
		if m.shift && c.shiftKey != 0 {
			_ = c.sendFakeInputLocked(2, c.shiftKey, 0, 0)
		}
	}
	_ = c.sendFakeInputLocked(evType, m.keycode, 0, 0)
	if !down && m.shift && c.shiftKey != 0 {
		_ = c.sendFakeInputLocked(3, c.shiftKey, 0, 0)
	}
}

func (c *x11Client) Close() {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.closed {
		return
	}
	c.releaseShmLocked(true)
	c.closed = true
	if c.conn != nil {
		_ = c.conn.Close()
	}
}
