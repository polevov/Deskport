package main

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"math/big"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

const (
	maxUpdateDownloadBytes = 150 * 1024 * 1024
	updateFailureBackoff   = 6 * time.Hour
	updateMinJitter        = 60 * time.Second
	updateMaxJitterExtra   = 240 * time.Second
)

var activeVNCSessions atomic.Int32

type AgentUpdateInfo struct {
	Version     string `json:"version"`
	Platform    string `json:"platform"`
	Arch        string `json:"arch"`
	Filename    string `json:"filename"`
	DownloadURL string `json:"downloadUrl"`
	SHA256      string `json:"sha256"`
	SizeBytes   int64  `json:"sizeBytes"`
}

type updateStateRecord struct {
	LastAttemptVersion string    `json:"lastAttemptVersion,omitempty"`
	LastAttemptAt      time.Time `json:"lastAttemptAt,omitempty"`
	LastStatus         string    `json:"lastStatus,omitempty"`
	LastError          string    `json:"lastError,omitempty"`
}

type agentUpdater struct {
	dataDir string
	mu      sync.Mutex
	running bool
	state   updateStateRecord
}

func newAgentUpdater(dataDir string) *agentUpdater {
	u := &agentUpdater{dataDir: dataDir}
	u.loadState()
	u.cleanupOldFiles()
	return u
}

func (u *agentUpdater) statePath() string {
	return filepath.Join(u.dataDir, "update-state.json")
}

func (u *agentUpdater) updatesDir() string {
	return filepath.Join(u.dataDir, "updates")
}

func (u *agentUpdater) loadState() {
	raw, err := os.ReadFile(u.statePath())
	if err != nil {
		return
	}
	var st updateStateRecord
	if err := json.Unmarshal(raw, &st); err != nil {
		return
	}
	u.state = st
	// If we restarted onto a newer version after attempting an update, mark ok and clear error.
	if st.LastAttemptVersion != "" && compareSemverSimple(Version, st.LastAttemptVersion) >= 0 && st.LastStatus == "installing" {
		u.state.LastStatus = "ok"
		u.state.LastError = ""
		u.saveStateLocked()
	}
}

func (u *agentUpdater) saveStateLocked() {
	if err := os.MkdirAll(u.dataDir, 0700); err != nil {
		return
	}
	data, err := json.MarshalIndent(u.state, "", "  ")
	if err != nil {
		return
	}
	_ = os.WriteFile(u.statePath(), append(data, '\n'), 0600)
}

func (u *agentUpdater) cleanupOldFiles() {
	dir := u.updatesDir()
	entries, err := os.ReadDir(dir)
	if err != nil {
		return
	}
	for _, entry := range entries {
		if entry.IsDir() {
			continue
		}
		_ = os.Remove(filepath.Join(dir, entry.Name()))
	}
}

func (u *agentUpdater) currentReport() (string, string) {
	u.mu.Lock()
	defer u.mu.Unlock()
	return u.state.LastStatus, u.state.LastError
}

func (u *agentUpdater) setStatus(status, errMsg string, attemptVersion string) {
	u.mu.Lock()
	defer u.mu.Unlock()
	u.state.LastStatus = status
	u.state.LastError = errMsg
	if attemptVersion != "" {
		u.state.LastAttemptVersion = attemptVersion
		u.state.LastAttemptAt = time.Now().UTC()
	}
	u.saveStateLocked()
}

func parseSemverSimple(raw string) ([4]int, bool) {
	var out [4]int
	s := strings.TrimPrefix(strings.TrimSpace(raw), "v")
	if idx := strings.IndexByte(s, '-'); idx >= 0 {
		s = s[:idx]
	}
	parts := strings.Split(s, ".")
	if len(parts) < 3 || len(parts) > 4 {
		return out, false
	}
	for i := 0; i < len(parts); i++ {
		n, err := strconv.Atoi(parts[i])
		if err != nil || n < 0 {
			return out, false
		}
		out[i] = n
	}
	return out, true
}

