import crypto from 'crypto';
import { Request, Response, Router } from 'express';
import { and, asc, desc, eq, gt, inArray, or, sql } from 'drizzle-orm';
import { db } from '../db/index.ts';
import {
  accessGroups,
  accessPolicies,
  auditEvents,
  deviceGroupMemberships,
  deviceGroups,
  devices,
  managedUsers,
  remoteSessions,
  userDeviceFavorites,
} from '../db/schema.ts';
import { requireAuth, AuthRequest } from '../middleware/auth.ts';
import {
  hashSessionToken,
  timingSafeStringEqual,
} from '../lib/crypto.ts';
import {
  evaluateEffectiveAccess,
  isAllDevicesGroup,
} from '../lib/policy-engine.ts';
import {
  ensureAllDevicesGroup,
  reconcileConnectionStatuses,
} from '../db/repository.ts';
import {
  getWebSessionStats,
  requestWebSessionMonitors,
  sendWebSessionAction,
  type VncRemoteAction,
} from '../lib/vnc-ws-proxy.ts';

const TICKET_TTL_MS = 60 * 1000; // 60 seconds single-use ticket
const EPHEMERAL_TICKET_SECRET = crypto.randomBytes(32).toString('hex');

export function getTicketSigningSecret(): string {
  return (
    (process.env.DESKPORT_TICKET_SECRET || '').trim() ||
    (process.env.DESKPORT_VAULT_KEY || '').trim() ||
    EPHEMERAL_TICKET_SECRET
  );
}

export interface SignedTicketPayload {
  sid: string;
  jti: string;
  op: string;
  opName: string;
  dev: string;
  host: string;
  ip: string;
  port: number;
  ctrl: boolean;
  clip: boolean;
  file: boolean;
  audio: boolean;
  rst: boolean;
  appr: boolean;
  exp: number;
}

export function createSignedTicket(payload: SignedTicketPayload): string {
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = crypto
    .createHmac('sha256', getTicketSigningSecret())
    .update(encoded, 'utf8')
    .digest('base64url');
  return `${encoded}.${sig}`;
}

export function verifySignedTicket(rawTicket: string): SignedTicketPayload | null {
  const parts = rawTicket.split('.');
  if (parts.length !== 2) return null;
  const [encoded, sig] = parts;
  if (!encoded || !sig) return null;

  const expectedSig = crypto
    .createHmac('sha256', getTicketSigningSecret())
    .update(encoded, 'utf8')
    .digest('base64url');

  if (!timingSafeStringEqual(sig, expectedSig)) {
    return null;
  }

  try {
    const parsed = JSON.parse(
      Buffer.from(encoded, 'base64url').toString('utf8')
    ) as SignedTicketPayload;
    if (!parsed || typeof parsed.sid !== 'string' || typeof parsed.exp !== 'number') {
      return null;
    }
    if (Date.now() > parsed.exp) return null;
    return parsed;
  } catch {
    return null;
  }
}

function cleanStr(value: unknown, maxLen = 200): string {
  if (typeof value !== 'string') return '';
  return value.trim().slice(0, maxLen);
}

function parsePositiveInt(value: unknown): number | null {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : null;
}

function isAdminSession(session: NonNullable<AuthRequest['session']>): boolean {
  return (
    session.accountType === 'console_admin' ||
    session.accountType === 'env_admin' ||
    session.role === 'admin'
  );
}

function resolveVncPort(
  device: typeof devices.$inferSelect,
  group: typeof deviceGroups.$inferSelect | null
): number {
  if (
    typeof device.vncPortOverride === 'number' &&
    device.vncPortOverride > 0 &&
    device.vncPortOverride <= 65535
  ) {
    return device.vncPortOverride;
  }
  if (
    group &&
    typeof group.vncPort === 'number' &&
    group.vncPort > 0 &&
    group.vncPort <= 65535
  ) {
    return group.vncPort;
  }
  return 5950;
}

