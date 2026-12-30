import 'dotenv/config';
import dgram from 'dgram';
import express, { NextFunction, Request, Response } from 'express';
import fs from 'fs';
import http from 'http';
import net from 'net';
import path from 'path';
import tls from 'tls';
import { fileURLToPath } from 'url';
import { and, eq } from 'drizzle-orm';
import { db } from './src/db/index.ts';
import { auditEvents, deviceGroupMemberships, deviceGroups, devices } from './src/db/schema.ts';
import {
  getAvailableAgentUpdates,
  getAvailableViewerUpdates,
  resolveAgentUpdateForHeartbeat,
} from './src/lib/agent-updates.ts';
import { APP_VERSION, AGENT_VERSION } from './src/lib/version.ts';
import {
  AuthRequest,
  clearSessionCookie,
  extractCookieToken,
  requireAuth,
  setSessionCookie,
  verifyCookieCsrf,
} from './src/middleware/auth.ts';
import {
  authenticateWithPassword,
  bootstrapInitialAdmin,
  changeOwnPassword,
  getAuthStatus,
  revokeSession,
} from './src/db/auth-repository.ts';
import {
  addDevicesToGroup,
  bulkDeleteDevices,
  bulkMoveDevicesToGroup,
  bulkMoveUsersToAccessGroup,
  createAccessGroup,
  createDevice,
  createDeviceGroup,
  createManagedUser,
  deleteAccessGroup,
  deleteAccessPolicy,
  deleteDevice,
  deleteDeviceGroup,
  deleteManagedUser,
  ensureAuditAppendOnlyTrigger,
  ensureVncSchemaMigrated,
  evaluateUserDeviceAccessFromDb,
  getAuditEventsForExport,
  getAuditEventsPage,
  getWorkspaceData,
  mergeDevices,
  reconcileConnectionStatuses,
  removeDevicesFromGroup,
  runServerPocDiagnostics,
  updateAccessGroup,
  updateDevice,
  updateDeviceGroup,
  updateManagedUser,
  updatePocGate,
  updateWorkspaceSettings,
  upsertAccessPolicy,
  upsertDeviceFromAgent,
} from './src/db/repository.ts';
import { timingSafeStringEqual } from './src/lib/crypto.ts';
import { createVncBrokerRouter } from './src/routes/vnc-broker.ts';
import { createActivityRouter } from './src/routes/activity.ts';
import { attachVncWsProxy } from './src/lib/vnc-ws-proxy.ts';

function requireConsolePrivileged(
  req: AuthRequest,
  res: Response,
  next: NextFunction
) {
  const s = req.session;
  if (!s) {
    res.status(401).json({ error: 'Требуется авторизация.' });
    return;
  }
  const allowed =
    s.accountType === 'console_admin' ||
    s.accountType === 'env_admin' ||
    s.role === 'admin' ||
    s.role === 'manager';
  if (!allowed) {
    res.status(403).json({
      error: 'Недостаточно прав для доступа к консоли администратора.',
    });
    return;
  }
  next();
}

const appRootDir =
  typeof import.meta !== 'undefined' && typeof import.meta.url === 'string'
    ? path.dirname(fileURLToPath(import.meta.url))
    : process.cwd();

const app = express();
app.set('trust proxy', 1);
const PORT = Number(process.env.PORT) || 3000;

app.use(express.json({ limit: '1mb' }));
app.use(express.urlencoded({ extended: false, limit: '1mb' }));

// Simple sliding-window rate limiter for auth endpoints (10 failed attempts / 15 min per client)
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_MAX_ATTEMPTS = 10;
const failedLoginMap = new Map<string, number[]>();

function getClientKey(req: Request): string {
  const forwarded = req.headers['x-forwarded-for'];
  const ip =
    typeof forwarded === 'string'
      ? forwarded.split(',')[0].trim()
      : req.socket.remoteAddress || 'local';
  return ip;
}

function isRateLimited(key: string): boolean {
  const now = Date.now();
  const attempts = (failedLoginMap.get(key) ?? []).filter(
    (ts) => now - ts < LOGIN_WINDOW_MS
  );
  failedLoginMap.set(key, attempts);
  return attempts.length >= LOGIN_MAX_ATTEMPTS;
}

function recordFailedAttempt(key: string) {
  const now = Date.now();
  const attempts = (failedLoginMap.get(key) ?? []).filter(
    (ts) => now - ts < LOGIN_WINDOW_MS
  );
  attempts.push(now);
  failedLoginMap.set(key, attempts);
}

function clearFailedAttempts(key: string) {
  failedLoginMap.delete(key);
}

function parsePositiveInt(value: unknown): number | null {
  const num = Number(value);
  if (!Number.isInteger(num) || num <= 0) return null;
  return num;
}

function parseNullableInt(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  return parsePositiveInt(value);
}

function cleanStr(value: unknown, maxLen = 200): string {
  if (typeof value !== 'string') return '';
  return value.trim().slice(0, maxLen);
}

function isValidUsername(username: string): boolean {
  return /^[a-zA-Z0-9._-]{3,48}$/.test(username);
}

function sendRouteError(res: Response, error: unknown, fallback: string) {
  const message =
    error instanceof Error && error.message ? error.message : fallback;
  const status = message.startsWith('Нельзя ')
    ? 409
    : message.startsWith('Указан') ||
        message.startsWith('Текущий пароль') ||
        message.startsWith('Пароль') ||
        message.startsWith('Первичная') ||
        message.startsWith('Администратор задан')
      ? 400
      : 500;
  res.status(status).json({ error: message });
}

// --- Closed-Contour Authentication Routes ---

app.get('/api/auth/status', async (_req, res) => {
  try {
    const status = await getAuthStatus();
    res.json({ ...status, serverVersion: APP_VERSION });
  } catch (error) {
    sendRouteError(res, error, 'Не удалось проверить состояние авторизации');
  }
});

app.post('/api/auth/setup', async (req, res) => {
  try {
    const username = cleanStr(req.body?.username, 48);
    const password = typeof req.body?.password === 'string' ? req.body.password : '';
    const displayName = cleanStr(req.body?.displayName, 120);
    const email = cleanStr(req.body?.email, 160);

    if (!isValidUsername(username)) {
      res.status(400).json({
        error:
          'Логин должен содержать от 3 до 48 символов (латиница, цифры, ., _, -).',
      });
      return;
    }
    if (password.length < 8 || password.length > 128) {
      res
        .status(400)
        .json({ error: 'Пароль должен содержать от 8 до 128 символов.' });
      return;
    }

    const { token, session } = await bootstrapInitialAdmin({
      username,
      password,
      displayName,
      email,
    });

    setSessionCookie(req, res, token);
    res.status(201).json({
      token,
      serverVersion: APP_VERSION,
      user: {
        username: session.username,
        displayName: session.displayName,
        email: session.email,
        role: session.role,
        accountType: session.accountType,
      },
    });
  } catch (error) {
    const message =
      error instanceof Error ? error.message : 'Ошибка первичной настройки';
    const status =
      message.includes('уже выполнена') || message.includes('переменные окружения')
        ? 403
        : 400;
    res.status(status).json({ error: message });
  }
});

app.post('/api/auth/login', async (req, res) => {
  const clientKey = getClientKey(req);
  if (isRateLimited(clientKey)) {
    res.status(429).json({
      error: 'Слишком много неудачных попыток входа. Повторите через 15 минут.',
    });
    return;
  }

  try {
    const username = cleanStr(req.body?.username, 64);
    const password =
      typeof req.body?.password === 'string' ? req.body.password : '';

    if (!username || !password) {
      res.status(400).json({ error: 'Введите логин и пароль.' });
      return;
    }

    const result = await authenticateWithPassword(username, password, {
      allowRegularUsers: true,
    });
    if (!result) {
      recordFailedAttempt(clientKey);
      res.status(401).json({ error: 'Неверный логин или пароль.' });
      return;
    }

    clearFailedAttempts(clientKey);
    setSessionCookie(req, res, result.token);
    res.json({
      token: result.token,
      serverVersion: APP_VERSION,
      user: {
        username: result.session.username,
        displayName: result.session.displayName,
        email: result.session.email,
        role: result.session.role,
        accountType: result.session.accountType,
      },
    });
  } catch (error) {
    sendRouteError(res, error, 'Не удалось выполнить вход');
  }
});

