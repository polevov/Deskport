//go:build windows

package main

import (
	"context"
	"fmt"
	"log"
	"os"
	"runtime"
	"strings"
	"sync"
	"syscall"
	"unsafe"
)

const (
	sessionIndicatorDisconnectExitCode = 42

	winWSBorder      = 0x00800000
	winWSPopup       = 0x80000000
	winWSChild       = 0x40000000
	winWSVisible     = 0x10000000
	winWSExTopmost   = 0x00000008
	winWSExToolWin   = 0x00000080
	winWSExNoAct     = 0x08000000
	winSSLeft        = 0x00000000
	winSSCenterImage = 0x00000200
	winBSPushButton  = 0x00000000

	winWMAppClose     = 0x8001 // WM_APP + 1: закрытие со стороны службы без отключения пользователя
	winWMDestroy      = 0x0002
	winWMClose        = 0x0010
	winWMSetFont      = 0x0030
	winWMNCHitTest    = 0x0084
	winWMCommand      = 0x0111
	winWMCtlColorStat = 0x0138

	winHTClient         = 1
	winHTCaption        = 2
	winBNClicked        = 0
	winSWShowNoActivate = 4
	winTransparent      = 1
	winSPIGetWorkArea   = 0x0030
	winLogPixelsX       = 88
	winIDArrowCursor    = 32512
	winDefaultCharset   = 1
	winClearTypeQuality = 5
	winFWNormal         = 400
	winFWSemiBold       = 600

	indicatorBtnDisconnectID = 1001
	indicatorColorBgNavy     = 0x00381F0C // COLORREF BGR for #0c1f38
	indicatorColorTextWhite  = 0x00FFFFFF
	indicatorColorDotEmerald = 0x0099D334 // COLORREF BGR for #34d399
)

type winWndClassExW struct {
	CbSize        uint32
	Style         uint32
	LpfnWndProc   uintptr
	CbClsExtra    int32
	CbWndExtra    int32
	HInstance     uintptr
	HIcon         uintptr
	HCursor       uintptr
	HbrBackground uintptr
	LpszMenuName  *uint16
	LpszClassName *uint16
	HIconSm       uintptr
}

type winMsg struct {
	Hwnd    uintptr
	Message uint32
	WParam  uintptr
	LParam  uintptr
	Time    uint32
	Pt      winPoint
}

var (
	procGetModuleHandleW     = modKernel32.NewProc("GetModuleHandleW")
	procRegisterClassExW     = modUser32.NewProc("RegisterClassExW")
	procCreateWindowExW      = modUser32.NewProc("CreateWindowExW")
	procDefWindowProcW       = modUser32.NewProc("DefWindowProcW")
	procGetMessageW          = modUser32.NewProc("GetMessageW")
	procTranslateMessage     = modUser32.NewProc("TranslateMessage")
	procDispatchMessageW     = modUser32.NewProc("DispatchMessageW")
	procPostQuitMessage      = modUser32.NewProc("PostQuitMessage")
	procPostMessageW         = modUser32.NewProc("PostMessageW")
	procSendMessageW         = modUser32.NewProc("SendMessageW")
	procDestroyWindow        = modUser32.NewProc("DestroyWindow")
	procShowWindow           = modUser32.NewProc("ShowWindow")
	procLoadCursorW          = modUser32.NewProc("LoadCursorW")
	procSystemParametersInfo = modUser32.NewProc("SystemParametersInfoW")

	procCreateSolidBrush = modGdi32.NewProc("CreateSolidBrush")
	procCreateFontW      = modGdi32.NewProc("CreateFontW")
	procSetTextColor     = modGdi32.NewProc("SetTextColor")
	procSetBkMode        = modGdi32.NewProc("SetBkMode")
	procGetDeviceCaps    = modGdi32.NewProc("GetDeviceCaps")

	indicatorStateMu    sync.Mutex
	indicatorActiveBg   uintptr
	indicatorActiveDot  uintptr
	indicatorByUser     bool
	indicatorWndProcCB  uintptr
	indicatorRegOnce    sync.Once
	indicatorClassNameP *uint16
)

func sanitizeIndicatorOperator(raw string) string {
	var b strings.Builder
	count := 0
	for _, r := range strings.TrimSpace(raw) {
		if r < 0x20 || r == 0x7F {
			b.WriteByte(' ')
		} else {
			b.WriteRune(r)
		}
		count++
		if count >= 64 {
			break
		}
	}
	res := strings.TrimSpace(b.String())
	if res == "" {
		return "оператор"
	}
	return res
}

