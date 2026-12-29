import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, describe, expect, it } from 'vitest';
import { resolveVaultPaths } from '../src/config.js';
import {
  DEFAULT_MAX_DREAM_AUDIT_RUNS,
  appendDreamHistory,
  listDreamAuditRunIds,
  loadDreamAuditRun,
  loadDreamHistory,
  loadDreamState,
  resolveDreamAuditRunPath,
  saveDreamAuditRun,
  saveDreamState,
  updateDreamAuditChange,
} from '../src/dream/index.js';
import { createMemLoomMcpServer } from '../src/mcp/server.js';
import { MemLoomEngine } from '../src/service.js';
import type { DreamAuditRunDetail, DreamRunRecord } from '../src/types.js';

const tempDirs: string[] = [];

async function createTempVaultDir(prefix = 'memloom-audit-test-'): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function openMcpPair(vaultDir: string) {
  const engine = new MemLoomEngine({ vaultPath: vaultDir });
  await engine.init();
  const server = createMemLoomMcpServer(engine);
  const client = new Client(
    { name: 'memloom-audit-test-client', version: '0.8.0' },
    { capabilities: {} }
  );
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([
    server.connect(serverTransport),
    client.connect(clientTransport),
  ]);
  return {
    engine,
    server,
    client,
    close: async () => {
      await client.close();
      await server.close();
      engine.close();
    },
  };
}

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true }))
  );
});

