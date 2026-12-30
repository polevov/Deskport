package main

import (
	"bufio"
	"bytes"
	"compress/zlib"
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"encoding/pem"
	"errors"
	"flag"
	"fmt"
	"image"
	"image/jpeg"
	"io"
	"log"
	"math/big"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/signal"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"sync"
	"syscall"
	"time"
	"unicode/utf16"
)

// Значения, задаваемые при сборке через -ldflags в Docker.
var (
	Version                   = "2.0.0.1"
	BuildDate                 = "dev"
	DefaultServerURL          = "https://deskport.corp.local"
	DefaultVNCPort            = "5950"
	DefaultGroupCode          = ""
	DefaultTags               = "workstation"
	DefaultHeartbeatInterval  = "60"
	DefaultCACertPath         = ""
	DefaultInsecureSkipVerify = "false"
	DefaultSilentMode         = "true"
	DefaultAdminPasswordHash  = ""
)

const rfbVersion = "RFB 003.008\n"

type AgentConfig struct {
	ServerURL                 string `json:"serverUrl"`
	GroupCode                 string `json:"groupCode"`
	VNCPort                   int    `json:"vncPort"`
	SilentMode                bool   `json:"silentMode"`
	IncomingOnly              bool   `json:"incomingOnly"`
	TLSEnabled                bool   `json:"tlsEnabled"`
	AdminSettingsPasswordHash string `json:"adminSettingsPasswordHash,omitempty"`
	Tags                      string `json:"tags"`
	HeartbeatIntervalS        int    `json:"heartbeatIntervalSeconds"`
	CACertPath                string `json:"caCertPath,omitempty"`
	InsecureSkipVerify        bool   `json:"insecureSkipVerify,omitempty"`
}

type HeartbeatPayload struct {
	DeviceID        string `json:"deviceId"`
	Hostname        string `json:"hostname"`
	OS              string `json:"os"`
	IPAddress       string `json:"ipAddress"`
	ClientVersion   string `json:"clientVersion"`
	GroupCode       string `json:"groupCode,omitempty"`
	Tags            string `json:"tags,omitempty"`
	VNCPort         int    `json:"vncPort"`
	CertFingerprint string `json:"certFingerprint,omitempty"`
	HardwareUUID    string `json:"hardwareUuid,omitempty"`
	MACAddresses    string `json:"macAddresses,omitempty"`
	Platform        string `json:"platform,omitempty"`
	Arch            string `json:"arch,omitempty"`
	UpdateStatus    string `json:"updateStatus,omitempty"`
	UpdateError     string `json:"updateError,omitempty"`
	ActiveSessions  *int   `json:"activeSessions,omitempty"`
}

type HeartbeatResponse struct {
	OK         bool             `json:"ok"`
	Action     string           `json:"action"`
	DeviceID   string           `json:"deviceId"`
	GroupCode  string           `json:"groupCode,omitempty"`
	Status     string           `json:"status"`
	ServerTime string           `json:"serverTime"`
	Error      string           `json:"error,omitempty"`
	Update     *AgentUpdateInfo `json:"update,omitempty"`
}

type ServerPingResponse struct {
	OK         bool   `json:"ok"`
	Service    string `json:"service"`
	ServerTime string `json:"serverTime"`
}

type TicketVerifyRequest struct {
	Ticket string `json:"ticket"`
}

type TicketVerifyResponse struct {
	OK                  bool   `json:"ok"`
	Valid               bool   `json:"valid"`
	SessionID           string `json:"sessionId"`
	OperatorUsername    string `json:"operatorUsername"`
	OperatorDisplayName string `json:"operatorDisplayName"`
	Capabilities        struct {
		CanControl      bool `json:"canControl"`
		CanClipboard    bool `json:"canClipboard"`
		CanFileTransfer bool `json:"canFileTransfer"`
		CanRestart      bool `json:"canRestart"`
		RequireApproval bool `json:"requireApproval"`
	} `json:"capabilities"`
	Error string `json:"error,omitempty"`
}

func defaultDataDir() string {
	if runtime.GOOS == "windows" {
		programData := os.Getenv("ProgramData")
		if programData == "" {
			programData = `C:\ProgramData`
		}
		return filepath.Join(programData, "Deskport")
	}
	if os.Geteuid() == 0 {
		return "/var/lib/deskport"
	}
	home, err := os.UserHomeDir()
	if err != nil || home == "" {
		return filepath.Join(os.TempDir(), "deskport")
	}
	return filepath.Join(home, ".config", "deskport")
}

func defaultConfigPath() string {
	if runtime.GOOS == "windows" {
		return filepath.Join(defaultDataDir(), "agent.json")
	}
	return "/etc/deskport/agent.json"
}

func parseBuildBool(raw string, fallback bool) bool {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "1", "true", "yes", "on":
		return true
	case "0", "false", "no", "off":
		return false
	default:
		return fallback
	}
}

func parseBuildInt(raw string, minVal, maxVal, fallback int) int {
	var v int
	if _, err := fmt.Sscanf(strings.TrimSpace(raw), "%d", &v); err != nil {
		return fallback
	}
	if v < minVal || (maxVal > 0 && v > maxVal) {
		return fallback
	}
	return v
}

func defaultVNCPortInt() int {
	return parseBuildInt(DefaultVNCPort, 1, 65535, 5950)
}

func archLabel() string {
	switch runtime.GOARCH {
	case "amd64":
		return "x64"
	case "386":
		return "x32"
	default:
		return runtime.GOARCH
	}
}

func detectOSName() string {
	if runtime.GOOS == "windows" {
		return fmt.Sprintf("Windows (%s)", archLabel())
	}
	if runtime.GOOS == "linux" {
		if pretty := readLinuxPrettyName(); pretty != "" {
			return fmt.Sprintf("%s (%s)", pretty, archLabel())
		}
		return fmt.Sprintf("Linux (%s)", archLabel())
	}
	return fmt.Sprintf("%s (%s)", runtime.GOOS, archLabel())
}

func readLinuxPrettyName() string {
	f, err := os.Open("/etc/os-release")
	if err != nil {
		return ""
	}
	defer f.Close()

	scanner := bufio.NewScanner(f)
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if strings.HasPrefix(line, "PRETTY_NAME=") {
			return strings.Trim(strings.TrimPrefix(line, "PRETTY_NAME="), `"'`)
		}
	}
	return ""
}

func detectLocalIPv4(serverURL string) string {
	// 1. Предпочитаем исходящий IP интерфейса, через который реально доступен сервер Дескпорт.
	if serverURL != "" {
		if parsed, err := url.Parse(serverURL); err == nil && parsed.Hostname() != "" {
			port := parsed.Port()
			if port == "" {
				if parsed.Scheme == "https" {
					port = "443"
				} else {
					port = "80"
				}
			}
			conn, err := net.DialTimeout("udp", net.JoinHostPort(parsed.Hostname(), port), 2*time.Second)
			if err == nil {
				defer conn.Close()
				if udpAddr, ok := conn.LocalAddr().(*net.UDPAddr); ok {
					if ipv4 := udpAddr.IP.To4(); ipv4 != nil && !ipv4.IsLoopback() {
						return ipv4.String()
					}
				}
			}
		}
	}

	// 2. Резервный обход интерфейсов (пропускаем loopback, link-local 169.254.* и виртуальные .1 если есть обычные адреса).
	ifaces, err := net.Interfaces()
	if err != nil {
		return "127.0.0.1"
	}
	fallback := ""
	for _, iface := range ifaces {
		if iface.Flags&net.FlagUp == 0 || iface.Flags&net.FlagLoopback != 0 {
			continue
		}
		lowerName := strings.ToLower(iface.Name)
		isVirtual := strings.Contains(lowerName, "vmnet") ||
			strings.Contains(lowerName, "vbox") ||
			strings.Contains(lowerName, "docker") ||
			strings.Contains(lowerName, "vethernet") ||
			strings.Contains(lowerName, "wsl")
		addrs, err := iface.Addrs()
		if err != nil {
			continue
		}
		for _, addr := range addrs {
			var ip net.IP
			switch v := addr.(type) {
			case *net.IPNet:
				ip = v.IP
			case *net.IPAddr:
				ip = v.IP
			}
			if ip == nil || ip.IsLoopback() || ip.IsLinkLocalUnicast() {
				continue
			}
			if ipv4 := ip.To4(); ipv4 != nil {
				if !isVirtual && ipv4[3] != 1 {
					return ipv4.String()
				}
				if fallback == "" {
					fallback = ipv4.String()
				}
			}
		}
	}
	if fallback != "" {
		return fallback
	}
	return "127.0.0.1"
}

func generateDeviceID() (string, error) {
	parts := make([]string, 3)
	for i := 0; i < 3; i++ {
		minVal := int64(0)
		maxVal := int64(1000)
		if i == 0 {
			minVal = 100
			maxVal = 900
		}
		n, err := rand.Int(rand.Reader, big.NewInt(maxVal))
		if err != nil {
			return "", err
		}
		parts[i] = fmt.Sprintf("%03d", n.Int64()+minVal)
	}
	return strings.Join(parts, " "), nil
}

func loadOrCreateDeviceID(idPath string) (string, error) {
	if raw, err := os.ReadFile(idPath); err == nil {
		if id := strings.TrimSpace(string(raw)); len(id) >= 9 {
			return id, nil
		}
	}
	id, err := generateDeviceID()
	if err != nil {
		return "", err
	}
	if err := os.MkdirAll(filepath.Dir(idPath), 0o750); err == nil {
		_ = os.WriteFile(idPath, []byte(id+"\n"), 0o600)
	}
	return id, nil
}

func loadConfig(path string) (AgentConfig, error) {
	cfg := AgentConfig{
		ServerURL:                 strings.TrimSpace(DefaultServerURL),
		GroupCode:                 strings.TrimSpace(DefaultGroupCode),
		VNCPort:                   defaultVNCPortInt(),
		SilentMode:                parseBuildBool(DefaultSilentMode, true),
		IncomingOnly:              true,
		TLSEnabled:                true,
		AdminSettingsPasswordHash: strings.TrimSpace(DefaultAdminPasswordHash),
		Tags:                      strings.TrimSpace(DefaultTags),
		HeartbeatIntervalS:        parseBuildInt(DefaultHeartbeatInterval, 10, 86400, 60),
		CACertPath:                strings.TrimSpace(DefaultCACertPath),
		InsecureSkipVerify:        parseBuildBool(DefaultInsecureSkipVerify, false),
	}
	data, err := os.ReadFile(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return cfg, nil
		}
		return cfg, err
	}
	if err := json.Unmarshal(data, &cfg); err != nil {
		return cfg, fmt.Errorf("ошибка разбора %s: %w", path, err)
	}
	if cfg.VNCPort < 1 || cfg.VNCPort > 65535 {
		cfg.VNCPort = 5950
	}
	if cfg.HeartbeatIntervalS < 10 {
		cfg.HeartbeatIntervalS = 60
	}
	return cfg, nil
}

func writeConfig(path string, cfg AgentConfig) error {
	if err := os.MkdirAll(filepath.Dir(path), 0o750); err != nil {
		return err
	}
	encoded, err := json.MarshalIndent(cfg, "", "  ")
	if err != nil {
		return err
	}
	return os.WriteFile(path, append(encoded, '\n'), 0o600)
}

func writeUTF16File(path, text string) error {
	if err := os.MkdirAll(filepath.Dir(path), 0o750); err != nil {
		return err
	}
	f, err := os.Create(path)
	if err != nil {
		return err
	}
	defer f.Close()
	if _, err := f.Write([]byte{0xFF, 0xFE}); err != nil {
		return err
	}
	normalized := strings.ReplaceAll(strings.ReplaceAll(text, "\r\n", "\n"), "\n", "\r\n")
	units := utf16.Encode([]rune(normalized))
	buf := make([]byte, len(units)*2)
	for i, u := range units {
		binary.LittleEndian.PutUint16(buf[i*2:], u)
	}
	_, err = f.Write(buf)
	return err
}

