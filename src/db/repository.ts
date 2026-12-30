import { and, asc, desc, eq, inArray, lt, sql } from 'drizzle-orm';
import { db } from './index.ts';
import {
  accessGroups,
  accessPolicies,
  auditEvents,
  consoleAccounts,
  DEFAULT_PERMISSIONS,
  deviceGroupMemberships,
  deviceGroups,
  devices,
  managedUsers,
  PermissionSet,
  pocGates,
  remoteSessions,
  userDeviceFavorites,
  workspaceSettings,
} from './schema.ts';
import { encryptVaultSecret, hashPassword } from '../lib/crypto.ts';
import {
  ALL_DEVICES_GROUP_CODE,
  evaluateEffectiveAccess,
  getDeviceGroupIds,
  isAllDevicesGroup,
} from '../lib/policy-engine.ts';

export const DEFAULT_POC_GATES: Array<{
  code: string;
  title: string;
  category: string;
}> = [
  {
    code: 'POC-1',
    title: 'Собственный VNC-агент Дескпорт (Windows и Linux, только входящие)',
    category: 'Агент',
  },
  {
    code: 'POC-2',
    title: 'Брокер одноразовых сессионных тикетов и REST API матрицы доступа',
    category: 'API',
  },
  {
    code: 'POC-3',
    title: 'Криптографическая подпись тикетов и защита от повторного использования',
    category: 'Безопасность',
  },
  {
    code: 'POC-4',
    title: 'Применение политик матрицы (просмотр/управление, буфер, файлы)',
    category: 'Права',
  },
  {
    code: 'POC-5',
    title: 'Неизменяемый журнал аудита сессий, подключений и отказов',
    category: 'Аудит',
  },
  {
    code: 'POC-6',
    title: 'Прямой TLS в LAN для десктопа и WebSocket↔RFB шлюз для браузера',
    category: 'Сеть',
  },
  {
    code: 'POC-7',
    title: 'Поддержка Linux-хостов (X11 / systemd-служба)',
    category: 'Linux',
  },
];

function extractRows(res: unknown): Array<Record<string, unknown>> {
  if (Array.isArray(res)) {
    return res as Array<Record<string, unknown>>;
  }
  const maybeRows = (res as { rows?: unknown[] } | null)?.rows;
  return Array.isArray(maybeRows)
    ? (maybeRows as Array<Record<string, unknown>>)
    : [];
}

export async function ensureVncSchemaMigrated(): Promise<void> {
  try {
    const colRes = await db.execute(sql`
      SELECT table_name, column_name
      FROM information_schema.columns
      WHERE table_schema = 'public'
        AND table_name IN (
          'device_groups',
          'devices',
          'remote_sessions',
          'workspace_settings',
          'user_device_favorites',
          'device_group_memberships'
        )
    `);
    const existingCols = new Set<string>();
    const existingTables = new Set<string>();
    for (const row of extractRows(colRes)) {
      const t = String(row.table_name ?? '');
      const c = String(row.column_name ?? '');
      if (t) existingTables.add(t);
      if (t && c) existingCols.add(`${t}.${c}`);
    }

    const idxRes = await db.execute(sql`
      SELECT indexname
      FROM pg_indexes
      WHERE schemaname = 'public'
        AND indexname IN (
          'user_device_favorites_owner_user_dev_idx',
          'device_group_memberships_owner_dev_grp_idx'
        )
    `);
    const existingIndexes = new Set<string>(
      extractRows(idxRes).map((row) => String(row.indexname ?? ''))
    );
    const hasFavoritesIdx = existingIndexes.has('user_device_favorites_owner_user_dev_idx');
    const hasMembershipsIdx = existingIndexes.has('device_group_memberships_owner_dev_grp_idx');

    const pendingStatements: Array<{ label: string; stmt: ReturnType<typeof sql> }> = [];

    if (existingTables.has('device_groups') && !existingCols.has('device_groups.vnc_port')) {
      pendingStatements.push({
        label: 'device_groups.vnc_port',
        stmt: sql`ALTER TABLE device_groups ADD COLUMN IF NOT EXISTS vnc_port INTEGER NOT NULL DEFAULT 5950;`,
      });
    }
    if (existingTables.has('device_groups') && !existingCols.has('device_groups.silent_mode')) {
      pendingStatements.push({
        label: 'device_groups.silent_mode',
        stmt: sql`ALTER TABLE device_groups ADD COLUMN IF NOT EXISTS silent_mode BOOLEAN NOT NULL DEFAULT TRUE;`,
      });
    }
    if (existingTables.has('devices') && !existingCols.has('devices.vnc_port_override')) {
      pendingStatements.push({
        label: 'devices.vnc_port_override',
        stmt: sql`ALTER TABLE devices ADD COLUMN IF NOT EXISTS vnc_port_override INTEGER;`,
      });
    }
    if (existingTables.has('devices') && !existingCols.has('devices.agent_cert_fingerprint')) {
      pendingStatements.push({
        label: 'devices.agent_cert_fingerprint',
        stmt: sql`ALTER TABLE devices ADD COLUMN IF NOT EXISTS agent_cert_fingerprint TEXT NOT NULL DEFAULT '';`,
      });
    }
    if (existingTables.has('devices') && !existingCols.has('devices.user_full_name')) {
      pendingStatements.push({
        label: 'devices.user_full_name',
        stmt: sql`ALTER TABLE devices ADD COLUMN IF NOT EXISTS user_full_name TEXT NOT NULL DEFAULT '';`,
      });
    }
    if (existingTables.has('devices') && !existingCols.has('devices.inventory_number')) {
      pendingStatements.push({
        label: 'devices.inventory_number',
        stmt: sql`ALTER TABLE devices ADD COLUMN IF NOT EXISTS inventory_number TEXT NOT NULL DEFAULT '';`,
      });
    }
    if (existingTables.has('devices') && !existingCols.has('devices.last_session_at')) {
      pendingStatements.push({
        label: 'devices.last_session_at',
        stmt: sql`ALTER TABLE devices ADD COLUMN IF NOT EXISTS last_session_at TIMESTAMP;`,
      });
    }
    if (!existingTables.has('remote_sessions')) {
      pendingStatements.push({
        label: 'table remote_sessions',
        stmt: sql`
          CREATE TABLE IF NOT EXISTS remote_sessions (
            id SERIAL PRIMARY KEY,
            session_id TEXT NOT NULL UNIQUE,
            owner_uid TEXT NOT NULL,
            operator_username TEXT NOT NULL,
            operator_display_name TEXT NOT NULL DEFAULT '',
            operator_user_id INTEGER,
            device_db_id INTEGER REFERENCES devices(id) ON DELETE SET NULL,
            device_code TEXT NOT NULL,
            hostname TEXT NOT NULL,
            ip_address TEXT NOT NULL,
            vnc_port INTEGER NOT NULL DEFAULT 5950,
            transport TEXT NOT NULL DEFAULT 'web',
            status TEXT NOT NULL DEFAULT 'ticket_issued',
            ticket_hash TEXT NOT NULL UNIQUE,
            can_control BOOLEAN NOT NULL DEFAULT TRUE,
            can_clipboard BOOLEAN NOT NULL DEFAULT TRUE,
            can_file_transfer BOOLEAN NOT NULL DEFAULT FALSE,
            can_audio BOOLEAN NOT NULL DEFAULT FALSE,
            can_restart BOOLEAN NOT NULL DEFAULT FALSE,
            require_approval BOOLEAN NOT NULL DEFAULT FALSE,
            end_reason TEXT NOT NULL DEFAULT '',
            bytes_transferred INTEGER NOT NULL DEFAULT 0,
            expires_at TIMESTAMP NOT NULL,
            started_at TIMESTAMP,
            ended_at TIMESTAMP,
            created_at TIMESTAMP NOT NULL DEFAULT NOW()
          );
        `,
      });
    }
    if (!existingTables.has('workspace_settings')) {
      pendingStatements.push({
        label: 'table workspace_settings',
        stmt: sql`
          CREATE TABLE IF NOT EXISTS workspace_settings (
            id SERIAL PRIMARY KEY,
            owner_uid TEXT NOT NULL UNIQUE,
            default_device_group_id INTEGER REFERENCES device_groups(id) ON DELETE SET NULL,
            ignore_agent_group_code BOOLEAN NOT NULL DEFAULT FALSE,
            updated_by TEXT NOT NULL DEFAULT '',
            updated_at TIMESTAMP NOT NULL DEFAULT NOW()
          );
        `,
      });
    }
    if (!existingTables.has('user_device_favorites')) {
      pendingStatements.push({
        label: 'table user_device_favorites',
        stmt: sql`
          CREATE TABLE IF NOT EXISTS user_device_favorites (
            id SERIAL PRIMARY KEY,
            owner_uid TEXT NOT NULL,
            username TEXT NOT NULL,
            device_db_id INTEGER NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
            created_at TIMESTAMP NOT NULL DEFAULT NOW()
          );
        `,
      });
    }
    if (!hasFavoritesIdx) {
      pendingStatements.push({
        label: 'index user_device_favorites_owner_user_dev_idx',
        stmt: sql`
          CREATE UNIQUE INDEX IF NOT EXISTS user_device_favorites_owner_user_dev_idx
          ON user_device_favorites (owner_uid, username, device_db_id);
        `,
      });
    }

    if (!existingTables.has('device_group_memberships')) {
      pendingStatements.push({
        label: 'table device_group_memberships',
        stmt: sql`
          CREATE TABLE IF NOT EXISTS device_group_memberships (
            id SERIAL PRIMARY KEY,
            owner_uid TEXT NOT NULL,
            device_id INTEGER NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
            device_group_id INTEGER NOT NULL REFERENCES device_groups(id) ON DELETE CASCADE,
            created_at TIMESTAMP NOT NULL DEFAULT NOW()
          );
        `,
      });
    }
    if (!hasMembershipsIdx) {
      pendingStatements.push({
        label: 'index device_group_memberships_owner_dev_grp_idx',
        stmt: sql`
          CREATE UNIQUE INDEX IF NOT EXISTS device_group_memberships_owner_dev_grp_idx
          ON device_group_memberships (owner_uid, device_id, device_group_id);
        `,
      });
    }
    if (existingTables.has('devices') && !existingCols.has('devices.require_approval')) {
      pendingStatements.push({
        label: 'devices.require_approval',
        stmt: sql`ALTER TABLE devices ADD COLUMN IF NOT EXISTS require_approval BOOLEAN NOT NULL DEFAULT FALSE;`,
      });
    }
    if (existingTables.has('devices') && !existingCols.has('devices.hardware_uuid')) {
      pendingStatements.push({
        label: 'devices.hardware_uuid',
        stmt: sql`ALTER TABLE devices ADD COLUMN IF NOT EXISTS hardware_uuid TEXT NOT NULL DEFAULT '';`,
      });
    }
    if (existingTables.has('devices') && !existingCols.has('devices.mac_addresses')) {
      pendingStatements.push({
        label: 'devices.mac_addresses',
        stmt: sql`ALTER TABLE devices ADD COLUMN IF NOT EXISTS mac_addresses TEXT NOT NULL DEFAULT '';`,
      });
    }
    if (existingTables.has('device_groups') && !existingCols.has('device_groups.auto_update_agents')) {
      pendingStatements.push({
        label: 'device_groups.auto_update_agents',
        stmt: sql`ALTER TABLE device_groups ADD COLUMN IF NOT EXISTS auto_update_agents BOOLEAN NOT NULL DEFAULT FALSE;`,
      });
    }
    if (existingTables.has('workspace_settings') && !existingCols.has('workspace_settings.auto_update_agents')) {
      pendingStatements.push({
        label: 'workspace_settings.auto_update_agents',
        stmt: sql`ALTER TABLE workspace_settings ADD COLUMN IF NOT EXISTS auto_update_agents BOOLEAN NOT NULL DEFAULT FALSE;`,
      });
    }
    if (existingTables.has('devices') && !existingCols.has('devices.last_update_status')) {
      pendingStatements.push({
        label: 'devices.last_update_status',
        stmt: sql`ALTER TABLE devices ADD COLUMN IF NOT EXISTS last_update_status TEXT NOT NULL DEFAULT '';`,
      });
    }
    if (existingTables.has('devices') && !existingCols.has('devices.last_update_error')) {
      pendingStatements.push({
        label: 'devices.last_update_error',
        stmt: sql`ALTER TABLE devices ADD COLUMN IF NOT EXISTS last_update_error TEXT NOT NULL DEFAULT '';`,
      });
    }
    if (existingTables.has('devices') && !existingCols.has('devices.last_update_at')) {
      pendingStatements.push({
        label: 'devices.last_update_at',
        stmt: sql`ALTER TABLE devices ADD COLUMN IF NOT EXISTS last_update_at TIMESTAMP;`,
      });
    }

    for (const item of pendingStatements) {
      await db.execute(item.stmt);
    }

    // Idempotent DML backfill for legacy devices.device_group_id rows
    await db.execute(sql`
      INSERT INTO device_group_memberships (owner_uid, device_id, device_group_id)
      SELECT d.owner_uid, d.id, d.device_group_id
      FROM devices d
      INNER JOIN device_groups g ON g.id = d.device_group_id
      WHERE d.device_group_id IS NOT NULL
        AND UPPER(TRIM(g.code)) <> ${ALL_DEVICES_GROUP_CODE}
        AND NOT EXISTS (
          SELECT 1
          FROM device_group_memberships m
          WHERE m.owner_uid = d.owner_uid
            AND m.device_id = d.id
            AND m.device_group_id = d.device_group_id
        )
      ON CONFLICT (owner_uid, device_id, device_group_id) DO NOTHING;
    `);
  } catch (error) {
    console.error('Failed to ensure VNC schema migration:', error);
  }
}

export async function ensureAuditAppendOnlyTrigger(): Promise<boolean> {
  if (await isAuditAppendOnlyActive()) {
    return true;
  }
  try {
    await db.execute(sql`
      CREATE OR REPLACE FUNCTION deskport_prevent_audit_mutation()
      RETURNS TRIGGER AS $$
      BEGIN
        RAISE EXCEPTION 'audit_events is append-only: % is forbidden', TG_OP;
      END;
      $$ LANGUAGE plpgsql;
    `);
    await db.execute(sql`
      DO $$
      BEGIN
        IF NOT EXISTS (
          SELECT 1 FROM pg_trigger
          WHERE tgname = 'audit_events_append_only'
            AND tgrelid = 'audit_events'::regclass
        ) THEN
          CREATE TRIGGER audit_events_append_only
            BEFORE UPDATE OR DELETE ON audit_events
            FOR EACH ROW
            EXECUTE FUNCTION deskport_prevent_audit_mutation();
        END IF;
      END
      $$;
    `);
    return true;
  } catch (error) {
    console.error('Failed to ensure append-only trigger on audit_events:', error);
    return false;
  }
}

