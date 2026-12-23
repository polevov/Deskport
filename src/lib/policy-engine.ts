export interface VncStrategyOptions {
  'access-mode': 'full' | 'view' | 'custom';
  'enable-keyboard': 'Y' | 'N';
  'enable-clipboard': 'Y' | 'N';
  'enable-file-transfer': 'Y' | 'N';
  'enable-audio': 'Y' | 'N';
  'enable-remote-restart': 'Y' | 'N';
  'approve-mode': 'click' | 'password' | '';
}

export type RustdeskStrategyOptions = VncStrategyOptions;

export interface PolicyUserLike {
  id: number;
  username: string;
  fullName: string;
  email: string;
  status: string;
  accessGroupId: number | null;
  mfaEnabled: boolean;
}

export interface PolicyDeviceLike {
  id: number;
  deviceId: string;
  hostname: string;
  deviceGroupId: number | null;
}

export interface PolicyAccessGroupLike {
  id: number;
  name: string;
  code: string;
  accessType: string;
}

export interface PolicyDeviceGroupLike {
  id: number;
  name: string;
  code: string;
  require2fa: boolean;
}

export interface AccessPolicyLike {
  id: number;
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

export interface EffectiveAccessEvaluation<
  U extends PolicyUserLike = PolicyUserLike,
  D extends PolicyDeviceLike = PolicyDeviceLike,
  AG extends PolicyAccessGroupLike = PolicyAccessGroupLike,
  DG extends PolicyDeviceGroupLike = PolicyDeviceGroupLike,
  P extends AccessPolicyLike = AccessPolicyLike,
> {
  allowed: boolean;
  reason: string;
  user: U;
  device: D;
  accessGroup: AG | null;
  deviceGroup: DG | null;
  policy: P | null;
  strategyOptions: RustdeskStrategyOptions | null;
}

export const ALL_DEVICES_GROUP_CODE = 'ALL-DEVICES';

export function isAllDevicesGroup(
  group: Pick<PolicyDeviceGroupLike, 'code'> | null | undefined
): boolean {
  return Boolean(group && group.code.trim().toUpperCase() === ALL_DEVICES_GROUP_CODE);
}

const LEVEL_LABELS: Record<string, string> = {
  full: 'Полный',
  rw: 'Управление',
  ro: 'Просмотр',
};

export function computeStrategyFromPolicy(
  policy: Pick<
    AccessPolicyLike,
    | 'canControl'
    | 'canFileTransfer'
    | 'canClipboard'
    | 'canAudio'
    | 'canRestart'
    | 'requireApproval'
  >
): RustdeskStrategyOptions {
  const isViewOnly = !policy.canControl;
  const isFull =
    policy.canControl &&
    policy.canFileTransfer &&
    policy.canClipboard &&
    policy.canAudio &&
    policy.canRestart;

  return {
    'access-mode': isViewOnly ? 'view' : isFull ? 'full' : 'custom',
    'enable-keyboard': policy.canControl ? 'Y' : 'N',
    'enable-clipboard': policy.canClipboard ? 'Y' : 'N',
    'enable-file-transfer': policy.canFileTransfer ? 'Y' : 'N',
    'enable-audio': policy.canAudio ? 'Y' : 'N',
    'enable-remote-restart': policy.canRestart ? 'Y' : 'N',
    'approve-mode': policy.requireApproval ? 'click' : '',
  };
}

export function evaluateEffectiveAccess<
  U extends PolicyUserLike,
  D extends PolicyDeviceLike,
  AG extends PolicyAccessGroupLike,
  DG extends PolicyDeviceGroupLike,
  P extends AccessPolicyLike,
>(params: {
  user: U;
  device: D;
  accessGroups: AG[];
  deviceGroups: DG[];
  policies: P[];
}): EffectiveAccessEvaluation<U, D, AG, DG, P> {
  const { user, device, accessGroups, deviceGroups, policies } = params;

  const accessGroup = user.accessGroupId
    ? accessGroups.find((g) => g.id === user.accessGroupId) ?? null
    : null;
  const deviceGroup = device.deviceGroupId
    ? deviceGroups.find((g) => g.id === device.deviceGroupId) ?? null
    : null;
  const allDevicesGroup = deviceGroups.find((g) => isAllDevicesGroup(g)) ?? null;

  if (user.status !== 'active') {
    return {
      allowed: false,
      reason: `Учётная запись ${user.username} не активна (статус: ${
        user.status === 'disabled' ? 'Отключён' : 'Приглашён'
      }).`,
      user,
      device,
      accessGroup,
      deviceGroup,
      policy: null,
      strategyOptions: null,
    };
  }

  if (!accessGroup) {
    return {
      allowed: false,
      reason: 'Пользователь не состоит ни в одной группе доступа.',
      user,
      device,
      accessGroup: null,
      deviceGroup,
      policy: null,
      strategyOptions: null,
    };
  }

  const specificPolicy = deviceGroup
    ? policies.find(
        (p) =>
          p.accessGroupId === accessGroup.id && p.deviceGroupId === deviceGroup.id
      ) ?? null
    : null;

  const wildcardPolicy = allDevicesGroup
    ? policies.find(
        (p) =>
          p.accessGroupId === accessGroup.id &&
          p.deviceGroupId === allDevicesGroup.id
      ) ?? null
    : null;

  const policy = specificPolicy ?? wildcardPolicy;
  const matchedViaAllDevices = !specificPolicy && Boolean(wildcardPolicy);
  const effectiveGroup = matchedViaAllDevices ? allDevicesGroup : deviceGroup;

  if (!policy) {
    if (!deviceGroup) {
      return {
        allowed: false,
        reason:
          'Компьютер не включён в группу компьютеров, а правило для «Все компьютеры» не задано.',
        user,
        device,
        accessGroup,
        deviceGroup: null,
        policy: null,
        strategyOptions: null,
      };
    }

    return {
      allowed: false,
      reason: `В матрице нет разрешающей политики между «${accessGroup.name}» и «${deviceGroup.name}».`,
      user,
      device,
      accessGroup,
      deviceGroup,
      policy: null,
      strategyOptions: null,
    };
  }

  const requires2fa = Boolean(
    deviceGroup?.require2fa || effectiveGroup?.require2fa
  );
  if (requires2fa && !user.mfaEnabled) {
    const groupTitle = deviceGroup?.require2fa
      ? deviceGroup.name
      : effectiveGroup?.name || 'Все компьютеры';
    return {
      allowed: false,
      reason: `Группа компьютеров «${groupTitle}» требует 2FA, но у пользователя ${user.username} MFA отключена.`,
      user,
      device,
      accessGroup,
      deviceGroup: effectiveGroup,
      policy,
      strategyOptions: null,
    };
  }

  const levelLabel = LEVEL_LABELS[policy.permissionLevel] ?? policy.permissionLevel;
  const reason = matchedViaAllDevices
    ? `Подключение разрешено правилом «${levelLabel}» через группу «Все компьютеры» (${accessGroup.code} → ${ALL_DEVICES_GROUP_CODE}).`
    : `Подключение разрешено правилом «${levelLabel}» (${accessGroup.code} → ${deviceGroup?.code ?? ALL_DEVICES_GROUP_CODE}).`;

  return {
    allowed: true,
    reason,
    user,
    device,
    accessGroup,
    deviceGroup: effectiveGroup,
    policy,
    strategyOptions: computeStrategyFromPolicy(policy),
  };
}

/**
 * Computes host-level RustDesk baseline strategy options delivered in POST /api/heartbeat.
 */
export function computeDeviceBaselineStrategy(
  device: Pick<PolicyDeviceLike, 'deviceGroupId'> | null,
  policies: AccessPolicyLike[],
  allDevicesGroupId?: number | null
): RustdeskStrategyOptions {
  if (!device) {
    return {
      'access-mode': 'view',
      'enable-keyboard': 'N',
      'enable-clipboard': 'N',
      'enable-file-transfer': 'N',
      'enable-audio': 'N',
      'enable-remote-restart': 'N',
      'approve-mode': 'click',
    };
  }

  const groupPolicies = policies.filter(
    (p) =>
      (device.deviceGroupId !== null && p.deviceGroupId === device.deviceGroupId) ||
      (allDevicesGroupId != null && p.deviceGroupId === allDevicesGroupId)
  );

  if (groupPolicies.length === 0) {
    return {
      'access-mode': 'view',
      'enable-keyboard': 'N',
      'enable-clipboard': 'N',
      'enable-file-transfer': 'N',
      'enable-audio': 'N',
      'enable-remote-restart': 'N',
      'approve-mode': 'click',
    };
  }

  const canControl = groupPolicies.some((p) => p.canControl);
  const canFileTransfer = groupPolicies.some((p) => p.canFileTransfer);
  const canClipboard = groupPolicies.some((p) => p.canClipboard);
  const canAudio = groupPolicies.some((p) => p.canAudio);
  const canRestart = groupPolicies.some((p) => p.canRestart);
  const requireApproval = groupPolicies.every((p) => p.requireApproval);

  return computeStrategyFromPolicy({
    canControl,
    canFileTransfer,
    canClipboard,
    canAudio,
    canRestart,
    requireApproval,
  });
}