func emitResult(outFile, text string, isErr bool) {
	if outFile != "" {
		_ = writeUTF16File(outFile, text)
	}
	if isErr {
		fmt.Fprintln(os.Stderr, text)
	} else {
		fmt.Println(text)
	}
}

func hashAdminPassword(password string) string {
	sum := sha256.Sum256([]byte("deskport-agent-settings-v1:" + password))
	return hex.EncodeToString(sum[:])
}

func verifyAdminPassword(cfg AgentConfig, candidate string) bool {
	if cfg.AdminSettingsPasswordHash == "" {
		return false
	}
	got := hashAdminPassword(candidate)
	return subtle.ConstantTimeCompare([]byte(got), []byte(cfg.AdminSettingsPasswordHash)) == 1
}

// loadOrCreateTLSCert загружает или создаёт самоподписанный ECDSA P-256 сертификат для VNC TLS 1.3.
func loadOrCreateTLSCert(dir string) (tls.Certificate, string, error) {
	certPath := filepath.Join(dir, "agent-tls.crt")
	keyPath := filepath.Join(dir, "agent-tls.key")

	if cert, err := tls.LoadX509KeyPair(certPath, keyPath); err == nil {
		leaf, err := x509.ParseCertificate(cert.Certificate[0])
		if err == nil {
			fp := sha256.Sum256(leaf.Raw)
			return cert, "SHA256:" + strings.ToUpper(hex.EncodeToString(fp[:])), nil
		}
	}

	priv, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return tls.Certificate{}, "", err
	}
	serial, err := rand.Int(rand.Reader, new(big.Int).Lsh(big.NewInt(1), 128))
	if err != nil {
		return tls.Certificate{}, "", err
	}
	host, _ := os.Hostname()
	tmpl := &x509.Certificate{
		SerialNumber: serial,
		Subject: pkix.Name{
			Organization: []string{"Deskport LAN Agent"},
			CommonName:   host,
		},
		NotBefore:             time.Now().Add(-5 * time.Minute),
		NotAfter:              time.Now().Add(365 * 24 * time.Hour * 3),
		KeyUsage:              x509.KeyUsageKeyEncipherment | x509.KeyUsageDigitalSignature,
		ExtKeyUsage:           []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
		BasicConstraintsValid: true,
	}
	if ip := net.ParseIP(detectLocalIPv4(DefaultServerURL)); ip != nil {
		tmpl.IPAddresses = append(tmpl.IPAddresses, ip)
	}
	tmpl.IPAddresses = append(tmpl.IPAddresses, net.ParseIP("127.0.0.1"))
	if host != "" {
		tmpl.DNSNames = append(tmpl.DNSNames, host)
	}

	derBytes, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &priv.PublicKey, priv)
	if err != nil {
		return tls.Certificate{}, "", err
	}
	keyDER, err := x509.MarshalECPrivateKey(priv)
	if err != nil {
		return tls.Certificate{}, "", err
	}

	_ = os.MkdirAll(dir, 0o750)
	certPEM := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: derBytes})
	keyPEM := pem.EncodeToMemory(&pem.Block{Type: "EC PRIVATE KEY", Bytes: keyDER})
	_ = os.WriteFile(certPath, certPEM, 0o644)
	_ = os.WriteFile(keyPath, keyPEM, 0o600)

	cert, err := tls.X509KeyPair(certPEM, keyPEM)
	if err != nil {
		return tls.Certificate{}, "", err
	}
	fp := sha256.Sum256(derBytes)
	return cert, "SHA256:" + strings.ToUpper(hex.EncodeToString(fp[:])), nil
}

func buildHTTPClient(cfg AgentConfig) (*http.Client, error) {
	tlsCfg := &tls.Config{
		MinVersion:         tls.VersionTLS12,
		InsecureSkipVerify: cfg.InsecureSkipVerify, //nolint:gosec // только для внутренних стендов по явному флагу администратора
	}
	if cfg.CACertPath != "" {
		pemBytes, err := os.ReadFile(cfg.CACertPath)
		if err != nil {
			return nil, fmt.Errorf("не удалось прочитать CA %s: %w", cfg.CACertPath, err)
		}
		pool, err := x509.SystemCertPool()
		if err != nil || pool == nil {
			pool = x509.NewCertPool()
		}
		if !pool.AppendCertsFromPEM(pemBytes) {
			return nil, fmt.Errorf("файл %s не содержит корректного PEM-сертификата", cfg.CACertPath)
		}
		tlsCfg.RootCAs = pool
	}
	return &http.Client{
		Timeout:   15 * time.Second,
		Transport: &http.Transport{TLSClientConfig: tlsCfg},
	}, nil
}

func sendHeartbeat(
	ctx context.Context,
	client *http.Client,
	cfg AgentConfig,
	deviceID string,
	fingerprint string,
	updater *agentUpdater,
) (*AgentUpdateInfo, error) {
	hostname, err := os.Hostname()
	if err != nil || strings.TrimSpace(hostname) == "" {
		hostname = "unknown-host"
	}

	var updateStatus, updateErr string
	if updater != nil {
		updateStatus, updateErr = updater.currentReport()
	}

	activeCount := int(activeVNCSessions.Load())
	if activeCount < 0 {
		activeCount = 0
	}
	payload := HeartbeatPayload{
		DeviceID:        deviceID,
		Hostname:        hostname,
		OS:              detectOSName(),
		IPAddress:       detectLocalIPv4(cfg.ServerURL),
		ClientVersion:   Version,
		GroupCode:       cfg.GroupCode,
		Tags:            cfg.Tags,
		VNCPort:         cfg.VNCPort,
		CertFingerprint: fingerprint,
		HardwareUUID:    detectHardwareUUID(),
		MACAddresses:    collectPhysicalMACAddresses(),
		Platform:        detectAgentPlatform(),
		Arch:            archLabel(),
		UpdateStatus:    updateStatus,
		UpdateError:     updateErr,
		ActiveSessions:  &activeCount,
	}

	body, err := json.Marshal(payload)
	if err != nil {
		return nil, err
	}
	endpoint := strings.TrimRight(cfg.ServerURL, "/") + "/api/client/heartbeat"
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(body))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("User-Agent", fmt.Sprintf("DeskportVNCAgent/%s (%s/%s)", Version, runtime.GOOS, runtime.GOARCH))

	resp, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()

	respBody, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
	if resp.StatusCode >= 300 {
		return nil, fmt.Errorf("HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(respBody)))
	}

	var parsed HeartbeatResponse
	if err := json.Unmarshal(respBody, &parsed); err == nil && parsed.OK {
		log.Printf("heartbeat OK: deviceId=%s ip=%s port=%d action=%s group=%s",
			deviceID, payload.IPAddress, cfg.VNCPort, parsed.Action, parsed.GroupCode)
		return parsed.Update, nil
	}
	return nil, nil
}

func normalizeHardwareUUID(raw string) string {
	s := strings.ToLower(strings.TrimSpace(raw))
	if len(s) != 36 {
		return ""
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		if i == 8 || i == 13 || i == 18 || i == 23 {
			if c != '-' {
				return ""
			}
			continue
		}
		if !((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f')) {
			return ""
		}
	}
	switch s {
	case "00000000-0000-0000-0000-000000000000",
		"ffffffff-ffff-ffff-ffff-ffffffffffff",
		"03000200-0400-0500-0006-000700080009",
		"00020003-0004-0005-0006-000700080009",
		"00000000-0000-0000-0000-000000000001":
		return ""
	}
	return s
}

func isVirtualInterfaceName(name string) bool {
	lower := strings.ToLower(strings.TrimSpace(name))
	prefixes := []string{
		"lo", "docker", "br-", "veth", "virbr", "tun", "tap",
		"wg", "vmnet", "vboxnet", "cni", "flannel", "tailscale",
		"zt", "teredo", "isatap",
	}
	for _, p := range prefixes {
		if strings.HasPrefix(lower, p) {
			return true
		}
	}
	return false
}

func collectPhysicalMACAddresses() string {
	ifaces, err := net.Interfaces()
	if err != nil {
		return ""
	}
	seen := make(map[string]struct{})
	var macs []string
	for _, iface := range ifaces {
		if iface.Flags&net.FlagLoopback != 0 {
			continue
		}
		if isVirtualInterfaceName(iface.Name) {
			continue
		}
		hw := iface.HardwareAddr
		if len(hw) != 6 {
			continue
		}
		// Skip multicast / locally meaningless zero or broadcast addresses.
		if hw[0]&0x01 != 0 {
			continue
		}
		mac := fmt.Sprintf("%02X:%02X:%02X:%02X:%02X:%02X",
			hw[0], hw[1], hw[2], hw[3], hw[4], hw[5])
		if mac == "00:00:00:00:00:00" || mac == "FF:FF:FF:FF:FF:FF" {
			continue
		}
		if _, exists := seen[mac]; exists {
			continue
		}
		seen[mac] = struct{}{}
		macs = append(macs, mac)
	}
	sort.Strings(macs)
	var b strings.Builder
	for _, mac := range macs {
		needed := len(mac)
		if b.Len() > 0 {
			needed += 2
		}
		if b.Len()+needed > 256 {
			break
		}
		if b.Len() > 0 {
			b.WriteString(", ")
		}
		b.WriteString(mac)
	}
	return b.String()
}

// checkServerConnection проверяет доступность сервера Дескпорт (/api/client/ping).
// Возвращает код выхода: 0 — успешно, 1 — сервер недоступен/ошибка.
func checkServerConnection(ctx context.Context, client *http.Client, cfg AgentConfig) (int, string) {
	rawURL := strings.TrimSpace(cfg.ServerURL)
	if !strings.HasPrefix(rawURL, "http://") && !strings.HasPrefix(rawURL, "https://") {
		return 1, fmt.Sprintf("Некорректный адрес сервера: %q (ожидается http:// или https://)", rawURL)
	}
	endpoint := strings.TrimRight(rawURL, "/") + "/api/client/ping"
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
	if err != nil {
		return 1, fmt.Sprintf("Ошибка формирования запроса: %v", err)
	}
	req.Header.Set("User-Agent", fmt.Sprintf("DeskportVNCAgent/%s (%s/%s)", Version, runtime.GOOS, runtime.GOARCH))

	start := time.Now()
	resp, err := client.Do(req)
	elapsed := time.Since(start).Round(time.Millisecond)
	if err != nil {
		return 1, fmt.Sprintf("Не удалось подключиться к %s: %v", rawURL, err)
	}
	defer resp.Body.Close()

	body, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
	if resp.StatusCode >= 300 {
		return 1, fmt.Sprintf("Сервер %s ответил HTTP %d: %s", rawURL, resp.StatusCode, strings.TrimSpace(string(body)))
	}

	var ping ServerPingResponse
	if err := json.Unmarshal(body, &ping); err != nil || !ping.OK || ping.Service != "deskport" {
		return 1, fmt.Sprintf("По адресу %s не найден совместимый сервер Дескпорт (неверный ответ /api/client/ping)", rawURL)
	}

	return 0, fmt.Sprintf("OK: сервер %s доступен (%s).", rawURL, elapsed)
}

func verifyTicketWithBroker(
	ctx context.Context,
	client *http.Client,
	cfg AgentConfig,
	ticket string,
) (*TicketVerifyResponse, error) {
	body, err := json.Marshal(TicketVerifyRequest{Ticket: ticket})
	if err != nil {
		return nil, err
	}
	endpoint := strings.TrimRight(cfg.ServerURL, "/") + "/api/vnc/tickets/verify"
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(body))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/json")

	resp, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()

	respBody, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
	if resp.StatusCode >= 300 {
		return nil, fmt.Errorf("билет отклонён (HTTP %d): %s", resp.StatusCode, strings.TrimSpace(string(respBody)))
	}
	var parsed TicketVerifyResponse
	if err := json.Unmarshal(respBody, &parsed); err != nil {
		return nil, err
	}
	if !parsed.OK && !parsed.Valid {
		return nil, errors.New("брокер отклонил билет")
	}
	return &parsed, nil
}

