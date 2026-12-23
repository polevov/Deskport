package main

import (
	"context"
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"crypto/subtle"
	"crypto/tls"
	_ "embed"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"
)

//go:embed ui.html
var embeddedUIHTML []byte

//go:embed deskport-viewer.svg
var embeddedIconSVG []byte

//go:embed deskport-viewer.ico
var embeddedIconICO []byte

type viewerPrefs struct {
	ServerURL        string `json:"serverUrl"`
	Username         string `json:"username"`
	Insecure         bool   `json:"insecure"`
	RememberPassword bool   `json:"rememberPassword,omitempty"`
	PasswordEnc      string `json:"passwordEnc,omitempty"`
}

func viewerKeyPath() string {
	return filepath.Join(viewerConfigDir(), "viewer.key")
}

func loadOrCreateViewerKey() ([]byte, error) {
	keyPath := viewerKeyPath()
	if raw, err := os.ReadFile(keyPath); err == nil {
		if key, decErr := hex.DecodeString(strings.TrimSpace(string(raw))); decErr == nil && len(key) == 32 {
			return key, nil
		}
	}
	key := make([]byte, 32)
	if _, err := rand.Read(key); err != nil {
		return nil, err
	}
	dir := viewerConfigDir()
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, err
	}
	if err := os.WriteFile(keyPath, []byte(hex.EncodeToString(key)), 0o600); err != nil {
		return nil, err
	}
	return key, nil
}

func encryptViewerSecret(plaintext string) (string, error) {
	if plaintext == "" {
		return "", nil
	}
	key, err := loadOrCreateViewerKey()
	if err != nil {
		return "", err
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return "", err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return "", err
	}
	nonce := make([]byte, gcm.NonceSize())
	if _, err := rand.Read(nonce); err != nil {
		return "", err
	}
	sealed := gcm.Seal(nonce, nonce, []byte(plaintext), nil)
	return base64.StdEncoding.EncodeToString(sealed), nil
}

func decryptViewerSecret(encoded string) (string, error) {
	if strings.TrimSpace(encoded) == "" {
		return "", errors.New("сохранённый пароль отсутствует")
	}
	key, err := loadOrCreateViewerKey()
	if err != nil {
		return "", err
	}
	raw, err := base64.StdEncoding.DecodeString(strings.TrimSpace(encoded))
	if err != nil {
		return "", errors.New("повреждены данные сохранённого пароля")
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return "", err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return "", err
	}
	ns := gcm.NonceSize()
	if len(raw) < ns {
		return "", errors.New("повреждены данные сохранённого пароля")
	}
	pt, err := gcm.Open(nil, raw[:ns], raw[ns:], nil)
	if err != nil {
		return "", errors.New("не удалось расшифровать сохранённый пароль")
	}
	return string(pt), nil
}

func viewerConfigDir() string {
	if runtime.GOOS == "windows" {
		if appData := os.Getenv("APPDATA"); appData != "" {
			return filepath.Join(appData, "Deskport")
		}
	}
	if xdg := os.Getenv("XDG_CONFIG_HOME"); xdg != "" {
		return filepath.Join(xdg, "deskport")
	}
	home, err := os.UserHomeDir()
	if err != nil || home == "" {
		return filepath.Join(os.TempDir(), "deskport")
	}
	return filepath.Join(home, ".config", "deskport")
}

func viewerPrefsPath() string {
	return filepath.Join(viewerConfigDir(), "viewer.json")
}

func loadViewerPrefs(defaultServer string) viewerPrefs {
	prefs := viewerPrefs{ServerURL: defaultServer}
	raw, err := os.ReadFile(viewerPrefsPath())
	if err != nil {
		return prefs
	}
	_ = json.Unmarshal(raw, &prefs)
	if strings.TrimSpace(prefs.ServerURL) == "" {
		prefs.ServerURL = defaultServer
	}
	return prefs
}

func saveViewerPrefs(prefs viewerPrefs) {
	dir := viewerConfigDir()
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return
	}
	data, err := json.MarshalIndent(prefs, "", "  ")
	if err != nil {
		return
	}
	_ = os.WriteFile(viewerPrefsPath(), append(data, '\n'), 0o600)
}

func userDesktopFilePath() string {
	dataHome := os.Getenv("XDG_DATA_HOME")
	if dataHome == "" {
		home, err := os.UserHomeDir()
		if err != nil || home == "" {
			return ""
		}
		dataHome = filepath.Join(home, ".local", "share")
	}
	return filepath.Join(dataHome, "applications", "deskport-viewer.desktop")
}

