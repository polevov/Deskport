import { useEffect, useMemo, useState } from 'react';
import {
  BookOpen,
  Check,
  Copy,
  Download,
  ExternalLink,
  Monitor,
  MonitorPlay,
  Package,
  RefreshCw,
  Server,
  Terminal,
} from 'lucide-react';
import { api } from '../lib/api.ts';
import { AGENT_VERSION, APP_VERSION } from '../lib/version.ts';
import type { DeviceGroup, PocGate, PocGateStatus } from '../types.ts';

interface ClientsSectionProps {
  deviceGroups: DeviceGroup[];
  pocGates: PocGate[];
  onRefresh: () => Promise<void>;
  onNotify: (message: string) => void;
}

type BuildTab = 'server' | 'agent' | 'viewer';
type PlatformKey = 'windows' | 'ubuntu' | 'opensuse';
type ServerPlatformKey = PlatformKey | 'docker';
type ArchKey = 'x64' | 'x32';

interface TargetSpec {
  id: string;
  platform: PlatformKey;
  platformLabel: string;
  arch: ArchKey;
  pkgArch: string;
  packageFormat: string;
  agentArtifact: (version: string) => string;
  viewerArtifact: (version: string) => string;
  viewerPackage?: (version: string) => string;
  configPath: string;
  serviceManager: string;
}

interface ServerTargetSpec {
  id: string;
  platform: ServerPlatformKey;
  platformLabel: string;
  pkgArch: string;
  packageFormat: string;
  artifactFile: (version: string) => string;
  extraArtifact: (version: string) => string;
  configPath: string;
  serviceManager: string;
}

const TARGET_SPECS: TargetSpec[] = [
  {
    id: 'windows-x64',
    platform: 'windows',
    platformLabel: 'Windows',
    arch: 'x64',
    pkgArch: 'x64 (amd64)',
    packageFormat: 'NSIS .exe + .zip',
    agentArtifact: (v) => `windows/deskport-vnc-agent-${v}-windows-x64-setup.exe`,
    viewerArtifact: (v) => `windows/deskport-vnc-viewer-${v}-windows-x64.exe`,
    viewerPackage: (v) => `windows/deskport-vnc-viewer-${v}-windows-x64-setup.exe`,
    configPath: 'C:\\ProgramData\\Deskport\\agent.json',
    serviceManager: 'Служба Windows (DeskportAgent)',
  },
  {
    id: 'windows-x32',
    platform: 'windows',
    platformLabel: 'Windows',
    arch: 'x32',
    pkgArch: 'x32 (386)',
    packageFormat: 'NSIS .exe + .zip',
    agentArtifact: (v) => `windows/deskport-vnc-agent-${v}-windows-x32-setup.exe`,
    viewerArtifact: (v) => `windows/deskport-vnc-viewer-${v}-windows-x32.exe`,
    viewerPackage: (v) => `windows/deskport-vnc-viewer-${v}-windows-x32-setup.exe`,
    configPath: 'C:\\ProgramData\\Deskport\\agent.json',
    serviceManager: 'Служба Windows (DeskportAgent)',
  },
  {
    id: 'ubuntu-x64',
    platform: 'ubuntu',
    platformLabel: 'Linux Ubuntu',
    arch: 'x64',
    pkgArch: 'amd64',
    packageFormat: 'DEB + .tar.gz',
    agentArtifact: (v) => `ubuntu/deskport-agent_${v}_amd64.deb`,
    viewerArtifact: (v) => `ubuntu/deskport-vnc-viewer-${v}-linux-x64`,
    viewerPackage: (v) => `ubuntu/deskport-viewer_${v}_amd64.deb`,
    configPath: '/etc/deskport/agent.json',
    serviceManager: 'systemd (deskport-agent.service)',
  },
  {
    id: 'ubuntu-x32',
    platform: 'ubuntu',
    platformLabel: 'Linux Ubuntu',
    arch: 'x32',
    pkgArch: 'i386',
    packageFormat: 'DEB + .tar.gz',
    agentArtifact: (v) => `ubuntu/deskport-agent_${v}_i386.deb`,
    viewerArtifact: (v) => `ubuntu/deskport-vnc-viewer-${v}-linux-x32`,
    viewerPackage: (v) => `ubuntu/deskport-viewer_${v}_i386.deb`,
    configPath: '/etc/deskport/agent.json',
    serviceManager: 'systemd (deskport-agent.service)',
  },
  {
    id: 'opensuse-x64',
    platform: 'opensuse',
    platformLabel: 'Linux openSUSE',
    arch: 'x64',
    pkgArch: 'x86_64',
    packageFormat: 'RPM + .tar.gz',
    agentArtifact: (v) => `opensuse/deskport-agent-${v}-1.opensuse.x86_64.rpm`,
    viewerArtifact: (v) => `opensuse/deskport-vnc-viewer-${v}-linux-x64`,
    viewerPackage: (v) => `opensuse/deskport-viewer-${v}-1.opensuse.x86_64.rpm`,
    configPath: '/etc/deskport/agent.json',
    serviceManager: 'systemd (deskport-agent.service)',
  },
  {
    id: 'opensuse-x32',
    platform: 'opensuse',
    platformLabel: 'Linux openSUSE',
    arch: 'x32',
    pkgArch: 'i586',
    packageFormat: 'RPM + .tar.gz',
    agentArtifact: (v) => `opensuse/deskport-agent-${v}-1.opensuse.i586.rpm`,
    viewerArtifact: (v) => `opensuse/deskport-vnc-viewer-${v}-linux-x32`,
    viewerPackage: (v) => `opensuse/deskport-viewer-${v}-1.opensuse.i586.rpm`,
    configPath: '/etc/deskport/agent.json',
    serviceManager: 'systemd (deskport-agent.service)',
  },
];

const SERVER_TARGET_SPECS: ServerTargetSpec[] = [
  {
    id: 'docker-x64',
    platform: 'docker',
    platformLabel: 'Docker / Compose (x64)',
    pkgArch: 'linux/amd64',
    packageFormat: 'Docker Image + Compose',
    artifactFile: (v) => `deskport-server:${v}-x64`,
    extraArtifact: () => `server-build/docker-compose.prod.yml`,
    configPath: 'server-build/.env',
    serviceManager: 'Docker Engine (restart: unless-stopped)',
  },
  {
    id: 'ubuntu-x64',
    platform: 'ubuntu',
    platformLabel: 'Linux Ubuntu LTS',
    pkgArch: 'amd64 (x64)',
    packageFormat: 'DEB + .tar.gz',
    artifactFile: (v) => `ubuntu/deskport-server_${v}_amd64.deb`,
    extraArtifact: (v) => `ubuntu/deskport-server-${v}-ubuntu-x64.tar.gz`,
    configPath: '/etc/deskport/server.env',
    serviceManager: 'systemd (deskport-server.service)',
  },
  {
    id: 'opensuse-x64',
    platform: 'opensuse',
    platformLabel: 'Linux openSUSE',
    pkgArch: 'x86_64 (x64)',
    packageFormat: 'RPM + .tar.gz',
    artifactFile: (v) => `opensuse/deskport-server-${v}-1.opensuse.x86_64.rpm`,
    extraArtifact: (v) => `opensuse/deskport-server-${v}-opensuse-x64.tar.gz`,
    configPath: '/etc/deskport/server.env',
    serviceManager: 'systemd (deskport-server.service)',
  },
  {
    id: 'windows-x64',
    platform: 'windows',
    platformLabel: 'Windows Server / 10 / 11',
    pkgArch: 'x64 (amd64)',
    packageFormat: 'NSIS .exe + .zip',
    artifactFile: (v) => `windows/deskport-server-${v}-windows-x64-setup.exe`,
    extraArtifact: (v) => `windows/deskport-server-${v}-windows-x64.zip`,
    configPath: 'C:\\ProgramData\\DeskportServer\\server.env',
    serviceManager: 'Планировщик задач (SYSTEM)',
  },
];

