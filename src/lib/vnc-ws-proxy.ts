import http from 'http';
import net from 'net';
import tls from 'tls';
import { WebSocketServer, WebSocket } from 'ws';
import { and, eq, gt, inArray } from 'drizzle-orm';
import { db } from '../db/index.ts';
import { auditEvents, devices, remoteSessions } from '../db/schema.ts';
import { hashSessionToken, timingSafeStringEqual } from './crypto.ts';
import { verifySignedTicket } from '../routes/vnc-broker.ts';

function normalizeFingerprint(fp: string): string {
  return fp
    .trim()
    .replace(/^sha-?256:\s*/i, '')
    .replace(/[^a-fA-F0-9]/g, '')
    .toLowerCase();
}

function isHostAllowedForLanProxy(ipAddress: string): boolean {
  const trimmed = ipAddress.trim();
  if (!trimmed) return false;
  // Block link-local cloud metadata service unconditionally
  if (trimmed === '169.254.169.254' || trimmed.startsWith('169.254.')) {
    return false;
  }
  return true;
}

/**
 * Inspects outbound RFB client-to-server messages to enforce matrix policy rights
 * even if the browser UI were bypassed. Drops KeyEvent (4), PointerEvent (5) when
 * !canControl, and ClientCutText (6) when !canClipboard.
 */
function shouldAllowRfbClientMessage(
  data: Buffer,
  canControl: boolean,
  canClipboard: boolean,
  canFileTransfer: boolean
): boolean {
  if (data.length === 0) return false;
  const msgType = data[0];
  if (!canControl && (msgType === 4 || msgType === 5)) {
    return false;
  }
  if (!canClipboard && msgType === 6) {
    return false;
  }
  if (msgType === 249 && data.length >= 2) {
    const subType = data[1];
    if (subType >= 20 && subType <= 24 && (!canClipboard || !canFileTransfer)) {
      return false;
    }
  }
  return true;
}

function closeWsWithError(ws: WebSocket, code: number, reason: string) {
  try {
    if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
      ws.close(code, reason.slice(0, 120));
    }
  } catch {
    // ignore close race
  }
}

/**
 * Strips Deskport custom RFB server->client messages (type 249) on the web proxy
 * stream so standard browser noVNC clients do not fail with
 * "Unexpected server message (type 249)" when connecting to agents that emit
 * unsolicited clipboard state updates. Falls back to raw passthrough if any
 * non-Deskport message or encoding is seen.
 */
export interface VncMonitorInfo {
  index: number;
  label: string;
  width: number;
  height: number;
  primary?: boolean;
}

export interface VncMonitorState {
  active: number;
  monitors: VncMonitorInfo[];
  error?: string;
}

export interface VncSessionStats {
  active: boolean;
  s2cBytes: number;
  c2sBytes: number;
  kbps: number;
  fps: number;
  codec: string;
  durationSec: number;
  dropped249: number;
}

export interface VncActionResult {
  action: string;
  ok: boolean;
  message: string;
}

export type VncRemoteAction = 'lock' | 'reboot' | 'privacy' | 'type_text';

interface ActiveWebProxySession {
  ownerUid: string;
  operatorUsername: string;
  canControl: boolean;
  canRestart: boolean;
  sendDP: (subType: number, payload: unknown) => boolean;
  getStats: () => VncSessionStats;
  lastMonitorState: VncMonitorState | null;
  waiters: Array<{
    resolve: (state: VncMonitorState) => void;
    reject: (err: Error) => void;
    timer: NodeJS.Timeout;
  }>;
  actionWaiters: Array<{
    action: string;
    resolve: (result: VncActionResult) => void;
    reject: (err: Error) => void;
    timer: NodeJS.Timeout;
  }>;
}

const activeWebProxySessions = new Map<string, ActiveWebProxySession>();

const DP_MSG_TYPE = 249;
const DP_SUB_MONITOR_LIST = 8;
const DP_SUB_MONITOR_SELECT = 9;
const DP_SUB_MONITOR_STATE = 14;
const DP_SUB_LOCK_SCREEN = 30;
const DP_SUB_REBOOT = 31;
const DP_SUB_SET_PRIVACY = 32;
const DP_SUB_TYPE_TEXT = 33;
const DP_SUB_ACTION_RESULT = 34;

