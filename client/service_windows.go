//go:build windows

package main

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"sync"
	"syscall"
	"time"
	"unsafe"
)

const (
	serviceWin32OwnProcess              = 0x00000010
	serviceStopped                      = 0x00000001
	serviceStartPending                 = 0x00000002
	serviceStopPending                  = 0x00000003
	serviceRunning                      = 0x00000004
	serviceAcceptStop                   = 0x00000001
	serviceAcceptShutdown               = 0x00000004
	serviceControlStop                  = 0x00000001
	serviceControlInterrogate           = 0x00000004
	serviceControlShutdown              = 0x00000005
	serviceAutoStart                    = 0x00000002
	serviceErrorNormal                  = 0x00000001
	serviceConfigDescription            = 1
	serviceConfigFailureActions         = 2
	scActionRestart                     = 1
	scManagerAllAccess                  = 0x000F003F
	serviceAllAccess                    = 0x000F01FF
	errorServiceAlreadyRunning          = 1056
	errorServiceDoesNotExist            = 1060
	errorServiceNotActive               = 1062
	errorFailedServiceControllerConnect = 1063

	defaultServiceName        = "DeskportAgent"
	defaultServiceDisplayName = "Deskport Remote Access Agent"
	defaultServiceDescription = "Агент удалённого доступа Дескпорт (ОАО «Уралтрубпром», VNC/RFB TLS 1.3)"
	defaultFirewallRuleName   = "Deskport VNC Agent"
	defaultFirewallPortRule   = "Deskport VNC Agent (TCP)"
	defaultFirewallAppRule    = "Deskport VNC Agent (App)"
	lanRemoteIPs              = "10.0.0.0/8,172.16.0.0/12,192.168.0.0/16,127.0.0.1"
)

type winServiceTableEntry struct {
	serviceName *uint16
	serviceProc uintptr
}

type winServiceStatus struct {
	serviceType             uint32
	currentState            uint32
	controlsAccepted        uint32
	win32ExitCode           uint32
	serviceSpecificExitCode uint32
	checkPoint              uint32
	waitHint                uint32
}

type winServiceDescriptionW struct {
	description *uint16
}

type winSCAction struct {
	actionType uint32
	delay      uint32
}

type winServiceFailureActionsW struct {
	resetPeriod uint32
	rebootMsg   *uint16
	command     *uint16
	cActions    uint32
	actions     *winSCAction
}

var (
	modAdvapi32                     = syscall.NewLazyDLL("advapi32.dll")
	procStartServiceCtrlDispatcherW = modAdvapi32.NewProc("StartServiceCtrlDispatcherW")
	procRegisterServiceCtrlHandlerW = modAdvapi32.NewProc("RegisterServiceCtrlHandlerExW")
	procSetServiceStatus            = modAdvapi32.NewProc("SetServiceStatus")
	procOpenSCManagerW              = modAdvapi32.NewProc("OpenSCManagerW")
	procOpenServiceW                = modAdvapi32.NewProc("OpenServiceW")
	procCreateServiceW              = modAdvapi32.NewProc("CreateServiceW")
	procDeleteService               = modAdvapi32.NewProc("DeleteService")
	procStartServiceW               = modAdvapi32.NewProc("StartServiceW")
	procControlService              = modAdvapi32.NewProc("ControlService")
	procQueryServiceStatus          = modAdvapi32.NewProc("QueryServiceStatus")
	procChangeServiceConfig2W       = modAdvapi32.NewProc("ChangeServiceConfig2W")
	procCloseServiceHandle          = modAdvapi32.NewProc("CloseServiceHandle")

	winSvcMu         sync.Mutex
	winSvcNamePtr    *uint16
	winSvcHandle     uintptr
	winSvcCancel     context.CancelFunc
	winSvcWork       func(ctx context.Context) error
	winSvcErr        error
	winSvcCheckpoint uint32
	winSvcMainCB     uintptr
	winSvcHandlerCB  uintptr
)