app.get('/api/auth/me', requireAuth, (req: AuthRequest, res) => {
  const s = req.session!;
  res.json({
    username: s.username,
    displayName: s.displayName,
    email: s.email,
    role: s.role,
    accountType: s.accountType,
    serverVersion: APP_VERSION,
  });
});

app.post('/api/auth/logout', async (req: AuthRequest, res) => {
  try {
    const authHeader = req.headers.authorization;
    const bearerToken =
      authHeader && authHeader.startsWith('Bearer ')
        ? authHeader.slice('Bearer '.length).trim()
        : '';
    const cookieToken = extractCookieToken(req);

    if (!bearerToken && cookieToken && !verifyCookieCsrf(req)) {
      res.status(403).json({ error: 'Отклонён небезопасный межсайтовый запрос.' });
      return;
    }

    const tokenToRevoke = bearerToken || cookieToken;
    if (tokenToRevoke) {
      await revokeSession(tokenToRevoke);
    }
    clearSessionCookie(req, res);
    res.json({ ok: true });
  } catch (error) {
    sendRouteError(res, error, 'Ошибка завершения сессии');
  }
});

app.post('/api/auth/change-password', requireAuth, async (req: AuthRequest, res) => {
  try {
    const currentPassword =
      typeof req.body?.currentPassword === 'string'
        ? req.body.currentPassword
        : '';
    const newPassword =
      typeof req.body?.newPassword === 'string' ? req.body.newPassword : '';

    if (!currentPassword || newPassword.length < 8 || newPassword.length > 128) {
      res.status(400).json({
        error: 'Укажите текущий пароль и новый пароль (от 8 до 128 символов).',
      });
      return;
    }

    await changeOwnPassword(req.session!, currentPassword, newPassword);
    res.json({ ok: true });
  } catch (error) {
    sendRouteError(res, error, 'Не удалось изменить пароль');
  }
});

// --- Workspace Read ---
app.get('/api/workspace', requireAuth, requireConsolePrivileged, async (req: AuthRequest, res) => {
  try {
    const s = req.session!;
    const data = await getWorkspaceData(s.ownerUid);

    res.json({
      account: {
        username: s.username,
        displayName: s.displayName,
        email: s.email,
        role: s.role,
        accountType: s.accountType,
      },
      ...data,
      serverVersion: APP_VERSION,
      availableAgentUpdates: getAvailableAgentUpdates(getClientsDistDir()),
      availableViewerUpdates: getAvailableViewerUpdates(getClientsDistDir()),
    });
  } catch (error) {
    sendRouteError(res, error, 'Не удалось загрузить рабочее пространство');
  }
});

// --- Audit Log Pagination & Export ---
const AUDIT_ENTITY_LABELS: Record<string, string> = {
  user: 'Пользователи',
  access_group: 'Группы доступа',
  device_group: 'Группы компьютеров',
  device: 'Компьютеры',
  policy: 'Политики',
  session: 'Сессии и отказы',
  settings: 'Настройки',
};

const AUDIT_ACTION_LABELS: Record<string, string> = {
  create: 'Создание',
  update: 'Изменение',
  move: 'Перенос',
  delete: 'Удаление',
  toggle: 'Статус',
  deny: 'Отказ',
};

function auditCsvCell(value: unknown): string {
  const raw = String(value ?? '');
  const safe = /^[=+\-@\t\r]/.test(raw) ? `'${raw}` : raw;
  return `"${safe.replace(/"/g, '""')}"`;
}

app.get('/api/audit', requireAuth, requireConsolePrivileged, async (req: AuthRequest, res) => {
  try {
    const s = req.session!;
    const rawLimit = Number(req.query.limit);
    const rawOffset = Number(req.query.offset);
    const limit = Number.isFinite(rawLimit)
      ? Math.max(1, Math.min(200, Math.floor(rawLimit)))
      : 50;
    const offset = Number.isFinite(rawOffset)
      ? Math.max(0, Math.floor(rawOffset))
      : 0;
    const entityType =
      typeof req.query.entityType === 'string' ? req.query.entityType.trim() : 'all';
    const onlyDenies = req.query.onlyDenies === '1' || req.query.onlyDenies === 'true';
    const q = typeof req.query.q === 'string' ? req.query.q.trim().slice(0, 120) : '';

    const page = await getAuditEventsPage(s.ownerUid, {
      limit,
      offset,
      entityType,
      onlyDenies,
      q,
    });
    res.json(page);
  } catch (error) {
    sendRouteError(res, error, 'Не удалось загрузить журнал аудита');
  }
});

app.get('/api/audit/export', requireAuth, requireConsolePrivileged, async (req: AuthRequest, res) => {
  try {
    const s = req.session!;
    const entityType =
      typeof req.query.entityType === 'string' ? req.query.entityType.trim() : 'all';
    const onlyDenies = req.query.onlyDenies === '1' || req.query.onlyDenies === 'true';
    const q = typeof req.query.q === 'string' ? req.query.q.trim().slice(0, 120) : '';

    const rows = await getAuditEventsForExport(s.ownerUid, {
      entityType,
      onlyDenies,
      q,
    });

    const header = ['Дата и время', 'Объект', 'Действие', 'Событие', 'Инициатор'].map(
      auditCsvCell
    );
    const lines = [header.join(';')];
    for (const evt of rows) {
      let dt = '';
      try {
        dt = new Date(evt.createdAt).toLocaleString('ru-RU', {
          day: '2-digit',
          month: '2-digit',
          year: 'numeric',
          hour: '2-digit',
          minute: '2-digit',
          second: '2-digit',
        });
      } catch {
        dt = String(evt.createdAt);
      }
      lines.push(
        [
          dt,
          AUDIT_ENTITY_LABELS[evt.entityType] ?? evt.entityType,
          AUDIT_ACTION_LABELS[evt.action] ?? evt.action,
          evt.summary,
          evt.actorEmail,
        ]
          .map(auditCsvCell)
          .join(';')
      );
    }

    const filename = `deskport-audit-${new Date().toISOString().slice(0, 10)}.csv`;
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.send('\uFEFF' + lines.join('\r\n'));
  } catch (error) {
    sendRouteError(res, error, 'Не удалось выгрузить журнал аудита');
  }
});

// --- Workspace Settings ---
app.patch('/api/settings', requireAuth, requireConsolePrivileged, async (req: AuthRequest, res) => {
  try {
    const rawGroupId = req.body?.defaultDeviceGroupId;
    const defaultDeviceGroupId =
      rawGroupId === null || rawGroupId === undefined || rawGroupId === ''
        ? null
        : parsePositiveInt(rawGroupId);

    if (
      rawGroupId !== null &&
      rawGroupId !== undefined &&
      rawGroupId !== '' &&
      defaultDeviceGroupId === null
    ) {
      res.status(400).json({ error: 'Некорректный идентификатор группы по умолчанию.' });
      return;
    }

    const ignoreAgentGroupCode = Boolean(req.body?.ignoreAgentGroupCode);
    const autoUpdateAgents =
      typeof req.body?.autoUpdateAgents === 'boolean'
        ? req.body.autoUpdateAgents
        : undefined;
    const updated = await updateWorkspaceSettings(
      req.session!.ownerUid,
      req.session!.username,
      {
        defaultDeviceGroupId,
        ignoreAgentGroupCode,
        ...(autoUpdateAgents !== undefined ? { autoUpdateAgents } : {}),
      }
    );

    res.json(updated);
  } catch (error) {
    sendRouteError(res, error, 'Не удалось сохранить настройки');
  }
});

