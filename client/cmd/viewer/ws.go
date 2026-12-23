package main

import (
	"bufio"
	"crypto/rand"
	"crypto/sha1"
	"crypto/tls"
	"encoding/base64"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"
)

const (
	wsMagicGUID  = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
	wsMaxPayload = 16 * 1024 * 1024
	wsOpContinue = 0x0
	wsOpText     = 0x1
	wsOpBinary   = 0x2
	wsOpClose    = 0x8
	wsOpPing     = 0x9
	wsOpPong     = 0xA
)

type wsConn struct {
	conn     net.Conn
	rw       *bufio.ReadWriter
	writeMu  sync.Mutex
	closed   bool
	isClient bool
}

func wsAccept(w http.ResponseWriter, r *http.Request) (*wsConn, error) {
	if !strings.EqualFold(r.Header.Get("Upgrade"), "websocket") {
		return nil, errors.New("ожидается заголовок Upgrade: websocket")
	}
	key := strings.TrimSpace(r.Header.Get("Sec-WebSocket-Key"))
	if key == "" {
		return nil, errors.New("отсутствует Sec-WebSocket-Key")
	}
	hijacker, ok := w.(http.Hijacker)
	if !ok {
		return nil, errors.New("сервер не поддерживает WebSocket hijack")
	}
	conn, rw, err := hijacker.Hijack()
	if err != nil {
		return nil, err
	}

	h := sha1.Sum([]byte(key + wsMagicGUID))
	accept := base64.StdEncoding.EncodeToString(h[:])

	resp := "HTTP/1.1 101 Switching Protocols\r\n" +
		"Upgrade: websocket\r\n" +
		"Connection: Upgrade\r\n" +
		"Sec-WebSocket-Accept: " + accept + "\r\n\r\n"
	if _, err := rw.WriteString(resp); err != nil {
		_ = conn.Close()
		return nil, err
	}
	if err := rw.Flush(); err != nil {
		_ = conn.Close()
		return nil, err
	}
	return &wsConn{conn: conn, rw: rw, isClient: false}, nil
}

// wsDialRemote открывает RFC 6455 WebSocket-соединение к серверу Дескпорт без внешних зависимостей.
func wsDialRemote(serverURL, pathAndQuery string, insecure bool) (*wsConn, error) {
	u, err := url.Parse(strings.TrimRight(serverURL, "/"))
	if err != nil {
		return nil, err
	}
	host := u.Host
	useTLS := strings.EqualFold(u.Scheme, "https") || strings.EqualFold(u.Scheme, "wss")
	if u.Port() == "" {
		if useTLS {
			host = net.JoinHostPort(u.Hostname(), "443")
		} else {
			host = net.JoinHostPort(u.Hostname(), "80")
		}
	}

	dialer := &net.Dialer{Timeout: 10 * time.Second}
	var conn net.Conn
	if useTLS {
		conn, err = tls.DialWithDialer(dialer, "tcp", host, &tls.Config{
			MinVersion:         tls.VersionTLS12,
			InsecureSkipVerify: insecure, //nolint:gosec // задаётся пользователем при входе на стенд
		})
	} else {
		conn, err = dialer.Dial("tcp", host)
	}
	if err != nil {
		return nil, err
	}

	var keyBytes [16]byte
	if _, err := rand.Read(keyBytes[:]); err != nil {
		_ = conn.Close()
		return nil, err
	}
	wsKey := base64.StdEncoding.EncodeToString(keyBytes[:])

	rw := bufio.NewReadWriter(bufio.NewReader(conn), bufio.NewWriter(conn))
	reqStr := fmt.Sprintf("GET %s HTTP/1.1\r\nHost: %s\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: %s\r\nSec-WebSocket-Version: 13\r\n\r\n",
		pathAndQuery, u.Host, wsKey)
	if _, err := rw.WriteString(reqStr); err != nil {
		_ = conn.Close()
		return nil, err
	}
	if err := rw.Flush(); err != nil {
		_ = conn.Close()
		return nil, err
	}

	statusLine, err := rw.ReadString('\n')
	if err != nil {
		_ = conn.Close()
		return nil, fmt.Errorf("ошибка чтения ответа WebSocket: %w", err)
	}
	if !strings.Contains(statusLine, " 101 ") {
		_ = conn.Close()
		return nil, fmt.Errorf("сервер отклонил WebSocket: %s", strings.TrimSpace(statusLine))
	}
	for {
		line, err := rw.ReadString('\n')
		if err != nil {
			_ = conn.Close()
			return nil, err
		}
		if line == "\r\n" || line == "\n" {
			break
		}
	}
	return &wsConn{conn: conn, rw: rw, isClient: true}, nil
}

