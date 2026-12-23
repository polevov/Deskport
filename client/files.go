package main

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"sync"
	"time"
)

const (
	// dpEncJPEG — пользовательское кодирование RFB для медленных каналов (полосы JPEG).
	dpEncJPEG int32 = -1000

	// dpMsgType — пользовательский тип RFB-сообщений Дескпорт (качество и встроенный обмен файлами без SFTP).
	dpMsgType byte = 249

	// Подтипы сообщений клиент -> агент.
	dpSubQuality       byte = 1
	dpSubFsList        byte = 2
	dpSubFsDownload    byte = 3
	dpSubFsUploadBegin byte = 4
	dpSubFsUploadChunk byte = 5
	dpSubFsUploadEnd   byte = 6
	dpSubFsMkdir       byte = 7
	dpSubMonitorList   byte = 8
	dpSubMonitorSelect byte = 9

	// Подтипы сообщений агент -> клиент.
	dpSubFsListResp   byte = 2
	dpSubFsDlStart    byte = 10
	dpSubFsDlChunk    byte = 11
	dpSubFsDlEnd      byte = 12
	dpSubFsOpResult   byte = 13
	dpSubMonitorState byte = 14

	dpMaxMsgSize    = 256 * 1024
	dpFileChunkSize = 64 * 1024
	dpMaxUploadSize = 512 * 1024 * 1024
	dpMaxUploads    = 8
)

type dpMonitorInfo struct {
	Index   int    `json:"index"`
	Label   string `json:"label"`
	X       int    `json:"x"`
	Y       int    `json:"y"`
	Width   int    `json:"width"`
	Height  int    `json:"height"`
	Primary bool   `json:"primary"`
}

type dpMonitorSelectReq struct {
	Index int `json:"index"` // -1 = все мониторы (виртуальный экран), 0..N-1 = конкретный монитор
}

type dpMonitorStateResp struct {
	Active   int             `json:"active"`
	Monitors []dpMonitorInfo `json:"monitors"`
	Error    string          `json:"error,omitempty"`
}

type dpQualityMsg struct {
	Mode          string `json:"mode"` // "raw" | "jpeg"
	JPEGQuality   int    `json:"jpegQuality"`
	MinIntervalMs int    `json:"minIntervalMs"`
}

type dpFsRoot struct {
	Label string `json:"label"`
	Path  string `json:"path"`
}

type dpFsEntry struct {
	Name    string `json:"name"`
	Path    string `json:"path"`
	IsDir   bool   `json:"isDir"`
	Size    int64  `json:"size"`
	ModTime string `json:"modTime"`
}

type dpFsListReq struct {
	ReqID string `json:"reqId"`
	Path  string `json:"path"`
}

type dpFsListResp struct {
	ReqID   string      `json:"reqId"`
	Path    string      `json:"path"`
	Parent  string      `json:"parent"`
	Roots   []dpFsRoot  `json:"roots"`
	Entries []dpFsEntry `json:"entries"`
	Error   string      `json:"error,omitempty"`
}

type dpFsDownloadReq struct {
	ReqID string `json:"reqId"`
	Path  string `json:"path"`
}

type dpFsDlStartResp struct {
	ReqID string `json:"reqId"`
	Name  string `json:"name"`
	Size  int64  `json:"size"`
	Error string `json:"error,omitempty"`
}

type dpFsDlChunkResp struct {
	ReqID   string `json:"reqId"`
	DataB64 string `json:"dataB64"`
}

type dpFsDlEndResp struct {
	ReqID string `json:"reqId"`
	Error string `json:"error,omitempty"`
}

type dpFsUploadBeginReq struct {
	ReqID string `json:"reqId"`
	Dir   string `json:"dir"`
	Name  string `json:"name"`
	Size  int64  `json:"size"`
}

type dpFsUploadChunkReq struct {
	ReqID   string `json:"reqId"`
	DataB64 string `json:"dataB64"`
}

type dpFsUploadEndReq struct {
	ReqID string `json:"reqId"`
}

type dpFsMkdirReq struct {
	ReqID string `json:"reqId"`
	Dir   string `json:"dir"`
	Name  string `json:"name"`
}

type dpFsOpResult struct {
	ReqID   string `json:"reqId"`
	OK      bool   `json:"ok"`
	Message string `json:"message,omitempty"`
	Error   string `json:"error,omitempty"`
}

type activeUpload struct {
	tmpPath    string
	targetPath string
	file       *os.File
	expected   int64
	written    int64
}

