import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  Copy,
  MonitorPlay,
  RefreshCw,
  Search,
  Star,
} from 'lucide-react';
import { api } from '../lib/api.ts';
import type { Device, DeviceStatus, VncPeerSummary } from '../types.ts';
import { ListAutoLoadFooter, useAutoLoadList } from './ListAutoLoad.tsx';

interface UserPeersSectionProps {
  onConnectPeer: (device: Device) => void;
  onNotify: (msg: string) => void;
  refreshTrigger?: number;
}

const STATUS_META: Record<string, { label: string; className: string }> = {
  online: { label: 'В сети', className: 'text-emerald-700' },
  busy: { label: 'Сессия активна', className: 'text-amber-700' },
  offline: { label: 'Не в сети', className: 'text-slate-400' },
};

function peerToDevice(peer: VncPeerSummary): Device {
  const status: DeviceStatus =
    peer.status === 'online' || peer.status === 'busy' || peer.status === 'offline'
      ? peer.status
      : 'offline';
  return {
    id: peer.id,
    deviceId: peer.deviceId,
    hostname: peer.hostname,
    os: peer.os,
    ipAddress: peer.ipAddress,
    status,
    deviceGroupId: peer.groupId,
    deviceGroupIds: peer.groupIds,
    assignedUserId: null,
    userFullName: peer.userFullName,
    inventoryNumber: peer.inventoryNumber,
    clientVersion: peer.clientVersion || '',
    tags: '',
    vncPortOverride: peer.vncPort,
    agentCertFingerprint: peer.certFingerprint,
    lastSessionAt: peer.lastVisitedAt,
    lastSeenAt: peer.lastVisitedAt ?? '',
    createdAt: '',
  };
}

function formatVisitedAt(iso: string | null | undefined): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleString('ru-RU', {
    day: '2-digit',
    month: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function formatVisitsCount(count: number): string {
  const mod10 = count % 10;
  const mod100 = count % 100;
  if (mod10 === 1 && mod100 !== 11) return `${count} визит`;
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 10 || mod100 >= 20)) return `${count} визита`;
  return `${count} визитов`;
}

