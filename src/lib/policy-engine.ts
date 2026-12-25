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
  deviceGroupIds?: number[];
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
  deviceGroups?: DG[];
  policy: P | null;
  strategyOptions: RustdeskStrategyOptions | null;
}

export const ALL_DEVICES_GROUP_CODE = 'ALL-DEVICES';

export function isAllDevicesGroup(
  group: Pick<PolicyDeviceGroupLike, 'code'> | null | undefined
): boolean {
  return Boolean(group && group.code.trim().toUpperCase() === ALL_DEVICES_GROUP_CODE);
}

/**
 * Returns deduplicated list of device group IDs a device belongs to,
 * falling back to legacy single `deviceGroupId` when `deviceGroupIds` is undefined.
 */
export function getDeviceGroupIds(
  device: Pick<PolicyDeviceLike, 'deviceGroupId' | 'deviceGroupIds'> | null | undefined
): number[] {
  if (!device) return [];
  if (Array.isArray(device.deviceGroupIds)) {
    const seen = new Set<number>();
    const out: number[] = [];
    for (const id of device.deviceGroupIds) {
      if (typeof id === 'number' && Number.isInteger(id) && id > 0 && !seen.has(id)) {
        seen.add(id);
        out.push(id);
      }
    }
    return out;
  }
  return device.deviceGroupId !== null && device.deviceGroupId > 0
    ? [device.deviceGroupId]
    : [];
}

const LEVEL_LABELS: Record<string, string> = {
  full: 'Полный',
  rw: 'Управление',
  ro: 'Просмотр',
};

