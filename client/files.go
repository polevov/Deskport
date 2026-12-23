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
	"strings"
	"sync"
	"time"
)

const (
	// dpEncJPEG — пользовательское кодирование RFB для медленных каналов (полосы JPEG).
	dpEncJPEG     int32  = -1000
	dpEncJPEGWire uint32 = 0xFFFFFC18 // uint32(int32(-1000))
	// dpEncZlib — пользовательское сжатие без потерь (независимый блок zlib на прямоугольник).
	dpEncZlib     int32  = -1001
	dpEncZlibWire uint32 = 0xFFFFFC17 // uint32(int32(-1001))

	// Стандартные кодирования RFB 3.8 (нативно поддерживаются noVNC и стандартными VNC-клиентами).
	rfbEncZlib  int32 = 6
	rfbEncTight int32 = 7

	// dpMsgType — пользовательский тип RFB-сообщений Дескпорт (качество, мониторы и файлы через буфер обмена).
	dpMsgType byte = 249

	// Подтипы сообщений клиент -> агент.
	dpSubQuality           byte = 1
	dpSubStatsToggle       byte = 2
	dpSubMonitorList       byte = 8
	dpSubMonitorSelect     byte = 9
	dpSubClipFilePushBegin byte = 20
	dpSubClipFilePushChunk byte = 21
	dpSubClipFilePushEnd   byte = 22
	dpSubClipFileCheck     byte = 23
	dpSubClipFilePullReq   byte = 24
	dpSubLockScreen        byte = 30
	dpSubReboot            byte = 31
	dpSubSetPrivacy        byte = 32
	dpSubTypeText          byte = 33

	// Подтипы сообщений агент -> клиент.
	dpSubMonitorState      byte = 14
	dpSubStats             byte = 15
	dpSubClipFileState     byte = 25
	dpSubClipFilePullStart byte = 26
	dpSubClipFilePullChunk byte = 27
	dpSubClipFilePullEnd   byte = 28
	dpSubClipFileOpResult  byte = 29
	dpSubActionResult      byte = 34

	dpMaxMsgSize    = 256 * 1024
	dpFileChunkSize = 64 * 1024
	dpMaxUploadSize = 512 * 1024 * 1024
	dpMaxClipFiles  = 50
	dpMaxUploads    = 16
	dpStageMaxAge   = 24 * time.Hour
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

type dpStatsToggleMsg struct {
	Enabled bool `json:"enabled"`
}

type dpStatsMsg struct {
	FPS      float64 `json:"fps"`
	KBps     float64 `json:"kbps"`
	Codec    string  `json:"codec"`
	Quality  int     `json:"quality"`
	Adaptive bool    `json:"adaptive"`
	WriteMs  float64 `json:"writeMs"`
	Rects    int     `json:"rects"`
}

type dpPrivacyMsg struct {
	Enabled bool `json:"enabled"`
}

type dpTypeTextMsg struct {
	Text       string `json:"text"`
	PressEnter bool   `json:"pressEnter"`
}

type dpActionResultMsg struct {
	Action  string `json:"action"`
	OK      bool   `json:"ok"`
	Message string `json:"message"`
}

type dpClipFileInfo struct {
	Name string `json:"name"`
	Size int64  `json:"size"`
}

type dpClipFileStateResp struct {
	Files []dpClipFileInfo `json:"files"`
	Count int              `json:"count"`
	Error string           `json:"error,omitempty"`
}

type dpClipPushBeginReq struct {
	BatchID string `json:"batchId"`
	ReqID   string `json:"reqId"`
	Index   int    `json:"index"`
	Count   int    `json:"count"`
	Name    string `json:"name"`
	Size    int64  `json:"size"`
}

type dpClipPushChunkReq struct {
	ReqID   string `json:"reqId"`
	DataB64 string `json:"dataB64"`
}

type dpClipPushEndReq struct {
	ReqID string `json:"reqId"`
}

type dpClipPullReq struct {
	ReqID string `json:"reqId"`
}

type dpClipPullStartResp struct {
	ReqID string `json:"reqId"`
	Name  string `json:"name"`
	Size  int64  `json:"size"`
	Index int    `json:"index"`
	Count int    `json:"count"`
	Error string `json:"error,omitempty"`
}

type dpClipPullChunkResp struct {
	ReqID   string `json:"reqId"`
	DataB64 string `json:"dataB64"`
}

type dpClipPullEndResp struct {
	ReqID string `json:"reqId"`
	Error string `json:"error,omitempty"`
}

type dpClipOpResult struct {
	ReqID   string `json:"reqId"`
	BatchID string `json:"batchId,omitempty"`
	OK      bool   `json:"ok"`
	Message string `json:"message,omitempty"`
	Error   string `json:"error,omitempty"`
}

type activeClipUpload struct {
	batchID    string
	batchCount int
	tmpPath    string
	targetPath string
	file       *os.File
	expected   int64
	written    int64
}

type activeClipBatch struct {
	dir       string
	expected  int
	donePaths []string
}

type dpClipFileManager struct {
	ctx        context.Context
	canUse     bool
	desktop    desktopBackend
	writeMsg   func(subType byte, payload any) error
	stageRoot  string

	mu        sync.Mutex
	uploads   map[string]*activeClipUpload
	batches   map[string]*activeClipBatch
	lastSig   string
	pullWG    sync.WaitGroup
	watchWG   sync.WaitGroup
	watchOnce sync.Once
}

func resolveClipStageRoot() string {
	// На Windows служба работает под SYSTEM (Session 0), поэтому кладём файлы
	// в общий каталог, доступный интерактивному пользователю при нажатии Ctrl+V.
	if runtime.GOOS == "windows" {
		if pub := strings.TrimSpace(os.Getenv("PUBLIC")); pub != "" {
			return filepath.Join(pub, "DeskportClipboard")
		}
		if pd := strings.TrimSpace(os.Getenv("ProgramData")); pd != "" {
			return filepath.Join(pd, "Deskport", "clipboard")
		}
	}
	return filepath.Join(os.TempDir(), "deskport-clipboard")
}

func cleanupOldClipStages(root string) {
	entries, err := os.ReadDir(root)
	if err != nil {
		return
	}
	cutoff := time.Now().Add(-dpStageMaxAge)
	for _, de := range entries {
		if !de.IsDir() {
			continue
		}
		if info, iErr := de.Info(); iErr == nil && info.ModTime().Before(cutoff) {
			_ = os.RemoveAll(filepath.Join(root, de.Name()))
		}
	}
}

func newDPClipFileManager(
	ctx context.Context,
	canUse bool,
	desktop desktopBackend,
	writeMsg func(subType byte, payload any) error,
) *dpClipFileManager {
	root := resolveClipStageRoot()
	if canUse {
		_ = os.MkdirAll(root, 0o755)
		cleanupOldClipStages(root)
	}
	return &dpClipFileManager{
		ctx:       ctx,
		canUse:    canUse,
		desktop:   desktop,
		writeMsg:  writeMsg,
		stageRoot: root,
		uploads:   make(map[string]*activeClipUpload),
		batches:   make(map[string]*activeClipBatch),
	}
}

func (m *dpClipFileManager) StartWatcher() {
	m.startWatcher(true)
}

func (m *dpClipFileManager) startWatcher(sendInitial bool) {
	if !m.canUse || m.desktop == nil {
		return
	}
	m.watchOnce.Do(func() {
		m.watchWG.Add(1)
		go func() {
			defer m.watchWG.Done()
			if sendInitial {
				m.reportClipboardState(true)
			}
			ticker := time.NewTicker(2 * time.Second)
			defer ticker.Stop()
			for {
				select {
				case <-m.ctx.Done():
					return
				case <-ticker.C:
					m.reportClipboardState(false)
				}
			}
		}()
	})
}

func (m *dpClipFileManager) Close() {
	m.watchWG.Wait()
	m.pullWG.Wait()
	m.mu.Lock()
	defer m.mu.Unlock()
	for id, u := range m.uploads {
		_ = u.file.Close()
		_ = os.Remove(u.tmpPath)
		delete(m.uploads, id)
	}
	// Не удаляем уже завершённые батчи, чтобы Ctrl+V на удалённом ПК
	// сработал даже если оператор сразу закрыл сессию.
	m.batches = make(map[string]*activeClipBatch)
}

func sanitizeSingleName(name string) (string, error) {
	trimmed := strings.TrimSpace(name)
	if trimmed == "" || trimmed == "." || trimmed == ".." {
		return "", errors.New("некорректное имя файла")
	}
	if strings.ContainsAny(trimmed, "/\\\x00") {
		return "", errors.New("имя не должно содержать разделители пути")
	}
	base := filepath.Base(trimmed)
	if base == "" || base == "." || base == ".." {
		return "", errors.New("некорректное имя файла")
	}
	return base, nil
}

func (m *dpClipFileManager) readValidClipFiles() ([]string, []dpClipFileInfo, string) {
	if m.desktop == nil {
		return nil, nil, ""
	}
	paths, err := m.desktop.GetClipboardFiles()
	if err != nil || len(paths) == 0 {
		return nil, nil, ""
	}
	validPaths := make([]string, 0, len(paths))
	infos := make([]dpClipFileInfo, 0, len(paths))
	var sigBuilder strings.Builder
	for _, p := range paths {
		if len(validPaths) >= dpMaxClipFiles {
			break
		}
		clean := filepath.Clean(strings.TrimSpace(p))
		if clean == "" {
			continue
		}
		st, sErr := os.Stat(clean)
		if sErr != nil || !st.Mode().IsRegular() {
			continue
		}
		validPaths = append(validPaths, clean)
		infos = append(infos, dpClipFileInfo{Name: st.Name(), Size: st.Size()})
		fmt.Fprintf(&sigBuilder, "%s|%d|%d;", clean, st.Size(), st.ModTime().UnixNano())
	}
	return validPaths, infos, sigBuilder.String()
}

func (m *dpClipFileManager) reportClipboardState(force bool) {
	_, infos, sig := m.readValidClipFiles()
	m.mu.Lock()
	changed := force || sig != m.lastSig
	m.lastSig = sig
	m.mu.Unlock()
	if !changed {
		return
	}
	_ = m.writeMsg(dpSubClipFileState, dpClipFileStateResp{
		Files: infos,
		Count: len(infos),
	})
}

func (m *dpClipFileManager) Handle(subType byte, body []byte) {
	if !m.canUse {
		const denied = "Передача файлов через буфер обмена запрещена матрицей прав."
		switch subType {
		case dpSubClipFilePushBegin:
			var req dpClipPushBeginReq
			_ = json.Unmarshal(body, &req)
			_ = m.writeMsg(dpSubClipFileOpResult, dpClipOpResult{ReqID: req.ReqID, BatchID: req.BatchID, OK: false, Error: denied})
		case dpSubClipFilePushEnd:
			var req dpClipPushEndReq
			_ = json.Unmarshal(body, &req)
			_ = m.writeMsg(dpSubClipFileOpResult, dpClipOpResult{ReqID: req.ReqID, OK: false, Error: denied})
		case dpSubClipFileCheck:
			_ = m.writeMsg(dpSubClipFileState, dpClipFileStateResp{Error: denied})
		case dpSubClipFilePullReq:
			var req dpClipPullReq
			_ = json.Unmarshal(body, &req)
			_ = m.writeMsg(dpSubClipFilePullStart, dpClipPullStartResp{ReqID: req.ReqID, Error: denied})
		}
		return
	}

	switch subType {
	case dpSubClipFilePushBegin:
		m.startWatcher(false)
		m.handlePushBegin(body)
	case dpSubClipFilePushChunk:
		m.handlePushChunk(body)
	case dpSubClipFilePushEnd:
		m.handlePushEnd(body)
	case dpSubClipFileCheck:
		m.startWatcher(false)
		m.reportClipboardState(true)
	case dpSubClipFilePullReq:
		m.startWatcher(false)
		m.handlePullReq(body)
	}
}

func (m *dpClipFileManager) handlePushBegin(body []byte) {
	var req dpClipPushBeginReq
	if err := json.Unmarshal(body, &req); err != nil {
		_ = m.writeMsg(dpSubClipFileOpResult, dpClipOpResult{OK: false, Error: "Некорректный запрос передачи файла"})
		return
	}
	if req.ReqID == "" {
		_ = m.writeMsg(dpSubClipFileOpResult, dpClipOpResult{OK: false, Error: "Отсутствует reqId"})
		return
	}
	safeName, err := sanitizeSingleName(req.Name)
	if err != nil {
		_ = m.writeMsg(dpSubClipFileOpResult, dpClipOpResult{ReqID: req.ReqID, BatchID: req.BatchID, OK: false, Error: err.Error()})
		return
	}
	if req.Size < 0 || req.Size > dpMaxUploadSize {
		_ = m.writeMsg(dpSubClipFileOpResult, dpClipOpResult{ReqID: req.ReqID, BatchID: req.BatchID, OK: false, Error: "Файл превышает допустимый размер (512 МБ)."})
		return
	}
	batchID := strings.TrimSpace(req.BatchID)
	if batchID == "" {
		batchID = req.ReqID
	}
	batchCount := req.Count
	if batchCount <= 0 {
		batchCount = 1
	}
	if batchCount > dpMaxClipFiles {
		_ = m.writeMsg(dpSubClipFileOpResult, dpClipOpResult{ReqID: req.ReqID, BatchID: batchID, OK: false, Error: fmt.Sprintf("Слишком много файлов за раз (лимит %d).", dpMaxClipFiles)})
		return
	}

	safeBatchDir := strings.Map(func(r rune) rune {
		if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '_' || r == '-' {
			return r
		}
		return '_'
	}, batchID)
	if safeBatchDir == "" {
		safeBatchDir = fmt.Sprintf("batch_%d", time.Now().UnixNano())
	}

	m.mu.Lock()
	if len(m.uploads) >= dpMaxUploads {
		m.mu.Unlock()
		_ = m.writeMsg(dpSubClipFileOpResult, dpClipOpResult{ReqID: req.ReqID, BatchID: batchID, OK: false, Error: "Слишком много одновременных передач."})
		return
	}
	batch, exists := m.batches[batchID]
	if !exists {
		dir := filepath.Join(m.stageRoot, safeBatchDir)
		if mkErr := os.MkdirAll(dir, 0o755); mkErr != nil {
			m.mu.Unlock()
			_ = m.writeMsg(dpSubClipFileOpResult, dpClipOpResult{ReqID: req.ReqID, BatchID: batchID, OK: false, Error: fmt.Sprintf("Не удалось создать каталог буфера: %v", mkErr)})
			return
		}
		batch = &activeClipBatch{dir: dir, expected: batchCount}
		m.batches[batchID] = batch
	}
	if prev, ok := m.uploads[req.ReqID]; ok {
		_ = prev.file.Close()
		_ = os.Remove(prev.tmpPath)
		delete(m.uploads, req.ReqID)
	}
	batchDir := batch.dir
	m.mu.Unlock()

	tmpFile, err := os.CreateTemp(batchDir, ".deskport-clip-*.tmp")
	if err != nil {
		_ = m.writeMsg(dpSubClipFileOpResult, dpClipOpResult{ReqID: req.ReqID, BatchID: batchID, OK: false, Error: fmt.Sprintf("Ошибка создания временного файла: %v", err)})
		return
	}

	m.mu.Lock()
	m.uploads[req.ReqID] = &activeClipUpload{
		batchID:    batchID,
		batchCount: batchCount,
		tmpPath:    tmpFile.Name(),
		targetPath: filepath.Join(batchDir, safeName),
		file:       tmpFile,
		expected:   req.Size,
	}
	m.mu.Unlock()

	_ = m.writeMsg(dpSubClipFileOpResult, dpClipOpResult{ReqID: req.ReqID, BatchID: batchID, OK: true, Message: "ready"})
}

func (m *dpClipFileManager) handlePushChunk(body []byte) {
	var req dpClipPushChunkReq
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
		_ = m.writeMsg(dpSubClipFileOpResult, dpClipOpResult{ReqID: req.ReqID, BatchID: u.batchID, OK: false, Error: "Превышен лимит 512 МБ."})
		return
	}
	n, wErr := u.file.Write(raw)
	u.written += int64(n)
	m.mu.Unlock()

	if wErr != nil {
		m.abortUpload(req.ReqID, fmt.Sprintf("Ошибка записи на диск: %v", wErr))
	}
}