func scaleDPI(px, dpi int) int {
	if dpi <= 0 {
		dpi = 96
	}
	v := (px*dpi + 48) / 96
	if v < 1 {
		return 1
	}
	return v
}

func ensureIndicatorWindowClass(hInst uintptr) error {
	var regErr error
	indicatorRegOnce.Do(func() {
		indicatorWndProcCB = syscall.NewCallback(func(hwnd uintptr, msg uint32, wParam, lParam uintptr) uintptr {
			switch msg {
			case winWMCommand:
				id := int(wParam & 0xFFFF)
				notify := int((wParam >> 16) & 0xFFFF)
				if id == indicatorBtnDisconnectID && notify == winBNClicked {
					indicatorStateMu.Lock()
					indicatorByUser = true
					indicatorStateMu.Unlock()
					_, _, _ = procDestroyWindow.Call(hwnd)
					return 0
				}
			case winWMAppClose:
				_, _, _ = procDestroyWindow.Call(hwnd)
				return 0
			case winWMCtlColorStat:
				indicatorStateMu.Lock()
				bg := indicatorActiveBg
				dotHwnd := indicatorActiveDot
				indicatorStateMu.Unlock()
				if lParam == dotHwnd {
					_, _, _ = procSetTextColor.Call(wParam, indicatorColorDotEmerald)
				} else {
					_, _, _ = procSetTextColor.Call(wParam, indicatorColorTextWhite)
				}
				_, _, _ = procSetBkMode.Call(wParam, winTransparent)
				return bg
			case winWMNCHitTest:
				r, _, _ := procDefWindowProcW.Call(hwnd, uintptr(msg), wParam, lParam)
				if r == winHTClient {
					return winHTCaption
				}
				return r
			case winWMClose:
				// Не позволяем случайно скрыть индикатор через Alt+F4 при активной сессии.
				return 0
			case winWMDestroy:
				_, _, _ = procPostQuitMessage.Call(0)
				return 0
			}
			r, _, _ := procDefWindowProcW.Call(hwnd, uintptr(msg), wParam, lParam)
			return r
		})

		clsPtr, err := syscall.UTF16PtrFromString("DeskportSessionIndicatorWnd")
		if err != nil {
			regErr = err
			return
		}
		indicatorClassNameP = clsPtr
		cursor, _, _ := procLoadCursorW.Call(0, winIDArrowCursor)

		wc := winWndClassExW{
			CbSize:        uint32(unsafe.Sizeof(winWndClassExW{})),
			LpfnWndProc:   indicatorWndProcCB,
			HInstance:     hInst,
			HCursor:       cursor,
			LpszClassName: indicatorClassNameP,
		}
		atom, _, callErr := procRegisterClassExW.Call(uintptr(unsafe.Pointer(&wc)))
		if atom == 0 {
			regErr = fmt.Errorf("RegisterClassExW: %v", callErr)
		}
	})
	return regErr
}

func runSessionIndicator(operator string, canControl bool) int {
	return runSessionIndicatorWithContext(context.Background(), operator, canControl)
}

