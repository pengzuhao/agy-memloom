import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveVaultPaths } from '../config.js';

export const DAEMON_PROTOCOL_VERSION = 1;
export const DEFAULT_DAEMON_CLIENT_TIMEOUT_MS = 150;
export const DEFAULT_DAEMON_RPC_TIMEOUT_MS = 15_000;
export const MAX_DAEMON_LINE_BYTES = 2 * 1024 * 1024; // 2 MB

export type DaemonTransportKind = 'unix' | 'tcp';

export type DaemonMethod =
  | 'ping'
  | 'prefetch'
  | 'search'
  | 'get'
  | 'list'
  | 'catalog'
  | 'index'
  | 'timeline'
  | 'stats'
  | 'health'
  | 'sync'
  | 'save'
  | 'update'
  | 'merge'
  | 'supersede'
  | 'triage'
  | 'approve'
  | 'reject'
  | 'delete'
  | 'flagReview'
  | 'ingest'
  | 'dream'
  | 'resetDreamCircuit'
  | 'listInbox'
  | 'readMemoryMd'
  | 'opsIndex'
  | 'listCuratedOps'
  | 'shutdown';

/**
 * Discovery metadata written atomically to `<vault>/.memloom/daemon.json`
 * with mode `0o600` while a local MemLoom daemon is running.
 */
export interface DaemonDiscoveryInfo {
  version: 1;
  pid: number;
  vaultPath: string;
  transport: DaemonTransportKind;
  socketPath?: string;
  host?: string;
  port?: number;
  token: string;
  startedAt: string;
}

export interface DaemonRpcRequest {
  id: string;
  token: string;
  method: DaemonMethod;
  params?: Record<string, unknown>;
}

export interface DaemonRpcError {
  code: string;
  message: string;
}

export type DaemonRpcResponse<T = unknown> =
  | { id: string; ok: true; result: T }
  | { id: string; ok: false; error: DaemonRpcError };

export interface DaemonPingResult {
  ok: true;
  pid: number;
  vaultPath: string;
  transport: DaemonTransportKind;
  startedAt: string;
  uptimeMs: number;
}

/** Resolve `<vault>/.memloom/daemon.json`. */
export function resolveDaemonDiscoveryPath(vaultPath: string): string {
  return path.join(resolveVaultPaths(vaultPath).metaDir, 'daemon.json');
}

/**
 * Resolve a safe UNIX domain socket path for `vaultPath`, respecting macOS/Linux
 * `sun_path` (~104 bytes) limits by hashing long paths into `/tmp` / `os.tmpdir()`.
 */
export function resolveDefaultSocketPath(vaultPath: string): string {
  const metaDir = resolveVaultPaths(vaultPath).metaDir;
  const localSock = path.join(metaDir, 'daemon.sock');
  if (Buffer.byteLength(localSock, 'utf8') <= 92) {
    return localSock;
  }
  const hash = crypto
    .createHash('sha256')
    .update(path.resolve(vaultPath))
    .digest('hex')
    .slice(0, 16);
  const tmpSock = path.join(os.tmpdir(), `memloom-${hash}.sock`);
  if (Buffer.byteLength(tmpSock, 'utf8') <= 92) {
    return tmpSock;
  }
  return `/tmp/memloom-${hash}.sock`;
}

/** Generate a cryptographically random 32-byte hex bearer token. */
export function generateDaemonToken(): string {
  return crypto.randomBytes(32).toString('hex');
}

/** Constant-time bearer token check. */
export function verifyTokenTimingSafe(
  provided: unknown,
  expected: string
): boolean {
  if (typeof provided !== 'string' || !provided || !expected) {
    return false;
  }
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) {
    return false;
  }
  return crypto.timingSafeEqual(a, b);
}

/** Check whether a process ID is currently alive on this host. */
export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: unknown) {
    return (err as NodeJS.ErrnoException)?.code === 'EPERM';
  }
}

/** Parse and validate a `DaemonDiscoveryInfo` object. */
export function parseDaemonDiscovery(raw: unknown): DaemonDiscoveryInfo | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return null;
  }
  const obj = raw as Record<string, unknown>;
  if (obj.version !== DAEMON_PROTOCOL_VERSION) return null;
  if (typeof obj.pid !== 'number' || !Number.isInteger(obj.pid) || obj.pid <= 0) {
    return null;
  }
  if (typeof obj.vaultPath !== 'string' || !obj.vaultPath.trim()) return null;
  if (typeof obj.token !== 'string' || obj.token.length < 16) return null;
  if (typeof obj.startedAt !== 'string' || !obj.startedAt.trim()) return null;

  if (obj.transport === 'unix') {
    if (typeof obj.socketPath !== 'string' || !obj.socketPath.trim()) {
      return null;
    }
    return {
      version: 1,
      pid: obj.pid,
      vaultPath: obj.vaultPath,
      transport: 'unix',
      socketPath: obj.socketPath,
      token: obj.token,
      startedAt: obj.startedAt,
    };
  }

  if (obj.transport === 'tcp') {
    if (
      typeof obj.host !== 'string' ||
      !obj.host.trim() ||
      typeof obj.port !== 'number' ||
      !Number.isInteger(obj.port) ||
      obj.port <= 0 ||
      obj.port > 65535
    ) {
      return null;
    }
    return {
      version: 1,
      pid: obj.pid,
      vaultPath: obj.vaultPath,
      transport: 'tcp',
      host: obj.host,
      port: obj.port,
      token: obj.token,
      startedAt: obj.startedAt,
    };
  }

  return null;
}

/**
 * Read `<vault>/.memloom/daemon.json` synchronously and verify the owning PID is alive.
 * Returns `null` if absent, malformed, or owned by a dead process.
 */
export function readDaemonDiscoverySync(
  vaultPath: string
): DaemonDiscoveryInfo | null {
  const discoveryPath = resolveDaemonDiscoveryPath(vaultPath);
  try {
    const raw = fs.readFileSync(discoveryPath, 'utf8');
    const parsed = parseDaemonDiscovery(JSON.parse(raw));
    if (!parsed) return null;
    if (!isPidAlive(parsed.pid)) return null;
    return parsed;
  } catch {
    return null;
  }
}

/** Write `<vault>/.memloom/daemon.json` atomically with strict `0o600` permissions. */
export function writeDaemonDiscoveryAtomic(
  vaultPath: string,
  info: DaemonDiscoveryInfo
): string {
  const discoveryPath = resolveDaemonDiscoveryPath(vaultPath);
  fs.mkdirSync(path.dirname(discoveryPath), { recursive: true });
  const tmpPath = `${discoveryPath}.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  const payload = `${JSON.stringify(info, null, 2)}\n`;
  try {
    fs.writeFileSync(tmpPath, payload, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmpPath, discoveryPath);
    try {
      fs.chmodSync(discoveryPath, 0o600);
    } catch {
      // Windows or restricted FS
    }
    return discoveryPath;
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup error
    }
    throw err;
  }
}