func (m *dpClipFileManager) abortUpload(reqID, errMsg string) {
	m.mu.Lock()
	u, ok := m.uploads[reqID]
	if ok {
		delete(m.uploads, reqID)
	}
	m.mu.Unlock()
	batchID := ""
	if ok {
		batchID = u.batchID
		_ = u.file.Close()
		_ = os.Remove(u.tmpPath)
	}
	_ = m.writeMsg(dpSubClipFileOpResult, dpClipOpResult{ReqID: reqID, BatchID: batchID, OK: false, Error: errMsg})
}

func (m *dpClipFileManager) handlePushEnd(body []byte) {
	var req dpClipPushEndReq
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
		_ = m.writeMsg(dpSubClipFileOpResult, dpClipOpResult{ReqID: req.ReqID, OK: false, Error: "Активная передача не найдена."})
		return
	}
	if err := u.file.Close(); err != nil {
		_ = os.Remove(u.tmpPath)
		_ = m.writeMsg(dpSubClipFileOpResult, dpClipOpResult{ReqID: req.ReqID, BatchID: u.batchID, OK: false, Error: fmt.Sprintf("Ошибка закрытия файла: %v", err)})
		return
	}
	_ = os.Chmod(u.tmpPath, 0o644)
	if runtime.GOOS == "windows" {
		_ = os.Remove(u.targetPath)
	}
	if err := os.Rename(u.tmpPath, u.targetPath); err != nil {
		_ = os.Remove(u.tmpPath)
		_ = m.writeMsg(dpSubClipFileOpResult, dpClipOpResult{ReqID: req.ReqID, BatchID: u.batchID, OK: false, Error: fmt.Sprintf("Не удалось сохранить файл: %v", err)})
		return
	}

	var batchPaths []string
	m.mu.Lock()
	batch, exists := m.batches[u.batchID]
	if exists {
		batch.donePaths = append(batch.donePaths, u.targetPath)
		if len(batch.donePaths) >= batch.expected {
			batchPaths = make([]string, len(batch.donePaths))
			copy(batchPaths, batch.donePaths)
			delete(m.batches, u.batchID)
		}
	}
	m.mu.Unlock()

	if len(batchPaths) > 0 {
		if m.desktop == nil {
			_ = m.writeMsg(dpSubClipFileOpResult, dpClipOpResult{ReqID: req.ReqID, BatchID: u.batchID, OK: false, Error: "Буфер обмена ОС недоступен."})
			return
		}
		if err := m.desktop.SetClipboardFiles(batchPaths); err != nil {
			_ = m.writeMsg(dpSubClipFileOpResult, dpClipOpResult{ReqID: req.ReqID, BatchID: u.batchID, OK: false, Error: fmt.Sprintf("Не удалось поместить файлы в буфер ПК: %v", err)})
			return
		}
		m.reportClipboardState(true)
		var msg string
		if len(batchPaths) == 1 {
			msg = fmt.Sprintf("«%s» скопирован в буфер ПК — нажмите Ctrl+V", filepath.Base(batchPaths[0]))
		} else {
			msg = fmt.Sprintf("В буфер ПК скопировано файлов: %d — нажмите Ctrl+V", len(batchPaths))
		}
		_ = m.writeMsg(dpSubClipFileOpResult, dpClipOpResult{ReqID: req.ReqID, BatchID: u.batchID, OK: true, Message: msg})
		return
	}

	_ = m.writeMsg(dpSubClipFileOpResult, dpClipOpResult{
		ReqID:   req.ReqID,
		BatchID: u.batchID,
		OK:      true,
		Message: "Получен: " + filepath.Base(u.targetPath),
	})
}

