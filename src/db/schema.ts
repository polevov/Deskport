import { relations } from 'drizzle-orm';
import {
  boolean,
  integer,
  jsonb,
  pgTable,
  serial,
  text,
  timestamp,
  uniqueIndex,
} from 'drizzle-orm/pg-core';

export interface PermissionSet {
  remoteControl: boolean;
  fileTransfer: boolean;
  clipboard: boolean;
  audio: boolean;
  restartDevice: boolean;
  recordSession: boolean;
  tunnelTcp: boolean;
}

export const DEFAULT_PERMISSIONS: PermissionSet = {
  remoteControl: true,
  fileTransfer: true,
  clipboard: true,
  audio: false,
  restartDevice: false,
  recordSession: true,
  tunnelTcp: false,
};

// Console administrators (local username + scrypt password hash for closed-contour auth)
export const consoleAccounts = pgTable('console_accounts', {
  id: serial('id').primaryKey(),
  uid: text('uid').notNull().unique(),
  username: text('username'),
  passwordHash: text('password_hash'),
  email: text('email').notNull(),
  displayName: text('display_name').notNull().default(''),
  role: text('role').notNull().default('admin'),
  seeded: boolean('seeded').notNull().default(false),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

// Server-side opaque session tokens (stored as SHA-256 hash)
export const consoleSessions = pgTable('console_sessions', {
  id: serial('id').primaryKey(),
  tokenHash: text('token_hash').notNull().unique(),
  ownerUid: text('owner_uid').notNull(),
  username: text('username').notNull(),
  displayName: text('display_name').notNull().default(''),
  email: text('email').notNull(),
  role: text('role').notNull().default('admin'),
  accountType: text('account_type').notNull().default('console_admin'), // 'console_admin' | 'managed_user' | 'env_admin'
  accountId: integer('account_id'),
  expiresAt: timestamp('expires_at').notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

// Access Groups (Группы доступа пользователей)
export const accessGroups = pgTable('access_groups', {
  id: serial('id').primaryKey(),
  ownerUid: text('owner_uid').notNull(),
  name: text('name').notNull(),
  code: text('code').notNull(),
  description: text('description').notNull().default(''),
  accessType: text('access_type').notNull().default('restricted'), // 'full' | 'restricted' | 'readonly'
  allowCrossGroup: boolean('allow_cross_group').notNull().default(false),
  defaultPermissions: jsonb('default_permissions')
    .$type<PermissionSet>()
    .notNull()
    .default(DEFAULT_PERMISSIONS),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
});

// Computer / Device Groups (Группы компьютеров)
export const deviceGroups = pgTable('device_groups', {
  id: serial('id').primaryKey(),
  ownerUid: text('owner_uid').notNull(),
  name: text('name').notNull(),
  code: text('code').notNull(),
  description: text('description').notNull().default(''),
  networkZone: text('network_zone').notNull().default('corp-lan'),
  relayServer: text('relay_server').notNull().default('direct-lan:5950'),
  vncPort: integer('vnc_port').notNull().default(5950),
  silentMode: boolean('silent_mode').notNull().default(true),
  require2fa: boolean('require_2fa').notNull().default(false),
  autoUpdateAgents: boolean('auto_update_agents').notNull().default(false),
  unattendedPasswordEnc: text('unattended_password_enc'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
});

// Managed Users (Пользователи)
export const managedUsers = pgTable('rustdesk_users', {
  id: serial('id').primaryKey(),
  ownerUid: text('owner_uid').notNull(),
  username: text('username').notNull(),
  fullName: text('full_name').notNull(),
  email: text('email').notNull(),
  passwordHash: text('password_hash'),
  role: text('role').notNull().default('user'), // 'admin' | 'manager' | 'user'
  status: text('status').notNull().default('active'), // 'active' | 'disabled' | 'invited'
  accessGroupId: integer('access_group_id').references(() => accessGroups.id, {
    onDelete: 'set null',
  }),
  mfaEnabled: boolean('mfa_enabled').notNull().default(false),
  note: text('note').notNull().default(''),
  lastActiveAt: timestamp('last_active_at').defaultNow(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

// Managed Computers / Peers (Компьютеры / Хосты)
export const devices = pgTable('devices', {
  id: serial('id').primaryKey(),
  ownerUid: text('owner_uid').notNull(),
  deviceId: text('rustdesk_id').notNull(),
  hostname: text('hostname').notNull(),
  os: text('os').notNull().default('Windows 11 Pro'),
  ipAddress: text('ip_address').notNull().default('10.10.0.10'),
  status: text('status').notNull().default('online'), // 'online' | 'offline' | 'busy'
  deviceGroupId: integer('device_group_id').references(() => deviceGroups.id, {
    onDelete: 'set null',
  }),
  assignedUserId: integer('assigned_user_id').references(() => managedUsers.id, {
    onDelete: 'set null',
  }),
  userFullName: text('user_full_name').notNull().default(''),
  inventoryNumber: text('inventory_number').notNull().default(''),
  clientVersion: text('client_version').notNull().default('2.0.0.2'),
  tags: text('tags').notNull().default(''),
  vncPortOverride: integer('vnc_port_override'),
  agentCertFingerprint: text('agent_cert_fingerprint').notNull().default(''),
  hardwareUuid: text('hardware_uuid').notNull().default(''),
  macAddresses: text('mac_addresses').notNull().default(''),
  requireApproval: boolean('require_approval').notNull().default(false),
  unattendedPasswordEnc: text('unattended_password_enc'),
  lastUpdateStatus: text('last_update_status').notNull().default(''),
  lastUpdateError: text('last_update_error').notNull().default(''),
  lastUpdateAt: timestamp('last_update_at'),
  lastSessionAt: timestamp('last_session_at'),
  lastSeenAt: timestamp('last_seen_at').defaultNow().notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

// Access Policies linking Access Groups -> Computer Groups (Матрица правил доступа)
export const accessPolicies = pgTable(
  'access_policies',
  {
    id: serial('id').primaryKey(),
    ownerUid: text('owner_uid').notNull(),
    accessGroupId: integer('access_group_id')
      .references(() => accessGroups.id, { onDelete: 'cascade' })
      .notNull(),
    deviceGroupId: integer('device_group_id')
      .references(() => deviceGroups.id, { onDelete: 'cascade' })
      .notNull(),
    permissionLevel: text('permission_level').notNull().default('rw'), // 'full' | 'rw' | 'ro'
    canControl: boolean('can_control').notNull().default(true),
    canFileTransfer: boolean('can_file_transfer').notNull().default(true),
    canClipboard: boolean('can_clipboard').notNull().default(true),
    canAudio: boolean('can_audio').notNull().default(false),
    canRestart: boolean('can_restart').notNull().default(false),
    requireApproval: boolean('require_approval').notNull().default(false),
    createdAt: timestamp('created_at').defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex('access_policies_owner_group_device_idx').on(
      table.ownerUid,
      table.accessGroupId,
      table.deviceGroupId
    ),
  ]
);

// Persisted Audit Trail (Журнал аудита — append-only, защищён триггером PostgreSQL)
export const auditEvents = pgTable('audit_events', {
  id: serial('id').primaryKey(),
  ownerUid: text('owner_uid').notNull(),
  actorEmail: text('actor_email').notNull(),
  entityType: text('entity_type').notNull(), // 'user' | 'access_group' | 'device_group' | 'device' | 'policy' | 'session'
  action: text('action').notNull(), // 'create' | 'update' | 'delete' | 'move' | 'toggle' | 'deny'
  summary: text('summary').notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

// Remote VNC/RFB sessions and single-use ticket registry
export const remoteSessions = pgTable('remote_sessions', {
  id: serial('id').primaryKey(),
  sessionId: text('session_id').notNull().unique(),
  ownerUid: text('owner_uid').notNull(),
  operatorUsername: text('operator_username').notNull(),
  operatorDisplayName: text('operator_display_name').notNull().default(''),
  operatorUserId: integer('operator_user_id'),
  deviceDbId: integer('device_db_id')
    .references(() => devices.id, { onDelete: 'set null' }),
  deviceCode: text('device_code').notNull(),
  hostname: text('hostname').notNull(),
  ipAddress: text('ip_address').notNull(),
  vncPort: integer('vnc_port').notNull().default(5950),
  transport: text('transport').notNull().default('web'), // 'web' | 'desktop'
  status: text('status').notNull().default('ticket_issued'), // 'ticket_issued' | 'awaiting_approval' | 'active' | 'denied' | 'closed' | 'expired'
  ticketHash: text('ticket_hash').notNull().unique(),
  canControl: boolean('can_control').notNull().default(true),
  canClipboard: boolean('can_clipboard').notNull().default(true),
  canFileTransfer: boolean('can_file_transfer').notNull().default(false),
  canAudio: boolean('can_audio').notNull().default(false),
  canRestart: boolean('can_restart').notNull().default(false),
  requireApproval: boolean('require_approval').notNull().default(false),
  endReason: text('end_reason').notNull().default(''),
  bytesTransferred: integer('bytes_transferred').notNull().default(0),
  expiresAt: timestamp('expires_at').notNull(),
  startedAt: timestamp('started_at'),
  endedAt: timestamp('ended_at'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

// Readiness Checks (Ворота готовности VNC-контура)
export const pocGates = pgTable(
  'poc_gates',
  {
    id: serial('id').primaryKey(),
    ownerUid: text('owner_uid').notNull(),
    code: text('code').notNull(), // 'POC-1' .. 'POC-7'
    title: text('title').notNull(),
    category: text('category').notNull(),
    status: text('status').notNull().default('pending'), // 'pending' | 'passed' | 'failed' | 'blocked'
    autoVerified: boolean('auto_verified').notNull().default(false),
    notes: text('notes').notNull().default(''),
    updatedBy: text('updated_by').notNull().default(''),
    updatedAt: timestamp('updated_at').defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex('poc_gates_owner_code_idx').on(table.ownerUid, table.code),
  ]
);

// Workspace Settings (Настройки консоли, в т.ч. группа по умолчанию для авторегистрации новых ПК)
export const workspaceSettings = pgTable('workspace_settings', {
  id: serial('id').primaryKey(),
  ownerUid: text('owner_uid').notNull().unique(),
  defaultDeviceGroupId: integer('default_device_group_id').references(
    () => deviceGroups.id,
    { onDelete: 'set null' }
  ),
  ignoreAgentGroupCode: boolean('ignore_agent_group_code').notNull().default(false),
  autoUpdateAgents: boolean('auto_update_agents').notNull().default(false),
  updatedBy: text('updated_by').notNull().default(''),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
});

// Per-user favorite devices (shared across Web Console and Desktop Viewer)
export const userDeviceFavorites = pgTable(
  'user_device_favorites',
  {
    id: serial('id').primaryKey(),
    ownerUid: text('owner_uid').notNull(),
    username: text('username').notNull(), // stored lowercased
    deviceDbId: integer('device_db_id')
      .notNull()
      .references(() => devices.id, { onDelete: 'cascade' }),
    createdAt: timestamp('created_at').defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex('user_device_favorites_owner_user_dev_idx').on(
      table.ownerUid,
      table.username,
      table.deviceDbId
    ),
  ]
);

// Many-to-many join table linking devices to multiple device groups
export const deviceGroupMemberships = pgTable(
  'device_group_memberships',
  {
    id: serial('id').primaryKey(),
    ownerUid: text('owner_uid').notNull(),
    deviceId: integer('device_id')
      .notNull()
      .references(() => devices.id, { onDelete: 'cascade' }),
    deviceGroupId: integer('device_group_id')
      .notNull()
      .references(() => deviceGroups.id, { onDelete: 'cascade' }),
    createdAt: timestamp('created_at').defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex('device_group_memberships_owner_dev_grp_idx').on(
      table.ownerUid,
      table.deviceId,
      table.deviceGroupId
    ),
  ]
);

// Relations
export const accessGroupsRelations = relations(accessGroups, ({ many }) => ({
  users: many(managedUsers),
  policies: many(accessPolicies),
}));

export const deviceGroupsRelations = relations(deviceGroups, ({ many }) => ({
  devices: many(devices),
  memberships: many(deviceGroupMemberships),
  policies: many(accessPolicies),
}));

export const managedUsersRelations = relations(managedUsers, ({ one, many }) => ({
  accessGroup: one(accessGroups, {
    fields: [managedUsers.accessGroupId],
    references: [accessGroups.id],
  }),
  assignedDevices: many(devices),
}));

export const devicesRelations = relations(devices, ({ one, many }) => ({
  deviceGroup: one(deviceGroups, {
    fields: [devices.deviceGroupId],
    references: [deviceGroups.id],
  }),
  memberships: many(deviceGroupMemberships),
  assignedUser: one(managedUsers, {
    fields: [devices.assignedUserId],
    references: [managedUsers.id],
  }),
}));

export const deviceGroupMembershipsRelations = relations(
  deviceGroupMemberships,
  ({ one }) => ({
    device: one(devices, {
      fields: [deviceGroupMemberships.deviceId],
      references: [devices.id],
    }),
    deviceGroup: one(deviceGroups, {
      fields: [deviceGroupMemberships.deviceGroupId],
      references: [deviceGroups.id],
    }),
  })
);

export const accessPoliciesRelations = relations(accessPolicies, ({ one }) => ({
  accessGroup: one(accessGroups, {
    fields: [accessPolicies.accessGroupId],
    references: [accessGroups.id],
  }),
  deviceGroup: one(deviceGroups, {
    fields: [accessPolicies.deviceGroupId],
    references: [deviceGroups.id],
  }),
}));