export async function isAuditAppendOnlyActive(): Promise<boolean> {
  try {
    const res = await db.execute(sql`
      SELECT 1 AS ok
      FROM pg_trigger
      WHERE tgname = 'audit_events_append_only'
        AND NOT tgisinternal
      LIMIT 1
    `);
    const rows = Array.isArray(res)
      ? res
      : (res as { rows?: unknown[] }).rows ?? [];
    return rows.length > 0;
  } catch {
    return false;
  }
}

export async function ensurePocGatesSeeded(ownerUid: string) {
  await db
    .insert(pocGates)
    .values(
      DEFAULT_POC_GATES.map((gate) => ({
        ownerUid,
        code: gate.code,
        title: gate.title,
        category: gate.category,
        status: 'pending',
        autoVerified: false,
        notes: '',
        updatedBy: '',
      }))
    )
    .onConflictDoNothing({
      target: [pocGates.ownerUid, pocGates.code],
    });
}

function sanitizeUser(
  row: typeof managedUsers.$inferSelect,
  options?: { isSystemAdmin?: boolean }
) {
  const { passwordHash, ...rest } = row;
  const isSystemAdmin = Boolean(options?.isSystemAdmin);
  return {
    ...rest,
    hasPassword: Boolean(passwordHash) || isSystemAdmin,
    ...(isSystemAdmin ? { isSystemAdmin: true } : {}),
  };
}

async function getConsoleAdminAccount(ownerUid: string) {
  const rows = await db
    .select()
    .from(consoleAccounts)
    .where(eq(consoleAccounts.uid, ownerUid))
    .limit(1);
  return rows[0] ?? null;
}