const LEVEL_RANK: Record<string, number> = {
  full: 3,
  rw: 2,
  ro: 1,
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
  const memberGroupIds = getDeviceGroupIds(device);
  const memberGroups = memberGroupIds
    .map((id) => deviceGroups.find((g) => g.id === id) ?? null)
    .filter((g): g is DG => Boolean(g) && !isAllDevicesGroup(g));
  const primaryDeviceGroup =
    (device.deviceGroupId
      ? memberGroups.find((g) => g.id === device.deviceGroupId)
      : undefined) ??
    memberGroups[0] ??
    null;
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
      deviceGroup: primaryDeviceGroup,
      deviceGroups: memberGroups,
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
      deviceGroup: primaryDeviceGroup,
      deviceGroups: memberGroups,
      policy: null,
      strategyOptions: null,
    };
  }

  const specificMatches: Array<{ group: DG; policy: P }> = [];
  for (const grp of memberGroups) {
    const matched = policies.find(
      (p) => p.accessGroupId === accessGroup.id && p.deviceGroupId === grp.id
    );
    if (matched) {
      specificMatches.push({ group: grp, policy: matched });
    }
  }

  const wildcardPolicy = allDevicesGroup
    ? policies.find(
        (p) =>
          p.accessGroupId === accessGroup.id &&
          p.deviceGroupId === allDevicesGroup.id
      ) ?? null
    : null;

  const hasSpecific = specificMatches.length > 0;
  const matchedViaAllDevices = !hasSpecific && Boolean(wildcardPolicy);

  let effectivePolicy: P | null = null;
  let effectiveGroup: DG | null = primaryDeviceGroup;
  let matchedGroups: DG[] = [];

  if (hasSpecific) {
    const sorted = [...specificMatches].sort(
      (a, b) =>
        (LEVEL_RANK[b.policy.permissionLevel] ?? 0) -
        (LEVEL_RANK[a.policy.permissionLevel] ?? 0)
    );
    const best = sorted[0];
    effectiveGroup = best.group;
    matchedGroups = specificMatches.map((m) => m.group);
    if (specificMatches.length === 1) {
      effectivePolicy = best.policy;
    } else {
      const canControl = specificMatches.some((m) => m.policy.canControl);
      const canFileTransfer = specificMatches.some((m) => m.policy.canFileTransfer);
      const canClipboard = specificMatches.some((m) => m.policy.canClipboard);
      const canAudio = specificMatches.some((m) => m.policy.canAudio);
      const canRestart = specificMatches.some((m) => m.policy.canRestart);
      const requireApproval = specificMatches.every((m) => m.policy.requireApproval);
      const permissionLevel =
        canControl && canFileTransfer && canClipboard && canAudio && canRestart
          ? 'full'
          : canControl
            ? best.policy.permissionLevel === 'full'
              ? 'full'
              : 'rw'
            : 'ro';
      effectivePolicy = {
        ...best.policy,
        permissionLevel,
        canControl,
        canFileTransfer,
        canClipboard,
        canAudio,
        canRestart,
        requireApproval,
      };
    }
  } else if (wildcardPolicy) {
    effectivePolicy = wildcardPolicy;
    effectiveGroup = allDevicesGroup;
    matchedGroups = allDevicesGroup ? [allDevicesGroup] : [];
  }

  if (!effectivePolicy) {
    if (memberGroups.length === 0) {
      return {
        allowed: false,
        reason:
          'Компьютер не включён в группу компьютеров, а правило для «Все компьютеры» не задано.',
        user,
        device,
        accessGroup,
        deviceGroup: null,
        deviceGroups: [],
        policy: null,
        strategyOptions: null,
      };
    }

    const groupNamesLabel =
      memberGroups.length === 1
        ? `«${memberGroups[0].name}»`
        : memberGroups.map((g) => `«${g.name}»`).join(', ');
    return {
      allowed: false,
      reason: `В матрице нет разрешающей политики между «${accessGroup.name}» и ${groupNamesLabel}.`,
      user,
      device,
      accessGroup,
      deviceGroup: primaryDeviceGroup,
      deviceGroups: memberGroups,
      policy: null,
      strategyOptions: null,
    };
  }

  // Never allow adding a device to a looser group to bypass 2FA on any group it belongs to
  const mfaRequiredGroup =
    memberGroups.find((g) => g.require2fa) ??
    (matchedViaAllDevices && allDevicesGroup?.require2fa ? allDevicesGroup : null);

  if (mfaRequiredGroup && !user.mfaEnabled) {
    return {
      allowed: false,
      reason: `Группа компьютеров «${mfaRequiredGroup.name}» требует 2FA, но у пользователя ${user.username} MFA отключена.`,
      user,
      device,
      accessGroup,
      deviceGroup: effectiveGroup,
      deviceGroups: memberGroups,
      policy: effectivePolicy,
      strategyOptions: null,
    };
  }

  const levelLabel =
    LEVEL_LABELS[effectivePolicy.permissionLevel] ?? effectivePolicy.permissionLevel;
  const targetCodes = matchedViaAllDevices
    ? ALL_DEVICES_GROUP_CODE
    : matchedGroups.map((g) => g.code).join(', ') || ALL_DEVICES_GROUP_CODE;
  const reason = matchedViaAllDevices
    ? `Подключение разрешено правилом «${levelLabel}» через группу «Все компьютеры» (${accessGroup.code} → ${ALL_DEVICES_GROUP_CODE}).`
    : `Подключение разрешено правилом «${levelLabel}» (${accessGroup.code} → ${targetCodes}).`;

  return {
    allowed: true,
    reason,
    user,
    device,
    accessGroup,
    deviceGroup: effectiveGroup,
    deviceGroups: memberGroups,
    policy: effectivePolicy,
    strategyOptions: computeStrategyFromPolicy(effectivePolicy),
  };
}

/**
 * Computes host-level RustDesk baseline strategy options delivered in POST /api/heartbeat.
 */
export function computeDeviceBaselineStrategy(
  device: Pick<PolicyDeviceLike, 'deviceGroupId' | 'deviceGroupIds'> | null,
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

  const memberIds = new Set(getDeviceGroupIds(device));
  const groupPolicies = policies.filter(
    (p) =>
      memberIds.has(p.deviceGroupId) ||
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
