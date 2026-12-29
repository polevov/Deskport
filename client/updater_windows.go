//go:build windows

package main

import (
	"fmt"
	"os/exec"
	"strings"
	"syscall"
)

const (
	winDetachedProcess = 0x00000008
	winCreateNoWindow  = 0x08000000
)

func detectAgentPlatform() string {
	return "windows"
}

func applyDownloadedAgentUpdate(pkgPath string) error {
	if !strings.HasSuffix(strings.ToLower(pkgPath), "-setup.exe") {
		return fmt.Errorf("ожидался установщик *-setup.exe")
	}
	// NSIS installer stops DeskportAgent, replaces deskport-agent.exe, preserves agent.json and TLS cert, and restarts the service.
	cmd := exec.Command(pkgPath, "/S")
	cmd.SysProcAttr = &syscall.SysProcAttr{
		CreationFlags: winDetachedProcess | winCreateNoWindow,
	}
	if err := cmd.Start(); err != nil {
		return err
	}
	return nil
}
