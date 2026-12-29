import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { checkInstalledPluginPaths } from '../src/cli/index.js';
import {
  AntigravityConnector,
  isSubagentOrSwarmSession,
} from '../src/connectors/antigravity.js';
import { LocalFilesConnector } from '../src/connectors/local-files.js';
import {
  MarkdownDirConnector,
  computeNormalizedBodyHash,
  extractStableLessonExternalId,
  matchesExcludeGlob,
  parseInlineLessonMetadata,
} from '../src/connectors/markdown-dir.js';
import {
  HeuristicDistiller,
  detectChatter,
  inferCandidateScope,
  inferProjectScope,
} from '../src/distiller/heuristic.js';
import { createDistillerFromConfig } from '../src/distiller/llm.js';
import {
  IngestPipeline,
  computeNormalizedDistillBodyHash,
} from '../src/distiller/pipeline.js';
import {
  InboxTriageEvaluator,
  evaluateInboxItemHeuristic,
} from '../src/distiller/triage-evaluator.js';
import type { RawDocument } from '../src/types.js';
import { Vault } from '../src/vault/vault.js';

const execFileAsync = promisify(execFile);
const CLI_ENTRY = path.resolve(process.cwd(), 'dist', 'cli', 'index.js');

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), `memloom-snr-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
});

/* ============================================================================
 * 1. Dual-Surface Read-Only markdown-dir Sync & Inline lessons/ Metadata
 * ============================================================================ */

describe('Dual-Surface Read-Only markdown-dir Sync', () => {
  it('matches exclude globs (INDEX.md, archive/**, personal/**, projects/**) and extracts stable lesson externalIds', () => {
    expect(matchesExcludeGlob('INDEX.md', 'INDEX.md')).toBe(true);
    expect(matchesExcludeGlob('entries/INDEX.md', 'INDEX.md')).toBe(true);
    expect(matchesExcludeGlob('archive/L001.md', 'archive/**')).toBe(true);
    expect(matchesExcludeGlob('archive/2025/old.md', 'archive/**')).toBe(true);
    expect(matchesExcludeGlob('personal/diary.md', 'personal/**')).toBe(true);
    expect(matchesExcludeGlob('projects/agy-pet/P001.md', 'projects/**')).toBe(true);
    expect(matchesExcludeGlob('entries/L076-http-499.md', 'archive/**')).toBe(false);
    expect(matchesExcludeGlob('entries/L076-http-499.md', 'INDEX.md')).toBe(false);

    expect(
      extractStableLessonExternalId(
        'L076: Nginx HTTP 499 客户端取消',
        '/lessons/entries/L076-http-499.md',
        'entries/L076-http-499.md'
      )
    ).toBe('lessons:L076');
    expect(
      extractStableLessonExternalId(
        'Desktop Bridge Socket',
        '/lessons/projects/agy-pet/P003-bridge.md',
        'projects/agy-pet/P003-bridge.md'
      )
    ).toBe('lessons:P003');
    expect(
      extractStableLessonExternalId(
        'General Runbook',
        '/notes/runbook.md',
        'runbook.md'
      )
    ).toBe('markdown:runbook.md');
  });

  it('parses ~/Desktop/lessons/ inline metadata (date, env, backtick tags, ## 现象 symptom <= 150 chars)', () => {
    const body = [
      '# L076: ECI Pod 启动超时与 Missed image cache',
      '',
      '- **记录日期**：2026-03-18',
      '- **环境**：prod-ack-cn-hangzhou (ACK Serverless)',
      '- **标签**：`k8s` `eci` `imagecache` `aliyun`',
      '',
      '## 现象',
      'Pod 调度到虚拟节点后卡在 ContainerCreating 超过 120s，事件报错 `[eci.imagecache]Missed image cache.`。',
      '同时业务网关出现大量 HTTP 499 客户端取消日志，导致上游探针连续失败并触发回滚。',
      '',
      '## 根因',
      'ImageCache 快照未包含新 tag，需提前预热或配置 auto-match。',
    ].join('\n');

    const meta = parseInlineLessonMetadata(body, 'L076: ECI Pod 启动超时');
    expect(meta.createdAt).toBe('2026-03-18T00:00:00.000Z');
    expect(meta.env).toBe('prod-ack-cn-hangzhou (ACK Serverless)');
    expect(meta.tags).toEqual(['k8s', 'eci', 'imagecache', 'aliyun']);
    expect(meta.symptom).toBeDefined();
    expect(meta.symptom!.length).toBeLessThanOrEqual(150);
    expect(meta.symptom).toContain('ContainerCreating');
    expect(meta.symptom).toContain('[eci.imagecache]Missed image cache.');

    // Long symptom must be truncated to <= 150 chars
    const longBody = `# L099\n\n## 现象\n${'报错详情非常长'.repeat(40)}\n\n## 根因\nTest`;
    const longMeta = parseInlineLessonMetadata(longBody);
    expect(longMeta.symptom!.length).toBeLessThanOrEqual(150);
  });

  it('syncs lessons read-only, tracks renames in-place without duplication, refreshes anchors/keywords on update, and prunes missing files', async () => {
    const vaultDir = await makeTempDir('lessons-vault');
    const lessonsDir = await makeTempDir('lessons-src');
    const vault = new Vault(vaultDir);
    await vault.init();

    await fs.mkdir(path.join(lessonsDir, 'entries'), { recursive: true });
    await fs.mkdir(path.join(lessonsDir, 'archive'), { recursive: true });
    await fs.mkdir(path.join(lessonsDir, 'personal'), { recursive: true });
    await fs.mkdir(path.join(lessonsDir, 'projects', 'pet'), { recursive: true });

    const l076Path = path.join(lessonsDir, 'entries', 'L076-http499.md');
    const l076Content = [
      '# L076: HTTP 499 客户端取消排查',
      '',
      '**记录日期**：2026-04-02',
      '**环境**：prod-ingress-cn',
      '**标签**：`nginx` `http499` `gateway`',
      '',
      '## 现象',
      'Nginx access log 持续出现 HTTP 499，客户端在 5s 超时主动断开连接。',
      '',
      '## 根因',
      '上游 SQL 慢查询阻塞超过客户端 timeout。',
    ].join('\n');

    const untaggedOldPath = path.join(lessonsDir, 'entries', 'pg-dump-tip.md');
    const untaggedContent = [
      '# PostgreSQL 导出权限踩坑',
      '',
      '- **日期**：2026-04-05',
      '- **环境**：rds-pg16',
      '- **标签**：`postgresql` `pg_dump`',
      '',
      '## 现象',
      '跨账号还原时报错 must be owner of table，缺少 --no-owner 参数。',
    ].join('\n');

    await fs.writeFile(path.join(lessonsDir, 'INDEX.md'), '# Index\n', 'utf8');
    await fs.writeFile(path.join(lessonsDir, 'archive', 'L001.md'), '# L001 Archived\nOld.', 'utf8');
    await fs.writeFile(path.join(lessonsDir, 'personal', 'note.md'), '# Personal\nPrivate.', 'utf8');
    await fs.writeFile(path.join(lessonsDir, 'projects', 'pet', 'P003.md'), '# P003 Pet\nProject.', 'utf8');
    await fs.writeFile(l076Path, l076Content, 'utf8');
    await fs.writeFile(untaggedOldPath, untaggedContent, 'utf8');

    const beforeStat = await fs.stat(l076Path);
    const createSpy = vi.spyOn(vault, 'create');
    const updateSpy = vi.spyOn(vault, 'update');

    const pipeline = new IngestPipeline({ vault });
    const exclude = ['INDEX.md', 'archive/**', 'personal/**', 'projects/**'];

    // 1. Initial read-only sync
    const run1 = await pipeline.ingest('markdown-dir', {
      paths: [lessonsDir],
      exclude,
      sourceType: 'postmortem',
      pinned: true,
      verbatim: true,
      readOnly: true,
      pruneMissing: true,
    });

    expect(run1.fetched).toBe(2);
    expect(run1.created).toBe(2);
    expect(run1.updated).toBe(0);

    // Verify source .md file was NEVER mutated
    expect(await fs.readFile(l076Path, 'utf8')).toBe(l076Content);
    expect((await fs.stat(l076Path)).mtimeMs).toBe(beforeStat.mtimeMs);

    // Verify contract fields propagated to vault.create
    const l076CreateCall = createSpy.mock.calls.find(([input]) =>
      input.title.includes('L076')
    )?.[0] as Record<string, unknown> | undefined;
    expect(l076CreateCall).toBeDefined();
    expect(l076CreateCall?.type).toBe('postmortem');
    expect(l076CreateCall?.pinned).toBe(true);
    expect(l076CreateCall?.verbatim).toBe(true);
    expect(l076CreateCall?.env).toBe('prod-ingress-cn');
    expect(l076CreateCall?.symptom).toContain('HTTP 499');
    expect(l076CreateCall?.sourceRelPath).toBe('entries/L076-http499.md');
    expect(l076CreateCall?.checksum).toBe(computeNormalizedBodyHash(l076Content));
    expect(l076CreateCall?.validFrom).toBe('2026-04-02T00:00:00.000Z');

    const allAfterRun1 = await vault.list();
    expect(allAfterRun1).toHaveLength(2);
    const l076Entry = allAfterRun1.find((e) => e.source?.ref === 'lessons:L076');
    const untaggedEntry = allAfterRun1.find(
      (e) => e.source?.ref === 'markdown:entries/pg-dump-tip.md'
    );
    expect(l076Entry?.type).toBe('postmortem');
    expect(l076Entry?.pinned).toBe(true);
    expect(l076Entry?.tags).toEqual(
      expect.arrayContaining(['nginx', 'http499', 'gateway'])
    );
    expect(untaggedEntry).toBeDefined();

    // 2. Rename BOTH files (one by stable externalId, one by matching contentHash!)
    const l076MovedPath = path.join(lessonsDir, 'entries', 'L076-nginx-499-renamed.md');
    const untaggedRenamedPath = path.join(lessonsDir, 'entries', 'pg-dump-no-owner.md');
    await fs.rename(l076Path, l076MovedPath);
    await fs.rename(untaggedOldPath, untaggedRenamedPath);

    const run2 = await pipeline.ingest('markdown-dir', {
      paths: [lessonsDir],
      exclude,
      sourceType: 'postmortem',
      pinned: true,
      verbatim: true,
      readOnly: true,
      pruneMissing: true,
    });

    // Zero duplicates created; untagged file reconciled in-place via contentHash!
    expect(run2.created).toBe(0);
    const allAfterRun2 = await vault.list({ status: 'active' });
    expect(allAfterRun2).toHaveLength(2);
    const renamedUntagged = await vault.get(untaggedEntry!.id);
    expect(renamedUntagged?.source?.ref).toBe('markdown:entries/pg-dump-no-owner.md');

    // 3. Modify L076 content with a new hard anchor & re-sync -> anchors/keywords refreshed
    const updatedL076 = `${l076Content}\n\n## 验证\n修复后检查 \`SQLITE_BUSY\` 与 \`ECONNRESET\` 计数归零。`;
    await fs.writeFile(l076MovedPath, updatedL076, 'utf8');

    const run3 = await pipeline.ingest('markdown-dir', {
      paths: [lessonsDir],
      exclude,
      sourceType: 'postmortem',
      pinned: true,
      verbatim: true,
      readOnly: true,
      pruneMissing: true,
    });

    expect(run3.created).toBe(0);
    expect(run3.updated).toBe(1);
    const refreshedL076 = await vault.get(l076Entry!.id);
    expect(refreshedL076?.anchors).toEqual(
      expect.arrayContaining(['SQLITE_BUSY', 'ECONNRESET'])
    );
    const lastUpdatePayload = updateSpy.mock.calls.at(-1)?.[1] as Record<string, unknown>;
    expect(lastUpdatePayload?.checksum).toBe(computeNormalizedBodyHash(updatedL076));
    expect(lastUpdatePayload?.env).toBe('prod-ingress-cn');
    expect(lastUpdatePayload?.sourceRelPath).toBe('entries/L076-nginx-499-renamed.md');

    // 4. Delete the renamed untagged file -> pruneMissing archives orphan EVEN WHEN documents.length === 0!
    await fs.unlink(untaggedRenamedPath);

    const run4 = await pipeline.ingest('markdown-dir', {
      paths: [lessonsDir],
      exclude,
      sourceType: 'postmortem',
      pinned: true,
      verbatim: true,
      readOnly: true,
      pruneMissing: true,
    });

    expect(run4.fetched).toBe(0);
    expect(run4.updated).toBe(1);
    const prunedEntry = await vault.get(untaggedEntry!.id);
    expect(prunedEntry?.status).toBe('archived');

    // Cursor must no longer leak the deleted path
    const savedCursor = await pipeline.cursorStore.get('markdown-dir');
    const cursorFiles = (savedCursor?.metadata?.files ?? {}) as Record<string, unknown>;
    expect(cursorFiles[untaggedRenamedPath]).toBeUndefined();
    expect(cursorFiles[untaggedOldPath]).toBeUndefined();
    expect(cursorFiles[l076MovedPath]).toBeDefined();
  });

  it('migrates legacy abs-path source.ref entries seamlessly on re-sync without duplicating', async () => {
    const vaultDir = await makeTempDir('legacy-mig-vault');
    const srcDir = await makeTempDir('legacy-mig-src');
    const vault = new Vault(vaultDir);
    await vault.init();

    const filePath = path.join(srcDir, 'L042-redis-oom.md');
    await fs.writeFile(
      filePath,
      '# L042: Redis OOM\n\n## 现象\nRedis 触发 OOM command not allowed。\n',
      'utf8'
    );

    // Seed legacy entry whose source.ref was the absolute filePath
    const legacy = await vault.create({
      title: 'L042: Redis OOM (old)',
      content: 'Old body',
      type: 'source',
      source: {
        connector: 'markdown-dir',
        ref: filePath,
        ingestedAt: '2026-01-01T00:00:00.000Z',
      },
    });

    const pipeline = new IngestPipeline({ vault });
    const res = await pipeline.ingest('markdown-dir', {
      paths: [srcDir],
      sourceType: 'postmortem',
    });

    expect(res.created).toBe(0);
    expect(res.updated).toBe(1);
    const migrated = await vault.get(legacy.id);
    expect(migrated?.source?.ref).toBe('lessons:L042');
    expect(migrated?.type).toBe('postmortem');
  });
});

