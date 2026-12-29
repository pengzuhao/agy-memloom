import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { InboxTriageEvaluator } from '../src/distiller/triage-evaluator.js';
import { buildMemoryMd, DEFAULT_MAX_INDEX_BYTES } from '../src/dream/wiki-compiler.js';
import { HashLocalEmbeddingProvider } from '../src/index/embeddings.js';
import { prefetchMemories } from '../src/index/prefetch.js';
import { SqliteIndexStore } from '../src/index/sqlite-index.js';
import { renderOrganizeView } from '../src/mcp-app/views/dream.js';
import { renderMemoriesView } from '../src/mcp-app/views/memories.js';
import { renderScoreboardAuditConsoleHtml } from '../src/mcp-app/views/scoreboard.js';
import { renderTopbarHtml } from '../src/mcp-app/views/topbar.js';
import { buildMemoryTopicLookup, getVisibleMemories } from '../src/mcp-app/modules/selectors.js';
import { state } from '../src/mcp-app/modules/state.js';
import { MemLoomEngine } from '../src/service.js';
import type { MemoryEntry, VaultScoreboard } from '../src/types.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
  state.zeroTokenMode = false;
  state.filterGovernance = 'all';
  state.filterType = 'all';
  state.filterTopic = '';
  state.memories = [];
  state.allMemories = [];
  state.stats = null;
  state.health = null;
  state.lang = 'zh';
  state.view = 'memories';
});