function rfbEncodingLabel(enc: number | null): string {
  if (enc === 7) return 'Tight';
  if (enc === 6 || enc === -1001) return 'Zlib';
  if (enc === -1000) return 'JPEG';
  if (enc === 0) return 'Raw';
  return 'RFB';
}

export function getWebSessionStats(
  sessionId: string,
  ownerUid: string,
  operatorUsername?: string,
  isAdmin = true
): VncSessionStats | null {
  const entry = activeWebProxySessions.get(sessionId);
  if (!entry || entry.ownerUid !== ownerUid) return null;
  if (
    !isAdmin &&
    operatorUsername &&
    entry.operatorUsername.trim().toLowerCase() !== operatorUsername.trim().toLowerCase()
  ) {
    return null;
  }
  return entry.getStats();
}

export function sendWebSessionAction(
  sessionId: string,
  ownerUid: string,
  action: VncRemoteAction,
  payload: { enabled?: boolean; text?: string; pressEnter?: boolean },
  operatorUsername?: string,
  isAdmin = true
): Promise<VncActionResult> {
  const entry = activeWebProxySessions.get(sessionId);
  if (!entry || entry.ownerUid !== ownerUid) {
    return Promise.reject(new Error('Активный веб-сеанс не найден.'));
  }
  if (
    !isAdmin &&
    operatorUsername &&
    entry.operatorUsername.trim().toLowerCase() !== operatorUsername.trim().toLowerCase()
  ) {
    return Promise.reject(new Error('Недостаточно прав для этой сессии.'));
  }

  let subType = 0;
  let body: Record<string, unknown> = {};
  if (action === 'lock') {
    if (!entry.canControl) return Promise.reject(new Error('Нет права управления в матрице доступа.'));
    subType = DP_SUB_LOCK_SCREEN;
  } else if (action === 'reboot') {
    if (!entry.canRestart) return Promise.reject(new Error('Нет права перезагрузки в матрице доступа.'));
    subType = DP_SUB_REBOOT;
  } else if (action === 'privacy') {
    if (!entry.canControl) return Promise.reject(new Error('Нет права управления в матрице доступа.'));
    subType = DP_SUB_SET_PRIVACY;
    body = { enabled: Boolean(payload.enabled) };
  } else if (action === 'type_text') {
    if (!entry.canControl) return Promise.reject(new Error('Нет права управления в матрице доступа.'));
    const text = typeof payload.text === 'string' ? payload.text.slice(0, 1024) : '';
    if (!text) return Promise.reject(new Error('Текст для ввода пуст.'));
    subType = DP_SUB_TYPE_TEXT;
    body = { text, pressEnter: Boolean(payload.pressEnter) };
  } else {
    return Promise.reject(new Error('Неподдерживаемое действие.'));
  }

  return new Promise<VncActionResult>((resolve, reject) => {
    const timer = setTimeout(() => {
      const idx = entry.actionWaiters.findIndex((w) => w.timer === timer);
      if (idx >= 0) entry.actionWaiters.splice(idx, 1);
      reject(new Error('Хост-агент не ответил на команду вовремя.'));
    }, 5000);

    entry.actionWaiters.push({ action, resolve, reject, timer });

    if (!entry.sendDP(subType, body)) {
      clearTimeout(timer);
      const idx = entry.actionWaiters.findIndex((w) => w.timer === timer);
      if (idx >= 0) entry.actionWaiters.splice(idx, 1);
      reject(new Error('Соединение с хост-агентом ещё не готово.'));
    }
  });
}

export function requestWebSessionMonitors(
  sessionId: string,
  ownerUid: string,
  selectIndex?: number,
  operatorUsername?: string,
  isAdmin = true
): Promise<VncMonitorState> {
  const entry = activeWebProxySessions.get(sessionId);
  if (!entry || entry.ownerUid !== ownerUid) {
    return Promise.reject(new Error('Активный веб-сеанс не найден.'));
  }
  if (
    !isAdmin &&
    operatorUsername &&
    entry.operatorUsername.trim().toLowerCase() !== operatorUsername.trim().toLowerCase()
  ) {
    return Promise.reject(new Error('Недостаточно прав для этой сессии.'));
  }

  return new Promise<VncMonitorState>((resolve, reject) => {
    const timer = setTimeout(() => {
      const idx = entry.waiters.findIndex((w) => w.timer === timer);
      if (idx >= 0) entry.waiters.splice(idx, 1);
      if (entry.lastMonitorState && selectIndex === undefined) {
        resolve(entry.lastMonitorState);
      } else {
        reject(new Error('Хост-агент не ответил на запрос списка мониторов.'));
      }
    }, 3000);

    entry.waiters.push({ resolve, reject, timer });

    const sent =
      selectIndex === undefined
        ? entry.sendDP(DP_SUB_MONITOR_LIST, {})
        : entry.sendDP(DP_SUB_MONITOR_SELECT, { index: selectIndex });
    if (!sent) {
      clearTimeout(timer);
      const idx = entry.waiters.findIndex((w) => w.timer === timer);
      if (idx >= 0) entry.waiters.splice(idx, 1);
      reject(new Error('Соединение с хост-агентом ещё не готово.'));
    }
  });
}