type rfbPixelFormat struct {
	bpp       byte
	depth     byte
	bigEndian byte
	trueColor byte
	rMax      uint16
	gMax      uint16
	bMax      uint16
	rShift    byte
	gShift    byte
	bShift    byte
}

func defaultRFBPixelFormat() rfbPixelFormat {
	return rfbPixelFormat{
		bpp:       32,
		depth:     24,
		bigEndian: 0,
		trueColor: 1,
		rMax:      255,
		gMax:      255,
		bMax:      255,
		rShift:    16,
		gShift:    8,
		bShift:    0,
	}
}

func parseRFBPixelFormat(b []byte) rfbPixelFormat {
	return rfbPixelFormat{
		bpp:       b[0],
		depth:     b[1],
		bigEndian: b[2],
		trueColor: b[3],
		rMax:      binary.BigEndian.Uint16(b[4:6]),
		gMax:      binary.BigEndian.Uint16(b[6:8]),
		bMax:      binary.BigEndian.Uint16(b[8:10]),
		rShift:    b[10],
		gShift:    b[11],
		bShift:    b[12],
	}
}

type dirtyRect struct {
	x int
	y int
	w int
	h int
}

func clampRect(x, y, w, h, maxW, maxH int) (dirtyRect, bool) {
	if maxW <= 0 || maxH <= 0 || w <= 0 || h <= 0 {
		return dirtyRect{}, false
	}
	x0, y0 := x, y
	x1, y1 := x+w, y+h
	if x0 < 0 {
		x0 = 0
	}
	if y0 < 0 {
		y0 = 0
	}
	if x1 > maxW {
		x1 = maxW
	}
	if y1 > maxH {
		y1 = maxH
	}
	if x1 <= x0 || y1 <= y0 {
		return dirtyRect{}, false
	}
	return dirtyRect{x: x0, y: y0, w: x1 - x0, h: y1 - y0}, true
}

func rectsOverlapOrTouch(a, b dirtyRect) bool {
	return a.x <= b.x+b.w && b.x <= a.x+a.w && a.y <= b.y+b.h && b.y <= a.y+a.h
}

func unionRect(a, b dirtyRect) dirtyRect {
	x0 := a.x
	if b.x < x0 {
		x0 = b.x
	}
	y0 := a.y
	if b.y < y0 {
		y0 = b.y
	}
	x1 := a.x + a.w
	if b.x+b.w > x1 {
		x1 = b.x + b.w
	}
	y1 := a.y + a.h
	if b.y+b.h > y1 {
		y1 = b.y + b.h
	}
	return dirtyRect{x: x0, y: y0, w: x1 - x0, h: y1 - y0}
}

func findDirtyRectInBox(cur, prev []byte, stride, x0, y0, boxW, boxH int) (dirtyRect, bool) {
	if boxW <= 0 || boxH <= 0 {
		return dirtyRect{}, false
	}
	rowLen := boxW * 4
	xByteOff := x0 * 4
	found := false
	minX, maxX := boxW, -1
	minY, maxY := y0+boxH, -1

	for row := 0; row < boxH; row++ {
		y := y0 + row
		off := y*stride + xByteOff
		curRow := cur[off : off+rowLen]
		prevRow := prev[off : off+rowLen]
		if bytes.Equal(curRow, prevRow) {
			continue
		}
		if !found {
			minY = y
			found = true
		}
		maxY = y

		lx := 0
		for i := 0; i < rowLen; i += 4 {
			if curRow[i] != prevRow[i] || curRow[i+1] != prevRow[i+1] || curRow[i+2] != prevRow[i+2] || curRow[i+3] != prevRow[i+3] {
				lx = i / 4
				break
			}
		}
		rx := lx
		for i := rowLen - 4; i >= lx*4; i -= 4 {
			if curRow[i] != prevRow[i] || curRow[i+1] != prevRow[i+1] || curRow[i+2] != prevRow[i+2] || curRow[i+3] != prevRow[i+3] {
				rx = i / 4
				break
			}
		}
		if lx < minX {
			minX = lx
		}
		if rx > maxX {
			maxX = rx
		}
	}

	if !found {
		return dirtyRect{}, false
	}
	return dirtyRect{
		x: x0 + minX,
		y: minY,
		w: maxX - minX + 1,
		h: maxY - minY + 1,
	}, true
}

func copyRectBGRA(dst, src []byte, stride int, r dirtyRect) {
	if r.w <= 0 || r.h <= 0 {
		return
	}
	rowBytes := r.w * 4
	xByteOff := r.x * 4
	for row := 0; row < r.h; row++ {
		off := (r.y+row)*stride + xByteOff
		copy(dst[off:off+rowBytes], src[off:off+rowBytes])
	}
}

func encodeRectPixels(srcBGRA []byte, srcW, x0, y0, rectW, rectH int, pf rfbPixelFormat, dst []byte) []byte {
	bytesPerPx := int(pf.bpp) / 8
	if bytesPerPx != 1 && bytesPerPx != 2 && bytesPerPx != 4 {
		bytesPerPx = 4
	}
	need := rectW * rectH * bytesPerPx
	if cap(dst) < need {
		dst = make([]byte, need)
	} else {
		dst = dst[:need]
	}

	// Быстрый путь: стандартный 32-bit little-endian BGRX (как в нативном GDI 32bpp DIB)
	if bytesPerPx == 4 && pf.bigEndian == 0 && pf.trueColor != 0 &&
		pf.rMax == 255 && pf.gMax == 255 && pf.bMax == 255 &&
		pf.rShift == 16 && pf.gShift == 8 && pf.bShift == 0 {
		if x0 == 0 && rectW == srcW {
			start := y0 * srcW * 4
			copy(dst, srcBGRA[start:start+need])
			return dst
		}
		rowBytes := rectW * 4
		for row := 0; row < rectH; row++ {
			sOff := ((y0+row)*srcW + x0) * 4
			dOff := row * rowBytes
			copy(dst[dOff:dOff+rowBytes], srcBGRA[sOff:sOff+rowBytes])
		}
		return dst
	}

	// Быстрый путь: 32-bit little-endian RGBX (часто используется в noVNC/canvas ImageData)
	if bytesPerPx == 4 && pf.bigEndian == 0 && pf.trueColor != 0 &&
		pf.rMax == 255 && pf.gMax == 255 && pf.bMax == 255 &&
		pf.rShift == 0 && pf.gShift == 8 && pf.bShift == 16 {
		for row := 0; row < rectH; row++ {
			sOff := ((y0+row)*srcW + x0) * 4
			dOff := row * rectW * 4
			for x := 0; x < rectW; x++ {
				dst[dOff+0] = srcBGRA[sOff+2] // R
				dst[dOff+1] = srcBGRA[sOff+1] // G
				dst[dOff+2] = srcBGRA[sOff+0] // B
				dst[dOff+3] = 0xFF
				sOff += 4
				dOff += 4
			}
		}
		return dst
	}

	// Универсальный TrueColor-конвертер для любого bpp (8/16/32), порядка байт и сдвигов
	rMax := uint32(pf.rMax)
	gMax := uint32(pf.gMax)
	bMax := uint32(pf.bMax)
	for row := 0; row < rectH; row++ {
		sOff := ((y0+row)*srcW + x0) * 4
		dOff := row * rectW * bytesPerPx
		for x := 0; x < rectW; x++ {
			b := uint32(srcBGRA[sOff+0])
			g := uint32(srcBGRA[sOff+1])
			r := uint32(srcBGRA[sOff+2])
			var pix uint32
			if pf.trueColor != 0 {
				pix = ((r * rMax / 255) << pf.rShift) |
					((g * gMax / 255) << pf.gShift) |
					((b * bMax / 255) << pf.bShift)
			} else {
				// 3-3-2 fallback для legacy 8-bit клиентов
				pix = ((r >> 5) << 5) | ((g >> 5) << 2) | (b >> 6)
			}
			switch bytesPerPx {
			case 4:
				if pf.bigEndian != 0 {
					binary.BigEndian.PutUint32(dst[dOff:dOff+4], pix)
				} else {
					binary.LittleEndian.PutUint32(dst[dOff:dOff+4], pix)
				}
			case 2:
				if pf.bigEndian != 0 {
					binary.BigEndian.PutUint16(dst[dOff:dOff+2], uint16(pix))
				} else {
					binary.LittleEndian.PutUint16(dst[dOff:dOff+2], uint16(pix))
				}
			case 1:
				dst[dOff] = byte(pix)
			}
			sOff += 4
			dOff += bytesPerPx
		}
	}
	return dst
}

func encodeRectJPEG(srcBGRA []byte, srcW, x0, y0, rectW, rectH, quality int, img *image.YCbCr, buf *bytes.Buffer) (*image.YCbCr, []byte, error) {
	if quality < 20 {
		quality = 20
	} else if quality > 95 {
		quality = 95
	}
	if rectW <= 0 || rectH <= 0 {
		return img, nil, nil
	}
	if img == nil || img.Rect.Dx() != rectW || img.Rect.Dy() != rectH || img.SubsampleRatio != image.YCbCrSubsampleRatio420 {
		img = image.NewYCbCr(image.Rect(0, 0, rectW, rectH), image.YCbCrSubsampleRatio420)
	}
	yPlane := img.Y
	cbPlane := img.Cb
	crPlane := img.Cr
	yStride := img.YStride
	cStride := img.CStride
	srcStride := srcW * 4
	xByteOff := x0 * 4

	for row := 0; row < rectH; row += 2 {
		r1 := row + 1
		if r1 >= rectH {
			r1 = row
		}
		sRow0 := (y0+row)*srcStride + xByteOff
		sRow1 := (y0+r1)*srcStride + xByteOff
		yRow0 := row * yStride
		yRow1 := r1 * yStride
		cRow := (row >> 1) * cStride

		for x := 0; x < rectW; x += 2 {
			x1 := x + 1
			if x1 >= rectW {
				x1 = x
			}
			p00 := sRow0 + x*4
			p01 := sRow0 + x1*4
			p10 := sRow1 + x*4
			p11 := sRow1 + x1*4

			b00, g00, r00 := int32(srcBGRA[p00]), int32(srcBGRA[p00+1]), int32(srcBGRA[p00+2])
			b01, g01, r01 := int32(srcBGRA[p01]), int32(srcBGRA[p01+1]), int32(srcBGRA[p01+2])
			b10, g10, r10 := int32(srcBGRA[p10]), int32(srcBGRA[p10+1]), int32(srcBGRA[p10+2])
			b11, g11, r11 := int32(srcBGRA[p11]), int32(srcBGRA[p11+1]), int32(srcBGRA[p11+2])

			yPlane[yRow0+x] = byte((19595*r00 + 38470*g00 + 7471*b00 + 1<<15) >> 16)
			yPlane[yRow0+x1] = byte((19595*r01 + 38470*g01 + 7471*b01 + 1<<15) >> 16)
			yPlane[yRow1+x] = byte((19595*r10 + 38470*g10 + 7471*b10 + 1<<15) >> 16)
			yPlane[yRow1+x1] = byte((19595*r11 + 38470*g11 + 7471*b11 + 1<<15) >> 16)

			rAvg := (r00 + r01 + r10 + r11 + 2) >> 2
			gAvg := (g00 + g01 + g10 + g11 + 2) >> 2
			bAvg := (b00 + b01 + b10 + b11 + 2) >> 2

			cb := (-11056*rAvg - 21712*gAvg + 32768*bAvg + 257<<15) >> 16
			if cb < 0 {
				cb = 0
			} else if cb > 255 {
				cb = 255
			}
			cr := (32768*rAvg - 27440*gAvg - 5328*bAvg + 257<<15) >> 16
			if cr < 0 {
				cr = 0
			} else if cr > 255 {
				cr = 255
			}
			cx := x >> 1
			cbPlane[cRow+cx] = byte(cb)
			crPlane[cRow+cx] = byte(cr)
		}
	}
	buf.Reset()
	if err := jpeg.Encode(buf, img, &jpeg.Options{Quality: quality}); err != nil {
		return img, nil, err
	}
	return img, buf.Bytes(), nil
}