/* ============================================================================
 * 2. local-files Connector noChunk: true Support
 * ============================================================================ */

describe('LocalFilesConnector noChunk support', () => {
  it('skips 6000-char chunk splitting when noChunk: true and splits by default', async () => {
    const dir = await makeTempDir('local-no-chunk');
    const longMdPath = path.join(dir, 'L088-long-postmortem.md');
    const longSection = Array.from(
      { length: 12 },
      (_, i) => `## Section ${i + 1}\n\n${'Detailed troubleshooting evidence line. '.repeat(22)}`
    ).join('\n\n');
    const fullBody = `# L088: Long Incident Runbook\n\n${longSection}`;
    expect(fullBody.length).toBeGreaterThan(7500);
    await fs.writeFile(longMdPath, fullBody, 'utf8');

    const connector = new LocalFilesConnector();

    // Default behavior chunks long documents > 6000 chars
    const chunkedRes = await connector.fetch({ paths: [dir] });
    expect(chunkedRes.documents.length).toBeGreaterThan(1);
    expect(chunkedRes.documents[0]!.title).toContain('(Part 1/');

    // noChunk: true preserves the entire document intact as a single RawDocument
    const unchunkedRes = await connector.fetch({
      paths: [dir],
      noChunk: true,
    });
    expect(unchunkedRes.documents).toHaveLength(1);
    expect(unchunkedRes.documents[0]!.title).toBe('L088: Long Incident Runbook');
    expect(unchunkedRes.documents[0]!.externalId).toBe('lessons:L088');
    expect(unchunkedRes.documents[0]!.content).toBe(fullBody.trim());
  });
});