func isDesktopShortcutInstalled() bool {
	if runtime.GOOS != "linux" {
		return true
	}
	if _, err := os.Stat("/usr/share/applications/deskport-viewer.desktop"); err == nil {
		return true
	}
	if p := userDesktopFilePath(); p != "" {
		if _, err := os.Stat(p); err == nil {
			return true
		}
	}
	return false
}

// installUserDesktopMenu создаёт ярлык в меню «Интернет» (~/.local/share/applications) без прав root.
func installUserDesktopMenu() (string, error) {
	if runtime.GOOS != "linux" {
		return "", errors.New("регистрация в меню приложений Linux поддерживается только на Linux")
	}
	exePath, err := os.Executable()
	if err != nil {
		return "", err
	}
	exePath, _ = filepath.Abs(exePath)

	dataHome := os.Getenv("XDG_DATA_HOME")
	if dataHome == "" {
		home, err := os.UserHomeDir()
		if err != nil || home == "" {
			return "", errors.New("не удалось определить домашний каталог пользователя")
		}
		dataHome = filepath.Join(home, ".local", "share")
	}
	appDir := filepath.Join(dataHome, "applications")
	iconDir := filepath.Join(dataHome, "icons", "hicolor", "scalable", "apps")
	if err := os.MkdirAll(appDir, 0o755); err != nil {
		return "", err
	}
	if err := os.MkdirAll(iconDir, 0o755); err != nil {
		return "", err
	}

	iconPath := filepath.Join(iconDir, "deskport-viewer.svg")
	if err := os.WriteFile(iconPath, embeddedIconSVG, 0o644); err != nil {
		return "", err
	}

	desktopPath := filepath.Join(appDir, "deskport-viewer.desktop")
	execLine := exePath
	if strings.ContainsAny(exePath, " \t") {
		execLine = fmt.Sprintf(`"%s"`, exePath)
	}
	entry := fmt.Sprintf(`[Desktop Entry]
Version=1.0
Type=Application
Name=Deskport
Name[ru]=Дескпорт
GenericName=Remote Desktop Client
GenericName[ru]=Клиент удалённого рабочего стола
Comment=Корпоративный удалённый доступ Дескпорт (VNC/RFB TLS 1.3)
Comment[ru]=Корпоративный удалённый доступ Дескпорт (VNC/RFB TLS 1.3)
Exec=%s --gui
TryExec=%s
Icon=deskport-viewer
Terminal=false
StartupNotify=true
StartupWMClass=deskport-viewer
Categories=Network;RemoteAccess;
Keywords=vnc;rfb;remote;desktop;deskport;дескпорт;удалённый;доступ;
`, execLine, exePath)

	if err := os.WriteFile(desktopPath, []byte(entry), 0o644); err != nil {
		return "", err
	}
	if tool, err := exec.LookPath("update-desktop-database"); err == nil {
		_ = exec.Command(tool, appDir).Run()
	}
	if tool, err := exec.LookPath("gtk-update-icon-cache"); err == nil {
		_ = exec.Command(tool, "-f", "-t", filepath.Join(dataHome, "icons", "hicolor")).Run()
	}
	return desktopPath, nil
}

type pendingRFBSession struct {
	session   *SessionResponse
	client    *http.Client
	serverURL string
	createdAt time.Time
}

type viewerServer struct {
	token string

	mu        sync.Mutex
	prefs     viewerPrefs
	client    *http.Client
	loggedIn  bool
	pending   map[string]pendingRFBSession
	lastPing  int64
	activeWS  int64
	stopCh    chan struct{}
	stopOnce  sync.Once
}

func newViewerServer(defaultServer string, insecureOverride bool) (*viewerServer, error) {
	tokBytes := make([]byte, 16)
	if _, err := rand.Read(tokBytes); err != nil {
		return nil, err
	}
	prefs := loadViewerPrefs(defaultServer)
	if insecureOverride {
		prefs.Insecure = true
	}
	return &viewerServer{
		token:    hex.EncodeToString(tokBytes),
		prefs:    prefs,
		pending:  make(map[string]pendingRFBSession),
		lastPing: time.Now().Unix(),
		stopCh:   make(chan struct{}),
	}, nil
}

func (s *viewerServer) authOK(r *http.Request) bool {
	got := r.Header.Get("X-Deskport-Token")
	if got == "" {
		got = r.URL.Query().Get("token")
	}
	return subtle.ConstantTimeCompare([]byte(got), []byte(s.token)) == 1
}

