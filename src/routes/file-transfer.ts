import crypto from 'crypto';
import path from 'path';
import { Response, Router } from 'express';
import { Client as SshClient, type ConnectConfig, type SFTPWrapper } from 'ssh2';
import { eq } from 'drizzle-orm';
import { db } from '../db/index.ts';
import {
  accessGroups,
  accessPolicies,
  auditEvents,
  deviceGroups,
  devices,
  managedUsers,
} from '../db/schema.ts';
import { AuthRequest, requireAuth } from '../middleware/auth.ts';
import { evaluateEffectiveAccess } from '../lib/policy-engine.ts';
import { ensureAllDevicesGroup } from '../db/repository.ts';

interface ActiveSftpSession {
  id: string;
  ownerUid: string;
  operatorUsername: string;
  deviceId: number;
  deviceCode: string;
  hostname: string;
  ipAddress: string;
  sshPort: number;
  sshUser: string;
  client: SshClient;
  sftp: SFTPWrapper;
  canClipboard: boolean;
  bytesTransferred: number;
  createdAt: number;
  lastUsedAt: number;
}

const MAX_UPLOAD_BYTES = 50 * 1024 * 1024; // 50 MB per uploaded file
const IDLE_TTL_MS = 30 * 60 * 1000; // 30 minutes idle timeout
const activeSessions = new Map<string, ActiveSftpSession>();

// Cleanup idle SFTP connections periodically
setInterval(() => {
  const now = Date.now();
  for (const [id, sess] of activeSessions.entries()) {
    if (now - sess.lastUsedAt > IDLE_TTL_MS) {
      try {
        sess.client.end();
      } catch {
        // ignore
      }
      activeSessions.delete(id);
    }
  }
}, 60 * 1000).unref();

function cleanStr(value: unknown, maxLen = 200): string {
  if (typeof value !== 'string') return '';
  return value.trim().slice(0, maxLen);
}

function isAdminSession(session: NonNullable<AuthRequest['session']>): boolean {
  return (
    session.accountType === 'console_admin' ||
    session.accountType === 'env_admin' ||
    session.role === 'admin'
  );
}

function isHostAllowedForLan(ipAddress: string): boolean {
  const trimmed = ipAddress.trim();
  if (!trimmed) return false;
  if (trimmed === '169.254.169.254' || trimmed.startsWith('169.254.')) {
    return false;
  }
  return true;
}

function sanitizeRemoteDir(rawPath: string): string {
  const trimmed = (rawPath || '').trim();
  if (!trimmed || trimmed === '.') return '.';
  // Normalize POSIX path safely (disallow null bytes)
  const cleaned = trimmed.replace(/\0/g, '');
  if (!cleaned.startsWith('/')) {
    return path.posix.normalize('/' + cleaned);
  }
  return path.posix.normalize(cleaned);
}

function sanitizeFileName(rawName: string): string {
  const cleaned = (rawName || '').replace(/\0/g, '').replace(/\\/g, '/');
  const base = path.posix.basename(cleaned).trim();
  if (!base || base === '.' || base === '..') {
    return '';
  }
  return base.slice(0, 200);
}

function formatPermissions(mode: number): string {
  const isDir = (mode & 0o40000) !== 0;
  const rwx = (bits: number) =>
    `${bits & 4 ? 'r' : '-'}${bits & 2 ? 'w' : '-'}${bits & 1 ? 'x' : '-'}`;
  return `${isDir ? 'd' : '-'}${rwx((mode >> 6) & 7)}${rwx((mode >> 3) & 7)}${rwx(mode & 7)}`;
}

