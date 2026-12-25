import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { promises as fsp } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_AGENT_DREAM_COOLDOWN_HOURS,
  DEFAULT_AGENT_DREAM_MAX_ESTIMATED_TOKENS,
  DEFAULT_AGENT_DREAM_MAX_ITEMS_PER_RUN,
  DEFAULT_AGENT_DREAM_MIN_SEMANTIC_ITEMS,
  DEFAULT_INBOX_TTL_DAYS,
  DEFAULT_RULE_DREAM_COOLDOWN_HOURS,
  DEFAULT_RULE_DREAM_MIN_DAYS,
  DEFAULT_RULE_DREAM_MIN_NEW_OR_DIRTY,
  DEFAULT_WORKING_TTL_DAYS,
} from '../src/config.js';
import {
  callDaemonRpc,
  readDaemonDiscoverySync,
  resolveDaemonDiscoveryPath,
  tryDaemonGet,
  tryDaemonPing,
  tryDaemonPrefetch,
  tryDaemonSearch,
} from '../src/daemon/index.js';
import {
  countVaultDreamActivitySync,
  evaluateTwoStageDreamGate,
} from '../src/dream/state.js';
import {
  NodeSqliteAdapter,
  WasmSqliteAdapter,
  openSqliteDatabase,
  probeSqliteDriverCapabilities,
  resolveSqliteDriver,
} from '../src/index/sqlite-driver.js';
import {
  SCHEMA_VERSION,
  SqliteIndexStore,
} from '../src/index/sqlite-index.js';
import { MemLoomEngine } from '../src/service.js';
import type { MemoryEntry } from '../src/types.js';
import { parseMemoryMarkdown } from '../src/vault/markdown.js';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const SESSION_START_HOOK = path.join(
  REPO_ROOT,
  'plugins',
  'antigravity',
  'hooks',
  'session-start.mjs'
);
const TURN_PREFETCH_HOOK = path.join(
  REPO_ROOT,
  'plugins',
  'antigravity',
  'hooks',
  'turn-prefetch.mjs'
);
const RECALL_RULE_PATH = path.join(
  REPO_ROOT,
  'plugins',
  'antigravity',
  'rules',
  'memloom-recall.md'
);

const tempDirs: string[] = [];

function createTempDir(prefix = 'memloom-p0-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function sha256File(filePath: string): string {
  const raw = fs.readFileSync(filePath);
  return crypto.createHash('sha256').update(raw).digest('hex');
}

function makeEntry(overrides: Partial<MemoryEntry> = {}): MemoryEntry {
  const id = overrides.id ?? `mem-${crypto.randomBytes(4).toString('hex')}`;
  const now = overrides.createdAt ?? '2026-06-10T10:00:00.000Z';
  return {
    id,
    title: overrides.title ?? `Memory ${id}`,
    content: overrides.content ?? `Body for ${id}`,
    type: overrides.type ?? 'note',
    scope: overrides.scope ?? 'project:alpha',
    tags: overrides.tags ?? [],
    status: overrides.status ?? 'active',
    confidence: overrides.confidence ?? 0.9,
    createdAt: now,
    updatedAt: overrides.updatedAt ?? now,
    validFrom: overrides.validFrom ?? now,
    recordedAt: overrides.recordedAt ?? now,
    trustLevel: overrides.trustLevel ?? 'verified',
    accessCount: overrides.accessCount ?? 0,
    filePath: overrides.filePath ?? `memories/${id}.md`,
    ...overrides,
  };
}

afterEach(async () => {
  for (const dir of tempDirs.splice(0, tempDirs.length)) {
    try {
      await fsp.rm(dir, { recursive: true, force: true });
    } catch {
      // Best-effort temp cleanup
    }
  }
});