func writeJSON(w http.ResponseWriter, code int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(code)
	_ = json.NewEncoder(w).Encode(v)
}

func (s *viewerServer) handler() http.Handler {
	mux := http.NewServeMux()

	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/" {
			http.NotFound(w, r)
			return
		}
		if !s.authOK(r) {
			http.Error(w, "Доступ запрещён", http.StatusForbidden)
			return
		}
		atomic.StoreInt64(&s.lastPing, time.Now().Unix())
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.Header().Set("Cache-Control", "no-store")
		_, _ = w.Write(embeddedUIHTML)
	})

	serveIconSVG := func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "image/svg+xml")
		w.Header().Set("Cache-Control", "public, max-age=3600")
		_, _ = w.Write(embeddedIconSVG)
	}
	serveIconICO := func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "image/x-icon")
		w.Header().Set("Cache-Control", "public, max-age=3600")
		_, _ = w.Write(embeddedIconICO)
	}
	mux.HandleFunc("/icon.svg", serveIconSVG)
	mux.HandleFunc("/favicon.svg", serveIconSVG)
	mux.HandleFunc("/favicon.ico", serveIconICO)

	mux.HandleFunc("/api/state", func(w http.ResponseWriter, r *http.Request) {
		if !s.authOK(r) {
			writeJSON(w, http.StatusForbidden, map[string]string{"error": "Неверный токен окна"})
			return
		}
		atomic.StoreInt64(&s.lastPing, time.Now().Unix())
		s.mu.Lock()
		defer s.mu.Unlock()
		writeJSON(w, http.StatusOK, map[string]any{
			"version":          Version,
			"serverUrl":        s.prefs.ServerURL,
			"username":         s.prefs.Username,
			"insecure":         s.prefs.Insecure,
			"rememberPassword": s.prefs.RememberPassword,
			"hasSavedPassword": s.prefs.PasswordEnc != "",
			"loggedIn":         s.loggedIn,
			"desktopInstalled": isDesktopShortcutInstalled(),
			"os":               runtime.GOOS,
		})
	})

	mux.HandleFunc("/api/ping", func(w http.ResponseWriter, r *http.Request) {
		if !s.authOK(r) {
			w.WriteHeader(http.StatusForbidden)
			return
		}
		atomic.StoreInt64(&s.lastPing, time.Now().Unix())
		writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
	})

	mux.HandleFunc("/api/login", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || !s.authOK(r) {
			writeJSON(w, http.StatusForbidden, map[string]string{"error": "Запрос отклонён"})
			return
		}
		var req struct {
			ServerURL        string `json:"serverUrl"`
			Username         string `json:"username"`
			Password         string `json:"password"`
			Insecure         bool   `json:"insecure"`
			RememberPassword bool   `json:"rememberPassword"`
			UseSavedPassword bool   `json:"useSavedPassword"`
		}
		if err := json.NewDecoder(io.LimitReader(r.Body, 8192)).Decode(&req); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Некорректный формат запроса"})
			return
		}
		req.ServerURL = strings.TrimRight(strings.TrimSpace(req.ServerURL), "/")
		req.Username = strings.TrimSpace(req.Username)
		if !strings.HasPrefix(req.ServerURL, "http://") && !strings.HasPrefix(req.ServerURL, "https://") {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Укажите адрес сервера (начинается с http:// или https://)"})
			return
		}
		if req.Username == "" {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Введите логин оператора"})
			return
		}

		passwordToUse := req.Password
		s.mu.Lock()
		prevEnc := s.prefs.PasswordEnc
		prevServer := strings.TrimRight(strings.TrimSpace(s.prefs.ServerURL), "/")
		prevUser := strings.TrimSpace(s.prefs.Username)
		s.mu.Unlock()
		if passwordToUse == "" && req.UseSavedPassword {
			if prevServer != req.ServerURL || !strings.EqualFold(prevUser, req.Username) {
				writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Адрес сервера или логин изменились — введите пароль заново"})
				return
			}
			dec, err := decryptViewerSecret(prevEnc)
			if err != nil {
				writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Сохранённый пароль недоступен — введите пароль вручную"})
				return
			}
			passwordToUse = dec
		}
		if passwordToUse == "" {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Введите логин и пароль оператора"})
			return
		}

		client := newHTTPClient(req.Insecure)
		if err := login(client, req.ServerURL, req.Username, passwordToUse); err != nil {
			writeJSON(w, http.StatusUnauthorized, map[string]string{"error": err.Error()})
			return
		}

		prefs := viewerPrefs{
			ServerURL:        req.ServerURL,
			Username:         req.Username,
			Insecure:         req.Insecure,
			RememberPassword: req.RememberPassword,
		}
		if req.RememberPassword {
			if req.Password != "" {
				if enc, encErr := encryptViewerSecret(req.Password); encErr == nil {
					prefs.PasswordEnc = enc
				} else {
					log.Printf("viewer prefs: не удалось зашифровать пароль: %v", encErr)
				}
			} else if prevEnc != "" {
				prefs.PasswordEnc = prevEnc
			}
		} else {
			prefs.PasswordEnc = ""
		}
		saveViewerPrefs(prefs)

		s.mu.Lock()
		s.prefs = prefs
		s.client = client
		s.loggedIn = true
		s.mu.Unlock()

		writeJSON(w, http.StatusOK, map[string]any{
			"ok":               true,
			"serverUrl":        prefs.ServerURL,
			"username":         prefs.Username,
			"insecure":         prefs.Insecure,
			"rememberPassword": prefs.RememberPassword,
			"hasSavedPassword": prefs.PasswordEnc != "",
		})
	})

	mux.HandleFunc("/api/forget-password", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || !s.authOK(r) {
			writeJSON(w, http.StatusForbidden, map[string]string{"error": "Запрос отклонён"})
			return
		}
		s.mu.Lock()
		s.prefs.RememberPassword = false
		s.prefs.PasswordEnc = ""
		prefs := s.prefs
		s.mu.Unlock()
		saveViewerPrefs(prefs)
		writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
	})

	mux.HandleFunc("/api/logout", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || !s.authOK(r) {
			writeJSON(w, http.StatusForbidden, map[string]string{"error": "Запрос отклонён"})
			return
		}
		s.mu.Lock()
		client := s.client
		serverURL := s.prefs.ServerURL
		s.client = nil
		s.loggedIn = false
		s.pending = make(map[string]pendingRFBSession)
		s.mu.Unlock()

		if client != nil && serverURL != "" {
			req, err := http.NewRequest(http.MethodPost, serverURL+"/api/auth/logout", nil)
			if err == nil {
				req.Header.Set("X-Requested-With", "XMLHttpRequest")
				resp, err := client.Do(req)
				if err == nil {
					_ = resp.Body.Close()
				}
			}
		}
		writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
	})

	mux.HandleFunc("/api/peers", func(w http.ResponseWriter, r *http.Request) {
		if !s.authOK(r) {
			writeJSON(w, http.StatusForbidden, map[string]string{"error": "Запрос отклонён"})
			return
		}
		atomic.StoreInt64(&s.lastPing, time.Now().Unix())
		s.mu.Lock()
		client := s.client
		serverURL := s.prefs.ServerURL
		loggedIn := s.loggedIn
		s.mu.Unlock()
		if !loggedIn || client == nil {
			writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "Требуется вход"})
			return
		}
		q := r.URL.Query().Get("q")
		peers, err := listPeers(client, serverURL, q)
		if err != nil {
			writeJSON(w, http.StatusBadGateway, map[string]string{"error": err.Error()})
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"peers": peers})
	})

	mux.HandleFunc("/api/sessions", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || !s.authOK(r) {
			writeJSON(w, http.StatusForbidden, map[string]string{"error": "Запрос отклонён"})
			return
		}
		s.mu.Lock()
		client := s.client
		serverURL := s.prefs.ServerURL
		loggedIn := s.loggedIn
		s.mu.Unlock()
		if !loggedIn || client == nil {
			writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "Требуется вход"})
			return
		}
		var req struct {
			DeviceID string `json:"deviceId"`
		}
		if err := json.NewDecoder(io.LimitReader(r.Body, 4096)).Decode(&req); err != nil || strings.TrimSpace(req.DeviceID) == "" {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Не указан ID устройства"})
			return
		}
		session, err := requestSession(client, serverURL, strings.TrimSpace(req.DeviceID))
		if err != nil {
			writeJSON(w, http.StatusBadGateway, map[string]string{"error": err.Error()})
			return
		}

		// Билет хранится только на локальной Go-стороне и не передаётся в JS
		s.mu.Lock()
		now := time.Now()
		for id, p := range s.pending {
			if now.Sub(p.createdAt) > 60*time.Second {
				delete(s.pending, id)
			}
		}
		s.pending[session.SessionID] = pendingRFBSession{
			session:   session,
			client:    client,
			serverURL: serverURL,
			createdAt: now,
		}
		s.mu.Unlock()

		writeJSON(w, http.StatusOK, map[string]any{
			"sessionId":    session.SessionID,
			"target":       session.Target,
			"capabilities": session.Capabilities,
		})
	})

	mux.HandleFunc("/api/install-menu", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || !s.authOK(r) {
			writeJSON(w, http.StatusForbidden, map[string]string{"error": "Запрос отклонён"})
			return
		}
		p, err := installUserDesktopMenu()
		if err != nil {
			writeJSON(w, http.StatusInternalServerError, map[string]string{"error": err.Error()})
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "path": p})
	})

	mux.HandleFunc("/api/files/", s.handleFilesProxy)
	mux.HandleFunc("/ws/rfb", s.handleWSRFB)
	mux.HandleFunc("/ws/ssh", s.handleWSSSH)
	return mux
}

