import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DECAY_EXEMPT_MEMORY_TYPES,
  DEFAULT_MAX_INDEX_BYTES,
  DEFAULT_MAX_OPS_INDEX_BYTES,
  DreamEngine,
  Vault,
  approveInboxMemory,
  assertValidMemoryId,
  buildMemoryMd,
  compileOpsIndex,
  compileWikiPages,
  computeNormalizedBodySha256,
  createMemory,
  detectMemoryHygieneIssues,
  generateMemoryId,
  getMemory,
  initVault,
  loadDreamState,
  mergeMemory,
  normalizeRelativeDates,
  parseMemoryMarkdown,
  runDream,
  runPostDreamHygieneChecks,
  serializeMemoryMarkdown,
  stripPrivateAndRedactSecrets,
  updateMemory,
  validateMemoryFrontmatter,
  validatePostmortemQuality,
  type MemoryEntry,
} from '../src/index.js';
import {
  detectConcreteProjectScopeInText,
  inferScopeFromPath,
  selectIncrementalBatch,
} from '../src/dream/consolidator/expiry.js';
import { synthesizeMergedMemoryContent } from '../src/dream/consolidator/synthesis.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix = 'memloom-snr-vd-'): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe('1. Core Schema, Quality Gate & Short ASCII IDs', () => {
  it('keeps postmortem & rule in DECAY_EXEMPT_MEMORY_TYPES and excludes lesson', () => {
    const exempt = DECAY_EXEMPT_MEMORY_TYPES as readonly string[];
    expect(exempt).toContain('postmortem');
    expect(exempt).toContain('rule');
    expect(exempt).not.toContain('lesson');
  });

  it('computes deterministic normalized body SHA-256 ignoring CRLF, trailing spaces, and extra blank lines', () => {
    const a = 'Line 1  \r\n\r\n\r\nLine 2\t\r\n';
    const b = 'Line 1\n\nLine 2';
    const c = 'Line 1\n\nLine 3';

    expect(computeNormalizedBodySha256(a)).toBe(computeNormalizedBodySha256(b));
    expect(computeNormalizedBodySha256(a)).toMatch(/^[0-9a-f]{64}$/);
    expect(computeNormalizedBodySha256(a)).not.toBe(computeNormalizedBodySha256(c));
  });

  it('strips <private> blocks and redacts secrets without breaking CLI flags or env var names', () => {
    const fakeOpenAi = ['sk', 'proj', 'abcdefghijklmnopqrstuvwxyz123456'].join('-');
    const fakeGh = ['ghp', 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'].join('_');
    const fakeSlack = ['xoxb', '1234567890', 'abcdef1234567890'].join('-');
    const fakeAliyun = ['LTAI5t', 'AbCdEfGhIjKlMnOpQr'].join('');
    const sample = [
      'Normal flags: `curl --api-key $OPENAI_API_KEY --token ${API_TOKEN} https://api.example.com`',
      '<private>internal salary note and secret debug info</private>',
      `OpenAI key: ${fakeOpenAi}`,
      `GitHub PAT: ${fakeGh}`,
      `Slack token: ${fakeSlack}`,
      `Aliyun AK: ${fakeAliyun}`,
      'Auth: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.payload.sig',
      'client-key-data: LS0tLS1CRUdJTiBSU0EgUFJJVkFURSBLRVktLS0tLU1JSUVwQUlCQUFL',
      '-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEAtokenbody\n-----END RSA PRIVATE KEY-----',
    ].join('\n');

    const res = stripPrivateAndRedactSecrets(sample);
    expect(res.redactedCount).toBeGreaterThanOrEqual(7);
    expect(res.content).not.toContain('internal salary note');
    expect(res.content).not.toContain(fakeOpenAi);
    expect(res.content).not.toContain(fakeGh);
    expect(res.content).not.toContain(fakeSlack);
    expect(res.content).not.toContain(fakeAliyun);
    expect(res.content).not.toContain('eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9');
    expect(res.content).not.toContain('LS0tLS1CRUdJTiBSU0Eg');
    expect(res.content).not.toContain('MIIEowIBAAKCAQEAtokenbody');

    // CLI flags and env var names MUST remain intact
    expect(res.content).toContain('--api-key $OPENAI_API_KEY --token ${API_TOKEN}');
  });

  it('validates postmortem quality (accepts high-SNR postmortem, rejects incomplete/placeholder/truncated/dead-link)', async () => {
    const tmpDir = await makeTempDir();
    const existingFile = path.join(tmpDir, 'real-log.txt');
    await fs.writeFile(existingFile, 'ok\n', 'utf8');

    const valid = validatePostmortemQuality({
      title: 'L076 ACK ECI ImageCache 命中失败排查',
      content: [
        '## 现象',
        'Pod 启动事件提示 `[eci.imagecache]Missed image cache.`，拉取镜像耗时超过 90s。',
        '## 根因',
        '镜像 tag 与 ImageCache 中预热 digest 不一致导致命中失败。',
        '## 处理与验证',
        '运行 `kubectl describe pod api-0` 核对 digest 后重建 ImageCache，验证启动时间恢复至 8s。',
        `参考日志: file://${existingFile}`,
      ].join('\n'),
      anchors: ['[eci.imagecache]Missed image cache.'],
      type: 'postmortem',
    });
    expect(valid.ok).toBe(true);
    expect(valid.errors).toEqual([]);

    const tooShort = validatePostmortemQuality({
      title: 'Short note',
      content: 'Too brief without details.',
      type: 'postmortem',
    });
    expect(tooShort.ok).toBe(false);
    expect(tooShort.errors.some((e) => /short/i.test(e))).toBe(true);
    expect(tooShort.errors.some((e) => /at least 2/i.test(e))).toBe(true);
    expect(tooShort.errors.some((e) => /anchor/i.test(e))).toBe(true);

    const badArtifacts = validatePostmortemQuality({
      title: 'Broken draft',
      content: 'TODO finish writing this later <truncated 512 bytes> file:///nonexistent/path/dead-l063.md',
      type: 'postmortem',
    });
    expect(badArtifacts.ok).toBe(false);
    expect(badArtifacts.errors.some((e) => /truncated/i.test(e))).toBe(true);
    expect(badArtifacts.errors.some((e) => /TODO\/TBD/i.test(e))).toBe(true);
    expect(badArtifacts.errors.some((e) => /dead local file/i.test(e))).toBe(true);
  });

  it('generates deterministic short ASCII IDs for lessons:L###/P### and compact ASCII IDs for CJK titles', () => {
    expect(
      generateMemoryId('L076 ECI ImageCache 命中失败', 'postmortem', 'lessons:L076')
    ).toBe('pm-l076');
    expect(
      generateMemoryId('P003 agy-pet 守护进程通信', 'postmortem', 'lessons:P003')
    ).toBe('pm-p003');

    const cjkId = generateMemoryId('这是一个非常长的中文生产环境故障排查复盘标题记录', 'postmortem');
    expect(cjkId).toMatch(/^pm-[0-9a-f]{8}$/);
    expect(Buffer.byteLength(cjkId, 'utf8')).toBeLessThanOrEqual(16);

    const enId = generateMemoryId('SQLite FTS5 Tokenizer Symbol Preservation Fix', 'decision');
    expect(enId).toMatch(/^dec-[a-z0-9-]{1,20}-[0-9a-f]{8}$/);
    expect(Buffer.byteLength(enId, 'utf8')).toBeLessThanOrEqual(36);

    // Backwards compatibility: existing CJK IDs remain valid
    expect(() => assertValidMemoryId('postmortem-线上排障复盘-1234abcd')).not.toThrow();
  });
});