describe('P0 Deliverable 1: SqliteDriver adapter (node:sqlite + WASM fallback)', () => {
  it('probes runtime capabilities and honors MEMLOOM_SQLITE_DRIVER=wasm', () => {
    const caps = probeSqliteDriverCapabilities();
    expect(caps.nodeVersion).toBe(process.versions.node);
    expect(['better-sqlite3', 'node', 'wasm']).toContain(caps.selectedAutoDriver);

    const prev = process.env.MEMLOOM_SQLITE_DRIVER;
    try {
      process.env.MEMLOOM_SQLITE_DRIVER = 'wasm';
      expect(resolveSqliteDriver()).toBe('wasm');
      const db = openSqliteDatabase(':memory:');
      expect(db.driver).toBe('wasm');
      expect(db.supportsFts5).toBe(true);
      db.close();
    } finally {
      if (prev === undefined) delete process.env.MEMLOOM_SQLITE_DRIVER;
      else process.env.MEMLOOM_SQLITE_DRIVER = prev;
    }
  });

  it('supports NodeSqliteAdapter WAL mode, busy_timeout=5000, BLOBs, transactions, and concurrent readers', () => {
    const caps = probeSqliteDriverCapabilities();
    if (!caps.nodeSqliteAvailable) {
      return; // Skip only on Node < 22.5
    }

    const dir = createTempDir();
    const dbPath = path.join(dir, 'native-wal.sqlite');

    const db1 = new NodeSqliteAdapter(dbPath, 5_000);
    const db2 = new NodeSqliteAdapter(dbPath, 5_000);
    try {
      expect(db1.driver).toBe('node');
      expect(db1.usesDirectoryLock).toBe(false);

      const modeRow = db1.get('PRAGMA journal_mode');
      expect(String(Object.values(modeRow ?? {})[0] ?? '').toLowerCase()).toBe('wal');

      const timeoutRow = db1.get('PRAGMA busy_timeout');
      expect(Number(Object.values(timeoutRow ?? {})[0] ?? 0)).toBe(5_000);

      db1.exec('CREATE TABLE blobs (id TEXT PRIMARY KEY, vec BLOB NOT NULL);');
      const rawVec = new Uint8Array(new Float32Array([0.5, -1.25, 3.75]).buffer);

      // Transaction commit + BLOB round-trip
      expect(db1.inTransaction).toBe(false);
      db1.exec('BEGIN');
      expect(db1.inTransaction).toBe(true);
      const res = db1.run('INSERT INTO blobs (id, vec) VALUES (?, ?)', ['v1', rawVec]);
      expect(res.changes).toBe(1);
      db1.exec('COMMIT');
      expect(db1.inTransaction).toBe(false);

      // Transaction rollback
      db1.exec('BEGIN');
      db1.run('INSERT INTO blobs (id, vec) VALUES (?, ?)', ['v-rollback', rawVec]);
      db1.exec('ROLLBACK');
      expect(db1.inTransaction).toBe(false);
      expect(db1.get('SELECT id FROM blobs WHERE id = ?', ['v-rollback'])).toBeNull();

      // Concurrent reader sees committed WAL write immediately without directory lock
      const row = db2.get('SELECT id, vec FROM blobs WHERE id = ?', ['v1']);
      expect(row?.id).toBe('v1');
      expect(row?.vec).toBeInstanceOf(Uint8Array);
      const floats = new Float32Array(
        (row!.vec as Uint8Array).buffer,
        (row!.vec as Uint8Array).byteOffset,
        (row!.vec as Uint8Array).byteLength / 4
      );
      expect(Array.from(floats)).toEqual([0.5, -1.25, 3.75]);
    } finally {
      db2.close();
      db1.close();
    }
  });
});

