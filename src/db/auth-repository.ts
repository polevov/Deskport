import { and, eq, gt, isNotNull, lt, sql } from 'drizzle-orm';
import { db } from './index.ts';
import {
  auditEvents,
  consoleAccounts,
  consoleSessions,
  managedUsers,
} from './schema.ts';
import {
  generateSessionToken,
  hashPassword,
  hashSessionToken,
  timingSafeStringEqual,
  verifyPassword,
} from '../lib/crypto.ts';
import { ensureWorkspaceSeeded } from './repository.ts';

const SESSION_TTL_MS = 12 * 60 * 60 * 1000; // 12 hours

export interface AuthenticatedSession {
  ownerUid: string;
  username: string;
  displayName: string;
  email: string;
  role: string;
  accountType: 'console_admin' | 'managed_user' | 'env_admin';
  accountId: number | null;
  tokenHash: string;
}

function getEnvAdminConfig(): { username: string; password: string } | null {
  const password = process.env.ADMIN_PASSWORD;
  if (!password || password.trim().length === 0) {
    return null;
  }
  const username = (process.env.ADMIN_USERNAME || 'admin').trim();
  return { username, password };
}

export async function getAuthStatus(): Promise<{
  initialized: boolean;
  envConfigured: boolean;
}> {
  const envAdmin = getEnvAdminConfig();
  if (envAdmin) {
    return { initialized: true, envConfigured: true };
  }

  const existing = await db
    .select({ id: consoleAccounts.id })
    .from(consoleAccounts)
    .where(isNotNull(consoleAccounts.passwordHash))
    .limit(1);

  return {
    initialized: existing.length > 0,
    envConfigured: false,
  };
}

async function createSessionRecord(params: {
  ownerUid: string;
  username: string;
  displayName: string;
  email: string;
  role: string;
  accountType: 'console_admin' | 'managed_user' | 'env_admin';
  accountId: number | null;
}): Promise<{ token: string; session: AuthenticatedSession }> {
  // Opportunistic cleanup of expired sessions
  await db
    .delete(consoleSessions)
    .where(lt(consoleSessions.expiresAt, new Date()));

  const { rawToken, tokenHash } = generateSessionToken();
  const expiresAt = new Date(Date.now() + SESSION_TTL_MS);

  await db.insert(consoleSessions).values({
    tokenHash,
    ownerUid: params.ownerUid,
    username: params.username,
    displayName: params.displayName,
    email: params.email,
    role: params.role,
    accountType: params.accountType,
    accountId: params.accountId,
    expiresAt,
  });

  return {
    token: rawToken,
    session: {
      ...params,
      tokenHash,
    },
  };
}

export async function bootstrapInitialAdmin(input: {
  username: string;
  password: string;
  displayName: string;
  email: string;
}) {
  const envAdmin = getEnvAdminConfig();
  if (envAdmin) {
    throw new Error('Администратор задан через переменные окружения сервера.');
  }

  const normalizedUsername = input.username.trim().toLowerCase();
  const passwordHash = hashPassword(input.password);
  const displayName = input.displayName.trim() || normalizedUsername;
  const email = input.email.trim() || `${normalizedUsername}@corp.local`;

  const account = await db.transaction(async (tx) => {
    const existingWithPass = await tx
      .select({ id: consoleAccounts.id })
      .from(consoleAccounts)
      .where(isNotNull(consoleAccounts.passwordHash))
      .limit(1);

    if (existingWithPass.length > 0) {
      throw new Error('Первичная настройка уже выполнена. Используйте форму входа.');
    }

    // Adopt any existing workspace row (e.g. created prior to local-auth migration)
    const legacyRows = await tx
      .select()
      .from(consoleAccounts)
      .limit(1);

    if (legacyRows.length > 0) {
      const [updated] = await tx
        .update(consoleAccounts)
        .set({
          username: normalizedUsername,
          passwordHash,
          displayName,
          email,
          role: 'admin',
        })
        .where(eq(consoleAccounts.id, legacyRows[0].id))
        .returning();
      return updated;
    }

    const [created] = await tx
      .insert(consoleAccounts)
      .values({
        uid: 'corp-workspace',
        username: normalizedUsername,
        passwordHash,
        displayName,
        email,
        role: 'admin',
        seeded: false,
      })
      .returning();
    return created;
  });

  await ensureWorkspaceSeeded(account.uid, account.email);

  return createSessionRecord({
    ownerUid: account.uid,
    username: account.username ?? normalizedUsername,
    displayName: account.displayName,
    email: account.email,
    role: account.role,
    accountType: 'console_admin',
    accountId: account.id,
  });
}

