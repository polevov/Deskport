package main

import (
	"bufio"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net"
	"sync"
	"time"
)

type indicatorStateMsg struct {
	Type       string `json:"type"`
	Mode       string `json:"mode"` // approval | active | locked
	Operator   string `json:"operator,omitempty"`
	CanControl bool   `json:"canControl,omitempty"`
	TimeoutSec int    `json:"timeoutSec,omitempty"`
}

type indicatorEventMsg struct {
	Type  string `json:"type"` // auth | approve | reject | disconnect
	Token string `json:"token,omitempty"`
}

// indicatorController управляет одним окном индикатора сеанса:
// запрос подтверждения -> статус активного сеанса -> блокировка ввода.
// Окно живёт в отдельном процессе (Windows — активная сессия, Linux — GTK-скрипт)
// и общается с агентом по локальному TCP.
type indicatorController struct {
	ctx          context.Context
	operator     string
	canControl   bool
	persistent   bool
	onDisconnect func()
	events       chan string

	mu      sync.Mutex
	ln      net.Listener
	conn    net.Conn
	cleanup func()
	started bool
	closed  bool
	locked  bool
}

func newIndicatorController(
	ctx context.Context,
	operator string,
	canControl bool,
	persistent bool,
	onDisconnect func(),
) *indicatorController {
	return &indicatorController{
		ctx:          ctx,
		operator:     operator,
		canControl:   canControl,
		persistent:   persistent,
		onDisconnect: onDisconnect,
		events:       make(chan string, 8),
	}
}

func generateIndicatorToken() string {
	var b [24]byte
	if _, err := rand.Read(b[:]); err != nil {
		return fmt.Sprintf("%d", time.Now().UnixNano())
	}
	return hex.EncodeToString(b[:])
}

func (c *indicatorController) activeState() indicatorStateMsg {
	return indicatorStateMsg{
		Type:       "state",
		Mode:       "active",
		Operator:   c.operator,
		CanControl: c.canControl,
	}
}

func (c *indicatorController) lockedState() indicatorStateMsg {
	return indicatorStateMsg{
		Type:       "state",
		Mode:       "locked",
		Operator:   c.operator,
		CanControl: c.canControl,
	}
}

func (c *indicatorController) approvalState(timeoutSec int) indicatorStateMsg {
	return indicatorStateMsg{
		Type:       "state",
		Mode:       "approval",
		Operator:   c.operator,
		CanControl: c.canControl,
		TimeoutSec: timeoutSec,
	}
}

func (c *indicatorController) sendLineLocked(v any) error {
	if c.conn == nil {
		return errors.New("индикатор не подключён")
	}
	data, err := json.Marshal(v)
	if err != nil {
		return err
	}
	data = append(data, '\n')
	_ = c.conn.SetWriteDeadline(time.Now().Add(2 * time.Second))
	_, err = c.conn.Write(data)
	_ = c.conn.SetWriteDeadline(time.Time{})
	return err
}

func (c *indicatorController) sendStateLocked(st indicatorStateMsg) error {
	return c.sendLineLocked(st)
}

func (c *indicatorController) startHelperLocked(initial indicatorStateMsg) error {
	if c.started {
		return c.sendStateLocked(initial)
	}
	if c.closed {
		return errors.New("индикатор уже закрыт")
	}
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return fmt.Errorf("listen: %w", err)
	}
	token := generateIndicatorToken()
	cleanup, err := launchIndicatorHelper(ln.Addr().String(), token)
	if err != nil {
		_ = ln.Close()
		return err
	}
	if tcpLn, ok := ln.(*net.TCPListener); ok {
		_ = tcpLn.SetDeadline(time.Now().Add(8 * time.Second))
	}
	var conn net.Conn
	var reader *bufio.Reader
	deadline := time.Now().Add(8 * time.Second)
	for {
		conn, err = ln.Accept()
		if err != nil {
			_ = ln.Close()
			if cleanup != nil {
				cleanup()
			}
			return fmt.Errorf("индикатор не подключился: %w", err)
		}
		_ = conn.SetReadDeadline(time.Now().Add(4 * time.Second))
		r := bufio.NewReader(conn)
		line, readErr := r.ReadBytes('\n')
		if readErr != nil {
			_ = conn.Close()
			if time.Now().After(deadline) {
				_ = ln.Close()
				if cleanup != nil {
					cleanup()
				}
				return fmt.Errorf("нет авторизации индикатора: %w", readErr)
			}
			continue
		}
		var auth indicatorEventMsg
		if json.Unmarshal(line, &auth) != nil || auth.Type != "auth" || auth.Token != token {
			_ = conn.Close()
			if time.Now().After(deadline) {
				_ = ln.Close()
				if cleanup != nil {
					cleanup()
				}
				return errors.New("неверный токен индикатора")
			}
			continue
		}
		_ = conn.SetReadDeadline(time.Time{})
		reader = r
		break
	}
	if tcpLn, ok := ln.(*net.TCPListener); ok {
		_ = tcpLn.SetDeadline(time.Time{})
	}
	c.ln = ln
	c.conn = conn
	c.cleanup = cleanup
	c.started = true
	if err := c.sendStateLocked(initial); err != nil {
		c.stopHelperLocked()
		return fmt.Errorf("отправка состояния индикатору: %w", err)
	}
	go c.readLoop(reader)
	return nil
}

