import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Clock,
  Download,
  FilterX,
  RefreshCw,
} from 'lucide-react';
import { api } from '../lib/api.ts';
import type {
  ActivityGranularity,
  ActivityRange,
  ActivityRecentSession,
  ActivityResponse,
  ActivityScope,
  ActivityTransportFilter,
  SessionUser,
} from '../types.ts';
import { ListAutoLoadFooter } from './ListAutoLoad.tsx';
import {
  HourlyStripChart,
  RankedBarList,
  SplitShareBar,
  TimelineBarChart,
  TimelineMetric,
  WeekdayBarChart,
  formatBytesCompact,
  formatDurationClock,
  formatDurationCompact,
} from './ActivityCharts.tsx';

interface ActivityDashboardProps {
  user: SessionUser;
  initialScope?: ActivityScope;
}

const GRANULARITY_OPTIONS: Array<{ value: ActivityGranularity; label: string }> = [
  { value: 'day', label: 'По дням' },
  { value: 'week', label: 'По неделям' },
  { value: 'month', label: 'По месяцам' },
];

const RANGE_OPTIONS: Array<{ value: ActivityRange; label: string }> = [
  { value: '7d', label: '7 дней' },
  { value: '30d', label: '30 дней' },
  { value: '90d', label: '90 дней' },
  { value: '365d', label: 'Год' },
  { value: 'all', label: 'Всё время' },
];

const TRANSPORT_OPTIONS: Array<{ value: ActivityTransportFilter; label: string }> = [
  { value: 'all', label: 'Все клиенты' },
  { value: 'desktop', label: 'Десктоп' },
  { value: 'web', label: 'Веб' },
];

const STATUS_META: Record<string, { label: string; className: string }> = {
  active: { label: 'Активна', className: 'text-emerald-700 font-medium' },
  closed: { label: 'Завершена', className: 'text-slate-600' },
  denied: { label: 'Отказ', className: 'text-red-700 font-medium' },
  expired: { label: 'Истекла', className: 'text-amber-700' },
  ticket_issued: { label: 'Билет выдан', className: 'text-amber-700' },
  proxy_connecting: { label: 'Подключение', className: 'text-amber-700' },
  awaiting_approval: { label: 'Ожидает подтверждения', className: 'text-amber-700' },
};