func setWinServiceStatus(state, controls, exitCode, waitHint uint32) {
	winSvcMu.Lock()
	defer winSvcMu.Unlock()
	if winSvcHandle == 0 {
		return
	}
	if state == serviceStartPending || state == serviceStopPending {
		winSvcCheckpoint++
	} else {
		winSvcCheckpoint = 0
	}
	status := winServiceStatus{
		serviceType:      serviceWin32OwnProcess,
		currentState:     state,
		controlsAccepted: controls,
		win32ExitCode:    exitCode,
		checkPoint:       winSvcCheckpoint,
		waitHint:         waitHint,
	}
	_, _, _ = procSetServiceStatus.Call(winSvcHandle, uintptr(unsafe.Pointer(&status)))
}

func winServiceCtrlHandler(control, _eventType, _eventData, _context uintptr) uintptr {
	switch uint32(control) {
	case serviceControlStop, serviceControlShutdown:
		setWinServiceStatus(serviceStopPending, 0, 0, 15000)
		winSvcMu.Lock()
		cancel := winSvcCancel
		winSvcMu.Unlock()
		if cancel != nil {
			cancel()
		}
	case serviceControlInterrogate:
		// Текущее состояние уже зарегистрировано в SCM.
	}
	return 0
}

func winServiceMain(_argc, _argv uintptr) uintptr {
	winSvcMu.Lock()
	namePtr := winSvcNamePtr
	work := winSvcWork
	winSvcMu.Unlock()

	handle, _, _ := procRegisterServiceCtrlHandlerW.Call(
		uintptr(unsafe.Pointer(namePtr)),
		winSvcHandlerCB,
		0,
	)
	if handle == 0 {
		winSvcMu.Lock()
		winSvcErr = errors.New("не удалось зарегистрировать обработчик службы Windows (RegisterServiceCtrlHandlerExW)")
		winSvcMu.Unlock()
		return 0
	}

	winSvcMu.Lock()
	winSvcHandle = handle
	winSvcMu.Unlock()

	setWinServiceStatus(serviceStartPending, 0, 0, 15000)

	ctx, cancel := context.WithCancel(context.Background())
	winSvcMu.Lock()
	winSvcCancel = cancel
	winSvcMu.Unlock()

	setWinServiceStatus(serviceRunning, serviceAcceptStop|serviceAcceptShutdown, 0, 0)

	var err error
	if work != nil {
		err = work(ctx)
	}
	cancel()

	winSvcMu.Lock()
	winSvcErr = err
	winSvcMu.Unlock()

	exitCode := uint32(0)
	if err != nil {
		exitCode = 1
	}
	setWinServiceStatus(serviceStopped, 0, exitCode, 0)
	return 0
}

// runAsSystemService подключается к Windows Service Control Manager (SCM).
// Если бинарник запущен не как служба (код 1063), возвращает (false, nil).
func runAsSystemService(serviceName string, work func(ctx context.Context) error) (bool, error) {
	namePtr, err := syscall.UTF16PtrFromString(serviceName)
	if err != nil {
		return false, err
	}

	winSvcMu.Lock()
	winSvcNamePtr = namePtr
	winSvcWork = work
	winSvcErr = nil
	winSvcHandle = 0
	winSvcCheckpoint = 0
	if winSvcMainCB == 0 {
		winSvcMainCB = syscall.NewCallback(winServiceMain)
	}
	if winSvcHandlerCB == 0 {
		winSvcHandlerCB = syscall.NewCallback(winServiceCtrlHandler)
	}
	mainCB := winSvcMainCB
	winSvcMu.Unlock()

	table := [2]winServiceTableEntry{
		{serviceName: namePtr, serviceProc: mainCB},
		{},
	}

	r1, _, callErr := procStartServiceCtrlDispatcherW.Call(uintptr(unsafe.Pointer(&table[0])))
	if r1 == 0 {
		if errors.Is(callErr, syscall.Errno(errorFailedServiceControllerConnect)) {
			return false, nil
		}
		return false, callErr
	}

	winSvcMu.Lock()
	resultErr := winSvcErr
	winSvcMu.Unlock()
	return true, resultErr
}

func openServiceLogFile(dataDir string) (*os.File, error) {
	if err := os.MkdirAll(dataDir, 0o750); err != nil {
		return nil, err
	}
	return os.OpenFile(filepath.Join(dataDir, "agent.log"), os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o640)
}

func stopAndWaitService(hSvc uintptr, timeout time.Duration) {
	var status winServiceStatus
	_, _, _ = procControlService.Call(hSvc, serviceControlStop, uintptr(unsafe.Pointer(&status)))
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		r1, _, _ := procQueryServiceStatus.Call(hSvc, uintptr(unsafe.Pointer(&status)))
		if r1 == 0 || status.currentState == serviceStopped {
			return
		}
		time.Sleep(250 * time.Millisecond)
	}
}

