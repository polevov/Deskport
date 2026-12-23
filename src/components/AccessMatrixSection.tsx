import React, { useMemo, useState } from 'react';
import { ShieldCheck, ShieldOff } from 'lucide-react';
import { api } from '../lib/api.ts';
import {
  evaluateEffectiveAccess,
  isAllDevicesGroup,
} from '../lib/policy-engine.ts';
import type {
  AccessEvaluationResponse,
  AccessGroup,
  AccessPolicy,
  Device,
  DeviceGroup,
  ManagedUser,
  PermissionLevel,
  VncStrategyOptions,
} from '../types.ts';
import { Modal } from './Modal.tsx';

interface AccessMatrixSectionProps {
  accessGroups: AccessGroup[];
  deviceGroups: DeviceGroup[];
  policies: AccessPolicy[];
  users: ManagedUser[];
  devices: Device[];
  onRefresh: () => Promise<void>;
  onNotify: (msg: string) => void;
}

const LEVEL_META: Record<
  PermissionLevel,
  { label: string; cellClass: string; textClass: string }
> = {
  full: {
    label: 'Полный',
    cellClass: 'bg-[#eef4fb] hover:bg-blue-100/70',
    textClass: 'text-[#0c1f38]',
  },
  rw: {
    label: 'Управление',
    cellClass: 'bg-emerald-50/70 hover:bg-emerald-100/60',
    textClass: 'text-emerald-900',
  },
  ro: {
    label: 'Просмотр',
    cellClass: 'bg-amber-50/70 hover:bg-amber-100/60',
    textClass: 'text-amber-900',
  },
};

interface PolicyEditorState {
  accessGroup: AccessGroup;
  deviceGroup: DeviceGroup;
  existingPolicy: AccessPolicy | null;
  permissionLevel: PermissionLevel;
  canControl: boolean;
  canFileTransfer: boolean;
  canClipboard: boolean;
  canAudio: boolean;
  canRestart: boolean;
  requireApproval: boolean;
}

