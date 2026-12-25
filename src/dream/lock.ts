import crypto from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { resolveVaultPaths } from '../config.js';
import type {
  DreamLockAcquireResult,
  DreamLockInfo,
  DreamLockMode,
  DreamLockReleaseResult,
} from '../types.js';
import { atomicWriteFile } from '../vault/paths.js';

/** Default lease duration for fast local rule-based Dream consolidation (2 minutes). */
export const DEFAULT_RULE_LOCK_TTL_MS = 2 * 60 * 1000;

/** Default lease duration for multi-turn Gemini Helium Deep Dream runs (10 minutes). */
export const DEFAULT_HELIUM_LOCK_TTL_MS = 10 * 60 * 1000;

/** Minimum grace age before an unreadable/corrupt lock file is reclaimed as stale. */
const CORRUPT_LOCK_GRACE_MS = 5_000;

export interface AcquireDreamLockOptions {
  mode: DreamLockMode;
  trigger?: 'auto' | 'manual';
  owner?: string;
  pid?: number;
  /** Pass an existing `lockId` to re-enter and renew a lock you already hold. */
  lockId?: string;
  ttlMs?: number;
  now?: Date | string;
}

export interface RenewDreamLockOptions {
  lockId?: string;
  /** If `lockId` is omitted, renew only when the active lock matches this mode (e.g. `'helium'`). */
  mode?: DreamLockMode;
  ttlMs?: number;
  now?: Date | string;
}

export interface ReleaseDreamLockOptions {
  lockId?: string;
  force?: boolean;
}

function resolveNowMs(now?: Date | string): number {
  if (now instanceof Date) {
    const t = now.getTime();
    return Number.isFinite(t) ? t : Date.now();
  }
  if (typeof now === 'string' && now.trim()) {
    const t = Date.parse(now);
    return Number.isFinite(t) ? t : Date.now();
  }
  return Date.now();
}

export function resolveDreamLockPath(vaultPath: string): string {
  const paths = resolveVaultPaths(vaultPath);
  return paths.dreamLockFile ?? path.join(paths.metaDir, 'dream.lock');
}

export function isProcessAlive(pid?: number): boolean {
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException)?.code;
    // EPERM means the process exists but belongs to another user/sandbox
    return code === 'EPERM';
  }
}

function parseLockRecord(raw: string): DreamLockInfo | null {
  try {
    const parsed = JSON.parse(raw) as Partial<DreamLockInfo>;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return null;
    }
    const lockId = typeof parsed.lockId === 'string' ? parsed.lockId.trim() : '';
    const mode =
      parsed.mode === 'helium' ||
      parsed.mode === 'agent' ||
      parsed.mode === 'rule'
        ? parsed.mode
        : null;
    const acquiredAt =
      typeof parsed.acquiredAt === 'string' ? parsed.acquiredAt.trim() : '';
    const expiresAt =
      typeof parsed.expiresAt === 'string' ? parsed.expiresAt.trim() : '';
    if (!lockId || !mode || !acquiredAt || !expiresAt) {
      return null;
    }
    const heartbeatAt =
      typeof parsed.heartbeatAt === 'string' && parsed.heartbeatAt.trim()
        ? parsed.heartbeatAt.trim()
        : acquiredAt;
    const trigger: 'auto' | 'manual' =
      parsed.trigger === 'auto' ? 'auto' : 'manual';

    const info: DreamLockInfo = {
      lockId,
      mode,
      trigger,
      acquiredAt,
      heartbeatAt,
      expiresAt,
    };
    if (
      typeof parsed.pid === 'number' &&
      Number.isInteger(parsed.pid) &&
      parsed.pid > 0
    ) {
      info.pid = parsed.pid;
    }
    if (typeof parsed.owner === 'string' && parsed.owner.trim()) {
      info.owner = parsed.owner.trim();
    }
    return info;
  } catch {
    return null;
  }
}

/**
 * Determine whether a persisted lock is expired or orphaned.
 * - Both `rule` and `helium` locks expire strictly when `nowMs >= expiresAt`.
 * - `rule` locks run synchronously inside one process, so a dead `pid` immediately
 *   marks them stale.
 * - `helium` locks span detached triggers (`dream-gate.mjs`) and multi-turn MCP calls,
 *   so they rely on TTL + tool heartbeats rather than the spawning process's PID.
 */
export function isDreamLockStale(
  lock: DreamLockInfo,
  nowMs = Date.now()
): boolean {
  const expiresMs = Date.parse(lock.expiresAt);
  if (!Number.isFinite(expiresMs) || nowMs >= expiresMs) {
    return true;
  }
  if (lock.mode === 'rule' && lock.pid !== undefined && !isProcessAlive(lock.pid)) {
    return true;
  }
  return false;
}

/**
 * Atomically move a stale or matched lock file out of the way via `rename` before
 * unlinking so two racing reclaimers never unlink a freshly acquired successor lock.
 */
