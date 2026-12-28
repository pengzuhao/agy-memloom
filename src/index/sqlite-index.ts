import fs from 'node:fs';
import path from 'node:path';
import {
  MEMORY_REVIEW_KINDS,
  MEMORY_TRUST_LEVELS,
  isDecayExempt,
  type IndexStats,
  type MemoryCatalogItem,
  type MemoryEntry,
  type MemoryIndexQuery,
  type MemoryMetricsRecord,
  type MemoryReviewKind,
  type MemorySource,
  type MemoryStatus,
  type MemoryTrustLevel,
  type MemoryType,
  type ScoreboardPrefetchSummary,
  type VaultFileFingerprint,
  type VaultHealthStats,
} from '../types.js';
import { deserializeVector, serializeVector } from './embeddings.js';
import {
  openSqliteDatabase,
  resolveSqliteDriver,
  type SqliteDatabaseAdapter,
  type SqliteDriverKind,
  type SqliteDriverPreference,
  type SqliteParam,
  type SqliteRow,
} from './sqlite-driver.js';
import {
  SCHEMA_VERSION,
  buildContextualHeader,
  buildContextualIndexText,
  deleteMemoryGraphRows,
  initializeAndMigrateSchema,
  readContextualFields,
  syncMemoryGraphRows,
  type EntityKind,
  type EntityRecord,
  type MemoryEdgeRecord,
  type MemoryEdgeRelation,
  type MemoryMetaRow,
  type TimelineQueryOptions,
  type TimelineResult,
} from './sqlite-schema.js';
import { tokenizeForFts } from './tokenizer.js';

export {
  SCHEMA_VERSION,
  buildContextualHeader,
  buildContextualIndexText,
  readContextualFields,
  type EntityKind,
  type EntityRecord,
  type MemoryEdgeRecord,
  type MemoryEdgeRelation,
  type MemoryMetaRow,
  type SqliteDriverKind,
  type SqliteDriverPreference,
  type TimelineQueryOptions,
  type TimelineResult,
};

const CORRUPT_DB_ERROR_RE =
  /file is not a database|database disk image is malformed|malformed|SQLITE_CORRUPT|SQLITE_NOTADB|corrupt|not a database/i;

const VALID_TRUST_LEVELS = new Set<string>(MEMORY_TRUST_LEVELS);
const VALID_REVIEW_KINDS = new Set<string>(MEMORY_REVIEW_KINDS);

export interface PrefetchEventInput {
  sessionId: string;
  zone: 'hit' | 'grey' | 'abstain';
  scope?: string;
  injectedIds: string[];
  injectedTokens: number;
  latencyMs: number;
  createdAt?: string;
}

export interface ScoreboardMemoryMetricRow {
  id: string;
  title: string;
  scope: string;
  type: MemoryType;
  status: MemoryStatus;
  pinned: boolean;
  needsReview: boolean;
  reviewKind?: MemoryReviewKind;
  keywords: string[];
  createdAt: string;
  updatedAt: string;
  lastAccessedAt?: string;
  accessCount: number;
  hitCount: number;
  prefetchCount: number;
  readCount: number;
  adoptedCount: number;
  correctedCount: number;
}

/** Age threshold (ms) after which an unowned `<dbPath>.lock` directory is treated as orphaned. */
const STALE_UNOWNED_LOCK_MS = 2_000;
/** Bounded retry attempts when a live process temporarily holds `<dbPath>.lock` (1.5s total). */
const LOCK_RETRY_ATTEMPTS = 15;
/** Sleep interval (ms) per retry attempt. */
const LOCK_RETRY_DELAY_MS = 100;
/** Default idle duration (ms) before file-backed SQLite stores auto-close to release `.lock`. */
export const DEFAULT_IDLE_CLOSE_MS = 350;
const LOCK_ERROR_RE = /database is locked|SQLITE_BUSY/i;

export interface SqliteIndexStoreOptions {
  /**
   * Milliseconds of inactivity before automatically closing file-backed SQLite
   * handles to release `<dbPath>.lock` for other processes. Defaults to `350`
   * for file-backed DBs (`0` disables idle auto-close). Never applied to `:memory:`.
   */
  idleCloseMs?: number;
  /** Optional override for lock acquisition retry attempts (defaults to 15). */
  lockRetryAttempts?: number;
  /** Optional SQLite driver override (`auto`, `node`, or `wasm`). */
  driver?: SqliteDriverPreference;
  /** SQLite busy_timeout in ms (defaults to 5000). */
  busyTimeoutMs?: number;
}

interface DbFileSnapshot {
  ino: number;
  mtimeMs: number;
  size: number;
}

function statDbFile(dbPath: string): DbFileSnapshot | null {
  try {
    const st = fs.statSync(dbPath);
    return { ino: st.ino, mtimeMs: st.mtimeMs, size: st.size };
  } catch {
    return null;
  }
}

interface LockOwnerInfo {
  pid: number;
  startedAt: number;
}

type LockInspection =
  | { exists: false }
  | { exists: true; stale: true; reason: 'dead_pid' | 'stale_unowned'; ownerPid?: number }
  | { exists: true; stale: false; reason: 'live_pid' | 'recent_unowned'; ownerPid?: number };

const activeFileStores = new Set<SqliteIndexStore>();
let processCleanupRegistered = false;

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException)?.code;
    // EPERM means the process exists, owned by another user.
    return code === 'EPERM';
  }
}

function readLockOwner(ownerFile: string): LockOwnerInfo | null {
  try {
    const raw = fs.readFileSync(ownerFile, 'utf8');
    const parsed = JSON.parse(raw) as Partial<LockOwnerInfo>;
    if (
      parsed &&
      typeof parsed.pid === 'number' &&
      Number.isInteger(parsed.pid) &&
      parsed.pid > 0
    ) {
      return {
        pid: parsed.pid,
        startedAt: typeof parsed.startedAt === 'number' ? parsed.startedAt : 0,
      };
    }
    return null;
  } catch {
    return null;
  }
}

function writeLockOwner(ownerFile: string): void {
  try {
    const payload: LockOwnerInfo = {
      pid: process.pid,
      startedAt: Date.now(),
    };
    fs.writeFileSync(ownerFile, `${JSON.stringify(payload)}\n`, 'utf8');
  } catch {
    // Non-fatal: lock ownership metadata is best-effort.
  }
}

function inspectLockState(lockDir: string, ownerFile: string): LockInspection {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(lockDir);
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') {
      return { exists: false };
    }
    return { exists: true, stale: false, reason: 'recent_unowned' };
  }

  const owner = readLockOwner(ownerFile);
  if (owner !== null) {
    if (!isProcessAlive(owner.pid)) {
      return {
        exists: true,
        stale: true,
        reason: 'dead_pid',
        ownerPid: owner.pid,
      };
    }
    return {
      exists: true,
      stale: false,
      reason: 'live_pid',
      ownerPid: owner.pid,
    };
  }

  const ageMs = Date.now() - stat.mtimeMs;
  if (ageMs >= STALE_UNOWNED_LOCK_MS) {
    return {
      exists: true,
      stale: true,
      reason: 'stale_unowned',
    };
  }

  return {
    exists: true,
    stale: false,
    reason: 'recent_unowned',
  };
}

function removeStaleLock(lockDir: string, ownerFile: string): void {
  fs.rmSync(lockDir, { recursive: true, force: true });
  fs.rmSync(ownerFile, { force: true });
}

function sleepSync(ms: number): void {
  if (ms <= 0) return;
  try {
    const sab = new SharedArrayBuffer(4);
    const view = new Int32Array(sab);
    Atomics.wait(view, 0, 0, ms);
  } catch {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
      // Fallback if SharedArrayBuffer is unavailable
    }
  }
}

function closeAllActiveStores(): void {
  for (const store of Array.from(activeFileStores)) {
    try {
      store.close();
    } catch {
      // Best-effort release during process shutdown
    }
  }
}

function registerProcessCleanupOnce(): void {
  if (processCleanupRegistered) {
    return;
  }
  processCleanupRegistered = true;

  process.on('exit', () => {
    closeAllActiveStores();
  });

  const handleSignal = (signal: NodeJS.Signals): void => {
    closeAllActiveStores();
    if (process.listenerCount(signal) <= 1) {
      process.exit(signal === 'SIGINT' ? 130 : 143);
    }
  };

  process.on('SIGINT', () => handleSignal('SIGINT'));
  process.on('SIGTERM', () => handleSignal('SIGTERM'));
}

export interface FtsMatchRow {
  id: string;
  /** Raw SQLite bm25() value (negative; more negative = stronger match). */
  bm25Raw: number;
}

export interface VectorRecord {
  id: string;
  dimensions: number;
  provider: string;
  vector: Float32Array;
}

/**
 * Compact contiguous Float32 matrix for fast in-memory cosine similarity search
 * without deserializing full Markdown bodies or re-reading SQLite BLOBs per query.
 */
export interface CompactVectorMatrix {
  ids: string[];
  dimensions: number;
  /** Row-major contiguous Float32Array of length `ids.length * dimensions`. */
  data: Float32Array;
  /** Map from memory ID -> row index in `[0, ids.length)`. */
  indexById: Map<string, number>;
  /** Monotonic cache revision counter bumped on any vector mutation. */
  version: number;
}

export interface UpsertIndexRowInput {
  entry: MemoryEntry;
  vector: number[];
  provider: string;
  /** Optional on-disk file fingerprint so `file_sync_state` stays immediately consistent on writes. */
  fingerprint?: VaultFileFingerprint;
  /** Optional ISO timestamp stamped onto `file_sync_state.synced_at`. */
  syncedAt?: string;
}

export interface IndexEmbeddingMeta {
  provider?: string;
  model?: string;
  dimensions?: number;
}

export interface FileSyncRecord extends VaultFileFingerprint {
  memoryId: string;
  syncedAt: string;
}

export interface ApplySyncTransactionInput {
  upserts: Array<{
    row: UpsertIndexRowInput;
    fingerprint: VaultFileFingerprint;
  }>;
  touchedFingerprints: Array<{
    memoryId: string;
    fingerprint: VaultFileFingerprint;
  }>;
  deleteMemoryIds: string[];
  deleteFilePaths: string[];
  embeddingMeta?: IndexEmbeddingMeta;
  syncMode: 'incremental' | 'full';
  syncedAt: string;
  fullReplace?: boolean;
}

/**
 * Return true when an entry has an `expiresAt` timestamp at or before `nowMs`
 * AND is not `pinned`.
 */
export function isEntryExpired(
  entry: Pick<MemoryEntry, 'expiresAt' | 'pinned'>,
  nowMs: number
): boolean {
  if (entry.pinned === true || !entry.expiresAt) {
    return false;
  }
  const expMs = Date.parse(entry.expiresAt);
  return Number.isFinite(expMs) && expMs <= nowMs;
}

/**
 * Check whether an entry's scope falls inside a hard `allowedScopes` allowlist.
 * Supports exact match (case-insensitive) and hierarchical sub-scopes (`project:a/sub` under `project:a`),
 * while strictly blocking sibling projects (e.g. `project:b` or `project:a2`).
 */
export function matchesAllowedScopes(
  entryScope: string,
  allowedScopes?: string[]
): boolean {
  if (!allowedScopes || allowedScopes.length === 0) {
    return true;
  }
  const normalizedEntry = entryScope.trim().toLowerCase();
  for (const rawAllowed of allowedScopes) {
    const allowed = rawAllowed.trim().toLowerCase();
    if (!allowed) continue;
    if (normalizedEntry === allowed) {
      return true;
    }
    if (allowed !== 'global' && normalizedEntry.startsWith(`${allowed}/`)) {
      return true;
    }
  }
  return false;
}

function escapeLikePattern(value: string): string {
  return value.replaceAll('\\', '\\\\').replaceAll('%', '\\%').replaceAll('_', '\\_');
}

function buildAllowedScopesSql(
  columnExpr: string,
  allowedScopes: string[]
): { clause: string; params: string[] } | null {
  const normalized = Array.from(
    new Set(
      allowedScopes
        .map((s) => s.trim().toLowerCase())
        .filter((s) => s.length > 0)
    )
  );
  if (normalized.length === 0) {
    return null;
  }
  const branches: string[] = [];
  const params: string[] = [];
  for (const scope of normalized) {
    if (scope === 'global') {
      branches.push(`LOWER(${columnExpr}) = ?`);
      params.push('global');
    } else {
      branches.push(`(LOWER(${columnExpr}) = ? OR LOWER(${columnExpr}) LIKE ? ESCAPE '\\')`);
      params.push(scope, `${escapeLikePattern(scope)}/%`);
    }
  }
  return {
    clause: `(${branches.join(' OR ')})`,
    params,
  };
}

const ISO_DATE_PREFIX_RE = /^(\d{4})-(\d{2})-(\d{2})(?:$|[T\s])/;

/**
 * Parse an ISO-8601 `asOf` timestamp into epoch milliseconds.
 * Rejects malformed strings AND calendar overflow dates (e.g. `"2026-02-31"`).
 */
