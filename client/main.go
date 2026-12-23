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
	"strings"
	"sync"
	"syscall"
	"time"
	"unicode/utf16"
)

// Значения, задаваемые при сборке через -ldflags в Docker.
var (
	Version          = "2.0.0"
	BuildDate        = "dev"
	DefaultServerURL = "https://deskport.corp.local"
	DefaultVNCPort   = "5950"
	DefaultGroupCode = ""
)

const rfbVersion = "RFB 003.008\n"

type AgentConfig struct {
	ServerURL                 string `json:"serverUrl"`
	EnrollmentToken           string `json:"enrollmentToken"`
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
}

type HeartbeatResponse struct {
	OK         bool   `json:"ok"`
	Action     string `json:"action"`
	DeviceID   string `json:"deviceId"`
	GroupCode  string `json:"groupCode,omitempty"`
	Status     string `json:"status"`
	ServerTime string `json:"serverTime"`
	Error      string `json:"error,omitempty"`
}

type ServerPingResponse struct {
	OK                   bool   `json:"ok"`
	Service              string `json:"service"`
	EnrollmentConfigured bool   `json:"enrollmentConfigured"`
	TokenValid           *bool  `json:"tokenValid,omitempty"`
	ServerTime           string `json:"serverTime"`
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

func defaultVNCPortInt() int {
	var p int
	_, _ = fmt.Sscanf(DefaultVNCPort, "%d", &p)
	if p < 1 || p > 65535 {
		return 5950
	}
	return p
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
		ServerURL:          DefaultServerURL,
		GroupCode:          DefaultGroupCode,
		VNCPort:            defaultVNCPortInt(),
		SilentMode:         true,
		IncomingOnly:       true,
		TLSEnabled:         true,
		HeartbeatIntervalS: 60,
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
) error {
	hostname, err := os.Hostname()
	if err != nil || strings.TrimSpace(hostname) == "" {
		hostname = "unknown-host"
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
	}

	body, err := json.Marshal(payload)
	if err != nil {
		return err
	}
	endpoint := strings.TrimRight(cfg.ServerURL, "/") + "/api/client/heartbeat"
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(body))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("User-Agent", fmt.Sprintf("DeskportVNCAgent/%s (%s/%s)", Version, runtime.GOOS, runtime.GOARCH))
	if cfg.EnrollmentToken != "" {
		req.Header.Set("Authorization", "Bearer "+cfg.EnrollmentToken)
	}

	resp, err := client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()

	respBody, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
	if resp.StatusCode >= 300 {
		return fmt.Errorf("HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(respBody)))
	}

	var parsed HeartbeatResponse
	if err := json.Unmarshal(respBody, &parsed); err == nil && parsed.OK {
		log.Printf("heartbeat OK: deviceId=%s ip=%s port=%d action=%s group=%s",
			deviceID, payload.IPAddress, cfg.VNCPort, parsed.Action, parsed.GroupCode)
	}
	return nil
}

// checkServerConnection проверяет доступность сервера Дескпорт (/api/client/ping) и, если задан токен, его валидность.
// Возвращает код выхода: 0 — успешно, 1 — сервер недоступен/ошибка, 2 — сервер доступен, но токен неверный.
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
	if cfg.EnrollmentToken != "" {
		req.Header.Set("Authorization", "Bearer "+cfg.EnrollmentToken)
	}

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

	if ping.TokenValid != nil && !*ping.TokenValid {
		if !ping.EnrollmentConfigured {
			return 2, fmt.Sprintf("Сервер %s доступен (%s), но на сервере не задан AGENT_ENROLLMENT_TOKEN.", rawURL, elapsed)
		}
		return 2, fmt.Sprintf("Сервер %s доступен (%s), но указанный токен регистрации недействителен.", rawURL, elapsed)
	}

	if ping.TokenValid != nil && *ping.TokenValid {
		return 0, fmt.Sprintf("OK: сервер %s доступен (%s), токен регистрации подтверждён.", rawURL, elapsed)
	}
	if !ping.EnrollmentConfigured {
		return 0, fmt.Sprintf("OK: сервер %s доступен (%s). Внимание: на сервере не задан AGENT_ENROLLMENT_TOKEN.", rawURL, elapsed)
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
	if cfg.EnrollmentToken != "" {
		req.Header.Set("Authorization", "Bearer "+cfg.EnrollmentToken)
	}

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

func encodeRectJPEG(srcBGRA []byte, srcW, x0, y0, rectW, rectH, quality int, img *image.RGBA, buf *bytes.Buffer) (*image.RGBA, []byte, error) {
	if quality < 20 {
		quality = 20
	} else if quality > 95 {
		quality = 95
	}
	if img == nil || img.Bounds().Dx() != rectW || img.Bounds().Dy() != rectH {
		img = image.NewRGBA(image.Rect(0, 0, rectW, rectH))
	}
	pix := img.Pix
	for row := 0; row < rectH; row++ {
		sOff := ((y0+row)*srcW + x0) * 4
		dOff := row * img.Stride
		for x := 0; x < rectW; x++ {
			pix[dOff+0] = srcBGRA[sOff+2] // R
			pix[dOff+1] = srcBGRA[sOff+1] // G
			pix[dOff+2] = srcBGRA[sOff+0] // B
			pix[dOff+3] = 0xFF
			sOff += 4
			dOff += 4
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

	if verified.Capabilities.RequireApproval || !cfg.SilentMode {
		log.Printf("vnc[%s]: сессия %s ожидает подтверждения пользователя (requireApproval=%v, localSilentMode=%v)",
			conn.RemoteAddr(), verified.SessionID, verified.Capabilities.RequireApproval, cfg.SilentMode)
		operatorLabel := strings.TrimSpace(verified.OperatorDisplayName)
		if operatorLabel != "" && !strings.EqualFold(operatorLabel, verified.OperatorUsername) {
			operatorLabel = fmt.Sprintf("%s (%s)", operatorLabel, verified.OperatorUsername)
		} else if operatorLabel == "" {
			operatorLabel = verified.OperatorUsername
		}
		_ = conn.SetDeadline(time.Now().Add(45 * time.Second))
		approved, reason := requestUserApproval(ctx, operatorLabel, verified.Capabilities.CanControl, 30*time.Second)
		if !approved {
			log.Printf("vnc[%s]: сессия %s отклонена (%s)", conn.RemoteAddr(), verified.SessionID, reason)
			return
		}
		log.Printf("vnc[%s]: сессия %s разрешена пользователем", conn.RemoteAddr(), verified.SessionID)
	}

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

	sessCtx, sessCancel := context.WithCancel(ctx)
	defer sessCancel()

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
		rfbQualityLevel  = 6
		rfbCompressLevel = 2
		qualityMode      = "raw"
		jpegQuality      = 75
		minIntervalMs    = 40
		pendingFull    bool
		pendingInc     bool
		cursorX        int
		cursorY        int
		hasCursor      bool
		lastInputAt    time.Time
		updateCh       = make(chan struct{}, 1)
		senderWG       sync.WaitGroup
	)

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
			idlePoll           = 45 * time.Millisecond
		)

		var (
			curFrame     []byte
			prevFrame    []byte
			encBuf       []byte
			jpgImg       *image.RGBA
			jpgBuf       bytes.Buffer
			zStreamBuf   bytes.Buffer
			zStream      *zlib.Writer
			zRectBuf     bytes.Buffer
			tightHdrBuf  [4]byte
			curW         = fbW
			curH         = fbH
			prevW        int
			prevH        int
			lastFullSend time.Time
			lastFastSend time.Time
			lastCursorX  int
			lastCursorY  int
			hasLastCur   bool
		)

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
				curX := cursorX
				curY := cursorY
				curHasCursor := hasCursor
				inputAt := lastInputAt
				pendingFull = false
				pendingInc = false
				stateMu.Unlock()

				now := time.Now()
				fullInterval := time.Duration(activeIntervalMs) * time.Millisecond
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
							timer := time.NewTimer(wait)
							select {
							case <-sessCtx.Done():
								timer.Stop()
								return
							case <-timer.C:
							}
						}
					} else {
						wait := time.Until(lastFullSend.Add(fullInterval))
						if wait > 0 {
							timer := time.NewTimer(wait)
							select {
							case <-sessCtx.Done():
								timer.Stop()
								return
							case <-timer.C:
							case <-updateCh:
								// Немедленное пробуждение при вводе пользователя или запросе полного кадра
								timer.Stop()
								continue
							}
						}
					}
				}

				frame, w, h, capErr := desktop.CaptureBGRA(curFrame)
				if capErr != nil {
					log.Printf("vnc[%s]: ошибка захвата экрана: %v", conn.RemoteAddr(), capErr)
					select {
					case <-sessCtx.Done():
						return
					case <-time.After(250 * time.Millisecond):
						if wantFull {
							stateMu.Lock()
							pendingFull = true
							stateMu.Unlock()
						}
						continue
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
				} else {
					bandHeight := 64
					if wantJPEG || wantZlib {
						bandHeight = 128
					}
					rects = make([]dirtyRect, 0, (sendH+bandHeight-1)/bandHeight)
					for y0 := 0; y0 < sendH; y0 += bandHeight {
						rows := bandHeight
						if y0+rows > sendH {
							rows = sendH - y0
						}
						if wantFull {
							rects = append(rects, dirtyRect{x: 0, y: y0, w: sendW, h: rows})
							continue
						}
						if dr, changed := findDirtyRectInBox(curFrame, prevFrame, stride, 0, y0, sendW, rows); changed {
							rects = append(rects, dr)
						}
					}
					if curHasCursor {
						lastCursorX, lastCursorY, hasLastCur = curX, curY, true
					}
				}

				if len(rects) == 0 {
					pollWait := idlePoll
					if doFastOnly {
						lastFastSend = nowAfterCap
						pollWait = cursorFastInterval
					} else if !inputAt.IsZero() && nowAfterCap.Sub(inputAt) < time.Second {
						pollWait = activeIdlePoll
					}
					select {
					case <-sessCtx.Done():
						return
					case <-time.After(pollWait):
						// Продолжаем ждать изменения экрана для текущего incremental-запроса
						continue
					}
				}

				var hdr [4]byte
				hdr[0] = 0 // FramebufferUpdate
				hdr[1] = 0 // padding
				binary.BigEndian.PutUint16(hdr[2:4], uint16(len(rects)))

				writeMu.Lock()
				_, wErr := conn.Write(hdr[:])
				if wErr == nil {
					var rectHdr [12]byte
					var lenHdr [4]byte
					for _, r := range rects {
						binary.BigEndian.PutUint16(rectHdr[0:2], uint16(r.x))
						binary.BigEndian.PutUint16(rectHdr[2:4], uint16(r.y))
						binary.BigEndian.PutUint16(rectHdr[4:6], uint16(r.w))
						binary.BigEndian.PutUint16(rectHdr[6:8], uint16(r.h))
						if wantJPEG {
							var jpgBytes []byte
							var jErr error
							jpgImg, jpgBytes, jErr = encodeRectJPEG(curFrame, w, r.x, r.y, r.w, r.h, activeJPEGQ, jpgImg, &jpgBuf)
							if jErr == nil && len(jpgBytes) > 0 {
								if hasDPJPEG {
									binary.BigEndian.PutUint32(rectHdr[8:12], uint32(dpEncJPEG))
									if _, wErr = conn.Write(rectHdr[:]); wErr != nil {
										break
									}
									binary.BigEndian.PutUint32(lenHdr[:], uint32(len(jpgBytes)))
									if _, wErr = conn.Write(lenHdr[:]); wErr != nil {
										break
									}
									if _, wErr = conn.Write(jpgBytes); wErr != nil {
										break
									}
									continue
								} else if hasTight && len(jpgBytes) <= 0x3FFFFF {
									// Стандартный RFB Tight (код 7) с JPEG subencoding (0x90) и compact length (1–3 байта)
									binary.BigEndian.PutUint32(rectHdr[8:12], uint32(rfbEncTight))
									if _, wErr = conn.Write(rectHdr[:]); wErr != nil {
										break
									}
									tHdr := appendTightCompactLen(append(tightHdrBuf[:0], 0x90), len(jpgBytes))
									if _, wErr = conn.Write(tHdr); wErr != nil {
										break
									}
									if _, wErr = conn.Write(jpgBytes); wErr != nil {
										break
									}
									continue
								}
							}
						}

						encBuf = encodeRectPixels(curFrame, w, r.x, r.y, r.w, r.h, activePF, encBuf)
						if activePF.bpp == 32 && (hasDPZlib || hasStdZlib) {
							if hasDPZlib {
								zRectBuf.Reset()
								zw, zErr := zlib.NewWriterLevel(&zRectBuf, zlib.BestSpeed)
								if zErr == nil {
									_, zErr = zw.Write(encBuf)
									if cErr := zw.Close(); zErr == nil {
										zErr = cErr
									}
								}
								if zErr == nil && zRectBuf.Len() > 0 && zRectBuf.Len() < len(encBuf) {
									binary.BigEndian.PutUint32(rectHdr[8:12], uint32(dpEncZlib))
									if _, wErr = conn.Write(rectHdr[:]); wErr != nil {
										break
									}
									binary.BigEndian.PutUint32(lenHdr[:], uint32(zRectBuf.Len()))
									if _, wErr = conn.Write(lenHdr[:]); wErr != nil {
										break
									}
									if _, wErr = conn.Write(zRectBuf.Bytes()); wErr != nil {
										break
									}
									continue
								}
							} else if hasStdZlib {
								if zStream == nil {
									zStream, _ = zlib.NewWriterLevel(&zStreamBuf, zlib.BestSpeed)
								}
								if zStream != nil {
									zStreamBuf.Reset()
									if _, zErr := zStream.Write(encBuf); zErr != nil {
										wErr = zErr
										break
									}
									if zErr := zStream.Flush(); zErr != nil {
										wErr = zErr
										break
									}
									binary.BigEndian.PutUint32(rectHdr[8:12], uint32(rfbEncZlib))
									if _, wErr = conn.Write(rectHdr[:]); wErr != nil {
										break
									}
									binary.BigEndian.PutUint32(lenHdr[:], uint32(zStreamBuf.Len()))
									if _, wErr = conn.Write(lenHdr[:]); wErr != nil {
										break
									}
									if _, wErr = conn.Write(zStreamBuf.Bytes()); wErr != nil {
										break
									}
									continue
								}
							}
						}

						binary.BigEndian.PutUint32(rectHdr[8:12], 0) // Raw encoding
						if _, wErr = conn.Write(rectHdr[:]); wErr != nil {
							break
						}
						if _, wErr = conn.Write(encBuf); wErr != nil {
							break
						}
					}
				}
				writeMu.Unlock()
				if wErr != nil {
					_ = conn.Close()
					return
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
				lastFastSend = sentAt
				if !doFastOnly {
					lastFullSend = sentAt
				}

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
		fingerprint string
		err         error
	)

	if cfg.TLSEnabled {
		cert, fp, certErr := loadOrCreateTLSCert(dataDir)
		if certErr != nil {
			return "", fmt.Errorf("не удалось инициализировать TLS-сертификат: %w", certErr)
		}
		fingerprint = fp
		tlsCfg := &tls.Config{
			Certificates: []tls.Certificate{cert},
			MinVersion:   tls.VersionTLS13,
		}
		ln, err = tls.Listen("tcp", addr, tlsCfg)
	} else {
		ln, err = net.Listen("tcp", addr)
	}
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
			go handleVNCConnection(ctx, conn, httpClient, cfg)
		}
	}()

	return fingerprint, nil
}