func (m *dpClipFileManager) handlePullReq(body []byte) {
	var req dpClipPullReq
	_ = json.Unmarshal(body, &req)
	paths, _, _ := m.readValidClipFiles()
	if len(paths) == 0 {
		_ = m.writeMsg(dpSubClipFilePullStart, dpClipPullStartResp{
			ReqID: req.ReqID,
			Error: "В буфере обмена удалённого ПК нет скопированных файлов (выделите файл и нажмите Ctrl+C).",
		})
		return
	}

	m.pullWG.Add(1)
	go func() {
		defer m.pullWG.Done()
		total := len(paths)
		for idx, p := range paths {
			if m.ctx.Err() != nil {
				return
			}
			fReqID := fmt.Sprintf("%s_%d", req.ReqID, idx)
			f, err := os.Open(p)
			if err != nil {
				_ = m.writeMsg(dpSubClipFilePullStart, dpClipPullStartResp{ReqID: fReqID, Index: idx, Count: total, Error: fmt.Sprintf("Не удалось открыть «%s»: %v", filepath.Base(p), err)})
				continue
			}
			info, sErr := f.Stat()
			if sErr != nil || !info.Mode().IsRegular() {
				_ = f.Close()
				continue
			}
			if info.Size() > dpMaxUploadSize {
				_ = f.Close()
				_ = m.writeMsg(dpSubClipFilePullStart, dpClipPullStartResp{ReqID: fReqID, Name: info.Name(), Index: idx, Count: total, Error: fmt.Sprintf("Файл «%s» превышает лимит 512 МБ.", info.Name())})
				continue
			}
			if err := m.writeMsg(dpSubClipFilePullStart, dpClipPullStartResp{
				ReqID: fReqID,
				Name:  info.Name(),
				Size:  info.Size(),
				Index: idx,
				Count: total,
			}); err != nil {
				_ = f.Close()
				return
			}

			buf := make([]byte, dpFileChunkSize)
			var sendErr error
			for {
				if m.ctx.Err() != nil {
					_ = f.Close()
					return
				}
				n, rErr := f.Read(buf)
				if n > 0 {
					if wErr := m.writeMsg(dpSubClipFilePullChunk, dpClipPullChunkResp{
						ReqID:   fReqID,
						DataB64: base64.StdEncoding.EncodeToString(buf[:n]),
					}); wErr != nil {
						_ = f.Close()
						return
					}
				}
				if rErr == io.EOF {
					break
				}
				if rErr != nil {
					sendErr = rErr
					break
				}
			}
			_ = f.Close()
			endResp := dpClipPullEndResp{ReqID: fReqID}
			if sendErr != nil {
				endResp.Error = sendErr.Error()
			}
			if err := m.writeMsg(dpSubClipFilePullEnd, endResp); err != nil {
				return
			}
		}
	}()
}
