import React, { useMemo, useState } from 'react';
import { Pencil, Plus, Search, Trash2, UserCheck, UserX } from 'lucide-react';
import { api } from '../lib/api.ts';
import type {
  AccessGroup,
  ManagedUser,
  UserRole,
  UserStatus,
} from '../types.ts';
import { ConfirmDialog, Modal } from './Modal.tsx';
import { ListAutoLoadFooter, useAutoLoadList } from './ListAutoLoad.tsx';

interface UsersSectionProps {
  users: ManagedUser[];
  accessGroups: AccessGroup[];
  onRefresh: () => Promise<void>;
  onNotify: (msg: string) => void;
  externalCreateTrigger?: number;
}

const ROLE_LABELS: Record<UserRole, string> = {
  admin: 'Администратор',
  manager: 'Менеджер',
  user: 'Пользователь',
};

const STATUS_META: Record<UserStatus, { label: string; className: string }> = {
  active: { label: 'Активен', className: 'text-emerald-700' },
  disabled: { label: 'Отключён', className: 'text-red-700' },
  invited: { label: 'Приглашён', className: 'text-amber-700' },
};

interface UserFormState {
  username: string;
  fullName: string;
  email: string;
  role: UserRole;
  status: UserStatus;
  accessGroupId: string;
  mfaEnabled: boolean;
  note: string;
  password: string;
  clearPassword: boolean;
}

const EMPTY_FORM: UserFormState = {
  username: '',
  fullName: '',
  email: '',
  role: 'user',
  status: 'active',
  accessGroupId: '',
  mfaEnabled: false,
  note: '',
  password: '',
  clearPassword: false,
};