describe('2. Vault Fidelity, Trust Fix, Postmortem Auto-Stage & Verbatim Barrier', () => {
  it('fixes createMemory trustLevel ternary bug and round-trips all new frontmatter fields', async () => {
    const vaultDir = await makeTempDir();
    await initVault(vaultDir);

    // Non-fast-path defaults to 'auto' unless verified: true or trustLevel: 'verified'
    const autoFact = await createMemory(vaultDir, {
      title: 'Staging Redis port',
      content: 'Staging Redis runs on port 6380.',
      type: 'fact',
    });
    expect(autoFact.status).toBe('active');
    expect(autoFact.trustLevel).toBe('auto');
    expect(autoFact.checksum).toBe(computeNormalizedBodySha256(autoFact.content));

    const verifiedFact = await createMemory(vaultDir, {
      title: 'Verified staging Redis port',
      content: 'Confirmed staging Redis runs on port 6380.',
      type: 'fact',
      verified: true,
    });
    expect(verifiedFact.trustLevel).toBe('verified');

    // Fast-path rule still defaults to 'verified'
    const rule = await createMemory(vaultDir, {
      title: 'Never force-push main',
      content: 'Never run `git push --force` on main branch.',
      type: 'rule',
    });
    expect(rule.trustLevel).toBe('verified');

    // Verbatim postmortem round-trips all new fields cleanly and strips <private>
    const pm = await createMemory(vaultDir, {
      title: 'L076 ACK ECI ImageCache Miss',
      content: '<private>secret memo</private>\n## 现象\nMissed image cache.\n## 处理\nRebuild cache.',
      type: 'postmortem',
      externalId: 'lessons:L076',
      verbatim: true,
      pinned: true,
      env: 'ack-prod',
      symptom: 'Pod 启动报 [eci.imagecache]Missed image cache.',
      verifiedProof: 'kubectl describe pod -> ImageCache hit in 4s',
      sourceRelPath: 'entries/L076-eci-imagecache.md',
      anchors: ['[eci.imagecache]Missed image cache.'],
    });
    expect(pm.id).toBe('pm-l076');
    expect(pm.status).toBe('active');
    expect(pm.trustLevel).toBe('verified');
    expect(pm.verbatim).toBe(true);
    expect(pm.env).toBe('ack-prod');
    expect(pm.symptom).toContain('Missed image cache');
    expect(pm.verifiedProof).toContain('4s');
    expect(pm.sourceRelPath).toBe('entries/L076-eci-imagecache.md');
    expect(pm.content).not.toContain('secret memo');
    expect(pm.checksum).toBe(computeNormalizedBodySha256(pm.content));

    const reloaded = await getMemory(vaultDir, pm.id);
    expect(reloaded).toEqual(pm);
    expect(validateMemoryFrontmatter(serializeMemoryMarkdown(pm)).valid).toBe(true);

    // Updating content recomputes checksum
    const updated = await updateMemory(vaultDir, autoFact.id, {
      content: 'Staging Redis migrated to port 6381.',
      env: 'staging',
    });
    expect(updated.checksum).toBe(computeNormalizedBodySha256(updated.content));
    expect(updated.checksum).not.toBe(autoFact.checksum);
    expect(updated.env).toBe('staging');
  });

  it('auto-stages low-quality non-verbatim postmortems to inbox with schema-incomplete and lintWarnings', async () => {
    const vaultDir = await makeTempDir();
    await initVault(vaultDir);

    const staged = await createMemory(vaultDir, {
      title: 'Incomplete postmortem draft',
      content: 'Something broke TODO fix later',
      type: 'postmortem',
    });

    expect(staged.status).toBe('inbox');
    expect(staged.trustLevel).toBe('auto');
    expect(staged.needsReview).toBe(true);
    expect(staged.reviewReason).toBe('schema-incomplete');
    expect(staged.lintWarnings?.length).toBeGreaterThanOrEqual(2);
    expect(staged.filePath).toMatch(/^inbox\//);

    const reloaded = await getMemory(vaultDir, staged.id);
    expect(reloaded?.lintWarnings).toEqual(staged.lintWarnings);
  });

  it('prevents bulk approveInboxMemory({ batch: true }) from minting verified trustLevel', async () => {
    const vaultDir = await makeTempDir();
    await initVault(vaultDir);

    const itemA = await createMemory(vaultDir, {
      title: 'Batch candidate A',
      content: 'Auto-extracted staging note A.',
      type: 'note',
      status: 'inbox',
    });
    const itemB = await createMemory(vaultDir, {
      title: 'Batch candidate B',
      content: 'Auto-extracted staging note B.',
      type: 'note',
      status: 'inbox',
    });
    const itemC = await createMemory(vaultDir, {
      title: 'Single human-reviewed candidate C',
      content: 'Reviewed carefully by human.',
      type: 'note',
      status: 'inbox',
    });

    const batchAuto = await approveInboxMemory(vaultDir, itemA.id, { batch: true });
    expect(batchAuto.status).toBe('active');
    expect(batchAuto.trustLevel).toBe('auto');

    const batchExplicitVerified = await approveInboxMemory(vaultDir, itemB.id, {
      batch: true,
      trustLevel: 'verified',
    });
    expect(batchExplicitVerified.trustLevel).toBe('verified');

    const singleApproved = await approveInboxMemory(vaultDir, itemC.id);
    expect(singleApproved.trustLevel).toBe('verified');
  });

  it('enforces hard verbatim barrier in mergeMemory for postmortem, rule, verbatim:true, and pinned:true targets', async () => {
    const vaultDir = await makeTempDir();
    await initVault(vaultDir);

    const rule = await createMemory(vaultDir, {
      id: 'rule-immutable',
      title: 'Immutable Rule',
      content: 'Always verify DB migrations in staging before prod.',
      type: 'rule',
    });
    const pm = await createMemory(vaultDir, {
      id: 'pm-immutable',
      title: 'Immutable Postmortem',
      content: '## 现象\nHTTP 499\n## 根因\n客户端提前超时\n## 处理\n调大 timeout 至 60s 并使用 `curl -v` 验证通过。',
      type: 'postmortem',
      verbatim: true,
    });
    const pinnedFact = await createMemory(vaultDir, {
      id: 'fact-pinned',
      title: 'Pinned Fact',
      content: 'Production VPC CIDR is 10.20.0.0/16.',
      type: 'fact',
      pinned: true,
    });
    const mutableFact = await createMemory(vaultDir, {
      id: 'fact-mutable',
      title: 'Mutable Fact',
      content: 'Initial staging endpoint is https://staging.local.',
      type: 'fact',
    });

    await expect(
      mergeMemory(vaultDir, {
        targetId: rule.id,
        content: 'Rewritten body',
        strategy: 'replace',
      })
    ).rejects.toThrow(/Immutable verbatim barrier/);

    await expect(
      mergeMemory(vaultDir, {
        targetId: pm.id,
        content: 'Appended mutation',
        strategy: 'append',
      })
    ).rejects.toThrow(/Immutable verbatim barrier/);

    await expect(
      mergeMemory(vaultDir, {
        targetId: pinnedFact.id,
        content: 'Overwritten CIDR',
        strategy: 'replace',
      })
    ).rejects.toThrow(/Immutable verbatim barrier/);

    // Track 2 non-immutable target still merges cleanly
    const merged = await mergeMemory(vaultDir, {
      targetId: mutableFact.id,
      content: 'Health endpoint is /healthz.',
      strategy: 'append',
    });
    expect(merged.content).toContain('/healthz');
  });
});

describe('3. Dream Immutable Barrier, Scope Inference, Round-Robin Cursor & Hygiene', () => {
  it('preserves 100% body SHA-256 fidelity across 3 consecutive Stage 1 Dream runs on postmortem/rule/verbatim/pinned entries', async () => {
    const vaultDir = await makeTempDir();
    const vault = new Vault(vaultDir);
    await vault.init();

    const pm1 = await vault.create({
      id: 'pm-l037',
      title: 'L037 ALB HTTP 499 客户端取消排查',
      content: [
        '## 现象',
        '昨天线上 ALB 日志出现大量 HTTP 499 状态码，前端请求在 15s 被取消。',
        '## 根因',
        '上游接口慢查询触发客户端超时取消。',
        '## 处理与验证',
        '优化 SQL 索引并执行 `curl -i https://api.example.com/v1/health` 验证 P99 < 200ms。',
      ].join('\n'),
      type: 'postmortem',
      scope: 'global',
      verbatim: true,
      pinned: true,
      env: 'ack-prod',
      anchors: ['HTTP 499', 'curl -i'],
      createdAt: '2026-12-20T08:00:00.000Z',
    });

    const pm2 = await vault.create({
      id: 'pm-l038',
      title: 'L037 ALB HTTP 499 客户端取消排查',
      content: [
        '## 现象',
        '昨天线上 ALB 日志出现大量 HTTP 499 状态码，客户端提前断开连接，伴随 504 告警。',
        '## 根因',
        'Nginx/ALB proxy_read_timeout 与客户端超时配置倒挂。',
        '## 处理与验证',
        '调整超时配置并执行 `kubectl logs deploy/gateway` 复测恢复正常。',
      ].join('\n'),
      type: 'postmortem',
      scope: 'global',
      verbatim: true,
      pinned: true,
      env: 'ack-prod',
      anchors: ['HTTP 499', 'proxy_read_timeout'],
      createdAt: '2026-12-21T08:00:00.000Z',
    });

    const rule1 = await vault.create({
      id: 'rule-prod-kube',
      title: '生产集群操作规范',
      content: '昨天定下铁律：严禁直接对生产节点执行 `kubectl delete pvc` 未经备份。',
      type: 'rule',
      scope: 'global',
      anchors: ['kubectl delete pvc'],
    });

    const initialHashes = new Map<string, string>([
      [pm1.id, computeNormalizedBodySha256(pm1.content)],
      [pm2.id, computeNormalizedBodySha256(pm2.content)],
      [rule1.id, computeNormalizedBodySha256(rule1.content)],
    ]);

    // Direct helper checks: date-normalizer and synthesis honor immutable barrier
    expect(
      normalizeRelativeDates(pm1.content, '2026-12-23T00:00:00.000Z', {
        entry: pm1,
      }).changed
    ).toBe(false);
    expect(synthesizeMergedMemoryContent(pm1, pm2).mode).toBe('immutable_skip');

    // Run 3 consecutive Stage 1 Dream passes with autoApplyMerges: true
    for (let round = 1; round <= 3; round++) {
      const report = await runDream(vault.root, {
        force: true,
        ruleOnly: true,
        autoApplyMerges: true,
        compileWiki: true,
        now: `2026-12-${String(22 + round).padStart(2, '0')}T10:00:00.000Z`,
      });
      expect(report.skipped).toBe(false);
      expect(report.rolledBack).toBe(false);
      expect(report.normalizedDates).toBe(0);
      expect(report.mergesApplied).toBe(0);
    }

    // 0 SHA-256 body mutations across all 3 rounds!
    for (const [id, expectedHash] of initialHashes.entries()) {
      const after = await vault.get(id);
      expect(after?.status).toBe('active');
      expect(computeNormalizedBodySha256(after!.content)).toBe(expectedHash);
      expect(after?.content).not.toContain('昨天 (');
    }
  });

  it('infers project scope by walking upward to .git root and avoids subdir names like daemon/scripts', async () => {
    const tmpRoot = await makeTempDir('memloom-git-scope-');
    const repoRoot = path.join(tmpRoot, 'agy-pet');
    const nestedDaemon = path.join(repoRoot, 'daemon', 'src');
    await fs.mkdir(path.join(repoRoot, '.git'), { recursive: true });
    await fs.mkdir(nestedDaemon, { recursive: true });
    const fileInDaemon = path.join(nestedDaemon, 'server.ts');
    await fs.writeFile(fileInDaemon, '// daemon\n', 'utf8');

    // Real filesystem path walks up from daemon/src/server.ts -> finds .git at agy-pet
    expect(inferScopeFromPath(fileInDaemon)).toBe('project:agy-pet');
    expect(
      detectConcreteProjectScopeInText(`Error occurred in ${fileInDaemon} during startup`)
    ).toBe('project:agy-pet');

    // Synthetic paths also prefer repo root over subdir names
    expect(detectConcreteProjectScopeInText('Check /devops/agy-pet/daemon for logs')).toBe(
      'project:agy-pet'
    );
    expect(
      detectConcreteProjectScopeInText('See /Users/dev/devops/monorepo/agy-memloom/scripts/install.mjs')
    ).toBe('project:agy-memloom');
  });

  it('rotates Stage 1 batches via round-robin lastScannedId cursor so >50 memories are all scanned across runs', async () => {
    const nowIso = '2026-12-25T12:00:00.000Z';
    const nowMs = Date.parse(nowIso);
    const entries: MemoryEntry[] = Array.from({ length: 120 }, (_, i) => {
      const id = `fact-${String(i).padStart(3, '0')}`;
      return {
        id,
        title: `Fact ${i}`,
        content: `Body ${i}`,
        type: 'fact',
        scope: 'global',
        tags: [],
        status: 'active',
        confidence: 1,
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-01T00:00:00.000Z',
        accessCount: 0,
        filePath: `memories/${id}.md`,
      };
    });

    const seen = new Set<string>();
    let cursor: string | undefined;

    for (let run = 0; run < 3; run++) {
      const res = selectIncrementalBatch(entries, {
        maxBatchSize: 50,
        nowMs,
        nowIso,
        inboxMaxAgeDays: 21,
        lastScannedId: cursor,
      });
      expect(res.batch).toHaveLength(50);
      expect(res.batchCapped).toBe(true);
      expect(res.nextLastScannedId).toBeDefined();
      for (const item of res.batch) {
        seen.add(item.id);
      }
      cursor = res.nextLastScannedId;
    }

    // All 120 entries scanned across 3 batches of 50!
    expect(seen.size).toBe(120);

    // End-to-end persistence of lastScannedId in dream-state.json across real Dream runs
    const vaultDir = await makeTempDir();
    const vault = new Vault(vaultDir);
    await vault.init();
    for (let i = 0; i < 6; i++) {
      await vault.create({
        id: `fact-rr-${String(i).padStart(2, '0')}`,
        title: `Round robin fact ${i}`,
        content: `Static detail ${i}`,
        type: 'fact',
      });
    }

    const t1 = new Date(Date.now() + 60_000).toISOString();
    const t2 = new Date(Date.now() + 3_600_000).toISOString();
    const r1 = await runDream(vault.root, {
      force: true,
      ruleOnly: true,
      maxBatchSize: 2,
      now: t1,
    });
    expect(r1.scannedMemories).toBe(2);
    const s1 = await loadDreamState(vault.root);
    expect(s1.lastScannedId).toBe('fact-rr-01');

    const r2 = await runDream(vault.root, {
      force: true,
      ruleOnly: true,
      maxBatchSize: 2,
      now: t2,
    });
    expect(r2.scannedMemories).toBe(2);
    const s2 = await loadDreamState(vault.root);
    expect(s2.lastScannedId).toBe('fact-rr-03');
  });

  it('flags active memories with dead local file:/// links and <truncated N bytes> during post-Dream hygiene without altering bodies', async () => {
    const vaultDir = await makeTempDir();
    const vault = new Vault(vaultDir);
    await vault.init();

    const deadLinkMem = await vault.create({
      id: 'pm-dead-link',
      title: 'L063 Dead Link Postmortem',
      content: 'See file:///tmp/definitely-missing-memloom-l063-file.md for full dump.',
      type: 'postmortem',
      verbatim: true,
      pinned: true,
    });
    const truncatedMem = await vault.create({
      id: 'fact-truncated',
      title: 'Truncated Output Note',
      content: 'Command output: <truncated 4096 bytes> and ended.',
      type: 'fact',
    });

    const deadHashBefore = computeNormalizedBodySha256(deadLinkMem.content);
    const truncHashBefore = computeNormalizedBodySha256(truncatedMem.content);

    expect(detectMemoryHygieneIssues(deadLinkMem.content).deadFileLinks).toHaveLength(1);
    expect(detectMemoryHygieneIssues(truncatedMem.content).truncatedMarkers).toHaveLength(1);

    const hygieneRes = await runPostDreamHygieneChecks(vault.root);
    expect(hygieneRes.findings).toHaveLength(2);

    const deadAfter = await vault.get(deadLinkMem.id);
    expect(deadAfter?.needsReview).toBe(true);
    expect(deadAfter?.reviewReason).toBe('dead-file-link');
    expect(computeNormalizedBodySha256(deadAfter!.content)).toBe(deadHashBefore);

    const truncAfter = await vault.get(truncatedMem.id);
    expect(truncAfter?.needsReview).toBe(true);
    expect(truncAfter?.reviewReason).toBe('truncated-content');
    expect(computeNormalizedBodySha256(truncAfter!.content)).toBe(truncHashBefore);
  });
});

describe('4. MEMORY.md, wiki/ops-index.md & Scannable Wiki Index Tables', () => {
  it('compiles MEMORY.md <=4.5KB with ops-index link, wiki/ops-index.md <=40KB strictly filtered to Track 1 verified postmortems/rules, and dense wiki tables', async () => {
    const vaultDir = await makeTempDir();
    const vault = new Vault(vaultDir);
    await vault.init();

    await vault.create({
      id: 'pm-l076',
      title: 'L076 ACK ECI ImageCache 命中失败',
      content: '## 现象\nPod 启动报 [eci.imagecache]Missed image cache.\n## 处理\n重建镜像缓存并用 kubectl describe pod 验证。',
      type: 'postmortem',
      scope: 'global',
      verbatim: true,
      pinned: true,
      trustLevel: 'verified',
      env: 'ack-prod',
      symptom: 'Pod 启动报 [eci.imagecache]Missed image cache.，镜像拉取超 90s',
      sourceRelPath: 'entries/L076-eci-imagecache.md',
      anchors: ['[eci.imagecache]Missed image cache.', 'kubectl describe pod'],
    });
    await vault.create({
      id: 'rule-prod-deploy',
      title: '生产发布前必须灰度验证',
      content: '所有生产发布前必须在 canary 环境执行 smoke test。',
      type: 'rule',
      scope: 'global',
      trustLevel: 'verified',
      env: 'prod',
      anchors: ['canary smoke test'],
    });
    // Track 2 preference & unverified postmortem MUST NOT leak into ops-index.md
    await vault.create({
      id: 'pref-style',
      title: '偏好中文回复',
      content: '回答简洁直接，使用中文。',
      type: 'preference',
      scope: 'global',
      trustLevel: 'verified',
    });
    await vault.create({
      id: 'pm-auto-unverified',
      title: 'Unverified Postmortem',
      content: '## 现象\nTimeout\n## 处理\nRestart pod',
      type: 'postmortem',
      scope: 'global',
      verbatim: true,
      trustLevel: 'auto',
    });

    const engine = new DreamEngine({ vault });
    const report = await engine.run({
      force: true,
      ruleOnly: true,
      compileWiki: true,
      now: '2026-12-25T12:00:00.000Z',
    });

    expect(report.wikiPagesCompiled).toContain('wiki/ops-index.md');
    expect(report.wikiPagesCompiled).toContain('wiki/global.md');

    const memoryMd = (await engine.readMemoryMd())!;
    expect(Buffer.byteLength(memoryMd, 'utf8')).toBeLessThanOrEqual(
      DEFAULT_MAX_INDEX_BYTES
    );
    expect(memoryMd).toContain('wiki/ops-index.md');
    expect(memoryMd).toContain('memloom://ops-index');

    const opsIndexRaw = await fs.readFile(
      path.join(vault.root, 'wiki', 'ops-index.md'),
      'utf8'
    );
    expect(Buffer.byteLength(opsIndexRaw, 'utf8')).toBeLessThanOrEqual(
      DEFAULT_MAX_OPS_INDEX_BYTES
    );
    expect(opsIndexRaw).toContain('| ID | 症状/关键锚点 | 环境 | 路径 |');
    expect(opsIndexRaw).toContain('`pm-l076`');
    expect(opsIndexRaw).toContain('`rule-prod-deploy`');
    expect(opsIndexRaw).toContain('ack-prod');
    expect(opsIndexRaw).toContain('entries/L076-eci-imagecache.md');
    // Zero preference / unverified chatter in ops-index.md
    expect(opsIndexRaw).not.toContain('pref-style');
    expect(opsIndexRaw).not.toContain('pm-auto-unverified');

    // wiki/<scope>.md uses dense index tables (no 6-line blockquotes)
    const globalWiki = await fs.readFile(
      path.join(vault.root, 'wiki', 'global.md'),
      'utf8'
    );
    expect(globalWiki).toContain('| ID | Title & Summary | Anchors / Tags | Updated |');
    expect(globalWiki).toContain('[`pm-l076`](../memories/pm-l076.md)');
    expect(globalWiki).not.toMatch(/^> ## 现象/m);

    // Budget cap stress test: 400 verified postmortems still cap compileOpsIndex <= 40 KB
    const manyOps: MemoryEntry[] = Array.from({ length: 400 }, (_, i) => ({
      id: `pm-l${String(i).padStart(3, '0')}`,
      title: `L${i} Production outage with long diagnostic title ${'x'.repeat(80)}`,
      content: 'Detailed postmortem body.',
      symptom: `Symptom ${i}: ${'服务超时报错定位根因处理方案与验证结果'.repeat(10)}`,
      type: 'postmortem',
      scope: 'global',
      env: 'ack-prod',
      tags: ['ops'],
      anchors: [`ERR_CODE_${i}`],
      status: 'active',
      trustLevel: 'verified',
      confidence: 1,
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
      accessCount: 0,
      filePath: `memories/pm-l${String(i).padStart(3, '0')}.md`,
    }));

    const stress = compileOpsIndex(manyOps, { generatedAt: '2026-12-25T00:00:00.000Z' });
    expect(stress.byteLength).toBeLessThanOrEqual(DEFAULT_MAX_OPS_INDEX_BYTES);
    expect(Buffer.byteLength(stress.content, 'utf8')).toBeLessThanOrEqual(
      DEFAULT_MAX_OPS_INDEX_BYTES
    );
    expect(stress.includedCount).toBeGreaterThan(50);
    expect(stress.omittedCount).toBeGreaterThan(0);

    // buildMemoryMd with explicit ops-index link respects <=4.5KB even on 100 entries
    const memMdStress = buildMemoryMd(manyOps.slice(0, 100));
    expect(memMdStress.byteLength).toBeLessThanOrEqual(DEFAULT_MAX_INDEX_BYTES);
    expect(memMdStress.content).toContain('wiki/ops-index.md');

    // compileWikiPages produces dense table format directly
    const compiled = compileWikiPages(manyOps.slice(0, 3));
    expect(compiled.pages[0]?.content).toContain('| ID | Title & Summary | Anchors / Tags | Updated |');
  });
});
