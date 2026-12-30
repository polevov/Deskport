//go:build windows

package main

import (
	"bufio"
	"bytes"
	"context"
	"crypto/rand"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"syscall"
	"time"
	"unsafe"
)

const (
	smCxScreen        = 0
	smCyScreen        = 1
	smXVirtualScreen  = 76
	smYVirtualScreen  = 77
	smCxVirtualScreen = 78
	smCyVirtualScreen = 79
	monitorInfoPrimary = 1

	srccopy    = 0x00CC0020
	captureBlt = 0x40000000
	biRGB      = 0

	cursorShowing = 0x00000001
	diNormal      = 0x0003

	desktopAccessAll = 0x01FF

	tokenAllAccess        = 0x000F01FF
	tokenSessionIDClass   = 12
	securityImpersonation = 2
	tokenPrimary          = 1
	createNoWindow        = 0x08000000
	invalidSessionID      = 0xFFFFFFFF

	inputMouse    = 0
	inputKeyboard = 1

	mouseeventfMove       = 0x0001
	mouseeventfLeftDown   = 0x0002
	mouseeventfLeftUp     = 0x0004
	mouseeventfRightDown  = 0x0008
	mouseeventfRightUp    = 0x0010
	mouseeventfMiddleDown = 0x0020
	mouseeventfMiddleUp   = 0x0040
	mouseeventfWheel       = 0x0800
	mouseeventfVirtualDesk = 0x4000
	mouseeventfAbsolute    = 0x8000

	keyeventfExtendedKey = 0x0001
	keyeventfKeyUp       = 0x0002
	keyeventfUnicode     = 0x0004
	mapvkVkToVsc         = 0

	modLeftMask  uint8 = 1
	modRightMask uint8 = 2

	// Протокол локального IPC между службой (Session 0) и помощником рабочего стола (Session 1+)
	helperCmdInit       byte = 1
	helperCmdCapture    byte = 2
	helperCmdPointer    byte = 3
	helperCmdKey        byte = 4
	helperCmdQuit       byte = 5
	helperCmdMonitors     byte = 6
	helperCmdSetMonitor   byte = 7
	helperCmdSetClipFiles byte = 8
	helperCmdGetClipFiles byte = 9
	helperCmdCaptureDiff  byte = 10
	helperCmdLock         byte = 11
	helperCmdBlockInput   byte = 12

	cfHDrop        = 15
	gmemMoveable   = 0x0002
	gmemZeroInit   = 0x0040
)

type winPoint struct {
	X int32
	Y int32
}

type winRect struct {
	Left   int32
	Top    int32
	Right  int32
	Bottom int32
}

type winMonitorInfo struct {
	CbSize    uint32
	RcMonitor winRect
	RcWork    winRect
	DwFlags   uint32
}

type winBitmapInfoHeader struct {
	BiSize          uint32
	BiWidth         int32
	BiHeight        int32
	BiPlanes        uint16
	BiBitCount      uint16
	BiCompression   uint32
	BiSizeImage     uint32
	BiXPelsPerMeter int32
	BiYPelsPerMeter int32
	BiClrUsed       uint32
	BiClrImportant  uint32
}

type winBitmapInfo struct {
	BmiHeader winBitmapInfoHeader
	BmiColors [1]uint32
}

type winCursorInfo struct {
	CbSize      uint32
	Flags       uint32
	HCursor     uintptr
	PtScreenPos winPoint
}

type winIconInfo struct {
	FIcon    uint32
	XHotspot uint32
	YHotspot uint32
	HbmMask  uintptr
	HbmColor uintptr
}

type winMouseInput struct {
	Dx          int32
	Dy          int32
	MouseData   uint32
	DwFlags     uint32
	Time        uint32
	DwExtraInfo uintptr
}

type winKeybdInput struct {
	WVk         uint16
	WScan       uint16
	DwFlags     uint32
	Time        uint32
	DwExtraInfo uintptr
}

// winInput гарантирует точный размер структуры INPUT для SendInput: 40 байт на amd64 и 28 байт на 386.
type winInput struct {
	Type uint32
	Mi   winMouseInput
}

var (
	modUser32   = syscall.NewLazyDLL("user32.dll")
	modGdi32    = syscall.NewLazyDLL("gdi32.dll")
	modKernel32 = syscall.NewLazyDLL("kernel32.dll")
	modWtsapi32 = syscall.NewLazyDLL("wtsapi32.dll")
	modShell32  = syscall.NewLazyDLL("shell32.dll")

	procSetProcessDPIAware = modUser32.NewProc("SetProcessDPIAware")
	procGetSystemMetrics   = modUser32.NewProc("GetSystemMetrics")
	procGetDC              = modUser32.NewProc("GetDC")
	procReleaseDC          = modUser32.NewProc("ReleaseDC")
	procOpenInputDesktop   = modUser32.NewProc("OpenInputDesktop")
	procSetThreadDesktop   = modUser32.NewProc("SetThreadDesktop")
	procCloseDesktop       = modUser32.NewProc("CloseDesktop")
	procGetCursorInfo      = modUser32.NewProc("GetCursorInfo")
	procGetIconInfo        = modUser32.NewProc("GetIconInfo")
	procDrawIconEx          = modUser32.NewProc("DrawIconEx")
	procSendInput           = modUser32.NewProc("SendInput")
	procMapVirtualKeyW      = modUser32.NewProc("MapVirtualKeyW")
	procEnumDisplayMonitors = modUser32.NewProc("EnumDisplayMonitors")
	procGetMonitorInfoW     = modUser32.NewProc("GetMonitorInfoW")
	procLockWorkStation     = modUser32.NewProc("LockWorkStation")
	procBlockInput          = modUser32.NewProc("BlockInput")

	procCreateCompatibleDC = modGdi32.NewProc("CreateCompatibleDC")
	procDeleteDC           = modGdi32.NewProc("DeleteDC")
	procCreateDIBSection   = modGdi32.NewProc("CreateDIBSection")
	procSelectObject       = modGdi32.NewProc("SelectObject")
	procDeleteObject       = modGdi32.NewProc("DeleteObject")
	procBitBlt             = modGdi32.NewProc("BitBlt")

	procGetCurrentProcessId        = modKernel32.NewProc("GetCurrentProcessId")
	procProcessIdToSessionId       = modKernel32.NewProc("ProcessIdToSessionId")
	procWTSGetActiveConsoleSession = modKernel32.NewProc("WTSGetActiveConsoleSessionId")
	procTerminateProcess           = modKernel32.NewProc("TerminateProcess")
	procWTSSendMessageW            = modWtsapi32.NewProc("WTSSendMessageW")

	procOpenProcessToken    = modAdvapi32.NewProc("OpenProcessToken")
	procDuplicateTokenEx    = modAdvapi32.NewProc("DuplicateTokenEx")
	procSetTokenInformation = modAdvapi32.NewProc("SetTokenInformation")
	procCreateProcessAsUser = modAdvapi32.NewProc("CreateProcessAsUserW")

	procOpenClipboard    = modUser32.NewProc("OpenClipboard")
	procCloseClipboard   = modUser32.NewProc("CloseClipboard")
	procEmptyClipboard   = modUser32.NewProc("EmptyClipboard")
	procGetClipboardData = modUser32.NewProc("GetClipboardData")
	procSetClipboardData = modUser32.NewProc("SetClipboardData")
	procGlobalAlloc      = modKernel32.NewProc("GlobalAlloc")
	procGlobalLock       = modKernel32.NewProc("GlobalLock")
	procGlobalUnlock     = modKernel32.NewProc("GlobalUnlock")
	procGlobalFree       = modKernel32.NewProc("GlobalFree")
	procDragQueryFileW   = modShell32.NewProc("DragQueryFileW")

	enumMonMu     sync.Mutex
	enumMonOnce   sync.Once
	enumMonCB     uintptr
	enumMonResult []dpMonitorInfo
)

