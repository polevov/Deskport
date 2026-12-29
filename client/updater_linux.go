//go:build !windows

package main

import (
	"bufio"
	"fmt"
	"os"
	"os/exec"
	"strings"
	"syscall"
	"time"
)

func detectAgentPlatform() string {
	f, err := os.Open("/etc/os-release")
	if err != nil {
		return ""
	}
	defer f.Close()

	var id, idLike string
	scanner := bufio.NewScanner(f)
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if strings.HasPrefix(line, "ID=") {
			id = strings.ToLower(strings.Trim(strings.TrimPrefix(line, "ID="), `"'`))
		} else if strings.HasPrefix(line, "ID_LIKE=") {
			idLike = strings.ToLower(strings.Trim(strings.TrimPrefix(line, "ID_LIKE="), `"'`))
		}
	}

	combined := id + " " + idLike
	switch {
	case strings.Contains(combined, "opensuse") || strings.Contains(combined, "suse") || strings.Contains(combined, "sles"):
		return "opensuse"
	case strings.Contains(combined, "ubuntu") || strings.Contains(combined, "debian") || strings.Contains(combined, "astra"):
		return "ubuntu"
	default:
		return ""
	}
}

func applyDownloadedAgentUpdate(pkgPath string) error {
	lower := strings.ToLower(pkgPath)
	var toolArgs []string
	switch {
	case strings.HasSuffix(lower, ".deb"):
		toolArgs = []string{"env", "DEBIAN_FRONTEND=noninteractive", "dpkg", "-i", pkgPath}
	case strings.HasSuffix(lower, ".rpm"):
		toolArgs = []string{"rpm", "-Uvh", "--replacepkgs", pkgPath}
	default:
		return fmt.Errorf("неподдерживаемый формат пакета: %s", pkgPath)
	}

	// Prefer systemd-run so the upgrade runs outside deskport-agent.service's cgroup and survives service restart.
	if _, err := os.Stat("/run/systemd/system"); err == nil {
		if systemdRun, lookErr := exec.LookPath("systemd-run"); lookErr == nil {
			unit := fmt.Sprintf("deskport-agent-update-%d", time.Now().Unix())
			args := append([]string{"--no-block", "--unit=" + unit}, toolArgs...)
			cmd := exec.Command(systemdRun, args...)
			if startErr := cmd.Start(); startErr == nil {
				go func() { _ = cmd.Wait() }()
				return nil
			}
		}
	}

	cmd := exec.Command(toolArgs[0], toolArgs[1:]...)
	cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
	if err := cmd.Start(); err != nil {
		return err
	}
	return nil
}