describe('P0 Deliverable 2: Schema v4 (entities, memory_edges, listMemoryMeta, compact vectors, getTimeline, file_sync_state)', () => {
  it('migrates a legacy Schema v3 DB cleanly to v4 and deterministically backfills entities & memory_edges', () => {
    const dir = createTempDir();
    const dbPath = path.join(dir, '.memloom', 'index.sqlite');
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });

    // Create a genuine Schema v3 database without entities / memory_edges
    const rawDb = new WasmSqliteAdapter(dbPath);
    try {
      rawDb.exec(`
        CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        INSERT INTO meta (key, value) VALUES ('schema_version', '3');
        CREATE TABLE memories (
          id TEXT PRIMARY KEY,
          title TEXT NOT NULL,
          content TEXT NOT NULL,
          summary TEXT,
          type TEXT NOT NULL,
          scope TEXT NOT NULL,
          tags_json TEXT NOT NULL,
          keywords_json TEXT,
          anchors_json TEXT,
          pinned INTEGER NOT NULL DEFAULT 0,
          expires_at TEXT,
          needs_review INTEGER NOT NULL DEFAULT 0,
          review_reason TEXT,
          status TEXT NOT NULL,
          confidence REAL NOT NULL,
          supersedes TEXT,
          superseded_by TEXT,
          source_json TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          valid_from TEXT,
          valid_to TEXT,
          recorded_at TEXT,
          trust_level TEXT,
          last_accessed_at TEXT,
          access_count INTEGER NOT NULL DEFAULT 0,
          file_path TEXT NOT NULL
        );
        CREATE VIRTUAL TABLE memories_fts USING fts5(
          id UNINDEXED, title_text, keywords_text, summary_text, content_text, tags_text,
          tokenize="unicode61 tokenchars '_' remove_diacritics 2"
        );
        CREATE VIRTUAL TABLE memories_fts_trigram USING fts5(
          id UNINDEXED, title_text, keywords_text, summary_text, content_text, tags_text,
          tokenize="trigram case_sensitive 0"
        );
        CREATE TABLE memories_vec (
          id TEXT PRIMARY KEY, dimensions INTEGER NOT NULL, provider TEXT NOT NULL, vector BLOB NOT NULL, updated_at TEXT NOT NULL
        );
        CREATE TABLE file_sync_state (
          file_path TEXT PRIMARY KEY, memory_id TEXT NOT NULL, mtime_ms REAL NOT NULL, size INTEGER NOT NULL, sha256 TEXT NOT NULL, synced_at TEXT NOT NULL
        );
        CREATE TABLE memory_metrics (
          memory_id TEXT PRIMARY KEY, hit_count INTEGER NOT NULL DEFAULT 0, last_hit_at TEXT, prefetch_count INTEGER NOT NULL DEFAULT 0, read_count INTEGER NOT NULL DEFAULT 0
        );
      `);
      rawDb.run(
        `INSERT INTO memories (
          id, title, content, summary, type, scope, tags_json, anchors_json,
          status, confidence, supersedes, created_at, updated_at, valid_from, recorded_at, trust_level, file_path
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          'v3-postmortem-a',
          'Redis ECONNREFUSED incident',
          'Saw ECONNREFUSED connecting to redis.internal.dev from src/index/sqlite-index.ts. See [[v3-postmortem-b]].',
          'Redis connection refused',
          'postmortem',
          'project:cache',
          '["redis","incident"]',
          '["ECONNREFUSED","src/index/sqlite-index.ts"]',
          'active',
          0.95,
          'v3-old-rule',
          '2026-05-01T10:00:00.000Z',
          '2026-05-01T10:00:00.000Z',
          '2026-05-01T10:00:00.000Z',
          '2026-05-01T10:00:00.000Z',
          'verified',
          'memories/v3-postmortem-a.md',
        ]
      );
      rawDb.run(
        `INSERT INTO memories (
          id, title, content, summary, type, scope, tags_json, anchors_json,
          status, confidence, created_at, updated_at, valid_from, recorded_at, trust_level, file_path
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          'v3-postmortem-b',
          'Follow-up ECONNREFUSED mitigation',
          'Added retry backoff for ECONNREFUSED on `SqliteIndexStore`.',
          'Backoff fix',
          'lesson',
          'project:cache',
          '["redis"]',
          '["ECONNREFUSED"]',
          'active',
          0.9,
          '2026-05-02T10:00:00.000Z',
          '2026-05-02T10:00:00.000Z',
          '2026-05-02T10:00:00.000Z',
          '2026-05-02T10:00:00.000Z',
          'verified',
          'memories/v3-postmortem-b.md',
        ]
      );
    } finally {
      rawDb.close();
    }

    // Open with SqliteIndexStore -> migrates cleanly v3 -> v4 and backfills graph tables
    const store = new SqliteIndexStore(dbPath, { idleCloseMs: 0 });
    try {
      store.open();
      expect(store.getSchemaVersion()).toBe(SCHEMA_VERSION);
      expect(SCHEMA_VERSION).toBe('5');

      const entitiesA = store.getEntitiesForMemory('v3-postmortem-a');
      expect(entitiesA.some((e) => e.kind === 'error_code' && e.name === 'ECONNREFUSED')).toBe(true);
      expect(entitiesA.some((e) => e.kind === 'file_path' && e.name === 'src/index/sqlite-index.ts')).toBe(true);
      expect(entitiesA.some((e) => e.kind === 'domain' && e.name === 'redis.internal.dev')).toBe(true);
      expect(entitiesA.some((e) => e.kind === 'tag' && e.name === 'redis')).toBe(true);

      const edgesA = store.getEdgesForMemory('v3-postmortem-a', { direction: 'out' });
      expect(edgesA.some((e) => e.relation === 'supersedes' && e.targetId === 'v3-old-rule')).toBe(true);
      expect(edgesA.some((e) => e.relation === 'wikilink' && e.targetId === 'v3-postmortem-b')).toBe(true);
      expect(edgesA.some((e) => e.relation === 'shared_anchor' && e.targetId === 'v3-postmortem-b')).toBe(true);

      const related = store.getRelatedMemoryIds('v3-postmortem-b');
      expect(related.some((r) => r.memoryId === 'v3-postmortem-a')).toBe(true);
    } finally {
      store.close();
    }
  });

  it('provides listMemoryMeta without content, cached compact vector matrix, and scoped getTimeline', () => {
    const store = new SqliteIndexStore(':memory:');
    try {
      store.open();
      const items: MemoryEntry[] = [
        makeEntry({
          id: 't1',
          title: 'Step 1',
          content: 'HUGE_BODY_1 '.repeat(500),
          scope: 'project:timeline',
          validFrom: '2026-06-01T10:00:00.000Z',
          createdAt: '2026-06-01T10:00:00.000Z',
          updatedAt: '2026-06-01T10:00:00.000Z',
        }),
        makeEntry({
          id: 't2',
          title: 'Step 2 (target)',
          content: 'HUGE_BODY_2 '.repeat(500),
          scope: 'project:timeline',
          validFrom: '2026-06-02T10:00:00.000Z',
          createdAt: '2026-06-02T10:00:00.000Z',
          updatedAt: '2026-06-02T10:00:00.000Z',
        }),
        makeEntry({
          id: 't3',
          title: 'Step 3',
          content: 'HUGE_BODY_3 '.repeat(500),
          scope: 'project:timeline',
          validFrom: '2026-06-03T10:00:00.000Z',
          createdAt: '2026-06-03T10:00:00.000Z',
          updatedAt: '2026-06-03T10:00:00.000Z',
        }),
        makeEntry({
          id: 'other-scope',
          title: 'Other project event',
          content: 'Different scope',
          scope: 'project:other',
          validFrom: '2026-06-02T09:00:00.000Z',
          createdAt: '2026-06-02T09:00:00.000Z',
          updatedAt: '2026-06-02T09:00:00.000Z',
        }),
      ];

      store.upsertRows([
        { entry: items[0]!, vector: [1, 0, 0, 0], provider: 'local' },
        { entry: items[1]!, vector: [0, 1, 0, 0], provider: 'local' },
        { entry: items[2]!, vector: [0, 0, 1, 0], provider: 'local' },
        { entry: items[3]!, vector: [0, 0, 0, 1], provider: 'local' },
      ]);

      // listMemoryMeta omits content body completely
      const metas = store.listMemoryMeta({ scope: 'project:timeline' });
      expect(metas).toHaveLength(3);
      for (const m of metas) {
        expect('content' in m).toBe(false);
        expect(m.title).toBeTruthy();
      }

      // Compact vector matrix caches contiguous Float32Array and invalidates on write
      const mat1 = store.getCompactVectorMatrix();
      const mat2 = store.getCompactVectorMatrix();
      expect(mat1.ids).toHaveLength(4);
      expect(mat1.dimensions).toBe(4);
      expect(mat1.data.length).toBe(16);
      expect(mat2.data).toBe(mat1.data); // cached reference
      expect(mat2.version).toBe(mat1.version);

      const subset = store.getCompactVectorMatrix(['t2', 't3']);
      expect(subset.ids).toEqual(['t2', 't3']);
      expect(Array.from(subset.data)).toEqual([0, 1, 0, 0, 0, 0, 1, 0]);

      store.deleteRow('other-scope');
      const mat3 = store.getCompactVectorMatrix();
      expect(mat3.ids).toHaveLength(3);
      expect(mat3.version).toBeGreaterThan(mat1.version);

      // getTimeline returns chronologically adjacent items within same scope
      const tl = store.getTimeline('t2', { before: 5, after: 5, sameScope: true });
      expect(tl.target?.id).toBe('t2');
      expect(tl.before.map((m) => m.id)).toEqual(['t1']);
      expect(tl.after.map((m) => m.id)).toEqual(['t3']);
      expect(tl.timeline.map((m) => m.id)).toEqual(['t1', 't2', 't3']);
      expect('content' in tl.timeline[0]!).toBe(false);
    } finally {
      store.close();
    }
  });

  it('keeps file_sync_state consistent on upsertMemory so subsequent syncIncremental sees 0 changes', async () => {
    const vaultDir = createTempDir();
    const engine = new MemLoomEngine({ vaultPath: vaultDir, idleCloseMs: 0 });
    try {
      await engine.init();
      await engine.save({
        id: 'sync-consistent-1',
        title: 'File sync state consistency',
        content: 'Upserting via engine.save populates file_sync_state immediately.',
        type: 'fact',
        scope: 'project:storage',
      });

      const syncRes = await engine.syncIndex();
      expect(syncRes.added).toBe(0);
      expect(syncRes.updated).toBe(0);
      expect(syncRes.removed).toBe(0);
      expect(syncRes.unchanged).toBe(1);
    } finally {
      engine.close();
    }
  });
});