func main() {
	configPath := flag.String("config", defaultConfigPath(), "Путь к agent.json")
	serverURL := flag.String("server", "", "URL сервера Дескпорт")
	token := flag.String("token", "", "Токен AGENT_ENROLLMENT_TOKEN")
	groupCode := flag.String("group", "", "Код группы компьютеров")
	vncPort := flag.Int("port", 0, "TCP-порт VNC-агента (по умолчанию 5950)")
	interval := flag.Int("interval", 0, "Интервал heartbeat в секундах")
	caCertPath := flag.String("ca-cert", "", "Путь к корневому CA-сертификату (PEM)")
	insecure := flag.Bool("insecure", false, "Пропустить проверку TLS-сертификата (только для стенда)")
	setAdminPwd := flag.String("set-admin-password", "", "Установить локальный пароль настроек агента")
	checkAdminPwd := flag.String("check-admin-password", "", "Проверить локальный пароль настроек агента")
	checkServer := flag.Bool("check-server", false, "Проверить доступность сервера Дескпорт (/api/client/ping) и выйти")
	getConfig := flag.String("get-config", "", "Вывести значение поля из agent.json (serverUrl, enrollmentToken, groupCode, vncPort, insecureSkipVerify)")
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
	flag.Parse()

	if *desktopHelper {
		if err := runDesktopHelper(*helperAddr, *helperToken); err != nil {
			log.Printf("desktop-helper error: %v", err)
			os.Exit(1)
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
		case "enrollmentToken":
			val = cfg.EnrollmentToken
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
	if explicitFlags["token"] {
		cfg.EnrollmentToken = *token
	} else if envTok := strings.TrimSpace(os.Getenv("DESKPORT_AGENT_TOKEN")); envTok != "" && cfg.EnrollmentToken == "" {
		cfg.EnrollmentToken = envTok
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

		log.Printf("Запуск Дескпорт VNC-агент %s (%s) · ID: %s · Порт: %d · Сервер: %s",
			Version, detectOSName(), deviceID, cfg.VNCPort, cfg.ServerURL)

		if hbErr := sendHeartbeat(ctx, httpClient, cfg, deviceID, fingerprint); hbErr != nil {
			log.Printf("предупреждение heartbeat: %v", hbErr)
			if *once {
				return hbErr
			}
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
				if hbErr := sendHeartbeat(ctx, httpClient, cfg, deviceID, fingerprint); hbErr != nil {
					log.Printf("ошибка heartbeat: %v", hbErr)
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