// appendTightCompactLen кодирует длину полезной нагрузки по спецификации RFB Tight (1–3 байта).
func appendTightCompactLen(dst []byte, n int) []byte {
	b := byte(n & 0x7F)
	n >>= 7
	if n > 0 {
		b |= 0x80
		dst = append(dst, b)
		b = byte(n & 0x7F)
		n >>= 7
		if n > 0 {
			b |= 0x80
			dst = append(dst, b)
			dst = append(dst, byte(n&0xFF))
			return dst
		}
		return append(dst, b)
	}
	return append(dst, b)
}

// uniformBGRX проверяет, залит ли прямоугольник одним цветом (для Tight Solid Fill — 4 байта вместо JPEG/Zlib).
func uniformBGRX(srcBGRA []byte, stride int, r dirtyRect) (red, green, blue byte, ok bool) {
	if r.w <= 0 || r.h <= 0 || r.w*r.h < 16 {
		return 0, 0, 0, false
	}
	base := r.y*stride + r.x*4
	b0, g0, r0 := srcBGRA[base+0], srcBGRA[base+1], srcBGRA[base+2]
	rowBytes := r.w * 4
	for row := 0; row < r.h; row++ {
		off := (r.y+row)*stride + r.x*4
		end := off + rowBytes
		for p := off; p < end; p += 4 {
			if srcBGRA[p] != b0 || srcBGRA[p+1] != g0 || srcBGRA[p+2] != r0 {
				return 0, 0, 0, false
			}
		}
	}
	return r0, g0, b0, true
}

func typeUnicodeText(desk desktopBackend, text string, pressEnter bool) int {
	typed := 0
	for _, r := range text {
		if typed >= 1024 {
			break
		}
		var ks uint32
		switch r {
		case '\r':
			continue
		case '\n':
			ks = 0xFF0D
		case '\t':
			ks = 0xFF09
		default:
			if r >= 0x20 && r <= 0x7E {
				ks = uint32(r)
			} else if r >= 0xA0 {
				ks = 0x01000000 | uint32(r)
			} else {
				continue
			}
		}
		desk.KeyEvent(true, ks)
		time.Sleep(4 * time.Millisecond)
		desk.KeyEvent(false, ks)
		time.Sleep(6 * time.Millisecond)
		typed++
	}
	if pressEnter {
		desk.KeyEvent(true, 0xFF0D)
		time.Sleep(6 * time.Millisecond)
		desk.KeyEvent(false, 0xFF0D)
	}
	return typed
}