function mapSftpError(err: Error, ip: string, port: number): string {
  const code = (err as NodeJS.ErrnoException).code;
  const msg = err.message || '';
  if (code === 'ECONNREFUSED') {
    return `SSH/SFTP-служба на ${ip}:${port} отклонила подключение (порт закрыт).`;
  }
  if (code === 'ETIMEDOUT' || code === 'EHOSTUNREACH' || msg.includes('Timed out')) {
    return `Хост ${ip}:${port} недоступен из сети сервера Дескпорт.`;
  }
  if (msg.toLowerCase().includes('authentication methods failed')) {
    return 'Ошибка аутентификации SFTP: неверный логин, пароль или SSH-ключ.';
  }
  if (msg.toLowerCase().includes('permission denied')) {
    return 'Недостаточно прав на удалённом хосте для этой операции.';
  }
  if (msg.toLowerCase().includes('no such file')) {
    return 'Указанный файл или каталог не найден на удалённом хосте.';
  }
  return `Ошибка SFTP: ${msg}`;
}

function getOwnedSession(req: AuthRequest, res: Response): ActiveSftpSession | null {
  const s = req.session!;
  const id = cleanStr(req.params.id, 64);
  const sess = activeSessions.get(id);
  if (!sess) {
    res.status(404).json({ error: 'SFTP-сессия не найдена или истекла. Подключитесь заново.' });
    return null;
  }
  if (sess.ownerUid !== s.ownerUid || (!isAdminSession(s) && sess.operatorUsername !== s.username)) {
    res.status(403).json({ error: 'Недостаточно прав для доступа к этой SFTP-сессии.' });
    return null;
  }
  sess.lastUsedAt = Date.now();
  return sess;
}

