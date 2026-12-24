import { Request, Response, Router } from 'express';
import { and, desc, eq, gte, sql } from 'drizzle-orm';
import { db } from '../db/index.ts';
import { remoteSessions } from '../db/schema.ts';
import { AuthRequest, requireAuth } from '../middleware/auth.ts';

export type ActivityScope = 'all' | 'self';
export type ActivityGranularity = 'day' | 'week' | 'month';
export type ActivityRange = '7d' | '30d' | '90d' | '365d' | 'all';
export type ActivityTransportFilter = 'all' | 'web' | 'desktop';

function isAdminSession(session: NonNullable<AuthRequest['session']>): boolean {
  return (
    session.accountType === 'console_admin' ||
    session.accountType === 'env_admin' ||
    session.role === 'admin'
  );
}

function cleanStr(value: unknown, maxLen = 120): string {
  if (typeof value !== 'string') return '';
  return value.trim().slice(0, maxLen);
}

function parseScope(raw: unknown): ActivityScope {
  return raw === 'self' ? 'self' : 'all';
}

function parseGranularity(raw: unknown): ActivityGranularity {
  if (raw === 'week' || raw === 'month') return raw;
  return 'day';
}

function parseRange(raw: unknown): ActivityRange {
  if (raw === '7d' || raw === '30d' || raw === '90d' || raw === '365d' || raw === 'all') {
    return raw;
  }
  return '30d';
}

function parseTransport(raw: unknown): ActivityTransportFilter {
  if (raw === 'web' || raw === 'desktop') return raw;
  return 'all';
}

function getRangeStart(range: ActivityRange, now: Date): Date | null {
  if (range === 'all') return null;
  const days =
    range === '7d' ? 7 : range === '30d' ? 30 : range === '90d' ? 90 : 365;
  const d = new Date(now.getTime());
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() - (days - 1));
  return d;
}

function pad2(n: number): string {
  return n < 10 ? `0${n}` : `${n}`;
}

function startOfDay(d: Date): Date {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate());
}

function startOfIsoWeek(d: Date): Date {
  const copy = new Date(d.getFullYear(), d.getMonth(), d.getDate());
  const day = copy.getDay(); // 0=Sun..6=Sat
  const diff = day === 0 ? -6 : 1 - day;
  copy.setDate(copy.getDate() + diff);
  return copy;
}

function startOfMonth(d: Date): Date {
  return new Date(d.getFullYear(), d.getMonth(), 1);
}

const MONTH_SHORT_RU = [
  'янв',
  'фев',
  'мар',
  'апр',
  'май',
  'июн',
  'июл',
  'авг',
  'сен',
  'окт',
  'ноя',
  'дек',
];

const WEEKDAY_LABELS_RU = ['Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб', 'Вс'];

function getBucketKey(d: Date, granularity: ActivityGranularity): string {
  if (granularity === 'day') {
    const s = startOfDay(d);
    return `${s.getFullYear()}-${pad2(s.getMonth() + 1)}-${pad2(s.getDate())}`;
  }
  if (granularity === 'week') {
    const s = startOfIsoWeek(d);
    return `${s.getFullYear()}-${pad2(s.getMonth() + 1)}-${pad2(s.getDate())}`;
  }
  const s = startOfMonth(d);
  return `${s.getFullYear()}-${pad2(s.getMonth() + 1)}`;
}

function getBucketLabel(d: Date, granularity: ActivityGranularity): string {
  if (granularity === 'day') {
    return `${pad2(d.getDate())}.${pad2(d.getMonth() + 1)}`;
  }
  if (granularity === 'week') {
    const end = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 6);
    return `${pad2(d.getDate())}.${pad2(d.getMonth() + 1)}–${pad2(end.getDate())}.${pad2(end.getMonth() + 1)}`;
  }
  return `${MONTH_SHORT_RU[d.getMonth()]} ${d.getFullYear()}`;
}

function advanceBucket(d: Date, granularity: ActivityGranularity): Date {
  if (granularity === 'day') {
    return new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1);
  }
  if (granularity === 'week') {
    return new Date(d.getFullYear(), d.getMonth(), d.getDate() + 7);
  }
  return new Date(d.getFullYear(), d.getMonth() + 1, 1);
}