// --- Managed Users ---
app.post('/api/users', requireAuth, requireConsolePrivileged, async (req: AuthRequest, res) => {
  try {
    const username = cleanStr(req.body?.username, 64);
    const fullName = cleanStr(req.body?.fullName, 120);
    const email = cleanStr(req.body?.email, 160);
    const password =
      typeof req.body?.password === 'string' ? req.body.password : '';

    if (!username || !fullName || !email) {
      res.status(400).json({ error: 'Заполните логин, ФИО и email пользователя' });
      return;
    }
    if (password && (password.length < 8 || password.length > 128)) {
      res
        .status(400)
        .json({ error: 'Пароль пользователя должен быть от 8 до 128 символов.' });
      return;
    }

    const role = ['admin', 'manager', 'user'].includes(req.body?.role)
      ? req.body.role
      : 'user';
    const status = ['active', 'disabled', 'invited'].includes(req.body?.status)
      ? req.body.status
      : 'active';

    const created = await createManagedUser(
      req.session!.ownerUid,
      req.session!.username,
      {
        username,
        fullName,
        email,
        role,
        status,
        accessGroupId: parseNullableInt(req.body?.accessGroupId),
        mfaEnabled: Boolean(req.body?.mfaEnabled),
        note: cleanStr(req.body?.note, 300),
        password: password || undefined,
      }
    );

    res.status(201).json(created);
  } catch (error) {
    sendRouteError(res, error, 'Не удалось создать пользователя');
  }
});

app.patch('/api/users/:id', requireAuth, requireConsolePrivileged, async (req: AuthRequest, res) => {
  try {
    const id = parsePositiveInt(req.params.id);
    if (!id) {
      res.status(400).json({ error: 'Некорректный идентификатор пользователя' });
      return;
    }

    const payload: Record<string, unknown> = {};
    if (req.body?.username !== undefined) payload.username = cleanStr(req.body.username, 64);
    if (req.body?.fullName !== undefined) payload.fullName = cleanStr(req.body.fullName, 120);
    if (req.body?.email !== undefined) payload.email = cleanStr(req.body.email, 160);
    if (['admin', 'manager', 'user'].includes(req.body?.role)) payload.role = req.body.role;
    if (['active', 'disabled', 'invited'].includes(req.body?.status)) payload.status = req.body.status;
    if (req.body?.accessGroupId !== undefined) payload.accessGroupId = parseNullableInt(req.body.accessGroupId);
    if (req.body?.mfaEnabled !== undefined) payload.mfaEnabled = Boolean(req.body.mfaEnabled);
    if (req.body?.note !== undefined) payload.note = cleanStr(req.body.note, 300);

    if (req.body?.clearPassword === true) {
      payload.clearPassword = true;
    } else if (typeof req.body?.password === 'string' && req.body.password.length > 0) {
      if (req.body.password.length < 8 || req.body.password.length > 128) {
        res
          .status(400)
          .json({ error: 'Пароль пользователя должен быть от 8 до 128 символов.' });
        return;
      }
      payload.password = req.body.password;
    }

    const updated = await updateManagedUser(
      req.session!.ownerUid,
      req.session!.username,
      id,
      payload
    );
    if (!updated) {
      res.status(404).json({ error: 'Пользователь не найден' });
      return;
    }
    res.json(updated);
  } catch (error) {
    sendRouteError(res, error, 'Не удалось обновить пользователя');
  }
});

app.delete('/api/users/:id', requireAuth, requireConsolePrivileged, async (req: AuthRequest, res) => {
  try {
    const id = parsePositiveInt(req.params.id);
    if (!id) {
      res.status(400).json({ error: 'Некорректный идентификатор пользователя' });
      return;
    }
    const deleted = await deleteManagedUser(
      req.session!.ownerUid,
      req.session!.username,
      id
    );
    if (!deleted) {
      res.status(404).json({ error: 'Пользователь не найден' });
      return;
    }
    res.json({ deletedId: deleted.id });
  } catch (error) {
    sendRouteError(res, error, 'Не удалось удалить пользователя');
  }
});

app.post('/api/users/bulk-move', requireAuth, requireConsolePrivileged, async (req: AuthRequest, res) => {
  try {
    const rawIds = Array.isArray(req.body?.userIds) ? req.body.userIds : [];
    const userIds = rawIds
      .map((v: unknown) => parsePositiveInt(v))
      .filter((v: number | null): v is number => v !== null);
    if (userIds.length === 0) {
      res.status(400).json({ error: 'Выберите хотя бы одного пользователя' });
      return;
    }
    const updated = await bulkMoveUsersToAccessGroup(
      req.session!.ownerUid,
      req.session!.username,
      userIds,
      parseNullableInt(req.body?.accessGroupId)
    );
    res.json({ count: updated.length });
  } catch (error) {
    sendRouteError(res, error, 'Не удалось перенести пользователей');
  }
});

// --- Access Groups ---
app.post('/api/access-groups', requireAuth, requireConsolePrivileged, async (req: AuthRequest, res) => {
  try {
    const name = cleanStr(req.body?.name, 120);
    const code = cleanStr(req.body?.code, 40).toUpperCase();
    if (!name || !code) {
      res.status(400).json({ error: 'Укажите название и код группы доступа' });
      return;
    }
    const accessType = ['full', 'restricted', 'readonly'].includes(req.body?.accessType)
      ? req.body.accessType
      : 'restricted';

    const perms = req.body?.defaultPermissions ?? {};
    const created = await createAccessGroup(
      req.session!.ownerUid,
      req.session!.username,
      {
        name,
        code,
        description: cleanStr(req.body?.description, 400),
        accessType,
        allowCrossGroup: Boolean(req.body?.allowCrossGroup),
        defaultPermissions: {
          remoteControl: Boolean(perms.remoteControl ?? true),
          fileTransfer: Boolean(perms.fileTransfer ?? true),
          clipboard: Boolean(perms.clipboard ?? true),
          audio: Boolean(perms.audio ?? false),
          restartDevice: Boolean(perms.restartDevice ?? false),
          recordSession: Boolean(perms.recordSession ?? true),
          tunnelTcp: Boolean(perms.tunnelTcp ?? false),
        },
      }
    );
    res.status(201).json(created);
  } catch (error) {
    sendRouteError(res, error, 'Не удалось создать группу доступа');
  }
});

app.patch('/api/access-groups/:id', requireAuth, requireConsolePrivileged, async (req: AuthRequest, res) => {
  try {
    const id = parsePositiveInt(req.params.id);
    if (!id) {
      res.status(400).json({ error: 'Некорректный идентификатор группы доступа' });
      return;
    }

    const payload: Record<string, unknown> = {};
    if (req.body?.name !== undefined) payload.name = cleanStr(req.body.name, 120);
    if (req.body?.code !== undefined) payload.code = cleanStr(req.body.code, 40).toUpperCase();
    if (req.body?.description !== undefined) payload.description = cleanStr(req.body.description, 400);
    if (['full', 'restricted', 'readonly'].includes(req.body?.accessType)) {
      payload.accessType = req.body.accessType;
    }
    if (req.body?.allowCrossGroup !== undefined) {
      payload.allowCrossGroup = Boolean(req.body.allowCrossGroup);
    }
    if (req.body?.defaultPermissions && typeof req.body.defaultPermissions === 'object') {
      const p = req.body.defaultPermissions;
      payload.defaultPermissions = {
        remoteControl: Boolean(p.remoteControl),
        fileTransfer: Boolean(p.fileTransfer),
        clipboard: Boolean(p.clipboard),
        audio: Boolean(p.audio),
        restartDevice: Boolean(p.restartDevice),
        recordSession: Boolean(p.recordSession),
        tunnelTcp: Boolean(p.tunnelTcp),
      };
    }

    const updated = await updateAccessGroup(
      req.session!.ownerUid,
      req.session!.username,
      id,
      payload
    );
    if (!updated) {
      res.status(404).json({ error: 'Группа доступа не найдена' });
      return;
    }
    res.json(updated);
  } catch (error) {
    sendRouteError(res, error, 'Не удалось обновить группу доступа');
  }
});

app.delete('/api/access-groups/:id', requireAuth, requireConsolePrivileged, async (req: AuthRequest, res) => {
  try {
    const id = parsePositiveInt(req.params.id);
    if (!id) {
      res.status(400).json({ error: 'Некорректный идентификатор группы доступа' });
      return;
    }
    const deleted = await deleteAccessGroup(
      req.session!.ownerUid,
      req.session!.username,
      id
    );
    if (!deleted) {
      res.status(404).json({ error: 'Группа доступа не найдена' });
      return;
    }
    res.json({ deletedId: deleted.id });
  } catch (error) {
    sendRouteError(res, error, 'Не удалось удалить группу доступа');
  }
});

