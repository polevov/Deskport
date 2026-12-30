//go:build !windows

package main

import (
	"context"
	"errors"
	"log"
	"os/exec"
	"sync"
	"time"
)

func runSessionIndicator(_operator string, _canControl bool) int {
	return 0
}

func runInputLockedBanner(_aboveIndicator bool) int {
	return 0
}

func startSessionIndicator(
	ctx context.Context,
	_operator string,
	canControl bool,
	onDisconnect func(),
) func() {
	sess := discoverLinuxSession()
	if sess.display == "" && sess.waylandDisplay == "" {
		log.Printf("session-indicator: графическая сессия недоступна для показа индикатора")
		return func() {}
	}

	title := "Дескпорт"
	msg := "Удалённый просмотр"
	if canControl {
		msg = "Удалённое управление"
	}

	indCtx, indCancel := context.WithCancel(ctx)
	var cmd *exec.Cmd
	if bin, err := exec.LookPath("zenity"); err == nil {
		cmd = exec.CommandContext(indCtx, bin,
			"--info",
			"--no-wrap",
			"--title="+title,
			"--text="+msg,
			"--ok-label=Завершить",
		)
	} else if bin, err := exec.LookPath("kdialog"); err == nil {
		cmd = exec.CommandContext(indCtx, bin,
			"--title", title,
			"--msgbox", msg,
			"--ok-label", "Завершить",
		)
	} else if bin, err := exec.LookPath("xmessage"); err == nil {
		cmd = exec.CommandContext(indCtx, bin,
			"-buttons", "Завершить:0",
			"-default", "Завершить",
			msg,
		)
	} else {
		log.Printf("session-indicator: не найдена утилита диалога (zenity/kdialog/xmessage)")
		indCancel()
		return func() {}
	}
	sess.applyToCmd(cmd)

	startedAt := time.Now()
	if err := cmd.Start(); err != nil {
		log.Printf("session-indicator: не удалось запустить индикатор: %v", err)
		indCancel()
		return func() {}
	}

	var once sync.Once
	go func() {
		err := cmd.Wait()
		if indCtx.Err() != nil {
			return
		}
		if err != nil {
			var exitErr *exec.ExitError
			if errors.As(err, &exitErr) && exitErr.ExitCode() > 1 && time.Since(startedAt) < 2*time.Second {
				log.Printf("session-indicator: утилита индикатора завершилась с ошибкой (code=%d): %v", exitErr.ExitCode(), err)
				return
			}
		}
		onDisconnect()
	}()

	return func() {
		once.Do(func() {
			indCancel()
		})
	}
}

func startInputLockedBanner(ctx context.Context, aboveIndicator bool) func() {
	sess := discoverLinuxSession()
	if sess.display == "" && sess.waylandDisplay == "" {
		return func() {}
	}

	title := "Дескпорт"
	msg := "Ввод заблокирован"
	geometry := "-12-12"
	if aboveIndicator {
		geometry = "-12-62"
	}

	indCtx, indCancel := context.WithCancel(ctx)
	var cmd *exec.Cmd
	if bin, err := exec.LookPath("zenity"); err == nil {
		cmd = exec.CommandContext(indCtx, bin,
			"--info",
			"--no-wrap",
			"--title="+title,
			"--text="+msg,
		)
	} else if bin, err := exec.LookPath("kdialog"); err == nil {
		cmd = exec.CommandContext(indCtx, bin,
			"--title", title,
			"--msgbox", msg,
		)
	} else if bin, err := exec.LookPath("xmessage"); err == nil {
		cmd = exec.CommandContext(indCtx, bin,
			"-buttons", "",
			"-bg", "#0f172a",
			"-fg", "#ffffff",
			"-bd", "#2a3b4b",
			"-bw", "1",
			"-title", title,
			"-geometry", geometry,
			msg,
		)
	} else {
		indCancel()
		return func() {}
	}
	sess.applyToCmd(cmd)

	if err := cmd.Start(); err != nil {
		log.Printf("input-lock-banner: не удалось запустить уведомление: %v", err)
		indCancel()
		return func() {}
	}

	var once sync.Once
	go func() {
		_ = cmd.Wait()
	}()

	return func() {
		once.Do(func() {
			indCancel()
		})
	}
}
