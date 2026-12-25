import fs from 'node:fs';
import { createRequire } from 'node:module';
import type {
  Database as WasmDatabaseClass,
  NormalQueryResult,
} from 'node-sqlite3-wasm';

export type SqliteDriverKind = 'better-sqlite3' | 'node' | 'wasm';
export type SqliteDriverPreference = 'auto' | 'better-sqlite3' | 'node' | 'wasm';
export type SqliteParam = string | number | bigint | Uint8Array | null;
export type SqliteRow = Record<string, unknown>;

/** Default WAL size threshold (16 MiB) before triggering `PRAGMA wal_checkpoint(RESTART)`. */
export const DEFAULT_WAL_CHECKPOINT_THRESHOLD_BYTES = 16 * 1024 * 1024;

export interface SqliteRunResult {
  changes: number;
  lastInsertRowid?: number | bigint;
}

export interface SqliteOpenOptions {
  /** Override driver selection (`auto`, `better-sqlite3`, `node`, or `wasm`). Defaults to `MEMLOOM_SQLITE_DRIVER` or `'auto'`. */
  driver?: SqliteDriverPreference;
  /** SQLite busy timeout in milliseconds. Defaults to `5000`. */
  busyTimeoutMs?: number;
  /** Optional WAL file size threshold in bytes before running `PRAGMA wal_checkpoint(RESTART)` (defaults to 16 MiB). */
  walCheckpointThresholdBytes?: number;
}

export interface SqliteDriverCapabilities {
  nodeVersion: string;
  betterSqlite3Available: boolean;
  betterSqlite3SupportsFts5: boolean;
  nodeSqliteAvailable: boolean;
  nodeSqliteSupportsFts5: boolean;
  selectedAutoDriver: SqliteDriverKind;
  fallbackReason?: string;
}

/**
 * Minimal synchronous SQLite driver contract shared by `better-sqlite3` (preferred
 * native WAL + FTS5 driver), Node >= 22.5 built-in `node:sqlite` (`DatabaseSync`),
 * and `node-sqlite3-wasm` (portable fallback).
 */
export interface SqliteDatabaseAdapter {
  readonly driver: SqliteDriverKind;
  readonly dbPath: string;
  readonly isOpen: boolean;
  readonly inTransaction: boolean;
  readonly supportsFts5: boolean;
  /** True when the underlying driver creates an external `<dbPath>.lock` directory. */
  readonly usesDirectoryLock: boolean;
  exec(sql: string): void;
  run(sql: string, params?: SqliteParam[]): SqliteRunResult;
  get(sql: string, params?: SqliteParam[]): SqliteRow | null;
  all(sql: string, params?: SqliteParam[]): SqliteRow[];
  close(): void;
}

interface SyncSqliteStatementLike {
  run(...params: unknown[]): { changes?: number | bigint; lastInsertRowid?: number | bigint };
  get(...params: unknown[]): Record<string, unknown> | undefined;
  all(...params: unknown[]): Array<Record<string, unknown>>;
}

interface NodeSqliteDatabaseLike {
  exec(sql: string): void;
  prepare(sql: string): SyncSqliteStatementLike;
  close(): void;
}

interface NodeSqliteModuleLike {
  DatabaseSync: new (location: string) => NodeSqliteDatabaseLike;
}

export interface BetterSqlite3DatabaseLike {
  readonly open?: boolean;
  readonly inTransaction?: boolean;
  exec(sql: string): unknown;
  prepare(sql: string): SyncSqliteStatementLike;
  pragma?(source: string, options?: { simple?: boolean }): unknown;
  close(): unknown;
}

export type BetterSqlite3ConstructorLike = new (
  filename: string,
  options?: Record<string, unknown>
) => BetterSqlite3DatabaseLike;

const require = createRequire(import.meta.url);

