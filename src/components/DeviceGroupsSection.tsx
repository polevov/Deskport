import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Activity,
  ArrowLeftRight,
  Check,
  Copy,
  GitMerge,
  KeyRound,
  MonitorPlay,
  Pencil,
  Plus,
  Power,
  RefreshCw,
  Search,
  Star,
  Trash2,
} from 'lucide-react';
import { api } from '../lib/api.ts';
import { getDeviceGroupIds, isAllDevicesGroup } from '../lib/policy-engine.ts';
import type {
  AccessGroup,
  AccessPolicy,
  Device,
  DeviceGroup,
  DeviceStatus,
  ManagedUser,
} from '../types.ts';
import { ConfirmDialog, Modal } from './Modal.tsx';
import { ListAutoLoadFooter, useAutoLoadList } from './ListAutoLoad.tsx';

interface DeviceGroupsSectionProps {
  deviceGroups: DeviceGroup[];
  devices: Device[];
  users: ManagedUser[];
  accessGroups: AccessGroup[];
  policies: AccessPolicy[];
  onRefresh: () => Promise<void>;
  onNotify: (msg: string) => void;
  onConnectDevice?: (device: Device) => void;
  externalCreateTrigger?: number;
  peerStatsVersion?: number;
}

const DEVICE_STATUS_META: Record<
  DeviceStatus,
  { label: string; className: string }
> = {
  online: { label: 'В сети', className: 'text-emerald-700' },
  busy: { label: 'Сессия активна', className: 'text-amber-700' },
  offline: { label: 'Не в сети', className: 'text-slate-400' },
};

const OS_OPTIONS = [
  'Windows 11 Pro',
  'Windows Server 2022',
  'Ubuntu 24.04 LTS',
  'Debian 12',
  'macOS 15',
  'Astra Linux 1.8',
];

const ZONE_OPTIONS = [
  ['production', 'production (ЦОД)'],
  ['corp-lan', 'corp-lan (Офис)'],
  ['branch-vpn', 'branch-vpn (Филиалы)'],
  ['dmz', 'dmz (Стенд / DMZ)'],
];

function generateDeviceId() {
  const part = () => String(Math.floor(100 + Math.random() * 900));
  return `${part()} ${part()} ${part()}`;
}

interface DeviceGroupFormState {
  name: string;
  code: string;
  description: string;
  networkZone: string;
  vncPort: string;
  silentMode: boolean;
  require2fa: boolean;
  autoUpdateAgents: boolean;
  unattendedPassword: string;
  clearUnattendedPassword: boolean;
}

const EMPTY_GROUP_FORM: DeviceGroupFormState = {
  name: '',
  code: '',
  description: '',
  networkZone: 'corp-lan',
  vncPort: '5950',
  silentMode: true,
  require2fa: false,
  autoUpdateAgents: false,
  unattendedPassword: '',
  clearUnattendedPassword: false,
};

interface DeviceFormState {
  deviceId: string;
  hostname: string;
  os: string;
  ipAddress: string;
  userFullName: string;
  inventoryNumber: string;
  vncPortOverride: string;
  agentCertFingerprint: string;
  status: DeviceStatus;
  deviceGroupIds: number[];
  assignedUserId: string;
  clientVersion: string;
  tags: string;
  requireApproval: boolean;
  unattendedPassword: string;
  clearUnattendedPassword: boolean;
}

const EMPTY_DEVICE_FORM: DeviceFormState = {
  deviceId: '',
  hostname: '',
  os: 'Windows 11 Pro',
  ipAddress: '192.168.10.10',
  userFullName: '',
  inventoryNumber: '',
  vncPortOverride: '',
  agentCertFingerprint: '',
  status: 'online',
  deviceGroupIds: [],
  assignedUserId: '',
  clientVersion: '2.0.0.1',
  tags: '',
  requireApproval: false,
  unattendedPassword: '',
  clearUnattendedPassword: false,
};

