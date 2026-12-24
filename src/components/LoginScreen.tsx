import React, { useState } from 'react';
import { Eye, EyeOff, Lock, Shield } from 'lucide-react';
import { useAuth } from '../context/AuthContext.tsx';
import { BrandMark } from './BrandMark.tsx';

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
    </div>
  );
}