const TX_BEGIN_RE = /^\s*BEGIN(?:\s+(?:DEFERRED|IMMEDIATE|EXCLUSIVE))?(?:\s+TRANSACTION)?\b/i;
const TX_END_RE = /^\s*(?:COMMIT|END)(?:\s+TRANSACTION)?\b/i;
const TX_ROLLBACK_RE = /^\s*ROLLBACK(?:\s+TRANSACTION)?\s*(?:;|$)/i;

let cachedCapabilities: SqliteDriverCapabilities | null = null;
let cachedBetterSqlite3Ctor: BetterSqlite3ConstructorLike | null | undefined;
let testBetterSqlite3Loader: (() => BetterSqlite3ConstructorLike | null) | null = null;
let cachedNodeSqliteModule: NodeSqliteModuleLike | null | undefined;
let cachedWasmDatabaseCtor: typeof WasmDatabaseClass | null = null;

function loadBetterSqlite3Ctor(): BetterSqlite3ConstructorLike | null {
  if (testBetterSqlite3Loader) {
    return testBetterSqlite3Loader();
  }
  if (cachedBetterSqlite3Ctor !== undefined) {
    return cachedBetterSqlite3Ctor;
  }
  try {
    const mod = require('better-sqlite3') as
      | BetterSqlite3ConstructorLike
      | { default?: BetterSqlite3ConstructorLike };
    const ctor =
      typeof mod === 'function'
        ? mod
        : mod && typeof mod.default === 'function'
          ? mod.default
          : null;
    cachedBetterSqlite3Ctor = ctor;
    return cachedBetterSqlite3Ctor;
  } catch {
    // Optional native dependency not installed or incompatible ABI
    cachedBetterSqlite3Ctor = null;
    return null;
  }
}

function loadNodeSqliteModule(): NodeSqliteModuleLike | null {
  if (cachedNodeSqliteModule !== undefined) {
    return cachedNodeSqliteModule;
  }
  try {
    const mod = require('node:sqlite') as Partial<NodeSqliteModuleLike>;
    if (mod && typeof mod.DatabaseSync === 'function') {
      cachedNodeSqliteModule = { DatabaseSync: mod.DatabaseSync };
      return cachedNodeSqliteModule;
    }
  } catch {
    // Unavailable on Node < 22.5 or restricted runtimes
  }
  cachedNodeSqliteModule = null;
  return null;
}

function loadWasmDatabaseCtor(): typeof WasmDatabaseClass {
  if (cachedWasmDatabaseCtor) {
    return cachedWasmDatabaseCtor;
  }
  const mod = require('node-sqlite3-wasm') as {
    Database: typeof WasmDatabaseClass;
  };
  cachedWasmDatabaseCtor = mod.Database;
  return cachedWasmDatabaseCtor;
}

function probeFts5SupportOnSyncDb(
  db: Pick<NodeSqliteDatabaseLike, 'exec' | 'prepare'>
): boolean {
  try {
    const rows = db.prepare('PRAGMA compile_options').all();
    for (const row of rows) {
      const val = String(Object.values(row)[0] ?? '').toUpperCase();
      if (val === 'ENABLE_FTS5') {
        return true;
      }
    }
    // Double-check directly in case compile_options omits default-enabled FTS5
    db.exec(
      'CREATE TEMP VIRTUAL TABLE _memloom_fts5_probe USING fts5(x); DROP TABLE _memloom_fts5_probe;'
    );
    return true;
  } catch {
    return false;
  }
}

/**
 * Probe runtime SQLite capabilities once (cached per process).
 * Priority:
 *   1. `better-sqlite3` (optional native WAL + FTS5 driver, when installed & FTS5 probe passes)
 *   2. `node:sqlite` (`DatabaseSync`, ONLY when available AND FTS5 probe passes)
 *   3. `node-sqlite3-wasm` (portable fallback with bundled FTS5)
 */