type dpFileManager struct {
	ctx         context.Context
	canTransfer bool
	writeMsg    func(subType byte, payload any) error

	mu      sync.Mutex
	uploads map[string]*activeUpload
	dlWG    sync.WaitGroup
}

func newDPFileManager(ctx context.Context, canTransfer bool, writeMsg func(subType byte, payload any) error) *dpFileManager {
	return &dpFileManager{
		ctx:         ctx,
		canTransfer: canTransfer,
		writeMsg:    writeMsg,
		uploads:     make(map[string]*activeUpload),
	}
}

func (m *dpFileManager) Close() {
	m.dlWG.Wait()
	m.mu.Lock()
	defer m.mu.Unlock()
	for id, u := range m.uploads {
		_ = u.file.Close()
		_ = os.Remove(u.tmpPath)
		delete(m.uploads, id)
	}
}

func sanitizeSingleName(name string) (string, error) {
	trimmed := strings.TrimSpace(name)
	if trimmed == "" || trimmed == "." || trimmed == ".." {
		return "", errors.New("некорректное имя файла или папки")
	}
	if strings.ContainsAny(trimmed, "/\\\x00") {
		return "", errors.New("имя не должно содержать разделители пути")
	}
	base := filepath.Base(trimmed)
	if base == "" || base == "." || base == ".." {
		return "", errors.New("некорректное имя файла или папки")
	}
	return base, nil
}

