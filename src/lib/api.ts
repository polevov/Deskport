import type {
  AccessEvaluationResponse,
  AccessGroup,
  AccessPolicy,
  ActivityQueryParams,
  ActivityResponse,
  ActivitySessionsPageResponse,
  AuditPageResponse,
  AuditQueryParams,
  Device,
  DeviceGroup,
  ManagedUser,
  PermissionLevel,
  PermissionSet,
  PocDiagnosticsResponse,
  PocGate,
  PocGateStatus,
  PublicDownloadsResponse,
  RemoteSession,
  SessionUser,
  VncFavoriteResponse,
  VncPeerSummary,
  VncTicketResponse,
  WorkspaceData,
  WorkspaceSettings,
} from '../types.ts';

// Optional in-memory token fallback (primary persistence across reloads uses HttpOnly session cookie).
let memorySessionToken: string | null = null;
let unauthorizedHandler: (() => void) | null = null;

export function setSessionToken(token: string | null) {
  memorySessionToken = token;
}

export function getSessionToken(): string | null {
  return memorySessionToken;
}

export function setUnauthorizedHandler(handler: (() => void) | null) {
  unauthorizedHandler = handler;
}

async function apiRequest<T>(
  path: string,
  init: RequestInit = {},
  options: { requireAuth?: boolean; suppressUnauthorizedHandler?: boolean } = {
    requireAuth: true,
  }
): Promise<T> {
  const headers = new Headers(init.headers);
  headers.set('X-Requested-With', 'XMLHttpRequest');

  if (options.requireAuth !== false && memorySessionToken) {
    headers.set('Authorization', `Bearer ${memorySessionToken}`);
  }

  if (init.body && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }

  const response = await fetch(path, {
    ...init,
    credentials: 'same-origin',
    headers,
  });

  if (!response.ok) {
    if (
      response.status === 401 &&
      options.requireAuth !== false &&
      !options.suppressUnauthorizedHandler &&
      unauthorizedHandler
    ) {
      unauthorizedHandler();
    }
    let message = `Ошибка запроса (${response.status})`;
    try {
      const errBody = await response.json();
      if (errBody && typeof errBody.error === 'string') {
        message = errBody.error;
      }
    } catch {
      // ignore json parse error
    }
    throw new Error(message);
  }

  return response.json() as Promise<T>;
}