function formatDateTimeRu(iso: string | null): string {
  if (!iso) return '—';
  try {
    return new Date(iso).toLocaleString('ru-RU', {
      day: '2-digit',
      month: '2-digit',
      year: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return iso;
  }
}

function pad2(n: number): string {
  return n < 10 ? `0${n}` : `${n}`;
}

export function ActivityDashboard({ user, initialScope }: ActivityDashboardProps) {
  const isAdmin =
    user.accountType === 'console_admin' ||
    user.accountType === 'env_admin' ||
    user.role === 'admin';

  const [scope, setScope] = useState<ActivityScope>(
    isAdmin ? initialScope ?? 'all' : 'self'
  );
  const [granularity, setGranularity] = useState<ActivityGranularity>('day');
  const [range, setRange] = useState<ActivityRange>('30d');
  const [transport, setTransport] = useState<ActivityTransportFilter>('all');
  const [deviceFilter, setDeviceFilter] = useState<string>('');
  const [operatorFilter, setOperatorFilter] = useState<string>('');
  const [metric, setMetric] = useState<TimelineMetric>('sessions');

  const [data, setData] = useState<ActivityResponse | null>(null);
  const [sessionsList, setSessionsList] = useState<ActivityRecentSession[]>([]);
  const [sessionsTotal, setSessionsTotal] = useState(0);
  const [sessionsHasMore, setSessionsHasMore] = useState(false);
  const [sessionsLoadingMore, setSessionsLoadingMore] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [exporting, setExporting] = useState(false);

  const sessionsScrollRef = useRef<HTMLDivElement | null>(null);
  const sessionsSentinelRef = useRef<HTMLDivElement | null>(null);
  const sessionsSeqRef = useRef(0);

  const loadActivity = useCallback(async () => {
    const seq = ++sessionsSeqRef.current;
    setLoading(true);
    setError(null);
    try {
      const response = await api.getActivity({
        scope: isAdmin ? scope : 'self',
        granularity,
        range,
        transport,
        device: deviceFilter || undefined,
        operator: isAdmin && scope === 'all' && operatorFilter ? operatorFilter : undefined,
      });
      if (seq !== sessionsSeqRef.current) return;
      setData(response);
      setSessionsList(response.recentSessions);
      setSessionsTotal(response.summary.totalSessions);
      setSessionsHasMore(response.recentSessions.length < response.summary.totalSessions);
      if (sessionsScrollRef.current) {
        sessionsScrollRef.current.scrollTop = 0;
      }
    } catch (err) {
      if (seq !== sessionsSeqRef.current) return;
      setError(
        err instanceof Error
          ? err.message
          : 'Не удалось загрузить статистику активности.'
      );
    } finally {
      if (seq === sessionsSeqRef.current) {
        setLoading(false);
      }
    }
  }, [isAdmin, scope, granularity, range, transport, deviceFilter, operatorFilter]);

  useEffect(() => {
    loadActivity();
  }, [loadActivity]);

  const loadMoreSessions = useCallback(async () => {
    if (loading || sessionsLoadingMore || !sessionsHasMore) return;
    const seq = sessionsSeqRef.current;
    setSessionsLoadingMore(true);
    try {
      const page = await api.getActivitySessions({
        scope: isAdmin ? scope : 'self',
        range,
        transport,
        device: deviceFilter || undefined,
        operator: isAdmin && scope === 'all' && operatorFilter ? operatorFilter : undefined,
        limit: 50,
        offset: sessionsList.length,
      });
      if (seq !== sessionsSeqRef.current) return;
      setSessionsList((prev) => {
        const seen = new Set(prev.map((s) => s.sessionId));
        return [...prev, ...page.sessions.filter((s) => !seen.has(s.sessionId))];
      });
      setSessionsTotal(page.total);
      setSessionsHasMore(page.hasMore);
    } catch (err) {
      if (seq !== sessionsSeqRef.current) return;
      setError(
        err instanceof Error
          ? err.message
          : 'Не удалось догрузить историю сеансов.'
      );
    } finally {
      if (seq === sessionsSeqRef.current) {
        setSessionsLoadingMore(false);
      }
    }
  }, [
    loading,
    sessionsLoadingMore,
    sessionsHasMore,
    sessionsList.length,
    isAdmin,
    scope,
    range,
    transport,
    deviceFilter,
    operatorFilter,
  ]);

  useEffect(() => {
    const sentinel = sessionsSentinelRef.current;
    const root = sessionsScrollRef.current;
    if (!sentinel || !sessionsHasMore || loading || sessionsLoadingMore) return;

    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          void loadMoreSessions();
        }
      },
      {
        root: root ?? null,
        rootMargin: '160px 0px',
        threshold: 0,
      }
    );

    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [sessionsHasMore, loading, sessionsLoadingMore, loadMoreSessions]);

  function handleScopeChange(nextScope: ActivityScope) {
    if (!isAdmin || nextScope === scope) return;
    setScope(nextScope);
    if (nextScope === 'self') {
      setOperatorFilter('');
    }
  }

  function handleRangeChange(nextRange: ActivityRange) {
    setRange(nextRange);
    // Sensible default granularity when switching to wide windows
    if (nextRange === '7d' || nextRange === '30d') {
      if (granularity === 'month') setGranularity('day');
    } else if (nextRange === '365d' && granularity === 'day') {
      setGranularity('month');
    } else if (nextRange === 'all' && granularity === 'day') {
      setGranularity('month');
    }
  }

  function handleResetFilters() {
    setTransport('all');
    setDeviceFilter('');
    setOperatorFilter('');
  }

  async function handleExportCsv() {
    setExporting(true);
    setError(null);
    try {
      const { blob, filename } = await api.downloadActivityCsv({
        scope: isAdmin ? scope : 'self',
        granularity,
        range,
        transport,
        device: deviceFilter || undefined,
        operator: isAdmin && scope === 'all' && operatorFilter ? operatorFilter : undefined,
      });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } catch (err) {
      setError(
        err instanceof Error ? err.message : 'Не удалось выгрузить CSV-отчёт.'
      );
    } finally {
      setExporting(false);
    }
  }

  const hasActiveFilters =
    transport !== 'all' || Boolean(deviceFilter) || Boolean(operatorFilter);

  const deviceItems = useMemo(() => {
    if (!data) return [];
    return data.byDevice.slice(0, 8).map((d) => ({
      key: d.deviceCode,
      title: d.hostname || d.deviceCode,
      subtitle: `${d.deviceCode} · ${d.ipAddress}${
        scope === 'all' && d.uniqueUsers > 0 ? ` · ${d.uniqueUsers} опер.` : ''
      }`,
      value: metric === 'sessions' ? d.sessions : d.totalDurationSec,
      primaryLabel:
        metric === 'sessions'
          ? `${d.sessions} сеанс.`
          : formatDurationCompact(d.totalDurationSec),
      secondaryLabel:
        metric === 'sessions'
          ? formatDurationCompact(d.totalDurationSec)
          : `${d.sessions} сеанс. · ср. ${formatDurationCompact(d.avgDurationSec)}`,
      active: deviceFilter === d.deviceCode,
    }));
  }, [data, metric, scope, deviceFilter]);

  const operatorItems = useMemo(() => {
    if (!data || scope !== 'all') return [];
    return data.byOperator.slice(0, 8).map((o) => ({
      key: o.username,
      title: o.displayName || o.username,
      subtitle: `${o.username} · ${o.uniqueDevices} ПК`,
      value: metric === 'sessions' ? o.sessions : o.totalDurationSec,
      primaryLabel:
        metric === 'sessions'
          ? `${o.sessions} сеанс.`
          : formatDurationCompact(o.totalDurationSec),
      secondaryLabel:
        metric === 'sessions'
          ? formatDurationCompact(o.totalDurationSec)
          : `${o.sessions} сеанс. · ср. ${formatDurationCompact(o.avgDurationSec)}`,
      active: operatorFilter.toLowerCase() === o.username.toLowerCase(),
    }));
  }, [data, metric, scope, operatorFilter]);

  const summary = data?.summary;
  const effectiveScope: ActivityScope = isAdmin ? scope : 'self';

  return (
    <div className="space-y-6">
      {/* Scope Header + Controls Bar */}
      <div className="flex flex-col gap-3 rounded-xl border border-slate-200 bg-white p-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-3">
            {isAdmin ? (
              <div
                role="tablist"
                aria-label="Режим аналитики"
                className="inline-flex rounded-lg border border-slate-200 bg-slate-50 p-0.5"
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={scope === 'all'}
                  onClick={() => handleScopeChange('all')}
                  className={`rounded-md px-3.5 py-1.5 text-xs font-semibold transition-colors whitespace-nowrap shrink-0 ${
                    scope === 'all'
                      ? 'bg-[#04254a] text-white shadow-sm'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  Общая активность
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={scope === 'self'}
                  onClick={() => handleScopeChange('self')}
                  className={`rounded-md px-3.5 py-1.5 text-xs font-semibold transition-colors whitespace-nowrap shrink-0 ${
                    scope === 'self'
                      ? 'bg-[#04254a] text-white shadow-sm'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  Моя активность
                </button>
              </div>
            ) : (
              <div>
                <h2 className="text-sm font-semibold text-slate-900">
                  Моя активность
                </h2>
                <p className="text-xs text-slate-500">
                  Персональная статистика подключений ({user.username})
                </p>
              </div>
            )}

            {/* Granularity */}
            <div className="inline-flex rounded-lg border border-slate-200 bg-slate-50 p-0.5">
              {GRANULARITY_OPTIONS.map((opt) => (
                <button
                  key={opt.value}
                  type="button"
                  onClick={() => setGranularity(opt.value)}
                  className={`rounded-md px-2.5 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
                    granularity === opt.value
                      ? 'bg-white text-[#04254a] shadow-sm'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={loadActivity}
              disabled={loading}
              className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50 whitespace-nowrap shrink-0"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
              Обновить
            </button>
            <button
              type="button"
              onClick={handleExportCsv}
              disabled={exporting || loading}
              className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-[#0a4c8d] bg-[#0a4c8d] px-3 text-xs font-medium text-white hover:bg-[#04254a] disabled:opacity-50 whitespace-nowrap shrink-0"
            >
              <Download className="h-3.5 w-3.5" />
              {exporting ? 'Выгрузка...' : 'Экспорт CSV'}
            </button>
          </div>
        </div>

        {/* Secondary filter row */}
        <div className="flex flex-wrap items-center gap-2 border-t border-slate-100 pt-3">
          {/* Range */}
          <div className="flex flex-wrap items-center gap-1">
            {RANGE_OPTIONS.map((opt) => (
              <button
                key={opt.value}
                type="button"
                onClick={() => handleRangeChange(opt.value)}
                className={`h-8 rounded-lg border px-2.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
                  range === opt.value
                    ? 'border-[#0052a5] bg-[#edf5fd] text-[#0052a5]'
                    : 'border-slate-200 bg-white text-slate-600 hover:bg-slate-50'
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>

          <div className="hidden h-5 w-px bg-slate-200 sm:block" aria-hidden="true" />

          {/* Transport select */}
          <select
            aria-label="Тип клиента"
            value={transport}
            onChange={(e) => setTransport(e.target.value as ActivityTransportFilter)}
            className="h-8 rounded-lg border border-slate-200 bg-white px-2.5 text-xs font-medium text-slate-700 focus:border-[#0052a5] focus:outline-none"
          >
            {TRANSPORT_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </select>

          {/* Device select */}
          <select
            aria-label="Фильтр по компьютеру"
            value={deviceFilter}
            onChange={(e) => setDeviceFilter(e.target.value)}
            className="h-8 max-w-[220px] rounded-lg border border-slate-200 bg-white px-2.5 text-xs font-medium text-slate-700 focus:border-[#0052a5] focus:outline-none"
          >
            <option value="">Все компьютеры</option>
            {(data?.filterOptions.devices ?? []).map((d) => (
              <option key={d.deviceCode} value={d.deviceCode}>
                {d.hostname} ({d.deviceCode})
              </option>
            ))}
          </select>

          {/* Operator select (admin all scope only) */}
          {isAdmin && effectiveScope === 'all' && (
            <select
              aria-label="Фильтр по пользователю"
              value={operatorFilter}
              onChange={(e) => setOperatorFilter(e.target.value)}
              className="h-8 max-w-[220px] rounded-lg border border-slate-200 bg-white px-2.5 text-xs font-medium text-slate-700 focus:border-[#0052a5] focus:outline-none"
            >
              <option value="">Все пользователи</option>
              {(data?.filterOptions.operators ?? []).map((op) => (
                <option key={op.username} value={op.username}>
                  {op.displayName} ({op.username})
                </option>
              ))}
            </select>
          )}

          {hasActiveFilters && (
            <button
              type="button"
              onClick={handleResetFilters}
              className="inline-flex h-8 items-center gap-1 rounded-lg border border-slate-200 bg-slate-50 px-2.5 text-xs font-medium text-slate-600 hover:bg-slate-100 hover:text-slate-900 whitespace-nowrap shrink-0"
            >
              <FilterX className="h-3.5 w-3.5" />
              Сбросить
            </button>
          )}
        </div>
      </div>

      {/* Error banner */}
      {error && (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800"
        >
          <span>{error}</span>
          <button
            type="button"
            onClick={loadActivity}
            className="rounded-lg border border-red-200 bg-white px-3 py-1 text-xs font-medium text-red-700 hover:bg-red-50 whitespace-nowrap"
          >
            Повторить
          </button>
        </div>
      )}

      {/* Loading skeleton */}
      {loading && !data ? (
        <div className="space-y-5" aria-label="Загрузка аналитики">
          <div className="grid grid-cols-1 divide-y divide-slate-200 rounded-xl border border-slate-200 bg-white sm:grid-cols-2 sm:divide-y-0 lg:grid-cols-4 lg:divide-x">
            {[0, 1, 2, 3].map((i) => (
              <div key={i} className="p-5 animate-pulse">
                <div className="h-3 w-28 rounded bg-slate-200" />
                <div className="mt-3 h-7 w-20 rounded bg-slate-200" />
                <div className="mt-2 h-3 w-36 rounded bg-slate-100" />
              </div>
            ))}
          </div>
          <div className="h-72 animate-pulse rounded-xl border border-slate-200 bg-white" />
          <div className="grid grid-cols-1 gap-5 lg:grid-cols-2">
            <div className="h-64 animate-pulse rounded-xl border border-slate-200 bg-white" />
            <div className="h-64 animate-pulse rounded-xl border border-slate-200 bg-white" />
          </div>
        </div>
      ) : data && summary ? (
        <div className={`space-y-6 transition-opacity ${loading ? 'opacity-60' : 'opacity-100'}`}>
          {/* 4-column flat structural KPI strip */}
          <div className="grid grid-cols-1 divide-y divide-slate-200 rounded-xl border border-slate-200 bg-white sm:grid-cols-2 sm:divide-y-0 lg:grid-cols-4 lg:divide-x">
            <div className="p-5">
              <div className="text-xs font-medium text-slate-500">Всего сеансов</div>
              <div className="mt-2 flex items-baseline justify-between gap-2">
                <span className="font-mono text-2xl font-bold tracking-tight text-slate-900 tabular-nums">
                  {summary.totalSessions}
                </span>
                {summary.activeSessions > 0 && (
                  <span className="font-mono text-xs font-medium text-emerald-700 tabular-nums whitespace-nowrap">
                    {summary.activeSessions} акт.
                  </span>
                )}
              </div>
              <div className="mt-1.5 font-mono text-[11px] text-slate-500 tabular-nums">
                Завершено: {summary.completedSessions} · Отказов: {summary.deniedSessions}
              </div>
            </div>

            <div className="p-5">
              <div className="text-xs font-medium text-slate-500">Общее время работы</div>
              <div className="mt-2 font-mono text-2xl font-bold tracking-tight text-slate-900 tabular-nums">
                {formatDurationCompact(summary.totalDurationSec)}
              </div>
              <div className="mt-1.5 font-mono text-[10.5px] text-slate-500 tabular-nums leading-snug">
                Ср. {formatDurationCompact(summary.avgDurationSec)} · Макс.{' '}
                {formatDurationCompact(summary.maxDurationSec)}
              </div>
            </div>

            <div className="p-5">
              <div className="text-xs font-medium text-slate-500">
                {effectiveScope === 'all' ? 'Охват (ПК / операторы)' : 'Подключённые ПК'}
              </div>
              <div className="mt-2 font-mono text-2xl font-bold tracking-tight text-slate-900 tabular-nums">
                {effectiveScope === 'all'
                  ? `${summary.uniqueDevices} / ${summary.uniqueUsers}`
                  : summary.uniqueDevices}
              </div>
              <div className="mt-1.5 font-mono text-[10.5px] text-slate-500 tabular-nums leading-snug">
                Медиана сеанса: {formatDurationCompact(summary.medianDurationSec)}
              </div>
            </div>

            <div className="p-5">
              <div className="text-xs font-medium text-slate-500">
                Клиенты и трафик
              </div>
              <div className="mt-2 font-mono text-2xl font-bold tracking-tight text-slate-900 tabular-nums">
                {formatBytesCompact(summary.totalBytesTransferred)}
              </div>
              <div className="mt-1.5 font-mono text-[10.5px] text-slate-500 tabular-nums leading-snug">
                Десктоп {summary.desktopSessions} · Веб {summary.webSessions}
                {summary.peakHour !== null ? ` · Пик ${pad2(summary.peakHour)}:00` : ''}
              </div>
            </div>
          </div>

          {/* Primary Timeline Chart */}
          <section className="rounded-xl border border-slate-200 bg-white">
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 px-5 py-4">
              <div>
                <h3 className="text-sm font-semibold text-slate-900">
                  {metric === 'sessions'
                    ? 'Количество сеансов во времени'
                    : 'Продолжительность сеансов во времени'}
                </h3>
                <p className="mt-0.5 text-xs text-slate-500">
                  {effectiveScope === 'all'
                    ? 'Сводная динамика всех пользователей консоли'
                    : 'Ваша личная динамика подключений'}
                </p>
              </div>

              <div className="flex flex-wrap items-center gap-4">
                {metric === 'sessions' && (
                  <div className="flex items-center gap-3 text-[11px] text-slate-600">
                    <span className="flex items-center gap-1.5">
                      <span className="inline-block h-2.5 w-2.5 rounded-xs bg-[#0a4c8d]" />
                      Десктоп
                    </span>
                    <span className="flex items-center gap-1.5">
                      <span className="inline-block h-2.5 w-2.5 rounded-xs bg-[#5ec2f2]" />
                      Веб
                    </span>
                  </div>
                )}

                <div className="inline-flex rounded-lg border border-slate-200 bg-slate-50 p-0.5">
                  <button
                    type="button"
                    onClick={() => setMetric('sessions')}
                    className={`rounded-md px-2.5 py-1 text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
                      metric === 'sessions'
                        ? 'bg-white text-[#04254a] shadow-sm'
                        : 'text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    Количество
                  </button>
                  <button
                    type="button"
                    onClick={() => setMetric('duration')}
                    className={`rounded-md px-2.5 py-1 text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
                      metric === 'duration'
                        ? 'bg-white text-[#04254a] shadow-sm'
                        : 'text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    Длительность
                  </button>
                </div>
              </div>
            </div>

            <div className="p-5">
              <TimelineBarChart points={data.timeline} metric={metric} />
            </div>
          </section>

          {/* Breakdown row: Devices + Operators (or Devices + Weekday/Hour for self scope) */}
          <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
            {/* Top Computers */}
            <section className="rounded-xl border border-slate-200 bg-white">
              <div className="flex items-center justify-between gap-2 border-b border-slate-200 px-5 py-4">
                <div>
                  <h3 className="text-sm font-semibold text-slate-900">
                    Активность по компьютерам
                  </h3>
                  <p className="mt-0.5 text-xs text-slate-500">
                    Нажмите на строку, чтобы отфильтровать по ПК
                  </p>
                </div>
                {deviceFilter && (
                  <button
                    type="button"
                    onClick={() => setDeviceFilter('')}
                    className="text-xs font-medium text-[#0052a5] hover:underline whitespace-nowrap shrink-0"
                  >
                    Сбросить ПК
                  </button>
                )}
              </div>
              <RankedBarList
                items={deviceItems}
                emptyText="Нет подключений к компьютерам за выбранный период."
                barColorClass="bg-[#0a4c8d]"
                onSelect={(code) =>
                  setDeviceFilter((prev) => (prev === code ? '' : code))
                }
              />
            </section>

            {/* Right column: Operators in admin 'all' mode, or Weekday + Hour in 'self' mode */}
            {effectiveScope === 'all' ? (
              <section className="rounded-xl border border-slate-200 bg-white">
                <div className="flex items-center justify-between gap-2 border-b border-slate-200 px-5 py-4">
                  <div>
                    <h3 className="text-sm font-semibold text-slate-900">
                      Активность по пользователям
                    </h3>
                    <p className="mt-0.5 text-xs text-slate-500">
                      Нажмите на строку, чтобы отфильтровать по оператору
                    </p>
                  </div>
                  {operatorFilter && (
                    <button
                      type="button"
                      onClick={() => setOperatorFilter('')}
                      className="text-xs font-medium text-[#0052a5] hover:underline whitespace-nowrap shrink-0"
                    >
                      Сбросить
                    </button>
                  )}
                </div>
                <RankedBarList
                  items={operatorItems}
                  emptyText="Нет активности пользователей за выбранный период."
                  barColorClass="bg-[#1187d4]"
                  onSelect={(username) =>
                    setOperatorFilter((prev) =>
                      prev.toLowerCase() === username.toLowerCase() ? '' : username
                    )
                  }
                />
              </section>
            ) : (
              <section className="rounded-xl border border-slate-200 bg-white">
                <div className="border-b border-slate-200 px-5 py-4">
                  <h3 className="text-sm font-semibold text-slate-900">
                    По дням недели
                  </h3>
                  <p className="mt-0.5 text-xs text-slate-500">
                    Распределение ваших сеансов (Пн–Вс)
                  </p>
                </div>
                <div className="p-5">
                  <WeekdayBarChart items={data.byWeekday} metric={metric} />
                </div>
              </section>
            )}
          </div>

          {/* Patterns Row: Weekday (all), Hourly Activity & Client/Mode Splits */}
          <div
            className={`grid grid-cols-1 gap-6 ${
              effectiveScope === 'all' ? 'lg:grid-cols-3' : 'lg:grid-cols-2'
            }`}
          >
            {effectiveScope === 'all' && (
              <section className="rounded-xl border border-slate-200 bg-white">
                <div className="border-b border-slate-200 px-5 py-4">
                  <h3 className="text-sm font-semibold text-slate-900">
                    По дням недели
                  </h3>
                  <p className="mt-0.5 text-xs text-slate-500">
                    Будни и выходные (Пн–Вс)
                  </p>
                </div>
                <div className="p-5">
                  <WeekdayBarChart items={data.byWeekday} metric={metric} />
                </div>
              </section>
            )}

            <section className="rounded-xl border border-slate-200 bg-white">
              <div className="flex items-center justify-between gap-2 border-b border-slate-200 px-5 py-4">
                <div>
                  <h3 className="text-sm font-semibold text-slate-900">
                    По часам суток
                  </h3>
                  <p className="mt-0.5 text-xs text-slate-500">
                    Когда чаще всего начинаются сеансы
                  </p>
                </div>
                {summary.peakHour !== null && (
                  <span className="inline-flex items-center gap-1 font-mono text-[11px] font-medium text-[#0052a5] tabular-nums whitespace-nowrap">
                    <Clock className="h-3.5 w-3.5" />
                    пик {pad2(summary.peakHour)}:00
                  </span>
                )}
              </div>
              <div className="p-5">
                <HourlyStripChart items={data.byHour} peakHour={summary.peakHour} />
              </div>
            </section>

            <section className="rounded-xl border border-slate-200 bg-white">
              <div className="border-b border-slate-200 px-5 py-4">
                <h3 className="text-sm font-semibold text-slate-900">
                  Клиенты и режимы
                </h3>
                <p className="mt-0.5 text-xs text-slate-500">
                  Соотношение способов подключения и прав
                </p>
              </div>
              <div className="space-y-5 p-5">
                <SplitShareBar
                  title="Способ подключения"
                  leftLabel="Десктоп"
                  leftCount={data.byTransport.desktop.sessions}
                  leftDurationSec={data.byTransport.desktop.totalDurationSec}
                  rightLabel="Веб"
                  rightCount={data.byTransport.web.sessions}
                  rightDurationSec={data.byTransport.web.totalDurationSec}
                />
                <div className="border-t border-slate-100 pt-4">
                  <SplitShareBar
                    title="Режим доступа"
                    leftLabel="Управление"
                    leftCount={data.byAccessMode.control.sessions}
                    leftDurationSec={data.byAccessMode.control.totalDurationSec}
                    rightLabel="Просмотр"
                    rightCount={data.byAccessMode.viewOnly.sessions}
                    rightDurationSec={data.byAccessMode.viewOnly.totalDurationSec}
                  />
                </div>
              </div>
            </section>
          </div>

          {/* Detailed Recent Sessions Table */}
          <section className="overflow-hidden rounded-xl border border-slate-200 bg-white">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 px-5 py-4">
              <div>
                <h3 className="text-sm font-semibold text-slate-900">
                  История сеансов
                </h3>
                <p className="mt-0.5 text-xs text-slate-500">
                  Показано {sessionsList.length} из {sessionsTotal} записей · прокрутите вниз для подзагрузки
                </p>
              </div>
            </div>
            <div ref={sessionsScrollRef} className="max-h-[520px] overflow-auto">
              <table className="w-full text-left text-sm">
                <thead className="sticky top-0 z-10 bg-slate-50 shadow-[0_1px_0_0_rgb(241_245_249)]">
                  <tr className="text-xs font-medium text-slate-500">
                    <th className="py-2.5 pl-4 pr-2.5 xl:pl-5 whitespace-nowrap">Начало</th>
                    {effectiveScope === 'all' && (
                      <th className="px-2.5 py-2.5 xl:px-3.5 whitespace-nowrap">Пользователь</th>
                    )}
                    <th className="px-2.5 py-2.5 xl:px-3.5 whitespace-nowrap">Компьютер</th>
                    <th className="px-2.5 py-2.5 xl:px-3.5 whitespace-nowrap">Клиент</th>
                    <th className="px-2.5 py-2.5 xl:px-3.5 whitespace-nowrap">Режим</th>
                    <th className="px-2.5 py-2.5 xl:px-3.5 whitespace-nowrap">Статус</th>
                    <th className="px-2.5 py-2.5 xl:px-3.5 text-right whitespace-nowrap">Время</th>
                    <th className="py-2.5 pl-2.5 pr-4 xl:pr-5 text-right whitespace-nowrap">Трафик</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {sessionsList.map((sess) => {
                    const st = STATUS_META[sess.status] ?? {
                      label: sess.status,
                      className: 'text-slate-600',
                    };
                    return (
                      <tr key={sess.sessionId} className="hover:bg-slate-50">
                        <td className="py-2.5 pl-4 pr-2.5 xl:pl-5 font-mono text-xs text-slate-600 tabular-nums whitespace-nowrap">
                          {formatDateTimeRu(sess.startedAt ?? sess.createdAt)}
                        </td>
                        {effectiveScope === 'all' && (
                          <td className="px-2.5 py-2.5 xl:px-3.5 whitespace-nowrap">
                            <div className="text-xs font-medium text-slate-900">
                              {sess.operatorDisplayName}
                            </div>
                            <div className="font-mono text-[10.5px] text-slate-400">
                              {sess.operatorUsername}
                            </div>
                          </td>
                        )}
                        <td className="px-2.5 py-2.5 xl:px-3.5 whitespace-nowrap">
                          <div className="text-xs font-medium text-slate-900">
                            {sess.hostname}
                          </div>
                          <div className="font-mono text-[10.5px] text-slate-400 tabular-nums">
                            {sess.deviceCode} · {sess.ipAddress}
                          </div>
                        </td>
                        <td className="px-2.5 py-2.5 xl:px-3.5 text-xs text-slate-700 whitespace-nowrap">
                          {sess.transport === 'desktop' ? 'Десктоп' : 'Веб'}
                        </td>
                        <td className="px-2.5 py-2.5 xl:px-3.5 text-xs text-slate-600 whitespace-nowrap">
                          {sess.canControl ? 'Управление' : 'Просмотр'}
                        </td>
                        <td className={`px-2.5 py-2.5 xl:px-3.5 text-xs whitespace-nowrap ${st.className}`}>
                          {st.label}
                        </td>
                        <td className="px-2.5 py-2.5 xl:px-3.5 text-right font-mono text-xs text-slate-800 tabular-nums whitespace-nowrap">
                          {sess.durationSec > 0 ? formatDurationClock(sess.durationSec) : '—'}
                        </td>
                        <td className="py-2.5 pl-2.5 pr-4 xl:pr-5 text-right font-mono text-xs text-slate-500 tabular-nums whitespace-nowrap">
                          {sess.bytesTransferred > 0
                            ? formatBytesCompact(sess.bytesTransferred)
                            : '—'}
                        </td>
                      </tr>
                    );
                  })}
                  {sessionsList.length === 0 && (
                    <tr>
                      <td
                        colSpan={effectiveScope === 'all' ? 8 : 7}
                        className="px-5 py-10 text-center text-xs text-slate-500"
                      >
                        {hasActiveFilters
                          ? 'По заданным фильтрам сеансы не найдены. Попробуйте сбросить фильтры или расширить период.'
                          : 'Сеансов удалённого доступа за выбранный период пока нет.'}
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
              <div ref={sessionsSentinelRef} className="h-1 w-full" aria-hidden="true" />
            </div>
            <ListAutoLoadFooter
              shown={sessionsList.length}
              total={sessionsTotal}
              hasMore={sessionsHasMore}
              loadingMore={sessionsLoadingMore}
              onLoadMore={() => void loadMoreSessions()}
              nounLabel="сеансов"
            />
          </section>
        </div>
      ) : null}
    </div>
  );
}
