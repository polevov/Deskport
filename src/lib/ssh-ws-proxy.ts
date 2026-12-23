import http from 'http';
import { WebSocketServer, WebSocket } from 'ws';
import { Client as SshClient, type ClientChannel, type ConnectConfig } from 'ssh2';
import { and, eq, gt } from 'drizzle-orm';
import { db } from '../db/index.ts';
import { auditEvents, devices, remoteSessions } from '../db/schema.ts';
import { hashSessionToken } from './crypto.ts';
import { verifySignedTicket } from '../routes/vnc-broker.ts';

function isHostAllowedForLan(ipAddress: string): boolean {
  const trimmed = ipAddress.trim();
  if (!trimmed) return false;
  if (trimmed === '169.254.169.254' || trimmed.startsWith('169.254.')) {
    return false;
  }
  return true;
}

function sendJson(ws: WebSocket, payload: Record<string, unknown>) {
  if (ws.readyState === WebSocket.OPEN) {
    try {
      ws.send(JSON.stringify(payload));
    } catch {
      // ignore send race on closing socket
    }
  }
}

function closeWs(ws: WebSocket, code: number, reason: string) {
  try {
    if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
      ws.close(code, reason.slice(0, 120));
    }
  } catch {
    // ignore close race
  }
}

function clampDim(val: unknown, fallback: number, min: number, max: number): number {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

function mapSshError(err: Error, ip: string, port: number): string {
  const code = (err as NodeJS.ErrnoException).code;
  const msg = err.message || '';
  if (code === 'ECONNREFUSED') {
    return `SSH-служба на ${ip}:${port} отклонила подключение (порт закрыт).`;
  }
  if (code === 'ETIMEDOUT' || code === 'EHOSTUNREACH' || msg.includes('Timed out')) {
    return `Хост ${ip}:${port} недоступен из сети сервера Дескпорт.`;
  }
  if (msg.toLowerCase().includes('authentication methods failed')) {
    return 'Ошибка аутентификации SSH: неверный логин, пароль или приватный ключ.';
  }
  if (msg.toLowerCase().includes('passphrase')) {
    return 'Неверный пароль (passphrase) для приватного SSH-ключа.';
  }
  return `Ошибка SSH-соединения: ${msg}`;
}

export function attachSshWsProxy(server: http.Server) {
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: 2 * 1024 * 1024,
  });

  server.on('upgrade', (req, socket, head) => {
    const rawUrl = req.url || '';
    if (!rawUrl.startsWith('/ws/ssh')) {
      return;
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit('connection', ws, req);
    });
  });

  wss.on('connection', async (ws: WebSocket, req: http.IncomingMessage) => {
    let sshClient: SshClient | null = null;
    let shellStream: ClientChannel | null = null;
    let sessionRecord: typeof remoteSessions.$inferSelect | null = null;
    let bytesTransferred = 0;
    let sshStarted = false;
    let finalized = false;
    let authTimeout: NodeJS.Timeout | null = null;

    const finalize = async (
      nextStatus: 'closed' | 'denied' | 'expired',
      reason: string
    ) => {
      if (finalized) return;
      finalized = true;
      if (authTimeout) {
        clearTimeout(authTimeout);
        authTimeout = null;
      }
      try {
        shellStream?.end();
      } catch {
        // ignore
      }
      try {
        sshClient?.end();
      } catch {
        // ignore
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
          summary: `SSH-консоль ${sessionRecord.hostname} (${sessionRecord.ipAddress}) завершена: ${reason} (${Math.round(bytesTransferred / 1024)} КБ)`,
        });
      } catch (err) {
        console.error('SSH WS proxy finalize error:', err);
      }
    };

    try {
      const parsedUrl = new URL(req.url || '/', 'http://127.0.0.1');
      const rawTicket = (parsedUrl.searchParams.get('ticket') || '').trim();
      if (!rawTicket) {
        sendJson(ws, { type: 'error', message: 'Отсутствует одноразовый тикет сессии.' });
        closeWs(ws, 4401, 'Missing ticket');
        return;
      }

      const payload = verifySignedTicket(rawTicket);
      if (!payload) {
        sendJson(ws, { type: 'error', message: 'Тикет недействителен или срок его действия истёк.' });
        closeWs(ws, 4401, 'Invalid ticket');
        return;
      }

      const ticketHash = hashSessionToken(rawTicket);
      const now = new Date();

      const [consumed] = await db
        .update(remoteSessions)
        .set({ status: 'active', startedAt: now })
        .where(
          and(
            eq(remoteSessions.ticketHash, ticketHash),
            eq(remoteSessions.status, 'ticket_issued'),
            gt(remoteSessions.expiresAt, now)
          )
        )
        .returning();

      if (!consumed) {
        sendJson(ws, { type: 'error', message: 'Тикет уже использован или сессия отозвана.' });
        closeWs(ws, 4403, 'Ticket already used');
        return;
      }

      sessionRecord = consumed;

      if (!consumed.canControl) {
        await finalize('denied', 'Недостаточно прав для интерактивной SSH-консоли (только просмотр).');
        sendJson(ws, {
          type: 'error',
          message: 'Доступ запрещён: по матрице доступа разрешён только просмотр без управления.',
        });
        closeWs(ws, 4403, 'Control permission required');
        return;
      }

      if (!isHostAllowedForLan(consumed.ipAddress)) {
        await finalize('denied', 'Недопустимый IP-адрес целевого устройства.');
        sendJson(ws, { type: 'error', message: 'Недопустимый адрес целевого хоста.' });
        closeWs(ws, 4403, 'Forbidden target host');
        return;
      }

      // Wait up to 30s for credentials message (never passed in URL/DB/logs)
      authTimeout = setTimeout(() => {
        if (!sshStarted) {
          void finalize('closed', 'Истекло время ожидания учётных данных SSH.');
          sendJson(ws, { type: 'error', message: 'Истекло время ожидания учётных данных SSH.' });
          closeWs(ws, 4408, 'Auth timeout');
        }
      }, 30000);

      sendJson(ws, {
        type: 'await_auth',
        hostname: consumed.hostname,
        ipAddress: consumed.ipAddress,
        canClipboard: consumed.canClipboard,
      });

      ws.on('message', (raw: WebSocket.RawData) => {
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
        } catch {
          return;
        }

        if (!sshStarted) {
          if (msg.type !== 'auth') return;
          const sshUser = typeof msg.username === 'string' ? msg.username.trim().slice(0, 128) : '';
          const sshPassword = typeof msg.password === 'string' ? msg.password : '';
          const privateKey = typeof msg.privateKey === 'string' ? msg.privateKey.trim() : '';
          const passphrase = typeof msg.passphrase === 'string' ? msg.passphrase : undefined;
          const rawPort = Number(msg.port);
          const sshPort =
            Number.isInteger(rawPort) && rawPort >= 1 && rawPort <= 65535 ? rawPort : 22;
          const cols = clampDim(msg.cols, 100, 20, 400);
          const rows = clampDim(msg.rows, 30, 8, 160);

          if (!sshUser) {
            sendJson(ws, { type: 'error', message: 'Укажите имя пользователя SSH.' });
            return;
          }
          if (!sshPassword && !privateKey) {
            sendJson(ws, { type: 'error', message: 'Укажите пароль или приватный SSH-ключ.' });
            return;
          }

          sshStarted = true;
          if (authTimeout) {
            clearTimeout(authTimeout);
            authTimeout = null;
          }

          const client = new SshClient();
          sshClient = client;

          client.on('ready', () => {
            if (finalized) {
              client.end();
              return;
            }
            if (sessionRecord?.deviceDbId) {
              void db
                .update(devices)
                .set({ status: 'busy', lastSessionAt: new Date() })
                .where(eq(devices.id, sessionRecord.deviceDbId));
            }
            if (sessionRecord) {
              void db.insert(auditEvents).values({
                ownerUid: sessionRecord.ownerUid,
                actorEmail: sessionRecord.operatorUsername,
                entityType: 'session',
                action: 'create',
                summary: `Открыта SSH-консоль ${sessionRecord.operatorUsername} → ${sshUser}@${sessionRecord.hostname} (${sessionRecord.ipAddress}:${sshPort})`,
              });
            }

            client.shell(
              { term: 'xterm-256color', cols, rows },
              (shellErr, stream) => {
                if (shellErr) {
                  const errMsg = `Не удалось открыть PTY-оболочку: ${shellErr.message}`;
                  sendJson(ws, { type: 'error', message: errMsg });
                  void finalize('closed', errMsg);
                  closeWs(ws, 4502, 'Shell error');
                  return;
                }
                shellStream = stream;
                sendJson(ws, {
                  type: 'ready',
                  sshUser,
                  sshPort,
                  canClipboard: sessionRecord?.canClipboard ?? false,
                });

                stream.on('data', (chunk: Buffer) => {
                  bytesTransferred += chunk.length;
                  sendJson(ws, { type: 'data', data: chunk.toString('utf8') });
                });

                stream.stderr.on('data', (chunk: Buffer) => {
                  bytesTransferred += chunk.length;
                  sendJson(ws, { type: 'data', data: chunk.toString('utf8') });
                });

                stream.on('close', (code: number | null) => {
                  sendJson(ws, { type: 'exit', code: code ?? 0 });
                  void finalize('closed', 'SSH-оболочка завершена.');
                  closeWs(ws, 1000, 'SSH shell closed');
                });
              }
            );
          });

          client.on('error', (sshErr: Error) => {
            const friendly = mapSshError(sshErr, consumed.ipAddress, sshPort);
            sendJson(ws, { type: 'error', message: friendly });
            void finalize('closed', friendly);
            closeWs(ws, 4502, 'SSH error');
          });

          client.on('close', () => {
            if (!finalized) {
              void finalize('closed', 'SSH-соединение закрыто удалённым хостом.');
              closeWs(ws, 1000, 'SSH closed');
            }
          });

          const connectConfig: ConnectConfig = {
            host: consumed.ipAddress, // Strictly DB-sourced IP (zero SSRF)
            port: sshPort,
            username: sshUser,
            readyTimeout: 12000,
            keepaliveInterval: 15000,
            keepaliveCountMax: 3,
          };
          if (privateKey) {
            connectConfig.privateKey = privateKey;
            if (passphrase) connectConfig.passphrase = passphrase;
          } else {
            connectConfig.password = sshPassword;
          }

          try {
            client.connect(connectConfig);
          } catch (connectErr) {
            const friendly = mapSshError(
              connectErr instanceof Error ? connectErr : new Error(String(connectErr)),
              consumed.ipAddress,
              sshPort
            );
            sendJson(ws, { type: 'error', message: friendly });
            void finalize('closed', friendly);
            closeWs(ws, 4502, 'SSH connect error');
          }
          return;
        }

        if (msg.type === 'data' && typeof msg.data === 'string' && shellStream) {
          bytesTransferred += Buffer.byteLength(msg.data, 'utf8');
          shellStream.write(msg.data);
        } else if (msg.type === 'resize' && shellStream) {
          const cols = clampDim(msg.cols, 100, 20, 400);
          const rows = clampDim(msg.rows, 30, 8, 160);
          shellStream.setWindow(rows, cols, rows * 16, cols * 8);
        }
      });

      ws.on('close', () => {
        void finalize('closed', 'Оператор закрыл SSH-консоль.');
      });

      ws.on('error', (err) => {
        void finalize('closed', `Ошибка WebSocket SSH: ${err.message}`);
      });
    } catch (err) {
      console.error('SSH WS proxy setup error:', err);
      await finalize('closed', 'Внутренняя ошибка SSH-шлюза.');
      closeWs(ws, 1011, 'Internal SSH proxy error');
    }
  });
}
