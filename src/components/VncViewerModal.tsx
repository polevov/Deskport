import { useCallback, useEffect, useRef, useState } from 'react';
import {
  Clipboard,
  ClipboardCopy,
  ClipboardPaste,
  Eye,
  Keyboard,
  Maximize2,
  Minimize2,
  MousePointer2,
  PhoneOff,
  RefreshCw,
  ShieldCheck,
  X,
} from 'lucide-react';
import RFB from '@novnc/novnc';
import { api } from '../lib/api.ts';
import type { Device, VncTicketResponse } from '../types.ts';

interface VncViewerModalProps {
  device: Device | null;
  onClose: () => void;
  onSessionChanged?: () => void;
}

type ConnectionState =
  | 'authorizing'
  | 'connecting'
  | 'connected'
  | 'error'
  | 'disconnected';

function formatDuration(totalSec: number): string {
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

export function VncViewerModal({
  device,
  onClose,
  onSessionChanged,
}: VncViewerModalProps) {
  const stageRef = useRef<HTMLDivElement | null>(null);
  const rfbRef = useRef<RFB | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const ticketRef = useRef<VncTicketResponse | null>(null);
  const reconnectDeadlineRef = useRef<number>(0);
  const reconnectTimerRef = useRef<number | null>(null);
  const reconnectTickRef = useRef<number | null>(null);
  const everConnectedRef = useRef<boolean>(false);
  const isAutoRetryRef = useRef<boolean>(false);

  const [state, setState] = useState<ConnectionState>('authorizing');
  const [statusMessage, setStatusMessage] = useState('Проверка прав в матрице доступа...');
  const [reconnectLeftSec, setReconnectLeftSec] = useState<number>(0);
  const [ticketInfo, setTicketInfo] = useState<VncTicketResponse | null>(null);
  const [scaleMode, setScaleMode] = useState<'fit' | 'height' | 'actual'>(() => {
    try {
      const saved = localStorage.getItem('dp_web_scale_mode');
      if (saved === 'fit' || saved === 'height' || saved === 'actual') return saved;
    } catch {
      // ignore storage errors
    }
    return 'fit';
  });
  const [manualViewOnly, setManualViewOnly] = useState(false);
  const [qualityPreset, setQualityPreset] = useState<'high' | 'medium' | 'low'>('high');
  const [monitorState, setMonitorState] = useState<{
    active: number;
    monitors: Array<{
      index: number;
      label: string;
      width: number;
      height: number;
      primary?: boolean;
    }>;
  } | null>(null);
  const [switchingMonitor, setSwitchingMonitor] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [elapsedSec, setElapsedSec] = useState(0);
  const [clipboardOpen, setClipboardOpen] = useState(false);
  const [clipboardText, setClipboardText] = useState('');
  const [clipboardNotice, setClipboardNotice] = useState<string | null>(null);
  const [remoteClipUpdated, setRemoteClipUpdated] = useState(false);
  const [attempt, setAttempt] = useState(0);

  const clearReconnectTimers = useCallback(() => {
    if (reconnectTimerRef.current !== null) {
      window.clearTimeout(reconnectTimerRef.current);
      reconnectTimerRef.current = null;
    }
    if (reconnectTickRef.current !== null) {
      window.clearInterval(reconnectTickRef.current);
      reconnectTickRef.current = null;
    }
  }, []);

  const cleanupRfb = useCallback(() => {
    const instance = rfbRef.current;
    rfbRef.current = null;
    if (instance) {
      try {
        instance.disconnect();
      } catch {
        // ignore already closed socket
      }
    }
  }, []);

  // Track session elapsed time while connected
  useEffect(() => {
    if (state !== 'connected') return;
    const timer = window.setInterval(() => {
      setElapsedSec((prev) => prev + 1);
    }, 1000);
    return () => window.clearInterval(timer);
  }, [state]);

  // Listen to browser fullscreen changes
  useEffect(() => {
    const onFsChange = () => {
      setIsFullscreen(Boolean(document.fullscreenElement));
    };
    document.addEventListener('fullscreenchange', onFsChange);
    return () => document.removeEventListener('fullscreenchange', onFsChange);
  }, []);

  // Authorize session ticket & connect via WebSocket RFB proxy
  useEffect(() => {
    if (!device) return;
    let cancelled = false;
    const isAutoRetry = isAutoRetryRef.current;
    isAutoRetryRef.current = false;

    const scheduleReconnect = (finalErrorMsg: string) => {
      clearReconnectTimers();
      if (cancelled) return;
      if (reconnectDeadlineRef.current === 0) {
        reconnectDeadlineRef.current = Date.now() + 60_000;
      }
      const leftMs = reconnectDeadlineRef.current - Date.now();
      if (leftMs <= 0) {
        reconnectDeadlineRef.current = 0;
        setReconnectLeftSec(0);
        setState('error');
        setStatusMessage(finalErrorMsg);
        return;
      }
      const updateLeft = () => {
        const sec = Math.max(0, Math.ceil((reconnectDeadlineRef.current - Date.now()) / 1000));
        setReconnectLeftSec(sec);
        setStatusMessage(`Связь потеряна. Повторное подключение… (осталось ${sec} с)`);
      };
      setState('connecting');
      updateLeft();
      reconnectTickRef.current = window.setInterval(() => {
        if (cancelled || reconnectDeadlineRef.current === 0) {
          clearReconnectTimers();
          return;
        }
        updateLeft();
      }, 500);
      reconnectTimerRef.current = window.setTimeout(() => {
        clearReconnectTimers();
        if (cancelled) return;
        isAutoRetryRef.current = true;
        setAttempt((a) => a + 1);
      }, Math.min(3_000, leftMs));
    };

    clearReconnectTimers();
    cleanupRfb();
    if (!isAutoRetry) {
      reconnectDeadlineRef.current = 0;
      setReconnectLeftSec(0);
      setState('authorizing');
      setStatusMessage('Проверка прав в матрице доступа и выпуск одноразового тикета...');
    } else {
      const sec = Math.max(0, Math.ceil((reconnectDeadlineRef.current - Date.now()) / 1000));
      setReconnectLeftSec(sec);
      setState('connecting');
      setStatusMessage(`Повторное подключение… (осталось ${sec} с)`);
    }
    setTicketInfo(null);
    ticketRef.current = null;
    setElapsedSec(0);
    setClipboardOpen(false);
    setClipboardNotice(null);

    (async () => {
      try {
        const ticketRes = await api.createVncSession({
          deviceId: device.id,
          transport: 'web',
        });
        if (cancelled) return;

        setTicketInfo(ticketRes);
        ticketRef.current = ticketRes;
        setState('connecting');
        setStatusMessage(
          ticketRes.capabilities.requireApproval
            ? `Ожидание подтверждения пользователя на ${ticketRes.target.hostname}...`
            : `Подключение к ${ticketRes.target.hostname} (${ticketRes.target.ipAddress}:${ticketRes.target.vncPort})...`
        );

        const targetEl = stageRef.current;
        if (!targetEl) return;
        targetEl.innerHTML = '';

        const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
        const wsUrl = `${proto}//${window.location.host}${ticketRes.wsPath}`;

        const rfb = new RFB(targetEl, wsUrl, {
          shared: true,
        });
        rfb.scaleViewport = scaleMode === 'fit';
        rfb.resizeSession = false;
        rfb.viewOnly = !ticketRes.capabilities.canControl || manualViewOnly;
        const rfbAny = rfb as unknown as { qualityLevel?: number; compressionLevel?: number };
        if (qualityPreset === 'high') {
          rfbAny.qualityLevel = 9;
          rfbAny.compressionLevel = 0;
        } else if (qualityPreset === 'medium') {
          rfbAny.qualityLevel = 5;
          rfbAny.compressionLevel = 4;
        } else {
          rfbAny.qualityLevel = 2;
          rfbAny.compressionLevel = 8;
        }
        rfb.clipViewport = false;
        rfb.background = '#0b1220';

        let lastRfbFailReason = '';
        const rfbWithFail = rfb as unknown as {
          _fail?: (details: string) => boolean;
        };
        if (typeof rfbWithFail._fail === 'function') {
          const origFail = rfbWithFail._fail.bind(rfb);
          rfbWithFail._fail = (details: string) => {
            lastRfbFailReason = details;
            console.error('[Deskport Web VNC] RFB failure:', details);
            return origFail(details);
          };
        }

        rfb.addEventListener('connect', () => {
          if (cancelled) return;
          everConnectedRef.current = true;
          reconnectDeadlineRef.current = 0;
          setReconnectLeftSec(0);
          clearReconnectTimers();
          setState('connected');
          setStatusMessage('');
          onSessionChanged?.();
        });

        rfb.addEventListener('disconnect', (evt: Event) => {
          if (cancelled) return;
          const custom = evt as CustomEvent<{ clean?: boolean }>;
          rfbRef.current = null;
          if (custom.detail?.clean) {
            reconnectDeadlineRef.current = 0;
            setReconnectLeftSec(0);
            setState('disconnected');
            setStatusMessage('Сеанс завершён.');
          } else {
            const fallbackMsg = lastRfbFailReason
              ? `Ошибка RFB: ${lastRfbFailReason} (${ticketRes.target.hostname}, ${ticketRes.target.ipAddress}:${ticketRes.target.vncPort})`
              : `Не удалось установить RFB-сеанс с ${ticketRes.target.hostname} (${ticketRes.target.ipAddress}:${ticketRes.target.vncPort}). Убедитесь, что сервер Дескпорт находится в одной локальной сети с ПК и хост-агент запущен.`;
            if (everConnectedRef.current || isAutoRetry) {
              scheduleReconnect(fallbackMsg);
              onSessionChanged?.();
              return;
            }
            setState('error');
            setStatusMessage(fallbackMsg);
            // Fetch exact proxy error recorded for this session (e.g., TLS fingerprint mismatch, refused, timeout)
            setTimeout(() => {
              if (cancelled) return;
              api
                .getVncSessions()
                .then((res) => {
                  if (cancelled) return;
                  const match = res.sessions.find(
                    (s) => s.sessionId === ticketRes.sessionId
                  );
                  const serverReason = match?.endReason?.trim() || '';
                  if (
                    serverReason.length > 0 &&
                    !(lastRfbFailReason && serverReason === 'Оператор закрыл сессию.')
                  ) {
                    setStatusMessage(
                      lastRfbFailReason
                        ? `${lastRfbFailReason} · Сервер: ${serverReason} (${ticketRes.target.hostname}, ${ticketRes.target.ipAddress}:${ticketRes.target.vncPort})`
                        : `${serverReason} (${ticketRes.target.hostname}, ${ticketRes.target.ipAddress}:${ticketRes.target.vncPort})`
                    );
                  }
                })
                .catch(() => {
                  // keep fallback message
                });
            }, 300);
          }
          onSessionChanged?.();
        });

        rfb.addEventListener('securityfailure', (evt: Event) => {
          if (cancelled) return;
          const custom = evt as CustomEvent<{ reason?: string }>;
          everConnectedRef.current = false;
          reconnectDeadlineRef.current = 0;
          setReconnectLeftSec(0);
          clearReconnectTimers();
          setState('error');
          setStatusMessage(
            custom.detail?.reason ||
              'Отказ проверки безопасности RFB-соединения со стороны хост-агента.'
          );
        });

        rfb.addEventListener('clipboard', (evt: Event) => {
          if (cancelled || !ticketRes.capabilities.canClipboard) return;
          const custom = evt as CustomEvent<{ text?: string }>;
          if (typeof custom.detail?.text === 'string') {
            setClipboardText(custom.detail.text);
            setRemoteClipUpdated(true);
            setClipboardNotice('Получен текст из буфера удалённого ПК');
            window.setTimeout(() => setClipboardNotice(null), 2600);
          }
        });

        rfbRef.current = rfb;
      } catch (err) {
        if (cancelled) return;
        const errMsg =
          err instanceof Error
            ? err.message
            : 'Не удалось авторизовать VNC-подключение.';
        if (isAutoRetry && reconnectDeadlineRef.current > Date.now()) {
          scheduleReconnect(errMsg);
          return;
        }
        reconnectDeadlineRef.current = 0;
        setReconnectLeftSec(0);
        setState('error');
        setStatusMessage(errMsg);
      }
    })();

    return () => {
      cancelled = true;
      clearReconnectTimers();
      cleanupRfb();
    };
  }, [device, attempt, cleanupRfb, clearReconnectTimers, onSessionChanged]);

  // Apply live scaling mode (fit / height / actual) with accurate noVNC coordinate scale
  const applyScaleMode = useCallback((mode: 'fit' | 'height' | 'actual') => {
    const rfb = rfbRef.current as
      | (RFB & { _display?: { scale: number; height: number; width: number } })
      | null;
    const stage = stageRef.current;
    const screenEl = stage?.firstElementChild as HTMLElement | null;
    if (screenEl) {
      screenEl.style.overflow = 'hidden';
      screenEl.style.display = 'flex';
      screenEl.style.width = '100%';
      screenEl.style.height = '100%';
      screenEl.style.background = '#0b1220';
      const canvas = screenEl.querySelector('canvas') as HTMLCanvasElement | null;
      if (canvas) {
        canvas.style.margin = 'auto';
        canvas.style.flex = '0 0 auto';
      }
    }
    if (!rfb) return;
    if (mode === 'fit') {
      rfb.scaleViewport = true;
      rfb.clipViewport = false;
      if (screenEl) {
        screenEl.scrollLeft = 0;
        screenEl.scrollTop = 0;
      }
    } else if (mode === 'actual') {
      rfb.scaleViewport = false;
      rfb.clipViewport = false;
      if (rfb._display) {
        rfb._display.scale = 1;
      }
    } else if (mode === 'height') {
      rfb.scaleViewport = false;
      rfb.clipViewport = false;
      const disp = rfb._display;
      if (disp && stage && disp.height > 0 && stage.clientHeight > 0) {
        disp.scale = stage.clientHeight / disp.height;
      }
    }
  }, []);

  useEffect(() => {
    try {
      localStorage.setItem('dp_web_scale_mode', scaleMode);
    } catch {
      // ignore storage errors
    }
    if (state !== 'connected') return;
    applyScaleMode(scaleMode);
    const stage = stageRef.current;
    if (!stage || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => applyScaleMode(scaleMode));
    ro.observe(stage);
    return () => ro.disconnect();
  }, [scaleMode, state, applyScaleMode]);

  // Query remote monitors once connected (bridged via server WS proxy so noVNC never receives RFB 249)
  useEffect(() => {
    if (state !== 'connected' || !ticketInfo?.sessionId) {
      setMonitorState(null);
      return;
    }
    let cancelled = false;
    api
      .getVncSessionMonitors(ticketInfo.sessionId)
      .then((res) => {
        if (!cancelled && Array.isArray(res.monitors)) {
          setMonitorState({ active: res.active ?? 0, monitors: res.monitors });
        }
      })
      .catch(() => {
        // Agent may not support monitor query or session closed
      });
    return () => {
      cancelled = true;
    };
  }, [state, ticketInfo?.sessionId]);

  const handleSelectMonitor = useCallback(
    async (index: number) => {
      if (!ticketInfo?.sessionId || switchingMonitor) return;
      setSwitchingMonitor(true);
      try {
        const res = await api.selectVncSessionMonitor(ticketInfo.sessionId, index);
        if (Array.isArray(res.monitors)) {
          setMonitorState({ active: res.active ?? index, monitors: res.monitors });
        }
        window.setTimeout(() => applyScaleMode(scaleMode), 180);
        window.setTimeout(() => applyScaleMode(scaleMode), 500);
      } catch {
        // Ignore transient switch error
      } finally {
        setSwitchingMonitor(false);
      }
    },
    [ticketInfo?.sessionId, switchingMonitor, applyScaleMode, scaleMode]
  );

  const handleStageMouseMove = useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => {
      if (scaleMode === 'fit' || state !== 'connected') return;
      const stage = stageRef.current;
      const screenEl = (stage?.firstElementChild as HTMLElement | null) ?? stage;
      if (!stage || !screenEl) return;
      const maxX = Math.max(0, screenEl.scrollWidth - screenEl.clientWidth);
      const maxY = Math.max(0, screenEl.scrollHeight - screenEl.clientHeight);
      if (maxX <= 0 && maxY <= 0) return;
      const sr = stage.getBoundingClientRect();
      if (sr.width <= 0 || sr.height <= 0) return;
      const normEdge = (t: number) => Math.max(0, Math.min(1, (t - 0.08) / 0.84));
      if (maxX > 0) screenEl.scrollLeft = normEdge((e.clientX - sr.left) / sr.width) * maxX;
      if (maxY > 0) screenEl.scrollTop = normEdge((e.clientY - sr.top) / sr.height) * maxY;
    },
    [scaleMode, state]
  );

  // Apply live view-only toggle (never grants control if policy denies it)
  useEffect(() => {
    if (rfbRef.current && ticketInfo) {
      rfbRef.current.viewOnly = !ticketInfo.capabilities.canControl || manualViewOnly;
    }
  }, [manualViewOnly, ticketInfo]);

  // Apply live quality preset for slow connections
  useEffect(() => {
    if (!rfbRef.current) return;
    const rfbAny = rfbRef.current as unknown as { qualityLevel?: number; compressionLevel?: number };
    if (qualityPreset === 'high') {
      rfbAny.qualityLevel = 9;
      rfbAny.compressionLevel = 0;
    } else if (qualityPreset === 'medium') {
      rfbAny.qualityLevel = 5;
      rfbAny.compressionLevel = 4;
    } else {
      rfbAny.qualityLevel = 2;
      rfbAny.compressionLevel = 8;
    }
  }, [qualityPreset]);

  if (!device) return null;

  const canControl = ticketInfo?.capabilities.canControl ?? false;
  const effectiveControl = canControl && !manualViewOnly;
  const canClipboard = ticketInfo?.capabilities.canClipboard ?? false;

  async function handleClose() {
    const activeTicket = ticketRef.current;
    cleanupRfb();
    if (activeTicket) {
      await api
        .reportVncSession(activeTicket.sessionId, {
          status: 'closed',
          reason: 'Оператор закрыл окно просмотра.',
        })
        .catch(() => {});
    }
    onSessionChanged?.();
    onClose();
  }

  function handleSendCtrlAltDel() {
    if (!rfbRef.current || !effectiveControl) return;
    rfbRef.current.sendCtrlAltDel();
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
      // ignore fullscreen denial
    }
  }

  async function handleSendClipboard() {
    if (!rfbRef.current || !canClipboard) return;
    rfbRef.current.clipboardPasteFrom(clipboardText);
    setRemoteClipUpdated(false);
    setClipboardNotice('Текст отправлен в буфер обмена удалённого ПК.');
    window.setTimeout(() => setClipboardNotice(null), 2400);
  }

  async function handleReadLocalClipboard() {
    try {
      const text = await navigator.clipboard.readText();
      setClipboardText(text);
      if (rfbRef.current && canClipboard && text) {
        rfbRef.current.clipboardPasteFrom(text);
        setClipboardNotice('Прочитано с вашего ПК и отправлено на удалённый ПК.');
      } else {
        setClipboardNotice('Вставлено из локального буфера обмена.');
      }
      window.setTimeout(() => setClipboardNotice(null), 2600);
    } catch {
      setClipboardNotice('Браузер ограничил чтение буфера — вставьте текст через Ctrl+V.');
      window.setTimeout(() => setClipboardNotice(null), 2800);
    }
  }

  async function handleCopyToLocalClipboard() {
    if (!clipboardText) {
      setClipboardNotice('Буфер пуст.');
      window.setTimeout(() => setClipboardNotice(null), 1800);
      return;
    }
    try {
      await navigator.clipboard.writeText(clipboardText);
      setRemoteClipUpdated(false);
      setClipboardNotice('Скопировано в буфер обмена вашего ПК.');
      window.setTimeout(() => setClipboardNotice(null), 2400);
    } catch {
      setClipboardNotice('Не удалось записать в локальный буфер.');
      window.setTimeout(() => setClipboardNotice(null), 2400);
    }
  }

  const effectivePort =
    ticketInfo?.target.vncPort ?? device.vncPortOverride ?? 5950;

  return (
    <div
      ref={containerRef}
      className="fixed inset-0 z-50 flex flex-col bg-[#0b1220] text-slate-100"
      role="dialog"
      aria-modal="true"
      aria-label={`Удалённый рабочий стол ${device.hostname}`}
    >
      {/* Toolbar */}
      <div className="flex h-12 shrink-0 items-center justify-between gap-4 border-b border-[#22324a] bg-[#101b2e] px-4">
        <div className="flex min-w-0 items-center gap-3">
          <div className="min-w-0">
            <div className="flex items-center gap-2 text-sm font-semibold text-white">
              <span className="truncate">{device.hostname}</span>
              <span className="hidden font-mono text-xs font-normal text-slate-400 tabular-nums sm:inline">
                {device.ipAddress}:{effectivePort}
              </span>
            </div>
          </div>

          <span className="hidden text-xs text-slate-300 md:inline">
            <span className="text-slate-500">·</span>{' '}
            {effectiveControl ? 'Управление' : 'Только просмотр'}
            {ticketInfo?.capabilities.requireApproval
              ? ' · По подтверждению'
              : ' · Тихий режим'}
          </span>

          {state === 'connected' && (
            <span className="hidden font-mono text-xs text-emerald-400 tabular-nums lg:inline">
              · {formatDuration(elapsedSec)}
            </span>
          )}
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          {state === 'connected' && (
            <>
              {monitorState && monitorState.monitors.length > 1 && (
                <select
                  value={String(monitorState.active)}
                  disabled={switchingMonitor}
                  onChange={(e) => {
                    const idx = Number.parseInt(e.target.value, 10);
                    if (!Number.isNaN(idx)) void handleSelectMonitor(idx);
                  }}
                  className="rounded-md border border-[#2a3f5f] bg-[#16253d] px-2 py-1.5 text-xs font-medium text-slate-100 outline-none hover:bg-[#1e3252] disabled:opacity-60"
                  aria-label="Выбор монитора"
                  title="Выбор монитора на удалённом ПК"
                >
                  <option value="-1">Все мониторы</option>
                  {monitorState.monitors.map((m) => (
                    <option key={m.index} value={String(m.index)}>
                      {m.label}
                      {m.primary ? ' ★' : ''} ({m.width}×{m.height})
                    </option>
                  ))}
                </select>
              )}

              <select
                value={qualityPreset}
                onChange={(e) => setQualityPreset(e.target.value as 'high' | 'medium' | 'low')}
                className="rounded-md border border-[#2a3f5f] bg-[#16253d] px-2 py-1.5 text-xs font-medium text-slate-100 outline-none hover:bg-[#1e3252]"
                aria-label="Качество изображения"
                title="Качество изображения для медленных соединений"
              >
                <option value="high">Качество: Высокое (без потерь)</option>
                <option value="medium">Качество: Среднее (JPEG)</option>
                <option value="low">Качество: Эконом (JPEG)</option>
              </select>

              {canControl && (
                <button
                  type="button"
                  onClick={() => setManualViewOnly((v) => !v)}
                  className={`inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1.5 text-xs font-medium transition-colors whitespace-nowrap ${
                    manualViewOnly
                      ? 'border-amber-500/60 bg-amber-500/20 text-amber-200 hover:bg-amber-500/30'
                      : 'border-[#2a3f5f] bg-[#16253d] text-slate-100 hover:bg-[#1e3252]'
                  }`}
                  title={manualViewOnly ? 'Переключить в режим управления' : 'Переключить в режим только просмотра'}
                >
                  {manualViewOnly ? (
                    <Eye className="h-3.5 w-3.5" />
                  ) : (
                    <MousePointer2 className="h-3.5 w-3.5" />
                  )}
                  <span className="hidden sm:inline">
                    {manualViewOnly ? 'Просмотр' : 'Управление'}
                  </span>
                </button>
              )}

              <select
                value={scaleMode}
                onChange={(e) => setScaleMode(e.target.value as 'fit' | 'height' | 'actual')}
                className="rounded-md border border-[#2a3f5f] bg-[#16253d] px-2 py-1.5 text-xs font-medium text-slate-100 outline-none hover:bg-[#1e3252]"
                aria-label="Режим масштабирования"
                title="Режим масштабирования (в режимах «По высоте» и «1:1» экран плавно двигается за курсором)"
              >
                <option value="fit">Масштаб: По окну</option>
                <option value="height">Масштаб: По высоте</option>
                <option value="actual">Масштаб: 1:1</option>
              </select>

              {effectiveControl && (
                <button
                  type="button"
                  onClick={handleSendCtrlAltDel}
                  className="inline-flex items-center gap-1.5 rounded-md border border-[#2a3f5f] bg-[#16253d] px-2.5 py-1.5 text-xs font-medium text-slate-100 transition-colors hover:bg-[#1e3252] whitespace-nowrap"
                  title="Отправить Ctrl+Alt+Del"
                >
                  <Keyboard className="h-3.5 w-3.5" />
                  <span className="hidden sm:inline">Ctrl+Alt+Del</span>
                </button>
              )}

              {canClipboard && (
                <button
                  type="button"
                  onClick={() => {
                    setClipboardOpen((v) => !v);
                    setRemoteClipUpdated(false);
                  }}
                  className={`relative inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1.5 text-xs font-medium transition-colors whitespace-nowrap ${
                    clipboardOpen
                      ? 'border-[#0077c8] bg-[#0052a5] text-white'
                      : 'border-[#2a3f5f] bg-[#16253d] text-slate-100 hover:bg-[#1e3252]'
                  }`}
                >
                  <Clipboard className="h-3.5 w-3.5" />
                  <span className="hidden sm:inline">Буфер</span>
                  {remoteClipUpdated && !clipboardOpen && (
                    <span className="h-1.5 w-1.5 rounded-full bg-emerald-400" aria-label="Новый текст в буфере" />
                  )}
                </button>
              )}

              <button
                type="button"
                onClick={handleToggleFullscreen}
                className="rounded-md border border-[#2a3f5f] bg-[#16253d] p-1.5 text-slate-200 transition-colors hover:bg-[#1e3252]"
                aria-label={
                  isFullscreen ? 'Выйти из полноэкранного режима' : 'На весь экран'
                }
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
            className="inline-flex items-center gap-1.5 rounded-md bg-red-600 px-3 py-1.5 text-xs font-medium text-white transition-colors hover:bg-red-700 whitespace-nowrap"
          >
            <PhoneOff className="h-3.5 w-3.5" />
            Завершить
          </button>
        </div>
      </div>

      {/* Main Viewport Stage */}
      <div className="relative flex-1 overflow-hidden bg-[#0b1220]">
        <div
          ref={stageRef}
          onMouseMoveCapture={handleStageMouseMove}
          className={`h-full w-full overflow-hidden ${state === 'connected' ? 'block' : 'hidden'}`}
        />

        {state !== 'connected' && (
          <div className="flex h-full w-full items-center justify-center p-6">
            <div className="w-full max-w-md rounded-lg border border-[#22324a] bg-[#101b2e] p-6 text-center">
              {(state === 'authorizing' || state === 'connecting') && (
                <>
                  <RefreshCw className="mx-auto h-7 w-7 animate-spin text-[#38bdf8]" />
                  <h2 className="mt-4 text-base font-semibold text-white">
                    {state === 'authorizing'
                      ? 'Авторизация сеанса'
                      : 'Соединение с хост-агентом'}
                  </h2>
                  <p className="mt-2 text-xs leading-relaxed text-slate-300">
                    {statusMessage}
                  </p>
                  {ticketInfo && (
                    <div className="mt-4 flex items-center justify-center gap-2 text-[11px] text-slate-400 font-mono tabular-nums">
                      <ShieldCheck className="h-3.5 w-3.5 text-emerald-400" />
                      <span>Одноразовый тикет выдан</span>
                      <span>·</span>
                      <span>{ticketInfo.target.ipAddress}:{ticketInfo.target.vncPort}</span>
                    </div>
                  )}
                  {reconnectLeftSec > 0 && (
                    <div className="mt-5 flex flex-wrap items-center justify-center gap-2">
                      <button
                        type="button"
                        onClick={() => {
                          clearReconnectTimers();
                          isAutoRetryRef.current = false;
                          reconnectDeadlineRef.current = 0;
                          setReconnectLeftSec(0);
                          setAttempt((a) => a + 1);
                        }}
                        className="inline-flex items-center gap-1.5 rounded-md bg-[#0052a5] px-4 py-2 text-xs font-medium text-white transition-colors hover:bg-[#003d7d]"
                      >
                        <RefreshCw className="h-3.5 w-3.5" />
                        Повторить сейчас
                      </button>
                      <button
                        type="button"
                        onClick={handleClose}
                        className="rounded-md border border-[#2a3f5f] bg-transparent px-4 py-2 text-xs font-medium text-slate-200 transition-colors hover:bg-[#16253d]"
                      >
                        Отменить
                      </button>
                    </div>
                  )}
                </>
              )}

              {(state === 'error' || state === 'disconnected') && (
                <>
                  <h2 className="text-base font-semibold text-white">
                    {state === 'disconnected'
                      ? 'Сеанс завершён'
                      : 'Подключение не выполнено'}
                  </h2>
                  <p className="mt-2 text-xs leading-relaxed text-slate-300">
                    {statusMessage}
                  </p>
                  {ticketInfo && (
                    <p className="mt-3 text-[11px] text-slate-400">
                      Проверка матрицы: {ticketInfo.reason}
                    </p>
                  )}
                  <div className="mt-5 flex flex-wrap items-center justify-center gap-2">
                    <button
                      type="button"
                      onClick={() => setAttempt((a) => a + 1)}
                      className="inline-flex items-center gap-1.5 rounded-md bg-[#0052a5] px-4 py-2 text-xs font-medium text-white transition-colors hover:bg-[#003d7d]"
                    >
                      <RefreshCw className="h-3.5 w-3.5" />
                      Повторить
                    </button>
                    <button
                      type="button"
                      onClick={handleClose}
                      className="rounded-md border border-[#2a3f5f] bg-transparent px-4 py-2 text-xs font-medium text-slate-200 transition-colors hover:bg-[#16253d]"
                    >
                      Закрыть
                    </button>
                  </div>
                </>
              )}
            </div>
          </div>
        )}

        {/* Bidirectional Clipboard Slide Panel */}
        {clipboardOpen && canClipboard && (
          <div className="absolute right-4 top-4 w-96 max-w-[calc(100%-2rem)] rounded-lg border border-[#2a3f5f] bg-[#101b2e] p-4 shadow-xl">
            <div className="flex items-center justify-between">
              <div>
                <h3 className="text-xs font-semibold text-white">Двусторонний буфер обмена</h3>
                <p className="text-[10px] text-slate-400">
                  Обмен текстом через RFB ClientCutText / ServerCutText
                </p>
              </div>
              <button
                type="button"
                onClick={() => setClipboardOpen(false)}
                className="text-slate-400 hover:text-white"
                aria-label="Закрыть панель буфера"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="mt-2.5 flex items-center gap-1.5">
              <button
                type="button"
                onClick={handleReadLocalClipboard}
                className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-md border border-[#2a3f5f] bg-[#16253d] px-2.5 py-1.5 text-[11px] font-medium text-slate-100 hover:bg-[#1e3252]"
              >
                <ClipboardPaste className="h-3.5 w-3.5 text-sky-400" />
                С моего ПК
              </button>
              <button
                type="button"
                onClick={handleCopyToLocalClipboard}
                className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-md border border-[#2a3f5f] bg-[#16253d] px-2.5 py-1.5 text-[11px] font-medium text-slate-100 hover:bg-[#1e3252]"
              >
                <ClipboardCopy className="h-3.5 w-3.5 text-emerald-400" />
                На мой ПК
              </button>
            </div>

            <textarea
              value={clipboardText}
              onChange={(e) => setClipboardText(e.target.value)}
              rows={5}
              placeholder="Текст из удалённого буфера появится здесь автоматически..."
              className="mt-2.5 w-full rounded-md border border-[#2a3f5f] bg-[#0b1220] px-2.5 py-2 font-mono text-xs text-slate-100 placeholder:text-slate-500 focus:border-[#0077c8] focus:outline-none"
            />

            {clipboardNotice && (
              <p className="mt-1.5 text-[11px] text-emerald-400">
                {clipboardNotice}
              </p>
            )}

            <div className="mt-3 flex items-center justify-between gap-2">
              <button
                type="button"
                onClick={() => setClipboardText('')}
                className="rounded-md border border-[#2a3f5f] px-2.5 py-1.5 text-xs text-slate-300 hover:bg-[#16253d]"
              >
                Очистить
              </button>
              <button
                type="button"
                onClick={handleSendClipboard}
                className="rounded-md bg-[#0052a5] px-3 py-1.5 text-xs font-medium text-white transition-colors hover:bg-[#003d7d]"
              >
                Отправить на удалённый ПК
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
