import { createRequire } from 'node:module';
import type {
  Database as WasmDatabaseClass,
  NormalQueryResult,
} from 'node-sqlite3-wasm';

export type SqliteDriverKind = 'node' | 'wasm';
export type SqliteDriverPreference = 'auto' | 'node' | 'wasm';
export type SqliteParam = string | number | bigint | Uint8Array | null;
export type SqliteRow = Record<string, unknown>;

export interface SqliteRunResult {
  changes: number;
  lastInsertRowid?: number | bigint;
}

export interface SqliteOpenOptions {
  /** Override driver selection (`auto`, `node`, or `wasm`). Defaults to `MEMLOOM_SQLITE_DRIVER` or `'auto'`. */
  driver?: SqliteDriverPreference;
  /** SQLite busy timeout in milliseconds. Defaults to `5000`. */
  busyTimeoutMs?: number;
}

export interface SqliteDriverCapabilities {
  nodeVersion: string;
  nodeSqliteAvailable: boolean;
  nodeSqliteSupportsFts5: boolean;
  selectedAutoDriver: SqliteDriverKind;
  fallbackReason?: string;
}

/**
 * Minimal synchronous SQLite driver contract shared by Node >= 22.5 built-in
 * `node:sqlite` (`DatabaseSync`) and `node-sqlite3-wasm` (Node 20 / FTS5 fallback).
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

interface NodeSqliteStatementLike {
  run(...params: unknown[]): { changes?: number | bigint; lastInsertRowid?: number | bigint };
  get(...params: unknown[]): Record<string, unknown> | undefined;
  all(...params: unknown[]): Array<Record<string, unknown>>;
}

interface NodeSqliteDatabaseLike {
  exec(sql: string): void;
  prepare(sql: string): NodeSqliteStatementLike;
  close(): void;
}

interface NodeSqliteModuleLike {
  DatabaseSync: new (location: string) => NodeSqliteDatabaseLike;
}

const require = createRequire(import.meta.url);

const TX_BEGIN_RE = /^\s*BEGIN(?:\s+(?:DEFERRED|IMMEDIATE|EXCLUSIVE))?(?:\s+TRANSACTION)?\b/i;
const TX_END_RE = /^\s*(?:COMMIT|END)(?:\s+TRANSACTION)?\b/i;
const TX_ROLLBACK_RE = /^\s*ROLLBACK(?:\s+TRANSACTION)?\s*(?:;|$)/i;

let cachedCapabilities: SqliteDriverCapabilities | null = null;
let cachedNodeSqliteModule: NodeSqliteModuleLike | null | undefined;
let cachedWasmDatabaseCtor: typeof WasmDatabaseClass | null = null;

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

function probeFts5SupportOnNodeDb(db: NodeSqliteDatabaseLike): boolean {
  try {
    const rows = db.prepare('PRAGMA compile_options').all();
    for (const row of rows) {
      const val = String(Object.values(row)[0] ?? '').toUpperCase();
      if (val === 'ENABLE_FTS5') {
        return true;
      }
    }
    // Double-check directly in case compile_options omits default-enabled FTS5
    db.exec('CREATE TEMP VIRTUAL TABLE _memloom_fts5_probe USING fts5(x); DROP TABLE _memloom_fts5_probe;');
    return true;
  } catch {
    return false;
  }
}

/**
 * Probe runtime SQLite capabilities once (cached per process).
 * Prefers built-in `node:sqlite` (`DatabaseSync`) when available AND compiled with FTS5,
 * otherwise gracefully selects `node-sqlite3-wasm`.
 */
export function probeSqliteDriverCapabilities(): SqliteDriverCapabilities {
  if (cachedCapabilities) {
    return cachedCapabilities;
  }

  const nodeVersion = process.versions.node;
  const nodeMod = loadNodeSqliteModule();
  if (!nodeMod) {
    cachedCapabilities = {
      nodeVersion,
      nodeSqliteAvailable: false,
      nodeSqliteSupportsFts5: false,
      selectedAutoDriver: 'wasm',
      fallbackReason: `Built-in node:sqlite unavailable on Node v${nodeVersion}; using node-sqlite3-wasm`,
    };
    return cachedCapabilities;
  }

  let supportsFts5 = false;
  try {
    const probeDb = new nodeMod.DatabaseSync(':memory:');
    try {
      supportsFts5 = probeFts5SupportOnNodeDb(probeDb);
    } finally {
      probeDb.close();
    }
  } catch {
    supportsFts5 = false;
  }

  if (supportsFts5) {
    cachedCapabilities = {
      nodeVersion,
      nodeSqliteAvailable: true,
      nodeSqliteSupportsFts5: true,
      selectedAutoDriver: 'node',
    };
  } else {
    cachedCapabilities = {
      nodeVersion,
      nodeSqliteAvailable: true,
      nodeSqliteSupportsFts5: false,
      selectedAutoDriver: 'wasm',
      fallbackReason: `Node v${nodeVersion} built-in node:sqlite lacks ENABLE_FTS5; falling back to node-sqlite3-wasm`,
    };
  }

  return cachedCapabilities;
}

/** Reset cached capability probe (used in unit tests). */
export function resetSqliteDriverCacheForTests(): void {
  cachedCapabilities = null;
}

function normalizeDriverPreference(raw?: string): SqliteDriverPreference {
  const val = raw?.trim().toLowerCase();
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
      this.supportsFts5 = probeFts5SupportOnNodeDb(this.db);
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
 * Open a SQLite database using the selected driver (`node:sqlite` preferred when
 * FTS5-capable, automatically falling back to `node-sqlite3-wasm`).
 */
export function openSqliteDatabase(
  dbPath: string,
  options?: SqliteOpenOptions
): SqliteDatabaseAdapter {
  const busyTimeoutMs = options?.busyTimeoutMs ?? 5_000;
  const driver = resolveSqliteDriver(options?.driver);
  if (driver === 'node') {
    return new NodeSqliteAdapter(dbPath, busyTimeoutMs);
  }
  return new WasmSqliteAdapter(dbPath, busyTimeoutMs);
}
