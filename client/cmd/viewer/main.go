package main

import (
	"bufio"
	"bytes"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/http/cookiejar"
	"net/url"
	"os"
	"runtime"
	"strings"
	"time"
)

var (
	Version                   = "2.0.0.2"
	DefaultServerURL          = "https://deskport.corp.local"
	DefaultInsecureSkipVerify = "false"
)

type Peer struct {
	ID              int    `json:"id"`
	DeviceID        string `json:"deviceId"`
	Hostname        string `json:"hostname"`
	OS              string `json:"os"`
	IPAddress       string `json:"ipAddress"`
	UserFullName    string `json:"userFullName"`
	InventoryNumber string `json:"inventoryNumber"`
	ClientVersion   string `json:"clientVersion"`
	VNCPort         int    `json:"vncPort"`
	Status          string `json:"status"`
	SilentMode      bool   `json:"silentMode"`
	CertFingerprint string  `json:"certFingerprint"`
	IsFavorite      bool    `json:"isFavorite"`
	VisitCount      int     `json:"visitCount"`
	LastVisitedAt   *string `json:"lastVisitedAt"`
	Capabilities    struct {
		CanControl      bool `json:"canControl"`
		CanClipboard    bool `json:"canClipboard"`
		CanFileTransfer bool `json:"canFileTransfer"`
		CanRestart      bool `json:"canRestart"`
		RequireApproval bool `json:"requireApproval"`
	} `json:"capabilities"`
}

type SessionResponse struct {
	SessionID string `json:"sessionId"`
	Ticket    string `json:"ticket"`
	Target    struct {
		DeviceID        string `json:"deviceId"`
		Hostname        string `json:"hostname"`
		IPAddress       string `json:"ipAddress"`
		VNCPort         int    `json:"vncPort"`
		CertFingerprint string `json:"certFingerprint"`
	} `json:"target"`
	Capabilities struct {
		CanControl      bool `json:"canControl"`
		CanClipboard    bool `json:"canClipboard"`
		CanFileTransfer bool `json:"canFileTransfer"`
		CanRestart      bool `json:"canRestart"`
		RequireApproval bool `json:"requireApproval"`
	} `json:"capabilities"`
}

func newHTTPClient(insecure bool) *http.Client {
	jar, _ := cookiejar.New(nil)
	return &http.Client{
		Jar:     jar,
		Timeout: 15 * time.Second,
		Transport: &http.Transport{
			TLSClientConfig: &tls.Config{
				MinVersion:         tls.VersionTLS12,
				InsecureSkipVerify: insecure, //nolint:gosec // только для стендов без доверенного CA
			},
		},
	}
}

func login(client *http.Client, serverURL, username, password string) error {
	payload, _ := json.Marshal(map[string]string{
		"username": username,
		"password": password,
	})
	req, err := http.NewRequest(
		http.MethodPost,
		strings.TrimRight(serverURL, "/")+"/api/auth/login",
		bytes.NewReader(payload),
	)
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-Requested-With", "XMLHttpRequest")
	resp, err := client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode >= 300 {
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 1024))
		return fmt.Errorf("ошибка входа (HTTP %d): %s", resp.StatusCode, strings.TrimSpace(string(body)))
	}
	return nil
}

func filterPeers(peers []Peer, query string) []Peer {
	q := strings.ToLower(strings.TrimSpace(query))
	if q == "" {
		return peers
	}
	qCompact := strings.ReplaceAll(q, " ", "")
	out := make([]Peer, 0, len(peers))
	for _, p := range peers {
		idCompact := strings.ToLower(strings.ReplaceAll(p.DeviceID, " ", ""))
		if strings.Contains(strings.ToLower(p.UserFullName), q) ||
			strings.Contains(strings.ToLower(p.InventoryNumber), q) ||
			strings.Contains(strings.ToLower(p.IPAddress), q) ||
			strings.Contains(strings.ToLower(p.Hostname), q) ||
			strings.Contains(strings.ToLower(p.DeviceID), q) ||
			(qCompact != "" && strings.Contains(idCompact, qCompact)) {
			out = append(out, p)
		}
	}
	return out
}

func listPeers(client *http.Client, serverURL, query string) ([]Peer, error) {
	endpoint := strings.TrimRight(serverURL, "/") + "/api/vnc/peers"
	trimmed := strings.TrimSpace(query)
	if trimmed != "" {
		endpoint += "?q=" + url.QueryEscape(trimmed)
	}
	req, err := http.NewRequest(http.MethodGet, endpoint, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("X-Requested-With", "XMLHttpRequest")
	resp, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode >= 300 {
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 1024))
		return nil, fmt.Errorf("ошибка получения списка узлов (HTTP %d): %s", resp.StatusCode, strings.TrimSpace(string(body)))
	}
	var out struct {
		Peers []Peer `json:"peers"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&out); err != nil {
		return nil, err
	}
	return filterPeers(out.Peers, trimmed), nil
}

func setPeerFavorite(client *http.Client, serverURL, deviceCode string, favorite bool) (bool, error) {
	payload, _ := json.Marshal(map[string]any{
		"deviceCode": deviceCode,
		"favorite":   favorite,
	})
	req, err := http.NewRequest(
		http.MethodPost,
		strings.TrimRight(serverURL, "/")+"/api/vnc/peers/favorite",
		bytes.NewReader(payload),
	)
	if err != nil {
		return false, err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-Requested-With", "XMLHttpRequest")
	resp, err := client.Do(req)
	if err != nil {
		return false, err
	}
	defer resp.Body.Close()
	if resp.StatusCode >= 300 {
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 1024))
		return false, fmt.Errorf("ошибка обновления избранного (HTTP %d): %s", resp.StatusCode, strings.TrimSpace(string(body)))
	}
	var out struct {
		OK         bool `json:"ok"`
		IsFavorite bool `json:"isFavorite"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&out); err != nil {
		return false, err
	}
	return out.IsFavorite, nil
}