describe('P0 Deliverable 3: Zero Per-Read Write Transactions & Eliminated Double Sync', () => {
  it('never writes to SQLite on 0-change syncIncremental and eliminates double sync on open() + reads', async () => {
    const vaultDir = createTempDir();
    const engine = new MemLoomEngine({
      vaultPath: vaultDir,
      idleCloseMs: 0,
      syncTtlMs: 5_000,
    });
    try {
      await engine.init();
      await engine.save({
        id: 'noop-sync-mem',
        title: 'WAL concurrency rule',
        content: 'Never commit SQLite write transactions on zero-change reads.',
        type: 'rule',
        scope: 'project:storage',
      });

      // Backdate .md file outside the 2s racy-mtime window and settle baseline sync
      const mdAbs = path.join(vaultDir, 'memories', 'noop-sync-mem.md');
      const oldTime = new Date(Date.now() - 30_000);
      fs.utimesSync(mdAbs, oldTime, oldTime);
      await engine.syncIndex();

      const dbFile = engine.vault.paths.indexDbFile;
      const beforeStat = fs.statSync(dbFile);
      const beforeSha = sha256File(dbFile);

      // Force a 0-change syncIncremental directly -> must NOT open a write txn or touch DB bytes!
      const applySpy = vi.spyOn(engine.index.getStore(), 'applySyncTransaction');
      const quickCheckSpy = vi.spyOn(engine.index.getStore(), 'verifyOrHealIntegrity');
      const noopRes = await engine.index.syncIncremental(
        vaultDir,
        (raw, rel) => parseMemoryMarkdown(raw, rel)
      );
      expect(noopRes.added).toBe(0);
      expect(noopRes.updated).toBe(0);
      expect(noopRes.removed).toBe(0);
      expect(noopRes.unchanged).toBe(1);
      expect(applySpy).not.toHaveBeenCalled();
      expect(quickCheckSpy).not.toHaveBeenCalled();

      const afterStat = fs.statSync(dbFile);
      const afterSha = sha256File(dbFile);
      expect(afterStat.mtimeMs).toBe(beforeStat.mtimeMs);
      expect(afterSha).toBe(beforeSha);
      applySpy.mockRestore();
      quickCheckSpy.mockRestore();

      // Reopen a fresh engine -> open() runs 1 sync, immediate prefetch/search/catalog/graph/health run 0 extra syncs!
      engine.close();
      const freshEngine = new MemLoomEngine({
        vaultPath: vaultDir,
        idleCloseMs: 0,
        syncTtlMs: 5_000,
      });
      try {
        await freshEngine.open({ autoInit: false });
        const syncSpy = vi.spyOn(freshEngine.index, 'syncIncremental');

        await freshEngine.prefetch({
          query: 'WAL concurrency rule',
          sessionId: 'sess-no-double-sync',
          scope: 'project:storage',
        });
        await freshEngine.search({ query: 'WAL concurrency' });
        await freshEngine.getIndexCatalog({ scope: 'project:storage' });
        await freshEngine.getKnowledgeGraph();
        await freshEngine.getHealthStats();

        expect(syncSpy).toHaveBeenCalledTimes(0);

        // Explicit markIndexDirty() triggers exactly 1 sync on next read
        freshEngine.markIndexDirty();
        await freshEngine.search({ query: 'WAL concurrency' });
        expect(syncSpy).toHaveBeenCalledTimes(1);

        // Explicit forceSync triggers sync on demand
        await freshEngine.search({ query: 'WAL concurrency' }, { forceSync: true });
        expect(syncSpy).toHaveBeenCalledTimes(2);
      } finally {
        freshEngine.close();
      }
    } finally {
      engine.close();
    }
  });
});