export async function ensureConsoleAdminInUsers(ownerUid: string): Promise<void> {
  await db.transaction(async (tx) => {
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtext(${'deskport_admin_' + ownerUid}))`
    );

    const [acc] = await tx
      .select()
      .from(consoleAccounts)
      .where(eq(consoleAccounts.uid, ownerUid))
      .limit(1);
    if (!acc) return;

    const adminUsername = (acc.username || process.env.ADMIN_USERNAME || 'admin')
      .trim()
      .toLowerCase();
    if (!adminUsername) return;

    const existing = await tx
      .select({ id: managedUsers.id })
      .from(managedUsers)
      .where(
        and(
          eq(managedUsers.ownerUid, ownerUid),
          sql`lower(${managedUsers.username}) = ${adminUsername}`
        )
      )
      .limit(1);

    if (existing.length > 0) {
      return;
    }

    const fullGroups = await tx
      .select({ id: accessGroups.id })
      .from(accessGroups)
      .where(
        and(
          eq(accessGroups.ownerUid, ownerUid),
          eq(accessGroups.accessType, 'full')
        )
      )
      .orderBy(asc(accessGroups.id))
      .limit(1);

    const displayName = (acc.displayName || 'Администратор консоли').trim();
    const email = (acc.email || `${adminUsername}@corp.local`).trim();

    await tx.insert(managedUsers).values({
      ownerUid,
      username: adminUsername,
      fullName: displayName,
      email,
      passwordHash: acc.passwordHash ?? null,
      role: 'admin',
      status: 'active',
      accessGroupId: fullGroups[0]?.id ?? null,
      mfaEnabled: false,
      note: 'Учётная запись администратора консоли',
    });
  });
}

function wrapDbError(context: string, error: unknown): never {
  console.error(`Database error (${context}):`, error);
  throw new Error('Ошибка при обращении к базе данных. Повторите попытку позже.', {
    cause: error,
  });
}

async function logAudit(
  ownerUid: string,
  actorEmail: string,
  entityType: string,
  action: string,
  summary: string
) {
  await db.insert(auditEvents).values({
    ownerUid,
    actorEmail,
    entityType,
    action,
    summary,
  });
}

export async function ensureWorkspaceSeeded(ownerUid: string, actorEmail: string) {
  try {
    const accounts = await db
      .select()
      .from(consoleAccounts)
      .where(eq(consoleAccounts.uid, ownerUid))
      .limit(1);

    if (accounts.length > 0 && accounts[0].seeded) {
      return;
    }

    await seedInitialWorkspace(ownerUid, actorEmail);

    if (accounts.length > 0) {
      await db
        .update(consoleAccounts)
        .set({ seeded: true })
        .where(eq(consoleAccounts.uid, ownerUid));
    }
  } catch (error) {
    wrapDbError('ensureWorkspaceSeeded', error);
  }
}

async function seedInitialWorkspace(ownerUid: string, actorEmail: string) {
  const existingGroups = await db
    .select({ id: accessGroups.id })
    .from(accessGroups)
    .where(eq(accessGroups.ownerUid, ownerUid))
    .limit(1);

  if (existingGroups.length > 0) {
    return;
  }

  const insertedAccessGroups = await db
    .insert(accessGroups)
    .values([
      {
        ownerUid,
        name: 'Администраторы инфраструктуры',
        code: 'GRP-INFRA-ADM',
        description: 'Полный административный доступ к серверам ЦОД, сетевому оборудованию и рабочим станциям.',
        accessType: 'full',
        allowCrossGroup: true,
        defaultPermissions: {
          remoteControl: true,
          fileTransfer: true,
          clipboard: true,
          audio: true,
          restartDevice: true,
          recordSession: true,
          tunnelTcp: true,
        },
      },
      {
        ownerUid,
        name: 'Инженеры поддержки L2',
        code: 'GRP-SUP-L2',
        description: 'Удалённое сопровождение офисных рабочих мест, филиалов и тестовых стендов.',
        accessType: 'restricted',
        allowCrossGroup: false,
        defaultPermissions: {
          remoteControl: true,
          fileTransfer: true,
          clipboard: true,
          audio: true,
          restartDevice: true,
          recordSession: true,
          tunnelTcp: false,
        },
      },
      {
        ownerUid,
        name: 'Операторы Helpdesk L1',
        code: 'GRP-SUP-L1',
        description: 'Первая линия поддержки пользователей с обязательным подтверждением подключения.',
        accessType: 'restricted',
        allowCrossGroup: false,
        defaultPermissions: {
          remoteControl: true,
          fileTransfer: false,
          clipboard: true,
          audio: false,
          restartDevice: false,
          recordSession: true,
          tunnelTcp: false,
        },
      },
      {
        ownerUid,
        name: 'Аудиторы ИБ',
        code: 'GRP-SEC-AUD',
        description: 'Наблюдение за критическими узлами в режиме «только просмотр» без права управления.',
        accessType: 'readonly',
        allowCrossGroup: false,
        defaultPermissions: {
          remoteControl: false,
          fileTransfer: false,
          clipboard: false,
          audio: false,
          restartDevice: false,
          recordSession: true,
          tunnelTcp: false,
        },
      },
    ])
    .returning();

  const [grpAdmin, grpL2, grpL1, grpAudit] = insertedAccessGroups;

  const insertedDeviceGroups = await db
    .insert(deviceGroups)
    .values([
      {
        ownerUid,
        name: 'Серверы ЦОД (Москва)',
        code: 'DC-MSK-PROD',
        description: 'Боевые серверы баз данных, шлюзы удалённого доступа и гипервизоры.',
        networkZone: 'production',
        relayServer: 'relay-msk1.corp.local:21117',
        require2fa: true,
      },
      {
        ownerUid,
        name: 'Рабочие станции — Главный офис',
        code: 'WS-HQ-LAN',
        description: 'Корпоративные ПК сотрудников бухгалтерии, отдела продаж и руководства.',
        networkZone: 'corp-lan',
        relayServer: 'relay-hq.corp.local:21117',
        require2fa: false,
      },
      {
        ownerUid,
        name: 'Кассовые и POS-терминалы',
        code: 'POS-RETAIL',
        description: 'Терминалы торговых точек и киоски самообслуживания через VPN.',
        networkZone: 'branch-vpn',
        relayServer: 'relay-edge.corp.local:21117',
        require2fa: true,
      },
      {
        ownerUid,
        name: 'Стенд разработки и QA',
        code: 'DEV-STAGE',
        description: 'Виртуальные машины сборочных агентов и автоматического тестирования.',
        networkZone: 'dmz',
        relayServer: 'relay-dev.corp.local:21117',
        require2fa: false,
      },
    ])
    .returning();

  const [devDc, devHq, devPos, devStage] = insertedDeviceGroups;

  const insertedUsers = await db
    .insert(managedUsers)
    .values([
      {
        ownerUid,
        username: 'a.morozov',
        fullName: 'Алексей Морозов',
        email: 'a.morozov@corp.local',
        role: 'admin',
        status: 'active',
        accessGroupId: grpAdmin.id,
        mfaEnabled: true,
        note: 'Руководитель отдела инфраструктуры',
      },
      {
        ownerUid,
        username: 'e.sokolova',
        fullName: 'Елена Соколова',
        email: 'e.sokolova@corp.local',
        role: 'admin',
        status: 'active',
        accessGroupId: grpAdmin.id,
        mfaEnabled: true,
        note: 'Ведущий системный администратор Linux/PostgreSQL',
      },
      {
        ownerUid,
        username: 'd.volkov',
        fullName: 'Дмитрий Волков',
        email: 'd.volkov@corp.local',
        role: 'manager',
        status: 'active',
        accessGroupId: grpL2.id,
        mfaEnabled: true,
        note: 'Старший инженер L2, ответственный за филиалы',
      },
      {
        ownerUid,
        username: 'm.kuznetsova',
        fullName: 'Мария Кузнецова',
        email: 'm.kuznetsova@corp.local',
        role: 'user',
        status: 'active',
        accessGroupId: grpL2.id,
        mfaEnabled: false,
        note: 'Инженер сопровождения рабочих станций',
      },
      {
        ownerUid,
        username: 'i.petrov',
        fullName: 'Игорь Петров',
        email: 'i.petrov@corp.local',
        role: 'user',
        status: 'active',
        accessGroupId: grpL1.id,
        mfaEnabled: false,
        note: 'Дежурная смена Helpdesk',
      },
      {
        ownerUid,
        username: 'o.novikova',
        fullName: 'Ольга Новикова',
        email: 'o.novikova@corp.local',
        role: 'user',
        status: 'invited',
        accessGroupId: grpL1.id,
        mfaEnabled: false,
        note: 'Ожидает активации учётной записи',
      },
      {
        ownerUid,
        username: 's.lebedev',
        fullName: 'Сергей Лебедев',
        email: 's.lebedev@corp.local',
        role: 'manager',
        status: 'active',
        accessGroupId: grpAudit.id,
        mfaEnabled: true,
        note: 'Специалист по аудиту информационной безопасности',
      },
      {
        ownerUid,
        username: 'v.orlov',
        fullName: 'Виктор Орлов',
        email: 'v.orlov@corp.local',
        role: 'user',
        status: 'disabled',
        accessGroupId: grpL2.id,
        mfaEnabled: false,
        note: 'Доступ приостановлен на период отпуска',
      },
    ])
    .returning();

  await db.insert(devices).values([
    {
      ownerUid,
      deviceId: '418 290 614',
      hostname: 'SRV-MSK-DB01',
      os: 'Ubuntu 24.04 LTS',
      ipAddress: '10.20.1.14',
      status: 'online',
      deviceGroupId: devDc.id,
      assignedUserId: insertedUsers[0].id,
      clientVersion: '1.3.7',
      tags: 'postgresql, primary',
    },
    {
      ownerUid,
      deviceId: '418 290 882',
      hostname: 'SRV-MSK-GATE',
      os: 'openSUSE Leap 15.6',
      ipAddress: '10.20.1.20',
      status: 'online',
      deviceGroupId: devDc.id,
      assignedUserId: insertedUsers[1].id,
      clientVersion: '1.3.7',
      tags: 'access-gateway, relay',
    },
    {
      ownerUid,
      deviceId: '519 044 127',
      hostname: 'SRV-MSK-APP02',
      os: 'Windows Server 2022',
      ipAddress: '10.20.1.32',
      status: 'busy',
      deviceGroupId: devDc.id,
      assignedUserId: insertedUsers[0].id,
      clientVersion: '1.3.6',
      tags: '1c, terminal',
    },
    {
      ownerUid,
      deviceId: '702 318 495',
      hostname: 'WS-FIN-014',
      os: 'Windows 11 Pro',
      ipAddress: '10.10.4.114',
      status: 'online',
      deviceGroupId: devHq.id,
      assignedUserId: insertedUsers[3].id,
      clientVersion: '1.3.7',
      tags: 'бухгалтерия',
    },
    {
      ownerUid,
      deviceId: '702 318 509',
      hostname: 'WS-SALES-028',
      os: 'Windows 11 Pro',
      ipAddress: '10.10.4.128',
      status: 'online',
      deviceGroupId: devHq.id,
      assignedUserId: insertedUsers[4].id,
      clientVersion: '1.3.7',
      tags: 'продажи',
    },
    {
      ownerUid,
      deviceId: '702 319 004',
      hostname: 'WS-ENG-003',
      os: 'openSUSE Leap 15.6',
      ipAddress: '10.10.5.42',
      status: 'offline',
      deviceGroupId: devHq.id,
      assignedUserId: null,
      clientVersion: '1.3.6',
      tags: 'инженерия, linux',
    },
    {
      ownerUid,
      deviceId: '890 112 741',
      hostname: 'POS-SPB-007',
      os: 'Ubuntu 24.04 LTS',
      ipAddress: '172.16.12.7',
      status: 'online',
      deviceGroupId: devPos.id,
      assignedUserId: insertedUsers[2].id,
      clientVersion: '1.3.5',
      tags: 'касса, спб',
    },
    {
      ownerUid,
      deviceId: '890 112 748',
      hostname: 'POS-KZN-012',
      os: 'Ubuntu 24.04 LTS',
      ipAddress: '172.16.18.12',
      status: 'offline',
      deviceGroupId: devPos.id,
      assignedUserId: insertedUsers[2].id,
      clientVersion: '1.3.5',
      tags: 'касса, казань',
    },
    {
      ownerUid,
      deviceId: '634 881 205',
      hostname: 'QA-RUNNER-01',
      os: 'Ubuntu 22.04 LTS',
      ipAddress: '10.40.2.11',
      status: 'online',
      deviceGroupId: devStage.id,
      assignedUserId: insertedUsers[3].id,
      clientVersion: '1.3.7',
      tags: 'ci-cd, docker',
    },
    {
      ownerUid,
      deviceId: '634 881 299',
      hostname: 'DEV-WIN-BUILD',
      os: 'Windows 11 Pro',
      ipAddress: '10.40.2.19',
      status: 'online',
      deviceGroupId: devStage.id,
      assignedUserId: null,
      clientVersion: '1.3.7',
      tags: 'build-agent',
    },
  ]);

  await db.insert(accessPolicies).values([
    // Admins -> full access to all 4 device groups
    {
      ownerUid,
      accessGroupId: grpAdmin.id,
      deviceGroupId: devDc.id,
      permissionLevel: 'full',
      canControl: true,
      canFileTransfer: true,
      canClipboard: true,
      canAudio: true,
      canRestart: true,
      requireApproval: false,
    },
    {
      ownerUid,
      accessGroupId: grpAdmin.id,
      deviceGroupId: devHq.id,
      permissionLevel: 'full',
      canControl: true,
      canFileTransfer: true,
      canClipboard: true,
      canAudio: true,
      canRestart: true,
      requireApproval: false,
    },
    {
      ownerUid,
      accessGroupId: grpAdmin.id,
      deviceGroupId: devPos.id,
      permissionLevel: 'full',
      canControl: true,
      canFileTransfer: true,
      canClipboard: true,
      canAudio: true,
      canRestart: true,
      requireApproval: false,
    },
    {
      ownerUid,
      accessGroupId: grpAdmin.id,
      deviceGroupId: devStage.id,
      permissionLevel: 'full',
      canControl: true,
      canFileTransfer: true,
      canClipboard: true,
      canAudio: true,
      canRestart: true,
      requireApproval: false,
    },
    // L2 Engineers -> RW to HQ, POS, Stage
    {
      ownerUid,
      accessGroupId: grpL2.id,
      deviceGroupId: devHq.id,
      permissionLevel: 'rw',
      canControl: true,
      canFileTransfer: true,
      canClipboard: true,
      canAudio: true,
      canRestart: true,
      requireApproval: false,
    },
    {
      ownerUid,
      accessGroupId: grpL2.id,
      deviceGroupId: devPos.id,
      permissionLevel: 'rw',
      canControl: true,
      canFileTransfer: true,
      canClipboard: true,
      canAudio: false,
      canRestart: true,
      requireApproval: false,
    },
    {
      ownerUid,
      accessGroupId: grpL2.id,
      deviceGroupId: devStage.id,
      permissionLevel: 'rw',
      canControl: true,
      canFileTransfer: true,
      canClipboard: true,
      canAudio: false,
      canRestart: true,
      requireApproval: false,
    },
    // L1 Helpdesk -> RW with approval to HQ only
    {
      ownerUid,
      accessGroupId: grpL1.id,
      deviceGroupId: devHq.id,
      permissionLevel: 'rw',
      canControl: true,
      canFileTransfer: false,
      canClipboard: true,
      canAudio: false,
      canRestart: false,
      requireApproval: true,
    },
    // Security Auditors -> RO to DC and POS
    {
      ownerUid,
      accessGroupId: grpAudit.id,
      deviceGroupId: devDc.id,
      permissionLevel: 'ro',
      canControl: false,
      canFileTransfer: false,
      canClipboard: false,
      canAudio: false,
      canRestart: false,
      requireApproval: false,
    },
    {
      ownerUid,
      accessGroupId: grpAudit.id,
      deviceGroupId: devPos.id,
      permissionLevel: 'ro',
      canControl: false,
      canFileTransfer: false,
      canClipboard: false,
      canAudio: false,
      canRestart: false,
      requireApproval: false,
    },
  ]);

  await db.insert(auditEvents).values([
    {
      ownerUid,
      actorEmail,
      entityType: 'policy',
      action: 'create',
      summary: 'Инициализирована базовая матрица доступа (10 политик для 4 групп компьютеров)',
    },
    {
      ownerUid,
      actorEmail,
      entityType: 'access_group',
      action: 'create',
      summary: 'Созданы базовые группы доступа: Администраторы, L2, L1 и Аудиторы ИБ',
    },
  ]);
}

function sanitizeDeviceGroup(row: typeof deviceGroups.$inferSelect) {
  const { unattendedPasswordEnc, ...safe } = row;
  return {
    ...safe,
    hasUnattendedPassword: Boolean(unattendedPasswordEnc),
    isAllDevices: isAllDevicesGroup(row),
  };
}

function sanitizeDevice(
  row: typeof devices.$inferSelect,
  deviceGroupIds?: number[]
) {
  const { unattendedPasswordEnc, ...safe } = row;
  const resolvedGroupIds =
    deviceGroupIds !== undefined
      ? getDeviceGroupIds({ deviceGroupId: row.deviceGroupId, deviceGroupIds })
      : row.deviceGroupId !== null
        ? [row.deviceGroupId]
        : [];
  const primaryGroupId =
    row.deviceGroupId !== null && resolvedGroupIds.includes(row.deviceGroupId)
      ? row.deviceGroupId
      : resolvedGroupIds[0] ?? null;
  return {
    ...safe,
    deviceGroupId: primaryGroupId,
    deviceGroupIds: resolvedGroupIds,
    hasUnattendedPassword: Boolean(unattendedPasswordEnc),
  };
}

async function getDeviceGroupMembershipsMap(
  ownerUid: string
): Promise<Map<number, number[]>> {
  const rows = await db
    .select({
      deviceId: deviceGroupMemberships.deviceId,
      deviceGroupId: deviceGroupMemberships.deviceGroupId,
    })
    .from(deviceGroupMemberships)
    .where(eq(deviceGroupMemberships.ownerUid, ownerUid))
    .orderBy(asc(deviceGroupMemberships.id));

  const map = new Map<number, number[]>();
  for (const r of rows) {
    const list = map.get(r.deviceId);
    if (!list) {
      map.set(r.deviceId, [r.deviceGroupId]);
    } else if (!list.includes(r.deviceGroupId)) {
      list.push(r.deviceGroupId);
    }
  }
  return map;
}

async function resolveOwnedAssignableGroupIds(
  ownerUid: string,
  rawGroupIds: number[]
): Promise<number[]> {
  const uniqueIds = Array.from(
    new Set(rawGroupIds.filter((id) => Number.isInteger(id) && id > 0))
  );
  if (uniqueIds.length === 0) return [];
  const rows = await db
    .select({ id: deviceGroups.id, code: deviceGroups.code })
    .from(deviceGroups)
    .where(and(eq(deviceGroups.ownerUid, ownerUid), inArray(deviceGroups.id, uniqueIds)));
  const foundMap = new Map(rows.map((r) => [r.id, r]));
  const result: number[] = [];
  for (const id of uniqueIds) {
    const grp = foundMap.get(id);
    if (!grp) {
      throw new Error('Указанная группа компьютеров не найдена.');
    }
    if (!isAllDevicesGroup(grp)) {
      result.push(id);
    }
  }
  return result;
}

async function syncDeviceGroupMemberships(
  ownerUid: string,
  deviceId: number,
  groupIds: number[]
): Promise<number[]> {
  const validIds = await resolveOwnedAssignableGroupIds(ownerUid, groupIds);
  await db
    .delete(deviceGroupMemberships)
    .where(
      and(
        eq(deviceGroupMemberships.ownerUid, ownerUid),
        eq(deviceGroupMemberships.deviceId, deviceId)
      )
    );
  if (validIds.length > 0) {
    await db
      .insert(deviceGroupMemberships)
      .values(
        validIds.map((gid) => ({
          ownerUid,
          deviceId,
          deviceGroupId: gid,
        }))
      )
      .onConflictDoNothing();
  }
  return validIds;
}

async function getOrderedDeviceGroupIds(
  ownerUid: string,
  deviceRow: typeof devices.$inferSelect,
  membershipMap?: Map<number, number[]>
): Promise<number[]> {
  const map = membershipMap ?? (await getDeviceGroupMembershipsMap(ownerUid));
  const fromJoin = map.get(deviceRow.id);
  if (fromJoin && fromJoin.length > 0) {
    if (
      deviceRow.deviceGroupId !== null &&
      fromJoin.includes(deviceRow.deviceGroupId)
    ) {
      return [
        deviceRow.deviceGroupId,
        ...fromJoin.filter((id) => id !== deviceRow.deviceGroupId),
      ];
    }
    return fromJoin;
  }
  return deviceRow.deviceGroupId !== null ? [deviceRow.deviceGroupId] : [];
}

export async function ensureAllDevicesGroup(ownerUid: string) {
  const existing = await db
    .select()
    .from(deviceGroups)
    .where(
      and(
        eq(deviceGroups.ownerUid, ownerUid),
        eq(deviceGroups.code, ALL_DEVICES_GROUP_CODE)
      )
    )
    .limit(1);

  if (existing.length > 0) {
    return existing[0];
  }

  const [created] = await db
    .insert(deviceGroups)
    .values({
      ownerUid,
      name: 'Все компьютеры',
      code: ALL_DEVICES_GROUP_CODE,
      description:
        'Глобальная группа для назначения правил доступа и базового пароля неконтролируемого доступа сразу на все компьютеры организации.',
      networkZone: 'all-zones',
      relayServer: 'direct-lan:5950',
      vncPort: 5950,
      silentMode: true,
      require2fa: false,
    })
    .returning();

  return created;
}

export async function getWorkspaceSettings(ownerUid: string) {
  const rows = await db
    .select()
    .from(workspaceSettings)
    .where(eq(workspaceSettings.ownerUid, ownerUid))
    .limit(1);

  if (rows.length === 0) {
    return {
      defaultDeviceGroupId: null as number | null,
      ignoreAgentGroupCode: false,
      autoUpdateAgents: false,
      updatedBy: '',
      updatedAt: null as string | null,
    };
  }

  return {
    defaultDeviceGroupId: rows[0].defaultDeviceGroupId ?? null,
    ignoreAgentGroupCode: Boolean(rows[0].ignoreAgentGroupCode),
    autoUpdateAgents: Boolean(rows[0].autoUpdateAgents),
    updatedBy: rows[0].updatedBy || '',
    updatedAt: rows[0].updatedAt ? rows[0].updatedAt.toISOString() : null,
  };
}

export async function updateWorkspaceSettings(
  ownerUid: string,
  actorEmail: string,
  input: {
    defaultDeviceGroupId: number | null;
    ignoreAgentGroupCode: boolean;
    autoUpdateAgents?: boolean;
  }
) {
  try {
    let targetGroupLabel = 'не назначена';
    if (input.defaultDeviceGroupId !== null) {
      const grpRows = await db
        .select()
        .from(deviceGroups)
        .where(
          and(
            eq(deviceGroups.id, input.defaultDeviceGroupId),
            eq(deviceGroups.ownerUid, ownerUid)
          )
        )
        .limit(1);
      if (grpRows.length === 0) {
        throw new Error('Указанная группа компьютеров не найдена');
      }
      if (isAllDevicesGroup(grpRows[0])) {
        throw new Error(
          'Глобальную группу «Все компьютеры» нельзя выбрать как группу по умолчанию — её политики уже применяются ко всем ПК.'
        );
      }
      targetGroupLabel = `«${grpRows[0].name}» (${grpRows[0].code})`;
    }

    const existing = await getWorkspaceSettings(ownerUid);
    const nextAutoUpdate =
      input.autoUpdateAgents !== undefined
        ? Boolean(input.autoUpdateAgents)
        : existing.autoUpdateAgents;

    const now = new Date();
    const [saved] = await db
      .insert(workspaceSettings)
      .values({
        ownerUid,
        defaultDeviceGroupId: input.defaultDeviceGroupId,
        ignoreAgentGroupCode: Boolean(input.ignoreAgentGroupCode),
        autoUpdateAgents: nextAutoUpdate,
        updatedBy: actorEmail,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: workspaceSettings.ownerUid,
        set: {
          defaultDeviceGroupId: input.defaultDeviceGroupId,
          ignoreAgentGroupCode: Boolean(input.ignoreAgentGroupCode),
          autoUpdateAgents: nextAutoUpdate,
          updatedBy: actorEmail,
          updatedAt: now,
        },
      })
      .returning();

    await logAudit(
      ownerUid,
      actorEmail,
      'settings',
      'update',
      `Настройки консоли обновлены: группа по умолчанию — ${targetGroupLabel}${
        saved.ignoreAgentGroupCode ? ' (игнорировать groupCode)' : ''
      }, автообновление агентов — ${saved.autoUpdateAgents ? 'включено' : 'выключено'}`
    );

    return {
      defaultDeviceGroupId: saved.defaultDeviceGroupId ?? null,
      ignoreAgentGroupCode: Boolean(saved.ignoreAgentGroupCode),
      autoUpdateAgents: Boolean(saved.autoUpdateAgents),
      updatedBy: saved.updatedBy || '',
      updatedAt: saved.updatedAt ? saved.updatedAt.toISOString() : null,
    };
  } catch (error) {
    if (
      error instanceof Error &&
      (error.message.startsWith('Указанная') || error.message.startsWith('Глобальную'))
    ) {
      throw error;
    }
    wrapDbError('updateWorkspaceSettings', error);
  }
}

export async function getWorkspaceData(ownerUid: string) {
  try {
    await Promise.all([
      ensurePocGatesSeeded(ownerUid),
      ensureAllDevicesGroup(ownerUid),
      ensureConsoleAdminInUsers(ownerUid),
      reconcileConnectionStatuses(ownerUid),
    ]);
    const consoleAdmin = await getConsoleAdminAccount(ownerUid);
    const consoleAdminUsername = consoleAdmin
      ? (consoleAdmin.username || process.env.ADMIN_USERNAME || 'admin')
          .trim()
          .toLowerCase()
      : '';

    const [
      groupRows,
      deviceGroupRows,
      userRows,
      deviceRows,
      membershipRows,
      policyRows,
      auditRows,
      remoteSessionRows,
      pocGateRows,
      auditAppendOnly,
      settings,
    ] = await Promise.all([
      db
        .select()
        .from(accessGroups)
        .where(eq(accessGroups.ownerUid, ownerUid))
        .orderBy(asc(accessGroups.id)),
      db
        .select()
        .from(deviceGroups)
        .where(eq(deviceGroups.ownerUid, ownerUid))
        .orderBy(asc(deviceGroups.id)),
      db
        .select()
        .from(managedUsers)
        .where(eq(managedUsers.ownerUid, ownerUid))
        .orderBy(asc(managedUsers.id)),
      db
        .select()
        .from(devices)
        .where(eq(devices.ownerUid, ownerUid))
        .orderBy(asc(devices.id)),
      db
        .select({
          deviceId: deviceGroupMemberships.deviceId,
          deviceGroupId: deviceGroupMemberships.deviceGroupId,
        })
        .from(deviceGroupMemberships)
        .where(eq(deviceGroupMemberships.ownerUid, ownerUid))
        .orderBy(asc(deviceGroupMemberships.id)),
      db
        .select()
        .from(accessPolicies)
        .where(eq(accessPolicies.ownerUid, ownerUid))
        .orderBy(asc(accessPolicies.id)),
      db
        .select()
        .from(auditEvents)
        .where(eq(auditEvents.ownerUid, ownerUid))
        .orderBy(desc(auditEvents.createdAt))
        .limit(150),
      db
        .select({
          id: remoteSessions.id,
          sessionId: remoteSessions.sessionId,
          operatorUsername: remoteSessions.operatorUsername,
          operatorDisplayName: remoteSessions.operatorDisplayName,
          deviceDbId: remoteSessions.deviceDbId,
          deviceCode: remoteSessions.deviceCode,
          hostname: remoteSessions.hostname,
          ipAddress: remoteSessions.ipAddress,
          vncPort: remoteSessions.vncPort,
          transport: remoteSessions.transport,
          status: remoteSessions.status,
          canControl: remoteSessions.canControl,
          canClipboard: remoteSessions.canClipboard,
          canFileTransfer: remoteSessions.canFileTransfer,
          canAudio: remoteSessions.canAudio,
          canRestart: remoteSessions.canRestart,
          requireApproval: remoteSessions.requireApproval,
          endReason: remoteSessions.endReason,
          bytesTransferred: remoteSessions.bytesTransferred,
          expiresAt: remoteSessions.expiresAt,
          startedAt: remoteSessions.startedAt,
          endedAt: remoteSessions.endedAt,
          createdAt: remoteSessions.createdAt,
        })
        .from(remoteSessions)
        .where(eq(remoteSessions.ownerUid, ownerUid))
        .orderBy(desc(remoteSessions.createdAt))
        .limit(80),
      db
        .select()
        .from(pocGates)
        .where(eq(pocGates.ownerUid, ownerUid))
        .orderBy(asc(pocGates.code)),
      isAuditAppendOnlyActive(),
      getWorkspaceSettings(ownerUid),
    ]);

    const sortedDeviceGroups = [...deviceGroupRows].sort((a, b) => {
      const aAll = isAllDevicesGroup(a) ? 0 : 1;
      const bAll = isAllDevicesGroup(b) ? 0 : 1;
      if (aAll !== bAll) return aAll - bAll;
      return a.id - b.id;
    });

    const membershipMap = new Map<number, number[]>();
    for (const m of membershipRows) {
      const arr = membershipMap.get(m.deviceId);
      if (!arr) membershipMap.set(m.deviceId, [m.deviceGroupId]);
      else if (!arr.includes(m.deviceGroupId)) arr.push(m.deviceGroupId);
    }

    const users = userRows
      .map((row) =>
        sanitizeUser(row, {
          isSystemAdmin:
            consoleAdminUsername.length > 0 &&
            row.username.trim().toLowerCase() === consoleAdminUsername,
        })
      )
      .sort((a, b) => {
        const aSys = a.isSystemAdmin ? 0 : 1;
        const bSys = b.isSystemAdmin ? 0 : 1;
        if (aSys !== bSys) return aSys - bSys;
        return a.id - b.id;
      });

    return {
      accessGroups: groupRows,
      deviceGroups: sortedDeviceGroups.map(sanitizeDeviceGroup),
      users,
      devices: deviceRows.map((row) => {
        const fromJoin = membershipMap.get(row.id) ?? [];
        const ordered =
          fromJoin.length > 0
            ? row.deviceGroupId !== null && fromJoin.includes(row.deviceGroupId)
              ? [row.deviceGroupId, ...fromJoin.filter((gid) => gid !== row.deviceGroupId)]
              : fromJoin
            : row.deviceGroupId !== null
              ? [row.deviceGroupId]
              : [];
        return sanitizeDevice(row, ordered);
      }),
      policies: policyRows,
      auditEvents: auditRows,
      remoteSessions: remoteSessionRows,
      pocGates: pocGateRows,
      auditAppendOnly,
      workspaceSettings: settings,
    };
  } catch (error) {
    wrapDbError('getWorkspaceData', error);
  }
}

async function assertAccessGroupOwnership(ownerUid: string, id: number | null | undefined) {
  if (id == null) return;
  const rows = await db
    .select({ id: accessGroups.id })
    .from(accessGroups)
    .where(and(eq(accessGroups.id, id), eq(accessGroups.ownerUid, ownerUid)))
    .limit(1);
  if (rows.length === 0) {
    throw new Error('Указанная группа доступа не найдена');
  }
}

async function assertDeviceGroupOwnership(ownerUid: string, id: number | null | undefined) {
  if (id == null) return;
  const rows = await db
    .select({ id: deviceGroups.id })
    .from(deviceGroups)
    .where(and(eq(deviceGroups.id, id), eq(deviceGroups.ownerUid, ownerUid)))
    .limit(1);
  if (rows.length === 0) {
    throw new Error('Указанная группа компьютеров не найдена');
  }
}

async function assertUserOwnership(ownerUid: string, id: number | null | undefined) {
  if (id == null) return;
  const rows = await db
    .select({ id: managedUsers.id })
    .from(managedUsers)
    .where(and(eq(managedUsers.id, id), eq(managedUsers.ownerUid, ownerUid)))
    .limit(1);
  if (rows.length === 0) {
    throw new Error('Указанный пользователь не найден');
  }
}

// --- Users CRUD ---

export async function createManagedUser(
  ownerUid: string,
  actorEmail: string,
  input: {
    username: string;
    fullName: string;
    email: string;
    role: string;
    status: string;
    accessGroupId: number | null;
    mfaEnabled: boolean;
    note: string;
    password?: string;
  }
) {
  try {
    await assertAccessGroupOwnership(ownerUid, input.accessGroupId);
    const passwordHash =
      input.password && input.password.length >= 8
        ? hashPassword(input.password)
        : null;

    const [created] = await db
      .insert(managedUsers)
      .values({
        ownerUid,
        username: input.username,
        fullName: input.fullName,
        email: input.email,
        passwordHash,
        role: input.role,
        status: input.status,
        accessGroupId: input.accessGroupId,
        mfaEnabled: input.mfaEnabled,
        note: input.note,
      })
      .returning();

    await logAudit(
      ownerUid,
      actorEmail,
      'user',
      'create',
      `Добавлен пользователь ${created.fullName} (${created.username})`
    );
    return sanitizeUser(created);
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('Указанная')) throw error;
    wrapDbError('createManagedUser', error);
  }
}

export async function updateManagedUser(
  ownerUid: string,
  actorEmail: string,
  id: number,
  input: {
    username?: string;
    fullName?: string;
    email?: string;
    role?: string;
    status?: string;
    accessGroupId?: number | null;
    mfaEnabled?: boolean;
    note?: string;
    password?: string;
    clearPassword?: boolean;
  }
) {
  try {
    if (input.accessGroupId !== undefined) {
      await assertAccessGroupOwnership(ownerUid, input.accessGroupId);
    }

    const { password, clearPassword, ...dbFields } = input;
    const result = await db.transaction(async (tx) => {
      const [existing] = await tx
        .select()
        .from(managedUsers)
        .where(and(eq(managedUsers.id, id), eq(managedUsers.ownerUid, ownerUid)))
        .limit(1);

      if (!existing) return null;

      const [consoleAcc] = await tx
        .select()
        .from(consoleAccounts)
        .where(eq(consoleAccounts.uid, ownerUid))
        .limit(1);
      const consoleAdminUsername = consoleAcc
        ? (consoleAcc.username || process.env.ADMIN_USERNAME || 'admin')
            .trim()
            .toLowerCase()
        : '';
      const isSystemAdmin =
        consoleAdminUsername.length > 0 &&
        existing.username.trim().toLowerCase() === consoleAdminUsername;

      const nextRole = dbFields.role ?? existing.role;
      const nextStatus = dbFields.status ?? existing.status;

      if (isSystemAdmin && dbFields.username !== undefined) {
        if (dbFields.username.trim().toLowerCase() !== consoleAdminUsername) {
          throw new Error(
            'Нельзя изменить логин основной учётной записи администратора консоли.'
          );
        }
      }

      if (isSystemAdmin && clearPassword) {
        throw new Error(
          'Нельзя удалить пароль основной учётной записи администратора консоли.'
        );
      }

      if (
        existing.role === 'admin' &&
        existing.status === 'active' &&
        (nextRole !== 'admin' || nextStatus !== 'active')
      ) {
        const activeAdmins = await tx
          .select({ id: managedUsers.id })
          .from(managedUsers)
          .where(
            and(
              eq(managedUsers.ownerUid, ownerUid),
              eq(managedUsers.role, 'admin'),
              eq(managedUsers.status, 'active')
            )
          );
        if (activeAdmins.length <= 1) {
          throw new Error(
            'Нельзя отключить или понизить роль последнего активного администратора системы.'
          );
        }
        if (isSystemAdmin) {
          throw new Error(
            'Нельзя отключить или понизить роль основной учётной записи администратора консоли.'
          );
        }
      }

      const setValues: Record<string, unknown> = { ...dbFields };
      let newPasswordHash: string | null = null;
      if (clearPassword) {
        setValues.passwordHash = null;
      } else if (password && password.length >= 8) {
        newPasswordHash = hashPassword(password);
        setValues.passwordHash = newPasswordHash;
      }

      const [updated] = await tx
        .update(managedUsers)
        .set(setValues)
        .where(and(eq(managedUsers.id, id), eq(managedUsers.ownerUid, ownerUid)))
        .returning();

      if (isSystemAdmin && consoleAcc) {
        const accPatch: Record<string, unknown> = {};
        if (dbFields.fullName !== undefined && dbFields.fullName.trim()) {
          accPatch.displayName = dbFields.fullName.trim();
        }
        if (dbFields.email !== undefined && dbFields.email.trim()) {
          accPatch.email = dbFields.email.trim();
        }
        if (newPasswordHash && consoleAcc.passwordHash) {
          accPatch.passwordHash = newPasswordHash;
        }
        if (Object.keys(accPatch).length > 0) {
          await tx
            .update(consoleAccounts)
            .set(accPatch)
            .where(eq(consoleAccounts.id, consoleAcc.id));
        }
      }

      return { updated, isSystemAdmin };
    });

    if (!result) return null;

    await logAudit(
      ownerUid,
      actorEmail,
      'user',
      'update',
      `Обновлён пользователь ${result.updated.fullName} (${result.updated.username})`
    );
    return sanitizeUser(result.updated, { isSystemAdmin: result.isSystemAdmin });
  } catch (error) {
    if (
      error instanceof Error &&
      (error.message.startsWith('Указанная') || error.message.startsWith('Нельзя '))
    ) {
      throw error;
    }
    wrapDbError('updateManagedUser', error);
  }
}

export async function deleteManagedUser(
  ownerUid: string,
  actorEmail: string,
  id: number
) {
  try {
    const deleted = await db.transaction(async (tx) => {
      const [existing] = await tx
        .select()
        .from(managedUsers)
        .where(and(eq(managedUsers.id, id), eq(managedUsers.ownerUid, ownerUid)))
        .limit(1);

      if (!existing) return null;

      const [consoleAcc] = await tx
        .select({ username: consoleAccounts.username })
        .from(consoleAccounts)
        .where(eq(consoleAccounts.uid, ownerUid))
        .limit(1);
      const consoleAdminUsername = consoleAcc
        ? (consoleAcc.username || process.env.ADMIN_USERNAME || 'admin')
            .trim()
            .toLowerCase()
        : '';
      const isSystemAdmin =
        consoleAdminUsername.length > 0 &&
        existing.username.trim().toLowerCase() === consoleAdminUsername;

      if (existing.role === 'admin' && existing.status === 'active') {
        const activeAdmins = await tx
          .select({ id: managedUsers.id })
          .from(managedUsers)
          .where(
            and(
              eq(managedUsers.ownerUid, ownerUid),
              eq(managedUsers.role, 'admin'),
              eq(managedUsers.status, 'active')
            )
          );
        if (activeAdmins.length <= 1) {
          throw new Error(
            'Нельзя удалить последнего активного администратора системы.'
          );
        }
      }

      if (isSystemAdmin) {
        throw new Error(
          'Нельзя удалить основную учётную запись администратора консоли.'
        );
      }

      const [row] = await tx
        .delete(managedUsers)
        .where(and(eq(managedUsers.id, id), eq(managedUsers.ownerUid, ownerUid)))
        .returning();
      return row ?? null;
    });

    if (!deleted) return null;

    await logAudit(
      ownerUid,
      actorEmail,
      'user',
      'delete',
      `Удалён пользователь ${deleted.fullName} (${deleted.username})`
    );
    return deleted;
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('Нельзя ')) {
      throw error;
    }
    wrapDbError('deleteManagedUser', error);
  }
}

export async function bulkMoveUsersToAccessGroup(
  ownerUid: string,
  actorEmail: string,
  userIds: number[],
  accessGroupId: number | null
) {
  try {
    if (userIds.length === 0) return [];
    await assertAccessGroupOwnership(ownerUid, accessGroupId);
    const updated = await db
      .update(managedUsers)
      .set({ accessGroupId })
      .where(
        and(
          eq(managedUsers.ownerUid, ownerUid),
          inArray(managedUsers.id, userIds)
        )
      )
      .returning();

    await logAudit(
      ownerUid,
      actorEmail,
      'user',
      'move',
      `Перенесено пользователей в группу доступа: ${updated.length}`
    );
    return updated;
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('Указанная')) throw error;
    wrapDbError('bulkMoveUsersToAccessGroup', error);
  }
}

// --- Access Groups CRUD ---

export async function createAccessGroup(
  ownerUid: string,
  actorEmail: string,
  input: {
    name: string;
    code: string;
    description: string;
    accessType: string;
    allowCrossGroup: boolean;
    defaultPermissions?: PermissionSet;
  }
) {
  try {
    const [created] = await db
      .insert(accessGroups)
      .values({
        ownerUid,
        name: input.name,
        code: input.code,
        description: input.description,
        accessType: input.accessType,
        allowCrossGroup: input.allowCrossGroup,
        defaultPermissions: input.defaultPermissions ?? DEFAULT_PERMISSIONS,
      })
      .returning();

    await logAudit(
      ownerUid,
      actorEmail,
      'access_group',
      'create',
      `Создана группа доступа «${created.name}» (${created.code})`
    );
    return created;
  } catch (error) {
    wrapDbError('createAccessGroup', error);
  }
}

export async function updateAccessGroup(
  ownerUid: string,
  actorEmail: string,
  id: number,
  input: {
    name?: string;
    code?: string;
    description?: string;
    accessType?: string;
    allowCrossGroup?: boolean;
    defaultPermissions?: PermissionSet;
  }
) {
  try {
    const [updated] = await db
      .update(accessGroups)
      .set({ ...input, updatedAt: new Date() })
      .where(and(eq(accessGroups.id, id), eq(accessGroups.ownerUid, ownerUid)))
      .returning();

    if (!updated) return null;

    await logAudit(
      ownerUid,
      actorEmail,
      'access_group',
      'update',
      `Обновлена группа доступа «${updated.name}» (${updated.code})`
    );
    return updated;
  } catch (error) {
    wrapDbError('updateAccessGroup', error);
  }
}

export async function deleteAccessGroup(
  ownerUid: string,
  actorEmail: string,
  id: number
) {
  try {
    const [deleted] = await db
      .delete(accessGroups)
      .where(and(eq(accessGroups.id, id), eq(accessGroups.ownerUid, ownerUid)))
      .returning();

    if (!deleted) return null;

    await logAudit(
      ownerUid,
      actorEmail,
      'access_group',
      'delete',
      `Удалена группа доступа «${deleted.name}» (${deleted.code})`
    );
    return deleted;
  } catch (error) {
    wrapDbError('deleteAccessGroup', error);
  }
}

// --- Device Groups CRUD ---

export async function createDeviceGroup(
  ownerUid: string,
  actorEmail: string,
  input: {
    name: string;
    code: string;
    description: string;
    networkZone: string;
    relayServer?: string;
    vncPort?: number;
    silentMode?: boolean;
    require2fa: boolean;
    autoUpdateAgents?: boolean;
    unattendedPassword?: string;
  }
) {
  try {
    if (input.code.trim().toUpperCase() === ALL_DEVICES_GROUP_CODE) {
      throw new Error('Код ALL-DEVICES зарезервирован для системной группы «Все компьютеры».');
    }
    const cleanPwd = input.unattendedPassword?.trim() || '';
    const vncPort = input.vncPort && input.vncPort > 0 && input.vncPort <= 65535 ? input.vncPort : 5950;
    const [created] = await db
      .insert(deviceGroups)
      .values({
        ownerUid,
        name: input.name,
        code: input.code,
        description: input.description,
        networkZone: input.networkZone,
        relayServer: input.relayServer || `direct-lan:${vncPort}`,
        vncPort,
        silentMode: input.silentMode !== false,
        require2fa: input.require2fa,
        autoUpdateAgents: Boolean(input.autoUpdateAgents),
        unattendedPasswordEnc: cleanPwd ? encryptVaultSecret(cleanPwd) : null,
      })
      .returning();

    await logAudit(
      ownerUid,
      actorEmail,
      'device_group',
      'create',
      `Создана группа компьютеров «${created.name}» (${created.code}, VNC-порт ${created.vncPort})${cleanPwd ? ' с локальным паролем настроек агента' : ''}`
    );
    return sanitizeDeviceGroup(created);
  } catch (error) {
    if (error instanceof Error && error.message.includes('ALL-DEVICES')) throw error;
    wrapDbError('createDeviceGroup', error);
  }
}

export async function updateDeviceGroup(
  ownerUid: string,
  actorEmail: string,
  id: number,
  input: {
    name?: string;
    code?: string;
    description?: string;
    networkZone?: string;
    relayServer?: string;
    vncPort?: number;
    silentMode?: boolean;
    require2fa?: boolean;
    autoUpdateAgents?: boolean;
    unattendedPassword?: string;
    clearUnattendedPassword?: boolean;
  }
) {
  try {
    const existingRows = await db
      .select()
      .from(deviceGroups)
      .where(and(eq(deviceGroups.id, id), eq(deviceGroups.ownerUid, ownerUid)))
      .limit(1);
    const existing = existingRows[0];
    if (!existing) return null;

    const { unattendedPassword, clearUnattendedPassword, ...rest } = input;
    const updateSet: Record<string, unknown> = { ...rest, updatedAt: new Date() };

    if (isAllDevicesGroup(existing)) {
      updateSet.code = ALL_DEVICES_GROUP_CODE;
    } else if (
      typeof rest.code === 'string' &&
      rest.code.trim().toUpperCase() === ALL_DEVICES_GROUP_CODE
    ) {
      throw new Error('Код ALL-DEVICES зарезервирован для системной группы «Все компьютеры».');
    }

    let pwdAuditSuffix = '';
    if (clearUnattendedPassword) {
      updateSet.unattendedPasswordEnc = null;
      pwdAuditSuffix = ' (пароль неконтролируемого доступа очищен)';
    } else if (typeof unattendedPassword === 'string' && unattendedPassword.trim().length > 0) {
      updateSet.unattendedPasswordEnc = encryptVaultSecret(unattendedPassword.trim());
      pwdAuditSuffix = ' (обновлён пароль неконтролируемого доступа)';
    }

    const [updated] = await db
      .update(deviceGroups)
      .set(updateSet)
      .where(and(eq(deviceGroups.id, id), eq(deviceGroups.ownerUid, ownerUid)))
      .returning();

    if (!updated) return null;

    await logAudit(
      ownerUid,
      actorEmail,
      'device_group',
      'update',
      `Обновлена группа компьютеров «${updated.name}» (${updated.code})${pwdAuditSuffix}`
    );
    return sanitizeDeviceGroup(updated);
  } catch (error) {
    if (error instanceof Error && error.message.includes('ALL-DEVICES')) throw error;
    wrapDbError('updateDeviceGroup', error);
  }
}

export async function deleteDeviceGroup(
  ownerUid: string,
  actorEmail: string,
  id: number
) {
  try {
    const existingRows = await db
      .select()
      .from(deviceGroups)
      .where(and(eq(deviceGroups.id, id), eq(deviceGroups.ownerUid, ownerUid)))
      .limit(1);
    if (existingRows[0] && isAllDevicesGroup(existingRows[0])) {
      throw new Error('Системную группу «Все компьютеры» нельзя удалить.');
    }

    const affectedDevices = await db
      .select({ id: devices.id })
      .from(devices)
      .where(and(eq(devices.ownerUid, ownerUid), eq(devices.deviceGroupId, id)));

    const [deleted] = await db
      .delete(deviceGroups)
      .where(and(eq(deviceGroups.id, id), eq(deviceGroups.ownerUid, ownerUid)))
      .returning();

    if (!deleted) return null;

    // Recompute primary devices.device_group_id for affected devices that still belong to other groups
    if (affectedDevices.length > 0) {
      const affectedIds = affectedDevices.map((d) => d.id);
      const remaining = await db
        .select({
          deviceId: deviceGroupMemberships.deviceId,
          deviceGroupId: deviceGroupMemberships.deviceGroupId,
        })
        .from(deviceGroupMemberships)
        .where(
          and(
            eq(deviceGroupMemberships.ownerUid, ownerUid),
            inArray(deviceGroupMemberships.deviceId, affectedIds)
          )
        )
        .orderBy(asc(deviceGroupMemberships.id));
      const nextPrimary = new Map<number, number>();
      for (const r of remaining) {
        if (!nextPrimary.has(r.deviceId)) {
          nextPrimary.set(r.deviceId, r.deviceGroupId);
        }
      }
      for (const [devId, grpId] of nextPrimary.entries()) {
        await db
          .update(devices)
          .set({ deviceGroupId: grpId })
          .where(and(eq(devices.id, devId), eq(devices.ownerUid, ownerUid)));
      }
    }

    await logAudit(
      ownerUid,
      actorEmail,
      'device_group',
      'delete',
      `Удалена группа компьютеров «${deleted.name}» (${deleted.code})`
    );
    return sanitizeDeviceGroup(deleted);
  } catch (error) {
    if (error instanceof Error && error.message.includes('Все компьютеры')) throw error;
    wrapDbError('deleteDeviceGroup', error);
  }
}

// --- Devices CRUD ---

export async function createDevice(
  ownerUid: string,
  actorEmail: string,
  input: {
    deviceId: string;
    hostname: string;
    os: string;
    ipAddress: string;
    status: string;
    deviceGroupId: number | null;
    deviceGroupIds?: number[];
    assignedUserId: number | null;
    userFullName?: string;
    inventoryNumber?: string;
    clientVersion: string;
    tags: string;
    vncPortOverride?: number | null;
    agentCertFingerprint?: string;
    requireApproval?: boolean;
    unattendedPassword?: string;
  }
) {
  try {
    const requestedGroupIds = Array.isArray(input.deviceGroupIds)
      ? input.deviceGroupIds
      : input.deviceGroupId !== null
        ? [input.deviceGroupId]
        : [];
    const validGroupIds = await resolveOwnedAssignableGroupIds(ownerUid, requestedGroupIds);
    const primaryGroupId = validGroupIds[0] ?? null;

    await assertUserOwnership(ownerUid, input.assignedUserId);
    const cleanPwd = input.unattendedPassword?.trim() || '';
    const cleanUserFullName = (input.userFullName || '').trim();
    const cleanInventoryNumber = (input.inventoryNumber || '').trim();
    const [created] = await db
      .insert(devices)
      .values({
        ownerUid,
        deviceId: input.deviceId,
        hostname: input.hostname,
        os: input.os,
        ipAddress: input.ipAddress,
        status: input.status,
        deviceGroupId: primaryGroupId,
        assignedUserId: input.assignedUserId,
        userFullName: cleanUserFullName,
        inventoryNumber: cleanInventoryNumber,
        clientVersion: input.clientVersion,
        tags: input.tags,
        vncPortOverride: input.vncPortOverride ?? null,
        agentCertFingerprint: (input.agentCertFingerprint || '').trim(),
        requireApproval: Boolean(input.requireApproval),
        unattendedPasswordEnc: cleanPwd ? encryptVaultSecret(cleanPwd) : null,
      })
      .returning();

    if (validGroupIds.length > 0) {
      await db
        .insert(deviceGroupMemberships)
        .values(
          validGroupIds.map((gid) => ({
            ownerUid,
            deviceId: created.id,
            deviceGroupId: gid,
          }))
        )
        .onConflictDoNothing();
    }

    const metaParts: string[] = [];
    if (cleanInventoryNumber) metaParts.push(`инв. № ${cleanInventoryNumber}`);
    if (cleanUserFullName) metaParts.push(`польз. ${cleanUserFullName}`);
    const metaSuffix = metaParts.length > 0 ? `, ${metaParts.join(', ')}` : '';
    await logAudit(
      ownerUid,
      actorEmail,
      'device',
      'create',
      `Зарегистрирован компьютер ${created.hostname} (ID: ${created.deviceId}, IP: ${created.ipAddress}${metaSuffix})${cleanPwd ? ' с локальным паролем настроек агента' : ''}`
    );
    return sanitizeDevice(created, validGroupIds);
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('Указан')) throw error;
    wrapDbError('createDevice', error);
  }
}

export async function updateDevice(
  ownerUid: string,
  actorEmail: string,
  id: number,
  input: {
    deviceId?: string;
    hostname?: string;
    os?: string;
    ipAddress?: string;
    status?: string;
    deviceGroupId?: number | null;
    deviceGroupIds?: number[];
    assignedUserId?: number | null;
    userFullName?: string;
    inventoryNumber?: string;
    clientVersion?: string;
    tags?: string;
    vncPortOverride?: number | null;
    agentCertFingerprint?: string;
    requireApproval?: boolean;
    unattendedPassword?: string;
    clearUnattendedPassword?: boolean;
  }
) {
  try {
    const shouldSyncGroups =
      input.deviceGroupIds !== undefined || input.deviceGroupId !== undefined;
    let validGroupIds: number[] | undefined;
    if (shouldSyncGroups) {
      const requestedGroupIds = Array.isArray(input.deviceGroupIds)
        ? input.deviceGroupIds
        : input.deviceGroupId !== null && input.deviceGroupId !== undefined
          ? [input.deviceGroupId]
          : [];
      validGroupIds = await resolveOwnedAssignableGroupIds(ownerUid, requestedGroupIds);
    }
    if (input.assignedUserId !== undefined) {
      await assertUserOwnership(ownerUid, input.assignedUserId);
    }

    const [existingBefore] = await db
      .select({ status: devices.status })
      .from(devices)
      .where(and(eq(devices.id, id), eq(devices.ownerUid, ownerUid)))
      .limit(1);
    if (!existingBefore) return null;

    const {
      unattendedPassword,
      clearUnattendedPassword,
      deviceGroupIds: _ignoredGroupIds,
      ...rest
    } = input;
    const updateSet: Record<string, unknown> = { ...rest };
    if (input.status === 'online' && existingBefore.status !== 'online') {
      updateSet.lastSeenAt = new Date();
    }
    if (validGroupIds !== undefined) {
      updateSet.deviceGroupId = validGroupIds[0] ?? null;
    }
    let pwdAuditSuffix = '';
    if (clearUnattendedPassword) {
      updateSet.unattendedPasswordEnc = null;
      pwdAuditSuffix = ' (индивидуальный пароль доступа очищен)';
    } else if (typeof unattendedPassword === 'string' && unattendedPassword.trim().length > 0) {
      updateSet.unattendedPasswordEnc = encryptVaultSecret(unattendedPassword.trim());
      pwdAuditSuffix = ' (обновлён индивидуальный пароль доступа)';
    }

    const [updated] = await db
      .update(devices)
      .set(updateSet)
      .where(and(eq(devices.id, id), eq(devices.ownerUid, ownerUid)))
      .returning();

    if (!updated) return null;

    let finalGroupIds: number[];
    if (validGroupIds !== undefined) {
      finalGroupIds = await syncDeviceGroupMemberships(ownerUid, updated.id, validGroupIds);
    } else {
      finalGroupIds = await getOrderedDeviceGroupIds(ownerUid, updated);
    }

    await logAudit(
      ownerUid,
      actorEmail,
      'device',
      'update',
      `Обновлён компьютер ${updated.hostname} (ID: ${updated.deviceId})${pwdAuditSuffix}`
    );
    return sanitizeDevice(updated, finalGroupIds);
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('Указан')) throw error;
    wrapDbError('updateDevice', error);
  }
}

export async function deleteDevice(
  ownerUid: string,
  actorEmail: string,
  id: number
) {
  try {
    const [deleted] = await db
      .delete(devices)
      .where(and(eq(devices.id, id), eq(devices.ownerUid, ownerUid)))
      .returning();

    if (!deleted) return null;

    await logAudit(
      ownerUid,
      actorEmail,
      'device',
      'delete',
      `Удалён компьютер ${deleted.hostname} (ID: ${deleted.deviceId})`
    );
    return deleted;
  } catch (error) {
    wrapDbError('deleteDevice', error);
  }
}

const PLACEHOLDER_HARDWARE_UUIDS = new Set([
  '00000000-0000-0000-0000-000000000000',
  'ffffffff-ffff-ffff-ffff-ffffffffffff',
  '03000200-0400-0500-0006-000700080009',
  '00020003-0004-0005-0006-000700080009',
  '00000000-0000-0000-0000-000000000001',
]);

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MAC_PATTERN = /^([0-9A-F]{2}:){5}[0-9A-F]{2}$/;
const STALE_REBIND_THRESHOLD_MS = 3 * 60 * 1000;

export const DEVICE_OFFLINE_THRESHOLD_MS = (() => {
  const raw = Number(process.env.DESKPORT_OFFLINE_THRESHOLD_MS);
  if (Number.isFinite(raw) && raw >= 30_000) return Math.floor(raw);
  return 3 * 60 * 1000; // 3 минуты (3x стандартного интервала heartbeat 60 с)
})();

const ACTIVE_SESSION_STATUSES = ['active', 'awaiting_approval', 'proxy_connecting'] as const;
const PENDING_SESSION_STATUSES = ['ticket_issued', 'proxy_connecting', 'awaiting_approval'] as const;

let lastReconcileAtMs = 0;

/**
 * Актуализирует статусы устройств (online/busy/offline) и завершает зависшие/истёкшие сеансы.
 */
export async function reconcileConnectionStatuses(ownerUid?: string, force = false) {
  const nowMs = Date.now();
  if (!force && ownerUid === undefined && nowMs - lastReconcileAtMs < 15_000) {
    return;
  }
  lastReconcileAtMs = nowMs;

  const now = new Date(nowMs);
  const offlineCutoff = new Date(nowMs - DEVICE_OFFLINE_THRESHOLD_MS);

  try {
    // 1. Помечаем просроченные неподтверждённые/неподключённые сеансы как expired
    await db
      .update(remoteSessions)
      .set({
        status: 'expired',
        endedAt: now,
        endReason: 'Время ожидания подключения истекло.',
      })
      .where(
        and(
          ...(ownerUid ? [eq(remoteSessions.ownerUid, ownerUid)] : []),
          inArray(remoteSessions.status, [...PENDING_SESSION_STATUSES]),
          lt(remoteSessions.expiresAt, now)
        )
      );

    // 2. Переводим в offline устройства, от которых давно не было heartbeat
    const staleDevices = await db
      .update(devices)
      .set({ status: 'offline' })
      .where(
        and(
          ...(ownerUid ? [eq(devices.ownerUid, ownerUid)] : []),
          inArray(devices.status, ['online', 'busy']),
          lt(devices.lastSeenAt, offlineCutoff)
        )
      )
      .returning({ id: devices.id });

    // 3. Закрываем зависшие active-сессии на устройствах, ушедших в offline
    if (staleDevices.length > 0) {
      const staleIds = staleDevices.map((d) => d.id);
      await db
        .update(remoteSessions)
        .set({
          status: 'closed',
          endedAt: now,
          endReason: 'Связь с агентом потеряна.',
        })
        .where(
          and(
            inArray(remoteSessions.deviceDbId, staleIds),
            eq(remoteSessions.status, 'active')
          )
        );
    }

    // 4. Синхронизируем статус busy для онлайн-устройств на основании реально активных сеансов
    const busyDevices = await db
      .select({ id: devices.id })
      .from(devices)
      .where(
        and(
          ...(ownerUid ? [eq(devices.ownerUid, ownerUid)] : []),
          eq(devices.status, 'busy')
        )
      );

    if (busyDevices.length > 0) {
      const busyIds = busyDevices.map((d) => d.id);
      const activeRows = await db
        .select({ deviceDbId: remoteSessions.deviceDbId })
        .from(remoteSessions)
        .where(
          and(
            inArray(remoteSessions.deviceDbId, busyIds),
            inArray(remoteSessions.status, [...ACTIVE_SESSION_STATUSES])
          )
        );
      const stillBusySet = new Set<number>();
      for (const r of activeRows) {
        if (r.deviceDbId !== null) stillBusySet.add(r.deviceDbId);
      }
      const freeIds = busyIds.filter((id) => !stillBusySet.has(id));
      if (freeIds.length > 0) {
        await db
          .update(devices)
          .set({ status: 'online' })
          .where(
            and(
              inArray(devices.id, freeIds),
              eq(devices.status, 'busy')
            )
          );
      }
    }
  } catch (err) {
    console.error('reconcileConnectionStatuses error:', err);
  }
}

function normalizeHardwareUuid(raw?: string): string {
  const cleaned = (raw || '').trim().toLowerCase();
  if (!cleaned || !UUID_PATTERN.test(cleaned)) return '';
  if (PLACEHOLDER_HARDWARE_UUIDS.has(cleaned)) return '';
  return cleaned;
}

function normalizeMacAddresses(raw?: string): string {
  if (!raw) return '';
  const parts = raw
    .split(/[,;\s]+/)
    .map((p) => p.trim().replace(/-/g, ':').toUpperCase())
    .filter((p) => MAC_PATTERN.test(p) && p !== '00:00:00:00:00:00' && p !== 'FF:FF:FF:FF:FF:FF');
  return Array.from(new Set(parts)).join(', ').slice(0, 256);
}

function mergeTagsStrings(primaryTags: string, secondaryTags: string): string {
  const seen = new Set<string>();
  const merged: string[] = [];
  for (const raw of `${primaryTags},${secondaryTags}`.split(',')) {
    const tag = raw.trim();
    if (!tag) continue;
    const key = tag.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(tag);
  }
  return merged.join(', ').slice(0, 500);
}

export async function bulkDeleteDevices(
  ownerUid: string,
  actorEmail: string,
  deviceIds: number[]
) {
  try {
    const uniqueIds = Array.from(
      new Set(deviceIds.filter((id) => Number.isInteger(id) && id > 0))
    );
    if (uniqueIds.length === 0) {
      return { deletedIds: [] as number[], count: 0 };
    }

    const deleted = await db
      .delete(devices)
      .where(and(eq(devices.ownerUid, ownerUid), inArray(devices.id, uniqueIds)))
      .returning({
        id: devices.id,
        hostname: devices.hostname,
        deviceId: devices.deviceId,
      });

    if (deleted.length > 0) {
      const preview = deleted
        .slice(0, 5)
        .map((d) => `${d.hostname} (${d.deviceId})`)
        .join(', ');
      const suffix =
        deleted.length > 5 ? ` и ещё ${deleted.length - 5}` : '';
      await logAudit(
        ownerUid,
        actorEmail,
        'device',
        'delete',
        `Массовое удаление компьютеров (${deleted.length}): ${preview}${suffix}`
      );
    }

    return {
      deletedIds: deleted.map((d) => d.id),
      count: deleted.length,
    };
  } catch (error) {
    wrapDbError('bulkDeleteDevices', error);
  }
}

export async function mergeDevices(
  ownerUid: string,
  actorEmail: string,
  sourceId: number,
  targetId: number
) {
  if (sourceId === targetId) {
    return {
      status: 'bad_request' as const,
      error: 'Нельзя объединить компьютер сам с собой',
    };
  }
  try {
    const txResult = await db.transaction(async (tx) => {
      const rows = await tx
        .select()
        .from(devices)
        .where(
          and(
            eq(devices.ownerUid, ownerUid),
            inArray(devices.id, [sourceId, targetId])
          )
        );
      const source = rows.find((r) => r.id === sourceId);
      const target = rows.find((r) => r.id === targetId);
      if (!source || !target) {
        return {
          status: 'not_found' as const,
          error: 'Один или оба компьютера не найдены',
        };
      }

      // Collect assignable groups from both source and target
      const allGroupRows = await tx
        .select({ id: deviceGroups.id, code: deviceGroups.code })
        .from(deviceGroups)
        .where(eq(deviceGroups.ownerUid, ownerUid));
      const assignableIds = new Set(
        allGroupRows
          .filter((g) => !isAllDevicesGroup(g))
          .map((g) => g.id)
      );

      const memberships = await tx
        .select({
          deviceId: deviceGroupMemberships.deviceId,
          deviceGroupId: deviceGroupMemberships.deviceGroupId,
        })
        .from(deviceGroupMemberships)
        .where(
          and(
            eq(deviceGroupMemberships.ownerUid, ownerUid),
            inArray(deviceGroupMemberships.deviceId, [source.id, target.id])
          )
        );

      const targetGroupSet = new Set<number>();
      if (target.deviceGroupId !== null && assignableIds.has(target.deviceGroupId)) {
        targetGroupSet.add(target.deviceGroupId);
      }
      for (const m of memberships) {
        if (m.deviceId === target.id && assignableIds.has(m.deviceGroupId)) {
          targetGroupSet.add(m.deviceGroupId);
        }
      }

      const sourceGroupSet = new Set<number>();
      if (source.deviceGroupId !== null && assignableIds.has(source.deviceGroupId)) {
        sourceGroupSet.add(source.deviceGroupId);
      }
      for (const m of memberships) {
        if (m.deviceId === source.id && assignableIds.has(m.deviceGroupId)) {
          sourceGroupSet.add(m.deviceGroupId);
        }
      }

      const groupsToAdd = Array.from(sourceGroupSet).filter(
        (gid) => !targetGroupSet.has(gid)
      );
      if (groupsToAdd.length > 0) {
        await tx
          .insert(deviceGroupMemberships)
          .values(
            groupsToAdd.map((gid) => ({
              ownerUid,
              deviceId: target.id,
              deviceGroupId: gid,
            }))
          )
          .onConflictDoNothing();
      }
      const finalGroupIds = Array.from(
        new Set([...Array.from(targetGroupSet), ...groupsToAdd])
      );
      const nextPrimaryGroupId =
        target.deviceGroupId !== null && finalGroupIds.includes(target.deviceGroupId)
          ? target.deviceGroupId
          : source.deviceGroupId !== null && finalGroupIds.includes(source.deviceGroupId)
            ? source.deviceGroupId
            : finalGroupIds[0] ?? null;

      // Transfer favorites from source -> target without duplicating
      const favRows = await tx
        .select({
          username: userDeviceFavorites.username,
          deviceDbId: userDeviceFavorites.deviceDbId,
        })
        .from(userDeviceFavorites)
        .where(
          and(
            eq(userDeviceFavorites.ownerUid, ownerUid),
            inArray(userDeviceFavorites.deviceDbId, [source.id, target.id])
          )
        );
      const existingTargetFavUsers = new Set(
        favRows.filter((f) => f.deviceDbId === target.id).map((f) => f.username)
      );
      const favUsersToCopy = Array.from(
        new Set(
          favRows
            .filter(
              (f) => f.deviceDbId === source.id && !existingTargetFavUsers.has(f.username)
            )
            .map((f) => f.username)
        )
      );
      if (favUsersToCopy.length > 0) {
        await tx
          .insert(userDeviceFavorites)
          .values(
            favUsersToCopy.map((username) => ({
              ownerUid,
              username,
              deviceDbId: target.id,
            }))
          )
          .onConflictDoNothing();
      }

      // Repoint remote session history links to target device record
      const repointedSessions = await tx
        .update(remoteSessions)
        .set({ deviceDbId: target.id })
        .where(
          and(
            eq(remoteSessions.ownerUid, ownerUid),
            eq(remoteSessions.deviceDbId, source.id)
          )
        )
        .returning({ id: remoteSessions.id });

      const latestSessionAt =
        target.lastSessionAt && source.lastSessionAt
          ? target.lastSessionAt >= source.lastSessionAt
            ? target.lastSessionAt
            : source.lastSessionAt
          : target.lastSessionAt ?? source.lastSessionAt ?? null;

      const [updatedTarget] = await tx
        .update(devices)
        .set({
          deviceGroupId: nextPrimaryGroupId,
          userFullName: target.userFullName || source.userFullName,
          inventoryNumber: target.inventoryNumber || source.inventoryNumber,
          assignedUserId: target.assignedUserId ?? source.assignedUserId,
          tags: mergeTagsStrings(target.tags, source.tags),
          requireApproval: target.requireApproval || source.requireApproval,
          unattendedPasswordEnc:
            target.unattendedPasswordEnc ?? source.unattendedPasswordEnc,
          hardwareUuid: target.hardwareUuid || source.hardwareUuid,
          macAddresses: target.macAddresses || source.macAddresses,
          vncPortOverride: target.vncPortOverride ?? source.vncPortOverride,
          lastSessionAt: latestSessionAt,
        })
        .where(and(eq(devices.id, target.id), eq(devices.ownerUid, ownerUid)))
        .returning();

      await tx
        .delete(devices)
        .where(and(eq(devices.id, source.id), eq(devices.ownerUid, ownerUid)));

      return {
        status: 'ok' as const,
        source,
        updatedTarget,
        finalGroupIds,
        transferredGroups: groupsToAdd.length,
        transferredFavorites: favUsersToCopy.length,
        transferredSessions: repointedSessions.length,
      };
    });

    if (txResult.status !== 'ok') {
      return txResult;
    }

    await logAudit(
      ownerUid,
      actorEmail,
      'device',
      'update',
      `Объединение записей ПК: ${txResult.source.hostname} (ID: ${txResult.source.deviceId}) → ${txResult.updatedTarget.hostname} (ID: ${txResult.updatedTarget.deviceId}); перенесено групп: ${txResult.transferredGroups}, избранного: ${txResult.transferredFavorites}, сеансов: ${txResult.transferredSessions}`
    );

    return {
      status: 'ok' as const,
      mergedDevice: sanitizeDevice(txResult.updatedTarget, txResult.finalGroupIds),
      deletedSourceId: txResult.source.id,
      transferredGroups: txResult.transferredGroups,
      transferredFavorites: txResult.transferredFavorites,
      transferredSessions: txResult.transferredSessions,
    };
  } catch (error) {
    wrapDbError('mergeDevices', error);
  }
}

export async function upsertDeviceFromAgent(input: {
  deviceId: string;
  hostname: string;
  os: string;
  ipAddress: string;
  clientVersion: string;
  groupCode?: string;
  tags?: string;
  vncPort?: number | null;
  certFingerprint?: string;
  hardwareUuid?: string;
  macAddresses?: string;
  updateStatus?: string;
  updateError?: string;
  activeSessions?: number | null;
}) {
  try {
    const accounts = await db.select().from(consoleAccounts).limit(1);
    const ownerUid = accounts[0]?.uid ?? 'corp-workspace';

    const settings = await getWorkspaceSettings(ownerUid);

    let agentGroupId: number | null = null;
    let agentGroupCode: string | null = null;
    if (input.groupCode) {
      const grpRows = await db
        .select({ id: deviceGroups.id, code: deviceGroups.code })
        .from(deviceGroups)
        .where(
          and(
            eq(deviceGroups.ownerUid, ownerUid),
            eq(deviceGroups.code, input.groupCode.toUpperCase())
          )
        )
        .limit(1);
      if (grpRows.length > 0 && grpRows[0].code !== ALL_DEVICES_GROUP_CODE) {
        agentGroupId = grpRows[0].id;
        agentGroupCode = grpRows[0].code;
      }
    }

    const existing = await db
      .select()
      .from(devices)
      .where(and(eq(devices.ownerUid, ownerUid), eq(devices.deviceId, input.deviceId)))
      .limit(1);

    const validPort =
      input.vncPort && input.vncPort > 0 && input.vncPort <= 65535
        ? input.vncPort
        : null;
    const cleanFp = (input.certFingerprint || '').trim().slice(0, 128);
    const cleanHardwareUuid = normalizeHardwareUuid(input.hardwareUuid);
    const cleanMacAddresses = normalizeMacAddresses(input.macAddresses);
    const allowedUpdateStatuses = new Set([
      'idle',
      'downloading',
      'installing',
      'ok',
      'error',
      'deferred_busy',
    ]);
    const cleanUpdateStatus =
      input.updateStatus && allowedUpdateStatuses.has(input.updateStatus)
        ? input.updateStatus
        : '';
    const cleanUpdateError = cleanUpdateStatus
      ? (input.updateError || '').trim().slice(0, 400)
      : '';
    const updateStatusPatch = cleanUpdateStatus
      ? {
          lastUpdateStatus: cleanUpdateStatus,
          lastUpdateError: cleanUpdateStatus === 'ok' || cleanUpdateStatus === 'idle' ? '' : cleanUpdateError,
          lastUpdateAt: new Date(),
        }
      : {};

    const checkAutoUpdateEligible = async (groupIds: number[]): Promise<boolean> => {
      if (!settings.autoUpdateAgents) return false;
      const allGrpRows = await db
        .select({ id: deviceGroups.id, code: deviceGroups.code, autoUpdateAgents: deviceGroups.autoUpdateAgents })
        .from(deviceGroups)
        .where(eq(deviceGroups.ownerUid, ownerUid));
      const groupSet = new Set(groupIds);
      return allGrpRows.some(
        (g) => g.autoUpdateAgents && (g.code === ALL_DEVICES_GROUP_CODE || groupSet.has(g.id))
      );
    };

    if (existing.length > 0) {
      // Preserve existing manually assigned groups; add agent's group if specified
      if (agentGroupId !== null) {
        await db
          .insert(deviceGroupMemberships)
          .values({
            ownerUid,
            deviceId: existing[0].id,
            deviceGroupId: agentGroupId,
          })
          .onConflictDoNothing();
      }
      // Определяем реальный статус устройства (не сбрасываем busy в online во время активной сессии)
      const now = new Date();
      const hasAgentActiveCount =
        typeof input.activeSessions === 'number' &&
        Number.isFinite(input.activeSessions) &&
        input.activeSessions >= 0;
      if (hasAgentActiveCount && input.activeSessions === 0) {
        // Агент явно сообщил об отсутствии активных VNC-подключений — закрываем осиротевшие desktop-сессии
        const desktopGraceCutoff = new Date(now.getTime() - 15_000);
        await db
          .update(remoteSessions)
          .set({
            status: 'closed',
            endedAt: now,
            endReason: 'Сеанс завершён (по данным хост-агента активных подключений нет).',
          })
          .where(
            and(
              eq(remoteSessions.deviceDbId, existing[0].id),
              eq(remoteSessions.transport, 'desktop'),
              eq(remoteSessions.status, 'active'),
              lt(remoteSessions.startedAt, desktopGraceCutoff)
            )
          );
      }
      let nextStatus: 'online' | 'busy' = 'online';
      if (hasAgentActiveCount && input.activeSessions! > 0) {
        nextStatus = 'busy';
      } else {
        const activeSessionRows = await db
          .select({ id: remoteSessions.id })
          .from(remoteSessions)
          .where(
            and(
              eq(remoteSessions.deviceDbId, existing[0].id),
              inArray(remoteSessions.status, [...ACTIVE_SESSION_STATUSES])
            )
          )
          .limit(1);
        if (activeSessionRows.length > 0) {
          nextStatus = 'busy';
        }
      }

      const [updated] = await db
        .update(devices)
        .set({
          hostname: input.hostname,
          os: input.os,
          ipAddress: input.ipAddress,
          clientVersion: input.clientVersion,
          status: nextStatus,
          lastSeenAt: now,
          ...(validPort !== null ? { vncPortOverride: validPort } : {}),
          ...(cleanFp ? { agentCertFingerprint: cleanFp } : {}),
          ...(cleanHardwareUuid ? { hardwareUuid: cleanHardwareUuid } : {}),
          ...(cleanMacAddresses ? { macAddresses: cleanMacAddresses } : {}),
          ...updateStatusPatch,
          ...(agentGroupId !== null && existing[0].deviceGroupId === null
            ? { deviceGroupId: agentGroupId }
            : {}),
        })
        .where(eq(devices.id, existing[0].id))
        .returning();
      const orderedIds = await getOrderedDeviceGroupIds(ownerUid, updated);
      const autoUpdateEligible = await checkAutoUpdateEligible(orderedIds);
      return {
        action: 'updated' as const,
        device: sanitizeDevice(updated, orderedIds),
        assignedGroupCode: agentGroupCode,
        autoUpdateEligible,
      };
    }

    // Attempt safe automatic rebind after OS reinstall when hardware UUID matches
    // strictly one offline/stale record (prevents collapsing simultaneously active VM clones)
    if (cleanHardwareUuid) {
      const uuidMatches = await db
        .select()
        .from(devices)
        .where(
          and(
            eq(devices.ownerUid, ownerUid),
            sql`LOWER(${devices.hardwareUuid}) = ${cleanHardwareUuid}`
          )
        );
      if (uuidMatches.length === 1) {
        const candidate = uuidMatches[0];
        const ageMs = Date.now() - candidate.lastSeenAt.getTime();
        if (candidate.status === 'offline' || ageMs > STALE_REBIND_THRESHOLD_MS) {
          const oldDeviceId = candidate.deviceId;
          if (agentGroupId !== null) {
            await db
              .insert(deviceGroupMemberships)
              .values({
                ownerUid,
                deviceId: candidate.id,
                deviceGroupId: agentGroupId,
              })
              .onConflictDoNothing();
          }
          const [rebound] = await db
            .update(devices)
            .set({
              deviceId: input.deviceId,
              hostname: input.hostname,
              os: input.os,
              ipAddress: input.ipAddress,
              clientVersion: input.clientVersion,
              status: 'online',
              lastSeenAt: new Date(),
              hardwareUuid: cleanHardwareUuid,
              ...(cleanMacAddresses ? { macAddresses: cleanMacAddresses } : {}),
              ...(validPort !== null ? { vncPortOverride: validPort } : {}),
              ...(cleanFp ? { agentCertFingerprint: cleanFp } : {}),
              ...updateStatusPatch,
              ...(agentGroupId !== null && candidate.deviceGroupId === null
                ? { deviceGroupId: agentGroupId }
                : {}),
            })
            .where(and(eq(devices.id, candidate.id), eq(devices.ownerUid, ownerUid)))
            .returning();
          const orderedIds = await getOrderedDeviceGroupIds(ownerUid, rebound);
          const autoUpdateEligible = await checkAutoUpdateEligible(orderedIds);
          await logAudit(
            ownerUid,
            'deskport-vnc-agent',
            'device',
            'update',
            `Автоматическая перепривязка после переустановки ОС: ${rebound.hostname} (ID: ${oldDeviceId} → ${rebound.deviceId}, UUID: ${cleanHardwareUuid})`
          );
          return {
            action: 'rebound' as const,
            device: sanitizeDevice(rebound, orderedIds),
            assignedGroupCode: agentGroupCode,
            autoUpdateEligible,
          };
        }
      }
    }

    // Resolve group for newly registered device using workspace default settings
    let newDeviceGroupId: number | null = agentGroupId;
    let assignedGroupCode: string | null = agentGroupCode;
    let assignedByDefault = false;

    const shouldUseDefault =
      settings.defaultDeviceGroupId !== null &&
      (settings.ignoreAgentGroupCode || agentGroupId === null);

    if (shouldUseDefault && settings.defaultDeviceGroupId !== null) {
      const defaultGrpRows = await db
        .select({ id: deviceGroups.id, code: deviceGroups.code })
        .from(deviceGroups)
        .where(
          and(
            eq(deviceGroups.ownerUid, ownerUid),
            eq(deviceGroups.id, settings.defaultDeviceGroupId)
          )
        )
        .limit(1);
      if (defaultGrpRows.length > 0 && defaultGrpRows[0].code !== ALL_DEVICES_GROUP_CODE) {
        newDeviceGroupId = defaultGrpRows[0].id;
        assignedGroupCode = defaultGrpRows[0].code;
        assignedByDefault = true;
      }
    }

    const [created] = await db
      .insert(devices)
      .values({
        ownerUid,
        deviceId: input.deviceId,
        hostname: input.hostname,
        os: input.os,
        ipAddress: input.ipAddress,
        status: 'online',
        deviceGroupId: newDeviceGroupId,
        assignedUserId: null,
        clientVersion: input.clientVersion,
        tags: input.tags || 'vnc-agent',
        vncPortOverride: validPort,
        agentCertFingerprint: cleanFp,
        hardwareUuid: cleanHardwareUuid,
        macAddresses: cleanMacAddresses,
        ...updateStatusPatch,
      })
      .returning();

    if (newDeviceGroupId !== null) {
      await db
        .insert(deviceGroupMemberships)
        .values({
          ownerUid,
          deviceId: created.id,
          deviceGroupId: newDeviceGroupId,
        })
        .onConflictDoNothing();
    }

    const groupAuditSuffix = assignedGroupCode
      ? `, группа: ${assignedGroupCode}${assignedByDefault ? ' (по умолчанию)' : ''}`
      : ', без группы';

    await logAudit(
      ownerUid,
      'deskport-vnc-agent',
      'device',
      'create',
      `VNC-агент зарегистрировал хост ${created.hostname} (${created.os}, IP: ${created.ipAddress}, ID: ${created.deviceId}${groupAuditSuffix})`
    );
    const createdGroupIds = newDeviceGroupId !== null ? [newDeviceGroupId] : [];
    const autoUpdateEligible = await checkAutoUpdateEligible(createdGroupIds);
    return {
      action: 'created' as const,
      device: sanitizeDevice(created, createdGroupIds),
      assignedGroupCode,
      autoUpdateEligible,
    };
  } catch (error) {
    wrapDbError('upsertDeviceFromAgent', error);
  }
}

export async function bulkMoveDevicesToGroup(
  ownerUid: string,
  actorEmail: string,
  deviceIds: number[],
  deviceGroupId: number | null
) {
  try {
    if (deviceIds.length === 0) return [];
    const targetIds =
      deviceGroupId !== null
        ? await resolveOwnedAssignableGroupIds(ownerUid, [deviceGroupId])
        : [];
    const normalizedPrimary = targetIds[0] ?? null;

    const updated = await db
      .update(devices)
      .set({ deviceGroupId: normalizedPrimary })
      .where(
        and(eq(devices.ownerUid, ownerUid), inArray(devices.id, deviceIds))
      )
      .returning();

    if (updated.length > 0) {
      const ownedDeviceIds = updated.map((d) => d.id);
      await db
        .delete(deviceGroupMemberships)
        .where(
          and(
            eq(deviceGroupMemberships.ownerUid, ownerUid),
            inArray(deviceGroupMemberships.deviceId, ownedDeviceIds)
          )
        );
      if (normalizedPrimary !== null) {
        await db
          .insert(deviceGroupMemberships)
          .values(
            ownedDeviceIds.map((devId) => ({
              ownerUid,
              deviceId: devId,
              deviceGroupId: normalizedPrimary,
            }))
          )
          .onConflictDoNothing();
      }
    }

    await logAudit(
      ownerUid,
      actorEmail,
      'device',
      'move',
      normalizedPrimary !== null
        ? `Перенесено компьютеров в группу (замена групп): ${updated.length}`
        : `Убраны из всех групп компьютеров: ${updated.length}`
    );
    return updated.map((row) =>
      sanitizeDevice(row, normalizedPrimary !== null ? [normalizedPrimary] : [])
    );
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('Указан')) throw error;
    wrapDbError('bulkMoveDevicesToGroup', error);
  }
}

export async function addDevicesToGroup(
  ownerUid: string,
  actorEmail: string,
  deviceIds: number[],
  deviceGroupId: number
) {
  try {
    if (deviceIds.length === 0) return [];
    const validTarget = await resolveOwnedAssignableGroupIds(ownerUid, [deviceGroupId]);
    if (validTarget.length === 0) {
      throw new Error('Указанная группа компьютеров не может быть назначена.');
    }
    const targetGroupId = validTarget[0];

    const ownedDevices = await db
      .select()
      .from(devices)
      .where(and(eq(devices.ownerUid, ownerUid), inArray(devices.id, deviceIds)));
    if (ownedDevices.length === 0) return [];

    const ownedDeviceIds = ownedDevices.map((d) => d.id);
    await db
      .insert(deviceGroupMemberships)
      .values(
        ownedDeviceIds.map((devId) => ({
          ownerUid,
          deviceId: devId,
          deviceGroupId: targetGroupId,
        }))
      )
      .onConflictDoNothing();

    // Set primary group for devices that didn't have one
    const unassignedIds = ownedDevices
      .filter((d) => d.deviceGroupId === null)
      .map((d) => d.id);
    if (unassignedIds.length > 0) {
      await db
        .update(devices)
        .set({ deviceGroupId: targetGroupId })
        .where(
          and(eq(devices.ownerUid, ownerUid), inArray(devices.id, unassignedIds))
        );
    }

    const membershipMap = await getDeviceGroupMembershipsMap(ownerUid);
    const [grp] = await db
      .select({ name: deviceGroups.name })
      .from(deviceGroups)
      .where(and(eq(deviceGroups.ownerUid, ownerUid), eq(deviceGroups.id, targetGroupId)))
      .limit(1);

    await logAudit(
      ownerUid,
      actorEmail,
      'device',
      'move',
      `Добавлено компьютеров (${ownedDevices.length}) в группу «${grp?.name ?? `#${targetGroupId}`}»`
    );

    return ownedDevices.map((d) => {
      const ids = membershipMap.get(d.id) ?? [targetGroupId];
      return sanitizeDevice(
        d.deviceGroupId === null ? { ...d, deviceGroupId: targetGroupId } : d,
        ids
      );
    });
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('Указан')) throw error;
    wrapDbError('addDevicesToGroup', error);
  }
}

export async function removeDevicesFromGroup(
  ownerUid: string,
  actorEmail: string,
  deviceIds: number[],
  deviceGroupId: number
) {
  try {
    if (deviceIds.length === 0) return [];
    const ownedDevices = await db
      .select()
      .from(devices)
      .where(and(eq(devices.ownerUid, ownerUid), inArray(devices.id, deviceIds)));
    if (ownedDevices.length === 0) return [];

    const ownedDeviceIds = ownedDevices.map((d) => d.id);
    await db
      .delete(deviceGroupMemberships)
      .where(
        and(
          eq(deviceGroupMemberships.ownerUid, ownerUid),
          eq(deviceGroupMemberships.deviceGroupId, deviceGroupId),
          inArray(deviceGroupMemberships.deviceId, ownedDeviceIds)
        )
      );

    const membershipMap = await getDeviceGroupMembershipsMap(ownerUid);
    const updatedRows: Array<ReturnType<typeof sanitizeDevice>> = [];

    for (const d of ownedDevices) {
      const remainingIds = membershipMap.get(d.id) ?? [];
      if (d.deviceGroupId === deviceGroupId) {
        const nextPrimary = remainingIds[0] ?? null;
        await db
          .update(devices)
          .set({ deviceGroupId: nextPrimary })
          .where(and(eq(devices.ownerUid, ownerUid), eq(devices.id, d.id)));
        updatedRows.push(sanitizeDevice({ ...d, deviceGroupId: nextPrimary }, remainingIds));
      } else {
        updatedRows.push(sanitizeDevice(d, remainingIds));
      }
    }

    const [grp] = await db
      .select({ name: deviceGroups.name })
      .from(deviceGroups)
      .where(and(eq(deviceGroups.ownerUid, ownerUid), eq(deviceGroups.id, deviceGroupId)))
      .limit(1);

    await logAudit(
      ownerUid,
      actorEmail,
      'device',
      'move',
      `Исключено компьютеров (${ownedDevices.length}) из группы «${grp?.name ?? `#${deviceGroupId}`}»`
    );

    return updatedRows;
  } catch (error) {
    wrapDbError('removeDevicesFromGroup', error);
  }
}

// --- Access Policies CRUD ---

export async function upsertAccessPolicy(
  ownerUid: string,
  actorEmail: string,
  input: {
    accessGroupId: number;
    deviceGroupId: number;
    permissionLevel: string;
    canControl: boolean;
    canFileTransfer: boolean;
    canClipboard: boolean;
    canAudio: boolean;
    canRestart: boolean;
    requireApproval: boolean;
  }
) {
  try {
    await assertAccessGroupOwnership(ownerUid, input.accessGroupId);
    await assertDeviceGroupOwnership(ownerUid, input.deviceGroupId);

    const [policy] = await db
      .insert(accessPolicies)
      .values({
        ownerUid,
        accessGroupId: input.accessGroupId,
        deviceGroupId: input.deviceGroupId,
        permissionLevel: input.permissionLevel,
        canControl: input.canControl,
        canFileTransfer: input.canFileTransfer,
        canClipboard: input.canClipboard,
        canAudio: input.canAudio,
        canRestart: input.canRestart,
        requireApproval: input.requireApproval,
      })
      .onConflictDoUpdate({
        target: [
          accessPolicies.ownerUid,
          accessPolicies.accessGroupId,
          accessPolicies.deviceGroupId,
        ],
        set: {
          permissionLevel: input.permissionLevel,
          canControl: input.canControl,
          canFileTransfer: input.canFileTransfer,
          canClipboard: input.canClipboard,
          canAudio: input.canAudio,
          canRestart: input.canRestart,
          requireApproval: input.requireApproval,
        },
      })
      .returning();

    await logAudit(
      ownerUid,
      actorEmail,
      'policy',
      'update',
      `Сохранено правило доступа (уровень: ${policy.permissionLevel}) для группы #${policy.accessGroupId} → компьютеры #${policy.deviceGroupId}`
    );
    return policy;
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('Указан')) throw error;
    wrapDbError('upsertAccessPolicy', error);
  }
}