function createDeskportWebRfbFilter(
  onOutput: (chunk: Buffer) => void,
  onDPMessage?: (subType: number, body: Buffer) => void
) {
  type Phase =
    | 'version'
    | 'sec_count'
    | 'sec_types'
    | 'sec_result'
    | 'server_init'
    | 'desktop_name'
    | 'running'
    | 'dp_hdr'
    | 'dp_body'
    | 'fbu_hdr'
    | 'rect_hdr'
    | 'rect_raw'
    | 'rect_jpeg_len'
    | 'rect_jpeg_body'
    | 'rect_tight_ctl'
    | 'rect_tight_len'
    | 'cut_hdr'
    | 'cut_body'
    | 'passthrough';

  let phase: Phase = 'version';
  let pending: Buffer = Buffer.alloc(0);
  let remaining = 0;
  let rectsLeft = 0;
  let tightLen = 0;
  let tightShift = 0;
  let dpSubType = 0;
  let dpChunks: Buffer[] = [];
  let bytesPerPixel = 4;
  let dropped249 = 0;
  let frameCount = 0;
  let lastMsgType: number | null = null;
  let lastEnc: number | null = null;
  let sawServerInit = false;

  const advanceRect = () => {
    rectsLeft -= 1;
    phase = rectsLeft > 0 ? 'rect_hdr' : 'running';
  };

  const push = (incoming: Buffer) => {
    if (incoming.length === 0) return;
    if (phase === 'passthrough') {
      onOutput(incoming);
      return;
    }

    let buf = pending.length > 0 ? Buffer.concat([pending, incoming]) : incoming;
    pending = Buffer.alloc(0);
    let off = 0;
    const outChunks: Buffer[] = [];

    const emitSlice = (start: number, end: number) => {
      if (end > start) {
        outChunks.push(buf.subarray(start, end));
      }
    };

    const flushOut = () => {
      if (outChunks.length === 1) {
        onOutput(outChunks[0]);
      } else if (outChunks.length > 1) {
        onOutput(Buffer.concat(outChunks));
      }
      outChunks.length = 0;
    };

    while (off < buf.length) {
      const avail = buf.length - off;

      if (phase === 'passthrough') {
        emitSlice(off, buf.length);
        off = buf.length;
        break;
      }

      if (phase === 'version') {
        if (avail < 12) break;
        emitSlice(off, off + 12);
        off += 12;
        phase = 'sec_count';
      } else if (phase === 'sec_count') {
        const count = buf[off];
        emitSlice(off, off + 1);
        off += 1;
        if (count === 0) {
          phase = 'passthrough';
        } else {
          remaining = count;
          phase = 'sec_types';
        }
      } else if (phase === 'sec_types') {
        if (avail < remaining) break;
        emitSlice(off, off + remaining);
        off += remaining;
        remaining = 0;
        phase = 'sec_result';
      } else if (phase === 'sec_result') {
        if (avail < 4) break;
        const result = buf.readUInt32BE(off);
        emitSlice(off, off + 4);
        off += 4;
        phase = result === 0 ? 'server_init' : 'passthrough';
      } else if (phase === 'server_init') {
        if (avail < 24) break;
        const bpp = buf[off + 4];
        bytesPerPixel = bpp === 8 || bpp === 16 || bpp === 32 ? bpp / 8 : 4;
        const nameLen = buf.readUInt32BE(off + 20);
        sawServerInit = true;
        emitSlice(off, off + 24);
        off += 24;
        remaining = nameLen;
        phase = nameLen > 0 ? 'desktop_name' : 'running';
      } else if (phase === 'desktop_name') {
        const take = Math.min(avail, remaining);
        emitSlice(off, off + take);
        off += take;
        remaining -= take;
        if (remaining === 0) phase = 'running';
      } else if (phase === 'running') {
        const msgType = buf[off];
        lastMsgType = msgType;
        if (msgType === 249) {
          dropped249 += 1;
          off += 1;
          phase = 'dp_hdr';
        } else if (msgType === 0) {
          frameCount += 1;
          emitSlice(off, off + 1);
          off += 1;
          phase = 'fbu_hdr';
        } else if (msgType === 2) {
          emitSlice(off, off + 1);
          off += 1;
        } else if (msgType === 3) {
          emitSlice(off, off + 1);
          off += 1;
          phase = 'cut_hdr';
        } else {
          phase = 'passthrough';
        }
      } else if (phase === 'dp_hdr') {
        if (avail < 5) break;
        dpSubType = buf[off];
        const len = buf.readUInt32BE(off + 1);
        if (len > 1024 * 1024) {
          phase = 'passthrough';
          continue;
        }
        off += 5;
        remaining = len;
        dpChunks = [];
        if (len === 0) {
          if (
            onDPMessage &&
            (dpSubType === DP_SUB_MONITOR_STATE || dpSubType === DP_SUB_ACTION_RESULT)
          ) {
            onDPMessage(dpSubType, Buffer.alloc(0));
          }
          phase = 'running';
        } else {
          phase = 'dp_body';
        }
      } else if (phase === 'dp_body') {
        const take = Math.min(avail, remaining);
        if (
          onDPMessage &&
          (dpSubType === DP_SUB_MONITOR_STATE || dpSubType === DP_SUB_ACTION_RESULT)
        ) {
          dpChunks.push(Buffer.from(buf.subarray(off, off + take)));
        }
        off += take;
        remaining -= take;
        if (remaining === 0) {
          if (
            onDPMessage &&
            (dpSubType === DP_SUB_MONITOR_STATE || dpSubType === DP_SUB_ACTION_RESULT)
          ) {
            const payload = dpChunks.length === 1 ? dpChunks[0] : Buffer.concat(dpChunks);
            dpChunks = [];
            onDPMessage(dpSubType, payload);
          }
          phase = 'running';
        }
      } else if (phase === 'fbu_hdr') {
        if (avail < 3) break;
        rectsLeft = buf.readUInt16BE(off + 1);
        emitSlice(off, off + 3);
        off += 3;
        phase = rectsLeft > 0 ? 'rect_hdr' : 'running';
      } else if (phase === 'rect_hdr') {
        if (avail < 12) break;
        const w = buf.readUInt16BE(off + 4);
        const h = buf.readUInt16BE(off + 6);
        const enc = buf.readInt32BE(off + 8);
        if (enc !== -223) {
          lastEnc = enc;
        }
        emitSlice(off, off + 12);
        off += 12;
        if (enc === -223) {
          advanceRect();
        } else if (enc === 0) {
          remaining = w * h * bytesPerPixel;
          if (remaining > 0) {
            phase = 'rect_raw';
          } else {
            advanceRect();
          }
        } else if (enc === -1000 || enc === 6) {
          phase = 'rect_jpeg_len';
        } else if (enc === 7) {
          phase = 'rect_tight_ctl';
        } else {
          phase = 'passthrough';
        }
      } else if (phase === 'rect_raw') {
        const take = Math.min(avail, remaining);
        emitSlice(off, off + take);
        off += take;
        remaining -= take;
        if (remaining === 0) advanceRect();
      } else if (phase === 'rect_jpeg_len') {
        if (avail < 4) break;
        const len = buf.readUInt32BE(off);
        emitSlice(off, off + 4);
        off += 4;
        remaining = len;
        if (len > 0) {
          phase = 'rect_jpeg_body';
        } else {
          advanceRect();
        }
      } else if (phase === 'rect_jpeg_body') {
        const take = Math.min(avail, remaining);
        emitSlice(off, off + take);
        off += take;
        remaining -= take;
        if (remaining === 0) advanceRect();
      } else if (phase === 'rect_tight_ctl') {
        const ctl = buf[off];
        emitSlice(off, off + 1);
        off += 1;
        const mode = ctl >> 4;
        if (mode === 0x09) {
          tightLen = 0;
          tightShift = 0;
          phase = 'rect_tight_len';
        } else if (mode === 0x08) {
          remaining = 3;
          phase = 'rect_raw';
        } else {
          phase = 'passthrough';
        }
      } else if (phase === 'rect_tight_len') {
        const b = buf[off];
        emitSlice(off, off + 1);
        off += 1;
        if (tightShift < 14) {
          tightLen |= (b & 0x7f) << tightShift;
          tightShift += 7;
          if ((b & 0x80) === 0) {
            remaining = tightLen;
            if (remaining > 0) phase = 'rect_jpeg_body';
            else advanceRect();
          }
        } else {
          tightLen |= b << 14;
          remaining = tightLen;
          if (remaining > 0) phase = 'rect_jpeg_body';
          else advanceRect();
        }
      } else if (phase === 'cut_hdr') {
        if (avail < 7) break;
        const len = buf.readInt32BE(off + 3);
        emitSlice(off, off + 7);
        off += 7;
        remaining = Math.abs(len);
        phase = remaining > 0 ? 'cut_body' : 'running';
      } else if (phase === 'cut_body') {
        const take = Math.min(avail, remaining);
        emitSlice(off, off + take);
        off += take;
        remaining -= take;
        if (remaining === 0) phase = 'running';
      }
    }

    if (off < buf.length) {
      pending = Buffer.from(buf.subarray(off));
    }
    flushOut();
  };

  return {
    push,
    getStats: () => ({
      phase,
      dropped249,
      frameCount,
      lastMsgType,
      lastEnc,
      sawServerInit,
      bytesPerPixel,
    }),
  };
}