export function probeSqliteDriverCapabilities(): SqliteDriverCapabilities {
  if (cachedCapabilities) {
    return cachedCapabilities;
  }

  const nodeVersion = process.versions.node;

  // 1. Probe optional `better-sqlite3`
  const betterCtor = loadBetterSqlite3Ctor();
  let betterAvailable = false;
  let betterSupportsFts5 = false;
  if (betterCtor) {
    betterAvailable = true;
    try {
      const probeDb = new betterCtor(':memory:');
      try {
        betterSupportsFts5 = probeFts5SupportOnSyncDb(probeDb);
      } finally {
        probeDb.close();
      }
    } catch {
      betterSupportsFts5 = false;
    }
  }

  // 2. Probe built-in `node:sqlite`
  const nodeMod = loadNodeSqliteModule();
  let nodeAvailable = false;
  let nodeSupportsFts5 = false;
  if (nodeMod) {
    nodeAvailable = true;
    try {
      const probeDb = new nodeMod.DatabaseSync(':memory:');
      try {
        nodeSupportsFts5 = probeFts5SupportOnSyncDb(probeDb);
      } finally {
        probeDb.close();
      }
    } catch {
      nodeSupportsFts5 = false;
    }
  }

  if (betterAvailable && betterSupportsFts5) {
    cachedCapabilities = {
      nodeVersion,
      betterSqlite3Available: true,
      betterSqlite3SupportsFts5: true,
      nodeSqliteAvailable: nodeAvailable,
      nodeSqliteSupportsFts5: nodeSupportsFts5,
      selectedAutoDriver: 'better-sqlite3',
    };
    return cachedCapabilities;
  }

  if (nodeAvailable && nodeSupportsFts5) {
    cachedCapabilities = {
      nodeVersion,
      betterSqlite3Available: betterAvailable,
      betterSqlite3SupportsFts5: betterSupportsFts5,
      nodeSqliteAvailable: true,
      nodeSqliteSupportsFts5: true,
      selectedAutoDriver: 'node',
    };
    return cachedCapabilities;
  }

  const reasons: string[] = [];
  if (!betterAvailable) {
    reasons.push('optional better-sqlite3 not installed');
  } else if (!betterSupportsFts5) {
    reasons.push('better-sqlite3 lacks ENABLE_FTS5');
  }
  if (!nodeAvailable) {
    reasons.push(`built-in node:sqlite unavailable on Node v${nodeVersion}`);
  } else if (!nodeSupportsFts5) {
    reasons.push(`Node v${nodeVersion} built-in node:sqlite lacks ENABLE_FTS5`);
  }

  cachedCapabilities = {
    nodeVersion,
    betterSqlite3Available: betterAvailable,
    betterSqlite3SupportsFts5: betterSupportsFts5,
    nodeSqliteAvailable: nodeAvailable,
    nodeSqliteSupportsFts5: nodeSupportsFts5,
    selectedAutoDriver: 'wasm',
    fallbackReason: `${reasons.join('; ')}; falling back to node-sqlite3-wasm`,
  };
  return cachedCapabilities;
}

/** Reset cached capability probe (used in unit tests). */
export function resetSqliteDriverCacheForTests(): void {
  cachedCapabilities = null;
  cachedBetterSqlite3Ctor = undefined;
}

/** Inject or clear a mock `better-sqlite3` constructor loader (used in unit tests). */
export function setBetterSqlite3LoaderForTests(
  loader: (() => BetterSqlite3ConstructorLike | null) | null
): void {
  testBetterSqlite3Loader = loader;
  cachedCapabilities = null;
  cachedBetterSqlite3Ctor = undefined;
}

function normalizeDriverPreference(raw?: string): SqliteDriverPreference {
  const val = raw?.trim().toLowerCase();
  if (val === 'better-sqlite3' || val === 'better_sqlite3' || val === 'native') {
    return 'better-sqlite3';
  }
  if (val === 'wasm' || val === 'node-sqlite3-wasm') return 'wasm';
  if (val === 'node' || val === 'node:sqlite' || val === 'builtin') return 'node';
  return 'auto';
}