func (c *wsConn) ReadMessage() (byte, []byte, error) {
	var msg []byte
	var msgOp byte
	for {
		var hdr [2]byte
		if _, err := io.ReadFull(c.rw, hdr[:]); err != nil {
			return 0, nil, err
		}
		fin := (hdr[0] & 0x80) != 0
		op := hdr[0] & 0x0F
		masked := (hdr[1] & 0x80) != 0
		length := uint64(hdr[1] & 0x7F)

		switch length {
		case 126:
			var ext [2]byte
			if _, err := io.ReadFull(c.rw, ext[:]); err != nil {
				return 0, nil, err
			}
			length = uint64(binary.BigEndian.Uint16(ext[:]))
		case 127:
			var ext [8]byte
			if _, err := io.ReadFull(c.rw, ext[:]); err != nil {
				return 0, nil, err
			}
			length = binary.BigEndian.Uint64(ext[:])
		}
		if length > wsMaxPayload {
			return 0, nil, errors.New("превышен максимальный размер WebSocket-кадра")
		}

		var mask [4]byte
		if masked {
			if _, err := io.ReadFull(c.rw, mask[:]); err != nil {
				return 0, nil, err
			}
		}

		payload := make([]byte, length)
		if length > 0 {
			if _, err := io.ReadFull(c.rw, payload); err != nil {
				return 0, nil, err
			}
			if masked {
				for i := range payload {
					payload[i] ^= mask[i&3]
				}
			}
		}

		switch op {
		case wsOpClose:
			return wsOpClose, nil, io.EOF
		case wsOpPing:
			_ = c.writeFrame(wsOpPong, payload)
			continue
		case wsOpPong:
			continue
		case wsOpText, wsOpBinary:
			if fin {
				return op, payload, nil
			}
			msgOp = op
			msg = payload
		case wsOpContinue:
			if msgOp == 0 {
				return 0, nil, errors.New("неожиданный continuation-кадр")
			}
			if uint64(len(msg))+length > wsMaxPayload {
				return 0, nil, errors.New("превышен максимальный размер фрагментированного сообщения")
			}
			msg = append(msg, payload...)
			if fin {
				return msgOp, msg, nil
			}
		default:
			return 0, nil, errors.New("неподдерживаемый WebSocket opcode")
		}
	}
}

func (c *wsConn) ReadBinary() ([]byte, error) {
	_, payload, err := c.ReadMessage()
	return payload, err
}

func (c *wsConn) writeFrame(op byte, payload []byte) error {
	c.writeMu.Lock()
	defer c.writeMu.Unlock()
	if c.closed {
		return io.EOF
	}
	var hdr [14]byte
	hdr[0] = 0x80 | op
	n := len(payload)
	hdrLen := 2
	switch {
	case n <= 125:
		hdr[1] = byte(n)
	case n <= 65535:
		hdr[1] = 126
		binary.BigEndian.PutUint16(hdr[2:4], uint16(n))
		hdrLen = 4
	default:
		hdr[1] = 127
		binary.BigEndian.PutUint64(hdr[2:10], uint64(n))
		hdrLen = 10
	}
	if c.isClient {
		hdr[1] |= 0x80
		var mask [4]byte
		_, _ = rand.Read(mask[:])
		copy(hdr[hdrLen:hdrLen+4], mask[:])
		hdrLen += 4
		if _, err := c.rw.Write(hdr[:hdrLen]); err != nil {
			return err
		}
		if n > 0 {
			maskedBuf := make([]byte, n)
			for i := 0; i < n; i++ {
				maskedBuf[i] = payload[i] ^ mask[i&3]
			}
			if _, err := c.rw.Write(maskedBuf); err != nil {
				return err
			}
		}
		return c.rw.Flush()
	}

	if _, err := c.rw.Write(hdr[:hdrLen]); err != nil {
		return err
	}
	if n > 0 {
		if _, err := c.rw.Write(payload); err != nil {
			return err
		}
	}
	return c.rw.Flush()
}

func (c *wsConn) WriteBinary(payload []byte) error {
	return c.writeFrame(wsOpBinary, payload)
}

func (c *wsConn) WriteText(msg string) error {
	return c.writeFrame(wsOpText, []byte(msg))
}

func (c *wsConn) Close() {
	c.writeMu.Lock()
	if c.closed {
		c.writeMu.Unlock()
		return
	}
	c.closed = true
	c.writeMu.Unlock()
	_ = c.conn.Close()
}
