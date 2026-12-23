import type {
  AccessEvaluationResponse,
  AccessGroup,
  AccessPolicy,
  Device,
  DeviceGroup,
  ManagedUser,
  PermissionLevel,
  PermissionSet,
  PocDiagnosticsResponse,
  PocGate,
  PocGateStatus,
  RemoteFileEntry,
  RemoteSession,
  SessionUser,
  SftpSessionInfo,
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
    apiRequest<{ initialized: boolean; envConfigured: boolean }>(
      '/api/auth/status',
      { method: 'GET' },
      { requireAuth: false }
    ),

  getMe: () =>
    apiRequest<SessionUser>(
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
    apiRequest<{ token: string; user: SessionUser }>(
      '/api/auth/setup',
      {
        method: 'POST',
        body: JSON.stringify(payload),
      },
      { requireAuth: false }
    ),

  login: (username: string, password: string) =>
    apiRequest<{ token: string; user: SessionUser }>(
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

  // SFTP File Transfer
  openSftpSession: (payload: {
    deviceId: number;
    username: string;
    port?: number;
    password?: string;
    privateKey?: string;
    passphrase?: string;
  }) =>
    apiRequest<SftpSessionInfo>('/api/files/sessions', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  listRemoteFiles: (sessionId: string, path: string) =>
    apiRequest<{ path: string; entries: RemoteFileEntry[] }>(
      `/api/files/sessions/${encodeURIComponent(sessionId)}/list`,
      {
        method: 'POST',
        body: JSON.stringify({ path }),
      }
    ),

  mkdirRemote: (sessionId: string, dir: string, name: string) =>
    apiRequest<{ ok: boolean; path: string }>(
      `/api/files/sessions/${encodeURIComponent(sessionId)}/mkdir`,
      {
        method: 'POST',
        body: JSON.stringify({ dir, name }),
      }
    ),

  deleteRemoteFile: (sessionId: string, path: string, isDir: boolean) =>
    apiRequest<{ ok: boolean }>(
      `/api/files/sessions/${encodeURIComponent(sessionId)}/delete`,
      {
        method: 'POST',
        body: JSON.stringify({ path, isDir }),
      }
    ),

  uploadRemoteFile: async (
    sessionId: string,
    dir: string,
    file: File
  ): Promise<{ ok: boolean; path: string; size: number }> => {
    const headers = new Headers({
      'X-Requested-With': 'XMLHttpRequest',
      'X-Remote-Dir': encodeURIComponent(dir),
      'X-File-Name': encodeURIComponent(file.name),
      'Content-Type': 'application/octet-stream',
    });
    if (memorySessionToken) {
      headers.set('Authorization', `Bearer ${memorySessionToken}`);
    }
    const response = await fetch(
      `/api/files/sessions/${encodeURIComponent(sessionId)}/upload`,
      {
        method: 'POST',
        credentials: 'same-origin',
        headers,
        body: file,
      }
    );
    if (!response.ok) {
      let message = `Ошибка загрузки (${response.status})`;
      try {
        const body = await response.json();
        if (body?.error) message = body.error;
      } catch {
        // ignore
      }
      throw new Error(message);
    }
    return response.json() as Promise<{ ok: boolean; path: string; size: number }>;
  },

  getRemoteFileDownloadUrl: (sessionId: string, remotePath: string) =>
    `/api/files/sessions/${encodeURIComponent(sessionId)}/download?path=${encodeURIComponent(remotePath)}`,

  closeSftpSession: (sessionId: string) =>
    apiRequest<{ ok: boolean }>(
      `/api/files/sessions/${encodeURIComponent(sessionId)}`,
      { method: 'DELETE' },
      { requireAuth: true, suppressUnauthorizedHandler: true }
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
    assignedUserId: number | null;
    userFullName?: string;
    inventoryNumber?: string;
    clientVersion: string;
    tags: string;
    vncPortOverride?: number | null;
    agentCertFingerprint?: string;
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
      assignedUserId: number | null;
      userFullName: string;
      inventoryNumber: string;
      clientVersion: string;
      tags: string;
      vncPortOverride: number | null;
      agentCertFingerprint: string;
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
};