function computeSessionDurationSec(
  row: {
    status: string;
    startedAt: Date | null;
    endedAt: Date | null;
  },
  nowMs: number
): number {
  if (!row.startedAt) return 0;
  const startMs = row.startedAt.getTime();
  if (!Number.isFinite(startMs)) return 0;
  if (row.endedAt) {
    return Math.max(0, Math.round((row.endedAt.getTime() - startMs) / 1000));
  }
  if (row.status === 'active') {
    return Math.max(0, Math.round((nowMs - startMs) / 1000));
  }
  return 0;
}

function csvCell(value: string | number | boolean | null | undefined): string {
  const raw = value === null || value === undefined ? '' : String(value);
  // Protect Excel/Calc against formula injection
  const safe = /^[=+\-@\t\r]/.test(raw) ? `'${raw}` : raw;
  return `"${safe.replace(/"/g, '""')}"`;
}

function formatDurationRu(totalSec: number): string {
  const s = Math.max(0, Math.round(totalSec));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  if (h > 0) return `${h}:${pad2(m)}:${pad2(sec)}`;
  return `${m}:${pad2(sec)}`;
}

function resolveMedian(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid];
  return Math.round((sorted[mid - 1] + sorted[mid]) / 2);
}

async function queryAndAggregateActivity(params: {
  ownerUid: string;
  canViewAll: boolean;
  viewerUsername: string;
  requestedScope: ActivityScope;
  granularity: ActivityGranularity;
  range: ActivityRange;
  operatorFilter: string;
  deviceFilter: string;
  transportFilter: ActivityTransportFilter;
}) {
  const now = new Date();
  const nowMs = now.getTime();
  const effectiveScope: ActivityScope =
    params.canViewAll && params.requestedScope === 'all' ? 'all' : 'self';
  const fromDate = getRangeStart(params.range, now);

  // Base conditions: workspace isolation + optional date range + forced self scope for non-admins
  const baseConditions = [eq(remoteSessions.ownerUid, params.ownerUid)];
  if (fromDate) {
    baseConditions.push(gte(remoteSessions.createdAt, fromDate));
  }
  if (effectiveScope === 'self') {
    baseConditions.push(
      sql`lower(${remoteSessions.operatorUsername}) = ${params.viewerUsername.toLowerCase()}`
    );
  }

  // Pull base rows (bounded for safety) to build both filterOptions and aggregates consistently
  const baseRows = await db
    .select({
      sessionId: remoteSessions.sessionId,
      operatorUsername: remoteSessions.operatorUsername,
      operatorDisplayName: remoteSessions.operatorDisplayName,
      deviceCode: remoteSessions.deviceCode,
      hostname: remoteSessions.hostname,
      ipAddress: remoteSessions.ipAddress,
      transport: remoteSessions.transport,
      status: remoteSessions.status,
      canControl: remoteSessions.canControl,
      bytesTransferred: remoteSessions.bytesTransferred,
      endReason: remoteSessions.endReason,
      startedAt: remoteSessions.startedAt,
      endedAt: remoteSessions.endedAt,
      createdAt: remoteSessions.createdAt,
    })
    .from(remoteSessions)
    .where(and(...baseConditions))
    .orderBy(desc(remoteSessions.createdAt), desc(remoteSessions.id))
    .limit(10000);

  // Collect filter options from base scope
  const operatorOptMap = new Map<string, string>();
  const deviceOptMap = new Map<string, string>();
  for (const r of baseRows) {
    if (effectiveScope === 'all') {
      const key = r.operatorUsername.toLowerCase();
      if (!operatorOptMap.has(key)) {
        operatorOptMap.set(key, r.operatorDisplayName || r.operatorUsername);
      }
    }
    if (!deviceOptMap.has(r.deviceCode)) {
      deviceOptMap.set(r.deviceCode, r.hostname || r.deviceCode);
    }
  }

  const effectiveOperatorFilter =
    effectiveScope === 'all' ? params.operatorFilter.toLowerCase() : '';
  const deviceFilterLower = params.deviceFilter.toLowerCase();

  const rows = baseRows.filter((r) => {
    if (
      effectiveOperatorFilter &&
      r.operatorUsername.toLowerCase() !== effectiveOperatorFilter
    ) {
      return false;
    }
    if (
      deviceFilterLower &&
      r.deviceCode.toLowerCase() !== deviceFilterLower &&
      r.hostname.toLowerCase() !== deviceFilterLower
    ) {
      return false;
    }
    if (params.transportFilter !== 'all' && r.transport !== params.transportFilter) {
      return false;
    }
    return true;
  });

  // Summary accumulators
  let completedSessions = 0;
  let activeSessions = 0;
  let deniedSessions = 0;
  let expiredSessions = 0;
  let totalDurationSec = 0;
  let maxDurationSec = 0;
  let totalBytesTransferred = 0;
  let webSessions = 0;
  let webDurationSec = 0;
  let desktopSessions = 0;
  let desktopDurationSec = 0;
  let controlSessions = 0;
  let controlDurationSec = 0;
  let viewOnlySessions = 0;
  let viewOnlyDurationSec = 0;
  const durations: number[] = [];
  const uniqueUserSet = new Set<string>();
  const uniqueDeviceSet = new Set<string>();

  // Timeline buckets (zero-filled across selected range)
  const timelineMap = new Map<
    string,
    {
      bucketKey: string;
      label: string;
      sessions: number;
      completedSessions: number;
      deniedSessions: number;
      totalDurationSec: number;
      webSessions: number;
      desktopSessions: number;
    }
  >();

  let earliestBucketDate: Date | null = fromDate ? new Date(fromDate) : null;
  if (!earliestBucketDate && rows.length > 0) {
    earliestBucketDate = rows[rows.length - 1].createdAt;
  }
  if (!earliestBucketDate) {
    earliestBucketDate = getRangeStart('30d', now)!;
  }

  let cursor =
    params.granularity === 'day'
      ? startOfDay(earliestBucketDate)
      : params.granularity === 'week'
        ? startOfIsoWeek(earliestBucketDate)
        : startOfMonth(earliestBucketDate);

  const endCursor =
    params.granularity === 'day'
      ? startOfDay(now)
      : params.granularity === 'week'
        ? startOfIsoWeek(now)
        : startOfMonth(now);

  // Guard against overly huge day ranges when range='all'
  const MAX_BUCKETS = 366;
  let createdBuckets = 0;
  if (params.range === 'all' && params.granularity === 'day') {
    const minDay = new Date(endCursor.getTime());
    minDay.setDate(minDay.getDate() - 89);
    if (cursor < minDay) cursor = minDay;
  }

  while (cursor <= endCursor && createdBuckets < MAX_BUCKETS) {
    const key = getBucketKey(cursor, params.granularity);
    if (!timelineMap.has(key)) {
      timelineMap.set(key, {
        bucketKey: key,
        label: getBucketLabel(cursor, params.granularity),
        sessions: 0,
        completedSessions: 0,
        deniedSessions: 0,
        totalDurationSec: 0,
        webSessions: 0,
        desktopSessions: 0,
      });
      createdBuckets++;
    }
    cursor = advanceBucket(cursor, params.granularity);
  }

  const deviceMap = new Map<
    string,
    {
      deviceCode: string;
      hostname: string;
      ipAddress: string;
      sessions: number;
      users: Set<string>;
      totalDurationSec: number;
      bytesTransferred: number;
      lastSessionAt: string;
    }
  >();

  const operatorMap = new Map<
    string,
    {
      username: string;
      displayName: string;
      sessions: number;
      deniedSessions: number;
      devices: Set<string>;
      totalDurationSec: number;
      webSessions: number;
      desktopSessions: number;
      lastSessionAt: string;
    }
  >();

  const byWeekday = WEEKDAY_LABELS_RU.map((label, idx) => ({
    weekday: idx, // 0=Mon..6=Sun
    label,
    sessions: 0,
    totalDurationSec: 0,
  }));

  const byHour = Array.from({ length: 24 }, (_, hour) => ({
    hour,
    sessions: 0,
    totalDurationSec: 0,
  }));

  for (const r of rows) {
    const refDate = r.startedAt ?? r.createdAt;
    const durationSec = computeSessionDurationSec(r, nowMs);
    const bytes = Math.max(0, Number(r.bytesTransferred) || 0);

    if (r.status === 'closed') completedSessions++;
    else if (r.status === 'active') activeSessions++;
    else if (r.status === 'denied') deniedSessions++;
    else if (r.status === 'expired') expiredSessions++;

    totalBytesTransferred += bytes;
    uniqueUserSet.add(r.operatorUsername.toLowerCase());
    uniqueDeviceSet.add(r.deviceCode);

    if (durationSec > 0) {
      totalDurationSec += durationSec;
      durations.push(durationSec);
      if (durationSec > maxDurationSec) maxDurationSec = durationSec;
    }

    if (r.transport === 'desktop') {
      desktopSessions++;
      desktopDurationSec += durationSec;
    } else {
      webSessions++;
      webDurationSec += durationSec;
    }

    if (r.canControl) {
      controlSessions++;
      controlDurationSec += durationSec;
    } else {
      viewOnlySessions++;
      viewOnlyDurationSec += durationSec;
    }

    // Timeline bucket
    const bKey = getBucketKey(refDate, params.granularity);
    let bucket = timelineMap.get(bKey);
    if (!bucket) {
      const bStart =
        params.granularity === 'day'
          ? startOfDay(refDate)
          : params.granularity === 'week'
            ? startOfIsoWeek(refDate)
            : startOfMonth(refDate);
      bucket = {
        bucketKey: bKey,
        label: getBucketLabel(bStart, params.granularity),
        sessions: 0,
        completedSessions: 0,
        deniedSessions: 0,
        totalDurationSec: 0,
        webSessions: 0,
        desktopSessions: 0,
      };
      timelineMap.set(bKey, bucket);
    }
    bucket.sessions++;
    if (r.status === 'closed') bucket.completedSessions++;
    if (r.status === 'denied') bucket.deniedSessions++;
    bucket.totalDurationSec += durationSec;
    if (r.transport === 'desktop') bucket.desktopSessions++;
    else bucket.webSessions++;

    // Weekday & Hour (0=Mon..6=Sun)
    const jsDay = refDate.getDay();
    const monIdx = jsDay === 0 ? 6 : jsDay - 1;
    byWeekday[monIdx].sessions++;
    byWeekday[monIdx].totalDurationSec += durationSec;

    const hr = refDate.getHours();
    byHour[hr].sessions++;
    byHour[hr].totalDurationSec += durationSec;

    // Device breakdown
    let devEntry = deviceMap.get(r.deviceCode);
    if (!devEntry) {
      devEntry = {
        deviceCode: r.deviceCode,
        hostname: r.hostname || r.deviceCode,
        ipAddress: r.ipAddress,
        sessions: 0,
        users: new Set(),
        totalDurationSec: 0,
        bytesTransferred: 0,
        lastSessionAt: refDate.toISOString(),
      };
      deviceMap.set(r.deviceCode, devEntry);
    }
    devEntry.sessions++;
    devEntry.users.add(r.operatorUsername.toLowerCase());
    devEntry.totalDurationSec += durationSec;
    devEntry.bytesTransferred += bytes;
    if (refDate.toISOString() > devEntry.lastSessionAt) {
      devEntry.lastSessionAt = refDate.toISOString();
    }

    // Operator breakdown (only in admin scope='all')
    if (effectiveScope === 'all') {
      const opKey = r.operatorUsername.toLowerCase();
      let opEntry = operatorMap.get(opKey);
      if (!opEntry) {
        opEntry = {
          username: r.operatorUsername,
          displayName: r.operatorDisplayName || r.operatorUsername,
          sessions: 0,
          deniedSessions: 0,
          devices: new Set(),
          totalDurationSec: 0,
          webSessions: 0,
          desktopSessions: 0,
          lastSessionAt: refDate.toISOString(),
        };
        operatorMap.set(opKey, opEntry);
      }
      opEntry.sessions++;
      if (r.status === 'denied') opEntry.deniedSessions++;
      opEntry.devices.add(r.deviceCode);
      opEntry.totalDurationSec += durationSec;
      if (r.transport === 'desktop') opEntry.desktopSessions++;
      else opEntry.webSessions++;
      if (refDate.toISOString() > opEntry.lastSessionAt) {
        opEntry.lastSessionAt = refDate.toISOString();
      }
    }
  }

  const timeline = Array.from(timelineMap.values())
    .sort((a, b) => a.bucketKey.localeCompare(b.bucketKey))
    .map((b) => ({
      ...b,
      avgDurationSec:
        b.completedSessions > 0
          ? Math.round(b.totalDurationSec / b.completedSessions)
          : b.sessions > 0
            ? Math.round(b.totalDurationSec / b.sessions)
            : 0,
    }));

  const byDevice = Array.from(deviceMap.values())
    .map((d) => ({
      deviceCode: d.deviceCode,
      hostname: d.hostname,
      ipAddress: d.ipAddress,
      sessions: d.sessions,
      uniqueUsers: d.users.size,
      totalDurationSec: d.totalDurationSec,
      avgDurationSec: d.sessions > 0 ? Math.round(d.totalDurationSec / d.sessions) : 0,
      bytesTransferred: d.bytesTransferred,
      lastSessionAt: d.lastSessionAt,
    }))
    .sort((a, b) => b.totalDurationSec - a.totalDurationSec || b.sessions - a.sessions);

  const byOperator =
    effectiveScope === 'all'
      ? Array.from(operatorMap.values())
          .map((o) => ({
            username: o.username,
            displayName: o.displayName,
            sessions: o.sessions,
            deniedSessions: o.deniedSessions,
            uniqueDevices: o.devices.size,
            totalDurationSec: o.totalDurationSec,
            avgDurationSec:
              o.sessions > 0 ? Math.round(o.totalDurationSec / o.sessions) : 0,
            webSessions: o.webSessions,
            desktopSessions: o.desktopSessions,
            lastSessionAt: o.lastSessionAt,
          }))
          .sort(
            (a, b) => b.totalDurationSec - a.totalDurationSec || b.sessions - a.sessions
          )
      : [];

  let peakHour: number | null = null;
  let peakHourCount = 0;
  for (const h of byHour) {
    if (h.sessions > peakHourCount) {
      peakHourCount = h.sessions;
      peakHour = h.hour;
    }
  }

  const avgDurationSec =
    durations.length > 0 ? Math.round(totalDurationSec / durations.length) : 0;
  const medianDurationSec = resolveMedian(durations);

  const recentSessions = rows.slice(0, 50).map((r) => ({
    sessionId: r.sessionId,
    operatorUsername: r.operatorUsername,
    operatorDisplayName: r.operatorDisplayName || r.operatorUsername,
    deviceCode: r.deviceCode,
    hostname: r.hostname || r.deviceCode,
    ipAddress: r.ipAddress,
    transport: r.transport as 'web' | 'desktop',
    status: r.status,
    canControl: r.canControl,
    durationSec: computeSessionDurationSec(r, nowMs),
    bytesTransferred: Math.max(0, Number(r.bytesTransferred) || 0),
    startedAt: r.startedAt ? r.startedAt.toISOString() : null,
    endedAt: r.endedAt ? r.endedAt.toISOString() : null,
    createdAt: r.createdAt.toISOString(),
    endReason: r.endReason,
  }));

  const filterOperators =
    effectiveScope === 'all'
      ? Array.from(operatorOptMap.entries())
          .map(([username, displayName]) => ({ username, displayName }))
          .sort((a, b) => a.displayName.localeCompare(b.displayName, 'ru'))
      : [];

  const filterDevices = Array.from(deviceOptMap.entries())
    .map(([deviceCode, hostname]) => ({ deviceCode, hostname }))
    .sort((a, b) => a.hostname.localeCompare(b.hostname, 'ru'));

  return {
    meta: {
      scope: effectiveScope,
      canViewAll: params.canViewAll,
      granularity: params.granularity,
      range: params.range,
      fromIso: fromDate ? fromDate.toISOString() : null,
      toIso: now.toISOString(),
      operatorFilter: effectiveOperatorFilter,
      deviceFilter: params.deviceFilter,
      transportFilter: params.transportFilter,
    },
    summary: {
      totalSessions: rows.length,
      completedSessions,
      activeSessions,
      deniedSessions,
      expiredSessions,
      totalDurationSec,
      avgDurationSec,
      medianDurationSec,
      maxDurationSec,
      uniqueUsers: uniqueUserSet.size,
      uniqueDevices: uniqueDeviceSet.size,
      webSessions,
      desktopSessions,
      controlSessions,
      viewOnlySessions,
      totalBytesTransferred,
      peakHour,
    },
    timeline,
    byDevice,
    byOperator,
    byWeekday,
    byHour,
    byTransport: {
      web: { sessions: webSessions, totalDurationSec: webDurationSec },
      desktop: { sessions: desktopSessions, totalDurationSec: desktopDurationSec },
    },
    byAccessMode: {
      control: { sessions: controlSessions, totalDurationSec: controlDurationSec },
      viewOnly: { sessions: viewOnlySessions, totalDurationSec: viewOnlyDurationSec },
    },
    recentSessions,
    filterOptions: {
      operators: filterOperators,
      devices: filterDevices,
    },
    exportRows: rows.map((r) => ({
      createdAt: r.createdAt.toISOString(),
      startedAt: r.startedAt ? r.startedAt.toISOString() : '',
      endedAt: r.endedAt ? r.endedAt.toISOString() : '',
      durationSec: computeSessionDurationSec(r, nowMs),
      operatorUsername: r.operatorUsername,
      operatorDisplayName: r.operatorDisplayName || r.operatorUsername,
      deviceCode: r.deviceCode,
      hostname: r.hostname || r.deviceCode,
      ipAddress: r.ipAddress,
      transport: r.transport,
      canControl: r.canControl,
      status: r.status,
      bytesTransferred: Math.max(0, Number(r.bytesTransferred) || 0),
      endReason: r.endReason,
    })),
  };
}