func enumerateWinMonitors() []dpMonitorInfo {
	enumMonOnce.Do(func() {
		enumMonCB = syscall.NewCallback(func(hMon, _hdc, _lprc, _data uintptr) uintptr {
			var mi winMonitorInfo
			mi.CbSize = uint32(unsafe.Sizeof(mi))
			if ok, _, _ := procGetMonitorInfoW.Call(hMon, uintptr(unsafe.Pointer(&mi))); ok != 0 {
				w := int(mi.RcMonitor.Right - mi.RcMonitor.Left)
				h := int(mi.RcMonitor.Bottom - mi.RcMonitor.Top)
				if w > 0 && h > 0 {
					idx := len(enumMonResult)
					enumMonResult = append(enumMonResult, dpMonitorInfo{
						Index:   idx,
						Label:   fmt.Sprintf("Монитор %d", idx+1),
						X:       int(mi.RcMonitor.Left),
						Y:       int(mi.RcMonitor.Top),
						Width:   w,
						Height:  h,
						Primary: (mi.DwFlags & monitorInfoPrimary) != 0,
					})
				}
			}
			return 1
		})
	})
	enumMonMu.Lock()
	defer enumMonMu.Unlock()
	enumMonResult = nil
	_, _, _ = procEnumDisplayMonitors.Call(0, 0, enumMonCB, 0)
	if len(enumMonResult) == 0 {
		wPtr, _, _ := procGetSystemMetrics.Call(smCxScreen)
		hPtr, _, _ := procGetSystemMetrics.Call(smCyScreen)
		if int(wPtr) > 0 && int(hPtr) > 0 {
			return []dpMonitorInfo{{
				Index: 0, Label: "Монитор 1", X: 0, Y: 0, Width: int(wPtr), Height: int(hPtr), Primary: true,
			}}
		}
		return nil
	}
	out := make([]dpMonitorInfo, len(enumMonResult))
	copy(out, enumMonResult)
	return out
}

func virtualScreenBounds() (vx, vy, vw, vh int) {
	xPtr, _, _ := procGetSystemMetrics.Call(smXVirtualScreen)
	yPtr, _, _ := procGetSystemMetrics.Call(smYVirtualScreen)
	wPtr, _, _ := procGetSystemMetrics.Call(smCxVirtualScreen)
	hPtr, _, _ := procGetSystemMetrics.Call(smCyVirtualScreen)
	vx, vy = int(int32(xPtr)), int(int32(yPtr))
	vw, vh = int(wPtr), int(hPtr)
	if vw <= 0 || vh <= 0 {
		w2, _, _ := procGetSystemMetrics.Call(smCxScreen)
		h2, _, _ := procGetSystemMetrics.Call(smCyScreen)
		return 0, 0, int(w2), int(h2)
	}
	return vx, vy, vw, vh
}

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

func currentSessionID() uint32 {
	pid, _, _ := procGetCurrentProcessId.Call()
	var sess uint32
	r1, _, _ := procProcessIdToSessionId.Call(pid, uintptr(unsafe.Pointer(&sess)))
	if r1 == 0 {
		return 0
	}
	return sess
}

func activeConsoleSessionID() uint32 {
	r1, _, _ := procWTSGetActiveConsoleSession.Call()
	return uint32(r1)
}

func attachInputDesktop() uintptr {
	hDesk, _, _ := procOpenInputDesktop.Call(0, 0, desktopAccessAll)
	if hDesk == 0 {
		return 0
	}
	r1, _, _ := procSetThreadDesktop.Call(hDesk)
	if r1 == 0 {
		_, _, _ = procCloseDesktop.Call(hDesk)
		return 0
	}
	return hDesk
}

// --- Прямой GDI-захват и ввод (используется внутри интерактивной сессии пользователя) ---

type gdiDesktop struct {
	mu          sync.Mutex
	activeMon   int // -1 = все мониторы, >=0 = индекс монитора
	capX        int
	capY        int
	width       int
	height      int
	virtX       int
	virtY       int
	virtW       int
	virtH       int
	prevMask    byte
	ctrlMask    uint8
	altMask     uint8
	winMask     uint8

	memDC   uintptr
	hBitmap uintptr
	oldObj  uintptr
	bitsPtr uintptr
	surfW   int
	surfH   int
}

func (d *gdiDesktop) resolveCaptureBoundsLocked() (capX, capY, w, h int, monitors []dpMonitorInfo) {
	vx, vy, vw, vh := virtualScreenBounds()
	d.virtX, d.virtY, d.virtW, d.virtH = vx, vy, vw, vh
	monitors = enumerateWinMonitors()
	if d.activeMon == -1 {
		return vx, vy, vw, vh, monitors
	}
	if d.activeMon >= 0 && d.activeMon < len(monitors) {
		m := monitors[d.activeMon]
		return m.X, m.Y, m.Width, m.Height, monitors
	}
	// По умолчанию выбираем основной монитор, либо первый доступный
	for i, m := range monitors {
		if m.Primary {
			d.activeMon = i
			return m.X, m.Y, m.Width, m.Height, monitors
		}
	}
	if len(monitors) > 0 {
		d.activeMon = 0
		return monitors[0].X, monitors[0].Y, monitors[0].Width, monitors[0].Height, monitors
	}
	return vx, vy, vw, vh, monitors
}

func newGDIDesktop() (*gdiDesktop, error) {
	_, _, _ = procSetProcessDPIAware.Call()
	d := &gdiDesktop{activeMon: 0}
	hDesk := attachInputDesktop()
	if hDesk != 0 {
		defer procCloseDesktop.Call(hDesk)
	}
	cx, cy, w, h, mons := d.resolveCaptureBoundsLocked()
	// Если есть основной монитор, стартуем с него (быстрее и привычнее при первом входе)
	for i, m := range mons {
		if m.Primary {
			d.activeMon = i
			cx, cy, w, h = m.X, m.Y, m.Width, m.Height
			break
		}
	}
	if w <= 0 || h <= 0 {
		return nil, errors.New("не удалось получить разрешение экрана Windows")
	}
	d.capX, d.capY, d.width, d.height = cx, cy, w, h
	return d, nil
}

func (d *gdiDesktop) releaseSurface() {
	if d.memDC != 0 && d.oldObj != 0 {
		_, _, _ = procSelectObject.Call(d.memDC, d.oldObj)
		d.oldObj = 0
	}
	if d.hBitmap != 0 {
		_, _, _ = procDeleteObject.Call(d.hBitmap)
		d.hBitmap = 0
	}
	if d.memDC != 0 {
		_, _, _ = procDeleteDC.Call(d.memDC)
		d.memDC = 0
	}
	d.bitsPtr = 0
	d.surfW = 0
	d.surfH = 0
}

func (d *gdiDesktop) ensureSurface(screenDC uintptr, w, h int) error {
	if d.memDC != 0 && d.hBitmap != 0 && d.bitsPtr != 0 && d.surfW == w && d.surfH == h {
		d.width = w
		d.height = h
		return nil
	}
	d.releaseSurface()

	memDC, _, err := procCreateCompatibleDC.Call(screenDC)
	if memDC == 0 {
		return fmt.Errorf("CreateCompatibleDC: %v", err)
	}
	var bi winBitmapInfo
	bi.BmiHeader.BiSize = uint32(unsafe.Sizeof(bi.BmiHeader))
	bi.BmiHeader.BiWidth = int32(w)
	bi.BmiHeader.BiHeight = -int32(h) // top-down DIB
	bi.BmiHeader.BiPlanes = 1
	bi.BmiHeader.BiBitCount = 32
	bi.BmiHeader.BiCompression = biRGB

	var bitsPtr uintptr
	hBitmap, _, err := procCreateDIBSection.Call(
		memDC,
		uintptr(unsafe.Pointer(&bi)),
		0, // DIB_RGB_COLORS
		uintptr(unsafe.Pointer(&bitsPtr)),
		0,
		0,
	)
	if hBitmap == 0 || bitsPtr == 0 {
		_, _, _ = procDeleteDC.Call(memDC)
		return fmt.Errorf("CreateDIBSection: %v", err)
	}
	oldObj, _, _ := procSelectObject.Call(memDC, hBitmap)
	d.memDC = memDC
	d.hBitmap = hBitmap
	d.oldObj = oldObj
	d.bitsPtr = bitsPtr
	d.surfW = w
	d.surfH = h
	d.width = w
	d.height = h
	return nil
}

func (d *gdiDesktop) Size() (int, int) {
	d.mu.Lock()
	defer d.mu.Unlock()
	return d.width, d.height
}