// handleVNCConnection обрабатывает входящее соединение:
// 1. Читает строку "DESKPORT-TICKET <token>\n"
// 2. Атомарно гасит билет в брокере /api/vnc/tickets/verify
// 3. Выполняет RFB 3.8 рукопожатие, транслирует реальный экран ОС и передаёт ввод по capabilities.
func handleVNCConnection(
	ctx context.Context,
	conn net.Conn,
	client *http.Client,
	cfg AgentConfig,
) {
	defer conn.Close()
	activeVNCSessions.Add(1)
	defer activeVNCSessions.Add(-1)
	_ = conn.SetDeadline(time.Now().Add(15 * time.Second))

	reader := bufio.NewReader(conn)
	line, err := reader.ReadString('\n')
	if err != nil {
		log.Printf("vnc[%s]: ошибка чтения прелюдии билета: %v", conn.RemoteAddr(), err)
		return
	}
	line = strings.TrimSpace(line)
	if !strings.HasPrefix(line, "DESKPORT-TICKET ") {
		log.Printf("vnc[%s]: отклонено — отсутствует DESKPORT-TICKET", conn.RemoteAddr())
		return
	}
	ticket := strings.TrimSpace(strings.TrimPrefix(line, "DESKPORT-TICKET "))
	if len(ticket) < 16 {
		log.Printf("vnc[%s]: отклонено — некорректный билет", conn.RemoteAddr())
		return
	}

	verified, err := verifyTicketWithBroker(ctx, client, cfg, ticket)
	if err != nil {
		log.Printf("vnc[%s]: проверка билета не пройдена: %v", conn.RemoteAddr(), err)
		return
	}

	requiresApproval := verified.Capabilities.RequireApproval || !cfg.SilentMode
	operatorLabel := strings.TrimSpace(verified.OperatorDisplayName)
	if operatorLabel != "" && !strings.EqualFold(operatorLabel, verified.OperatorUsername) {
		operatorLabel = fmt.Sprintf("%s (%s)", operatorLabel, verified.OperatorUsername)
	} else if operatorLabel == "" {
		operatorLabel = verified.OperatorUsername
	}

	sessCtx, sessCancel := context.WithCancel(ctx)
	defer sessCancel()

	onIndicatorDisconnect := func() {
		log.Printf("vnc[%s]: сессия %s завершена пользователем через индикатор", conn.RemoteAddr(), verified.SessionID)
		sessCancel()
		_ = conn.Close()
	}

	var indCtrl *indicatorController
	if requiresApproval {
		log.Printf("vnc[%s]: сессия %s ожидает подтверждения пользователя (requireApproval=%v, localSilentMode=%v)",
			conn.RemoteAddr(), verified.SessionID, verified.Capabilities.RequireApproval, cfg.SilentMode)
		_ = conn.SetDeadline(time.Now().Add(45 * time.Second))
		indCtrl = newIndicatorController(
			sessCtx,
			operatorLabel,
			verified.Capabilities.CanControl,
			true,
			onIndicatorDisconnect,
		)
		approved, reason := indCtrl.RequestApproval(30 * time.Second)
		if !approved {
			indCtrl.Close()
			log.Printf("vnc[%s]: сессия %s отклонена (%s)", conn.RemoteAddr(), verified.SessionID, reason)
			return
		}
		log.Printf("vnc[%s]: сессия %s разрешена пользователем", conn.RemoteAddr(), verified.SessionID)
	} else {
		indCtrl = newIndicatorController(
			sessCtx,
			operatorLabel,
			verified.Capabilities.CanControl,
			false,
			onIndicatorDisconnect,
		)
	}
	defer indCtrl.Close()

	log.Printf("vnc[%s]: сессия %s авторизована (оператор=%s, control=%v, clipboard=%v)",
		conn.RemoteAddr(), verified.SessionID, verified.OperatorUsername,
		verified.Capabilities.CanControl, verified.Capabilities.CanClipboard)

	// Переход к RFB 3.8 handshake (SecurityType None — шифрование уже обеспечено TLS 1.3 и билетом).
	_ = conn.SetDeadline(time.Time{})
	if _, err := conn.Write([]byte(rfbVersion)); err != nil {
		log.Printf("vnc[%s]: ошибка отправки RFB-версии: %v", conn.RemoteAddr(), err)
		return
	}
	clientVer := make([]byte, 12)
	if _, err := io.ReadFull(reader, clientVer); err != nil {
		log.Printf("vnc[%s]: ошибка чтения RFB-версии клиента: %v", conn.RemoteAddr(), err)
		return
	}
	// Предлагаем SecurityType 1 (None внутри TLS-канала)
	if _, err := conn.Write([]byte{1, 1}); err != nil {
		log.Printf("vnc[%s]: ошибка отправки SecurityTypes: %v", conn.RemoteAddr(), err)
		return
	}
	secChoice := make([]byte, 1)
	if _, err := io.ReadFull(reader, secChoice); err != nil || secChoice[0] != 1 {
		log.Printf("vnc[%s]: неверный выбор SecurityType: choice=%v err=%v", conn.RemoteAddr(), secChoice, err)
		return
	}
	// SecurityResult = OK (0x00000000)
	if _, err := conn.Write([]byte{0, 0, 0, 0}); err != nil {
		log.Printf("vnc[%s]: ошибка отправки SecurityResult: %v", conn.RemoteAddr(), err)
		return
	}

	// ClientInit (1 байт shared-flag)
	clientInit := make([]byte, 1)
	if _, err := io.ReadFull(reader, clientInit); err != nil {
		log.Printf("vnc[%s]: ошибка чтения ClientInit: %v", conn.RemoteAddr(), err)
		return
	}

	desktop, err := openDesktopBackend(sessCtx)
	if err != nil {
		log.Printf("vnc[%s]: ошибка инициализации захвата экрана: %v", conn.RemoteAddr(), err)
		return
	}
	defer desktop.Close()

	fbW, fbH := desktop.Size()
	if fbW <= 0 || fbH <= 0 {
		log.Printf("vnc[%s]: получено некорректное разрешение экрана %dx%d", conn.RemoteAddr(), fbW, fbH)
		return
	}

	// ServerInit (RFB 3.8): реальное разрешение, 32-bit TrueColor BGRX + имя хоста
	desktopName, _ := os.Hostname()
	if desktopName == "" {
		desktopName = "Deskport-Host"
	}
	desktopName += " (Deskport VNC TLS 1.3)"
	nameBytes := []byte(desktopName)

	pf := defaultRFBPixelFormat()
	serverInit := make([]byte, 24+len(nameBytes))
	binary.BigEndian.PutUint16(serverInit[0:2], uint16(fbW))
	binary.BigEndian.PutUint16(serverInit[2:4], uint16(fbH))
	serverInit[4] = pf.bpp
	serverInit[5] = pf.depth
	serverInit[6] = pf.bigEndian
	serverInit[7] = pf.trueColor
	binary.BigEndian.PutUint16(serverInit[8:10], pf.rMax)
	binary.BigEndian.PutUint16(serverInit[10:12], pf.gMax)
	binary.BigEndian.PutUint16(serverInit[12:14], pf.bMax)
	serverInit[14] = pf.rShift
	serverInit[15] = pf.gShift
	serverInit[16] = pf.bShift
	// serverInit[17:20] padding = 0
	binary.BigEndian.PutUint32(serverInit[20:24], uint32(len(nameBytes)))
	copy(serverInit[24:], nameBytes)
	if _, err := conn.Write(serverInit); err != nil {
		return
	}

	var (
		writeMu        sync.Mutex
		stateMu        sync.Mutex
		curPF          = pf
		supportsResize   bool
		supportsJPEG     bool
		supportsTight    bool
		supportsZlib     bool
		supportsDPZlib   bool
		hasDPQuality     bool
		statsEnabled     bool
		rfbQualityLevel  = 6
		rfbCompressLevel = 2
		qualityMode      = "raw"
		jpegQuality      = 75
		minIntervalMs    = 40
		pendingFull      bool
		pendingInc       bool
		cursorX          int
		cursorY          int
		hasCursor        bool
		lastInputAt      time.Time
		updateCh         = make(chan struct{}, 1)
		senderWG         sync.WaitGroup
	)
	defer func() { _ = desktop.SetLocalInputBlocked(false) }()

	writeDPMessage := func(subType byte, v any) error {
		payload, mErr := json.Marshal(v)
		if mErr != nil {
			return mErr
		}
		if len(payload) > dpMaxMsgSize {
			return errors.New("превышен размер сообщения Дескпорт")
		}
		var hdr [6]byte
		hdr[0] = dpMsgType
		hdr[1] = subType
		binary.BigEndian.PutUint32(hdr[2:6], uint32(len(payload)))
		writeMu.Lock()
		defer writeMu.Unlock()
		if _, wErr := conn.Write(hdr[:]); wErr != nil {
			return wErr
		}
		_, wErr := conn.Write(payload)
		return wErr
	}

	canClipFiles := verified.Capabilities.CanClipboard && verified.Capabilities.CanFileTransfer
	clipMgr := newDPClipFileManager(sessCtx, canClipFiles, desktop, writeDPMessage)
	// Не запускаем фоновую рассылку RFB 249 до первого запроса от клиента,
	// чтобы веб-консоль (noVNC) не обрывала соединение на неизвестном типе 249.
	defer clipMgr.Close()

	wakeSender := func() {
		select {
		case updateCh <- struct{}{}:
		default:
		}
	}

	notifyUpdate := func(full bool) {
		stateMu.Lock()
		if full {
			pendingFull = true
		} else {
			pendingInc = true
		}
		stateMu.Unlock()
		wakeSender()
	}

	writeFrame := func(payload []byte) error {
		writeMu.Lock()
		defer writeMu.Unlock()
		_, wErr := conn.Write(payload)
		return wErr
	}

	senderWG.Add(1)
	go func() {
		defer senderWG.Done()

		const (
			cursorHalfSize     = 96
			cursorFastInterval = 16 * time.Millisecond
			cursorActiveWindow = 500 * time.Millisecond
			activeIdlePoll     = 20 * time.Millisecond
			idlePollShort      = 45 * time.Millisecond
			idlePollMid        = 120 * time.Millisecond
			idlePollLong       = 250 * time.Millisecond
			diagLogInterval    = 5 * time.Second
		)

		type captureBranchReporter interface {
			CaptureBranch() string
		}

		var (
			curFrame          []byte
			prevFrame         []byte
			encBuf            []byte
			frameOutBuf       []byte
			jpgImg            *image.YCbCr
			jpgBuf            bytes.Buffer
			zStreamBuf        bytes.Buffer
			zStream           *zlib.Writer
			zRectBuf          bytes.Buffer
			zRectWriter       *zlib.Writer
			tightHdrBuf       [4]byte
			curW              = fbW
			curH              = fbH
			prevW             int
			prevH             int
			lastFullSend      time.Time
			lastFastSend      time.Time
			lastFrameSent     time.Time
			lastChangeAt      = time.Now()
			lastSlowLogAt     time.Time
			lastCursorX       int
			lastCursorY       int
			hasLastCur        bool
			smoothWriteMs     float64
			adaptPenalty      int
			statStart         = time.Now()
			statFrames        int
			statBytes         int64
			statRects         int
			lastCodecName     = "raw"
			diagStart         = time.Now()
			diagCaps          int
			diagUnchanged     int
			diagSent          int
			diagCapMsSum      float64
			diagLastCapMs     float64
			diagLastUnchanged bool
			diagLastRects     int
			diagWatchdogs     int
		)

		diffDesk, hasDiffDesk := desktop.(diffCaptureBackend)
		branchDesk, hasBranchDesk := desktop.(captureBranchReporter)
		getBranch := func() string {
			if hasBranchDesk {
				return branchDesk.CaptureBranch()
			}
			return "native"
		}
		maybeLogDiag := func(nowT time.Time) {
			elapsed := nowT.Sub(diagStart).Seconds()
			if elapsed < diagLogInterval.Seconds() || (diagCaps == 0 && diagSent == 0) {
				return
			}
			avgCap := 0.0
			if diagCaps > 0 {
				avgCap = diagCapMsSum / float64(diagCaps)
			}
			log.Printf("vnc[%s]: diag branch=%s cap=%.1fms(avg=%.1fms) unchanged=%v(%d/%d) sent=%d fps=%.1f rects=%d codec=%s watchdogs=%d",
				conn.RemoteAddr(), getBranch(), diagLastCapMs, avgCap, diagLastUnchanged, diagUnchanged, diagCaps,
				diagSent, float64(diagSent)/elapsed, diagLastRects, lastCodecName, diagWatchdogs)
			diagStart = nowT
			diagCaps = 0
			diagUnchanged = 0
			diagSent = 0
			diagCapMsSum = 0
			diagWatchdogs = 0
		}

		waitTimer := time.NewTimer(time.Hour)
		if !waitTimer.Stop() {
			select {
			case <-waitTimer.C:
			default:
			}
		}
		defer waitTimer.Stop()
		resetWait := func(d time.Duration) {
			if !waitTimer.Stop() {
				select {
				case <-waitTimer.C:
				default:
				}
			}
			waitTimer.Reset(d)
		}

		for {
			select {
			case <-sessCtx.Done():
				return
			case <-updateCh:
			}

			for {
				if sessCtx.Err() != nil {
					return
				}

				stateMu.Lock()
				wantFull := pendingFull
				activePF := curPF
				canResize := supportsResize
				hasDPJPEG := supportsJPEG
				hasTight := supportsTight
				hasStdZlib := supportsZlib
				hasDPZlib := supportsDPZlib
				wantMode := qualityMode
				wantJPEG := wantMode == "jpeg" && (hasDPJPEG || hasTight)
				wantZlib := !wantJPEG && activePF.bpp == 32 && (hasDPZlib || hasStdZlib)
				activeJPEGQ := jpegQuality
				activeIntervalMs := minIntervalMs
				wantStats := statsEnabled
				curX := cursorX
				curY := cursorY
				curHasCursor := hasCursor
				inputAt := lastInputAt
				pendingFull = false
				pendingInc = false
				stateMu.Unlock()

				// Адаптация качества и интервала под реальную скорость отправки
				effJPEGQ := activeJPEGQ
				effIntervalMs := activeIntervalMs
				if adaptPenalty > 0 {
					if wantJPEG {
						effJPEGQ -= adaptPenalty * 5
						if effJPEGQ < 25 {
							effJPEGQ = 25
						}
					}
					effIntervalMs += adaptPenalty * 25
					if effIntervalMs > 400 {
						effIntervalMs = 400
					}
				}

				now := time.Now()
				fullInterval := time.Duration(effIntervalMs) * time.Millisecond
				inputActive := !inputAt.IsZero() && now.Sub(inputAt) < cursorActiveWindow
				fastEligible := !wantFull && curHasCursor && inputActive && len(prevFrame) > 0
				fullDue := wantFull || lastFullSend.IsZero() || fullInterval <= 0 || now.Sub(lastFullSend) >= fullInterval

				if !fullDue {
					if fastEligible {
						wait := time.Until(lastFastSend.Add(cursorFastInterval))
						waitFull := time.Until(lastFullSend.Add(fullInterval))
						if waitFull < wait {
							wait = waitFull
						}
						if wait > 0 {
							resetWait(wait)
							select {
							case <-sessCtx.Done():
								return
							case <-waitTimer.C:
							}
						}
					} else {
						wait := time.Until(lastFullSend.Add(fullInterval))
						if wait > 0 {
							resetWait(wait)
							select {
							case <-sessCtx.Done():
								return
							case <-waitTimer.C:
							case <-updateCh:
								// Немедленное пробуждение при вводе пользователя или запросе полного кадра
								continue
							}
						}
					}
				}

				var (
					frame     []byte
					w, h      int
					unchanged bool
					capErr    error
				)
				capStart := time.Now()
				if hasDiffDesk {
					frame, w, h, unchanged, capErr = diffDesk.CaptureBGRADiff(curFrame)
				} else {
					frame, w, h, capErr = desktop.CaptureBGRA(curFrame)
				}
				capDur := time.Since(capStart)
				if capErr != nil {
					log.Printf("vnc[%s]: ошибка захвата экрана: %v", conn.RemoteAddr(), capErr)
					resetWait(250 * time.Millisecond)
					select {
					case <-sessCtx.Done():
						return
					case <-waitTimer.C:
						if wantFull {
							stateMu.Lock()
							pendingFull = true
							stateMu.Unlock()
						}
						continue
					}
				}
				capMs := float64(capDur.Microseconds()) / 1000.0
				diagCaps++
				diagCapMsSum += capMs
				diagLastCapMs = capMs
				diagLastUnchanged = unchanged
				if unchanged {
					diagUnchanged++
				}
				if unchanged && !wantFull && w == curW && h == curH && len(prevFrame) == w*h*4 {
					nowIdle := time.Now()
					// Страховка: если недавно был ввод, но кадры давно не уходили,
					// принудительно отправляем полный кадр, чтобы экран не «застыл».
					if !lastFrameSent.IsZero() &&
						nowIdle.Sub(lastFrameSent) >= 2*time.Second &&
						!inputAt.IsZero() && nowIdle.Sub(inputAt) < 5*time.Second {
						wantFull = true
						diagWatchdogs++
					} else {
						maybeLogDiag(nowIdle)
						pollWait := idlePollShort
						sinceAct := nowIdle.Sub(lastChangeAt)
						if !inputAt.IsZero() && nowIdle.Sub(inputAt) < sinceAct {
							sinceAct = nowIdle.Sub(inputAt)
						}
						if sinceAct < time.Second {
							pollWait = activeIdlePoll
						} else if sinceAct >= 15*time.Second {
							pollWait = idlePollLong
						} else if sinceAct >= 5*time.Second {
							pollWait = idlePollMid
						}
						resetWait(pollWait)
						select {
						case <-sessCtx.Done():
							return
						case <-waitTimer.C:
							continue
						case <-updateCh:
							continue
						}
					}
				}
				curFrame = frame

				if (w != curW || h != curH) && canResize {
					var resizeMsg [16]byte
					resizeMsg[0] = 0
					resizeMsg[1] = 0
					binary.BigEndian.PutUint16(resizeMsg[2:4], 1)
					binary.BigEndian.PutUint16(resizeMsg[4:6], 0)
					binary.BigEndian.PutUint16(resizeMsg[6:8], 0)
					binary.BigEndian.PutUint16(resizeMsg[8:10], uint16(w))
					binary.BigEndian.PutUint16(resizeMsg[10:12], uint16(h))
					binary.BigEndian.PutUint32(resizeMsg[12:16], uint32(0xFFFFFF21)) // DesktopSize (-223)
					if err := writeFrame(resizeMsg[:]); err != nil {
						_ = conn.Close()
						return
					}
					curW, curH = w, h
					wantFull = true
					prevFrame = prevFrame[:0]
				}

				sendW, sendH := w, h
				if sendW > curW {
					sendW = curW
				}
				if sendH > curH {
					sendH = curH
				}
				if len(prevFrame) != len(curFrame) || prevW != w || prevH != h {
					wantFull = true
				}

				stateMu.Lock()
				if cursorX != curX || cursorY != curY || hasCursor != curHasCursor {
					curX = cursorX
					curY = cursorY
					curHasCursor = hasCursor
				}
				if lastInputAt.After(inputAt) {
					inputAt = lastInputAt
				}
				stateMu.Unlock()

				nowAfterCap := time.Now()
				inputActive = !inputAt.IsZero() && nowAfterCap.Sub(inputAt) < cursorActiveWindow
				fullDue = wantFull || lastFullSend.IsZero() || fullInterval <= 0 || nowAfterCap.Sub(lastFullSend) >= fullInterval
				doFastOnly := !wantFull && curHasCursor && inputActive && !fullDue

				stride := w * 4
				var rects []dirtyRect

				if doFastOnly {
					boxes := make([]dirtyRect, 0, 2)
					if b1, ok := clampRect(curX-cursorHalfSize, curY-cursorHalfSize, cursorHalfSize*2, cursorHalfSize*2, sendW, sendH); ok {
						boxes = append(boxes, b1)
					}
					if hasLastCur && (lastCursorX != curX || lastCursorY != curY) {
						if b2, ok := clampRect(lastCursorX-cursorHalfSize, lastCursorY-cursorHalfSize, cursorHalfSize*2, cursorHalfSize*2, sendW, sendH); ok {
							if len(boxes) == 1 && rectsOverlapOrTouch(boxes[0], b2) {
								boxes[0] = unionRect(boxes[0], b2)
							} else {
								boxes = append(boxes, b2)
							}
						}
					}
					rects = make([]dirtyRect, 0, len(boxes))
					for _, box := range boxes {
						if dr, changed := findDirtyRectInBox(curFrame, prevFrame, stride, box.x, box.y, box.w, box.h); changed {
							rects = append(rects, dr)
						}
					}
					lastCursorX, lastCursorY, hasLastCur = curX, curY, true
				}
				// Если быстрый путь по области курсора не нашёл изменений
				// (например, курсор/окно изменились вне ожидаемого бокса),
				// выполняем обычный tile-скан всего экрана как fallback.
				if len(rects) == 0 {
					bandHeight := 64
					tileW := sendW
					if wantJPEG || wantZlib {
						bandHeight = 128
						if wantFull {
							tileW = 512
						} else {
							tileW = 256
						}
					}
					if tileW < 1 {
						tileW = sendW
					}
					tilesPerBand := (sendW + tileW - 1) / tileW
					rects = make([]dirtyRect, 0, ((sendH+bandHeight-1)/bandHeight)*tilesPerBand)
					for y0 := 0; y0 < sendH; y0 += bandHeight {
						rows := bandHeight
						if y0+rows > sendH {
							rows = sendH - y0
						}
						bandStart := len(rects)
						for x0 := 0; x0 < sendW; x0 += tileW {
							tw := tileW
							if x0+tw > sendW {
								tw = sendW - x0
							}
							if wantFull {
								rects = append(rects, dirtyRect{x: x0, y: y0, w: tw, h: rows})
								continue
							}
							if dr, changed := findDirtyRectInBox(curFrame, prevFrame, stride, x0, y0, tw, rows); changed {
								if len(rects) > bandStart && rectsOverlapOrTouch(rects[len(rects)-1], dr) {
									rects[len(rects)-1] = unionRect(rects[len(rects)-1], dr)
								} else {
									rects = append(rects, dr)
								}
							}
						}
					}
					if curHasCursor {
						lastCursorX, lastCursorY, hasLastCur = curX, curY, true
					}
				}

				if len(rects) == 0 {
					if !lastFrameSent.IsZero() &&
						nowAfterCap.Sub(lastFrameSent) >= 2*time.Second &&
						!inputAt.IsZero() && nowAfterCap.Sub(inputAt) < 5*time.Second {
						wantFull = true
						diagWatchdogs++
						bandHeight := 64
						tileW := sendW
						if wantJPEG || wantZlib {
							bandHeight = 128
							tileW = 512
						}
						if tileW < 1 {
							tileW = sendW
						}
						for y0 := 0; y0 < sendH; y0 += bandHeight {
							rows := bandHeight
							if y0+rows > sendH {
								rows = sendH - y0
							}
							for x0 := 0; x0 < sendW; x0 += tileW {
								tw := tileW
								if x0+tw > sendW {
									tw = sendW - x0
								}
								rects = append(rects, dirtyRect{x: x0, y: y0, w: tw, h: rows})
							}
						}
					} else {
						maybeLogDiag(nowAfterCap)
						pollWait := idlePollShort
						if doFastOnly {
							lastFastSend = nowAfterCap
							pollWait = cursorFastInterval
						} else {
							sinceAct := nowAfterCap.Sub(lastChangeAt)
							if !inputAt.IsZero() && nowAfterCap.Sub(inputAt) < sinceAct {
								sinceAct = nowAfterCap.Sub(inputAt)
							}
							if sinceAct < time.Second {
								pollWait = activeIdlePoll
							} else if sinceAct >= 15*time.Second {
								pollWait = idlePollLong
							} else if sinceAct >= 5*time.Second {
								pollWait = idlePollMid
							}
						}
						resetWait(pollWait)
						select {
						case <-sessCtx.Done():
							return
						case <-waitTimer.C:
							// Продолжаем ждать изменения экрана для текущего incremental-запроса
							continue
						case <-updateCh:
							continue
						}
					}
				}

				lastChangeAt = nowAfterCap
				writeStart := time.Now()
				frameCodec := "raw"

				frameOutBuf = append(frameOutBuf[:0], 0, 0, byte(len(rects)>>8), byte(len(rects)))
				var rectHdr [12]byte
				var lenHdr [4]byte
				for _, r := range rects {
					binary.BigEndian.PutUint16(rectHdr[0:2], uint16(r.x))
					binary.BigEndian.PutUint16(rectHdr[2:4], uint16(r.y))
					binary.BigEndian.PutUint16(rectHdr[4:6], uint16(r.w))
					binary.BigEndian.PutUint16(rectHdr[6:8], uint16(r.h))
					if hasTight && !hasDPJPEG {
						if rC, gC, bC, isSolid := uniformBGRX(curFrame, stride, r); isSolid {
							// Tight Solid Fill (0x80): всего 4 байта вместо JPEG/Zlib
							binary.BigEndian.PutUint32(rectHdr[8:12], uint32(rfbEncTight))
							frameOutBuf = append(frameOutBuf, rectHdr[:]...)
							frameOutBuf = append(frameOutBuf, 0x80, rC, gC, bC)
							frameCodec = "tight-fill"
							continue
						}
					}

					if wantJPEG {
						var jpgBytes []byte
						var jErr error
						jpgImg, jpgBytes, jErr = encodeRectJPEG(curFrame, w, r.x, r.y, r.w, r.h, effJPEGQ, jpgImg, &jpgBuf)
						if jErr == nil && len(jpgBytes) > 0 {
							if hasDPJPEG {
								binary.BigEndian.PutUint32(rectHdr[8:12], dpEncJPEGWire)
								binary.BigEndian.PutUint32(lenHdr[:], uint32(len(jpgBytes)))
								frameOutBuf = append(frameOutBuf, rectHdr[:]...)
								frameOutBuf = append(frameOutBuf, lenHdr[:]...)
								frameOutBuf = append(frameOutBuf, jpgBytes...)
								frameCodec = "jpeg"
								continue
							} else if hasTight && len(jpgBytes) <= 0x3FFFFF {
								// Стандартный RFB Tight (код 7) с JPEG subencoding (0x90) и compact length (1–3 байта)
								binary.BigEndian.PutUint32(rectHdr[8:12], uint32(rfbEncTight))
								tHdr := appendTightCompactLen(append(tightHdrBuf[:0], 0x90), len(jpgBytes))
								frameOutBuf = append(frameOutBuf, rectHdr[:]...)
								frameOutBuf = append(frameOutBuf, tHdr...)
								frameOutBuf = append(frameOutBuf, jpgBytes...)
								frameCodec = "tight-jpeg"
								continue
							}
						}
					}

					encBuf = encodeRectPixels(curFrame, w, r.x, r.y, r.w, r.h, activePF, encBuf)
					if activePF.bpp == 32 && (hasDPZlib || hasStdZlib) {
						if hasDPZlib {
							zRectBuf.Reset()
							var zErr error
							if zRectWriter == nil {
								zRectWriter, zErr = zlib.NewWriterLevel(&zRectBuf, zlib.BestSpeed)
							} else {
								zRectWriter.Reset(&zRectBuf)
							}
							if zErr == nil {
								_, zErr = zRectWriter.Write(encBuf)
								if cErr := zRectWriter.Close(); zErr == nil {
									zErr = cErr
								}
							}
							if zErr == nil && zRectBuf.Len() > 0 && zRectBuf.Len() < len(encBuf) {
								binary.BigEndian.PutUint32(rectHdr[8:12], dpEncZlibWire)
								binary.BigEndian.PutUint32(lenHdr[:], uint32(zRectBuf.Len()))
								frameOutBuf = append(frameOutBuf, rectHdr[:]...)
								frameOutBuf = append(frameOutBuf, lenHdr[:]...)
								frameOutBuf = append(frameOutBuf, zRectBuf.Bytes()...)
								frameCodec = "zlib"
								continue
							}
						} else if hasStdZlib {
							if zStream == nil {
								zStream, _ = zlib.NewWriterLevel(&zStreamBuf, zlib.BestSpeed)
							}
							if zStream != nil {
								zStreamBuf.Reset()
								if _, zErr := zStream.Write(encBuf); zErr != nil {
									_ = conn.Close()
									return
								}
								if zErr := zStream.Flush(); zErr != nil {
									_ = conn.Close()
									return
								}
								binary.BigEndian.PutUint32(rectHdr[8:12], uint32(rfbEncZlib))
								binary.BigEndian.PutUint32(lenHdr[:], uint32(zStreamBuf.Len()))
								frameOutBuf = append(frameOutBuf, rectHdr[:]...)
								frameOutBuf = append(frameOutBuf, lenHdr[:]...)
								frameOutBuf = append(frameOutBuf, zStreamBuf.Bytes()...)
								frameCodec = "zlib"
								continue
							}
						}
					}

					binary.BigEndian.PutUint32(rectHdr[8:12], 0) // Raw encoding
					frameOutBuf = append(frameOutBuf, rectHdr[:]...)
					frameOutBuf = append(frameOutBuf, encBuf...)
				}

				sentFrameBytes := int64(len(frameOutBuf))
				writeMu.Lock()
				_, wErr := conn.Write(frameOutBuf)
				writeMu.Unlock()
				if wErr != nil {
					_ = conn.Close()
					return
				}

				writeDurMs := float64(time.Since(writeStart).Microseconds()) / 1000.0
				if capDur > 80*time.Millisecond && time.Since(lastSlowLogAt) >= 10*time.Second {
					lastSlowLogAt = time.Now()
					log.Printf("vnc[%s]: медленный кадр branch=%s capture=%dms encode+write=%.1fms %dx%d codec=%s rects=%d bytes=%d",
						conn.RemoteAddr(), getBranch(), capDur.Milliseconds(), writeDurMs, sendW, sendH, frameCodec, len(rects), sentFrameBytes)
				}
				if smoothWriteMs == 0 {
					smoothWriteMs = writeDurMs
				} else {
					smoothWriteMs = smoothWriteMs*0.75 + writeDurMs*0.25
				}
				if smoothWriteMs > 45 && adaptPenalty < 6 {
					adaptPenalty++
				} else if smoothWriteMs < 20 && adaptPenalty > 0 {
					adaptPenalty--
				}

				lastCodecName = frameCodec
				statFrames++
				statBytes += sentFrameBytes
				statRects += len(rects)
				diagSent++
				diagLastRects = len(rects)
				if wantStats {
					elapsed := time.Since(statStart).Seconds()
					if elapsed >= 2.0 {
						_ = writeDPMessage(dpSubStats, dpStatsMsg{
							FPS:      float64(statFrames) / elapsed,
							KBps:     (float64(statBytes) / 1024.0) / elapsed,
							Codec:    lastCodecName,
							Quality:  effJPEGQ,
							Adaptive: adaptPenalty > 0,
							WriteMs:  smoothWriteMs,
							Rects:    statRects,
						})
						statStart = time.Now()
						statFrames = 0
						statBytes = 0
						statRects = 0
					}
				}

				if wantFull {
					if cap(prevFrame) < len(curFrame) {
						prevFrame = make([]byte, len(curFrame))
					} else {
						prevFrame = prevFrame[:len(curFrame)]
					}
					copy(prevFrame, curFrame)
					prevW, prevH = w, h
				} else {
					for _, r := range rects {
						copyRectBGRA(prevFrame, curFrame, stride, r)
					}
				}

				sentAt := time.Now()
				lastFrameSent = sentAt
				lastFastSend = sentAt
				if !doFastOnly {
					lastFullSend = sentAt
				}
				maybeLogDiag(sentAt)

				// Если за время отправки пришёл новый запрос — обрабатываем сразу, иначе ждём updateCh
				stateMu.Lock()
				more := pendingFull || pendingInc
				stateMu.Unlock()
				if !more {
					break
				}
			}
		}
	}()
	defer func() {
		sessCancel()
		senderWG.Wait()
	}()

	// Цикл обработки RFB-сообщений клиента
	msgType := make([]byte, 1)
	for {
		if _, err := io.ReadFull(reader, msgType); err != nil {
			break
		}
		switch msgType[0] {
		case 0: // SetPixelFormat (3 padding + 16 байт PIXEL_FORMAT)
			buf := make([]byte, 19)
			if _, err := io.ReadFull(reader, buf); err != nil {
				return
			}
			newPF := parseRFBPixelFormat(buf[3:19])
			stateMu.Lock()
			curPF = newPF
			pendingFull = true
			stateMu.Unlock()
			log.Printf("vnc[%s]: SetPixelFormat bpp=%d depth=%d be=%d tc=%d r=%d/%d g=%d/%d b=%d/%d",
				conn.RemoteAddr(), newPF.bpp, newPF.depth, newPF.bigEndian, newPF.trueColor,
				newPF.rMax, newPF.rShift, newPF.gMax, newPF.gShift, newPF.bMax, newPF.bShift)
		case 2: // SetEncodings
			hdr := make([]byte, 3)
			if _, err := io.ReadFull(reader, hdr); err != nil {
				return
			}
			count := int(binary.BigEndian.Uint16(hdr[1:3]))
			if count > 0 {
				encBytes := make([]byte, count*4)
				if _, err := io.ReadFull(reader, encBytes); err != nil {
					return
				}
				hasResize := false
				hasJPEG := false
				hasDPZlib := false
				hasTight := false
				hasZlib := false
				stateMu.Lock()
				qLvl := rfbQualityLevel
				cLvl := rfbCompressLevel
				stateMu.Unlock()
				for i := 0; i < count; i++ {
					code := int32(binary.BigEndian.Uint32(encBytes[i*4 : i*4+4]))
					switch {
					case code == -223:
						hasResize = true
					case code == dpEncJPEG:
						hasJPEG = true
					case code == dpEncZlib:
						hasDPZlib = true
					case code == rfbEncTight:
						hasTight = true
					case code == rfbEncZlib:
						hasZlib = true
					case code >= -32 && code <= -23:
						qLvl = int(code + 32)
					case code >= -256 && code <= -247:
						cLvl = int(code + 256)
					}
				}
				stateMu.Lock()
				supportsResize = hasResize
				supportsJPEG = hasJPEG
				supportsDPZlib = hasDPZlib
				supportsTight = hasTight
				supportsZlib = hasZlib
				rfbQualityLevel = qLvl
				rfbCompressLevel = cLvl
				if !hasDPQuality {
					// Стандартный RFB-клиент (например, noVNC): автоматически включаем Zlib или Tight JPEG
					jq := 20 + qLvl*8
					if jq > 92 {
						jq = 92
					}
					iv := 40
					if cLvl >= 6 {
						iv = 120
					} else if cLvl >= 3 {
						iv = 60
					}
					mode := "raw"
					if qLvl >= 9 && cLvl == 0 && hasZlib {
						mode = "zlib"
					} else if hasTight {
						mode = "jpeg"
					} else if hasZlib {
						mode = "zlib"
					}
					qualityMode = mode
					jpegQuality = jq
					minIntervalMs = iv
				}
				activeMode := qualityMode
				activeJQ := jpegQuality
				activeIV := minIntervalMs
				stateMu.Unlock()
				log.Printf("vnc[%s]: SetEncodings mode=%s tight=%v zlib=%v dpJPEG=%v dpZlib=%v qLvl=%d cLvl=%d jpegQ=%d interval=%dms",
					conn.RemoteAddr(), activeMode, hasTight, hasZlib, hasJPEG, hasDPZlib, qLvl, cLvl, activeJQ, activeIV)
			}
		case 3: // FramebufferUpdateRequest (9 байт)
			req := make([]byte, 9)
			if _, err := io.ReadFull(reader, req); err != nil {
				return
			}
			notifyUpdate(req[0] == 0)
		case 4: // KeyEvent (7 байт)
			buf := make([]byte, 7)
			if _, err := io.ReadFull(reader, buf); err != nil {
				return
			}
			if verified.Capabilities.CanControl {
				down := buf[0] != 0
				keysym := binary.BigEndian.Uint32(buf[3:7])
				desktop.KeyEvent(down, keysym)
				stateMu.Lock()
				lastInputAt = time.Now()
				stateMu.Unlock()
				wakeSender()
			}
		case 5: // PointerEvent (5 байт)
			buf := make([]byte, 5)
			if _, err := io.ReadFull(reader, buf); err != nil {
				return
			}
			if verified.Capabilities.CanControl {
				mask := buf[0]
				x := int(binary.BigEndian.Uint16(buf[1:3]))
				y := int(binary.BigEndian.Uint16(buf[3:5]))
				desktop.PointerEvent(x, y, mask)
				stateMu.Lock()
				cursorX = x
				cursorY = y
				hasCursor = true
				lastInputAt = time.Now()
				stateMu.Unlock()
				wakeSender()
			}
		case 6: // ClientCutText
			hdr := make([]byte, 7)
			if _, err := io.ReadFull(reader, hdr); err != nil {
				return
			}
			textLen := int64(binary.BigEndian.Uint32(hdr[3:7]))
			if textLen > 0 && textLen <= 1024*1024 {
				if _, err := io.CopyN(io.Discard, reader, textLen); err != nil {
					return
				}
			}
		case dpMsgType: // Пользовательские сообщения Дескпорт (качество, мониторы и файлы через буфер обмена)
			var hdr [5]byte
			if _, err := io.ReadFull(reader, hdr[:]); err != nil {
				return
			}
			subType := hdr[0]
			msgLen := binary.BigEndian.Uint32(hdr[1:5])
			if msgLen > dpMaxMsgSize {
				log.Printf("vnc[%s]: превышен лимит сообщения 249 (%d байт)", conn.RemoteAddr(), msgLen)
				return
			}
			body := make([]byte, msgLen)
			if msgLen > 0 {
				if _, err := io.ReadFull(reader, body); err != nil {
					return
				}
			}
			if subType == dpSubQuality {
				var q dpQualityMsg
				if err := json.Unmarshal(body, &q); err == nil {
					mode := "raw"
					if strings.EqualFold(q.Mode, "jpeg") {
						mode = "jpeg"
					} else if strings.EqualFold(q.Mode, "zlib") {
						mode = "zlib"
					}
					jq := q.JPEGQuality
					if jq < 20 {
						jq = 20
					} else if jq > 95 {
						jq = 95
					}
					iv := q.MinIntervalMs
					if iv < 40 {
						iv = 40
					} else if iv > 400 {
						iv = 400
					}
					stateMu.Lock()
					hasDPQuality = true
					qualityMode = mode
					jpegQuality = jq
					minIntervalMs = iv
					stateMu.Unlock()
					notifyUpdate(true)
					log.Printf("vnc[%s]: режим качества mode=%s jpegQ=%d interval=%dms", conn.RemoteAddr(), mode, jq, iv)
				}
			} else if subType == dpSubMonitorList {
				mons, active := desktop.ListMonitors()
				_ = writeDPMessage(dpSubMonitorState, dpMonitorStateResp{Active: active, Monitors: mons})
			} else if subType == dpSubMonitorSelect {
				var req dpMonitorSelectReq
				if err := json.Unmarshal(body, &req); err == nil {
					if _, _, sErr := desktop.SelectMonitor(req.Index); sErr != nil {
						mons, active := desktop.ListMonitors()
						_ = writeDPMessage(dpSubMonitorState, dpMonitorStateResp{Active: active, Monitors: mons, Error: sErr.Error()})
					} else {
						mons, active := desktop.ListMonitors()
						notifyUpdate(true)
						_ = writeDPMessage(dpSubMonitorState, dpMonitorStateResp{Active: active, Monitors: mons})
						log.Printf("vnc[%s]: выбран монитор index=%d (всего=%d)", conn.RemoteAddr(), active, len(mons))
					}
				}
			} else if subType == dpSubStatsToggle {
				var st dpStatsToggleMsg
				if err := json.Unmarshal(body, &st); err == nil {
					stateMu.Lock()
					statsEnabled = st.Enabled
					stateMu.Unlock()
				}
			} else if subType == dpSubLockScreen {
				if !verified.Capabilities.CanControl {
					_ = writeDPMessage(dpSubActionResult, dpActionResultMsg{Action: "lock", OK: false, Message: "Нет права управления."})
				} else if err := desktop.LockScreen(); err != nil {
					_ = writeDPMessage(dpSubActionResult, dpActionResultMsg{Action: "lock", OK: false, Message: err.Error()})
				} else {
					_ = writeDPMessage(dpSubActionResult, dpActionResultMsg{Action: "lock", OK: true, Message: "Экран заблокирован."})
					log.Printf("vnc[%s]: экран заблокирован оператором", conn.RemoteAddr())
				}
			} else if subType == dpSubReboot {
				if !verified.Capabilities.CanRestart {
					_ = writeDPMessage(dpSubActionResult, dpActionResultMsg{Action: "reboot", OK: false, Message: "Нет права перезагрузки в матрице доступа."})
				} else if err := desktop.RebootSystem(); err != nil {
					_ = writeDPMessage(dpSubActionResult, dpActionResultMsg{Action: "reboot", OK: false, Message: err.Error()})
				} else {
					_ = writeDPMessage(dpSubActionResult, dpActionResultMsg{Action: "reboot", OK: true, Message: "Команда перезагрузки отправлена (через 5 сек)."})
					log.Printf("vnc[%s]: перезагрузка инициирована оператором", conn.RemoteAddr())
				}
			} else if subType == dpSubSetPrivacy {
				var pv dpPrivacyMsg
				if !verified.Capabilities.CanControl {
					_ = writeDPMessage(dpSubActionResult, dpActionResultMsg{Action: "privacy", OK: false, Message: "Нет права управления."})
				} else if err := json.Unmarshal(body, &pv); err == nil {
					if err := desktop.SetLocalInputBlocked(pv.Enabled); err != nil {
						_ = writeDPMessage(dpSubActionResult, dpActionResultMsg{Action: "privacy", OK: false, Message: err.Error()})
					} else {
						indCtrl.SetLocked(pv.Enabled)
						msg := "Локальный ввод разблокирован."
						if pv.Enabled {
							msg = "Локальный ввод пользователя заблокирован."
						}
						_ = writeDPMessage(dpSubActionResult, dpActionResultMsg{Action: "privacy", OK: true, Message: msg})
					}
				}
			} else if subType == dpSubTypeText {
				var tt dpTypeTextMsg
				if !verified.Capabilities.CanControl {
					_ = writeDPMessage(dpSubActionResult, dpActionResultMsg{Action: "type_text", OK: false, Message: "Нет права управления."})
				} else if err := json.Unmarshal(body, &tt); err == nil && len(tt.Text) > 0 {
					n := typeUnicodeText(desktop, tt.Text, tt.PressEnter)
					stateMu.Lock()
					lastInputAt = time.Now()
					stateMu.Unlock()
					wakeSender()
					_ = writeDPMessage(dpSubActionResult, dpActionResultMsg{Action: "type_text", OK: true, Message: fmt.Sprintf("Введено символов: %d", n)})
				}
			} else {
				clipMgr.Handle(subType, body)
			}
		default:
			// Неизвестное сообщение — завершаем чтение корректно
			return
		}
	}
	log.Printf("vnc[%s]: сессия %s завершена", conn.RemoteAddr(), verified.SessionID)
}