async function atomicRemoveLockIfMatches(
  lockPath: string,
  expectedLockId?: string
): Promise<boolean> {
  if (expectedLockId !== undefined) {
    try {
      const currentRaw = await fs.readFile(lockPath, 'utf8');
      const current = parseLockRecord(currentRaw);
      if (current && current.lockId !== expectedLockId) {
        return false;
      }
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
        return false;
      }
    }
  }

  const tombstone = `${lockPath}.stale.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}`;
  try {
    await fs.rename(lockPath, tombstone);
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return false;
    }
    throw err;
  }

  await fs.unlink(tombstone).catch(() => undefined);
  return true;
}

/**
 * Inspect the raw Dream lock file on disk (even if stale/expired) without mutating disk.
 */
export async function inspectDreamLock(
  vaultPath: string,
  options?: { now?: Date | string }
): Promise<{ lock: DreamLockInfo; stale: boolean } | null> {
  const lockPath = resolveDreamLockPath(vaultPath);
  const nowMs = resolveNowMs(options?.now);

  let raw: string;
  try {
    raw = await fs.readFile(lockPath, 'utf8');
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return null;
    }
    throw err;
  }

  const parsed = parseLockRecord(raw);
  if (!parsed) {
    return null;
  }
  return {
    lock: parsed,
    stale: isDreamLockStale(parsed, nowMs),
  };
}

/**
 * Atomically reclaim an expired/abandoned `agent` or `helium` lock if present.
 * Uses rename-then-unlink so strictly ONE concurrent caller wins the reclaim
 * (preventing duplicate failure counting across racing processes).
 */
export async function reclaimExpiredAgentLock(
  vaultPath: string,
  options?: { now?: Date | string }
): Promise<DreamLockInfo | null> {
  const inspected = await inspectDreamLock(vaultPath, options);
  if (!inspected || !inspected.stale) {
    return null;
  }
  if (inspected.lock.mode !== 'agent' && inspected.lock.mode !== 'helium') {
    return null;
  }
  const lockPath = resolveDreamLockPath(vaultPath);
  const removed = await atomicRemoveLockIfMatches(lockPath, inspected.lock.lockId);
  return removed ? inspected.lock : null;
}

/**
 * Read the active (non-stale) Dream consolidation lock for `vaultPath`, if any.
 * Pure read-only inspection; does not mutate disk.
 */
export async function getActiveDreamLock(
  vaultPath: string,
  options?: { now?: Date | string }
): Promise<DreamLockInfo | null> {
  const lockPath = resolveDreamLockPath(vaultPath);
  const nowMs = resolveNowMs(options?.now);

  let raw: string;
  try {
    raw = await fs.readFile(lockPath, 'utf8');
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return null;
    }
    throw err;
  }

  const parsed = parseLockRecord(raw);
  if (!parsed) {
    return null;
  }
  if (isDreamLockStale(parsed, nowMs)) {
    return null;
  }
  return parsed;
}

/**
 * Atomically acquire `<vault>/.memloom/dream.lock` using POSIX `O_CREAT | O_EXCL` (`wx`).
 *
 * - If another active holder owns the lock, returns `{ acquired: false, holder }`.
 * - If `options.lockId` matches the active holder, re-enters and renews the lease.
 * - If an existing lock is expired or orphaned (dead rule PID / corrupt file), reclaims
 *   it safely via rename-then-unlink and retries acquisition.
 */