func (d *gdiDesktop) ListMonitors() ([]dpMonitorInfo, int) {
	d.mu.Lock()
	defer d.mu.Unlock()
	if hDesk := attachInputDesktop(); hDesk != 0 {
		defer procCloseDesktop.Call(hDesk)
	}
	_, _, _, _, mons := d.resolveCaptureBoundsLocked()
	return mons, d.activeMon
}

func (d *gdiDesktop) SelectMonitor(index int) (int, int, error) {
	d.mu.Lock()
	defer d.mu.Unlock()
	if hDesk := attachInputDesktop(); hDesk != 0 {
		defer procCloseDesktop.Call(hDesk)
	}
	mons := enumerateWinMonitors()
	if index < -1 || index >= len(mons) {
		index = -1
	}
	d.activeMon = index
	cx, cy, w, h, _ := d.resolveCaptureBoundsLocked()
	d.capX, d.capY, d.width, d.height = cx, cy, w, h
	return w, h, nil
}

func openWinClipboardRetry() bool {
	for i := 0; i < 6; i++ {
		r, _, _ := procOpenClipboard.Call(0)
		if r != 0 {
			return true
		}
		time.Sleep(30 * time.Millisecond)
	}
	return false
}

func winSetClipboardFiles(paths []string) error {
	if len(paths) == 0 {
		return errors.New("список файлов пуст")
	}
	// Структура DROPFILES (20 байт): pFiles=20, pt={0,0}, fNC=0, fWide=1 (UTF-16LE)
	// + UTF-16LE пути с \0 + завершающий \0.
	var payload []byte
	hdr := make([]byte, 20)
	binary.LittleEndian.PutUint32(hdr[0:4], 20)
	binary.LittleEndian.PutUint32(hdr[16:20], 1)
	payload = append(payload, hdr...)

	added := 0
	for _, p := range paths {
		abs, err := filepath.Abs(strings.TrimSpace(p))
		if err != nil {
			continue
		}
		u16, err := syscall.UTF16FromString(abs)
		if err != nil {
			continue
		}
		buf := make([]byte, len(u16)*2)
		for i, c := range u16 {
			binary.LittleEndian.PutUint16(buf[i*2:i*2+2], c)
		}
		payload = append(payload, buf...)
		added++
	}
	if added == 0 {
		return errors.New("не найдены корректные пути файлов")
	}
	// Двойной завершающий ноль
	payload = append(payload, 0, 0)

	runtime.LockOSThread()
	defer runtime.UnlockOSThread()

	if !openWinClipboardRetry() {
		return errors.New("буфер обмена занят другим приложением")
	}
	defer procCloseClipboard.Call()

	hMem, _, _ := procGlobalAlloc.Call(gmemMoveable|gmemZeroInit, uintptr(len(payload)))
	if hMem == 0 {
		return errors.New("не удалось выделить память для буфера обмена")
	}
	ptr, _, _ := procGlobalLock.Call(hMem)
	if ptr == 0 {
		_, _, _ = procGlobalFree.Call(hMem)
		return errors.New("не удалось заблокировать память буфера обмена")
	}
	dst := unsafe.Slice((*byte)(unsafe.Pointer(ptr)), len(payload))
	copy(dst, payload)
	_, _, _ = procGlobalUnlock.Call(hMem)

	_, _, _ = procEmptyClipboard.Call()
	r, _, _ := procSetClipboardData.Call(cfHDrop, hMem)
	if r == 0 {
		_, _, _ = procGlobalFree.Call(hMem)
		return errors.New("Windows отклонила запись файлов в буфер обмена")
	}
	// Владение hMem перешло системе — GlobalFree не вызываем.
	return nil
}

func winGetClipboardFiles() ([]string, error) {
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()

	if !openWinClipboardRetry() {
		return nil, errors.New("буфер обмена занят")
	}
	defer procCloseClipboard.Call()

	hDrop, _, _ := procGetClipboardData.Call(cfHDrop)
	if hDrop == 0 {
		return nil, nil
	}
	cntPtr, _, _ := procDragQueryFileW.Call(hDrop, 0xFFFFFFFF, 0, 0)
	count := int(cntPtr)
	if count <= 0 {
		return nil, nil
	}
	if count > dpMaxClipFiles {
		count = dpMaxClipFiles
	}
	out := make([]string, 0, count)
	for i := 0; i < count; i++ {
		nPtr, _, _ := procDragQueryFileW.Call(hDrop, uintptr(i), 0, 0)
		n := int(nPtr)
		if n <= 0 || n > 32768 {
			continue
		}
		buf := make([]uint16, n+1)
		got, _, _ := procDragQueryFileW.Call(hDrop, uintptr(i), uintptr(unsafe.Pointer(&buf[0])), uintptr(len(buf)))
		if got > 0 {
			out = append(out, syscall.UTF16ToString(buf[:got]))
		}
	}
	return out, nil
}

func (d *gdiDesktop) SetClipboardFiles(paths []string) error {
	return winSetClipboardFiles(paths)
}

func (d *gdiDesktop) GetClipboardFiles() ([]string, error) {
	return winGetClipboardFiles()
}

func (d *gdiDesktop) CaptureBGRA(dst []byte) ([]byte, int, int, error) {
	d.mu.Lock()
	defer d.mu.Unlock()

	runtime.LockOSThread()
	defer runtime.UnlockOSThread()

	if hDesk := attachInputDesktop(); hDesk != 0 {
		defer procCloseDesktop.Call(hDesk)
	}

	capX, capY, w, h, _ := d.resolveCaptureBoundsLocked()
	if w <= 0 || h <= 0 {
		return nil, 0, 0, errors.New("экран недоступен (разрешение 0x0)")
	}
	d.capX, d.capY = capX, capY

	screenDC, _, err := procGetDC.Call(0)
	if screenDC == 0 {
		return nil, 0, 0, fmt.Errorf("GetDC(0): %v", err)
	}
	defer procReleaseDC.Call(0, screenDC)

	if err := d.ensureSurface(screenDC, w, h); err != nil {
		return nil, 0, 0, err
	}

	r1, _, err := procBitBlt.Call(
		d.memDC,
		0, 0,
		uintptr(w), uintptr(h),
		screenDC,
		uintptr(int32(capX)), uintptr(int32(capY)),
		srccopy|captureBlt,
	)
	if r1 == 0 {
		return nil, 0, 0, fmt.Errorf("BitBlt: %v", err)
	}

	// Отрисовываем системный курсор мыши поверх кадра со смещением активного монитора
	var ci winCursorInfo
	ci.CbSize = uint32(unsafe.Sizeof(ci))
	if ok, _, _ := procGetCursorInfo.Call(uintptr(unsafe.Pointer(&ci))); ok != 0 && (ci.Flags&cursorShowing) != 0 && ci.HCursor != 0 {
		var ii winIconInfo
		cx := ci.PtScreenPos.X - int32(capX)
		cy := ci.PtScreenPos.Y - int32(capY)
		if okIcon, _, _ := procGetIconInfo.Call(ci.HCursor, uintptr(unsafe.Pointer(&ii))); okIcon != 0 {
			cx -= int32(ii.XHotspot)
			cy -= int32(ii.YHotspot)
			if ii.HbmMask != 0 {
				_, _, _ = procDeleteObject.Call(ii.HbmMask)
			}
			if ii.HbmColor != 0 {
				_, _, _ = procDeleteObject.Call(ii.HbmColor)
			}
		}
		if cx >= -64 && cy >= -64 && cx < int32(w)+64 && cy < int32(h)+64 {
			_, _, _ = procDrawIconEx.Call(d.memDC, uintptr(cx), uintptr(cy), ci.HCursor, 0, 0, 0, 0, diNormal)
		}
	}

	if d.bitsPtr == 0 || d.surfW != w || d.surfH != h {
		return nil, 0, 0, errors.New("несоответствие размера буфера захвата GDI")
	}
	total := w * h * 4
	if cap(dst) < total {
		dst = make([]byte, total)
	} else {
		dst = dst[:total]
	}
	src := unsafe.Slice((*byte)(unsafe.Pointer(d.bitsPtr)), total)
	copy(dst, src)
	return dst, w, h, nil
}