func startVNCListener(
	ctx context.Context,
	cfg AgentConfig,
	dataDir string,
	httpClient *http.Client,
	wg *sync.WaitGroup,
) (string, error) {
	addr := fmt.Sprintf("0.0.0.0:%d", cfg.VNCPort)
	var (
		ln          net.Listener
		tlsCfg      *tls.Config
		fingerprint string
		err         error
	)

	if cfg.TLSEnabled {
		cert, fp, certErr := loadOrCreateTLSCert(dataDir)
		if certErr != nil {
			return "", fmt.Errorf("не удалось инициализировать TLS-сертификат: %w", certErr)
		}
		fingerprint = fp
		tlsCfg = &tls.Config{
			Certificates: []tls.Certificate{cert},
			MinVersion:   tls.VersionTLS13,
		}
	}
	ln, err = net.Listen("tcp", addr)
	if err != nil {
		return "", fmt.Errorf("не удалось открыть порт %s: %w", addr, err)
	}

	wg.Add(1)
	go func() {
		defer wg.Done()
		defer ln.Close()
		go func() {
			<-ctx.Done()
			_ = ln.Close()
		}()
		log.Printf("VNC-слушатель запущен на %s (TLS 1.3=%v, silent=%v, incomingOnly=%v)",
			addr, cfg.TLSEnabled, cfg.SilentMode, cfg.IncomingOnly)
		for {
			conn, acceptErr := ln.Accept()
			if acceptErr != nil {
				if ctx.Err() != nil {
					return
				}
				continue
			}
			if tc, ok := conn.(*net.TCPConn); ok {
				_ = tc.SetNoDelay(true)
			}
			if tlsCfg != nil {
				conn = tls.Server(conn, tlsCfg)
			}
			go handleVNCConnection(ctx, conn, httpClient, cfg)
		}
	}()

	return fingerprint, nil
}