describe('Dream Audit Ledger Storage & 30-Run Retention', () => {
  it('persists before/after snapshots and local rule changes (normalize_date, merge_duplicate, compile_wiki) on non-dryRun', async () => {
    const vaultDir = await createTempVaultDir();
    const engine = new MemLoomEngine({ vaultPath: vaultDir });
    await engine.init();

    try {
      await engine.save({
        title: 'Deploy Redis cluster',
        content: 'Yesterday we deployed Redis 7.2 with AOF enabled on prod.',
        type: 'decision',
        scope: 'project:infra',
        tags: ['redis', 'prod'],
      });
      await engine.save({
        title: 'Deploy Redis cluster',
        content: 'Yesterday we deployed Redis 7.2 with AOF enabled on prod. Monitoring alerts configured.',
        type: 'decision',
        scope: 'project:infra',
        tags: ['redis', 'alerts'],
      });
      await engine.save({
        title: 'Pending inbox item',
        content: 'Unreviewed candidate note.',
        type: 'note',
        scope: 'global',
        status: 'inbox',
      });

      // dryRun must NOT write dream-runs or dream-history
      const dryReport = await engine.dream({
        dryRun: true,
        force: true,
        autoApplyMerges: true,
        useLlm: false,
        now: '2026-12-24T10:00:00.000Z',
      });
      expect(dryReport.runId).toBeUndefined();
      expect(await listDreamAuditRunIds(vaultDir)).toEqual([]);
      expect(await loadDreamHistory(vaultDir)).toEqual([]);

      // Apply run persists both dream-runs/<runId>.json and extended dream-history.json
      const report = await engine.dream({
        force: true,
        autoApplyMerges: true,
        compileWiki: true,
        useLlm: false,
        now: '2026-12-24T10:05:00.000Z',
      });

      expect(report.skipped).toBe(false);
      expect(report.runId).toBeTruthy();
      expect(report.normalizedDates).toBeGreaterThanOrEqual(1);
      expect(report.mergesApplied).toBe(1);

      const history = await loadDreamHistory(vaultDir);
      expect(history).toHaveLength(1);
      expect(history[0].id).toBe(report.runId);
      expect(history[0].beforeActive).toBe(2);
      expect(history[0].afterActive).toBe(1);
      expect(history[0].hasAuditDetail).toBe(true);
      expect(history[0].durationMs).toBeTypeOf('number');
      expect(history[0].mergedCount).toBe(1);
      expect(history[0].titlesCleanedCount).toBeGreaterThanOrEqual(1);

      const detail = await loadDreamAuditRun(vaultDir, report.runId!);
      expect(detail).not.toBeNull();
      expect(detail!.runId).toBe(report.runId);
      expect(detail!.mode).toBe('rule');
      expect(detail!.before.active).toBe(2);
      expect(detail!.before.archived).toBe(0);
      expect(detail!.before.inbox).toBe(1);
      expect(detail!.after.active).toBe(1);
      expect(detail!.after.archived).toBe(1);
      expect(detail!.after.inbox).toBe(1);
      expect(detail!.after.wikiPages).toBe(1);
      expect(detail!.after.memoryMdLines).toBeGreaterThan(0);
      expect(detail!.after.memoryMdBytes).toBeGreaterThan(0);
      expect(detail!.counts.merged).toBe(1);
      expect(detail!.counts.cleaned).toBeGreaterThanOrEqual(1);
      expect(detail!.counts.wiki).toBe(1);

      const kinds = new Set(detail!.changes.map((c) => c.kind));
      expect(kinds.has('cleaned')).toBe(true);
      expect(kinds.has('merged')).toBe(true);
      expect(kinds.has('wiki')).toBe(true);

      const mergedChange = detail!.changes.find((c) => c.kind === 'merged');
      expect(mergedChange?.targetId).toBeTruthy();
      expect(mergedChange?.sourceId).toBeTruthy();
      expect(mergedChange?.id).toMatch(/^chg-\d+$/);
    } finally {
      engine.close();
    }
  });

  it('automatically prunes <vault>/.memloom/dream-runs/ to retain only the newest 30 runs', async () => {
    const vaultDir = await createTempVaultDir();
    expect(DEFAULT_MAX_DREAM_AUDIT_RUNS).toBe(30);

    const baseMs = Date.parse('2026-12-01T00:00:00.000Z');
    for (let i = 1; i <= 35; i++) {
      const ranAt = new Date(baseMs + i * 60_000).toISOString();
      const runId = `dream-run-${String(i).padStart(2, '0')}`;
      const detail: DreamAuditRunDetail = {
        runId,
        ranAt,
        mode: 'rule',
        model: 'local-rules',
        trigger: 'manual',
        summary: `Run #${i}`,
        estimatedInputTokens: 0,
        estimatedOutputTokens: 0,
        estimatedTotalTokens: 0,
        toolCalls: 0,
        before: {
          active: i,
          archived: 0,
          superseded: 0,
          inbox: 0,
          wikiPages: 1,
          memoryMdLines: 10,
          memoryMdBytes: 300,
        },
        after: {
          active: i,
          archived: 0,
          superseded: 0,
          inbox: 0,
          wikiPages: 1,
          memoryMdLines: 10,
          memoryMdBytes: 300,
        },
        counts: { added: 0, merged: 0, superseded: 0, archived: 0, cleaned: 0, wiki: 1 },
        changes: [],
      };
      await saveDreamAuditRun(vaultDir, detail);
    }

    const remainingIds = await listDreamAuditRunIds(vaultDir);
    expect(remainingIds).toHaveLength(30);
    // Oldest 5 runs (01..05) must be pruned; newest 30 (06..35) retained
    for (let i = 1; i <= 5; i++) {
      expect(remainingIds).not.toContain(`dream-run-${String(i).padStart(2, '0')}`);
    }
    for (let i = 6; i <= 35; i++) {
      expect(remainingIds).toContain(`dream-run-${String(i).padStart(2, '0')}`);
    }
  });
});