func sendWinInput(in *winInput) {
	_, _, _ = procSendInput.Call(1, uintptr(unsafe.Pointer(in)), unsafe.Sizeof(*in))
}

func (d *gdiDesktop) PointerEvent(x, y int, mask byte) {
	d.mu.Lock()
	capX, capY := d.capX, d.capY
	w, h := d.width, d.height
	virtX, virtY, virtW, virtH := d.virtX, d.virtY, d.virtW, d.virtH
	prev := d.prevMask
	d.prevMask = mask
	d.mu.Unlock()

	if w <= 1 {
		w = 1920
	}
	if h <= 1 {
		h = 1080
	}
	if virtW <= 1 || virtH <= 1 {
		virtX, virtY, virtW, virtH = 0, 0, w, h
	}
	if x < 0 {
		x = 0
	}
	if x >= w {
		x = w - 1
	}
	if y < 0 {
		y = 0
	}
	if y >= h {
		y = h - 1
	}

	// Переводим локальную координату монитора в координаты виртуального рабочего стола Windows
	vx := capX + x
	vy := capY + y
	absX := int32((int64(vx-virtX) * 65535) / int64(virtW-1))
	absY := int32((int64(vy-virtY) * 65535) / int64(virtH-1))

	flags := uint32(mouseeventfMove | mouseeventfAbsolute | mouseeventfVirtualDesk)
	if (mask&1) != 0 && (prev&1) == 0 {
		flags |= mouseeventfLeftDown
	} else if (mask&1) == 0 && (prev&1) != 0 {
		flags |= mouseeventfLeftUp
	}
	if (mask&2) != 0 && (prev&2) == 0 {
		flags |= mouseeventfMiddleDown
	} else if (mask&2) == 0 && (prev&2) != 0 {
		flags |= mouseeventfMiddleUp
	}
	if (mask&4) != 0 && (prev&4) == 0 {
		flags |= mouseeventfRightDown
	} else if (mask&4) == 0 && (prev&4) != 0 {
		flags |= mouseeventfRightUp
	}

	var mouseData uint32
	if (mask & 8) != 0 {
		flags |= mouseeventfWheel
		mouseData = 120
	} else if (mask & 16) != 0 {
		flags |= mouseeventfWheel
		delta := int32(-120)
		mouseData = uint32(delta)
	}

	in := winInput{
		Type: inputMouse,
		Mi: winMouseInput{
			Dx:        absX,
			Dy:        absY,
			MouseData: mouseData,
			DwFlags:   flags,
		},
	}
	sendWinInput(&in)
}

func isExtendedVK(vk uint16) bool {
	switch vk {
	case 0x21, 0x22, 0x23, 0x24, // PageUp, PageDown, End, Home
		0x25, 0x26, 0x27, 0x28, // Left, Up, Right, Down
		0x2C, 0x2D, 0x2E, // PrintScreen, Insert, Delete
		0x5B, 0x5C, 0x5D, // LWin, RWin, Apps/Menu
		0x6F,       // Numpad Divide
		0x90,       // NumLock
		0xA3, 0xA5: // RControl, RAlt
		return true
	}
	return false
}

func sendVK(vk uint16, down bool) {
	var in winInput
	in.Type = inputKeyboard
	ki := (*winKeybdInput)(unsafe.Pointer(&in.Mi))
	ki.WVk = vk
	if sc, _, _ := procMapVirtualKeyW.Call(uintptr(vk), uintptr(mapvkVkToVsc)); sc != 0 {
		ki.WScan = uint16(sc)
	}
	var flags uint32
	if isExtendedVK(vk) {
		flags |= keyeventfExtendedKey
	}
	if !down {
		flags |= keyeventfKeyUp
	}
	ki.DwFlags = flags
	sendWinInput(&in)
}

func sendUnicode(r rune, down bool) {
	var in winInput
	in.Type = inputKeyboard
	ki := (*winKeybdInput)(unsafe.Pointer(&in.Mi))
	ki.WScan = uint16(r)
	ki.DwFlags = keyeventfUnicode
	if !down {
		ki.DwFlags |= keyeventfKeyUp
	}
	sendWinInput(&in)
}

func shortcutRuneToVK(r rune) (uint16, bool) {
	if r >= 'a' && r <= 'z' {
		return uint16(r - 'a' + 'A'), true
	}
	if r >= 'A' && r <= 'Z' {
		return uint16(r), true
	}
	if r >= '0' && r <= '9' {
		return uint16(r), true
	}
	switch r {
	case 'ё', 'Ё':
		return 0xC0, true // `
	case 'й', 'Й':
		return 'Q', true
	case 'ц', 'Ц':
		return 'W', true
	case 'у', 'У':
		return 'E', true
	case 'к', 'К':
		return 'R', true
	case 'е', 'Е':
		return 'T', true
	case 'н', 'Н':
		return 'Y', true
	case 'г', 'Г':
		return 'U', true
	case 'ш', 'Ш':
		return 'I', true
	case 'щ', 'Щ':
		return 'O', true
	case 'з', 'З':
		return 'P', true
	case 'х', 'Х':
		return 0xDB, true // [
	case 'ъ', 'Ъ':
		return 0xDD, true // ]
	case 'ф', 'Ф':
		return 'A', true
	case 'ы', 'Ы':
		return 'S', true
	case 'в', 'В':
		return 'D', true
	case 'а', 'А':
		return 'F', true
	case 'п', 'П':
		return 'G', true
	case 'р', 'Р':
		return 'H', true
	case 'о', 'О':
		return 'J', true
	case 'л', 'Л':
		return 'K', true
	case 'д', 'Д':
		return 'L', true
	case 'ж', 'Ж':
		return 0xBA, true // ;
	case 'э', 'Э':
		return 0xDE, true // '
	case 'я', 'Я':
		return 'Z', true
	case 'ч', 'Ч':
		return 'X', true
	case 'с', 'С':
		return 'C', true
	case 'м', 'М':
		return 'V', true
	case 'и', 'И':
		return 'B', true
	case 'т', 'Т':
		return 'N', true
	case 'ь', 'Ь':
		return 'M', true
	case 'б', 'Б':
		return 0xBC, true // ,
	case 'ю', 'Ю':
		return 0xBE, true // .
	case '-', '_':
		return 0xBD, true
	case '=', '+':
		return 0xBB, true
	case '[', '{':
		return 0xDB, true
	case ']', '}':
		return 0xDD, true
	case ';', ':':
		return 0xBA, true
	case '\'', '"':
		return 0xDE, true
	case '`', '~':
		return 0xC0, true
	case ',', '<':
		return 0xBC, true
	case '.', '>':
		return 0xBE, true
	case '/', '?':
		return 0xBF, true
	case '\\', '|':
		return 0xDC, true
	}
	return 0, false
}

func (d *gdiDesktop) releaseModifiersLocked() {
	if d.ctrlMask&modLeftMask != 0 {
		sendVK(0xA2, false)
	}
	if d.ctrlMask&modRightMask != 0 {
		sendVK(0xA3, false)
	}
	if d.altMask&modLeftMask != 0 {
		sendVK(0xA4, false)
	}
	if d.altMask&modRightMask != 0 {
		sendVK(0xA5, false)
	}
	if d.winMask&modLeftMask != 0 {
		sendVK(0x5B, false)
	}
	if d.winMask&modRightMask != 0 {
		sendVK(0x5C, false)
	}
	d.ctrlMask = 0
	d.altMask = 0
	d.winMask = 0
}

func setModBit(mask *uint8, bit uint8, down bool) {
	if down {
		*mask |= bit
	} else {
		*mask &^= bit
	}
}

