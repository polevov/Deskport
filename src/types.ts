export interface PermissionSet {
  remoteControl: boolean;
  fileTransfer: boolean;
  clipboard: boolean;
  audio: boolean;
  restartDevice: boolean;
  recordSession: boolean;
  tunnelTcp: boolean;
}

export type AccessType = 'full' | 'restricted' | 'readonly';
export type UserRole = 'admin' | 'manager' | 'user';
export type UserStatus = 'active' | 'disabled' | 'invited';
export type DeviceStatus = 'online' | 'offline' | 'busy';
export type PermissionLevel = 'full' | 'rw' | 'ro';

export interface AccessGroup {
  id: number;
  name: string;
  code: string;
  description: string;
  accessType: AccessType;
  allowCrossGroup: boolean;
  defaultPermissions: PermissionSet;
  createdAt: string;
  updatedAt: string;
}

export interface DeviceGroup {
  id: number;
  name: string;
  code: string;
  description: string;
  networkZone: string;
  relayServer: string;
  vncPort: number;
  silentMode: boolean;
  require2fa: boolean;
  autoUpdateAgents?: boolean;
  hasUnattendedPassword?: boolean;
  isAllDevices?: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface ManagedUser {
  id: number;
  username: string;
  fullName: string;
  email: string;
  role: UserRole;
  status: UserStatus;
  accessGroupId: number | null;
  mfaEnabled: boolean;
  hasPassword: boolean;
  isSystemAdmin?: boolean;
  note: string;
  lastActiveAt: string | null;
  createdAt: string;
}

export interface Device {
  id: number;
  deviceId: string;
  hostname: string;
  os: string;
  ipAddress: string;
  status: DeviceStatus;
  deviceGroupId: number | null;
  deviceGroupIds?: number[];
  assignedUserId: number | null;
  userFullName: string;
  inventoryNumber: string;
  clientVersion: string;
  tags: string;
  vncPortOverride: number | null;
  agentCertFingerprint: string;
  hardwareUuid?: string;
  macAddresses?: string;
  requireApproval?: boolean;
  hasUnattendedPassword?: boolean;
  lastUpdateStatus?: string;
  lastUpdateError?: string;
  lastUpdateAt?: string | null;
  lastSessionAt: string | null;
  lastSeenAt: string;
  createdAt: string;
}

export interface AccessPolicy {
  id: number;
  accessGroupId: number;
  deviceGroupId: number;
  permissionLevel: PermissionLevel;
  canControl: boolean;
  canFileTransfer: boolean;
  canClipboard: boolean;
  canAudio: boolean;
  canRestart: boolean;
  requireApproval: boolean;
  createdAt: string;
}

export interface AuditEvent {
  id: number;
  actorEmail: string;
  entityType:
    | 'user'
    | 'access_group'
    | 'device_group'
    | 'device'
    | 'policy'
    | 'session'
    | 'settings';
  action: 'create' | 'update' | 'delete' | 'move' | 'toggle' | 'deny';
  summary: string;
  createdAt: string;
}

export type RemoteSessionTransport = 'web' | 'desktop';
export type RemoteSessionStatus =
  | 'ticket_issued'
  | 'proxy_connecting'
  | 'awaiting_approval'
  | 'active'
  | 'denied'
  | 'closed'
  | 'expired';

export interface RemoteSession {
  id: number;
  sessionId: string;
  operatorUsername: string;
  operatorDisplayName: string;
  deviceDbId: number | null;
  deviceCode: string;
  hostname: string;
  ipAddress: string;
  vncPort: number;
  transport: RemoteSessionTransport;
  status: RemoteSessionStatus;
  canControl: boolean;
  canClipboard: boolean;
  canFileTransfer: boolean;
  canAudio: boolean;
  canRestart: boolean;
  requireApproval: boolean;
  endReason: string;
  bytesTransferred: number;
  expiresAt: string;
  startedAt: string | null;
  endedAt: string | null;
  createdAt: string;
}

export interface VncSessionCapabilities {
  canControl: boolean;
  canClipboard: boolean;
  canFileTransfer: boolean;
  canAudio: boolean;
  canRestart: boolean;
  requireApproval: boolean;
  accessMode: 'full' | 'view' | 'custom';
}

export interface VncTicketResponse {
  sessionId: string;
  ticket: string;
  expiresAt: string;
  wsPath: string;
  target: {
    deviceDbId: number;
    deviceId: string;
    hostname: string;
    ipAddress: string;
    vncPort: number;
    os: string;
    clientVersion?: string;
    silentMode: boolean;
    certFingerprint: string;
  };
  capabilities: VncSessionCapabilities;
  reason: string;
}

export type PocGateStatus = 'pending' | 'passed' | 'failed' | 'blocked';

export interface PocGate {
  id: number;
  code: string;
  title: string;
  category: string;
  status: PocGateStatus;
  autoVerified: boolean;
  notes: string;
  updatedBy: string;
  updatedAt: string;
}

export interface VncStrategyOptions {
  'access-mode': 'full' | 'view' | 'custom';
  'enable-keyboard': 'Y' | 'N';
  'enable-clipboard': 'Y' | 'N';
  'enable-file-transfer': 'Y' | 'N';
  'enable-audio': 'Y' | 'N';
  'enable-remote-restart': 'Y' | 'N';
  'approve-mode': 'click' | 'password' | '';
}

export interface AccessEvaluationResponse {
  allowed: boolean;
  reason: string;
  user: ManagedUser | null;
  device: Device | null;
  accessGroup: AccessGroup | null;
  deviceGroup: DeviceGroup | null;
  deviceGroups?: DeviceGroup[];
  policy: AccessPolicy | null;
  strategyOptions: VncStrategyOptions | null;
}

export interface PocDiagnosticsResponse {
  checks: {
    appendOnlyActive: boolean;
    ticketSecretConfigured: boolean;
    wsProxyEnabled: boolean;
    policyCount: number;
    deviceCount: number;
    hasTlsPinnedHost: boolean;
    hasLinuxHost: boolean;
  };
  pocGates: PocGate[];
}

export interface SessionUser {
  username: string;
  displayName: string;
  email: string;
  role: string;
  accountType: 'console_admin' | 'managed_user' | 'env_admin';
}

export interface AvailableAgentUpdate {
  platform: DownloadPlatform;
  arch: 'x64' | 'x32';
  version: string;
  filename: string;
  sizeBytes: number;
  sha256: string;
  hasChecksum: boolean;
  downloadUrl: string;
  updatedAt: string;
}

export interface WorkspaceSettings {
  defaultDeviceGroupId: number | null;
  ignoreAgentGroupCode: boolean;
  autoUpdateAgents: boolean;
  updatedBy: string;
  updatedAt: string | null;
}

export interface WorkspaceData {
  account: SessionUser;
  accessGroups: AccessGroup[];
  deviceGroups: DeviceGroup[];
  users: ManagedUser[];
  devices: Device[];
  policies: AccessPolicy[];
  auditEvents: AuditEvent[];
  remoteSessions: RemoteSession[];
  pocGates: PocGate[];
  auditAppendOnly: boolean;
  workspaceSettings: WorkspaceSettings;
  serverVersion?: string;
  availableAgentUpdates?: AvailableAgentUpdate[];
  availableViewerUpdates?: AvailableAgentUpdate[];
}

export type ActivityScope = 'all' | 'self';
export type ActivityGranularity = 'day' | 'week' | 'month';
export type ActivityRange = '7d' | '30d' | '90d' | '365d' | 'all';
export type ActivityTransportFilter = 'all' | 'web' | 'desktop';

export interface ActivityQueryParams {
  scope?: ActivityScope;
  granularity?: ActivityGranularity;
  range?: ActivityRange;
  operator?: string;
  device?: string;
  transport?: ActivityTransportFilter;
}

export interface ActivityTimelinePoint {
  bucketKey: string;
  label: string;
  sessions: number;
  completedSessions: number;
  deniedSessions: number;
  totalDurationSec: number;
  avgDurationSec: number;
  webSessions: number;
  desktopSessions: number;
}

export interface ActivityDeviceRow {
  deviceCode: string;
  hostname: string;
  ipAddress: string;
  sessions: number;
  uniqueUsers: number;
  totalDurationSec: number;
  avgDurationSec: number;
  bytesTransferred: number;
  lastSessionAt: string;
}

export interface ActivityOperatorRow {
  username: string;
  displayName: string;
  sessions: number;
  deniedSessions: number;
  uniqueDevices: number;
  totalDurationSec: number;
  avgDurationSec: number;
  webSessions: number;
  desktopSessions: number;
  lastSessionAt: string;
}

export interface ActivityWeekdayPoint {
  weekday: number;
  label: string;
  sessions: number;
  totalDurationSec: number;
}

export interface ActivityHourPoint {
  hour: number;
  sessions: number;
  totalDurationSec: number;
}

export interface ActivityRecentSession {
  sessionId: string;
  operatorUsername: string;
  operatorDisplayName: string;
  deviceCode: string;
  hostname: string;
  ipAddress: string;
  transport: 'web' | 'desktop';
  status: string;
  canControl: boolean;
  durationSec: number;
  bytesTransferred: number;
  startedAt: string | null;
  endedAt: string | null;
  createdAt: string;
  endReason: string;
}

export interface ActivityResponse {
  meta: {
    scope: ActivityScope;
    canViewAll: boolean;
    granularity: ActivityGranularity;
    range: ActivityRange;
    fromIso: string | null;
    toIso: string;
    operatorFilter: string;
    deviceFilter: string;
    transportFilter: ActivityTransportFilter;
  };
  summary: {
    totalSessions: number;
    completedSessions: number;
    activeSessions: number;
    deniedSessions: number;
    expiredSessions: number;
    totalDurationSec: number;
    avgDurationSec: number;
    medianDurationSec: number;
    maxDurationSec: number;
    uniqueUsers: number;
    uniqueDevices: number;
    webSessions: number;
    desktopSessions: number;
    controlSessions: number;
    viewOnlySessions: number;
    totalBytesTransferred: number;
    peakHour: number | null;
  };
  timeline: ActivityTimelinePoint[];
  byDevice: ActivityDeviceRow[];
  byOperator: ActivityOperatorRow[];
  byWeekday: ActivityWeekdayPoint[];
  byHour: ActivityHourPoint[];
  byTransport: {
    web: { sessions: number; totalDurationSec: number };
    desktop: { sessions: number; totalDurationSec: number };
  };
  byAccessMode: {
    control: { sessions: number; totalDurationSec: number };
    viewOnly: { sessions: number; totalDurationSec: number };
  };
  recentSessions: ActivityRecentSession[];
  filterOptions: {
    operators: Array<{ username: string; displayName: string }>;
    devices: Array<{ deviceCode: string; hostname: string }>;
  };
}

export interface VncPeerSummary {
  id: number;
  deviceId: string;
  hostname: string;
  os: string;
  clientVersion?: string;
  ipAddress: string;
  userFullName: string;
  inventoryNumber: string;
  vncPort: number;
  status: string;
  groupId: number | null;
  groupName: string;
  groupCode: string;
  groupIds?: number[];
  groupNames?: string[];
  silentMode: boolean;
  certFingerprint: string;
  isFavorite: boolean;
  visitCount: number;
  lastVisitedAt: string | null;
  capabilities?: {
    canControl: boolean;
    canClipboard: boolean;
    canFileTransfer: boolean;
    canAudio: boolean;
    canRestart: boolean;
    requireApproval: boolean;
    accessMode: 'full' | 'view' | 'custom';
  };
}

export interface VncFavoriteResponse {
  ok: boolean;
  deviceDbId: number;
  deviceId: string;
  isFavorite: boolean;
}

export interface AuditQueryParams {
  limit?: number;
  offset?: number;
  entityType?: string;
  onlyDenies?: boolean;
  q?: string;
}

export interface AuditPageResponse {
  items: AuditEvent[];
  total: number;
  offset: number;
  limit: number;
  hasMore: boolean;
}

export interface ActivitySessionsPageResponse {
  sessions: ActivityRecentSession[];
  total: number;
  offset: number;
  limit: number;
  hasMore: boolean;
}

export type DownloadPlatform = 'windows' | 'ubuntu' | 'opensuse';

export interface PublicDownloadItem {
  platform: DownloadPlatform;
  kind: 'agent' | 'viewer';
  arch: 'x64' | 'x32' | 'other';
  format: string;
  recommended: boolean;
  version: string;
  filename: string;
  sizeBytes: number;
  updatedAt: string;
  downloadUrl: string;
}

export interface PublicDownloadsResponse {
  ok: boolean;
  available: boolean;
  items: PublicDownloadItem[];
  checksumsUrl: string | null;
}


