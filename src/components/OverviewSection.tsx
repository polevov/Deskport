import { ArrowRight } from 'lucide-react';
import { getDeviceGroupIds } from '../lib/policy-engine.ts';
import type { WorkspaceData } from '../types.ts';

export type NavSection =
  | 'overview'
  | 'activity'
  | 'users'
  | 'access-groups'
  | 'device-groups'
  | 'matrix'
  | 'clients'
  | 'audit'
  | 'settings';

interface OverviewSectionProps {
  data: WorkspaceData;
  onNavigate: (section: NavSection) => void;
}

const ENTITY_LABELS: Record<string, string> = {
  user: 'Пользователь',
  access_group: 'Группа доступа',
  device_group: 'Группа компьютеров',
  device: 'Компьютер',
  policy: 'Политика',
  settings: 'Настройки',
};

const ACCESS_TYPE_LABELS: Record<string, string> = {
  full: 'Полный',
  restricted: 'Ограниченный',
  readonly: 'Просмотр',
};

function formatTime(iso: string) {
  try {
    return new Date(iso).toLocaleString('ru-RU', {
      day: '2-digit',
      month: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return iso;
  }
}

export function OverviewSection({ data, onNavigate }: OverviewSectionProps) {
  const activeUsers = data.users.filter((u) => u.status === 'active').length;
  const mfaUsers = data.users.filter((u) => u.mfaEnabled).length;
  const onlineDevices = data.devices.filter((d) => d.status === 'online').length;
  const busyDevices = data.devices.filter((d) => d.status === 'busy').length;
  const unassignedDevices = data.devices.filter((d) => getDeviceGroupIds(d).length === 0).length;

  return (
    <div className="space-y-8">
      {/* 4-column flat structural KPI strip */}
      <div className="grid grid-cols-1 divide-y divide-slate-200 rounded-xl border border-slate-200 bg-white sm:grid-cols-2 sm:divide-y-0 lg:grid-cols-4 lg:divide-x">
        <div className="p-5">
          <div className="text-xs font-medium text-slate-500">Пользователи</div>
          <div className="mt-2 flex items-baseline justify-between gap-2">
            <span className="font-mono text-2xl font-semibold text-slate-900 tabular-nums">
              {data.users.length}
            </span>
            <span className="text-xs text-slate-500 tabular-nums">
              {activeUsers} активны · {mfaUsers} с MFA
            </span>
          </div>
          <button
            type="button"
            onClick={() => onNavigate('users')}
            className="mt-3 inline-flex items-center gap-1 text-xs font-medium text-[#0052a5] hover:text-[#003d7d] whitespace-nowrap"
          >
            Управлять пользователями
            <ArrowRight className="h-3.5 w-3.5" />
          </button>
        </div>

        <div className="p-5">
          <div className="text-xs font-medium text-slate-500">Группы доступа</div>
          <div className="mt-2 flex items-baseline justify-between gap-2">
            <span className="font-mono text-2xl font-semibold text-slate-900 tabular-nums">
              {data.accessGroups.length}
            </span>
            <span className="text-xs text-slate-500 tabular-nums">
              {data.policies.length} правил доступа
            </span>
          </div>
          <button
            type="button"
            onClick={() => onNavigate('access-groups')}
            className="mt-3 inline-flex items-center gap-1 text-xs font-medium text-[#0052a5] hover:text-[#003d7d] whitespace-nowrap"
          >
            Настроить группы доступа
            <ArrowRight className="h-3.5 w-3.5" />
          </button>
        </div>

        <div className="p-5">
          <div className="text-xs font-medium text-slate-500">Группы компьютеров</div>
          <div className="mt-2 flex items-baseline justify-between gap-2">
            <span className="font-mono text-2xl font-semibold text-slate-900 tabular-nums">
              {data.deviceGroups.length}
            </span>
            <span className="text-xs text-slate-500 tabular-nums">
              {data.deviceGroups.filter((g) => g.require2fa).length} требуют 2FA
            </span>
          </div>
          <button
            type="button"
            onClick={() => onNavigate('device-groups')}
            className="mt-3 inline-flex items-center gap-1 text-xs font-medium text-[#0052a5] hover:text-[#003d7d] whitespace-nowrap"
          >
            Открыть группы компьютеров
            <ArrowRight className="h-3.5 w-3.5" />
          </button>
        </div>

        <div className="p-5">
          <div className="text-xs font-medium text-slate-500">Компьютеры</div>
          <div className="mt-2 flex items-baseline justify-between gap-2">
            <span className="font-mono text-2xl font-semibold text-slate-900 tabular-nums">
              {data.devices.length}
            </span>
            <span className="text-xs text-slate-500 tabular-nums">
              {onlineDevices + busyDevices} в сети · {busyDevices} заняты
            </span>
          </div>
          <button
            type="button"
            onClick={() => onNavigate('matrix')}
            className="mt-3 inline-flex items-center gap-1 text-xs font-medium text-[#0052a5] hover:text-[#003d7d] whitespace-nowrap"
          >
            Проверить матрицу доступа
            <ArrowRight className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      {/* Two side-by-side summary tables */}
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        <section className="rounded-xl border border-slate-200 bg-white">
          <div className="flex items-center justify-between border-b border-slate-200 px-5 py-4">
            <div>
              <h2 className="text-sm font-semibold text-slate-900">
                Покрытие групп доступа
              </h2>
              <p className="mt-0.5 text-xs text-slate-500">
                Распределение пользователей и подключённых групп компьютеров
              </p>
            </div>
            <button
              type="button"
              onClick={() => onNavigate('access-groups')}
              className="text-xs font-medium text-[#0052a5] hover:text-[#003d7d] whitespace-nowrap shrink-0"
            >
              Все группы
            </button>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead>
                <tr className="border-b border-slate-100 text-xs font-medium text-slate-500">
                  <th className="px-5 py-2.5">Группа доступа</th>
                  <th className="px-4 py-2.5">Тип</th>
                  <th className="px-4 py-2.5 text-right">Польз.</th>
                  <th className="px-5 py-2.5 text-right">Групп ПК</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {data.accessGroups.map((group) => {
                  const membersCount = data.users.filter(
                    (u) => u.accessGroupId === group.id
                  ).length;
                  const policiesCount = data.policies.filter(
                    (p) => p.accessGroupId === group.id
                  ).length;
                  return (
                    <tr
                      key={group.id}
                      className="transition-colors hover:bg-slate-50"
                    >
                      <td className="px-5 py-3">
                        <div className="font-medium text-slate-900">
                          {group.name}
                        </div>
                        <div className="font-mono text-xs text-slate-500">
                          {group.code}
                        </div>
                      </td>
                      <td className="px-4 py-3 text-xs text-slate-600 whitespace-nowrap">
                        {ACCESS_TYPE_LABELS[group.accessType] ?? group.accessType}
                      </td>
                      <td className="px-4 py-3 text-right font-mono text-xs text-slate-900 tabular-nums">
                        {membersCount}
                      </td>
                      <td className="px-5 py-3 text-right font-mono text-xs text-slate-900 tabular-nums">
                        {policiesCount}
                      </td>
                    </tr>
                  );
                })}
                {data.accessGroups.length === 0 && (
                  <tr>
                    <td
                      colSpan={4}
                      className="px-5 py-8 text-center text-xs text-slate-500"
                    >
                      Группы доступа ещё не созданы.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </section>

        <section className="rounded-xl border border-slate-200 bg-white">
          <div className="flex items-center justify-between border-b border-slate-200 px-5 py-4">
            <div>
              <h2 className="text-sm font-semibold text-slate-900">
                Группы компьютеров
              </h2>
              <p className="mt-0.5 text-xs text-slate-500">
                Сетевые зоны, VNC-порты (LAN) и распределение устройств
                {unassignedDevices > 0 ? ` · ${unassignedDevices} без группы` : ''}
              </p>
            </div>
            <button
              type="button"
              onClick={() => onNavigate('device-groups')}
              className="text-xs font-medium text-[#0052a5] hover:text-[#003d7d] whitespace-nowrap shrink-0"
            >
              Все компьютеры
            </button>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead>
                <tr className="border-b border-slate-100 text-xs font-medium text-slate-500">
                  <th className="px-5 py-2.5">Группа компьютеров</th>
                  <th className="px-4 py-2.5">Зона</th>
                  <th className="px-4 py-2.5 text-right">В сети</th>
                  <th className="px-5 py-2.5 text-right">Всего</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {data.deviceGroups.map((dg) => {
                  const groupDevices = data.devices.filter(
                    (d) => getDeviceGroupIds(d).includes(dg.id)
                  );
                  const online = groupDevices.filter(
                    (d) => d.status === 'online' || d.status === 'busy'
                  ).length;
                  return (
                    <tr
                      key={dg.id}
                      className="transition-colors hover:bg-slate-50"
                    >
                      <td className="px-5 py-3">
                        <div className="font-medium text-slate-900">
                          {dg.name}
                        </div>
                        <div className="font-mono text-xs text-slate-500 tabular-nums">
                          {dg.code} · VNC :{dg.vncPort || 5950}
                        </div>
                      </td>
                      <td className="px-4 py-3 font-mono text-xs text-slate-600 whitespace-nowrap">
                        {dg.networkZone}
                      </td>
                      <td className="px-4 py-3 text-right font-mono text-xs text-emerald-700 tabular-nums">
                        {online}
                      </td>
                      <td className="px-5 py-3 text-right font-mono text-xs text-slate-900 tabular-nums">
                        {groupDevices.length}
                      </td>
                    </tr>
                  );
                })}
                {data.deviceGroups.length === 0 && (
                  <tr>
                    <td
                      colSpan={4}
                      className="px-5 py-8 text-center text-xs text-slate-500"
                    >
                      Группы компьютеров ещё не созданы.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </section>
      </div>

      {/* Recent VNC Sessions */}
      <section className="rounded-xl border border-slate-200 bg-white">
        <div className="flex items-center justify-between border-b border-slate-200 px-5 py-4">
          <div>
            <h2 className="text-sm font-semibold text-slate-900">
              Последние VNC-сессии
            </h2>
            <p className="mt-0.5 text-xs text-slate-500">
              История прямых подключений внутри локальной сети и через веб-прокси консоли
            </p>
          </div>
          <div className="flex items-center gap-4 shrink-0">
            <button
              type="button"
              onClick={() => onNavigate('activity')}
              className="text-xs font-medium text-[#0052a5] hover:text-[#003d7d] whitespace-nowrap shrink-0"
            >
              Аналитика активности
            </button>
            <button
              type="button"
              onClick={() => onNavigate('device-groups')}
              className="text-xs font-medium text-slate-600 hover:text-slate-900 whitespace-nowrap shrink-0"
            >
              Подключиться к ПК
            </button>
          </div>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead>
              <tr className="border-b border-slate-100 text-xs font-medium text-slate-500">
                <th className="px-5 py-2.5">Время</th>
                <th className="px-4 py-2.5">Оператор</th>
                <th className="px-4 py-2.5">Узел (IP:порт)</th>
                <th className="px-4 py-2.5">Транспорт</th>
                <th className="px-4 py-2.5">Статус</th>
                <th className="px-5 py-2.5 text-right">Объём</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {(data.remoteSessions ?? []).slice(0, 6).map((sess) => {
                const statusLabel =
                  sess.status === 'active'
                    ? 'Активна'
                    : sess.status === 'ticket_issued'
                      ? 'Билет выдан'
                      : sess.status === 'proxy_connecting'
                        ? 'Подключение...'
                        : sess.status === 'awaiting_approval'
                          ? 'Ожидает подтверждения'
                          : sess.status === 'closed'
                            ? 'Завершена'
                            : sess.status === 'denied'
                              ? 'Отказ'
                              : 'Истекла';
                const statusColor =
                  sess.status === 'active'
                    ? 'text-emerald-700 font-medium'
                    : sess.status === 'denied'
                      ? 'text-red-700 font-medium'
                      : sess.status === 'closed'
                        ? 'text-slate-600'
                        : 'text-amber-700';
                const kb = Math.max(0, Math.round((sess.bytesTransferred || 0) / 1024));
                return (
                  <tr key={sess.id} className="hover:bg-slate-50">
                    <td className="px-5 py-2.5 font-mono text-xs text-slate-500 tabular-nums whitespace-nowrap">
                      {formatTime(sess.startedAt ?? sess.createdAt)}
                    </td>
                    <td className="px-4 py-2.5 font-mono text-xs text-slate-800 whitespace-nowrap">
                      {sess.operatorUsername}
                    </td>
                    <td className="px-4 py-2.5 font-mono text-xs text-slate-700 tabular-nums whitespace-nowrap">
                      {sess.deviceCode} · {sess.ipAddress}:{sess.vncPort}
                    </td>
                    <td className="px-4 py-2.5 text-xs text-slate-600 whitespace-nowrap">
                      {sess.transport === 'web' ? 'Веб-прокси' : 'Прямой TLS'}
                    </td>
                    <td className={`px-4 py-2.5 text-xs whitespace-nowrap ${statusColor}`}>
                      {statusLabel}
                    </td>
                    <td className="px-5 py-2.5 text-right font-mono text-xs text-slate-500 tabular-nums whitespace-nowrap">
                      {kb >= 1024 ? `${(kb / 1024).toFixed(1)} МБ` : `${kb} КБ`}
                    </td>
                  </tr>
                );
              })}
              {(data.remoteSessions ?? []).length === 0 && (
                <tr>
                  <td
                    colSpan={6}
                    className="px-5 py-6 text-center text-xs text-slate-500"
                  >
                    Активных или завершённых VNC-сессий пока нет.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </section>

      {/* Recent Audit Activity */}
      <section className="rounded-xl border border-slate-200 bg-white">
        <div className="flex items-center justify-between border-b border-slate-200 px-5 py-4">
          <div>
            <h2 className="text-sm font-semibold text-slate-900">
              Последние изменения в консоли
            </h2>
            <p className="mt-0.5 text-xs text-slate-500">
              Журнал действий с пользователями, группами и правилами доступа
            </p>
          </div>
          <button
            type="button"
            onClick={() => onNavigate('audit')}
            className="text-xs font-medium text-[#0052a5] hover:text-[#003d7d] whitespace-nowrap shrink-0"
          >
            Открыть журнал
          </button>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead>
              <tr className="border-b border-slate-100 text-xs font-medium text-slate-500">
                <th className="px-5 py-2.5">Время</th>
                <th className="px-4 py-2.5">Раздел</th>
                <th className="px-4 py-2.5">Описание</th>
                <th className="px-5 py-2.5 text-right">Администратор</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {data.auditEvents.slice(0, 6).map((evt) => (
                <tr key={evt.id} className="hover:bg-slate-50">
                  <td className="px-5 py-2.5 font-mono text-xs text-slate-500 tabular-nums whitespace-nowrap">
                    {formatTime(evt.createdAt)}
                  </td>
                  <td className="px-4 py-2.5 text-xs font-medium text-slate-700 whitespace-nowrap">
                    {ENTITY_LABELS[evt.entityType] ?? evt.entityType}
                  </td>
                  <td className="px-4 py-2.5 text-xs text-slate-700">
                    {evt.summary}
                  </td>
                  <td className="px-5 py-2.5 text-right font-mono text-xs text-slate-500 whitespace-nowrap">
                    {evt.actorEmail}
                  </td>
                </tr>
              ))}
              {data.auditEvents.length === 0 && (
                <tr>
                  <td
                    colSpan={4}
                    className="px-5 py-6 text-center text-xs text-slate-500"
                  >
                    События журнала пока отсутствуют.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}