func (d *gdiDesktop) KeyEvent(down bool, keysym uint32) {
	d.mu.Lock()
	switch keysym {
	case 0xFFE3:
		setModBit(&d.ctrlMask, modLeftMask, down)
	case 0xFFE4:
		setModBit(&d.ctrlMask, modRightMask, down)
	case 0xFFE9:
		setModBit(&d.altMask, modLeftMask, down)
	case 0xFFEA:
		setModBit(&d.altMask, modRightMask, down)
	case 0xFFEB:
		setModBit(&d.winMask, modLeftMask, down)
	case 0xFFEC:
		setModBit(&d.winMask, modRightMask, down)
	}
	shortcut := d.ctrlMask != 0 || d.altMask != 0 || d.winMask != 0
	d.mu.Unlock()

	if vk, ok := keysymToVK(keysym); ok {
		sendVK(vk, down)
		return
	}
	if keysym == 0x20 {
		sendVK(0x20, down) // VK_SPACE
		return
	}
	if shortcut {
		if keysym >= 0x20 && keysym <= 0x7E {
			if vk, ok := shortcutRuneToVK(rune(keysym)); ok {
				sendVK(vk, down)
				return
			}
		}
		if keysym >= 0x01000000 && keysym <= 0x0110FFFF {
			if vk, ok := shortcutRuneToVK(rune(keysym - 0x01000000)); ok {
				sendVK(vk, down)
				return
			}
		}
		if r, ok := cyrillicKeysymToRune(keysym); ok {
			if vk, ok := shortcutRuneToVK(r); ok {
				sendVK(vk, down)
				return
			}
		}
	}
	if keysym >= 0x20 && keysym <= 0x7E {
		sendUnicode(rune(keysym), down)
		return
	}
	if keysym >= 0x01000000 && keysym <= 0x0110FFFF {
		sendUnicode(rune(keysym-0x01000000), down)
		return
	}
	if r, ok := cyrillicKeysymToRune(keysym); ok {
		sendUnicode(r, down)
	}
}

func (d *gdiDesktop) LockScreen() error {
	r1, _, err := procLockWorkStation.Call()
	if r1 == 0 {
		return fmt.Errorf("LockWorkStation: %v", err)
	}
	return nil
}

func (d *gdiDesktop) SetLocalInputBlocked(blocked bool) error {
	var flag uintptr
	if blocked {
		flag = 1
	}
	r1, _, err := procBlockInput.Call(flag)
	if r1 == 0 && blocked {
		return fmt.Errorf("BlockInput (нужны права администратора/SYSTEM): %v", err)
	}
	return nil
}

func (d *gdiDesktop) RebootSystem() error {
	cmd := exec.Command("shutdown", "/r", "/t", "5", "/c", "Перезагрузка по команде администратора Дескпорт")
	return cmd.Start()
}

func (d *gdiDesktop) Close() {
	d.mu.Lock()
	defer d.mu.Unlock()
	d.releaseModifiersLocked()
	_, _, _ = procBlockInput.Call(0)
	d.releaseSurface()
}

func keysymToVK(ks uint32) (uint16, bool) {
	switch ks {
	case 0xFF08:
		return 0x08, true // Backspace
	case 0xFF09:
		return 0x09, true // Tab
	case 0xFF0D, 0xFF8D:
		return 0x0D, true // Enter
	case 0xFF1B:
		return 0x1B, true // Escape
	case 0xFF50:
		return 0x24, true // Home
	case 0xFF51:
		return 0x25, true // Left
	case 0xFF52:
		return 0x26, true // Up
	case 0xFF53:
		return 0x27, true // Right
	case 0xFF54:
		return 0x28, true // Down
	case 0xFF55:
		return 0x21, true // Page Up
	case 0xFF56:
		return 0x22, true // Page Down
	case 0xFF57:
		return 0x23, true // End
	case 0xFF63:
		return 0x2D, true // Insert
	case 0xFFFF:
		return 0x2E, true // Delete
	case 0xFFE1:
		return 0xA0, true // LShift
	case 0xFFE2:
		return 0xA1, true // RShift
	case 0xFFE3:
		return 0xA2, true // LCtrl
	case 0xFFE4:
		return 0xA3, true // RCtrl
	case 0xFFE5:
		return 0x14, true // CapsLock
	case 0xFFE9:
		return 0xA4, true // LAlt
	case 0xFFEA:
		return 0xA5, true // RAlt
	case 0xFFEB:
		return 0x5B, true // LWin
	case 0xFFEC:
		return 0x5C, true // RWin
	case 0xFF67:
		return 0x5D, true // Menu
	case 0xFF7F:
		return 0x90, true // NumLock
	case 0xFF14:
		return 0x91, true // ScrollLock
	case 0xFF13:
		return 0x13, true // Pause
	}
	if ks >= 0xFFBE && ks <= 0xFFC9 {
		return uint16(0x70 + (ks - 0xFFBE)), true // F1..F12
	}
	return 0, false
}

func cyrillicKeysymToRune(ks uint32) (rune, bool) {
	if ks >= 0x06C0 && ks <= 0x06DF {
		// Строчные а..я (в X11 порядок не совпадает с Unicode, мапим таблицу явно)
		table := []rune{
			'ю', 'а', 'б', 'ц', 'д', 'е', 'ф', 'г',
			'х', 'и', 'й', 'к', 'л', 'м', 'н', 'о',
			'п', 'я', 'р', 'с', 'т', 'у', 'ж', 'в',
			'ь', 'ы', 'з', 'ш', 'э', 'щ', 'ч', 'ъ',
		}
		return table[ks-0x06C0], true
	}
	if ks >= 0x06E0 && ks <= 0x06FF {
		table := []rune{
			'Ю', 'А', 'Б', 'Ц', 'Д', 'Е', 'Ф', 'Г',
			'Х', 'И', 'Й', 'К', 'Л', 'М', 'Н', 'О',
			'П', 'Я', 'Р', 'С', 'Т', 'У', 'Ж', 'В',
			'Ь', 'Ы', 'З', 'Ш', 'Э', 'Щ', 'Ч', 'Ъ',
		}
		return table[ks-0x06E0], true
	}
	switch ks {
	case 0x06A3:
		return 'ё', true
	case 0x06B3:
		return 'Ё', true
	}
	return 0, false
}

// --- Мост Session 0 (служба) -> Session 1+ (интерактивный рабочий стол пользователя) ---

func spawnSessionHelper(sessionID uint32, helperAddr, token string) (syscall.Handle, error) {
	exePath, err := os.Executable()
	if err != nil {
		return 0, err
	}

	var curToken syscall.Handle
	selfProc, err := syscall.GetCurrentProcess()
	if err != nil {
		return 0, err
	}
	r1, _, callErr := procOpenProcessToken.Call(uintptr(selfProc), tokenAllAccess, uintptr(unsafe.Pointer(&curToken)))
	if r1 == 0 {
		return 0, fmt.Errorf("OpenProcessToken: %v", callErr)
	}
	defer syscall.CloseHandle(curToken)

	var dupToken syscall.Handle
	r1, _, callErr = procDuplicateTokenEx.Call(
		uintptr(curToken),
		tokenAllAccess,
		0,
		securityImpersonation,
		tokenPrimary,
		uintptr(unsafe.Pointer(&dupToken)),
	)
	if r1 == 0 {
		return 0, fmt.Errorf("DuplicateTokenEx: %v", callErr)
	}
	defer syscall.CloseHandle(dupToken)

	sessVal := sessionID
	r1, _, callErr = procSetTokenInformation.Call(
		uintptr(dupToken),
		tokenSessionIDClass,
		uintptr(unsafe.Pointer(&sessVal)),
		4,
	)
	if r1 == 0 {
		return 0, fmt.Errorf("SetTokenInformation(SessionId=%d): %v", sessionID, callErr)
	}

	cmdStr := fmt.Sprintf(`"%s" --desktop-helper --helper-addr %s --helper-token %s`, exePath, helperAddr, token)
	cmdPtr, err := syscall.UTF16PtrFromString(cmdStr)
	if err != nil {
		return 0, err
	}
	desktopPtr, err := syscall.UTF16PtrFromString(`winsta0\default`)
	if err != nil {
		return 0, err
	}

	var si syscall.StartupInfo
	si.Cb = uint32(unsafe.Sizeof(si))
	si.Desktop = desktopPtr

	var pi syscall.ProcessInformation
	r1, _, callErr = procCreateProcessAsUser.Call(
		uintptr(dupToken),
		0,
		uintptr(unsafe.Pointer(cmdPtr)),
		0, 0,
		0, // bInheritHandles = false
		createNoWindow,
		0, 0,
		uintptr(unsafe.Pointer(&si)),
		uintptr(unsafe.Pointer(&pi)),
	)
	if r1 == 0 {
		return 0, fmt.Errorf("CreateProcessAsUserW(SessionId=%d): %v", sessionID, callErr)
	}
	_ = syscall.CloseHandle(pi.Thread)
	return pi.Process, nil
}