/** Resolve the effective SQLite driver honoring explicit preference and `MEMLOOM_SQLITE_DRIVER`. */
export function resolveSqliteDriver(
  preference?: SqliteDriverPreference
): SqliteDriverKind {
  const effectivePref =
    preference && preference !== 'auto'
      ? preference
      : normalizeDriverPreference(process.env.MEMLOOM_SQLITE_DRIVER);

  if (effectivePref === 'wasm') {
    return 'wasm';
  }
  if (effectivePref === 'better-sqlite3') {
    const caps = probeSqliteDriverCapabilities();
    if (!caps.betterSqlite3Available) {
      throw new Error(
        'MEMLOOM_SQLITE_DRIVER=better-sqlite3 requested, but optional dependency better-sqlite3 is not installed.'
      );
    }
    return 'better-sqlite3';
  }
  if (effectivePref === 'node') {
    const caps = probeSqliteDriverCapabilities();
    if (!caps.nodeSqliteAvailable) {
      throw new Error(
        `MEMLOOM_SQLITE_DRIVER=node requested, but built-in node:sqlite is unavailable on Node v${caps.nodeVersion}.`
      );
    }
    return 'node';
  }
  return probeSqliteDriverCapabilities().selectedAutoDriver;
}

/**
 * Native `better-sqlite3` adapter with WAL mode, `busy_timeout = 5000`,
 * `synchronous = NORMAL`, FTS5 support, and lightweight WAL size guard
 * (`> 16 MiB` -> `PRAGMA wal_checkpoint(RESTART)` on write/close).
 */
export class BetterSqlite3Adapter implements SqliteDatabaseAdapter {
  readonly driver: SqliteDriverKind = 'better-sqlite3';
  readonly dbPath: string;
  readonly supportsFts5: boolean;
  readonly usesDirectoryLock = false;
  readonly walCheckpointThresholdBytes: number;

  private readonly db: BetterSqlite3DatabaseLike;
  private _isOpen = true;
  private _inTransaction = false;

  constructor(
    dbPath: string,
    busyTimeoutMs = 5_000,
    walCheckpointThresholdBytes = DEFAULT_WAL_CHECKPOINT_THRESHOLD_BYTES
  ) {
    const ctor = loadBetterSqlite3Ctor();
    if (!ctor) {
      throw new Error(
        'Optional dependency better-sqlite3 is not installed or failed to load.'
      );
    }
    this.dbPath = dbPath;
    this.walCheckpointThresholdBytes = Math.max(
      0,
      Math.floor(walCheckpointThresholdBytes)
    );
    this.db = new ctor(dbPath);

    try {
      const safeTimeout = Math.max(0, Math.floor(busyTimeoutMs));
      this.db.exec(`PRAGMA busy_timeout = ${safeTimeout};`);
      if (dbPath !== ':memory:') {
        this.db.exec('PRAGMA journal_mode = WAL;');
        this.db.exec('PRAGMA synchronous = NORMAL;');
      }
      this.supportsFts5 = probeFts5SupportOnSyncDb(this.db);
    } catch (err) {
      try {
        this.db.close();
      } catch {
        // Ignore secondary close error
      }
      this._isOpen = false;
      throw err;
    }
  }

  get isOpen(): boolean {
    if (!this._isOpen) return false;
    return typeof this.db.open === 'boolean' ? this.db.open : true;
  }

  get inTransaction(): boolean {
    if (typeof this.db.inTransaction === 'boolean') {
      return this.db.inTransaction;
    }
    return this._inTransaction;
  }

  /**
   * Check whether `<dbPath>-wal` exceeds `walCheckpointThresholdBytes` (default 16 MiB)
   * and run `PRAGMA wal_checkpoint(RESTART)` to prevent unbounded WAL growth under
   * concurrent readers (per official `better-sqlite3` performance guidelines).
   */
  maybeCheckpointWal(): boolean {
    if (
      !this.isOpen ||
      this.dbPath === ':memory:' ||
      this.inTransaction ||
      this.walCheckpointThresholdBytes <= 0
    ) {
      return false;
    }
    try {
      const st = fs.statSync(`${this.dbPath}-wal`);
      if (st.size > this.walCheckpointThresholdBytes) {
        this.db.exec('PRAGMA wal_checkpoint(RESTART);');
        return true;
      }
    } catch {
      // ENOENT (no -wal file) or transient busy checkpoint is non-fatal
    }
    return false;
  }