func runSessionIndicatorWithContext(ctx context.Context, operator string, canControl bool) int {
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()

	_, _, _ = procSetProcessDPIAware.Call()
	hInst, _, _ := procGetModuleHandleW.Call(0)
	if err := ensureIndicatorWindowClass(hInst); err != nil {
		log.Printf("session-indicator: %v", err)
		return 0
	}

	dpi := 96
	if hdc, _, _ := procGetDC.Call(0); hdc != 0 {
		if d, _, _ := procGetDeviceCaps.Call(hdc, winLogPixelsX); d > 0 {
			dpi = int(d)
		}
		_, _, _ = procReleaseDC.Call(0, hdc)
	}

	bgBrush, _, _ := procCreateSolidBrush.Call(indicatorColorBgNavy)
	defer func() {
		if bgBrush != 0 {
			_, _, _ = procDeleteObject.Call(bgBrush)
		}
	}()

	fontHeight := -(9*dpi + 36) / 72
	fontNamePtr, _ := syscall.UTF16PtrFromString("Segoe UI")
	textFont, _, _ := procCreateFontW.Call(
		uintptr(fontHeight), 0, 0, 0,
		winFWSemiBold, 0, 0, 0,
		winDefaultCharset, 0, 0, winClearTypeQuality, 0,
		uintptr(unsafe.Pointer(fontNamePtr)),
	)
	btnFont, _, _ := procCreateFontW.Call(
		uintptr(fontHeight), 0, 0, 0,
		winFWNormal, 0, 0, 0,
		winDefaultCharset, 0, 0, winClearTypeQuality, 0,
		uintptr(unsafe.Pointer(fontNamePtr)),
	)
	defer func() {
		if textFont != 0 {
			_, _, _ = procDeleteObject.Call(textFont)
		}
		if btnFont != 0 {
			_, _, _ = procDeleteObject.Call(btnFont)
		}
	}()

	var wa winRect
	if ok, _, _ := procSystemParametersInfo.Call(winSPIGetWorkArea, 0, uintptr(unsafe.Pointer(&wa)), 0); ok == 0 {
		wa = winRect{Left: 0, Top: 0, Right: 1280, Bottom: 720}
	}

	winW := scaleDPI(470, dpi)
	winH := scaleDPI(52, dpi)
	posX := int(wa.Right) - winW - scaleDPI(12, dpi)
	posY := int(wa.Bottom) - winH - scaleDPI(12, dpi)
	if posX < int(wa.Left) {
		posX = int(wa.Left) + scaleDPI(8, dpi)
	}
	if posY < int(wa.Top) {
		posY = int(wa.Top) + scaleDPI(8, dpi)
	}

	indicatorStateMu.Lock()
	indicatorByUser = false
	indicatorActiveBg = bgBrush
	indicatorActiveDot = 0
	indicatorStateMu.Unlock()

	titlePtr, _ := syscall.UTF16PtrFromString("Дескпорт — активный сеанс")
	hwnd, _, callErr := procCreateWindowExW.Call(
		winWSExTopmost|winWSExToolWin|winWSExNoAct,
		uintptr(unsafe.Pointer(indicatorClassNameP)),
		uintptr(unsafe.Pointer(titlePtr)),
		winWSPopup|winWSBorder,
		uintptr(posX), uintptr(posY), uintptr(winW), uintptr(winH),
		0, 0, hInst, 0,
	)
	if hwnd == 0 {
		log.Printf("session-indicator: CreateWindowExW: %v", callErr)
		return 0
	}

	staticClassPtr, _ := syscall.UTF16PtrFromString("STATIC")
	dotPtr, _ := syscall.UTF16PtrFromString("●")
	dotHwnd, _, _ := procCreateWindowExW.Call(
		0,
		uintptr(unsafe.Pointer(staticClassPtr)),
		uintptr(unsafe.Pointer(dotPtr)),
		winWSChild|winWSVisible|winSSLeft|winSSCenterImage,
		uintptr(scaleDPI(12, dpi)), uintptr(scaleDPI(10, dpi)),
		uintptr(scaleDPI(16, dpi)), uintptr(scaleDPI(30, dpi)),
		hwnd, 0, hInst, 0,
	)
	indicatorStateMu.Lock()
	indicatorActiveDot = dotHwnd
	indicatorStateMu.Unlock()
	if dotHwnd != 0 && textFont != 0 {
		_, _, _ = procSendMessageW.Call(dotHwnd, winWMSetFont, textFont, 1)
	}

	safeOp := sanitizeIndicatorOperator(operator)
	modeLabel := "просмотр"
	if canControl {
		modeLabel = "управление"
	}
	statusText := fmt.Sprintf("Дескпорт: %s (%s)", safeOp, modeLabel)
	statusPtr, _ := syscall.UTF16PtrFromString(statusText)
	btnW := scaleDPI(142, dpi)
	btnH := scaleDPI(30, dpi)
	btnX := winW - btnW - scaleDPI(12, dpi)
	btnY := (winH - btnH) / 2
	lblX := scaleDPI(30, dpi)
	lblW := btnX - lblX - scaleDPI(10, dpi)

	lblHwnd, _, _ := procCreateWindowExW.Call(
		0,
		uintptr(unsafe.Pointer(staticClassPtr)),
		uintptr(unsafe.Pointer(statusPtr)),
		winWSChild|winWSVisible|winSSLeft|winSSCenterImage,
		uintptr(lblX), uintptr(scaleDPI(10, dpi)),
		uintptr(lblW), uintptr(scaleDPI(30, dpi)),
		hwnd, 0, hInst, 0,
	)
	if lblHwnd != 0 && textFont != 0 {
		_, _, _ = procSendMessageW.Call(lblHwnd, winWMSetFont, textFont, 1)
	}

	buttonClassPtr, _ := syscall.UTF16PtrFromString("BUTTON")
	btnTextPtr, _ := syscall.UTF16PtrFromString("Завершить сеанс")
	btnHwnd, _, _ := procCreateWindowExW.Call(
		0,
		uintptr(unsafe.Pointer(buttonClassPtr)),
		uintptr(unsafe.Pointer(btnTextPtr)),
		winWSChild|winWSVisible|winBSPushButton,
		uintptr(btnX), uintptr(btnY),
		uintptr(btnW), uintptr(btnH),
		hwnd, indicatorBtnDisconnectID, hInst, 0,
	)
	if btnHwnd != 0 && btnFont != 0 {
		_, _, _ = procSendMessageW.Call(btnHwnd, winWMSetFont, btnFont, 1)
	}

	_, _, _ = procShowWindow.Call(hwnd, winSWShowNoActivate)

	watchDone := make(chan struct{})
	go func() {
		select {
		case <-ctx.Done():
			_, _, _ = procPostMessageW.Call(hwnd, winWMAppClose, 0, 0)
		case <-watchDone:
		}
	}()

	var msg winMsg
	for {
		ret, _, _ := procGetMessageW.Call(uintptr(unsafe.Pointer(&msg)), 0, 0, 0)
		if int32(ret) <= 0 {
			break
		}
		_, _, _ = procTranslateMessage.Call(uintptr(unsafe.Pointer(&msg)))
		_, _, _ = procDispatchMessageW.Call(uintptr(unsafe.Pointer(&msg)))
	}
	close(watchDone)

	indicatorStateMu.Lock()
	byUser := indicatorByUser
	indicatorByUser = false
	indicatorActiveDot = 0
	indicatorStateMu.Unlock()
	if byUser {
		return sessionIndicatorDisconnectExitCode
	}
	return 0
}