func main() {
	configPath := flag.String("config", defaultConfigPath(), "Путь к agent.json")
	serverURL := flag.String("server", "", "URL сервера Дескпорт")
	groupCode := flag.String("group", "", "Код группы компьютеров")
	vncPort := flag.Int("port", 0, "TCP-порт VNC-агента (по умолчанию 5950)")
	interval := flag.Int("interval", 0, "Интервал heartbeat в секундах")
	caCertPath := flag.String("ca-cert", "", "Путь к корневому CA-сертификату (PEM)")
	insecure := flag.Bool("insecure", false, "Пропустить проверку TLS-сертификата (только для стенда)")
	setAdminPwd := flag.String("set-admin-password", "", "Установить локальный пароль настроек агента")
	checkAdminPwd := flag.String("check-admin-password", "", "Проверить локальный пароль настроек агента")
	checkServer := flag.Bool("check-server", false, "Проверить доступность сервера Дескпорт (/api/client/ping) и выйти")
	getConfig := flag.String("get-config", "", "Вывести значение поля из agent.json (serverUrl, groupCode, vncPort, insecureSkipVerify)")
	outFile := flag.String("out-file", "", "Записать результат в файл UTF-16LE с BOM (для установщика Windows)")
	installSvc := flag.Bool("install-service", false, "Сохранить конфигурацию, зарегистрировать и запустить службу Windows")
	uninstallSvc := flag.Bool("uninstall-service", false, "Остановить и удалить службу Windows")
	once := flag.Bool("once", false, "Отправить один heartbeat и выйти")
	serviceMode := flag.Bool("service", false, "Запуск в режиме системной службы (Windows SCM)")
	showID := flag.Bool("show-id", false, "Показать ID устройства и выйти")
	initConfig := flag.Bool("init-config", false, "Создать шаблон agent.json и выйти")
	showVersion := flag.Bool("version", false, "Показать версию")
	desktopHelper := flag.Bool("desktop-helper", false, "Внутренний режим захвата экрана в интерактивной сессии Windows")
	helperAddr := flag.String("helper-addr", "", "Адрес IPC службы для помощника рабочего стола")
	helperToken := flag.String("helper-token", "", "Токен авторизации помощника рабочего стола")
	sessionIndicator := flag.Bool("session-indicator", false, "Внутренний режим окна индикатора сеанса")
	indicatorIPC := flag.String("indicator-ipc", "", "Адрес IPC агента для окна индикатора")
	indicatorToken := flag.String("indicator-token", "", "Токен IPC окна индикатора")
	flag.Parse()

	if *desktopHelper {
		if err := runDesktopHelper(*helperAddr, *helperToken); err != nil {
			log.Printf("desktop-helper error: %v", err)
			os.Exit(1)
		}
		return
	}

	if *sessionIndicator {
		code := runIndicatorHelper(*indicatorIPC, *indicatorToken)
		if code != 0 {
			os.Exit(code)
		}
		return
	}

	if *showVersion {
		fmt.Printf("deskport-vnc-agent %s (%s/%s, %s, сборка %s)\n",
			Version, runtime.GOOS, runtime.GOARCH, archLabel(), BuildDate)
		return
	}

	cfg, err := loadConfig(*configPath)
	if err != nil {
		emitResult(*outFile, fmt.Sprintf("Ошибка чтения конфигурации: %v", err), true)
		os.Exit(1)
	}

	if *getConfig != "" {
		var val string
		switch *getConfig {
		case "serverUrl":
			val = cfg.ServerURL
		case "groupCode":
			val = cfg.GroupCode
		case "vncPort":
			val = fmt.Sprintf("%d", cfg.VNCPort)
		case "insecureSkipVerify":
			if cfg.InsecureSkipVerify {
				val = "1"
			} else {
				val = "0"
			}
		default:
			emitResult(*outFile, "Неизвестный параметр конфигурации", true)
			os.Exit(1)
		}
		if *outFile != "" {
			_ = writeUTF16File(*outFile, val)
		} else {
			fmt.Print(val)
		}
		return
	}

	dataDir := defaultDataDir()
	deviceID, err := loadOrCreateDeviceID(filepath.Join(dataDir, "device.id"))
	if err != nil {
		emitResult(*outFile, fmt.Sprintf("Не удалось получить ID устройства: %v", err), true)
		os.Exit(1)
	}
	if *showID {
		fmt.Println(deviceID)
		return
	}

	if *setAdminPwd != "" {
		cfg.AdminSettingsPasswordHash = hashAdminPassword(*setAdminPwd)
		if err := writeConfig(*configPath, cfg); err != nil {
			log.Fatalf("не удалось сохранить пароль: %v", err)
		}
		fmt.Println("Пароль локальных настроек агента обновлён.")
		return
	}
	if *checkAdminPwd != "" {
		if verifyAdminPassword(cfg, *checkAdminPwd) {
			fmt.Println("OK")
			return
		}
		fmt.Fprintln(os.Stderr, "Неверный пароль администратора настроек.")
		os.Exit(1)
	}

	explicitFlags := make(map[string]bool)
	flag.Visit(func(f *flag.Flag) {
		explicitFlags[f.Name] = true
	})

	if *serverURL != "" {
		cfg.ServerURL = *serverURL
	}
	if explicitFlags["group"] {
		cfg.GroupCode = *groupCode
	}
	if *vncPort >= 1 && *vncPort <= 65535 {
		cfg.VNCPort = *vncPort
	}
	if *interval >= 10 {
		cfg.HeartbeatIntervalS = *interval
	}
	if *caCertPath != "" {
		cfg.CACertPath = *caCertPath
	}
	if explicitFlags["insecure"] {
		cfg.InsecureSkipVerify = *insecure
	}

	if *uninstallSvc {
		if err := uninstallSystemService(); err != nil {
			emitResult(*outFile, fmt.Sprintf("Ошибка удаления службы: %v", err), true)
			os.Exit(1)
		}
		emitResult(*outFile, "Служба DeskportAgent остановлена и удалена. Правила брандмауэра очищены.", false)
		return
	}

	if *initConfig {
		if err := writeConfig(*configPath, cfg); err != nil {
			log.Fatalf("ошибка записи %s: %v", *configPath, err)
		}
		fmt.Printf("Конфигурация сохранена: %s\n", *configPath)
		return
	}

	if *installSvc {
		if err := writeConfig(*configPath, cfg); err != nil {
			emitResult(*outFile, fmt.Sprintf("Ошибка записи конфигурации %s: %v", *configPath, err), true)
			os.Exit(1)
		}
		fwStatus, svcErr := installSystemService(*configPath, cfg)
		if svcErr != nil {
			msg := fmt.Sprintf("Ошибка установки службы: %v", svcErr)
			if fwStatus != "" {
				msg = fwStatus + "\n" + msg
			}
			emitResult(*outFile, msg, true)
			os.Exit(1)
		}
		msg := fmt.Sprintf("OK: служба DeskportAgent зарегистрирована и запущена.\nID устройства: %s\nСервер: %s\nПорт VNC: %d",
			deviceID, cfg.ServerURL, cfg.VNCPort)
		if fwStatus != "" {
			msg += "\n" + fwStatus
		}
		emitResult(*outFile, msg, false)
		return
	}

	httpClient, err := buildHTTPClient(cfg)
	if err != nil {
		emitResult(*outFile, fmt.Sprintf("Ошибка настройки HTTP TLS: %v", err), true)
		os.Exit(1)
	}

	if *checkServer {
		checkCtx, cancel := context.WithTimeout(context.Background(), 12*time.Second)
		defer cancel()
		code, msg := checkServerConnection(checkCtx, httpClient, cfg)
		emitResult(*outFile, msg, code != 0)
		if code != 0 {
			os.Exit(code)
		}
		return
	}

	runAgent := func(ctx context.Context) error {
		var wg sync.WaitGroup
		var fingerprint string
		if !*once {
			var listenErr error
			fingerprint, listenErr = startVNCListener(ctx, cfg, dataDir, httpClient, &wg)
			if listenErr != nil {
				return fmt.Errorf("ошибка запуска VNC-агента: %w", listenErr)
			}
		}

		updater := newAgentUpdater(dataDir)
		log.Printf("Запуск Дескпорт VNC-агент %s (%s) · ID: %s · Порт: %d · Сервер: %s",
			Version, detectOSName(), deviceID, cfg.VNCPort, cfg.ServerURL)

		if offer, hbErr := sendHeartbeat(ctx, httpClient, cfg, deviceID, fingerprint, updater); hbErr != nil {
			log.Printf("предупреждение heartbeat: %v", hbErr)
			if *once {
				return hbErr
			}
		} else if !*once {
			updater.handleOffer(ctx, httpClient, cfg, offer)
		}
		if *once {
			return nil
		}

		ticker := time.NewTicker(time.Duration(cfg.HeartbeatIntervalS) * time.Second)
		defer ticker.Stop()

		for {
			select {
			case <-ctx.Done():
				log.Println("Остановка VNC-агента Дескпорт...")
				wg.Wait()
				return nil
			case <-ticker.C:
				if offer, hbErr := sendHeartbeat(ctx, httpClient, cfg, deviceID, fingerprint, updater); hbErr != nil {
					log.Printf("ошибка heartbeat: %v", hbErr)
				} else {
					updater.handleOffer(ctx, httpClient, cfg, offer)
				}
			}
		}
	}

	if !*once && (runtime.GOOS == "windows" || *serviceMode) {
		var logFile *os.File
		handled, svcErr := runAsSystemService("DeskportAgent", func(ctx context.Context) error {
			if f, fErr := openServiceLogFile(dataDir); fErr == nil && f != nil {
				logFile = f
				log.SetOutput(f)
				defer func() {
					_ = f.Close()
				}()
			}
			return runAgent(ctx)
		})
		if handled {
			if svcErr != nil {
				if logFile != nil {
					log.Printf("служба завершилась с ошибкой: %v", svcErr)
				}
				os.Exit(1)
			}
			return
		}
		if svcErr != nil {
			log.Fatalf("ошибка запуска службы Windows: %v", svcErr)
		}
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	if err := runAgent(ctx); err != nil {
		log.Fatalf("%v", err)
	}
}
