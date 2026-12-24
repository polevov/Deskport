import React, { useMemo, useState } from 'react';
import {
  Check,
  Copy,
  Pencil,
  Plus,
  Search,
  Trash2,
  UserMinus,
  UserPlus,
} from 'lucide-react';
import { api } from '../lib/api.ts';
import type {
  AccessGroup,
  AccessPolicy,
  AccessType,
  DeviceGroup,
  PermissionSet,
  ManagedUser,
} from '../types.ts';
import { ConfirmDialog, Modal } from './Modal.tsx';
import { ListAutoLoadFooter, useAutoLoadList } from './ListAutoLoad.tsx';

interface AccessGroupsSectionProps {
  accessGroups: AccessGroup[];
  deviceGroups: DeviceGroup[];
  users: ManagedUser[];
  policies: AccessPolicy[];
  onRefresh: () => Promise<void>;
  onNotify: (msg: string) => void;
  onOpenMatrix: () => void;
  externalCreateTrigger?: number;
}

const ACCESS_TYPE_LABELS: Record<AccessType, string> = {
  full: 'Полный доступ',
  restricted: 'По политикам',
  readonly: 'Только просмотр',
};

const PERMISSION_LABELS: Array<[keyof PermissionSet, string]> = [
  ['remoteControl', 'Управление экраном и вводом'],
  ['fileTransfer', 'Передача файлов'],
  ['clipboard', 'Синхронизация буфера обмена'],
  ['audio', 'Передача аудио'],
  ['restartDevice', 'Удалённая перезагрузка'],
  ['recordSession', 'Запись сессий на сервер'],
  ['tunnelTcp', 'TCP-туннелирование'],
];

const DEFAULT_PERM_SET: PermissionSet = {
  remoteControl: true,
  fileTransfer: true,
  clipboard: true,
  audio: false,
  restartDevice: false,
  recordSession: true,
  tunnelTcp: false,
};

const POLICY_LEVEL_LABELS: Record<string, string> = {
  full: 'Полный',
  rw: 'Управление',
  ro: 'Просмотр',
};

interface GroupFormState {
  name: string;
  code: string;
  description: string;
  accessType: AccessType;
  allowCrossGroup: boolean;
  defaultPermissions: PermissionSet;
}

const EMPTY_FORM: GroupFormState = {
  name: '',
  code: '',
  description: '',
  accessType: 'restricted',
  allowCrossGroup: false,
  defaultPermissions: { ...DEFAULT_PERM_SET },
};