export async function deleteAccessPolicy(
  ownerUid: string,
  actorEmail: string,
  id: number
) {
  try {
    const [deleted] = await db
      .delete(accessPolicies)
      .where(
        and(eq(accessPolicies.id, id), eq(accessPolicies.ownerUid, ownerUid))
      )
      .returning();

    if (!deleted) return null;

    await logAudit(
      ownerUid,
      actorEmail,
      'policy',
      'delete',
      `Отозвано правило доступа #${deleted.id} (группа #${deleted.accessGroupId} → компьютеры #${deleted.deviceGroupId})`
    );
    return deleted;
  } catch (error) {
    wrapDbError('deleteAccessPolicy', error);
  }
}

// --- Authoritative Server-Side Access & Strategy Evaluation (Plan v3.0) ---

function normalizePeerDigits(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9_-]/g, '').toLowerCase();
}

export async function evaluateUserDeviceAccessFromDb(
  ownerUid: string,
  params: {
    userId?: number | null;
    username?: string;
    deviceId?: number | null;
    peerId?: string;
    recordAudit?: boolean;
    actorLabel?: string;
  }
) {
  try {
    await ensureAllDevicesGroup(ownerUid);

    const [groupRows, deviceGroupRows, userRows, deviceRows, policyRows, membershipMap] =
      await Promise.all([
        db
          .select()
          .from(accessGroups)
          .where(eq(accessGroups.ownerUid, ownerUid)),
        db
          .select()
          .from(deviceGroups)
          .where(eq(deviceGroups.ownerUid, ownerUid)),
        db
          .select()
          .from(managedUsers)
          .where(eq(managedUsers.ownerUid, ownerUid)),
        db
          .select()
          .from(devices)
          .where(eq(devices.ownerUid, ownerUid)),
        db
          .select()
          .from(accessPolicies)
          .where(eq(accessPolicies.ownerUid, ownerUid)),
        getDeviceGroupMembershipsMap(ownerUid),
      ]);

    let user =
      params.userId != null
        ? userRows.find((u) => u.id === params.userId) ?? null
        : null;

    if (!user && params.username) {
      const normalized = params.username.trim().toLowerCase();
      user =
        userRows.find(
          (u) =>
            u.username.toLowerCase() === normalized ||
            u.email.toLowerCase() === normalized
        ) ?? null;
    }

    let device =
      params.deviceId != null
        ? deviceRows.find((d) => d.id === params.deviceId) ?? null
        : null;

    if (!device && params.peerId) {
      const compactTarget = normalizePeerDigits(params.peerId);
      device =
        deviceRows.find(
          (d) => normalizePeerDigits(d.deviceId) === compactTarget
        ) ?? null;
    }

    const actor = params.actorLabel || params.username || 'enforcement';

    if (!user) {
      const reason = params.username
        ? `Пользователь «${params.username}» не найден в каталоге Дескпорт.`
        : 'Указанный пользователь не найден в каталоге Дескпорт.';
      if (params.recordAudit) {
        await logAudit(
          ownerUid,
          actor,
          'session',
          'deny',
          `Отказ enforcement: ${reason}${params.peerId ? ` (цель: ${params.peerId})` : ''}`
        );
      }
      return {
        allowed: false,
        reason,
        user: null,
        device: device
          ? sanitizeDevice(device, membershipMap.get(device.id))
          : null,
        accessGroup: null,
        deviceGroup: null,
        deviceGroups: [],
        policy: null,
        strategyOptions: null,
      };
    }

    if (!device) {
      const reason = params.peerId
        ? `Целевой компьютер (ID: ${params.peerId}) не зарегистрирован в каталоге Дескпорт.`
        : 'Целевой компьютер не найден в каталоге Дескпорт.';
      if (params.recordAudit) {
        await logAudit(
          ownerUid,
          actor,
          'session',
          'deny',
          `Отказ enforcement для ${user.username}: ${reason}`
        );
      }
      return {
        allowed: false,
        reason,
        user: sanitizeUser(user),
        device: null,
        accessGroup: null,
        deviceGroup: null,
        deviceGroups: [],
        policy: null,
        strategyOptions: null,
      };
    }

    const result = evaluateEffectiveAccess({
      user: sanitizeUser(user),
      device: sanitizeDevice(device, membershipMap.get(device.id)),
      accessGroups: groupRows,
      deviceGroups: deviceGroupRows.map(sanitizeDeviceGroup),
      policies: policyRows,
    });

    if (params.recordAudit) {
      await logAudit(
        ownerUid,
        actor,
        'session',
        result.allowed ? 'create' : 'deny',
        result.allowed
          ? `Enforcement разрешил сессию ${user.username} → ${device.hostname} (${device.deviceId}), режим: ${result.strategyOptions?.['access-mode'] ?? 'custom'}`
          : `Enforcement заблокировал сессию ${user.username} → ${device.hostname} (${device.deviceId}): ${result.reason}`
      );
    }

    return result;
  } catch (error) {
    wrapDbError('evaluateUserDeviceAccessFromDb', error);
  }
}