describe('PM Round-1 regressions (P0/P1/D-*)', () => {
  it('D-03: keeps plugins/antigravity/mcp.json and mcp_config.json identical', async () => {
    const mcpJsonPath = path.join(REPO_ROOT, 'plugins/antigravity/mcp.json');
    const mcpConfigPath = path.join(REPO_ROOT, 'plugins/antigravity/mcp_config.json');
    const rawA = await fs.readFile(mcpJsonPath, 'utf8');
    const rawB = await fs.readFile(mcpConfigPath, 'utf8');
    expect(JSON.parse(rawA)).toEqual(JSON.parse(rawB));
    expect(rawA.trim()).toBe(rawB.trim());
  });

  it('D-01: removes dead inbox focus mode references from UI sources', async () => {
    const inboxSrc = await fs.readFile(
      path.join(REPO_ROOT, 'src/mcp-app/views/inbox.ts'),
      'utf8'
    );
    const clickSrc = await fs.readFile(
      path.join(REPO_ROOT, 'src/mcp-app/modules/events-click.ts'),
      'utf8'
    );
    const govSrc = await fs.readFile(
      path.join(REPO_ROOT, 'src/mcp-app/modules/actions-governance.ts'),
      'utf8'
    );
    expect(inboxSrc).not.toContain('renderInboxFocusHtml');
    expect(inboxSrc).not.toContain('data-inbox-mode');
    expect(clickSrc).not.toContain('inboxViewMode');
    expect(govSrc).not.toContain("id: 'inbox:focus'");
  });

  it('P0-01: counts needsReviewCount for active memories only and keeps sidebar strictly consistent with filtered list', () => {
    const store = new SqliteIndexStore(':memory:');
    store.open();
    const now = '2026-12-29T10:00:00.000Z';
    const base = {
      content: 'body',
      type: 'fact' as const,
      scope: 'global',
      tags: [] as string[],
      confidence: 0.9,
      createdAt: now,
      updatedAt: now,
      accessCount: 0,
      needsReview: true,
    };
    store.upsertRow({ entry: { ...base, id: 'inbox-rev-1', status: 'inbox', title: 'Inbox Rev 1', filePath: 'inbox/inbox-rev-1.md' }, vector: [], provider: 'local', model: 'hash-local-v1' });
    store.upsertRow({ entry: { ...base, id: 'inbox-rev-2', status: 'inbox', title: 'Inbox Rev 2', filePath: 'inbox/inbox-rev-2.md' }, vector: [], provider: 'local', model: 'hash-local-v1' });
    store.upsertRow({ entry: { ...base, id: 'active-ok-1', status: 'active', needsReview: false, title: 'Active OK', filePath: 'memories/active-ok-1.md' }, vector: [], provider: 'local', model: 'hash-local-v1' });

    const healthZero = store.getHealthStats(new Date(now));
    expect(healthZero.needsReviewCount).toBe(0);

    // UI sidebar must not show "仅待复核 2" when active needsReview === 0
    state.stats = {
      total: 3,
      active: 1,
      inbox: 2,
      superseded: 0,
      archived: 0,
      byType: { fact: 1 },
      byScope: { global: 1 },
    };
    state.health = healthZero;
    state.allMemories = [
      { id: 'active-ok-1', title: 'Active OK', type: 'fact', scope: 'global', status: 'active', tags: [], updatedAt: now, needsReview: false },
    ];
    state.memories = [...state.allMemories];
    state.filterGovernance = 'needsReview';

    const lookup = buildMemoryTopicLookup();
    expect(getVisibleMemories(lookup)).toHaveLength(0);
    const html = renderMemoriesView();
    expect(html).toContain('仅待复核');
    expect(html).toContain('<span class="ml-cat-count">0</span>');
    store.close();
  });

  it('P0-02 & P1-03: disables AI organize under zeroTokenMode and splits 待审/导入 topbar cleanly', () => {
    state.lang = 'zh';
    state.zeroTokenMode = true;
    state.stats = {
      total: 22,
      active: 10,
      inbox: 12,
      superseded: 0,
      archived: 0,
      byType: {},
      byScope: {},
    };
    state.dreamHistory = [];

    const topbar = renderTopbarHtml();
    expect(topbar).toContain('data-nav="inbox"');
    expect(topbar).toContain('待审');
    expect(topbar).toContain('data-nav="import"');
    expect(topbar).toContain('导入');
    // 0-Token badge must be separated into desktop + mobile sub-strip classes
    expect(topbar).toContain('ml-topbar-zero-desktop');
    expect(topbar).toContain('ml-topbar-zero-strip');

    const organizeHtml = renderOrganizeView();
    expect(organizeHtml).toMatch(/data-dream-helium="1"[^>]*disabled/);
    expect(organizeHtml).toContain('0-Token 规则层熔断已开启');
    expect(organizeHtml).not.toContain('Gemini 会自动处理待确认');
  });

  it('P1-04: localizes Scoreboard in zh, keeps 46 short memories healthy inside 4608B, and unifies memoryMdLines', async () => {
    const sb: VaultScoreboard = {
      computedAt: '2026-12-29T10:00:00.000Z',
      totalScore: 94,
      deltaFromPrevious: 0,
      dimensions: [
        { key: 'cleanliness', score: 30, maxScore: 30, hint: '0 hygiene, 0 pseudo-scope, 0 sparse kw' },
        { key: 'trust', score: 25, maxScore: 25, hint: '0 auto edits yet; circuit healthy' },
        { key: 'activity', score: 19, maxScore: 25, hint: 'MEMORY.md 98%, 0 conflict, 0 stale 90d' },
        { key: 'efficiency', score: 20, maxScore: 20, hint: '0-tok share 100%, 0 high-waste' },
      ],
      trend: [
        { ranAt: '2026-12-28T10:00:00.000Z', label: '12-28', score: 94 },
        { ranAt: '2026-12-29T10:00:00.000Z', label: 'Now', score: 94 },
      ],
      goldenEval: { available: false },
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
      deductions: [
        {
          id: 'activity-memory-md-cap',
          category: 'activity',
          title: 'MEMORY.md nearing capacity',
          symptom: 'MEMORY.md is at 98% of cap (46/200 lines, 4516/4608 bytes)',
          gain: 6,
          scope: 'global',
          actionKind: 'compress_memory_md',
        },
      ],
      wasteTop: [],
      aceTop: [],
      scopes: ['global'],
    };

    const html = renderScoreboardAuditConsoleHtml({
      scoreboard: sb,
      activeTab: 'deductions',
      scopeFilter: 'all',
      lang: 'zh',
    });
    expect(html).not.toContain('0 hygiene');
    expect(html).not.toContain('MEMORY.md nearing capacity');
    expect(html).not.toContain('0 auto edits yet');
    expect(html).not.toContain('>Now<');
    expect(html).toContain('MEMORY.md 容量接近上限');
    expect(html).toContain('卫生问题');
    expect(html).toContain('当前');

    // 46 short memories should fit inside 4608B without omission via adaptive compact mode
    const entries: MemoryEntry[] = Array.from({ length: 46 }, (_, i) => ({
      id: `mem-${String(i + 1).padStart(2, '0')}`,
      title: `Short engineering rule #${i + 1}`,
      content: `Keep service port and timeout setting consistent for node ${i + 1}.`,
      summary: `Keep service port and timeout consistent for node ${i + 1}.`,
      type: 'decision',
      scope: i < 16 ? 'global' : `project:svc-${i % 3}`,
      tags: ['ops'],
      status: 'active',
      confidence: 0.9,
      createdAt: '2026-12-29T08:00:00.000Z',
      updatedAt: '2026-12-29T09:00:00.000Z',
      trustLevel: 'verified',
      accessCount: 0,
      filePath: `memories/mem-${String(i + 1).padStart(2, '0')}.md`,
    }));

    const md = buildMemoryMd(entries, { generatedAt: '2026-12-29T10:00:00.000Z' });
    expect(md.byteLength).toBeLessThanOrEqual(DEFAULT_MAX_INDEX_BYTES);
    expect(md.omittedCount).toBe(0);
    expect(md.byteLength / DEFAULT_MAX_INDEX_BYTES).toBeLessThan(0.85);

    // Unified memoryMdLines between dream, indexer health, and scoreboard
    const vaultDir = await makeTempDir('pm-lines-');
    const engine = new MemLoomEngine({ vaultPath: vaultDir });
    await engine.init();
    await engine.save({
      title: 'Test unified line count',
      content: 'Use WAL mode for concurrent reads and writes.',
      type: 'decision',
      scope: 'global',
      trustLevel: 'verified',
    });
    const report = await engine.dream({ force: true, compileWiki: true });
    const stats = await engine.stats();
    const scoreboard = await engine.getScoreboard();
    expect(stats.health?.memoryMdLines).toBe(report.memoryMdLines);
    const actDim = scoreboard.dimensions.find((d) => d.key === 'activity');
    expect(actDim).toBeTruthy();
    engine.close();
  });

  it('P1-05: detects within-batch near-duplicates in inbox scoring and counts blocked auto entries in prefetch', async () => {
    const vaultDir = await makeTempDir('pm-batch-dup-');
    const evaluator = new InboxTriageEvaluator({ vaultPath: vaultDir });
    const res = await evaluator.evaluateBatch([
      {
        item: {
          id: 'cand-1',
          title: 'HTTP keepAliveTimeout tuned to 65000ms',
          content: 'Set server.keepAliveTimeout to 65000ms and headersTimeout to 66000ms behind AWS ALB to avoid ECONNRESET 502 errors.',
          type: 'postmortem',
          scope: 'project:api',
          createdAt: '2026-12-29T08:00:00.000Z',
        },
        similar: null,
      },
      {
        item: {
          id: 'cand-2',
          title: 'HTTP keepAliveTimeout tuned to 65000ms',
          content: 'Set server.keepAliveTimeout to 65000ms and headersTimeout to 66000ms behind AWS ALB to avoid ECONNRESET 502 errors.',
          type: 'postmortem',
          scope: 'project:api',
          createdAt: '2026-12-29T08:05:00.000Z',
        },
        similar: null,
      },
    ]);

    const first = res.evaluations.get('cand-1')!;
    const second = res.evaluations.get('cand-2')!;
    expect(first.recommendation).toBe('keep');
    expect(second.recommendation).toBe('discard');
    expect(second.reasonTags).toContain('near-duplicate');
    expect(second.reason).toContain('批内近重复');

    // Prefetch reports skippedUntrusted for relevant auto-trust entries
    const store = new SqliteIndexStore(':memory:');
    store.open();
    const provider = new HashLocalEmbeddingProvider({ dimensions: 256 });
    const entry: MemoryEntry = {
      id: 'auto-1',
      title: 'PgBouncer pool timeout configuration',
      content: 'Set default_pool_size=20 and server_idle_timeout=60 for pgbouncer production cluster.',
      type: 'fact',
      scope: 'global',
      tags: ['postgres'],
      status: 'active',
      trustLevel: 'auto',
      confidence: 0.9,
      createdAt: '2026-12-29T08:00:00.000Z',
      updatedAt: '2026-12-29T08:00:00.000Z',
      accessCount: 0,
      filePath: 'memories/auto-1.md',
    };
    const [vec] = await provider.embed([`${entry.title}\n${entry.content}`]);
    store.upsertRow({ entry, vector: vec!, provider: 'local', model: 'hash-local-v1' });

    const pf = await prefetchMemories(store, provider, {
      sessionId: 'sess-pm-1',
      query: 'pgbouncer default_pool_size server_idle_timeout configuration',
      scope: 'global',
    });
    expect(pf.injected).toHaveLength(0);
    expect(pf.skippedUntrusted).toBeGreaterThanOrEqual(1);
    store.close();
  });
});