// --- Device Groups (Computer Groups) ---
app.post('/api/device-groups', requireAuth, requireConsolePrivileged, async (req: AuthRequest, res) => {
  try {
    const name = cleanStr(req.body?.name, 120);
    const code = cleanStr(req.body?.code, 40).toUpperCase();
    if (!name || !code) {
      res.status(400).json({ error: 'Укажите название и код группы компьютеров' });
      return;
    }
    const unattendedPassword =
      typeof req.body?.unattendedPassword === 'string'
        ? req.body.unattendedPassword.trim().slice(0, 128)
        : undefined;
    const parsedPort = Number(req.body?.vncPort);
    const vncPort =
      Number.isInteger(parsedPort) && parsedPort > 0 && parsedPort <= 65535
        ? parsedPort
        : 5950;
    const created = await createDeviceGroup(
      req.session!.ownerUid,
      req.session!.username,
      {
        name,
        code,
        description: cleanStr(req.body?.description, 400),
        networkZone: cleanStr(req.body?.networkZone, 60) || 'corp-lan',
        relayServer: cleanStr(req.body?.relayServer, 120) || `direct-lan:${vncPort}`,
        vncPort,
        silentMode: req.body?.silentMode !== false,
        require2fa: Boolean(req.body?.require2fa),
        autoUpdateAgents: Boolean(req.body?.autoUpdateAgents),
        ...(unattendedPassword ? { unattendedPassword } : {}),
      }
    );
    res.status(201).json(created);
  } catch (error) {
    sendRouteError(res, error, 'Не удалось создать группу компьютеров');
  }
});

app.patch('/api/device-groups/:id', requireAuth, requireConsolePrivileged, async (req: AuthRequest, res) => {
  try {
    const id = parsePositiveInt(req.params.id);
    if (!id) {
      res.status(400).json({ error: 'Некорректный идентификатор группы компьютеров' });
      return;
    }

    const payload: Record<string, unknown> = {};
    if (req.body?.name !== undefined) payload.name = cleanStr(req.body.name, 120);
    if (req.body?.code !== undefined) payload.code = cleanStr(req.body.code, 40).toUpperCase();
    if (req.body?.description !== undefined) payload.description = cleanStr(req.body.description, 400);
    if (req.body?.networkZone !== undefined) payload.networkZone = cleanStr(req.body.networkZone, 60);
    if (req.body?.relayServer !== undefined) payload.relayServer = cleanStr(req.body.relayServer, 120);
    if (req.body?.vncPort !== undefined) {
      const parsedPort = Number(req.body.vncPort);
      if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
        res.status(400).json({ error: 'Порт VNC-агента должен быть числом от 1 до 65535.' });
        return;
      }
      payload.vncPort = parsedPort;
      payload.relayServer = `direct-lan:${parsedPort}`;
    }
    if (req.body?.silentMode !== undefined) payload.silentMode = Boolean(req.body.silentMode);
    if (req.body?.require2fa !== undefined) payload.require2fa = Boolean(req.body.require2fa);
    if (req.body?.autoUpdateAgents !== undefined) payload.autoUpdateAgents = Boolean(req.body.autoUpdateAgents);
    if (typeof req.body?.unattendedPassword === 'string' && req.body.unattendedPassword.trim()) {
      payload.unattendedPassword = req.body.unattendedPassword.trim().slice(0, 128);
    }
    if (req.body?.clearUnattendedPassword === true) {
      payload.clearUnattendedPassword = true;
    }

    const updated = await updateDeviceGroup(
      req.session!.ownerUid,
      req.session!.username,
      id,
      payload
    );
    if (!updated) {
      res.status(404).json({ error: 'Группа компьютеров не найдена' });
      return;
    }
    res.json(updated);
  } catch (error) {
    sendRouteError(res, error, 'Не удалось обновить группу компьютеров');
  }
});

app.delete('/api/device-groups/:id', requireAuth, requireConsolePrivileged, async (req: AuthRequest, res) => {
  try {
    const id = parsePositiveInt(req.params.id);
    if (!id) {
      res.status(400).json({ error: 'Некорректный идентификатор группы компьютеров' });
      return;
    }
    const deleted = await deleteDeviceGroup(
      req.session!.ownerUid,
      req.session!.username,
      id
    );
    if (!deleted) {
      res.status(404).json({ error: 'Группа компьютеров не найдена' });
      return;
    }
    res.json({ deletedId: deleted.id });
  } catch (error) {
    sendRouteError(res, error, 'Не удалось удалить группу компьютеров');
  }
});

// --- Devices (Computers) ---
app.post('/api/devices', requireAuth, requireConsolePrivileged, async (req: AuthRequest, res) => {
  try {
    const deviceId = cleanStr(req.body?.deviceId, 32);
    const hostname = cleanStr(req.body?.hostname, 120);
    if (!deviceId || !hostname) {
      res.status(400).json({ error: 'Укажите ID устройства и имя компьютера' });
      return;
    }
    const status = ['online', 'offline', 'busy'].includes(req.body?.status)
      ? req.body.status
      : 'online';

    const unattendedPassword =
      typeof req.body?.unattendedPassword === 'string'
        ? req.body.unattendedPassword.trim().slice(0, 128)
        : undefined;
    const rawOverride = req.body?.vncPortOverride;
    const vncPortOverride =
      rawOverride === null || rawOverride === undefined || rawOverride === ''
        ? null
        : parsePositiveInt(rawOverride);
    if (vncPortOverride !== null && vncPortOverride > 65535) {
      res.status(400).json({ error: 'Порт VNC должен быть в диапазоне 1–65535.' });
      return;
    }
    const created = await createDevice(
      req.session!.ownerUid,
      req.session!.username,
      {
        deviceId,
        hostname,
        os: cleanStr(req.body?.os, 80) || 'Windows 11 Pro',
        ipAddress: cleanStr(req.body?.ipAddress, 64) || '192.168.10.10',
        status,
        deviceGroupId: parseNullableInt(req.body?.deviceGroupId),
        ...(Array.isArray(req.body?.deviceGroupIds)
          ? {
              deviceGroupIds: req.body.deviceGroupIds
                .map((v: unknown) => parsePositiveInt(v))
                .filter((v: number | null): v is number => v !== null),
            }
          : {}),
        assignedUserId: parseNullableInt(req.body?.assignedUserId),
        userFullName: cleanStr(req.body?.userFullName, 160),
        inventoryNumber: cleanStr(req.body?.inventoryNumber, 64),
        clientVersion: cleanStr(req.body?.clientVersion, 24) || AGENT_VERSION,
        tags: cleanStr(req.body?.tags, 200),
        vncPortOverride,
        agentCertFingerprint: cleanStr(req.body?.agentCertFingerprint, 128),
        requireApproval: Boolean(req.body?.requireApproval),
        ...(unattendedPassword ? { unattendedPassword } : {}),
      }
    );
    res.status(201).json(created);
  } catch (error) {
    sendRouteError(res, error, 'Не удалось добавить компьютер');
  }
});

