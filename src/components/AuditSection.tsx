import { useMemo, useState } from 'react';
import { Download, Search } from 'lucide-react';
import type { AuditEvent } from '../types.ts';

interface AuditSectionProps {
  events: AuditEvent[];
  auditAppendOnly: boolean;
}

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

function escapeCsvCell(value: string): string {
  const safe = value.replace(/"/g, '""');
  return `"${safe}"`;
}

export function AuditSection({ events, auditAppendOnly }: AuditSectionProps) {
  const [search, setSearch] = useState('');
  const [entityFilter, setEntityFilter] = useState<string>('all');
  const [onlyDenies, setOnlyDenies] = useState(false);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return events.filter((e) => {
      if (entityFilter !== 'all' && e.entityType !== entityFilter) return false;
      if (onlyDenies && e.action !== 'deny') return false;
      if (!q) return true;
      return (
        e.summary.toLowerCase().includes(q) ||
        e.actorEmail.toLowerCase().includes(q)
      );
    });
  }, [events, search, entityFilter, onlyDenies]);

  function handleExportCsv() {
    const header = ['Дата и время', 'Объект', 'Действие', 'Событие', 'Инициатор'];
    const rows = filtered.map((evt) => [
      formatDateTime(evt.createdAt),
      ENTITY_LABELS[evt.entityType] ?? evt.entityType,
      ACTION_LABELS[evt.action]?.label ?? evt.action,
      evt.summary,
      evt.actorEmail,
    ]);
    const csvBody = [header, ...rows]
      .map((line) => line.map(escapeCsvCell).join(';'))
      .join('\r\n');
    const blob = new Blob(['\uFEFF' + csvBody], {
      type: 'text/csv;charset=utf-8',
    });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `deskport-audit-${new Date().toISOString().slice(0, 10)}.csv`;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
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
            Записей: {filtered.length}
          </span>
          <button
            type="button"
            onClick={handleExportCsv}
            disabled={filtered.length === 0}
            className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-2.5 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-50 disabled:opacity-50 whitespace-nowrap shrink-0"
          >
            <Download className="h-3.5 w-3.5" />
            Экспорт CSV
          </button>
        </div>
      </div>

      <div className="overflow-hidden rounded-xl border border-slate-200 bg-white">
        <div className="overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead>
              <tr className="border-b border-slate-200 bg-slate-50/70 text-xs font-medium text-slate-500">
                <th className="px-5 py-3">Дата и время</th>
                <th className="px-4 py-3">Объект</th>
                <th className="px-4 py-3">Действие</th>
                <th className="px-4 py-3">Событие</th>
                <th className="px-5 py-3 text-right">Инициатор</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {filtered.map((evt) => {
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

              {filtered.length === 0 && (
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
        </div>
      </div>
    </div>
  );
}
