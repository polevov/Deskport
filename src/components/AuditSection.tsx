import { useCallback, useEffect, useRef, useState } from 'react';
import { Download, Loader2, RefreshCw, Search } from 'lucide-react';
import { api } from '../lib/api.ts';
import type { AuditEvent } from '../types.ts';
import { ListAutoLoadFooter } from './ListAutoLoad.tsx';

interface AuditSectionProps {
  events: AuditEvent[];
  auditAppendOnly: boolean;
}

const PAGE_SIZE = 50;

const ENTITY_LABELS: Record<string, string> = {
  user: 'Пользователи',
  access_group: 'Группы доступа',
  device_group: 'Группы компьютеров',
  device: 'Компьютеры',
  policy: 'Политики',
  session: 'Сессии и отказы',
  settings: 'Настройки',
};

const ACTION_LABELS: Record<string, { label: string; className: string }> = {
  create: { label: 'Создание', className: 'text-emerald-700' },
  update: { label: 'Изменение', className: 'text-[#0052a5]' },
  move: { label: 'Перенос', className: 'text-amber-700' },
  delete: { label: 'Удаление', className: 'text-red-700' },
  toggle: { label: 'Статус', className: 'text-slate-700' },
  deny: { label: 'Отказ', className: 'text-red-700 font-semibold' },
};