app.patch('/api/devices/:id', requireAuth, requireConsolePrivileged, async (req: AuthRequest, res) => {
  try {
    const id = parsePositiveInt(req.params.id);
    if (!id) {
      res.status(400).json({ error: 'Некорректный идентификатор компьютера' });
      return;
    }

    const payload: Record<string, unknown> = {};
    if (req.body?.deviceId !== undefined) payload.deviceId = cleanStr(req.body.deviceId, 32);
    if (req.body?.hostname !== undefined) payload.hostname = cleanStr(req.body.hostname, 120);
    if (req.body?.os !== undefined) payload.os = cleanStr(req.body.os, 80);
    if (req.body?.ipAddress !== undefined) payload.ipAddress = cleanStr(req.body.ipAddress, 64);
    if (['online', 'offline', 'busy'].includes(req.body?.status)) payload.status = req.body.status;
    if (req.body?.deviceGroupId !== undefined) payload.deviceGroupId = parseNullableInt(req.body.deviceGroupId);
    if (Array.isArray(req.body?.deviceGroupIds)) {
      payload.deviceGroupIds = req.body.deviceGroupIds
        .map((v: unknown) => parsePositiveInt(v))
        .filter((v: number | null): v is number => v !== null);
    }
    if (req.body?.assignedUserId !== undefined) payload.assignedUserId = parseNullableInt(req.body.assignedUserId);
    if (req.body?.userFullName !== undefined) payload.userFullName = cleanStr(req.body.userFullName, 160);
    if (req.body?.inventoryNumber !== undefined) payload.inventoryNumber = cleanStr(req.body.inventoryNumber, 64);
    if (req.body?.clientVersion !== undefined) payload.clientVersion = cleanStr(req.body.clientVersion, 24);
    if (req.body?.tags !== undefined) payload.tags = cleanStr(req.body.tags, 200);
    if (req.body?.vncPortOverride !== undefined) {
      const ov =
        req.body.vncPortOverride === null || req.body.vncPortOverride === ''
          ? null
          : parsePositiveInt(req.body.vncPortOverride);
      if (ov !== null && ov > 65535) {
        res.status(400).json({ error: 'Порт VNC должен быть в диапазоне 1–65535.' });
        return;
      }
      payload.vncPortOverride = ov;
    }
    if (req.body?.agentCertFingerprint !== undefined) {
      payload.agentCertFingerprint = cleanStr(req.body.agentCertFingerprint, 128);
    }
    if (typeof req.body?.requireApproval === 'boolean') {
      payload.requireApproval = req.body.requireApproval;
    }
    if (typeof req.body?.unattendedPassword === 'string' && req.body.unattendedPassword.trim()) {
      payload.unattendedPassword = req.body.unattendedPassword.trim().slice(0, 128);
    }
    if (req.body?.clearUnattendedPassword === true) {
      payload.clearUnattendedPassword = true;
    }

    const updated = await updateDevice(
      req.session!.ownerUid,
      req.session!.username,
      id,
      payload
    );
    if (!updated) {
      res.status(404).json({ error: 'Компьютер не найден' });
      return;
    }
    res.json(updated);
  } catch (error) {
    sendRouteError(res, error, 'Не удалось обновить компьютер');
  }
});

app.delete('/api/devices/:id', requireAuth, requireConsolePrivileged, async (req: AuthRequest, res) => {
  try {
    const id = parsePositiveInt(req.params.id);
    if (!id) {
      res.status(400).json({ error: 'Некорректный идентификатор компьютера' });
      return;
    }
    const deleted = await deleteDevice(
      req.session!.ownerUid,
      req.session!.username,
      id
    );
    if (!deleted) {
      res.status(404).json({ error: 'Компьютер не найден' });
      return;
    }
    res.json({ deletedId: deleted.id });
  } catch (error) {
    sendRouteError(res, error, 'Не удалось удалить компьютер');
  }
});

app.post('/api/devices/bulk-move', requireAuth, requireConsolePrivileged, async (req: AuthRequest, res) => {
  try {
    const rawIds = Array.isArray(req.body?.deviceIds) ? req.body.deviceIds : [];
    const deviceIds = rawIds
      .map((v: unknown) => parsePositiveInt(v))
      .filter((v: number | null): v is number => v !== null);
    if (deviceIds.length === 0) {
      res.status(400).json({ error: 'Выберите хотя бы один компьютер' });
      return;
    }
    const updated = await bulkMoveDevicesToGroup(
      req.session!.ownerUid,
      req.session!.username,
      deviceIds,
      parseNullableInt(req.body?.deviceGroupId)
    );
    res.json({ count: updated.length });
  } catch (error) {
    sendRouteError(res, error, 'Не удалось перенести компьютеры');
  }
});

app.post('/api/devices/bulk-delete', requireAuth, requireConsolePrivileged, async (req: AuthRequest, res) => {
  try {
    const rawIds: unknown[] = Array.isArray(req.body?.deviceIds) ? req.body.deviceIds : [];
    const parsedIds = rawIds
      .map((v) => parsePositiveInt(v))
      .filter((v): v is number => v !== null);
    const deviceIds = Array.from(new Set<number>(parsedIds));
    if (deviceIds.length === 0) {
      res.status(400).json({ error: 'Выберите хотя бы один компьютер для удаления' });
      return;
    }
    if (deviceIds.length > 500) {
      res.status(400).json({ error: 'За один раз можно удалить не более 500 компьютеров' });
      return;
    }
    const result = await bulkDeleteDevices(
      req.session!.ownerUid,
      req.session!.username,
      deviceIds
    );
    res.json(result);
  } catch (error) {
    sendRouteError(res, error, 'Не удалось удалить выбранные компьютеры');
  }
});

app.post('/api/devices/merge', requireAuth, requireConsolePrivileged, async (req: AuthRequest, res) => {
  try {
    const sourceId = parsePositiveInt(req.body?.sourceId);
    const targetId = parsePositiveInt(req.body?.targetId);
    if (!sourceId || !targetId) {
      res.status(400).json({ error: 'Укажите исходную и целевую записи компьютеров' });
      return;
    }
    if (sourceId === targetId) {
      res.status(400).json({ error: 'Нельзя объединить компьютер сам с собой' });
      return;
    }
    const result = await mergeDevices(
      req.session!.ownerUid,
      req.session!.username,
      sourceId,
      targetId
    );
    if (result.status === 'not_found') {
      res.status(404).json({ error: result.error });
      return;
    }
    if (result.status === 'bad_request') {
      res.status(400).json({ error: result.error });
      return;
    }
    res.json({
      mergedDevice: result.mergedDevice,
      deletedSourceId: result.deletedSourceId,
      transferredGroups: result.transferredGroups,
      transferredFavorites: result.transferredFavorites,
      transferredSessions: result.transferredSessions,
    });
  } catch (error) {
    sendRouteError(res, error, 'Не удалось объединить записи компьютеров');
  }
});

app.post('/api/devices/bulk-add-group', requireAuth, requireConsolePrivileged, async (req: AuthRequest, res) => {
  try {
    const rawIds = Array.isArray(req.body?.deviceIds) ? req.body.deviceIds : [];
    const deviceIds = rawIds
      .map((v: unknown) => parsePositiveInt(v))
      .filter((v: number | null): v is number => v !== null);
    const deviceGroupId = parsePositiveInt(req.body?.deviceGroupId);
    if (deviceIds.length === 0) {
      res.status(400).json({ error: 'Выберите хотя бы один компьютер' });
      return;
    }
    if (!deviceGroupId) {
      res.status(400).json({ error: 'Выберите целевую группу компьютеров' });
      return;
    }
    const updated = await addDevicesToGroup(
      req.session!.ownerUid,
      req.session!.username,
      deviceIds,
      deviceGroupId
    );
    res.json({ count: updated.length });
  } catch (error) {
    sendRouteError(res, error, 'Не удалось добавить компьютеры в группу');
  }
});

app.post('/api/devices/bulk-remove-group', requireAuth, requireConsolePrivileged, async (req: AuthRequest, res) => {
  try {
    const rawIds = Array.isArray(req.body?.deviceIds) ? req.body.deviceIds : [];
    const deviceIds = rawIds
      .map((v: unknown) => parsePositiveInt(v))
      .filter((v: number | null): v is number => v !== null);
    const deviceGroupId = parsePositiveInt(req.body?.deviceGroupId);
    if (deviceIds.length === 0) {
      res.status(400).json({ error: 'Выберите хотя бы один компьютер' });
      return;
    }
    if (!deviceGroupId) {
      res.status(400).json({ error: 'Укажите группу компьютеров для исключения' });
      return;
    }
    const updated = await removeDevicesFromGroup(
      req.session!.ownerUid,
      req.session!.username,
      deviceIds,
      deviceGroupId
    );
    res.json({ count: updated.length });
  } catch (error) {
    sendRouteError(res, error, 'Не удалось убрать компьютеры из группы');
  }
});

const MAC_REGEX = /^([0-9A-Fa-f]{2}[:-]){5}([0-9A-Fa-f]{2})$/;