func (s *viewerServer) handleFilesProxy(w http.ResponseWriter, r *http.Request) {
	if !s.authOK(r) {
		writeJSON(w, http.StatusForbidden, map[string]string{"error": "Запрос отклонён"})
		return
	}
	atomic.StoreInt64(&s.lastPing, time.Now().Unix())
	s.mu.Lock()
	client := s.client
	serverURL := s.prefs.ServerURL
	loggedIn := s.loggedIn
	s.mu.Unlock()
	if !loggedIn || client == nil {
		writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "Требуется вход"})
		return
	}

	targetPath := r.URL.Path
	if !strings.HasPrefix(targetPath, "/api/files/") || strings.Contains(targetPath, "..") {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Некорректный путь запроса"})
		return
	}
	q := r.URL.Query()
	q.Del("token")
	targetURL := strings.TrimRight(serverURL, "/") + targetPath
	if enc := q.Encode(); enc != "" {
		targetURL += "?" + enc
	}

	upReq, err := http.NewRequestWithContext(r.Context(), r.Method, targetURL, r.Body)
	if err != nil {
		writeJSON(w, http.StatusBadGateway, map[string]string{"error": err.Error()})
		return
	}
	upReq.Header.Set("X-Requested-With", "XMLHttpRequest")
	for _, h := range []string{"Content-Type", "X-Remote-Dir", "X-File-Name"} {
		if v := r.Header.Get(h); v != "" {
			upReq.Header.Set(h, v)
		}
	}
	if r.ContentLength > 0 {
		upReq.ContentLength = r.ContentLength
	}

	resp, err := client.Do(upReq)
	if err != nil {
		writeJSON(w, http.StatusBadGateway, map[string]string{"error": fmt.Sprintf("Ошибка связи с сервером: %v", err)})
		return
	}
	defer resp.Body.Close()

	for _, h := range []string{"Content-Type", "Content-Disposition", "Content-Length"} {
		if v := resp.Header.Get(h); v != "" {
			w.Header().Set(h, v)
		}
	}
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(resp.StatusCode)
	_, _ = io.Copy(w, resp.Body)
}

