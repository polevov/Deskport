import http from 'http';
import net from 'net';
import tls from 'tls';
import { WebSocketServer, WebSocket } from 'ws';
import { and, eq, gt } from 'drizzle-orm';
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

      remoteSocket.on('data', (chunk: Buffer) => {
        bytesTransferred += chunk.length;
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(chunk);
        }
      });

      remoteSocket.on('error', (err: Error) => {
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
        remoteSocket.write(buf);
      });

      ws.on('close', () => {
        void finalize('closed', 'Оператор закрыл сессию.');
      });

      ws.on('error', (err) => {
        void finalize('closed', `Ошибка WebSocket: ${err.message}`);
      });
    } catch (err) {
      console.error('VNC WS proxy setup error:', err);
      await finalize('closed', 'Внутренняя ошибка шлюза VNC.');
      closeWsWithError(ws, 1011, 'Внутренняя ошибка шлюза VNC.');
    }
  });
}