export function AccessMatrixSection({
  accessGroups,
  deviceGroups,
  policies,
  users,
  devices,
  onRefresh,
  onNotify,
}: AccessMatrixSectionProps) {
  const [editor, setEditor] = useState<PolicyEditorState | null>(null);
  const [busy, setBusy] = useState(false);
  const [editorError, setEditorError] = useState<string | null>(null);

  // Access Simulator state
  const [simUserId, setSimUserId] = useState<string>(
    users[0] ? String(users[0].id) : ''
  );
  const [simDeviceId, setSimDeviceId] = useState<string>(
    devices[0] ? String(devices[0].id) : ''
  );
  const [serverEvalBusy, setServerEvalBusy] = useState(false);
  const [serverEvalResult, setServerEvalResult] = useState<{
    checkedAt: string;
    data: AccessEvaluationResponse;
  } | null>(null);

  const policyLookup = useMemo(() => {
    const map = new Map<string, AccessPolicy>();
    for (const p of policies) {
      map.set(`${p.accessGroupId}:${p.deviceGroupId}`, p);
    }
    return map;
  }, [policies]);

  function openCellEditor(accessGroup: AccessGroup, deviceGroup: DeviceGroup) {
    const existing =
      policyLookup.get(`${accessGroup.id}:${deviceGroup.id}`) ?? null;
    setEditorError(null);
    if (existing) {
      setEditor({
        accessGroup,
        deviceGroup,
        existingPolicy: existing,
        permissionLevel: existing.permissionLevel,
        canControl: existing.canControl,
        canFileTransfer: existing.canFileTransfer,
        canClipboard: existing.canClipboard,
        canAudio: existing.canAudio,
        canRestart: existing.canRestart,
        requireApproval: existing.requireApproval,
      });
    } else {
      const defaults = accessGroup.defaultPermissions;
      setEditor({
        accessGroup,
        deviceGroup,
        existingPolicy: null,
        permissionLevel:
          accessGroup.accessType === 'full'
            ? 'full'
            : accessGroup.accessType === 'readonly'
              ? 'ro'
              : 'rw',
        canControl: defaults?.remoteControl ?? true,
        canFileTransfer: defaults?.fileTransfer ?? true,
        canClipboard: defaults?.clipboard ?? true,
        canAudio: defaults?.audio ?? false,
        canRestart: defaults?.restartDevice ?? false,
        requireApproval: false,
      });
    }
  }

  function applyLevelPreset(level: PermissionLevel) {
    setEditor((prev) => {
      if (!prev) return null;
      if (level === 'full') {
        return {
          ...prev,
          permissionLevel: 'full',
          canControl: true,
          canFileTransfer: true,
          canClipboard: true,
          canAudio: true,
          canRestart: true,
          requireApproval: false,
        };
      }
      if (level === 'ro') {
        return {
          ...prev,
          permissionLevel: 'ro',
          canControl: false,
          canFileTransfer: false,
          canClipboard: false,
          canAudio: false,
          canRestart: false,
          requireApproval: false,
        };
      }
      return {
        ...prev,
        permissionLevel: 'rw',
        canControl: true,
        canFileTransfer: true,
        canClipboard: true,
        canAudio: false,
        canRestart: false,
      };
    });
  }

  async function handleSavePolicy(e: React.FormEvent) {
    e.preventDefault();
    if (!editor) return;
    setBusy(true);
    setEditorError(null);
    try {
      await api.savePolicy({
        accessGroupId: editor.accessGroup.id,
        deviceGroupId: editor.deviceGroup.id,
        permissionLevel: editor.permissionLevel,
        canControl: editor.canControl,
        canFileTransfer: editor.canFileTransfer,
        canClipboard: editor.canClipboard,
        canAudio: editor.canAudio,
        canRestart: editor.canRestart,
        requireApproval: editor.requireApproval,
      });
      onNotify(
        `Правило «${editor.accessGroup.name} → ${editor.deviceGroup.name}» сохранено`
      );
      setEditor(null);
      await onRefresh();
    } catch (error) {
      setEditorError(
        error instanceof Error ? error.message : 'Не удалось сохранить правило'
      );
    } finally {
      setBusy(false);
    }
  }

  async function handleRevokePolicy() {
    if (!editor?.existingPolicy) return;
    setBusy(true);
    setEditorError(null);
    try {
      await api.deletePolicy(editor.existingPolicy.id);
      onNotify(
        `Доступ «${editor.accessGroup.name} → ${editor.deviceGroup.name}» отозван`
      );
      setEditor(null);
      await onRefresh();
    } catch (error) {
      setEditorError(
        error instanceof Error ? error.message : 'Не удалось отозвать доступ'
      );
    } finally {
      setBusy(false);
    }
  }

  // Evaluate effective access for simulator using shared policy engine
  const evaluation = useMemo(() => {
    const user = users.find((u) => String(u.id) === simUserId) ?? null;
    const device = devices.find((d) => String(d.id) === simDeviceId) ?? null;
    if (!user || !device) return null;

    return evaluateEffectiveAccess({
      user,
      device,
      accessGroups,
      deviceGroups,
      policies,
    });
  }, [simUserId, simDeviceId, users, devices, accessGroups, deviceGroups, policies]);

  async function handleRunServerEnforcementTest() {
    if (!simUserId || !simDeviceId) return;
    setServerEvalBusy(true);
    try {
      const data = await api.evaluateAccess({
        userId: Number(simUserId),
        deviceId: Number(simDeviceId),
        recordAudit: true,
      });
      setServerEvalResult({
        checkedAt: new Date().toLocaleTimeString('ru-RU'),
        data,
      });
      onNotify(
        data.allowed
          ? 'Серверная проверка: доступ разрешён (событие записано в аудит)'
          : 'Серверная проверка: доступ запрещён (отказ записан в аудит)'
      );
      await onRefresh();
    } catch (error) {
      onNotify(
        error instanceof Error
          ? error.message
          : 'Не удалось выполнить проверку доступа на сервере'
      );
    } finally {
      setServerEvalBusy(false);
    }
  }

  return (
    <div className="space-y-6">
      {/* Interactive Access Matrix */}
      <section className="overflow-hidden rounded-xl border border-slate-200 bg-white">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 px-5 py-4">
          <div>
            <h2 className="text-sm font-semibold text-slate-900">
              Матрица прав: Группы доступа → Группы компьютеров
            </h2>
            <p className="mt-0.5 text-xs text-slate-500">
              Нажмите на любую ячейку, чтобы выдать доступ, настроить разрешения
              сессии или отозвать правило
            </p>
          </div>
          <div className="flex items-center gap-4 text-xs text-slate-500">
            <span className="font-medium text-blue-800">Полный</span>
            <span aria-hidden="true">·</span>
            <span className="font-medium text-emerald-800">Управление</span>
            <span aria-hidden="true">·</span>
            <span className="font-medium text-amber-800">Просмотр</span>
            <span aria-hidden="true">·</span>
            <span className="text-slate-400">Нет доступа</span>
          </div>
        </div>

        {accessGroups.length > 0 && deviceGroups.length > 0 ? (
          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-left text-sm">
              <thead>
                <tr className="border-b border-slate-200 bg-slate-50/70">
                  <th className="min-w-56 border-r border-slate-200 px-5 py-3 text-xs font-semibold text-slate-700">
                    Группа доступа \ Группа компьютеров
                  </th>
                  {deviceGroups.map((dg) => {
                    const isAll = isAllDevicesGroup(dg);
                    return (
                      <th
                        key={dg.id}
                        className={`min-w-44 border-r border-slate-200 px-4 py-3 last:border-r-0 ${
                          isAll ? 'bg-[#eef4fb]/50' : ''
                        }`}
                      >
                        <div className="text-xs font-semibold text-slate-900">
                          {dg.name}
                        </div>
                        <div className="mt-0.5 font-mono text-[11px] font-normal text-slate-500">
                          {dg.code}
                          {isAll ? ' · глобально' : ''}
                          {dg.require2fa ? ' · 2FA' : ''}
                        </div>
                      </th>
                    );
                  })}
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200">
                {accessGroups.map((ag) => (
                  <tr key={ag.id}>
                    <td className="border-r border-slate-200 bg-slate-50/30 px-5 py-3.5">
                      <div className="text-xs font-semibold text-slate-900">
                        {ag.name}
                      </div>
                      <div className="mt-0.5 font-mono text-[11px] text-slate-500">
                        {ag.code}
                      </div>
                    </td>
                    {deviceGroups.map((dg) => {
                      const policy = policyLookup.get(`${ag.id}:${dg.id}`);
                      const meta = policy
                        ? LEVEL_META[policy.permissionLevel]
                        : null;
                      return (
                        <td
                          key={dg.id}
                          className="border-r border-slate-200 p-0 last:border-r-0"
                        >
                          <button
                            type="button"
                            onClick={() => openCellEditor(ag, dg)}
                            className={`flex h-full min-h-16 w-full flex-col items-start justify-center px-4 py-3 text-left transition-colors focus-visible:outline-2 focus-visible:outline-inset focus-visible:outline-blue-600 ${
                              meta
                                ? meta.cellClass
                                : 'bg-white hover:bg-slate-50'
                            }`}
                          >
                            {policy && meta ? (
                              <>
                                <span
                                  className={`text-xs font-semibold ${meta.textClass}`}
                                >
                                  {meta.label}
                                </span>
                                <span className="mt-0.5 text-[11px] text-slate-600">
                                  {[
                                    policy.canFileTransfer && 'Файлы',
                                    policy.canClipboard && 'Буфер',
                                    policy.canRestart && 'Перезагр.',
                                    policy.requireApproval && 'Подтв.',
                                  ]
                                    .filter(Boolean)
                                    .join(' · ') || 'Базовый'}
                                </span>
                              </>
                            ) : (
                              <span className="text-xs text-slate-400">
                                Нет доступа
                              </span>
                            )}
                          </button>
                        </td>
                      );
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <div className="px-6 py-12 text-center text-sm text-slate-500">
            Создайте хотя бы одну группу доступа и одну группу компьютеров, чтобы
            настроить матрицу прав.
          </div>
        )}
      </section>

      {/* Effective Access Simulator */}
      <section className="rounded-xl border border-slate-200 bg-white p-6">
        <div>
          <h2 className="text-sm font-semibold text-slate-900">
            Проверка эффективного доступа
          </h2>
          <p className="mt-0.5 text-xs text-slate-500">
            Выберите пользователя и целевой компьютер, чтобы проверить результат
            применения политик, статуса аккаунта и требований 2FA
          </p>
        </div>

        <div className="mt-4 grid grid-cols-1 gap-4 md:grid-cols-2">
          <div>
            <label className="block text-xs font-medium text-slate-700">
              Пользователь
            </label>
            <select
              value={simUserId}
              onChange={(e) => setSimUserId(e.target.value)}
              className="mt-1 h-9 w-full rounded-lg border border-slate-200 bg-white px-3 text-sm text-slate-900 focus:border-[#0052a5] focus:outline-none"
            >
              <option value="">Выберите пользователя...</option>
              {users.map((u) => (
                <option key={u.id} value={String(u.id)}>
                  {u.fullName} ({u.username})
                </option>
              ))}
            </select>
          </div>

          <div>
            <label className="block text-xs font-medium text-slate-700">
              Целевой компьютер
            </label>
            <select
              value={simDeviceId}
              onChange={(e) => setSimDeviceId(e.target.value)}
              className="mt-1 h-9 w-full rounded-lg border border-slate-200 bg-white px-3 text-sm text-slate-900 focus:border-[#0052a5] focus:outline-none"
            >
              <option value="">Выберите компьютер...</option>
              {devices.map((d) => (
                <option key={d.id} value={String(d.id)}>
                  {d.hostname} — {d.deviceId}
                </option>
              ))}
            </select>
          </div>
        </div>

        {evaluation && (
          <div className="mt-5 space-y-4 border-t border-slate-100 pt-5">
            <div className="flex flex-wrap items-start justify-between gap-4">
              <div className="flex items-start gap-3">
                {evaluation.allowed ? (
                  <ShieldCheck className="mt-0.5 h-5 w-5 shrink-0 text-emerald-600" />
                ) : (
                  <ShieldOff className="mt-0.5 h-5 w-5 shrink-0 text-red-600" />
                )}
                <div>
                  <div
                    className={`text-sm font-semibold ${
                      evaluation.allowed ? 'text-emerald-800' : 'text-red-800'
                    }`}
                  >
                    {evaluation.allowed
                      ? 'Подключение разрешено'
                      : 'Подключение запрещено'}
                  </div>
                  <p className="mt-1 text-xs text-slate-600">
                    {evaluation.reason}
                  </p>
                  <div className="mt-2 font-mono text-xs text-slate-500">
                    {evaluation.user.username} (
                    {evaluation.accessGroup?.code ?? 'без группы'}) →{' '}
                    {evaluation.device.hostname} (
                    {evaluation.deviceGroup?.code ?? 'без группы'})
                  </div>
                </div>
              </div>

              <div className="flex flex-col items-start gap-2 sm:items-end">
                <button
                  type="button"
                  disabled={serverEvalBusy}
                  onClick={handleRunServerEnforcementTest}
                  className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-50 disabled:opacity-50 whitespace-nowrap"
                >
                  {serverEvalBusy
                    ? 'Проверка на сервере...'
                    : 'Проверить на сервере'}
                </button>
                {serverEvalResult && (
                  <span className="font-mono text-[11px] text-slate-500 tabular-nums">
                    Сервер ({serverEvalResult.checkedAt}):{' '}
                    <span
                      className={
                        serverEvalResult.data.allowed
                          ? 'font-medium text-emerald-700'
                          : 'font-medium text-red-700'
                      }
                    >
                      {serverEvalResult.data.allowed ? 'ALLOW' : 'DENY'}
                    </span>{' '}
                    · записано в аудит
                  </span>
                )}
              </div>
            </div>

            {evaluation.allowed && evaluation.strategyOptions && (
              <div className="border-t border-slate-100 pt-4">
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                  <div className="text-xs font-semibold text-slate-900">
                    Параметры политики сессии (применяются на{' '}
                    <code className="font-mono font-normal text-slate-700">
                      WS-прокси VNC и хост-агенте
                    </code>
                    )
                  </div>
                  <div className="text-xs text-slate-500">
                    {[
                      evaluation.policy?.canControl
                        ? 'Управление экраном'
                        : 'Только просмотр',
                      evaluation.policy?.canFileTransfer && 'Передача файлов',
                      evaluation.policy?.canClipboard && 'Буфер обмена',
                      evaluation.policy?.canAudio && 'Аудио',
                      evaluation.policy?.canRestart && 'Перезагрузка',
                      evaluation.policy?.requireApproval &&
                        'Запрос подтверждения',
                    ]
                      .filter(Boolean)
                      .join(' · ')}
                  </div>
                </div>

                <dl className="mt-2.5 grid grid-cols-2 gap-x-6 gap-y-2 border-t border-slate-100 pt-2.5 sm:grid-cols-4 lg:grid-cols-7">
                  {(
                    Object.entries(evaluation.strategyOptions) as Array<
                      [keyof VncStrategyOptions, string]
                    >
                  ).map(([key, value]) => (
                    <div key={key} className="min-w-0">
                      <dt className="truncate font-mono text-[11px] text-slate-500">
                        {key}
                      </dt>
                      <dd
                        className={`mt-0.5 font-mono text-xs font-medium tabular-nums ${
                          value === 'N' || value === 'view'
                            ? 'text-amber-700'
                            : value === 'Y' || value === 'full'
                              ? 'text-emerald-700'
                              : 'text-slate-700'
                        }`}
                      >
                        {value || '—'}
                      </dd>
                    </div>
                  ))}
                </dl>
              </div>
            )}
          </div>
        )}
      </section>

      {/* Cell Policy Editor Modal */}
      <Modal
        open={Boolean(editor)}
        title={
          editor
            ? `${editor.accessGroup.name} → ${editor.deviceGroup.name}`
            : 'Правило доступа'
        }
        subtitle={
          editor
            ? `${editor.accessGroup.code} → ${editor.deviceGroup.code}`
            : undefined
        }
        onClose={() => setEditor(null)}
      >
        {editor && (
          <form onSubmit={handleSavePolicy} className="space-y-5">
            {editorError && (
              <div className="rounded-lg border border-red-200 bg-red-50 px-3.5 py-2.5 text-xs text-red-700">
                {editorError}
              </div>
            )}

            {isAllDevicesGroup(editor.deviceGroup) && (
              <div className="rounded-lg border border-[#c7dcf5] bg-[#eef4fb] px-3.5 py-2.5 text-xs text-[#0c1f38]">
                Глобальное правило: действует на все компьютеры организации (включая хосты без группы), если для конкретной группы компьютера не задана отдельная политика.
              </div>
            )}

            <div>
              <div className="text-xs font-medium text-slate-700">
                Уровень доступа
              </div>
              <div className="mt-2 grid grid-cols-3 gap-2">
                {(
                  [
                    ['full', 'Полный'],
                    ['rw', 'Управление'],
                    ['ro', 'Просмотр'],
                  ] as const
                ).map(([level, label]) => (
                  <button
                    key={level}
                    type="button"
                    onClick={() => applyLevelPreset(level)}
                    className={`rounded-lg border px-3 py-2 text-xs font-medium transition-colors ${
                      editor.permissionLevel === level
                        ? 'border-blue-600 bg-[#eef4fb] text-[#0c1f38]'
                        : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-50'
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>

            <div className="space-y-2.5 border-t border-slate-100 pt-4">
              <div className="text-xs font-semibold text-slate-900">
                Гранулярные возможности сессии
              </div>

              {(
                [
                  ['canControl', 'Управление клавиатурой и мышью'],
                  ['canFileTransfer', 'Передача файлов'],
                  ['canClipboard', 'Общий буфер обмена'],
                  ['canAudio', 'Передача звука'],
                  ['canRestart', 'Удалённая перезагрузка компьютера'],
                  [
                    'requireApproval',
                    'Требовать подтверждение пользователя на удалённом экране',
                  ],
                ] as const
              ).map(([field, label]) => (
                <label
                  key={field}
                  className="flex items-center gap-2.5 text-sm text-slate-700 cursor-pointer"
                >
                  <input
                    type="checkbox"
                    checked={editor[field]}
                    onChange={(e) =>
                      setEditor((prev) =>
                        prev ? { ...prev, [field]: e.target.checked } : null
                      )
                    }
                    className="h-4 w-4 rounded border-slate-300 text-[#0052a5] focus:ring-[#0052a5]"
                  />
                  <span>{label}</span>
                </label>
              ))}
            </div>

            <div className="flex flex-wrap items-center justify-between gap-3 border-t border-slate-100 pt-4">
              {editor.existingPolicy ? (
                <button
                  type="button"
                  disabled={busy}
                  onClick={handleRevokePolicy}
                  className="rounded-lg border border-red-200 bg-white px-3.5 py-2 text-xs font-medium text-red-700 hover:bg-red-50 disabled:opacity-50"
                >
                  Отозвать доступ
                </button>
              ) : (
                <div />
              )}

              <div className="flex items-center gap-2.5">
                <button
                  type="button"
                  onClick={() => setEditor(null)}
                  className="rounded-lg border border-slate-200 bg-white px-4 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50"
                >
                  Отмена
                </button>
                <button
                  type="submit"
                  disabled={busy}
                  className="rounded-lg bg-[#0052a5] px-4 py-2 text-sm font-medium text-white hover:bg-[#003d7d] disabled:opacity-50"
                >
                  {busy ? 'Сохранение...' : 'Сохранить правило'}
                </button>
              </div>
            </div>
          </form>
        )}
      </Modal>
    </div>
  );
}