func (s *viewerServer) handleWSSSH(w http.ResponseWriter, r *http.Request) {
	if !s.authOK(r) {
		http.Error(w, "Доступ запрещён", http.StatusForbidden)
		return
	}
	deviceID := strings.TrimSpace(r.URL.Query().Get("deviceId"))
	if deviceID == "" {
		http.Error(w, "Не указан deviceId", http.StatusBadRequest)
		return
	}
	s.mu.Lock()
	client := s.client
	serverURL := s.prefs.ServerURL
	insecure := s.prefs.Insecure
	loggedIn := s.loggedIn
	s.mu.Unlock()
	if !loggedIn || client == nil {
		http.Error(w, "Требуется вход", http.StatusUnauthorized)
		return
	}

	ws, err := wsAccept(w, r)
	if err != nil {
		log.Printf("viewer ssh ws: %v", err)
		return
	}
	defer ws.Close()

	atomic.AddInt64(&s.activeWS, 1)
	defer atomic.AddInt64(&s.activeWS, -1)

	sendErr := func(msg string) {
		if b, mErr := json.Marshal(map[string]string{"type": "error", "message": msg}); mErr == nil {
			_ = ws.WriteText(string(b))
		}
	}

	session, err := requestSessionWithTransport(client, serverURL, deviceID, "web")
	if err != nil {
		sendErr(err.Error())
		return
	}

	remotePath := "/ws/ssh?ticket=" + url.QueryEscape(session.Ticket)
	remoteWS, err := wsDialRemote(serverURL, remotePath, insecure)
	if err != nil {
		sendErr(fmt.Sprintf("Не удалось открыть SSH-прокси сервера: %v", err))
		return
	}
	defer remoteWS.Close()

	done := make(chan struct{}, 2)
	// Сервер -> UI
	go func() {
		for {
			op, data, rErr := remoteWS.ReadMessage()
			if rErr != nil {
				done <- struct{}{}
				return
			}
			if op == wsOpBinary {
				if wErr := ws.WriteBinary(data); wErr != nil {
					done <- struct{}{}
					return
				}
			} else if wErr := ws.WriteText(string(data)); wErr != nil {
				done <- struct{}{}
				return
			}
		}
	}()
	// UI -> Сервер
	go func() {
		for {
			op, data, rErr := ws.ReadMessage()
			if rErr != nil {
				done <- struct{}{}
				return
			}
			if op == wsOpBinary {
				if wErr := remoteWS.WriteBinary(data); wErr != nil {
					done <- struct{}{}
					return
				}
			} else if wErr := remoteWS.WriteText(string(data)); wErr != nil {
				done <- struct{}{}
				return
			}
		}
	}()
	<-done
}