export function createActivityRouter() {
  const router = Router();

  router.get('/', requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const s = req.session!;
      const canViewAll = isAdminSession(s);
      const rawScope = req.query.scope;
      const requestedScope: ActivityScope =
        rawScope === undefined ? (canViewAll ? 'all' : 'self') : parseScope(rawScope);

      if (requestedScope === 'all' && !canViewAll) {
        res.status(403).json({
          error: 'Общий дашборд активности доступен только администраторам.',
        });
        return;
      }

      const data = await queryAndAggregateActivity({
        ownerUid: s.ownerUid,
        canViewAll,
        viewerUsername: s.username,
        requestedScope,
        granularity: parseGranularity(req.query.granularity),
        range: parseRange(req.query.range),
        operatorFilter: cleanStr(req.query.operator, 64),
        deviceFilter: cleanStr(req.query.device, 80),
        transportFilter: parseTransport(req.query.transport),
      });

      const { exportRows: _omit, ...payload } = data;
      res.json(payload);
    } catch (error) {
      console.error('GET /api/activity error:', error);
      res.status(500).json({ error: 'Не удалось сформировать дашборд активности.' });
    }
  });

  router.get('/sessions', requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const s = req.session!;
      const canViewAll = isAdminSession(s);
      const rawScope = req.query.scope;
      const requestedScope: ActivityScope =
        rawScope === undefined ? (canViewAll ? 'all' : 'self') : parseScope(rawScope);

      if (requestedScope === 'all' && !canViewAll) {
        res.status(403).json({
          error: 'Общая история сеансов доступна только администраторам.',
        });
        return;
      }

      const rawLimit = Number(req.query.limit);
      const rawOffset = Number(req.query.offset);
      const limit = Number.isFinite(rawLimit)
        ? Math.max(1, Math.min(200, Math.floor(rawLimit)))
        : 50;
      const offset = Number.isFinite(rawOffset)
        ? Math.max(0, Math.floor(rawOffset))
        : 0;

      const now = new Date();
      const nowMs = now.getTime();
      const effectiveScope: ActivityScope =
        canViewAll && requestedScope === 'all' ? 'all' : 'self';
      const range = parseRange(req.query.range);
      const fromDate = getRangeStart(range, now);
      const operatorFilter =
        effectiveScope === 'all' ? cleanStr(req.query.operator, 64).toLowerCase() : '';
      const deviceFilter = cleanStr(req.query.device, 80).toLowerCase();
      const transportFilter = parseTransport(req.query.transport);

      const conditions = [eq(remoteSessions.ownerUid, s.ownerUid)];
      if (fromDate) {
        conditions.push(gte(remoteSessions.createdAt, fromDate));
      }
      if (effectiveScope === 'self') {
        conditions.push(
          sql`lower(${remoteSessions.operatorUsername}) = ${s.username.toLowerCase()}`
        );
      }
      if (operatorFilter) {
        conditions.push(sql`lower(${remoteSessions.operatorUsername}) = ${operatorFilter}`);
      }
      if (deviceFilter) {
        conditions.push(
          sql`(lower(${remoteSessions.deviceCode}) = ${deviceFilter} OR lower(${remoteSessions.hostname}) = ${deviceFilter})`
        );
      }
      if (transportFilter !== 'all') {
        conditions.push(eq(remoteSessions.transport, transportFilter));
      }

      const whereClause = and(...conditions);

      const [pageRows, countRows] = await Promise.all([
        db
          .select({
            sessionId: remoteSessions.sessionId,
            operatorUsername: remoteSessions.operatorUsername,
            operatorDisplayName: remoteSessions.operatorDisplayName,
            deviceCode: remoteSessions.deviceCode,
            hostname: remoteSessions.hostname,
            ipAddress: remoteSessions.ipAddress,
            transport: remoteSessions.transport,
            status: remoteSessions.status,
            canControl: remoteSessions.canControl,
            bytesTransferred: remoteSessions.bytesTransferred,
            endReason: remoteSessions.endReason,
            startedAt: remoteSessions.startedAt,
            endedAt: remoteSessions.endedAt,
            createdAt: remoteSessions.createdAt,
          })
          .from(remoteSessions)
          .where(whereClause)
          .orderBy(desc(remoteSessions.createdAt), desc(remoteSessions.id))
          .limit(limit)
          .offset(offset),
        db
          .select({ count: sql<number>`count(*)::int` })
          .from(remoteSessions)
          .where(whereClause),
      ]);

      const total = Number(countRows[0]?.count ?? 0);
      const sessions = pageRows.map((r) => ({
        sessionId: r.sessionId,
        operatorUsername: r.operatorUsername,
        operatorDisplayName: r.operatorDisplayName || r.operatorUsername,
        deviceCode: r.deviceCode,
        hostname: r.hostname || r.deviceCode,
        ipAddress: r.ipAddress,
        transport: r.transport as 'web' | 'desktop',
        status: r.status,
        canControl: r.canControl,
        durationSec: computeSessionDurationSec(r, nowMs),
        bytesTransferred: Math.max(0, Number(r.bytesTransferred) || 0),
        startedAt: r.startedAt ? r.startedAt.toISOString() : null,
        endedAt: r.endedAt ? r.endedAt.toISOString() : null,
        createdAt: r.createdAt.toISOString(),
        endReason: r.endReason,
      }));

      res.json({
        sessions,
        total,
        offset,
        limit,
        hasMore: offset + sessions.length < total,
      });
    } catch (error) {
      console.error('GET /api/activity/sessions error:', error);
      res.status(500).json({ error: 'Не удалось загрузить историю сеансов.' });
    }
  });

  router.get('/export', requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const s = req.session!;
      const canViewAll = isAdminSession(s);
      const rawScope = req.query.scope;
      const requestedScope: ActivityScope =
        rawScope === undefined ? (canViewAll ? 'all' : 'self') : parseScope(rawScope);

      if (requestedScope === 'all' && !canViewAll) {
        res.status(403).json({
          error: 'Экспорт общей активности доступен только администраторам.',
        });
        return;
      }

      const data = await queryAndAggregateActivity({
        ownerUid: s.ownerUid,
        canViewAll,
        viewerUsername: s.username,
        requestedScope,
        granularity: parseGranularity(req.query.granularity),
        range: parseRange(req.query.range),
        operatorFilter: cleanStr(req.query.operator, 64),
        deviceFilter: cleanStr(req.query.device, 80),
        transportFilter: parseTransport(req.query.transport),
      });

      const header = [
        'Создан',
        'Начало',
        'Окончание',
        'Длительность (ч:м:с)',
        'Длительность (сек)',
        'Логин оператора',
        'ФИО оператора',
        'ID ПК',
        'Имя хоста',
        'IP-адрес',
        'Клиент',
        'Режим',
        'Статус',
        'Трафик (КБ)',
        'Причина завершения',
      ].map(csvCell);

      const lines = [header.join(';')];
      for (const r of data.exportRows) {
        lines.push(
          [
            r.createdAt,
            r.startedAt,
            r.endedAt,
            formatDurationRu(r.durationSec),
            r.durationSec,
            r.operatorUsername,
            r.operatorDisplayName,
            r.deviceCode,
            r.hostname,
            r.ipAddress,
            r.transport === 'desktop' ? 'Десктоп' : 'Веб',
            r.canControl ? 'Управление' : 'Просмотр',
            r.status,
            Math.round(r.bytesTransferred / 1024),
            r.endReason,
          ]
            .map(csvCell)
            .join(';')
        );
      }

      const filename =
        data.meta.scope === 'all'
          ? `deskport-activity-all-${data.meta.range}.csv`
          : `deskport-activity-${s.username}-${data.meta.range}.csv`;

      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
      // UTF-8 BOM for proper Cyrillic opening in Excel
      res.send('\uFEFF' + lines.join('\r\n'));
    } catch (error) {
      console.error('GET /api/activity/export error:', error);
      res.status(500).json({ error: 'Не удалось выгрузить CSV-отчёт активности.' });
    }
  });

  return router;
}

export type ActivityRequest = Request;
