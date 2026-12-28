//go:build windows

package main

import (
	"context"
	"fmt"
	"log"
	"os"
	"runtime"
	"sync"
	"syscall"
	"unsafe"
)

const (
	sessionIndicatorDisconnectExitCode = 42

	winWSPopup       = 0x80000000
	winWSChild       = 0x40000000
	winWSVisible     = 0x10000000
	winWSExTopmost   = 0x00000008
	winWSExToolWin   = 0x00000080
	winWSExNoAct     = 0x08000000
	winSSLeft        = 0x00000000
	winSSCenterImage = 0x00000200
	winBSOwnerDraw   = 0x0000000B

	winWMAppClose     = 0x8001 // WM_APP + 1: закрытие со стороны службы без отключения пользователя
	winWMDestroy      = 0x0002
	winWMClose        = 0x0010
	winWMEraseBkgnd   = 0x0014
	winWMDrawItem     = 0x002B
	winWMSetFont      = 0x0030
	winWMNCHitTest    = 0x0084
	winWMCommand      = 0x0111
	winWMCtlColorStat = 0x0138

	winHTClient         = 1
	winHTCaption        = 2
	winBNClicked        = 0
	winODSSelected      = 0x0001
	winSWShowNoActivate = 4
	winTransparent      = 1
	winSPIGetWorkArea   = 0x0030
	winLogPixelsX       = 88
	winIDArrowCursor    = 32512
	winDefaultCharset   = 1
	winClearTypeQuality = 5
	winFWNormal         = 400
	winFWSemiBold       = 600
	winDTCenter         = 0x00000001
	winDTVCenter        = 0x00000004
	winDTSingleLine     = 0x00000020

	indicatorBtnDisconnectID = 1001
	indicatorColorBg         = 0x002A170F // COLORREF BGR for #0f172a
	indicatorColorBorder     = 0x004B3B2A // COLORREF BGR for #2a3b4b
	indicatorColorBtnRed     = 0x002626DC // COLORREF BGR for #dc2626
	indicatorColorBtnRedDown = 0x001C1CB9 // COLORREF BGR for #b91c1c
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

// winDrawItemStruct matches DRAWITEMSTRUCT: 64 bytes on amd64, 48 bytes on 386.
type winDrawItemStruct struct {
	CtlType    uint32
	CtlID      uint32
	ItemID     uint32
	ItemAction uint32
	ItemState  uint32
	HwndItem   uintptr
	HDC        uintptr
	RcItem     winRect
	ItemData   uintptr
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
	procGetClientRect        = modUser32.NewProc("GetClientRect")
	procFillRect             = modUser32.NewProc("FillRect")
	procFrameRect            = modUser32.NewProc("FrameRect")
	procDrawTextW            = modUser32.NewProc("DrawTextW")

	procCreateSolidBrush = modGdi32.NewProc("CreateSolidBrush")
	procCreateFontW      = modGdi32.NewProc("CreateFontW")
	procSetTextColor     = modGdi32.NewProc("SetTextColor")
	procSetBkMode        = modGdi32.NewProc("SetBkMode")
	procGetDeviceCaps    = modGdi32.NewProc("GetDeviceCaps")

	indicatorStateMu       sync.Mutex
	indicatorActiveBg      uintptr
	indicatorActiveBorder  uintptr
	indicatorActiveBtn     uintptr
	indicatorActiveBtnDown uintptr
	indicatorActiveBtnFont uintptr
	indicatorActiveDot     uintptr
	indicatorByUser        bool
	indicatorWndProcCB     uintptr
	indicatorRegOnce       sync.Once
	indicatorClassNameP    *uint16
)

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
			case winWMEraseBkgnd:
				var rc winRect
				if ok, _, _ := procGetClientRect.Call(hwnd, uintptr(unsafe.Pointer(&rc))); ok != 0 {
					indicatorStateMu.Lock()
					bg := indicatorActiveBg
					border := indicatorActiveBorder
					indicatorStateMu.Unlock()
					if bg != 0 {
						_, _, _ = procFillRect.Call(wParam, uintptr(unsafe.Pointer(&rc)), bg)
					}
					if border != 0 {
						_, _, _ = procFrameRect.Call(wParam, uintptr(unsafe.Pointer(&rc)), border)
					}
				}
				return 1
			case winWMDrawItem:
				if lParam != 0 {
					dis := (*winDrawItemStruct)(unsafe.Pointer(lParam))
					if dis.CtlID == indicatorBtnDisconnectID {
						pressed := (dis.ItemState & winODSSelected) != 0
						indicatorStateMu.Lock()
						btnBrush := indicatorActiveBtn
						if pressed && indicatorActiveBtnDown != 0 {
							btnBrush = indicatorActiveBtnDown
						}
						font := indicatorActiveBtnFont
						indicatorStateMu.Unlock()
						if btnBrush != 0 {
							_, _, _ = procFillRect.Call(dis.HDC, uintptr(unsafe.Pointer(&dis.RcItem)), btnBrush)
						}
						var oldFont uintptr
						if font != 0 {
							oldFont, _, _ = procSelectObject.Call(dis.HDC, font)
						}
						_, _, _ = procSetBkMode.Call(dis.HDC, winTransparent)
						_, _, _ = procSetTextColor.Call(dis.HDC, indicatorColorTextWhite)
						btnLabel, _ := syscall.UTF16PtrFromString("Завершить")
						rc := dis.RcItem
						_, _, _ = procDrawTextW.Call(
							dis.HDC,
							uintptr(unsafe.Pointer(btnLabel)),
							uintptr(^uint(0)), // -1: null-terminated
							uintptr(unsafe.Pointer(&rc)),
							winDTCenter|winDTVCenter|winDTSingleLine,
						)
						if oldFont != 0 {
							_, _, _ = procSelectObject.Call(dis.HDC, oldFont)
						}
						return 1
					}
				}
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

func runSessionIndicator(_operator string, canControl bool) int {
	return runSessionIndicatorWithContext(context.Background(), canControl)
}

func runSessionIndicatorWithContext(ctx context.Context, canControl bool) int {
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

	bgBrush, _, _ := procCreateSolidBrush.Call(indicatorColorBg)
	borderBrush, _, _ := procCreateSolidBrush.Call(indicatorColorBorder)
	btnBrush, _, _ := procCreateSolidBrush.Call(indicatorColorBtnRed)
	btnDownBrush, _, _ := procCreateSolidBrush.Call(indicatorColorBtnRedDown)
	defer func() {
		for _, b := range []uintptr{bgBrush, borderBrush, btnBrush, btnDownBrush} {
			if b != 0 {
				_, _, _ = procDeleteObject.Call(b)
			}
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

	winW := scaleDPI(312, dpi)
	winH := scaleDPI(42, dpi)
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
	indicatorActiveBorder = borderBrush
	indicatorActiveBtn = btnBrush
	indicatorActiveBtnDown = btnDownBrush
	indicatorActiveBtnFont = btnFont
	indicatorActiveDot = 0
	indicatorStateMu.Unlock()

	titlePtr, _ := syscall.UTF16PtrFromString("Дескпорт")
	hwnd, _, callErr := procCreateWindowExW.Call(
		winWSExTopmost|winWSExToolWin|winWSExNoAct,
		uintptr(unsafe.Pointer(indicatorClassNameP)),
		uintptr(unsafe.Pointer(titlePtr)),
		winWSPopup,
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
		uintptr(scaleDPI(12, dpi)), uintptr(scaleDPI(1, dpi)),
		uintptr(scaleDPI(12, dpi)), uintptr(winH-scaleDPI(2, dpi)),
		hwnd, 0, hInst, 0,
	)
	indicatorStateMu.Lock()
	indicatorActiveDot = dotHwnd
	indicatorStateMu.Unlock()
	if dotHwnd != 0 && textFont != 0 {
		_, _, _ = procSendMessageW.Call(dotHwnd, winWMSetFont, textFont, 1)
	}

	statusText := "Удалённый просмотр"
	if canControl {
		statusText = "Удалённое управление"
	}
	statusPtr, _ := syscall.UTF16PtrFromString(statusText)
	btnW := scaleDPI(92, dpi)
	btnH := scaleDPI(26, dpi)
	btnX := winW - btnW - scaleDPI(10, dpi)
	btnY := (winH - btnH) / 2
	lblX := scaleDPI(27, dpi)
	lblW := btnX - lblX - scaleDPI(8, dpi)

	lblHwnd, _, _ := procCreateWindowExW.Call(
		0,
		uintptr(unsafe.Pointer(staticClassPtr)),
		uintptr(unsafe.Pointer(statusPtr)),
		winWSChild|winWSVisible|winSSLeft|winSSCenterImage,
		uintptr(lblX), uintptr(scaleDPI(1, dpi)),
		uintptr(lblW), uintptr(winH-scaleDPI(2, dpi)),
		hwnd, 0, hInst, 0,
	)
	if lblHwnd != 0 && textFont != 0 {
		_, _, _ = procSendMessageW.Call(lblHwnd, winWMSetFont, textFont, 1)
	}

	buttonClassPtr, _ := syscall.UTF16PtrFromString("BUTTON")
	btnTextPtr, _ := syscall.UTF16PtrFromString("Завершить")
	_, _, _ = procCreateWindowExW.Call(
		0,
		uintptr(unsafe.Pointer(buttonClassPtr)),
		uintptr(unsafe.Pointer(btnTextPtr)),
		winWSChild|winWSVisible|winBSOwnerDraw,
		uintptr(btnX), uintptr(btnY),
		uintptr(btnW), uintptr(btnH),
		hwnd, indicatorBtnDisconnectID, hInst, 0,
	)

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
	indicatorActiveBg = 0
	indicatorActiveBorder = 0
	indicatorActiveBtn = 0
	indicatorActiveBtnDown = 0
	indicatorActiveBtnFont = 0
	indicatorStateMu.Unlock()
	if byUser {
		return sessionIndicatorDisconnectExitCode
	}
	return 0
}

func spawnSessionIndicatorProcess(sessionID uint32, canControl bool) (syscall.Handle, error) {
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

	args := fmt.Sprintf(`%s --session-indicator`, syscall.EscapeArg(exePath))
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
	_operator string,
	canControl bool,
	onDisconnect func(),
) func() {
	mySess := currentSessionID()
	activeSess := activeConsoleSessionID()

	if mySess == 0 && activeSess != 0 && activeSess != invalidSessionID {
		proc, err := spawnSessionIndicatorProcess(activeSess, canControl)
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
		code := runSessionIndicatorWithContext(indCtx, canControl)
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