func (s *viewerServer) handleWSRFB(w http.ResponseWriter, r *http.Request) {
	if !s.authOK(r) {
		http.Error(w, "Доступ запрещён", http.StatusForbidden)
		return
	}
	sessionID := r.URL.Query().Get("sessionId")
	s.mu.Lock()
	pending, ok := s.pending[sessionID]
	if ok {
		delete(s.pending, sessionID)
	}
	s.mu.Unlock()
	if !ok {
		http.Error(w, "Сессия не найдена или уже использована", http.StatusNotFound)
		return
	}

	ws, err := wsAccept(w, r)
	if err != nil {
		log.Printf("viewer ws: %v", err)
		return
	}
	defer ws.Close()

	atomic.AddInt64(&s.activeWS, 1)
	defer atomic.AddInt64(&s.activeWS, -1)

	session := pending.session
	addr := fmt.Sprintf("%s:%d", session.Target.IPAddress, session.Target.VNCPort)
	sendUIError := func(msg string) {
		log.Printf("viewer rfb[%s]: %s", addr, msg)
		if b, mErr := json.Marshal(map[string]string{"error": msg}); mErr == nil {
			_ = ws.WriteText(string(b))
		}
	}
	dialer := &net.Dialer{Timeout: 10 * time.Second}
	conn, err := tls.DialWithDialer(dialer, "tcp", addr, &tls.Config{
		MinVersion:            tls.VersionTLS12,
		InsecureSkipVerify:    true, // проверка выполняется через VerifyPeerCertificate pinning
		VerifyPeerCertificate: verifyFingerprint(session.Target.CertFingerprint),
	})
	if err != nil {
		msg := fmt.Sprintf("Ошибка TLS-подключения к %s (%s): %v", session.Target.Hostname, addr, err)
		sendUIError(msg)
		reportSession(pending.client, pending.serverURL, session.SessionID, "closed", 0, err.Error())
		return
	}
	defer conn.Close()

	if _, err := fmt.Fprintf(conn, "DESKPORT-TICKET %s\n", session.Ticket); err != nil {
		msg := fmt.Sprintf("Ошибка отправки билета на %s (%s): %v", session.Target.Hostname, addr, err)
		sendUIError(msg)
		reportSession(pending.client, pending.serverURL, session.SessionID, "closed", 0, err.Error())
		return
	}
	startedAt := time.Now()
	log.Printf("viewer rfb[%s]: TLS OK, DESKPORT-TICKET отправлен (%d байт), session=%s", addr, len(session.Ticket), session.SessionID)

	type closeInfo struct {
		side string
		err  error
	}
	var bytesFromAgent int64
	var bytesToAgent int64
	done := make(chan closeInfo, 2)

	// Агент -> WebSocket (UI Canvas)
	go func() {
		buf := make([]byte, 64*1024)
		for {
			n, rErr := conn.Read(buf)
			if n > 0 {
				atomic.AddInt64(&bytesFromAgent, int64(n))
				if wErr := ws.WriteBinary(buf[:n]); wErr != nil {
					done <- closeInfo{side: "ws-write", err: wErr}
					return
				}
			}
			if rErr != nil {
				done <- closeInfo{side: "agent-read", err: rErr}
				return
			}
		}
	}()

	// WebSocket (UI Canvas) -> Агент
	go func() {
		for {
			data, rErr := ws.ReadBinary()
			if rErr != nil {
				done <- closeInfo{side: "ws-read", err: rErr}
				return
			}
			if len(data) == 0 {
				continue
			}
			if _, wErr := conn.Write(data); wErr != nil {
				done <- closeInfo{side: "agent-write", err: wErr}
				return
			}
			atomic.AddInt64(&bytesToAgent, int64(len(data)))
		}
	}()

	first := <-done
	inBytes := atomic.LoadInt64(&bytesFromAgent)
	outBytes := atomic.LoadInt64(&bytesToAgent)
	elapsed := time.Since(startedAt).Round(time.Millisecond)
	log.Printf("viewer rfb[%s]: закрыто со стороны %s (err=%v, от_агента=%d Б, к_агенту=%d Б, время=%s)",
		addr, first.side, first.err, inBytes, outBytes, elapsed)

	if inBytes == 0 {
		switch first.side {
		case "ws-read", "ws-write":
			sendUIError(fmt.Sprintf("Локальное окно просмотрщика закрыло WebSocket раньше ответа агента (%s: %v, %s).", first.side, first.err, elapsed))
		case "agent-write":
			sendUIError(fmt.Sprintf("Ошибка записи в соединение с агентом %s (%s): %v", session.Target.Hostname, addr, first.err))
		default:
			if first.err != nil && !errors.Is(first.err, io.EOF) {
				sendUIError(fmt.Sprintf("Агент %s (%s) разорвал соединение: %v (%s)", session.Target.Hostname, addr, first.err, elapsed))
			} else if elapsed >= time.Second {
				sendUIError(fmt.Sprintf("Подключение к %s (%s) отклонено пользователем или истекло время ожидания ответа (%s).", session.Target.Hostname, addr, elapsed))
			} else {
				sendUIError(fmt.Sprintf("Агент %s (%s) закрыл соединение сразу после билета (EOF, %s, от_агента=0 Б).", session.Target.Hostname, addr, elapsed))
			}
		}
	}
	_ = conn.Close()
	ws.Close()
	reportSession(pending.client, pending.serverURL, session.SessionID, "closed", inBytes+outBytes, "")
}