describe('MCP Audit Tools: app_get_dream_run_detail, app_undo_dream_change & app_triage_inbox', () => {
  it('supports legacy dream-history fallback without error and strictly blocks path traversal', async () => {
    const vaultDir = await createTempVaultDir();
    const ctx = await openMcpPair(vaultDir);

    try {
      // Seed a legacy dream-history.json record with NO dream-runs/<id>.json file
      const legacyRecord: DreamRunRecord = {
        id: 'dream-legacy-2026-12-01',
        ranAt: '2026-12-01T08:00:00.000Z',
        mode: 'helium',
        model: 'gemini-helium-medium',
        trigger: 'auto',
        scannedMemories: 25,
        mergedCount: 3,
        supersededCount: 2,
        archivedCount: 1,
        titlesCleanedCount: 4,
        memoryMdLines: 88,
        memoryMdBytes: 2400,
        wikiPagesCount: 5,
        estimatedInputTokens: 4000,
        estimatedOutputTokens: 900,
        estimatedTotalTokens: 4900,
        toolCalls: 14,
        summary: 'Legacy Helium consolidation before audit ledger existed.',
      };
      await appendDreamHistory(vaultDir, legacyRecord);

      const fallbackRes = (await ctx.client.callTool({
        name: 'app_get_dream_run_detail',
        arguments: { runId: legacyRecord.id },
      })) as any;

      expect(fallbackRes.isError).not.toBe(true);
      expect(fallbackRes.structuredContent.fallback).toBe(true);
      const detail = fallbackRes.structuredContent.detail as DreamAuditRunDetail;
      expect(detail.runId).toBe(legacyRecord.id);
      expect(detail.mode).toBe('helium');
      expect(detail.before.active).toBe(25);
      expect(detail.after.active).toBe(19);
      expect(detail.counts).toEqual({
        added: 0,
        merged: 3,
        superseded: 2,
        archived: 1,
        cleaned: 4,
        wiki: 5,
      });
      expect(detail.changes).toEqual([]);

      // Corrupted dream-runs/<id>.json also falls back cleanly without throwing
      const paths = resolveVaultPaths(vaultDir);
      await fs.mkdir(paths.dreamRunsDir, { recursive: true });
      await fs.writeFile(
        resolveDreamAuditRunPath(vaultDir, legacyRecord.id),
        '{corrupted-json',
        'utf8'
      );
      const corruptFallback = (await ctx.client.callTool({
        name: 'app_get_dream_run_detail',
        arguments: { runId: legacyRecord.id },
      })) as any;
      expect(corruptFallback.isError).not.toBe(true);
      expect(corruptFallback.structuredContent.fallback).toBe(true);

      // Path traversal attacks must be rejected cleanly
      for (const badId of ['../dream-state', '../../etc/passwd', 'a/b', 'a\\b']) {
        const badGet = (await ctx.client.callTool({
          name: 'app_get_dream_run_detail',
          arguments: { runId: badId },
        })) as any;
        expect(badGet.isError).toBe(true);

        const badUndo = (await ctx.client.callTool({
          name: 'app_undo_dream_change',
          arguments: { runId: badId, changeId: 'chg-1' },
        })) as any;
        expect(badUndo.isError).toBe(true);
      }
    } finally {
      await ctx.close();
    }
  });

  it('accepts externalReport.changes via memory_dream and supports app_undo_dream_change for archived and cleaned items (restore + reapply)', async () => {
    const vaultDir = await createTempVaultDir();
    const ctx = await openMcpPair(vaultDir);

    try {
      const mArchived = await ctx.engine.save({
        title: 'Obsolete staging token note',
        content: 'Unique token AUDIT_RESTORE_MARKER_991 for staging gateway.',
        type: 'note',
        scope: 'project:ops',
      });
      await ctx.engine.update(mArchived.entry.id, { status: 'archived' });

      const mCleaned = await ctx.engine.save({
        title: 'Clean Production Retry Policy',
        summary: 'Use exponential backoff up to 5 attempts.',
        content: 'Retry transient 503 errors with jittered exponential backoff.',
        type: 'decision',
        scope: 'project:ops',
      });

      // Helium calls memory_dream with structured externalReport.changes
      const dreamCall = (await ctx.client.callTool({
        name: 'memory_dream',
        arguments: {
          force: true,
          compileWiki: true,
          externalReport: {
            mode: 'helium',
            model: 'gemini-helium-medium',
            trigger: 'manual',
            addedCount: 0,
            mergedCount: 0,
            supersededCount: 0,
            archivedCount: 1,
            titlesCleanedCount: 1,
            estimatedInputTokens: 2100,
            estimatedOutputTokens: 480,
            estimatedTotalTokens: 2580,
            toolCalls: 6,
            summary: 'Archived stale staging note and cleaned retry policy title.',
            changes: [
              {
                id: 'chg-arch',
                kind: 'archived',
                scope: 'project:ops',
                targetId: mArchived.entry.id,
                beforeTitle: 'Obsolete staging token note',
                reason: 'No longer relevant to production',
              },
              {
                id: 'chg-clean',
                kind: 'cleaned',
                scope: 'project:ops',
                targetId: mCleaned.entry.id,
                beforeTitle: 'Raw | file:///tmp/retry.log dirty title',
                afterTitle: 'Clean Production Retry Policy',
                beforeSummary: 'Old raw summary with dump',
                afterSummary: 'Use exponential backoff up to 5 attempts.',
                reason: 'Removed file path and pipe noise',
              },
            ],
          },
        },
      })) as any;

      expect(dreamCall.isError).not.toBe(true);
      const report = JSON.parse(dreamCall.content[0].text);
      const runId = report.runId as string;
      expect(runId).toBeTruthy();

      // 1. Fetch audit detail via app_get_dream_run_detail
      const detailRes = (await ctx.client.callTool({
        name: 'app_get_dream_run_detail',
        arguments: { runId },
      })) as any;
      expect(detailRes.isError).not.toBe(true);
      expect(detailRes.structuredContent.fallback).toBeUndefined();
      expect(detailRes.structuredContent.detail.changes.length).toBeGreaterThanOrEqual(2);

      // 2. Undo archived change -> restores memory to active and makes it searchable again
      const beforeSearch = await ctx.engine.search({ query: 'AUDIT_RESTORE_MARKER_991' });
      expect(beforeSearch).toHaveLength(0);

      const undoArch = (await ctx.client.callTool({
        name: 'app_undo_dream_change',
        arguments: { runId, changeId: 'chg-arch' },
      })) as any;
      expect(undoArch.isError).not.toBe(true);
      expect(undoArch.structuredContent.ok).toBe(true);
      expect(undoArch.structuredContent.restored).toBe(true);
      expect(undoArch.structuredContent.stats.active).toBe(2);
      expect(undoArch.structuredContent.stats.archived).toBe(0);

      const archChangeAfter = undoArch.structuredContent.detail.changes.find(
        (c: any) => c.id === 'chg-arch'
      );
      expect(archChangeAfter.restored).toBe(true);
      expect(archChangeAfter.restoredAt).toBeTruthy();

      const restoredMem = await ctx.engine.get(mArchived.entry.id);
      expect(restoredMem?.status).toBe('active');
      const afterSearch = await ctx.engine.search({ query: 'AUDIT_RESTORE_MARKER_991' });
      expect(afterSearch.some((r) => r.entry.id === mArchived.entry.id)).toBe(true);

      // Toggle / reapply archived change back to archived
      const reapplyArch = (await ctx.client.callTool({
        name: 'app_undo_dream_change',
        arguments: { runId, changeId: 'chg-arch', action: 'reapply' },
      })) as any;
      expect(reapplyArch.isError).not.toBe(true);
      expect(reapplyArch.structuredContent.restored).toBe(false);
      expect(reapplyArch.structuredContent.stats.archived).toBe(1);
      expect((await ctx.engine.get(mArchived.entry.id))?.status).toBe('archived');

      // 3. Undo cleaned change -> rolls back title and summary, refreshes index
      const undoClean = (await ctx.client.callTool({
        name: 'app_undo_dream_change',
        arguments: { runId, changeId: 'chg-clean' },
      })) as any;
      expect(undoClean.isError).not.toBe(true);
      expect(undoClean.structuredContent.restored).toBe(true);

      const rolledBack = await ctx.engine.get(mCleaned.entry.id);
      expect(rolledBack?.title).toBe('Raw | file:///tmp/retry.log dirty title');
      expect(rolledBack?.summary).toBe('Old raw summary with dump');

      // Reapply cleaned title/summary
      const reapplyClean = (await ctx.client.callTool({
        name: 'app_undo_dream_change',
        arguments: { runId, changeId: 'chg-clean', action: 'reapply' },
      })) as any;
      expect(reapplyClean.isError).not.toBe(true);
      expect(reapplyClean.structuredContent.restored).toBe(false);
      const reapplied = await ctx.engine.get(mCleaned.entry.id);
      expect(reapplied?.title).toBe('Clean Production Retry Policy');
      expect(reapplied?.summary).toBe('Use exponential backoff up to 5 attempts.');
    } finally {
      await ctx.close();
    }
  });

  it('records mode="triage" audit entries on app_triage_inbox without resetting dream-state.json timers/counters and supports undoing archived inbox items', async () => {
    const vaultDir = await createTempVaultDir();
    const ctx = await openMcpPair(vaultDir);

    try {
      // Seed AutoDream state to verify app_triage_inbox NEVER resets it
      const initialDreamAt = '2026-12-20T06:00:00.000Z';
      await saveDreamState(vaultDir, {
        lastDreamAt: initialDreamAt,
        sessionsSinceLastDream: 42,
        questionsSinceLastDream: 42,
        memoryChangesSinceLastDream: 11,
        totalRuns: 7,
      });

      const inboxKeep = await ctx.engine.save({
        title: 'Keep Postgres Pool Rule',
        content: 'Set max pool connections to 20 per worker pod.',
        type: 'decision',
        scope: 'project:db',
        status: 'inbox',
      });
      const inboxArchive = await ctx.engine.save({
        title: 'Discard transient debug log',
        content: 'Temporary debug trace TRIAGE_ARCHIVE_UNDO_777.',
        type: 'note',
        scope: 'project:db',
        status: 'inbox',
      });

      // Reset dream-state after seeding so baseline counters are exact
      await saveDreamState(vaultDir, {
        lastDreamAt: initialDreamAt,
        sessionsSinceLastDream: 42,
        questionsSinceLastDream: 42,
        memoryChangesSinceLastDream: 11,
        totalRuns: 7,
      });

      // 1. Approve inbox item -> writes mode='triage' audit with kind='added'
      const approveRes = (await ctx.client.callTool({
        name: 'app_triage_inbox',
        arguments: { ids: [inboxKeep.entry.id], action: 'approve' },
      })) as any;
      expect(approveRes.isError).not.toBe(true);
      expect(approveRes.structuredContent.processed).toBe(1);
      const approveRunId = approveRes.structuredContent.auditRunId as string;
      expect(approveRunId).toMatch(/^triage-/);

      const approveDetailRes = (await ctx.client.callTool({
        name: 'app_get_dream_run_detail',
        arguments: { runId: approveRunId },
      })) as any;
      const approveDetail = approveDetailRes.structuredContent
        .detail as DreamAuditRunDetail;
      expect(approveDetail.mode).toBe('triage');
      expect(approveDetail.counts.added).toBe(1);
      expect(approveDetail.counts.archived).toBe(0);
      expect(approveDetail.before.active).toBe(0);
      expect(approveDetail.after.active).toBe(1);
      expect(approveDetail.before.inbox).toBe(2);
      expect(approveDetail.after.inbox).toBe(1);
      expect(approveDetail.changes).toHaveLength(1);
      expect(approveDetail.changes[0]).toMatchObject({
        kind: 'added',
        targetId: inboxKeep.entry.id,
        afterTitle: 'Keep Postgres Pool Rule',
      });

      // 2. Archive inbox item -> writes mode='triage' audit with kind='archived'
      const archiveRes = (await ctx.client.callTool({
        name: 'app_triage_inbox',
        arguments: { ids: [inboxArchive.entry.id], action: 'archive' },
      })) as any;
      expect(archiveRes.isError).not.toBe(true);
      expect(archiveRes.structuredContent.processed).toBe(1);
      const archiveRunId = archiveRes.structuredContent.auditRunId as string;

      const archiveDetailRes = (await ctx.client.callTool({
        name: 'app_get_dream_run_detail',
        arguments: { runId: archiveRunId },
      })) as any;
      const archiveDetail = archiveDetailRes.structuredContent
        .detail as DreamAuditRunDetail;
      expect(archiveDetail.mode).toBe('triage');
      expect(archiveDetail.counts.archived).toBe(1);
      expect(archiveDetail.before.inbox).toBe(1);
      expect(archiveDetail.after.inbox).toBe(0);
      expect(archiveDetail.after.archived).toBe(1);
      expect(archiveDetail.changes[0]).toMatchObject({
        kind: 'archived',
        targetId: inboxArchive.entry.id,
        beforeTitle: 'Discard transient debug log',
      });

      // Verify dream-history.json contains both triage entries with hasAuditDetail: true
      const history = await loadDreamHistory(vaultDir);
      expect(history.length).toBe(2);
      expect(history[0].mode).toBe('triage');
      expect(history[0].hasAuditDetail).toBe(true);
      expect(history[1].mode).toBe('triage');
      expect(history[1].addedCount).toBe(1);

      // Verify dream-state.json AutoDream timer & counters were NOT reset
      const dreamState = await loadDreamState(vaultDir);
      expect(dreamState.lastDreamAt).toBe(initialDreamAt);
      expect(dreamState.sessionsSinceLastDream).toBe(42);
      expect(dreamState.questionsSinceLastDream).toBe(42);
      expect(dreamState.memoryChangesSinceLastDream).toBeGreaterThanOrEqual(11);
      expect(dreamState.totalRuns).toBe(7);

      // 3. Undo the archived triage item via app_undo_dream_change -> restores to active!
      const undoTriageArchive = (await ctx.client.callTool({
        name: 'app_undo_dream_change',
        arguments: {
          runId: archiveRunId,
          changeId: archiveDetail.changes[0].id,
        },
      })) as any;
      expect(undoTriageArchive.isError).not.toBe(true);
      expect(undoTriageArchive.structuredContent.restored).toBe(true);
      expect((await ctx.engine.get(inboxArchive.entry.id))?.status).toBe('active');

      // 4. Failed triage (processed === 0) must NOT create a new audit history record
      const missingRes = (await ctx.client.callTool({
        name: 'app_triage_inbox',
        arguments: { ids: ['nonexistent-inbox-id'], action: 'archive' },
      })) as any;
      expect(missingRes.isError).not.toBe(true);
      expect(missingRes.structuredContent.processed).toBe(0);
      expect(missingRes.structuredContent.auditRunId).toBeUndefined();
      expect((await loadDreamHistory(vaultDir)).length).toBe(2);
    } finally {
      await ctx.close();
    }
  });
});