export async function authenticateWithPassword(
  rawUsername: string,
  password: string,
  options?: { allowRegularUsers?: boolean }
): Promise<{ token: string; session: AuthenticatedSession } | null> {
  const normalizedUsername = rawUsername.trim().toLowerCase();
  if (!normalizedUsername || !password) return null;

  // 1. Check server-configured env admin (always takes precedence when set)
  const envAdmin = getEnvAdminConfig();
  if (
    envAdmin &&
    normalizedUsername === envAdmin.username.toLowerCase() &&
    timingSafeStringEqual(password, envAdmin.password)
  ) {
    const existingAccount = await db
      .select()
      .from(consoleAccounts)
      .limit(1);

    let ownerUid = existingAccount[0]?.uid ?? 'corp-workspace';
    let email = existingAccount[0]?.email ?? `${envAdmin.username}@corp.local`;
    let displayName =
      existingAccount[0]?.displayName || 'Администратор контура';

    if (existingAccount.length === 0) {
      const [created] = await db
        .insert(consoleAccounts)
        .values({
          uid: ownerUid,
          username: envAdmin.username.toLowerCase(),
          email,
          displayName,
          role: 'admin',
          seeded: false,
        })
        .returning();
      ownerUid = created.uid;
      email = created.email;
      displayName = created.displayName;
    }

    await ensureWorkspaceSeeded(ownerUid, email);

    return createSessionRecord({
      ownerUid,
      username: envAdmin.username,
      displayName,
      email,
      role: 'admin',
      accountType: 'env_admin',
      accountId: existingAccount[0]?.id ?? null,
    });
  }

  // 2. Check local console_accounts table
  const adminMatches = await db
    .select()
    .from(consoleAccounts)
    .where(
      and(
        isNotNull(consoleAccounts.passwordHash),
        sql`(lower(${consoleAccounts.username}) = ${normalizedUsername} OR lower(${consoleAccounts.email}) = ${normalizedUsername})`
      )
    )
    .limit(1);

  if (adminMatches.length > 0) {
    const acc = adminMatches[0];
    if (acc.passwordHash && verifyPassword(password, acc.passwordHash)) {
      await ensureWorkspaceSeeded(acc.uid, acc.email);
      return createSessionRecord({
        ownerUid: acc.uid,
        username: acc.username ?? normalizedUsername,
        displayName: acc.displayName || acc.username || 'Администратор',
        email: acc.email,
        role: acc.role,
        accountType: 'console_admin',
        accountId: acc.id,
      });
    }
    return null;
  }

  // 3. Check managed users (admin/manager for web console; any active user with password when allowRegularUsers is set)
  const userMatches = await db
    .select()
    .from(managedUsers)
    .where(
      and(
        isNotNull(managedUsers.passwordHash),
        sql`(lower(${managedUsers.username}) = ${normalizedUsername} OR lower(${managedUsers.email}) = ${normalizedUsername})`
      )
    )
    .limit(1);

  if (userMatches.length > 0) {
    const u = userMatches[0];
    const roleAllowed = options?.allowRegularUsers
      ? u.role === 'admin' || u.role === 'manager' || u.role === 'user'
      : u.role === 'admin' || u.role === 'manager';
    if (
      u.status === 'active' &&
      roleAllowed &&
      u.passwordHash &&
      verifyPassword(password, u.passwordHash)
    ) {
      await db
        .update(managedUsers)
        .set({ lastActiveAt: new Date() })
        .where(eq(managedUsers.id, u.id));

      return createSessionRecord({
        ownerUid: u.ownerUid,
        username: u.username,
        displayName: u.fullName,
        email: u.email,
        role: u.role,
        accountType: 'managed_user',
        accountId: u.id,
      });
    }
  }

  return null;
}

export async function getSessionByToken(
  rawToken: string
): Promise<AuthenticatedSession | null> {
  if (!rawToken || rawToken.length < 32) return null;
  const tokenHash = hashSessionToken(rawToken);
  const rows = await db
    .select()
    .from(consoleSessions)
    .where(
      and(
        eq(consoleSessions.tokenHash, tokenHash),
        gt(consoleSessions.expiresAt, new Date())
      )
    )
    .limit(1);

  if (rows.length === 0) return null;
  const row = rows[0];
  return {
    ownerUid: row.ownerUid,
    username: row.username,
    displayName: row.displayName,
    email: row.email,
    role: row.role,
    accountType: row.accountType as AuthenticatedSession['accountType'],
    accountId: row.accountId,
    tokenHash: row.tokenHash,
  };
}

export async function revokeSession(rawToken: string): Promise<void> {
  const tokenHash = hashSessionToken(rawToken);
  await db
    .delete(consoleSessions)
    .where(eq(consoleSessions.tokenHash, tokenHash));
}

export async function changeOwnPassword(
  session: AuthenticatedSession,
  currentPassword: string,
  newPassword: string
): Promise<void> {
  if (session.accountType === 'env_admin') {
    throw new Error(
      'Пароль учётной записи задан в переменных окружения сервера и изменяется там.'
    );
  }

  if (session.accountType === 'console_admin' && session.accountId) {
    const rows = await db
      .select()
      .from(consoleAccounts)
      .where(eq(consoleAccounts.id, session.accountId))
      .limit(1);
    const acc = rows[0];
    if (!acc || !acc.passwordHash || !verifyPassword(currentPassword, acc.passwordHash)) {
      throw new Error('Текущий пароль указан неверно.');
    }
    const nextHash = hashPassword(newPassword);
    await db
      .update(consoleAccounts)
      .set({ passwordHash: nextHash })
      .where(eq(consoleAccounts.id, acc.id));

    await db.insert(auditEvents).values({
      ownerUid: session.ownerUid,
      actorEmail: session.username,
      entityType: 'user',
      action: 'update',
      summary: `Изменён пароль учётной записи администратора (${session.username})`,
    });
    return;
  }

  if (session.accountType === 'managed_user' && session.accountId) {
    const rows = await db
      .select()
      .from(managedUsers)
      .where(eq(managedUsers.id, session.accountId))
      .limit(1);
    const u = rows[0];
    if (!u || !u.passwordHash || !verifyPassword(currentPassword, u.passwordHash)) {
      throw new Error('Текущий пароль указан неверно.');
    }
    const nextHash = hashPassword(newPassword);
    await db
      .update(managedUsers)
      .set({ passwordHash: nextHash })
      .where(eq(managedUsers.id, u.id));

    await db.insert(auditEvents).values({
      ownerUid: session.ownerUid,
      actorEmail: session.username,
      entityType: 'user',
      action: 'update',
      summary: `Пользователь ${session.username} изменил свой пароль`,
    });
    return;
  }

  throw new Error('Не удалось определить учётную запись для смены пароля.');
}