export function UserPeersSection({
  onConnectPeer,
  onNotify,
  refreshTrigger = 0,
}: UserPeersSectionProps) {
  const [peers, setPeers] = useState<VncPeerSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [filter, setFilter] = useState<
    'all' | 'fav' | 'recent' | 'frequent' | DeviceStatus
  >('all');
  const [groupFilter, setGroupFilter] = useState<string>('all');
  const [favBusyIds, setFavBusyIds] = useState<Set<number>>(new Set());
  const [copiedId, setCopiedId] = useState<number | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);

  const loadPeers = useCallback(async () => {
    setError(null);
    try {
      const res = await api.getVncPeers();
      setPeers(Array.isArray(res.peers) ? res.peers : []);
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : 'Не удалось загрузить список доступных компьютеров.'
      );
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadPeers();
  }, [loadPeers, refreshTrigger]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        searchInputRef.current?.focus();
        searchInputRef.current?.select();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const groupOptions = useMemo(() => {
    const map = new Map<string, string>();
    for (const p of peers) {
      const ids = Array.isArray(p.groupIds) ? p.groupIds : p.groupId !== null ? [p.groupId] : [];
      const names = Array.isArray(p.groupNames)
        ? p.groupNames
        : p.groupId !== null && p.groupName
          ? [p.groupName]
          : [];
      if (ids.length === 0) {
        if (!map.has('none')) map.set('none', 'Без группы');
      } else {
        ids.forEach((id, idx) => {
          const key = String(id);
          if (!map.has(key)) map.set(key, names[idx] || p.groupName || `Группа #${id}`);
        });
      }
    }
    return Array.from(map.entries())
      .map(([value, label]) => ({ value, label }))
      .sort((a, b) => a.label.localeCompare(b.label, 'ru'));
  }, [peers]);

  const filteredPeers = useMemo(() => {
    const q = search.trim().toLowerCase();
    const qCompact = q.replace(/\s+/g, '');
    const list = peers.filter((p) => {
      const pGroupIds = Array.isArray(p.groupIds)
        ? p.groupIds
        : p.groupId !== null
          ? [p.groupId]
          : [];
      const pGroupNames = Array.isArray(p.groupNames)
        ? p.groupNames
        : p.groupName
          ? [p.groupName]
          : [];
      if (groupFilter !== 'all') {
        if (groupFilter === 'none') {
          if (pGroupIds.length > 0) return false;
        } else if (!pGroupIds.some((id) => String(id) === groupFilter)) {
          return false;
        }
      }
      if (filter === 'fav') {
        if (!p.isFavorite) return false;
      } else if (filter === 'recent') {
        if (!p.lastVisitedAt) return false;
      } else if (filter === 'frequent') {
        if ((p.visitCount ?? 0) <= 0) return false;
      } else if (filter !== 'all' && p.status !== filter) {
        return false;
      }
      if (!q) return true;
      return (
        (p.userFullName || '').toLowerCase().includes(q) ||
        (p.inventoryNumber || '').toLowerCase().includes(q) ||
        (p.ipAddress || '').toLowerCase().includes(q) ||
        (p.hostname || '').toLowerCase().includes(q) ||
        (p.deviceId || '').toLowerCase().includes(q) ||
        (qCompact.length > 0 &&
          (p.deviceId || '').replace(/\s+/g, '').toLowerCase().includes(qCompact)) ||
        pGroupNames.some((n) => n.toLowerCase().includes(q)) ||
        (p.os || '').toLowerCase().includes(q) ||
        (p.clientVersion || '').toLowerCase().includes(q)
      );
    });

    if (filter === 'recent') {
      list.sort((a, b) => {
        const ta = a.lastVisitedAt ? new Date(a.lastVisitedAt).getTime() : 0;
        const tb = b.lastVisitedAt ? new Date(b.lastVisitedAt).getTime() : 0;
        return tb - ta;
      });
    } else if (filter === 'frequent') {
      list.sort((a, b) => {
        const diff = (b.visitCount ?? 0) - (a.visitCount ?? 0);
        if (diff !== 0) return diff;
        const ta = a.lastVisitedAt ? new Date(a.lastVisitedAt).getTime() : 0;
        const tb = b.lastVisitedAt ? new Date(b.lastVisitedAt).getTime() : 0;
        return tb - ta;
      });
    }

    return list;
  }, [peers, search, filter, groupFilter]);

  const peersList = useAutoLoadList(filteredPeers, {
    pageSize: 50,
    resetKey: `${search}|${filter}|${groupFilter}`,
  });

  const onlineCount = useMemo(
    () => filteredPeers.filter((p) => p.status === 'online' || p.status === 'busy').length,
    [filteredPeers]
  );

  async function handleToggleFavorite(peer: VncPeerSummary) {
    if (favBusyIds.has(peer.id)) return;
    const prevFav = Boolean(peer.isFavorite);
    const nextFav = !prevFav;
    setFavBusyIds((prev) => new Set(prev).add(peer.id));
    setPeers((prev) =>
      prev.map((p) => (p.id === peer.id ? { ...p, isFavorite: nextFav } : p))
    );
    try {
      const res = await api.setPeerFavorite({ deviceId: peer.id, favorite: nextFav });
      setPeers((prev) =>
        prev.map((p) =>
          p.id === peer.id ? { ...p, isFavorite: res.isFavorite } : p
        )
      );
      onNotify(
        res.isFavorite
          ? `${peer.hostname} добавлен в избранное`
          : `${peer.hostname} убран из избранного`
      );
    } catch (err) {
      setPeers((prev) =>
        prev.map((p) => (p.id === peer.id ? { ...p, isFavorite: prevFav } : p))
      );
      onNotify(
        err instanceof Error ? err.message : 'Не удалось обновить избранное.'
      );
    } finally {
      setFavBusyIds((prev) => {
        const next = new Set(prev);
        next.delete(peer.id);
        return next;
      });
    }
  }

  async function handleCopyId(peer: VncPeerSummary) {
    try {
      await navigator.clipboard.writeText(peer.deviceId);
      setCopiedId(peer.id);
      onNotify(`ID ${peer.deviceId} скопирован`);
      window.setTimeout(() => setCopiedId((prev) => (prev === peer.id ? null : prev)), 1800);
    } catch {
      onNotify('Не удалось скопировать ID');
    }
  }

  return (
    <div className="space-y-4">
      <div className="overflow-hidden rounded-xl border border-slate-200 bg-white">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 px-4 py-3 sm:px-5">
          <div className="flex flex-wrap items-center gap-3">
            <div className="relative">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
              <input
                ref={searchInputRef}
                type="text"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Поиск (Ctrl+K): ФИО, IP, хост, инв. №..."
                className="h-9 w-64 sm:w-80 rounded-lg border border-slate-200 bg-slate-50 pl-9 pr-3 text-sm text-slate-900 placeholder:text-slate-400 focus:border-[#0052a5] focus:bg-white focus:outline-none"
              />
            </div>

            <div className="flex flex-wrap items-center gap-1 rounded-lg bg-slate-100 p-1">
              {(
                [
                  ['all', 'Все'],
                  ['fav', 'Избранные'],
                  ['recent', 'Недавние'],
                  ['frequent', 'Частые'],
                  ['online', 'В сети'],
                  ['busy', 'Заняты'],
                  ['offline', 'Не в сети'],
                ] as const
              ).map(([value, label]) => (
                <button
                  key={value}
                  type="button"
                  onClick={() => setFilter(value)}
                  className={`rounded-md px-2.5 py-1 text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
                    filter === value
                      ? 'bg-white text-slate-900 shadow-xs'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>
            {groupOptions.length > 1 && (
              <select
                value={groupFilter}
                onChange={(e) => setGroupFilter(e.target.value)}
                aria-label="Фильтр по группе компьютеров"
                className="h-9 rounded-lg border border-slate-200 bg-white px-2.5 text-xs font-medium text-slate-700 focus:border-[#0052a5] focus:outline-none"
              >
                <option value="all">Все группы</option>
                {groupOptions.map((g) => (
                  <option key={g.value} value={g.value}>
                    {g.label}
                  </option>
                ))}
              </select>
            )}
          </div>

          <div className="flex items-center gap-3">
            <span className="text-xs text-slate-500 tabular-nums whitespace-nowrap">
              Всего: <strong className="text-slate-900">{filteredPeers.length}</strong> · Онлайн:{' '}
              <strong className="text-emerald-700">{onlineCount}</strong>
            </span>
            <button
              type="button"
              onClick={() => {
                setLoading(true);
                void loadPeers();
              }}
              className="inline-flex h-9 items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 text-xs font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap shrink-0"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
              Обновить
            </button>
          </div>
        </div>

        {error && (
          <div className="border-b border-red-200 bg-red-50 px-5 py-3 text-xs text-red-700">
            {error}
          </div>
        )}

        <div ref={peersList.scrollContainerRef} className="max-h-[65vh] overflow-auto">
          <table className="w-full text-left text-sm">
            <thead className="sticky top-0 z-10 bg-slate-50 shadow-[0_1px_0_0_rgb(226_232_240)]">
              <tr className="text-xs font-medium text-slate-500">
                <th className="px-4 py-3">Компьютер / Инв. №</th>
                <th className="px-4 py-3">ID устройства</th>
                <th className="px-4 py-3">ОС / IP</th>
                <th className="px-4 py-3">ФИО / Группа</th>
                <th className="px-4 py-3">Доступ</th>
                <th className="px-4 py-3">Статус</th>
                <th className="px-4 py-3 text-right">Подключение</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {loading && peers.length === 0 && (
                <tr>
                  <td colSpan={7} className="px-6 py-12 text-center text-xs text-slate-500">
                    Загрузка доступных компьютеров...
                  </td>
                </tr>
              )}

              {!loading &&
                peersList.visibleItems.map((peer) => {
                  const statusMeta = STATUS_META[peer.status] ?? {
                    label: peer.status || 'Не в сети',
                    className: 'text-slate-500',
                  };
                  const canControl = peer.capabilities?.canControl ?? true;
                  const requireApproval = peer.capabilities?.requireApproval ?? !peer.silentMode;
                  return (
                    <tr
                      key={peer.id}
                      onDoubleClick={() => onConnectPeer(peerToDevice(peer))}
                      className="transition-colors hover:bg-slate-50"
                    >
                      <td className="px-4 py-3">
                        <div className="flex items-center gap-2 font-medium text-slate-900">
                          <button
                            type="button"
                            disabled={favBusyIds.has(peer.id)}
                            onClick={() => void handleToggleFavorite(peer)}
                            title={
                              peer.isFavorite
                                ? 'Убрать из избранного'
                                : 'Добавить в избранное'
                            }
                            aria-label={
                              peer.isFavorite
                                ? `Убрать ${peer.hostname} из избранного`
                                : `Добавить ${peer.hostname} в избранное`
                            }
                            aria-pressed={Boolean(peer.isFavorite)}
                            className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-md border transition-colors disabled:opacity-60 ${
                              peer.isFavorite
                                ? 'border-amber-300 bg-amber-50 text-amber-500 hover:bg-amber-100'
                                : 'border-slate-200 bg-white text-slate-400 hover:border-amber-300 hover:bg-amber-50 hover:text-amber-500'
                            }`}
                          >
                            <Star
                              className="h-3.5 w-3.5"
                              fill={peer.isFavorite ? 'currentColor' : 'none'}
                            />
                          </button>
                          <span>{peer.hostname}</span>
                        </div>
                        <div className="mt-0.5 pl-9 text-xs text-slate-500">
                          {peer.inventoryNumber ? (
                            <span className="font-mono text-slate-700">
                              Инв. № {peer.inventoryNumber}
                            </span>
                          ) : (
                            <span>Без инв. №</span>
                          )}
                          {(peer.visitCount ?? 0) > 0 && (
                            <span className="ml-1.5 font-medium text-[#0052a5] tabular-nums">
                              · {formatVisitsCount(peer.visitCount)}
                              {peer.lastVisitedAt
                                ? ` (${formatVisitedAt(peer.lastVisitedAt)})`
                                : ''}
                            </span>
                          )}
                        </div>
                      </td>

                      <td className="px-4 py-3 whitespace-nowrap">
                        <div className="inline-flex items-center gap-1.5">
                          <span className="font-mono text-xs font-medium text-slate-900 tabular-nums">
                            {peer.deviceId}
                          </span>
                          <button
                            type="button"
                            onClick={() => void handleCopyId(peer)}
                            title="Копировать ID устройства"
                            aria-label={`Копировать ID ${peer.hostname}`}
                            className="flex h-6 w-6 items-center justify-center rounded text-slate-400 hover:bg-slate-100 hover:text-slate-700"
                          >
                            {copiedId === peer.id ? (
                              <Check className="h-3.5 w-3.5 text-emerald-600" />
                            ) : (
                              <Copy className="h-3.5 w-3.5" />
                            )}
                          </button>
                        </div>
                      </td>

                      <td className="px-4 py-3">
                        <div className="flex flex-wrap items-center gap-x-1.5 text-xs text-slate-800">
                          <span>{peer.os}</span>
                          {peer.clientVersion && (
                            <span
                              className="font-mono text-[11px] text-slate-500 tabular-nums whitespace-nowrap"
                              title="Версия агента"
                            >
                              · агент v{peer.clientVersion}
                            </span>
                          )}
                        </div>
                        <div className="font-mono text-xs text-slate-500 tabular-nums">
                          {peer.ipAddress}:{peer.vncPort || 5950}
                        </div>
                      </td>

                      <td className="px-4 py-3 text-xs">
                        <div className="font-medium text-slate-900">
                          {peer.userFullName || (
                            <span className="font-normal text-slate-400">
                              ФИО не указано
                            </span>
                          )}
                        </div>
                        <div className="mt-0.5 flex flex-wrap gap-1">
                          {(Array.isArray(peer.groupNames) && peer.groupNames.length > 0
                            ? peer.groupNames
                            : peer.groupName
                              ? [peer.groupName]
                              : []
                          ).length > 0 ? (
                            (Array.isArray(peer.groupNames) && peer.groupNames.length > 0
                              ? peer.groupNames
                              : [peer.groupName]
                            ).map((name, idx) => (
                              <span
                                key={`${peer.id}-g-${idx}`}
                                className="inline-flex items-center rounded border border-slate-200 bg-slate-50 px-1.5 py-0.5 text-[11px] font-medium text-slate-600"
                              >
                                {name}
                              </span>
                            ))
                          ) : (
                            <span className="text-slate-400">Без группы</span>
                          )}
                        </div>
                      </td>

                      <td className="px-4 py-3 text-xs text-slate-600 whitespace-nowrap">
                        {canControl ? 'Управление' : 'Только просмотр'}
                        {requireApproval ? ' · С подтверждением' : ''}
                      </td>

                      <td className="px-4 py-3 text-xs font-medium whitespace-nowrap">
                        <span className={statusMeta.className}>
                          {statusMeta.label}
                        </span>
                      </td>

                      <td className="px-4 py-3 text-right">
                        <button
                          type="button"
                          onClick={() => onConnectPeer(peerToDevice(peer))}
                          title={`Подключиться к ${peer.hostname}`}
                          className="inline-flex h-8 items-center gap-1.5 rounded-md bg-[#0052a5] px-3 text-xs font-medium text-white hover:bg-[#003d7d] whitespace-nowrap"
                        >
                          <MonitorPlay className="h-3.5 w-3.5" />
                          Подключиться
                        </button>
                      </td>
                    </tr>
                  );
                })}

              {!loading && filteredPeers.length === 0 && (
                <tr>
                  <td colSpan={7} className="px-6 py-12 text-center">
                    <p className="text-sm font-medium text-slate-900">
                      {peers.length === 0
                        ? 'Нет доступных компьютеров'
                        : filter === 'fav'
                          ? 'В избранном пока нет компьютеров'
                          : filter === 'recent'
                            ? 'Недавних подключений пока нет'
                            : filter === 'frequent'
                              ? 'Статистика частых подключений пока пуста'
                              : 'Компьютеры не найдены'}
                    </p>
                    <p className="mt-1 text-xs text-slate-500">
                      {peers.length === 0
                        ? 'Обратитесь к администратору для назначения вашей группе доступа прав на компьютеры.'
                        : 'Попробуйте изменить строку поиска или выбранный фильтр.'}
                    </p>
                  </td>
                </tr>
              )}
            </tbody>
          </table>
          <div ref={peersList.sentinelRef} className="h-1 w-full" aria-hidden="true" />
        </div>
        {!loading && (
          <ListAutoLoadFooter
            shown={peersList.visibleCount}
            total={peersList.totalCount}
            hasMore={peersList.hasMore}
            onLoadMore={peersList.loadMore}
            onShowAll={peersList.showAll}
            nounLabel="компьютеров"
          />
        )}
      </div>
    </div>
  );
}
