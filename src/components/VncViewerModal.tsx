import { useCallback, useEffect, useRef, useState } from 'react';
import {
  Camera,
  Clipboard,
  ClipboardCopy,
  ClipboardPaste,
  Eye,
  Lock,
  Maximize2,
  Minimize2,
  MousePointer2,
  PhoneOff,
  RefreshCw,
  RotateCw,
  ShieldAlert,
  ShieldCheck,
  SlidersHorizontal,
  Star,
  Type,
  X,
} from 'lucide-react';
import RFB from '@novnc/novnc';
import { api } from '../lib/api.ts';
import type { Device, VncTicketResponse } from '../types.ts';

interface VncViewerModalProps {
  device: Device | null;
  onClose: () => void;
  onSessionChanged?: () => void;
  onFavoriteChanged?: () => void;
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
  onFavoriteChanged,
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
  const lastDeviceIdRef = useRef<number | null>(null);
  const onSessionChangedRef = useRef(onSessionChanged);
  const onFavoriteChangedRef = useRef(onFavoriteChanged);
  const deviceId = device?.id ?? null;

  useEffect(() => {
    onSessionChangedRef.current = onSessionChanged;
  }, [onSessionChanged]);

  useEffect(() => {
    onFavoriteChangedRef.current = onFavoriteChanged;
  }, [onFavoriteChanged]);

  const [state, setState] = useState<ConnectionState>('authorizing');
  const [statusMessage, setStatusMessage] = useState('Проверка прав в матрице доступа...');
  const [reconnectLeftSec, setReconnectLeftSec] = useState<number>(0);
  const [ticketInfo, setTicketInfo] = useState<VncTicketResponse | null>(null);
  const [scaleMode, setScaleMode] = useState<'fit' | 'height' | 'actual'>(() => {
    try {
      const saved =
        (device ? localStorage.getItem(`dp_web_s_${device.id}`) : null) ||
        localStorage.getItem('dp_web_scale_mode');
      if (saved === 'fit' || saved === 'height' || saved === 'actual') return saved;
    } catch {
      // ignore storage errors
    }
    return 'fit';
  });
  const [manualViewOnly, setManualViewOnly] = useState(false);
  const [qualityPreset, setQualityPreset] = useState<'high' | 'medium' | 'low'>(() => {
    try {
      const saved =
        (device ? localStorage.getItem(`dp_web_q_${device.id}`) : null) ||
        localStorage.getItem('dp_web_quality');
      if (saved === 'high' || saved === 'medium' || saved === 'low') return saved;
    } catch {
      // ignore storage errors
    }
    return 'medium';
  });
  const scaleModeRef = useRef(scaleMode);
  const qualityPresetRef = useRef(qualityPreset);
  useEffect(() => {
    scaleModeRef.current = scaleMode;
  }, [scaleMode]);
  useEffect(() => {
    qualityPresetRef.current = qualityPreset;
  }, [qualityPreset]);
  const [liveStats, setLiveStats] = useState<{
    fps: number;
    kbps: number;
    codec: string;
  } | null>(null);
  const [typeOpen, setTypeOpen] = useState(false);
  const [typeText, setTypeText] = useState('');
  const [typePressEnter, setTypePressEnter] = useState(false);
  const [actionsOpen, setActionsOpen] = useState(false);
  const [privacyOn, setPrivacyOn] = useState(false);
  const [rebootArmed, setRebootArmed] = useState(false);
  const [actionBusy, setActionBusy] = useState(false);
  const [actionNotice, setActionNotice] = useState<{ text: string; ok: boolean } | null>(null);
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
  const [fsBarVisible, setFsBarVisible] = useState(false);
  const [fsBarHover, setFsBarHover] = useState(false);
  const [fsSelectFocus, setFsSelectFocus] = useState(false);
  const fsHideTimerRef = useRef<number | null>(null);
  const [elapsedSec, setElapsedSec] = useState(0);
  const [clipboardOpen, setClipboardOpen] = useState(false);
  const [clipboardText, setClipboardText] = useState('');
  const [clipboardNotice, setClipboardNotice] = useState<string | null>(null);
  const [remoteClipUpdated, setRemoteClipUpdated] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [isFavorite, setIsFavorite] = useState(false);
  const [favBusy, setFavBusy] = useState(false);