const VNC_ENDPOINTS: Array<{ method: string; path: string; purpose: string }> = [
  {
    method: 'GET',
    path: '/api/vnc/peers',
    purpose: 'Список рабочих станций, разрешённых оператору по Матрице доступа',
  },
  {
    method: 'POST',
    path: '/api/vnc/sessions',
    purpose: 'Выдача одноразового HMAC-SHA256 билета (TTL 60 с) с проверкой RBAC и фиксацией в БД',
  },
  {
    method: 'POST',
    path: '/api/vnc/tickets/verify',
    purpose: 'Атомарное однократное погашение билета хост-агентом при прямом TLS-подключении в LAN',
  },
  {
    method: 'WS',
    path: '/ws/vnc',
    purpose: 'WebSocket-прокси RFB для браузерного просмотра (целевой IP/порт берётся только из БД)',
  },
  {
    method: 'POST',
    path: '/api/vnc/sessions/:id/report',
    purpose: 'Отчёт о состоянии сессии, объёме трафика и обновлении статуса хоста',
  },
  {
    method: 'POST',
    path: '/api/client/heartbeat',
    purpose: 'Регистрация хост-агента, его VNC-порта и SHA-256 отпечатка TLS-сертификата',
  },
];

const GATE_STATUS_META: Record<
  PocGateStatus,
  { label: string; textClass: string }
> = {
  pending: { label: 'В ожидании', textClass: 'text-slate-600' },
  passed: { label: 'Пройдено', textClass: 'text-emerald-700' },
  failed: { label: 'Не пройдено', textClass: 'text-red-700' },
  blocked: { label: 'Заблокировано', textClass: 'text-amber-700' },
};