func waitServiceRunning(hSvc uintptr, timeout time.Duration) error {
	var status winServiceStatus
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		r1, _, err := procQueryServiceStatus.Call(hSvc, uintptr(unsafe.Pointer(&status)))
		if r1 == 0 {
			return fmt.Errorf("не удалось проверить статус службы: %w", err)
		}
		if status.currentState == serviceRunning {
			return nil
		}
		if status.currentState == serviceStopped {
			return fmt.Errorf("служба остановилась при запуске (exit code=%d)", status.win32ExitCode)
		}
		time.Sleep(250 * time.Millisecond)
	}
	return errors.New("таймаут ожидания запуска службы Windows")
}

func removeLegacyScheduledTask() {
	_ = exec.Command("schtasks.exe", "/Delete", "/TN", defaultServiceName, "/F").Run()
}

func updateFirewallRule(vncPort int, exePath string, add bool) error {
	// Удаляем все старые и текущие правила агента перед пересозданием
	for _, ruleName := range []string{defaultFirewallRuleName, defaultFirewallPortRule, defaultFirewallAppRule} {
		_ = exec.Command("netsh.exe", "advfirewall", "firewall", "delete", "rule", "name="+ruleName).Run()
	}
	if !add {
		return nil
	}

	portArg := "localport=" + strconv.Itoa(vncPort)
	portCmd := exec.Command(
		"netsh.exe", "advfirewall", "firewall", "add", "rule",
		"name="+defaultFirewallPortRule,
		"dir=in",
		"action=allow",
		"protocol=TCP",
		portArg,
		"profile=any",
		"remoteip="+lanRemoteIPs,
		"enable=yes",
		"description=Deskport VNC/RFB incoming port (LAN only)",
	)
	if out, err := portCmd.CombinedOutput(); err != nil {
		return fmt.Errorf("порт TCP %d: %v (%s)", vncPort, err, string(out))
	}

	if exePath != "" {
		appCmd := exec.Command(
			"netsh.exe", "advfirewall", "firewall", "add", "rule",
			"name="+defaultFirewallAppRule,
			"dir=in",
			"action=allow",
			"protocol=TCP",
			"program="+exePath,
			"profile=any",
			"remoteip="+lanRemoteIPs,
			"enable=yes",
			"description=Deskport VNC Agent executable (LAN only)",
		)
		if out, err := appCmd.CombinedOutput(); err != nil {
			return fmt.Errorf("приложение %s: %v (%s)", exePath, err, string(out))
		}
	}

	return nil
}