  useEffect(() => {
    if (!deviceId) {
      setIsFavorite(false);
      return;
    }
    let cancelled = false;
    api
      .getVncPeers()
      .then((res) => {
        if (cancelled) return;
        const match = (res.peers || []).find((p) => p.id === deviceId);
        setIsFavorite(Boolean(match?.isFavorite));
      })
      .catch(() => {
        // ignore transient error
      });
    return () => {
      cancelled = true;
    };
  }, [deviceId]);

  async function handleToggleFavorite() {
    if (!device || favBusy) return;
    const prev = isFavorite;
    const next = !prev;
    setFavBusy(true);
    setIsFavorite(next);
    try {
      const res = await api.setPeerFavorite({ deviceId: device.id, favorite: next });
      setIsFavorite(res.isFavorite);
      onFavoriteChangedRef.current?.();
      showActionNotice(
        res.isFavorite ? 'Добавлено в избранное' : 'Убрано из избранного',
        true
      );
    } catch (err) {
      setIsFavorite(prev);
      showActionNotice(
        err instanceof Error ? err.message : 'Не удалось обновить избранное',
        false
      );
    } finally {
      setFavBusy(false);
    }
  }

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

  // Track session elapsed time & poll live telemetry while connected
  useEffect(() => {
    if (state !== 'connected') {
      setLiveStats(null);
      return;
    }
    const timer = window.setInterval(() => {
      setElapsedSec((prev) => prev + 1);
    }, 1000);
    const sessionId = ticketInfo?.sessionId;
    const statsTimer = sessionId
      ? window.setInterval(() => {
          api
            .getVncSessionStats(sessionId)
            .then((st) => {
              setLiveStats({ fps: st.fps, kbps: st.kbps, codec: st.codec });
            })
            .catch(() => {
              // ignore transient telemetry poll errors
            });
        }, 2000)
      : null;
    return () => {
      window.clearInterval(timer);
      if (statsTimer !== null) window.clearInterval(statsTimer);
    };
  }, [state, ticketInfo?.sessionId]);

  const showActionNotice = useCallback((text: string, ok: boolean) => {
    setActionNotice({ text, ok });
    window.setTimeout(() => {
      setActionNotice((cur) => (cur?.text === text ? null : cur));
    }, 3600);
  }, []);

  const clearFsHideTimer = useCallback(() => {
    if (fsHideTimerRef.current !== null) {
      window.clearTimeout(fsHideTimerRef.current);
      fsHideTimerRef.current = null;
    }
  }, []);

  const showFsBarBriefly = useCallback(
    (delayMs = 1500) => {
      clearFsHideTimer();
      setFsBarVisible(true);
      fsHideTimerRef.current = window.setTimeout(() => {
        fsHideTimerRef.current = null;
        setFsBarVisible(false);
      }, delayMs);
    },
    [clearFsHideTimer]
  );

  // Listen to browser fullscreen changes
  useEffect(() => {
    const onFsChange = () => {
      const active = Boolean(document.fullscreenElement);
      setIsFullscreen(active);
      clearFsHideTimer();
      setFsBarHover(false);
      setFsSelectFocus(false);
      if (active) {
        showFsBarBriefly(1600);
      } else {
        setFsBarVisible(false);
      }
    };
    document.addEventListener('fullscreenchange', onFsChange);
    return () => {
      document.removeEventListener('fullscreenchange', onFsChange);
      clearFsHideTimer();
    };
  }, [clearFsHideTimer, showFsBarBriefly]);

