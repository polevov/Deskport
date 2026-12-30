//go:build windows

package main

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"log"
	"net"
	"os"
	"runtime"
	"sync"
	"syscall"
	"time"
	"unsafe"
)

const (
	winWSPopup         = 0x80000000
	winWSChild         = 0x40000000
	winWSVisible       = 0x10000000
	winWSExTopmost     = 0x00000008
	winWSExToolWin     = 0x00000080
	winWSExNoAct       = 0x08000000
	winSSLeft          = 0x00000000
	winSSCenterImage   = 0x00000200
	winBSOwnerDraw     = 0x0000000B
	winWMAppClose      = 0x8001
	winWMAppState      = 0x8002
	winWMDestroy       = 0x0002
	winWMClose         = 0x0010
	winWMEraseBkgnd    = 0x0014
	winWMDrawItem      = 0x002B
	winWMSetFont       = 0x0030
	winWMNCHitTest     = 0x0084
	winWMCommand       = 0x0111
	winWMCtlColorStat  = 0x0138
	winHTClient        = 1
	winHTCaption       = 2
	winBNClicked       = 0
	winODSSelected     = 0x0001
	winSWShowNoActivate = 4
	winSWShow          = 5
	winSWHide          = 0
	winTransparent     = 1
	winSPIGetWorkArea  = 0x0030
	winLogPixelsX      = 88
	winIDArrowCursor   = 32512
	winDefaultCharset  = 1
	winClearTypeQuality = 5
	winFWNormal        = 400
	winFWSemiBold      = 600
	winDTCenter        = 0x00000001
	winDTVCenter       = 0x00000004
	winDTSingleLine    = 0x00000020
	winDTEndEllipsis   = 0x00008000

	indicatorBtnEndID    = 1001
	indicatorBtnAllowID  = 1002
	indicatorBtnRejectID = 1003

	indicatorColorBg         = 0x002A170F // #0f172a
	indicatorColorBorder     = 0x004B3B2A // #2a3b4b
	indicatorColorTextWhite  = 0x00FFFFFF
	indicatorColorDotEmerald = 0x0099D334 // #34d399
	indicatorColorDotAmber   = 0x000B9EF5 // #f59e0b
	indicatorColorRed        = 0x002626DC // #dc2626
	indicatorColorRedDown    = 0x001C1CB9 // #b91c1c
	indicatorColorGreen      = 0x00699605 // #059669
	indicatorColorGreenDown  = 0x00577804 // #047857
	indicatorColorSlate      = 0x00554133 // #334155
	indicatorColorSlateDown  = 0x002B291E // #1e293b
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

type indicatorWinState struct {
	hwnd     uintptr
	bg       uintptr
	border   uintptr
	endBtn   uintptr
	endDown  uintptr
	allowBtn uintptr
	allowDown uintptr
	rejBtn   uintptr
	rejDown  uintptr
	font     uintptr
	btnFont  uintptr
	dotHwnd  uintptr
	lblHwnd  uintptr
	endHwnd  uintptr
	allowHwnd uintptr
	rejHwnd  uintptr
	dpi      int
	mode     string
	canControl bool
	operator string
	timeoutSec int
	dotColor uintptr
	sendEvent func(string)
	pending  *indicatorStateMsg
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
	procSetWindowTextW       = modUser32.NewProc("SetWindowTextW")
	procMoveWindow           = modUser32.NewProc("MoveWindow")
	procInvalidateRect       = modUser32.NewProc("InvalidateRect")

	procCreateSolidBrush = modGdi32.NewProc("CreateSolidBrush")
	procCreateFontW      = modGdi32.NewProc("CreateFontW")
	procSetTextColor     = modGdi32.NewProc("SetTextColor")
	procSetBkMode        = modGdi32.NewProc("SetBkMode")
	procGetDeviceCaps    = modGdi32.NewProc("GetDeviceCaps")

	indicatorStateMu    sync.Mutex
	indicatorWindows    = make(map[uintptr]*indicatorWinState)
	indicatorWndProcCB  uintptr
	indicatorRegOnce    sync.Once
	indicatorClassNameP *uint16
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

func getIndicatorState(hwnd uintptr) *indicatorWinState {
	indicatorStateMu.Lock()
	st := indicatorWindows[hwnd]
	indicatorStateMu.Unlock()
	return st
}

func indicatorDrawButton(st *indicatorWinState, dis *winDrawItemStruct) uintptr {
	pressed := (dis.ItemState & winODSSelected) != 0
	var brush, font uintptr
	label := ""
	switch dis.CtlID {
	case indicatorBtnEndID:
		brush = st.endBtn
		if pressed && st.endDown != 0 {
			brush = st.endDown
		}
		label = "Завершить"
	case indicatorBtnAllowID:
		brush = st.allowBtn
		if pressed && st.allowDown != 0 {
			brush = st.allowDown
		}
		label = "Разрешить"
	case indicatorBtnRejectID:
		brush = st.rejBtn
		if pressed && st.rejDown != 0 {
			brush = st.rejDown
		}
		label = "Отклонить"
	}
	font = st.btnFont
	if brush != 0 {
		_, _, _ = procFillRect.Call(dis.HDC, uintptr(unsafe.Pointer(&dis.RcItem)), brush)
	}
	var oldFont uintptr
	if font != 0 {
		oldFont, _, _ = procSelectObject.Call(dis.HDC, font)
	}
	_, _, _ = procSetBkMode.Call(dis.HDC, winTransparent)
	_, _, _ = procSetTextColor.Call(dis.HDC, indicatorColorTextWhite)
	if label != "" {
		labelPtr, _ := syscall.UTF16PtrFromString(label)
		rc := dis.RcItem
		_, _, _ = procDrawTextW.Call(
			dis.HDC,
			uintptr(unsafe.Pointer(labelPtr)),
			uintptr(^uint(0)),
			uintptr(unsafe.Pointer(&rc)),
			winDTCenter|winDTVCenter|winDTSingleLine,
		)
	}
	if oldFont != 0 {
		_, _, _ = procSelectObject.Call(dis.HDC, oldFont)
	}
	return 1
}

func applyIndicatorState(st *indicatorWinState, msg indicatorStateMsg) {
	st.mode = msg.Mode
	st.canControl = msg.CanControl
	st.operator = msg.Operator
	st.timeoutSec = msg.TimeoutSec

	var text string
	var dotColor uintptr
	var width int
	showEnd, showAllow, showReject := false, false, false

	switch msg.Mode {
	case "approval":
		modeLabel := "только просмотр"
		if msg.CanControl {
			modeLabel = "управление"
		}
		text = fmt.Sprintf("Подключение: %s · %s", msg.Operator, modeLabel)
		dotColor = indicatorColorDotAmber
		showAllow = true
		showReject = true
		width = 540
	case "locked":
		text = "Ввод заблокирован"
		dotColor = indicatorColorDotAmber
		width = 210
	default:
		if msg.CanControl {
			text = "Удалённое управление"
			showEnd = true
			width = 312
		} else {
			text = "Удалённый просмотр"
			width = 230
		}
		dotColor = indicatorColorDotEmerald
	}
	st.dotColor = dotColor
	winW := scaleDPI(width, st.dpi)
	winH := scaleDPI(42, st.dpi)

	var wa winRect
	if ok, _, _ := procSystemParametersInfo.Call(winSPIGetWorkArea, 0, uintptr(unsafe.Pointer(&wa)), 0); ok == 0 {
		wa = winRect{Left: 0, Top: 0, Right: 1280, Bottom: 720}
	}
	posX := int(wa.Right) - winW - scaleDPI(12, st.dpi)
	posY := int(wa.Bottom) - winH - scaleDPI(12, st.dpi)
	if posX < int(wa.Left) {
		posX = int(wa.Left) + scaleDPI(8, st.dpi)
	}
	if posY < int(wa.Top) {
		posY = int(wa.Top) + scaleDPI(8, st.dpi)
	}

	lblX := scaleDPI(27, st.dpi)
	lblY := scaleDPI(1, st.dpi)
	lblH := winH - scaleDPI(2, st.dpi)
	btnH := scaleDPI(26, st.dpi)
	btnY := (winH - btnH) / 2
	rightMargin := scaleDPI(10, st.dpi)
	btnW := scaleDPI(92, st.dpi)
	gap := scaleDPI(6, st.dpi)

	approvalBtnW := scaleDPI(96, st.dpi)
	lblW := winW - lblX - scaleDPI(12, st.dpi)
	if showEnd {
		endX := winW - rightMargin - btnW
		lblW = endX - lblX - scaleDPI(8, st.dpi)
		_, _, _ = procMoveWindow.Call(st.endHwnd, uintptr(endX), uintptr(btnY), uintptr(btnW), uintptr(btnH), 1)
	}
	if showAllow || showReject {
		rejX := winW - rightMargin - approvalBtnW
		allowX := rejX - gap - approvalBtnW
		lblW = allowX - lblX - scaleDPI(8, st.dpi)
		_, _, _ = procMoveWindow.Call(st.rejHwnd, uintptr(rejX), uintptr(btnY), uintptr(approvalBtnW), uintptr(btnH), 1)
		_, _, _ = procMoveWindow.Call(st.allowHwnd, uintptr(allowX), uintptr(btnY), uintptr(approvalBtnW), uintptr(btnH), 1)
	}

	_, _, _ = procMoveWindow.Call(st.hwnd, uintptr(posX), uintptr(posY), uintptr(winW), uintptr(winH), 1)
	_, _, _ = procMoveWindow.Call(st.dotHwnd, uintptr(scaleDPI(12, st.dpi)), uintptr(scaleDPI(1, st.dpi)),
		uintptr(scaleDPI(12, st.dpi)), uintptr(lblH), 1)
	_, _, _ = procMoveWindow.Call(st.lblHwnd, uintptr(lblX), uintptr(lblY), uintptr(lblW), uintptr(lblH), 1)

	textPtr, _ := syscall.UTF16PtrFromString(text)
	_, _, _ = procSetWindowTextW.Call(st.lblHwnd, uintptr(unsafe.Pointer(textPtr)))
	dotPtr, _ := syscall.UTF16PtrFromString("●")
	_, _, _ = procSetWindowTextW.Call(st.dotHwnd, uintptr(unsafe.Pointer(dotPtr)))

	showBtn := func(h uintptr, show bool) {
		if h == 0 {
			return
		}
		if show {
			_, _, _ = procShowWindow.Call(h, winSWShowNoActivate)
		} else {
			_, _, _ = procShowWindow.Call(h, winSWHide)
		}
	}
	showBtn(st.endHwnd, showEnd)
	showBtn(st.allowHwnd, showAllow)
	showBtn(st.rejHwnd, showReject)

	_, _, _ = procInvalidateRect.Call(st.hwnd, 0, 1)
	_, _, _ = procInvalidateRect.Call(st.dotHwnd, 0, 1)
	_, _, _ = procShowWindow.Call(st.hwnd, winSWShowNoActivate)
}

func ensureIndicatorWindowClass(hInst uintptr) error {
	var regErr error
	indicatorRegOnce.Do(func() {
		indicatorWndProcCB = syscall.NewCallback(func(hwnd uintptr, msg uint32, wParam, lParam uintptr) uintptr {
			st := getIndicatorState(hwnd)
			switch msg {
			case winWMEraseBkgnd:
				var rc winRect
				if ok, _, _ := procGetClientRect.Call(hwnd, uintptr(unsafe.Pointer(&rc))); ok != 0 && st != nil {
					if st.bg != 0 {
						_, _, _ = procFillRect.Call(wParam, uintptr(unsafe.Pointer(&rc)), st.bg)
					}
					if st.border != 0 {
						_, _, _ = procFrameRect.Call(wParam, uintptr(unsafe.Pointer(&rc)), st.border)
					}
				}
				return 1
			case winWMDrawItem:
				if lParam != 0 && st != nil {
					dis := (*winDrawItemStruct)(unsafe.Pointer(lParam))
					if dis.CtlID == indicatorBtnEndID || dis.CtlID == indicatorBtnAllowID || dis.CtlID == indicatorBtnRejectID {
						return indicatorDrawButton(st, dis)
					}
				}
			case winWMCommand:
				id := int(wParam & 0xFFFF)
				notify := int((wParam >> 16) & 0xFFFF)
				if st != nil && notify == winBNClicked {
					switch id {
					case indicatorBtnEndID:
						if st.mode == "active" && st.canControl && st.sendEvent != nil {
							st.sendEvent("disconnect")
						}
					case indicatorBtnAllowID:
						if st.mode == "approval" && st.sendEvent != nil {
							st.sendEvent("approve")
						}
					case indicatorBtnRejectID:
						if st.mode == "approval" && st.sendEvent != nil {
							st.sendEvent("reject")
						}
					}
				}
			case winWMAppState:
				if st != nil {
					indicatorStateMu.Lock()
					pending := st.pending
					st.pending = nil
					indicatorStateMu.Unlock()
					if pending != nil {
						applyIndicatorState(st, *pending)
					}
				}
				return 0
			case winWMAppClose:
				_, _, _ = procDestroyWindow.Call(hwnd)
				return 0
			case winWMCtlColorStat:
				var bg, dotHwnd, dotColor uintptr
				if st != nil {
					bg = st.bg
					dotHwnd = st.dotHwnd
					dotColor = st.dotColor
				}
				if dotHwnd != 0 && lParam == dotHwnd {
					_, _, _ = procSetTextColor.Call(wParam, dotColor)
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
				// Окно сеанса нельзя закрыть крестиком или Alt+F4.
				return 0
			case winWMDestroy:
				indicatorStateMu.Lock()
				delete(indicatorWindows, hwnd)
				indicatorStateMu.Unlock()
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

func runIndicatorHelper(ipcAddr, token string) int {
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()

	conn, err := net.DialTimeout("tcp", ipcAddr, 5*time.Second)
	if err != nil {
		log.Printf("session-indicator: подключение к агенту: %v", err)
		return 0
	}
	defer conn.Close()

	var writeMu sync.Mutex
	sendEvent := func(typ string) {
		writeMu.Lock()
		defer writeMu.Unlock()
		data, mErr := json.Marshal(indicatorEventMsg{Type: typ})
		if mErr != nil {
			return
		}
		data = append(data, '\n')
		_ = conn.SetWriteDeadline(time.Now().Add(2 * time.Second))
		_, _ = conn.Write(data)
		_ = conn.SetWriteDeadline(time.Time{})
	}
	// Авторизация
	authData, _ := json.Marshal(indicatorEventMsg{Type: "auth", Token: token})
	authData = append(authData, '\n')
	_ = conn.SetWriteDeadline(time.Now().Add(2 * time.Second))
	if _, err := conn.Write(authData); err != nil {
		return 0
	}
	_ = conn.SetWriteDeadline(time.Time{})

	_, _, _ = procSetProcessDPIAware.Call()
	hInst, _, _ := procGetModuleHandleW.Call(0)
	if err := ensureIndicatorWindowClass(hInst); err != nil {
		log.Printf("indicator: %v", err)
		return 0
	}

	dpi := 96
	if hdc, _, _ := procGetDC.Call(0); hdc != 0 {
		if d, _, _ := procGetDeviceCaps.Call(hdc, winLogPixelsX); d > 0 {
			dpi = int(d)
		}
		_, _, _ = procReleaseDC.Call(0, hdc)
	}

	newBrush := func(color uintptr) uintptr {
		b, _, _ := procCreateSolidBrush.Call(color)
		return b
	}
	st := &indicatorWinState{
		dpi:       dpi,
		bg:        newBrush(indicatorColorBg),
		border:    newBrush(indicatorColorBorder),
		endBtn:    newBrush(indicatorColorRed),
		endDown:   newBrush(indicatorColorRedDown),
		allowBtn:  newBrush(indicatorColorGreen),
		allowDown: newBrush(indicatorColorGreenDown),
		rejBtn:    newBrush(indicatorColorSlate),
		rejDown:   newBrush(indicatorColorSlateDown),
		dotColor:  indicatorColorDotEmerald,
		sendEvent: sendEvent,
	}
	defer func() {
		for _, b := range []uintptr{st.bg, st.border, st.endBtn, st.endDown, st.allowBtn, st.allowDown, st.rejBtn, st.rejDown} {
			if b != 0 {
				_, _, _ = procDeleteObject.Call(b)
			}
		}
	}()

	fontHeight := -(9*dpi + 36) / 72
	fontNamePtr, _ := syscall.UTF16PtrFromString("Segoe UI")
	st.font, _, _ = procCreateFontW.Call(
		uintptr(fontHeight), 0, 0, 0,
		winFWSemiBold, 0, 0, 0,
		winDefaultCharset, 0, 0, winClearTypeQuality, 0,
		uintptr(unsafe.Pointer(fontNamePtr)),
	)
	st.btnFont, _, _ = procCreateFontW.Call(
		uintptr(fontHeight), 0, 0, 0,
		winFWNormal, 0, 0, 0,
		winDefaultCharset, 0, 0, winClearTypeQuality, 0,
		uintptr(unsafe.Pointer(fontNamePtr)),
	)
	defer func() {
		if st.font != 0 {
			_, _, _ = procDeleteObject.Call(st.font)
		}
		if st.btnFont != 0 {
			_, _, _ = procDeleteObject.Call(st.btnFont)
		}
	}()

	titlePtr, _ := syscall.UTF16PtrFromString("Дескпорт")
	hwnd, _, callErr := procCreateWindowExW.Call(
		winWSExTopmost|winWSExToolWin|winWSExNoAct,
		uintptr(unsafe.Pointer(indicatorClassNameP)),
		uintptr(unsafe.Pointer(titlePtr)),
		winWSPopup,
		0, 0, uintptr(scaleDPI(312, dpi)), uintptr(scaleDPI(42, dpi)),
		0, 0, hInst, 0,
	)
	if hwnd == 0 {
		log.Printf("indicator: CreateWindowExW: %v", callErr)
		return 0
	}
	st.hwnd = hwnd

	staticClassPtr, _ := syscall.UTF16PtrFromString("STATIC")
	buttonClassPtr, _ := syscall.UTF16PtrFromString("BUTTON")

	mkStatic := func(name string, x, y, w, h int) uintptr {
		p, _ := syscall.UTF16PtrFromString(name)
		c, _, _ := procCreateWindowExW.Call(
			0,
			uintptr(unsafe.Pointer(staticClassPtr)),
			uintptr(unsafe.Pointer(p)),
			winWSChild|winSSLeft|winSSCenterImage,
			uintptr(x), uintptr(y), uintptr(w), uintptr(h),
			hwnd, 0, hInst, 0,
		)
		if c != 0 && st.font != 0 {
			_, _, _ = procSendMessageW.Call(c, winWMSetFont, st.font, 1)
		}
		return c
	}
	mkButton := func(label string, id uintptr) uintptr {
		p, _ := syscall.UTF16PtrFromString(label)
		c, _, _ := procCreateWindowExW.Call(
			0,
			uintptr(unsafe.Pointer(buttonClassPtr)),
			uintptr(unsafe.Pointer(p)),
			winWSChild|winBSOwnerDraw,
			0, 0, 0, 0,
			hwnd, id, hInst, 0,
		)
		return c
	}
	st.dotHwnd = mkStatic("●", scaleDPI(12, dpi), scaleDPI(1, dpi), scaleDPI(12, dpi), scaleDPI(40, dpi))
	st.lblHwnd = mkStatic("", scaleDPI(27, dpi), scaleDPI(1, dpi), scaleDPI(200, dpi), scaleDPI(40, dpi))
	st.endHwnd = mkButton("Завершить", indicatorBtnEndID)
	st.allowHwnd = mkButton("Разрешить", indicatorBtnAllowID)
	st.rejHwnd = mkButton("Отклонить", indicatorBtnRejectID)
	if st.endHwnd != 0 && st.btnFont != 0 {
		_, _, _ = procSendMessageW.Call(st.endHwnd, winWMSetFont, st.btnFont, 1)
	}
	if st.allowHwnd != 0 && st.btnFont != 0 {
		_, _, _ = procSendMessageW.Call(st.allowHwnd, winWMSetFont, st.btnFont, 1)
	}
	if st.rejHwnd != 0 && st.btnFont != 0 {
		_, _, _ = procSendMessageW.Call(st.rejHwnd, winWMSetFont, st.btnFont, 1)
	}

	indicatorStateMu.Lock()
	indicatorWindows[hwnd] = st
	indicatorStateMu.Unlock()

	// Чтение команд от агента
	go func() {
		scanner := bufio.NewScanner(conn)
		scanner.Buffer(make([]byte, 4096), 64*1024)
		for scanner.Scan() {
			var msg indicatorStateMsg
			if json.Unmarshal(scanner.Bytes(), &msg) != nil {
				continue
			}
			switch msg.Type {
			case "state":
				cp := msg
				indicatorStateMu.Lock()
				st.pending = &cp
				indicatorStateMu.Unlock()
				_, _, _ = procPostMessageW.Call(hwnd, winWMAppState, 0, 0)
			case "close":
				_, _, _ = procPostMessageW.Call(hwnd, winWMAppClose, 0, 0)
				return
			}
		}
		_, _, _ = procPostMessageW.Call(hwnd, winWMAppClose, 0, 0)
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
	return 0
}

func spawnIndicatorProcess(sessionID uint32, extraArgs string) (syscall.Handle, error) {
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

	args := fmt.Sprintf(`%s %s`, syscall.EscapeArg(exePath), extraArgs)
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

func launchIndicatorHelper(addr, token string) (func(), error) {
	mySess := currentSessionID()
	activeSess := activeConsoleSessionID()

	if mySess == 0 && activeSess != 0 && activeSess != invalidSessionID {
		extraArgs := fmt.Sprintf("--session-indicator --indicator-ipc %s --indicator-token %s",
			syscall.EscapeArg(addr), syscall.EscapeArg(token))
		proc, err := spawnIndicatorProcess(activeSess, extraArgs)
		if err != nil {
			return nil, fmt.Errorf("не удалось запустить индикатор в Session %d: %w", activeSess, err)
		}
		var once sync.Once
		cleanup := func() {
			once.Do(func() {
				_, _, _ = procTerminateProcess.Call(uintptr(proc), 0)
				_ = syscall.CloseHandle(proc)
			})
		}
		go func() {
			_, _ = syscall.WaitForSingleObject(proc, syscall.INFINITE)
		}()
		return cleanup, nil
	}

	// Запуск в текущей пользовательской сессии (не из Session 0).
	done := make(chan struct{})
	go func() {
		runIndicatorHelper(addr, token)
		close(done)
	}()
	var once sync.Once
	cleanup := func() {
		once.Do(func() {
			// Окно закроется по команде close или при закрытии TCP-соединения.
			select {
			case <-done:
			case <-time.After(2 * time.Second):
			}
		})
	}
	return cleanup, nil
}

// Оставляем заглушку для совместимости со старыми сигнатурами main.go до их удаления.
func runSessionIndicator(_operator string, _canControl bool) int { return 0 }
func runInputLockedBanner(_aboveIndicator bool) int            { return 0 }
func startSessionIndicator(_ context.Context, _ string, _ bool, _ func()) func() { return func() {} }
func startInputLockedBanner(_ context.Context, _ bool) func() { return func() {} }
