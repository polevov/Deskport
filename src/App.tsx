import React, { useCallback, useEffect, useState } from 'react';
import {
  BarChart3,
  BookOpen,
  Download,
  FileText,
  Grid2x2,
  KeyRound,
  LayoutDashboard,
  LogOut,
  Menu,
  Monitor,
  Plus,
  RefreshCw,
  Settings,
  Shield,
  Users,
  X,
} from 'lucide-react';
import { AuthProvider, useAuth } from './context/AuthContext.tsx';
import { api } from './lib/api.ts';
import type { Device, WorkspaceData } from './types.ts';
import { BrandMark } from './components/BrandMark.tsx';
import { LoginScreen } from './components/LoginScreen.tsx';
import { Modal } from './components/Modal.tsx';
import { VncViewerModal } from './components/VncViewerModal.tsx';
import { NavSection, OverviewSection } from './components/OverviewSection.tsx';
import { UsersSection } from './components/UsersSection.tsx';
import { AccessGroupsSection } from './components/AccessGroupsSection.tsx';
import { DeviceGroupsSection } from './components/DeviceGroupsSection.tsx';
import { AccessMatrixSection } from './components/AccessMatrixSection.tsx';
import { ClientsSection } from './components/ClientsSection.tsx';
import { AuditSection } from './components/AuditSection.tsx';
import { SettingsSection } from './components/SettingsSection.tsx';
import { ActivityDashboard } from './components/ActivityDashboard.tsx';
import { UserPeersSection } from './components/UserPeersSection.tsx';

const NAV_ITEMS: Array<{
  id: NavSection;
  label: string;
  icon: React.ComponentType<{ className?: string }>;
}> = [
  { id: 'overview', label: 'Обзор', icon: LayoutDashboard },
  { id: 'activity', label: 'Активность', icon: BarChart3 },
  { id: 'users', label: 'Пользователи', icon: Users },
  { id: 'access-groups', label: 'Группы доступа', icon: Shield },
  { id: 'device-groups', label: 'Группы компьютеров', icon: Monitor },
  { id: 'matrix', label: 'Матрица доступа', icon: Grid2x2 },
  { id: 'clients', label: 'Дистрибутивы и сборка', icon: Download },
  { id: 'audit', label: 'Журнал аудита', icon: FileText },
  { id: 'settings', label: 'Настройки', icon: Settings },
];

const SECTION_META: Record<
  NavSection,
  { breadcrumb: string; primaryActionLabel?: string }
> = {
  overview: { breadcrumb: 'Обзор' },
  activity: { breadcrumb: 'Активность' },
  users: { breadcrumb: 'Пользователи', primaryActionLabel: 'Новый пользователь' },
  'access-groups': {
    breadcrumb: 'Группы доступа',
    primaryActionLabel: 'Новая группа доступа',
  },
  'device-groups': {
    breadcrumb: 'Группы компьютеров',
    primaryActionLabel: 'Добавить компьютер',
  },
  matrix: { breadcrumb: 'Матрица доступа' },
  clients: { breadcrumb: 'Дистрибутивы и сборка' },
  audit: { breadcrumb: 'Журнал аудита' },
  settings: { breadcrumb: 'Настройки' },
};

const VALID_SECTIONS = new Set<NavSection>(NAV_ITEMS.map((item) => item.id));

