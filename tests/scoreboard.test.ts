import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SqliteIndexStore, SCHEMA_VERSION } from '../src/index/sqlite-index.js';
import { openSqliteDatabase } from '../src/index/sqlite-driver.js';
import {
  appendScoreboardSnapshot,
  computeVaultScoreboard,
  loadLatestGoldenEval,
  loadScoreboardHistory,
} from '../src/scoreboard.js';
import { MemLoomEngine } from '../src/service.js';
import type { DreamAuditRunDetail, DreamCircuitStatus } from '../src/types.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function healthyCircuit(): DreamCircuitStatus {
  return {
    agentCircuitBroken: false,
    consecutiveAgentFailures: 0,
    maxConsecutiveFailures: 3,
    runsInLast7Days: 0,
    maxRunsPerWeek: 1,
    lastSemanticQueueCount: 0,
  };
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe('Vault Scoreboard & Prefetch Telemetry', () => {
  it('records prefetch_events for hit and abstain (chitchat skip) turns accurately', async () => {
    const vaultPath = await makeTempDir('memloom-sb-events-');
    const fixedNow = new Date('2026-06-15T12:00:00.000Z');
    const engine = new MemLoomEngine({ vaultPath, now: () => fixedNow });
    try {
      await engine.init();
      await engine.save({
        id: 'm-http-499',
        title: 'ALB Nginx HTTP 499 client abort timeout',
        content: [
          '## 现象',
          '生产网关 Nginx/ALB 日志大量出现 HTTP 499，客户端主动取消请求。',
          '## 根因',
          '上游查询超过客户端 3s 读超时，客户端提前关闭 TCP 连接。',
          '## 处理',
          '优化慢 SQL 并确认幂等接口配置 `proxy_ignore_client_abort off`。',
          '## 验证',
          '压测后 5 分钟内 HTTP 499 比例降至 0.01% 以下。',
        ].join('\n'),
        type: 'postmortem',
        scope: 'global',
        tags: ['nginx', 'http-499'],
        keywords: ['http499', 'nginx', 'alb', 'timeout'],
        anchors: ['HTTP 499'],
        pinned: true,
        status: 'active',
        verified: true,
        trustLevel: 'verified',
      });

      // Turn 1: chitchat skip -> abstain
      const res1 = await engine.prefetch({
        query: '好的谢谢',
        sessionId: 'sess-1',
      });
      expect(res1.injected).toHaveLength(0);

      // Turn 2: exact anchor hit -> hit
      const res2 = await engine.prefetch({
        query: 'HTTP 499 客户端取消',
        sessionId: 'sess-2',
      });
      expect(res2.injected.map((i) => i.id)).toContain('m-http-499');

      // Turn 3: unrelated miss -> abstain
      const res3 = await engine.prefetch({
        query: 'continue',
        sessionId: 'sess-3',
      });
      expect(res3.injected).toHaveLength(0);

      const summary = engine.index.getStore().getPrefetchTelemetrySummary(30, fixedNow);
      expect(summary.totalRounds).toBe(3);
      expect(summary.skippedRounds).toBe(2);
      expect(summary.abstainRate).toBeCloseTo(66.7, 1);
      expect(summary.injectedItems).toBe(1);
      expect(summary.adoptedItems).toBe(0);
      expect(summary.adoptionRate).toBe(0);
      expect(summary.avgTokensPerInjectedRound).toBeGreaterThan(0);
    } finally {
      engine.close();
    }
  });

  it('tracks session-scoped adoption and correction without inflating above 100%', async () => {
    const vaultPath = await makeTempDir('memloom-sb-adopt-');
    const fixedNow = new Date('2026-06-15T12:00:00.000Z');
    const engine = new MemLoomEngine({ vaultPath, now: () => fixedNow });
    try {
      await engine.init();
      await engine.save({
        id: 'm-prefetched',
        title: 'PostgreSQL pg_dump restrict error',
        content: [
          '## 现象',
          '使用新版 pg_dump `--no-owner` 导出后，低版本 psql 导入报 invalid command \\restrict。',
          '## 根因',
          'PostgreSQL 17.6 安全更新在 pg_dump 输出头部注入了 `\\restrict` 元命令。',
          '## 处理',
          '升级导入端 psql 至同小版本，或在导入管道显式过滤 `\\restrict` 行。',
          '## 验证',
          'psql 导入退出码为 0 且表行数校验一致。',
        ].join('\n'),
        type: 'postmortem',
        scope: 'global',
        tags: ['postgres', 'pg_dump'],
        keywords: ['postgres', 'pg_dump', 'restrict', 'psql'],
        anchors: ['\\restrict'],
        status: 'active',
        verified: true,
        trustLevel: 'verified',
      });
      await engine.save({
        id: 'm-standalone',
        title: 'Standalone manual memory note',
        content: 'Never prefetched in any session.',
        type: 'note',
        scope: 'global',
        tags: ['manual'],
        keywords: ['manual', 'note', 'standalone', 'docs'],
        status: 'active',
        verified: true,
        trustLevel: 'verified',
      });

      // Standalone get on non-prefetched memory MUST NOT inflate adoption
      await engine.get('m-standalone', { recordAccess: true });
      await engine.get('m-standalone', { recordAccess: true });
      let summary = engine.index.getStore().getPrefetchTelemetrySummary(30, fixedNow);
      expect(summary.adoptedItems).toBe(0);
      expect(summary.adoptionRate).toBe(0);

      // Correction on non-prefetched memory MUST NOT increment corrected_count
      await engine.update('m-standalone', { needsReview: true });
      summary = engine.index.getStore().getPrefetchTelemetrySummary(30, fixedNow);
      expect(summary.correctedCount).toBe(0);

      // Prefetch m-prefetched once
      const pf = await engine.prefetch({
        query: '\\restrict',
        sessionId: 'sess-adopt-1',
      });
      expect(pf.injected.map((i) => i.id)).toContain('m-prefetched');

      // Expand once -> credits adoption (1/1 = 100%)
      await engine.get('m-prefetched', { recordAccess: true });
      // Expand again without new prefetch -> MUST NOT double-credit or exceed 100%
      await engine.get('m-prefetched', { recordAccess: true });

      // Correction on prefetched memory -> increments correctedCount to 1
      await engine.update('m-prefetched', { needsReview: true, reviewReason: 'outdated psql version' });

      summary = engine.index.getStore().getPrefetchTelemetrySummary(30, fixedNow);
      expect(summary.injectedItems).toBe(1);
      expect(summary.adoptedItems).toBe(1);
      expect(summary.adoptionRate).toBe(100);
      expect(summary.correctedCount).toBe(1);
      expect(summary.correctionRate).toBe(100);
    } finally {
      engine.close();
    }
  });

  it('computes 4-dimension scores, deductions, wasteTop, and aceTop deterministically', () => {
    const now = new Date('2026-06-15T12:00:00.000Z');
    const oldDate = '2026-01-01T00:00:00.000Z';

    // Clean baseline -> 100/100
    const clean = computeVaultScoreboard({
      memories: [
        {
          id: 'm1',
          title: 'Clean rule memory',
          scope: 'global',
          type: 'rule',
          status: 'active',
          pinned: true,
          needsReview: false,
          keywords: ['a', 'b', 'c', 'd'],
          createdAt: oldDate,
          updatedAt: oldDate,
          accessCount: 2,
          hitCount: 3,
          prefetchCount: 4,
          readCount: 2,
          adoptedCount: 2,
          correctedCount: 0,
        },
      ],
      prefetch: {
        windowDays: 30,
        totalRounds: 4,
        skippedRounds: 1,
        abstainRate: 25,
        injectedItems: 4,
        adoptedItems: 2,
        adoptionRate: 50,
        avgTokensPerInjectedRound: 120,
        correctedCount: 0,
        correctionRate: 0,
      },
      dreamHistory: [
        {
          id: 'r1',
          ranAt: '2026-06-14T00:00:00.000Z',
          mode: 'rule',
          model: 'rule-0-tok',
          trigger: 'auto',
          scannedMemories: 10,
          mergedCount: 0,
          supersededCount: 0,
          archivedCount: 0,
          titlesCleanedCount: 0,
          memoryMdLines: 10,
          memoryMdBytes: 500,
          wikiPagesCount: 0,
          estimatedInputTokens: 0,
          estimatedOutputTokens: 0,
          estimatedTotalTokens: 0,
          toolCalls: 0,
          summary: 'ok',
        },
      ],
      dreamAuditRuns: [],
      circuit: healthyCircuit(),
      memoryMdLines: 40,
      memoryMdBytes: 1200,
      maxIndexLines: 200,
      maxIndexBytes: 4608,
      history: [{ ranAt: '2026-06-10T00:00:00.000Z', score: 92 }],
      goldenEval: { available: false },
      now,
    });
    expect(clean.totalScore).toBe(100);
    expect(clean.deltaFromPrevious).toBe(8);
    expect(clean.deductions).toHaveLength(0);
    expect(clean.aceTop[0]?.id).toBe('m1');
    expect(clean.trend).toHaveLength(2);
    expect(clean.trend[1]?.label).toBe('Now');

    // Degraded vault with issues across all 4 dimensions
    const auditRun: DreamAuditRunDetail = {
      runId: 'run-llm-1',
      ranAt: '2026-06-12T00:00:00.000Z',
      mode: 'helium',
      model: 'gemini-helium-medium',
      trigger: 'auto',
      summary: 'test',
      estimatedInputTokens: 1000,
      estimatedOutputTokens: 500,
      estimatedTotalTokens: 1500,
      toolCalls: 2,
      before: { active: 2, archived: 0, superseded: 0, inbox: 0, wikiPages: 0, memoryMdLines: 10, memoryMdBytes: 500 },
      after: { active: 2, archived: 0, superseded: 0, inbox: 0, wikiPages: 0, memoryMdLines: 10, memoryMdBytes: 500 },
      counts: { added: 0, merged: 2, superseded: 0, archived: 0, cleaned: 0, wiki: 0 },
      changes: [
        { id: 'c1', kind: 'merged', targetId: 'm1', restored: true },
        { id: 'c2', kind: 'merged', targetId: 'm2', restored: false },
      ],
    };

    const degraded = computeVaultScoreboard({
      memories: [
        {
          id: 'm-dirty',
          title: '- dirty title',
          scope: 'project:app',
          type: 'decision',
          status: 'active',
          pinned: false,
          needsReview: true,
          reviewKind: 'conflict',
          keywords: ['only-one'],
          createdAt: oldDate,
          updatedAt: oldDate,
          accessCount: 0,
          hitCount: 0,
          prefetchCount: 6,
          readCount: 0,
          adoptedCount: 0,
          correctedCount: 1,
        },
      ],
      entryContentById: new Map([['m-dirty', 'body <truncated 200 bytes>']]),
      prefetch: clean.prefetch,
      dreamHistory: [
        {
          id: 'r-llm',
          ranAt: '2026-06-12T00:00:00.000Z',
          mode: 'helium',
          model: 'gemini-helium-medium',
          trigger: 'auto',
          scannedMemories: 2,
          mergedCount: 2,
          supersededCount: 0,
          archivedCount: 0,
          titlesCleanedCount: 0,
          memoryMdLines: 195,
          memoryMdBytes: 4500,
          wikiPagesCount: 0,
          estimatedInputTokens: 25000,
          estimatedOutputTokens: 10000,
          estimatedTotalTokens: 35000,
          toolCalls: 4,
          summary: 'over budget',
        },
      ],
      dreamAuditRuns: [auditRun],
      circuit: { ...healthyCircuit(), agentCircuitBroken: true, agentCircuitBrokenReason: 'tripped' },
      memoryMdLines: 200,
      memoryMdBytes: 4608,
      maxIndexLines: 200,
      maxIndexBytes: 4608,
      maxEstimatedTokensPerRun: 30000,
      history: [],
      goldenEval: { available: false },
      now,
    });

    expect(degraded.totalScore).toBeLessThan(30);
    const byKey = new Map(degraded.dimensions.map((d) => [d.key, d.score]));
    expect(byKey.get('cleanliness')).toBe(0);
    expect(byKey.get('trust')).toBe(9); // 9 kept (50% of 18) + 0 circuit
    expect(byKey.get('activity')).toBe(5); // 0 cap + 5 conflict + 0 stale90d
    expect(byKey.get('efficiency')).toBe(11); // 0 share + 3 overbudget + 8 low-waste
    expect(degraded.wasteTop.map((w) => w.id)).toEqual(['m-dirty']);
    expect(degraded.deductions.map((d) => d.actionKind)).toEqual(
      expect.arrayContaining([
        'enrich_keywords',
        'reset_circuit',
        'compress_memory_md',
        'flag_stale_90d',
        'review_conflicts',
        'bound_waste',
      ])
    );
  });

  it('persists scoreboard-history.json capped at 30 entries and trims trend to 7', async () => {
    const vaultPath = await makeTempDir('memloom-sb-history-');
    for (let i = 1; i <= 35; i++) {
      const day = String(((i - 1) % 28) + 1).padStart(2, '0');
      await appendScoreboardSnapshot(vaultPath, {
        ranAt: `2026-05-${day}T00:00:00.000Z`,
        score: 50 + i,
      });
    }

    const history = await loadScoreboardHistory(vaultPath);
    expect(history).toHaveLength(30);
    expect(history[0]?.score).toBe(56);
    expect(history[29]?.score).toBe(85);

    const sb = computeVaultScoreboard({
      memories: [],
      prefetch: {
        windowDays: 30,
        totalRounds: 0,
        skippedRounds: 0,
        abstainRate: 0,
        injectedItems: 0,
        adoptedItems: 0,
        adoptionRate: 0,
        avgTokensPerInjectedRound: 0,
        correctedCount: 0,
        correctionRate: 0,
      },
      dreamHistory: [],
      dreamAuditRuns: [],
      circuit: healthyCircuit(),
      memoryMdLines: 0,
      memoryMdBytes: 0,
      maxIndexLines: 200,
      maxIndexBytes: 4608,
      history,
      goldenEval: { available: false },
      now: new Date('2026-06-15T12:00:00.000Z'),
    });
    expect(sb.trend).toHaveLength(7);
    expect(sb.trend[6]?.label).toBe('Now');
    expect(sb.deltaFromPrevious).toBe(15);
  });

  it('migrates legacy v5 DB additively with zero data loss', async () => {
    const dir = await makeTempDir('memloom-sb-migrate-');
    const dbPath = path.join(dir, 'index.sqlite');

    // Simulate pre-scoreboard v5 DB (no prefetch_events, no adopted_count/corrected_count/expanded_at/review_kind)
    const rawDb = openSqliteDatabase(dbPath);
    rawDb.exec(`
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO meta (key, value) VALUES ('schema_version', '5');
      CREATE TABLE memories (
        id TEXT PRIMARY KEY, title TEXT NOT NULL, content TEXT NOT NULL, summary TEXT,
        type TEXT NOT NULL, scope TEXT NOT NULL, tags_json TEXT NOT NULL,
        keywords_json TEXT, anchors_json TEXT, env TEXT, symptom TEXT,
        pinned INTEGER NOT NULL DEFAULT 0, expires_at TEXT, needs_review INTEGER NOT NULL DEFAULT 0,
        review_reason TEXT, status TEXT NOT NULL, confidence REAL NOT NULL,
        supersedes TEXT, superseded_by TEXT, source_json TEXT,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
        valid_from TEXT, valid_to TEXT, recorded_at TEXT, trust_level TEXT,
        last_accessed_at TEXT, access_count INTEGER NOT NULL DEFAULT 0, file_path TEXT NOT NULL
      );
      INSERT INTO memories VALUES (
        'keep-1', 'Preserved Memory', 'Important body', NULL, 'note', 'global', '[]',
        NULL, NULL, NULL, NULL, 0, NULL, 0, NULL, 'active', 1.0,
        NULL, NULL, NULL, '2026-05-01T00:00:00Z', '2026-05-01T00:00:00Z',
        '2026-05-01T00:00:00Z', NULL, '2026-05-01T00:00:00Z', 'verified', NULL, 0, 'memories/keep-1.md'
      );
      CREATE TABLE memory_metrics (
        memory_id TEXT PRIMARY KEY, hit_count INTEGER NOT NULL DEFAULT 0,
        last_hit_at TEXT, prefetch_count INTEGER NOT NULL DEFAULT 0, read_count INTEGER NOT NULL DEFAULT 0
      );
      INSERT INTO memory_metrics VALUES ('keep-1', 4, '2026-05-10T00:00:00Z', 3, 2);
      CREATE TABLE prefetch_sessions (
        session_id TEXT NOT NULL, memory_id TEXT NOT NULL, injected_at TEXT NOT NULL,
        PRIMARY KEY (session_id, memory_id)
      );
      CREATE TABLE entities (id TEXT PRIMARY KEY, name TEXT NOT NULL, kind TEXT NOT NULL, scope TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE memory_edges (source_id TEXT NOT NULL, target_id TEXT NOT NULL, relation TEXT NOT NULL, weight REAL NOT NULL DEFAULT 1.0, created_at TEXT NOT NULL, PRIMARY KEY (source_id, target_id, relation));
    `);
    if (rawDb.supportsFts5) {
      rawDb.exec(`CREATE VIRTUAL TABLE memories_fts_anchors USING fts5(id UNINDEXED, title, anchors, tags, env, scope, tokenize="unicode61 tokenchars '_-./:\\' remove_diacritics 2");`);
    }
    rawDb.close();

    const store = new SqliteIndexStore(dbPath);
    try {
      store.open();
      expect(store.getSchemaVersion()).toBe(SCHEMA_VERSION);
      expect(SCHEMA_VERSION).toBe('5');
      const rows = store.getScoreboardMemoryMetrics();
      expect(rows).toHaveLength(1);
      expect(rows[0]?.id).toBe('keep-1');
      expect(rows[0]?.hitCount).toBe(4);
      expect(rows[0]?.prefetchCount).toBe(3);
      expect(rows[0]?.adoptedCount).toBe(0);
      expect(rows[0]?.correctedCount).toBe(0);
    } finally {
      store.close();
    }
  });

  it('supports applyScoreboardAction (pin, archive, bound_single, flag_stale_90d) and rejects invalid IDs', async () => {
    const vaultPath = await makeTempDir('memloom-sb-actions-');
    const fixedNow = new Date('2026-06-15T12:00:00.000Z');
    const engine = new MemLoomEngine({ vaultPath, now: () => fixedNow });
    try {
      await engine.init();
      await engine.save({
        id: 'm-target',
        title: 'Target Memory',
        content: 'Some content for action testing.',
        type: 'decision',
        scope: 'global',
        tags: ['ops'],
        keywords: ['ops', 'target', 'memory', 'test'],
        status: 'active',
        verified: true,
        trustLevel: 'verified',
      });
      await engine.save({
        id: 'm-other',
        title: 'Untouched Memory',
        content: 'Must stay untouched on errors.',
        type: 'note',
        scope: 'global',
        tags: ['safe'],
        keywords: ['safe', 'untouched', 'note', 'keep'],
        status: 'active',
        verified: true,
        trustLevel: 'verified',
      });

      // Negative cases: invalid ID & invalid action
      await expect(
        engine.applyScoreboardAction({ actionKind: 'pin', memoryId: 'does-not-exist' })
      ).rejects.toThrow(/Memory not found/);
      await expect(
        engine.applyScoreboardAction({ actionKind: 'bad_action' as never })
      ).rejects.toThrow(/Invalid scoreboard action/);
      expect((await engine.get('m-other'))?.pinned).toBeFalsy();

      // pin & unpin
      const pinRes = await engine.applyScoreboardAction({ actionKind: 'pin', memoryId: 'm-target' });
      expect(pinRes.ok).toBe(true);
      expect((await engine.get('m-target'))?.pinned).toBe(true);

      // bound_single
      const boundRes = await engine.applyScoreboardAction({
        actionKind: 'bound_single',
        memoryId: 'm-target',
      });
      expect(boundRes.ok).toBe(true);
      const afterBound = await engine.get('m-target');
      expect(afterBound?.trustLevel).toBe('auto');
      expect(afterBound?.needsReview).toBe(true);

      // flag_stale_90d with explicit ID
      const staleRes = await engine.applyScoreboardAction({
        actionKind: 'flag_stale_90d',
        memoryIds: ['m-other'],
      });
      expect(staleRes.ok).toBe(true);
      const afterStale = await engine.get('m-other');
      expect(afterStale?.needsReview).toBe(true);
      expect(afterStale?.reviewKind).toBe('hygiene');

      // archive
      const archRes = await engine.applyScoreboardAction({
        actionKind: 'archive',
        memoryId: 'm-target',
      });
      expect(archRes.ok).toBe(true);
      expect((await engine.get('m-target'))?.status).toBe('archived');
    } finally {
      engine.close();
    }
  });

  it('parses run-eval JSON output and persists .memloom/eval-latest.json', async () => {
    const vaultPath = await makeTempDir('memloom-sb-eval-');
    const mockScript = path.join(vaultPath, 'mock-eval.mjs');
    await fs.writeFile(
      mockScript,
      `console.log(JSON.stringify({
        timestamp: '2026-06-15T00:00:00.000Z',
        summary: { totalCases: 4, mrr: 0.875, recallAt5: 1.0, scopeTrustAccuracy: 1.0 },
        byDimension: { anchor_exact: { recallAt1: 0.9 } },
        cases: [
          { dimension: 'anchor_exact', expectedIds: ['a'], searchTop5Ids: ['a', 'b'], hadForbiddenLeak: false },
          { dimension: 'bilingual_semantic', expectedIds: ['b'], searchTop5Ids: ['x', 'y', 'b', 'z'], hadForbiddenLeak: false },
          { dimension: 'bilingual_semantic', expectedIds: ['c'], searchTop5Ids: ['x', 'y', 'z', 'c'], hadForbiddenLeak: false },
          { dimension: 'scope_trust_isolation', expectedIds: ['d'], searchTop5Ids: ['d'], hadForbiddenLeak: false }
        ]
      }));\n`,
      'utf8'
    );

    const engine = new MemLoomEngine({
      vaultPath,
      now: () => new Date('2026-06-15T12:00:00.000Z'),
    });
    try {
      await engine.init();
      const summary = await engine.runGoldenEval(mockScript);
      expect(summary.available).toBe(true);
      expect(summary.totalCases).toBe(4);
      expect(summary.mrr).toBe(0.875);
      expect(summary.recallAt3).toBe(75);
      expect(summary.anchorHit).toBe(90);
      expect(summary.crossScopeZeroLeak).toBe(100);
      expect(summary.ranAt).toBe('2026-06-15T12:00:00.000Z');

      const persisted = await loadLatestGoldenEval(vaultPath);
      expect(persisted).toEqual(summary);

      await expect(engine.runGoldenEval(path.join(vaultPath, 'missing.mjs'))).rejects.toThrow(
        /not found/
      );
    } finally {
      engine.close();
    }
  });
});