// installSystemService полностью регистрирует и запускает службу Windows без PowerShell.
func installSystemService(configPath string, cfg AgentConfig) (string, error) {
	exePath, err := os.Executable()
	if err != nil {
		return "", fmt.Errorf("не удалось определить путь к исполняемому файлу: %w", err)
	}
	exePath, _ = filepath.Abs(exePath)
	configPath, _ = filepath.Abs(configPath)

	removeLegacyScheduledTask()

	hSCM, _, callErr := procOpenSCManagerW.Call(0, 0, scManagerAllAccess)
	if hSCM == 0 {
		return "", fmt.Errorf("не удалось открыть диспетчер служб Windows (запустите от администратора): %w", callErr)
	}
	defer procCloseServiceHandle.Call(hSCM)

	namePtr, err := syscall.UTF16PtrFromString(defaultServiceName)
	if err != nil {
		return "", err
	}
	displayPtr, err := syscall.UTF16PtrFromString(defaultServiceDisplayName)
	if err != nil {
		return "", err
	}
	descPtr, err := syscall.UTF16PtrFromString(defaultServiceDescription)
	if err != nil {
		return "", err
	}

	// Останавливаем и удаляем предыдущую регистрацию службы (если была)
	if hOld, _, _ := procOpenServiceW.Call(hSCM, uintptr(unsafe.Pointer(namePtr)), serviceAllAccess); hOld != 0 {
		stopAndWaitService(hOld, 15*time.Second)
		_, _, _ = procDeleteService.Call(hOld)
		_, _, _ = procCloseServiceHandle.Call(hOld)
		time.Sleep(500 * time.Millisecond)
	}

	binPath := fmt.Sprintf(`"%s" --config "%s" --service`, exePath, configPath)
	binPathPtr, err := syscall.UTF16PtrFromString(binPath)
	if err != nil {
		return "", err
	}

	hSvc, _, createErr := procCreateServiceW.Call(
		hSCM,
		uintptr(unsafe.Pointer(namePtr)),
		uintptr(unsafe.Pointer(displayPtr)),
		serviceAllAccess,
		serviceWin32OwnProcess,
		serviceAutoStart,
		serviceErrorNormal,
		uintptr(unsafe.Pointer(binPathPtr)),
		0, 0, 0, 0, 0,
	)
	if hSvc == 0 {
		return "", fmt.Errorf("ошибка регистрации службы %s: %w", defaultServiceName, createErr)
	}
	defer procCloseServiceHandle.Call(hSvc)

	// Описание службы
	desc := winServiceDescriptionW{description: descPtr}
	_, _, _ = procChangeServiceConfig2W.Call(hSvc, serviceConfigDescription, uintptr(unsafe.Pointer(&desc)))

	// Автоперезапуск при сбое: 10с -> 30с -> 60с
	actions := [3]winSCAction{
		{actionType: scActionRestart, delay: 10000},
		{actionType: scActionRestart, delay: 30000},
		{actionType: scActionRestart, delay: 60000},
	}
	failure := winServiceFailureActionsW{
		resetPeriod: 86400,
		cActions:    uint32(len(actions)),
		actions:     &actions[0],
	}
	_, _, _ = procChangeServiceConfig2W.Call(hSvc, serviceConfigFailureActions, uintptr(unsafe.Pointer(&failure)))

	// Правила брандмауэра Windows для локального VNC-порта и исполняемого файла (только подсети LAN)
	fwStatus := ""
	if fwErr := updateFirewallRule(cfg.VNCPort, exePath, true); fwErr != nil {
		fwStatus = fmt.Sprintf("ПРЕДУПРЕЖДЕНИЕ: не удалось настроить брандмауэр Windows: %v", fwErr)
	} else {
		fwStatus = fmt.Sprintf("Брандмауэр Windows: разрешён входящий TCP %d для LAN (%s).", cfg.VNCPort, lanRemoteIPs)
	}

	// Запуск службы
	r1, _, startErr := procStartServiceW.Call(hSvc, 0, 0)
	if r1 == 0 && !errors.Is(startErr, syscall.Errno(errorServiceAlreadyRunning)) {
		return fwStatus, fmt.Errorf("служба создана, но не удалось её запустить: %w", startErr)
	}

	if err := waitServiceRunning(hSvc, 15*time.Second); err != nil {
		return fwStatus, err
	}
	return fwStatus, nil
}

// uninstallSystemService останавливает и удаляет службу Windows без PowerShell.
func uninstallSystemService() error {
	removeLegacyScheduledTask()
	_ = updateFirewallRule(0, "", false)

	hSCM, _, callErr := procOpenSCManagerW.Call(0, 0, scManagerAllAccess)
	if hSCM == 0 {
		return fmt.Errorf("не удалось открыть диспетчер служб Windows (запустите от администратора): %w", callErr)
	}
	defer procCloseServiceHandle.Call(hSCM)

	namePtr, err := syscall.UTF16PtrFromString(defaultServiceName)
	if err != nil {
		return err
	}

	hSvc, _, openErr := procOpenServiceW.Call(hSCM, uintptr(unsafe.Pointer(namePtr)), serviceAllAccess)
	if hSvc == 0 {
		if errors.Is(openErr, syscall.Errno(errorServiceDoesNotExist)) {
			return nil
		}
		return fmt.Errorf("не удалось открыть службу %s: %w", defaultServiceName, openErr)
	}
	defer procCloseServiceHandle.Call(hSvc)

	stopAndWaitService(hSvc, 15*time.Second)
	r1, _, delErr := procDeleteService.Call(hSvc)
	if r1 == 0 && !errors.Is(delErr, syscall.Errno(errorServiceDoesNotExist)) && !errors.Is(delErr, syscall.Errno(errorServiceNotActive)) {
		return fmt.Errorf("не удалось удалить службу %s: %w", defaultServiceName, delErr)
	}
	return nil
}