/* ============================================================================
 * 3. AntigravityConnector Subagent / Swarm Worker Session Filtering
 * ============================================================================ */

describe('AntigravityConnector subagent & swarm session filtering', () => {
  it('detects and skips subagent/swarm worker transcripts while keeping real human sessions', async () => {
    const brainDir = await makeTempDir('agy-subagent-filter');
    const makeTranscript = async (convId: string, lines: unknown[]) => {
      const logDir = path.join(brainDir, convId, '.system_generated', 'logs');
      await fs.mkdir(logDir, { recursive: true });
      const p = path.join(logDir, 'transcript.jsonl');
      await fs.writeFile(
        p,
        lines.map((l) => JSON.stringify(l)).join('\n') + '\n',
        'utf8'
      );
      return p;
    };

    // Subagent 1: <SYSTEM_MESSAGE> swarm worker start (no <USER_REQUEST>)
    await makeTranscript('swarm-sys-msg', [
      {
        type: 'USER_INPUT',
        content:
          'The following is a <SYSTEM_MESSAGE> not actually sent by the user.\n<SYSTEM_MESSAGE>\n[Message] content=You have just started. Your assignment (recorded on the board as #19 for @ingest-sync-dev): implement sync.\n</SYSTEM_MESSAGE>',
      },
      {
        type: 'PLANNER_RESPONSE',
        content: 'Decision: I will now inspect src/connectors/markdown-dir.ts.',
      },
    ]);

    // Subagent 2: "You are the ..."
    await makeTranscript('subagent-you-are-the', [
      {
        type: 'USER_INPUT',
        content: '<USER_REQUEST>You are the verifier checking vault dream output.</USER_REQUEST>',
      },
      { type: 'PLANNER_RESPONSE', content: 'Root cause: verified cleanly.' },
    ]);

    // Subagent 3: "You are this swarm's ..."
    await makeTranscript('subagent-swarm-monitor', [
      {
        type: 'USER_INPUT',
        content: "<USER_REQUEST>You are this swarm's monitor watching stalled workers.</USER_REQUEST>",
      },
      { type: 'PLANNER_RESPONSE', content: 'Monitoring board.' },
    ]);

    // Subagent 4: Chinese analyst prompt
    await makeTranscript('subagent-zh-analyst', [
      {
        type: 'USER_INPUT',
        content: '<USER_REQUEST>你是严格的工程复盘分析师，请对以下日志打分。</USER_REQUEST>',
      },
      { type: 'PLANNER_RESPONSE', content: 'Root cause: analysis complete.' },
    ]);

    // Legitimate human session (must NOT be skipped!)
    await makeTranscript('human-session-real', [
      {
        type: 'USER_INPUT',
        content:
          '<ADDITIONAL_METADATA>cwd=/workspace/agy-memloom</ADDITIONAL_METADATA><USER_REQUEST>帮我排查一下 ACK 上 ECI 镜像缓存未命中的原因</USER_REQUEST>',
      },
      {
        type: 'PLANNER_RESPONSE',
        content: '根因在于 ImageCache 未配置自动匹配，修复方案是启用 auto-match。',
      },
    ]);

    expect(
      isSubagentOrSwarmSession(
        JSON.stringify({ type: 'USER_INPUT', content: '<SYSTEM_MESSAGE>You have just started' })
      )
    ).toBe(true);

    const connector = new AntigravityConnector();
    const res1 = await connector.fetch({ paths: [brainDir] });

    expect(res1.documents).toHaveLength(1);
    expect(res1.documents[0]!.externalId).toBe('antigravity:human-session-real');

    // All 5 files (including skipped subagents) are watermarked so incremental re-sync returns 0
    const res2 = await connector.fetch({
      paths: [brainDir],
      cursor: res1.nextCursor,
    });
    expect(res2.documents).toHaveLength(0);
  });
});