export function createFileTransferRouter(): Router {
  const router = Router();

  // 1. Open SFTP session to authorized device (strictly DB IP + Matrix canFileTransfer)
  router.post('/sessions', requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const s = req.session!;
      const deviceDbId = Number(req.body?.deviceId);
      const sshUser = cleanStr(req.body?.username, 128);
      const sshPassword = typeof req.body?.password === 'string' ? req.body.password : '';
      const privateKey = typeof req.body?.privateKey === 'string' ? req.body.privateKey.trim() : '';
      const passphrase = typeof req.body?.passphrase === 'string' ? req.body.passphrase : undefined;
      const rawPort = Number(req.body?.port);
      const sshPort =
        Number.isInteger(rawPort) && rawPort >= 1 && rawPort <= 65535 ? rawPort : 22;

      if (!Number.isInteger(deviceDbId) || deviceDbId <= 0) {
        res.status(400).json({ error: 'Укажите целевой компьютер.' });
        return;
      }
      if (!sshUser || (!sshPassword && !privateKey)) {
        res.status(400).json({ error: 'Укажите логин и пароль (или приватный SSH-ключ).' });
        return;
      }

      await ensureAllDevicesGroup(s.ownerUid);

      const [allAccessGroups, allDeviceGroups, allPolicies, allDevices, allUsers] =
        await Promise.all([
          db.select().from(accessGroups).where(eq(accessGroups.ownerUid, s.ownerUid)),
          db.select().from(deviceGroups).where(eq(deviceGroups.ownerUid, s.ownerUid)),
          db.select().from(accessPolicies).where(eq(accessPolicies.ownerUid, s.ownerUid)),
          db.select().from(devices).where(eq(devices.ownerUid, s.ownerUid)),
          db.select().from(managedUsers).where(eq(managedUsers.ownerUid, s.ownerUid)),
        ]);

      const device = allDevices.find((d) => d.id === deviceDbId);
      if (!device) {
        res.status(404).json({ error: 'Целевой компьютер не найден.' });
        return;
      }

      let canClipboard = true;
      if (!isAdminSession(s)) {
        const userRecord =
          s.accountType === 'managed_user' && s.accountId
            ? allUsers.find((u) => u.id === s.accountId) ?? null
            : null;
        if (!userRecord) {
          res.status(403).json({ error: 'Профиль пользователя не найден.' });
          return;
        }
        const evalResult = evaluateEffectiveAccess({
          user: userRecord,
          device,
          accessGroups: allAccessGroups,
          deviceGroups: allDeviceGroups,
          policies: allPolicies,
        });
        if (!evalResult.allowed || !evalResult.policy || !evalResult.policy.canFileTransfer) {
          await db.insert(auditEvents).values({
            ownerUid: s.ownerUid,
            actorEmail: s.username,
            entityType: 'session',
            action: 'deny',
            summary: `Отказ SFTP ${s.username} → ${device.hostname}: передача файлов запрещена матрицей доступа.`,
          });
          res.status(403).json({
            error: 'Передача файлов запрещена для вашей группы доступа.',
          });
          return;
        }
        canClipboard = evalResult.policy.canClipboard;
      }

      if (!isHostAllowedForLan(device.ipAddress)) {
        res.status(403).json({ error: 'Недопустимый IP-адрес целевого устройства.' });
        return;
      }

      const client = new SshClient();
      const connectConfig: ConnectConfig = {
        host: device.ipAddress, // Strictly DB-sourced IP (zero SSRF)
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

      const { sftp, homeDir } = await new Promise<{ sftp: SFTPWrapper; homeDir: string }>(
        (resolve, reject) => {
          let settled = false;
          const fail = (err: Error) => {
            if (settled) return;
            settled = true;
            try {
              client.end();
            } catch {
              // ignore
            }
            reject(err);
          };

          client.once('error', fail);
          client.once('ready', () => {
            client.sftp((err, sftpInst) => {
              if (err) {
                fail(err);
                return;
              }
              sftpInst.realpath('.', (rpErr, resolvedPath) => {
                if (settled) return;
                settled = true;
                resolve({
                  sftp: sftpInst,
                  homeDir: rpErr || !resolvedPath ? '/' : resolvedPath,
                });
              });
            });
          });
          try {
            client.connect(connectConfig);
          } catch (err) {
            fail(err instanceof Error ? err : new Error(String(err)));
          }
        }
      );

      const sessionId = `sftp_${crypto.randomBytes(12).toString('hex')}`;
      const record: ActiveSftpSession = {
        id: sessionId,
        ownerUid: s.ownerUid,
        operatorUsername: s.username,
        deviceId: device.id,
        deviceCode: device.deviceId,
        hostname: device.hostname,
        ipAddress: device.ipAddress,
        sshPort,
        sshUser,
        client,
        sftp,
        canClipboard,
        bytesTransferred: 0,
        createdAt: Date.now(),
        lastUsedAt: Date.now(),
      };
      activeSessions.set(sessionId, record);

      client.on('close', () => {
        activeSessions.delete(sessionId);
      });

      await db.insert(auditEvents).values({
        ownerUid: s.ownerUid,
        actorEmail: s.username,
        entityType: 'session',
        action: 'create',
        summary: `Открыта SFTP-сессия ${s.username} → ${sshUser}@${device.hostname} (${device.ipAddress}:${sshPort})`,
      });

      res.status(201).json({
        sessionId,
        hostname: device.hostname,
        ipAddress: device.ipAddress,
        sshPort,
        sshUser,
        homeDir,
        canClipboard,
      });
    } catch (err) {
      const msg =
        err instanceof Error
          ? mapSftpError(err, 'хост', Number(req.body?.port) || 22)
          : 'Не удалось открыть SFTP-сессию.';
      res.status(502).json({ error: msg });
    }
  });

  // 2. List remote directory
  router.post('/sessions/:id/list', requireAuth, async (req: AuthRequest, res: Response) => {
    const sess = getOwnedSession(req, res);
    if (!sess) return;

    const targetDir = sanitizeRemoteDir(cleanStr(req.body?.path, 1024) || '.');
    sess.sftp.readdir(targetDir, (err, list) => {
      if (err) {
        res.status(400).json({ error: mapSftpError(err, sess.ipAddress, sess.sshPort) });
        return;
      }

      const entries = list
        .map((item) => {
          const isDir = (item.attrs.mode & 0o40000) !== 0;
          const fullPath =
            targetDir === '.'
              ? item.filename
              : path.posix.join(targetDir, item.filename);
          return {
            name: item.filename,
            path: fullPath,
            isDir,
            size: item.attrs.size || 0,
            modifiedAt: item.attrs.mtime ? new Date(item.attrs.mtime * 1000).toISOString() : '',
            permissions: formatPermissions(item.attrs.mode || 0),
          };
        })
        .sort((a, b) => {
          if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
          return a.name.localeCompare(b.name, 'ru');
        });

      res.json({ path: targetDir, entries });
    });
  });

  // 3. Create remote directory
  router.post('/sessions/:id/mkdir', requireAuth, async (req: AuthRequest, res: Response) => {
    const sess = getOwnedSession(req, res);
    if (!sess) return;

    const dir = sanitizeRemoteDir(cleanStr(req.body?.dir, 1024));
    const name = sanitizeFileName(cleanStr(req.body?.name, 200));
    if (!name) {
      res.status(400).json({ error: 'Укажите корректное имя каталога.' });
      return;
    }

    const fullPath = path.posix.join(dir, name);
    sess.sftp.mkdir(fullPath, async (err) => {
      if (err) {
        res.status(400).json({ error: mapSftpError(err, sess.ipAddress, sess.sshPort) });
        return;
      }
      await db.insert(auditEvents).values({
        ownerUid: sess.ownerUid,
        actorEmail: sess.operatorUsername,
        entityType: 'session',
        action: 'create',
        summary: `SFTP mkdir на ${sess.hostname}: ${fullPath}`,
      });
      res.status(201).json({ ok: true, path: fullPath });
    });
  });

  // 4. Delete remote file or empty directory
  router.post('/sessions/:id/delete', requireAuth, async (req: AuthRequest, res: Response) => {
    const sess = getOwnedSession(req, res);
    if (!sess) return;

    const targetPath = sanitizeRemoteDir(cleanStr(req.body?.path, 1024));
    const isDir = Boolean(req.body?.isDir);
    if (!targetPath || targetPath === '/' || targetPath === '.') {
      res.status(400).json({ error: 'Нельзя удалить корневой каталог.' });
      return;
    }

    const cb = async (err?: Error | null) => {
      if (err) {
        res.status(400).json({ error: mapSftpError(err, sess.ipAddress, sess.sshPort) });
        return;
      }
      await db.insert(auditEvents).values({
        ownerUid: sess.ownerUid,
        actorEmail: sess.operatorUsername,
        entityType: 'session',
        action: 'delete',
        summary: `SFTP удаление на ${sess.hostname}: ${targetPath}`,
      });
      res.json({ ok: true });
    };

    if (isDir) {
      sess.sftp.rmdir(targetPath, cb);
    } else {
      sess.sftp.unlink(targetPath, cb);
    }
  });

  // 5. Download remote file (streamed directly)
  router.get('/sessions/:id/download', requireAuth, async (req: AuthRequest, res: Response) => {
    const sess = getOwnedSession(req, res);
    if (!sess) return;

    const targetPath = sanitizeRemoteDir(cleanStr(req.query.path, 1024));
    if (!targetPath || targetPath === '/' || targetPath === '.') {
      res.status(400).json({ error: 'Укажите путь к файлу для скачивания.' });
      return;
    }

    sess.sftp.stat(targetPath, (statErr, stats) => {
      if (statErr) {
        res.status(404).json({ error: mapSftpError(statErr, sess.ipAddress, sess.sshPort) });
        return;
      }
      if ((stats.mode & 0o40000) !== 0) {
        res.status(400).json({ error: 'Скачивание целых каталогов не поддерживается — выберите файл.' });
        return;
      }

      const fileName = sanitizeFileName(targetPath) || 'download.bin';
      const encodedName = encodeURIComponent(fileName);
      res.setHeader('Content-Type', 'application/octet-stream');
      res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodedName}`);
      res.setHeader('X-Content-Type-Options', 'nosniff');
      if (typeof stats.size === 'number' && stats.size >= 0) {
        res.setHeader('Content-Length', String(stats.size));
      }

      const readStream = sess.sftp.createReadStream(targetPath);
      let transferred = 0;
      readStream.on('data', (chunk: Buffer) => {
        transferred += chunk.length;
        sess.bytesTransferred += chunk.length;
      });
      readStream.on('error', (err: Error) => {
        if (!res.headersSent) {
          res.status(500).json({ error: mapSftpError(err, sess.ipAddress, sess.sshPort) });
        } else {
          res.destroy(err);
        }
      });
      readStream.on('end', () => {
        void db.insert(auditEvents).values({
          ownerUid: sess.ownerUid,
          actorEmail: sess.operatorUsername,
          entityType: 'session',
          action: 'update',
          summary: `SFTP скачан файл с ${sess.hostname}: ${targetPath} (${Math.round(transferred / 1024)} КБ)`,
        });
      });
      readStream.pipe(res);
    });
  });

  // 6. Upload file (raw binary stream up to 50 MB)
  router.post('/sessions/:id/upload', requireAuth, async (req: AuthRequest, res: Response) => {
    const sess = getOwnedSession(req, res);
    if (!sess) return;

    const rawDir = req.headers['x-remote-dir'];
    const rawFileName = req.headers['x-file-name'];
    const targetDir = sanitizeRemoteDir(
      typeof rawDir === 'string' ? decodeURIComponent(rawDir) : '.'
    );
    const fileName = sanitizeFileName(
      typeof rawFileName === 'string' ? decodeURIComponent(rawFileName) : ''
    );
    if (!fileName) {
      res.status(400).json({ error: 'Не указано корректное имя файла.' });
      return;
    }

    const contentLength = Number(req.headers['content-length'] || 0);
    if (contentLength > MAX_UPLOAD_BYTES) {
      res.status(413).json({ error: 'Размер файла превышает лимит 50 МБ.' });
      return;
    }

    const remotePath = path.posix.join(targetDir, fileName);
    const writeStream = sess.sftp.createWriteStream(remotePath);
    let received = 0;
    let failed = false;

    const abort = (status: number, message: string) => {
      if (failed) return;
      failed = true;
      try {
        writeStream.destroy();
      } catch {
        // ignore
      }
      if (!res.headersSent) {
        res.status(status).json({ error: message });
      }
    };

    req.on('data', (chunk: Buffer) => {
      if (failed) return;
      received += chunk.length;
      if (received > MAX_UPLOAD_BYTES) {
        abort(413, 'Размер файла превышает лимит 50 МБ.');
        return;
      }
      sess.bytesTransferred += chunk.length;
    });

    req.on('error', (err) => abort(400, `Ошибка загрузки: ${err.message}`));
    writeStream.on('error', (err: Error) =>
      abort(400, mapSftpError(err, sess.ipAddress, sess.sshPort))
    );

    writeStream.on('close', () => {
      if (failed) return;
      void db.insert(auditEvents).values({
        ownerUid: sess.ownerUid,
        actorEmail: sess.operatorUsername,
        entityType: 'session',
        action: 'create',
        summary: `SFTP загружен файл на ${sess.hostname}: ${remotePath} (${Math.round(received / 1024)} КБ)`,
      });
      res.status(201).json({ ok: true, path: remotePath, size: received });
    });

    req.pipe(writeStream);
  });

  // 7. Close SFTP session
  router.delete('/sessions/:id', requireAuth, async (req: AuthRequest, res: Response) => {
    const sess = getOwnedSession(req, res);
    if (!sess) return;

    activeSessions.delete(sess.id);
    try {
      sess.client.end();
    } catch {
      // ignore
    }
    await db.insert(auditEvents).values({
      ownerUid: sess.ownerUid,
      actorEmail: sess.operatorUsername,
      entityType: 'session',
      action: 'update',
      summary: `SFTP-сессия ${sess.hostname} закрыта (передано ${Math.round(sess.bytesTransferred / 1024)} КБ)`,
    });
    res.json({ ok: true });
  });

  return router;
}