function readInitialSection(): NavSection {
  if (typeof window === 'undefined') return 'overview';
  const raw = window.location.hash.replace(/^#/, '').trim() as NavSection;
  return VALID_SECTIONS.has(raw) ? raw : 'overview';
}

function ConsoleWorkspace() {
  const { user, logout, serverVersion } = useAuth();
  const [activeSection, setActiveSection] = useState<NavSection>(readInitialSection);
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);

  const [workspace, setWorkspace] = useState<WorkspaceData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [activeVncDevice, setActiveVncDevice] = useState<Device | null>(null);
  const [peerStatsVersion, setPeerStatsVersion] = useState(0);

  // Change own password modal state
  const [pwdModalOpen, setPwdModalOpen] = useState(false);
  const [currentPwd, setCurrentPwd] = useState('');
  const [newPwd, setNewPwd] = useState('');
  const [confirmPwd, setConfirmPwd] = useState('');
  const [pwdError, setPwdError] = useState<string | null>(null);
  const [pwdBusy, setPwdBusy] = useState(false);

  const [createTriggers, setCreateTriggers] = useState<
    Record<'users' | 'access-groups' | 'device-groups', number>
  >({
    users: 0,
    'access-groups': 0,
    'device-groups': 0,
  });

  const showToast = useCallback((message: string) => {
    setToast(message);
  }, []);

  useEffect(() => {
    if (!toast) return;
    const timer = setTimeout(() => setToast(null), 3200);
    return () => clearTimeout(timer);
  }, [toast]);

  const loadWorkspace = useCallback(async () => {
    setError(null);
    try {
      const data = await api.getWorkspace();
      setWorkspace(data);
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : 'Не удалось загрузить данные консоли'
      );
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadWorkspace();
  }, [loadWorkspace]);

  const handleConnectDevice = useCallback((dev: Device) => {
    setActiveVncDevice(dev);
  }, []);

  const handleCloseVnc = useCallback(() => {
    setActiveVncDevice(null);
  }, []);

  const handleVncSessionChanged = useCallback(() => {
    void loadWorkspace();
    setPeerStatsVersion((v) => v + 1);
  }, [loadWorkspace]);

  const handleVncFavoriteChanged = useCallback(() => {
    setPeerStatsVersion((v) => v + 1);
  }, []);

  function handlePrimaryAction() {
    if (
      activeSection === 'users' ||
      activeSection === 'access-groups' ||
      activeSection === 'device-groups'
    ) {
      setCreateTriggers((prev) => ({
        ...prev,
        [activeSection]: prev[activeSection] + 1,
      }));
    }
  }

  function handleSelectNav(id: NavSection) {
    setActiveSection(id);
    setMobileMenuOpen(false);
    if (typeof window !== 'undefined') {
      window.history.replaceState(null, '', `#${id}`);
    }
  }

  function openPasswordModal() {
    setCurrentPwd('');
    setNewPwd('');
    setConfirmPwd('');
    setPwdError(null);
    setPwdModalOpen(true);
  }

  async function handleChangePasswordSubmit(e: React.FormEvent) {
    e.preventDefault();
    setPwdError(null);
    if (newPwd.length < 8) {
      setPwdError('Новый пароль должен содержать минимум 8 символов.');
      return;
    }
    if (newPwd !== confirmPwd) {
      setPwdError('Новые пароли не совпадают.');
      return;
    }
    setPwdBusy(true);
    try {
      await api.changePassword(currentPwd, newPwd);
      setPwdModalOpen(false);
      showToast('Пароль успешно обновлён');
      await loadWorkspace();
    } catch (err) {
      setPwdError(
        err instanceof Error ? err.message : 'Не удалось изменить пароль'
      );
    } finally {
      setPwdBusy(false);
    }
  }

  const sectionMeta = SECTION_META[activeSection];

  const getCountForNav = (id: NavSection): number | null => {
    if (!workspace) return null;
    if (id === 'users') return workspace.users.length;
    if (id === 'access-groups') return workspace.accessGroups.length;
    if (id === 'device-groups') return workspace.devices.length;
    if (id === 'matrix') return workspace.policies.length;
    return null;
  };

  return (
    <div className="min-h-screen bg-[#f1f6fb] flex">
      {/* Desktop Sidebar — ОАО «Уралтрубпром» deep navy */}
      <aside className="hidden lg:sticky lg:top-0 lg:flex lg:h-screen lg:w-64 lg:shrink-0 lg:flex-col lg:overflow-hidden border-r border-[#0e3a6d] bg-[#04254a] text-slate-200">
        <div className="flex h-15 shrink-0 items-center gap-2.5 border-b border-[#143963] px-5">
          <BrandMark className="h-6.5 w-6.5 shrink-0" variant="dark" />
          <div className="min-w-0">
            <div className="truncate text-base font-bold tracking-tight text-white">
              Дескпорт
            </div>
            <div className="truncate text-[10px] font-medium text-[#5ec2f2]">
              ОАО «Уралтрубпром»
            </div>
          </div>
        </div>

        <nav className="flex-1 overflow-y-auto space-y-1 px-3 py-4" aria-label="Основная навигация">
          {NAV_ITEMS.map((item) => {
            const Icon = item.icon;
            const isActive = activeSection === item.id;
            const count = getCountForNav(item.id);
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => handleSelectNav(item.id)}
                className={`flex w-full items-center justify-between rounded-lg px-3 py-2 text-sm font-medium transition-colors whitespace-nowrap ${
                  isActive
                    ? 'corp-cta-btn text-white'
                    : 'text-[#d2e4f6] hover:bg-[#0b3566] hover:text-white'
                }`}
              >
                <span className="flex items-center gap-2.5 truncate">
                  <Icon
                    className={`h-4 w-4 shrink-0 ${
                      isActive ? 'text-white' : 'text-[#89b9e6]'
                    }`}
                  />
                  <span className="truncate">{item.label}</span>
                </span>
                {count !== null && (
                  <span
                    className={`font-mono text-xs tabular-nums ${
                      isActive ? 'text-white/90' : 'text-[#89b9e6]'
                    }`}
                  >
                    {count}
                  </span>
                )}
              </button>
            );
          })}
        </nav>

        <div className="shrink-0 border-t border-[#143963] p-4">
          <div className="truncate text-xs font-semibold text-white">
            {user?.displayName || 'Администратор'}
          </div>
          <div className="truncate font-mono text-[11px] text-[#89b9e6]">
            {user?.username} · {user?.email}
          </div>
          <div className="mt-1 font-mono text-[10px] text-[#7fa8d0]">
            Сервер v{serverVersion || '—'}
          </div>
          <div className="mt-3 flex flex-col gap-1.5">
            <a
              href="/docs/user-guide.html"
              target="_blank"
              rel="noopener noreferrer"
              className="flex w-full items-center justify-center gap-1.5 rounded-lg border border-[#234e80] bg-[#072b54] px-3 py-1.5 text-xs font-medium text-[#cfe6fc] transition-colors hover:bg-[#11427b] hover:text-white whitespace-nowrap"
            >
              <BookOpen className="h-3.5 w-3.5" />
              Инструкция пользователя
            </a>
            <a
              href="/docs/admin-guide.html"
              target="_blank"
              rel="noopener noreferrer"
              className="flex w-full items-center justify-center gap-1.5 rounded-lg border border-[#234e80] bg-[#072b54]/70 px-3 py-1.5 text-xs font-medium text-[#b9d4ee] transition-colors hover:bg-[#11427b] hover:text-white whitespace-nowrap"
            >
              <FileText className="h-3.5 w-3.5" />
              Руководство админа
            </a>
            {user?.accountType !== 'env_admin' && (
              <button
                type="button"
                onClick={openPasswordModal}
                className="flex w-full items-center justify-center gap-1.5 rounded-lg border border-[#234e80] bg-[#0a315e] px-3 py-1.5 text-xs font-medium text-[#dcebfb] transition-colors hover:bg-[#11427b] whitespace-nowrap"
              >
                <KeyRound className="h-3.5 w-3.5" />
                Сменить пароль
              </button>
            )}
            <button
              type="button"
              onClick={logout}
              className="flex w-full items-center justify-center gap-1.5 rounded-lg border border-[#234e80] bg-transparent px-3 py-1.5 text-xs font-medium text-[#c5dbf2] transition-colors hover:bg-[#0b3566] hover:text-white whitespace-nowrap"
            >
              <LogOut className="h-3.5 w-3.5" />
              Выход
            </button>
          </div>
        </div>
      </aside>

      {/* Mobile Drawer */}
      {mobileMenuOpen && (
        <div
          className="fixed inset-0 z-40 flex lg:hidden bg-[#04254a]/65"
          onClick={() => setMobileMenuOpen(false)}
        >
          <div
            className="flex h-full w-64 flex-col overflow-hidden bg-[#04254a] text-slate-100 shadow-xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex h-14 shrink-0 items-center justify-between border-b border-[#143963] px-4">
              <div className="flex items-center gap-2">
                <BrandMark className="h-6 w-6" variant="dark" />
                <span className="text-base font-bold tracking-tight text-white">
                  Дескпорт
                </span>
              </div>
              <button
                type="button"
                onClick={() => setMobileMenuOpen(false)}
                aria-label="Закрыть меню"
                className="flex h-8 w-8 items-center justify-center rounded-md text-[#b9d4ee] hover:bg-[#0b3566]"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <nav className="flex-1 overflow-y-auto space-y-1 p-3">
              {NAV_ITEMS.map((item) => {
                const Icon = item.icon;
                const isActive = activeSection === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => handleSelectNav(item.id)}
                    className={`flex w-full items-center gap-2.5 rounded-lg px-3 py-2.5 text-sm font-medium ${
                      isActive
                        ? 'corp-cta-btn text-white'
                        : 'text-[#d2e4f6] hover:bg-[#0b3566]'
                    }`}
                  >
                    <Icon className="h-4 w-4 shrink-0" />
                    <span>{item.label}</span>
                  </button>
                );
              })}
            </nav>
            <div className="shrink-0 border-t border-[#143963] p-4 space-y-2">
              <div className="truncate font-mono text-xs text-[#9fd4f5]">
                {user?.username}
              </div>
              <div className="truncate font-mono text-[10px] text-[#7fa8d0]">
                Сервер v{serverVersion || '—'}
              </div>
              <a
                href="/docs/user-guide.html"
                target="_blank"
                rel="noopener noreferrer"
                onClick={() => setMobileMenuOpen(false)}
                className="flex w-full items-center justify-center gap-1.5 rounded-lg border border-[#234e80] bg-[#072b54] px-3 py-2 text-xs font-medium text-[#cfe6fc]"
              >
                <BookOpen className="h-3.5 w-3.5" />
                Инструкция пользователя
              </a>
              <a
                href="/docs/admin-guide.html"
                target="_blank"
                rel="noopener noreferrer"
                onClick={() => setMobileMenuOpen(false)}
                className="flex w-full items-center justify-center gap-1.5 rounded-lg border border-[#234e80] bg-[#072b54]/70 px-3 py-2 text-xs font-medium text-[#b9d4ee]"
              >
                <FileText className="h-3.5 w-3.5" />
                Руководство админа
              </a>
              {user?.accountType !== 'env_admin' && (
                <button
                  type="button"
                  onClick={() => {
                    setMobileMenuOpen(false);
                    openPasswordModal();
                  }}
                  className="flex w-full items-center justify-center gap-1.5 rounded-lg border border-[#234e80] px-3 py-2 text-xs font-medium text-[#dcebfb]"
                >
                  <KeyRound className="h-3.5 w-3.5" />
                  Сменить пароль
                </button>
              )}
              <button
                type="button"
                onClick={logout}
                className="flex w-full items-center justify-center gap-1.5 rounded-lg border border-[#234e80] px-3 py-2 text-xs font-medium text-[#dcebfb]"
              >
                <LogOut className="h-3.5 w-3.5" />
                Выход
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Main Content Column */}
      <div className="flex min-w-0 flex-1 flex-col">
        {/* Ribbed Corporate Header Banner — ОАО «Уралтрубпром» */}
        <header className="corp-ribbed-header sticky top-0 z-20 flex h-15 items-center justify-between gap-4 px-4 sm:px-6 text-white">
          <div className="flex min-w-0 items-center gap-3">
            <button
              type="button"
              onClick={() => setMobileMenuOpen(true)}
              aria-label="Открыть навигацию"
              className="flex h-9 w-9 items-center justify-center rounded-lg border border-white/25 bg-white/10 text-white hover:bg-white/20 lg:hidden"
            >
              <Menu className="h-4 w-4" />
            </button>
            <div className="min-w-0 leading-tight">
              <h1 className="truncate text-[16px] sm:text-[17px] font-bold tracking-tight text-white">
                {sectionMeta.breadcrumb}
              </h1>
              <div className="hidden truncate text-[11px] text-[#b9d4ee] sm:block">
                Корпоративная система удалённого доступа Дескпорт · сервер v{serverVersion || '—'}
              </div>
            </div>
          </div>

          <div className="flex items-center gap-4 shrink-0">
            <div className="hidden text-right text-[10.5px] leading-[1.25] text-[#d6e9fb]/75 xl:block">
              <div>Смелость в новаторстве.</div>
              <div>Гарантии в мастерстве.</div>
            </div>
            <div className="hidden text-right leading-none sm:block">
              <div className="text-[17px] font-extrabold tracking-[0.04em] text-white">
                УРАЛТРУБПРОМ
              </div>
              <div className="mt-0.5 text-[8.5px] font-semibold tracking-[0.06em] text-[#5ec2f2]">
                ОАО «УРАЛЬСКИЙ ТРУБНЫЙ ЗАВОД»
              </div>
            </div>
            <div className="hidden h-7 w-px bg-white/20 sm:block" aria-hidden="true" />
            <div className="flex items-center gap-2.5">
              <span className="hidden max-w-[150px] truncate text-xs font-medium text-[#eaf4ff] md:inline">
                {user?.displayName || user?.username}
              </span>
              <button
                type="button"
                onClick={logout}
                className="inline-flex h-8 items-center rounded-lg border border-white/30 bg-white/10 px-3 text-xs font-semibold text-white transition hover:bg-white/20 whitespace-nowrap"
              >
                Выход
              </button>
            </div>
          </div>
        </header>

        {/* Main Viewport */}
        <main className="corp-workspace mx-auto w-full max-w-[1440px] flex-1 px-4 py-5 sm:px-6">
          {/* Elevated corporate action bar above table/content */}
          {activeSection !== 'activity' && (
            <div className="mb-4 flex flex-wrap items-center justify-between gap-2.5">
              <div className="flex flex-wrap items-center gap-2.5">
                {sectionMeta.primaryActionLabel && (
                  <button
                    type="button"
                    onClick={handlePrimaryAction}
                    className="inline-flex h-9 items-center gap-2 rounded-lg border border-[#d4e2f0] bg-white px-4 text-xs font-semibold text-[#04254a] shadow-sm transition hover:border-[#9bc5eb] hover:bg-[#f2f8fe] whitespace-nowrap shrink-0"
                  >
                    <Plus className="h-4 w-4 text-[#0b66b8]" />
                    {sectionMeta.primaryActionLabel}
                  </button>
                )}
                <button
                  type="button"
                  onClick={loadWorkspace}
                  className="inline-flex h-9 items-center gap-2 rounded-lg border border-[#d4e2f0] bg-white px-3.5 text-xs font-semibold text-[#04254a] shadow-sm transition hover:border-[#9bc5eb] hover:bg-[#f2f8fe] whitespace-nowrap shrink-0"
                >
                  <RefreshCw className="h-3.5 w-3.5 text-[#0b66b8]" />
                  Обновить
                </button>
              </div>
            </div>
          )}

          {activeSection === 'activity' && user ? (
            <ActivityDashboard user={user} />
          ) : (
            <>
              {error && (
                <div
                  role="alert"
                  className="mb-5 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800"
                >
                  <span>{error}</span>
                  <button
                    type="button"
                    onClick={loadWorkspace}
                    className="rounded-lg border border-red-200 bg-white px-3 py-1 text-xs font-medium text-red-700 hover:bg-red-50"
                  >
                    Повторить
                  </button>
                </div>
              )}

              {loading ? (
                <div className="space-y-4" aria-label="Загрузка данных">
                  <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
                    {[0, 1, 2, 3].map((idx) => (
                      <div
                        key={idx}
                        className="h-28 animate-pulse rounded-xl border border-slate-200 bg-white p-5"
                      >
                        <div className="h-3 w-24 rounded bg-slate-200" />
                        <div className="mt-4 h-7 w-16 rounded bg-slate-200" />
                      </div>
                    ))}
                  </div>
                  <div className="h-72 animate-pulse rounded-xl border border-slate-200 bg-white" />
                </div>
              ) : workspace ? (
                <>
                  {activeSection === 'overview' && (
                    <OverviewSection
                      data={workspace}
                      onNavigate={handleSelectNav}
                    />
                  )}

              {activeSection === 'users' && (
                <UsersSection
                  users={workspace.users}
                  accessGroups={workspace.accessGroups}
                  onRefresh={loadWorkspace}
                  onNotify={showToast}
                  externalCreateTrigger={createTriggers.users}
                />
              )}

              {activeSection === 'access-groups' && (
                <AccessGroupsSection
                  accessGroups={workspace.accessGroups}
                  deviceGroups={workspace.deviceGroups}
                  users={workspace.users}
                  policies={workspace.policies}
                  onRefresh={loadWorkspace}
                  onNotify={showToast}
                  onOpenMatrix={() => setActiveSection('matrix')}
                  externalCreateTrigger={createTriggers['access-groups']}
                />
              )}

              {activeSection === 'device-groups' && (
                <DeviceGroupsSection
                  deviceGroups={workspace.deviceGroups}
                  devices={workspace.devices}
                  users={workspace.users}
                  accessGroups={workspace.accessGroups}
                  policies={workspace.policies}
                  onRefresh={loadWorkspace}
                  onNotify={showToast}
                  onConnectDevice={handleConnectDevice}
                  externalCreateTrigger={createTriggers['device-groups']}
                  peerStatsVersion={peerStatsVersion}
                />
              )}

              {activeSection === 'matrix' && (
                <AccessMatrixSection
                  accessGroups={workspace.accessGroups}
                  deviceGroups={workspace.deviceGroups}
                  policies={workspace.policies}
                  users={workspace.users}
                  devices={workspace.devices}
                  onRefresh={loadWorkspace}
                  onNotify={showToast}
                />
              )}

              {activeSection === 'clients' && (
                <ClientsSection
                  deviceGroups={workspace.deviceGroups}
                  pocGates={workspace.pocGates}
                  onRefresh={loadWorkspace}
                  onNotify={showToast}
                />
              )}

              {activeSection === 'audit' && (
                <AuditSection
                  events={workspace.auditEvents}
                  auditAppendOnly={workspace.auditAppendOnly}
                />
              )}

              {activeSection === 'settings' && (
                <SettingsSection
                  settings={workspace.workspaceSettings}
                  deviceGroups={workspace.deviceGroups}
                  devices={workspace.devices}
                  serverVersion={workspace.serverVersion || serverVersion}
                  availableAgentUpdates={workspace.availableAgentUpdates ?? []}
                  availableViewerUpdates={workspace.availableViewerUpdates ?? []}
                  onRefresh={loadWorkspace}
                  onNotify={showToast}
                  onNavigate={handleSelectNav}
                />
              )}
                </>
              ) : null}
            </>
          )}
        </main>
      </div>

      {/* Change Password Modal */}
      <Modal
        open={pwdModalOpen}
        title="Смена пароля"
        subtitle={`Учётная запись: ${user?.username ?? ''}`}
        onClose={() => setPwdModalOpen(false)}
        maxWidthClass="max-w-md"
      >
        <form onSubmit={handleChangePasswordSubmit} className="space-y-4">
          {pwdError && (
            <div className="rounded-lg border border-red-200 bg-red-50 px-3.5 py-2.5 text-xs text-red-700">
              {pwdError}
            </div>
          )}

          <div>
            <label className="block text-xs font-medium text-slate-700">
              Текущий пароль
            </label>
            <input
              type="password"
              required
              autoComplete="current-password"
              value={currentPwd}
              onChange={(e) => setCurrentPwd(e.target.value)}
              className="mt-1 h-9 w-full rounded-lg border border-slate-200 px-3 text-sm text-slate-900 focus:border-[#0052a5] focus:outline-none"
            />
          </div>

          <div>
            <label className="block text-xs font-medium text-slate-700">
              Новый пароль (минимум 8 символов)
            </label>
            <input
              type="password"
              required
              minLength={8}
              autoComplete="new-password"
              value={newPwd}
              onChange={(e) => setNewPwd(e.target.value)}
              className="mt-1 h-9 w-full rounded-lg border border-slate-200 px-3 text-sm text-slate-900 focus:border-[#0052a5] focus:outline-none"
            />
          </div>

          <div>
            <label className="block text-xs font-medium text-slate-700">
              Подтверждение нового пароля
            </label>
            <input
              type="password"
              required
              minLength={8}
              autoComplete="new-password"
              value={confirmPwd}
              onChange={(e) => setConfirmPwd(e.target.value)}
              className="mt-1 h-9 w-full rounded-lg border border-slate-200 px-3 text-sm text-slate-900 focus:border-[#0052a5] focus:outline-none"
            />
          </div>

          <div className="flex items-center justify-end gap-3 border-t border-slate-100 pt-4">
            <button
              type="button"
              onClick={() => setPwdModalOpen(false)}
              className="rounded-lg border border-slate-200 bg-white px-4 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50"
            >
              Отмена
            </button>
            <button
              type="submit"
              disabled={pwdBusy}
              className="rounded-lg bg-[#0052a5] px-4 py-2 text-sm font-medium text-white hover:bg-[#003d7d] disabled:opacity-50"
            >
              {pwdBusy ? 'Сохранение...' : 'Обновить пароль'}
            </button>
          </div>
        </form>
      </Modal>

      {/* Fullscreen Web VNC/RFB Session Viewer */}
      <VncViewerModal
        device={activeVncDevice}
        onClose={handleCloseVnc}
        onSessionChanged={handleVncSessionChanged}
        onFavoriteChanged={handleVncFavoriteChanged}
      />

      {/* Transient toast notification */}
      {toast && (
        <div
          role="status"
          className="fixed bottom-5 right-5 z-50 rounded-md border border-[#193254] bg-[#0c1f38] px-4 py-2.5 text-xs font-medium text-white shadow-lg"
        >
          {toast}
        </div>
      )}
    </div>
  );
}