export function parseAsOfTimestamp(asOf: string): number {
  const trimmed = asOf.trim();
  const dateMatch = ISO_DATE_PREFIX_RE.exec(trimmed);
  if (dateMatch) {
    const year = Number(dateMatch[1]);
    const month = Number(dateMatch[2]);
    const day = Number(dateMatch[3]);
    if (month < 1 || month > 12 || day < 1 || day > 31) {
      throw new Error(`Invalid asOf ISO-8601 calendar date: "${asOf}"`);
    }
    const utcCheck = new Date(Date.UTC(year, month - 1, day));
    if (
      utcCheck.getUTCFullYear() !== year ||
      utcCheck.getUTCMonth() !== month - 1 ||
      utcCheck.getUTCDate() !== day
    ) {
      throw new Error(`Invalid asOf ISO-8601 calendar date: "${asOf}"`);
    }
  }

  const ms = Date.parse(trimmed);
  if (!Number.isFinite(ms)) {
    throw new Error(`Invalid asOf ISO-8601 timestamp: "${asOf}"`);
  }
  return ms;
}

/** Resolve default trust level when omitted on legacy v1 entries. */
export function resolveTrustLevel(
  trustLevel: string | undefined | null,
  status: MemoryStatus
): MemoryTrustLevel {
  if (trustLevel && VALID_TRUST_LEVELS.has(trustLevel)) {
    return trustLevel as MemoryTrustLevel;
  }
  return status === 'inbox' ? 'auto' : 'verified';
}

/**
 * Check whether an entry (or catalog item) was valid at `asOfMs` under bi-temporal rules:
 * `validFrom <= asOf` AND (`validTo IS NULL` OR `validTo > asOf`).
 *
 * For legacy v1 superseded entries lacking an explicit `validTo`, falls back to `updatedAt`
 * as the implicit end of validity so entries superseded before `asOf` are excluded.
 */
export function isEntryValidAsOf(
  entry: {
    validFrom?: string;
    validTo?: string;
    createdAt?: string;
    updatedAt: string;
    status: MemoryStatus;
  },
  asOfMs: number
): boolean {
  const fromStr = entry.validFrom ?? entry.createdAt;
  if (fromStr) {
    const fromMs = Date.parse(fromStr);
    if (Number.isFinite(fromMs) && fromMs > asOfMs) {
      return false;
    }
  }

  const explicitToStr = entry.validTo;
  if (explicitToStr) {
    const toMs = Date.parse(explicitToStr);
    if (Number.isFinite(toMs) && toMs <= asOfMs) {
      return false;
    }
    return true;
  }

  // Legacy v1 superseded entry without explicit validTo: treat updatedAt as implicit validTo
  if (entry.status === 'superseded') {
    const updatedMs = Date.parse(entry.updatedAt);
    if (Number.isFinite(updatedMs) && updatedMs <= asOfMs) {
      return false;
    }
  }

  return true;
}

const MEMORY_META_SELECT_COLS = `
  m.id,
  m.title,
  m.summary,
  m.type,
  m.scope,
  m.tags_json,
  m.keywords_json,
  m.anchors_json,
  m.env,
  m.symptom,
  m.pinned,
  m.expires_at,
  m.needs_review,
  m.review_kind,
  m.review_reason,
  m.status,
  m.confidence,
  m.supersedes,
  m.superseded_by,
  m.source_json,
  m.created_at,
  m.updated_at,
  m.valid_from,
  m.valid_to,
  m.recorded_at,
  m.trust_level,
  m.last_accessed_at,
  m.access_count,
  m.file_path,
  mm.read_count AS mm_read_count,
  mm.last_hit_at AS mm_last_hit_at
`;

const MEMORY_FULL_SELECT_COLS = `
  m.*,
  mm.read_count AS mm_read_count,
  mm.last_hit_at AS mm_last_hit_at
`;

/**
 * Low-level SQLite storage backing MemLoom's rebuildable index at
 * `<vault>/.memloom/index.sqlite` (Schema v4).
 *
 * Uses `SqliteDatabaseAdapter` (preferring built-in `node:sqlite` when FTS5-capable,
 * with automatic graceful fallback to `node-sqlite3-wasm`) and manages:
 * - `memories`: structured metadata, bi-temporal & trust fields, and text snapshot
 * - `memories_fts` / `memories_fts_trigram`: FTS5 virtual tables
 * - `memories_vec`: compact Float32 BLOB embeddings + in-memory matrix cache
 * - `entities` & `memory_edges`: deterministic zero-LLM entity & relation graph
 * - `file_sync_state`: incremental `mtime + sha256` sync fingerprints
 * - `memory_metrics`: pure CQRS read-side observability metrics (`hit_count`, `prefetch_count`, `read_count`)
 */
export class SqliteIndexStore {
  readonly dbPath: string;
  readonly idleCloseMs: number;
  private readonly lockRetryAttempts: number;
  private readonly driverPreference?: SqliteDriverPreference;
  private readonly busyTimeoutMs: number;
  private db: SqliteDatabaseAdapter | null = null;
  private lastOpenedIno: number | null = null;
  private lastOpenedMtimeMs: number | null = null;
  private lastOpenedSize: number | null = null;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private ftsAvailable = false;
  private anchorsFtsAvailable = false;
  private trigramAvailable = false;
  private recoveredFromCorruption = false;

  // In-memory sync metadata updated on 0-change no-op syncs without touching SQLite
  private lastNoopSyncMode?: 'incremental' | 'full';
  private lastNoopSyncedAt?: string;

  // In-memory compact vector matrix cache (invalidated on any vector mutation or reopen)
  private vectorCacheVersion = 0;
  private cachedFullVectorMatrix: CompactVectorMatrix | null = null;

  constructor(dbPath: string, options?: SqliteIndexStoreOptions) {
    this.dbPath = dbPath;
    const rawIdle =
      dbPath === ':memory:'
        ? 0
        : (options?.idleCloseMs ?? DEFAULT_IDLE_CLOSE_MS);
    this.idleCloseMs = Math.max(0, Math.floor(rawIdle));
    this.lockRetryAttempts = Math.max(
      0,
      Math.floor(options?.lockRetryAttempts ?? LOCK_RETRY_ATTEMPTS)
    );
    this.driverPreference = options?.driver;
    this.busyTimeoutMs = options?.busyTimeoutMs ?? 5_000;
  }

  get isOpen(): boolean {
    return this.db !== null && this.db.isOpen;
  }

  get driver(): SqliteDriverKind {
    return this.db ? this.db.driver : resolveSqliteDriver(this.driverPreference);
  }

  get hasFtsIndex(): boolean {
    return this.ftsAvailable;
  }

  get hasAnchorsFtsIndex(): boolean {
    return this.anchorsFtsAvailable;
  }

  get hasTrigramIndex(): boolean {
    return this.trigramAvailable;
  }

  /** Return current persisted `meta.schema_version` (e.g. `'4'`). */
  getSchemaVersion(): string | null {
    const db = this.ensureDb();
    const row = db.get("SELECT value FROM meta WHERE key = 'schema_version'");
    return row && typeof row.value === 'string' ? row.value : null;
  }

  /** Return and clear whether the last `open()` auto-healed a corrupted SQLite file. */
  consumeRecoveredFlag(): boolean {
    const val = this.recoveredFromCorruption;
    this.recoveredFromCorruption = false;
    return val;
  }

  /**
   * Record a 0-change no-op incremental sync in memory WITHOUT opening a SQLite
   * write transaction or modifying `index.sqlite` on disk.
   */
  recordNoopSync(syncMode: 'incremental' | 'full', syncedAt: string): void {
    this.lastNoopSyncMode = syncMode;
    this.lastNoopSyncedAt = syncedAt;
  }

  /**
   * Verify SQLite integrity (`PRAGMA quick_check`). Intended ONLY for explicit
   * `doctor` diagnostics or corruption recovery — NOT the read/sync hot path.
   * If corrupted, deletes and recreates a clean empty DB and returns `false`.
   */
  verifyOrHealIntegrity(): boolean {
    try {
      const db = this.ensureDb();
      const row = db.get('PRAGMA quick_check');
      const status = row ? String(Object.values(row)[0] ?? '').toLowerCase() : '';
      if (status === 'ok') {
        return !this.consumeRecoveredFlag();
      }
    } catch {
      // Fall through to heal below
    }

    if (this.dbPath !== ':memory:') {
      this.resetCorruptFile();
      this.open();
      this.recoveredFromCorruption = false;
      return false;
    }
    return true;
  }

  private resetCorruptFile(): void {
    this.close();
    if (this.dbPath === ':memory:') return;
    for (const suffix of ['', '-wal', '-shm', '-journal']) {
      try {
        fs.rmSync(`${this.dbPath}${suffix}`, { force: true });
      } catch {
        // Ignore cleanup failures
      }
    }
    try {
      fs.rmSync(`${this.dbPath}.lock`, { recursive: true, force: true });
      fs.rmSync(`${this.dbPath}.lock.owner`, { force: true });
    } catch {
      // Ignore cleanup failures
    }
  }

  private invalidateVectorCache(): void {
    this.vectorCacheVersion += 1;
    this.cachedFullVectorMatrix = null;
  }

  /** Open (or create) the SQLite database and initialize/migrate schema idempotently. */
  open(): void {
    if (this.isOpen) {
      if (this.dbPath !== ':memory:') {
        this.scheduleIdleClose();
      }
      return;
    }

    if (this.dbPath === ':memory:') {
      const db = openSqliteDatabase(this.dbPath, {
        driver: this.driverPreference,
        busyTimeoutMs: this.busyTimeoutMs,
      });
      try {
        this.initSchema(db);
        this.db = db;
        this.invalidateVectorCache();
      } catch (err) {
        if (db.isOpen) {
          db.close();
        }
        throw err;
      }
      return;
    }

    const dir = path.dirname(this.dbPath);
    fs.mkdirSync(dir, { recursive: true });

    const effectiveDriver = resolveSqliteDriver(this.driverPreference);
    const usesDirLock = effectiveDriver === 'wasm';
    const lockDir = `${this.dbPath}.lock`;
    const ownerFile = `${this.dbPath}.lock.owner`;
    const maxAttempts = this.lockRetryAttempts;
    let corruptionRetried = false;

    for (let attempt = 0; attempt <= maxAttempts; attempt++) {
      if (usesDirLock) {
        const lockState = inspectLockState(lockDir, ownerFile);
        if (lockState.exists) {
          if (lockState.stale) {
            removeStaleLock(lockDir, ownerFile);
          } else if (attempt < maxAttempts) {
            sleepSync(LOCK_RETRY_DELAY_MS);
            continue;
          } else {
            const holder =
              lockState.ownerPid !== undefined
                ? `active process PID ${lockState.ownerPid}`
                : 'another active process';
            throw new Error(
              `Database "${this.dbPath}" is locked by ${holder} (${lockDir})`
            );
          }
        }
      }

      let db: SqliteDatabaseAdapter | null = null;
      try {
        db = openSqliteDatabase(this.dbPath, {
          driver: effectiveDriver,
          busyTimeoutMs: this.busyTimeoutMs,
        });
        this.initSchema(db);
        this.db = db;
        this.invalidateVectorCache();
        if (db.usesDirectoryLock) {
          writeLockOwner(ownerFile);
        }
        this.refreshFileSnapshot();
        activeFileStores.add(this);
        registerProcessCleanupOnce();
        this.scheduleIdleClose();
        return;
      } catch (err) {
        if (db && db.isOpen) {
          try {
            db.close();
          } catch {
            // Ignore secondary close error
          }
        }

        const msg = err instanceof Error ? err.message : String(err);
        if (!corruptionRetried && CORRUPT_DB_ERROR_RE.test(msg)) {
          corruptionRetried = true;
          this.resetCorruptFile();
          this.recoveredFromCorruption = true;
          continue;
        }

        if (LOCK_ERROR_RE.test(msg)) {
          if (usesDirLock) {
            const afterState = inspectLockState(lockDir, ownerFile);
            if (afterState.exists && afterState.stale && attempt < maxAttempts) {
              removeStaleLock(lockDir, ownerFile);
              continue;
            }
            if (attempt < maxAttempts) {
              sleepSync(LOCK_RETRY_DELAY_MS);
              continue;
            }
            if (afterState.exists && afterState.ownerPid !== undefined) {
              throw new Error(
                `Database "${this.dbPath}" is locked by active process PID ${afterState.ownerPid} (${lockDir})`
              );
            }
          } else if (attempt < maxAttempts) {
            sleepSync(LOCK_RETRY_DELAY_MS);
            continue;
          }
        }
        throw err;
      }
    }
  }

  /** Close the database cleanly and release lock/owner metadata and file descriptor. */
  close(): void {
    this.clearIdleTimer();
    activeFileStores.delete(this);
    if (this.db && this.db.isOpen) {
      this.db.close();
    }
    this.db = null;
    this.lastOpenedIno = null;
    this.lastOpenedMtimeMs = null;
    this.lastOpenedSize = null;
    this.invalidateVectorCache();

    if (this.dbPath !== ':memory:') {
      const hasOtherLocalOpen = Array.from(activeFileStores).some(
        (store) => store.dbPath === this.dbPath && store.isOpen
      );
      if (!hasOtherLocalOpen) {
        const ownerFile = `${this.dbPath}.lock.owner`;
        const owner = readLockOwner(ownerFile);
        if (owner !== null && owner.pid === process.pid) {
          try {
            fs.rmSync(ownerFile, { force: true });
          } catch {
            // Ignore cleanup failure
          }
        }
      }
    }
  }