function formatDateTime(iso: string) {
  try {
    return new Date(iso).toLocaleString('ru-RU', {
      day: '2-digit',
      month: '2-digit',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
  } catch {
    return iso;
  }
}

export function AuditSection({ events, auditAppendOnly }: AuditSectionProps) {
  const [search, setSearch] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [entityFilter, setEntityFilter] = useState<string>('all');
  const [onlyDenies, setOnlyDenies] = useState(false);

  const [items, setItems] = useState<AuditEvent[]>(() => events.slice(0, PAGE_SIZE));
  const [total, setTotal] = useState<number>(events.length);
  const [hasMore, setHasMore] = useState<boolean>(events.length > PAGE_SIZE);
  const [loading, setLoading] = useState<boolean>(true);
  const [loadingMore, setLoadingMore] = useState<boolean>(false);
  const [exporting, setExporting] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);

  const requestSeqRef = useRef(0);
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const sentinelRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setDebouncedSearch(search.trim());
    }, 250);
    return () => window.clearTimeout(timer);
  }, [search]);

  const fetchPage = useCallback(
    async (offset: number, append: boolean) => {
      const seq = ++requestSeqRef.current;
      if (append) {
        setLoadingMore(true);
      } else {
        setLoading(true);
        setError(null);
      }
      try {
        const res = await api.getAuditEvents({
          limit: PAGE_SIZE,
          offset,
          entityType: entityFilter,
          onlyDenies,
          q: debouncedSearch,
        });
        if (seq !== requestSeqRef.current) return;
        setItems((prev) => {
          if (!append) return res.items;
          const seen = new Set(prev.map((e) => e.id));
          return [...prev, ...res.items.filter((e) => !seen.has(e.id))];
        });
        setTotal(res.total);
        setHasMore(res.hasMore);
      } catch (err) {
        if (seq !== requestSeqRef.current) return;
        setError(
          err instanceof Error
            ? err.message
            : 'Не удалось загрузить журнал аудита.'
        );
      } finally {
        if (seq === requestSeqRef.current) {
          setLoading(false);
          setLoadingMore(false);
        }
      }
    },
    [entityFilter, onlyDenies, debouncedSearch]
  );

  useEffect(() => {
    if (scrollContainerRef.current) {
      scrollContainerRef.current.scrollTop = 0;
    }
    void fetchPage(0, false);
  }, [fetchPage, events.length]);

  const handleLoadMore = useCallback(() => {
    if (loading || loadingMore || !hasMore) return;
    void fetchPage(items.length, true);
  }, [loading, loadingMore, hasMore, fetchPage, items.length]);

  useEffect(() => {
    const sentinel = sentinelRef.current;
    const root = scrollContainerRef.current;
    if (!sentinel || !hasMore || loading || loadingMore) return;

    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          handleLoadMore();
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
  }, [hasMore, loading, loadingMore, handleLoadMore]);

  async function handleExportCsv() {
    setExporting(true);
    setError(null);
    try {
      const { blob, filename } = await api.downloadAuditCsv({
        entityType: entityFilter,
        onlyDenies,
        q: debouncedSearch,
      });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = filename;
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      URL.revokeObjectURL(url);
    } catch (err) {
      setError(
        err instanceof Error ? err.message : 'Не удалось выгрузить журнал аудита.'
      );
    } finally {
      setExporting(false);
    }
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-200 bg-white px-4 py-3">
        <div className="flex flex-wrap items-center gap-3">
          <div className="relative">
            <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Поиск по журналу..."
              className="h-9 w-64 rounded-lg border border-slate-200 bg-slate-50 pl-9 pr-3 text-sm text-slate-900 placeholder:text-slate-400 focus:border-[#0052a5] focus:bg-white focus:outline-none"
            />
          </div>

          <div className="flex flex-wrap items-center gap-1 rounded-lg bg-slate-100 p-1">
            {(
              [
                ['all', 'Все'],
                ['session', 'Сессии и отказы'],
                ['user', 'Пользователи'],
                ['access_group', 'Группы доступа'],
                ['device_group', 'Группы ПК'],
                ['device', 'Компьютеры'],
                ['policy', 'Политики'],
              ] as const
            ).map(([value, label]) => (
              <button
                key={value}
                type="button"
                onClick={() => setEntityFilter(value)}
                className={`rounded-md px-2.5 py-1 text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
                  entityFilter === value
                    ? 'bg-white text-slate-900 shadow-xs'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                {label}
              </button>
            ))}
          </div>

          <button
            type="button"
            onClick={() => setOnlyDenies((prev) => !prev)}
            className={`h-8 rounded-lg border px-2.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
              onlyDenies
                ? 'border-red-300 bg-red-50 text-red-800'
                : 'border-slate-200 bg-white text-slate-600 hover:bg-slate-50 hover:text-slate-900'
            }`}
          >
            Только отказы
          </button>
        </div>

        <div className="flex flex-wrap items-center gap-3 text-xs text-slate-500">
          <span
            className={
              auditAppendOnly
                ? 'font-medium text-emerald-700 whitespace-nowrap'
                : 'text-amber-700 whitespace-nowrap'
            }
          >
            {auditAppendOnly
              ? 'Append-only PostgreSQL активен'
              : 'Append-only триггер не подтверждён'}
          </span>
          <span aria-hidden="true">·</span>
          <span className="tabular-nums whitespace-nowrap">
            Записей: {total}
          </span>
          <button
            type="button"
            onClick={() => void fetchPage(0, false)}
            disabled={loading}
            title="Обновить журнал"
            className="inline-flex h-8 w-8 items-center justify-center rounded-lg border border-slate-200 bg-white text-slate-600 transition-colors hover:bg-slate-50 disabled:opacity-50 shrink-0"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
          </button>
          <button
            type="button"
            onClick={() => void handleExportCsv()}
            disabled={total === 0 || exporting}
            className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-2.5 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-50 disabled:opacity-50 whitespace-nowrap shrink-0"
          >
            {exporting ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Download className="h-3.5 w-3.5" />
            )}
            Экспорт CSV
          </button>
        </div>
      </div>

      {error && (
        <div className="rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-xs text-red-700">
          {error}
        </div>
      )}

      <div className="overflow-hidden rounded-xl border border-slate-200 bg-white">
        <div ref={scrollContainerRef} className="max-h-[65vh] overflow-auto">
          <table className="w-full text-left text-sm">
            <thead className="sticky top-0 z-10 bg-slate-50 shadow-[0_1px_0_0_rgb(226_232_240)]">
              <tr className="text-xs font-medium text-slate-500">
                <th className="px-5 py-3">Дата и время</th>
                <th className="px-4 py-3">Объект</th>
                <th className="px-4 py-3">Действие</th>
                <th className="px-4 py-3">Событие</th>
                <th className="px-5 py-3 text-right">Инициатор</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {items.map((evt) => {
                const actionMeta = ACTION_LABELS[evt.action] ?? {
                  label: evt.action,
                  className: 'text-slate-700',
                };
                return (
                  <tr key={evt.id} className="hover:bg-slate-50">
                    <td className="px-5 py-3 font-mono text-xs text-slate-500 tabular-nums whitespace-nowrap">
                      {formatDateTime(evt.createdAt)}
                    </td>
                    <td className="px-4 py-3 text-xs font-medium text-slate-700 whitespace-nowrap">
                      {ENTITY_LABELS[evt.entityType] ?? evt.entityType}
                    </td>
                    <td className="px-4 py-3 text-xs font-medium whitespace-nowrap">
                      <span className={actionMeta.className}>
                        {actionMeta.label}
                      </span>
                    </td>
                    <td className="px-4 py-3 text-xs text-slate-800">
                      {evt.summary}
                    </td>
                    <td className="px-5 py-3 text-right font-mono text-xs text-slate-500 whitespace-nowrap">
                      {evt.actorEmail}
                    </td>
                  </tr>
                );
              })}

              {!loading && items.length === 0 && (
                <tr>
                  <td
                    colSpan={5}
                    className="px-6 py-12 text-center text-sm text-slate-500"
                  >
                    События по выбранному фильтру отсутствуют.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
          <div ref={sentinelRef} className="h-1 w-full" aria-hidden="true" />
        </div>

        <ListAutoLoadFooter
          shown={items.length}
          total={total}
          hasMore={hasMore}
          loadingMore={loading || loadingMore}
          onLoadMore={handleLoadMore}
          nounLabel="событий"
        />
      </div>
    </div>
  );
}