/* ============================================================================
 * 4. Heuristic Noise Rules, 2000-char Code Block Limit, customNoisePatterns,
 *    & .git-root Scope Inference
 * ============================================================================ */

describe('Distiller noise filtering, code block limit, customNoisePatterns & .git-root scope', () => {
  it('preserves fenced code blocks up to 2000 chars (SQL/YAML/CLI) while stripping > 2000 char blocks', async () => {
    const distiller = new HeuristicDistiller();
    const sqlSnippet = [
      '```sql',
      ...Array.from(
        { length: 16 },
        (_, i) => `SELECT id, scope, checksum FROM memories WHERE status = 'active' AND idx = ${i};`
      ),
      '```',
    ].join('\n');
    expect(sqlSnippet.length).toBeGreaterThan(500);
    expect(sqlSnippet.length).toBeLessThan(2000);

    const doc: RawDocument = {
      externalId: 'antigravity:sess-sql-lesson',
      connector: 'antigravity',
      title: 'SQLite FTS5 Lesson',
      content: `### Assistant\n根因在于 SQLite FTS5 查询未过滤 archived 状态，修复方案是使用如下验证 SQL：\n${sqlSnippet}`,
    };

    const candidates = await distiller.distill(doc);
    expect(candidates).toHaveLength(1);
    expect(candidates[0]!.content).toContain('```sql');
    expect(candidates[0]!.content).toContain('SELECT id, scope, checksum FROM memories');
  });

  it('filters Chinese handoff CTAs, swarm role dispatches, and unpunctuated leading questions', () => {
    const noiseSamples = [
      '已经改好了，下面这段你可以直接复制发给前端同学确认。',
      '构建完成了，你可以直接体验新的检索界面。',
      '方案都整理好了，确认后我就直接开始执行。',
      '如果你决定采用方案 B，我们再切换驱动。',
      '先列了两个选项，等你决定再推进。',
      '有任何问题随时说。',
      'vault-dream-dev：改造 consolidator 保护 verbatim 正文不可变。',
      '@retrieval-sql-dev: 审查 FTS5 双表索引的 BM25 权重。',
      'mcp-ide-dev：按刚才商定的 schema 更新 tools 注册。',
      '有个问题想确认下这个配置默认要不要开',
      '请问 pgbouncer 连接池的 default_pool_size 一般设多少',
      '是否需要顺便把旧的测试快照一起更新',
    ];

    for (const sample of noiseSamples) {
      const res = detectChatter('', sample);
      expect(res.isChatter, `Expected chatter for: "${sample}"`).toBe(true);
    }

    // Real durable lessons/decisions must NOT be falsely filtered
    const signalSamples = [
      '根因在于 Node 22 官方二进制未编译 ENABLE_FTS5，修复方案是优先使用 better-sqlite3 并开启 WAL 模式。',
      '架构决定：统一采用 Dual-Surface 只读同步模式，严禁向 ~/Desktop/lessons/ 原始 Markdown 注入 frontmatter。',
      '以后默认所有生产排障复盘必须包含现象、根因、处理和验证四段。',
    ];
    for (const sample of signalSamples) {
      const res = detectChatter('', sample);
      expect(res.isChatter, `Unexpected chatter false-positive for: "${sample}"`).toBe(false);
    }
  });

  it('wires config.distiller.customNoisePatterns through createDistillerFromConfig, IngestPipeline, and evaluateInboxItemHeuristic / InboxTriageEvaluator', async () => {
    const customPatterns = ['INTERNAL_HEARTBEAT_OK', '/^\\[BOT-PING\\]/i'];

    // 1. createDistillerFromConfig
    const distiller = createDistillerFromConfig({
      provider: 'heuristic',
      customNoisePatterns: customPatterns,
    });
    const distilled = await distiller.distill({
      externalId: 'conv:custom-noise',
      connector: 'antigravity',
      title: 'Custom Noise Session',
      content: [
        '### Assistant',
        'Decision: INTERNAL_HEARTBEAT_OK we decided to keep polling every 10s.',
        '',
        'Decision: We decided to enable WAL journal mode for SQLite concurrency.',
      ].join('\n'),
    });
    expect(distilled).toHaveLength(1);
    expect(distilled[0]!.content).toContain('WAL journal mode');

    // 2. evaluateInboxItemHeuristic
    const triageDiscard = evaluateInboxItemHeuristic(
      {
        id: 'mem-bot-ping',
        title: '[BOT-PING] Routine sync',
        content: '[BOT-PING] Decision: we decided to check cluster health.',
        type: 'decision',
      },
      null,
      Date.now(),
      { customNoisePatterns: customPatterns }
    );
    expect(triageDiscard.recommendation).toBe('discard');
    expect(triageDiscard.reasonTags).toContain('transient-chatter');

    // 3. IngestPipeline & InboxTriageEvaluator hydrated from vault config.json
    const vaultDir = await makeTempDir('custom-noise-vault');
    const vault = new Vault(vaultDir);
    await vault.init({
      distiller: {
        provider: 'heuristic',
        customNoisePatterns: customPatterns,
      } as never,
    });

    const agyDir = await makeTempDir('custom-noise-agy');
    await fs.writeFile(
      path.join(agyDir, 'transcript.jsonl'),
      [
        JSON.stringify({
          role: 'assistant',
          content: 'Decision: INTERNAL_HEARTBEAT_OK we decided to ping every minute.',
        }),
        JSON.stringify({
          role: 'assistant',
          content: 'Root cause: missing WAL checkpoint caused index lock timeout; fixed by PRAGMA wal_checkpoint(RESTART).',
        }),
      ].join('\n') + '\n',
      'utf8'
    );

    const pipeline = new IngestPipeline({ vault });
    const ingestRes = await pipeline.ingest('antigravity', { paths: [agyDir] });
    expect(ingestRes.created).toBe(1);
    const saved = await vault.get(ingestRes.memoryIds[0]!);
    expect(saved?.content).toContain('wal_checkpoint(RESTART)');

    // InboxTriageEvaluator reads customNoisePatterns from vault config.json automatically
    const evaluator = new InboxTriageEvaluator({ vaultPath: vaultDir });
    const batchOut = await evaluator.evaluateBatch([
      {
        item: {
          id: 'inbox-custom-noise',
          title: 'Heartbeat Check',
          content: 'Decision: INTERNAL_HEARTBEAT_OK adopted status check.',
          type: 'decision',
        },
      },
    ]);
    expect(batchOut.evaluations.get('inbox-custom-noise')?.recommendation).toBe(
      'discard'
    );
  });

  it('walks up to .git root for path scope inference (killing project:app/scripts/daemon) and stops dumping repo-specific lessons/preferences into global', async () => {
    const repoRoot = path.join(await makeTempDir('git-scope'), 'agy-memloom');
    await fs.mkdir(path.join(repoRoot, '.git'), { recursive: true });
    await fs.mkdir(path.join(repoRoot, 'src', 'daemon'), { recursive: true });
    await fs.mkdir(path.join(repoRoot, 'src', 'app'), { recursive: true });
    await fs.mkdir(path.join(repoRoot, 'scripts'), { recursive: true });

    const daemonFile = path.join(repoRoot, 'src', 'daemon', 'server.ts');
    const appFile = path.join(repoRoot, 'src', 'app', 'index.ts');
    const scriptFile = path.join(repoRoot, 'scripts', 'install-ide.mjs');
    await fs.writeFile(daemonFile, '// daemon\n', 'utf8');
    await fs.writeFile(appFile, '// app\n', 'utf8');
    await fs.writeFile(scriptFile, '// script\n', 'utf8');

    // Real filesystem paths walk up to `.git` root -> project:agy-memloom (NEVER daemon/app/scripts)
    expect(inferProjectScope(`Root cause in ${daemonFile}`)).toBe('project:agy-memloom');
    expect(inferProjectScope(`Updated ${appFile}`)).toBe('project:agy-memloom');
    expect(inferProjectScope(`Run ${scriptFile}`)).toBe('project:agy-memloom');

    // Synthetic `/src/daemon/` or `/devops/monorepo/scripts/` never yields project:daemon / project:scripts / project:app
    expect(inferProjectScope('Bug in /src/daemon/server.ts')).toBeNull();
    expect(inferProjectScope('Bug in /src/app/router.ts')).toBeNull();
    expect(inferProjectScope('Updated /devops/monorepo/scripts/install.mjs')).toBe(
      'project:monorepo'
    );

    const repoDoc = {
      path: daemonFile,
      metadata: { cwd: path.join(repoRoot, 'scripts') },
    };

    // Repo-specific lesson referencing relative repo file path -> binds to project:agy-memloom (NOT global!)
    expect(
      inferCandidateScope(
        'lesson',
        'Root cause: src/distiller/pipeline.ts skipped updating anchors on re-sync.',
        repoDoc
      )
    ).toBe('project:agy-memloom');

    // Repo-specific lesson using deictic "在本仓库" -> binds to project:agy-memloom
    expect(
      inferCandidateScope(
        'lesson',
        '在本仓库中排查发现 cursor 未清理已删除路径。',
        repoDoc
      )
    ).toBe('project:agy-memloom');

    // Repo-specific preference naming the ambient repo -> binds to project:agy-memloom
    expect(
      inferCandidateScope(
        'preference',
        '以后默认修改 agy-memloom 的连接器后先跑 npm run typecheck。',
        repoDoc
      )
    ).toBe('project:agy-memloom');

    // Genuinely generic cross-project lesson/preference still stays global
    expect(
      inferCandidateScope(
        'lesson',
        'Root cause: Go pods OOMKilled under cgroup v2 when GOMEMLIMIT is unset.',
        repoDoc
      )
    ).toBe('global');
    expect(
      inferCandidateScope(
        'preference',
        '以后默认优先使用表格汇总多维度对比结果。',
        repoDoc
      )
    ).toBe('global');
  });
});