function UserActivityPortal() {
  const { user, logout, serverVersion } = useAuth();
  const [activeTab, setActiveTab] = useState<'devices' | 'activity'>('devices');
  const [activeVncDevice, setActiveVncDevice] = useState<Device | null>(null);
  const [peerStatsVersion, setPeerStatsVersion] = useState(0);
  const [pwdModalOpen, setPwdModalOpen] = useState(false);
  const [currentPwd, setCurrentPwd] = useState('');
  const [newPwd, setNewPwd] = useState('');
  const [confirmPwd, setConfirmPwd] = useState('');
  const [pwdError, setPwdError] = useState<string | null>(null);
  const [pwdBusy, setPwdBusy] = useState(false);
  const [toast, setToast] = useState<string | null>(null);

  useEffect(() => {
    if (!toast) return;
    const timer = setTimeout(() => setToast(null), 3200);
    return () => clearTimeout(timer);
  }, [toast]);

  const handleConnectPeer = useCallback((device: Device) => {
    setActiveVncDevice(device);
  }, []);

  const handleCloseVnc = useCallback(() => {
    setActiveVncDevice(null);
  }, []);

  const handleVncSessionChanged = useCallback(() => {
    setPeerStatsVersion((v) => v + 1);
  }, []);

  const handleVncFavoriteChanged = useCallback(() => {
    setPeerStatsVersion((v) => v + 1);
  }, []);

  const handleNotify = useCallback((msg: string) => {
    setToast(msg);
  }, []);

  if (!user) return null;

  function openPasswordModal() {
    setCurrentPwd('');
    setNewPwd('');
    setConfirmPwd('');
    setPwdError(null);
    setPwdModalOpen(true);
  }

  async function handleChangePasswordSubmit(e: React.FormEvent) {
    e.preventDefault();
    setPwdError(null);
    if (newPwd.length < 8) {
      setPwdError('Новый пароль должен содержать минимум 8 символов.');
      return;
    }
    if (newPwd !== confirmPwd) {
      setPwdError('Новые пароли не совпадают.');
      return;
    }
    setPwdBusy(true);
    try {
      await api.changePassword(currentPwd, newPwd);
      setPwdModalOpen(false);
      setToast('Пароль успешно обновлён');
    } catch (err) {
      setPwdError(
        err instanceof Error ? err.message : 'Не удалось изменить пароль'
      );
    } finally {
      setPwdBusy(false);
    }
  }

  return (
    <div className="min-h-screen bg-[#f1f6fb] flex flex-col">
      <header className="corp-ribbed-header sticky top-0 z-20 flex h-15 items-center justify-between gap-4 px-4 sm:px-6 text-white">
        <div className="flex min-w-0 items-center gap-3">
          <BrandMark className="h-6.5 w-6.5 shrink-0" variant="dark" />
          <div className="min-w-0 leading-tight">
            <h1 className="truncate text-[16px] sm:text-[17px] font-bold tracking-tight text-white">
              {activeTab === 'devices'
                ? 'Дескпорт · Компьютеры'
                : 'Дескпорт · Моя активность'}
            </h1>
            <div className="hidden truncate text-[11px] text-[#b9d4ee] sm:block">
              Личный кабинет · ОАО «Уралтрубпром» · сервер v{serverVersion || '—'}
            </div>
          </div>
        </div>

        <div className="flex items-center gap-2.5 shrink-0">
          <a
            href="/docs/user-guide.html"
            target="_blank"
            rel="noopener noreferrer"
            className="hidden sm:inline-flex h-8 items-center gap-1.5 rounded-lg border border-white/25 bg-white/10 px-3 text-xs font-medium text-white transition hover:bg-white/20 whitespace-nowrap"
          >
            <BookOpen className="h-3.5 w-3.5" />
            Инструкция
          </a>
          <button
            type="button"
            onClick={openPasswordModal}
            className="hidden sm:inline-flex h-8 items-center gap-1.5 rounded-lg border border-white/25 bg-white/10 px-3 text-xs font-medium text-white transition hover:bg-white/20 whitespace-nowrap"
          >
            <KeyRound className="h-3.5 w-3.5" />
            Сменить пароль
          </button>
          <span className="hidden max-w-[160px] truncate text-xs font-medium text-[#eaf4ff] md:inline">
            {user.displayName || user.username}
          </span>
          <button
            type="button"
            onClick={logout}
            className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-white/30 bg-white/10 px-3 text-xs font-semibold text-white transition hover:bg-white/20 whitespace-nowrap"
          >
            <LogOut className="h-3.5 w-3.5" />
            Выход
          </button>
        </div>
      </header>

      <div className="sticky top-15 z-10 border-b border-slate-200 bg-white">
        <div className="mx-auto flex w-full max-w-[1440px] items-center gap-2 px-4 sm:px-6">
          <button
            type="button"
            onClick={() => setActiveTab('devices')}
            className={`inline-flex items-center gap-2 border-b-2 px-3 py-3 text-sm font-medium transition-colors whitespace-nowrap ${
              activeTab === 'devices'
                ? 'border-[#0052a5] text-[#0052a5]'
                : 'border-transparent text-slate-600 hover:text-slate-900'
            }`}
          >
            <Monitor className="h-4 w-4" />
            Доступные компьютеры
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('activity')}
            className={`inline-flex items-center gap-2 border-b-2 px-3 py-3 text-sm font-medium transition-colors whitespace-nowrap ${
              activeTab === 'activity'
                ? 'border-[#0052a5] text-[#0052a5]'
                : 'border-transparent text-slate-600 hover:text-slate-900'
            }`}
          >
            <BarChart3 className="h-4 w-4" />
            Моя активность
          </button>
        </div>
      </div>

      <main className="corp-workspace mx-auto w-full max-w-[1440px] flex-1 px-4 py-6 sm:px-6">
        {activeTab === 'devices' ? (
          <UserPeersSection
            onConnectPeer={handleConnectPeer}
            onNotify={handleNotify}
            refreshTrigger={peerStatsVersion}
          />
        ) : (
          <ActivityDashboard user={user} initialScope="self" />
        )}
      </main>

      <VncViewerModal
        device={activeVncDevice}
        onClose={handleCloseVnc}
        onSessionChanged={handleVncSessionChanged}
        onFavoriteChanged={handleVncFavoriteChanged}
      />

      <Modal
        open={pwdModalOpen}
        title="Смена пароля"
        subtitle={`Учётная запись: ${user.username}`}
        onClose={() => setPwdModalOpen(false)}
        maxWidthClass="max-w-md"
      >
        <form onSubmit={handleChangePasswordSubmit} className="space-y-4">
          {pwdError && (
            <div className="rounded-lg border border-red-200 bg-red-50 px-3.5 py-2.5 text-xs text-red-700">
              {pwdError}
            </div>
          )}

          <div>
            <label className="block text-xs font-medium text-slate-700">
              Текущий пароль
            </label>
            <input
              type="password"
              required
              autoComplete="current-password"
              value={currentPwd}
              onChange={(e) => setCurrentPwd(e.target.value)}
              className="mt-1 h-9 w-full rounded-lg border border-slate-200 px-3 text-sm text-slate-900 focus:border-[#0052a5] focus:outline-none"
            />
          </div>

          <div>
            <label className="block text-xs font-medium text-slate-700">
              Новый пароль (минимум 8 символов)
            </label>
            <input
              type="password"
              required
              minLength={8}
              autoComplete="new-password"
              value={newPwd}
              onChange={(e) => setNewPwd(e.target.value)}
              className="mt-1 h-9 w-full rounded-lg border border-slate-200 px-3 text-sm text-slate-900 focus:border-[#0052a5] focus:outline-none"
            />
          </div>

          <div>
            <label className="block text-xs font-medium text-slate-700">
              Подтверждение нового пароля
            </label>
            <input
              type="password"
              required
              minLength={8}
              autoComplete="new-password"
              value={confirmPwd}
              onChange={(e) => setConfirmPwd(e.target.value)}
              className="mt-1 h-9 w-full rounded-lg border border-slate-200 px-3 text-sm text-slate-900 focus:border-[#0052a5] focus:outline-none"
            />
          </div>

          <div className="flex items-center justify-end gap-3 border-t border-slate-100 pt-4">
            <button
              type="button"
              onClick={() => setPwdModalOpen(false)}
              className="rounded-lg border border-slate-200 bg-white px-4 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50"
            >
              Отмена
            </button>
            <button
              type="submit"
              disabled={pwdBusy}
              className="rounded-lg bg-[#0052a5] px-4 py-2 text-sm font-medium text-white hover:bg-[#003d7d] disabled:opacity-50"
            >
              {pwdBusy ? 'Сохранение...' : 'Обновить пароль'}
            </button>
          </div>
        </form>
      </Modal>

      {toast && (
        <div
          role="status"
          className="fixed bottom-5 right-5 z-50 rounded-md border border-[#193254] bg-[#0c1f38] px-4 py-2.5 text-xs font-medium text-white shadow-lg"
        >
          {toast}
        </div>
      )}
    </div>
  );
}

function AppRouter() {
  const { user, loading } = useAuth();

  if (loading) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-slate-50 text-sm text-slate-500">
        Загрузка Дескпорт...
      </div>
    );
  }

  if (!user) {
    return <LoginScreen />;
  }

  const isRegularUser =
    user.accountType === 'managed_user' && user.role === 'user';
  if (isRegularUser) {
    return <UserActivityPortal />;
  }

  return <ConsoleWorkspace />;
}

export default function App() {
  return (
    <AuthProvider>
      <AppRouter />
    </AuthProvider>
  );
}