  exec(sql: string): void {
    this.db.exec(sql);
    if (TX_BEGIN_RE.test(sql)) {
      this._inTransaction = true;
    } else if (TX_END_RE.test(sql)) {
      this._inTransaction = false;
      this.maybeCheckpointWal();
    } else if (TX_ROLLBACK_RE.test(sql)) {
      this._inTransaction = false;
    }
  }

  run(sql: string, params?: SqliteParam[]): SqliteRunResult {
    const stmt = this.db.prepare(sql);
    const res =
      params && params.length > 0 ? stmt.run(...params) : stmt.run();
    const changes = Number(res?.changes ?? 0);
    if (changes > 0 && !this.inTransaction) {
      this.maybeCheckpointWal();
    }
    return {
      changes,
      ...(res?.lastInsertRowid !== undefined
        ? { lastInsertRowid: res.lastInsertRowid }
        : {}),
    };
  }

  get(sql: string, params?: SqliteParam[]): SqliteRow | null {
    const stmt = this.db.prepare(sql);
    const row =
      params && params.length > 0 ? stmt.get(...params) : stmt.get();
    return row ? ({ ...row } as SqliteRow) : null;
  }

  all(sql: string, params?: SqliteParam[]): SqliteRow[] {
    const stmt = this.db.prepare(sql);
    const rows =
      params && params.length > 0 ? stmt.all(...params) : stmt.all();
    return rows.map((row) => ({ ...row }) as SqliteRow);
  }

  close(): void {
    if (!this._isOpen) return;
    if (!this.inTransaction) {
      this.maybeCheckpointWal();
    }
    this._inTransaction = false;
    this._isOpen = false;
    this.db.close();
  }
}

/**
 * Native Node >= 22.5 `node:sqlite` (`DatabaseSync`) adapter with WAL mode
 * and `PRAGMA busy_timeout = 5000` (zero `node-gyp`).
 */
export class NodeSqliteAdapter implements SqliteDatabaseAdapter {
  readonly driver: SqliteDriverKind = 'node';
  readonly dbPath: string;
  readonly supportsFts5: boolean;
  readonly usesDirectoryLock = false;

  private readonly db: NodeSqliteDatabaseLike;
  private _isOpen = true;
  private _inTransaction = false;

  constructor(dbPath: string, busyTimeoutMs = 5_000) {
    const nodeMod = loadNodeSqliteModule();
    if (!nodeMod) {
      throw new Error(
        `Built-in node:sqlite is unavailable on Node v${process.versions.node}.`
      );
    }
    this.dbPath = dbPath;
    this.db = new nodeMod.DatabaseSync(dbPath);

    try {
      const safeTimeout = Math.max(0, Math.floor(busyTimeoutMs));
      this.db.exec(`PRAGMA busy_timeout = ${safeTimeout};`);
      if (dbPath !== ':memory:') {
        this.db.exec('PRAGMA journal_mode = WAL;');
        this.db.exec('PRAGMA synchronous = NORMAL;');
      }
      this.supportsFts5 = probeFts5SupportOnSyncDb(this.db);
    } catch (err) {
      try {
        this.db.close();
      } catch {
        // Ignore secondary close error
      }
      this._isOpen = false;
      throw err;
    }
  }

  get isOpen(): boolean {
    return this._isOpen;
  }

  get inTransaction(): boolean {
    return this._inTransaction;
  }

  exec(sql: string): void {
    this.db.exec(sql);
    if (TX_BEGIN_RE.test(sql)) {
      this._inTransaction = true;
    } else if (TX_END_RE.test(sql) || TX_ROLLBACK_RE.test(sql)) {
      this._inTransaction = false;
    }
  }

