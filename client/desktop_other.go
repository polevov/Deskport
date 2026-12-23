//go:build !windows

package main

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"time"
)

type desktopBackend interface {
	Size() (int, int)
	CaptureBGRA(dst []byte) ([]byte, int, int, error)
	PointerEvent(x, y int, mask byte)
	KeyEvent(down bool, keysym uint32)
	ListMonitors() ([]dpMonitorInfo, int)
	SelectMonitor(index int) (int, int, error)
	Close()
}

type placeholderDesktop struct {
	w int
	h int
}

func (p *placeholderDesktop) Size() (int, int) {
	return p.w, p.h
}

func (p *placeholderDesktop) CaptureBGRA(dst []byte) ([]byte, int, int, error) {
	total := p.w * p.h * 4
	if cap(dst) < total {
		dst = make([]byte, total)
	} else {
		dst = dst[:total]
	}
	// Корпоративный фон #0c1f38 в формате BGRA
	for i := 0; i < total; i += 4 {
		dst[i+0] = 0x38 // B
		dst[i+1] = 0x1f // G
		dst[i+2] = 0x0c // R
		dst[i+3] = 0xff // A
	}
	return dst, p.w, p.h, nil
}

func (p *placeholderDesktop) PointerEvent(_x, _y int, _mask byte) {}
func (p *placeholderDesktop) KeyEvent(_down bool, _keysym uint32)  {}
func (p *placeholderDesktop) ListMonitors() ([]dpMonitorInfo, int) {
	return []dpMonitorInfo{
		{Index: 0, Label: "Монитор 1", X: 0, Y: 0, Width: p.w, Height: p.h, Primary: true},
	}, 0
}
func (p *placeholderDesktop) SelectMonitor(_index int) (int, int, error) {
	return p.w, p.h, nil
}
func (p *placeholderDesktop) Close() {}

func openDesktopBackend(_ctx context.Context) (desktopBackend, error) {
	return &placeholderDesktop{w: 1280, h: 720}, nil
}

func runDesktopHelper(_addr, _token string) error {
	return errors.New("флаг --desktop-helper поддерживается только на Windows")
}

func requestUserApproval(ctx context.Context, operator string, canControl bool, timeout time.Duration) (bool, string) {
	if os.Getenv("DISPLAY") == "" && os.Getenv("WAYLAND_DISPLAY") == "" {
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

	if err := cmd.Run(); err != nil {
		if errors.Is(waitCtx.Err(), context.DeadlineExceeded) {
			return false, fmt.Sprintf("истекло время ожидания ответа (%d сек.)", timeoutSec)
		}
		return false, "пользователь отклонил подключение"
	}
	return true, "разрешено пользователем"
}