describe('P0 Deliverable 4: Pure CQRS Read/Write Separation (recordAccess)', () => {
  it('updates SQLite memory_metrics ONLY and leaves .md mtimeMs and sha256 byte-for-byte unchanged', async () => {
    const vaultDir = createTempDir();
    const engine = new MemLoomEngine({ vaultPath: vaultDir, idleCloseMs: 0 });
    try {
      await engine.init();
      const { entry } = await engine.save({
        id: 'cqrs-pure-read',
        title: 'Pure CQRS Memory',
        content: 'Reading this memory must NEVER rewrite its Markdown file on disk.',
        type: 'rule',
        scope: 'project:cqrs',
      });

      const mdPath = path.join(vaultDir, entry.filePath);
      const pastTime = new Date(Date.now() - 60_000);
      fs.utimesSync(mdPath, pastTime, pastTime);
      await engine.syncIndex();

      const beforeStat = fs.statSync(mdPath);
      const beforeSha = sha256File(mdPath);
      const sinceMs = Date.now() - 10_000;

      // Call memory_get with recordAccess: true three times
      const r1 = await engine.get(entry.id, { recordAccess: true });
      const r2 = await engine.get(entry.id, { recordAccess: true });
      const r3 = await engine.get(entry.id, { recordAccess: true });

      expect(r1?.accessCount).toBe(1);
      expect(r2?.accessCount).toBe(2);
      expect(r3?.accessCount).toBe(3);
      expect(r3?.lastAccessedAt).toBeTruthy();

      // Verify SQLite memory_metrics updated
      const metrics = await engine.getMemoryMetrics(entry.id);
      expect(metrics?.readCount).toBe(3);
      expect(metrics?.hitCount).toBe(3);
      expect(metrics?.lastHitAt).toBeTruthy();

      // Verify .md file on disk is byte-for-byte & mtime-for-mtime UNCHANGED
      const afterStat = fs.statSync(mdPath);
      const afterSha = sha256File(mdPath);
      expect(afterStat.mtimeMs).toBe(beforeStat.mtimeMs);
      expect(afterSha).toBe(beforeSha);

      // Verify pure reads did NOT inflate AutoDream modified-file counts
      const activity = countVaultDreamActivitySync(vaultDir, sinceMs);
      expect(activity.observedChanges).toBe(0);

      // Verify next syncIncremental sees 0 updated files (no redundant re-embedding)
      const syncAfterReads = await engine.syncIndex();
      expect(syncAfterReads.updated).toBe(0);
      expect(syncAfterReads.added).toBe(0);
      expect(syncAfterReads.unchanged).toBe(1);
    } finally {
      engine.close();
    }
  });
});