/* ============================================================================
 * 5. Body-Only SHA-256 Dedup in IngestPipeline (绿化带战神 Regression)
 * ============================================================================ */

describe('IngestPipeline body-only SHA-256 dedup across active/inbox/archived', () => {
  it('prevents verbatim re-ingestion after Dream title rewrites across active, inbox, and archived memories', async () => {
    const vaultDir = await makeTempDir('body-dedup-vault');
    const agyDir = await makeTempDir('body-dedup-agy');
    const vault = new Vault(vaultDir);
    await vault.init();

    const bodyActive =
      '根因在于绿化带战神规则被 Dream 改写标题后指纹失效，修复方案是对归一化正文做 SHA-256 去重。';
    const bodyInbox =
      '决策：统一采用只读外部目录同步方案，避免污染原始 Markdown 文件。';
    const bodyArchived =
      '教训：已归档的历史临时排查记录不应在全量同步时被重复吸入。';

    const makeTranscript = async (file: string, body: string) => {
      await fs.writeFile(
        file,
        `${JSON.stringify({ role: 'assistant', content: body })}\n`,
        'utf8'
      );
    };

    const t1 = path.join(agyDir, 't1.jsonl');
    const t2 = path.join(agyDir, 't2.jsonl');
    const t3 = path.join(agyDir, 't3.jsonl');
    await makeTranscript(t1, bodyActive);
    await makeTranscript(t2, bodyInbox);
    await makeTranscript(t3, bodyArchived);

    expect(computeNormalizedDistillBodyHash(bodyActive)).toBe(
      computeNormalizedDistillBodyHash(`  ${bodyActive}\n\n> **Review Hint**: overlap`)
    );

    const pipeline = new IngestPipeline({ vault });

    // First ingest creates all 3 in inbox
    const first = await pipeline.ingest('antigravity', { paths: [agyDir] });
    expect(first.created).toBe(3);

    // Simulate Dream rewriting titles AND moving items across active / inbox / archived
    const entries = await vault.list();
    const eActive = entries.find((e) => e.content.includes('绿化带战神'))!;
    const eInbox = entries.find((e) => e.content.includes('只读外部目录'))!;
    const eArchived = entries.find((e) => e.content.includes('已归档的历史'))!;

    await vault.update(eActive.id, {
      title: 'Dream Rewritten Clean Title: Body Hash Dedup',
      status: 'active',
    });
    await vault.update(eInbox.id, {
      title: 'Dream Rewritten Inbox Title',
      status: 'inbox',
    });
    await vault.update(eArchived.id, {
      title: 'Archived Rejected Title',
      status: 'archived',
    });

    // Full re-sync with NO similarityFinder: body-only SHA-256 must skip ALL 3!
    const second = await pipeline.ingest('antigravity', {
      paths: [agyDir],
      fullSync: true,
    });
    expect(second.created).toBe(0);
    expect(second.skipped).toBeGreaterThanOrEqual(3);
    expect(await vault.list()).toHaveLength(3);
  });
});

