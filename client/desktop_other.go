//go:build !windows

package main

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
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
func (p *placeholderDesktop) SetClipboardFiles(paths []string) error {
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
	if os.Getenv("WAYLAND_DISPLAY") != "" {
		if bin, err := exec.LookPath("wl-copy"); err == nil {
			cmd := exec.Command(bin, "--type", "text/uri-list")
			cmd.Stdin = strings.NewReader(uriList)
			return cmd.Run()
		}
	}
	if os.Getenv("DISPLAY") != "" {
		if bin, err := exec.LookPath("xclip"); err == nil {
			cmd := exec.Command(bin, "-selection", "clipboard", "-t", "text/uri-list")
			cmd.Stdin = strings.NewReader(uriList)
			cmd.Stdout = nil
			cmd.Stderr = nil
			return cmd.Run()
		}
	}
	return errors.New("не найдена утилита буфера обмена (xclip или wl-copy)")
}

func (p *placeholderDesktop) GetClipboardFiles() ([]string, error) {
	var (
		out bytes.Buffer
		cmd *exec.Cmd
	)
	if os.Getenv("WAYLAND_DISPLAY") != "" {
		if bin, err := exec.LookPath("wl-paste"); err == nil {
			cmd = exec.Command(bin, "--no-newline", "--type", "text/uri-list")
		}
	}
	if cmd == nil && os.Getenv("DISPLAY") != "" {
		if bin, err := exec.LookPath("xclip"); err == nil {
			cmd = exec.Command(bin, "-selection", "clipboard", "-o", "-t", "text/uri-list")
		}
	}
	if cmd == nil {
		return nil, nil
	}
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
func (p *placeholderDesktop) LockScreen() error {
	if bin, err := exec.LookPath("loginctl"); err == nil {
		if err := exec.Command(bin, "lock-session").Run(); err == nil {
			return nil
		}
	}
	if bin, err := exec.LookPath("xdg-screensaver"); err == nil {
		return exec.Command(bin, "lock").Run()
	}
	return errors.New("не найдена команда блокировки экрана (loginctl/xdg-screensaver)")
}

func (p *placeholderDesktop) SetLocalInputBlocked(_blocked bool) error {
	return errors.New("блокировка локального ввода поддерживается только на Windows")
}

func (p *placeholderDesktop) RebootSystem() error {
	if bin, err := exec.LookPath("systemctl"); err == nil {
		return exec.Command(bin, "reboot").Start()
	}
	if bin, err := exec.LookPath("shutdown"); err == nil {
		return exec.Command(bin, "-r", "now").Start()
	}
	return errors.New("не найдена команда перезагрузки (systemctl/shutdown)")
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