export function DeviceGroupsSection({
  deviceGroups,
  devices,
  users,
  accessGroups,
  policies,
  onRefresh,
  onNotify,
  onConnectDevice,
  externalCreateTrigger,
  peerStatsVersion = 0,
}: DeviceGroupsSectionProps) {
  const [selectedGroupId, setSelectedGroupId] = useState<'all' | 'none' | number>(
    'all'
  );
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState<
    'all' | 'fav' | 'recent' | 'frequent' | DeviceStatus
  >('all');
  const [staleFilter, setStaleFilter] = useState<'all' | '30' | '60' | '90'>('all');
  const [favoriteIds, setFavoriteIds] = useState<Set<number>>(new Set());
  const [visitStats, setVisitStats] = useState<
    Map<number, { visitCount: number; lastVisitedAt: string | null }>
  >(new Map());
  const [favBusyIds, setFavBusyIds] = useState<Set<number>>(new Set());
  const searchInputRef = React.useRef<HTMLInputElement | null>(null);

  const loadPeerStats = useCallback(async () => {
    try {
      const res = await api.getVncPeers();
      const favs = new Set<number>();
      const stats = new Map<number, { visitCount: number; lastVisitedAt: string | null }>();
      for (const peer of res.peers || []) {
        if (peer.isFavorite) favs.add(peer.id);
        stats.set(peer.id, {
          visitCount: peer.visitCount ?? 0,
          lastVisitedAt: peer.lastVisitedAt ?? null,
        });
      }
      setFavoriteIds(favs);
      setVisitStats(stats);
    } catch {
      // keep existing state on transient errors
    }
  }, []);

  useEffect(() => {
    void loadPeerStats();
  }, [loadPeerStats, devices.length, peerStatsVersion]);
  const [diagDevice, setDiagDevice] = useState<Device | null>(null);
  const [diagLoading, setDiagLoading] = useState(false);
  const [diagResult, setDiagResult] = useState<{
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
  } | null>(null);
  const [wolDevice, setWolDevice] = useState<Device | null>(null);
  const [wolMac, setWolMac] = useState('');
  const [wolSaveMac, setWolSaveMac] = useState(true);
  const [wolError, setWolError] = useState<string | null>(null);
  const [selectedDeviceIds, setSelectedDeviceIds] = useState<number[]>([]);
  const [bulkTargetGroupId, setBulkTargetGroupId] = useState('');
  const [copiedId, setCopiedId] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);

  // Device Group Modal
  const [groupModalOpen, setGroupModalOpen] = useState(false);
  const [editingGroup, setEditingGroup] = useState<DeviceGroup | null>(null);
  const [groupForm, setGroupForm] =
    useState<DeviceGroupFormState>(EMPTY_GROUP_FORM);
  const [groupFormError, setGroupFormError] = useState<string | null>(null);
  const [deletingGroup, setDeletingGroup] = useState<DeviceGroup | null>(null);

  // Device Modal
  const [deviceModalOpen, setDeviceModalOpen] = useState(false);
  const [editingDevice, setEditingDevice] = useState<Device | null>(null);
  const [deviceForm, setDeviceForm] =
    useState<DeviceFormState>(EMPTY_DEVICE_FORM);
  const [deviceFormError, setDeviceFormError] = useState<string | null>(null);
  const [deletingDevice, setDeletingDevice] = useState<Device | null>(null);
  const [bulkDeleteConfirmOpen, setBulkDeleteConfirmOpen] = useState(false);
  const [mergeSourceDevice, setMergeSourceDevice] = useState<Device | null>(null);
  const [mergeTargetId, setMergeTargetId] = useState('');
  const [mergeError, setMergeError] = useState<string | null>(null);

  React.useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        searchInputRef.current?.focus();
        searchInputRef.current?.select();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  React.useEffect(() => {
    if (externalCreateTrigger && externalCreateTrigger > 0) {
      openCreateDeviceModal();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [externalCreateTrigger]);

  const groupMap = useMemo(
    () => new Map(deviceGroups.map((g) => [g.id, g])),
    [deviceGroups]
  );

  const allDevicesGroup = useMemo(
    () => deviceGroups.find((g) => isAllDevicesGroup(g)) ?? null,
    [deviceGroups]
  );

  const assignableDeviceGroups = useMemo(
    () => deviceGroups.filter((g) => !isAllDevicesGroup(g)),
    [deviceGroups]
  );

  const userMap = useMemo(
    () => new Map(users.map((u) => [u.id, u])),
    [users]
  );

  const accessGroupMap = useMemo(
    () => new Map(accessGroups.map((g) => [g.id, g])),
    [accessGroups]
  );

  const selectedGroupObj =
    selectedGroupId === 'all'
      ? allDevicesGroup
      : typeof selectedGroupId === 'number'
        ? groupMap.get(selectedGroupId) ?? null
        : null;

  const allowedAccessGroupsForSelected = useMemo(() => {
    if (!selectedGroupObj) return [];
    return policies
      .filter((p) => p.deviceGroupId === selectedGroupObj.id)
      .map((p) => ({
        policy: p,
        accessGroup: accessGroupMap.get(p.accessGroupId),
      }))
      .filter((x) => Boolean(x.accessGroup));
  }, [policies, selectedGroupObj, accessGroupMap]);

  function getOfflineAgeDays(device: Device): number | null {
    if (device.status !== 'offline' || !device.lastSeenAt) return null;
    const ts = new Date(device.lastSeenAt).getTime();
    if (Number.isNaN(ts)) return null;
    const diffDays = Math.floor((Date.now() - ts) / 86_400_000);
    return diffDays >= 0 ? diffDays : 0;
  }

  function formatLastSeenShort(iso: string): string {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    return d.toLocaleDateString('ru-RU', {
      day: '2-digit',
      month: '2-digit',
      year: 'numeric',
    });
  }

  const staleCounts = useMemo(() => {
    const isAllSelected =
      selectedGroupId === 'all' ||
      (selectedGroupObj !== null && isAllDevicesGroup(selectedGroupObj));
    let d30 = 0;
    let d60 = 0;
    let d90 = 0;
    for (const d of devices) {
      const memberIds = getDeviceGroupIds(d);
      if (selectedGroupId === 'none' && memberIds.length > 0) continue;
      if (
        !isAllSelected &&
        typeof selectedGroupId === 'number' &&
        !memberIds.includes(selectedGroupId)
      ) {
        continue;
      }
      const age = getOfflineAgeDays(d);
      if (age === null) continue;
      if (age >= 30) d30 += 1;
      if (age >= 60) d60 += 1;
      if (age >= 90) d90 += 1;
    }
    return { d30, d60, d90 };
  }, [devices, selectedGroupId, selectedGroupObj]);

  const filteredDevices = useMemo(() => {
    const q = search.trim().toLowerCase();
    const qCompact = q.replace(/\s+/g, '');
    const isAllSelected =
      selectedGroupId === 'all' ||
      (selectedGroupObj !== null && isAllDevicesGroup(selectedGroupObj));
    const list = devices.filter((d) => {
      const memberIds = getDeviceGroupIds(d);
      if (selectedGroupId === 'none' && memberIds.length > 0) return false;
      if (
        !isAllSelected &&
        typeof selectedGroupId === 'number' &&
        !memberIds.includes(selectedGroupId)
      ) {
        return false;
      }
      if (statusFilter === 'fav') {
        if (!favoriteIds.has(d.id)) return false;
      } else if (statusFilter === 'recent') {
        if (!visitStats.get(d.id)?.lastVisitedAt) return false;
      } else if (statusFilter === 'frequent') {
        if ((visitStats.get(d.id)?.visitCount ?? 0) <= 0) return false;
      } else if (statusFilter !== 'all' && d.status !== statusFilter) {
        return false;
      }
      if (staleFilter !== 'all') {
        const age = getOfflineAgeDays(d);
        if (age === null || age < Number(staleFilter)) return false;
      }
      if (!q) return true;
      const assignedUser = d.assignedUserId ? userMap.get(d.assignedUserId) : undefined;
      const groupMatch = memberIds.some((gid) =>
        (groupMap.get(gid)?.name || '').toLowerCase().includes(q)
      );
      return (
        (d.userFullName || '').toLowerCase().includes(q) ||
        (assignedUser?.fullName || '').toLowerCase().includes(q) ||
        (d.inventoryNumber || '').toLowerCase().includes(q) ||
        d.ipAddress.toLowerCase().includes(q) ||
        d.hostname.toLowerCase().includes(q) ||
        d.deviceId.toLowerCase().includes(q) ||
        (qCompact.length > 0 && d.deviceId.replace(/\s+/g, '').toLowerCase().includes(qCompact)) ||
        d.os.toLowerCase().includes(q) ||
        d.tags.toLowerCase().includes(q) ||
        (d.hardwareUuid || '').toLowerCase().includes(q) ||
        (d.macAddresses || '').toLowerCase().includes(q) ||
        groupMatch
      );
    });

    if (statusFilter === 'recent') {
      list.sort((a, b) => {
        const ta = visitStats.get(a.id)?.lastVisitedAt
          ? new Date(visitStats.get(a.id)!.lastVisitedAt!).getTime()
          : 0;
        const tb = visitStats.get(b.id)?.lastVisitedAt
          ? new Date(visitStats.get(b.id)!.lastVisitedAt!).getTime()
          : 0;
        return tb - ta;
      });
    } else if (statusFilter === 'frequent') {
      list.sort((a, b) => {
        const ca = visitStats.get(a.id)?.visitCount ?? 0;
        const cb = visitStats.get(b.id)?.visitCount ?? 0;
        if (cb !== ca) return cb - ca;
        const ta = visitStats.get(a.id)?.lastVisitedAt
          ? new Date(visitStats.get(a.id)!.lastVisitedAt!).getTime()
          : 0;
        const tb = visitStats.get(b.id)?.lastVisitedAt
          ? new Date(visitStats.get(b.id)!.lastVisitedAt!).getTime()
          : 0;
        return tb - ta;
      });
    } else if (staleFilter !== 'all') {
      list.sort(
        (a, b) =>
          new Date(a.lastSeenAt).getTime() - new Date(b.lastSeenAt).getTime()
      );
    }
    return list;
  }, [
    devices,
    selectedGroupId,
    selectedGroupObj,
    statusFilter,
    staleFilter,
    favoriteIds,
    visitStats,
    search,
    userMap,
    groupMap,
  ]);

  const devicesList = useAutoLoadList(filteredDevices, {
    pageSize: 50,
    resetKey: `${String(selectedGroupId)}|${statusFilter}|${staleFilter}|${search}`,
  });

  function formatVisitedAt(iso: string | null | undefined): string {
    if (!iso) return '';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    return d.toLocaleString('ru-RU', {
      day: '2-digit',
      month: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    });
  }

  function formatVisitsCount(count: number): string {
    const mod10 = count % 10;
    const mod100 = count % 100;
    if (mod10 === 1 && mod100 !== 11) return `${count} визит`;
    if (mod10 >= 2 && mod10 <= 4 && (mod100 < 10 || mod100 >= 20)) return `${count} визита`;
    return `${count} визитов`;
  }

  async function toggleFavorite(device: Device) {
    if (favBusyIds.has(device.id)) return;
    const prevFav = favoriteIds.has(device.id);
    const nextFav = !prevFav;
    setFavBusyIds((prev) => new Set(prev).add(device.id));
    setFavoriteIds((prev) => {
      const next = new Set(prev);
      if (nextFav) next.add(device.id);
      else next.delete(device.id);
      return next;
    });
    try {
      const res = await api.setPeerFavorite({ deviceId: device.id, favorite: nextFav });
      setFavoriteIds((prev) => {
        const next = new Set(prev);
        if (res.isFavorite) next.add(device.id);
        else next.delete(device.id);
        return next;
      });
      onNotify(
        res.isFavorite
          ? `${device.hostname} добавлен в избранное`
          : `${device.hostname} убран из избранного`
      );
    } catch (err) {
      setFavoriteIds((prev) => {
        const next = new Set(prev);
        if (prevFav) next.add(device.id);
        else next.delete(device.id);
        return next;
      });
      onNotify(
        err instanceof Error ? err.message : 'Не удалось обновить избранное.'
      );
    } finally {
      setFavBusyIds((prev) => {
        const next = new Set(prev);
        next.delete(device.id);
        return next;
      });
    }
  }

  async function handleDiagnose(device: Device) {
    setDiagDevice(device);
    setDiagResult(null);
    setDiagLoading(true);
    try {
      const res = await api.diagnoseDevice(device.id);
      setDiagResult(res);
    } catch (err) {
      setDiagResult({
        hostname: device.hostname,
        ipAddress: device.ipAddress,
        port: device.vncPortOverride ?? 5950,
        reachable: false,
        tcpLatencyMs: 0,
        tlsEnabled: true,
        tlsOk: false,
        tlsProtocol: '',
        certFingerprint: '',
        certStatus: 'skipped',
        clientVersion: device.clientVersion || '',
        error: err instanceof Error ? err.message : 'Ошибка диагностики',
        checkedAt: new Date().toISOString(),
      });
    } finally {
      setDiagLoading(false);
    }
  }

  async function handleWakeSubmit(e?: React.FormEvent, target?: Device) {
    e?.preventDefault();
    const dev = target ?? wolDevice;
    if (!dev) return;
    setBusy(true);
    setWolError(null);
    try {
      const res = await api.wakeDevice(dev.id, {
        ...(wolMac.trim() ? { macAddress: wolMac.trim(), saveMac: wolSaveMac } : {}),
      });
      onNotify(`Пакет Wake-on-LAN отправлен на ${dev.hostname} (${res.mac})`);
      setWolDevice(null);
      setWolMac('');
      if (wolSaveMac && wolMac.trim()) await onRefresh();
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Не удалось отправить Wake-on-LAN';
      if (!target) {
        setWolError(msg);
      } else {
        setWolDevice(dev);
        setWolMac('');
        setWolError(msg);
      }
    } finally {
      setBusy(false);
    }
  }

  function openCreateGroupModal() {
    setEditingGroup(null);
    setGroupForm(EMPTY_GROUP_FORM);
    setGroupFormError(null);
    setGroupModalOpen(true);
  }

  function openEditGroupModal(group: DeviceGroup) {
    setEditingGroup(group);
    setGroupForm({
      name: group.name,
      code: group.code,
      description: group.description,
      networkZone: group.networkZone,
      vncPort: String(group.vncPort || 5950),
      silentMode: group.silentMode ?? true,
      require2fa: group.require2fa,
      autoUpdateAgents: Boolean(group.autoUpdateAgents),
      unattendedPassword: '',
      clearUnattendedPassword: false,
    });
    setGroupFormError(null);
    setGroupModalOpen(true);
  }

  function openCreateDeviceModal() {
    setEditingDevice(null);
    const defaultGroupIds =
      typeof selectedGroupId === 'number' &&
      (!allDevicesGroup || selectedGroupId !== allDevicesGroup.id)
        ? [selectedGroupId]
        : assignableDeviceGroups[0]
          ? [assignableDeviceGroups[0].id]
          : [];
    setDeviceForm({
      ...EMPTY_DEVICE_FORM,
      deviceId: generateDeviceId(),
      deviceGroupIds: defaultGroupIds,
      requireApproval: false,
    });
    setDeviceFormError(null);
    setDeviceModalOpen(true);
  }

  function openEditDeviceModal(device: Device) {
    setEditingDevice(device);
    setDeviceForm({
      deviceId: device.deviceId,
      hostname: device.hostname,
      os: device.os,
      ipAddress: device.ipAddress,
      userFullName: device.userFullName || '',
      inventoryNumber: device.inventoryNumber || '',
      vncPortOverride: device.vncPortOverride ? String(device.vncPortOverride) : '',
      agentCertFingerprint: device.agentCertFingerprint || '',
      status: device.status,
      deviceGroupIds: getDeviceGroupIds(device),
      assignedUserId: device.assignedUserId ? String(device.assignedUserId) : '',
      clientVersion: device.clientVersion,
      tags: device.tags,
      requireApproval: Boolean(device.requireApproval),
      unattendedPassword: '',
      clearUnattendedPassword: false,
    });
    setDeviceFormError(null);
    setDeviceModalOpen(true);
  }

  async function handleGroupSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!groupForm.name.trim() || !groupForm.code.trim()) {
      setGroupFormError('Укажите название и код группы компьютеров.');
      return;
    }
    setBusy(true);
    setGroupFormError(null);
    try {
      const parsedPort = Number(groupForm.vncPort);
      const safeVncPort =
        Number.isInteger(parsedPort) && parsedPort >= 1 && parsedPort <= 65535
          ? parsedPort
          : 5950;
      const basePayload = {
        name: groupForm.name.trim(),
        code: groupForm.code.trim().toUpperCase(),
        description: groupForm.description.trim(),
        networkZone: groupForm.networkZone.trim() || 'corp-lan',
        vncPort: safeVncPort,
        silentMode: groupForm.silentMode,
        relayServer: `direct-lan:${safeVncPort}`,
        require2fa: groupForm.require2fa,
        autoUpdateAgents: groupForm.autoUpdateAgents,
        ...(groupForm.unattendedPassword.trim()
          ? { unattendedPassword: groupForm.unattendedPassword }
          : {}),
      };
      if (editingGroup) {
        await api.updateDeviceGroup(editingGroup.id, {
          ...basePayload,
          ...(groupForm.clearUnattendedPassword
            ? { clearUnattendedPassword: true }
            : {}),
        });
        onNotify(`Группа компьютеров «${basePayload.name}» обновлена`);
      } else {
        const created = await api.createDeviceGroup(basePayload);
        setSelectedGroupId(created.id);
        onNotify(`Группа компьютеров «${basePayload.name}» создана`);
      }
      setGroupModalOpen(false);
      await onRefresh();
    } catch (error) {
      setGroupFormError(
        error instanceof Error ? error.message : 'Ошибка сохранения группы'
      );
    } finally {
      setBusy(false);
    }
  }

  async function handleDeleteGroupConfirm() {
    if (!deletingGroup) return;
    setBusy(true);
    try {
      await api.deleteDeviceGroup(deletingGroup.id);
      if (selectedGroupId === deletingGroup.id) {
        setSelectedGroupId('all');
      }
      onNotify(`Группа компьютеров «${deletingGroup.name}» удалена`);
      setDeletingGroup(null);
      await onRefresh();
    } catch (error) {
      onNotify(error instanceof Error ? error.message : 'Ошибка удаления');
    } finally {
      setBusy(false);
    }
  }

  async function handleDeviceSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!deviceForm.deviceId.trim() || !deviceForm.hostname.trim()) {
      setDeviceFormError('Укажите ID устройства и имя хоста.');
      return;
    }
    setBusy(true);
    setDeviceFormError(null);
    try {
      const overridePortRaw = deviceForm.vncPortOverride.trim();
      let vncPortOverride: number | null = null;
      if (overridePortRaw !== '') {
        const parsedOverride = Number(overridePortRaw);
        if (!Number.isInteger(parsedOverride) || parsedOverride < 1 || parsedOverride > 65535) {
          setDeviceFormError('Порт VNC должен быть числом от 1 до 65535.');
          setBusy(false);
          return;
        }
        vncPortOverride = parsedOverride;
      }
      const payload = {
        deviceId: deviceForm.deviceId.trim(),
        hostname: deviceForm.hostname.trim(),
        os: deviceForm.os.trim() || 'Windows 11 Pro',
        ipAddress: deviceForm.ipAddress.trim() || '192.168.10.10',
        userFullName: deviceForm.userFullName.trim(),
        inventoryNumber: deviceForm.inventoryNumber.trim(),
        vncPortOverride,
        agentCertFingerprint: deviceForm.agentCertFingerprint.trim(),
        status: deviceForm.status,
        deviceGroupId: deviceForm.deviceGroupIds[0] ?? null,
        deviceGroupIds: deviceForm.deviceGroupIds,
        assignedUserId: deviceForm.assignedUserId
          ? Number(deviceForm.assignedUserId)
          : null,
        clientVersion: deviceForm.clientVersion.trim() || '2.0.0.1',
        tags: deviceForm.tags.trim(),
        requireApproval: deviceForm.requireApproval,
        ...(deviceForm.unattendedPassword.trim()
          ? { unattendedPassword: deviceForm.unattendedPassword }
          : {}),
      };
      if (editingDevice) {
        await api.updateDevice(editingDevice.id, {
          ...payload,
          ...(deviceForm.clearUnattendedPassword
            ? { clearUnattendedPassword: true }
            : {}),
        });
        onNotify(`Компьютер ${payload.hostname} обновлён`);
      } else {
        await api.createDevice(payload);
        onNotify(`Компьютер ${payload.hostname} добавлен`);
      }
      setDeviceModalOpen(false);
      await onRefresh();
    } catch (error) {
      setDeviceFormError(
        error instanceof Error ? error.message : 'Ошибка сохранения компьютера'
      );
    } finally {
      setBusy(false);
    }
  }

  async function handleDeleteDeviceConfirm() {
    if (!deletingDevice) return;
    setBusy(true);
    try {
      await api.deleteDevice(deletingDevice.id);
      setSelectedDeviceIds((prev) =>
        prev.filter((id) => id !== deletingDevice.id)
      );
      onNotify(`Компьютер ${deletingDevice.hostname} удалён`);
      setDeletingDevice(null);
      await onRefresh();
    } catch (error) {
      onNotify(error instanceof Error ? error.message : 'Ошибка удаления');
    } finally {
      setBusy(false);
    }
  }

  async function handleBulkMoveDevices() {
    if (selectedDeviceIds.length === 0) return;
    setBusy(true);
    try {
      const targetId =
        bulkTargetGroupId === '' || bulkTargetGroupId === 'none'
          ? null
          : Number(bulkTargetGroupId);
      await api.bulkMoveDevices(selectedDeviceIds, targetId);
      onNotify(
        targetId === null
          ? `Убраны из всех групп: ${selectedDeviceIds.length}`
          : `Перенесено компьютеров: ${selectedDeviceIds.length}`
      );
      setSelectedDeviceIds([]);
      setBulkTargetGroupId('');
      await onRefresh();
    } catch (error) {
      onNotify(error instanceof Error ? error.message : 'Ошибка переноса');
    } finally {
      setBusy(false);
    }
  }

  async function handleBulkAddDevicesToGroup() {
    if (
      selectedDeviceIds.length === 0 ||
      bulkTargetGroupId === '' ||
      bulkTargetGroupId === 'none'
    ) {
      return;
    }
    setBusy(true);
    try {
      const targetId = Number(bulkTargetGroupId);
      await api.bulkAddDevicesToGroup(selectedDeviceIds, targetId);
      onNotify(`Добавлено в группу: ${selectedDeviceIds.length} ПК`);
      setSelectedDeviceIds([]);
      setBulkTargetGroupId('');
      await onRefresh();
    } catch (error) {
      onNotify(error instanceof Error ? error.message : 'Ошибка добавления в группу');
    } finally {
      setBusy(false);
    }
  }

  async function handleBulkRemoveFromCurrentGroup() {
    if (
      selectedDeviceIds.length === 0 ||
      typeof selectedGroupId !== 'number' ||
      (allDevicesGroup && selectedGroupId === allDevicesGroup.id)
    ) {
      return;
    }
    setBusy(true);
    try {
      await api.bulkRemoveDevicesFromGroup(selectedDeviceIds, selectedGroupId);
      onNotify(`Исключено из группы: ${selectedDeviceIds.length} ПК`);
      setSelectedDeviceIds([]);
      await onRefresh();
    } catch (error) {
      onNotify(error instanceof Error ? error.message : 'Ошибка исключения из группы');
    } finally {
      setBusy(false);
    }
  }

  async function handleBulkDeleteConfirm() {
    if (selectedDeviceIds.length === 0) return;
    setBusy(true);
    try {
      const res = await api.bulkDeleteDevices(selectedDeviceIds);
      onNotify(`Удалено компьютеров: ${res.count}`);
      setSelectedDeviceIds([]);
      setBulkDeleteConfirmOpen(false);
      await onRefresh();
    } catch (error) {
      onNotify(error instanceof Error ? error.message : 'Ошибка массового удаления');
    } finally {
      setBusy(false);
    }
  }

  function openMergeModal(device: Device) {
    setMergeSourceDevice(device);
    setMergeError(null);
    // Prefer suggesting an online device with matching hardware UUID or hostname
    const candidates = devices.filter((d) => d.id !== device.id);
    const sameUuid = device.hardwareUuid
      ? candidates.find(
          (d) =>
            d.hardwareUuid &&
            d.hardwareUuid.toLowerCase() === device.hardwareUuid!.toLowerCase()
        )
      : undefined;
    const sameHost = candidates.find(
      (d) =>
        d.hostname.trim().toLowerCase() === device.hostname.trim().toLowerCase() &&
        d.status !== 'offline'
    );
    const suggested = sameUuid ?? sameHost;
    setMergeTargetId(suggested ? String(suggested.id) : '');
  }

  function handleSwapMergeDirection() {
    if (!mergeSourceDevice || !mergeTargetId) return;
    const target = devices.find((d) => d.id === Number(mergeTargetId));
    if (!target) return;
    setMergeSourceDevice(target);
    setMergeTargetId(String(mergeSourceDevice.id));
    setMergeError(null);
  }

  async function handleMergeSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!mergeSourceDevice) return;
    const targetId = Number(mergeTargetId);
    if (!targetId || targetId === mergeSourceDevice.id) {
      setMergeError('Выберите другой компьютер, в который нужно перенести данные.');
      return;
    }
    setBusy(true);
    setMergeError(null);
    try {
      const res = await api.mergeDevices({
        sourceId: mergeSourceDevice.id,
        targetId,
      });
      setSelectedDeviceIds((prev) =>
        prev.filter((id) => id !== mergeSourceDevice.id)
      );
      onNotify(
        `Объединено с ${res.mergedDevice.hostname} (групп: +${res.transferredGroups}, избранного: +${res.transferredFavorites}, сеансов: ${res.transferredSessions})`
      );
      setMergeSourceDevice(null);
      setMergeTargetId('');
      await onRefresh();
    } catch (error) {
      setMergeError(
        error instanceof Error ? error.message : 'Не удалось объединить записи'
      );
    } finally {
      setBusy(false);
    }
  }

  function handleCopyDeviceId(device: Device) {
    navigator.clipboard.writeText(device.deviceId.replace(/\s+/g, ''));
    setCopiedId(device.id);
    setTimeout(() => setCopiedId(null), 1500);
  }

  const allVisibleSelected =
    filteredDevices.length > 0 &&
    filteredDevices.every((d) => selectedDeviceIds.includes(d.id));

  function toggleSelectAll() {
    if (allVisibleSelected) {
      const visible = new Set(filteredDevices.map((d) => d.id));
      setSelectedDeviceIds((prev) => prev.filter((id) => !visible.has(id)));
    } else {
      setSelectedDeviceIds(
        Array.from(
          new Set([...selectedDeviceIds, ...filteredDevices.map((d) => d.id)])
        )
      );
    }
  }

  function toggleOne(id: number) {
    setSelectedDeviceIds((prev) =>
      prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]
    );
  }

  const unassignedCount = devices.filter((d) => getDeviceGroupIds(d).length === 0).length;

  return (
    <div className="overflow-hidden rounded-xl border border-slate-200 bg-white">
      <div className="grid grid-cols-1 divide-y divide-slate-200 lg:grid-cols-12 lg:divide-x lg:divide-y-0">
        {/* Left rail: Computer Groups */}
        <aside className="lg:col-span-4 xl:col-span-3 flex flex-col bg-slate-50/40">
          <div className="flex items-center justify-between border-b border-slate-200 px-4 py-3">
            <span className="text-xs font-semibold text-slate-900">
              Группы компьютеров
            </span>
            <button
              type="button"
              onClick={openCreateGroupModal}
              className="inline-flex h-7 items-center gap-1 rounded-md border border-slate-200 bg-white px-2.5 text-xs font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap shrink-0"
            >
              <Plus className="h-3.5 w-3.5" />
              Группа
            </button>
          </div>

          <div className="max-h-[65vh] overflow-y-auto divide-y divide-slate-100">
            {!allDevicesGroup && (
              <button
                type="button"
                onClick={() => setSelectedGroupId('all')}
                className={`flex w-full items-center justify-between px-4 py-3 text-left text-xs transition-colors ${
                  selectedGroupId === 'all'
                    ? 'bg-[#eef4fb] font-semibold text-[#0c1f38]'
                    : 'text-slate-700 hover:bg-white'
                }`}
              >
                <span>Все компьютеры</span>
                <span className="font-mono text-slate-500 tabular-nums">
                  {devices.length}
                </span>
              </button>
            )}

            {deviceGroups.map((dg) => {
              const isAllGroup = isAllDevicesGroup(dg);
              const isSelected =
                selectedGroupId === dg.id ||
                (isAllGroup && selectedGroupId === 'all');
              const dgDevices = isAllGroup
                ? devices
                : devices.filter((d) => getDeviceGroupIds(d).includes(dg.id));
              const online = dgDevices.filter(
                (d) => d.status === 'online' || d.status === 'busy'
              ).length;
              return (
                <div
                  key={dg.id}
                  onClick={() => setSelectedGroupId(isAllGroup ? 'all' : dg.id)}
                  role="button"
                  tabIndex={0}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      setSelectedGroupId(isAllGroup ? 'all' : dg.id);
                    }
                  }}
                  className={`cursor-pointer px-4 py-3 transition-colors ${
                    isSelected ? 'bg-[#eef4fb]' : 'hover:bg-white'
                  }`}
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div
                        className={`text-xs font-semibold truncate ${
                          isSelected ? 'text-[#0c1f38]' : 'text-slate-900'
                        }`}
                      >
                        {dg.name}
                      </div>
                      <div className="mt-1 flex flex-wrap items-center gap-x-1.5 text-[11px] text-slate-500">
                        <span className="font-mono">{dg.code}</span>
                        <span aria-hidden="true">·</span>
                        <span>{isAllGroup ? 'Все ПК' : dg.networkZone}</span>
                        {dg.hasUnattendedPassword && (
                          <>
                            <span aria-hidden="true">·</span>
                            <span className="inline-flex items-center gap-0.5 font-medium text-emerald-700">
                              <KeyRound className="h-2.5 w-2.5" />
                              Пароль
                            </span>
                          </>
                        )}
                        {dg.require2fa && (
                          <>
                            <span aria-hidden="true">·</span>
                            <span className="font-medium text-amber-700">2FA</span>
                          </>
                        )}
                        {dg.autoUpdateAgents && (
                          <>
                            <span aria-hidden="true">·</span>
                            <span className="font-medium text-[#0052a5]">Автообновл.</span>
                          </>
                        )}
                      </div>
                    </div>
                    <div className="flex shrink-0 items-center gap-1">
                      <span className="font-mono text-[11px] text-slate-500 tabular-nums mr-1">
                        {online}/{dgDevices.length}
                      </span>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          openEditGroupModal(dg);
                        }}
                        aria-label={`Редактировать группу ${dg.name}`}
                        className="flex h-6 w-6 items-center justify-center rounded text-slate-400 hover:bg-white hover:text-slate-900"
                      >
                        <Pencil className="h-3 w-3" />
                      </button>
                      {!isAllGroup && (
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            setDeletingGroup(dg);
                          }}
                          aria-label={`Удалить группу ${dg.name}`}
                          className="flex h-6 w-6 items-center justify-center rounded text-slate-400 hover:bg-red-50 hover:text-red-600"
                        >
                          <Trash2 className="h-3 w-3" />
                        </button>
                      )}
                    </div>
                  </div>
                </div>
              );
            })}

            {unassignedCount > 0 && (
              <button
                type="button"
                onClick={() => setSelectedGroupId('none')}
                className={`flex w-full items-center justify-between px-4 py-3 text-left text-xs transition-colors ${
                  selectedGroupId === 'none'
                    ? 'bg-[#eef4fb] font-semibold text-[#0c1f38]'
                    : 'text-slate-500 hover:bg-white'
                }`}
              >
                <span>Без группы</span>
                <span className="font-mono tabular-nums">{unassignedCount}</span>
              </button>
            )}
          </div>
        </aside>

        {/* Right pane: Computers table */}
        <div className="lg:col-span-8 xl:col-span-9 flex flex-col">
          {/* Selected group metadata strip */}
          {selectedGroupObj && (
            <div className="border-b border-slate-200 bg-slate-50/50 px-5 py-3.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <div className="flex items-center gap-2">
                    <h2 className="text-sm font-semibold text-slate-900">
                      {selectedGroupObj.name}
                    </h2>
                    <span className="font-mono text-xs text-slate-500">
                      {selectedGroupObj.code}
                    </span>
                    {selectedGroupObj.hasUnattendedPassword ? (
                      <span className="inline-flex items-center gap-1 text-xs font-medium text-emerald-700">
                        <KeyRound className="h-3 w-3" />
                        Пароль неконтролируемого доступа задан
                      </span>
                    ) : (
                      <span className="text-xs text-slate-400">
                        Без группового пароля
                      </span>
                    )}
                  </div>
                  <p className="mt-0.5 text-xs text-slate-600">
                    {selectedGroupObj.description || 'Описание не указано'}
                  </p>
                </div>
                <div className="text-xs text-slate-500 font-mono tabular-nums">
                  VNC :{selectedGroupObj.vncPort || 5950}
                  {selectedGroupObj.silentMode ? ' · тихий режим' : ' · с подтверждением'}
                  {selectedGroupObj.require2fa ? ' · Требуется 2FA' : ''}
                  {selectedGroupObj.autoUpdateAgents ? ' · Автообновление агентов' : ''}
                </div>
              </div>
              <div className="mt-2 text-xs text-slate-500">
                Группы доступа с правами на эту группу:{' '}
                {allowedAccessGroupsForSelected.length > 0 ? (
                  <span className="font-medium text-slate-800">
                    {allowedAccessGroupsForSelected
                      .map((item) => item.accessGroup!.name)
                      .join(' · ')}
                  </span>
                ) : (
                  <span className="text-amber-700">
                    Нет назначенных правил доступа
                  </span>
                )}
              </div>
            </div>
          )}

          {/* Toolbar */}
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 px-5 py-3">
            <div className="flex flex-wrap items-center gap-3">
              <div className="relative">
                <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
                <input
                  ref={searchInputRef}
                  type="text"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder="Поиск (Ctrl+K): ФИО, IP, хост, инв. №..."
                  className="h-9 w-72 sm:w-80 rounded-lg border border-slate-200 bg-slate-50 pl-9 pr-3 text-sm text-slate-900 placeholder:text-slate-400 focus:border-[#0052a5] focus:bg-white focus:outline-none"
                />
              </div>

              <div className="flex flex-wrap items-center gap-1 rounded-lg bg-slate-100 p-1">
                {(
                  [
                    ['all', 'Все'],
                    ['fav', 'Избранные'],
                    ['recent', 'Недавние'],
                    ['frequent', 'Частые'],
                    ['online', 'В сети'],
                    ['busy', 'Заняты'],
                    ['offline', 'Не в сети'],
                  ] as const
                ).map(([value, label]) => (
                  <button
                    key={value}
                    type="button"
                    onClick={() => setStatusFilter(value)}
                    className={`rounded-md px-2.5 py-1 text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
                      statusFilter === value
                        ? 'bg-white text-slate-900 shadow-xs'
                        : 'text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>

              <select
                value={staleFilter}
                onChange={(e) =>
                  setStaleFilter(e.target.value as 'all' | '30' | '60' | '90')
                }
                aria-label="Фильтр неактивных компьютеров"
                className={`h-9 rounded-lg border px-2.5 text-xs font-medium focus:border-[#0052a5] focus:outline-none ${
                  staleFilter !== 'all'
                    ? 'border-amber-300 bg-amber-50 text-amber-900'
                    : 'border-slate-200 bg-white text-slate-700'
                }`}
              >
                <option value="all">Любой давности</option>
                <option value="30">
                  Не в сети &gt; 30 дн.{staleCounts.d30 > 0 ? ` (${staleCounts.d30})` : ''}
                </option>
                <option value="60">
                  Не в сети &gt; 60 дн.{staleCounts.d60 > 0 ? ` (${staleCounts.d60})` : ''}
                </option>
                <option value="90">
                  Не в сети &gt; 90 дн.{staleCounts.d90 > 0 ? ` (${staleCounts.d90})` : ''}
                </option>
              </select>
            </div>

            <button
              type="button"
              onClick={openCreateDeviceModal}
              className="inline-flex h-9 items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 text-xs font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap shrink-0"
            >
              <Plus className="h-3.5 w-3.5" />
              Добавить компьютер
            </button>
          </div>

          {/* Bulk Move Bar */}
          {selectedDeviceIds.length > 0 && (
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#c7dcf5] bg-[#eef4fb] px-5 py-2.5">
              <div className="text-xs font-medium text-[#0c1f38] tabular-nums">
                Выбрано компьютеров: {selectedDeviceIds.length}
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <select
                  value={bulkTargetGroupId}
                  onChange={(e) => setBulkTargetGroupId(e.target.value)}
                  aria-label="Группа компьютеров для массового действия"
                  className="h-8 rounded-lg border border-[#c7dcf5] bg-white px-2.5 text-xs text-slate-800 focus:border-[#0052a5] focus:outline-none"
                >
                  <option value="">Выберите группу компьютеров...</option>
                  <option value="none">Убрать из всех групп</option>
                  {assignableDeviceGroups.map((dg) => (
                    <option key={dg.id} value={String(dg.id)}>
                      {dg.name} ({dg.code})
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  disabled={
                    busy || bulkTargetGroupId === '' || bulkTargetGroupId === 'none'
                  }
                  onClick={handleBulkAddDevicesToGroup}
                  className="h-8 rounded-lg bg-[#0052a5] px-3 text-xs font-medium text-white hover:bg-[#003d7d] disabled:opacity-50 whitespace-nowrap shrink-0"
                >
                  Добавить в группу
                </button>
                <button
                  type="button"
                  disabled={busy || bulkTargetGroupId === ''}
                  onClick={handleBulkMoveDevices}
                  title="Заменить все текущие группы выбранных компьютеров на указанную"
                  className="h-8 rounded-lg border border-[#0052a5] bg-white px-3 text-xs font-medium text-[#0052a5] hover:bg-[#f0f6fc] disabled:opacity-50 whitespace-nowrap shrink-0"
                >
                  Перенести
                </button>
                {typeof selectedGroupId === 'number' &&
                  (!allDevicesGroup || selectedGroupId !== allDevicesGroup.id) && (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={handleBulkRemoveFromCurrentGroup}
                      className="h-8 rounded-lg border border-red-200 bg-white px-3 text-xs font-medium text-red-700 hover:bg-red-50 disabled:opacity-50 whitespace-nowrap shrink-0"
                    >
                      Убрать из текущей
                    </button>
                  )}
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => setBulkDeleteConfirmOpen(true)}
                  className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-red-300 bg-white px-3 text-xs font-medium text-red-700 hover:bg-red-50 disabled:opacity-50 whitespace-nowrap shrink-0"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                  Удалить выбранные
                </button>
                <button
                  type="button"
                  onClick={() => setSelectedDeviceIds([])}
                  className="h-8 rounded-lg border border-slate-200 bg-white px-3 text-xs font-medium text-slate-600 hover:bg-slate-50 whitespace-nowrap shrink-0"
                >
                  Сбросить
                </button>
              </div>
            </div>
          )}

          {/* Devices Table */}
          <div ref={devicesList.scrollContainerRef} className="max-h-[65vh] overflow-auto">
            <table className="w-full text-left text-sm">
              <thead className="sticky top-0 z-10 bg-slate-50 shadow-[0_1px_0_0_rgb(226_232_240)]">
                <tr className="text-xs font-medium text-slate-500">
                  <th className="w-10 px-4 py-3">
                    <input
                      type="checkbox"
                      checked={allVisibleSelected}
                      onChange={toggleSelectAll}
                      aria-label="Выбрать все компьютеры"
                      className="h-4 w-4 rounded border-slate-300 text-[#0052a5] focus:ring-[#0052a5]"
                    />
                  </th>
                  <th className="px-4 py-3">Компьютер / Инв. №</th>
                  <th className="px-4 py-3">ID устройства</th>
                  <th className="px-4 py-3">ОС / IP</th>
                  <th className="px-4 py-3">ФИО пользователя / Группа</th>
                  <th className="px-4 py-3">Статус</th>
                  <th className="px-4 py-3 text-right">Действия</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {devicesList.visibleItems.map((device) => {
                  const memberGroups = getDeviceGroupIds(device)
                    .map((gid) => groupMap.get(gid))
                    .filter((g): g is DeviceGroup => Boolean(g));
                  const dg = memberGroups[0];
                  const hasGroupPwd = memberGroups.some((g) => g.hasUnattendedPassword);
                  const assignedUser = device.assignedUserId
                    ? userMap.get(device.assignedUserId)
                    : undefined;
                  const statusMeta = DEVICE_STATUS_META[device.status] ?? {
                    label: device.status,
                    className: 'text-slate-600',
                  };
                  return (
                    <tr
                      key={device.id}
                      className="transition-colors hover:bg-slate-50"
                    >
                      <td className="px-4 py-3">
                        <input
                          type="checkbox"
                          checked={selectedDeviceIds.includes(device.id)}
                          onChange={() => toggleOne(device.id)}
                          aria-label={`Выбрать ${device.hostname}`}
                          className="h-4 w-4 rounded border-slate-300 text-[#0052a5] focus:ring-[#0052a5]"
                        />
                      </td>
                      <td className="px-4 py-3">
                        <div className="flex items-center gap-2 font-medium text-slate-900">
                          <button
                            type="button"
                            disabled={favBusyIds.has(device.id)}
                            onClick={() => void toggleFavorite(device)}
                            title={
                              favoriteIds.has(device.id)
                                ? 'Убрать из избранного'
                                : 'Добавить в избранное'
                            }
                            aria-label={
                              favoriteIds.has(device.id)
                                ? `Убрать ${device.hostname} из избранного`
                                : `Добавить ${device.hostname} в избранное`
                            }
                            aria-pressed={favoriteIds.has(device.id)}
                            className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-md border transition-colors disabled:opacity-60 ${
                              favoriteIds.has(device.id)
                                ? 'border-amber-300 bg-amber-50 text-amber-500 hover:bg-amber-100'
                                : 'border-slate-200 bg-white text-slate-400 hover:border-amber-300 hover:bg-amber-50 hover:text-amber-500'
                            }`}
                          >
                            <Star
                              className="h-3.5 w-3.5"
                              fill={favoriteIds.has(device.id) ? 'currentColor' : 'none'}
                            />
                          </button>
                          <span>{device.hostname}</span>
                        </div>
                        <div className="mt-0.5 pl-9 text-xs text-slate-500">
                          {device.inventoryNumber ? (
                            <span className="font-mono text-slate-700">
                              Инв. № {device.inventoryNumber}
                            </span>
                          ) : (
                            <span>Без инв. №</span>
                          )}
                          {' · '}v{device.clientVersion}
                          {device.lastUpdateStatus === 'error' && (
                            <span
                              className="ml-1.5 font-medium text-red-600"
                              title={device.lastUpdateError || 'Ошибка автообновления агента'}
                            >
                              · Ошибка обновления
                            </span>
                          )}
                          {device.lastUpdateStatus === 'downloading' && (
                            <span className="ml-1.5 font-medium text-[#0052a5]">
                              · Загрузка обновления
                            </span>
                          )}
                          {device.lastUpdateStatus === 'installing' && (
                            <span className="ml-1.5 font-medium text-[#0052a5]">
                              · Установка обновления
                            </span>
                          )}
                          {device.lastUpdateStatus === 'deferred_busy' && (
                            <span
                              className="ml-1.5 font-medium text-amber-700"
                              title="Обновление отложено, так как на ПК активен VNC-сеанс"
                            >
                              · Обновление отложено
                            </span>
                          )}
                          {device.tags ? ` · ${device.tags}` : ''}
                          {(() => {
                            const st = visitStats.get(device.id);
                            if (!st || st.visitCount <= 0) return null;
                            return (
                              <span className="ml-1.5 font-medium text-[#0052a5] tabular-nums">
                                · {formatVisitsCount(st.visitCount)}
                                {st.lastVisitedAt
                                  ? ` (${formatVisitedAt(st.lastVisitedAt)})`
                                  : ''}
                              </span>
                            );
                          })()}
                          {(device.hasUnattendedPassword ||
                            hasGroupPwd ||
                            allDevicesGroup?.hasUnattendedPassword) && (
                            <span className="ml-1.5 font-medium text-emerald-700">
                              ·{' '}
                              {device.hasUnattendedPassword
                                ? 'Свой пароль'
                                : hasGroupPwd
                                  ? 'Пароль группы'
                                  : 'Общий пароль'}
                            </span>
                          )}
                          {(device.requireApproval ||
                            memberGroups.some((g) => !g.silentMode)) && (
                            <span
                              className="ml-1.5 font-medium text-amber-700"
                              title={
                                device.requireApproval
                                  ? 'Для этого компьютера требуется подтверждение пользователя'
                                  : 'Требуется подтверждение пользователя (настройка группы)'
                              }
                            >
                              · С подтверждением
                            </span>
                          )}
                        </div>
                      </td>
                      <td className="px-4 py-3 whitespace-nowrap">
                        <div className="inline-flex items-center gap-1.5">
                          <span className="font-mono text-xs font-medium text-slate-900 tabular-nums">
                            {device.deviceId}
                          </span>
                          <button
                            type="button"
                            onClick={() => handleCopyDeviceId(device)}
                            title="Копировать ID устройства"
                            aria-label={`Копировать ID ${device.hostname}`}
                            className="flex h-6 w-6 items-center justify-center rounded text-slate-400 hover:bg-slate-100 hover:text-slate-700"
                          >
                            {copiedId === device.id ? (
                              <Check className="h-3.5 w-3.5 text-emerald-600" />
                            ) : (
                              <Copy className="h-3.5 w-3.5" />
                            )}
                          </button>
                        </div>
                      </td>
                      <td className="px-4 py-3">
                        <div className="text-xs text-slate-800 whitespace-nowrap">
                          {device.os}
                        </div>
                        <div className="font-mono text-xs text-slate-500 tabular-nums">
                          {device.ipAddress}:{device.vncPortOverride ?? dg?.vncPort ?? 5950}
                          {device.agentCertFingerprint ? ' · TLS' : ''}
                        </div>
                      </td>
                      <td className="px-4 py-3 text-xs">
                        <div className="font-medium text-slate-900">
                          {device.userFullName || assignedUser?.fullName || (
                            <span className="font-normal text-slate-400">
                              ФИО не указано
                            </span>
                          )}
                        </div>
                        <div className="mt-0.5 flex flex-wrap gap-1">
                          {memberGroups.length > 0 ? (
                            memberGroups.map((g) => (
                              <span
                                key={g.id}
                                className="inline-flex items-center rounded border border-slate-200 bg-slate-50 px-1.5 py-0.5 text-[11px] font-medium text-slate-600"
                              >
                                {g.name}
                              </span>
                            ))
                          ) : (
                            <span className="text-slate-400">Без группы</span>
                          )}
                        </div>
                      </td>
                      <td className="px-4 py-3 text-xs whitespace-nowrap">
                        <div className={`font-medium ${statusMeta.className}`}>
                          {statusMeta.label}
                        </div>
                        {device.status === 'offline' && device.lastSeenAt && (() => {
                          const age = getOfflineAgeDays(device);
                          return (
                            <div
                              className={`mt-0.5 text-[11px] tabular-nums ${
                                age !== null && age >= 30
                                  ? 'font-medium text-amber-700'
                                  : 'text-slate-400'
                              }`}
                            >
                              с {formatLastSeenShort(device.lastSeenAt)}
                              {age !== null && age >= 1 ? ` (${age} дн.)` : ''}
                            </div>
                          );
                        })()}
                      </td>
                      <td className="px-4 py-3">
                        <div className="flex items-center justify-end gap-1">
                          {onConnectDevice && (
                            <button
                              type="button"
                              onClick={() => onConnectDevice(device)}
                              title={`Открыть VNC-сессию к ${device.hostname}`}
                              aria-label={`Подключиться к ${device.hostname}`}
                              className="inline-flex h-8 items-center gap-1.5 rounded-md bg-[#0052a5] px-2.5 text-xs font-medium text-white hover:bg-[#003d7d] whitespace-nowrap"
                            >
                              <MonitorPlay className="h-3.5 w-3.5" />
                              VNC
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => void handleDiagnose(device)}
                            title="Проверить связь (TCP/TLS)"
                            aria-label={`Проверить связь ${device.hostname}`}
                            className="flex h-8 w-8 items-center justify-center rounded-md text-slate-500 hover:bg-slate-100 hover:text-sky-700"
                          >
                            <Activity className="h-3.5 w-3.5" />
                          </button>
                          <button
                            type="button"
                            onClick={() => void handleWakeSubmit(undefined, device)}
                            title="Разбудить по сети (Wake-on-LAN)"
                            aria-label={`Разбудить ${device.hostname}`}
                            className="flex h-8 w-8 items-center justify-center rounded-md text-slate-500 hover:bg-slate-100 hover:text-emerald-700"
                          >
                            <Power className="h-3.5 w-3.5" />
                          </button>
                          <button
                            type="button"
                            onClick={() => openMergeModal(device)}
                            title="Объединить или заменить запись (после переустановки ОС)"
                            aria-label={`Объединить ${device.hostname}`}
                            className="flex h-8 w-8 items-center justify-center rounded-md text-slate-500 hover:bg-slate-100 hover:text-[#0052a5]"
                          >
                            <GitMerge className="h-3.5 w-3.5" />
                          </button>
                          <button
                            type="button"
                            onClick={() => openEditDeviceModal(device)}
                            aria-label={`Редактировать ${device.hostname}`}
                            className="flex h-8 w-8 items-center justify-center rounded-md text-slate-500 hover:bg-slate-100 hover:text-slate-900"
                          >
                            <Pencil className="h-3.5 w-3.5" />
                          </button>
                          <button
                            type="button"
                            onClick={() => setDeletingDevice(device)}
                            aria-label={`Удалить ${device.hostname}`}
                            className="flex h-8 w-8 items-center justify-center rounded-md text-slate-500 hover:bg-red-50 hover:text-red-600"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}

                {filteredDevices.length === 0 && (
                  <tr>
                    <td colSpan={7} className="px-6 py-12 text-center">
                      <p className="text-sm font-medium text-slate-900">
                        Компьютеры не найдены
                      </p>
                      <p className="mt-1 text-xs text-slate-500">
                        Добавьте устройство с ID в выбранную группу или измените
                        фильтр.
                      </p>
                      <button
                        type="button"
                        onClick={openCreateDeviceModal}
                        className="mt-4 inline-flex items-center gap-1.5 rounded-lg bg-[#0052a5] px-3.5 py-2 text-xs font-medium text-white hover:bg-[#003d7d]"
                      >
                        <Plus className="h-3.5 w-3.5" />
                        Добавить компьютер
                      </button>
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
            <div ref={devicesList.sentinelRef} className="h-1 w-full" aria-hidden="true" />
          </div>
          <ListAutoLoadFooter
            shown={devicesList.visibleCount}
            total={devicesList.totalCount}
            hasMore={devicesList.hasMore}
            onLoadMore={devicesList.loadMore}
            onShowAll={devicesList.showAll}
            nounLabel="компьютеров"
          />
        </div>
      </div>

      {/* Create / Edit Computer Group Modal */}
      <Modal
        open={groupModalOpen}
        title={
          editingGroup
            ? `Группа компьютеров: ${editingGroup.name}`
            : 'Новая группа компьютеров'
        }
        subtitle="Сетевая зона, порт VNC-агента и политика подключения для узлов"
        onClose={() => setGroupModalOpen(false)}
      >
        <form onSubmit={handleGroupSubmit} className="space-y-4">
          {groupFormError && (
            <div className="rounded-lg border border-red-200 bg-red-50 px-3.5 py-2.5 text-xs text-red-700">
              {groupFormError}
            </div>
          )}

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
            <div className="sm:col-span-2">
              <label className="block text-xs font-medium text-slate-700">
                Название группы компьютеров
              </label>
              <input
                type="text"
                required
                value={groupForm.name}
                onChange={(e) =>
                  setGroupForm((f) => ({ ...f, name: e.target.value }))
                }
                placeholder="Серверы ЦОД (Санкт-Петербург)"
                className="mt-1 h-9 w-full rounded-lg border border-slate-200 px-3 text-sm text-slate-900 focus:border-[#0052a5] focus:outline-none"
              />
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-700">
                Код группы
              </label>
              <input
                type="text"
                required
                disabled={Boolean(editingGroup && isAllDevicesGroup(editingGroup))}
                value={groupForm.code}
                onChange={(e) =>
                  setGroupForm((f) => ({
                    ...f,
                    code: e.target.value.toUpperCase(),
                  }))
                }
                placeholder="DC-SPB-PROD"
                className="mt-1 h-9 w-full rounded-lg border border-slate-200 px-3 font-mono text-sm text-slate-900 focus:border-[#0052a5] focus:outline-none disabled:bg-slate-100 disabled:text-slate-500"
              />
            </div>
          </div>

          <div>
            <label className="block text-xs font-medium text-slate-700">
              Описание
            </label>
            <textarea
              rows={2}
              value={groupForm.description}
              onChange={(e) =>
                setGroupForm((f) => ({ ...f, description: e.target.value }))
              }
              placeholder="Назначение компьютеров, сегмент сети, регламент обслуживания"
              className="mt-1 w-full rounded-lg border border-slate-200 px-3 py-2 text-sm text-slate-900 focus:border-[#0052a5] focus:outline-none"
            />
          </div>

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div>
              <label className="block text-xs font-medium text-slate-700">
                Сетевая зона
              </label>
              <select
                value={groupForm.networkZone}
                onChange={(e) =>
                  setGroupForm((f) => ({ ...f, networkZone: e.target.value }))
                }
                className="mt-1 h-9 w-full rounded-lg border border-slate-200 bg-white px-3 text-sm text-slate-900 focus:border-[#0052a5] focus:outline-none"
              >
                {ZONE_OPTIONS.map(([val, label]) => (
                  <option key={val} value={val}>
                    {label}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-700">
                Порт VNC-агента (TCP)
              </label>
              <input
                type="number"
                min={1}
                max={65535}
                value={groupForm.vncPort}
                onChange={(e) =>
                  setGroupForm((f) => ({ ...f, vncPort: e.target.value }))
                }
                placeholder="5950"
                className="mt-1 h-9 w-full rounded-lg border border-slate-200 px-3 font-mono text-sm text-slate-900 focus:border-[#0052a5] focus:outline-none tabular-nums"
              />
            </div>
          </div>

          <div className="space-y-2 pt-1">
            <label className="flex items-center gap-2.5 text-sm text-slate-700 cursor-pointer">
              <input
                type="checkbox"
                checked={groupForm.silentMode}
                onChange={(e) =>
                  setGroupForm((f) => ({ ...f, silentMode: e.target.checked }))
                }
                className="h-4 w-4 rounded border-slate-300 text-[#0052a5] focus:ring-[#0052a5]"
              />
              <span>
                Тихий режим (по умолчанию; можно требовать подтверждение на отдельном ПК)
              </span>
            </label>

            <label className="flex items-center gap-2.5 text-sm text-slate-700 cursor-pointer">
              <input
                type="checkbox"
                checked={groupForm.require2fa}
                onChange={(e) =>
                  setGroupForm((f) => ({ ...f, require2fa: e.target.checked }))
                }
                className="h-4 w-4 rounded border-slate-300 text-[#0052a5] focus:ring-[#0052a5]"
              />
              <span>Требовать MFA/2FA у пользователя для подключения к узлам группы</span>
            </label>

            <label className="flex items-start gap-2.5 text-sm text-slate-700 cursor-pointer">
              <input
                type="checkbox"
                checked={groupForm.autoUpdateAgents}
                onChange={(e) =>
                  setGroupForm((f) => ({ ...f, autoUpdateAgents: e.target.checked }))
                }
                className="mt-0.5 h-4 w-4 rounded border-slate-300 text-[#0052a5] focus:ring-[#0052a5]"
              />
              <span>
                <span className="block">Автообновление хост-агентов для группы</span>
                <span className="block text-[11px] text-slate-500">
                  Действует при включённом глобальном переключателе в разделе «Настройки»
                </span>
              </span>
            </label>
          </div>

          <div className="rounded-lg border border-slate-200 bg-slate-50/70 p-3.5 space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <label className="block text-xs font-semibold text-slate-800">
                Локальный пароль настроек агента
              </label>
              {editingGroup?.hasUnattendedPassword && (
                <span className="text-[11px] font-medium text-emerald-700">
                  Пароль сохранён
                </span>
              )}
            </div>
            <input
              type="password"
              autoComplete="new-password"
              disabled={groupForm.clearUnattendedPassword}
              value={groupForm.unattendedPassword}
              onChange={(e) =>
                setGroupForm((f) => ({ ...f, unattendedPassword: e.target.value }))
              }
              placeholder={
                editingGroup?.hasUnattendedPassword
                  ? 'Оставьте пустым, чтобы не менять текущий пароль'
                  : 'Пароль администратора для доступа к настройкам агента'
              }
              className="h-9 w-full rounded-lg border border-slate-200 bg-white px-3 text-sm text-slate-900 focus:border-[#0052a5] focus:outline-none disabled:bg-slate-100 disabled:text-slate-400"
            />
            <p className="text-[11px] text-slate-500">
              VNC-сессии авторизуются одноразовыми подписанными билетами (TTL 60 с), а не статическим паролем. Этот пароль защищает только окно локальных настроек агента на рабочей станции.
            </p>
            {editingGroup?.hasUnattendedPassword && (
              <label className="flex items-center gap-2 text-xs text-red-700 cursor-pointer">
                <input
                  type="checkbox"
                  checked={groupForm.clearUnattendedPassword}
                  onChange={(e) =>
                    setGroupForm((f) => ({
                      ...f,
                      clearUnattendedPassword: e.target.checked,
                      ...(e.target.checked ? { unattendedPassword: '' } : {}),
                    }))
                  }
                  className="h-3.5 w-3.5 rounded border-slate-300 text-red-600 focus:ring-red-600"
                />
                <span>Очистить сохранённый пароль группы</span>
              </label>
            )}
          </div>

          <div className="flex items-center justify-end gap-3 border-t border-slate-100 pt-4">
            <button
              type="button"
              onClick={() => setGroupModalOpen(false)}
              className="rounded-lg border border-slate-200 bg-white px-4 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50"
            >
              Отмена
            </button>
            <button
              type="submit"
              disabled={busy}
              className="rounded-lg bg-[#0052a5] px-4 py-2 text-sm font-medium text-white hover:bg-[#003d7d] disabled:opacity-50"
            >
              {busy
                ? 'Сохранение...'
                : editingGroup
                  ? 'Сохранить'
                  : 'Создать группу'}
            </button>
          </div>
        </form>
      </Modal>

      {/* Create / Edit Device Modal */}
      <Modal
        open={deviceModalOpen}
        title={
          editingDevice
            ? `Компьютер: ${editingDevice.hostname}`
            : 'Добавить компьютер'
        }
        subtitle="Регистрация хоста, привязка к группам и правило подтверждения"
        onClose={() => setDeviceModalOpen(false)}
      >
        <form onSubmit={handleDeviceSubmit} className="space-y-4">
          {deviceFormError && (
            <div className="rounded-lg border border-red-200 bg-red-50 px-3.5 py-2.5 text-xs text-red-700">
              {deviceFormError}
            </div>
          )}

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div>
              <label className="block text-xs font-medium text-slate-700">
                Имя компьютера (Hostname)
              </label>
              <input
                type="text"
                required
                value={deviceForm.hostname}
                onChange={(e) =>
                  setDeviceForm((f) => ({ ...f, hostname: e.target.value }))
                }
                placeholder="WS-HR-041"
                className="mt-1 h-9 w-full rounded-lg border border-slate-200 px-3 text-sm text-slate-900 focus:border-[#0052a5] focus:outline-none"
              />
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-700">
                ID устройства
              </label>
              <div className="mt-1 flex items-center gap-1.5">
                <input
                  type="text"
                  required
                  value={deviceForm.deviceId}
                  onChange={(e) =>
                    setDeviceForm((f) => ({ ...f, deviceId: e.target.value }))
                  }
                  placeholder="418 290 614"
                  className="h-9 flex-1 rounded-lg border border-slate-200 px-3 font-mono text-sm text-slate-900 focus:border-[#0052a5] focus:outline-none"
                />
                <button
                  type="button"
                  onClick={() =>
                    setDeviceForm((f) => ({
                      ...f,
                      deviceId: generateDeviceId(),
                    }))
                  }
                  title="Сгенерировать ID устройства"
                  className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-slate-200 bg-slate-50 text-slate-600 hover:bg-slate-100"
                >
                  <RefreshCw className="h-3.5 w-3.5" />
                </button>
              </div>
            </div>
          </div>

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div>
              <label className="block text-xs font-medium text-slate-700">
                ФИО пользователя
              </label>
              <input
                type="text"
                value={deviceForm.userFullName}
                onChange={(e) =>
                  setDeviceForm((f) => ({ ...f, userFullName: e.target.value }))
                }
                placeholder="Иванов Иван Иванович"
                className="mt-1 h-9 w-full rounded-lg border border-slate-200 px-3 text-sm text-slate-900 focus:border-[#0052a5] focus:outline-none"
              />
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-700">
                Инвентарный номер
              </label>
              <input
                type="text"
                value={deviceForm.inventoryNumber}
                onChange={(e) =>
                  setDeviceForm((f) => ({ ...f, inventoryNumber: e.target.value }))
                }
                placeholder="ИНВ-001234"
                className="mt-1 h-9 w-full rounded-lg border border-slate-200 px-3 font-mono text-sm text-slate-900 focus:border-[#0052a5] focus:outline-none"
              />
            </div>
          </div>

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div>
              <label className="block text-xs font-medium text-slate-700">
                Операционная система
              </label>
              <select
                value={deviceForm.os}
                onChange={(e) =>
                  setDeviceForm((f) => ({ ...f, os: e.target.value }))
                }
                className="mt-1 h-9 w-full rounded-lg border border-slate-200 bg-white px-3 text-sm text-slate-900 focus:border-[#0052a5] focus:outline-none"
              >
                {OS_OPTIONS.map((os) => (
                  <option key={os} value={os}>
                    {os}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-700">
                IP-адрес
              </label>
              <input
                type="text"
                value={deviceForm.ipAddress}
                onChange={(e) =>
                  setDeviceForm((f) => ({ ...f, ipAddress: e.target.value }))
                }
                placeholder="10.10.4.115"
                className="mt-1 h-9 w-full rounded-lg border border-slate-200 px-3 font-mono text-sm text-slate-900 focus:border-[#0052a5] focus:outline-none"
              />
            </div>
          </div>

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div>
              <div className="flex items-center justify-between gap-2">
                <label className="block text-xs font-medium text-slate-700">
                  Группы компьютеров
                </label>
                <span className="text-[11px] text-slate-400 tabular-nums">
                  {deviceForm.deviceGroupIds.length > 0
                    ? `Выбрано: ${deviceForm.deviceGroupIds.length}`
                    : 'Без группы'}
                </span>
              </div>
              <div className="mt-1 max-h-36 overflow-y-auto rounded-lg border border-slate-200 bg-slate-50/50 p-2 space-y-1">
                {assignableDeviceGroups.length === 0 ? (
                  <div className="px-1 py-1 text-xs text-slate-400">
                    Нет доступных групп
                  </div>
                ) : (
                  assignableDeviceGroups.map((dg) => {
                    const checked = deviceForm.deviceGroupIds.includes(dg.id);
                    return (
                      <label
                        key={dg.id}
                        className={`flex cursor-pointer items-center gap-2 rounded-md px-2 py-1 text-xs transition-colors ${
                          checked
                            ? 'bg-[#eef4fb] font-medium text-[#0c1f38]'
                            : 'text-slate-700 hover:bg-white'
                        }`}
                      >
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={(e) => {
                            const nextChecked = e.target.checked;
                            setDeviceForm((f) => ({
                              ...f,
                              deviceGroupIds: nextChecked
                                ? Array.from(new Set([...f.deviceGroupIds, dg.id]))
                                : f.deviceGroupIds.filter((id) => id !== dg.id),
                            }));
                          }}
                          className="h-3.5 w-3.5 rounded border-slate-300 text-[#0052a5] focus:ring-[#0052a5]"
                        />
                        <span className="truncate">{dg.name}</span>
                        <span className="ml-auto font-mono text-[10px] text-slate-400 shrink-0">
                          {dg.code}
                        </span>
                      </label>
                    );
                  })
                )}
              </div>
            </div>

            <div className="space-y-3">
              <div>
                <label className="block text-xs font-medium text-slate-700">
                  Ответственный пользователь
                </label>
                <select
                  value={deviceForm.assignedUserId}
                  onChange={(e) =>
                    setDeviceForm((f) => ({
                      ...f,
                      assignedUserId: e.target.value,
                    }))
                  }
                  className="mt-1 h-9 w-full rounded-lg border border-slate-200 bg-white px-3 text-sm text-slate-900 focus:border-[#0052a5] focus:outline-none"
                >
                  <option value="">Не закреплён</option>
                  {users.map((u) => (
                    <option key={u.id} value={String(u.id)}>
                      {u.fullName} ({u.username})
                    </option>
                  ))}
                </select>
              </div>

              <label className="flex cursor-pointer items-start gap-2.5 rounded-lg border border-amber-200 bg-amber-50/50 p-2.5 text-xs text-slate-800">
                <input
                  type="checkbox"
                  checked={deviceForm.requireApproval}
                  onChange={(e) =>
                    setDeviceForm((f) => ({
                      ...f,
                      requireApproval: e.target.checked,
                    }))
                  }
                  className="mt-0.5 h-4 w-4 rounded border-slate-300 text-amber-600 focus:ring-amber-600"
                />
                <span>
                  <span className="block font-medium text-slate-900">
                    Запретить доступ без подтверждения
                  </span>
                  <span className="block mt-0.5 text-[11px] text-slate-600">
                    Перед подключением пользователь должен явно разрешить сеанс на этом ПК.
                  </span>
                </span>
              </label>
            </div>
          </div>

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
            <div>
              <label className="block text-xs font-medium text-slate-700">
                Статус
              </label>
              <select
                value={deviceForm.status}
                onChange={(e) =>
                  setDeviceForm((f) => ({
                    ...f,
                    status: e.target.value as DeviceStatus,
                  }))
                }
                className="mt-1 h-9 w-full rounded-lg border border-slate-200 bg-white px-3 text-sm text-slate-900 focus:border-[#0052a5] focus:outline-none"
              >
                <option value="online">В сети</option>
                <option value="busy">Сессия активна</option>
                <option value="offline">Не в сети</option>
              </select>
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-700">
                Версия клиента
              </label>
              <input
                type="text"
                value={deviceForm.clientVersion}
                onChange={(e) =>
                  setDeviceForm((f) => ({
                    ...f,
                    clientVersion: e.target.value,
                  }))
                }
                placeholder="1.3.7"
                className="mt-1 h-9 w-full rounded-lg border border-slate-200 px-3 font-mono text-sm text-slate-900 focus:border-[#0052a5] focus:outline-none"
              />
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-700">
                Теги
              </label>
              <input
                type="text"
                value={deviceForm.tags}
                onChange={(e) =>
                  setDeviceForm((f) => ({ ...f, tags: e.target.value }))
                }
                placeholder="офис, этаж-3"
                className="mt-1 h-9 w-full rounded-lg border border-slate-200 px-3 text-sm text-slate-900 focus:border-[#0052a5] focus:outline-none"
              />
            </div>
          </div>

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
            <div>
              <label className="block text-xs font-medium text-slate-700">
                Порт VNC (переопред.)
              </label>
              <input
                type="number"
                min={1}
                max={65535}
                value={deviceForm.vncPortOverride}
                onChange={(e) =>
                  setDeviceForm((f) => ({ ...f, vncPortOverride: e.target.value }))
                }
                placeholder="Из группы (5950)"
                className="mt-1 h-9 w-full rounded-lg border border-slate-200 px-3 font-mono text-sm text-slate-900 focus:border-[#0052a5] focus:outline-none tabular-nums"
              />
            </div>

            <div className="sm:col-span-2">
              <label className="block text-xs font-medium text-slate-700">
                Отпечаток TLS-сертификата агента (SHA-256, необязательно)
              </label>
              <input
                type="text"
                value={deviceForm.agentCertFingerprint}
                onChange={(e) =>
                  setDeviceForm((f) => ({
                    ...f,
                    agentCertFingerprint: e.target.value,
                  }))
                }
                placeholder="SHA256:... (для pinning внутри LAN)"
                className="mt-1 h-9 w-full rounded-lg border border-slate-200 px-3 font-mono text-xs text-slate-900 focus:border-[#0052a5] focus:outline-none"
              />
            </div>

            {editingDevice &&
              (editingDevice.hardwareUuid || editingDevice.macAddresses) && (
                <div className="sm:col-span-2 rounded-lg border border-slate-200 bg-slate-50 px-3.5 py-2.5 text-xs space-y-1.5">
                  <div className="font-medium text-slate-700">
                    Аппаратные идентификаторы (для автоперепривязки после переустановки ОС)
                  </div>
                  {editingDevice.hardwareUuid && (
                    <div className="flex flex-wrap items-baseline justify-between gap-2">
                      <span className="text-slate-500">UUID платформы:</span>
                      <span className="font-mono text-[11px] text-slate-800 break-all">
                        {editingDevice.hardwareUuid}
                      </span>
                    </div>
                  )}
                  {editingDevice.macAddresses && (
                    <div className="flex flex-wrap items-baseline justify-between gap-2">
                      <span className="text-slate-500">MAC-адреса:</span>
                      <span className="font-mono text-[11px] text-slate-800 break-all">
                        {editingDevice.macAddresses}
                      </span>
                    </div>
                  )}
                </div>
              )}
          </div>

          <div className="rounded-lg border border-slate-200 bg-slate-50/70 p-3.5 space-y-2">
            <div className="flex items-center justify-between gap-2">
              <label className="block text-xs font-semibold text-slate-800">
                Индивидуальный пароль настроек агента (необязательно)
              </label>
              {editingDevice?.hasUnattendedPassword && (
                <span className="text-[11px] font-medium text-emerald-700">
                  Задан индивидуальный пароль
                </span>
              )}
            </div>
            <input
              type="password"
              autoComplete="new-password"
              disabled={deviceForm.clearUnattendedPassword}
              value={deviceForm.unattendedPassword}
              onChange={(e) =>
                setDeviceForm((f) => ({
                  ...f,
                  unattendedPassword: e.target.value,
                }))
              }
              placeholder={
                editingDevice?.hasUnattendedPassword
                  ? 'Оставьте пустым, чтобы сохранить текущий'
                  : 'Переопределяет пароль группы / «Все компьютеры»'
              }
              className="h-9 w-full rounded-lg border border-slate-200 bg-white px-3 text-sm text-slate-900 focus:border-[#0052a5] focus:outline-none disabled:bg-slate-100 disabled:text-slate-400"
            />
            <p className="text-[11px] text-slate-500">
              Приоритет подстановки: пароль компьютера → пароль группы компьютера → пароль группы «Все компьютеры».
            </p>
            {editingDevice?.hasUnattendedPassword && (
              <label className="flex items-center gap-2 text-xs text-red-700 cursor-pointer">
                <input
                  type="checkbox"
                  checked={deviceForm.clearUnattendedPassword}
                  onChange={(e) =>
                    setDeviceForm((f) => ({
                      ...f,
                      clearUnattendedPassword: e.target.checked,
                      ...(e.target.checked ? { unattendedPassword: '' } : {}),
                    }))
                  }
                  className="h-3.5 w-3.5 rounded border-slate-300 text-red-600 focus:ring-red-600"
                />
                <span>Очистить индивидуальный пароль (использовать пароль группы)</span>
              </label>
            )}
          </div>

          <div className="flex items-center justify-end gap-3 border-t border-slate-100 pt-4">
            <button
              type="button"
              onClick={() => setDeviceModalOpen(false)}
              className="rounded-lg border border-slate-200 bg-white px-4 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50"
            >
              Отмена
            </button>
            <button
              type="submit"
              disabled={busy}
              className="rounded-lg bg-[#0052a5] px-4 py-2 text-sm font-medium text-white hover:bg-[#003d7d] disabled:opacity-50"
            >
              {busy
                ? 'Сохранение...'
                : editingDevice
                  ? 'Сохранить'
                  : 'Добавить компьютер'}
            </button>
          </div>
        </form>
      </Modal>

      <ConfirmDialog
        open={Boolean(deletingGroup)}
        title="Удалить группу компьютеров?"
        description={
          deletingGroup
            ? `Группа «${deletingGroup.name}» и все правила доступа к ней будут удалены. Компьютеры группы останутся в каталоге без привязки к группе.`
            : ''
        }
        busy={busy}
        onCancel={() => setDeletingGroup(null)}
        onConfirm={handleDeleteGroupConfirm}
      />

      <ConfirmDialog
        open={Boolean(deletingDevice)}
        title="Удалить компьютер?"
        description={
          deletingDevice
            ? `Устройство ${deletingDevice.hostname} (ID: ${deletingDevice.deviceId}) будет удалено из консоли.`
            : ''
        }
        busy={busy}
        onCancel={() => setDeletingDevice(null)}
        onConfirm={handleDeleteDeviceConfirm}
      />

      <ConfirmDialog
        open={bulkDeleteConfirmOpen}
        title="Удалить выбранные компьютеры?"
        description={`Будет безвозвратно удалено записей: ${selectedDeviceIds.length}. История прошлых сеансов сохранится в журнале аудита и отчётах активности.`}
        busy={busy}
        onCancel={() => setBulkDeleteConfirmOpen(false)}
        onConfirm={handleBulkDeleteConfirm}
      />

      <Modal
        open={Boolean(mergeSourceDevice)}
        title={
          mergeSourceDevice
            ? `Объединить / заменить: ${mergeSourceDevice.hostname}`
            : 'Объединить записи'
        }
        subtitle="Перенос групп, ФИО, инв. номера, тегов, избранного и истории сеансов с удалением старой записи"
        onClose={() => {
          setMergeSourceDevice(null);
          setMergeTargetId('');
          setMergeError(null);
        }}
      >
        {mergeSourceDevice && (() => {
          const mergeCandidates = devices
            .filter((d) => d.id !== mergeSourceDevice.id)
            .sort((a, b) => {
              const aOnline = a.status !== 'offline' ? 0 : 1;
              const bOnline = b.status !== 'offline' ? 0 : 1;
              if (aOnline !== bOnline) return aOnline - bOnline;
              const aSameHost =
                a.hostname.toLowerCase() === mergeSourceDevice.hostname.toLowerCase()
                  ? 0
                  : 1;
              const bSameHost =
                b.hostname.toLowerCase() === mergeSourceDevice.hostname.toLowerCase()
                  ? 0
                  : 1;
              if (aSameHost !== bSameHost) return aSameHost - bSameHost;
              return a.hostname.localeCompare(b.hostname, 'ru');
            });
          const targetDevice = mergeCandidates.find(
            (d) => String(d.id) === mergeTargetId
          );
          const sourceGroups = getDeviceGroupIds(mergeSourceDevice)
            .map((gid) => groupMap.get(gid)?.name)
            .filter((n): n is string => Boolean(n));
          const targetGroupSet = new Set(
            targetDevice ? getDeviceGroupIds(targetDevice) : []
          );
          const addedGroupNames = getDeviceGroupIds(mergeSourceDevice)
            .filter((gid) => !targetGroupSet.has(gid))
            .map((gid) => groupMap.get(gid)?.name)
            .filter((n): n is string => Boolean(n));

          return (
            <form onSubmit={(e) => void handleMergeSubmit(e)} className="space-y-4">
              {mergeError && (
                <div className="rounded-lg border border-red-200 bg-red-50 px-3.5 py-2.5 text-xs text-red-700">
                  {mergeError}
                </div>
              )}

              <div className="rounded-lg border border-amber-200 bg-amber-50/70 px-3.5 py-2.5 text-xs">
                <div className="text-[11px] font-medium text-amber-800">
                  Исходная запись (будет удалена после переноса)
                </div>
                <div className="mt-1 font-semibold text-slate-900">
                  {mergeSourceDevice.hostname}{' '}
                  <span className="font-mono font-normal text-slate-600">
                    · ID {mergeSourceDevice.deviceId} · {mergeSourceDevice.ipAddress}
                  </span>
                </div>
                <div className="mt-0.5 text-[11px] text-slate-600">
                  {DEVICE_STATUS_META[mergeSourceDevice.status]?.label ?? mergeSourceDevice.status}
                  {mergeSourceDevice.userFullName
                    ? ` · ${mergeSourceDevice.userFullName}`
                    : ''}
                  {mergeSourceDevice.inventoryNumber
                    ? ` · Инв. № ${mergeSourceDevice.inventoryNumber}`
                    : ''}
                  {sourceGroups.length > 0
                    ? ` · Группы: ${sourceGroups.join(', ')}`
                    : ''}
                </div>
              </div>

              <div className="flex justify-center">
                <button
                  type="button"
                  disabled={!targetDevice || busy}
                  onClick={handleSwapMergeDirection}
                  className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 text-xs font-medium text-slate-600 hover:bg-slate-50 disabled:opacity-40"
                >
                  <ArrowLeftRight className="h-3.5 w-3.5" />
                  Поменять местами
                </button>
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-700">
                  Целевая запись (останется в каталоге)
                </label>
                <select
                  required
                  value={mergeTargetId}
                  onChange={(e) => {
                    setMergeTargetId(e.target.value);
                    setMergeError(null);
                  }}
                  className="mt-1 h-9 w-full rounded-lg border border-slate-200 bg-white px-3 text-xs text-slate-900 focus:border-[#0052a5] focus:outline-none"
                >
                  <option value="">Выберите компьютер...</option>
                  {mergeCandidates.map((cand) => (
                    <option key={cand.id} value={String(cand.id)}>
                      {cand.hostname} · ID {cand.deviceId} · {cand.ipAddress} (
                      {DEVICE_STATUS_META[cand.status]?.label ?? cand.status})
                    </option>
                  ))}
                </select>
              </div>

              {targetDevice && (
                <div className="rounded-lg border border-slate-200 bg-slate-50 px-3.5 py-2.5 text-xs space-y-1">
                  <div className="font-medium text-slate-800">
                    Что будет перенесено в {targetDevice.hostname}:
                  </div>
                  <ul className="list-disc pl-4 space-y-0.5 text-slate-600">
                    <li>
                      Группы:{' '}
                      {addedGroupNames.length > 0
                        ? addedGroupNames.join(', ')
                        : 'все уже присутствуют'}
                    </li>
                    {!targetDevice.userFullName && mergeSourceDevice.userFullName && (
                      <li>ФИО: {mergeSourceDevice.userFullName}</li>
                    )}
                    {!targetDevice.inventoryNumber &&
                      mergeSourceDevice.inventoryNumber && (
                        <li>Инв. №: {mergeSourceDevice.inventoryNumber}</li>
                      )}
                    {!targetDevice.requireApproval &&
                      mergeSourceDevice.requireApproval && (
                        <li>Флаг «Требовать подтверждение пользователя»</li>
                      )}
                    <li>Теги, избранное пользователей и ссылки на историю сеансов</li>
                  </ul>
                </div>
              )}

              <div className="flex items-center justify-end gap-2 border-t border-slate-100 pt-3">
                <button
                  type="button"
                  onClick={() => {
                    setMergeSourceDevice(null);
                    setMergeTargetId('');
                    setMergeError(null);
                  }}
                  className="rounded-lg border border-slate-200 bg-white px-4 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50"
                >
                  Отмена
                </button>
                <button
                  type="submit"
                  disabled={busy || !targetDevice}
                  className="rounded-lg bg-[#0052a5] px-4 py-2 text-xs font-medium text-white hover:bg-[#003d7d] disabled:opacity-50"
                >
                  {busy ? 'Объединение...' : 'Объединить и удалить старую'}
                </button>
              </div>
            </form>
          );
        })()}
      </Modal>

      <Modal
        open={Boolean(diagDevice)}
        title={diagDevice ? `Проверка связи: ${diagDevice.hostname}` : 'Проверка связи'}
        subtitle="Реальная проверка TCP-порта, задержки и отпечатка TLS-сертификата агента"
        onClose={() => {
          setDiagDevice(null);
          setDiagResult(null);
        }}
      >
        {diagLoading && (
          <div className="flex items-center justify-center gap-2 py-8 text-sm text-slate-600">
            <RefreshCw className="h-4 w-4 animate-spin text-[#0052a5]" />
            Выполняется проверка TCP/TLS...
          </div>
        )}
        {!diagLoading && diagResult && (
          <div className="space-y-3 text-xs">
            <div className="grid grid-cols-2 gap-3 rounded-lg border border-slate-200 bg-slate-50 p-3.5">
              <div>
                <div className="text-slate-500">Адрес и порт</div>
                <div className="mt-0.5 font-mono font-medium text-slate-900">
                  {diagResult.ipAddress}:{diagResult.port}
                </div>
              </div>
              <div>
                <div className="text-slate-500">Доступность TCP</div>
                <div
                  className={`mt-0.5 font-semibold ${
                    diagResult.reachable ? 'text-emerald-700' : 'text-red-700'
                  }`}
                >
                  {diagResult.reachable
                    ? `Доступен (${diagResult.tcpLatencyMs} мс)`
                    : 'Недоступен'}
                </div>
              </div>
              <div>
                <div className="text-slate-500">TLS-соединение</div>
                <div
                  className={`mt-0.5 font-semibold ${
                    !diagResult.tlsEnabled
                      ? 'text-slate-500'
                      : diagResult.tlsOk
                        ? 'text-emerald-700'
                        : 'text-red-700'
                  }`}
                >
                  {!diagResult.tlsEnabled
                    ? 'Отключено'
                    : diagResult.tlsOk
                      ? `OK (${diagResult.tlsProtocol || 'TLS'})`
                      : 'Ошибка'}
                </div>
              </div>
              <div>
                <div className="text-slate-500">Сертификат</div>
                <div
                  className={`mt-0.5 font-semibold ${
                    diagResult.certStatus === 'matched'
                      ? 'text-emerald-700'
                      : diagResult.certStatus === 'mismatch'
                        ? 'text-red-700'
                        : 'text-amber-700'
                  }`}
                >
                  {diagResult.certStatus === 'matched'
                    ? 'Совпадает'
                    : diagResult.certStatus === 'mismatch'
                      ? 'НЕ СОВПАДАЕТ'
                      : diagResult.certStatus === 'unpinned'
                        ? 'Не закреплён'
                        : 'Пропущен'}
                </div>
              </div>
            </div>

            {diagResult.certFingerprint && (
              <div className="rounded-lg border border-slate-200 bg-white px-3.5 py-2.5">
                <div className="text-[11px] text-slate-500">SHA-256 отпечаток агента</div>
                <div className="mt-1 break-all font-mono text-[11px] text-slate-800">
                  {diagResult.certFingerprint}
                </div>
              </div>
            )}

            {diagResult.error && (
              <div className="rounded-lg border border-red-200 bg-red-50 px-3.5 py-2.5 text-red-700">
                {diagResult.error}
              </div>
            )}

            <div className="flex items-center justify-end gap-2 border-t border-slate-100 pt-3">
              {diagDevice && (
                <button
                  type="button"
                  onClick={() => void handleDiagnose(diagDevice)}
                  className="rounded-lg border border-slate-200 bg-white px-3.5 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50"
                >
                  Повторить
                </button>
              )}
              <button
                type="button"
                onClick={() => {
                  setDiagDevice(null);
                  setDiagResult(null);
                }}
                className="rounded-lg bg-[#0052a5] px-4 py-2 text-xs font-medium text-white hover:bg-[#003d7d]"
              >
                Закрыть
              </button>
            </div>
          </div>
        )}
      </Modal>

      <Modal
        open={Boolean(wolDevice)}
        title={wolDevice ? `Wake-on-LAN: ${wolDevice.hostname}` : 'Wake-on-LAN'}
        subtitle="Отправка UDP Magic Packet (порт 9) для удалённого включения ПК"
        onClose={() => {
          setWolDevice(null);
          setWolError(null);
        }}
      >
        <form onSubmit={(e) => void handleWakeSubmit(e)} className="space-y-4">
          {wolError && (
            <div className="rounded-lg border border-amber-200 bg-amber-50 px-3.5 py-2.5 text-xs text-amber-800">
              {wolError}
            </div>
          )}
          <div>
            <label className="block text-xs font-medium text-slate-700">
              MAC-адрес сетевой карты
            </label>
            <input
              type="text"
              required
              value={wolMac}
              onChange={(e) => setWolMac(e.target.value)}
              placeholder="AA:BB:CC:DD:EE:FF"
              className="mt-1 h-9 w-full rounded-lg border border-slate-200 px-3 font-mono text-sm text-slate-900 focus:border-[#0052a5] focus:outline-none"
            />
          </div>
          <label className="flex items-center gap-2 text-xs text-slate-700 cursor-pointer">
            <input
              type="checkbox"
              checked={wolSaveMac}
              onChange={(e) => setWolSaveMac(e.target.checked)}
              className="h-4 w-4 rounded border-slate-300 text-[#0052a5] focus:ring-[#0052a5]"
            />
            <span>Сохранить MAC-адрес в тегах компьютера (mac=...)</span>
          </label>
          <div className="flex items-center justify-end gap-2 border-t border-slate-100 pt-3">
            <button
              type="button"
              onClick={() => {
                setWolDevice(null);
                setWolError(null);
              }}
              className="rounded-lg border border-slate-200 bg-white px-4 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50"
            >
              Отмена
            </button>
            <button
              type="submit"
              disabled={busy || !wolMac.trim()}
              className="rounded-lg bg-[#0052a5] px-4 py-2 text-xs font-medium text-white hover:bg-[#003d7d] disabled:opacity-50"
            >
              Отправить Magic Packet
            </button>
          </div>
        </form>
      </Modal>
    </div>
  );
}