func (c *indicatorController) readLoop(reader *bufio.Reader) {
	scanner := bufio.NewScanner(reader)
	scanner.Buffer(make([]byte, 4096), 64*1024)
	for scanner.Scan() {
		var ev indicatorEventMsg
		if json.Unmarshal(scanner.Bytes(), &ev) != nil {
			continue
		}
		switch ev.Type {
		case "approve", "reject":
			select {
			case c.events <- ev.Type:
			default:
			}
		case "disconnect":
			if cb := c.onDisconnect; cb != nil {
				cb()
			}
		}
	}
}

func (c *indicatorController) stopHelperLocked() {
	if c.conn != nil {
		_ = c.sendLineLocked(map[string]string{"type": "close"})
		_ = c.conn.Close()
		c.conn = nil
	}
	if c.ln != nil {
		_ = c.ln.Close()
		c.ln = nil
	}
	if c.cleanup != nil {
		c.cleanup()
		c.cleanup = nil
	}
	c.started = false
}

// RequestApproval показывает окно подтверждения подключения и ждёт выбор пользователя.
func (c *indicatorController) RequestApproval(timeout time.Duration) (bool, string) {
	timeoutSec := int(timeout.Seconds())
	if timeoutSec < 5 {
		timeoutSec = 30
	}
	c.mu.Lock()
	err := c.startHelperLocked(c.approvalState(timeoutSec))
	c.mu.Unlock()
	if err != nil {
		return false, fmt.Sprintf("не удалось показать окно подтверждения: %v", err)
	}

	timer := time.NewTimer(timeout)
	defer timer.Stop()
	for {
		select {
		case ev := <-c.events:
			switch ev {
			case "approve":
				c.mu.Lock()
				if !c.closed {
					_ = c.sendStateLocked(c.activeState())
				}
				c.mu.Unlock()
				return true, "разрешено пользователем"
			case "reject":
				c.Close()
				return false, "пользователь отклонил подключение"
			}
		case <-timer.C:
			c.Close()
			return false, fmt.Sprintf("истекло время ожидания ответа (%d сек.)", timeoutSec)
		case <-c.ctx.Done():
			c.Close()
			return false, "сессия отменена"
		}
	}
}

// SetLocked переключает надпись в том же окне между статусом сеанса и «Ввод заблокирован».
func (c *indicatorController) SetLocked(locked bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.closed {
		return
	}
	c.locked = locked
	if locked {
		st := c.lockedState()
		if !c.started {
			if err := c.startHelperLocked(st); err != nil {
				log.Printf("session-indicator: не удалось показать уведомление о блокировке ввода: %v", err)
			}
			return
		}
		if err := c.sendStateLocked(st); err != nil {
			log.Printf("session-indicator: не удалось обновить окно (%v)", err)
		}
		return
	}
	if !c.started {
		return
	}
	if c.persistent {
		if err := c.sendStateLocked(c.activeState()); err != nil {
			log.Printf("session-indicator: не удалось вернуть статус сеанса (%v)", err)
		}
		return
	}
	// Сессия без предварительного подтверждения: окно блокировки ввода больше не нужно.
	c.stopHelperLocked()
}

func (c *indicatorController) Close() {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.closed {
		return
	}
	c.closed = true
	c.stopHelperLocked()
}