// --- PoC v3.0 Readiness Gates (Phase 1 -> Phase 2) ---

export async function updatePocGate(
  ownerUid: string,
  actorEmail: string,
  code: string,
  input: { status: string; notes: string }
) {
  try {
    await ensurePocGatesSeeded(ownerUid);
    const [updated] = await db
      .update(pocGates)
      .set({
        status: input.status,
        notes: input.notes,
        updatedBy: actorEmail,
        updatedAt: new Date(),
      })
      .where(and(eq(pocGates.ownerUid, ownerUid), eq(pocGates.code, code)))
      .returning();

    if (!updated) return null;

    await logAudit(
      ownerUid,
      actorEmail,
      'policy',
      'update',
      `Обновлён статус PoC-ворот ${updated.code} («${updated.title}»): ${updated.status}`
    );
    return updated;
  } catch (error) {
    wrapDbError('updatePocGate', error);
  }
}

export async function runServerPocDiagnostics(
  ownerUid: string,
  actorEmail: string
) {
  try {
    await ensurePocGatesSeeded(ownerUid);
    let appendOnlyActive = await isAuditAppendOnlyActive();
    if (!appendOnlyActive) {
      await ensureAuditAppendOnlyTrigger();
      appendOnlyActive = await isAuditAppendOnlyActive();
    }

    const [policyRows, deviceRows] = await Promise.all([
      db
        .select({ id: accessPolicies.id })
        .from(accessPolicies)
        .where(eq(accessPolicies.ownerUid, ownerUid)),
      db
        .select({
          id: devices.id,
          os: devices.os,
          agentCertFingerprint: devices.agentCertFingerprint,
        })
        .from(devices)
        .where(eq(devices.ownerUid, ownerUid)),
    ]);

    const ticketSecretConfigured = Boolean(
      (process.env.DESKPORT_TICKET_SECRET || '').trim() ||
        (process.env.DESKPORT_VAULT_KEY || '').trim()
    );
    const wsProxyEnabled =
      (process.env.VNC_WS_PROXY_ENABLED ?? 'true').trim().toLowerCase() !== 'false';
    const hasTlsPinnedHost = deviceRows.some(
      (d) => (d.agentCertFingerprint || '').trim().length > 0
    );
    const hasLinuxHost = deviceRows.some((d) =>
      /linux|ubuntu|debian|suse|astra|redos/i.test(d.os)
    );

    const autoMap: Record<string, boolean> = {
      'POC-1': deviceRows.length > 0,
      'POC-2': true,
      'POC-3': ticketSecretConfigured,
      'POC-4': policyRows.length > 0,
      'POC-5': appendOnlyActive,
      'POC-6': wsProxyEnabled,
      'POC-7': hasLinuxHost,
    };

    for (const [code, verified] of Object.entries(autoMap)) {
      await db
        .update(pocGates)
        .set({
          autoVerified: verified,
          updatedAt: new Date(),
        })
        .where(and(eq(pocGates.ownerUid, ownerUid), eq(pocGates.code, code)));
    }

    const updatedGates = await db
      .select()
      .from(pocGates)
      .where(eq(pocGates.ownerUid, ownerUid))
      .orderBy(asc(pocGates.code));

    await logAudit(
      ownerUid,
      actorEmail,
      'policy',
      'update',
      `Автопроверка VNC-контура: аудит=${appendOnlyActive ? 'активен' : 'нет'}, ключ тикетов=${ticketSecretConfigured ? 'задан' : 'встроенный'}, политик=${policyRows.length}, WS-прокси=${wsProxyEnabled ? 'вкл' : 'выкл'}, TLS-pinned хостов=${hasTlsPinnedHost ? 'да' : 'нет'}`
    );

    return {
      checks: {
        appendOnlyActive,
        ticketSecretConfigured,
        wsProxyEnabled,
        policyCount: policyRows.length,
        deviceCount: deviceRows.length,
        hasTlsPinnedHost,
        hasLinuxHost,
      },
      pocGates: updatedGates,
    };
  } catch (error) {
    wrapDbError('runServerPocDiagnostics', error);
  }
}