func disableBrowserPasswordManager(profileDir string) {
	defaultDir := filepath.Join(profileDir, "Default")
	if err := os.MkdirAll(defaultDir, 0o700); err != nil {
		return
	}
	prefsPath := filepath.Join(defaultDir, "Preferences")
	root := make(map[string]any)
	if raw, err := os.ReadFile(prefsPath); err == nil {
		_ = json.Unmarshal(raw, &root)
	}
	ensureMap := func(m map[string]any, k string) map[string]any {
		if sub, ok := m[k].(map[string]any); ok && sub != nil {
			return sub
		}
		sub := make(map[string]any)
		m[k] = sub
		return sub
	}
	root["credentials_enable_service"] = false
	root["credentials_enable_autosignin"] = false
	profile := ensureMap(root, "profile")
	profile["password_manager_enabled"] = false
	profile["password_manager_leak_detection"] = false
	autofill := ensureMap(root, "autofill")
	autofill["profile_enabled"] = false
	autofill["credit_card_enabled"] = false
	pm := ensureMap(root, "password_manager")
	pm["offer_save_passwords"] = false
	if out, err := json.Marshal(root); err == nil {
		_ = os.WriteFile(prefsPath, out, 0o600)
	}
}

func launchAppWindow(appURL string) (*exec.Cmd, bool) {
	profileDir := filepath.Join(viewerConfigDir(), "viewer-profile")
	_ = os.MkdirAll(profileDir, 0o700)
	disableBrowserPasswordManager(profileDir)

	chromiumCandidates := []string{
		"google-chrome",
		"google-chrome-stable",
		"chromium",
		"chromium-browser",
		"microsoft-edge",
		"brave-browser",
		"vivaldi",
		"yandex-browser",
	}
	if runtime.GOOS == "windows" {
		chromiumCandidates = []string{
			"msedge",
			"chrome",
			`C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe`,
			`C:\Program Files\Microsoft\Edge\Application\msedge.exe`,
			`C:\Program Files\Google\Chrome\Application\chrome.exe`,
			`C:\Program Files (x86)\Google\Chrome\Application\chrome.exe`,
		}
	}
	for _, bin := range chromiumCandidates {
		path := ""
		if filepath.IsAbs(bin) {
			if _, err := os.Stat(bin); err == nil {
				path = bin
			}
		} else if p, err := exec.LookPath(bin); err == nil {
			path = p
		}
		if path != "" {
			cmd := exec.Command(path,
				"--app="+appURL,
				"--class=deskport-viewer",
				"--window-size=1280,820",
				"--user-data-dir="+profileDir,
				"--no-first-run",
				"--no-default-browser-check",
				"--password-store=basic",
				"--disable-save-password-bubble",
				"--disable-features=Translate,PasswordManagerOnboarding,PasswordLeakDetection,AutofillServerCommunication",
			)
			if err := cmd.Start(); err == nil {
				return cmd, true
			}
		}
	}

	if runtime.GOOS == "linux" {
		// Резервное отдельное GTK-окно через python3 + WebKit2 (если установлен в Ubuntu/openSUSE)
		if py, err := exec.LookPath("python3"); err == nil {
			if err := exec.Command(py, "-c", "import gi; gi.require_version('Gtk','3.0'); gi.require_version('WebKit2','4.0'); from gi.repository import Gtk, WebKit2").Run(); err == nil {
				script := `import sys, gi
gi.require_version('Gtk', '3.0')
gi.require_version('WebKit2', '4.0')
from gi.repository import Gtk, WebKit2
win = Gtk.Window(title='Дескпорт — ОАО «Уралтрубпром»')
win.set_default_size(1280, 820)
win.set_wmclass('deskport-viewer', 'deskport-viewer')
view = WebKit2.WebView()
view.load_uri(sys.argv[1])
win.add(view)
win.connect('destroy', Gtk.main_quit)
win.show_all()
Gtk.main()
`
				cmd := exec.Command(py, "-c", script, appURL)
				if err := cmd.Start(); err == nil {
					return cmd, true
				}
			}
		}
		// Резервное открытие в браузере по умолчанию (например, Firefox)
		if opener, err := exec.LookPath("xdg-open"); err == nil {
			cmd := exec.Command(opener, appURL)
			_ = cmd.Start()
			return nil, false
		}
	}

	if runtime.GOOS == "windows" {
		_ = exec.Command("rundll32", "url.dll,FileProtocolHandler", appURL).Start()
		return nil, false
	}
	return nil, false
}

