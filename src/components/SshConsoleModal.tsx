import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  ClipboardCopy,
  ClipboardPaste,
  Eraser,
  Maximize2,
  Minimize2,
  PhoneOff,
  RefreshCw,
  ShieldCheck,
  Terminal as TerminalIcon,
} from 'lucide-react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import { api } from '../lib/api.ts';
import type { Device } from '../types.ts';

interface SshConsoleModalProps {
  device: Device | null;
  onClose: () => void;
  onSessionChanged?: () => void;
}

type SshState = 'form' | 'connecting' | 'connected' | 'error' | 'closed';

function formatDuration(sec: number): string {
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

export function SshConsoleModal({
  device,
  onClose,
  onSessionChanged,
}: SshConsoleModalProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const termHostRef = useRef<HTMLDivElement | null>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const activeSessionIdRef = useRef<string | null>(null);

  const [state, setState] = useState<SshState>('form');
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [sshUser, setSshUser] = useState('');
  const [sshPort, setSshPort] = useState('22');
  const [authMode, setAuthMode] = useState<'password' | 'key'>('password');
  const [password, setPassword] = useState('');
  const [privateKey, setPrivateKey] = useState('');
  const [passphrase, setPassphrase] = useState('');
  const [canClipboard, setCanClipboard] = useState(true);
  const [fontSize, setFontSize] = useState(13);
  const [elapsedSec, setElapsedSec] = useState(0);
  const [isFullscreen, setIsFullscreen] = useState(false);

  const showNotice = useCallback((msg: string) => {
    setNotice(msg);
    window.setTimeout(() => setNotice((prev) => (prev === msg ? null : prev)), 2200);
  }, []);

  const teardown = useCallback(() => {
    if (wsRef.current) {
      try {
        wsRef.current.close();
      } catch {
        // ignore
      }
      wsRef.current = null;
    }
    if (termRef.current) {
      try {
        termRef.current.dispose();
      } catch {
        // ignore
      }
      termRef.current = null;
    }
    fitRef.current = null;
  }, []);

  // Reset form when device changes
  useEffect(() => {
    if (!device) return;
    teardown();
    setState('form');
    setErrorMessage(null);
    setPassword('');
    setPrivateKey('');
    setPassphrase('');
    setElapsedSec(0);
    if (device.os.toLowerCase().includes('windows')) {
      setSshUser('Administrator');
    } else {
      setSshUser('root');
    }
    setSshPort('22');
    return () => {
      teardown();
    };
  }, [device, teardown]);

  // Session duration counter
  useEffect(() => {
    if (state !== 'connected') return;
    const t = window.setInterval(() => setElapsedSec((p) => p + 1), 1000);
    return () => window.clearInterval(t);
  }, [state]);

  // Resize observer while terminal is mounted
  useEffect(() => {
    if (state !== 'connected' && state !== 'connecting') return;
    const el = termHostRef.current;
    if (!el) return;
    const observer = new ResizeObserver(() => {
      if (fitRef.current && termRef.current) {
        try {
          fitRef.current.fit();
          const ws = wsRef.current;
          if (ws && ws.readyState === WebSocket.OPEN) {
            ws.send(
              JSON.stringify({
                type: 'resize',
                cols: termRef.current.cols,
                rows: termRef.current.rows,
              })
            );
          }
        } catch {
          // ignore
        }
      }
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [state]);

  // Update font size live
  useEffect(() => {
    if (termRef.current && fitRef.current) {
      termRef.current.options.fontSize = fontSize;
      try {
        fitRef.current.fit();
      } catch {
        // ignore
      }
    }
  }, [fontSize]);

  useEffect(() => {
    const onFs = () => setIsFullscreen(Boolean(document.fullscreenElement));
    document.addEventListener('fullscreenchange', onFs);
    return () => document.removeEventListener('fullscreenchange', onFs);
  }, []);

  if (!device) return null;

  async function handleConnect(e: React.FormEvent) {
    e.preventDefault();
    if (!device) return;
    const userTrim = sshUser.trim();
    const portNum = Number(sshPort) || 22;
    if (!userTrim) {
      setErrorMessage('Укажите логин SSH.');
      return;
    }
    if (authMode === 'password' && !password) {
      setErrorMessage('Укажите пароль SSH.');
      return;
    }
    if (authMode === 'key' && !privateKey.trim()) {
      setErrorMessage('Вставьте содержимое приватного SSH-ключа (PEM / OpenSSH).');
      return;
    }

    teardown();
    setErrorMessage(null);
    setState('connecting');
    setElapsedSec(0);

    try {
      const ticketRes = await api.createVncSession({
        deviceId: device.id,
        transport: 'web',
      });
      activeSessionIdRef.current = ticketRes.sessionId;
      setCanClipboard(ticketRes.capabilities.canClipboard);

      if (!ticketRes.capabilities.canControl) {
        setState('error');
        setErrorMessage('Доступ запрещён: по матрице доступа для этого узла разрешён только просмотр.');
        return;
      }

      const term = new Terminal({
        cursorBlink: true,
        fontSize,
        fontFamily: '"JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, monospace',
        theme: {
          background: '#0b1220',
          foreground: '#e2e8f0',
          cursor: '#38bdf8',
          selectionBackground: '#0052a599',
          black: '#0f172a',
          red: '#f87171',
          green: '#4ade80',
          yellow: '#fbbf24',
          blue: '#60a5fa',
          magenta: '#c084fc',
          cyan: '#22d3ee',
          white: '#f1f5f9',
        },
        scrollback: 5000,
      });
      const fitAddon = new FitAddon();
      term.loadAddon(fitAddon);
      termRef.current = term;
      fitRef.current = fitAddon;

      // Defer open to next animation frame so container has layout dimensions
      requestAnimationFrame(() => {
        if (termHostRef.current) {
          termHostRef.current.innerHTML = '';
          term.open(termHostRef.current);
          fitAddon.fit();
          term.focus();
        }
      });

      const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const wsUrl = `${proto}//${window.location.host}/ws/ssh?ticket=${encodeURIComponent(ticketRes.ticket)}`;
      const ws = new WebSocket(wsUrl);
      wsRef.current = ws;

      term.onData((data) => {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'data', data }));
        }
      });

      ws.onmessage = (evt) => {
        let msg: {
          type?: string;
          data?: string;
          message?: string;
          canClipboard?: boolean;
          code?: number;
        };
        try {
          msg = JSON.parse(String(evt.data));
        } catch {
          return;
        }
        if (msg.type === 'await_auth') {
          if (typeof msg.canClipboard === 'boolean') {
            setCanClipboard(msg.canClipboard);
          }
          ws.send(
            JSON.stringify({
              type: 'auth',
              username: userTrim,
              port: portNum,
              ...(authMode === 'password'
                ? { password }
                : { privateKey: privateKey.trim(), passphrase: passphrase || undefined }),
              cols: termRef.current?.cols ?? 100,
              rows: termRef.current?.rows ?? 30,
            })
          );
          // Wipe local password immediately from React state after dispatch
          setPassword('');
          setPassphrase('');
        } else if (msg.type === 'ready') {
          setState('connected');
          if (typeof msg.canClipboard === 'boolean') {
            setCanClipboard(msg.canClipboard);
          }
          if (fitRef.current && termRef.current) {
            fitRef.current.fit();
            ws.send(
              JSON.stringify({
                type: 'resize',
                cols: termRef.current.cols,
                rows: termRef.current.rows,
              })
            );
          }
          termRef.current?.focus();
          onSessionChanged?.();
        } else if (msg.type === 'data' && typeof msg.data === 'string') {
          termRef.current?.write(msg.data);
        } else if (msg.type === 'exit') {
          setState('closed');
          termRef.current?.write(`\r\n\x1b[33m[Сеанс завершён, код выхода: ${msg.code ?? 0}]\x1b[0m\r\n`);
          onSessionChanged?.();
        } else if (msg.type === 'error') {
          setErrorMessage(msg.message || 'Ошибка SSH-соединения.');
          setState('error');
          onSessionChanged?.();
        }
      };

      ws.onerror = () => {
        setErrorMessage(
          `Не удалось установить WebSocket SSH-соединение с ${device.hostname} (${device.ipAddress}:${portNum}).`
        );
        setState('error');
      };

      ws.onclose = () => {
        setState((prev) => (prev === 'connected' ? 'closed' : prev));
        onSessionChanged?.();
      };
    } catch (err) {
      setState('error');
      setErrorMessage(
        err instanceof Error ? err.message : 'Не удалось авторизовать SSH-сессию.'
      );
    }
  }

  async function handleCopySelection() {
    if (!canClipboard || !termRef.current) return;
    const text = termRef.current.getSelection();
    if (!text) {
      showNotice('Сначала выделите текст в терминале');
      return;
    }
    try {
      await navigator.clipboard.writeText(text);
      showNotice('Скопировано в буфер обмена');
    } catch {
      showNotice('Браузер ограничил доступ к буферу');
    }
  }

  async function handlePasteClipboard() {
    if (!canClipboard || !wsRef.current || wsRef.current.readyState !== WebSocket.OPEN) return;
    try {
      const text = await navigator.clipboard.readText();
      if (text) {
        wsRef.current.send(JSON.stringify({ type: 'data', data: text }));
        termRef.current?.focus();
        showNotice('Вставлено из буфера обмена');
      }
    } catch {
      showNotice('Нет доступа к буферу — используйте Ctrl+Shift+V');
    }
  }

  async function handleToggleFullscreen() {
    if (!containerRef.current) return;
    try {
      if (!document.fullscreenElement) {
        await containerRef.current.requestFullscreen();
      } else {
        await document.exitFullscreen();
      }
    } catch {
      // ignore
    }
  }

  function handleClose() {
    teardown();
    activeSessionIdRef.current = null;
    onSessionChanged?.();
    onClose();
  }

  return (
    <div
      ref={containerRef}
      className="fixed inset-0 z-50 flex flex-col bg-[#0b1220] text-slate-100"
      role="dialog"
      aria-modal="true"
      aria-label={`SSH-консоль ${device.hostname}`}
    >
      {/* Top Toolbar */}
      <div className="flex h-12 shrink-0 items-center justify-between gap-4 border-b border-[#22324a] bg-[#101b2e] px-4">
        <div className="flex min-w-0 items-center gap-2.5">
          <TerminalIcon className="h-4 w-4 text-sky-400 shrink-0" />
          <div className="min-w-0 truncate text-sm font-semibold text-white">
            SSH · {device.hostname}
            <span className="ml-2 hidden font-mono text-xs font-normal text-slate-400 tabular-nums sm:inline">
              {device.ipAddress}:{sshPort || '22'}
            </span>
          </div>
          {state === 'connected' && (
            <span className="hidden font-mono text-xs text-emerald-400 tabular-nums md:inline">
              · {formatDuration(elapsedSec)}
            </span>
          )}
          {notice && (
            <span className="hidden text-xs text-sky-300 lg:inline">· {notice}</span>
          )}
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          {state === 'connected' && (
            <>
              {canClipboard && (
                <>
                  <button
                    type="button"
                    onClick={handleCopySelection}
                    className="inline-flex items-center gap-1 rounded-md border border-[#2a3f5f] bg-[#16253d] px-2.5 py-1.5 text-xs font-medium text-slate-100 hover:bg-[#1e3252]"
                    title="Копировать выделенный текст"
                  >
                    <ClipboardCopy className="h-3.5 w-3.5" />
                    <span className="hidden sm:inline">Копировать</span>
                  </button>
                  <button
                    type="button"
                    onClick={handlePasteClipboard}
                    className="inline-flex items-center gap-1 rounded-md border border-[#2a3f5f] bg-[#16253d] px-2.5 py-1.5 text-xs font-medium text-slate-100 hover:bg-[#1e3252]"
                    title="Вставить из локального буфера обмена"
                  >
                    <ClipboardPaste className="h-3.5 w-3.5" />
                    <span className="hidden sm:inline">Вставить</span>
                  </button>
                </>
              )}
              <button
                type="button"
                onClick={() => termRef.current?.clear()}
                className="inline-flex items-center gap-1 rounded-md border border-[#2a3f5f] bg-[#16253d] px-2 py-1.5 text-xs text-slate-200 hover:bg-[#1e3252]"
                title="Очистить экран"
              >
                <Eraser className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                onClick={() => setFontSize((s) => Math.max(10, s - 1))}
                className="rounded-md border border-[#2a3f5f] bg-[#16253d] px-2 py-1.5 font-mono text-xs text-slate-200 hover:bg-[#1e3252]"
                title="Уменьшить шрифт"
              >
                A-
              </button>
              <button
                type="button"
                onClick={() => setFontSize((s) => Math.min(20, s + 1))}
                className="rounded-md border border-[#2a3f5f] bg-[#16253d] px-2 py-1.5 font-mono text-xs text-slate-200 hover:bg-[#1e3252]"
                title="Увеличить шрифт"
              >
                A+
              </button>
              <button
                type="button"
                onClick={handleToggleFullscreen}
                className="rounded-md border border-[#2a3f5f] bg-[#16253d] p-1.5 text-slate-200 hover:bg-[#1e3252]"
                aria-label="Полноэкранный режим"
              >
                {isFullscreen ? (
                  <Minimize2 className="h-4 w-4" />
                ) : (
                  <Maximize2 className="h-4 w-4" />
                )}
              </button>
            </>
          )}
          <button
            type="button"
            onClick={handleClose}
            className="inline-flex items-center gap-1.5 rounded-md bg-red-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-red-700"
          >
            <PhoneOff className="h-3.5 w-3.5" />
            Закрыть
          </button>
        </div>
      </div>

      {/* Main Content */}
      <div className="relative flex-1 overflow-hidden">
        {/* Terminal viewport (mounted during connecting/connected/closed) */}
        <div
          ref={termHostRef}
          className={`h-full w-full p-2 ${
            state === 'connected' || state === 'closed' || state === 'connecting'
              ? 'block'
              : 'hidden'
          }`}
        />

        {/* Auth Form Overlay */}
        {state === 'form' && (
          <div className="absolute inset-0 flex items-center justify-center bg-[#0b1220] p-6">
            <form
              onSubmit={handleConnect}
              className="w-full max-w-md rounded-lg border border-[#22324a] bg-[#101b2e] p-6 space-y-4"
            >
              <div>
                <h2 className="text-base font-semibold text-white">
                  Подключение по SSH
                </h2>
                <p className="mt-1 text-xs text-slate-400">
                  Целевой узел: <span className="font-mono text-slate-200">{device.hostname}</span> ({device.ipAddress})
                </p>
              </div>

              {errorMessage && (
                <div className="rounded-md border border-red-500/40 bg-red-950/50 px-3 py-2 text-xs text-red-200">
                  {errorMessage}
                </div>
              )}

              <div className="grid grid-cols-3 gap-3">
                <div className="col-span-2">
                  <label className="block text-xs font-medium text-slate-300">
                    Пользователь SSH
                  </label>
                  <input
                    type="text"
                    required
                    value={sshUser}
                    onChange={(e) => setSshUser(e.target.value)}
                    placeholder="root / admin"
                    className="mt-1 h-9 w-full rounded-md border border-[#2a3f5f] bg-[#0b1220] px-3 font-mono text-xs text-white focus:border-[#0077c8] focus:outline-none"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-300">
                    Порт
                  </label>
                  <input
                    type="number"
                    min={1}
                    max={65535}
                    value={sshPort}
                    onChange={(e) => setSshPort(e.target.value)}
                    className="mt-1 h-9 w-full rounded-md border border-[#2a3f5f] bg-[#0b1220] px-3 font-mono text-xs text-white focus:border-[#0077c8] focus:outline-none tabular-nums"
                  />
                </div>
              </div>

              <div className="grid grid-cols-2 gap-1 rounded-md border border-[#2a3f5f] bg-[#0b1220] p-1">
                <button
                  type="button"
                  onClick={() => setAuthMode('password')}
                  className={`rounded py-1.5 text-xs font-medium transition-colors ${
                    authMode === 'password'
                      ? 'bg-[#0052a5] text-white'
                      : 'text-slate-400 hover:text-white'
                  }`}
                >
                  Пароль
                </button>
                <button
                  type="button"
                  onClick={() => setAuthMode('key')}
                  className={`rounded py-1.5 text-xs font-medium transition-colors ${
                    authMode === 'key'
                      ? 'bg-[#0052a5] text-white'
                      : 'text-slate-400 hover:text-white'
                  }`}
                >
                  SSH-ключ
                </button>
              </div>

              {authMode === 'password' ? (
                <div>
                  <label className="block text-xs font-medium text-slate-300">
                    Пароль
                  </label>
                  <input
                    type="password"
                    autoComplete="new-password"
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    className="mt-1 h-9 w-full rounded-md border border-[#2a3f5f] bg-[#0b1220] px-3 text-xs text-white focus:border-[#0077c8] focus:outline-none"
                  />
                </div>
              ) : (
                <div className="space-y-3">
                  <div>
                    <label className="block text-xs font-medium text-slate-300">
                      Приватный ключ (OpenSSH / PEM)
                    </label>
                    <textarea
                      rows={4}
                      value={privateKey}
                      onChange={(e) => setPrivateKey(e.target.value)}
                      placeholder="-----BEGIN OPENSSH PRIVATE KEY-----"
                      className="mt-1 w-full rounded-md border border-[#2a3f5f] bg-[#0b1220] px-3 py-2 font-mono text-[11px] text-white focus:border-[#0077c8] focus:outline-none"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-slate-300">
                      Passphrase (необязательно)
                    </label>
                    <input
                      type="password"
                      value={passphrase}
                      onChange={(e) => setPassphrase(e.target.value)}
                      className="mt-1 h-9 w-full rounded-md border border-[#2a3f5f] bg-[#0b1220] px-3 text-xs text-white focus:border-[#0077c8] focus:outline-none"
                    />
                  </div>
                </div>
              )}

              <div className="flex items-start gap-2 rounded-md border border-[#22324a] bg-[#0b1220] p-2.5 text-[11px] text-slate-400">
                <ShieldCheck className="h-3.5 w-3.5 shrink-0 text-emerald-400 mt-0.5" />
                <span>
                  Учётные данные передаются внутри WebSocket по одноразовому тикету и не сохраняются в базе данных или журналах.
                </span>
              </div>

              <div className="flex items-center justify-end gap-2 pt-1">
                <button
                  type="button"
                  onClick={handleClose}
                  className="rounded-md border border-[#2a3f5f] px-3.5 py-2 text-xs font-medium text-slate-200 hover:bg-[#16253d]"
                >
                  Отмена
                </button>
                <button
                  type="submit"
                  className="inline-flex items-center gap-1.5 rounded-md bg-[#0052a5] px-4 py-2 text-xs font-medium text-white hover:bg-[#003d7d]"
                >
                  <TerminalIcon className="h-3.5 w-3.5" />
                  Открыть консоль
                </button>
              </div>
            </form>
          </div>
        )}

        {/* Connecting Overlay */}
        {state === 'connecting' && (
          <div className="absolute inset-0 flex items-center justify-center bg-[#0b1220]/90">
            <div className="flex items-center gap-3 rounded-lg border border-[#22324a] bg-[#101b2e] px-5 py-4 text-xs text-slate-200">
              <RefreshCw className="h-4 w-4 animate-spin text-sky-400" />
              <span>Установка SSH-сессии с {device.ipAddress}:{sshPort || '22'}...</span>
            </div>
          </div>
        )}

        {/* Error Overlay */}
        {state === 'error' && (
          <div className="absolute inset-0 flex items-center justify-center bg-[#0b1220]/95 p-6">
            <div className="w-full max-w-md rounded-lg border border-[#22324a] bg-[#101b2e] p-6 text-center">
              <h2 className="text-base font-semibold text-white">
                Не удалось открыть SSH-консоль
              </h2>
              <p className="mt-2 text-xs leading-relaxed text-slate-300">
                {errorMessage || 'Проверьте доступность порта SSH и права учётной записи.'}
              </p>
              <div className="mt-5 flex items-center justify-center gap-2.5">
                <button
                  type="button"
                  onClick={() => {
                    teardown();
                    setErrorMessage(null);
                    setState('form');
                  }}
                  className="inline-flex items-center gap-1.5 rounded-md bg-[#0052a5] px-4 py-2 text-xs font-medium text-white hover:bg-[#003d7d]"
                >
                  <RefreshCw className="h-3.5 w-3.5" />
                  Повторить
                </button>
                <button
                  type="button"
                  onClick={handleClose}
                  className="rounded-md border border-[#2a3f5f] px-4 py-2 text-xs font-medium text-slate-200 hover:bg-[#16253d]"
                >
                  Закрыть
                </button>
              </div>
            </div>
          </div>
        )}

        {/* Closed banner */}
        {state === 'closed' && (
          <div className="absolute bottom-4 right-4 flex items-center gap-2 rounded-lg border border-[#2a3f5f] bg-[#101b2e] px-4 py-2.5 text-xs text-slate-200 shadow-xl">
            <span>SSH-сессия завершена.</span>
            <button
              type="button"
              onClick={() => {
                teardown();
                setState('form');
              }}
              className="rounded bg-[#0052a5] px-2.5 py-1 text-xs font-medium text-white hover:bg-[#003d7d]"
            >
              Подключиться снова
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