export function createVncBrokerRouter(): Router {
  const router = Router();

  // 1. Authorized peers list for operator (used by both console & desktop viewer)
  router.get('/peers', requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const s = req.session!;
      await Promise.all([
        ensureAllDevicesGroup(s.ownerUid),
        reconcileConnectionStatuses(s.ownerUid),
      ]);

      const normalizedUser = s.username.trim().toLowerCase();
      const [
        allAccessGroups,
        allDeviceGroups,
        allPolicies,
        allDevices,
        allUsers,
        membershipRows,
        favRows,
        visitRows,
      ] = await Promise.all([
          db
            .select()
            .from(accessGroups)
            .where(eq(accessGroups.ownerUid, s.ownerUid))
            .orderBy(asc(accessGroups.id)),
          db
            .select()
            .from(deviceGroups)
            .where(eq(deviceGroups.ownerUid, s.ownerUid))
            .orderBy(asc(deviceGroups.id)),
          db
            .select()
            .from(accessPolicies)
            .where(eq(accessPolicies.ownerUid, s.ownerUid)),
          db
            .select()
            .from(devices)
            .where(eq(devices.ownerUid, s.ownerUid))
            .orderBy(asc(devices.hostname)),
          db
            .select()
            .from(managedUsers)
            .where(eq(managedUsers.ownerUid, s.ownerUid)),
          db
            .select({
              deviceId: deviceGroupMemberships.deviceId,
              deviceGroupId: deviceGroupMemberships.deviceGroupId,
            })
            .from(deviceGroupMemberships)
            .where(eq(deviceGroupMemberships.ownerUid, s.ownerUid))
            .orderBy(asc(deviceGroupMemberships.id)),
          db
            .select({ deviceDbId: userDeviceFavorites.deviceDbId })
            .from(userDeviceFavorites)
            .where(
              and(
                eq(userDeviceFavorites.ownerUid, s.ownerUid),
                eq(userDeviceFavorites.username, normalizedUser)
              )
            ),
          db
            .select({
              deviceDbId: remoteSessions.deviceDbId,
              deviceCode: remoteSessions.deviceCode,
              visitCount: sql<number>`COUNT(*)::int`,
              lastVisitedAt: sql<Date | string | null>`MAX(COALESCE(${remoteSessions.startedAt}, ${remoteSessions.createdAt}))`,
            })
            .from(remoteSessions)
            .where(
              and(
                eq(remoteSessions.ownerUid, s.ownerUid),
                sql`lower(${remoteSessions.operatorUsername}) = ${normalizedUser}`,
                sql`${remoteSessions.status} NOT IN ('denied', 'expired')`
              )
            )
            .groupBy(remoteSessions.deviceDbId, remoteSessions.deviceCode),
        ]);

      const membershipMap = new Map<number, number[]>();
      for (const m of membershipRows) {
        const arr = membershipMap.get(m.deviceId);
        if (!arr) membershipMap.set(m.deviceId, [m.deviceGroupId]);
        else if (!arr.includes(m.deviceGroupId)) arr.push(m.deviceGroupId);
      }

      const favoriteSet = new Set<number>(favRows.map((r) => r.deviceDbId));
      const statsByDbId = new Map<number, { count: number; lastMs: number }>();
      const statsByCode = new Map<string, { count: number; lastMs: number }>();
      const mergeStat = (
        map: Map<any, { count: number; lastMs: number }>,
        key: number | string,
        count: number,
        lastVal: Date | string | null
      ) => {
        const ms = lastVal ? new Date(lastVal).getTime() : 0;
        const safeMs = Number.isFinite(ms) ? ms : 0;
        const prev = map.get(key);
        if (!prev) {
          map.set(key, { count, lastMs: safeMs });
        } else {
          prev.count += count;
          if (safeMs > prev.lastMs) prev.lastMs = safeMs;
        }
      };
      for (const row of visitRows) {
        const cnt = Number(row.visitCount) || 0;
        if (row.deviceDbId) {
          mergeStat(statsByDbId, row.deviceDbId, cnt, row.lastVisitedAt);
        } else if (row.deviceCode) {
          mergeStat(statsByCode, row.deviceCode.replace(/\s+/g, '').toLowerCase(), cnt, row.lastVisitedAt);
        }
      }

      const getPeerStats = (dev: typeof devices.$inferSelect) => {
        const byId = statsByDbId.get(dev.id);
        const byCode = statsByCode.get(dev.deviceId.replace(/\s+/g, '').toLowerCase());
        const visitCount = (byId?.count ?? 0) + (byCode?.count ?? 0);
        const lastMs = Math.max(byId?.lastMs ?? 0, byCode?.lastMs ?? 0);
        return {
          isFavorite: favoriteSet.has(dev.id),
          visitCount,
          lastVisitedAt: lastMs > 0 ? new Date(lastMs).toISOString() : null,
        };
      };

      const groupById = new Map(allDeviceGroups.map((g) => [g.id, g]));
      const userById = new Map(allUsers.map((u) => [u.id, u]));
      const searchQuery = cleanStr(req.query?.q, 120).toLowerCase();
      const searchCompact = searchQuery.replace(/\s+/g, '');
      const admin = isAdminSession(s);
      const userRecord =
        s.accountType === 'managed_user' && s.accountId
          ? allUsers.find((u) => u.id === s.accountId) ?? null
          : null;

      const matchesSearch = (
        dev: typeof devices.$inferSelect,
        displayUser: string,
        groupNames: string[]
      ): boolean => {
        if (!searchQuery) return true;
        return (
          displayUser.toLowerCase().includes(searchQuery) ||
          (dev.inventoryNumber || '').toLowerCase().includes(searchQuery) ||
          dev.ipAddress.toLowerCase().includes(searchQuery) ||
          dev.hostname.toLowerCase().includes(searchQuery) ||
          dev.deviceId.toLowerCase().includes(searchQuery) ||
          (searchCompact.length > 0 &&
            dev.deviceId.replace(/\s+/g, '').toLowerCase().includes(searchCompact)) ||
          (dev.tags || '').toLowerCase().includes(searchQuery) ||
          (dev.os || '').toLowerCase().includes(searchQuery) ||
          (dev.clientVersion || '').toLowerCase().includes(searchQuery) ||
          groupNames.some((n) => n.toLowerCase().includes(searchQuery))
        );
      };

      const peers = [];
      for (const dev of allDevices) {
        const joinIds = membershipMap.get(dev.id) ?? [];
        const orderedGroupIds =
          joinIds.length > 0
            ? dev.deviceGroupId !== null && joinIds.includes(dev.deviceGroupId)
              ? [dev.deviceGroupId, ...joinIds.filter((id) => id !== dev.deviceGroupId)]
              : joinIds
            : dev.deviceGroupId !== null
              ? [dev.deviceGroupId]
              : [];
        const memberGroups = orderedGroupIds
          .map((gid) => groupById.get(gid) ?? null)
          .filter((g): g is typeof deviceGroups.$inferSelect => Boolean(g) && !isAllDevicesGroup(g));
        const grp = memberGroups[0] ?? null;
        const groupIds = memberGroups.map((g) => g.id);
        const groupNames = memberGroups.map((g) => g.name);

        const assignedUser = dev.assignedUserId ? userById.get(dev.assignedUserId) ?? null : null;
        const userFullName = (dev.userFullName || '').trim() || assignedUser?.fullName || '';
        const inventoryNumber = (dev.inventoryNumber || '').trim();
        if (!matchesSearch(dev, userFullName, groupNames)) continue;

        const vncPort = resolveVncPort(dev, grp);
        // Require user approval if enabled on this specific computer or if any member group disables silent mode
        const groupSilent = memberGroups.length > 0 ? memberGroups.every((g) => g.silentMode) : true;
        const silentMode = !Boolean(dev.requireApproval) && groupSilent;
        const stats = getPeerStats(dev);

        if (admin) {
          peers.push({
            id: dev.id,
            deviceId: dev.deviceId,
            hostname: dev.hostname,
            os: dev.os,
            clientVersion: dev.clientVersion || '',
            ipAddress: dev.ipAddress,
            userFullName,
            inventoryNumber,
            vncPort,
            status: dev.status,
            groupId: grp?.id ?? null,
            groupName: grp?.name ?? 'Без группы',
            groupCode: grp?.code ?? '',
            groupIds,
            groupNames,
            silentMode,
            certFingerprint: dev.agentCertFingerprint || '',
            isFavorite: stats.isFavorite,
            visitCount: stats.visitCount,
            lastVisitedAt: stats.lastVisitedAt,
            capabilities: {
              canControl: true,
              canClipboard: true,
              canFileTransfer: true,
              canAudio: true,
              canRestart: true,
              requireApproval: !silentMode,
              accessMode: 'full' as const,
            },
          });
          continue;
        }

        if (!userRecord) continue;
        const evalResult = evaluateEffectiveAccess({
          user: userRecord,
          device: { ...dev, deviceGroupIds: groupIds },
          accessGroups: allAccessGroups,
          deviceGroups: allDeviceGroups,
          policies: allPolicies,
        });

        if (!evalResult.allowed || !evalResult.policy) continue;

        const requireApproval = evalResult.policy.requireApproval || !silentMode;
        peers.push({
          id: dev.id,
          deviceId: dev.deviceId,
          hostname: dev.hostname,
          os: dev.os,
          clientVersion: dev.clientVersion || '',
          ipAddress: dev.ipAddress,
          userFullName,
          inventoryNumber,
          vncPort,
          status: dev.status,
          groupId: grp?.id ?? null,
          groupName: grp?.name ?? 'Без группы',
          groupCode: grp?.code ?? '',
          groupIds,
          groupNames,
          silentMode,
          certFingerprint: dev.agentCertFingerprint || '',
          isFavorite: stats.isFavorite,
          visitCount: stats.visitCount,
          lastVisitedAt: stats.lastVisitedAt,
          capabilities: {
            canControl: evalResult.policy.canControl,
            canClipboard: evalResult.policy.canClipboard,
            canFileTransfer: evalResult.policy.canFileTransfer,
            canAudio: evalResult.policy.canAudio,
            canRestart: evalResult.policy.canRestart,
            requireApproval,
            accessMode: !evalResult.policy.canControl
              ? ('view' as const)
              : evalResult.policy.permissionLevel === 'full'
                ? ('full' as const)
                : ('custom' as const),
          },
        });
      }

      res.json({ peers });
    } catch (error) {
      console.error('GET /api/vnc/peers error:', error);
      res.status(500).json({ error: 'Не удалось загрузить список доступных компьютеров.' });
    }
  });

  // 1b. Toggle/set per-user favorite device (shared across Web Console & Desktop Viewer)
  router.post('/peers/favorite', requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const s = req.session!;
      const normalizedUser = s.username.trim().toLowerCase();
      const rawBodyDeviceId = req.body?.deviceId;
      const deviceDbId =
        typeof rawBodyDeviceId === 'string' && /\s/.test(rawBodyDeviceId.trim())
          ? null
          : parsePositiveInt(rawBodyDeviceId);
      const rawPeerCode =
        cleanStr(req.body?.deviceCode, 32) ||
        (!deviceDbId ? cleanStr(rawBodyDeviceId, 32) : '');
      const hasExplicitFavorite = typeof req.body?.favorite === 'boolean';
      const explicitFavorite = hasExplicitFavorite ? (req.body.favorite as boolean) : undefined;

      if (!deviceDbId && !rawPeerCode) {
        res.status(400).json({ error: 'Укажите идентификатор компьютера.' });
        return;
      }

      await ensureAllDevicesGroup(s.ownerUid);
      const [allAccessGroups, allDeviceGroups, allPolicies, allDevices, allUsers, favMembershipRows] =
        await Promise.all([
          db.select().from(accessGroups).where(eq(accessGroups.ownerUid, s.ownerUid)),
          db.select().from(deviceGroups).where(eq(deviceGroups.ownerUid, s.ownerUid)),
          db.select().from(accessPolicies).where(eq(accessPolicies.ownerUid, s.ownerUid)),
          db.select().from(devices).where(eq(devices.ownerUid, s.ownerUid)),
          db.select().from(managedUsers).where(eq(managedUsers.ownerUid, s.ownerUid)),
          db
            .select({
              deviceId: deviceGroupMemberships.deviceId,
              deviceGroupId: deviceGroupMemberships.deviceGroupId,
            })
            .from(deviceGroupMemberships)
            .where(eq(deviceGroupMemberships.ownerUid, s.ownerUid)),
        ]);

      const normalizedCode = rawPeerCode.replace(/\s+/g, '');
      const device = deviceDbId
        ? allDevices.find((d) => d.id === deviceDbId)
        : allDevices.find(
            (d) =>
              d.deviceId.replace(/\s+/g, '') === normalizedCode ||
              d.hostname.toLowerCase() === rawPeerCode.toLowerCase()
          );

      if (!device) {
        res.status(404).json({ error: 'Компьютер не найден.' });
        return;
      }

      if (!isAdminSession(s)) {
        const userRecord =
          s.accountType === 'managed_user' && s.accountId
            ? allUsers.find((u) => u.id === s.accountId) ?? null
            : null;
        if (!userRecord) {
          res.status(403).json({ error: 'Доступ запрещён.' });
          return;
        }
        const devGroupIds = favMembershipRows
          .filter((r) => r.deviceId === device.id)
          .map((r) => r.deviceGroupId);
        const effectiveDevGroupIds =
          devGroupIds.length > 0
            ? devGroupIds
            : device.deviceGroupId !== null
              ? [device.deviceGroupId]
              : [];
        const evalResult = evaluateEffectiveAccess({
          user: userRecord,
          device: { ...device, deviceGroupIds: effectiveDevGroupIds },
          accessGroups: allAccessGroups,
          deviceGroups: allDeviceGroups,
          policies: allPolicies,
        });
        if (!evalResult.allowed || !evalResult.policy) {
          res.status(403).json({ error: 'Нет доступа к этому компьютеру.' });
          return;
        }
      }

      const existing = await db
        .select({ id: userDeviceFavorites.id })
        .from(userDeviceFavorites)
        .where(
          and(
            eq(userDeviceFavorites.ownerUid, s.ownerUid),
            eq(userDeviceFavorites.username, normalizedUser),
            eq(userDeviceFavorites.deviceDbId, device.id)
          )
        )
        .limit(1);

      const nextFavorite = hasExplicitFavorite ? Boolean(explicitFavorite) : existing.length === 0;

      if (nextFavorite) {
        await db
          .insert(userDeviceFavorites)
          .values({
            ownerUid: s.ownerUid,
            username: normalizedUser,
            deviceDbId: device.id,
          })
          .onConflictDoNothing();
      } else {
        await db
          .delete(userDeviceFavorites)
          .where(
            and(
              eq(userDeviceFavorites.ownerUid, s.ownerUid),
              eq(userDeviceFavorites.username, normalizedUser),
              eq(userDeviceFavorites.deviceDbId, device.id)
            )
          );
      }

      res.json({
        ok: true,
        deviceDbId: device.id,
        deviceId: device.deviceId,
        isFavorite: nextFavorite,
      });
    } catch (error) {
      console.error('POST /api/vnc/peers/favorite error:', error);
      res.status(500).json({ error: 'Не удалось обновить избранное.' });
    }
  });

  // 2. Issue single-use signed VNC session ticket
  router.post('/sessions', requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const s = req.session!;
      const rawBodyDeviceId = req.body?.deviceId;
      const deviceDbId = typeof rawBodyDeviceId === 'string' && /\s/.test(rawBodyDeviceId.trim())
        ? null
        : parsePositiveInt(rawBodyDeviceId);
      const rawPeerCode =
        cleanStr(req.body?.deviceCode, 32) ||
        (!deviceDbId ? cleanStr(rawBodyDeviceId, 32) : '');
      const transport = req.body?.transport === 'desktop' ? 'desktop' : 'web';

      if (!deviceDbId && !rawPeerCode) {
        res.status(400).json({ error: 'Укажите идентификатор целевого компьютера.' });
        return;
      }

      await ensureAllDevicesGroup(s.ownerUid);

      const [
        allAccessGroups,
        allDeviceGroups,
        allPolicies,
        allDevices,
        allUsers,
        sessionMemberships,
      ] = await Promise.all([
          db
            .select()
            .from(accessGroups)
            .where(eq(accessGroups.ownerUid, s.ownerUid)),
          db
            .select()
            .from(deviceGroups)
            .where(eq(deviceGroups.ownerUid, s.ownerUid)),
          db
            .select()
            .from(accessPolicies)
            .where(eq(accessPolicies.ownerUid, s.ownerUid)),
          db
            .select()
            .from(devices)
            .where(eq(devices.ownerUid, s.ownerUid)),
          db
            .select()
            .from(managedUsers)
            .where(eq(managedUsers.ownerUid, s.ownerUid)),
          db
            .select({
              deviceId: deviceGroupMemberships.deviceId,
              deviceGroupId: deviceGroupMemberships.deviceGroupId,
            })
            .from(deviceGroupMemberships)
            .where(eq(deviceGroupMemberships.ownerUid, s.ownerUid)),
        ]);

      const normalizedCode = rawPeerCode.replace(/\s+/g, '');
      const device = deviceDbId
        ? allDevices.find((d) => d.id === deviceDbId)
        : allDevices.find(
            (d) =>
              d.deviceId.replace(/\s+/g, '') === normalizedCode ||
              d.hostname.toLowerCase() === rawPeerCode.toLowerCase()
          );

      if (!device) {
        res.status(404).json({ error: 'Целевой компьютер не найден.' });
        return;
      }

      const rawMemberIds = sessionMemberships
        .filter((m) => m.deviceId === device.id)
        .map((m) => m.deviceGroupId);
      const orderedMemberIds =
        rawMemberIds.length > 0
          ? device.deviceGroupId !== null && rawMemberIds.includes(device.deviceGroupId)
            ? [device.deviceGroupId, ...rawMemberIds.filter((id) => id !== device.deviceGroupId)]
            : rawMemberIds
          : device.deviceGroupId !== null
            ? [device.deviceGroupId]
            : [];
      const memberGroups = orderedMemberIds
        .map((gid) => allDeviceGroups.find((g) => g.id === gid) ?? null)
        .filter((g): g is typeof deviceGroups.$inferSelect => Boolean(g) && !isAllDevicesGroup(g));
      const group = memberGroups[0] ?? null;
      const allGroup = allDeviceGroups.find((g) => isAllDevicesGroup(g)) ?? null;
      const groupSilent =
        memberGroups.length > 0
          ? memberGroups.every((g) => g.silentMode)
          : allGroup
            ? allGroup.silentMode
            : true;
      const silentMode = !Boolean(device.requireApproval) && groupSilent;
      const vncPort = resolveVncPort(device, group);

      let capabilities = {
        canControl: true,
        canClipboard: true,
        canFileTransfer: true,
        canAudio: true,
        canRestart: true,
        requireApproval: !silentMode,
        accessMode: 'full' as 'full' | 'view' | 'custom',
      };
      let reason = 'Администратор консоли Дескпорт (полный доступ).';

      if (!isAdminSession(s)) {
        const userRecord =
          s.accountType === 'managed_user' && s.accountId
            ? allUsers.find((u) => u.id === s.accountId) ?? null
            : null;

        if (!userRecord) {
          await db.insert(auditEvents).values({
            ownerUid: s.ownerUid,
            actorEmail: s.username,
            entityType: 'session',
            action: 'deny',
            summary: `Отказ VNC (${transport}) к ${device.hostname}: учётная запись не привязана к профилю доступа.`,
          });
          res.status(403).json({ error: 'Доступ запрещён: профиль пользователя не найден.' });
          return;
        }

        const evalResult = evaluateEffectiveAccess({
          user: userRecord,
          device: { ...device, deviceGroupIds: memberGroups.map((g) => g.id) },
          accessGroups: allAccessGroups,
          deviceGroups: allDeviceGroups,
          policies: allPolicies,
        });

        if (!evalResult.allowed || !evalResult.policy) {
          await db.insert(auditEvents).values({
            ownerUid: s.ownerUid,
            actorEmail: s.username,
            entityType: 'session',
            action: 'deny',
            summary: `Отказ VNC (${transport}) ${s.username} → ${device.hostname} (${device.ipAddress}): ${evalResult.reason}`,
          });
          res.status(403).json({ error: evalResult.reason });
          return;
        }

        const p = evalResult.policy;
        capabilities = {
          canControl: p.canControl,
          canClipboard: p.canClipboard,
          canFileTransfer: p.canFileTransfer,
          canAudio: p.canAudio,
          canRestart: p.canRestart,
          requireApproval: p.requireApproval || !silentMode,
          accessMode: !p.canControl
            ? 'view'
            : p.permissionLevel === 'full'
              ? 'full'
              : 'custom',
        };
        reason = evalResult.reason;
      }

      const sessionId = `vnc_${crypto.randomBytes(12).toString('hex')}`;
      const jti = crypto.randomBytes(16).toString('hex');
      const expMs = Date.now() + TICKET_TTL_MS;
      const expiresAt = new Date(expMs);

      const ticket = createSignedTicket({
        sid: sessionId,
        jti,
        op: s.username,
        opName: s.displayName || s.username,
        dev: device.deviceId,
        host: device.hostname,
        ip: device.ipAddress,
        port: vncPort,
        ctrl: capabilities.canControl,
        clip: capabilities.canClipboard,
        file: capabilities.canFileTransfer,
        audio: capabilities.canAudio,
        rst: capabilities.canRestart,
        appr: capabilities.requireApproval,
        exp: expMs,
      });

      const ticketHash = hashSessionToken(ticket);

      await db.insert(remoteSessions).values({
        sessionId,
        ownerUid: s.ownerUid,
        operatorUsername: s.username,
        operatorDisplayName: s.displayName || s.username,
        operatorUserId: s.accountType === 'managed_user' ? s.accountId : null,
        deviceDbId: device.id,
        deviceCode: device.deviceId,
        hostname: device.hostname,
        ipAddress: device.ipAddress,
        vncPort,
        transport,
        status: 'ticket_issued',
        ticketHash,
        canControl: capabilities.canControl,
        canClipboard: capabilities.canClipboard,
        canFileTransfer: capabilities.canFileTransfer,
        canAudio: capabilities.canAudio,
        canRestart: capabilities.canRestart,
        requireApproval: capabilities.requireApproval,
        expiresAt,
      });

      await db.insert(auditEvents).values({
        ownerUid: s.ownerUid,
        actorEmail: s.username,
        entityType: 'session',
        action: 'create',
        summary: `Выдан одноразовый VNC-тикет (${transport === 'web' ? 'веб-прокси' : 'прямой TLS'}) ${s.username} → ${device.hostname} (${device.ipAddress}:${vncPort}, режим: ${capabilities.canControl ? 'управление' : 'просмотр'}${capabilities.requireApproval ? ', с подтверждением' : ', тихий режим'})`,
      });

      res.status(201).json({
        sessionId,
        ticket,
        expiresAt: expiresAt.toISOString(),
        wsPath: `/ws/vnc?ticket=${encodeURIComponent(ticket)}`,
        target: {
          deviceDbId: device.id,
          deviceId: device.deviceId,
          hostname: device.hostname,
          ipAddress: device.ipAddress,
          vncPort,
          os: device.os,
          clientVersion: device.clientVersion || '',
          silentMode,
          certFingerprint: device.agentCertFingerprint || '',
        },
        capabilities,
        reason,
      });
    } catch (error) {
      console.error('POST /api/vnc/sessions error:', error);
      res.status(500).json({ error: 'Не удалось создать VNC-сессию.' });
    }
  });

  // 3. List recent VNC sessions
  router.get('/sessions', requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const s = req.session!;
      const rows = await db
        .select({
          id: remoteSessions.id,
          sessionId: remoteSessions.sessionId,
          operatorUsername: remoteSessions.operatorUsername,
          operatorDisplayName: remoteSessions.operatorDisplayName,
          deviceDbId: remoteSessions.deviceDbId,
          deviceCode: remoteSessions.deviceCode,
          hostname: remoteSessions.hostname,
          ipAddress: remoteSessions.ipAddress,
          vncPort: remoteSessions.vncPort,
          transport: remoteSessions.transport,
          status: remoteSessions.status,
          canControl: remoteSessions.canControl,
          canClipboard: remoteSessions.canClipboard,
          canFileTransfer: remoteSessions.canFileTransfer,
          canAudio: remoteSessions.canAudio,
          canRestart: remoteSessions.canRestart,
          requireApproval: remoteSessions.requireApproval,
          endReason: remoteSessions.endReason,
          bytesTransferred: remoteSessions.bytesTransferred,
          expiresAt: remoteSessions.expiresAt,
          startedAt: remoteSessions.startedAt,
          endedAt: remoteSessions.endedAt,
          createdAt: remoteSessions.createdAt,
        })
        .from(remoteSessions)
        .where(
          isAdminSession(s)
            ? eq(remoteSessions.ownerUid, s.ownerUid)
            : and(
                eq(remoteSessions.ownerUid, s.ownerUid),
                sql`lower(${remoteSessions.operatorUsername}) = ${s.username.toLowerCase()}`
              )
        )
        .orderBy(desc(remoteSessions.createdAt))
        .limit(80);
      res.json({ sessions: rows });
    } catch (error) {
      console.error('GET /api/vnc/sessions error:', error);
      res.status(500).json({ error: 'Не удалось загрузить историю VNC-сессий.' });
    }
  });

  // 3b. Query / switch remote monitors for an active web VNC session
  router.get(
    '/sessions/:sessionId/monitors',
    requireAuth,
    async (req: AuthRequest, res: Response) => {
      try {
        const s = req.session!;
        const sessionId = cleanStr(req.params.sessionId, 64);
        if (!sessionId) {
          res.status(400).json({ error: 'Некорректный идентификатор сессии.' });
          return;
        }
        const state = await requestWebSessionMonitors(
          sessionId,
          s.ownerUid,
          undefined,
          s.username,
          isAdminSession(s)
        );
        res.json(state);
      } catch (error) {
        res.status(409).json({
          error:
            error instanceof Error
              ? error.message
              : 'Не удалось получить список мониторов.',
        });
      }
    }
  );

  router.post(
    '/sessions/:sessionId/monitors',
    requireAuth,
    async (req: AuthRequest, res: Response) => {
      try {
        const s = req.session!;
        const sessionId = cleanStr(req.params.sessionId, 64);
        const index = Number(req.body?.index);
        if (!sessionId || !Number.isInteger(index) || index < -1 || index > 15) {
          res.status(400).json({ error: 'Некорректный индекс монитора.' });
          return;
        }
        const state = await requestWebSessionMonitors(
          sessionId,
          s.ownerUid,
          index,
          s.username,
          isAdminSession(s)
        );
        res.json(state);
      } catch (error) {
        res.status(409).json({
          error:
            error instanceof Error
              ? error.message
              : 'Не удалось переключить монитор.',
        });
      }
    }
  );

  // 3c. Live telemetry for active web VNC session
  router.get(
    '/sessions/:sessionId/stats',
    requireAuth,
    (req: AuthRequest, res: Response) => {
      const s = req.session!;
      const sessionId = cleanStr(req.params.sessionId, 64);
      if (!sessionId) {
        res.status(400).json({ error: 'Некорректный идентификатор сессии.' });
        return;
      }
      const stats = getWebSessionStats(
        sessionId,
        s.ownerUid,
        s.username,
        isAdminSession(s)
      );
      if (!stats) {
        res.status(404).json({ error: 'Активный веб-сеанс не найден.' });
        return;
      }
      res.json(stats);
    }
  );

  // 3d. Remote quick actions (lock, reboot, privacy, type_text) for active web VNC session
  router.post(
    '/sessions/:sessionId/action',
    requireAuth,
    async (req: AuthRequest, res: Response) => {
      try {
        const s = req.session!;
        const sessionId = cleanStr(req.params.sessionId, 64);
        const rawAction = cleanStr(req.body?.action, 32);
        const allowed = new Set(['lock', 'reboot', 'privacy', 'type_text']);
        if (!sessionId || !allowed.has(rawAction)) {
          res.status(400).json({ error: 'Некорректные параметры команды.' });
          return;
        }
        const action = rawAction as VncRemoteAction;
        const result = await sendWebSessionAction(
          sessionId,
          s.ownerUid,
          action,
          {
            enabled: Boolean(req.body?.enabled),
            text: typeof req.body?.text === 'string' ? req.body.text : undefined,
            pressEnter: Boolean(req.body?.pressEnter),
          },
          s.username,
          isAdminSession(s)
        );
        if (action !== 'type_text') {
          const labels: Record<string, string> = {
            lock: 'блокировка экрана',
            reboot: 'перезагрузка ПК',
            privacy: req.body?.enabled
              ? 'блокировка локального ввода'
              : 'разблокировка локального ввода',
          };
          await db.insert(auditEvents).values({
            ownerUid: s.ownerUid,
            actorEmail: s.username,
            entityType: 'session',
            action: result.ok ? 'update' : 'deny',
            summary: `Команда VNC (${sessionId}): ${labels[action] || action} — ${result.message}`,
          });
        }
        res.status(result.ok ? 200 : 403).json(result);
      } catch (error) {
        const msg =
          error instanceof Error ? error.message : 'Не удалось выполнить команду.';
        res.status(msg.includes('Нет права') ? 403 : 409).json({
          ok: false,
          error: msg,
        });
      }
    }
  );

  // 4. Report session lifecycle state (from desktop viewer or console)
  router.post(
    '/sessions/:sessionId/report',
    requireAuth,
    async (req: AuthRequest, res: Response) => {
      try {
        const s = req.session!;
        const sessionId = cleanStr(req.params.sessionId, 64);
        const rawStatus = cleanStr(req.body?.status, 32);
        const status = rawStatus === 'failed' ? 'closed' : rawStatus;
        const allowed = new Set(['awaiting_approval', 'active', 'denied', 'closed']);
        if (!sessionId || !allowed.has(status)) {
          res.status(400).json({ error: 'Некорректные параметры статуса сессии.' });
          return;
        }

        const existingRows = await db
          .select()
          .from(remoteSessions)
          .where(
            and(
              eq(remoteSessions.sessionId, sessionId),
              eq(remoteSessions.ownerUid, s.ownerUid)
            )
          )
          .limit(1);

        const existing = existingRows[0];
        if (!existing) {
          res.status(404).json({ error: 'Сессия не найдена.' });
          return;
        }

        if (
          !isAdminSession(s) &&
          existing.operatorUsername.trim().toLowerCase() !== s.username.trim().toLowerCase()
        ) {
          res.status(403).json({ error: 'Недостаточно прав для обновления этой сессии.' });
          return;
        }

        const endReason = cleanStr(req.body?.reason, 200);
        const bytesTransferred = Math.max(
          0,
          Math.floor(Number(req.body?.bytesTransferred) || 0)
        );
        const now = new Date();
        const isTerminal = status === 'denied' || status === 'closed';

        // Не переводим desktop-сессию в active раньше, чем хост-агент атомарно погасит тикет в /api/vnc/tickets/verify
        if (
          status === 'active' &&
          existing.transport === 'desktop' &&
          existing.status === 'ticket_issued'
        ) {
          res.json({ ok: true, status: existing.status });
          return;
        }

        const [updated] = await db
          .update(remoteSessions)
          .set({
            status,
            ...(status === 'active' && !existing.startedAt ? { startedAt: now } : {}),
            ...(isTerminal ? { endedAt: now } : {}),
            ...(endReason ? { endReason } : {}),
            ...(bytesTransferred > existing.bytesTransferred
              ? { bytesTransferred }
              : {}),
          })
          .where(eq(remoteSessions.id, existing.id))
          .returning();

        if (status === 'active' && existing.deviceDbId) {
          await db
            .update(devices)
            .set({ status: 'busy', lastSessionAt: now })
            .where(eq(devices.id, existing.deviceDbId));
        } else if (isTerminal && existing.deviceDbId) {
          const remainingActive = await db
            .select({ id: remoteSessions.id })
            .from(remoteSessions)
            .where(
              and(
                eq(remoteSessions.deviceDbId, existing.deviceDbId),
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
                  eq(devices.id, existing.deviceDbId),
                  eq(devices.status, 'busy')
                )
              );
          }
        }

        if (status === 'denied' || status === 'closed') {
          await db.insert(auditEvents).values({
            ownerUid: s.ownerUid,
            actorEmail: s.username,
            entityType: 'session',
            action: status === 'denied' ? 'deny' : 'update',
            summary:
              status === 'denied'
                ? `VNC-сессия отклонена (${existing.hostname}): ${endReason || 'пользователь отклонил запрос'}`
                : `VNC-сессия завершена (${existing.hostname}, ${existing.transport === 'web' ? 'веб' : 'десктоп'})${endReason ? ': ' + endReason : ''}`,
          });
        }

        res.json({ ok: true, status: updated.status });
      } catch (error) {
        console.error('POST /api/vnc/sessions/:id/report error:', error);
        res.status(500).json({ error: 'Не удалось обновить статус сессии.' });
      }
    }
  );

  // 5. Host agent single-use ticket verification (for direct LAN desktop viewer connections)
  router.post('/tickets/verify', async (req: Request, res: Response) => {
    try {
      const rawTicket = cleanStr(req.body?.ticket, 2048);
      if (!rawTicket) {
        res.status(400).json({ valid: false, error: 'Не передан тикет сессии.' });
        return;
      }

      const payload = verifySignedTicket(rawTicket);
      if (!payload) {
        res.status(401).json({ valid: false, error: 'Недействительная подпись или срок тикета истёк.' });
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
            gt(remoteSessions.expiresAt, now),
            or(
              and(
                eq(remoteSessions.transport, 'web'),
                eq(remoteSessions.status, 'proxy_connecting')
              ),
              and(
                eq(remoteSessions.transport, 'desktop'),
                eq(remoteSessions.status, 'ticket_issued')
              )
            )
          )
        )
        .returning();

      if (!consumed) {
        res.status(409).json({
          ok: false,
          valid: false,
          error: 'Тикет уже использован, отозван или истёк.',
        });
        return;
      }

      if (consumed.deviceDbId) {
        await db
          .update(devices)
          .set({ status: 'busy', lastSessionAt: now })
          .where(eq(devices.id, consumed.deviceDbId));
      }

      res.json({
        ok: true,
        valid: true,
        sessionId: consumed.sessionId,
        operatorUsername: consumed.operatorUsername,
        operatorDisplayName: consumed.operatorDisplayName,
        capabilities: {
          canControl: consumed.canControl,
          canClipboard: consumed.canClipboard,
          canFileTransfer: consumed.canFileTransfer,
          canAudio: consumed.canAudio,
          canRestart: consumed.canRestart,
          requireApproval: consumed.requireApproval,
        },
      });
    } catch (error) {
      console.error('POST /api/vnc/tickets/verify error:', error);
      res.status(500).json({ valid: false, error: 'Ошибка проверки тикета.' });
    }
  });

  return router;
}