function extractMacFromTags(tags: string): string {
  const m = tags.match(/(?:^|[,;\s])(?:mac[=:\s]*)?((?:[0-9A-Fa-f]{2}[:-]){5}[0-9A-Fa-f]{2})(?:$|[,;\s])/i);
  return m ? m[1].toUpperCase().replace(/-/g, ':') : '';
}

function normalizeCertFp(fp: string): string {
  return fp
    .trim()
    .replace(/^sha-?256:\s*/i, '')
    .replace(/[^a-fA-F0-9]/g, '')
    .toLowerCase();
}

function isLinkLocalOrMetadataIp(ip: string): boolean {
  const t = ip.trim();
  return !t || t === '169.254.169.254' || t.startsWith('169.254.');
}

app.post('/api/devices/:id/wol', requireAuth, requireConsolePrivileged, async (req: AuthRequest, res) => {
  try {
    const id = parsePositiveInt(req.params.id);
    if (!id) {
      res.status(400).json({ error: 'Некорректный идентификатор компьютера.' });
      return;
    }
    const s = req.session!;
    const rows = await db
      .select()
      .from(devices)
      .where(and(eq(devices.id, id), eq(devices.ownerUid, s.ownerUid)))
      .limit(1);
    const device = rows[0];
    if (!device) {
      res.status(404).json({ error: 'Компьютер не найден.' });
      return;
    }

    const rawMac = cleanStr(req.body?.macAddress, 32).replace(/-/g, ':').toUpperCase();
    const mac = rawMac || extractMacFromTags(device.tags || '');
    if (!mac || !MAC_REGEX.test(mac)) {
      res.status(400).json({
        error: 'Укажите MAC-адрес в формате AA:BB:CC:DD:EE:FF.',
        needsMac: true,
      });
      return;
    }

    const macBytes = Buffer.from(mac.split(':').map((h) => parseInt(h, 16)));
    const packet = Buffer.alloc(6 + 16 * 6, 0xff);
    for (let i = 0; i < 16; i += 1) {
      macBytes.copy(packet, 6 + i * 6);
    }

    const targets = new Set<string>(['255.255.255.255']);
    const ipParts = device.ipAddress.trim().split('.');
    if (ipParts.length === 4 && ipParts.every((p) => /^\d{1,3}$/.test(p) && Number(p) <= 255)) {
      targets.add(`${ipParts[0]}.${ipParts[1]}.${ipParts[2]}.255`);
    }

    await new Promise<void>((resolve, reject) => {
      const sock = dgram.createSocket('udp4');
      sock.once('error', (err) => {
        try { sock.close(); } catch { /* ignore */ }
        reject(err);
      });
      sock.bind(() => {
        try {
          sock.setBroadcast(true);
          const list = Array.from(targets);
          let left = list.length;
          for (const addr of list) {
            sock.send(packet, 0, packet.length, 9, addr, (err) => {
              left -= 1;
              if (err && left === 0) {
                try { sock.close(); } catch { /* ignore */ }
                reject(err);
                return;
              }
              if (left === 0) {
                try { sock.close(); } catch { /* ignore */ }
                resolve();
              }
            });
          }
        } catch (err) {
          try { sock.close(); } catch { /* ignore */ }
          reject(err);
        }
      });
    });

    if (req.body?.saveMac === true && !extractMacFromTags(device.tags || '')) {
      const nextTags = [device.tags?.trim(), `mac=${mac}`].filter(Boolean).join(', ').slice(0, 200);
      await db
        .update(devices)
        .set({ tags: nextTags })
        .where(and(eq(devices.id, device.id), eq(devices.ownerUid, s.ownerUid)));
    }

    await db.insert(auditEvents).values({
      ownerUid: s.ownerUid,
      actorEmail: s.username,
      entityType: 'device',
      action: 'update',
      summary: `Wake-on-LAN пакет отправлен на ${device.hostname} (${mac} → ${Array.from(targets).join(', ')}:9)`,
    });

    res.json({ ok: true, mac, targets: Array.from(targets), port: 9 });
  } catch (error) {
    sendRouteError(res, error, 'Не удалось отправить пакет Wake-on-LAN');
  }
});

app.post('/api/devices/:id/diagnose', requireAuth, requireConsolePrivileged, async (req: AuthRequest, res) => {
  try {
    const id = parsePositiveInt(req.params.id);
    if (!id) {
      res.status(400).json({ error: 'Некорректный идентификатор компьютера.' });
      return;
    }
    const s = req.session!;
    const rows = await db
      .select()
      .from(devices)
      .where(and(eq(devices.id, id), eq(devices.ownerUid, s.ownerUid)))
      .limit(1);
    const device = rows[0];
    if (!device) {
      res.status(404).json({ error: 'Компьютер не найден.' });
      return;
    }

    if (isLinkLocalOrMetadataIp(device.ipAddress)) {
      res.status(400).json({ error: 'Недопустимый IP-адрес для проверки связи.' });
      return;
    }

    let groupPort = 5950;
    let portGroupId = device.deviceGroupId;
    if (!portGroupId) {
      const mRows = await db
        .select({ deviceGroupId: deviceGroupMemberships.deviceGroupId })
        .from(deviceGroupMemberships)
        .where(
          and(
            eq(deviceGroupMemberships.ownerUid, s.ownerUid),
            eq(deviceGroupMemberships.deviceId, device.id)
          )
        )
        .limit(1);
      portGroupId = mRows[0]?.deviceGroupId ?? null;
    }
    if (portGroupId) {
      const grp = await db
        .select({ vncPort: deviceGroups.vncPort })
        .from(deviceGroups)
        .where(eq(deviceGroups.id, portGroupId))
        .limit(1);
      if (grp[0]?.vncPort) groupPort = grp[0].vncPort;
    }
    const port = device.vncPortOverride ?? groupPort;
    const host = device.ipAddress.trim();

    const tcpStart = Date.now();
    const tcpRes = await new Promise<{ ok: boolean; latencyMs: number; error: string }>((resolve) => {
      const sock = net.createConnection({ host, port });
      let done = false;
      const finish = (ok: boolean, error: string) => {
        if (done) return;
        done = true;
        try { sock.destroy(); } catch { /* ignore */ }
        resolve({ ok, latencyMs: Date.now() - tcpStart, error });
      };
      sock.setTimeout(3500);
      sock.once('connect', () => finish(true, ''));
      sock.once('timeout', () => finish(false, 'Таймаут подключения TCP (3.5 с)'));
      sock.once('error', (err) => {
        const code = (err as NodeJS.ErrnoException).code;
        finish(
          false,
          code === 'ECONNREFUSED'
            ? 'Порт закрыт (агент не запущен)'
            : code === 'EHOSTUNREACH'
              ? 'Хост недоступен в сети'
              : err.message
        );
      });
    });

    const useTls = (process.env.VNC_AGENT_TLS ?? 'true').trim().toLowerCase() !== 'false';
    let tlsOk = false;
    let tlsProtocol = '';
    let certFingerprint = '';
    let certStatus: 'matched' | 'mismatch' | 'unpinned' | 'skipped' = 'skipped';
    let tlsError = '';

    if (tcpRes.ok && useTls) {
      const tlsProbe = await new Promise<{
        ok: boolean;
        protocol: string;
        fingerprint: string;
        error: string;
      }>((resolve) => {
        const tlsSock = tls.connect({ host, port, rejectUnauthorized: false });
        let done = false;
        const finish = (ok: boolean, protocol: string, fingerprint: string, error: string) => {
          if (done) return;
          done = true;
          try { tlsSock.destroy(); } catch { /* ignore */ }
          resolve({ ok, protocol, fingerprint, error });
        };
        tlsSock.setTimeout(3500);
        tlsSock.once('secureConnect', () => {
          const cert = tlsSock.getPeerCertificate();
          finish(
            true,
            tlsSock.getProtocol() || 'TLS',
            normalizeCertFp(cert?.fingerprint256 || ''),
            ''
          );
        });
        tlsSock.once('timeout', () => finish(false, '', '', 'Таймаут TLS handshake'));
        tlsSock.once('error', (err) => finish(false, '', '', err.message));
      });

      tlsOk = tlsProbe.ok;
      tlsProtocol = tlsProbe.protocol;
      certFingerprint = tlsProbe.fingerprint;
      tlsError = tlsProbe.error;

      if (tlsOk) {
        const pinned = normalizeCertFp(device.agentCertFingerprint || '');
        if (!pinned) certStatus = 'unpinned';
        else if (certFingerprint && timingSafeStringEqual(certFingerprint, pinned)) {
          certStatus = 'matched';
        } else {
          certStatus = 'mismatch';
        }
      }
    }

    res.json({
      hostname: device.hostname,
      ipAddress: host,
      port,
      reachable: tcpRes.ok,
      tcpLatencyMs: tcpRes.latencyMs,
      tlsEnabled: useTls,
      tlsOk,
      tlsProtocol,
      certFingerprint,
      certStatus,
      clientVersion: device.clientVersion || '',
      error: tcpRes.error || tlsError || '',
      checkedAt: new Date().toISOString(),
    });
  } catch (error) {
    sendRouteError(res, error, 'Не удалось выполнить диагностику подключения');
  }
});