export async function acquireDreamLock(
  vaultPath: string,
  options: AcquireDreamLockOptions
): Promise<DreamLockAcquireResult> {
  const lockPath = resolveDreamLockPath(vaultPath);
  await fs.mkdir(path.dirname(lockPath), { recursive: true });

  const nowMs = resolveNowMs(options.now);
  const nowIso = new Date(nowMs).toISOString();
  const defaultTtl =
    options.mode === 'helium' || options.mode === 'agent'
      ? DEFAULT_HELIUM_LOCK_TTL_MS
      : DEFAULT_RULE_LOCK_TTL_MS;
  const ttlMs =
    typeof options.ttlMs === 'number' && Number.isFinite(options.ttlMs) && options.ttlMs > 0
      ? Math.floor(options.ttlMs)
      : defaultTtl;
  const expiresIso = new Date(nowMs + ttlMs).toISOString();
  const lockId =
    options.lockId?.trim() ||
    `dream-lock-${options.mode}-${crypto.randomBytes(6).toString('hex')}`;

  const candidate: DreamLockInfo = {
    lockId,
    mode: options.mode,
    trigger: options.trigger ?? 'manual',
    ...(options.mode === 'rule'
      ? { pid: options.pid ?? process.pid }
      : options.pid !== undefined
        ? { pid: options.pid }
        : {}),
    ...(options.owner?.trim() ? { owner: options.owner.trim() } : {}),
    acquiredAt: nowIso,
    heartbeatAt: nowIso,
    expiresAt: expiresIso,
  };

  let reclaimedStale = false;

  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      const handle = await fs.open(lockPath, 'wx', 0o644);
      try {
        await handle.writeFile(`${JSON.stringify(candidate, null, 2)}\n`, 'utf8');
        await handle.sync();
      } catch (writeErr) {
        await handle.close().catch(() => undefined);
        await fs.unlink(lockPath).catch(() => undefined);
        throw writeErr;
      }
      await handle.close();
      return {
        acquired: true,
        lock: candidate,
        ...(reclaimedStale ? { reclaimedStale: true } : {}),
      };
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException)?.code !== 'EEXIST') {
        throw err;
      }

      // Inspect existing lock file
      let raw: string;
      let mtimeMs = nowMs;
      try {
        const [content, st] = await Promise.all([
          fs.readFile(lockPath, 'utf8'),
          fs.stat(lockPath),
        ]);
        raw = content;
        mtimeMs = st.mtimeMs;
      } catch (readErr: unknown) {
        if ((readErr as NodeJS.ErrnoException)?.code === 'ENOENT') {
          continue;
        }
        throw readErr;
      }

      const existing = parseLockRecord(raw);
      if (!existing) {
        // Corrupt or partial lock file: only reclaim after grace window to avoid racing writer flush
        if (nowMs - mtimeMs >= CORRUPT_LOCK_GRACE_MS) {
          const removed = await atomicRemoveLockIfMatches(lockPath);
          if (removed) {
            reclaimedStale = true;
            continue;
          }
        }
        // Brief yield then retry once before giving up
        await new Promise((r) => setTimeout(r, 25));
        continue;
      }

      // Re-entrant lease renewal when caller already holds this lockId
      if (
        options.lockId &&
        existing.lockId === options.lockId.trim() &&
        !isDreamLockStale(existing, nowMs)
      ) {
        const renewed: DreamLockInfo = {
          ...existing,
          heartbeatAt: nowIso,
          expiresAt: expiresIso,
        };
        await atomicWriteFile(lockPath, `${JSON.stringify(renewed, null, 2)}\n`);
        return {
          acquired: true,
          lock: renewed,
        };
      }

      // Reclaim expired or orphaned lock safely
      if (isDreamLockStale(existing, nowMs)) {
        const removed = await atomicRemoveLockIfMatches(lockPath, existing.lockId);
        if (removed) {
          reclaimedStale = true;
        }
        continue;
      }

      // Active lock owned by another runner
      return {
        acquired: false,
        holder: existing,
      };
    }
  }

  // Fallback after retries: report current holder if any
  const holder = await getActiveDreamLock(vaultPath, { now: new Date(nowMs) });
  return {
    acquired: false,
    ...(holder ? { holder } : {}),
  };
}

/**
 * Extend the heartbeat & expiration window of an active Dream lock.
 * Safe no-op if no matching active lock exists.
 */
export async function renewDreamLock(
  vaultPath: string,
  options?: RenewDreamLockOptions
): Promise<DreamLockInfo | null> {
  const lockPath = resolveDreamLockPath(vaultPath);
  const nowMs = resolveNowMs(options?.now);

  let raw: string;
  try {
    raw = await fs.readFile(lockPath, 'utf8');
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return null;
    }
    throw err;
  }

  const existing = parseLockRecord(raw);
  if (!existing || isDreamLockStale(existing, nowMs)) {
    return null;
  }

  if (options?.lockId && existing.lockId !== options.lockId.trim()) {
    return null;
  }
  if (!options?.lockId && options?.mode && existing.mode !== options.mode) {
    return null;
  }

  const defaultTtl =
    existing.mode === 'helium' || existing.mode === 'agent'
      ? DEFAULT_HELIUM_LOCK_TTL_MS
      : DEFAULT_RULE_LOCK_TTL_MS;
  const ttlMs =
    typeof options?.ttlMs === 'number' && Number.isFinite(options.ttlMs) && options.ttlMs > 0
      ? Math.floor(options.ttlMs)
      : defaultTtl;

  const renewed: DreamLockInfo = {
    ...existing,
    heartbeatAt: new Date(nowMs).toISOString(),
    expiresAt: new Date(nowMs + ttlMs).toISOString(),
  };

  await atomicWriteFile(lockPath, `${JSON.stringify(renewed, null, 2)}\n`);
  return renewed;
}

/**
 * Release `<vault>/.memloom/dream.lock`.
 * Unless `force: true`, verifies `lockId` matches the current holder before removing.
 */
export async function releaseDreamLock(
  vaultPath: string,
  options: ReleaseDreamLockOptions = {}
): Promise<DreamLockReleaseResult> {
  const lockPath = resolveDreamLockPath(vaultPath);
  let raw: string;
  try {
    raw = await fs.readFile(lockPath, 'utf8');
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return { released: false, reason: 'not_found' };
    }
    throw err;
  }

  const existing = parseLockRecord(raw);
  if (
    !options.force &&
    options.lockId &&
    existing &&
    existing.lockId !== options.lockId.trim()
  ) {
    return {
      released: false,
      reason: 'lock_mismatch',
      previous: existing,
    };
  }

  const removed = await atomicRemoveLockIfMatches(
    lockPath,
    options.force ? undefined : existing?.lockId
  );
  if (!removed) {
    return { released: false, reason: 'not_found' };
  }
  return {
    released: true,
    ...(existing ? { previous: existing } : {}),
  };
}