type helperDesktopClient struct {
	mu      sync.Mutex
	conn    net.Conn
	proc    syscall.Handle
	width   int
	height  int
	closed  bool
}

func newHelperDesktopClient(ctx context.Context, sessionID uint32) (*helperDesktopClient, error) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return nil, err
	}
	defer ln.Close()

	tokBytes := make([]byte, 16)
	if _, err := rand.Read(tokBytes); err != nil {
		return nil, err
	}
	token := hex.EncodeToString(tokBytes)

	proc, err := spawnSessionHelper(sessionID, ln.Addr().String(), token)
	if err != nil {
		return nil, err
	}

	_ = ln.(*net.TCPListener).SetDeadline(time.Now().Add(8 * time.Second))
	conn, err := ln.Accept()
	if err != nil {
		_, _, _ = procTerminateProcess.Call(uintptr(proc), 0)
		_ = syscall.CloseHandle(proc)
		return nil, fmt.Errorf("помощник рабочего стола не подключился: %w", err)
	}

	_ = conn.SetDeadline(time.Now().Add(5 * time.Second))
	reader := bufio.NewReader(conn)
	hello, err := reader.ReadString('\n')
	if err != nil || strings.TrimSpace(hello) != "DP-HELPER "+token {
		_ = conn.Close()
		_, _, _ = procTerminateProcess.Call(uintptr(proc), 0)
		_ = syscall.CloseHandle(proc)
		return nil, errors.New("неудачная авторизация помощника рабочего стола")
	}
	_ = conn.SetDeadline(time.Time{})

	hc := &helperDesktopClient{conn: conn, proc: proc}
	if _, err := conn.Write([]byte{helperCmdInit}); err != nil {
		hc.Close()
		return nil, err
	}
	var sz [8]byte
	if _, err := io.ReadFull(conn, sz[:]); err != nil {
		hc.Close()
		return nil, err
	}
	hc.width = int(binary.BigEndian.Uint32(sz[0:4]))
	hc.height = int(binary.BigEndian.Uint32(sz[4:8]))
	if hc.width <= 0 || hc.height <= 0 {
		hc.Close()
		return nil, errors.New("помощник вернул нулевое разрешение экрана")
	}

	go func() {
		<-ctx.Done()
		hc.Close()
	}()
	return hc, nil
}

func (c *helperDesktopClient) Size() (int, int) {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.width, c.height
}

func (c *helperDesktopClient) CaptureBGRA(dst []byte) ([]byte, int, int, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.closed {
		return nil, 0, 0, io.EOF
	}
	_ = c.conn.SetDeadline(time.Now().Add(5 * time.Second))
	if _, err := c.conn.Write([]byte{helperCmdCapture}); err != nil {
		return nil, 0, 0, err
	}
	var hdr [12]byte
	if _, err := io.ReadFull(c.conn, hdr[:]); err != nil {
		return nil, 0, 0, err
	}
	w := int(binary.BigEndian.Uint32(hdr[0:4]))
	h := int(binary.BigEndian.Uint32(hdr[4:8]))
	n := int(binary.BigEndian.Uint32(hdr[8:12]))
	if n == 0 || w <= 0 || h <= 0 || n != w*h*4 {
		return nil, 0, 0, errors.New("ошибка захвата экрана в интерактивной сессии")
	}
	if cap(dst) < n {
		dst = make([]byte, n)
	} else {
		dst = dst[:n]
	}
	if _, err := io.ReadFull(c.conn, dst); err != nil {
		return nil, 0, 0, err
	}
	_ = c.conn.SetDeadline(time.Time{})
	c.width = w
	c.height = h
	return dst, w, h, nil
}

func (c *helperDesktopClient) PointerEvent(x, y int, mask byte) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.closed {
		return
	}
	var pkt [6]byte
	pkt[0] = helperCmdPointer
	binary.BigEndian.PutUint16(pkt[1:3], uint16(x))
	binary.BigEndian.PutUint16(pkt[3:5], uint16(y))
	pkt[5] = mask
	_, _ = c.conn.Write(pkt[:])
}

func (c *helperDesktopClient) KeyEvent(down bool, keysym uint32) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.closed {
		return
	}
	var pkt [6]byte
	pkt[0] = helperCmdKey
	if down {
		pkt[1] = 1
	}
	binary.BigEndian.PutUint32(pkt[2:6], keysym)
	_, _ = c.conn.Write(pkt[:])
}

func (c *helperDesktopClient) ListMonitors() ([]dpMonitorInfo, int) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.closed {
		return nil, 0
	}
	_ = c.conn.SetDeadline(time.Now().Add(5 * time.Second))
	defer c.conn.SetDeadline(time.Time{})
	if _, err := c.conn.Write([]byte{helperCmdMonitors}); err != nil {
		return nil, 0
	}
	var lenHdr [4]byte
	if _, err := io.ReadFull(c.conn, lenHdr[:]); err != nil {
		return nil, 0
	}
	n := binary.BigEndian.Uint32(lenHdr[:])
	if n == 0 || n > 64*1024 {
		return nil, 0
	}
	buf := make([]byte, n)
	if _, err := io.ReadFull(c.conn, buf); err != nil {
		return nil, 0
	}
	var resp dpMonitorStateResp
	if err := json.Unmarshal(buf, &resp); err != nil {
		return nil, 0
	}
	return resp.Monitors, resp.Active
}

func (c *helperDesktopClient) SelectMonitor(index int) (int, int, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.closed {
		return 0, 0, io.EOF
	}
	_ = c.conn.SetDeadline(time.Now().Add(5 * time.Second))
	defer c.conn.SetDeadline(time.Time{})
	var pkt [5]byte
	pkt[0] = helperCmdSetMonitor
	idx32 := int32(index)
	binary.BigEndian.PutUint32(pkt[1:5], uint32(idx32))
	if _, err := c.conn.Write(pkt[:]); err != nil {
		return 0, 0, err
	}
	var sz [8]byte
	if _, err := io.ReadFull(c.conn, sz[:]); err != nil {
		return 0, 0, err
	}
	w := int(binary.BigEndian.Uint32(sz[0:4]))
	h := int(binary.BigEndian.Uint32(sz[4:8]))
	if w > 0 && h > 0 {
		c.width = w
		c.height = h
	}
	return w, h, nil
}

func (c *helperDesktopClient) SetClipboardFiles(paths []string) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.closed {
		return io.EOF
	}
	raw, err := json.Marshal(paths)
	if err != nil {
		return err
	}
	_ = c.conn.SetDeadline(time.Now().Add(5 * time.Second))
	defer c.conn.SetDeadline(time.Time{})
	var hdr [5]byte
	hdr[0] = helperCmdSetClipFiles
	binary.BigEndian.PutUint32(hdr[1:5], uint32(len(raw)))
	if _, err := c.conn.Write(hdr[:]); err != nil {
		return err
	}
	if _, err := c.conn.Write(raw); err != nil {
		return err
	}
	var errLenBuf [4]byte
	if _, err := io.ReadFull(c.conn, errLenBuf[:]); err != nil {
		return err
	}
	errLen := binary.BigEndian.Uint32(errLenBuf[:])
	if errLen > 0 && errLen < 65536 {
		msg := make([]byte, errLen)
		if _, err := io.ReadFull(c.conn, msg); err != nil {
			return err
		}
		return errors.New(string(msg))
	}
	return nil
}

func (c *helperDesktopClient) GetClipboardFiles() ([]string, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.closed {
		return nil, io.EOF
	}
	_ = c.conn.SetDeadline(time.Now().Add(5 * time.Second))
	defer c.conn.SetDeadline(time.Time{})
	if _, err := c.conn.Write([]byte{helperCmdGetClipFiles}); err != nil {
		return nil, err
	}
	var lenHdr [4]byte
	if _, err := io.ReadFull(c.conn, lenHdr[:]); err != nil {
		return nil, err
	}
	n := binary.BigEndian.Uint32(lenHdr[:])
	if n == 0 || n > 1024*1024 {
		return nil, nil
	}
	raw := make([]byte, n)
	if _, err := io.ReadFull(c.conn, raw); err != nil {
		return nil, err
	}
	var paths []string
	if err := json.Unmarshal(raw, &paths); err != nil {
		return nil, err
	}
	return paths, nil
}

