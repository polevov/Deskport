import React, { useEffect, useMemo, useState } from 'react';
import {
  Download,
  Eye,
  EyeOff,
  FileCheck2,
  Lock,
  Monitor,
  Shield,
} from 'lucide-react';
import { useAuth } from '../context/AuthContext.tsx';
import { api } from '../lib/api.ts';
import type { DownloadPlatform, PublicDownloadItem } from '../types.ts';
import { BrandMark } from './BrandMark.tsx';
import { Modal } from './Modal.tsx';

const PLATFORM_LABELS: Record<DownloadPlatform, string> = {
  windows: 'Windows',
  ubuntu: 'Ubuntu',
  opensuse: 'openSUSE',
};

const FORMAT_LABELS: Record<string, string> = {
  'setup.exe': 'Установщик (.exe)',
  exe: 'Исполняемый (.exe)',
  zip: 'Архив (.zip)',
  deb: 'Пакет (.deb)',
  rpm: 'Пакет (.rpm)',
  'tar.gz': 'Архив (.tar.gz)',
  bin: 'Бинарный файл',
};

function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '—';
  if (bytes >= 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(1)} МБ`;
  }
  return `${Math.max(1, Math.round(bytes / 1024))} КБ`;
}

function detectClientPlatform(): DownloadPlatform {
  const ua = typeof navigator !== 'undefined' ? navigator.userAgent.toLowerCase() : '';
  if (ua.includes('suse')) return 'opensuse';
  if (ua.includes('ubuntu') || ua.includes('linux')) return 'ubuntu';
  return 'windows';
}

export function LoginScreen() {
  const { initialized, authError, clearAuthError, login, setupAdmin } = useAuth();

  // Login form state
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);

  // First-run setup form state
  const [setupUsername, setSetupUsername] = useState('admin');
  const [setupDisplayName, setSetupDisplayName] = useState('Администратор ИБ');
  const [setupEmail, setSetupEmail] = useState('admin@corp.local');
  const [setupPassword, setSetupPassword] = useState('');
  const [setupConfirm, setSetupConfirm] = useState('');
  const [localError, setLocalError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  // Public agent/viewer downloads state
  const [downloads, setDownloads] = useState<PublicDownloadItem[]>([]);
  const [checksumsUrl, setChecksumsUrl] = useState<string | null>(null);
  const [downloadsLoaded, setDownloadsLoaded] = useState(false);
  const [downloadsModalOpen, setDownloadsModalOpen] = useState(false);
  const [activePlatform, setActivePlatform] = useState<DownloadPlatform>(() =>
    detectClientPlatform()
  );

  useEffect(() => {
    let active = true;
    api
      .getPublicDownloads()
      .then((res) => {
        if (!active) return;
        setDownloads(Array.isArray(res.items) ? res.items : []);
        setChecksumsUrl(res.checksumsUrl ?? null);
      })
      .catch(() => {
        if (!active) return;
        setDownloads([]);
        setChecksumsUrl(null);
      })
      .finally(() => {
        if (active) setDownloadsLoaded(true);
      });
    return () => {
      active = false;
    };
  }, []);

  const countsByPlatform = useMemo(() => {
    const counts: Record<DownloadPlatform, number> = {
      windows: 0,
      ubuntu: 0,
      opensuse: 0,
    };
    for (const item of downloads) {
      counts[item.platform] += 1;
    }
    return counts;
  }, [downloads]);

  const activeItems = useMemo(
    () => downloads.filter((item) => item.platform === activePlatform),
    [downloads, activePlatform]
  );
  const activeAgents = useMemo(
    () => activeItems.filter((item) => item.kind === 'agent'),
    [activeItems]
  );
  const activeViewers = useMemo(
    () => activeItems.filter((item) => item.kind === 'viewer'),
    [activeItems]
  );

  function openDownloads(platform: DownloadPlatform) {
    setActivePlatform(platform);
    setDownloadsModalOpen(true);
  }

  async function handleLoginSubmit(e: React.FormEvent) {
    e.preventDefault();
    setLocalError(null);
    clearAuthError();
    if (!username.trim() || !password) {
      setLocalError('Введите логин и пароль.');
      return;
    }
    setSubmitting(true);
    try {
      await login(username.trim(), password);
    } catch {
      // handled by AuthContext
    } finally {
      setSubmitting(false);
    }
  }

  async function handleSetupSubmit(e: React.FormEvent) {
    e.preventDefault();
    setLocalError(null);
    clearAuthError();

    const cleanUser = setupUsername.trim();
    if (!/^[a-zA-Z0-9._-]{3,48}$/.test(cleanUser)) {
      setLocalError(
        'Логин должен содержать 3–48 символов (латинские буквы, цифры, ., _, -).'
      );
      return;
    }
    if (setupPassword.length < 8) {
      setLocalError('Пароль должен содержать минимум 8 символов.');
      return;
    }
    if (setupPassword !== setupConfirm) {
      setLocalError('Пароли не совпадают.');
      return;
    }

    setSubmitting(true);
    try {
      await setupAdmin({
        username: cleanUser,
        password: setupPassword,
        displayName: setupDisplayName.trim(),
        email: setupEmail.trim(),
      });
    } catch {
      // handled by AuthContext
    } finally {
      setSubmitting(false);
    }
  }

  const displayedError = localError || authError;

  return (
    <div className="min-h-screen bg-[#f1f6fb] flex flex-col justify-between">
      {/* Фирменный ребристый стальной баннер шапки */}
      <header className="corp-ribbed-header px-5 sm:px-7 py-2.5">
        <div className="mx-auto flex w-full max-w-[1600px] items-center justify-between gap-4">
          <div className="flex items-center gap-2.5 min-w-0">
            <BrandMark className="h-7 w-7 shrink-0" variant="dark" />
            <div className="min-w-0 leading-tight">
              <div className="truncate text-[16px] font-bold tracking-tight text-white">
                Дескпорт
              </div>
              <div className="hidden truncate text-[11px] text-[#b9d4ee] sm:block">
                Корпоративная система удалённого доступа
              </div>
            </div>
          </div>

          <div className="flex items-center gap-4 shrink-0">
            <div className="hidden text-right text-[11px] leading-[1.28] text-[#d6e9fb]/80 md:block">
              <div>Смелость в новаторстве.</div>
              <div>Гарантии в мастерстве.</div>
            </div>
            <div className="text-right leading-none">
              <div className="text-[18px] sm:text-[20px] font-extrabold tracking-[0.04em] text-white">
                УРАЛТРУБПРОМ
              </div>
              <div className="mt-0.5 text-[9px] sm:text-[9.5px] font-semibold tracking-[0.06em] text-[#5ec2f2]">
                ОАО «УРАЛЬСКИЙ ТРУБНЫЙ ЗАВОД»
              </div>
            </div>
          </div>
        </div>
      </header>

      {/* Центрированная корпоративная карточка входа */}
      <main className="flex flex-1 flex-col items-center justify-center px-4 py-10 sm:py-14">
        <div
          className={`corp-card w-full ${
            !initialized ? 'max-w-[500px]' : 'max-w-[440px]'
          } rounded-2xl border-t-[3px] border-t-[#1187d4] p-7 sm:p-8`}
        >
          {!initialized ? (
            <form onSubmit={handleSetupSubmit} className="space-y-4">
              <div className="flex items-center gap-3.5 pb-1">
                <div className="flex h-12 w-12 shrink-0 items-center justify-center rounded-xl border border-[#b6d9f6] bg-[#e8f3fc] text-[#0b66b8]">
                  <Shield className="h-6 w-6" />
                </div>
                <div className="min-w-0">
                  <h1 className="text-[20px] font-bold tracking-tight text-[#04254a]">
                    Первичная настройка
                  </h1>
                  <p className="text-xs text-[#546e8a]">
                    Администратор Дескпорт · ОАО «Уралтрубпром»
                  </p>
                </div>
              </div>

              <p className="text-xs leading-relaxed text-[#546e8a]">
                Задайте локальный логин и пароль главного администратора. После
                сохранения эта форма автоматически заблокируется.
              </p>

              {displayedError && (
                <div
                  role="alert"
                  className="rounded-lg border border-red-200 bg-red-50 px-3.5 py-2.5 text-xs text-red-700"
                >
                  {displayedError}
                </div>
              )}

              <div>
                <label className="block text-xs font-semibold text-[#0f2947]">
                  Логин администратора
                </label>
                <input
                  type="text"
                  required
                  autoComplete="username"
                  value={setupUsername}
                  onChange={(e) => setSetupUsername(e.target.value)}
                  placeholder="admin"
                  className="mt-1.5 h-10 w-full rounded-lg border border-[#c8d9e9] bg-white px-3.5 font-mono text-sm text-[#04254a] transition focus:border-[#1187d4] focus:outline-none focus:ring-2 focus:ring-[#1187d4]/20"
                />
              </div>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div>
                  <label className="block text-xs font-semibold text-[#0f2947]">
                    Имя / должность
                  </label>
                  <input
                    type="text"
                    value={setupDisplayName}
                    onChange={(e) => setSetupDisplayName(e.target.value)}
                    placeholder="Администратор"
                    className="mt-1.5 h-10 w-full rounded-lg border border-[#c8d9e9] bg-white px-3.5 text-sm text-[#04254a] transition focus:border-[#1187d4] focus:outline-none focus:ring-2 focus:ring-[#1187d4]/20"
                  />
                </div>
                <div>
                  <label className="block text-xs font-semibold text-[#0f2947]">
                    Внутренний email
                  </label>
                  <input
                    type="email"
                    value={setupEmail}
                    onChange={(e) => setSetupEmail(e.target.value)}
                    placeholder="admin@corp.local"
                    className="mt-1.5 h-10 w-full rounded-lg border border-[#c8d9e9] bg-white px-3.5 font-mono text-sm text-[#04254a] transition focus:border-[#1187d4] focus:outline-none focus:ring-2 focus:ring-[#1187d4]/20"
                  />
                </div>
              </div>

              <div>
                <label className="block text-xs font-semibold text-[#0f2947]">
                  Пароль (минимум 8 символов)
                </label>
                <div className="relative mt-1.5">
                  <input
                    type={showPassword ? 'text' : 'password'}
                    required
                    minLength={8}
                    autoComplete="new-password"
                    value={setupPassword}
                    onChange={(e) => setSetupPassword(e.target.value)}
                    placeholder="••••••••"
                    className="h-10 w-full rounded-lg border border-[#c8d9e9] bg-white pl-3.5 pr-10 text-sm text-[#04254a] transition focus:border-[#1187d4] focus:outline-none focus:ring-2 focus:ring-[#1187d4]/20"
                  />
                  <button
                    type="button"
                    onClick={() => setShowPassword((v) => !v)}
                    aria-label="Показать или скрыть пароль"
                    className="absolute right-2 top-1/2 -translate-y-1/2 p-1 text-[#6b86a3] hover:text-[#04254a]"
                  >
                    {showPassword ? (
                      <EyeOff className="h-4 w-4" />
                    ) : (
                      <Eye className="h-4 w-4" />
                    )}
                  </button>
                </div>
              </div>

              <div>
                <label className="block text-xs font-semibold text-[#0f2947]">
                  Подтверждение пароля
                </label>
                <input
                  type={showPassword ? 'text' : 'password'}
                  required
                  minLength={8}
                  autoComplete="new-password"
                  value={setupConfirm}
                  onChange={(e) => setSetupConfirm(e.target.value)}
                  placeholder="••••••••"
                  className="mt-1.5 h-10 w-full rounded-lg border border-[#c8d9e9] bg-white px-3.5 text-sm text-[#04254a] transition focus:border-[#1187d4] focus:outline-none focus:ring-2 focus:ring-[#1187d4]/20"
                />
              </div>

              <button
                type="submit"
                disabled={submitting}
                className="corp-cta-btn mt-2 h-11 w-full rounded-lg px-4 text-sm font-bold uppercase tracking-[0.06em] disabled:opacity-55"
              >
                {submitting
                  ? 'СОЗДАНИЕ...'
                  : 'СОЗДАТЬ АДМИНИСТРАТОРА И ВОЙТИ'}
              </button>
            </form>
          ) : (
            <form onSubmit={handleLoginSubmit} className="space-y-4">
              <div className="flex items-center gap-3.5 pb-1">
                <div className="flex h-12 w-12 shrink-0 items-center justify-center rounded-xl border border-[#b6d9f6] bg-[#e8f3fc] text-[#0b66b8]">
                  <Lock className="h-6 w-6" />
                </div>
                <div className="min-w-0">
                  <h1 className="text-[21px] font-bold tracking-tight text-[#04254a]">
                    Вход в систему
                  </h1>
                  <p className="text-xs text-[#546e8a]">
                    Дескпорт ОАО «Уралтрубпром»
                  </p>
                </div>
              </div>

              {displayedError && (
                <div
                  role="alert"
                  className="rounded-lg border border-red-200 bg-red-50 px-3.5 py-2.5 text-xs text-red-700"
                >
                  {displayedError}
                </div>
              )}

              <div>
                <label className="block text-xs font-semibold text-[#0f2947]">
                  Имя пользователя (логин)
                </label>
                <input
                  type="text"
                  required
                  autoComplete="username"
                  value={username}
                  onChange={(e) => setUsername(e.target.value)}
                  placeholder="admin"
                  className="mt-1.5 h-10 w-full rounded-lg border border-[#c8d9e9] bg-white px-3.5 font-mono text-sm text-[#04254a] transition focus:border-[#1187d4] focus:outline-none focus:ring-2 focus:ring-[#1187d4]/20"
                />
                <p className="mt-1.5 text-[11px] leading-snug text-[#6b86a3]">
                  Корпоративная учётная запись администратора или оператора
                  локального VNC-контура.
                </p>
              </div>

              <div>
                <label className="block text-xs font-semibold text-[#0f2947]">
                  Пароль
                </label>
                <div className="relative mt-1.5">
                  <input
                    type={showPassword ? 'text' : 'password'}
                    required
                    autoComplete="current-password"
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    placeholder="••••••••"
                    className="h-10 w-full rounded-lg border border-[#c8d9e9] bg-white pl-3.5 pr-10 text-sm text-[#04254a] transition focus:border-[#1187d4] focus:outline-none focus:ring-2 focus:ring-[#1187d4]/20"
                  />
                  <button
                    type="button"
                    onClick={() => setShowPassword((v) => !v)}
                    aria-label="Показать или скрыть пароль"
                    className="absolute right-2 top-1/2 -translate-y-1/2 p-1 text-[#6b86a3] hover:text-[#04254a]"
                  >
                    {showPassword ? (
                      <EyeOff className="h-4 w-4" />
                    ) : (
                      <Eye className="h-4 w-4" />
                    )}
                  </button>
                </div>
              </div>

              <button
                type="submit"
                disabled={submitting}
                className="corp-cta-btn mt-2 h-11 w-full rounded-lg px-4 text-sm font-bold uppercase tracking-[0.06em] disabled:opacity-55"
              >
                {submitting ? 'ПРОВЕРКА...' : 'ВХОД'}
              </button>
            </form>
          )}
        </div>

        <div className="mt-4 w-full max-w-[440px] rounded-xl border border-[#c8d9e9] bg-white/85 px-4 py-3 backdrop-blur-xs">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-xs font-semibold text-[#04254a]">
              <Download className="h-3.5 w-3.5 text-[#0b66b8]" />
              <span>Скачать агенты и просмотрщик</span>
            </div>
            {downloadsLoaded && downloads.length > 0 && (
              <span className="text-[11px] font-medium text-[#546e8a] tabular-nums">
                {downloads.length} ф.
              </span>
            )}
          </div>
          <div className="mt-2.5 grid grid-cols-3 gap-2">
            {(['windows', 'ubuntu', 'opensuse'] as const).map((plat) => {
              const count = countsByPlatform[plat];
              return (
                <button
                  key={plat}
                  type="button"
                  onClick={() => openDownloads(plat)}
                  className="inline-flex h-8 items-center justify-center gap-1 rounded-lg border border-[#c8d9e9] bg-white px-2 text-xs font-medium text-[#0f2947] transition hover:border-[#1187d4] hover:bg-[#e8f3fc] hover:text-[#0b66b8]"
                >
                  <span>{PLATFORM_LABELS[plat]}</span>
                  {count > 0 && (
                    <span className="text-[10px] text-[#6b86a3] tabular-nums">
                      ({count})
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        </div>

        <p className="mt-5 text-center text-xs text-[#64809e]">
          ОАО «Уралтрубпром» · Уральский трубный завод
        </p>
        <div className="mt-2 flex flex-wrap items-center justify-center gap-x-4 gap-y-1 text-xs">
          <a
            href="/docs/user-guide.html"
            target="_blank"
            rel="noopener noreferrer"
            className="font-medium text-[#0b66b8] hover:underline"
          >
            Инструкция пользователя
          </a>
          <span className="text-[#b8cce0]" aria-hidden="true">·</span>
          <a
            href="/docs/admin-guide.html"
            target="_blank"
            rel="noopener noreferrer"
            className="font-medium text-[#546e8a] hover:text-[#0b66b8] hover:underline"
          >
            Руководство администратора
          </a>
        </div>
      </main>

      <div className="h-6" aria-hidden="true" />

      <Modal
        open={downloadsModalOpen}
        title="Скачать Дескпорт"
        subtitle="Установщики хост-агента и настольного просмотрщика для корпоративной сети"
        onClose={() => setDownloadsModalOpen(false)}
      >
        <div className="space-y-4">
          <div className="flex flex-wrap items-center gap-1 rounded-lg bg-slate-100 p-1">
            {(['windows', 'ubuntu', 'opensuse'] as const).map((plat) => (
              <button
                key={plat}
                type="button"
                onClick={() => setActivePlatform(plat)}
                className={`flex-1 rounded-md px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap ${
                  activePlatform === plat
                    ? 'bg-white text-slate-900 shadow-xs'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                {PLATFORM_LABELS[plat]}
                {countsByPlatform[plat] > 0 ? ` (${countsByPlatform[plat]})` : ''}
              </button>
            ))}
          </div>

          {activeItems.length === 0 ? (
            <div className="rounded-lg border border-slate-200 bg-slate-50 px-4 py-6 text-center text-xs text-slate-600">
              <Monitor className="mx-auto mb-2 h-6 w-6 text-slate-400" />
              <div className="font-medium text-slate-800">
                Пакеты для {PLATFORM_LABELS[activePlatform]} ещё не загружены на сервер
              </div>
              <p className="mt-1 text-[11px] leading-relaxed text-slate-500">
                Администратор может разместить собранные файлы в каталоге{' '}
                <code className="font-mono text-slate-700">
                  dist-clients/{activePlatform}/
                </code>{' '}
                на сервере.
              </p>
            </div>
          ) : (
            <div className="space-y-4">
              {activeAgents.length > 0 && (
                <div>
                  <div className="mb-2 text-xs font-semibold text-slate-800">
                    Хост-агент (установка на управляемый ПК)
                  </div>
                  <div className="divide-y divide-slate-100 rounded-lg border border-slate-200">
                    {activeAgents.map((item) => (
                      <div
                        key={item.downloadUrl}
                        className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2.5"
                      >
                        <div className="min-w-0">
                          <div className="flex flex-wrap items-center gap-1.5 text-xs font-medium text-slate-900">
                            <span>{FORMAT_LABELS[item.format] ?? item.format}</span>
                            {item.arch !== 'other' && (
                              <span className="rounded bg-slate-100 px-1.5 py-0.5 font-mono text-[10px] text-slate-700">
                                {item.arch === 'x64' ? '64-бит' : '32-бит'}
                              </span>
                            )}
                            {item.version && (
                              <span className="text-[11px] font-normal text-slate-500">
                                v{item.version}
                              </span>
                            )}
                            {item.recommended && (
                              <span className="rounded bg-[#e8f3fc] px-1.5 py-0.5 text-[10px] font-semibold text-[#0b66b8]">
                                Рекомендуется
                              </span>
                            )}
                          </div>
                          <div className="mt-0.5 truncate font-mono text-[11px] text-slate-500">
                            {item.filename} · {formatFileSize(item.sizeBytes)}
                          </div>
                        </div>
                        <a
                          href={item.downloadUrl}
                          download={item.filename}
                          className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg bg-[#0052a5] px-3 text-xs font-medium text-white hover:bg-[#003d7d]"
                        >
                          <Download className="h-3.5 w-3.5" />
                          Скачать
                        </a>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {activeViewers.length > 0 && (
                <div>
                  <div className="mb-2 text-xs font-semibold text-slate-800">
                    Просмотрщик (для рабочего места оператора)
                  </div>
                  <div className="divide-y divide-slate-100 rounded-lg border border-slate-200">
                    {activeViewers.map((item) => (
                      <div
                        key={item.downloadUrl}
                        className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2.5"
                      >
                        <div className="min-w-0">
                          <div className="flex flex-wrap items-center gap-1.5 text-xs font-medium text-slate-900">
                            <span>{FORMAT_LABELS[item.format] ?? item.format}</span>
                            {item.arch !== 'other' && (
                              <span className="rounded bg-slate-100 px-1.5 py-0.5 font-mono text-[10px] text-slate-700">
                                {item.arch === 'x64' ? '64-бит' : '32-бит'}
                              </span>
                            )}
                            {item.version && (
                              <span className="text-[11px] font-normal text-slate-500">
                                v{item.version}
                              </span>
                            )}
                          </div>
                          <div className="mt-0.5 truncate font-mono text-[11px] text-slate-500">
                            {item.filename} · {formatFileSize(item.sizeBytes)}
                          </div>
                        </div>
                        <a
                          href={item.downloadUrl}
                          download={item.filename}
                          className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg border border-[#0052a5] bg-white px-3 text-xs font-medium text-[#0052a5] hover:bg-[#f0f6fc]"
                        >
                          <Download className="h-3.5 w-3.5" />
                          Скачать
                        </a>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}

          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-slate-100 pt-3">
            {checksumsUrl ? (
              <a
                href={checksumsUrl}
                download="SHA256SUMS.txt"
                className="inline-flex items-center gap-1.5 text-xs font-medium text-[#0b66b8] hover:underline"
              >
                <FileCheck2 className="h-3.5 w-3.5" />
                SHA256SUMS.txt
              </a>
            ) : (
              <span className="text-[11px] text-slate-400">
                Сборка пакетов: <code className="font-mono">client/build-all.sh</code>
              </span>
            )}
            <button
              type="button"
              onClick={() => setDownloadsModalOpen(false)}
              className="rounded-lg border border-slate-200 bg-white px-4 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
            >
              Закрыть
            </button>
          </div>
        </div>
      </Modal>
    </div>
  );
}