export const api = {
  // Local Closed-Contour Auth
  getAuthStatus: () =>
    apiRequest<{ initialized: boolean; envConfigured: boolean; serverVersion?: string }>(
      '/api/auth/status',
      { method: 'GET' },
      { requireAuth: false }
    ),

  getPublicDownloads: () =>
    apiRequest<PublicDownloadsResponse>(
      '/api/public/downloads',
      { method: 'GET' },
      { requireAuth: false }
    ),

  getMe: () =>
    apiRequest<SessionUser & { serverVersion?: string }>(
      '/api/auth/me',
      { method: 'GET' },
      { requireAuth: true, suppressUnauthorizedHandler: true }
    ),

  setupAdmin: (payload: {
    username: string;
    password: string;
    displayName: string;
    email: string;
  }) =>
    apiRequest<{ token: string; serverVersion?: string; user: SessionUser }>(
      '/api/auth/setup',
      {
        method: 'POST',
        body: JSON.stringify(payload),
      },
      { requireAuth: false }
    ),

  login: (username: string, password: string) =>
    apiRequest<{ token: string; serverVersion?: string; user: SessionUser }>(
      '/api/auth/login',
      {
        method: 'POST',
        body: JSON.stringify({ username, password }),
      },
      { requireAuth: false }
    ),

  logout: () =>
    apiRequest<{ ok: boolean }>(
      '/api/auth/logout',
      { method: 'POST' },
      { requireAuth: true, suppressUnauthorizedHandler: true }
    ),

  changePassword: (currentPassword: string, newPassword: string) =>
    apiRequest<{ ok: boolean }>('/api/auth/change-password', {
      method: 'POST',
      body: JSON.stringify({ currentPassword, newPassword }),
    }),

  // Workspace
  getWorkspace: () => apiRequest<WorkspaceData>('/api/workspace'),

  updateSettings: (payload: {
    defaultDeviceGroupId: number | null;
    ignoreAgentGroupCode: boolean;
    autoUpdateAgents?: boolean;
  }) =>
    apiRequest<WorkspaceSettings>('/api/settings', {
      method: 'PATCH',
      body: JSON.stringify(payload),
    }),

  // VNC / RFB Broker
  createVncSession: (payload: {
    deviceId?: number;
    deviceCode?: string;
    transport?: 'web' | 'desktop';
  }) =>
    apiRequest<VncTicketResponse>('/api/vnc/sessions', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  getVncSessions: () =>
    apiRequest<{ sessions: RemoteSession[] }>('/api/vnc/sessions'),

  reportVncSession: (
    sessionId: string,
    payload: {
      status: 'awaiting_approval' | 'active' | 'denied' | 'closed';
      reason?: string;
      bytesTransferred?: number;
    }
  ) =>
    apiRequest<{ ok: boolean; status: string }>(
      `/api/vnc/sessions/${encodeURIComponent(sessionId)}/report`,
      {
        method: 'POST',
        body: JSON.stringify(payload),
      }
    ),

  getVncSessionMonitors: (sessionId: string) =>
    apiRequest<{
      active: number;
      monitors: Array<{
        index: number;
        label: string;
        width: number;
        height: number;
        primary?: boolean;
      }>;
      error?: string;
    }>(`/api/vnc/sessions/${encodeURIComponent(sessionId)}/monitors`),

  selectVncSessionMonitor: (sessionId: string, index: number) =>
    apiRequest<{
      active: number;
      monitors: Array<{
        index: number;
        label: string;
        width: number;
        height: number;
        primary?: boolean;
      }>;
      error?: string;
    }>(`/api/vnc/sessions/${encodeURIComponent(sessionId)}/monitors`, {
      method: 'POST',
      body: JSON.stringify({ index }),
    }),

  getVncSessionStats: (sessionId: string) =>
    apiRequest<{
      active: boolean;
      s2cBytes: number;
      c2sBytes: number;
      kbps: number;
      fps: number;
      codec: string;
      durationSec: number;
      dropped249: number;
    }>(`/api/vnc/sessions/${encodeURIComponent(sessionId)}/stats`),

  sendVncSessionAction: (
    sessionId: string,
    payload: {
      action: 'lock' | 'reboot' | 'privacy' | 'type_text';
      enabled?: boolean;
      text?: string;
      pressEnter?: boolean;
    }
  ) =>
    apiRequest<{ action: string; ok: boolean; message: string }>(
      `/api/vnc/sessions/${encodeURIComponent(sessionId)}/action`,
      {
        method: 'POST',
        body: JSON.stringify(payload),
      }
    ),

  // Users
  createUser: (payload: {
    username: string;
    fullName: string;
    email: string;
    role: string;
    status: string;
    accessGroupId: number | null;
    mfaEnabled: boolean;
    note: string;
    password?: string;
  }) =>
    apiRequest<ManagedUser>('/api/users', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  updateUser: (
    id: number,
    payload: Partial<{
      username: string;
      fullName: string;
      email: string;
      role: string;
      status: string;
      accessGroupId: number | null;
      mfaEnabled: boolean;
      note: string;
      password: string;
      clearPassword: boolean;
    }>
  ) =>
    apiRequest<ManagedUser>(`/api/users/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    }),

  deleteUser: (id: number) =>
    apiRequest<{ deletedId: number }>(`/api/users/${id}`, {
      method: 'DELETE',
    }),

  bulkMoveUsers: (userIds: number[], accessGroupId: number | null) =>
    apiRequest<{ count: number }>('/api/users/bulk-move', {
      method: 'POST',
      body: JSON.stringify({ userIds, accessGroupId }),
    }),

  // Access Groups
  createAccessGroup: (payload: {
    name: string;
    code: string;
    description: string;
    accessType: string;
    allowCrossGroup: boolean;
    defaultPermissions: PermissionSet;
  }) =>
    apiRequest<AccessGroup>('/api/access-groups', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  updateAccessGroup: (
    id: number,
    payload: Partial<{
      name: string;
      code: string;
      description: string;
      accessType: string;
      allowCrossGroup: boolean;
      defaultPermissions: PermissionSet;
    }>
  ) =>
    apiRequest<AccessGroup>(`/api/access-groups/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    }),

  deleteAccessGroup: (id: number) =>
    apiRequest<{ deletedId: number }>(`/api/access-groups/${id}`, {
      method: 'DELETE',
    }),

  // Device Groups
  createDeviceGroup: (payload: {
    name: string;
    code: string;
    description: string;
    networkZone: string;
    vncPort?: number;
    silentMode?: boolean;
    relayServer?: string;
    require2fa: boolean;
    autoUpdateAgents?: boolean;
    unattendedPassword?: string;
  }) =>
    apiRequest<DeviceGroup>('/api/device-groups', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  updateDeviceGroup: (
    id: number,
    payload: Partial<{
      name: string;
      code: string;
      description: string;
      networkZone: string;
      vncPort: number;
      silentMode: boolean;
      relayServer: string;
      require2fa: boolean;
      autoUpdateAgents: boolean;
      unattendedPassword: string;
      clearUnattendedPassword: boolean;
    }>
  ) =>
    apiRequest<DeviceGroup>(`/api/device-groups/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    }),

  deleteDeviceGroup: (id: number) =>
    apiRequest<{ deletedId: number }>(`/api/device-groups/${id}`, {
      method: 'DELETE',
    }),

  // Devices
  createDevice: (payload: {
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
  }) =>
    apiRequest<Device>('/api/devices', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  updateDevice: (
    id: number,
    payload: Partial<{
      deviceId: string;
      hostname: string;
      os: string;
      ipAddress: string;
      status: string;
      deviceGroupId: number | null;
      deviceGroupIds?: number[];
      assignedUserId: number | null;
      userFullName: string;
      inventoryNumber: string;
      clientVersion: string;
      tags: string;
      vncPortOverride: number | null;
      agentCertFingerprint: string;
      requireApproval: boolean;
      unattendedPassword: string;
      clearUnattendedPassword: boolean;
    }>
  ) =>
    apiRequest<Device>(`/api/devices/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    }),

  deleteDevice: (id: number) =>
    apiRequest<{ deletedId: number }>(`/api/devices/${id}`, {
      method: 'DELETE',
    }),

  bulkMoveDevices: (deviceIds: number[], deviceGroupId: number | null) =>
    apiRequest<{ count: number }>('/api/devices/bulk-move', {
      method: 'POST',
      body: JSON.stringify({ deviceIds, deviceGroupId }),
    }),

  bulkAddDevicesToGroup: (deviceIds: number[], deviceGroupId: number) =>
    apiRequest<{ count: number }>('/api/devices/bulk-add-group', {
      method: 'POST',
      body: JSON.stringify({ deviceIds, deviceGroupId }),
    }),

  bulkRemoveDevicesFromGroup: (deviceIds: number[], deviceGroupId: number) =>
    apiRequest<{ count: number }>('/api/devices/bulk-remove-group', {
      method: 'POST',
      body: JSON.stringify({ deviceIds, deviceGroupId }),
    }),

  bulkDeleteDevices: (deviceIds: number[]) =>
    apiRequest<{ count: number; deletedIds: number[] }>('/api/devices/bulk-delete', {
      method: 'POST',
      body: JSON.stringify({ deviceIds }),
    }),

  mergeDevices: (payload: { sourceId: number; targetId: number }) =>
    apiRequest<{
      mergedDevice: Device;
      deletedSourceId: number;
      transferredGroups: number;
      transferredFavorites: number;
      transferredSessions: number;
    }>('/api/devices/merge', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  wakeDevice: (id: number, payload?: { macAddress?: string; saveMac?: boolean }) =>
    apiRequest<{ ok: boolean; mac: string; targets: string[]; port: number }>(
      `/api/devices/${id}/wol`,
      {
        method: 'POST',
        body: JSON.stringify(payload ?? {}),
      }
    ),

  diagnoseDevice: (id: number) =>
    apiRequest<{
      hostname: string;
      ipAddress: string;
      port: number;
      reachable: boolean;
      tcpLatencyMs: number;
      tlsEnabled: boolean;
      tlsOk: boolean;
      tlsProtocol: string;
      certFingerprint: string;
      certStatus: 'matched' | 'mismatch' | 'unpinned' | 'skipped';
      clientVersion: string;
      error: string;
      checkedAt: string;
    }>(`/api/devices/${id}/diagnose`, {
      method: 'POST',
    }),

  // Access Policies
  savePolicy: (payload: {
    accessGroupId: number;
    deviceGroupId: number;
    permissionLevel: PermissionLevel;
    canControl: boolean;
    canFileTransfer: boolean;
    canClipboard: boolean;
    canAudio: boolean;
    canRestart: boolean;
    requireApproval: boolean;
  }) =>
    apiRequest<AccessPolicy>('/api/policies', {
      method: 'PUT',
      body: JSON.stringify(payload),
    }),

  deletePolicy: (id: number) =>
    apiRequest<{ deletedId: number }>(`/api/policies/${id}`, {
      method: 'DELETE',
    }),

  // Authoritative Access & Strategy Evaluation
  evaluateAccess: (payload: {
    userId?: number;
    username?: string;
    deviceId?: number;
    peerId?: string;
    recordAudit?: boolean;
  }) =>
    apiRequest<AccessEvaluationResponse>('/api/access/evaluate', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  // Readiness Gates
  updatePocGate: (
    code: string,
    payload: { status: PocGateStatus; notes: string }
  ) =>
    apiRequest<PocGate>(`/api/poc-gates/${encodeURIComponent(code)}`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    }),

  diagnosePocGates: () =>
    apiRequest<PocDiagnosticsResponse>('/api/poc-gates/diagnose', {
      method: 'POST',
    }),

  // Activity Analytics Dashboards
  getActivity: (params: ActivityQueryParams) => {
    const qs = new URLSearchParams();
    if (params.scope) qs.set('scope', params.scope);
    if (params.granularity) qs.set('granularity', params.granularity);
    if (params.range) qs.set('range', params.range);
    if (params.operator) qs.set('operator', params.operator);
    if (params.device) qs.set('device', params.device);
    if (params.transport && params.transport !== 'all') {
      qs.set('transport', params.transport);
    }
    const query = qs.toString();
    return apiRequest<ActivityResponse>(
      `/api/activity${query ? `?${query}` : ''}`,
      { method: 'GET' }
    );
  },

  downloadActivityCsv: async (params: ActivityQueryParams) => {
    const qs = new URLSearchParams();
    if (params.scope) qs.set('scope', params.scope);
    if (params.granularity) qs.set('granularity', params.granularity);
    if (params.range) qs.set('range', params.range);
    if (params.operator) qs.set('operator', params.operator);
    if (params.device) qs.set('device', params.device);
    if (params.transport && params.transport !== 'all') {
      qs.set('transport', params.transport);
    }
    const headers = new Headers();
    headers.set('X-Requested-With', 'XMLHttpRequest');
    if (memorySessionToken) {
      headers.set('Authorization', `Bearer ${memorySessionToken}`);
    }
    const response = await fetch(`/api/activity/export?${qs.toString()}`, {
      method: 'GET',
      credentials: 'same-origin',
      headers,
    });
    if (!response.ok) {
      if (response.status === 401 && unauthorizedHandler) {
        unauthorizedHandler();
      }
      let message = `Ошибка выгрузки CSV (${response.status})`;
      try {
        const errBody = await response.json();
        if (errBody && typeof errBody.error === 'string') {
          message = errBody.error;
        }
      } catch {
        // ignore json parse error
      }
      throw new Error(message);
    }
    const blob = await response.blob();
    const disposition = response.headers.get('Content-Disposition') || '';
    const match = disposition.match(/filename="([^"]+)"/);
    const filename = match ? match[1] : `deskport-activity-${params.range ?? '30d'}.csv`;
    return { blob, filename };
  },

  getActivitySessions: (
    params: ActivityQueryParams & { limit?: number; offset?: number }
  ) => {
    const qs = new URLSearchParams();
    if (params.scope) qs.set('scope', params.scope);
    if (params.range) qs.set('range', params.range);
    if (params.operator) qs.set('operator', params.operator);
    if (params.device) qs.set('device', params.device);
    if (params.transport && params.transport !== 'all') {
      qs.set('transport', params.transport);
    }
    if (params.limit !== undefined) qs.set('limit', String(params.limit));
    if (params.offset !== undefined) qs.set('offset', String(params.offset));
    const query = qs.toString();
    return apiRequest<ActivitySessionsPageResponse>(
      `/api/activity/sessions${query ? `?${query}` : ''}`,
      { method: 'GET' }
    );
  },

  // Audit Log Pagination & Export
  getAuditEvents: (params: AuditQueryParams = {}) => {
    const qs = new URLSearchParams();
    if (params.limit !== undefined) qs.set('limit', String(params.limit));
    if (params.offset !== undefined) qs.set('offset', String(params.offset));
    if (params.entityType && params.entityType !== 'all') {
      qs.set('entityType', params.entityType);
    }
    if (params.onlyDenies) qs.set('onlyDenies', '1');
    if (params.q && params.q.trim()) qs.set('q', params.q.trim());
    const query = qs.toString();
    return apiRequest<AuditPageResponse>(
      `/api/audit${query ? `?${query}` : ''}`,
      { method: 'GET' }
    );
  },

  downloadAuditCsv: async (params: AuditQueryParams = {}) => {
    const qs = new URLSearchParams();
    if (params.entityType && params.entityType !== 'all') {
      qs.set('entityType', params.entityType);
    }
    if (params.onlyDenies) qs.set('onlyDenies', '1');
    if (params.q && params.q.trim()) qs.set('q', params.q.trim());
    const headers = new Headers();
    headers.set('X-Requested-With', 'XMLHttpRequest');
    if (memorySessionToken) {
      headers.set('Authorization', `Bearer ${memorySessionToken}`);
    }
    const query = qs.toString();
    const response = await fetch(`/api/audit/export${query ? `?${query}` : ''}`, {
      method: 'GET',
      credentials: 'same-origin',
      headers,
    });
    if (!response.ok) {
      if (response.status === 401 && unauthorizedHandler) {
        unauthorizedHandler();
      }
      let message = `Ошибка выгрузки CSV (${response.status})`;
      try {
        const errBody = await response.json();
        if (errBody && typeof errBody.error === 'string') {
          message = errBody.error;
        }
      } catch {
        // ignore json parse error
      }
      throw new Error(message);
    }
    const blob = await response.blob();
    const disposition = response.headers.get('Content-Disposition') || '';
    const match = disposition.match(/filename="([^"]+)"/);
    const filename = match
      ? match[1]
      : `deskport-audit-${new Date().toISOString().slice(0, 10)}.csv`;
    return { blob, filename };
  },

  // Per-user VNC peers with favorites & visit stats
  getVncPeers: (query?: string) => {
    const qs = query ? `?q=${encodeURIComponent(query)}` : '';
    return apiRequest<{ peers: VncPeerSummary[] }>(`/api/vnc/peers${qs}`, {
      method: 'GET',
    });
  },

  setPeerFavorite: (payload: {
    deviceId?: number;
    deviceCode?: string;
    favorite?: boolean;
  }) =>
    apiRequest<VncFavoriteResponse>('/api/vnc/peers/favorite', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
};