describe('P0 Deliverable 5: Local Single-Owner Daemon / IPC & turn-prefetch.mjs fast path', () => {
  it('serves authenticated JSON-RPC over UDS (and TCP), rejects bad tokens, and powers turn-prefetch.mjs with cold fallback', async () => {
    const vaultDir = createTempDir();
    const engine = new MemLoomEngine({ vaultPath: vaultDir, idleCloseMs: 0 });
    try {
      await engine.init();
      await engine.save({
        id: 'daemon-ipc-rule',
        title: 'Local daemon prefetch rule',
        content: 'Use local UDS daemon RPC for fast sub-150ms turn-prefetch recall of DAEMON_CANARY_8842.',
        type: 'rule',
        scope: 'project:daemon',
        keywords: ['daemon', 'DAEMON_CANARY_8842'],
        verified: true,
      });

      const discovery = await engine.startDaemon({ watchVault: true });
      expect(discovery.pid).toBe(process.pid);
      expect(discovery.token.length).toBeGreaterThanOrEqual(32);
      expect(fs.existsSync(resolveDaemonDiscoveryPath(vaultDir))).toBe(true);
      expect(readDaemonDiscoverySync(vaultDir)?.token).toBe(discovery.token);

      // Authenticated RPCs succeed
      const ping = await tryDaemonPing(vaultDir, 2_000);
      expect(ping?.ok).toBe(true);
      expect(ping?.pid).toBe(process.pid);

      const searchHits = await tryDaemonSearch(
        vaultDir,
        { query: 'DAEMON_CANARY_8842' },
        2_000
      );
      expect(searchHits?.map((h) => h.entry.id)).toEqual(['daemon-ipc-rule']);

      const got = await tryDaemonGet(vaultDir, 'daemon-ipc-rule', {
        recordAccess: true,
        timeoutMs: 2_000,
      });
      expect(got?.accessCount).toBe(1);

      const prefetched = await tryDaemonPrefetch(
        vaultDir,
        {
          query: 'DAEMON_CANARY_8842',
          sessionId: 'sess-daemon-rpc',
          scope: 'project:daemon',
        },
        2_000
      );
      expect(prefetched?.injected.map((i) => i.id)).toEqual(['daemon-ipc-rule']);

      // Wrong token is rejected with UNAUTHORIZED
      const badAuthRes = await new Promise<{ ok: boolean; error?: { code: string } }>(
        (resolve, reject) => {
          const sock =
            discovery.transport === 'unix'
              ? net.createConnection({ path: discovery.socketPath! })
              : net.createConnection({ host: discovery.host!, port: discovery.port! });
          let buf = '';
          sock.setEncoding('utf8');
          sock.once('connect', () => {
            sock.write(
              `${JSON.stringify({ id: 'bad1', token: 'wrong-token-value', method: 'ping' })}\n`
            );
          });
          sock.on('data', (chunk) => {
            buf += chunk;
            if (buf.includes('\n')) {
              sock.destroy();
              resolve(JSON.parse(buf.trim()));
            }
          });
          sock.once('error', reject);
        }
      );
      expect(badAuthRes.ok).toBe(false);
      expect(badAuthRes.error?.code).toBe('UNAUTHORIZED');

      // Real turn-prefetch.mjs hook succeeds via LIVE daemon
      const hookPayload = JSON.stringify({
        invocationNum: 0,
        conversationId: 'conv-live-daemon',
        lastUserInput: 'daemon DAEMON_CANARY_8842 prefetch rule',
        cwd: '/tmp/daemon',
      });
      const liveOut = await new Promise<string>((resolve, reject) => {
        const child = execFile(
          process.execPath,
          [TURN_PREFETCH_HOOK],
          {
            env: {
              ...process.env,
              MEMLOOM_VAULT: vaultDir,
              MEMLOOM_DISABLE_AUTO_DREAM_SPAWN: '1',
              MEMLOOM_DAEMON_TIMEOUT_MS: '2000',
            },
            timeout: 10_000,
          },
          (err, stdout) => {
            if (err) reject(err);
            else resolve(stdout);
          }
        );
        child.stdin?.end(hookPayload);
      });
      const liveParsed = JSON.parse(liveOut || '{}') as {
        injectSteps?: Array<{ systemMessage?: { systemMessage?: string } }>;
      };
      expect(liveParsed.injectSteps?.[0]?.systemMessage?.systemMessage).toContain(
        'DAEMON_CANARY_8842'
      );

      // Stop daemon -> discovery file removed & turn-prefetch.mjs cleanly falls back to cold engine!
      await engine.stopDaemon();
      expect(fs.existsSync(resolveDaemonDiscoveryPath(vaultDir))).toBe(false);
      expect(await callDaemonRpc(vaultDir, 'ping', undefined, { timeoutMs: 100 })).toBeNull();

      engine.close();

      const coldPayload = JSON.stringify({
        invocationNum: 0,
        conversationId: 'conv-cold-fallback',
        lastUserInput: 'daemon DAEMON_CANARY_8842 prefetch rule',
        cwd: '/tmp/daemon',
      });
      const coldOut = await new Promise<string>((resolve, reject) => {
        const child = execFile(
          process.execPath,
          [TURN_PREFETCH_HOOK],
          {
            env: {
              ...process.env,
              MEMLOOM_VAULT: vaultDir,
              MEMLOOM_DISABLE_AUTO_DREAM_SPAWN: '1',
            },
            timeout: 10_000,
          },
          (err, stdout) => {
            if (err) reject(err);
            else resolve(stdout);
          }
        );
        child.stdin?.end(coldPayload);
      });
      const coldParsed = JSON.parse(coldOut || '{}') as {
        injectSteps?: Array<{ systemMessage?: { systemMessage?: string } }>;
      };
      expect(coldParsed.injectSteps?.[0]?.systemMessage?.systemMessage).toContain(
        'DAEMON_CANARY_8842'
      );
    } finally {
      await engine.stopDaemon();
      engine.close();
    }
  });
});