  private clearIdleTimer(): void {
    if (this.idleTimer !== null) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private scheduleIdleClose(): void {
    if (this.dbPath === ':memory:' || this.idleCloseMs <= 0) {
      return;
    }
    this.clearIdleTimer();
    const timer = setTimeout(() => {
      this.idleTimer = null;
      if (this.db && this.db.isOpen && !this.db.inTransaction) {
        this.close();
      }
    }, this.idleCloseMs);
    timer.unref?.();
    this.idleTimer = timer;
  }

  private refreshFileSnapshot(): void {
    if (this.dbPath === ':memory:') {
      return;
    }
    const snap = statDbFile(this.dbPath);
    if (snap) {
      this.lastOpenedIno = snap.ino;
      this.lastOpenedMtimeMs = snap.mtimeMs;
      this.lastOpenedSize = snap.size;
    } else {
      this.lastOpenedIno = null;
      this.lastOpenedMtimeMs = null;
      this.lastOpenedSize = null;
    }
  }

  private ensureDb(): SqliteDatabaseAdapter {
    if (this.isOpen && this.dbPath !== ':memory:' && !this.db!.inTransaction) {
      const snap = statDbFile(this.dbPath);
      const needsReopen =
        this.db!.driver === 'node' || this.db!.driver === 'better-sqlite3'
          ? snap === null || snap.ino !== this.lastOpenedIno
          : snap === null ||
            snap.mtimeMs !== this.lastOpenedMtimeMs ||
            snap.size !== this.lastOpenedSize;
      if (needsReopen) {
        this.close();
      }
    }

    if (!this.isOpen) {
      this.open();
    } else {
      this.scheduleIdleClose();
    }
    return this.db!;
  }

  private initSchema(db: SqliteDatabaseAdapter): void {
    const res = initializeAndMigrateSchema(db);
    this.ftsAvailable = res.ftsAvailable;
    this.anchorsFtsAvailable = res.anchorsFtsAvailable;
    this.trigramAvailable = res.trigramAvailable;
  }

  /** Run a synchronous callback inside a SQLite transaction. */
  withTransaction<T>(fn: () => T): T {
    const db = this.ensureDb();
    const startedHere = !db.inTransaction;
    if (startedHere) {
      db.exec('BEGIN');
    }
    try {
      const result = fn();
      if (startedHere) {
        db.exec('COMMIT');
        this.refreshFileSnapshot();
        this.scheduleIdleClose();
      }
      return result;
    } catch (err) {
      if (startedHere && db.inTransaction) {
        try {
          db.exec('ROLLBACK');
        } catch {
          // Ignore rollback failure on broken state
        }
      }
      throw err;
    }
  }

  /** Insert or update a single memory across metadata, FTS5, vector, graph, and optional file_sync_state tables. */
  upsertRow(input: UpsertIndexRowInput, embeddingMeta?: IndexEmbeddingMeta): void {
    this.withTransaction(() => {
      const shouldStampMeta =
        embeddingMeta !== undefined && !this.hasEmbeddingMeta();
      this.upsertRowInternal(input);
      if (shouldStampMeta) {
        this.setIndexEmbeddingMetaInternal(embeddingMeta);
      }
      this.touchLastIndexedAt();
    });
    this.invalidateVectorCache();
  }

  /** Insert or update a batch of memories in a single transaction. */
  upsertRows(inputs: UpsertIndexRowInput[], embeddingMeta?: IndexEmbeddingMeta): void {
    if (inputs.length === 0) return;
    this.withTransaction(() => {
      const shouldStampMeta =
        embeddingMeta !== undefined && !this.hasEmbeddingMeta();
      for (const item of inputs) {
        this.upsertRowInternal(item);
      }
      if (shouldStampMeta) {
        this.setIndexEmbeddingMetaInternal(embeddingMeta);
      }
      this.touchLastIndexedAt();
    });
    this.invalidateVectorCache();
  }

  /** Wipe and rebuild all indexed rows atomically in a single transaction (preserving `memory_metrics`). */
  replaceAllRows(
    inputs: UpsertIndexRowInput[],
    embeddingMeta?: IndexEmbeddingMeta
  ): void {
    this.withTransaction(() => {
      const db = this.ensureDb();
      db.exec(
        'DELETE FROM memories; DELETE FROM memories_vec; DELETE FROM file_sync_state; DELETE FROM memory_edges; DELETE FROM entities;'
      );
      if (this.ftsAvailable) {
        db.exec('DELETE FROM memories_fts;');
      }
      if (this.anchorsFtsAvailable) {
        db.exec('DELETE FROM memories_fts_anchors;');
      }
      if (this.trigramAvailable) {
        db.exec('DELETE FROM memories_fts_trigram;');
      }
      for (const item of inputs) {
        this.upsertRowInternal(item);
      }
      if (embeddingMeta !== undefined) {
        this.setIndexEmbeddingMetaInternal(embeddingMeta);
      }
      this.touchLastIndexedAt();
    });
    this.invalidateVectorCache();
  }

  /** Return all persisted file sync fingerprints keyed by vault-relative POSIX `filePath`. */
  getFileSyncStates(): Map<string, FileSyncRecord> {
    const db = this.ensureDb();
    const rows = db.all(
      'SELECT file_path, memory_id, mtime_ms, size, sha256, synced_at FROM file_sync_state'
    );
    const map = new Map<string, FileSyncRecord>();
    for (const row of rows) {
      const filePath = String(row.file_path);
      map.set(filePath, {
        filePath,
        memoryId: String(row.memory_id),
        mtimeMs: Number(row.mtime_ms ?? 0),
        size: Number(row.size ?? 0),
        sha256: String(row.sha256 ?? ''),
        syncedAt: String(row.synced_at ?? ''),
      });
    }
    return map;
  }

  /**
   * Atomically apply an incremental or full Markdown-to-SQLite sync batch
   * while preserving `memory_metrics`.
   *
   * Strictly skips opening any SQLite write transaction when 0 rows/fingerprints changed!
   */
  applySyncTransaction(input: ApplySyncTransactionInput): void {
    const hasMutations =
      Boolean(input.fullReplace) ||
      input.upserts.length > 0 ||
      input.touchedFingerprints.length > 0 ||
      input.deleteMemoryIds.length > 0 ||
      input.deleteFilePaths.length > 0;

    if (!hasMutations) {
      this.recordNoopSync(input.syncMode, input.syncedAt);
      return;
    }

    this.withTransaction(() => {
      const db = this.ensureDb();
      if (input.fullReplace) {
        db.exec(
          'DELETE FROM memories; DELETE FROM memories_vec; DELETE FROM file_sync_state; DELETE FROM memory_edges; DELETE FROM entities;'
        );
        if (this.ftsAvailable) {
          db.exec('DELETE FROM memories_fts;');
        }
        if (this.anchorsFtsAvailable) {
          db.exec('DELETE FROM memories_fts_anchors;');
        }
        if (this.trigramAvailable) {
          db.exec('DELETE FROM memories_fts_trigram;');
        }
      } else {
        for (const id of input.deleteMemoryIds) {
          db.run('DELETE FROM memories WHERE id = ?', [id]);
          if (this.ftsAvailable) {
            db.run('DELETE FROM memories_fts WHERE id = ?', [id]);
          }
          if (this.anchorsFtsAvailable) {
            db.run('DELETE FROM memories_fts_anchors WHERE id = ?', [id]);
          }
          if (this.trigramAvailable) {
            db.run('DELETE FROM memories_fts_trigram WHERE id = ?', [id]);
          }
          db.run('DELETE FROM memories_vec WHERE id = ?', [id]);
          db.run('DELETE FROM memory_metrics WHERE memory_id = ?', [id]);
          deleteMemoryGraphRows(db, id);
        }
        for (const fp of input.deleteFilePaths) {
          db.run('DELETE FROM file_sync_state WHERE file_path = ?', [fp]);
        }
      }

      const shouldStampMeta =
        input.embeddingMeta !== undefined &&
        (input.fullReplace || !this.hasEmbeddingMeta());

      for (const item of input.upserts) {
        this.upsertRowInternal({
          ...item.row,
          fingerprint: item.fingerprint,
          syncedAt: input.syncedAt,
        });
      }

      for (const touched of input.touchedFingerprints) {
        db.run(
          `INSERT OR REPLACE INTO file_sync_state (
            file_path, memory_id, mtime_ms, size, sha256, synced_at
          ) VALUES (?, ?, ?, ?, ?, ?)`,
          [
            touched.fingerprint.filePath,
            touched.memoryId,
            touched.fingerprint.mtimeMs,
            touched.fingerprint.size,
            touched.fingerprint.sha256,
            input.syncedAt,
          ]
        );
      }

      if (input.fullReplace) {
        db.exec(
          'DELETE FROM memory_metrics WHERE memory_id NOT IN (SELECT id FROM memories);'
        );
      }

      if (shouldStampMeta && input.embeddingMeta) {
        this.setIndexEmbeddingMetaInternal(input.embeddingMeta);
      }

      db.run('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)', [
        'last_synced_at',
        input.syncedAt,
      ]);
      db.run('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)', [
        'sync_mode',
        input.syncMode,
      ]);
      if (
        input.fullReplace ||
        input.upserts.length > 0 ||
        input.deleteMemoryIds.length > 0
      ) {
        this.touchLastIndexedAt();
      }
    });

    this.lastNoopSyncMode = input.syncMode;
    this.lastNoopSyncedAt = input.syncedAt;
    if (
      input.fullReplace ||
      input.upserts.length > 0 ||
      input.deleteMemoryIds.length > 0
    ) {
      this.invalidateVectorCache();
    }
  }

  /** Read persisted embedding metadata (`embedding_provider`, `embedding_model`, `embedding_dimensions`). */
  getIndexEmbeddingMeta(): IndexEmbeddingMeta {
    const db = this.ensureDb();
    const rows = db.all(
      "SELECT key, value FROM meta WHERE key IN ('embedding_provider', 'embedding_model', 'embedding_dimensions')"
    );

    const meta: IndexEmbeddingMeta = {};
    for (const row of rows) {
      const key = String(row.key);
      const val = typeof row.value === 'string' ? row.value : '';
      if (key === 'embedding_provider' && val) {
        meta.provider = val;
      } else if (key === 'embedding_model' && val) {
        meta.model = val;
      } else if (key === 'embedding_dimensions' && val) {
        const parsed = Number(val);
        if (Number.isFinite(parsed) && parsed >= 0) {
          meta.dimensions = parsed;
        }
      }
    }

    if (meta.provider === undefined || meta.dimensions === undefined) {
      const vecSample = db.get(
        'SELECT provider, dimensions FROM memories_vec LIMIT 1'
      );
      if (vecSample) {
        if (meta.provider === undefined && typeof vecSample.provider === 'string') {
          meta.provider = vecSample.provider;
        }
        if (meta.dimensions === undefined && vecSample.dimensions !== null) {
          const parsed = Number(vecSample.dimensions);
          if (Number.isFinite(parsed) && parsed >= 0) {
            meta.dimensions = parsed;
          }
        }
      }
    }

    return meta;
  }

  /** Return all distinct vector dimensions currently stored in `memories_vec`. */
  getDistinctVectorDimensions(): number[] {
    const db = this.ensureDb();
    const rows = db.all(
      'SELECT DISTINCT dimensions FROM memories_vec ORDER BY dimensions ASC'
    );
    return rows
      .map((r) => Number(r.dimensions))
      .filter((n) => Number.isFinite(n) && n > 0);
  }

  /** Persist embedding metadata into the `meta` table. */
  setIndexEmbeddingMeta(meta: IndexEmbeddingMeta): void {
    this.withTransaction(() => {
      this.setIndexEmbeddingMetaInternal(meta);
    });
  }

  /** Remove a memory by ID from all index tables (including graph edges & orphaned metrics). */
  deleteRow(id: string): boolean {
    const deleted = this.withTransaction(() => {
      const db = this.ensureDb();
      const res = db.run('DELETE FROM memories WHERE id = ?', [id]);
      if (this.ftsAvailable) {
        db.run('DELETE FROM memories_fts WHERE id = ?', [id]);
      }
      if (this.anchorsFtsAvailable) {
        db.run('DELETE FROM memories_fts_anchors WHERE id = ?', [id]);
      }
      if (this.trigramAvailable) {
        db.run('DELETE FROM memories_fts_trigram WHERE id = ?', [id]);
      }
      db.run('DELETE FROM memories_vec WHERE id = ?', [id]);
      db.run('DELETE FROM file_sync_state WHERE memory_id = ?', [id]);
      db.run('DELETE FROM memory_metrics WHERE memory_id = ?', [id]);
      deleteMemoryGraphRows(db, id);
      this.touchLastIndexedAt();
      return res.changes > 0;
    });
    if (deleted) {
      this.invalidateVectorCache();
    }
    return deleted;
  }

  /** Retrieve a single indexed MemoryEntry by ID (with CQRS read metrics hydrated). */
  getEntry(id: string): MemoryEntry | null {
    const db = this.ensureDb();
    const row = db.get(
      `SELECT ${MEMORY_FULL_SELECT_COLS}
       FROM memories m
       LEFT JOIN memory_metrics mm ON mm.memory_id = m.id
       WHERE m.id = ?`,
      [id]
    );
    return row ? rowToMemoryEntry(row) : null;
  }

  /** Retrieve multiple indexed MemoryEntries by IDs as a Map (with CQRS read metrics hydrated). */
  getEntriesByIds(ids: string[]): Map<string, MemoryEntry> {
    const result = new Map<string, MemoryEntry>();
    if (ids.length === 0) return result;

    const db = this.ensureDb();
    const chunkSize = 200;
    for (let i = 0; i < ids.length; i += chunkSize) {
      const chunk = ids.slice(i, i + chunkSize);
      const placeholders = chunk.map(() => '?').join(', ');
      const rows = db.all(
        `SELECT ${MEMORY_FULL_SELECT_COLS}
         FROM memories m
         LEFT JOIN memory_metrics mm ON mm.memory_id = m.id
         WHERE m.id IN (${placeholders})`,
        chunk
      );
      for (const row of rows) {
        const entry = rowToMemoryEntry(row);
        result.set(entry.id, entry);
      }
    }
    return result;
  }

  /** Retrieve all indexed entries matching optional basic SQL-level filters. */
  listEntries(filter?: {
    statuses?: MemoryStatus[];
    types?: MemoryType[];
    scope?: string;
    allowedScopes?: string[];
  }): MemoryEntry[] {
    const db = this.ensureDb();
    const where: string[] = [];
    const params: SqliteParam[] = [];

    if (filter?.statuses && filter.statuses.length > 0) {
      where.push(`m.status IN (${filter.statuses.map(() => '?').join(', ')})`);
      params.push(...filter.statuses);
    }
    if (filter?.types && filter.types.length > 0) {
      where.push(`m.type IN (${filter.types.map(() => '?').join(', ')})`);
      params.push(...filter.types);
    }
    if (filter?.scope) {
      where.push('m.scope = ?');
      params.push(filter.scope);
    }
    if (filter?.allowedScopes && filter.allowedScopes.length > 0) {
      const scopeSql = buildAllowedScopesSql('m.scope', filter.allowedScopes);
      if (scopeSql) {
        where.push(scopeSql.clause);
        params.push(...scopeSql.params);
      }
    }

    const sql =
      where.length > 0
        ? `SELECT ${MEMORY_FULL_SELECT_COLS} FROM memories m LEFT JOIN memory_metrics mm ON mm.memory_id = m.id WHERE ${where.join(' AND ')}`
        : `SELECT ${MEMORY_FULL_SELECT_COLS} FROM memories m LEFT JOIN memory_metrics mm ON mm.memory_id = m.id`;

    const rows = db.all(sql, params);
    return rows.map(rowToMemoryEntry);
  }

  /**
   * Lightweight metadata listing WITHOUT loading full Markdown `content` bodies.
   * Designed for fast candidate filtering, vector scoring, and timeline queries.
   */
  listMemoryMeta(filter?: {
    statuses?: MemoryStatus[];
    types?: MemoryType[];
    scope?: string;
    allowedScopes?: string[];
    limit?: number;
  }): MemoryMetaRow[] {
    const db = this.ensureDb();
    const where: string[] = [];
    const params: SqliteParam[] = [];

    if (filter?.statuses && filter.statuses.length > 0) {
      where.push(`m.status IN (${filter.statuses.map(() => '?').join(', ')})`);
      params.push(...filter.statuses);
    }
    if (filter?.types && filter.types.length > 0) {
      where.push(`m.type IN (${filter.types.map(() => '?').join(', ')})`);
      params.push(...filter.types);
    }
    if (filter?.scope) {
      where.push('m.scope = ?');
      params.push(filter.scope);
    }
    if (filter?.allowedScopes && filter.allowedScopes.length > 0) {
      const scopeSql = buildAllowedScopesSql('m.scope', filter.allowedScopes);
      if (scopeSql) {
        where.push(scopeSql.clause);
        params.push(...scopeSql.params);
      }
    }

    let sql = `
      SELECT ${MEMORY_META_SELECT_COLS}
      FROM memories m
      LEFT JOIN memory_metrics mm ON mm.memory_id = m.id
      ${where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''}
      ORDER BY m.updated_at DESC, m.id ASC
    `;

    if (filter?.limit !== undefined && filter.limit > 0) {
      sql += ' LIMIT ?';
      params.push(Math.floor(filter.limit));
    }

    const rows = db.all(sql, params);
    return rows.map(rowToMemoryMeta);
  }

  /**
   * Return chronologically adjacent memories around `memoryId` in the same scope/project
   * (ordered oldest -> newest, without loading full Markdown bodies).
   */
  getTimeline(
    memoryId: string,
    options?: TimelineQueryOptions
  ): TimelineResult {
    const db = this.ensureDb();
    const targetRow = db.get(
      `SELECT ${MEMORY_META_SELECT_COLS}
       FROM memories m
       LEFT JOIN memory_metrics mm ON mm.memory_id = m.id
       WHERE m.id = ?`,
      [memoryId]
    );
    if (!targetRow) {
      return {
        target: null,
        before: [],
        after: [],
        timeline: [],
      };
    }

    const target = rowToMemoryMeta(targetRow);
    const anchorTs = target.validFrom || target.createdAt;
    const beforeLimit = Math.max(0, Math.floor(options?.before ?? 5));
    const afterLimit = Math.max(0, Math.floor(options?.after ?? 5));
    const sameScope = options?.sameScope !== false;
    const effectiveScope = options?.scope?.trim()
      ? options.scope.trim()
      : sameScope
        ? target.scope
        : undefined;
    const statuses: MemoryStatus[] =
      options?.statuses && options.statuses.length > 0
        ? options.statuses
        : ['active', 'superseded'];
    const includeTarget = options?.includeTarget !== false;

    const baseWhere: string[] = ['m.id != ?'];
    const baseParams: SqliteParam[] = [target.id];

    if (effectiveScope) {
      baseWhere.push('m.scope = ?');
      baseParams.push(effectiveScope);
    }
    if (statuses.length > 0) {
      baseWhere.push(`m.status IN (${statuses.map(() => '?').join(', ')})`);
      baseParams.push(...statuses);
    }

    const tsExpr = 'COALESCE(m.valid_from, m.created_at)';

    let before: MemoryMetaRow[] = [];
    if (beforeLimit > 0) {
      const beforeRows = db.all(
        `SELECT ${MEMORY_META_SELECT_COLS}
         FROM memories m
         LEFT JOIN memory_metrics mm ON mm.memory_id = m.id
         WHERE ${baseWhere.join(' AND ')}
           AND (${tsExpr} < ? OR (${tsExpr} = ? AND m.id < ?))
         ORDER BY ${tsExpr} DESC, m.id DESC
         LIMIT ?`,
        [...baseParams, anchorTs, anchorTs, target.id, beforeLimit]
      );
      before = beforeRows.map(rowToMemoryMeta).reverse();
    }

    let after: MemoryMetaRow[] = [];
    if (afterLimit > 0) {
      const afterRows = db.all(
        `SELECT ${MEMORY_META_SELECT_COLS}
         FROM memories m
         LEFT JOIN memory_metrics mm ON mm.memory_id = m.id
         WHERE ${baseWhere.join(' AND ')}
           AND (${tsExpr} > ? OR (${tsExpr} = ? AND m.id > ?))
         ORDER BY ${tsExpr} ASC, m.id ASC
         LIMIT ?`,
        [...baseParams, anchorTs, anchorTs, target.id, afterLimit]
      );
      after = afterRows.map(rowToMemoryMeta);
    }

    const timeline = includeTarget
      ? [...before, target, ...after]
      : [...before, ...after];

    return {
      target,
      scope: effectiveScope,
      anchorTimestamp: anchorTs,
      before,
      after,
      timeline,
    };
  }

  /** Return all deterministically extracted entities linked to a memory. */
  getEntitiesForMemory(memoryId: string): EntityRecord[] {
    const db = this.ensureDb();
    const rows = db.all(
      `SELECT DISTINCT e.id, e.name, e.kind, e.scope, e.created_at, e.updated_at
       FROM memory_edges me
       INNER JOIN entities e ON e.id = me.target_id
       WHERE me.source_id = ?
       ORDER BY me.weight DESC, e.id ASC`,
      [memoryId]
    );
    return rows.map(rowToEntityRecord);
  }

  /** List persisted entities with optional kind/scope filtering. */
  listEntities(filter?: {
    kind?: EntityKind;
    scope?: string;
    limit?: number;
  }): EntityRecord[] {
    const db = this.ensureDb();
    const where: string[] = [];
    const params: SqliteParam[] = [];
    if (filter?.kind) {
      where.push('kind = ?');
      params.push(filter.kind);
    }
    if (filter?.scope) {
      where.push('scope = ?');
      params.push(filter.scope);
    }
    let sql = `
      SELECT id, name, kind, scope, created_at, updated_at
      FROM entities
      ${where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''}
      ORDER BY updated_at DESC, id ASC
    `;
    if (filter?.limit !== undefined && filter.limit > 0) {
      sql += ' LIMIT ?';
      params.push(Math.floor(filter.limit));
    }
    return db.all(sql, params).map(rowToEntityRecord);
  }

  /** Query persisted edges touching a memory (`out`, `in`, or `both`). */
  getEdgesForMemory(
    memoryId: string,
    options?: {
      relations?: string[];
      direction?: 'out' | 'in' | 'both';
      limit?: number;
    }
  ): MemoryEdgeRecord[] {
    const db = this.ensureDb();
    const direction = options?.direction ?? 'out';
    const where: string[] = [];
    const params: SqliteParam[] = [];

    if (direction === 'out') {
      where.push('source_id = ?');
      params.push(memoryId);
    } else if (direction === 'in') {
      where.push('target_id = ?');
      params.push(memoryId);
    } else {
      where.push('(source_id = ? OR target_id = ?)');
      params.push(memoryId, memoryId);
    }

    if (options?.relations && options.relations.length > 0) {
      where.push(
        `relation IN (${options.relations.map(() => '?').join(', ')})`
      );
      params.push(...options.relations);
    }

    let sql = `
      SELECT source_id, target_id, relation, weight, created_at
      FROM memory_edges
      WHERE ${where.join(' AND ')}
      ORDER BY weight DESC, target_id ASC
    `;
    if (options?.limit !== undefined && options.limit > 0) {
      sql += ' LIMIT ?';
      params.push(Math.floor(options.limit));
    }

    return db.all(sql, params).map(rowToMemoryEdgeRecord);
  }

  /**
   * 1-hop related memory IDs via persisted `memory_edges` (`supersedes`,
   * `superseded_by`, `wikilink`, `shared_anchor`).
   */
  getRelatedMemoryIds(
    memoryId: string,
    options?: { relations?: string[]; limit?: number }
  ): Array<{ memoryId: string; relation: string; weight: number }> {
    const db = this.ensureDb();
    const relations =
      options?.relations && options.relations.length > 0
        ? options.relations
        : ['supersedes', 'superseded_by', 'wikilink', 'shared_anchor'];
    const limit = Math.max(1, Math.floor(options?.limit ?? 20));
    const placeholders = relations.map(() => '?').join(', ');

    const rows = db.all(
      `SELECT me.target_id AS peer_id, me.relation, me.weight
       FROM memory_edges me
       INNER JOIN memories m ON m.id = me.target_id
       WHERE me.source_id = ? AND me.relation IN (${placeholders})
       UNION
       SELECT me.source_id AS peer_id, me.relation, me.weight
       FROM memory_edges me
       INNER JOIN memories m ON m.id = me.source_id
       WHERE me.target_id = ? AND me.relation IN (${placeholders})
       ORDER BY weight DESC, peer_id ASC
       LIMIT ?`,
      [memoryId, ...relations, memoryId, ...relations, limit]
    );

    const bestByPeer = new Map<
      string,
      { memoryId: string; relation: string; weight: number }
    >();
    for (const row of rows) {
      const peerId = String(row.peer_id);
      if (!peerId || peerId === memoryId) continue;
      const weight = Number(row.weight ?? 0);
      const prev = bestByPeer.get(peerId);
      if (!prev || weight > prev.weight) {
        bestByPeer.set(peerId, {
          memoryId: peerId,
          relation: String(row.relation),
          weight,
        });
      }
    }
    return Array.from(bestByPeer.values())
      .sort((a, b) => b.weight - a.weight || a.memoryId.localeCompare(b.memoryId))
      .slice(0, limit);
  }

  /**
   * Fast Progressive Disclosure L1 catalog query returning compact metadata rows
   * without transferring full Markdown content bodies across the SQLite boundary.
   */
  queryCatalog(query?: MemoryIndexQuery, now?: Date): MemoryCatalogItem[] {
    const db = this.ensureDb();
    const asOfMs =
      query?.asOf !== undefined && query.asOf.trim() !== ''
        ? parseAsOfTimestamp(query.asOf)
        : null;
    const nowMs = (now ?? new Date()).getTime();

    let statuses: MemoryStatus[];
    if (query?.status !== undefined) {
      statuses = Array.isArray(query.status) ? query.status : [query.status];
    } else if (asOfMs !== null) {
      statuses = ['active', 'superseded'];
    } else {
      statuses = ['active'];
    }

    const where: string[] = [];
    const params: SqliteParam[] = [];

    if (statuses.length > 0) {
      where.push(`status IN (${statuses.map(() => '?').join(', ')})`);
      params.push(...statuses);
    }
    if (query?.types && query.types.length > 0) {
      where.push(`type IN (${query.types.map(() => '?').join(', ')})`);
      params.push(...query.types);
    }
    if (query?.scope) {
      where.push('scope = ?');
      params.push(query.scope);
    }

    const sql = `
      SELECT
        id,
        title,
        COALESCE(NULLIF(TRIM(summary), ''), substr(content, 1, 240)) AS summary_preview,
        type,
        scope,
        tags_json,
        keywords_json,
        anchors_json,
        pinned,
        expires_at,
        needs_review,
        status,
        created_at,
        updated_at,
        valid_from,
        valid_to,
        trust_level,
        file_path
      FROM memories
      ${where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''}
      ORDER BY updated_at DESC, id ASC
    `;

    const rows = db.all(sql, params);
    const items: MemoryCatalogItem[] = [];
    const limit =
      query?.limit !== undefined && query.limit > 0
        ? Math.floor(query.limit)
        : undefined;

    for (const row of rows) {
      const status = String(row.status) as MemoryStatus;
      const createdAt = String(row.created_at);
      const updatedAt = String(row.updated_at);
      const validFrom =
        typeof row.valid_from === 'string' ? row.valid_from : createdAt;
      const validTo =
        typeof row.valid_to === 'string' ? row.valid_to : undefined;
      const pinned = Number(row.pinned ?? 0) === 1;
      const expiresAt =
        typeof row.expires_at === 'string' ? row.expires_at : undefined;
      const needsReview = Number(row.needs_review ?? 0) === 1;

      if (
        asOfMs !== null &&
        !isEntryValidAsOf(
          { validFrom, validTo, createdAt, updatedAt, status },
          asOfMs
        )
      ) {
        continue;
      }

      if (asOfMs === null && isEntryExpired({ expiresAt, pinned }, nowMs)) {
        continue;
      }

      const keywords = parseStringArrayJson(row.keywords_json);
      const anchors = parseStringArrayJson(row.anchors_json);

      const item: MemoryCatalogItem = {
        id: String(row.id),
        title: String(row.title),
        type: String(row.type) as MemoryType,
        scope: String(row.scope),
        status,
        summary: compactSummary(String(row.summary_preview ?? ''), String(row.title)),
        tags: parseStringArrayJson(row.tags_json),
        updatedAt,
        trustLevel: resolveTrustLevel(
          typeof row.trust_level === 'string' ? row.trust_level : undefined,
          status
        ),
        filePath: String(row.file_path),
      };

      if (keywords.length > 0) item.keywords = keywords;
      if (anchors.length > 0) item.anchors = anchors;
      if (pinned) item.pinned = true;
      if (expiresAt) item.expiresAt = expiresAt;
      if (needsReview) item.needsReview = true;
      if (validFrom) item.validFrom = validFrom;
      if (validTo) item.validTo = validTo;

      items.push(item);
      if (limit !== undefined && items.length >= limit) {
        break;
      }
    }

    return items;
  }

  /**
   * Execute an FTS5 BM25 query with column weights:
   * title (5.0) > keywords (4.5) > tags (3.0) > summary (2.5) > content (1.5).
   * Returns matches ordered best-first (lowest/most negative bm25 first).
   */
  queryFts(
    matchExpression: string,
    options?: {
      limit?: number;
      statuses?: MemoryStatus[];
      types?: MemoryType[];
      strictScope?: string;
      allowedScopes?: string[];
    }
  ): FtsMatchRow[] {
    if (!this.ftsAvailable) {
      return this.queryLikeFallback(matchExpression, options);
    }
    return this.queryFtsTable('memories_fts', matchExpression, options);
  }

  /**
   * Execute an FTS5 BM25 query against the dedicated `memories_fts_anchors` virtual table
   * (`title`, `anchors`, `tags`, `env`, `scope`) so 200-line bodies never dilute exact anchor BM25 `|D|`.
   * Column weights: anchors (8.0) > title (4.0) > tags (2.5) > env (2.0) > scope (1.0).
   */
  queryFtsAnchors(
    matchExpression: string,
    options?: {
      limit?: number;
      statuses?: MemoryStatus[];
      types?: MemoryType[];
      strictScope?: string;
      allowedScopes?: string[];
    }
  ): FtsMatchRow[] {
    if (!this.anchorsFtsAvailable || !matchExpression.trim()) {
      return [];
    }
    const db = this.ensureDb();
    const limit = Math.max(1, options?.limit ?? 50);

    const where: string[] = ['memories_fts_anchors MATCH ?'];
    const params: SqliteParam[] = [matchExpression];

    if (options?.statuses && options.statuses.length > 0) {
      where.push(
        `m.status IN (${options.statuses.map(() => '?').join(', ')})`
      );
      params.push(...options.statuses);
    }
    if (options?.types && options.types.length > 0) {
      where.push(`m.type IN (${options.types.map(() => '?').join(', ')})`);
      params.push(...options.types);
    }
    if (options?.strictScope) {
      where.push('m.scope = ?');
      params.push(options.strictScope);
    }
    if (options?.allowedScopes && options.allowedScopes.length > 0) {
      const scopeSql = buildAllowedScopesSql('m.scope', options.allowedScopes);
      if (scopeSql) {
        where.push(scopeSql.clause);
        params.push(...scopeSql.params);
      }
    }

    params.push(limit);

    const sql = `
      SELECT
        memories_fts_anchors.id AS id,
        bm25(memories_fts_anchors, 0.0, 4.0, 8.0, 2.5, 2.0, 1.0) AS score
      FROM memories_fts_anchors
      INNER JOIN memories m ON m.id = memories_fts_anchors.id
      WHERE ${where.join(' AND ')}
      ORDER BY score ASC
      LIMIT ?
    `;

    const rows = db.all(sql, params);
    return rows.map((row) => ({
      id: String(row.id),
      bm25Raw: Number(row.score ?? 0),
    }));
  }

  /**
   * Execute an FTS5 `trigram` BM25 query for arbitrary >= 3-char CJK/Latin substring recall.
   * Returns [] cleanly if trigram FTS5 is unavailable.
   */
  queryFtsTrigram(
    matchExpression: string,
    options?: {
      limit?: number;
      statuses?: MemoryStatus[];
      types?: MemoryType[];
      strictScope?: string;
      allowedScopes?: string[];
    }
  ): FtsMatchRow[] {
    if (!this.trigramAvailable) {
      return [];
    }
    return this.queryFtsTable('memories_fts_trigram', matchExpression, options);
  }

  /** Lightweight lexical LIKE fallback used ONLY when explicitly forced onto a non-FTS5 driver. */
  private queryLikeFallback(
    matchExpression: string,
    options?: {
      limit?: number;
      statuses?: MemoryStatus[];
      types?: MemoryType[];
      strictScope?: string;
      allowedScopes?: string[];
    }
  ): FtsMatchRow[] {
    const terms = Array.from(
      new Set(
        matchExpression
          .replace(/["*()]/g, ' ')
          .split(/\s+/)
          .map((t) => t.trim())
          .filter(
            (t) =>
              t.length >= 2 &&
              t !== 'AND' &&
              t !== 'OR' &&
              t !== 'NOT'
          )
      )
    ).slice(0, 8);
    if (terms.length === 0) return [];

    const db = this.ensureDb();
    const limit = Math.max(1, options?.limit ?? 50);
    const where: string[] = [];
    const params: SqliteParam[] = [];

    const likeBranches = terms.map((term) => {
      const pat = `%${escapeLikePattern(term.toLowerCase())}%`;
      params.push(pat, pat, pat, pat);
      return "(LOWER(m.title) LIKE ? ESCAPE '\\' OR LOWER(COALESCE(m.keywords_json, '')) LIKE ? ESCAPE '\\' OR LOWER(COALESCE(m.summary, '')) LIKE ? ESCAPE '\\' OR LOWER(m.content) LIKE ? ESCAPE '\\')";
    });
    where.push(`(${likeBranches.join(' OR ')})`);

    if (options?.statuses && options.statuses.length > 0) {
      where.push(`m.status IN (${options.statuses.map(() => '?').join(', ')})`);
      params.push(...options.statuses);
    }
    if (options?.types && options.types.length > 0) {
      where.push(`m.type IN (${options.types.map(() => '?').join(', ')})`);
      params.push(...options.types);
    }
    if (options?.strictScope) {
      where.push('m.scope = ?');
      params.push(options.strictScope);
    }
    if (options?.allowedScopes && options.allowedScopes.length > 0) {
      const scopeSql = buildAllowedScopesSql('m.scope', options.allowedScopes);
      if (scopeSql) {
        where.push(scopeSql.clause);
        params.push(...scopeSql.params);
      }
    }
    params.push(limit);

    const rows = db.all(
      `SELECT m.id AS id FROM memories m WHERE ${where.join(' AND ')} ORDER BY m.updated_at DESC LIMIT ?`,
      params
    );
    return rows.map((row, idx) => ({
      id: String(row.id),
      bm25Raw: -(rows.length - idx),
    }));
  }

  private queryFtsTable(
    tableName: 'memories_fts' | 'memories_fts_trigram',
    matchExpression: string,
    options?: {
      limit?: number;
      statuses?: MemoryStatus[];
      types?: MemoryType[];
      strictScope?: string;
      allowedScopes?: string[];
    }
  ): FtsMatchRow[] {
    if (!matchExpression.trim()) {
      return [];
    }
    const db = this.ensureDb();
    const limit = Math.max(1, options?.limit ?? 50);

    const where: string[] = [`${tableName} MATCH ?`];
    const params: SqliteParam[] = [matchExpression];

    if (options?.statuses && options.statuses.length > 0) {
      where.push(
        `m.status IN (${options.statuses.map(() => '?').join(', ')})`
      );
      params.push(...options.statuses);
    }
    if (options?.types && options.types.length > 0) {
      where.push(`m.type IN (${options.types.map(() => '?').join(', ')})`);
      params.push(...options.types);
    }
    if (options?.strictScope) {
      where.push('m.scope = ?');
      params.push(options.strictScope);
    }
    if (options?.allowedScopes && options.allowedScopes.length > 0) {
      const scopeSql = buildAllowedScopesSql('m.scope', options.allowedScopes);
      if (scopeSql) {
        where.push(scopeSql.clause);
        params.push(...scopeSql.params);
      }
    }

    params.push(limit);

    const sql = `
      SELECT
        ${tableName}.id AS id,
        bm25(${tableName}, 0.0, 5.0, 4.5, 2.5, 1.5, 3.0) AS score
      FROM ${tableName}
      INNER JOIN memories m ON m.id = ${tableName}.id
      WHERE ${where.join(' AND ')}
      ORDER BY score ASC
      LIMIT ?
    `;

    const rows = db.all(sql, params);
    return rows.map((row) => ({
      id: String(row.id),
      bm25Raw: Number(row.score ?? 0),
    }));
  }

  /**
   * Pure CQRS atomic recall/read metrics update: increments `read_count` + `hit_count`
   * and updates `last_hit_at` in `memory_metrics` in ONE SQLite transaction without
   * ever touching `.md` files on disk.
   */
  recordAccess(memoryId: string, at?: string): MemoryMetricsRecord | null {
    const id = memoryId.trim();
    if (!id) return null;
    const ts = at ?? new Date().toISOString();
    return this.withTransaction(() => {
      const db = this.ensureDb();
      db.run(
        `INSERT INTO memory_metrics (memory_id, hit_count, last_hit_at, prefetch_count, read_count)
         VALUES (?, 1, ?, 0, 1)
         ON CONFLICT(memory_id) DO UPDATE SET
           read_count = read_count + 1,
           hit_count = hit_count + 1,
           last_hit_at = CASE
             WHEN last_hit_at IS NULL OR excluded.last_hit_at >= last_hit_at
             THEN excluded.last_hit_at
             ELSE last_hit_at
           END`,
        [id, ts]
      );
      return this.getMemoryMetrics(id);
    });
  }

  /** Record a search/recall hit for a memory in `memory_metrics`. */
  recordHit(memoryId: string, at?: string): void {
    const id = memoryId.trim();
    if (!id) return;
    const ts = at ?? new Date().toISOString();
    this.withTransaction(() => {
      const db = this.ensureDb();
      db.run(
        `INSERT INTO memory_metrics (memory_id, hit_count, last_hit_at, prefetch_count, read_count)
         VALUES (?, 1, ?, 0, 0)
         ON CONFLICT(memory_id) DO UPDATE SET
           hit_count = hit_count + 1,
           last_hit_at = CASE
             WHEN last_hit_at IS NULL OR excluded.last_hit_at >= last_hit_at
             THEN excluded.last_hit_at
             ELSE last_hit_at
           END`,
        [id, ts]
      );
    });
  }

  /** Record online prefetch injection counts for one or more memory IDs in `memory_metrics`. */
  recordPrefetch(memoryIds: string[], at?: string): void {
    const cleanIds = Array.from(
      new Set(memoryIds.map((id) => id.trim()).filter((id) => id.length > 0))
    );
    if (cleanIds.length === 0) return;
    void at;
    this.withTransaction(() => {
      const db = this.ensureDb();
      for (const id of cleanIds) {
        db.run(
          `INSERT INTO memory_metrics (memory_id, hit_count, last_hit_at, prefetch_count, read_count)
           VALUES (?, 0, NULL, 1, 0)
           ON CONFLICT(memory_id) DO UPDATE SET
             prefetch_count = prefetch_count + 1`,
          [id]
        );
      }
    });
  }

  /** Record a full-content read/expansion for a memory in `memory_metrics`. */
  recordRead(memoryId: string, at?: string): void {
    const id = memoryId.trim();
    if (!id) return;
    void at;
    this.withTransaction(() => {
      const db = this.ensureDb();
      db.run(
        `INSERT INTO memory_metrics (memory_id, hit_count, last_hit_at, prefetch_count, read_count)
         VALUES (?, 0, NULL, 0, 1)
         ON CONFLICT(memory_id) DO UPDATE SET
           read_count = read_count + 1`,
        [id]
      );
    });
  }

  /**
   * Persist one evaluated prefetch turn event (`hit`, `grey`, or `abstain`) into
   * `prefetch_events` and prune rows older than 30 days or exceeding 5000 rows.
   */
  recordPrefetchEvent(input: PrefetchEventInput): void {
    const sid = input.sessionId.trim();
    if (!sid) return;
    const cleanIds = Array.from(
      new Set(input.injectedIds.map((id) => id.trim()).filter((id) => id.length > 0))
    );
    const createdAt = input.createdAt ?? new Date().toISOString();
    const nowMs = Number.isFinite(Date.parse(createdAt))
      ? Date.parse(createdAt)
      : Date.now();
    const cutoff30dIso = new Date(nowMs - 30 * 86_400_000).toISOString();
    const injectedTokens = Math.max(0, Math.round(input.injectedTokens));
    const latencyMs = Math.max(0, Math.round(input.latencyMs));
    const scope =
      typeof input.scope === 'string' && input.scope.trim().length > 0
        ? input.scope.trim()
        : null;

    this.withTransaction(() => {
      const db = this.ensureDb();
      db.run(
        `INSERT INTO prefetch_events (
          created_at, session_id, zone, scope,
          injected_ids, injected_count, injected_tokens, latency_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          createdAt,
          sid,
          input.zone,
          scope,
          JSON.stringify(cleanIds),
          cleanIds.length,
          injectedTokens,
          latencyMs,
        ]
      );

      db.run('DELETE FROM prefetch_events WHERE created_at < ?', [cutoff30dIso]);

      const countRow = db.get('SELECT COUNT(*) AS cnt FROM prefetch_events');
      const totalRows = Number(countRow?.cnt ?? 0);
      if (totalRows > 5_000) {
        const excess = totalRows - 5_000;
        db.run(
          `DELETE FROM prefetch_events
           WHERE id IN (
             SELECT id FROM prefetch_events
             ORDER BY created_at ASC, id ASC
             LIMIT ?
           )`,
          [excess]
        );
      }
    });
  }

  /**
   * Credit a session-scoped prefetch adoption when a recently prefetched memory
   * (within 24h, `expanded_at IS NULL`) is actually expanded via `memory_get`.
   * Guarantees `adopted_count <= prefetch_count` and never inflates on standalone search/get.
   */
  recordPrefetchAdoption(
    memoryId: string,
    at?: string,
    sessionId?: string
  ): boolean {
    const mid = memoryId.trim();
    if (!mid) return false;
    const ts = at ?? new Date().toISOString();
    const nowMs = Number.isFinite(Date.parse(ts)) ? Date.parse(ts) : Date.now();
    const cutoff24hIso = new Date(nowMs - 86_400_000).toISOString();
    const sid =
      typeof sessionId === 'string' && sessionId.trim().length > 0
        ? sessionId.trim()
        : undefined;

    return this.withTransaction(() => {
      const db = this.ensureDb();
      const row = sid
        ? db.get(
            `SELECT session_id
             FROM prefetch_sessions
             WHERE memory_id = ?
               AND session_id = ?
               AND expanded_at IS NULL
               AND injected_at >= ?
             ORDER BY injected_at DESC
             LIMIT 1`,
            [mid, sid, cutoff24hIso]
          )
        : db.get(
            `SELECT session_id
             FROM prefetch_sessions
             WHERE memory_id = ?
               AND expanded_at IS NULL
               AND injected_at >= ?
             ORDER BY injected_at DESC
             LIMIT 1`,
            [mid, cutoff24hIso]
          );

      if (!row || typeof row.session_id !== 'string') {
        return false;
      }

      db.run(
        `UPDATE prefetch_sessions
         SET expanded_at = ?
         WHERE session_id = ? AND memory_id = ? AND expanded_at IS NULL`,
        [ts, row.session_id, mid]
      );

      db.run(
        `UPDATE memory_metrics
         SET adopted_count = MIN(prefetch_count, adopted_count + 1)
         WHERE memory_id = ? AND prefetch_count > 0`,
        [mid]
      );

      return true;
    });
  }

  /**
   * Increment `memory_metrics.corrected_count` by 1 if the memory has ever been prefetched.
   */
  recordPrefetchCorrection(memoryId: string): boolean {
    const mid = memoryId.trim();
    if (!mid) return false;
    return this.withTransaction(() => {
      const db = this.ensureDb();
      const row = db.get(
        'SELECT prefetch_count FROM memory_metrics WHERE memory_id = ?',
        [mid]
      );
      if (!row || Number(row.prefetch_count ?? 0) <= 0) {
        return false;
      }
      db.run(
        `UPDATE memory_metrics
         SET corrected_count = corrected_count + 1
         WHERE memory_id = ? AND prefetch_count > 0`,
        [mid]
      );
      return true;
    });
  }

  /**
   * Compute rolling-window prefetch telemetry summary from `prefetch_events` and `memory_metrics`.
   */
  getPrefetchTelemetrySummary(
    windowDays = 30,
    now?: Date
  ): ScoreboardPrefetchSummary {
    const safeWindowDays = Math.max(1, Math.floor(windowDays));
    const effectiveNowMs = (now ?? new Date()).getTime();
    const cutoffIso = new Date(
      effectiveNowMs - safeWindowDays * 86_400_000
    ).toISOString();

    const db = this.ensureDb();
    const eventStats = db.get(
      `SELECT
        COUNT(*) AS total_rounds,
        SUM(CASE WHEN zone IN ('abstain', 'miss') THEN 1 ELSE 0 END) AS skipped_rounds,
        COALESCE(SUM(injected_count), 0) AS injected_items,
        SUM(CASE WHEN injected_count > 0 THEN 1 ELSE 0 END) AS injected_rounds,
        COALESCE(SUM(CASE WHEN injected_count > 0 THEN injected_tokens ELSE 0 END), 0) AS injected_tokens_sum
       FROM prefetch_events
       WHERE created_at >= ?`,
      [cutoffIso]
    );

    const metricTotals = db.get(
      `SELECT
        COALESCE(SUM(prefetch_count), 0) AS total_prefetched,
        COALESCE(SUM(MIN(adopted_count, prefetch_count)), 0) AS total_adopted,
        COALESCE(SUM(corrected_count), 0) AS total_corrected
       FROM memory_metrics`
    );

    const totalRounds = Number(eventStats?.total_rounds ?? 0);
    const skippedRounds = Number(eventStats?.skipped_rounds ?? 0);
    const eventInjectedItems = Number(eventStats?.injected_items ?? 0);
    const injectedRounds = Number(eventStats?.injected_rounds ?? 0);
    const injectedTokensSum = Number(eventStats?.injected_tokens_sum ?? 0);

    const totalPrefetched = Number(metricTotals?.total_prefetched ?? 0);
    const totalAdopted = Math.min(
      totalPrefetched,
      Number(metricTotals?.total_adopted ?? 0)
    );
    const totalCorrected = Number(metricTotals?.total_corrected ?? 0);

    const injectedItems =
      eventInjectedItems > 0 ? eventInjectedItems : totalPrefetched;
    const adoptionDenom = totalPrefetched > 0 ? totalPrefetched : injectedItems;
    const adoptedItems = Math.min(injectedItems, totalAdopted);

    const round1 = (n: number): number => Math.round(n * 10) / 10;
    const abstainRate =
      totalRounds > 0 ? Math.min(100, round1((skippedRounds / totalRounds) * 100)) : 0;
    const adoptionRate =
      adoptionDenom > 0
        ? Math.min(100, round1((Math.min(totalAdopted, adoptionDenom) / adoptionDenom) * 100))
        : 0;
    const correctionRate =
      adoptionDenom > 0
        ? Math.min(100, round1((Math.min(totalCorrected, adoptionDenom) / adoptionDenom) * 100))
        : 0;
    const avgTokensPerInjectedRound =
      injectedRounds > 0 ? Math.round(injectedTokensSum / injectedRounds) : 0;

    return {
      windowDays: safeWindowDays,
      totalRounds,
      skippedRounds,
      abstainRate,
      injectedItems,
      adoptedItems,
      adoptionRate,
      avgTokensPerInjectedRound,
      correctedCount: totalCorrected,
      correctionRate,
    };
  }

  /**
   * Return per-memory rows joined with `memory_metrics` for VaultScoreboard computation.
   */
  getScoreboardMemoryMetrics(): ScoreboardMemoryMetricRow[] {
    const db = this.ensureDb();
    const rows = db.all(
      `SELECT
        m.id,
        m.title,
        m.scope,
        m.type,
        m.status,
        m.pinned,
        m.needs_review,
        m.review_kind,
        m.keywords_json,
        m.created_at,
        m.updated_at,
        m.last_accessed_at,
        m.access_count,
        COALESCE(mm.hit_count, 0) AS hit_count,
        COALESCE(mm.prefetch_count, 0) AS prefetch_count,
        COALESCE(mm.read_count, 0) AS read_count,
        COALESCE(mm.adopted_count, 0) AS adopted_count,
        COALESCE(mm.corrected_count, 0) AS corrected_count
       FROM memories m
       LEFT JOIN memory_metrics mm ON mm.memory_id = m.id`
    );

    return rows.map((row) => {
      const prefetchCount = Number(row.prefetch_count ?? 0);
      const adoptedCount = Math.min(
        prefetchCount,
        Number(row.adopted_count ?? 0)
      );
      const rawReviewKind =
        typeof row.review_kind === 'string' ? row.review_kind.trim() : '';
      const reviewKind = VALID_REVIEW_KINDS.has(rawReviewKind)
        ? (rawReviewKind as MemoryReviewKind)
        : undefined;
      const out: ScoreboardMemoryMetricRow = {
        id: String(row.id),
        title: String(row.title),
        scope: String(row.scope),
        type: String(row.type) as MemoryType,
        status: String(row.status) as MemoryStatus,
        pinned: Number(row.pinned ?? 0) === 1,
        needsReview: Number(row.needs_review ?? 0) === 1,
        keywords: parseStringArrayJson(row.keywords_json),
        createdAt: String(row.created_at),
        updatedAt: String(row.updated_at),
        accessCount: Number(row.access_count ?? 0),
        hitCount: Number(row.hit_count ?? 0),
        prefetchCount,
        readCount: Number(row.read_count ?? 0),
        adoptedCount,
        correctedCount: Number(row.corrected_count ?? 0),
      };
      if (reviewKind) out.reviewKind = reviewKind;
      if (
        typeof row.last_accessed_at === 'string' &&
        row.last_accessed_at.length > 0
      ) {
        out.lastAccessedAt = row.last_accessed_at;
      }
      return out;
    });
  }

  /** Check whether `memoryId` has already been injected into `sessionId` in SQLite `prefetch_sessions`. */
  hasPrefetchSessionInjected(sessionId: string, memoryId: string): boolean {
    const sid = sessionId.trim();
    const mid = memoryId.trim();
    if (!sid || !mid) return false;
    const db = this.ensureDb();
    const row = db.get(
      'SELECT 1 AS hit FROM prefetch_sessions WHERE session_id = ? AND memory_id = ? LIMIT 1',
      [sid, mid]
    );
    return row !== null;
  }

  /** Return all memory IDs recorded in SQLite `prefetch_sessions` for `sessionId`. */
  getPrefetchSessionIds(sessionId: string): string[] {
    const sid = sessionId.trim();
    if (!sid) return [];
    const db = this.ensureDb();
    const rows = db.all(
      'SELECT memory_id FROM prefetch_sessions WHERE session_id = ? ORDER BY injected_at ASC, memory_id ASC',
      [sid]
    );
    return rows.map((r) => String(r.memory_id));
  }

  /**
   * Atomically record injected `memoryIds` into SQLite `prefetch_sessions` and prune
   * expired or excess sessions/rows cleanly (eliminates unlocked `prefetch-sessions.json` race).
   */
  recordPrefetchSessionInjections(
    sessionId: string,
    memoryIds: string[],
    injectedAt?: string,
    options?: {
      maxSessions?: number;
      maxIdsPerSession?: number;
      sessionTtlMs?: number;
      nowMs?: number;
    }
  ): void {
    const sid = sessionId.trim();
    const cleanIds = Array.from(
      new Set(memoryIds.map((id) => id.trim()).filter((id) => id.length > 0))
    );
    if (!sid || cleanIds.length === 0) return;

    const ts = injectedAt ?? new Date().toISOString();
    const nowMs =
      options?.nowMs ??
      (Number.isFinite(Date.parse(ts)) ? Date.parse(ts) : Date.now());
    const ttlMs = Math.max(1_000, options?.sessionTtlMs ?? 7 * 86_400_000);
    const maxSessions = Math.max(1, Math.floor(options?.maxSessions ?? 200));
    const maxIdsPerSession = Math.max(
      1,
      Math.floor(options?.maxIdsPerSession ?? 500)
    );
    const cutoffIso = new Date(nowMs - ttlMs).toISOString();

    this.withTransaction(() => {
      const db = this.ensureDb();
      for (const mid of cleanIds) {
        db.run(
          `INSERT INTO prefetch_sessions (session_id, memory_id, injected_at)
           VALUES (?, ?, ?)
           ON CONFLICT(session_id, memory_id) DO UPDATE SET
             injected_at = excluded.injected_at`,
          [sid, mid, ts]
        );
      }

      // Prune expired rows across all sessions
      db.run('DELETE FROM prefetch_sessions WHERE injected_at < ?', [cutoffIso]);

      // Cap per-session IDs (keep newest)
      const countRow = db.get(
        'SELECT COUNT(*) AS cnt FROM prefetch_sessions WHERE session_id = ?',
        [sid]
      );
      const curCount = Number(countRow?.cnt ?? 0);
      if (curCount > maxIdsPerSession) {
        const excess = curCount - maxIdsPerSession;
        db.run(
          `DELETE FROM prefetch_sessions
           WHERE session_id = ? AND memory_id IN (
             SELECT memory_id FROM prefetch_sessions
             WHERE session_id = ?
             ORDER BY injected_at ASC, memory_id ASC
             LIMIT ?
           )`,
          [sid, sid, excess]
        );
      }

      // Cap total distinct sessions (LRU by max injected_at)
      const sessions = db.all(
        `SELECT session_id, MAX(injected_at) AS last_at
         FROM prefetch_sessions
         GROUP BY session_id
         ORDER BY last_at ASC, session_id ASC`
      );
      if (sessions.length > maxSessions) {
        const toDrop = sessions.length - maxSessions;
        for (let i = 0; i < toDrop; i++) {
          db.run('DELETE FROM prefetch_sessions WHERE session_id = ?', [
            String(sessions[i]!.session_id),
          ]);
        }
      }
    });
  }

  /** Clear all SQLite `prefetch_sessions` rows for a single session. */
  clearPrefetchSession(sessionId: string): void {
    const sid = sessionId.trim();
    if (!sid) return;
    this.withTransaction(() => {
      const db = this.ensureDb();
      db.run('DELETE FROM prefetch_sessions WHERE session_id = ?', [sid]);
    });
  }

  /** Return count of distinct active sessions tracked in SQLite `prefetch_sessions`. */
  getPrefetchSessionCount(): number {
    const db = this.ensureDb();
    const row = db.get(
      'SELECT COUNT(DISTINCT session_id) AS cnt FROM prefetch_sessions'
    );
    return Number(row?.cnt ?? 0);
  }

  /** Read observability metrics for a single memory ID. */
  getMemoryMetrics(memoryId: string): MemoryMetricsRecord | null {
    const db = this.ensureDb();
    const row = db.get(
      'SELECT memory_id, hit_count, last_hit_at, prefetch_count, read_count FROM memory_metrics WHERE memory_id = ?',
      [memoryId]
    );
    if (!row) return null;
    const rec: MemoryMetricsRecord = {
      memoryId: String(row.memory_id),
      hitCount: Number(row.hit_count ?? 0),
      prefetchCount: Number(row.prefetch_count ?? 0),
      readCount: Number(row.read_count ?? 0),
    };
    if (typeof row.last_hit_at === 'string' && row.last_hit_at.length > 0) {
      rec.lastHitAt = row.last_hit_at;
    }
    return rec;
  }

  /** Load observability metrics for multiple memory IDs as a Map. */
  getMetricsByIds(ids: string[]): Map<string, MemoryMetricsRecord> {
    const result = new Map<string, MemoryMetricsRecord>();
    if (ids.length === 0) return result;
    const db = this.ensureDb();
    const chunkSize = 200;
    for (let i = 0; i < ids.length; i += chunkSize) {
      const chunk = ids.slice(i, i + chunkSize);
      const placeholders = chunk.map(() => '?').join(', ');
      const rows = db.all(
        `SELECT memory_id, hit_count, last_hit_at, prefetch_count, read_count
         FROM memory_metrics
         WHERE memory_id IN (${placeholders})`,
        chunk
      );
      for (const row of rows) {
        const rec: MemoryMetricsRecord = {
          memoryId: String(row.memory_id),
          hitCount: Number(row.hit_count ?? 0),
          prefetchCount: Number(row.prefetch_count ?? 0),
          readCount: Number(row.read_count ?? 0),
        };
        if (typeof row.last_hit_at === 'string' && row.last_hit_at.length > 0) {
          rec.lastHitAt = row.last_hit_at;
        }
        result.set(rec.memoryId, rec);
      }
    }
    return result;
  }

  /**
   * Compute aggregate cold/hot health watermark and observability stats from SQLite.
   */
  getHealthStats(
    now?: Date,
    extra?: { memoryMdLines?: number; memoryMdBytes?: number }
  ): VaultHealthStats {
    const db = this.ensureDb();
    const nowMs = (now ?? new Date()).getTime();
    const cutoff30dMs = nowMs - 30 * 86_400_000;

    const rows = db.all(
      `SELECT
        m.id,
        m.type,
        m.status,
        m.pinned,
        m.expires_at,
        m.needs_review,
        m.created_at,
        m.last_accessed_at,
        m.access_count,
        mm.hit_count,
        mm.last_hit_at
       FROM memories m
       LEFT JOIN memory_metrics mm ON mm.memory_id = m.id`
    );

    let activeCount = 0;
    let inboxCount = 0;
    let supersededCount = 0;
    let archivedCount = 0;
    let needsReviewCount = 0;
    let expiredCount = 0;
    let decayExemptCount = 0;
    let hotCount30d = 0;
    let coldCount30d = 0;
    let zeroHit30dCount = 0;

    for (const row of rows) {
      const status = String(row.status) as MemoryStatus;
      const type = String(row.type) as MemoryType;
      const pinned = Number(row.pinned ?? 0) === 1;
      const expiresAt =
        typeof row.expires_at === 'string' ? row.expires_at : undefined;
      const needsReview = Number(row.needs_review ?? 0) === 1;

      if (status === 'active') activeCount += 1;
      else if (status === 'inbox') inboxCount += 1;
      else if (status === 'superseded') supersededCount += 1;
      else if (status === 'archived') archivedCount += 1;

      if (needsReview && (status === 'active' || status === 'inbox')) {
        needsReviewCount += 1;
      }

      if (
        (status === 'active' || status === 'inbox') &&
        isEntryExpired({ expiresAt, pinned }, nowMs)
      ) {
        expiredCount += 1;
      }

      if (status === 'active') {
        if (isDecayExempt({ type, pinned })) {
          decayExemptCount += 1;
        }

        const hitCount = Number(row.hit_count ?? 0);
        const accessCount = Number(row.access_count ?? 0);
        const lastHitMs =
          typeof row.last_hit_at === 'string'
            ? Date.parse(row.last_hit_at)
            : Number.NaN;
        const lastAccMs =
          typeof row.last_accessed_at === 'string'
            ? Date.parse(row.last_accessed_at)
            : Number.NaN;
        const latestRecallMs = Math.max(
          Number.isFinite(lastHitMs) ? lastHitMs : -Infinity,
          Number.isFinite(lastAccMs) ? lastAccMs : -Infinity
        );

        const isHot =
          (hitCount > 0 || accessCount > 0) &&
          Number.isFinite(latestRecallMs) &&
          latestRecallMs >= cutoff30dMs;

        if (isHot) {
          hotCount30d += 1;
        } else {
          coldCount30d += 1;
          const createdMs =
            typeof row.created_at === 'string'
              ? Date.parse(row.created_at)
              : Number.NaN;
          if (Number.isFinite(createdMs) && createdMs <= cutoff30dMs) {
            zeroHit30dCount += 1;
          }
        }
      }
    }

    const totalsRow = db.get(
      `SELECT
        COALESCE(SUM(mm.hit_count), 0) AS total_hits,
        COALESCE(SUM(mm.prefetch_count), 0) AS total_prefetches,
        COALESCE(SUM(mm.read_count), 0) AS total_reads
       FROM memory_metrics mm
       INNER JOIN memories m ON m.id = mm.memory_id`
    );

    const totalHits = Number(totalsRow?.total_hits ?? 0);
    const totalPrefetches = Number(totalsRow?.total_prefetches ?? 0);
    const totalReads = Number(totalsRow?.total_reads ?? 0);
    const prefetchExpansionRatio =
      totalPrefetches > 0
        ? Math.round((totalReads / totalPrefetches) * 10_000) / 10_000
        : 0;
    const zeroHit30dRatio =
      activeCount > 0
        ? Math.round((zeroHit30dCount / activeCount) * 10_000) / 10_000
        : 0;

    let indexDbSizeBytes: number | undefined;
    if (this.dbPath !== ':memory:') {
      try {
        indexDbSizeBytes = fs.statSync(this.dbPath).size;
      } catch {
        indexDbSizeBytes = undefined;
      }
    }

    const stats: VaultHealthStats = {
      activeCount,
      inboxCount,
      supersededCount,
      archivedCount,
      needsReviewCount,
      expiredCount,
      decayExemptCount,
      totalHits,
      totalPrefetches,
      totalReads,
      prefetchExpansionRatio,
      zeroHit30dCount,
      zeroHit30dRatio,
      hotCount30d,
      coldCount30d,
    };

    if (extra?.memoryMdLines !== undefined) {
      stats.memoryMdLines = extra.memoryMdLines;
    }
    if (extra?.memoryMdBytes !== undefined) {
      stats.memoryMdBytes = extra.memoryMdBytes;
    }
    if (indexDbSizeBytes !== undefined) {
      stats.indexDbSizeBytes = indexDbSizeBytes;
    }

    return stats;
  }

  /** Load stored embedding vectors, optionally restricted to a set of IDs. */
  getVectors(ids?: string[]): Map<string, VectorRecord> {
    const db = this.ensureDb();
    const result = new Map<string, VectorRecord>();

    if (ids) {
      if (ids.length === 0) return result;
      const chunkSize = 200;
      for (let i = 0; i < ids.length; i += chunkSize) {
        const chunk = ids.slice(i, i + chunkSize);
        const placeholders = chunk.map(() => '?').join(', ');
        const rows = db.all(
          `SELECT id, dimensions, provider, vector FROM memories_vec WHERE id IN (${placeholders})`,
          chunk
        );
        for (const row of rows) {
          const rec = rowToVectorRecord(row);
          if (rec) result.set(rec.id, rec);
        }
      }
      return result;
    }

    const rows = db.all(
      'SELECT id, dimensions, provider, vector FROM memories_vec'
    );
    for (const row of rows) {
      const rec = rowToVectorRecord(row);
      if (rec) result.set(rec.id, rec);
    }
    return result;
  }

  /**
   * Load a contiguous row-major `Float32Array` vector matrix for fast in-memory
   * cosine similarity scans (cached in memory across queries and invalidated on writes).
   */
  getCompactVectorMatrix(
    ids?: string[],
    expectedDimensions?: number
  ): CompactVectorMatrix {
    // Ensure DB is open and detect external reopen/invalidation
    const db = this.ensureDb();

    const loadFullMatrix = (): CompactVectorMatrix => {
      if (
        this.cachedFullVectorMatrix &&
        (expectedDimensions === undefined ||
          this.cachedFullVectorMatrix.dimensions === expectedDimensions)
      ) {
        return this.cachedFullVectorMatrix;
      }

      const rows =
        expectedDimensions !== undefined && expectedDimensions > 0
          ? db.all(
              'SELECT id, dimensions, vector FROM memories_vec WHERE dimensions = ? ORDER BY id ASC',
              [expectedDimensions]
            )
          : db.all(
              'SELECT id, dimensions, vector FROM memories_vec ORDER BY id ASC'
            );

      const validRows: Array<{ id: string; vec: Float32Array }> = [];
      let dims = expectedDimensions && expectedDimensions > 0 ? expectedDimensions : 0;

      for (const row of rows) {
        if (!(row.vector instanceof Uint8Array)) continue;
        const vec = deserializeVector(row.vector);
        if (vec.length === 0) continue;
        if (dims === 0) {
          dims = vec.length;
        }
        if (vec.length !== dims) continue;
        validRows.push({ id: String(row.id), vec });
      }

      const data = new Float32Array(validRows.length * dims);
      const outIds: string[] = new Array(validRows.length);
      const indexById = new Map<string, number>();

      for (let i = 0; i < validRows.length; i++) {
        const item = validRows[i]!;
        outIds[i] = item.id;
        indexById.set(item.id, i);
        data.set(item.vec, i * dims);
      }

      const matrix: CompactVectorMatrix = {
        ids: outIds,
        dimensions: dims,
        data,
        indexById,
        version: this.vectorCacheVersion,
      };
      if (expectedDimensions === undefined) {
        this.cachedFullVectorMatrix = matrix;
      }
      return matrix;
    };

    const full = loadFullMatrix();
    if (!ids) {
      return full;
    }
    if (ids.length === 0 || full.dimensions === 0) {
      return {
        ids: [],
        dimensions: full.dimensions,
        data: new Float32Array(0),
        indexById: new Map(),
        version: full.version,
      };
    }

    const matched: Array<{ id: string; srcRow: number }> = [];
    const seen = new Set<string>();
    for (const id of ids) {
      if (seen.has(id)) continue;
      seen.add(id);
      const rowIdx = full.indexById.get(id);
      if (rowIdx !== undefined) {
        matched.push({ id, srcRow: rowIdx });
      }
    }

    const dims = full.dimensions;
    const data = new Float32Array(matched.length * dims);
    const outIds: string[] = new Array(matched.length);
    const indexById = new Map<string, number>();

    for (let i = 0; i < matched.length; i++) {
      const m = matched[i]!;
      outIds[i] = m.id;
      indexById.set(m.id, i);
      const srcStart = m.srcRow * dims;
      data.set(full.data.subarray(srcStart, srcStart + dims), i * dims);
    }

    return {
      ids: outIds,
      dimensions: dims,
      data,
      indexById,
      version: full.version,
    };
  }

  /** Return index row counts, file size, and last indexing timestamp. */
  getStats(): IndexStats {
    const db = this.ensureDb();
    const memCountRow = db.get('SELECT COUNT(*) AS cnt FROM memories');
    const ftsCountRow = this.ftsAvailable
      ? db.get('SELECT COUNT(*) AS cnt FROM memories_fts')
      : { cnt: 0 };
    const vecCountRow = db.get('SELECT COUNT(*) AS cnt FROM memories_vec');
    const lastIdxRow = db.get(
      "SELECT value FROM meta WHERE key = 'last_indexed_at'"
    );
    const lastSyncRow = db.get(
      "SELECT value FROM meta WHERE key = 'last_synced_at'"
    );
    const syncModeRow = db.get(
      "SELECT value FROM meta WHERE key = 'sync_mode'"
    );

    let dbSizeBytes: number | undefined;
    if (this.dbPath !== ':memory:') {
      try {
        dbSizeBytes = fs.statSync(this.dbPath).size;
      } catch {
        dbSizeBytes = undefined;
      }
    }

    const dbSyncMode =
      syncModeRow?.value === 'incremental' || syncModeRow?.value === 'full'
        ? syncModeRow.value
        : undefined;
    const dbLastSyncedAt =
      typeof lastSyncRow?.value === 'string' ? lastSyncRow.value : undefined;

    // Prefer in-memory no-op sync metadata when newer than persisted meta
    const effectiveSyncMode = this.lastNoopSyncMode ?? dbSyncMode;
    const effectiveLastSyncedAt =
      this.lastNoopSyncedAt &&
      (!dbLastSyncedAt || this.lastNoopSyncedAt >= dbLastSyncedAt)
        ? this.lastNoopSyncedAt
        : dbLastSyncedAt;

    return {
      totalIndexed: Number(memCountRow?.cnt ?? 0),
      ftsRows: Number(ftsCountRow?.cnt ?? 0),
      vectorRows: Number(vecCountRow?.cnt ?? 0),
      dbPath: this.dbPath,
      dbSizeBytes,
      lastIndexedAt:
        typeof lastIdxRow?.value === 'string' ? lastIdxRow.value : undefined,
      lastSyncedAt: effectiveLastSyncedAt,
      syncMode: effectiveSyncMode,
    };
  }

  private upsertRowInternal(input: UpsertIndexRowInput): void {
    const db = this.ensureDb();
    const { entry, vector, provider, fingerprint, syncedAt } = input;
    const validFrom = entry.validFrom ?? entry.createdAt;
    const recordedAt = entry.recordedAt ?? entry.createdAt;
    const trustLevel = resolveTrustLevel(entry.trustLevel, entry.status);
    const keywords = entry.keywords ?? [];
    const anchors = entry.anchors ?? [];
    const { env, symptom } = readContextualFields(entry);
    const pinned = entry.pinned === true ? 1 : 0;
    const needsReview = entry.needsReview === true ? 1 : 0;

    db.run(
      `INSERT OR REPLACE INTO memories (
        id, title, content, summary, type, scope, tags_json,
        keywords_json, anchors_json, env, symptom, pinned, expires_at, needs_review, review_kind, review_reason,
        status, confidence, supersedes, superseded_by, source_json,
        created_at, updated_at, valid_from, valid_to, recorded_at, trust_level,
        last_accessed_at, access_count, file_path
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        entry.id,
        entry.title,
        entry.content,
        entry.summary ?? null,
        entry.type,
        entry.scope,
        JSON.stringify(entry.tags ?? []),
        keywords.length > 0 ? JSON.stringify(keywords) : null,
        anchors.length > 0 ? JSON.stringify(anchors) : null,
        env ?? null,
        symptom ?? null,
        pinned,
        entry.expiresAt ?? null,
        needsReview,
        entry.reviewKind ?? null,
        entry.reviewReason ?? null,
        entry.status,
        entry.confidence,
        entry.supersedes ?? null,
        entry.supersededBy ?? null,
        entry.source ? JSON.stringify(entry.source) : null,
        entry.createdAt,
        entry.updatedAt,
        validFrom,
        entry.validTo ?? null,
        recordedAt,
        trustLevel,
        entry.lastAccessedAt ?? null,
        entry.accessCount ?? 0,
        entry.filePath,
      ]
    );

    const keywordsJoined = keywords.join(' ');
    const tagsJoined = (entry.tags ?? []).join(' ');
    const anchorsJoined = anchors.join(' ');
    const contextualText = buildContextualIndexText(entry);
    const contentWithAnchors = buildFtsContentText(entry);

    if (this.ftsAvailable) {
      db.run('DELETE FROM memories_fts WHERE id = ?', [entry.id]);
      db.run(
        `INSERT INTO memories_fts (id, title_text, keywords_text, summary_text, content_text, tags_text)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [
          entry.id,
          tokenizeForFts(entry.title),
          tokenizeForFts(keywordsJoined),
          tokenizeForFts(entry.summary ?? symptom ?? ''),
          tokenizeForFts(contextualText),
          tokenizeForFts(tagsJoined),
        ]
      );
    }

    if (this.anchorsFtsAvailable) {
      db.run('DELETE FROM memories_fts_anchors WHERE id = ?', [entry.id]);
      db.run(
        `INSERT INTO memories_fts_anchors (id, title, anchors, tags, env, scope)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [
          entry.id,
          tokenizeForFts(entry.title),
          tokenizeForFts(anchorsJoined),
          tokenizeForFts(tagsJoined),
          tokenizeForFts(env ?? ''),
          tokenizeForFts(entry.scope),
        ]
      );
    }

    if (this.trigramAvailable) {
      db.run('DELETE FROM memories_fts_trigram WHERE id = ?', [entry.id]);
      db.run(
        `INSERT INTO memories_fts_trigram (id, title_text, keywords_text, summary_text, content_text, tags_text)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [
          entry.id,
          entry.title,
          keywordsJoined,
          entry.summary ?? '',
          contentWithAnchors,
          tagsJoined,
        ]
      );
    }

    if (vector.length > 0) {
      db.run(
        `INSERT OR REPLACE INTO memories_vec (id, dimensions, provider, vector, updated_at)
         VALUES (?, ?, ?, ?, ?)`,
        [
          entry.id,
          vector.length,
          provider,
          serializeVector(vector),
          entry.updatedAt,
        ]
      );
    } else {
      db.run('DELETE FROM memories_vec WHERE id = ?', [entry.id]);
    }

    // Keep `file_sync_state` consistent when writing known files so the next sync skips re-reading
    if (fingerprint) {
      db.run(
        'DELETE FROM file_sync_state WHERE memory_id = ? AND file_path != ?',
        [entry.id, fingerprint.filePath]
      );
      db.run(
        `INSERT OR REPLACE INTO file_sync_state (
          file_path, memory_id, mtime_ms, size, sha256, synced_at
        ) VALUES (?, ?, ?, ?, ?, ?)`,
        [
          fingerprint.filePath,
          entry.id,
          fingerprint.mtimeMs,
          fingerprint.size,
          fingerprint.sha256,
          syncedAt ?? new Date().toISOString(),
        ]
      );
    }

    // Deterministically populate `entities` + `memory_edges` (zero LLM)
    syncMemoryGraphRows(db, entry);
  }

  private hasEmbeddingMeta(): boolean {
    const db = this.ensureDb();
    const row = db.get(
      "SELECT value FROM meta WHERE key = 'embedding_provider'"
    );
    return typeof row?.value === 'string' && row.value.length > 0;
  }

  private setIndexEmbeddingMetaInternal(meta: IndexEmbeddingMeta): void {
    const db = this.ensureDb();
    if (meta.provider !== undefined) {
      db.run('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)', [
        'embedding_provider',
        meta.provider,
      ]);
    }
    if (meta.model !== undefined) {
      db.run('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)', [
        'embedding_model',
        meta.model,
      ]);
    }
    if (meta.dimensions !== undefined) {
      db.run('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)', [
        'embedding_dimensions',
        String(meta.dimensions),
      ]);
    }
  }

  private touchLastIndexedAt(): void {
    const db = this.ensureDb();
    db.run('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)', [
      'last_indexed_at',
      new Date().toISOString(),
    ]);
  }
}

function buildFtsContentText(
  entry: Pick<MemoryEntry, 'content' | 'anchors'>
): string {
  if (!entry.anchors || entry.anchors.length === 0) {
    return entry.content;
  }
  return `${entry.content}\n${entry.anchors.join('\n')}`;
}

function parseStringArrayJson(raw: unknown): string[] {
  if (typeof raw !== 'string') return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    return [];
  }
}

function compactSummary(preview: string, fallbackTitle: string): string {
  const cleaned = preview
    .replace(/\r\n/g, '\n')
    .replace(/^#+\s*/gm, '')
    .replace(/\s+/g, ' ')
    .trim();
  const base = cleaned || fallbackTitle.trim();
  if (base.length <= 160) {
    return base;
  }
  return `${base.slice(0, 157).trimEnd()}...`;
}

function resolveEffectiveAccessMeta(row: SqliteRow): {
  accessCount: number;
  lastAccessedAt?: string;
} {
  const baseCount = Number(row.access_count ?? 0);
  const readCount = Number(row.mm_read_count ?? 0);
  const accessCount = Math.max(
    Number.isFinite(baseCount) ? baseCount : 0,
    Number.isFinite(readCount) ? readCount : 0
  );

  const baseLast =
    typeof row.last_accessed_at === 'string' && row.last_accessed_at.length > 0
      ? row.last_accessed_at
      : undefined;
  const hitLast =
    typeof row.mm_last_hit_at === 'string' && row.mm_last_hit_at.length > 0
      ? row.mm_last_hit_at
      : undefined;

  let lastAccessedAt = baseLast;
  if (hitLast && (!lastAccessedAt || hitLast > lastAccessedAt)) {
    lastAccessedAt = hitLast;
  }

  return { accessCount, lastAccessedAt };
}

function rowToMemoryMeta(row: SqliteRow): MemoryMetaRow {
  const tags = parseStringArrayJson(row.tags_json);
  const keywords = parseStringArrayJson(row.keywords_json);
  const anchors = parseStringArrayJson(row.anchors_json);

  let source: MemorySource | undefined;
  if (typeof row.source_json === 'string') {
    try {
      source = JSON.parse(row.source_json) as MemorySource;
    } catch {
      source = undefined;
    }
  }

  const status = String(row.status) as MemoryStatus;
  const createdAt = String(row.created_at);
  const { accessCount, lastAccessedAt } = resolveEffectiveAccessMeta(row);

  const meta: MemoryMetaRow = {
    id: String(row.id),
    title: String(row.title),
    type: String(row.type) as MemoryType,
    scope: String(row.scope),
    tags,
    status,
    confidence: Number(row.confidence ?? 1),
    createdAt,
    updatedAt: String(row.updated_at),
    validFrom: typeof row.valid_from === 'string' ? row.valid_from : createdAt,
    recordedAt:
      typeof row.recorded_at === 'string' ? row.recorded_at : createdAt,
    trustLevel: resolveTrustLevel(
      typeof row.trust_level === 'string' ? row.trust_level : undefined,
      status
    ),
    accessCount,
    filePath: String(row.file_path),
  };

  if (keywords.length > 0) meta.keywords = keywords;
  if (anchors.length > 0) meta.anchors = anchors;
  if (typeof row.env === 'string' && row.env.trim().length > 0) {
    meta.env = row.env;
  }
  if (typeof row.symptom === 'string' && row.symptom.trim().length > 0) {
    meta.symptom = row.symptom;
  }
  if (Number(row.pinned ?? 0) === 1) meta.pinned = true;
  if (typeof row.expires_at === 'string') meta.expiresAt = row.expires_at;
  if (Number(row.needs_review ?? 0) === 1) meta.needsReview = true;
  if (typeof row.review_kind === 'string') {
    const rk = row.review_kind.trim();
    if (VALID_REVIEW_KINDS.has(rk)) {
      meta.reviewKind = rk as MemoryReviewKind;
    }
  }
  if (typeof row.review_reason === 'string')
    meta.reviewReason = row.review_reason;
  if (typeof row.summary === 'string') meta.summary = row.summary;
  if (typeof row.supersedes === 'string') meta.supersedes = row.supersedes;
  if (typeof row.superseded_by === 'string')
    meta.supersededBy = row.superseded_by;
  if (typeof row.valid_to === 'string') meta.validTo = row.valid_to;
  if (source) meta.source = source;
  if (lastAccessedAt) meta.lastAccessedAt = lastAccessedAt;

  return meta;
}

function rowToMemoryEntry(row: SqliteRow): MemoryEntry {
  const meta = rowToMemoryMeta(row);
  return {
    ...meta,
    content: String(row.content ?? ''),
  };
}

function rowToEntityRecord(row: SqliteRow): EntityRecord {
  return {
    id: String(row.id),
    name: String(row.name),
    kind: String(row.kind) as EntityKind,
    scope: String(row.scope),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function rowToMemoryEdgeRecord(row: SqliteRow): MemoryEdgeRecord {
  return {
    sourceId: String(row.source_id),
    targetId: String(row.target_id),
    relation: String(row.relation),
    weight: Number(row.weight ?? 1),
    createdAt: String(row.created_at),
  };
}

function rowToVectorRecord(row: SqliteRow): VectorRecord | null {
  if (!(row.vector instanceof Uint8Array)) {
    return null;
  }
  const vector = deserializeVector(row.vector);
  return {
    id: String(row.id),
    dimensions: Number(row.dimensions ?? vector.length),
    provider: String(row.provider ?? 'local'),
    vector,
  };
}