export function AccessGroupsSection({
  accessGroups,
  deviceGroups,
  users,
  policies,
  onRefresh,
  onNotify,
  onOpenMatrix,
  externalCreateTrigger,
}: AccessGroupsSectionProps) {
  const [search, setSearch] = useState('');
  const [selectedId, setSelectedId] = useState<number | null>(
    accessGroups[0]?.id ?? null
  );
  const [addUserId, setAddUserId] = useState('');
  const [copiedConfig, setCopiedConfig] = useState(false);
  const [busy, setBusy] = useState(false);

  const [modalOpen, setModalOpen] = useState(false);
  const [editingGroup, setEditingGroup] = useState<AccessGroup | null>(null);
  const [form, setForm] = useState<GroupFormState>(EMPTY_FORM);
  const [formError, setFormError] = useState<string | null>(null);
  const [deletingGroup, setDeletingGroup] = useState<AccessGroup | null>(null);

  React.useEffect(() => {
    if (externalCreateTrigger && externalCreateTrigger > 0) {
      openCreateModal();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [externalCreateTrigger]);

  React.useEffect(() => {
    if (
      selectedId === null ||
      !accessGroups.some((g) => g.id === selectedId)
    ) {
      setSelectedId(accessGroups[0]?.id ?? null);
    }
  }, [accessGroups, selectedId]);

  const filteredGroups = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return accessGroups;
    return accessGroups.filter(
      (g) =>
        g.name.toLowerCase().includes(q) ||
        g.code.toLowerCase().includes(q) ||
        g.description.toLowerCase().includes(q)
    );
  }, [accessGroups, search]);

  const groupsList = useAutoLoadList(filteredGroups, {
    pageSize: 40,
    resetKey: search,
  });

  const selectedGroup = useMemo(
    () => accessGroups.find((g) => g.id === selectedId) ?? null,
    [accessGroups, selectedId]
  );

  const groupMembers = useMemo(() => {
    if (!selectedGroup) return [];
    return users.filter((u) => u.accessGroupId === selectedGroup.id);
  }, [users, selectedGroup]);

  const membersList = useAutoLoadList(groupMembers, {
    pageSize: 40,
    resetKey: String(selectedGroup?.id ?? 'none'),
  });

  const availableUsersToAdd = useMemo(() => {
    if (!selectedGroup) return [];
    return users.filter((u) => u.accessGroupId !== selectedGroup.id);
  }, [users, selectedGroup]);

  const groupPolicies = useMemo(() => {
    if (!selectedGroup) return [];
    const dgMap = new Map(deviceGroups.map((dg) => [dg.id, dg]));
    return policies
      .filter((p) => p.accessGroupId === selectedGroup.id)
      .map((p) => ({
        policy: p,
        deviceGroup: dgMap.get(p.deviceGroupId),
      }))
      .filter((item) => Boolean(item.deviceGroup));
  }, [policies, deviceGroups, selectedGroup]);

  function openCreateModal() {
    setEditingGroup(null);
    setForm({
      ...EMPTY_FORM,
      defaultPermissions: { ...DEFAULT_PERM_SET },
    });
    setFormError(null);
    setModalOpen(true);
  }

  function openEditModal(group: AccessGroup) {
    setEditingGroup(group);
    setForm({
      name: group.name,
      code: group.code,
      description: group.description,
      accessType: group.accessType,
      allowCrossGroup: group.allowCrossGroup,
      defaultPermissions: {
        ...DEFAULT_PERM_SET,
        ...(group.defaultPermissions ?? {}),
      },
    });
    setFormError(null);
    setModalOpen(true);
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!form.name.trim() || !form.code.trim()) {
      setFormError('Укажите название и код группы доступа.');
      return;
    }
    setBusy(true);
    setFormError(null);
    try {
      const payload = {
        name: form.name.trim(),
        code: form.code.trim().toUpperCase(),
        description: form.description.trim(),
        accessType: form.accessType,
        allowCrossGroup: form.allowCrossGroup,
        defaultPermissions: form.defaultPermissions,
      };
      if (editingGroup) {
        await api.updateAccessGroup(editingGroup.id, payload);
        onNotify(`Группа доступа «${payload.name}» обновлена`);
      } else {
        const created = await api.createAccessGroup(payload);
        setSelectedId(created.id);
        onNotify(`Группа доступа «${payload.name}» создана`);
      }
      setModalOpen(false);
      await onRefresh();
    } catch (error) {
      setFormError(
        error instanceof Error ? error.message : 'Ошибка сохранения группы'
      );
    } finally {
      setBusy(false);
    }
  }

  async function handleDeleteConfirm() {
    if (!deletingGroup) return;
    setBusy(true);
    try {
      await api.deleteAccessGroup(deletingGroup.id);
      onNotify(`Группа доступа «${deletingGroup.name}» удалена`);
      setDeletingGroup(null);
      await onRefresh();
    } catch (error) {
      onNotify(error instanceof Error ? error.message : 'Ошибка удаления');
    } finally {
      setBusy(false);
    }
  }

  async function handleAddMember() {
    if (!selectedGroup || !addUserId) return;
    setBusy(true);
    try {
      await api.updateUser(Number(addUserId), {
        accessGroupId: selectedGroup.id,
      });
      setAddUserId('');
      onNotify(`Пользователь добавлен в группу «${selectedGroup.name}»`);
      await onRefresh();
    } catch (error) {
      onNotify(
        error instanceof Error ? error.message : 'Не удалось добавить участника'
      );
    } finally {
      setBusy(false);
    }
  }

  async function handleRemoveMember(user: ManagedUser) {
    setBusy(true);
    try {
      await api.updateUser(user.id, { accessGroupId: null });
      onNotify(`${user.fullName} исключён из группы доступа`);
      await onRefresh();
    } catch (error) {
      onNotify(error instanceof Error ? error.message : 'Ошибка исключения');
    } finally {
      setBusy(false);
    }
  }

  function handleCopyJson() {
    if (!selectedGroup) return;
    const config = {
      group_code: selectedGroup.code,
      group_name: selectedGroup.name,
      access_type: selectedGroup.accessType,
      allow_cross_group: selectedGroup.allowCrossGroup,
      default_permissions: selectedGroup.defaultPermissions,
      allowed_device_groups: groupPolicies.map(({ policy, deviceGroup }) => ({
        device_group_code: deviceGroup!.code,
        level: policy.permissionLevel,
        control: policy.canControl,
        file_transfer: policy.canFileTransfer,
        clipboard: policy.canClipboard,
        audio: policy.canAudio,
        restart: policy.canRestart,
        require_approval: policy.requireApproval,
      })),
    };
    navigator.clipboard.writeText(JSON.stringify(config, null, 2));
    setCopiedConfig(true);
    setTimeout(() => setCopiedConfig(false), 1800);
  }

  return (
    <div className="overflow-hidden rounded-xl border border-slate-200 bg-white">
      <div className="grid grid-cols-1 divide-y divide-slate-200 lg:grid-cols-12 lg:divide-x lg:divide-y-0">
        {/* Left: Access groups list */}
        <div className="lg:col-span-5 flex flex-col">
          <div className="flex items-center justify-between gap-2 border-b border-slate-200 px-4 py-3">
            <div className="relative flex-1">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
              <input
                type="text"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Поиск группы доступа..."
                className="h-9 w-full rounded-lg border border-slate-200 bg-slate-50 pl-9 pr-3 text-sm text-slate-900 placeholder:text-slate-400 focus:border-[#0052a5] focus:bg-white focus:outline-none"
              />
            </div>
            <button
              type="button"
              onClick={openCreateModal}
              className="flex h-9 items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 text-xs font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap shrink-0"
            >
              <Plus className="h-3.5 w-3.5" />
              Создать
            </button>
          </div>

          <div ref={groupsList.scrollContainerRef} className="max-h-[65vh] overflow-y-auto divide-y divide-slate-100">
            {groupsList.visibleItems.map((group) => {
              const isSelected = group.id === selectedId;
              const membersCount = users.filter(
                (u) => u.accessGroupId === group.id
              ).length;
              const rulesCount = policies.filter(
                (p) => p.accessGroupId === group.id
              ).length;
              return (
                <div
                  key={group.id}
                  onClick={() => setSelectedId(group.id)}
                  role="button"
                  tabIndex={0}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      setSelectedId(group.id);
                    }
                  }}
                  className={`cursor-pointer px-4 py-3.5 transition-colors ${
                    isSelected ? 'bg-[#eef4fb]' : 'hover:bg-slate-50'
                  }`}
                >
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <div
                        className={`text-sm font-semibold truncate ${
                          isSelected ? 'text-[#0c1f38]' : 'text-slate-900'
                        }`}
                      >
                        {group.name}
                      </div>
                      <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-slate-500">
                        <span className="font-mono text-slate-600">
                          {group.code}
                        </span>
                        <span aria-hidden="true">·</span>
                        <span>
                          {ACCESS_TYPE_LABELS[group.accessType] ??
                            group.accessType}
                        </span>
                        <span aria-hidden="true">·</span>
                        <span className="tabular-nums">
                          {membersCount} польз.
                        </span>
                        <span aria-hidden="true">·</span>
                        <span className="tabular-nums">
                          {rulesCount} правил
                        </span>
                      </div>
                    </div>

                    <div
                      className="flex shrink-0 items-center gap-1"
                      onClick={(e) => e.stopPropagation()}
                    >
                      <button
                        type="button"
                        onClick={() => openEditModal(group)}
                        aria-label={`Редактировать ${group.name}`}
                        className="flex h-7 w-7 items-center justify-center rounded text-slate-400 hover:bg-white hover:text-slate-900"
                      >
                        <Pencil className="h-3.5 w-3.5" />
                      </button>
                      <button
                        type="button"
                        onClick={() => setDeletingGroup(group)}
                        aria-label={`Удалить ${group.name}`}
                        className="flex h-7 w-7 items-center justify-center rounded text-slate-400 hover:bg-red-50 hover:text-red-600"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  </div>
                </div>
              );
            })}

            {filteredGroups.length === 0 && (
              <div className="px-6 py-12 text-center">
                <p className="text-sm font-medium text-slate-900">
                  Группы доступа не найдены
                </p>
                <p className="mt-1 text-xs text-slate-500">
                  Создайте группу доступа для распределения прав пользователей.
                </p>
              </div>
            )}
            <div ref={groupsList.sentinelRef} className="h-1 w-full" aria-hidden="true" />
          </div>
          <ListAutoLoadFooter
            shown={groupsList.visibleCount}
            total={groupsList.totalCount}
            hasMore={groupsList.hasMore}
            onLoadMore={groupsList.loadMore}
            onShowAll={groupsList.showAll}
            nounLabel="групп"
            compact
          />
        </div>

        {/* Right: Selected Access Group Inspector */}
        <div className="lg:col-span-7 p-6">
          {selectedGroup ? (
            <div className="space-y-6">
              <div className="flex flex-wrap items-start justify-between gap-4 border-b border-slate-100 pb-5">
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <h2 className="text-lg font-semibold text-slate-900">
                      {selectedGroup.name}
                    </h2>
                    <span className="font-mono text-xs text-slate-500">
                      {selectedGroup.code}
                    </span>
                  </div>
                  <p className="mt-1 text-sm text-slate-600">
                    {selectedGroup.description || 'Описание не заполнено.'}
                  </p>
                  <div className="mt-2.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-slate-500">
                    <span>
                      Режим:{' '}
                      <strong className="font-medium text-slate-800">
                        {ACCESS_TYPE_LABELS[selectedGroup.accessType]}
                      </strong>
                    </span>
                    <span aria-hidden="true">·</span>
                    <span>
                      Межгрупповой доступ:{' '}
                      <strong className="font-medium text-slate-800">
                        {selectedGroup.allowCrossGroup ? 'Разрешён' : 'Запрещён'}
                      </strong>
                    </span>
                  </div>
                </div>

                <div className="flex items-center gap-2 shrink-0">
                  <button
                    type="button"
                    onClick={handleCopyJson}
                    className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 text-xs font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap"
                  >
                    {copiedConfig ? (
                      <>
                        <Check className="h-3.5 w-3.5 text-emerald-600" />
                        Скопировано JSON
                      </>
                    ) : (
                      <>
                        <Copy className="h-3.5 w-3.5" />
                        Экспорт JSON
                      </>
                    )}
                  </button>
                  <button
                    type="button"
                    onClick={() => openEditModal(selectedGroup)}
                    className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 text-xs font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap"
                  >
                    <Pencil className="h-3.5 w-3.5" />
                    Изменить
                  </button>
                </div>
              </div>

              {/* Default capabilities */}
              <div>
                <h3 className="text-xs font-semibold text-slate-900">
                  Базовые разрешения сессий
                </h3>
                <div className="mt-3 grid grid-cols-1 gap-x-6 gap-y-2 sm:grid-cols-2">
                  {PERMISSION_LABELS.map(([key, label]) => {
                    const enabled = Boolean(
                      selectedGroup.defaultPermissions?.[key]
                    );
                    return (
                      <div
                        key={key}
                        className="flex items-center justify-between border-b border-slate-100 py-1.5 text-xs"
                      >
                        <span className="text-slate-700">{label}</span>
                        <span
                          className={
                            enabled
                              ? 'font-medium text-emerald-700'
                              : 'text-slate-400'
                          }
                        >
                          {enabled ? 'Разрешено' : 'Запрещено'}
                        </span>
                      </div>
                    );
                  })}
                </div>
              </div>

              {/* Linked Computer Groups */}
              <div className="border-t border-slate-100 pt-5">
                <div className="flex items-center justify-between gap-2">
                  <h3 className="text-xs font-semibold text-slate-900">
                    Доступные группы компьютеров ({groupPolicies.length})
                  </h3>
                  <button
                    type="button"
                    onClick={onOpenMatrix}
                    className="text-xs font-medium text-[#0052a5] hover:text-[#003d7d] whitespace-nowrap"
                  >
                    Настроить в матрице
                  </button>
                </div>

                {groupPolicies.length > 0 ? (
                  <div className="mt-3 divide-y divide-slate-100 border-t border-slate-100">
                    {groupPolicies.map(({ policy, deviceGroup }) => (
                      <div
                        key={policy.id}
                        className="flex flex-wrap items-center justify-between gap-2 py-2.5 text-xs"
                      >
                        <div>
                          <span className="font-medium text-slate-900">
                            {deviceGroup!.name}
                          </span>
                          <span className="ml-2 font-mono text-slate-400">
                            {deviceGroup!.code}
                          </span>
                        </div>
                        <div className="flex items-center gap-2 text-slate-600">
                          <span className="font-medium text-slate-900">
                            {POLICY_LEVEL_LABELS[policy.permissionLevel] ??
                              policy.permissionLevel}
                          </span>
                          <span aria-hidden="true">·</span>
                          <span>
                            {[
                              policy.canControl && 'Управление',
                              policy.canFileTransfer && 'Файлы',
                              policy.canClipboard && 'Буфер',
                              policy.canRestart && 'Перезагрузка',
                              policy.requireApproval && 'Подтверждение',
                            ]
                              .filter(Boolean)
                              .join(', ') || 'Только просмотр'}
                          </span>
                        </div>
                      </div>
                    ))}
                  </div>
                ) : (
                  <p className="mt-2 text-xs text-slate-500">
                    Для этой группы ещё не назначены правила доступа к группам
                    компьютеров.
                  </p>
                )}
              </div>

              {/* Members in this Access Group */}
              <div className="border-t border-slate-100 pt-5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h3 className="text-xs font-semibold text-slate-900">
                    Участники группы ({groupMembers.length})
                  </h3>

                  {availableUsersToAdd.length > 0 && (
                    <div className="flex items-center gap-2">
                      <select
                        value={addUserId}
                        onChange={(e) => setAddUserId(e.target.value)}
                        aria-label="Добавить пользователя в группу"
                        className="h-8 rounded-lg border border-slate-200 bg-white px-2.5 text-xs text-slate-700 focus:border-[#0052a5] focus:outline-none"
                      >
                        <option value="">Добавить пользователя...</option>
                        {availableUsersToAdd.map((u) => (
                          <option key={u.id} value={String(u.id)}>
                            {u.fullName} ({u.username})
                          </option>
                        ))}
                      </select>
                      <button
                        type="button"
                        disabled={!addUserId || busy}
                        onClick={handleAddMember}
                        className="inline-flex h-8 items-center gap-1 rounded-lg bg-[#0052a5] px-3 text-xs font-medium text-white hover:bg-[#003d7d] disabled:opacity-50 whitespace-nowrap"
                      >
                        <UserPlus className="h-3.5 w-3.5" />
                        Добавить
                      </button>
                    </div>
                  )}
                </div>

                {groupMembers.length > 0 ? (
                  <div className="mt-3 overflow-hidden rounded-lg border border-slate-100">
                    <div
                      ref={membersList.scrollContainerRef}
                      className="max-h-[320px] overflow-y-auto divide-y divide-slate-100 px-3"
                    >
                      {membersList.visibleItems.map((member) => (
                        <div
                          key={member.id}
                          className="flex items-center justify-between gap-3 py-2.5 text-xs"
                        >
                          <div className="min-w-0">
                            <span className="font-medium text-slate-900">
                              {member.fullName}
                            </span>
                            <span className="ml-2 font-mono text-slate-500">
                              {member.username}
                            </span>
                            <span className="ml-2 text-slate-400">
                              · {member.email}
                            </span>
                          </div>
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => handleRemoveMember(member)}
                            title="Исключить из группы"
                            className="inline-flex items-center gap-1 text-xs text-slate-500 hover:text-red-600 whitespace-nowrap shrink-0"
                          >
                            <UserMinus className="h-3.5 w-3.5" />
                            Исключить
                          </button>
                        </div>
                      ))}
                      <div ref={membersList.sentinelRef} className="h-1 w-full" aria-hidden="true" />
                    </div>
                    <ListAutoLoadFooter
                      shown={membersList.visibleCount}
                      total={membersList.totalCount}
                      hasMore={membersList.hasMore}
                      onLoadMore={membersList.loadMore}
                      onShowAll={membersList.showAll}
                      nounLabel="участников"
                      compact
                    />
                  </div>
                ) : (
                  <p className="mt-2 text-xs text-slate-500">
                    В группе пока нет участников. Выберите пользователя выше,
                    чтобы добавить его.
                  </p>
                )}
              </div>
            </div>
          ) : (
            <div className="py-16 text-center text-sm text-slate-500">
              Выберите группу доступа слева или создайте новую.
            </div>
          )}
        </div>
      </div>

      {/* Create / Edit Access Group Modal */}
      <Modal
        open={modalOpen}
        title={
          editingGroup
            ? `Редактирование: ${editingGroup.name}`
            : 'Новая группа доступа'
        }
        subtitle="Параметры группы пользователей и разрешения сессий по умолчанию"
        onClose={() => setModalOpen(false)}
      >
        <form onSubmit={handleSubmit} className="space-y-4">
          {formError && (
            <div className="rounded-lg border border-red-200 bg-red-50 px-3.5 py-2.5 text-xs text-red-700">
              {formError}
            </div>
          )}

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
            <div className="sm:col-span-2">
              <label className="block text-xs font-medium text-slate-700">
                Название группы
              </label>
              <input
                type="text"
                required
                value={form.name}
                onChange={(e) =>
                  setForm((f) => ({ ...f, name: e.target.value }))
                }
                placeholder="Инженеры поддержки L2"
                className="mt-1 h-9 w-full rounded-lg border border-slate-200 px-3 text-sm text-slate-900 focus:border-[#0052a5] focus:outline-none"
              />
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-700">
                Код группы
              </label>
              <input
                type="text"
                required
                value={form.code}
                onChange={(e) =>
                  setForm((f) => ({ ...f, code: e.target.value.toUpperCase() }))
                }
                placeholder="GRP-SUP-L2"
                className="mt-1 h-9 w-full rounded-lg border border-slate-200 px-3 font-mono text-sm text-slate-900 focus:border-[#0052a5] focus:outline-none"
              />
            </div>
          </div>

          <div>
            <label className="block text-xs font-medium text-slate-700">
              Описание
            </label>
            <textarea
              rows={2}
              value={form.description}
              onChange={(e) =>
                setForm((f) => ({ ...f, description: e.target.value }))
              }
              placeholder="Назначение группы и ограничения по безопасности"
              className="mt-1 w-full rounded-lg border border-slate-200 px-3 py-2 text-sm text-slate-900 focus:border-[#0052a5] focus:outline-none"
            />
          </div>

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div>
              <label className="block text-xs font-medium text-slate-700">
                Режим доступа
              </label>
              <select
                value={form.accessType}
                onChange={(e) =>
                  setForm((f) => ({
                    ...f,
                    accessType: e.target.value as AccessType,
                  }))
                }
                className="mt-1 h-9 w-full rounded-lg border border-slate-200 bg-white px-3 text-sm text-slate-900 focus:border-[#0052a5] focus:outline-none"
              >
                <option value="restricted">По политикам матрицы</option>
                <option value="full">Полный доступ</option>
                <option value="readonly">Только просмотр</option>
              </select>
            </div>

            <div className="flex items-end pb-1.5">
              <label className="flex items-center gap-2 text-xs font-medium text-slate-700 cursor-pointer">
                <input
                  type="checkbox"
                  checked={form.allowCrossGroup}
                  onChange={(e) =>
                    setForm((f) => ({
                      ...f,
                      allowCrossGroup: e.target.checked,
                    }))
                  }
                  className="h-4 w-4 rounded border-slate-300 text-[#0052a5] focus:ring-[#0052a5]"
                />
                Разрешить межгрупповое взаимодействие
              </label>
            </div>
          </div>

          <div className="border-t border-slate-100 pt-4">
            <div className="text-xs font-semibold text-slate-900">
              Базовые разрешения сессии
            </div>
            <div className="mt-3 grid grid-cols-1 gap-2.5 sm:grid-cols-2">
              {PERMISSION_LABELS.map(([key, label]) => (
                <label
                  key={key}
                  className="flex items-center gap-2 text-xs text-slate-700 cursor-pointer"
                >
                  <input
                    type="checkbox"
                    checked={form.defaultPermissions[key]}
                    onChange={(e) =>
                      setForm((f) => ({
                        ...f,
                        defaultPermissions: {
                          ...f.defaultPermissions,
                          [key]: e.target.checked,
                        },
                      }))
                    }
                    className="h-4 w-4 rounded border-slate-300 text-[#0052a5] focus:ring-[#0052a5]"
                  />
                  <span>{label}</span>
                </label>
              ))}
            </div>
          </div>

          <div className="flex items-center justify-end gap-3 border-t border-slate-100 pt-4">
            <button
              type="button"
              onClick={() => setModalOpen(false)}
              className="rounded-lg border border-slate-200 bg-white px-4 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50"
            >
              Отмена
            </button>
            <button
              type="submit"
              disabled={busy}
              className="rounded-lg bg-[#0052a5] px-4 py-2 text-sm font-medium text-white hover:bg-[#003d7d] disabled:opacity-50"
            >
              {busy
                ? 'Сохранение...'
                : editingGroup
                  ? 'Сохранить'
                  : 'Создать группу'}
            </button>
          </div>
        </form>
      </Modal>

      <ConfirmDialog
        open={Boolean(deletingGroup)}
        title="Удалить группу доступа?"
        description={
          deletingGroup
            ? `Группа «${deletingGroup.name}» и все связанные с ней правила в матрице доступа будут удалены. Участники останутся в системе без назначенной группы.`
            : ''
        }
        busy={busy}
        onCancel={() => setDeletingGroup(null)}
        onConfirm={handleDeleteConfirm}
      />
    </div>
  );
}