  run(sql: string, params?: SqliteParam[]): SqliteRunResult {
    const stmt = this.db.prepare(sql);
    const res =
      params && params.length > 0 ? stmt.run(...params) : stmt.run();
    return {
      changes: Number(res?.changes ?? 0),
      ...(res?.lastInsertRowid !== undefined
        ? { lastInsertRowid: res.lastInsertRowid }
        : {}),
    };
  }

  get(sql: string, params?: SqliteParam[]): SqliteRow | null {
    const stmt = this.db.prepare(sql);
    const row =
      params && params.length > 0 ? stmt.get(...params) : stmt.get();
    return row ? ({ ...row } as SqliteRow) : null;
  }

  all(sql: string, params?: SqliteParam[]): SqliteRow[] {
    const stmt = this.db.prepare(sql);
    const rows =
      params && params.length > 0 ? stmt.all(...params) : stmt.all();
    return rows.map((row) => ({ ...row }) as SqliteRow);
  }

  close(): void {
    if (!this._isOpen) return;
    this._inTransaction = false;
    this._isOpen = false;
    this.db.close();
  }
}

/**
 * Portable `node-sqlite3-wasm` fallback adapter (works on Node 20+ and provides
 * bundled SQLite 3.55+ with full FTS5 unicode61 + trigram support).
 */
export class WasmSqliteAdapter implements SqliteDatabaseAdapter {
  readonly driver: SqliteDriverKind = 'wasm';
  readonly dbPath: string;
  readonly supportsFts5 = true;
  readonly usesDirectoryLock = true;

  private readonly db: WasmDatabaseClass;

  constructor(dbPath: string, busyTimeoutMs = 5_000) {
    const Database = loadWasmDatabaseCtor();
    this.dbPath = dbPath;
    this.db = new Database(dbPath);
    try {
      const safeTimeout = Math.max(0, Math.floor(busyTimeoutMs));
      this.db.exec(`PRAGMA busy_timeout = ${safeTimeout};`);
    } catch {
      // Non-fatal if WASM build ignores busy_timeout
    }
  }

  get isOpen(): boolean {
    return this.db.isOpen;
  }

  get inTransaction(): boolean {
    return this.db.inTransaction;
  }

  exec(sql: string): void {
    this.db.exec(sql);
  }

  run(sql: string, params?: SqliteParam[]): SqliteRunResult {
    const res =
      params && params.length > 0
        ? this.db.run(sql, params as never)
        : this.db.run(sql);
    return {
      changes: Number(res.changes ?? 0),
      lastInsertRowid: res.lastInsertRowid,
    };
  }

  get(sql: string, params?: SqliteParam[]): SqliteRow | null {
    const row = (
      params && params.length > 0
        ? this.db.get(sql, params as never)
        : this.db.get(sql)
    ) as NormalQueryResult | null;
    return row ? (row as SqliteRow) : null;
  }

  all(sql: string, params?: SqliteParam[]): SqliteRow[] {
    const rows = (
      params && params.length > 0
        ? this.db.all(sql, params as never)
        : this.db.all(sql)
    ) as NormalQueryResult[];
    return rows as SqliteRow[];
  }

  close(): void {
    if (this.db.isOpen) {
      this.db.close();
    }
  }
}

/**
 * Open a SQLite database using the selected driver (`better-sqlite3` preferred when
 * installed & FTS5-capable, then `node:sqlite` if FTS5-capable, falling back to
 * `node-sqlite3-wasm`).
 */
export function openSqliteDatabase(
  dbPath: string,
  options?: SqliteOpenOptions
): SqliteDatabaseAdapter {
  const busyTimeoutMs = options?.busyTimeoutMs ?? 5_000;
  const driver = resolveSqliteDriver(options?.driver);
  if (driver === 'better-sqlite3') {
    return new BetterSqlite3Adapter(
      dbPath,
      busyTimeoutMs,
      options?.walCheckpointThresholdBytes
    );
  }
  if (driver === 'node') {
    return new NodeSqliteAdapter(dbPath, busyTimeoutMs);
  }
  return new WasmSqliteAdapter(dbPath, busyTimeoutMs);
}