// --- Access Policies ---
app.put('/api/policies', requireAuth, requireConsolePrivileged, async (req: AuthRequest, res) => {
  try {
    const accessGroupId = parsePositiveInt(req.body?.accessGroupId);
    const deviceGroupId = parsePositiveInt(req.body?.deviceGroupId);
    if (!accessGroupId || !deviceGroupId) {
      res.status(400).json({ error: 'Укажите группу доступа и группу компьютеров' });
      return;
    }
    const permissionLevel = ['full', 'rw', 'ro'].includes(req.body?.permissionLevel)
      ? req.body.permissionLevel
      : 'rw';

    const saved = await upsertAccessPolicy(
      req.session!.ownerUid,
      req.session!.username,
      {
        accessGroupId,
        deviceGroupId,
        permissionLevel,
        canControl: Boolean(req.body?.canControl),
        canFileTransfer: Boolean(req.body?.canFileTransfer),
        canClipboard: Boolean(req.body?.canClipboard),
        canAudio: Boolean(req.body?.canAudio),
        canRestart: Boolean(req.body?.canRestart),
        requireApproval: Boolean(req.body?.requireApproval),
      }
    );
    res.json(saved);
  } catch (error) {
    sendRouteError(res, error, 'Не удалось сохранить правило доступа');
  }
});

app.delete('/api/policies/:id', requireAuth, requireConsolePrivileged, async (req: AuthRequest, res) => {
  try {
    const id = parsePositiveInt(req.params.id);
    if (!id) {
      res.status(400).json({ error: 'Некорректный идентификатор политики' });
      return;
    }
    const deleted = await deleteAccessPolicy(
      req.session!.ownerUid,
      req.session!.username,
      id
    );
    if (!deleted) {
      res.status(404).json({ error: 'Правило доступа не найдено' });
      return;
    }
    res.json({ deletedId: deleted.id });
  } catch (error) {
    sendRouteError(res, error, 'Не удалось удалить правило доступа');
  }
});

// --- Authoritative Access & Strategy Evaluation (Console Test) ---
app.post('/api/access/evaluate', requireAuth, requireConsolePrivileged, async (req: AuthRequest, res) => {
  try {
    const userId = parseNullableInt(req.body?.userId);
    const deviceId = parseNullableInt(req.body?.deviceId);
    const username = cleanStr(req.body?.username, 120) || undefined;
    const peerId = cleanStr(req.body?.peerId, 32) || undefined;
    const recordAudit = Boolean(req.body?.recordAudit);

    if (userId === null && !username) {
      res.status(400).json({ error: 'Укажите пользователя для проверки доступа.' });
      return;
    }
    if (deviceId === null && !peerId) {
      res.status(400).json({ error: 'Укажите целевой компьютер для проверки доступа.' });
      return;
    }

    const evaluation = await evaluateUserDeviceAccessFromDb(
      req.session!.ownerUid,
      {
        userId,
        username,
        deviceId,
        peerId,
        recordAudit,
        actorLabel: req.session!.username,
      }
    );

    res.json(evaluation);
  } catch (error) {
    sendRouteError(res, error, 'Не удалось выполнить проверку доступа');
  }
});

// --- PoC v3.0 Readiness Gates (Phase 1 -> Phase 2) ---
app.patch('/api/poc-gates/:code', requireAuth, requireConsolePrivileged, async (req: AuthRequest, res) => {
  try {
    const code = cleanStr(req.params.code, 16).toUpperCase();
    if (!/^POC-[1-7]$/.test(code)) {
      res.status(400).json({ error: 'Некорректный код PoC-ворот (ожидается POC-1..POC-7).' });
      return;
    }

    const status = ['pending', 'passed', 'failed', 'blocked'].includes(
      req.body?.status
    )
      ? req.body.status
      : null;

    if (!status) {
      res.status(400).json({ error: 'Некорректный статус PoC-ворот.' });
      return;
    }

    const notes = cleanStr(req.body?.notes, 600);
    const updated = await updatePocGate(
      req.session!.ownerUid,
      req.session!.username,
      code,
      { status, notes }
    );

    if (!updated) {
      res.status(404).json({ error: 'Запись PoC-ворот не найдена.' });
      return;
    }

    res.json(updated);
  } catch (error) {
    sendRouteError(res, error, 'Не удалось обновить статус PoC-ворот');
  }
});

app.post('/api/poc-gates/diagnose', requireAuth, requireConsolePrivileged, async (req: AuthRequest, res) => {
  try {
    const result = await runServerPocDiagnostics(
      req.session!.ownerUid,
      req.session!.username
    );
    res.json(result);
  } catch (error) {
    sendRouteError(res, error, 'Не удалось выполнить автопроверку PoC v3.0');
  }
});

// --- Deskport Client Agent Registration & Heartbeat ---
app.get('/api/client/ping', (_req: Request, res: Response) => {
  res.json({
    ok: true,
    service: 'deskport',
    serverVersion: APP_VERSION,
    serverTime: new Date().toISOString(),
  });
});

app.post('/api/client/heartbeat', async (req: Request, res: Response) => {
  try {

    const deviceId = cleanStr(req.body?.deviceId, 32);
    const hostname = cleanStr(req.body?.hostname, 120);
    if (!deviceId || !hostname) {
      res.status(400).json({ error: 'Требуются поля deviceId и hostname.' });
      return;
    }

    const parsedVncPort = parsePositiveInt(req.body?.vncPort);
    const clientVersion = cleanStr(req.body?.clientVersion, 24) || AGENT_VERSION;
    const osLabel = cleanStr(req.body?.os, 80) || 'Linux';
    const result = await upsertDeviceFromAgent({
      deviceId,
      hostname,
      os: osLabel,
      ipAddress: cleanStr(req.body?.ipAddress, 64) || getClientKey(req),
      clientVersion,
      groupCode: cleanStr(req.body?.groupCode, 40) || undefined,
      tags: cleanStr(req.body?.tags, 200) || undefined,
      vncPort: parsedVncPort && parsedVncPort <= 65535 ? parsedVncPort : null,
      certFingerprint: cleanStr(req.body?.certFingerprint, 128) || undefined,
      hardwareUuid: cleanStr(req.body?.hardwareUuid, 64) || undefined,
      macAddresses: cleanStr(req.body?.macAddresses, 256) || undefined,
      updateStatus: cleanStr(req.body?.updateStatus, 32) || undefined,
      updateError: cleanStr(req.body?.updateError, 400) || undefined,
      activeSessions:
        typeof req.body?.activeSessions === 'number' &&
        Number.isInteger(req.body.activeSessions) &&
        req.body.activeSessions >= 0
          ? req.body.activeSessions
          : null,
    });

    const updateOffer = result.autoUpdateEligible
      ? resolveAgentUpdateForHeartbeat(getClientsDistDir(), {
          currentVersion: clientVersion,
          os: osLabel,
          platform: cleanStr(req.body?.platform, 32) || undefined,
          arch: cleanStr(req.body?.arch, 16) || undefined,
        })
      : null;

    res.json({
      ok: true,
      action: result.action,
      deviceId: result.device.deviceId,
      deviceGroupId: result.device.deviceGroupId,
      groupCode: result.assignedGroupCode,
      status: result.device.status,
      serverTime: new Date().toISOString(),
      ...(updateOffer ? { update: updateOffer } : {}),
    });
  } catch (error) {
    sendRouteError(res, error, 'Ошибка обработки heartbeat агента');
  }
});