func runGUI(defaultServer string, insecureOverride bool) error {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return err
	}
	defer ln.Close()

	srv, err := newViewerServer(defaultServer, insecureOverride)
	if err != nil {
		return err
	}
	httpServer := &http.Server{Handler: srv.handler()}
	go func() {
		if err := httpServer.Serve(ln); err != nil && !errors.Is(err, http.ErrServerClosed) {
			log.Printf("viewer http error: %v", err)
		}
	}()

	appURL := fmt.Sprintf("http://%s/?token=%s", ln.Addr().String(), srv.token)
	log.Printf("Дескпорт %s запущен: %s", Version, appURL)

	sigCtx, stopSig := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stopSig()

	startedAt := time.Now()
	needHeartbeatWait := true
	cmd, waitWindow := launchAppWindow(appURL)
	if waitWindow && cmd != nil {
		procDone := make(chan struct{})
		go func() {
			_ = cmd.Wait()
			close(procDone)
		}()
		select {
		case <-procDone:
			// На Windows (Edge Startup Boost) и Linux браузер-лаунчер может завершиться сразу после передачи окна основному процессу.
			// Завершаем сервер сразу, только если процесс действительно проработал и окно перестало слать ping.
			elapsed := time.Since(startedAt)
			wsCount := atomic.LoadInt64(&srv.activeWS)
			last := atomic.LoadInt64(&srv.lastPing)
			if elapsed > 5*time.Second && wsCount == 0 && time.Now().Unix()-last > 30 {
				needHeartbeatWait = false
			}
		case <-sigCtx.Done():
			if cmd.Process != nil {
				_ = cmd.Process.Kill()
			}
			needHeartbeatWait = false
		}
	}

	if needHeartbeatWait {
		ticker := time.NewTicker(10 * time.Second)
		defer ticker.Stop()
	waitLoop:
		for {
			select {
			case <-sigCtx.Done():
				break waitLoop
			case <-ticker.C:
				last := atomic.LoadInt64(&srv.lastPing)
				wsCount := atomic.LoadInt64(&srv.activeWS)
				if wsCount == 0 && time.Now().Unix()-last > 180 {
					break waitLoop
				}
			}
		}
	}

	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	return httpServer.Shutdown(ctx)
}