export function attachVncWsProxy(server: http.Server) {
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: 16 * 1024 * 1024,
  });

  server.on('upgrade', (req, socket, head) => {
    const rawUrl = req.url || '';
    if (!rawUrl.startsWith('/ws/vnc')) {
      return;
    }

    const enabled =
      (process.env.VNC_WS_PROXY_ENABLED ?? 'true').trim().toLowerCase() !== 'false';
    if (!enabled) {
      socket.write('HTTP/1.1 503 Service Unavailable\r\n\r\n');
      socket.destroy();
      return;
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit('connection', ws, req);
    });
  });

  wss.on('connection', async (ws: WebSocket, req: http.IncomingMessage) => {
    let remoteSocket: net.Socket | tls.TLSSocket | null = null;
    let sessionRecord: typeof remoteSessions.$inferSelect | null = null;
    let bytesTransferred = 0;
    let finalized = false;
    let handshakePassed = false;

    const finalize = async (
      nextStatus: 'closed' | 'denied' | 'expired',
      reason: string
    ) => {
      if (finalized) return;
      finalized = true;

      if (remoteSocket && !remoteSocket.destroyed) {
        remoteSocket.destroy();
      }
      if (!sessionRecord) return;

      try {
        await db
          .update(remoteSessions)
          .set({
            status: nextStatus,
            endedAt: new Date(),
            endReason: reason.slice(0, 200),
            bytesTransferred,
          })
          .where(eq(remoteSessions.id, sessionRecord.id));

        if (sessionRecord.deviceDbId) {
          const remainingActive = await db
            .select({ id: remoteSessions.id })
            .from(remoteSessions)
            .where(
              and(
                eq(remoteSessions.deviceDbId, sessionRecord.deviceDbId),
                inArray(remoteSessions.status, ['active', 'awaiting_approval', 'proxy_connecting'])
              )
            )
            .limit(1);
          if (remainingActive.length === 0) {
            await db
              .update(devices)
              .set({ status: 'online' })
              .where(
                and(
                  eq(devices.id, sessionRecord.deviceDbId),
                  eq(devices.status, 'busy')
                )
              );
          }
        }

        await db.insert(auditEvents).values({
          ownerUid: sessionRecord.ownerUid,
          actorEmail: sessionRecord.operatorUsername,
          entityType: 'session',
          action: nextStatus === 'denied' ? 'deny' : 'update',
          summary: `Веб-сессия VNC ${sessionRecord.hostname} (${sessionRecord.ipAddress}:${sessionRecord.vncPort}) завершена: ${reason} (${Math.round(bytesTransferred / 1024)} КБ)`,
        });
      } catch (err) {
        console.error('VNC WS proxy finalize error:', err);
      }
    };

    try {
      const parsedUrl = new URL(req.url || '/', 'http://127.0.0.1');
      const rawTicket = (parsedUrl.searchParams.get('ticket') || '').trim();
      if (!rawTicket) {
        closeWsWithError(ws, 4401, 'Отсутствует одноразовый тикет сессии.');
        return;
      }

      const ticketPayload = verifySignedTicket(rawTicket);
      if (!ticketPayload) {
        closeWsWithError(ws, 4401, 'Тикет недействителен или срок его действия истёк.');
        return;
      }

      const ticketHash = hashSessionToken(rawTicket);
      const now = new Date();

      const preludeMode = (process.env.VNC_AGENT_PRELUDE ?? 'ticket')
        .trim()
        .toLowerCase();
      const nextStatus = preludeMode === 'ticket' ? 'proxy_connecting' : 'active';

      // Atomic single-use claim by WS proxy (for ticket prelude, agent finalizes transition to 'active')
      const [consumed] = await db
        .update(remoteSessions)
        .set({ status: nextStatus, startedAt: now })
        .where(
          and(
            eq(remoteSessions.ticketHash, ticketHash),
            eq(remoteSessions.transport, 'web'),
            eq(remoteSessions.status, 'ticket_issued'),
            gt(remoteSessions.expiresAt, now)
          )
        )
        .returning();

      if (!consumed) {
        closeWsWithError(ws, 4403, 'Тикет уже использован или сессия отозвана.');
        return;
      }

      sessionRecord = consumed;

      if (!isHostAllowedForLanProxy(consumed.ipAddress)) {
        await finalize('denied', 'Недопустимый IP-адрес целевого устройства.');
        closeWsWithError(ws, 4403, 'Недопустимый адрес целевого ПК.');
        return;
      }

      // Fetch pinned TLS certificate fingerprint if configured for this device
      let expectedFingerprint = '';
      if (consumed.deviceDbId) {
        const devRows = await db
          .select({ agentCertFingerprint: devices.agentCertFingerprint })
          .from(devices)
          .where(eq(devices.id, consumed.deviceDbId))
          .limit(1);
        expectedFingerprint = normalizeFingerprint(
          devRows[0]?.agentCertFingerprint || ''
        );

        await db
          .update(devices)
          .set({ status: 'busy', lastSessionAt: now })
          .where(eq(devices.id, consumed.deviceDbId));
      }

      const useTls =
        (process.env.VNC_AGENT_TLS ?? 'true').trim().toLowerCase() !== 'false';
      const connectOpts = {
        host: consumed.ipAddress,
        port: consumed.vncPort,
      };

      const onUpstreamReady = () => {
        if (!remoteSocket || finalized) return;
        // Send single-use Deskport ticket prelude if agent expects ticket envelope
        const preludeMode = (process.env.VNC_AGENT_PRELUDE ?? 'ticket')
          .trim()
          .toLowerCase();
        if (preludeMode === 'ticket') {
          remoteSocket.write(`DESKPORT-TICKET ${rawTicket}\n`);
        }
        handshakePassed = true;
      };

      if (useTls) {
        const tlsSock = tls.connect(
          {
            ...connectOpts,
            rejectUnauthorized: false,
          },
          () => {
            if (expectedFingerprint.length > 0) {
              const peerCert = tlsSock.getPeerCertificate();
              const actualFp = normalizeFingerprint(
                peerCert?.fingerprint256 || ''
              );
              if (!actualFp || !timingSafeStringEqual(actualFp, expectedFingerprint)) {
                console.warn(
                  `[vnc-proxy] TLS fingerprint mismatch for ${consumed.hostname} (${consumed.ipAddress}:${consumed.vncPort}): expected=${expectedFingerprint} actual=${actualFp}`
                );
                void finalize(
                  'denied',
                  'Отпечаток TLS-сертификата агента не совпал с сохранённым.'
                );
                closeWsWithError(
                  ws,
                  4403,
                  'Ошибка проверки TLS-сертификата хост-агента.'
                );
                return;
              }
            }
            onUpstreamReady();
          }
        );
        remoteSocket = tlsSock;
      } else {
        const tcpSock = net.connect(connectOpts, onUpstreamReady);
        remoteSocket = tcpSock;
      }

      remoteSocket.setTimeout(15000);
      remoteSocket.on('timeout', () => {
        if (!handshakePassed) {
          void finalize(
            'closed',
            `Таймаут подключения к агенту ${consumed.ipAddress}:${consumed.vncPort}`
          );
          closeWsWithError(
            ws,
            4504,
            `Хост ${consumed.hostname} (${consumed.ipAddress}:${consumed.vncPort}) не отвечает.`
          );
        }
      });

      let s2cBytes = 0;
      let c2sBytes = 0;
      let sentToWsBytes = 0;
      const startedAtMs = Date.now();
      let lastSampleAt = startedAtMs;
      let lastSampleBytes = 0;
      let lastSampleFrames = 0;
      let cachedKbps = 0;
      let cachedFps = 0;
      let rfbFilter: ReturnType<typeof createDeskportWebRfbFilter> | null = null;

      const proxyEntry: ActiveWebProxySession = {
        ownerUid: consumed.ownerUid,
        operatorUsername: consumed.operatorUsername,
        canControl: consumed.canControl,
        canRestart: consumed.canRestart,
        lastMonitorState: null,
        waiters: [],
        actionWaiters: [],
        getStats: () => {
          const st = rfbFilter?.getStats();
          const curFrames = st?.frameCount ?? 0;
          const nowMs = Date.now();
          const dtSec = (nowMs - lastSampleAt) / 1000;
          if (dtSec >= 0.4) {
            cachedKbps = Math.max(0, (s2cBytes - lastSampleBytes) / 1024 / dtSec);
            cachedFps = Math.max(0, (curFrames - lastSampleFrames) / dtSec);
            lastSampleAt = nowMs;
            lastSampleBytes = s2cBytes;
            lastSampleFrames = curFrames;
          }
          return {
            active: !finalized,
            s2cBytes,
            c2sBytes,
            kbps: Number(cachedKbps.toFixed(1)),
            fps: Number(cachedFps.toFixed(1)),
            codec: rfbEncodingLabel(st?.lastEnc ?? null),
            durationSec: Math.max(0, Math.floor((nowMs - startedAtMs) / 1000)),
            dropped249: st?.dropped249 ?? 0,
          };
        },
        sendDP: (subType, payload) => {
          if (!remoteSocket || remoteSocket.destroyed || !handshakePassed) {
            return false;
          }
          const body = Buffer.from(JSON.stringify(payload ?? {}), 'utf8');
          const hdr = Buffer.allocUnsafe(6);
          hdr[0] = DP_MSG_TYPE;
          hdr[1] = subType;
          hdr.writeUInt32BE(body.length, 2);
          remoteSocket.write(Buffer.concat([hdr, body]));
          c2sBytes += hdr.length + body.length;
          return true;
        },
      };
      if (preludeMode === 'ticket') {
        activeWebProxySessions.set(consumed.sessionId, proxyEntry);
      }

      const unregisterProxyEntry = () => {
        if (activeWebProxySessions.get(consumed.sessionId) === proxyEntry) {
          activeWebProxySessions.delete(consumed.sessionId);
        }
        while (proxyEntry.waiters.length > 0) {
          const w = proxyEntry.waiters.shift()!;
          clearTimeout(w.timer);
          w.reject(new Error('Сессия завершена.'));
        }
        while (proxyEntry.actionWaiters.length > 0) {
          const w = proxyEntry.actionWaiters.shift()!;
          clearTimeout(w.timer);
          w.reject(new Error('Сессия завершена.'));
        }
      };

      rfbFilter =
        preludeMode === 'ticket'
          ? createDeskportWebRfbFilter(
              (out) => {
                if (ws.readyState === WebSocket.OPEN) {
                  sentToWsBytes += out.length;
                  ws.send(out);
                }
              },
              (subType, body) => {
                if (body.length === 0) return;
                if (subType === DP_SUB_MONITOR_STATE) {
                  try {
                    const parsed = JSON.parse(body.toString('utf8')) as VncMonitorState;
                    proxyEntry.lastMonitorState = parsed;
                    while (proxyEntry.waiters.length > 0) {
                      const w = proxyEntry.waiters.shift()!;
                      clearTimeout(w.timer);
                      w.resolve(parsed);
                    }
                  } catch {
                    // ignore malformed monitor state JSON
                  }
                } else if (subType === DP_SUB_ACTION_RESULT) {
                  try {
                    const parsed = JSON.parse(body.toString('utf8')) as VncActionResult;
                    const idx = proxyEntry.actionWaiters.findIndex(
                      (w) => w.action === parsed.action
                    );
                    if (idx >= 0) {
                      const [w] = proxyEntry.actionWaiters.splice(idx, 1);
                      clearTimeout(w.timer);
                      w.resolve(parsed);
                    }
                  } catch {
                    // ignore malformed action result JSON
                  }
                }
              }
            )
          : null;

      remoteSocket.on('data', (chunk: Buffer) => {
        bytesTransferred += chunk.length;
        s2cBytes += chunk.length;
        if (rfbFilter) {
          rfbFilter.push(chunk);
        } else if (ws.readyState === WebSocket.OPEN) {
          sentToWsBytes += chunk.length;
          ws.send(chunk);
        }
      });

      remoteSocket.on('error', (err: Error) => {
        unregisterProxyEntry();
        const code = (err as NodeJS.ErrnoException).code;
        const message =
          code === 'ECONNREFUSED'
            ? `Агент на ${consumed.ipAddress}:${consumed.vncPort} отклонил подключение (порт закрыт).`
            : code === 'ETIMEDOUT' || code === 'EHOSTUNREACH'
              ? `Хост ${consumed.ipAddress}:${consumed.vncPort} недоступен из сети сервера.`
              : `Ошибка соединения с агентом (${consumed.ipAddress}:${consumed.vncPort}): ${err.message}`;
        console.warn(`[vnc-proxy] ${message}`);
        void finalize('closed', message);
        closeWsWithError(ws, 4502, message);
      });

      remoteSocket.on('close', () => {
        unregisterProxyEntry();
        const stats = rfbFilter?.getStats();
        console.warn(
          `[vnc-proxy] upstream closed ${consumed.hostname} (${consumed.ipAddress}:${consumed.vncPort}) s2c=${s2cBytes}B c2s=${c2sBytes}B sent=${sentToWsBytes}B dropped249=${stats?.dropped249 ?? 0} phase=${stats?.phase ?? 'raw'} lastMsg=${stats?.lastMsgType ?? 'none'} lastEnc=${stats?.lastEnc ?? 'none'}`
        );
        void finalize('closed', 'Соединение закрыто удалённым хостом.');
        closeWsWithError(ws, 1000, 'Сессия завершена.');
      });

      ws.on('message', (rawData: WebSocket.RawData) => {
        if (!remoteSocket || remoteSocket.destroyed) return;
        const buf = Buffer.isBuffer(rawData)
          ? rawData
          : Array.isArray(rawData)
            ? Buffer.concat(rawData)
            : Buffer.from(rawData as ArrayBuffer);

        if (
          handshakePassed &&
          !shouldAllowRfbClientMessage(
            buf,
            consumed.canControl,
            consumed.canClipboard,
            consumed.canFileTransfer
          )
        ) {
          return;
        }
        bytesTransferred += buf.length;
        c2sBytes += buf.length;
        remoteSocket.write(buf);
      });

      ws.on('close', (code: number, reasonBuf: Buffer) => {
        unregisterProxyEntry();
        const closeReason = reasonBuf?.toString('utf8') || '';
        const stats = rfbFilter?.getStats();
        console.warn(
          `[vnc-proxy] WS closed ${consumed.hostname} (${consumed.ipAddress}:${consumed.vncPort}) code=${code} reason="${closeReason}" s2c=${s2cBytes}B c2s=${c2sBytes}B sent=${sentToWsBytes}B dropped249=${stats?.dropped249 ?? 0} phase=${stats?.phase ?? 'raw'} lastMsg=${stats?.lastMsgType ?? 'none'} lastEnc=${stats?.lastEnc ?? 'none'} handshake=${handshakePassed}`
        );
        const endMsg =
          s2cBytes === 0 && code !== 1000
            ? `Агент не передал ответ RFB (ws=${code}, отпр=${c2sBytes}Б).`
            : closeReason
              ? `Закрыто браузером (ws=${code}): ${closeReason}`
              : 'Оператор закрыл сессию.';
        void finalize('closed', endMsg);
      });

      ws.on('error', (err) => {
        unregisterProxyEntry();
        void finalize('closed', `Ошибка WebSocket: ${err.message}`);
      });
    } catch (err) {
      console.error('VNC WS proxy setup error:', err);
      await finalize('closed', 'Внутренняя ошибка шлюза VNC.');
      closeWsWithError(ws, 1011, 'Внутренняя ошибка шлюза VNC.');
    }
  });
}