func (c *helperDesktopClient) CaptureBGRADiff(dst []byte) ([]byte, int, int, bool, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.closed {
		return nil, 0, 0, false, io.EOF
	}
	_ = c.conn.SetDeadline(time.Now().Add(5 * time.Second))
	if _, err := c.conn.Write([]byte{helperCmdCaptureDiff}); err != nil {
		return nil, 0, 0, false, err
	}
	var hdr [20]byte
	if _, err := io.ReadFull(c.conn, hdr[:]); err != nil {
		return nil, 0, 0, false, err
	}
	w := int(binary.BigEndian.Uint32(hdr[0:4]))
	h := int(binary.BigEndian.Uint32(hdr[4:8]))
	y0 := int(binary.BigEndian.Uint32(hdr[8:12]))
	rows := int(binary.BigEndian.Uint32(hdr[12:16]))
	n := int(binary.BigEndian.Uint32(hdr[16:20]))
	if w <= 0 || h <= 0 {
		return nil, 0, 0, false, errors.New("ошибка захвата экрана в интерактивной сессии")
	}
	total := w * h * 4
	if rows == 0 && n == 0 {
		_ = c.conn.SetDeadline(time.Time{})
		c.width = w
		c.height = h
		return dst, w, h, true, nil
	}
	if y0 < 0 || rows <= 0 || y0+rows > h || n != rows*w*4 {
		return nil, 0, 0, false, errors.New("некорректный фрагмент кадра от помощника")
	}
	if cap(dst) < total {
		dst = make([]byte, total)
	} else {
		dst = dst[:total]
	}
	off := y0 * w * 4
	if _, err := io.ReadFull(c.conn, dst[off:off+n]); err != nil {
		return nil, 0, 0, false, err
	}
	_ = c.conn.SetDeadline(time.Time{})
	c.width = w
	c.height = h
	return dst, w, h, false, nil
}

func (c *helperDesktopClient) LockScreen() error {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.closed {
		return io.EOF
	}
	_ = c.conn.SetDeadline(time.Now().Add(5 * time.Second))
	defer c.conn.SetDeadline(time.Time{})
	if _, err := c.conn.Write([]byte{helperCmdLock}); err != nil {
		return err
	}
	var errLenBuf [4]byte
	if _, err := io.ReadFull(c.conn, errLenBuf[:]); err != nil {
		return err
	}
	errLen := binary.BigEndian.Uint32(errLenBuf[:])
	if errLen > 0 && errLen < 65536 {
		msg := make([]byte, errLen)
		if _, err := io.ReadFull(c.conn, msg); err != nil {
			return err
		}
		return errors.New(string(msg))
	}
	return nil
}

func (c *helperDesktopClient) SetLocalInputBlocked(blocked bool) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.closed {
		return nil
	}
	_ = c.conn.SetDeadline(time.Now().Add(5 * time.Second))
	defer c.conn.SetDeadline(time.Time{})
	var b byte
	if blocked {
		b = 1
	}
	if _, err := c.conn.Write([]byte{helperCmdBlockInput, b}); err != nil {
		return err
	}
	var errLenBuf [4]byte
	if _, err := io.ReadFull(c.conn, errLenBuf[:]); err != nil {
		return err
	}
	errLen := binary.BigEndian.Uint32(errLenBuf[:])
	if errLen > 0 && errLen < 65536 {
		msg := make([]byte, errLen)
		if _, err := io.ReadFull(c.conn, msg); err != nil {
			return err
		}
		return errors.New(string(msg))
	}
	return nil
}

func (c *helperDesktopClient) RebootSystem() error {
	cmd := exec.Command("shutdown", "/r", "/t", "5", "/c", "Перезагрузка по команде администратора Дескпорт")
	return cmd.Start()
}

func (c *helperDesktopClient) Close() {
	c.mu.Lock()
	if c.closed {
		c.mu.Unlock()
		return
	}
	c.closed = true
	conn := c.conn
	proc := c.proc
	c.mu.Unlock()

	if conn != nil {
		_, _ = conn.Write([]byte{helperCmdQuit})
		_ = conn.Close()
	}
	if proc != 0 {
		_, _, _ = procTerminateProcess.Call(uintptr(proc), 0)
		_ = syscall.CloseHandle(proc)
	}
}