export function UsersSection({
  users,
  accessGroups,
  onRefresh,
  onNotify,
  externalCreateTrigger,
}: UsersSectionProps) {
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState<'all' | UserStatus>('all');
  const [groupFilter, setGroupFilter] = useState<string>('all');
  const [selectedIds, setSelectedIds] = useState<number[]>([]);
  const [bulkGroupId, setBulkGroupId] = useState<string>('');
  const [busy, setBusy] = useState(false);

  const [modalOpen, setModalOpen] = useState(false);
  const [editingUser, setEditingUser] = useState<ManagedUser | null>(null);
  const [form, setForm] = useState<UserFormState>(EMPTY_FORM);
  const [formError, setFormError] = useState<string | null>(null);

  const [deletingUser, setDeletingUser] = useState<ManagedUser | null>(null);

  // Open create modal when top bar primary CTA is clicked
  React.useEffect(() => {
    if (externalCreateTrigger && externalCreateTrigger > 0) {
      openCreateModal();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [externalCreateTrigger]);

  const groupMap = useMemo(() => {
    const map = new Map<number, AccessGroup>();
    accessGroups.forEach((g) => map.set(g.id, g));
    return map;
  }, [accessGroups]);

  const activeAdminCount = useMemo(
    () =>
      users.filter((u) => u.role === 'admin' && u.status === 'active').length,
    [users]
  );

  function getUserProtection(user: ManagedUser) {
    const isLastActiveAdmin =
      user.role === 'admin' &&
      user.status === 'active' &&
      activeAdminCount <= 1;
    const isSystemAdmin = Boolean(user.isSystemAdmin);
    const cannotDelete = isLastActiveAdmin || isSystemAdmin;
    const reason = isLastActiveAdmin
      ? 'Нельзя удалить или отключить последнего активного администратора'
      : isSystemAdmin
        ? 'Основная учётная запись администратора консоли защищена от удаления'
        : '';
    return { isLastActiveAdmin, isSystemAdmin, cannotDelete, reason };
  }

  const filteredUsers = useMemo(() => {
    const q = search.trim().toLowerCase();
    return users.filter((u) => {
      if (statusFilter !== 'all' && u.status !== statusFilter) return false;
      if (groupFilter === 'none' && u.accessGroupId !== null) return false;
      if (
        groupFilter !== 'all' &&
        groupFilter !== 'none' &&
        String(u.accessGroupId ?? '') !== groupFilter
      ) {
        return false;
      }
      if (!q) return true;
      return (
        u.fullName.toLowerCase().includes(q) ||
        u.username.toLowerCase().includes(q) ||
        u.email.toLowerCase().includes(q) ||
        u.note.toLowerCase().includes(q)
      );
    });
  }, [users, search, statusFilter, groupFilter]);

  const usersList = useAutoLoadList(filteredUsers, {
    pageSize: 50,
    resetKey: `${search}|${statusFilter}|${groupFilter}`,
  });

  function openCreateModal() {
    setEditingUser(null);
    setForm({
      ...EMPTY_FORM,
      accessGroupId: accessGroups[0] ? String(accessGroups[0].id) : '',
    });
    setFormError(null);
    setModalOpen(true);
  }

  function openEditModal(user: ManagedUser) {
    setEditingUser(user);
    setForm({
      username: user.username,
      fullName: user.fullName,
      email: user.email,
      role: user.role,
      status: user.status,
      accessGroupId: user.accessGroupId ? String(user.accessGroupId) : '',
      mfaEnabled: user.mfaEnabled,
      note: user.note,
      password: '',
      clearPassword: false,
    });
    setFormError(null);
    setModalOpen(true);
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!form.username.trim() || !form.fullName.trim() || !form.email.trim()) {
      setFormError('Заполните логин, ФИО и email пользователя.');
      return;
    }
    if (form.password && form.password.length < 8) {
      setFormError('Пароль пользователя должен содержать минимум 8 символов.');
      return;
    }
    setBusy(true);
    setFormError(null);
    try {
      const payload = {
        username: form.username.trim(),
        fullName: form.fullName.trim(),
        email: form.email.trim(),
        role: form.role,
        status: form.status,
        accessGroupId: form.accessGroupId ? Number(form.accessGroupId) : null,
        mfaEnabled: form.mfaEnabled,
        note: form.note.trim(),
        ...(form.clearPassword
          ? { clearPassword: true }
          : form.password
            ? { password: form.password }
            : {}),
      };
      if (editingUser) {
        await api.updateUser(editingUser.id, payload);
        onNotify(`Пользователь ${payload.fullName} обновлён`);
      } else {
        await api.createUser(payload);
        onNotify(`Пользователь ${payload.fullName} добавлен`);
      }
      setModalOpen(false);
      await onRefresh();
    } catch (error) {
      setFormError(
        error instanceof Error ? error.message : 'Не удалось сохранить изменения'
      );
    } finally {
      setBusy(false);
    }
  }

  async function handleToggleStatus(user: ManagedUser) {
    setBusy(true);
    try {
      const nextStatus: UserStatus =
        user.status === 'active' ? 'disabled' : 'active';
      await api.updateUser(user.id, { status: nextStatus });
      onNotify(
        nextStatus === 'active'
          ? `Учётная запись ${user.username} активирована`
          : `Учётная запись ${user.username} отключена`
      );
      await onRefresh();
    } catch (error) {
      onNotify(
        error instanceof Error ? error.message : 'Ошибка обновления статуса'
      );
    } finally {
      setBusy(false);
    }
  }

  async function handleDeleteConfirm() {
    if (!deletingUser) return;
    setBusy(true);
    try {
      await api.deleteUser(deletingUser.id);
      setSelectedIds((prev) => prev.filter((id) => id !== deletingUser.id));
      onNotify(`Пользователь ${deletingUser.fullName} удалён`);
      setDeletingUser(null);
      await onRefresh();
    } catch (error) {
      onNotify(error instanceof Error ? error.message : 'Ошибка удаления');
    } finally {
      setBusy(false);
    }
  }

  async function handleBulkMove() {
    if (selectedIds.length === 0) return;
    setBusy(true);
    try {
      const targetGroupId =
        bulkGroupId === '' || bulkGroupId === 'none'
          ? null
          : Number(bulkGroupId);
      await api.bulkMoveUsers(selectedIds, targetGroupId);
      onNotify(`Обновлена группа доступа для ${selectedIds.length} пользователей`);
      setSelectedIds([]);
      setBulkGroupId('');
      await onRefresh();
    } catch (error) {
      onNotify(error instanceof Error ? error.message : 'Ошибка переноса');
    } finally {
      setBusy(false);
    }
  }

  const allVisibleSelected =
    filteredUsers.length > 0 &&
    filteredUsers.every((u) => selectedIds.includes(u.id));

  function toggleSelectAll() {
    if (allVisibleSelected) {
      const visibleSet = new Set(filteredUsers.map((u) => u.id));
      setSelectedIds((prev) => prev.filter((id) => !visibleSet.has(id)));
    } else {
      const merged = new Set([
        ...selectedIds,
        ...filteredUsers.map((u) => u.id),
      ]);
      setSelectedIds(Array.from(merged));
    }
  }

  function toggleOne(id: number) {
    setSelectedIds((prev) =>
      prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]
    );
  }

  return (
    <div className="space-y-4">
      {/* Filter toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-200 bg-white px-4 py-3">
        <div className="flex flex-wrap items-center gap-3">
          <div className="relative">
            <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Поиск по ФИО, логину, email..."
              className="h-9 w-64 rounded-lg border border-slate-200 bg-slate-50 pl-9 pr-3 text-sm text-slate-900 placeholder:text-slate-400 focus:border-[#0052a5] focus:bg-white focus:outline-none"
            />
          </div>

          <select
            value={groupFilter}
            onChange={(e) => setGroupFilter(e.target.value)}
            aria-label="Фильтр по группе доступа"
            className="h-9 rounded-lg border border-slate-200 bg-white px-3 text-xs font-medium text-slate-700 focus:border-[#0052a5] focus:outline-none"
          >
            <option value="all">Все группы доступа</option>
            <option value="none">Без группы доступа</option>
            {accessGroups.map((g) => (
              <option key={g.id} value={String(g.id)}>
                {g.name}
              </option>
            ))}
          </select>

          <div className="flex items-center gap-1 rounded-lg bg-slate-100 p-1">
            {(
              [
                ['all', 'Все'],
                ['active', 'Активные'],
                ['disabled', 'Отключены'],
                ['invited', 'Приглашены'],
              ] as const
            ).map(([value, label]) => (
              <button
                key={value}
                type="button"
                onClick={() => setStatusFilter(value)}
                className={`rounded-md px-2.5 py-1 text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
                  statusFilter === value
                    ? 'bg-white text-slate-900 shadow-xs'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                {label}
              </button>
            ))}
          </div>
        </div>

        <div className="text-xs text-slate-500 tabular-nums whitespace-nowrap">
          Показано {filteredUsers.length} из {users.length}
        </div>
      </div>

      {/* Bulk action bar */}
      {selectedIds.length > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[#c7dcf5] bg-[#eef4fb] px-4 py-2.5">
          <div className="text-xs font-medium text-[#0c1f38] tabular-nums">
            Выбрано пользователей: {selectedIds.length}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <select
              value={bulkGroupId}
              onChange={(e) => setBulkGroupId(e.target.value)}
              aria-label="Целевая группа доступа"
              className="h-8 rounded-lg border border-[#c7dcf5] bg-white px-2.5 text-xs text-slate-800 focus:border-[#0052a5] focus:outline-none"
            >
              <option value="">Выберите группу доступа...</option>
              <option value="none">Снять привязку к группе</option>
              {accessGroups.map((g) => (
                <option key={g.id} value={String(g.id)}>
                  {g.name} ({g.code})
                </option>
              ))}
            </select>
            <button
              type="button"
              disabled={busy || bulkGroupId === ''}
              onClick={handleBulkMove}
              className="h-8 rounded-lg bg-[#0052a5] px-3 text-xs font-medium text-white transition-colors hover:bg-[#003d7d] disabled:opacity-50 whitespace-nowrap shrink-0"
            >
              Перенести в группу
            </button>
            <button
              type="button"
              onClick={() => setSelectedIds([])}
              className="h-8 rounded-lg border border-slate-200 bg-white px-3 text-xs font-medium text-slate-600 hover:bg-slate-50 whitespace-nowrap shrink-0"
            >
              Сбросить
            </button>
          </div>
        </div>
      )}

      {/* Users Table */}
      <div className="overflow-hidden rounded-xl border border-slate-200 bg-white">
        <div ref={usersList.scrollContainerRef} className="max-h-[65vh] overflow-auto">
          <table className="w-full text-left text-sm">
            <thead className="sticky top-0 z-10 bg-slate-50 shadow-[0_1px_0_0_rgb(226_232_240)]">
              <tr className="text-xs font-medium text-slate-500">
                <th className="w-10 px-4 py-3">
                  <input
                    type="checkbox"
                    checked={allVisibleSelected}
                    onChange={toggleSelectAll}
                    aria-label="Выбрать всех пользователей"
                    className="h-4 w-4 rounded border-slate-300 text-[#0052a5] focus:ring-[#0052a5]"
                  />
                </th>
                <th className="px-4 py-3">Пользователь</th>
                <th className="px-4 py-3">Email</th>
                <th className="px-4 py-3">Роль</th>
                <th className="px-4 py-3">Группа доступа</th>
                <th className="px-4 py-3">MFA</th>
                <th className="px-4 py-3">Статус</th>
                <th className="px-4 py-3 text-right">Действия</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {usersList.visibleItems.map((user) => {
                const group = user.accessGroupId
                  ? groupMap.get(user.accessGroupId)
                  : undefined;
                const statusInfo = STATUS_META[user.status] ?? {
                  label: user.status,
                  className: 'text-slate-600',
                };
                const prot = getUserProtection(user);
                return (
                  <tr
                    key={user.id}
                    className="transition-colors hover:bg-slate-50"
                  >
                    <td className="px-4 py-3">
                      <input
                        type="checkbox"
                        checked={selectedIds.includes(user.id)}
                        onChange={() => toggleOne(user.id)}
                        aria-label={`Выбрать ${user.fullName}`}
                        className="h-4 w-4 rounded border-slate-300 text-[#0052a5] focus:ring-[#0052a5]"
                      />
                    </td>
                    <td className="px-4 py-3">
                      <div className="flex flex-wrap items-center gap-1.5 font-medium text-slate-900">
                        <span>{user.fullName}</span>
                        {prot.isSystemAdmin && (
                          <span className="text-[11px] font-medium text-[#0052a5]">
                            (основной админ)
                          </span>
                        )}
                        {!prot.isSystemAdmin && prot.isLastActiveAdmin && (
                          <span className="text-[11px] font-medium text-amber-700">
                            (последний админ)
                          </span>
                        )}
                      </div>
                      <div className="font-mono text-xs text-slate-500">
                        {user.username}
                        {user.note ? ` · ${user.note}` : ''}
                      </div>
                    </td>
                    <td className="px-4 py-3 font-mono text-xs text-slate-600 whitespace-nowrap">
                      {user.email}
                    </td>
                    <td className="px-4 py-3 text-xs text-slate-700 whitespace-nowrap">
                      {ROLE_LABELS[user.role] ?? user.role}
                    </td>
                    <td className="px-4 py-3 text-xs whitespace-nowrap">
                      {group ? (
                        <div>
                          <span className="font-medium text-slate-900">
                            {group.name}
                          </span>
                          <span className="ml-1.5 font-mono text-slate-400">
                            {group.code}
                          </span>
                        </div>
                      ) : (
                        <span className="text-slate-400">Не назначена</span>
                      )}
                    </td>
                    <td className="px-4 py-3 text-xs whitespace-nowrap">
                      <span
                        className={
                          user.mfaEnabled
                            ? 'font-medium text-emerald-700'
                            : 'text-slate-400'
                        }
                      >
                        {user.mfaEnabled ? 'Включена' : 'Выкл'}
                      </span>
                    </td>
                    <td className="px-4 py-3 text-xs font-medium whitespace-nowrap">
                      <span className={statusInfo.className}>
                        {statusInfo.label}
                      </span>
                    </td>
                    <td className="px-4 py-3">
                      <div className="flex items-center justify-end gap-1">
                        <button
                          type="button"
                          onClick={() => openEditModal(user)}
                          title="Редактировать"
                          aria-label={`Редактировать ${user.fullName}`}
                          className="flex h-8 w-8 items-center justify-center rounded-md text-slate-500 transition-colors hover:bg-slate-100 hover:text-slate-900"
                        >
                          <Pencil className="h-3.5 w-3.5" />
                        </button>
                        <button
                          type="button"
                          disabled={busy || prot.cannotDelete}
                          onClick={() => handleToggleStatus(user)}
                          title={
                            prot.cannotDelete
                              ? prot.reason
                              : user.status === 'active'
                                ? 'Отключить учётную запись'
                                : 'Активировать учётную запись'
                          }
                          aria-label={
                            user.status === 'active'
                              ? `Отключить ${user.fullName}`
                              : `Активировать ${user.fullName}`
                          }
                          className="flex h-8 w-8 items-center justify-center rounded-md text-slate-500 transition-colors hover:bg-slate-100 hover:text-slate-900 disabled:cursor-not-allowed disabled:opacity-35 disabled:hover:bg-transparent"
                        >
                          {user.status === 'active' ? (
                            <UserX className="h-3.5 w-3.5" />
                          ) : (
                            <UserCheck className="h-3.5 w-3.5" />
                          )}
                        </button>
                        <button
                          type="button"
                          disabled={busy || prot.cannotDelete}
                          onClick={() => setDeletingUser(user)}
                          title={
                            prot.cannotDelete
                              ? prot.reason
                              : 'Удалить пользователя'
                          }
                          aria-label={`Удалить ${user.fullName}`}
                          className="flex h-8 w-8 items-center justify-center rounded-md text-slate-500 transition-colors hover:bg-red-50 hover:text-red-600 disabled:cursor-not-allowed disabled:opacity-35 disabled:hover:bg-transparent disabled:hover:text-slate-500"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    </td>
                  </tr>
                );
              })}

              {filteredUsers.length === 0 && (
                <tr>
                  <td colSpan={8} className="px-6 py-12 text-center">
                    <p className="text-sm font-medium text-slate-900">
                      Пользователи не найдены
                    </p>
                    <p className="mt-1 text-xs text-slate-500">
                      Измените параметры поиска или добавьте нового пользователя.
                    </p>
                    <button
                      type="button"
                      onClick={openCreateModal}
                      className="mt-4 inline-flex items-center gap-1.5 rounded-lg bg-[#0052a5] px-3.5 py-2 text-xs font-medium text-white hover:bg-[#003d7d]"
                    >
                      <Plus className="h-3.5 w-3.5" />
                      Добавить пользователя
                    </button>
                  </td>
                </tr>
              )}
            </tbody>
          </table>
          <div ref={usersList.sentinelRef} className="h-1 w-full" aria-hidden="true" />
        </div>
        <ListAutoLoadFooter
          shown={usersList.visibleCount}
          total={usersList.totalCount}
          hasMore={usersList.hasMore}
          onLoadMore={usersList.loadMore}
          onShowAll={usersList.showAll}
          nounLabel="пользователей"
        />
      </div>

      {/* Create / Edit Modal */}
      <Modal
        open={modalOpen}
        title={
          editingUser
            ? `Редактирование: ${editingUser.fullName}`
            : 'Новый пользователь'
        }
        subtitle="Учётная запись сотрудника и привязка к группе доступа"
        onClose={() => setModalOpen(false)}
      >
        <form onSubmit={handleSubmit} className="space-y-4">
          {formError && (
            <div className="rounded-lg border border-red-200 bg-red-50 px-3.5 py-2.5 text-xs text-red-700">
              {formError}
            </div>
          )}

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div>
              <label className="block text-xs font-medium text-slate-700">
                ФИО
              </label>
              <input
                type="text"
                required
                value={form.fullName}
                onChange={(e) =>
                  setForm((f) => ({ ...f, fullName: e.target.value }))
                }
                placeholder="Иван Смирнов"
                className="mt-1 h-9 w-full rounded-lg border border-slate-200 px-3 text-sm text-slate-900 focus:border-[#0052a5] focus:outline-none"
              />
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-700">
                Логин
              </label>
              <input
                type="text"
                required
                disabled={Boolean(editingUser?.isSystemAdmin)}
                value={form.username}
                onChange={(e) =>
                  setForm((f) => ({ ...f, username: e.target.value }))
                }
                placeholder="i.smirnov"
                className="mt-1 h-9 w-full rounded-lg border border-slate-200 px-3 font-mono text-sm text-slate-900 disabled:bg-slate-50 disabled:text-slate-500 focus:border-[#0052a5] focus:outline-none"
              />
            </div>
          </div>

          <div>
            <label className="block text-xs font-medium text-slate-700">
              Корпоративный Email
            </label>
            <input
              type="email"
              required
              value={form.email}
              onChange={(e) =>
                setForm((f) => ({ ...f, email: e.target.value }))
              }
              placeholder="i.smirnov@corp.local"
              className="mt-1 h-9 w-full rounded-lg border border-slate-200 px-3 font-mono text-sm text-slate-900 focus:border-[#0052a5] focus:outline-none"
            />
          </div>

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div>
              <label className="block text-xs font-medium text-slate-700">
                Роль в системе
              </label>
              <select
                value={form.role}
                disabled={
                  editingUser ? getUserProtection(editingUser).cannotDelete : false
                }
                onChange={(e) =>
                  setForm((f) => ({ ...f, role: e.target.value as UserRole }))
                }
                className="mt-1 h-9 w-full rounded-lg border border-slate-200 bg-white px-3 text-sm text-slate-900 disabled:bg-slate-50 disabled:text-slate-500 focus:border-[#0052a5] focus:outline-none"
              >
                <option value="admin">Администратор</option>
                <option value="manager">Менеджер</option>
                <option value="user">Пользователь</option>
              </select>
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-700">
                Статус учётной записи
              </label>
              <select
                value={form.status}
                disabled={
                  editingUser ? getUserProtection(editingUser).cannotDelete : false
                }
                onChange={(e) =>
                  setForm((f) => ({
                    ...f,
                    status: e.target.value as UserStatus,
                  }))
                }
                className="mt-1 h-9 w-full rounded-lg border border-slate-200 bg-white px-3 text-sm text-slate-900 disabled:bg-slate-50 disabled:text-slate-500 focus:border-[#0052a5] focus:outline-none"
              >
                <option value="active">Активен</option>
                <option value="invited">Приглашён</option>
                <option value="disabled">Отключён</option>
              </select>
            </div>
          </div>

          {editingUser && getUserProtection(editingUser).cannotDelete && (
            <p className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800">
              {getUserProtection(editingUser).reason}.
            </p>
          )}

          <div>
            <label className="block text-xs font-medium text-slate-700">
              Группа доступа
            </label>
            <select
              value={form.accessGroupId}
              onChange={(e) =>
                setForm((f) => ({ ...f, accessGroupId: e.target.value }))
              }
              className="mt-1 h-9 w-full rounded-lg border border-slate-200 bg-white px-3 text-sm text-slate-900 focus:border-[#0052a5] focus:outline-none"
            >
              <option value="">Без группы доступа</option>
              {accessGroups.map((g) => (
                <option key={g.id} value={String(g.id)}>
                  {g.name} ({g.code})
                </option>
              ))}
            </select>
          </div>

          <div>
            <label className="block text-xs font-medium text-slate-700">
              Примечание
            </label>
            <input
              type="text"
              value={form.note}
              onChange={(e) => setForm((f) => ({ ...f, note: e.target.value }))}
              placeholder="Должность, отдел или зона ответственности"
              className="mt-1 h-9 w-full rounded-lg border border-slate-200 px-3 text-sm text-slate-900 focus:border-[#0052a5] focus:outline-none"
            />
          </div>

          <div className="border-t border-slate-100 pt-3">
            <label className="block text-xs font-medium text-slate-700">
              {editingUser?.hasPassword
                ? 'Новый локальный пароль (оставьте пустым, чтобы не менять)'
                : 'Локальный пароль (необязательно, мин. 8 символов)'}
            </label>
            <input
              type="password"
              minLength={8}
              autoComplete="new-password"
              disabled={form.clearPassword}
              value={form.password}
              onChange={(e) =>
                setForm((f) => ({ ...f, password: e.target.value }))
              }
              placeholder={
                editingUser?.hasPassword ? 'Пароль уже задан' : '••••••••'
              }
              className="mt-1 h-9 w-full rounded-lg border border-slate-200 px-3 text-sm text-slate-900 disabled:bg-slate-50 focus:border-[#0052a5] focus:outline-none"
            />
            <p className="mt-1 text-[11px] text-slate-500">
              Активные пользователи с ролью «Администратор» или «Менеджер» и
              заданным паролем могут входить в эту консоль.
            </p>
            {editingUser?.hasPassword && !editingUser.isSystemAdmin && (
              <label className="mt-2 flex items-center gap-2 text-xs text-red-700 cursor-pointer">
                <input
                  type="checkbox"
                  checked={form.clearPassword}
                  onChange={(e) =>
                    setForm((f) => ({
                      ...f,
                      clearPassword: e.target.checked,
                      password: e.target.checked ? '' : f.password,
                    }))
                  }
                  className="h-3.5 w-3.5 rounded border-slate-300 text-red-600 focus:ring-red-600"
                />
                <span>Удалить локальный пароль пользователя</span>
              </label>
            )}
          </div>

          <label className="flex items-center gap-2.5 pt-1 text-sm text-slate-700 cursor-pointer">
            <input
              type="checkbox"
              checked={form.mfaEnabled}
              onChange={(e) =>
                setForm((f) => ({ ...f, mfaEnabled: e.target.checked }))
              }
              className="h-4 w-4 rounded border-slate-300 text-[#0052a5] focus:ring-[#0052a5]"
            />
            <span>Включена двухфакторная аутентификация (2FA / TOTP)</span>
          </label>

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
                : editingUser
                  ? 'Сохранить изменения'
                  : 'Создать пользователя'}
            </button>
          </div>
        </form>
      </Modal>

      <ConfirmDialog
        open={Boolean(deletingUser)}
        title="Удалить пользователя?"
        description={
          deletingUser
            ? `Учётная запись ${deletingUser.fullName} (${deletingUser.username}) будет удалена. Назначенные устройства останутся в своих группах без ответственного.`
            : ''
        }
        busy={busy}
        onCancel={() => setDeletingUser(null)}
        onConfirm={handleDeleteConfirm}
      />
    </div>
  );
}