/* ============================================================================
 * 6. CLI ingest Flags & doctor Stale Plugin cliPath Verification
 * ============================================================================ */

describe('CLI ingest flags and doctor stale plugin cliPath detection', () => {
  it('supports --source-type, --pinned, --verbatim, --exclude, --prune-missing, and --no-chunk via built CLI', async () => {
    const vaultDir = await makeTempDir('cli-ingest-vault');
    const mdDir = await makeTempDir('cli-ingest-md');
    const longDir = await makeTempDir('cli-ingest-long');

    await fs.mkdir(path.join(mdDir, 'entries'), { recursive: true });
    await fs.mkdir(path.join(mdDir, 'archive'), { recursive: true });
    await fs.writeFile(path.join(mdDir, 'INDEX.md'), '# Index\n', 'utf8');
    await fs.writeFile(path.join(mdDir, 'archive', 'L001.md'), '# L001 Old\nOld.', 'utf8');
    await fs.writeFile(
      path.join(mdDir, 'entries', 'L077-cli-test.md'),
      '# L077: CLI Sync Test\n\n- **记录日期**：2026-04-10\n- **环境**：prod-cli\n- **标签**：`cli` `sync`\n\n## 现象\nCLI sync flag verification.\n',
      'utf8'
    );

    const longBody = `# L089: Very Long File\n\n${'Long unchunked payload paragraph.\n\n'.repeat(260)}`;
    expect(longBody.length).toBeGreaterThan(7000);
    await fs.writeFile(path.join(longDir, 'L089-long.md'), longBody, 'utf8');

    await execFileAsync(process.execPath, [CLI_ENTRY, 'init', '--dir', vaultDir, '--json']);

    const { stdout: mdStdout } = await execFileAsync(process.execPath, [
      CLI_ENTRY,
      'ingest',
      'markdown-dir',
      '--dir',
      vaultDir,
      '--path',
      mdDir,
      '--source-type',
      'postmortem',
      '--pinned',
      '--verbatim',
      '--exclude',
      'INDEX.md,archive/**',
      '--prune-missing',
      '--json',
    ]);
    const mdRes = JSON.parse(mdStdout) as { fetched: number; created: number; memoryIds: string[] };
    expect(mdRes.fetched).toBe(1);
    expect(mdRes.created).toBe(1);

    const vault = new Vault(vaultDir);
    const synced = await vault.get(mdRes.memoryIds[0]!);
    expect(synced?.type).toBe('postmortem');
    expect(synced?.pinned).toBe(true);
    expect(synced?.source?.ref).toBe('lessons:L077');

    // --no-chunk on local-files keeps > 6000-char file as 1 memory
    const { stdout: localStdout } = await execFileAsync(process.execPath, [
      CLI_ENTRY,
      'ingest',
      'local-files',
      '--dir',
      vaultDir,
      '--path',
      longDir,
      '--no-chunk',
      '--json',
    ]);
    const localRes = JSON.parse(localStdout) as { fetched: number; created: number };
    expect(localRes.fetched).toBe(1);
    expect(localRes.created).toBe(1);
  });

  it('detects stale plugin cliPath in .memloom-runtime.json and mcp_config.json loudly in doctor', async () => {
    const vaultDir = await makeTempDir('cli-doctor-vault');
    const pluginDir = await makeTempDir('cli-doctor-plugin');

    await execFileAsync(process.execPath, [CLI_ENTRY, 'init', '--dir', vaultDir, '--json']);

    // 1. Seed stale paths (simulating memloom -> agy-memloom rename!)
    const staleCliPath = path.join(pluginDir, 'nonexistent', 'memloom', 'dist', 'cli', 'index.js');
    await fs.writeFile(
      path.join(pluginDir, '.memloom-runtime.json'),
      JSON.stringify({
        nodePath: process.execPath,
        cliPath: staleCliPath,
        vaultPath: vaultDir,
      }),
      'utf8'
    );
    await fs.writeFile(
      path.join(pluginDir, 'mcp_config.json'),
      JSON.stringify({
        mcpServers: {
          memloom: {
            command: process.execPath,
            args: [staleCliPath, 'mcp'],
            env: { MEMLOOM_VAULT: vaultDir },
          },
        },
      }),
      'utf8'
    );

    // Direct helper check
    const staleChecks = await checkInstalledPluginPaths({
      pluginDirs: [pluginDir],
      vaultDir,
    });
    expect(staleChecks.length).toBe(2);
    expect(staleChecks.every((c) => !c.ok)).toBe(true);
    expect(staleChecks[0]!.detail).toContain('STALE PLUGIN PATH');
    expect(staleChecks[1]!.detail).toContain('STALE MCP PATH');

    // CLI doctor exits with non-zero code and ok: false JSON
    let failedExitCode = 0;
    let failedStdout = '';
    try {
      await execFileAsync(process.execPath, [
        CLI_ENTRY,
        'doctor',
        '--dir',
        vaultDir,
        '--plugin-dir',
        pluginDir,
        '--json',
      ]);
    } catch (err: unknown) {
      const e = err as { code?: number; stdout?: string };
      failedExitCode = e.code ?? 1;
      failedStdout = e.stdout ?? '';
    }
    expect(failedExitCode).toBe(1);
    const failedReport = JSON.parse(failedStdout) as {
      ok: boolean;
      checks: Array<{ name: string; ok: boolean; detail: string }>;
    };
    expect(failedReport.ok).toBe(false);
    expect(
      failedReport.checks.some((c) => !c.ok && c.detail.includes(staleCliPath))
    ).toBe(true);

    // 2. Fix paths to point at the real built CLI -> doctor passes cleanly!
    await fs.writeFile(
      path.join(pluginDir, '.memloom-runtime.json'),
      JSON.stringify({
        nodePath: process.execPath,
        cliPath: CLI_ENTRY,
        vaultPath: vaultDir,
      }),
      'utf8'
    );
    await fs.writeFile(
      path.join(pluginDir, 'mcp_config.json'),
      JSON.stringify({
        mcpServers: {
          memloom: {
            command: process.execPath,
            args: [CLI_ENTRY, 'mcp'],
            env: { MEMLOOM_VAULT: vaultDir },
          },
        },
      }),
      'utf8'
    );

    const { stdout: okStdout } = await execFileAsync(process.execPath, [
      CLI_ENTRY,
      'doctor',
      '--dir',
      vaultDir,
      '--plugin-dir',
      pluginDir,
      '--json',
    ]);
    const okReport = JSON.parse(okStdout) as {
      ok: boolean;
      checks: Array<{ name: string; ok: boolean; detail: string }>;
    };
    expect(okReport.ok).toBe(true);
    expect(okReport.checks.every((c) => c.ok)).toBe(true);
  });
});
