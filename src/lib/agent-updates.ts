import fs from 'fs';
import path from 'path';
import type { AvailableAgentUpdate, DownloadPlatform } from '../types.ts';

const ALLOWED_PLATFORMS: readonly DownloadPlatform[] = [
  'windows',
  'ubuntu',
  'opensuse',
];

const SAFE_FILENAME_RE = /^[a-zA-Z0-9._-]+$/;
const PLATFORM_AGENT_PACKAGE_RE: Record<DownloadPlatform, RegExp> = {
  windows: /-setup\.exe$/i,
  ubuntu: /\.deb$/i,
  opensuse: /\.rpm$/i,
};
const SHA256_HEX_RE = /^[a-f0-9]{64}$/i;
const SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:\.(\d+))?(?:-[a-zA-Z0-9.-]+)?$/;

export interface AgentUpdateOffer {
  version: string;
  platform: DownloadPlatform;
  arch: 'x64' | 'x32';
  filename: string;
  downloadUrl: string;
  sha256: string;
  sizeBytes: number;
}

interface CacheEntry {
  baseDir: string;
  checkedAt: number;
  items: AvailableAgentUpdate[];
}

const CACHE_TTL_MS = 10_000;
let cachedAgent: CacheEntry | null = null;
let cachedViewer: CacheEntry | null = null;

export function parseSemver(raw: string): [number, number, number, number] | null {
  const m = String(raw || '').trim().match(SEMVER_RE);
  if (!m) return null;
  const major = Number(m[1]);
  const minor = Number(m[2]);
  const patch = Number(m[3]);
  const build = m[4] ? Number(m[4]) : 0;
  if (
    !Number.isSafeInteger(major) ||
    !Number.isSafeInteger(minor) ||
    !Number.isSafeInteger(patch) ||
    !Number.isSafeInteger(build)
  ) {
    return null;
  }
  return [major, minor, patch, build];
}

export function compareSemver(a: string, b: string): number {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return 0;
  for (let i = 0; i < 4; i++) {
    if (pa[i] !== pb[i]) return pa[i] > pb[i] ? 1 : -1;
  }
  return 0;
}

function resolveSafeFile(
  realBase: string,
  platform: DownloadPlatform | null,
  filename: string
): string | null {
  if (
    !filename ||
    filename.length > 160 ||
    filename.startsWith('.') ||
    filename.includes('..') ||
    !SAFE_FILENAME_RE.test(filename)
  ) {
    return null;
  }
  if (platform !== null) {
    if (!PLATFORM_AGENT_PACKAGE_RE[platform].test(filename)) return null;
  } else if (filename !== 'SHA256SUMS.txt') {
    return null;
  }
  try {
    const candidate =
      platform !== null
        ? path.join(realBase, platform, filename)
        : path.join(realBase, filename);
    const realCandidate = fs.realpathSync(candidate);
    if (!realCandidate.startsWith(realBase + path.sep)) return null;
    const stat = fs.statSync(realCandidate);
    if (!stat.isFile()) return null;
    return realCandidate;
  } catch {
    return null;
  }
}

function parseSha256Sums(realBase: string): Map<string, string> {
  const map = new Map<string, string>();
  const sumsPath = resolveSafeFile(realBase, null, 'SHA256SUMS.txt');
  if (!sumsPath) return map;
  try {
    const content = fs.readFileSync(sumsPath, 'utf8');
    for (const rawLine of content.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) continue;
      // Standard sha256sum format: "<64-hex>  <relative/path>" or "<64-hex> *<relative/path>"
      const m = line.match(/^([a-fA-F0-9]{64})\s+\*?(.+)$/);
      if (!m) continue;
      const hash = m[1].toLowerCase();
      const rel = m[2].trim().replace(/\\/g, '/').replace(/^\.\//, '');
      if (SHA256_HEX_RE.test(hash) && rel && !rel.includes('..')) {
        map.set(rel, hash);
      }
    }
  } catch {
    return map;
  }
  return map;
}

function detectArchFromFilename(filename: string): 'x64' | 'x32' | null {
  const lower = filename.toLowerCase();
  if (/(x64|amd64|x86_64)/.test(lower)) return 'x64';
  if (/(x32|i386|i586|i686)/.test(lower)) return 'x32';
  return null;
}

function extractVersionFromFilename(filename: string): string {
  const m = filename.match(/(\d+\.\d+\.\d+(?:\.\d+)?)/);
  return m ? m[1] : '';
}