func spawnSessionIndicatorProcess(sessionID uint32, operator string, canControl bool) (syscall.Handle, error) {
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

	safeOp := sanitizeIndicatorOperator(operator)
	args := fmt.Sprintf(`%s --session-indicator --indicator-operator %s`,
		syscall.EscapeArg(exePath),
		syscall.EscapeArg(safeOp),
	)
	if canControl {
		args += " --indicator-control"
	}
	cmdPtr, err := syscall.UTF16PtrFromString(args)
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
		0,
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

func startSessionIndicator(
	ctx context.Context,
	operator string,
	canControl bool,
	onDisconnect func(),
) func() {
	mySess := currentSessionID()
	activeSess := activeConsoleSessionID()
	safeOp := sanitizeIndicatorOperator(operator)

	if mySess == 0 && activeSess != 0 && activeSess != invalidSessionID {
		proc, err := spawnSessionIndicatorProcess(activeSess, safeOp, canControl)
		if err != nil {
			log.Printf("session-indicator: не удалось запустить индикатор в Session %d: %v", activeSess, err)
			return func() {}
		}

		var (
			mu      sync.Mutex
			stopped bool
			once    sync.Once
		)
		go func() {
			_, _ = syscall.WaitForSingleObject(proc, syscall.INFINITE)
			var exitCode uint32
			_ = syscall.GetExitCodeProcess(proc, &exitCode)

			mu.Lock()
			wasStopped := stopped
			stopped = true
			_ = syscall.CloseHandle(proc)
			mu.Unlock()
			if !wasStopped && ctx.Err() == nil && exitCode == sessionIndicatorDisconnectExitCode {
				onDisconnect()
			}
		}()

		return func() {
			once.Do(func() {
				mu.Lock()
				alreadyDone := stopped
				stopped = true
				if !alreadyDone {
					_, _, _ = procTerminateProcess.Call(uintptr(proc), 0)
				}
				mu.Unlock()
			})
		}
	}

	indCtx, indCancel := context.WithCancel(ctx)
	var once sync.Once
	go func() {
		code := runSessionIndicatorWithContext(indCtx, safeOp, canControl)
		if indCtx.Err() == nil && code == sessionIndicatorDisconnectExitCode {
			onDisconnect()
		}
	}()
	return func() {
		once.Do(func() {
			indCancel()
		})
	}
}