export function ClientsSection({
  deviceGroups,
  pocGates,
  onRefresh,
  onNotify,
}: ClientsSectionProps) {
  const defaultOrigin =
    typeof window !== 'undefined' && window.location.origin
      ? window.location.origin
      : 'https://deskport.corp.local';

  const [activeTab, setActiveTab] = useState<BuildTab>('server');

  // Shared build config state
  const [selectedPlatform, setSelectedPlatform] = useState<PlatformKey>('windows');
  const [selectedArch, setSelectedArch] = useState<ArchKey>('x64');
  const [buildAllTargets, setBuildAllTargets] = useState(true);
  const [selectedGroupId, setSelectedGroupId] = useState<string>(
    deviceGroups[0] ? String(deviceGroups[0].id) : ''
  );
  const [serverUrl, setServerUrl] = useState(defaultOrigin);
  const [version, setVersion] = useState(AGENT_VERSION);
  const [tags, setTags] = useState('workstation');
  const [incomingOnly, setIncomingOnly] = useState(true);
  const [insecureSkipVerify, setInsecureSkipVerify] = useState(false);

  // Server config state
  const [serverPlatform, setServerPlatform] = useState<ServerPlatformKey>('docker');
  const [serverVersion, setServerVersion] = useState(APP_VERSION);
  const [serverPort, setServerPort] = useState('3000');
  const [sqlHost, setSqlHost] = useState('postgres');
  const [sqlDbName, setSqlDbName] = useState('deskport');
  const [sqlUser, setSqlUser] = useState('deskport_app');
  const [wsProxyEnabled, setWsProxyEnabled] = useState(true);
  const [agentTlsEnabled, setAgentTlsEnabled] = useState(true);

  // Readiness checklist state
  const [gateDrafts, setGateDrafts] = useState<
    Record<string, { status: PocGateStatus; notes: string }>
  >({});
  const [savingGateCode, setSavingGateCode] = useState<string | null>(null);
  const [diagnosing, setDiagnosing] = useState(false);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  useEffect(() => {
    setGateDrafts((prev) => {
      const next: Record<string, { status: PocGateStatus; notes: string }> = {};
      for (const g of pocGates) {
        next[g.code] = prev[g.code] ?? { status: g.status, notes: g.notes };
      }
      return next;
    });
  }, [pocGates]);

  const selectedGroup = useMemo(
    () => deviceGroups.find((g) => String(g.id) === selectedGroupId) ?? null,
    [deviceGroups, selectedGroupId]
  );

  const activeTarget = useMemo(
    () =>
      TARGET_SPECS.find(
        (t) => t.platform === selectedPlatform && t.arch === selectedArch
      ) ?? TARGET_SPECS[0],
    [selectedPlatform, selectedArch]
  );

  const activeServerTarget = useMemo(
    () =>
      SERVER_TARGET_SPECS.find((t) => t.platform === serverPlatform) ??
      SERVER_TARGET_SPECS[0],
    [serverPlatform]
  );

  const safeVersion = version.trim() || AGENT_VERSION;
  const safeServerVersion = serverVersion.trim() || APP_VERSION;
  const vncPort = selectedGroup?.vncPort || 5950;
  const silentMode = selectedGroup?.silentMode ?? true;
  const groupCode = selectedGroup?.code || '';

  const agentConfigJson = useMemo(() => {
    return JSON.stringify(
      {
        serverUrl: serverUrl.trim() || 'https://deskport.corp.local',
        groupCode,
        vncPort,
        silentMode,
        incomingOnly,
        tlsEnabled: true,
        tags: tags.trim(),
        heartbeatIntervalSeconds: 60,
        caCertPath: '',
        insecureSkipVerify,
      },
      null,
      2
    );
  }, [serverUrl, groupCode, vncPort, silentMode, incomingOnly, tags, insecureSkipVerify]);

  const clientDockerCommand = useMemo(() => {
    const targetParam = buildAllTargets ? 'all' : activeTarget.id;
    return [
      `VERSION="${safeVersion}" \\`,
      `TARGETS="${targetParam}" \\`,
      `DEFAULT_SERVER_URL="${serverUrl.trim() || 'https://deskport.corp.local'}" \\`,
      `DEFAULT_VNC_PORT="${vncPort}" \\`,
      ...(groupCode ? [`DEFAULT_GROUP_CODE="${groupCode}" \\`] : []),
      ...(tags.trim() && tags.trim() !== 'workstation' ? [`DEFAULT_TAGS="${tags.trim()}" \\`] : []),
      `DEFAULT_INSECURE_SKIP_VERIFY="${insecureSkipVerify ? 'true' : 'false'}" \\`,
      `docker compose -f client/docker-compose.build.yml run --rm --build client-builder`,
    ].join('\n');
  }, [buildAllTargets, activeTarget.id, safeVersion, serverUrl, vncPort, groupCode, tags, insecureSkipVerify]);

  const agentInstallCommand = useMemo(() => {
    const file = activeTarget.agentArtifact(safeVersion);
    const filename = file.split('/').pop() || file;
    const safeUrl = serverUrl.trim() || defaultOrigin;
    const groupFlag = groupCode ? ` /GROUP="${groupCode}"` : '';
    const groupEnv = groupCode ? ` \\\n  DESKPORT_GROUP_CODE="${groupCode}"` : '';
    const insecureWinFlag = insecureSkipVerify ? ' /INSECURE=1' : ' /INSECURE=0';
    const insecureEnv = ` \\\n  DESKPORT_INSECURE_TLS="${insecureSkipVerify ? '1' : '0'}"`;

    if (selectedPlatform === 'windows') {
      return [
        `# 1. Тихая установка службы DeskportAgent (${selectedArch}) от администратора:`,
        `#    (при запуске без /S откроется мастер с полями сервера, группы, порта и TLS)`,
        `.\\${filename} /S /SERVER="${safeUrl}"${groupFlag} /PORT=${vncPort}${insecureWinFlag}`,
        ``,
        `# 2. Диагностика связи, ID и статуса службы:`,
        `& "$env:ProgramFiles\\Deskport\\deskport-agent.exe" --check-server`,
        `& "$env:ProgramFiles\\Deskport\\deskport-agent.exe" --show-id`,
        `& "$env:ProgramFiles\\Deskport\\deskport-agent.exe" --once`,
        `Get-Service DeskportAgent`,
        `# Журнал агента: C:\\ProgramData\\Deskport\\agent.log`,
      ].join('\n');
    }
    if (selectedPlatform === 'ubuntu') {
      const viewerPkg = activeTarget.viewerPackage
        ? activeTarget.viewerPackage(safeVersion).split('/').pop()
        : `deskport-viewer_${safeVersion}_${activeTarget.pkgArch}.deb`;
      return [
        `# 1. Установка DEB-пакета агента (${activeTarget.pkgArch}) с автоконфигурацией:`,
        `sudo DESKPORT_SERVER_URL="${safeUrl}"${groupEnv} \\`,
        `  DESKPORT_VNC_PORT="${vncPort}"${insecureEnv} \\`,
        `  apt-get install -y ./${filename}`,
        ``,
        `# 2. Проверка связи и службы systemd:`,
        `sudo deskport-agent --check-server`,
        `sudo systemctl status deskport-agent.service --no-pager`,
        ``,
        `# 3. (Опционально) Установка десктопного просмотрщика на этом же ПК:`,
        `sudo DESKPORT_SERVER_URL="${safeUrl}"${insecureEnv} \\`,
        `  apt-get install -y ./${viewerPkg}`,
      ].join('\n');
    }
    const viewerRpm = activeTarget.viewerPackage
      ? activeTarget.viewerPackage(safeVersion).split('/').pop()
      : `deskport-viewer-${safeVersion}-1.opensuse.${activeTarget.pkgArch}.rpm`;
    return [
      `# 1. Установка RPM-пакета агента openSUSE (${activeTarget.pkgArch}) с автоконфигурацией:`,
      `sudo DESKPORT_SERVER_URL="${safeUrl}"${groupEnv} \\`,
      `  DESKPORT_VNC_PORT="${vncPort}"${insecureEnv} \\`,
      `  zypper --no-gpg-checks install -y ./${filename}`,
      ``,
      `# 2. Проверка связи и службы systemd:`,
      `sudo deskport-agent --check-server`,
      `sudo systemctl status deskport-agent.service --no-pager`,
      ``,
      `# 3. (Опционально) Установка десктопного просмотрщика на этом же ПК:`,
      `sudo DESKPORT_SERVER_URL="${safeUrl}"${insecureEnv} \\`,
      `  zypper --no-gpg-checks install -y ./${viewerRpm}`,
    ].join('\n');
  }, [activeTarget, safeVersion, selectedPlatform, selectedArch, serverUrl, defaultOrigin, groupCode, vncPort, insecureSkipVerify]);

  const viewerLaunchCommand = useMemo(() => {
    const safeUrl = serverUrl.trim() || defaultOrigin;
    const bin = selectedPlatform === 'windows' ? `.\\deskport-vnc-viewer-${safeVersion}-windows-${selectedArch}.exe` : `deskport-vnc-viewer`;
    const insecureWinFlag = insecureSkipVerify ? ' /INSECURE=1' : ' /INSECURE=0';
    const insecureEnv = `DESKPORT_INSECURE_TLS="${insecureSkipVerify ? '1' : '0'}"`;
    const insecureCli = insecureSkipVerify ? ' --insecure' : '';
    const installHint =
      selectedPlatform === 'windows'
        ? [
            `# 0. Установка просмотрщика (создаёт ярлыки в меню «Пуск» и на рабочем столе):`,
            `#    Интерактивно — запустите setup.exe; тихое развёртывание:`,
            `.\\deskport-vnc-viewer-${safeVersion}-windows-${selectedArch}-setup.exe /S /SERVER="${safeUrl}"${insecureWinFlag}`,
            `#    Дополнительно: /NODESKTOP=1 /NOSTARTMENU=1`,
            ``,
          ]
        : selectedPlatform === 'ubuntu'
          ? [
              `# 0. Установка пакета (добавляет ярлык «Дескпорт» в меню приложений с параметрами по умолчанию):`,
              `sudo DESKPORT_SERVER_URL="${safeUrl}" ${insecureEnv} \\`,
              `  apt-get install -y ./deskport-viewer_${safeVersion}_${activeTarget.pkgArch}.deb`,
              ``,
            ]
          : selectedPlatform === 'opensuse'
            ? [
                `# 0. Установка пакета (добавляет ярлык «Дескпорт» в меню приложений с параметрами по умолчанию):`,
                `sudo DESKPORT_SERVER_URL="${safeUrl}" ${insecureEnv} \\`,
                `  zypper --no-gpg-checks install -y ./deskport-viewer-${safeVersion}-1.opensuse.${activeTarget.pkgArch}.rpm`,
                ``,
              ]
            : [];
    const linuxMenuHint =
      selectedPlatform === 'windows'
        ? []
        : [
            `# Создать ярлык в меню приложений для portable-бинарника:`,
            `./deskport-vnc-viewer-${safeVersion}-linux-${selectedArch} --install-menu`,
            ``,
          ];

    return [
      ...installHint,
      `# 1. Запуск графического интерфейса (рекомендуется):`,
      `${bin} --gui`,
      `${bin} --version`,
      ``,
      ...linuxMenuHint,
      `# 2. CLI: список доступных рабочих станций:`,
      `${bin} --cli --server "${safeUrl}"${insecureCli} --user operator --list`,
      ``,
      `# 3. CLI: тест прямого TLS 1.3 + одноразовый билет + RFB 3.8 рукопожатия (без окна):`,
      `${bin} --cli --server "${safeUrl}"${insecureCli} --user operator --connect "418 290 614"`,
    ].join('\n');
  }, [selectedPlatform, selectedArch, serverUrl, defaultOrigin, safeVersion, activeTarget.pkgArch, insecureSkipVerify]);

  const serverEnvContent = useMemo(() => {
    return [
      `NODE_ENV=production`,
      `PORT=${serverPort.trim() || '3000'}`,
      `SQL_HOST=${sqlHost.trim() || 'postgres'}`,
      `SQL_DB_NAME=${sqlDbName.trim() || 'deskport'}`,
      `SQL_USER=${sqlUser.trim() || 'deskport_app'}`,
      `SQL_PASSWORD=CHANGE_ME_STRONG_APP_DB_PASSWORD`,
      `ADMIN_USERNAME=`,
      `ADMIN_PASSWORD=`,
      `DESKPORT_TICKET_SECRET=CHANGE_ME_MIN_32_CHARS_RANDOM_SECRET`,
      `VNC_WS_PROXY_ENABLED=${wsProxyEnabled ? 'true' : 'false'}`,
      `VNC_AGENT_TLS=${agentTlsEnabled ? 'true' : 'false'}`,
      `VNC_AGENT_PRELUDE=ticket`,
      `DESKPORT_VAULT_KEY=`,
    ].join('\n');
  }, [serverPort, sqlHost, sqlDbName, sqlUser, wsProxyEnabled, agentTlsEnabled]);

  const serverDockerCommand = useMemo(() => {
    if (serverPlatform === 'docker') {
      return [
        `# Основной способ: запуск сервера Дескпорт (VNC-брокер + WS-прокси + PostgreSQL 16):`,
        `cp server-build/packaging/server.env.example server-build/.env`,
        `# Задайте SQL_PASSWORD и DESKPORT_TICKET_SECRET`,
        `docker compose -f server-build/docker-compose.prod.yml up -d --build`,
      ].join('\n');
    }
    return [
      `VERSION="${safeServerVersion}" \\`,
      `TARGETS="${activeServerTarget.id}" \\`,
      `docker compose -f server-build/docker-compose.build.yml run --rm --build server-builder`,
    ].join('\n');
  }, [serverPlatform, safeServerVersion, activeServerTarget.id]);

  async function handleCopy(key: string, text: string, label: string) {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      onNotify(`${label} скопировано в буфер обмена`);
      setTimeout(() => setCopiedKey((prev) => (prev === key ? null : prev)), 2000);
    } catch {
      onNotify('Не удалось скопировать в буфер обмена');
    }
  }

  function downloadFile(filename: string, content: string, mime: string, message: string) {
    const blob = new Blob([content + '\n'], { type: mime });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
    onNotify(message);
  }

  async function handleSaveGate(gate: PocGate) {
    const draft = gateDrafts[gate.code] ?? {
      status: gate.status,
      notes: gate.notes,
    };
    setSavingGateCode(gate.code);
    try {
      await api.updatePocGate(gate.code, draft);
      onNotify(`Статус ${gate.code} сохранён (${GATE_STATUS_META[draft.status].label})`);
      await onRefresh();
    } catch (error) {
      onNotify(
        error instanceof Error ? error.message : `Не удалось сохранить ${gate.code}`
      );
    } finally {
      setSavingGateCode(null);
    }
  }

  async function handleDiagnose() {
    setDiagnosing(true);
    try {
      const res = await api.diagnosePocGates();
      const summary = [
        `аудит append-only: ${res.checks.appendOnlyActive ? 'да' : 'нет'}`,
        `политик: ${res.checks.policyCount}`,
        `секрет билетов: ${res.checks.ticketSecretConfigured ? 'задан' : 'временный'}`,
        `WS-прокси: ${res.checks.wsProxyEnabled ? 'вкл' : 'выкл'}`,
        `TLS-pinning хостов: ${res.checks.hasTlsPinnedHost ? 'есть' : 'нет'}`,
      ].join(' · ');
      onNotify(`Автопроверка VNC-сервера завершена (${summary})`);
      await onRefresh();
    } catch (error) {
      onNotify(
        error instanceof Error
          ? error.message
          : 'Не удалось выполнить автопроверку сервера'
      );
    } finally {
      setDiagnosing(false);
    }
  }

  const passedCount = pocGates.filter((g) => g.status === 'passed').length;
  const issueCount = pocGates.filter(
    (g) => g.status === 'failed' || g.status === 'blocked'
  ).length;

  return (
    <div className="space-y-6">
      {/* Mode switcher + quick doc links */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="inline-flex flex-wrap gap-1 rounded-xl border border-slate-200 bg-white p-1">
          <button
            type="button"
            onClick={() => setActiveTab('server')}
            className={`inline-flex items-center gap-2 rounded-lg px-4 py-2 text-xs font-medium transition-colors whitespace-nowrap ${
              activeTab === 'server'
                ? 'bg-[#0052a5] text-white'
                : 'text-slate-600 hover:bg-slate-50 hover:text-slate-900'
            }`}
          >
            <Server className="h-3.5 w-3.5" />
            Сервер Дескпорт
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('agent')}
            className={`inline-flex items-center gap-2 rounded-lg px-4 py-2 text-xs font-medium transition-colors whitespace-nowrap ${
              activeTab === 'agent'
                ? 'bg-[#0052a5] text-white'
                : 'text-slate-600 hover:bg-slate-50 hover:text-slate-900'
            }`}
          >
            <Monitor className="h-3.5 w-3.5" />
            Хост-агент (Win / Linux)
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('viewer')}
            className={`inline-flex items-center gap-2 rounded-lg px-4 py-2 text-xs font-medium transition-colors whitespace-nowrap ${
              activeTab === 'viewer'
                ? 'bg-[#0052a5] text-white'
                : 'text-slate-600 hover:bg-slate-50 hover:text-slate-900'
            }`}
          >
            <MonitorPlay className="h-3.5 w-3.5" />
            Просмотрщик оператора
          </button>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <a
            href="/docs/admin-guide.html#clients"
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 text-xs font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap"
          >
            <BookOpen className="h-3.5 w-3.5 text-[#0052a5]" />
            Руководство админа
            <ExternalLink className="h-3 w-3 text-slate-400" />
          </a>
          <a
            href="/docs/user-guide.html"
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 text-xs font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap"
          >
            <BookOpen className="h-3.5 w-3.5 text-slate-500" />
            Инструкция пользователя
            <ExternalLink className="h-3 w-3 text-slate-400" />
          </a>
        </div>
      </div>

      {activeTab === 'server' && (
        <>
          {/* Infrastructure Readiness Checklist */}
          <section className="overflow-hidden rounded-xl border border-slate-200 bg-white">
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 px-5 py-4">
              <div>
                <h2 className="text-sm font-semibold text-slate-900">
                  Чек-лист готовности VNC-контура
                </h2>
                <p className="mt-0.5 text-xs text-slate-500">
                  Контроль подписи одноразовых билетов, WebSocket RFB-прокси, TLS 1.3 и политик доступа внутри LAN
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-3 text-xs">
                <span className="font-mono text-slate-700 tabular-nums whitespace-nowrap">
                  Пройдено: {passedCount} из {pocGates.length || 7}
                </span>
                <span className="text-slate-300" aria-hidden="true">
                  ·
                </span>
                <span
                  className={`font-medium whitespace-nowrap ${
                    pocGates.length > 0 && passedCount === pocGates.length
                      ? 'text-emerald-700'
                      : issueCount > 0
                        ? 'text-red-700'
                        : 'text-amber-700'
                  }`}
                >
                  {pocGates.length > 0 && passedCount === pocGates.length
                    ? 'Готово к эксплуатации'
                    : issueCount > 0
                      ? 'Требуется устранение замечаний'
                      : 'В процессе проверки'}
                </span>
                <button
                  type="button"
                  disabled={diagnosing}
                  onClick={handleDiagnose}
                  className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50 whitespace-nowrap"
                >
                  <RefreshCw className="h-3.5 w-3.5" />
                  {diagnosing ? 'Проверка...' : 'Автопроверка сервера'}
                </button>
              </div>
            </div>

            <div className="overflow-x-auto">
              <table className="w-full text-left text-sm">
                <thead>
                  <tr className="border-b border-slate-100 bg-slate-50/70 text-xs font-medium text-slate-500">
                    <th className="px-5 py-2.5">Код</th>
                    <th className="px-4 py-2.5">Контрольный пункт</th>
                    <th className="px-4 py-2.5">Статус</th>
                    <th className="px-4 py-2.5">Заметка</th>
                    <th className="px-5 py-2.5 text-right">Действие</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {pocGates.map((gate) => {
                    const draft = gateDrafts[gate.code] ?? {
                      status: gate.status,
                      notes: gate.notes,
                    };
                    const isDirty =
                      draft.status !== gate.status || draft.notes !== gate.notes;
                    const meta = GATE_STATUS_META[draft.status];

                    return (
                      <tr key={gate.code} className="hover:bg-slate-50/70">
                        <td className="px-5 py-3 align-top">
                          <div className="font-mono text-xs font-semibold text-slate-900 whitespace-nowrap">
                            {gate.code}
                          </div>
                          <div className="mt-0.5 text-[11px] text-slate-500 whitespace-nowrap">
                            {gate.category}
                          </div>
                        </td>
                        <td className="px-4 py-3 align-top">
                          <div className="text-xs font-medium text-slate-900">
                            {gate.title}
                          </div>
                          <div className="mt-0.5 text-[11px] text-slate-500">
                            <span
                              className={
                                gate.autoVerified
                                  ? 'text-emerald-700'
                                  : 'text-slate-500'
                              }
                            >
                              {gate.autoVerified
                                ? 'Серверная часть готова'
                                : 'Требует проверки в LAN'}
                            </span>
                            {gate.updatedBy && (
                              <>
                                {' · '}
                                <span className="font-mono">{gate.updatedBy}</span>
                              </>
                            )}
                          </div>
                        </td>
                        <td className="px-4 py-3 align-top">
                          <select
                            aria-label={`Статус ${gate.code}`}
                            value={draft.status}
                            onChange={(e) =>
                              setGateDrafts((prev) => ({
                                ...prev,
                                [gate.code]: {
                                  ...draft,
                                  status: e.target.value as PocGateStatus,
                                },
                              }))
                            }
                            className={`h-8 rounded-lg border border-slate-200 bg-white px-2.5 text-xs font-medium focus:border-[#0052a5] focus:outline-none ${meta.textClass}`}
                          >
                            <option value="pending">В ожидании</option>
                            <option value="passed">Пройдено</option>
                            <option value="failed">Не пройдено</option>
                            <option value="blocked">Заблокировано</option>
                          </select>
                        </td>
                        <td className="px-4 py-3 align-top">
                          <input
                            type="text"
                            value={draft.notes}
                            onChange={(e) =>
                              setGateDrafts((prev) => ({
                                ...prev,
                                [gate.code]: {
                                  ...draft,
                                  notes: e.target.value,
                                },
                              }))
                            }
                            placeholder="Результат проверки на стенде..."
                            className="h-8 w-full min-w-52 rounded-lg border border-slate-200 bg-white px-2.5 text-xs text-slate-800 placeholder:text-slate-400 focus:border-[#0052a5] focus:outline-none"
                          />
                        </td>
                        <td className="px-5 py-3 text-right align-top">
                          <button
                            type="button"
                            disabled={!isDirty || savingGateCode === gate.code}
                            onClick={() => handleSaveGate(gate)}
                            className={`h-8 rounded-lg px-3 text-xs font-medium transition-colors whitespace-nowrap ${
                              isDirty
                                ? 'bg-[#0052a5] text-white hover:bg-[#003d7d]'
                                : 'border border-slate-200 bg-white text-slate-400'
                            } disabled:opacity-50`}
                          >
                            {savingGateCode === gate.code ? 'Сохранение...' : 'Сохранить'}
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </section>

          {/* Server Config & Docker Stack */}
          <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
            <section className="rounded-xl border border-slate-200 bg-white p-5 lg:col-span-5">
              <div className="border-b border-slate-100 pb-3.5">
                <h2 className="text-sm font-semibold text-slate-900">
                  Параметры сервера (VNC-брокер + WS-прокси)
                </h2>
                <p className="mt-0.5 text-xs text-slate-500">
                  Внешние службы ретрансляции не используются — консоль и брокер запускаются одним контейнером с PostgreSQL 16.
                </p>
              </div>

              <div className="mt-4 space-y-4">
                <div>
                  <label className="block text-xs font-medium text-slate-700">
                    Формат развёртывания
                  </label>
                  <div className="mt-1.5 grid grid-cols-2 gap-2">
                    {SERVER_TARGET_SPECS.map((item) => (
                      <button
                        key={item.id}
                        type="button"
                        onClick={() => setServerPlatform(item.platform)}
                        className={`rounded-lg border px-3 py-2 text-xs font-medium transition-colors ${
                          serverPlatform === item.platform
                            ? 'border-[#0052a5] bg-[#eef4fb] text-[#0052a5]'
                            : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-50'
                        }`}
                      >
                        {item.platformLabel}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="block text-xs font-medium text-slate-700">
                      Версия релиза
                    </label>
                    <input
                      type="text"
                      value={serverVersion}
                      onChange={(e) => setServerVersion(e.target.value)}
                      className="mt-1 h-9 w-full rounded-lg border border-slate-200 px-3 font-mono text-xs text-slate-900 focus:border-[#0052a5] focus:outline-none"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-slate-700">
                      Порт HTTP / WS
                    </label>
                    <input
                      type="text"
                      value={serverPort}
                      onChange={(e) => setServerPort(e.target.value)}
                      className="mt-1 h-9 w-full rounded-lg border border-slate-200 px-3 font-mono text-xs text-slate-900 focus:border-[#0052a5] focus:outline-none"
                    />
                  </div>
                </div>

                <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                  <div>
                    <label className="block text-xs font-medium text-slate-700">
                      Хост БД
                    </label>
                    <input
                      type="text"
                      value={sqlHost}
                      onChange={(e) => setSqlHost(e.target.value)}
                      className="mt-1 h-9 w-full rounded-lg border border-slate-200 px-3 font-mono text-xs text-slate-900 focus:border-[#0052a5] focus:outline-none"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-slate-700">
                      Имя БД
                    </label>
                    <input
                      type="text"
                      value={sqlDbName}
                      onChange={(e) => setSqlDbName(e.target.value)}
                      className="mt-1 h-9 w-full rounded-lg border border-slate-200 px-3 font-mono text-xs text-slate-900 focus:border-[#0052a5] focus:outline-none"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-slate-700">
                      Пользователь
                    </label>
                    <input
                      type="text"
                      value={sqlUser}
                      onChange={(e) => setSqlUser(e.target.value)}
                      className="mt-1 h-9 w-full rounded-lg border border-slate-200 px-3 font-mono text-xs text-slate-900 focus:border-[#0052a5] focus:outline-none"
                    />
                  </div>
                </div>

                <div className="space-y-2 pt-1">
                  <label className="flex items-center gap-2.5 text-xs text-slate-700 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={wsProxyEnabled}
                      onChange={(e) => setWsProxyEnabled(e.target.checked)}
                      className="h-4 w-4 rounded border-slate-300 text-[#0052a5] focus:ring-[#0052a5]"
                    />
                    <span>Включить WebSocket RFB-прокси (<code className="font-mono">/ws/vnc</code>)</span>
                  </label>
                  <label className="flex items-center gap-2.5 text-xs text-slate-700 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={agentTlsEnabled}
                      onChange={(e) => setAgentTlsEnabled(e.target.checked)}
                      className="h-4 w-4 rounded border-slate-300 text-[#0052a5] focus:ring-[#0052a5]"
                    />
                    <span>Требовать TLS 1.3 до хост-агентов в LAN</span>
                  </label>
                </div>
              </div>
            </section>

            <div className="space-y-5 lg:col-span-7">
              <section className="rounded-xl border border-slate-200 bg-white">
                <div className="flex items-center justify-between gap-3 border-b border-slate-200 px-5 py-3.5">
                  <div className="flex items-center gap-2">
                    <Package className="h-4 w-4 text-[#0052a5]" />
                    <h3 className="text-sm font-semibold text-slate-900">
                      Развёртывание сервера ({activeServerTarget.platformLabel})
                    </h3>
                  </div>
                  <button
                    type="button"
                    onClick={() =>
                      handleCopy('server-docker', serverDockerCommand, 'Команда запуска сервера')
                    }
                    className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50"
                  >
                    {copiedKey === 'server-docker' ? (
                      <Check className="h-3.5 w-3.5 text-emerald-600" />
                    ) : (
                      <Copy className="h-3.5 w-3.5" />
                    )}
                    Копировать
                  </button>
                </div>
                <div className="p-4">
                  <pre className="overflow-x-auto rounded-lg bg-[#0c1f38] p-3.5 font-mono text-xs leading-relaxed text-slate-100">
                    {serverDockerCommand}
                  </pre>
                </div>
              </section>

              <section className="rounded-xl border border-slate-200 bg-white">
                <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 px-5 py-3.5">
                  <div>
                    <h3 className="text-sm font-semibold text-slate-900">
                      Файл окружения <code className="font-mono text-xs">server.env</code>
                    </h3>
                    <p className="text-xs text-slate-500">
                      Путь: <code className="font-mono text-slate-700">{activeServerTarget.configPath}</code>
                    </p>
                  </div>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() =>
                        handleCopy('server-env', serverEnvContent, 'Конфигурация server.env')
                      }
                      className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50"
                    >
                      {copiedKey === 'server-env' ? (
                        <Check className="h-3.5 w-3.5 text-emerald-600" />
                      ) : (
                        <Copy className="h-3.5 w-3.5" />
                      )}
                      Копировать
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        downloadFile(
                          'server.env',
                          serverEnvContent,
                          'text/plain;charset=utf-8',
                          'Файл конфигурации server.env сформирован'
                        )
                      }
                      className="inline-flex items-center gap-1.5 rounded-lg bg-[#0052a5] px-3 py-1 text-xs font-medium text-white hover:bg-[#003d7d]"
                    >
                      <Download className="h-3.5 w-3.5" />
                      Скачать .env
                    </button>
                  </div>
                </div>
                <div className="p-4">
                  <pre className="overflow-x-auto rounded-lg border border-slate-200 bg-slate-50 p-3.5 font-mono text-xs leading-relaxed text-slate-800">
                    {serverEnvContent}
                  </pre>
                </div>
              </section>
            </div>
          </div>

          {/* VNC Broker API Reference */}
          <section className="rounded-xl border border-slate-200 bg-white">
            <div className="border-b border-slate-200 px-5 py-4">
              <h2 className="text-sm font-semibold text-slate-900">
                Протокольные точки VNC-брокера
              </h2>
              <p className="mt-0.5 text-xs text-slate-500">
                Все подключения внутри локальной сети проходят авторизацию через одноразовые подписанные билеты
              </p>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-left text-sm">
                <thead>
                  <tr className="border-b border-slate-100 text-xs font-medium text-slate-500">
                    <th className="px-5 py-2.5">Метод</th>
                    <th className="px-4 py-2.5">Путь</th>
                    <th className="px-5 py-2.5">Назначение</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {VNC_ENDPOINTS.map((ep) => (
                    <tr key={ep.path} className="hover:bg-slate-50">
                      <td className="px-5 py-2.5 font-mono text-xs font-semibold text-[#0052a5] whitespace-nowrap">
                        {ep.method}
                      </td>
                      <td className="px-4 py-2.5 font-mono text-xs text-slate-900 whitespace-nowrap">
                        {ep.path}
                      </td>
                      <td className="px-5 py-2.5 text-xs text-slate-600">
                        {ep.purpose}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        </>
      )}

      {activeTab === 'agent' && (
        <>
          <div className="grid grid-cols-1 divide-y divide-slate-200 rounded-xl border border-slate-200 bg-white md:grid-cols-3 md:divide-x md:divide-y-0">
            <div className="p-5">
              <div className="text-xs font-medium text-slate-500">Режим хоста</div>
              <div className="mt-1.5 text-sm font-semibold text-slate-900">
                Только входящие подключения
              </div>
              <p className="mt-1 text-xs text-slate-500">
                Агент работает фоновой службой без окна исходящих подключений; локальные настройки защищены паролем администратора.
              </p>
            </div>
            <div className="p-5">
              <div className="text-xs font-medium text-slate-500">Транспорт</div>
              <div className="mt-1.5 text-sm font-semibold text-slate-900">
                RFB 3.8 поверх TLS 1.3 (порт {vncPort})
              </div>
              <p className="mt-1 text-xs text-slate-500">
                Прямой обмен внутри локальной сети предприятия без публикации портов в интернет и без сторонних ретрансляторов.
              </p>
            </div>
            <div className="p-5">
              <div className="text-xs font-medium text-slate-500">Авторизация</div>
              <div className="mt-1.5 text-sm font-semibold text-slate-900">
                Одноразовые билеты (TTL 60 с)
              </div>
              <p className="mt-1 text-xs text-slate-500">
                При подключении агент гасит билет в брокере через <code className="font-mono text-slate-700">/api/vnc/tickets/verify</code> и применяет права ввода и буфера.
              </p>
            </div>
          </div>

          <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
            <section className="rounded-xl border border-slate-200 bg-white p-5 lg:col-span-5">
              <div className="border-b border-slate-100 pb-3.5">
                <h2 className="text-sm font-semibold text-slate-900">
                  Сборка и конфигурация хост-агента
                </h2>
                <p className="mt-0.5 text-xs text-slate-500">
                  Статические Go-бинарники собираются в Docker для Windows и Linux (Ubuntu / openSUSE).
                </p>
              </div>

              <div className="mt-4 space-y-4">
                <div>
                  <label className="block text-xs font-medium text-slate-700">
                    Операционная система
                  </label>
                  <div className="mt-1.5 grid grid-cols-3 gap-2">
                    {(
                      [
                        { id: 'windows', label: 'Windows' },
                        { id: 'ubuntu', label: 'Ubuntu' },
                        { id: 'opensuse', label: 'openSUSE' },
                      ] as const
                    ).map((item) => (
                      <button
                        key={item.id}
                        type="button"
                        onClick={() => setSelectedPlatform(item.id)}
                        className={`rounded-lg border px-3 py-2 text-xs font-medium transition-colors ${
                          selectedPlatform === item.id
                            ? 'border-[#0052a5] bg-[#eef4fb] text-[#0052a5]'
                            : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-50'
                        }`}
                      >
                        {item.label}
                      </button>
                    ))}
                  </div>
                </div>

                <div>
                  <label className="block text-xs font-medium text-slate-700">
                    Разрядность
                  </label>
                  <div className="mt-1.5 grid grid-cols-2 gap-2">
                    {(
                      [
                        { id: 'x64', label: 'x64 (64-bit)' },
                        { id: 'x32', label: 'x32 (32-bit)' },
                      ] as const
                    ).map((item) => (
                      <button
                        key={item.id}
                        type="button"
                        onClick={() => setSelectedArch(item.id)}
                        className={`rounded-lg border px-3 py-2 font-mono text-xs font-medium transition-colors ${
                          selectedArch === item.id
                            ? 'border-[#0052a5] bg-[#eef4fb] text-[#0052a5]'
                            : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-50'
                        }`}
                      >
                        {item.label}
                      </button>
                    ))}
                  </div>
                </div>

                <div>
                  <label className="block text-xs font-medium text-slate-700">
                    Группа компьютеров (порт VNC и тихий режим)
                  </label>
                  <select
                    value={selectedGroupId}
                    onChange={(e) => setSelectedGroupId(e.target.value)}
                    className="mt-1 h-9 w-full rounded-lg border border-slate-200 bg-white px-3 text-sm text-slate-900 focus:border-[#0052a5] focus:outline-none"
                  >
                    <option value="">Без привязки к группе (порт 5950)</option>
                    {deviceGroups.map((g) => (
                      <option key={g.id} value={String(g.id)}>
                        {g.name} ({g.code}) · :{g.vncPort || 5950}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                  <div className="sm:col-span-2">
                    <label className="block text-xs font-medium text-slate-700">
                      URL сервера Дескпорт
                    </label>
                    <input
                      type="text"
                      value={serverUrl}
                      onChange={(e) => setServerUrl(e.target.value)}
                      className="mt-1 h-9 w-full rounded-lg border border-slate-200 px-3 font-mono text-xs text-slate-900 focus:border-[#0052a5] focus:outline-none"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-slate-700">
                      Версия
                    </label>
                    <input
                      type="text"
                      value={version}
                      onChange={(e) => setVersion(e.target.value)}
                      className="mt-1 h-9 w-full rounded-lg border border-slate-200 px-3 font-mono text-xs text-slate-900 focus:border-[#0052a5] focus:outline-none"
                    />
                  </div>
                </div>

                <div>
                  <label className="block text-xs font-medium text-slate-700">
                    Теги устройства
                  </label>
                  <input
                    type="text"
                    value={tags}
                    onChange={(e) => setTags(e.target.value)}
                    className="mt-1 h-9 w-full rounded-lg border border-slate-200 px-3 text-xs text-slate-900 focus:border-[#0052a5] focus:outline-none"
                  />
                </div>

                <div className="space-y-2">
                  <label className="flex items-center gap-2.5 text-xs text-slate-700 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={incomingOnly}
                      onChange={(e) => setIncomingOnly(e.target.checked)}
                      className="h-4 w-4 rounded border-slate-300 text-[#0052a5] focus:ring-[#0052a5]"
                    />
                    <span>Усечённый режим (только приём подключений, без окна клиента)</span>
                  </label>
                  <label className="flex items-center gap-2.5 text-xs text-slate-700 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={insecureSkipVerify}
                      onChange={(e) => setInsecureSkipVerify(e.target.checked)}
                      className="h-4 w-4 rounded border-slate-300 text-[#0052a5] focus:ring-[#0052a5]"
                    />
                    <span>
                      Пропускать проверку TLS-сертификата (<code className="font-mono">insecureSkipVerify</code> — для самоподписанного стенда)
                    </span>
                  </label>
                  <label className="flex items-center gap-2.5 text-xs text-slate-700 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={buildAllTargets}
                      onChange={(e) => setBuildAllTargets(e.target.checked)}
                      className="h-4 w-4 rounded border-slate-300 text-[#0052a5] focus:ring-[#0052a5]"
                    />
                    <span>Собирать в Docker сразу все 6 платформ (x32 и x64)</span>
                  </label>
                </div>
              </div>
            </section>

            <div className="space-y-5 lg:col-span-7">
              <section className="rounded-xl border border-slate-200 bg-white">
                <div className="flex items-center justify-between gap-3 border-b border-slate-200 px-5 py-3.5">
                  <div className="flex items-center gap-2">
                    <Package className="h-4 w-4 text-[#0052a5]" />
                    <h3 className="text-sm font-semibold text-slate-900">
                      Сборка агента и просмотрщика в Docker
                    </h3>
                  </div>
                  <button
                    type="button"
                    onClick={() =>
                      handleCopy('agent-docker', clientDockerCommand, 'Команда сборки Docker')
                    }
                    className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50"
                  >
                    {copiedKey === 'agent-docker' ? (
                      <Check className="h-3.5 w-3.5 text-emerald-600" />
                    ) : (
                      <Copy className="h-3.5 w-3.5" />
                    )}
                    Копировать
                  </button>
                </div>
                <div className="p-4">
                  <pre className="overflow-x-auto rounded-lg bg-[#0c1f38] p-3.5 font-mono text-xs leading-relaxed text-slate-100">
                    {clientDockerCommand}
                  </pre>
                </div>
              </section>

              <section className="rounded-xl border border-slate-200 bg-white">
                <div className="flex items-center justify-between gap-3 border-b border-slate-200 px-5 py-3.5">
                  <div className="flex items-center gap-2">
                    <Terminal className="h-4 w-4 text-[#0052a5]" />
                    <h3 className="text-sm font-semibold text-slate-900">
                      Установка на {activeTarget.platformLabel} ({activeTarget.arch})
                    </h3>
                  </div>
                  <button
                    type="button"
                    onClick={() =>
                      handleCopy('agent-install', agentInstallCommand, 'Команды установки')
                    }
                    className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50"
                  >
                    {copiedKey === 'agent-install' ? (
                      <Check className="h-3.5 w-3.5 text-emerald-600" />
                    ) : (
                      <Copy className="h-3.5 w-3.5" />
                    )}
                    Копировать
                  </button>
                </div>
                <div className="p-4">
                  <pre className="overflow-x-auto rounded-lg bg-[#0c1f38] p-3.5 font-mono text-xs leading-relaxed text-slate-100">
                    {agentInstallCommand}
                  </pre>
                </div>
              </section>

              <section className="rounded-xl border border-slate-200 bg-white">
                <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 px-5 py-3.5">
                  <div>
                    <h3 className="text-sm font-semibold text-slate-900">
                      Конфигурация <code className="font-mono text-xs">agent.json</code>
                    </h3>
                    <p className="text-xs text-slate-500">
                      Путь на хосте: <code className="font-mono text-slate-700">{activeTarget.configPath}</code>
                    </p>
                  </div>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() =>
                        handleCopy('agent-json', agentConfigJson, 'Конфигурация agent.json')
                      }
                      className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50"
                    >
                      {copiedKey === 'agent-json' ? (
                        <Check className="h-3.5 w-3.5 text-emerald-600" />
                      ) : (
                        <Copy className="h-3.5 w-3.5" />
                      )}
                      Копировать
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        downloadFile(
                          groupCode ? `agent-${groupCode.toLowerCase()}.json` : 'agent.json',
                          agentConfigJson,
                          'application/json;charset=utf-8',
                          'Файл конфигурации agent.json сформирован'
                        )
                      }
                      className="inline-flex items-center gap-1.5 rounded-lg bg-[#0052a5] px-3 py-1 text-xs font-medium text-white hover:bg-[#003d7d]"
                    >
                      <Download className="h-3.5 w-3.5" />
                      Скачать JSON
                    </button>
                  </div>
                </div>
                <div className="p-4">
                  <pre className="overflow-x-auto rounded-lg border border-slate-200 bg-slate-50 p-3.5 font-mono text-xs leading-relaxed text-slate-800">
                    {agentConfigJson}
                  </pre>
                </div>
              </section>
            </div>
          </div>

          <section className="rounded-xl border border-slate-200 bg-white">
            <div className="border-b border-slate-200 px-5 py-4">
              <h2 className="text-sm font-semibold text-slate-900">
                Матрица артефактов клиента (6 целей)
              </h2>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-left text-sm">
                <thead>
                  <tr className="border-b border-slate-100 text-xs font-medium text-slate-500">
                    <th className="px-5 py-2.5">ОС и архитектура</th>
                    <th className="px-4 py-2.5">Хост-агент</th>
                    <th className="px-4 py-2.5">Просмотрщик оператора</th>
                    <th className="px-5 py-2.5">Служба</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {TARGET_SPECS.map((spec) => (
                    <tr
                      key={spec.id}
                      onClick={() => {
                        setSelectedPlatform(spec.platform);
                        setSelectedArch(spec.arch);
                      }}
                      className={`cursor-pointer transition-colors ${
                        spec.id === activeTarget.id ? 'bg-[#eef4fb]' : 'hover:bg-slate-50'
                      }`}
                    >
                      <td className="px-5 py-3">
                        <div className="font-medium text-slate-900">
                          {spec.platformLabel} · {spec.arch}
                        </div>
                        <div className="font-mono text-xs text-slate-500">{spec.pkgArch}</div>
                      </td>
                      <td className="px-4 py-3 font-mono text-xs text-slate-800">
                        <div>{spec.agentArtifact(safeVersion)}</div>
                        {spec.platform === 'windows' && (
                          <div className="mt-0.5 text-[11px] text-slate-500">
                            portable: windows/deskport-vnc-agent-{safeVersion}-windows-{spec.arch}.exe
                          </div>
                        )}
                      </td>
                      <td className="px-4 py-3 font-mono text-xs text-slate-700">
                        <div>{spec.viewerPackage ? spec.viewerPackage(safeVersion) : spec.viewerArtifact(safeVersion)}</div>
                        {spec.viewerPackage && (
                          <div className="mt-0.5 text-[11px] text-slate-500">
                            portable: {spec.viewerArtifact(safeVersion)}
                          </div>
                        )}
                      </td>
                      <td className="px-5 py-3 text-xs text-slate-600 whitespace-nowrap">
                        {spec.serviceManager}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        </>
      )}

      {activeTab === 'viewer' && (
        <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
          <section className="rounded-xl border border-slate-200 bg-white p-5 lg:col-span-5">
            <h2 className="text-sm font-semibold text-slate-900">
              Два режима работы оператора
            </h2>
            <p className="mt-1 text-xs text-slate-500">
              Операторы используют одну и ту же учётную запись и Матрицу доступа вне зависимости от клиента.
            </p>
            <div className="mt-4 space-y-3 text-xs text-slate-700">
              <div className="rounded-lg border border-slate-200 bg-slate-50 p-3.5">
                <div className="font-semibold text-slate-900">
                  1. Веб-просмотр в консоли (RFB поверх WebSocket)
                </div>
                <p className="mt-1 text-slate-600">
                  Откройте «Группы компьютеров» и нажмите «Подключиться». Сессия идёт через <code className="font-mono">/ws/vnc</code> с проверкой прав на ввод и буфер обмена.
                </p>
              </div>
              <div className="rounded-lg border border-slate-200 bg-slate-50 p-3.5">
                <div className="font-semibold text-slate-900">
                  2. Десктопный клиент оператора (прямой TLS в LAN)
                </div>
                <p className="mt-1 text-slate-600">
                  Кроссплатформенный бинарник <code className="font-mono">deskport-vnc-viewer</code> для Windows и Linux получает одноразовый билет в <code className="font-mono">/api/vnc/sessions</code> и подключается напрямую к порту <code className="font-mono">{vncPort}</code> рабочей станции.
                </p>
              </div>
            </div>
            <div className="mt-4 space-y-3">
              <div>
                <label className="block text-xs font-medium text-slate-700">
                  Платформа оператора
                </label>
                <div className="mt-1.5 grid grid-cols-3 gap-2">
                  {(
                    [
                      { id: 'windows', label: 'Windows' },
                      { id: 'ubuntu', label: 'Ubuntu' },
                      { id: 'opensuse', label: 'openSUSE' },
                    ] as const
                  ).map((item) => (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => setSelectedPlatform(item.id)}
                      className={`rounded-lg border px-3 py-2 text-xs font-medium transition-colors ${
                        selectedPlatform === item.id
                          ? 'border-[#0052a5] bg-[#eef4fb] text-[#0052a5]'
                          : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-50'
                      }`}
                    >
                      {item.label}
                    </button>
                  ))}
                </div>
              </div>
              <label className="flex items-center gap-2.5 text-xs text-slate-700 cursor-pointer">
                <input
                  type="checkbox"
                  checked={insecureSkipVerify}
                  onChange={(e) => setInsecureSkipVerify(e.target.checked)}
                  className="h-4 w-4 rounded border-slate-300 text-[#0052a5] focus:ring-[#0052a5]"
                />
                <span>
                  Пропускать проверку TLS-сертификата (<code className="font-mono">insecureSkipVerify</code>)
                </span>
              </label>
            </div>
          </section>

          <div className="space-y-5 lg:col-span-7">
            <section className="rounded-xl border border-slate-200 bg-white">
              <div className="flex items-center justify-between gap-3 border-b border-slate-200 px-5 py-3.5">
                <div className="flex items-center gap-2">
                  <Terminal className="h-4 w-4 text-[#0052a5]" />
                  <h3 className="text-sm font-semibold text-slate-900">
                    Запуск десктопного просмотрщика оператора
                  </h3>
                </div>
                <button
                  type="button"
                  onClick={() =>
                    handleCopy('viewer-cli', viewerLaunchCommand, 'Команды запуска просмотрщика')
                  }
                  className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50"
                >
                  {copiedKey === 'viewer-cli' ? (
                    <Check className="h-3.5 w-3.5 text-emerald-600" />
                  ) : (
                    <Copy className="h-3.5 w-3.5" />
                  )}
                  Копировать
                </button>
              </div>
              <div className="p-4">
                <pre className="overflow-x-auto rounded-lg bg-[#0c1f38] p-3.5 font-mono text-xs leading-relaxed text-slate-100">
                  {viewerLaunchCommand}
                </pre>
              </div>
            </section>

            <section className="rounded-xl border border-slate-200 bg-white">
              <div className="flex items-center justify-between gap-3 border-b border-slate-200 px-5 py-3.5">
                <div className="flex items-center gap-2">
                  <Package className="h-4 w-4 text-[#0052a5]" />
                  <h3 className="text-sm font-semibold text-slate-900">
                    Сборка артефактов в Docker (агент + просмотрщик)
                  </h3>
                </div>
                <button
                  type="button"
                  onClick={() =>
                    handleCopy('viewer-docker', clientDockerCommand, 'Команда сборки Docker')
                  }
                  className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50"
                >
                  {copiedKey === 'viewer-docker' ? (
                    <Check className="h-3.5 w-3.5 text-emerald-600" />
                  ) : (
                    <Copy className="h-3.5 w-3.5" />
                  )}
                  Копировать
                </button>
              </div>
              <div className="p-4">
                <pre className="overflow-x-auto rounded-lg bg-[#0c1f38] p-3.5 font-mono text-xs leading-relaxed text-slate-100">
                  {clientDockerCommand}
                </pre>
                <p className="mt-2.5 text-xs text-slate-500">
                  Бинарник просмотрщика <code className="font-mono text-slate-700">deskport-vnc-viewer</code> собирается рядом с хост-агентом и сохраняется в каталоге <code className="font-mono text-slate-700">dist-clients/</code> с контрольными суммами <code className="font-mono text-slate-700">SHA256SUMS.txt</code>.
                </p>
              </div>
            </section>
          </div>
        </div>
      )}
    </div>
  );
}