func printPeers(peers []Peer) {
	if len(peers) == 0 {
		fmt.Println("Компьютеры по заданному запросу не найдены.")
		return
	}
	fmt.Printf("%-12s %-20s %-20s %-14s %-28s %s\n",
		"ID", "ХОСТ", "IP:ПОРТ", "ИНВ. №", "ФИО ПОЛЬЗОВАТЕЛЯ", "СТАТУС")
	for _, p := range peers {
		inv := p.InventoryNumber
		if inv == "" {
			inv = "—"
		}
		fio := p.UserFullName
		if fio == "" {
			fio = "—"
		}
		fmt.Printf("%-12s %-20s %-20s %-14s %-28s [%s]\n",
			p.DeviceID, p.Hostname, fmt.Sprintf("%s:%d", p.IPAddress, p.VNCPort), inv, fio, p.Status)
	}
}

func requestSession(client *http.Client, serverURL, deviceID string) (*SessionResponse, error) {
	return requestSessionWithTransport(client, serverURL, deviceID, "desktop")
}

func requestSessionWithTransport(client *http.Client, serverURL, deviceID, transport string) (*SessionResponse, error) {
	payload, _ := json.Marshal(map[string]string{
		"deviceCode": deviceID,
		"transport":  transport,
	})
	req, err := http.NewRequest(
		http.MethodPost,
		strings.TrimRight(serverURL, "/")+"/api/vnc/sessions",
		bytes.NewReader(payload),
	)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-Requested-With", "XMLHttpRequest")
	resp, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode >= 300 {
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 1024))
		return nil, fmt.Errorf("доступ запрещён или ошибка (HTTP %d): %s", resp.StatusCode, strings.TrimSpace(string(body)))
	}
	var session SessionResponse
	if err := json.NewDecoder(resp.Body).Decode(&session); err != nil {
		return nil, err
	}
	return &session, nil
}