describe('Antigravity Plugin Dreamer Audit Prompt Contract', () => {
  it('instructs Helium manual/auto runs to emit structured externalReport.changes', async () => {
    const repoRoot = process.cwd();
    const [agentMd, skillMd, gateMjs] = await Promise.all([
      fs.readFile(
        path.join(repoRoot, 'plugins/antigravity/agents/memloom-dreamer.md'),
        'utf8'
      ),
      fs.readFile(
        path.join(repoRoot, 'plugins/antigravity/skills/memloom-dream/SKILL.md'),
        'utf8'
      ),
      fs.readFile(
        path.join(repoRoot, 'plugins/antigravity/hooks/dream-gate.mjs'),
        'utf8'
      ),
    ]);

    for (const content of [agentMd, skillMd, gateMjs]) {
      expect(content).toContain('changes');
      expect(content).toContain('beforeTitle');
      expect(content).toContain('afterTitle');
      expect(content).toContain('reason');
      expect(content).toContain('addedCount');
      expect(content).toContain('dream-runs');
    }
  });

  it('preserves governance fields (anchors, keywords, pinned, scope, needsReview) across Dream undo and ignores blank afterTitle patches', async () => {
    const vaultDir = await createTempVaultDir();
    const ctx = await openMcpPair(vaultDir);

    try {
      const saved = await ctx.engine.save({
        title: 'Critical PgBouncer Rule',
        content: 'Keep max_client_conn aligned with pool limits.',
        type: 'rule',
        scope: 'project:billing',
        keywords: ['pgbouncer', '连接池'],
        anchors: ['max_client_conn = 500', 'FATAL: too many clients'],
        pinned: true,
        needsReview: true,
        reviewReason: 'Verify prod limit',
        status: 'active',
      });

      await ctx.engine.update(saved.entry.id, { status: 'archived' });

      const dreamRes = await ctx.engine.dream({
        force: true,
        ruleOnly: true,
        externalReport: {
          mode: 'helium',
          model: 'gemini-helium-medium',
          trigger: 'manual',
          archivedCount: 1,
          summary: 'Archived test rule',
          changes: [
            {
              kind: 'archived',
              scope: 'project:billing',
              targetId: saved.entry.id,
              beforeTitle: saved.entry.title,
              afterTitle: saved.entry.title,
              reason: 'Test archival for undo verification',
            },
          ],
        },
      });
      expect(dreamRes.runId).toBeTruthy();

      const detail = await loadDreamAuditRun(vaultDir, dreamRes.runId!);
      const archChange = detail!.changes.find((c) => c.kind === 'archived')!;

      // Blank afterTitle patch must NOT erase existing afterTitle
      const patched = await updateDreamAuditChange(vaultDir, dreamRes.runId!, archChange.id, {
        restored: false,
        afterTitle: '   ',
      });
      expect(
        patched?.changes.find((c) => c.id === archChange.id)?.afterTitle
      ).toBe('Critical PgBouncer Rule');

      // Undo restore preserves ALL governance fields losslessly
      const undoRes = (await ctx.client.callTool({
        name: 'app_undo_dream_change',
        arguments: {
          runId: dreamRes.runId,
          changeId: archChange.id,
          action: 'restore',
        },
      })) as any;
      expect(undoRes.isError).not.toBe(true);

      const restored = await ctx.engine.get(saved.entry.id);
      expect(restored?.status).toBe('active');
      expect(restored?.scope).toBe('project:billing');
      expect(restored?.pinned).toBe(true);
      expect(restored?.needsReview).toBe(true);
      expect(restored?.reviewReason).toBe('Verify prod limit');
      expect(restored?.anchors).toEqual([
        'max_client_conn = 500',
        'FATAL: too many clients',
      ]);
      expect(restored?.keywords).toEqual(
        expect.arrayContaining(['pgbouncer', '连接池'])
      );
    } finally {
      await ctx.close();
    }
  });

  it('loads >50 inbox items in app_bootstrap without truncating', async () => {
    const vaultDir = await createTempVaultDir();
    const ctx = await openMcpPair(vaultDir);
    try {
      // Seed 55 inbox items directly in parallel batches and reindex once (avoids O(n^2) save checks)
      await Promise.all(
        Array.from({ length: 55 }, (_, i) =>
          ctx.engine.vault.create({
            title: `Decision #${String(i + 1).padStart(2, '0')}: Use connection pooling for service-${i}`,
            content: `Always configure PgBouncer max_client_conn >= 200 and verify pool stats on service-${i}.`,
            type: 'decision',
            scope: 'project:billing',
            status: 'inbox',
            confidence: 0.9,
          })
        )
      );
      await ctx.engine.reindex();

      const bootRes = (await ctx.client.callTool({
        name: 'app_bootstrap',
        arguments: { probeOllama: false },
      })) as any;
      expect(bootRes.isError).not.toBe(true);
      const bootData = bootRes.structuredContent as {
        stats: { inbox: number };
        inboxItems: Array<{ id: string }>;
      };
      expect(bootData.stats.inbox).toBe(55);
      expect(bootData.inboxItems.length).toBe(55);
    } finally {
      await ctx.close();
    }
  });

  it('records wiki before-metrics and semanticQueue titles across consecutive Dream runs', async () => {
    const vaultDir = await createTempVaultDir();
    const ctx = await openMcpPair(vaultDir);
    try {
      // Seed an active memory with dead local link so Dream flags it & emits titles in semanticQueue
      await ctx.engine.save({
        title: 'Retired Skill Reference Rule',
        content: 'Legacy note pointing to [old](file:///tmp/memloom-nonexistent-audit-test-path.md).',
        type: 'rule',
        scope: 'global',
        status: 'active',
        verified: true,
      });

      // Run 1 creates wiki/global.md and flags dead-file-link
      const r1 = await ctx.engine.dream({ force: true, ruleOnly: true, compileWiki: true });
      expect(r1.runId).toBeTruthy();

      // Run 2 recompiles existing wiki/global.md -> should capture beforeTitle & beforeSummary,
      // and dry-run semanticQueue should include human-readable titles alongside dead-file-link
      const dry = await ctx.engine.dream({ force: true, dryRun: true, ruleOnly: true });
      const flagged = dry.semanticQueue?.find((sq) => sq.reason === 'dead-file-link');
      expect(flagged).toBeDefined();
      expect(flagged?.titles).toEqual(['Retired Skill Reference Rule']);

      const r2 = await ctx.engine.dream({ force: true, ruleOnly: true, compileWiki: true });
      const detail2 = await loadDreamAuditRun(vaultDir, r2.runId!);
      const globalWikiChange = detail2?.changes.find(
        (c) => c.kind === 'wiki' && c.targetId === 'global'
      );
      expect(globalWikiChange?.beforeTitle).toBe('wiki/global.md');
      expect(globalWikiChange?.beforeSummary).toMatch(/lines · .* KB/);
      expect(globalWikiChange?.afterTitle).toBe('wiki/global.md');
      expect(globalWikiChange?.afterSummary).toMatch(/lines · .* KB/);
    } finally {
      await ctx.close();
    }
  });
});