func compareSemverSimple(a, b string) int {
	pa, oka := parseSemverSimple(a)
	pb, okb := parseSemverSimple(b)
	if !oka || !okb {
		return 0
	}
	for i := 0; i < 4; i++ {
		if pa[i] > pb[i] {
			return 1
		}
		if pa[i] < pb[i] {
			return -1
		}
	}
	return 0
}

func isSafeUpdateFilename(name string) bool {
	if name == "" || len(name) > 160 || strings.HasPrefix(name, ".") || strings.Contains(name, "..") {
		return false
	}
	if strings.ContainsAny(name, `/\`) {
		return false
	}
	for i := 0; i < len(name); i++ {
		c := name[i]
		ok := (c >= 'a' && c <= 'z') ||
			(c >= 'A' && c <= 'Z') ||
			(c >= '0' && c <= '9') ||
			c == '.' || c == '_' || c == '-'
		if !ok {
			return false
		}
	}
	return true
}

func isValidSHA256Hex(h string) bool {
	if len(h) != 64 {
		return false
	}
	_, err := hex.DecodeString(h)
	return err == nil
}

func randomUpdateJitter() time.Duration {
	maxMs := int64(updateMaxJitterExtra / time.Millisecond)
	if maxMs <= 0 {
		return updateMinJitter
	}
	n, err := rand.Int(rand.Reader, big.NewInt(maxMs))
	if err != nil {
		return updateMinJitter
	}
	return updateMinJitter + time.Duration(n.Int64())*time.Millisecond
}

func (u *agentUpdater) handleOffer(ctx context.Context, baseClient *http.Client, cfg AgentConfig, info *AgentUpdateInfo) {
	if info == nil {
		return
	}
	if compareSemverSimple(info.Version, Version) <= 0 {
		return
	}
	if !isSafeUpdateFilename(info.Filename) || !isValidSHA256Hex(info.SHA256) {
		u.setStatus("error", "некорректные метаданные обновления от сервера", info.Version)
		return
	}
	if !strings.HasPrefix(info.DownloadURL, "/api/public/downloads/") || strings.Contains(info.DownloadURL, "..") {
		u.setStatus("error", "недопустимый путь загрузки обновления", info.Version)
		return
	}
	if info.SizeBytes < 0 || info.SizeBytes > maxUpdateDownloadBytes {
		u.setStatus("error", "превышен допустимый размер пакета обновления", info.Version)
		return
	}
	if activeVNCSessions.Load() > 0 {
		u.setStatus("deferred_busy", "отложено: активный VNC-сеанс", "")
		return
	}

	u.mu.Lock()
	if u.running {
		u.mu.Unlock()
		return
	}
	if u.state.LastAttemptVersion == info.Version &&
		(u.state.LastStatus == "error" || u.state.LastStatus == "installing") &&
		!u.state.LastAttemptAt.IsZero() &&
		time.Since(u.state.LastAttemptAt) < updateFailureBackoff {
		u.mu.Unlock()
		return
	}
	u.running = true
	u.mu.Unlock()

	go func() {
		defer func() {
			u.mu.Lock()
			u.running = false
			u.mu.Unlock()
		}()
		u.runUpdate(ctx, baseClient, cfg, info)
	}()
}

func (u *agentUpdater) runUpdate(ctx context.Context, baseClient *http.Client, cfg AgentConfig, info *AgentUpdateInfo) {
	jitter := randomUpdateJitter()
	log.Printf("update: найдена новая версия %s (текущая %s), ожидание %s перед загрузкой",
		info.Version, Version, jitter.Round(time.Second))

	timer := time.NewTimer(jitter)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return
	case <-timer.C:
	}

	if activeVNCSessions.Load() > 0 {
		u.setStatus("deferred_busy", "отложено: активный VNC-сеанс", "")
		return
	}

	parsedBase, err := url.Parse(strings.TrimRight(cfg.ServerURL, "/"))
	if err != nil || parsedBase.Host == "" {
		u.setStatus("error", "некорректный serverUrl в конфигурации агента", info.Version)
		return
	}
	if !strings.EqualFold(parsedBase.Scheme, "https") && !cfg.InsecureSkipVerify {
		u.setStatus("error", "обновление разрешено только по HTTPS", info.Version)
		return
	}

	fullURL := parsedBase.Scheme + "://" + parsedBase.Host + info.DownloadURL
	dlClient := &http.Client{
		Transport: baseClient.Transport,
		Timeout:   5 * time.Minute,
		CheckRedirect: func(req *http.Request, via []*http.Request) error {
			if len(via) >= 3 {
				return errors.New("слишком много перенаправлений при загрузке обновления")
			}
			if !strings.EqualFold(req.URL.Scheme, parsedBase.Scheme) || !strings.EqualFold(req.URL.Host, parsedBase.Host) {
				return errors.New("заблокировано перенаправление на сторонний узел")
			}
			return nil
		},
	}

	u.setStatus("downloading", "", info.Version)
	targetDir := u.updatesDir()
	if err := os.MkdirAll(targetDir, 0700); err != nil {
		u.setStatus("error", fmt.Sprintf("не удалось создать каталог обновлений: %v", err), info.Version)
		return
	}
	pkgPath := filepath.Join(targetDir, info.Filename)
	tmpPath := pkgPath + ".part"
	_ = os.Remove(tmpPath)

	if err := downloadAndVerifySHA256(ctx, dlClient, fullURL, tmpPath, info.SHA256); err != nil {
		_ = os.Remove(tmpPath)
		log.Printf("update: ошибка загрузки/проверки %s: %v", info.Filename, err)
		u.setStatus("error", err.Error(), info.Version)
		return
	}

	if err := os.Rename(tmpPath, pkgPath); err != nil {
		_ = os.Remove(tmpPath)
		u.setStatus("error", fmt.Sprintf("не удалось сохранить пакет: %v", err), info.Version)
		return
	}

	if activeVNCSessions.Load() > 0 {
		u.setStatus("deferred_busy", "отложено: активный VNC-сеанс", "")
		return
	}

	u.setStatus("installing", "", info.Version)
	log.Printf("update: запуск установки версии %s из %s", info.Version, pkgPath)
	if err := applyDownloadedAgentUpdate(pkgPath); err != nil {
		log.Printf("update: ошибка запуска установщика %s: %v", info.Filename, err)
		u.setStatus("error", fmt.Sprintf("ошибка запуска установки: %v", err), info.Version)
		return
	}
	log.Printf("update: установщик версии %s запущен успешно (%s/%s)", info.Version, runtime.GOOS, runtime.GOARCH)
}

func downloadAndVerifySHA256(ctx context.Context, client *http.Client, fileURL, destPath, expectedHex string) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, fileURL, nil)
	if err != nil {
		return fmt.Errorf("некорректный URL загрузки: %w", err)
	}
	req.Header.Set("User-Agent", fmt.Sprintf("DeskportVNCAgent/%s (%s/%s)", Version, runtime.GOOS, runtime.GOARCH))

	resp, err := client.Do(req)
	if err != nil {
		return fmt.Errorf("ошибка скачивания: %w", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("сервер вернул HTTP %d", resp.StatusCode)
	}

	out, err := os.OpenFile(destPath, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0600)
	if err != nil {
		return fmt.Errorf("ошибка записи файла: %w", err)
	}

	hasher := sha256.New()
	limited := io.LimitReader(resp.Body, maxUpdateDownloadBytes+1)
	written, copyErr := io.Copy(io.MultiWriter(out, hasher), limited)
	closeErr := out.Close()
	if copyErr != nil {
		return fmt.Errorf("ошибка чтения потока: %w", copyErr)
	}
	if closeErr != nil {
		return fmt.Errorf("ошибка закрытия файла: %w", closeErr)
	}
	if written > maxUpdateDownloadBytes {
		return errors.New("размер пакета превышает допустимый лимит")
	}

	expectedBytes, err := hex.DecodeString(strings.ToLower(strings.TrimSpace(expectedHex)))
	if err != nil || len(expectedBytes) != sha256.Size {
		return errors.New("некорректная эталонная сумма SHA-256")
	}
	actualBytes := hasher.Sum(nil)
	if subtle.ConstantTimeCompare(actualBytes, expectedBytes) != 1 {
		return errors.New("контрольная сумма SHA-256 не совпала")
	}
	return nil
}