func dpListRoots() []dpFsRoot {
	var roots []dpFsRoot
	if runtime.GOOS == "windows" {
		for ch := 'A'; ch <= 'Z'; ch++ {
			drive := string(ch) + `:\`
			if info, err := os.Stat(drive); err == nil && info.IsDir() {
				roots = append(roots, dpFsRoot{Label: string(ch) + ":", Path: drive})
			}
		}
		if home := strings.TrimSpace(os.Getenv("USERPROFILE")); home != "" {
			if info, err := os.Stat(home); err == nil && info.IsDir() {
				roots = append(roots, dpFsRoot{Label: "Профиль", Path: home})
				for _, sub := range []struct{ label, name string }{
					{"Рабочий стол", "Desktop"},
					{"Документы", "Documents"},
					{"Загрузки", "Downloads"},
				} {
					p := filepath.Join(home, sub.name)
					if st, err := os.Stat(p); err == nil && st.IsDir() {
						roots = append(roots, dpFsRoot{Label: sub.label, Path: p})
					}
				}
			}
		}
		return roots
	}

	roots = append(roots, dpFsRoot{Label: "/", Path: "/"})
	if home, err := os.UserHomeDir(); err == nil && home != "" {
		if info, err := os.Stat(home); err == nil && info.IsDir() {
			roots = append(roots, dpFsRoot{Label: "Домашняя", Path: home})
			for _, sub := range []struct{ label, name string }{
				{"Рабочий стол", "Desktop"},
				{"Документы", "Documents"},
				{"Загрузки", "Downloads"},
			} {
				p := filepath.Join(home, sub.name)
				if st, err := os.Stat(p); err == nil && st.IsDir() {
					roots = append(roots, dpFsRoot{Label: sub.label, Path: p})
				}
			}
		}
	}
	return roots
}

func defaultStartDir(roots []dpFsRoot) string {
	if runtime.GOOS == "windows" {
		if home := strings.TrimSpace(os.Getenv("USERPROFILE")); home != "" {
			if st, err := os.Stat(home); err == nil && st.IsDir() {
				return home
			}
		}
		if len(roots) > 0 {
			return roots[0].Path
		}
		return `C:\`
	}
	if home, err := os.UserHomeDir(); err == nil && home != "" {
		if st, err := os.Stat(home); err == nil && st.IsDir() {
			return home
		}
	}
	return "/"
}

func parentDirOf(p string) string {
	clean := filepath.Clean(p)
	parent := filepath.Dir(clean)
	if parent == clean {
		return ""
	}
	return parent
}

func (m *dpFileManager) Handle(subType byte, body []byte) {
	if !m.canTransfer {
		const denied = "Обмен файлами запрещён матрицей прав для данной сессии."
		switch subType {
		case dpSubFsList:
			var req dpFsListReq
			_ = json.Unmarshal(body, &req)
			_ = m.writeMsg(dpSubFsListResp, dpFsListResp{ReqID: req.ReqID, Error: denied})
		case dpSubFsDownload:
			var req dpFsDownloadReq
			_ = json.Unmarshal(body, &req)
			_ = m.writeMsg(dpSubFsDlStart, dpFsDlStartResp{ReqID: req.ReqID, Error: denied})
		case dpSubFsUploadBegin:
			var req dpFsUploadBeginReq
			_ = json.Unmarshal(body, &req)
			_ = m.writeMsg(dpSubFsOpResult, dpFsOpResult{ReqID: req.ReqID, OK: false, Error: denied})
		case dpSubFsUploadEnd:
			var req dpFsUploadEndReq
			_ = json.Unmarshal(body, &req)
			_ = m.writeMsg(dpSubFsOpResult, dpFsOpResult{ReqID: req.ReqID, OK: false, Error: denied})
		case dpSubFsMkdir:
			var req dpFsMkdirReq
			_ = json.Unmarshal(body, &req)
			_ = m.writeMsg(dpSubFsOpResult, dpFsOpResult{ReqID: req.ReqID, OK: false, Error: denied})
		}
		return
	}

	switch subType {
	case dpSubFsList:
		m.handleList(body)
	case dpSubFsDownload:
		m.handleDownload(body)
	case dpSubFsUploadBegin:
		m.handleUploadBegin(body)
	case dpSubFsUploadChunk:
		m.handleUploadChunk(body)
	case dpSubFsUploadEnd:
		m.handleUploadEnd(body)
	case dpSubFsMkdir:
		m.handleMkdir(body)
	}
}

func (m *dpFileManager) handleList(body []byte) {
	var req dpFsListReq
	if err := json.Unmarshal(body, &req); err != nil {
		_ = m.writeMsg(dpSubFsListResp, dpFsListResp{Error: "Некорректный запрос каталога"})
		return
	}
	roots := dpListRoots()
	target := strings.TrimSpace(req.Path)
	if target == "" {
		target = defaultStartDir(roots)
	}
	target = filepath.Clean(target)

	dirEntries, err := os.ReadDir(target)
	if err != nil {
		_ = m.writeMsg(dpSubFsListResp, dpFsListResp{
			ReqID:  req.ReqID,
			Path:   target,
			Parent: parentDirOf(target),
			Roots:  roots,
			Error:  fmt.Sprintf("Не удалось открыть каталог: %v", err),
		})
		return
	}

	entries := make([]dpFsEntry, 0, len(dirEntries))
	for _, de := range dirEntries {
		info, infoErr := de.Info()
		if infoErr != nil {
			continue
		}
		isDir := de.IsDir()
		size := info.Size()
		if isDir {
			size = 0
		}
		entries = append(entries, dpFsEntry{
			Name:    de.Name(),
			Path:    filepath.Join(target, de.Name()),
			IsDir:   isDir,
			Size:    size,
			ModTime: info.ModTime().Format("02.01.2006 15:04"),
		})
	}
	sort.Slice(entries, func(i, j int) bool {
		if entries[i].IsDir != entries[j].IsDir {
			return entries[i].IsDir
		}
		return strings.ToLower(entries[i].Name) < strings.ToLower(entries[j].Name)
	})

	_ = m.writeMsg(dpSubFsListResp, dpFsListResp{
		ReqID:   req.ReqID,
		Path:    target,
		Parent:  parentDirOf(target),
		Roots:   roots,
		Entries: entries,
	})
}

func (m *dpFileManager) handleDownload(body []byte) {
	var req dpFsDownloadReq
	if err := json.Unmarshal(body, &req); err != nil || strings.TrimSpace(req.Path) == "" {
		_ = m.writeMsg(dpSubFsDlStart, dpFsDlStartResp{ReqID: req.ReqID, Error: "Некорректный путь к файлу"})
		return
	}
	cleanPath := filepath.Clean(strings.TrimSpace(req.Path))

	m.dlWG.Add(1)
	go func() {
		defer m.dlWG.Done()
		f, err := os.Open(cleanPath)
		if err != nil {
			_ = m.writeMsg(dpSubFsDlStart, dpFsDlStartResp{ReqID: req.ReqID, Error: fmt.Sprintf("Не удалось открыть файл: %v", err)})
			return
		}
		defer f.Close()

		info, err := f.Stat()
		if err != nil {
			_ = m.writeMsg(dpSubFsDlStart, dpFsDlStartResp{ReqID: req.ReqID, Error: fmt.Sprintf("Ошибка чтения свойств файла: %v", err)})
			return
		}
		if info.IsDir() {
			_ = m.writeMsg(dpSubFsDlStart, dpFsDlStartResp{ReqID: req.ReqID, Error: "Нельзя скачать каталог — выберите файл."})
			return
		}
		if info.Size() > dpMaxUploadSize {
			_ = m.writeMsg(dpSubFsDlStart, dpFsDlStartResp{ReqID: req.ReqID, Error: "Файл превышает допустимый размер (512 МБ)."})
			return
		}

		if err := m.writeMsg(dpSubFsDlStart, dpFsDlStartResp{
			ReqID: req.ReqID,
			Name:  info.Name(),
			Size:  info.Size(),
		}); err != nil {
			return
		}

		buf := make([]byte, dpFileChunkSize)
		for {
			if m.ctx.Err() != nil {
				return
			}
			n, readErr := f.Read(buf)
			if n > 0 {
				if err := m.writeMsg(dpSubFsDlChunk, dpFsDlChunkResp{
					ReqID:   req.ReqID,
					DataB64: base64.StdEncoding.EncodeToString(buf[:n]),
				}); err != nil {
					return
				}
			}
			if readErr == io.EOF {
				break
			}
			if readErr != nil {
				_ = m.writeMsg(dpSubFsDlEnd, dpFsDlEndResp{ReqID: req.ReqID, Error: readErr.Error()})
				return
			}
		}
		_ = m.writeMsg(dpSubFsDlEnd, dpFsDlEndResp{ReqID: req.ReqID})
	}()
}

func (m *dpFileManager) handleUploadBegin(body []byte) {
	var req dpFsUploadBeginReq
	if err := json.Unmarshal(body, &req); err != nil {
		_ = m.writeMsg(dpSubFsOpResult, dpFsOpResult{OK: false, Error: "Некорректный запрос загрузки"})
		return
	}
	if req.ReqID == "" {
		_ = m.writeMsg(dpSubFsOpResult, dpFsOpResult{OK: false, Error: "Отсутствует reqId"})
		return
	}
	safeName, err := sanitizeSingleName(req.Name)
	if err != nil {
		_ = m.writeMsg(dpSubFsOpResult, dpFsOpResult{ReqID: req.ReqID, OK: false, Error: err.Error()})
		return
	}
	if req.Size < 0 || req.Size > dpMaxUploadSize {
		_ = m.writeMsg(dpSubFsOpResult, dpFsOpResult{ReqID: req.ReqID, OK: false, Error: "Превышен допустимый размер файла (512 МБ)."})
		return
	}
	dir := filepath.Clean(strings.TrimSpace(req.Dir))
	info, err := os.Stat(dir)
	if err != nil || !info.IsDir() {
		_ = m.writeMsg(dpSubFsOpResult, dpFsOpResult{ReqID: req.ReqID, OK: false, Error: "Целевой каталог недоступен."})
		return
	}

	m.mu.Lock()
	if len(m.uploads) >= dpMaxUploads {
		m.mu.Unlock()
		_ = m.writeMsg(dpSubFsOpResult, dpFsOpResult{ReqID: req.ReqID, OK: false, Error: "Слишком много одновременных загрузок."})
		return
	}
	if prev, exists := m.uploads[req.ReqID]; exists {
		_ = prev.file.Close()
		_ = os.Remove(prev.tmpPath)
		delete(m.uploads, req.ReqID)
	}
	m.mu.Unlock()

	tmpFile, err := os.CreateTemp(dir, ".deskport-upload-*.tmp")
	if err != nil {
		_ = m.writeMsg(dpSubFsOpResult, dpFsOpResult{ReqID: req.ReqID, OK: false, Error: fmt.Sprintf("Нет прав записи в каталог: %v", err)})
		return
	}

	m.mu.Lock()
	m.uploads[req.ReqID] = &activeUpload{
		tmpPath:    tmpFile.Name(),
		targetPath: filepath.Join(dir, safeName),
		file:       tmpFile,
		expected:   req.Size,
	}
	m.mu.Unlock()

	_ = m.writeMsg(dpSubFsOpResult, dpFsOpResult{ReqID: req.ReqID, OK: true, Message: "ready"})
}

func (m *dpFileManager) handleUploadChunk(body []byte) {
	var req dpFsUploadChunkReq
	if err := json.Unmarshal(body, &req); err != nil {
		return
	}
	raw, err := base64.StdEncoding.DecodeString(req.DataB64)
	if err != nil {
		m.abortUpload(req.ReqID, "Ошибка декодирования фрагмента файла.")
		return
	}

	m.mu.Lock()
	u, ok := m.uploads[req.ReqID]
	if !ok {
		m.mu.Unlock()
		return
	}
	if u.written+int64(len(raw)) > dpMaxUploadSize {
		delete(m.uploads, req.ReqID)
		m.mu.Unlock()
		_ = u.file.Close()
		_ = os.Remove(u.tmpPath)
		_ = m.writeMsg(dpSubFsOpResult, dpFsOpResult{ReqID: req.ReqID, OK: false, Error: "Превышен лимит 512 МБ."})
		return
	}
	n, wErr := u.file.Write(raw)
	u.written += int64(n)
	m.mu.Unlock()

	if wErr != nil {
		m.abortUpload(req.ReqID, fmt.Sprintf("Ошибка записи на диск: %v", wErr))
	}
}

func (m *dpFileManager) abortUpload(reqID, errMsg string) {
	m.mu.Lock()
	u, ok := m.uploads[reqID]
	if ok {
		delete(m.uploads, reqID)
	}
	m.mu.Unlock()
	if ok {
		_ = u.file.Close()
		_ = os.Remove(u.tmpPath)
	}
	_ = m.writeMsg(dpSubFsOpResult, dpFsOpResult{ReqID: reqID, OK: false, Error: errMsg})
}

func (m *dpFileManager) handleUploadEnd(body []byte) {
	var req dpFsUploadEndReq
	if err := json.Unmarshal(body, &req); err != nil {
		return
	}

	m.mu.Lock()
	u, ok := m.uploads[req.ReqID]
	if ok {
		delete(m.uploads, req.ReqID)
	}
	m.mu.Unlock()

	if !ok {
		_ = m.writeMsg(dpSubFsOpResult, dpFsOpResult{ReqID: req.ReqID, OK: false, Error: "Активная загрузка не найдена."})
		return
	}
	if err := u.file.Close(); err != nil {
		_ = os.Remove(u.tmpPath)
		_ = m.writeMsg(dpSubFsOpResult, dpFsOpResult{ReqID: req.ReqID, OK: false, Error: fmt.Sprintf("Ошибка закрытия файла: %v", err)})
		return
	}

	// На Windows os.Rename может не перезаписывать существующий файл — удаляем только при успехе подготовки tmp.
	if runtime.GOOS == "windows" {
		_ = os.Remove(u.targetPath)
	}
	if err := os.Rename(u.tmpPath, u.targetPath); err != nil {
		_ = os.Remove(u.tmpPath)
		_ = m.writeMsg(dpSubFsOpResult, dpFsOpResult{ReqID: req.ReqID, OK: false, Error: fmt.Sprintf("Не удалось сохранить файл: %v", err)})
		return
	}
	_ = m.writeMsg(dpSubFsOpResult, dpFsOpResult{
		ReqID:   req.ReqID,
		OK:      true,
		Message: "Файл сохранён: " + filepath.Base(u.targetPath),
	})
}

func (m *dpFileManager) handleMkdir(body []byte) {
	var req dpFsMkdirReq
	if err := json.Unmarshal(body, &req); err != nil {
		_ = m.writeMsg(dpSubFsOpResult, dpFsOpResult{OK: false, Error: "Некорректный запрос создания папки"})
		return
	}
	safeName, err := sanitizeSingleName(req.Name)
	if err != nil {
		_ = m.writeMsg(dpSubFsOpResult, dpFsOpResult{ReqID: req.ReqID, OK: false, Error: err.Error()})
		return
	}
	dir := filepath.Clean(strings.TrimSpace(req.Dir))
	info, err := os.Stat(dir)
	if err != nil || !info.IsDir() {
		_ = m.writeMsg(dpSubFsOpResult, dpFsOpResult{ReqID: req.ReqID, OK: false, Error: "Родительский каталог недоступен."})
		return
	}
	target := filepath.Join(dir, safeName)
	if err := os.Mkdir(target, 0o755); err != nil {
		_ = m.writeMsg(dpSubFsOpResult, dpFsOpResult{ReqID: req.ReqID, OK: false, Error: fmt.Sprintf("Не удалось создать папку: %v", err)})
		return
	}
	_ = m.writeMsg(dpSubFsOpResult, dpFsOpResult{
		ReqID:   req.ReqID,
		OK:      true,
		Message: "Создана папка: " + safeName,
	})
}

// Заглушка использования time, чтобы форматтер и компилятор были довольны при сборке на всех ОС.
var _ = time.RFC3339
