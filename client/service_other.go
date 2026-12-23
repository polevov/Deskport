//go:build !windows

package main

import (
	"context"
	"errors"
	"os"
)

// runAsSystemService на Linux управляется через systemd unit (deskport-agent.service).
func runAsSystemService(_serviceName string, _work func(ctx context.Context) error) (bool, error) {
	return false, nil
}

func openServiceLogFile(_dataDir string) (*os.File, error) {
	return nil, nil
}

func installSystemService(_configPath string, _cfg AgentConfig) (string, error) {
	return "", errors.New("установка службы флагом --install-service поддерживается на Windows; на Linux используйте пакет .deb/.rpm (systemd)")
}

func uninstallSystemService() error {
	return errors.New("удаление службы флагом --uninstall-service поддерживается на Windows; на Linux используйте dpkg/rpm")
}