const ALLOWED_AUDIT_ENTITIES = new Set([
  'user',
  'access_group',
  'device_group',
  'device',
  'policy',
  'session',
  'settings',
]);

export async function getAuditEventsPage(
  ownerUid: string,
  params: {
    limit?: number;
    offset?: number;
    entityType?: string;
    onlyDenies?: boolean;
    q?: string;
  }
) {
  try {
    const limit = Math.max(1, Math.min(200, Math.floor(params.limit ?? 50)));
    const offset = Math.max(0, Math.floor(params.offset ?? 0));
    const conditions = [eq(auditEvents.ownerUid, ownerUid)];

    const entityType = (params.entityType ?? '').trim();
    if (entityType && entityType !== 'all' && ALLOWED_AUDIT_ENTITIES.has(entityType)) {
      conditions.push(eq(auditEvents.entityType, entityType));
    }
    if (params.onlyDenies) {
      conditions.push(eq(auditEvents.action, 'deny'));
    }
    const q = (params.q ?? '').trim().slice(0, 120);
    if (q) {
      const pattern = `%${q.replace(/[%_\\]/g, '\\$&')}%`;
      conditions.push(
        sql`(${auditEvents.summary} ILIKE ${pattern} ESCAPE '\\' OR ${auditEvents.actorEmail} ILIKE ${pattern} ESCAPE '\\')`
      );
    }

    const whereClause = and(...conditions);

    const [items, countRows] = await Promise.all([
      db
        .select()
        .from(auditEvents)
        .where(whereClause)
        .orderBy(desc(auditEvents.createdAt), desc(auditEvents.id))
        .limit(limit)
        .offset(offset),
      db
        .select({ count: sql<number>`count(*)::int` })
        .from(auditEvents)
        .where(whereClause),
    ]);

    const total = Number(countRows[0]?.count ?? 0);
    return {
      items,
      total,
      offset,
      limit,
      hasMore: offset + items.length < total,
    };
  } catch (error) {
    wrapDbError('getAuditEventsPage', error);
  }
}

export async function getAuditEventsForExport(
  ownerUid: string,
  params: {
    entityType?: string;
    onlyDenies?: boolean;
    q?: string;
  }
) {
  try {
    const conditions = [eq(auditEvents.ownerUid, ownerUid)];
    const entityType = (params.entityType ?? '').trim();
    if (entityType && entityType !== 'all' && ALLOWED_AUDIT_ENTITIES.has(entityType)) {
      conditions.push(eq(auditEvents.entityType, entityType));
    }
    if (params.onlyDenies) {
      conditions.push(eq(auditEvents.action, 'deny'));
    }
    const q = (params.q ?? '').trim().slice(0, 120);
    if (q) {
      const pattern = `%${q.replace(/[%_\\]/g, '\\$&')}%`;
      conditions.push(
        sql`(${auditEvents.summary} ILIKE ${pattern} ESCAPE '\\' OR ${auditEvents.actorEmail} ILIKE ${pattern} ESCAPE '\\')`
      );
    }

    return await db
      .select()
      .from(auditEvents)
      .where(and(...conditions))
      .orderBy(desc(auditEvents.createdAt), desc(auditEvents.id))
      .limit(5000);
  } catch (error) {
    wrapDbError('getAuditEventsForExport', error);
  }
}

