import React, { useEffect, useMemo, useState } from 'react';
import {
  ArrowRight,
  Check,
  Copy,
  FolderPlus,
  Monitor,
  Save,
  Server,
} from 'lucide-react';
import { api } from '../lib/api.ts';
import { getDeviceGroupIds } from '../lib/policy-engine.ts';
import type {
  AvailableAgentUpdate,
  Device,
  DeviceGroup,
  DownloadPlatform,
  WorkspaceSettings,
} from '../types.ts';
import type { NavSection } from './OverviewSection.tsx';

const UPDATE_PLATFORM_LABELS: Record<DownloadPlatform, string> = {
  windows: 'Windows',
  ubuntu: 'Ubuntu',
  opensuse: 'openSUSE',
};

interface SettingsSectionProps {
  settings: WorkspaceSettings;
  deviceGroups: DeviceGroup[];
  devices: Device[];
  serverVersion?: string;
  availableAgentUpdates?: AvailableAgentUpdate[];
  availableViewerUpdates?: AvailableAgentUpdate[];
  onRefresh: () => Promise<void>;
  onNotify: (message: string) => void;
  onNavigate: (section: NavSection) => void;
}

export function SettingsSection({
  settings,
  deviceGroups,
  devices,
  serverVersion = '',
  availableAgentUpdates = [],
  availableViewerUpdates = [],
  onRefresh,
  onNotify,
  onNavigate,
}: SettingsSectionProps) {
  const selectableGroups = useMemo(
    () => deviceGroups.filter((g) => !g.isAllDevices),
    [deviceGroups]
  );

  const [selectedGroupId, setSelectedGroupId] = useState<string>(
    settings.defaultDeviceGroupId !== null ? String(settings.defaultDeviceGroupId) : ''
  );
  const [ignoreAgentGroupCode, setIgnoreAgentGroupCode] = useState<boolean>(
    settings.ignoreAgentGroupCode
  );
  const [autoUpdateAgents, setAutoUpdateAgents] = useState<boolean>(
    Boolean(settings.autoUpdateAgents)
  );
  const [saving, setSaving] = useState(false);
  const [assigning, setAssigning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  useEffect(() => {
    setSelectedGroupId(
      settings.defaultDeviceGroupId !== null ? String(settings.defaultDeviceGroupId) : ''
    );
    setIgnoreAgentGroupCode(settings.ignoreAgentGroupCode);
    setAutoUpdateAgents(Boolean(settings.autoUpdateAgents));
  }, [
    settings.defaultDeviceGroupId,
    settings.ignoreAgentGroupCode,
    settings.autoUpdateAgents,
  ]);

  const parsedSelectedId = selectedGroupId ? Number(selectedGroupId) : null;
  const selectedGroup = selectableGroups.find((g) => g.id === parsedSelectedId) ?? null;

  const isDirty =
    parsedSelectedId !== settings.defaultDeviceGroupId ||
    ignoreAgentGroupCode !== settings.ignoreAgentGroupCode ||
    autoUpdateAgents !== Boolean(settings.autoUpdateAgents);

  const enabledUpdateGroups = useMemo(
    () => deviceGroups.filter((g) => Boolean(g.autoUpdateAgents)),
    [deviceGroups]
  );

  const unassignedDevices = useMemo(
    () => devices.filter((d) => getDeviceGroupIds(d).length === 0),
    [devices]
  );

  async function handleSave(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setSaving(true);
    try {
      await api.updateSettings({
        defaultDeviceGroupId: parsedSelectedId,
        ignoreAgentGroupCode,
        autoUpdateAgents,
      });
      await onRefresh();
      onNotify('Настройки консоли сохранены');
    } catch (err) {
      setError(
        err instanceof Error ? err.message : 'Не удалось сохранить настройки'
      );
    } finally {
      setSaving(false);
    }
  }

  async function handleAssignUnassigned() {
    if (!settings.defaultDeviceGroupId || unassignedDevices.length === 0) return;
    setError(null);
    setAssigning(true);
    try {
      const targetGroup = selectableGroups.find(
        (g) => g.id === settings.defaultDeviceGroupId
      );
      await api.bulkMoveDevices(
        unassignedDevices.map((d) => d.id),
        settings.defaultDeviceGroupId
      );
      await onRefresh();
      onNotify(
        `Перенесено компьютеров (${unassignedDevices.length}) в группу «${
          targetGroup?.name ?? ''
        }»`
      );
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : 'Не удалось перенести компьютеры без группы'
      );
    } finally {
      setAssigning(false);
    }
  }

  function handleCopy(key: string, value: string) {
    navigator.clipboard
      ?.writeText(value)
      .then(() => {
        setCopiedKey(key);
        setTimeout(() => setCopiedKey(null), 1800);
      })
      .catch(() => {
        onNotify('Не удалось скопировать в буфер обмена');
      });
  }

  const savedDefaultGroup = selectableGroups.find(
    (g) => g.id === settings.defaultDeviceGroupId
  );

  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-lg font-semibold text-slate-900">Настройки консоли</h2>
        <p className="mt-0.5 text-sm text-slate-500">
          Правила автоматической регистрации новых компьютеров и параметры приёма VNC-агентов.
        </p>
      </div>

      {error && (
        <div
          role="alert"
          className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800"
        >
          {error}
        </div>
      )}

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-3">
        {/* Main Auto-Registration Card */}
        <form
          onSubmit={handleSave}
          className="lg:col-span-2 rounded-lg border border-[#d8e0eb] bg-white"
        >
          <div className="border-b border-[#e5ebf2] px-5 py-4 flex items-center justify-between gap-4">
            <div className="flex items-center gap-2.5 min-w-0">
              <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md bg-[#eef4fb] text-[#0052a5]">
                <Monitor className="h-4 w-4" />
              </div>
              <div className="min-w-0">
                <h3 className="text-sm font-semibold text-slate-900">
                  Автоматическая регистрация новых компьютеров
                </h3>
                <p className="text-xs text-slate-500">
                  Определяет, в какую группу попадут хосты при первом heartbeat от агента
                </p>
              </div>
            </div>
            {settings.updatedAt && (
              <span className="hidden sm:inline text-[11px] text-slate-400 whitespace-nowrap">
                Обновлено:{' '}
                {new Date(settings.updatedAt).toLocaleString('ru-RU', {
                  day: '2-digit',
                  month: '2-digit',
                  hour: '2-digit',
                  minute: '2-digit',
                })}
                {settings.updatedBy ? ` · ${settings.updatedBy}` : ''}
              </span>
            )}
          </div>

          <div className="p-5 space-y-5">
            <div>
              <label
                htmlFor="default-device-group"
                className="block text-xs font-semibold text-slate-700"
              >
                Группа компьютеров по умолчанию
              </label>
              <p className="mt-1 text-xs text-slate-500">
                Новые компьютеры, подключающиеся через{' '}
                <code className="rounded bg-slate-100 px-1 py-0.5 font-mono text-[11px] text-slate-700">
                  /api/client/heartbeat
                </code>
                , будут автоматически помещаться в выбранную группу.
              </p>

              <div className="mt-2.5 flex flex-wrap items-center gap-2.5">
                <select
                  id="default-device-group"
                  value={selectedGroupId}
                  onChange={(e) => setSelectedGroupId(e.target.value)}
                  className="h-9 min-w-[260px] flex-1 max-w-md rounded-md border border-[#cdd7e3] bg-white px-3 text-sm text-slate-900 focus:border-[#0052a5] focus:outline-none"
                >
                  <option value="">Не назначать группу (оставлять без группы)</option>
                  {selectableGroups.map((group) => (
                    <option key={group.id} value={String(group.id)}>
                      {group.name} ({group.code}) — VNC:{group.vncPort}
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  onClick={() => onNavigate('device-groups')}
                  className="inline-flex h-9 items-center gap-1.5 rounded-md border border-[#cdd7e3] bg-white px-3 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-50 whitespace-nowrap"
                >
                  <FolderPlus className="h-3.5 w-3.5 text-slate-500" />
                  Управление группами
                </button>
              </div>

              {selectedGroup && (
                <div className="mt-3 rounded-md border border-[#e2e9f2] bg-[#f8fafc] px-3.5 py-2.5 text-xs text-slate-600 flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
                    <span>
                      Код:{' '}
                      <code className="font-mono font-medium text-slate-900">
                        {selectedGroup.code}
                      </code>
                    </span>
                    <span>
                      Зона:{' '}
                      <span className="font-medium text-slate-800">
                        {selectedGroup.networkZone}
                      </span>
                    </span>
                    <span>
                      Режим:{' '}
                      <span className="font-medium text-slate-800">
                        {selectedGroup.silentMode ? 'тихий' : 'с подтверждением'}
                      </span>
                    </span>
                  </div>
                  <button
                    type="button"
                    onClick={() => handleCopy('groupCode', selectedGroup.code)}
                    className="inline-flex items-center gap-1 text-[#0052a5] hover:underline whitespace-nowrap"
                  >
                    {copiedKey === 'groupCode' ? (
                      <>
                        <Check className="h-3.5 w-3.5" />
                        Скопировано
                      </>
                    ) : (
                      <>
                        <Copy className="h-3.5 w-3.5" />
                        Скопировать код
                      </>
                    )}
                  </button>
                </div>
              )}
            </div>

            <div className="border-t border-[#eef2f6] pt-4">
              <label className="flex items-start gap-3 cursor-pointer">
                <input
                  type="checkbox"
                  checked={ignoreAgentGroupCode}
                  onChange={(e) => setIgnoreAgentGroupCode(e.target.checked)}
                  className="mt-0.5 h-4 w-4 rounded border-slate-300 text-[#0052a5] focus:ring-[#0052a5]"
                />
                <span>
                  <span className="block text-sm font-medium text-slate-900">
                    Всегда помещать новые ПК в группу по умолчанию
                  </span>
                  <span className="mt-0.5 block text-xs text-slate-500">
                    Если включено, код группы (<code className="font-mono">groupCode</code>) из
                    конфига агента игнорируется при первичной регистрации — все новые хосты
                    сначала попадают в выбранную выше группу. Если выключено, группа по
                    умолчанию используется только когда агент не передал корректный код группы.
                  </span>
                </span>
              </label>
              <p className="mt-3 text-xs text-slate-500">
                Для уже зарегистрированных компьютеров настройка не перезаписывает группу,
                назначенную администратором вручную. Глобальная группа «Все компьютеры»
                (<code className="font-mono">ALL-DEVICES</code>) продолжает применять свои
                политики ко всем устройствам автоматически.
              </p>
            </div>

            <div className="border-t border-[#eef2f6] pt-4">
              <label className="flex items-start gap-3 cursor-pointer">
                <input
                  type="checkbox"
                  checked={autoUpdateAgents}
                  onChange={(e) => setAutoUpdateAgents(e.target.checked)}
                  className="mt-0.5 h-4 w-4 rounded border-slate-300 text-[#0052a5] focus:ring-[#0052a5]"
                />
                <span>
                  <span className="block text-sm font-medium text-slate-900">
                    Включить автоматическое обновление хост-агентов (глобально)
                  </span>
                  <span className="mt-0.5 block text-xs text-slate-500">
                    Агенты скачивают только пакеты (<code className="font-mono">*-setup.exe</code>,{' '}
                    <code className="font-mono">*.deb</code>,{' '}
                    <code className="font-mono">*.rpm</code>) из{' '}
                    <code className="font-mono">dist-clients/</code> по HTTPS со строгой
                    проверкой контрольной суммы из{' '}
                    <code className="font-mono">SHA256SUMS.txt</code>, вне активных
                    VNC-сеансов. Обновление выполняется только в тех группах компьютеров,
                    где включён флаг автообновления (можно начать с пилотной группы).
                  </span>
                </span>
              </label>
              <div className="mt-2.5 pl-7 text-xs text-slate-500">
                Групп с включённым автообновлением:{' '}
                <span className="font-semibold text-slate-800 tabular-nums">
                  {enabledUpdateGroups.length}
                </span>
                {enabledUpdateGroups.length > 0 && (
                  <span className="ml-1 text-slate-500">
                    ({enabledUpdateGroups.map((g) => g.code).join(', ')})
                  </span>
                )}
              </div>
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[#e5ebf2] bg-[#f8fafc] px-5 py-3.5 rounded-b-lg">
            <span className="text-xs text-slate-500">
              {isDirty
                ? 'Есть несохранённые изменения'
                : savedDefaultGroup
                  ? `Активная группа по умолчанию: ${savedDefaultGroup.name} (${savedDefaultGroup.code})`
                  : 'Новые ПК без кода группы остаются без группы'}
            </span>
            <button
              type="submit"
              disabled={saving || !isDirty}
              className="inline-flex h-9 items-center gap-1.5 rounded-md bg-[#0052a5] px-4 text-xs font-medium text-white transition-colors hover:bg-[#003d7d] disabled:opacity-50"
            >
              <Save className="h-3.5 w-3.5" />
              {saving ? 'Сохранение...' : 'Сохранить настройки'}
            </button>
          </div>
        </form>

        {/* Side Info Cards */}
        <div className="space-y-4">
          <div className="rounded-lg border border-[#d8e0eb] bg-white p-5 space-y-3">
            <div className="flex items-center gap-2">
              <Server className="h-4 w-4 text-[#0052a5]" />
              <h3 className="text-sm font-semibold text-slate-900">
                Приём VNC-агентов
              </h3>
            </div>
            <div className="space-y-2 text-xs text-slate-600">
              <div className="flex items-center justify-between gap-2">
                <span className="text-slate-500">Endpoint регистрации</span>
                <button
                  type="button"
                  onClick={() => handleCopy('endpoint', '/api/client/heartbeat')}
                  className="inline-flex items-center gap-1 font-mono text-[11px] text-[#0052a5] hover:underline"
                >
                  /api/client/heartbeat
                  {copiedKey === 'endpoint' ? (
                    <Check className="h-3 w-3" />
                  ) : (
                    <Copy className="h-3 w-3" />
                  )}
                </button>
              </div>
              <div className="flex items-center justify-between gap-2">
                <span className="text-slate-500">Авторизация агентов</span>
                <span className="font-medium text-emerald-700">По адресу сервера</span>
              </div>
              <div className="flex items-center justify-between gap-2">
                <span className="text-slate-500">Компьютеров без группы</span>
                <span className="font-mono font-semibold text-slate-900 tabular-nums">
                  {unassignedDevices.length}
                </span>
              </div>
            </div>

            {unassignedDevices.length > 0 && savedDefaultGroup && (
              <div className="border-t border-[#eef2f6] pt-3">
                <button
                  type="button"
                  disabled={assigning}
                  onClick={handleAssignUnassigned}
                  className="w-full rounded-md border border-[#0052a5] bg-[#eef4fb] px-3 py-2 text-xs font-medium text-[#0052a5] transition-colors hover:bg-[#dfeaf8] disabled:opacity-50"
                >
                  {assigning
                    ? 'Перенос...'
                    : `Назначить «${savedDefaultGroup.name}» (${unassignedDevices.length} ПК)`}
                </button>
              </div>
            )}

            <div className="border-t border-[#eef2f6] pt-3">
              <button
                type="button"
                onClick={() => onNavigate('clients')}
                className="inline-flex items-center gap-1 text-xs font-medium text-[#0052a5] hover:underline"
              >
                Перейти к дистрибутивам и сборке
                <ArrowRight className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>

          <div className="rounded-lg border border-[#d8e0eb] bg-white p-5 space-y-3">
            <div>
              <h4 className="text-xs font-semibold text-slate-900">Версии компонентов</h4>
              <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 font-mono text-[11px] text-slate-600">
                <span>Сервер <span className="font-semibold text-slate-900">v{serverVersion || '—'}</span></span>
              </div>
            </div>
            <div className="border-t border-slate-100 pt-2.5">
              <h5 className="text-xs font-semibold text-slate-800">Хост-агенты</h5>
              {availableAgentUpdates.length === 0 ? (
                <p className="mt-1 text-xs text-slate-500">Пакеты агентов не найдены в dist-clients/.</p>
              ) : (
                <ul className="mt-1 divide-y divide-slate-100 text-xs">
                  {availableAgentUpdates.map((item) => (
                    <li key={`${item.platform}-${item.arch}`} className="flex items-center justify-between gap-2 py-1">
                      <span className="text-slate-700">{UPDATE_PLATFORM_LABELS[item.platform]} {item.arch}</span>
                      <span className="font-mono text-[11px] text-slate-900">v{item.version}</span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
            <div className="border-t border-slate-100 pt-2.5">
              <h5 className="text-xs font-semibold text-slate-800">Просмотрщик</h5>
              {availableViewerUpdates.length === 0 ? (
                <p className="mt-1 text-xs text-slate-500">Пакеты просмотрщика не найдены в dist-clients/.</p>
              ) : (
                <ul className="mt-1 divide-y divide-slate-100 text-xs">
                  {availableViewerUpdates.map((item) => (
                    <li key={`${item.platform}-${item.arch}`} className="flex items-center justify-between gap-2 py-1">
                      <span className="text-slate-700">{UPDATE_PLATFORM_LABELS[item.platform]} {item.arch}</span>
                      <span className="font-mono text-[11px] text-slate-900">v{item.version}</span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