describe('P0 Deliverable 6: Bug & Governance Hygiene (session-start TDZ, canonical Dream gate, recall rule sync)', () => {
  it('session-start.mjs does not throw TDZ ReferenceError when .memloom-runtime.json is malformed', async () => {
    const tmpPluginDir = createTempDir('memloom-plugin-');
    const vaultDir = createTempDir('memloom-vault-');
    fs.mkdirSync(path.join(vaultDir, '.memloom'), { recursive: true });
    // Corrupt .memloom-runtime.json — previously triggered ReferenceError: Cannot access 'vaultDir' before initialization!
    fs.writeFileSync(
      path.join(tmpPluginDir, '.memloom-runtime.json'),
      '{ MALFORMED JSON !!!',
      'utf8'
    );

    const { stdout, stderr } = await new Promise<{
      stdout: string;
      stderr: string;
    }>((resolve, reject) => {
      const child = execFile(
        process.execPath,
        [SESSION_START_HOOK],
        {
          env: {
            ...process.env,
            MEMLOOM_PLUGIN_DIR: tmpPluginDir,
            MEMLOOM_VAULT: vaultDir,
          },
          timeout: 10_000,
        },
        (err, out, errOut) => {
          if (err) reject(err);
          else resolve({ stdout: out, stderr: errOut });
        }
      );
      child.stdin?.end('');
    });

    expect(stderr).not.toContain('ReferenceError');
    expect(JSON.parse(stdout.trim())).toEqual({});
    const errLog = fs.readFileSync(
      path.join(vaultDir, '.memloom', 'hook-errors.log'),
      'utf8'
    );
    expect(errLog).toContain('[session-start]');
  });

  it('canonical evaluateTwoStageDreamGate evaluates Stage 1 cooldown/days/dirty and Stage 2 circuit/zero-token cleanly', () => {
    const now = new Date('2026-06-20T12:00:00.000Z');

    // Stage 1 blocked by 12h cooldown even with 50 dirty items
    const inCooldown = evaluateTwoStageDreamGate({
      state: {
        lastRuleDreamAt: '2026-06-20T06:00:00.000Z', // 6h ago (< 12h)
        memoryChangesSinceLastDream: 50,
      },
      now,
    });
    expect(inCooldown.stage1.due).toBe(false);
    expect(inCooldown.stage1.reason).toContain('cooldown');

    // Stage 1 due after >= 12h when dirty items >= 10
    const dirtyDue = evaluateTwoStageDreamGate({
      state: {
        lastRuleDreamAt: '2026-06-19T20:00:00.000Z', // 16h ago
        memoryChangesSinceLastDream: 10,
      },
      now,
    });
    expect(dirtyDue.stage1.due).toBe(true);
    expect(dirtyDue.stage2.due).toBe(false);

    // Stage 2 hard-blocked when zeroTokenMode is true even with force=true
    const zeroBlocked = evaluateTwoStageDreamGate({
      state: { lastSemanticQueueCount: 10 },
      autoDreamConfig: {
        enabled: true,
        agent: {
          enabled: true,
          minCooldownHours: 168,
          minDaysSinceLast: 7,
          minSemanticItems: 5,
          maxItemsPerRun: 25,
          maxRunsPerWeek: 1,
          maxEstimatedTokensPerRun: 30_000,
          maxConsecutiveFailures: 3,
          model: 'gemini-helium-medium',
        },
      },
      force: true,
      zeroTokenMode: true,
      now,
    });
    expect(zeroBlocked.stage2.due).toBe(false);
    expect(zeroBlocked.stage2.reason).toContain('MEMLOOM_ZERO_TOKEN_MODE');
  });

  it('memloom-recall.md thresholds are synced with src/config.ts defaults', () => {
    const text = fs.readFileSync(RECALL_RULE_PATH, 'utf8');
    expect(text).toContain(`${DEFAULT_RULE_DREAM_COOLDOWN_HOURS}h`);
    expect(text).toContain(`${DEFAULT_RULE_DREAM_MIN_DAYS} days`);
    expect(text).toContain(`${DEFAULT_RULE_DREAM_MIN_NEW_OR_DIRTY}`);
    expect(text).toContain(`${DEFAULT_AGENT_DREAM_COOLDOWN_HOURS}h`);
    expect(text).toContain(`${DEFAULT_AGENT_DREAM_MIN_SEMANTIC_ITEMS}`);
    expect(text).toContain(`${DEFAULT_AGENT_DREAM_MAX_ITEMS_PER_RUN}`);
    expect(text).toContain(DEFAULT_AGENT_DREAM_MAX_ESTIMATED_TOKENS.toLocaleString('en-US'));
    expect(text).toContain(`${DEFAULT_WORKING_TTL_DAYS}d`);
    expect(text).toContain(`${DEFAULT_INBOX_TTL_DAYS}d`);
  });
});
