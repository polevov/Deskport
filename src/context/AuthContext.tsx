import React, { createContext, useCallback, useContext, useEffect, useState } from 'react';
import {
  api,
  setSessionToken,
  setUnauthorizedHandler,
} from '../lib/api.ts';
import type { SessionUser } from '../types.ts';

interface AuthContextValue {
  user: SessionUser | null;
  loading: boolean;
  initialized: boolean;
  serverVersion: string;
  authError: string | null;
  clearAuthError: () => void;
  login: (username: string, password: string) => Promise<void>;
  setupAdmin: (payload: {
    username: string;
    password: string;
    displayName: string;
    email: string;
  }) => Promise<void>;
  logout: () => Promise<void>;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [user, setUser] = useState<SessionUser | null>(null);
  const [loading, setLoading] = useState(true);
  const [initialized, setInitialized] = useState(true);
  const [serverVersion, setServerVersion] = useState<string>('');
  const [authError, setAuthError] = useState<string | null>(null);

  const handleForcedSignOut = useCallback(() => {
    setSessionToken(null);
    setUser(null);
  }, []);

  useEffect(() => {
    setUnauthorizedHandler(handleForcedSignOut);
    return () => setUnauthorizedHandler(null);
  }, [handleForcedSignOut]);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const status = await api.getAuthStatus();
        if (cancelled) return;
        setInitialized(status.initialized);
        if (status.serverVersion) setServerVersion(status.serverVersion);

        if (status.initialized) {
          try {
            const restoredUser = await api.getMe();
            if (!cancelled) {
              const { serverVersion: meServerVersion, ...sessionUser } = restoredUser;
              if (meServerVersion) setServerVersion(meServerVersion);
              setUser(sessionUser);
            }
          } catch {
            // No active session cookie or session expired -> show login screen without error banner
          }
        }
      } catch (error) {
        if (!cancelled) {
          setAuthError(
            error instanceof Error
              ? error.message
              : 'Не удалось связаться с сервером авторизации.'
          );
        }
      } finally {
        if (!cancelled) {
          setLoading(false);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const clearAuthError = useCallback(() => setAuthError(null), []);

  const login = useCallback(async (username: string, password: string) => {
    setAuthError(null);
    try {
      const result = await api.login(username, password);
      if (result.serverVersion) setServerVersion(result.serverVersion);
      setSessionToken(result.token);
      setUser(result.user);
      setInitialized(true);
    } catch (error) {
      const message =
        error instanceof Error ? error.message : 'Неверный логин или пароль.';
      setAuthError(message);
      throw error;
    }
  }, []);

  const setupAdmin = useCallback(
    async (payload: {
      username: string;
      password: string;
      displayName: string;
      email: string;
    }) => {
      setAuthError(null);
      try {
        const result = await api.setupAdmin(payload);
        setSessionToken(result.token);
        setUser(result.user);
        setInitialized(true);
      } catch (error) {
        const message =
          error instanceof Error
            ? error.message
            : 'Не удалось завершить первичную настройку.';
        setAuthError(message);
        throw error;
      }
    },
    []
  );

  const logout = useCallback(async () => {
    try {
      await api.logout();
    } catch {
      // ignore network error on logout
    } finally {
      setSessionToken(null);
      setUser(null);
    }
  }, []);

  return (
    <AuthContext.Provider
      value={{
        user,
        loading,
        initialized,
        serverVersion,
        authError,
        clearAuthError,
        login,
        setupAdmin,
        logout,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  const ctx = useContext(AuthContext);
  if (!ctx) {
    throw new Error('useAuth must be used inside AuthProvider');
  }
  return ctx;
}