// --- Public Agent & Viewer Downloads (from DESKPORT_CLIENTS_DIR or ./dist-clients) ---
const ALLOWED_DOWNLOAD_PLATFORMS = ['windows', 'ubuntu', 'opensuse'] as const;
type DownloadPlatform = (typeof ALLOWED_DOWNLOAD_PLATFORMS)[number];
const ALLOWED_DOWNLOAD_PLATFORM_SET = new Set<string>(ALLOWED_DOWNLOAD_PLATFORMS);
const SAFE_DOWNLOAD_FILENAME_RE = /^[a-zA-Z0-9._-]+$/;
const PLATFORM_PACKAGE_RE: Record<DownloadPlatform, RegExp> = {
  windows: /-setup\.exe$/i,
  ubuntu: /\.deb$/i,
  opensuse: /\.rpm$/i,
};

function getClientsDistDir(): string {
  return process.env.DESKPORT_CLIENTS_DIR
    ? path.resolve(process.env.DESKPORT_CLIENTS_DIR)
    : path.resolve(appRootDir, 'dist-clients');
}

function resolveSafeDownloadPath(
  baseDir: string,
  platform: string | null,
  filename: string
): string | null {
  if (
    !filename ||
    filename.length > 160 ||
    filename.startsWith('.') ||
    filename.includes('..') ||
    !SAFE_DOWNLOAD_FILENAME_RE.test(filename)
  ) {
    return null;
  }
  if (platform !== null) {
    if (!ALLOWED_DOWNLOAD_PLATFORM_SET.has(platform)) {
      return null;
    }
    if (!PLATFORM_PACKAGE_RE[platform as DownloadPlatform].test(filename)) {
      return null;
    }
  } else if (filename !== 'SHA256SUMS.txt') {
    return null;
  }
  try {
    const realBase = fs.realpathSync(baseDir);
    const candidate =
      platform !== null
        ? path.join(realBase, platform, filename)
        : path.join(realBase, filename);
    const realCandidate = fs.realpathSync(candidate);
    if (!realCandidate.startsWith(realBase + path.sep)) {
      return null;
    }
    const stat = fs.statSync(realCandidate);
    if (!stat.isFile()) return null;
    return realCandidate;
  } catch {
    return null;
  }
}

function classifyDownloadArtifact(platform: DownloadPlatform, filename: string) {
  const lower = filename.toLowerCase();
  const kind: 'agent' | 'viewer' = lower.includes('viewer') ? 'viewer' : 'agent';
  let arch: 'x64' | 'x32' | 'other' = 'other';
  if (/(x64|amd64|x86_64)/.test(lower)) arch = 'x64';
  else if (/(x32|i386|i586|i686)/.test(lower)) arch = 'x32';

  let format = 'bin';
  if (lower.endsWith('-setup.exe')) format = 'setup.exe';
  else if (lower.endsWith('.deb')) format = 'deb';
  else if (lower.endsWith('.rpm')) format = 'rpm';

  const recommended =
    (platform === 'windows' && format === 'setup.exe') ||
    (platform === 'ubuntu' && format === 'deb') ||
    (platform === 'opensuse' && format === 'rpm');

  const versionMatch = filename.match(/(\d+\.\d+\.\d+(?:\.\d+)?)/);
  return {
    kind,
    arch,
    format,
    recommended,
    version: versionMatch ? versionMatch[1] : '',
  };
}

app.get('/api/public/downloads', (_req: Request, res: Response) => {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  const baseDir = getClientsDistDir();
  const items: Array<{
    platform: DownloadPlatform;
    kind: 'agent' | 'viewer';
    arch: 'x64' | 'x32' | 'other';
    format: string;
    recommended: boolean;
    version: string;
    filename: string;
    sizeBytes: number;
    updatedAt: string;
    downloadUrl: string;
  }> = [];

  for (const platform of ALLOWED_DOWNLOAD_PLATFORMS) {
    const platDir = path.join(baseDir, platform);
    let entries: string[] = [];
    try {
      entries = fs.readdirSync(platDir);
    } catch {
      continue;
    }
    for (const filename of entries) {
      const safePath = resolveSafeDownloadPath(baseDir, platform, filename);
      if (!safePath) continue;
      let stat: fs.Stats;
      try {
        stat = fs.statSync(safePath);
      } catch {
        continue;
      }
      const meta = classifyDownloadArtifact(platform, filename);
      items.push({
        platform,
        ...meta,
        filename,
        sizeBytes: stat.size,
        updatedAt: stat.mtime.toISOString(),
        downloadUrl: `/api/public/downloads/${platform}/${encodeURIComponent(filename)}`,
      });
    }
  }

  const archOrder = { x64: 0, x32: 1, other: 2 } as const;
  const platOrder = { windows: 0, ubuntu: 1, opensuse: 2 } as const;
  items.sort((a, b) => {
    if (platOrder[a.platform] !== platOrder[b.platform]) {
      return platOrder[a.platform] - platOrder[b.platform];
    }
    if (a.kind !== b.kind) return a.kind === 'agent' ? -1 : 1;
    if (a.recommended !== b.recommended) return a.recommended ? -1 : 1;
    if (archOrder[a.arch] !== archOrder[b.arch]) {
      return archOrder[a.arch] - archOrder[b.arch];
    }
    return a.filename.localeCompare(b.filename);
  });

  const hasChecksums = Boolean(
    resolveSafeDownloadPath(baseDir, null, 'SHA256SUMS.txt')
  );

  res.json({
    ok: true,
    available: items.length > 0,
    items,
    checksumsUrl: hasChecksums ? '/api/public/downloads/SHA256SUMS.txt' : null,
  });
});

app.get('/api/public/downloads/SHA256SUMS.txt', (_req: Request, res: Response) => {
  const safePath = resolveSafeDownloadPath(getClientsDistDir(), null, 'SHA256SUMS.txt');
  if (!safePath) {
    res.status(404).json({ error: 'Файл контрольных сумм не найден' });
    return;
  }
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.download(safePath, 'SHA256SUMS.txt');
});

app.get('/api/public/downloads/:platform/:filename', (req: Request, res: Response) => {
  const platform = String(req.params.platform || '').toLowerCase();
  const filename = String(req.params.filename || '');
  const safePath = resolveSafeDownloadPath(getClientsDistDir(), platform, filename);
  if (!safePath) {
    res.status(404).json({ error: 'Файл дистрибутива не найден' });
    return;
  }
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.download(safePath, filename);
});

// --- Deskport VNC/RFB Ticket Broker API (/api/vnc/*) ---
app.use('/api/vnc', createVncBrokerRouter());

// --- Activity Analytics Dashboards API (/api/activity/*) ---
app.use('/api/activity', createActivityRouter());

async function startServer() {
  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = process.env.DESKPORT_DIST_DIR
      ? path.resolve(process.env.DESKPORT_DIST_DIR)
      : path.resolve(appRootDir, 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  await ensureVncSchemaMigrated().catch((err) => {
    console.error('Startup VNC schema migration failed:', err);
  });

  await ensureAuditAppendOnlyTrigger().catch((err) => {
    console.error('Startup append-only audit trigger check failed:', err);
  });

  await reconcileConnectionStatuses(undefined, true).catch((err) => {
    console.error('Startup connection status reconciliation failed:', err);
  });

  const reconcileTimer = setInterval(() => {
    void reconcileConnectionStatuses(undefined, true);
  }, 30_000);
  reconcileTimer.unref();

  const httpServer = http.createServer(app);
  attachVncWsProxy(httpServer);

  httpServer.listen(PORT, '0.0.0.0', () => {
    console.log(`Deskport VNC server listening on http://0.0.0.0:${PORT}`);
  });
}

startServer();