function getAvailableUpdates(baseDir: string, kind: 'agent' | 'viewer'): AvailableAgentUpdate[] {
  const cacheSlot = kind === 'viewer' ? 'viewer' : 'agent';
  const cached = cacheSlot === 'viewer' ? cachedViewer : cachedAgent;
  const setCached = (entry: CacheEntry) => {
    if (cacheSlot === 'viewer') cachedViewer = entry;
    else cachedAgent = entry;
  };
  const now = Date.now();
  if (cached && cached.baseDir === baseDir && now - cached.checkedAt < CACHE_TTL_MS) {
    return cached.items;
  }

  let realBase: string;
  try {
    realBase = fs.realpathSync(baseDir);
  } catch {
    setCached({ baseDir, checkedAt: now, items: [] });
    return [];
  }

  const sums = parseSha256Sums(realBase);
  // Keep strictly the newest host-agent installer/package per (platform, arch)
  const bestByKey = new Map<string, AvailableAgentUpdate>();

  for (const platform of ALLOWED_PLATFORMS) {
    const platDir = path.join(realBase, platform);
    let entries: string[] = [];
    try {
      entries = fs.readdirSync(platDir);
    } catch {
      continue;
    }

    for (const filename of entries) {
      const lower = filename.toLowerCase();
      if (kind === 'viewer' ? !lower.includes('viewer') : lower.includes('viewer')) continue;
      if (!PLATFORM_AGENT_PACKAGE_RE[platform].test(filename)) continue;

      const arch = detectArchFromFilename(filename);
      const version = extractVersionFromFilename(filename);
      if (!arch || !parseSemver(version)) continue;

      const safePath = resolveSafeFile(realBase, platform, filename);
      if (!safePath) continue;

      let stat: fs.Stats;
      try {
        stat = fs.statSync(safePath);
      } catch {
        continue;
      }

      const relKey = `${platform}/${filename}`;
      const sha256 = sums.get(relKey) || '';
      const candidate: AvailableAgentUpdate = {
        platform,
        arch,
        version,
        filename,
        sizeBytes: stat.size,
        sha256,
        hasChecksum: SHA256_HEX_RE.test(sha256),
        downloadUrl: `/api/public/downloads/${platform}/${encodeURIComponent(filename)}`,
        updatedAt: stat.mtime.toISOString(),
      };

      const key = `${platform}:${arch}`;
      const existing = bestByKey.get(key);
      if (!existing) {
        bestByKey.set(key, candidate);
      } else {
        const cmp = compareSemver(candidate.version, existing.version);
        if (
          cmp > 0 ||
          (cmp === 0 && candidate.hasChecksum && !existing.hasChecksum) ||
          (cmp === 0 &&
            candidate.hasChecksum === existing.hasChecksum &&
            candidate.updatedAt > existing.updatedAt)
        ) {
          bestByKey.set(key, candidate);
        }
      }
    }
  }

  const items = Array.from(bestByKey.values()).sort((a, b) => {
    const platOrder: Record<DownloadPlatform, number> = {
      windows: 0,
      ubuntu: 1,
      opensuse: 2,
    };
    if (platOrder[a.platform] !== platOrder[b.platform]) {
      return platOrder[a.platform] - platOrder[b.platform];
    }
    return a.arch === b.arch ? 0 : a.arch === 'x64' ? -1 : 1;
  });

  setCached({ baseDir, checkedAt: now, items });
  return items;
}

export function getAvailableAgentUpdates(baseDir: string): AvailableAgentUpdate[] {
  return getAvailableUpdates(baseDir, 'agent');
}

export function getAvailableViewerUpdates(baseDir: string): AvailableAgentUpdate[] {
  return getAvailableUpdates(baseDir, 'viewer');
}

export function normalizeAgentPlatform(
  rawPlatform: string | undefined,
  osLabel: string
): DownloadPlatform | null {
  const p = String(rawPlatform || '').trim().toLowerCase();
  if (p === 'windows') return 'windows';
  if (p === 'ubuntu' || p === 'debian' || p === 'astra') return 'ubuntu';
  if (p === 'opensuse' || p === 'suse' || p === 'sles') return 'opensuse';

  const osLower = String(osLabel || '').toLowerCase();
  if (osLower.includes('windows')) return 'windows';
  if (osLower.includes('opensuse') || osLower.includes('suse')) return 'opensuse';
  if (
    osLower.includes('ubuntu') ||
    osLower.includes('debian') ||
    osLower.includes('astra') ||
    osLower.includes('linux mint')
  ) {
    return 'ubuntu';
  }
  return null;
}

export function normalizeAgentArch(
  rawArch: string | undefined,
  osLabel: string
): 'x64' | 'x32' | null {
  const a = String(rawArch || '').trim().toLowerCase();
  if (a === 'x64' || a === 'amd64' || a === 'x86_64') return 'x64';
  if (a === 'x32' || a === '386' || a === 'i386' || a === 'i586' || a === 'i686') {
    return 'x32';
  }
  const osLower = String(osLabel || '').toLowerCase();
  if (/(x64|amd64|x86_64)/.test(osLower)) return 'x64';
  if (/(x32|i386|i586|i686)/.test(osLower)) return 'x32';
  return null;
}

export function resolveAgentUpdateForHeartbeat(
  baseDir: string,
  input: {
    currentVersion: string;
    os: string;
    platform?: string;
    arch?: string;
  }
): AgentUpdateOffer | null {
  if (!parseSemver(input.currentVersion)) return null;
  const platform = normalizeAgentPlatform(input.platform, input.os);
  const arch = normalizeAgentArch(input.arch, input.os);
  if (!platform || !arch) return null;

  const available = getAvailableAgentUpdates(baseDir);
  const match = available.find(
    (item) => item.platform === platform && item.arch === arch
  );
  if (!match || !match.hasChecksum) return null;
  if (compareSemver(match.version, input.currentVersion) <= 0) return null;

  return {
    version: match.version,
    platform: match.platform,
    arch: match.arch,
    filename: match.filename,
    downloadUrl: match.downloadUrl,
    sha256: match.sha256,
    sizeBytes: match.sizeBytes,
  };
}