  // Authorize session ticket & connect via WebSocket RFB proxy
  useEffect(() => {
    if (!deviceId) {
      lastDeviceIdRef.current = null;
      everConnectedRef.current = false;
      return;
    }
    const switchedDevice = lastDeviceIdRef.current !== deviceId;
    if (switchedDevice) {
      lastDeviceIdRef.current = deviceId;
      everConnectedRef.current = false;
    }
    let cancelled = false;
    const isAutoRetry = !switchedDevice && isAutoRetryRef.current;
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
          deviceId,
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
        rfb.scaleViewport = scaleModeRef.current === 'fit';
        rfb.resizeSession = false;
        rfb.viewOnly = !ticketRes.capabilities.canControl || manualViewOnly;
        const rfbAny = rfb as unknown as { qualityLevel?: number; compressionLevel?: number };
        const initialQuality = qualityPresetRef.current;
        if (initialQuality === 'high') {
          rfbAny.qualityLevel = 9;
          rfbAny.compressionLevel = 0;
        } else if (initialQuality === 'medium') {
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
          onSessionChangedRef.current?.();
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
              onSessionChangedRef.current?.();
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
          onSessionChangedRef.current?.();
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
  }, [deviceId, attempt, cleanupRfb, clearReconnectTimers]);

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
      if (deviceId) localStorage.setItem(`dp_web_s_${deviceId}`, scaleMode);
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
  }, [scaleMode, state, applyScaleMode, deviceId]);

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

  // Apply live quality preset for slow connections & remember per device
  useEffect(() => {
    try {
      localStorage.setItem('dp_web_quality', qualityPreset);
      if (deviceId) localStorage.setItem(`dp_web_q_${deviceId}`, qualityPreset);
    } catch {
      // ignore storage errors
    }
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
  }, [qualityPreset, deviceId]);

  if (!device) return null;

  const canControl = ticketInfo?.capabilities.canControl ?? false;
  const canRestart = ticketInfo?.capabilities.canRestart ?? false;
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
    onSessionChangedRef.current?.();
    onClose();
  }

  function handleSendCombo(value: string) {
    const rfb = rfbRef.current;
    if (!rfb || !effectiveControl || !value) return;
    if (value === 'cad') {
      rfb.sendCtrlAltDel();
      return;
    }
    const send = (ks: number, code: string, down: boolean) => rfb.sendKey(ks, code, down);
    if (value === 'alt_tab') {
      send(0xffe9, 'AltLeft', true);
      send(0xff09, 'Tab', true);
      send(0xff09, 'Tab', false);
      send(0xffe9, 'AltLeft', false);
    } else if (value === 'ctrl_shift_esc') {
      send(0xffe3, 'ControlLeft', true);
      send(0xffe1, 'ShiftLeft', true);
      send(0xff1b, 'Escape', true);
      send(0xff1b, 'Escape', false);
      send(0xffe1, 'ShiftLeft', false);
      send(0xffe3, 'ControlLeft', false);
    } else if (value === 'win') {
      send(0xffeb, 'MetaLeft', true);
      send(0xffeb, 'MetaLeft', false);
    } else if (value === 'win_r') {
      send(0xffeb, 'MetaLeft', true);
      send(0x0072, 'KeyR', true);
      send(0x0072, 'KeyR', false);
      send(0xffeb, 'MetaLeft', false);
    } else if (value === 'win_d') {
      send(0xffeb, 'MetaLeft', true);
      send(0x0064, 'KeyD', true);
      send(0x0064, 'KeyD', false);
      send(0xffeb, 'MetaLeft', false);
    }
  }

  function handleScreenshot() {
    const canvas = stageRef.current?.querySelector('canvas');
    if (!canvas) return;
    canvas.toBlob((blob) => {
      if (!blob) return;
      const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
      const name = `${(device?.hostname || 'screen').replace(/[^a-zA-Z0-9._-]/g, '_')}_${ts}.png`;
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = name;
      document.body.appendChild(a);
      a.click();
      a.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 4000);
      showActionNotice(`Снимок сохранён: ${name}`, true);
    }, 'image/png');
  }

  async function handleRemoteAction(
    action: 'lock' | 'reboot' | 'privacy' | 'type_text',
    extra?: { enabled?: boolean; text?: string; pressEnter?: boolean }
  ) {
    if (!ticketInfo?.sessionId || actionBusy) return;
    setActionBusy(true);
    try {
      const res = await api.sendVncSessionAction(ticketInfo.sessionId, { action, ...extra });
      if (action === 'privacy' && res.ok) {
        setPrivacyOn(Boolean(extra?.enabled));
      }
      showActionNotice(res.message || (res.ok ? 'Выполнено' : 'Отклонено'), res.ok);
    } catch (err) {
      showActionNotice(err instanceof Error ? err.message : 'Ошибка выполнения команды', false);
    } finally {
      setActionBusy(false);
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
  const agentVersion = (
    ticketInfo?.target.clientVersion ||
    device.clientVersion ||
    ''
  ).trim();

  const anyPopoverOpen = typeOpen || actionsOpen || clipboardOpen;
  const fsToolbarShown = !isFullscreen || fsBarVisible || fsBarHover || fsSelectFocus || anyPopoverOpen;
  const iconBtnBase =
    'relative inline-flex h-[30px] w-[30px] shrink-0 items-center justify-center rounded-md border transition-colors disabled:opacity-55';

  const handleContainerMouseMove = (e: React.MouseEvent<HTMLDivElement>) => {
    if (!isFullscreen) return;
    if (e.clientY <= 12) {
      clearFsHideTimer();
      setFsBarVisible(true);
    } else if (fsBarVisible && !fsBarHover && !fsSelectFocus && !anyPopoverOpen && e.clientY > 72) {
      if (fsHideTimerRef.current === null) {
        fsHideTimerRef.current = window.setTimeout(() => {
          fsHideTimerRef.current = null;
          setFsBarVisible(false);
        }, 550);
      }
    }
  };

  return (
    <div
      ref={containerRef}
      onMouseMove={handleContainerMouseMove}
      className="fixed inset-0 z-50 flex flex-col bg-[#0b1220] text-slate-100"
      role="dialog"
      aria-modal="true"
      aria-label={`Удалённый рабочий стол ${device.hostname}`}
    >
      {/* Fullscreen top-edge hover reveal zone & subtle grabber */}
      {isFullscreen && (
        <div
          onMouseEnter={() => {
            clearFsHideTimer();
            setFsBarVisible(true);
          }}
          className="absolute inset-x-0 top-0 z-30 flex h-3.5 items-start justify-center"
        >
          {!fsToolbarShown && (
            <div className="h-[5px] w-16 rounded-b-md bg-slate-400/40 shadow-sm backdrop-blur-sm" />
          )}
        </div>
      )}

      {/* Toolbar */}
      <div
        onMouseEnter={() => {
          if (!isFullscreen) return;
          clearFsHideTimer();
          setFsBarHover(true);
          setFsBarVisible(true);
        }}
        onMouseLeave={() => {
          if (!isFullscreen) return;
          setFsBarHover(false);
          if (!fsSelectFocus && !anyPopoverOpen) {
            clearFsHideTimer();
            fsHideTimerRef.current = window.setTimeout(() => {
              fsHideTimerRef.current = null;
              setFsBarVisible(false);
            }, 550);
          }
        }}
        onFocusCapture={(e) => {
          if (isFullscreen && e.target instanceof HTMLSelectElement) {
            clearFsHideTimer();
            setFsSelectFocus(true);
          }
        }}
        onBlurCapture={(e) => {
          if (isFullscreen && e.target instanceof HTMLSelectElement) {
            setFsSelectFocus(false);
          }
        }}
        className={`flex min-h-[44px] shrink-0 flex-wrap items-center justify-between gap-x-2.5 gap-y-1.5 border-b border-[#22324a] px-3 py-1.5 transition-all duration-200 sm:px-3.5 ${
          isFullscreen
            ? `absolute inset-x-0 top-0 z-40 bg-[#101b2e]/95 shadow-2xl backdrop-blur-md ${
                fsToolbarShown
                  ? 'translate-y-0 opacity-100 pointer-events-auto'
                  : '-translate-y-full opacity-0 pointer-events-none'
              }`
            : 'bg-[#101b2e]'
        }`}
      >
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <div className="min-w-0">
            <div className="flex items-center gap-2 text-sm font-semibold text-white">
              <span className="truncate">{device.hostname}</span>
              <span className="hidden font-mono text-xs font-normal text-slate-400 tabular-nums lg:inline">
                {device.ipAddress}:{effectivePort}
              </span>
              {agentVersion && (
                <span
                  className="hidden font-mono text-xs font-normal text-slate-400 tabular-nums md:inline whitespace-nowrap"
                  title="Версия агента"
                >
                  · v{agentVersion}
                </span>
              )}
            </div>
          </div>

          <span className="hidden text-xs text-slate-300 xl:inline whitespace-nowrap">
            <span className="text-slate-500">·</span>{' '}
            {effectiveControl ? 'Управление' : 'Только просмотр'}
            {ticketInfo?.capabilities.requireApproval
              ? ' · По подтверждению'
              : ' · Тихий режим'}
          </span>

          {state === 'connected' && (
            <span className="hidden font-mono text-xs text-emerald-400 tabular-nums lg:inline whitespace-nowrap">
              · {formatDuration(elapsedSec)}
            </span>
          )}

          {state === 'connected' && liveStats && (
            <span
              className="hidden font-mono text-[11px] text-sky-300 tabular-nums 2xl:inline whitespace-nowrap"
              title="Телеметрия потока (через веб-шлюз)"
            >
              · {liveStats.fps.toFixed(1)} FPS · {liveStats.kbps.toFixed(0)} КБ/с · {liveStats.codec}
            </span>
          )}
        </div>

        <div className="flex flex-wrap items-center justify-end gap-1">
          <button
            type="button"
            disabled={favBusy}
            onClick={() => void handleToggleFavorite()}
            aria-pressed={isFavorite}
            aria-label={isFavorite ? 'Убрать из избранного' : 'Добавить в избранное'}
            title={isFavorite ? 'Убрать из избранного' : 'Добавить в избранное'}
            className={`${iconBtnBase} ${
              isFavorite
                ? 'border-amber-400/70 bg-amber-500/20 text-amber-300 hover:bg-amber-500/30'
                : 'border-[#2a3f5f] bg-[#16253d] text-slate-200 hover:bg-[#1e3252]'
            }`}
          >
            <Star className="h-[15px] w-[15px]" fill={isFavorite ? 'currentColor' : 'none'} />
          </button>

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
                  className="h-[30px] max-w-[155px] rounded-md border border-[#2a3f5f] bg-[#16253d] px-2 text-xs font-medium text-slate-100 outline-none hover:bg-[#1e3252] disabled:opacity-60"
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
                className="h-[30px] rounded-md border border-[#2a3f5f] bg-[#16253d] px-1.5 text-xs font-medium text-slate-100 outline-none hover:bg-[#1e3252]"
                aria-label="Качество изображения"
                title="Качество изображения: Высокое (без потерь), Среднее (JPEG), Эконом (JPEG)"
              >
                <option value="high">Высокое</option>
                <option value="medium">Среднее</option>
                <option value="low">Эконом</option>
              </select>

              {canControl && (
                <button
                  type="button"
                  onClick={() => setManualViewOnly((v) => !v)}
                  aria-pressed={manualViewOnly}
                  aria-label={manualViewOnly ? 'Включить управление' : 'Только просмотр'}
                  title={manualViewOnly ? 'Режим: Просмотр (нажмите для управления)' : 'Режим: Управление (нажмите для просмотра)'}
                  className={`${iconBtnBase} ${
                    manualViewOnly
                      ? 'border-amber-500/60 bg-amber-500/20 text-amber-200 hover:bg-amber-500/30'
                      : 'border-[#2a3f5f] bg-[#16253d] text-slate-100 hover:bg-[#1e3252]'
                  }`}
                >
                  {manualViewOnly ? (
                    <Eye className="h-[15px] w-[15px]" />
                  ) : (
                    <MousePointer2 className="h-[15px] w-[15px]" />
                  )}
                </button>
              )}

              <select
                value={scaleMode}
                onChange={(e) => setScaleMode(e.target.value as 'fit' | 'height' | 'actual')}
                className="h-[30px] rounded-md border border-[#2a3f5f] bg-[#16253d] px-1.5 text-xs font-medium text-slate-100 outline-none hover:bg-[#1e3252]"
                aria-label="Режим масштабирования"
                title="Режим масштабирования (в режимах «По высоте» и «1:1» экран плавно двигается за курсором)"
              >
                <option value="fit">По окну</option>
                <option value="height">По высоте</option>
                <option value="actual">1:1</option>
              </select>

              {effectiveControl && (
                <>
                  <button
                    type="button"
                    onClick={() => {
                      setTypeOpen((v) => !v);
                      setActionsOpen(false);
                      setClipboardOpen(false);
                    }}
                    aria-pressed={typeOpen}
                    aria-label="Ввод текста"
                    title="Ввести текст на удалённом ПК (работает на экране входа и UAC)"
                    className={`${iconBtnBase} ${
                      typeOpen
                        ? 'border-[#0077c8] bg-[#0052a5] text-white'
                        : 'border-[#2a3f5f] bg-[#16253d] text-slate-100 hover:bg-[#1e3252]'
                    }`}
                  >
                    <Type className="h-[15px] w-[15px]" />
                  </button>

                  <select
                    defaultValue=""
                    onChange={(e) => {
                      const val = e.target.value;
                      e.target.value = '';
                      handleSendCombo(val);
                    }}
                    className="h-[30px] rounded-md border border-[#2a3f5f] bg-[#16253d] px-1.5 text-xs font-medium text-slate-100 outline-none hover:bg-[#1e3252]"
                    aria-label="Отправить комбинацию клавиш"
                    title="Отправить системную комбинацию клавиш"
                  >
                    <option value="">Клавиши…</option>
                    <option value="cad">Ctrl+Alt+Del</option>
                    <option value="alt_tab">Alt+Tab</option>
                    <option value="ctrl_shift_esc">Ctrl+Shift+Esc</option>
                    <option value="win">Win</option>
                    <option value="win_r">Win+R</option>
                    <option value="win_d">Win+D</option>
                  </select>
                </>
              )}

              <button
                type="button"
                onClick={handleScreenshot}
                className={`${iconBtnBase} border-[#2a3f5f] bg-[#16253d] text-slate-100 hover:bg-[#1e3252]`}
                title="Сохранить снимок экрана (PNG)"
                aria-label="Снимок экрана"
              >
                <Camera className="h-[15px] w-[15px]" />
              </button>

              {(effectiveControl || canRestart) && (
                <button
                  type="button"
                  onClick={() => {
                    setActionsOpen((v) => !v);
                    setTypeOpen(false);
                    setClipboardOpen(false);
                    setRebootArmed(false);
                  }}
                  aria-pressed={actionsOpen}
                  aria-label="Действия с ПК"
                  title="Быстрые действия с удалённым ПК"
                  className={`${iconBtnBase} ${
                    actionsOpen
                      ? 'border-[#0077c8] bg-[#0052a5] text-white'
                      : 'border-[#2a3f5f] bg-[#16253d] text-slate-100 hover:bg-[#1e3252]'
                  }`}
                >
                  <SlidersHorizontal className="h-[15px] w-[15px]" />
                </button>
              )}

              {canClipboard && (
                <button
                  type="button"
                  onClick={() => {
                    setClipboardOpen((v) => !v);
                    setTypeOpen(false);
                    setActionsOpen(false);
                    setRemoteClipUpdated(false);
                  }}
                  aria-pressed={clipboardOpen}
                  aria-label="Буфер обмена"
                  title="Буфер обмена"
                  className={`${iconBtnBase} ${
                    clipboardOpen
                      ? 'border-[#0077c8] bg-[#0052a5] text-white'
                      : 'border-[#2a3f5f] bg-[#16253d] text-slate-100 hover:bg-[#1e3252]'
                  }`}
                >
                  <Clipboard className="h-[15px] w-[15px]" />
                  {remoteClipUpdated && !clipboardOpen && (
                    <span
                      className="absolute right-0.5 top-0.5 h-2 w-2 rounded-full bg-emerald-400 ring-1 ring-[#101b2e]"
                      aria-label="Новый текст в буфере"
                    />
                  )}
                </button>
              )}

              <button
                type="button"
                onClick={handleToggleFullscreen}
                className={`${iconBtnBase} border-[#2a3f5f] bg-[#16253d] text-slate-100 hover:bg-[#1e3252]`}
                title={isFullscreen ? 'Выйти из полноэкранного режима' : 'Полный экран'}
                aria-label={
                  isFullscreen ? 'Выйти из полноэкранного режима' : 'На весь экран'
                }
              >
                {isFullscreen ? (
                  <Minimize2 className="h-[15px] w-[15px]" />
                ) : (
                  <Maximize2 className="h-[15px] w-[15px]" />
                )}
              </button>
            </>
          )}

          <button
            type="button"
            onClick={handleClose}
            className={`${iconBtnBase} border-red-500/80 bg-red-600 text-white hover:bg-red-700`}
            title="Завершить сеанс"
            aria-label="Завершить сеанс"
          >
            <PhoneOff className="h-[15px] w-[15px]" />
          </button>
        </div>
      </div>

      {/* Main Viewport Stage */}
      <div className="relative flex-1 overflow-hidden bg-[#0b1220]">
        {actionNotice && (
          <div
            className={`absolute left-1/2 z-20 -translate-x-1/2 rounded-md border px-3.5 py-1.5 text-xs font-medium shadow-lg transition-all ${
              isFullscreen && fsToolbarShown ? 'top-14' : 'top-3'
            } ${
              actionNotice.ok
                ? 'border-emerald-500/60 bg-emerald-950/95 text-emerald-200'
                : 'border-red-500/60 bg-red-950/95 text-red-200'
            }`}
          >
            {actionNotice.text}
          </div>
        )}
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
          <div
            className={`absolute right-4 z-30 w-96 max-w-[calc(100%-2rem)] rounded-lg border border-[#2a3f5f] bg-[#101b2e] p-4 shadow-xl ${
              isFullscreen ? 'top-14' : 'top-4'
            }`}
          >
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

        {/* Remote Text Typing Popover */}
        {typeOpen && effectiveControl && (
          <div
            className={`absolute right-4 z-30 w-80 max-w-[calc(100%-2rem)] rounded-lg border border-[#2a3f5f] bg-[#101b2e] p-4 shadow-xl ${
              isFullscreen ? 'top-14' : 'top-4'
            }`}
          >
            <div className="flex items-center justify-between">
              <div>
                <h3 className="text-xs font-semibold text-white">Ввод текста</h3>
                <p className="text-[10px] text-slate-400">Кириллица, пароли, экран входа и UAC</p>
              </div>
              <button
                type="button"
                onClick={() => setTypeOpen(false)}
                className="text-slate-400 hover:text-white"
                aria-label="Закрыть ввод текста"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <textarea
              value={typeText}
              onChange={(e) => setTypeText(e.target.value)}
              maxLength={1024}
              rows={4}
              placeholder="Введите текст (до 1024 символов)..."
              className="mt-2.5 w-full rounded-md border border-[#2a3f5f] bg-[#0b1220] px-2.5 py-2 font-mono text-xs text-slate-100 placeholder:text-slate-500 focus:border-[#0077c8] focus:outline-none"
            />
            <label className="mt-2 flex items-center gap-2 text-xs text-slate-300 cursor-pointer">
              <input
                type="checkbox"
                checked={typePressEnter}
                onChange={(e) => setTypePressEnter(e.target.checked)}
                className="h-3.5 w-3.5 rounded border-slate-500 bg-[#0b1220]"
              />
              <span>Нажать Enter после ввода</span>
            </label>
            <button
              type="button"
              disabled={actionBusy || !typeText}
              onClick={() => {
                const payload = typeText;
                setTypeText('');
                setTypeOpen(false);
                void handleRemoteAction('type_text', { text: payload, pressEnter: typePressEnter });
              }}
              className="mt-3 w-full rounded-md bg-[#0052a5] px-3 py-1.5 text-xs font-medium text-white transition-colors hover:bg-[#003d7d] disabled:opacity-50"
            >
              Ввести на удалённом ПК
            </button>
          </div>
        )}

        {/* Quick Actions Popover */}
        {actionsOpen && (effectiveControl || canRestart) && (
          <div
            className={`absolute right-4 z-30 w-72 max-w-[calc(100%-2rem)] rounded-lg border border-[#2a3f5f] bg-[#101b2e] p-3.5 shadow-xl ${
              isFullscreen ? 'top-14' : 'top-4'
            }`}
          >
            <div className="flex items-center justify-between mb-2.5">
              <div>
                <h3 className="text-xs font-semibold text-white">Действия с ПК</h3>
                <p className="text-[10px] text-slate-400">Проверяются права матрицы</p>
              </div>
              <button
                type="button"
                onClick={() => setActionsOpen(false)}
                className="text-slate-400 hover:text-white"
                aria-label="Закрыть меню действий"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="space-y-2">
              {effectiveControl && (
                <>
                  <button
                    type="button"
                    disabled={actionBusy}
                    onClick={() => {
                      setActionsOpen(false);
                      void handleRemoteAction('lock');
                    }}
                    className="flex w-full items-center gap-2 rounded-md border border-[#2a3f5f] bg-[#16253d] px-3 py-2 text-xs font-medium text-slate-100 hover:bg-[#1e3252] disabled:opacity-50"
                  >
                    <Lock className="h-3.5 w-3.5 text-sky-400" />
                    Заблокировать экран
                  </button>
                  <button
                    type="button"
                    disabled={actionBusy}
                    onClick={() => {
                      setActionsOpen(false);
                      void handleRemoteAction('privacy', { enabled: !privacyOn });
                    }}
                    className="flex w-full items-center gap-2 rounded-md border border-[#2a3f5f] bg-[#16253d] px-3 py-2 text-xs font-medium text-slate-100 hover:bg-[#1e3252] disabled:opacity-50"
                  >
                    <ShieldAlert className={`h-3.5 w-3.5 ${privacyOn ? 'text-emerald-400' : 'text-amber-400'}`} />
                    {privacyOn ? 'Разблокировать ввод пользователя' : 'Заблокировать ввод пользователя'}
                  </button>
                </>
              )}
              {canRestart && (
                <button
                  type="button"
                  disabled={actionBusy}
                  onClick={() => {
                    if (!rebootArmed) {
                      setRebootArmed(true);
                      return;
                    }
                    setRebootArmed(false);
                    setActionsOpen(false);
                    void handleRemoteAction('reboot');
                  }}
                  className={`flex w-full items-center gap-2 rounded-md border px-3 py-2 text-xs font-medium disabled:opacity-50 ${
                    rebootArmed
                      ? 'border-red-400 bg-red-600 text-white hover:bg-red-700'
                      : 'border-red-500/40 bg-red-950/40 text-red-200 hover:bg-red-900/50'
                  }`}
                >
                  <RotateCw className="h-3.5 w-3.5" />
                  {rebootArmed ? 'Подтвердить перезагрузку ПК' : 'Перезагрузить ПК…'}
                </button>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