func reportSession(client *http.Client, serverURL, sessionID, status string, bytesTransferred int64, reason string) {
	payload, _ := json.Marshal(map[string]any{
		"status":           status,
		"bytesTransferred": bytesTransferred,
		"reason":           reason,
	})
	req, err := http.NewRequest(
		http.MethodPost,
		strings.TrimRight(serverURL, "/")+"/api/vnc/sessions/"+sessionID+"/report",
		bytes.NewReader(payload),
	)
	if err != nil {
		return
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-Requested-With", "XMLHttpRequest")
	resp, err := client.Do(req)
	if err == nil {
		_ = resp.Body.Close()
	}
}

func normalizeHexFingerprint(expected string) string {
	s := strings.ToLower(strings.TrimSpace(expected))
	s = strings.TrimPrefix(s, "sha-256:")
	s = strings.TrimPrefix(s, "sha256:")
	var b strings.Builder
	b.Grow(len(s))
	for i := 0; i < len(s); i++ {
		c := s[i]
		if (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') {
			b.WriteByte(c)
		}
	}
	return strings.ToUpper(b.String())
}

func verifyFingerprint(expected string) func([][]byte, [][]*x509.Certificate) error {
	norm := normalizeHexFingerprint(expected)
	return func(rawCerts [][]byte, _ [][]*x509.Certificate) error {
		if len(rawCerts) == 0 {
			return errors.New("агент не предоставил TLS-сертификат")
		}
		sum := sha256.Sum256(rawCerts[0])
		actual := strings.ToUpper(hex.EncodeToString(sum[:]))
		if norm != "" && actual != norm {
			return fmt.Errorf("несовпадение отпечатка сертификата (ожидался %s, получен %s)", norm, actual)
		}
		return nil
	}
}

func main() {
	serverURL := flag.String("server", DefaultServerURL, "URL сервера Дескпорт")
	username := flag.String("user", "", "Логин оператора (CLI-режим)")
	password := flag.String("password", "", "Пароль оператора (лучше задавать через DESKPORT_PASSWORD)")
	listFlag := flag.Bool("list", false, "Показать разрешённые рабочие станции (CLI-режим)")
	searchQuery := flag.String("search", "", "Поиск по ФИО, IP-адресу, имени хоста или инвентарному номеру (CLI-режим)")
	connectID := flag.String("connect", "", "Проверить прямое TLS 1.3 + тикет + RFB 3.8 подключение по ID (CLI-тест)")
	defaultInsecure := false
	switch strings.ToLower(strings.TrimSpace(DefaultInsecureSkipVerify)) {
	case "1", "true", "yes", "on":
		defaultInsecure = true
	}
	insecure := flag.Bool("insecure", defaultInsecure, "Пропустить проверку CA-сертификата API (для стенда)")
	guiFlag := flag.Bool("gui", false, "Запустить графический интерфейс просмотрщика (по умолчанию при запуске без CLI-флагов)")
	cliFlag := flag.Bool("cli", false, "Принудительно использовать консольный режим")
	installMenu := flag.Bool("install-menu", false, "Добавить ярлык «Дескпорт» в меню «Интернет» (~/.local/share/applications)")
	showVersion := flag.Bool("version", false, "Показать версию, ОС и архитектуру сборки")
	flag.Parse()

	if *showVersion {
		fmt.Printf("deskport-vnc-viewer %s (%s/%s)\n", Version, runtime.GOOS, runtime.GOARCH)
		return
	}

	if *installMenu {
		p, err := installUserDesktopMenu()
		if err != nil {
			log.Fatalf("не удалось добавить ярлык в меню: %v", err)
		}
		fmt.Printf("Ярлык «Дескпорт» добавлен в меню «Интернет»: %s\n", p)
		return
	}

	wantsCLI := *cliFlag || *username != "" || *listFlag || strings.TrimSpace(*searchQuery) != "" || *connectID != ""
	if *guiFlag || !wantsCLI {
		if err := runGUI(*serverURL, *insecure); err != nil {
			log.Fatalf("ошибка запуска графического просмотрщика: %v", err)
		}
		return
	}

	if *username == "" {
		log.Fatalf("укажите --user (или запустите без параметров для открытия графического интерфейса)")
	}
	pwd := *password
	if pwd == "" {
		pwd = os.Getenv("DESKPORT_PASSWORD")
	}
	if pwd == "" {
		fmt.Fprint(os.Stderr, "Пароль оператора: ")
		r := bufio.NewReader(os.Stdin)
		line, _ := r.ReadString('\n')
		pwd = strings.TrimSpace(line)
	}

	client := newHTTPClient(*insecure)
	if err := login(client, *serverURL, *username, pwd); err != nil {
		log.Fatalf("%v", err)
	}

	if *listFlag || strings.TrimSpace(*searchQuery) != "" {
		peers, err := listPeers(client, *serverURL, *searchQuery)
		if err != nil {
			log.Fatalf("%v", err)
		}
		printPeers(peers)
		return
	}

	if *connectID == "" {
		fmt.Fprint(os.Stderr, "Поиск (ФИО, IP, имя хоста, инв. № — Enter для всех): ")
		r := bufio.NewReader(os.Stdin)
		q, _ := r.ReadString('\n')
		peers, err := listPeers(client, *serverURL, strings.TrimSpace(q))
		if err != nil {
			log.Fatalf("%v", err)
		}
		printPeers(peers)
		return
	}

	session, err := requestSession(client, *serverURL, *connectID)
	if err != nil {
		log.Fatalf("%v", err)
	}

	addr := fmt.Sprintf("%s:%d", session.Target.IPAddress, session.Target.VNCPort)
	log.Printf("Прямое TLS 1.3 подключение к %s (%s) · session=%s", session.Target.Hostname, addr, session.SessionID)

	conn, err := tls.Dial("tcp", addr, &tls.Config{
		MinVersion:            tls.VersionTLS13,
		InsecureSkipVerify:    true, // проверка выполняется через VerifyPeerCertificate pinning
		VerifyPeerCertificate: verifyFingerprint(session.Target.CertFingerprint),
	})
	if err != nil {
		reportSession(client, *serverURL, session.SessionID, "failed", 0, err.Error())
		log.Fatalf("не удалось установить TLS-соединение с %s: %v", addr, err)
	}
	defer conn.Close()

	if _, err := fmt.Fprintf(conn, "DESKPORT-TICKET %s\n", session.Ticket); err != nil {
		reportSession(client, *serverURL, session.SessionID, "failed", 0, err.Error())
		log.Fatalf("ошибка отправки билета: %v", err)
	}

	greeting := make([]byte, 12)
	if _, err := io.ReadFull(conn, greeting); err != nil {
		reportSession(client, *serverURL, session.SessionID, "failed", 0, err.Error())
		log.Fatalf("агент отклонил билет или закрыл соединение: %v", err)
	}

	log.Printf("Получен RFB заголовок: %s (control=%v, clipboard=%v)",
		strings.TrimSpace(string(greeting)), session.Capabilities.CanControl, session.Capabilities.CanClipboard)
	reportSession(client, *serverURL, session.SessionID, "active", int64(len(greeting)), "")

	// Отправляем согласование версии RFB 3.8 и закрываем тестовую сессию.
	_, _ = conn.Write(greeting)
	reportSession(client, *serverURL, session.SessionID, "closed", int64(len(greeting)*2), "")
	log.Printf("Тестовое рукопожатие RFB 3.8 завершено (сессия %s). Для интерактивной работы запустите без флага --cli.", session.SessionID)
}