// runDesktopHelper запускается внутри интерактивной сессии пользователя (Session 1+) от службы Session 0.
func runDesktopHelper(addr, token string) error {
	desk, err := newGDIDesktop()
	if err != nil {
		return err
	}
	defer desk.Close()

	conn, err := net.DialTimeout("tcp", addr, 5*time.Second)
	if err != nil {
		return err
	}
	defer conn.Close()

	if _, err := fmt.Fprintf(conn, "DP-HELPER %s\n", token); err != nil {
		return err
	}

	var frameBuf []byte
	var prevFrame []byte
	var prevW, prevH int
	var cmd [1]byte
	for {
		if _, err := io.ReadFull(conn, cmd[:]); err != nil {
			return nil
		}
		switch cmd[0] {
		case helperCmdInit:
			w, h := desk.Size()
			var sz [8]byte
			binary.BigEndian.PutUint32(sz[0:4], uint32(w))
			binary.BigEndian.PutUint32(sz[4:8], uint32(h))
			if _, err := conn.Write(sz[:]); err != nil {
				return nil
			}
		case helperCmdCapture:
			pixels, w, h, capErr := desk.CaptureBGRA(frameBuf)
			var hdr [12]byte
			if capErr != nil {
				log.Printf("desktop-helper: capture error: %v", capErr)
				if _, err := conn.Write(hdr[:]); err != nil {
					return nil
				}
				continue
			}
			frameBuf = pixels
			binary.BigEndian.PutUint32(hdr[0:4], uint32(w))
			binary.BigEndian.PutUint32(hdr[4:8], uint32(h))
			binary.BigEndian.PutUint32(hdr[8:12], uint32(len(pixels)))
			if _, err := conn.Write(hdr[:]); err != nil {
				return nil
			}
			if _, err := conn.Write(pixels); err != nil {
				return nil
			}
		case helperCmdCaptureDiff:
			pixels, w, h, capErr := desk.CaptureBGRA(frameBuf)
			var hdr [20]byte
			if capErr != nil {
				log.Printf("desktop-helper: capture-diff error: %v", capErr)
				if _, err := conn.Write(hdr[:]); err != nil {
					return nil
				}
				continue
			}
			frameBuf = pixels
			binary.BigEndian.PutUint32(hdr[0:4], uint32(w))
			binary.BigEndian.PutUint32(hdr[4:8], uint32(h))
			if prevW == w && prevH == h && len(prevFrame) == len(pixels) {
				stride := w * 4
				minY, maxY := -1, -1
				for y := 0; y < h; y++ {
					off := y * stride
					if !bytes.Equal(pixels[off:off+stride], prevFrame[off:off+stride]) {
						if minY < 0 {
							minY = y
						}
						maxY = y
					}
				}
				if minY < 0 {
					// Экран не изменился — отправляем только 20 байт заголовка
					if _, err := conn.Write(hdr[:]); err != nil {
						return nil
					}
					continue
				}
				rows := maxY - minY + 1
				off := minY * stride
				n := rows * stride
				copy(prevFrame[off:off+n], pixels[off:off+n])
				binary.BigEndian.PutUint32(hdr[8:12], uint32(minY))
				binary.BigEndian.PutUint32(hdr[12:16], uint32(rows))
				binary.BigEndian.PutUint32(hdr[16:20], uint32(n))
				if _, err := conn.Write(hdr[:]); err != nil {
					return nil
				}
				if _, err := conn.Write(pixels[off : off+n]); err != nil {
					return nil
				}
				continue
			}
			if cap(prevFrame) < len(pixels) {
				prevFrame = make([]byte, len(pixels))
			} else {
				prevFrame = prevFrame[:len(pixels)]
			}
			copy(prevFrame, pixels)
			prevW, prevH = w, h
			binary.BigEndian.PutUint32(hdr[8:12], 0)
			binary.BigEndian.PutUint32(hdr[12:16], uint32(h))
			binary.BigEndian.PutUint32(hdr[16:20], uint32(len(pixels)))
			if _, err := conn.Write(hdr[:]); err != nil {
				return nil
			}
			if _, err := conn.Write(pixels); err != nil {
				return nil
			}
		case helperCmdPointer:
			var p [5]byte
			if _, err := io.ReadFull(conn, p[:]); err != nil {
				return nil
			}
			desk.PointerEvent(int(binary.BigEndian.Uint16(p[0:2])), int(binary.BigEndian.Uint16(p[2:4])), p[4])
		case helperCmdKey:
			var p [5]byte
			if _, err := io.ReadFull(conn, p[:]); err != nil {
				return nil
			}
			desk.KeyEvent(p[0] != 0, binary.BigEndian.Uint32(p[1:5]))
		case helperCmdMonitors:
			mons, active := desk.ListMonitors()
			raw, _ := json.Marshal(dpMonitorStateResp{Active: active, Monitors: mons})
			var lenHdr [4]byte
			binary.BigEndian.PutUint32(lenHdr[:], uint32(len(raw)))
			if _, err := conn.Write(lenHdr[:]); err != nil {
				return nil
			}
			if _, err := conn.Write(raw); err != nil {
				return nil
			}
		case helperCmdSetMonitor:
			var p [4]byte
			if _, err := io.ReadFull(conn, p[:]); err != nil {
				return nil
			}
			idx := int(int32(binary.BigEndian.Uint32(p[:])))
			w, h, _ := desk.SelectMonitor(idx)
			// Сбрасываем кэш diff при смене монитора (даже если разрешение совпадает!)
			prevW, prevH = 0, 0
			var sz [8]byte
			binary.BigEndian.PutUint32(sz[0:4], uint32(w))
			binary.BigEndian.PutUint32(sz[4:8], uint32(h))
			if _, err := conn.Write(sz[:]); err != nil {
				return nil
			}
		case helperCmdSetClipFiles:
			var lenHdr [4]byte
			if _, err := io.ReadFull(conn, lenHdr[:]); err != nil {
				return nil
			}
			n := binary.BigEndian.Uint32(lenHdr[:])
			var errStr string
			if n > 0 && n <= 1024*1024 {
				raw := make([]byte, n)
				if _, err := io.ReadFull(conn, raw); err != nil {
					return nil
				}
				var paths []string
				if jErr := json.Unmarshal(raw, &paths); jErr != nil {
					errStr = jErr.Error()
				} else if cErr := desk.SetClipboardFiles(paths); cErr != nil {
					errStr = cErr.Error()
				}
			}
			var outLen [4]byte
			binary.BigEndian.PutUint32(outLen[:], uint32(len(errStr)))
			if _, err := conn.Write(outLen[:]); err != nil {
				return nil
			}
			if len(errStr) > 0 {
				if _, err := conn.Write([]byte(errStr)); err != nil {
					return nil
				}
			}
		case helperCmdGetClipFiles:
			paths, _ := desk.GetClipboardFiles()
			raw, _ := json.Marshal(paths)
			var lenHdr [4]byte
			binary.BigEndian.PutUint32(lenHdr[:], uint32(len(raw)))
			if _, err := conn.Write(lenHdr[:]); err != nil {
				return nil
			}
			if _, err := conn.Write(raw); err != nil {
				return nil
			}
		case helperCmdLock:
			var errStr string
			if lErr := desk.LockScreen(); lErr != nil {
				errStr = lErr.Error()
			}
			var outLen [4]byte
			binary.BigEndian.PutUint32(outLen[:], uint32(len(errStr)))
			if _, err := conn.Write(outLen[:]); err != nil {
				return nil
			}
			if len(errStr) > 0 {
				if _, err := conn.Write([]byte(errStr)); err != nil {
					return nil
				}
			}
		case helperCmdBlockInput:
			var flag [1]byte
			if _, err := io.ReadFull(conn, flag[:]); err != nil {
				return nil
			}
			var errStr string
			if bErr := desk.SetLocalInputBlocked(flag[0] != 0); bErr != nil {
				errStr = bErr.Error()
			}
			var outLen [4]byte
			binary.BigEndian.PutUint32(outLen[:], uint32(len(errStr)))
			if _, err := conn.Write(outLen[:]); err != nil {
				return nil
			}
			if len(errStr) > 0 {
				if _, err := conn.Write([]byte(errStr)); err != nil {
					return nil
				}
			}
		case helperCmdQuit:
			_ = desk.SetLocalInputBlocked(false)
			return nil
		default:
			_ = desk.SetLocalInputBlocked(false)
			return nil
		}
	}
}

func openDesktopBackend(ctx context.Context) (desktopBackend, error) {
	mySess := currentSessionID()
	activeSess := activeConsoleSessionID()

	if mySess == 0 && activeSess != 0 && activeSess != invalidSessionID {
		hc, err := newHelperDesktopClient(ctx, activeSess)
		if err != nil {
			log.Printf("vnc: не удалось запустить помощник в Session %d (%v), пробуем прямой GDI", activeSess, err)
		} else {
			log.Printf("vnc: подключён захват рабочего стола через помощник в Session %d", activeSess)
			return hc, nil
		}
	}

	return newGDIDesktop()
}

// requestUserApproval показывает системное окно подтверждения Да/Нет поверх активного рабочего стола Windows.
// Использует WTSSendMessageW, поэтому работает как из службы (Session 0), так и из обычной пользовательской сессии.
func requestUserApproval(_ctx context.Context, operator string, canControl bool, timeout time.Duration) (bool, string) {
	const (
		mbYesNo         = 0x00000004
		mbIconQuestion  = 0x00000020
		mbDefButton2    = 0x00000100
		mbSystemModal   = 0x00001000
		mbSetForeground = 0x00010000
		mbTopmost       = 0x00040000
		idYes           = 6
		idNo            = 7
		idTimeout       = 32000
	)

	sessID := activeConsoleSessionID()
	if sessID == 0 || sessID == invalidSessionID {
		sessID = currentSessionID()
	}
	if sessID == 0 || sessID == invalidSessionID {
		return false, "не найдена активная пользовательская сессия для показа запроса"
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
	msg := fmt.Sprintf(
		"Оператор: %s\r\nРежим: %s\r\n\r\nРазрешить удалённое подключение к этому компьютеру?\r\n(При отсутствии ответа запрос будет отклонён через %d сек.)",
		operator, modeLabel, timeoutSec,
	)

	titleU16, err := syscall.UTF16FromString(title)
	if err != nil {
		return false, err.Error()
	}
	msgU16, err := syscall.UTF16FromString(msg)
	if err != nil {
		return false, err.Error()
	}
	titleBytes := uintptr(0)
	if len(titleU16) > 1 {
		titleBytes = uintptr((len(titleU16) - 1) * 2)
	}
	msgBytes := uintptr(0)
	if len(msgU16) > 1 {
		msgBytes = uintptr((len(msgU16) - 1) * 2)
	}

	var response uint32
	style := uintptr(mbYesNo | mbIconQuestion | mbDefButton2 | mbSystemModal | mbSetForeground | mbTopmost)
	r1, _, callErr := procWTSSendMessageW.Call(
		0, // WTS_CURRENT_SERVER_HANDLE
		uintptr(sessID),
		uintptr(unsafe.Pointer(&titleU16[0])),
		titleBytes,
		uintptr(unsafe.Pointer(&msgU16[0])),
		msgBytes,
		style,
		uintptr(timeoutSec),
		uintptr(unsafe.Pointer(&response)),
		1, // bWait = TRUE
	)
	if r1 == 0 {
		return false, fmt.Sprintf("не удалось показать окно подтверждения (session=%d): %v", sessID, callErr)
	}
	switch response {
	case idYes:
		return true, "разрешено пользователем"
	case idNo:
		return false, "пользователь нажал «Нет»"
	case idTimeout:
		return false, fmt.Sprintf("истекло время ожидания ответа (%d сек.)", timeoutSec)
	default:
		return false, fmt.Sprintf("подключение не подтверждено (код ответа %d)", response)
	}
}
