import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  loadVaultConfig,
  resolveVaultPaths,
  saveVaultConfig,
  vaultExists,
} from '../src/config.js';
import {
  Vault,
  approveInboxMemory,
  assertValidMemoryId,
  createMemory,
  deleteMemory,
  extractBilingualKeywords,
  extractHardAnchors,
  getMemory,
  getVaultStats,
  initVault,
  isMemoryExpired,
  listMemories,
  mergeMemory,
  parseMemoryMarkdown,
  recordAccess,
  rejectInboxMemory,
  resolveSafeVaultPath,
  scanAllVaultFiles,
  serializeMemoryMarkdown,
  slugify,
  supersedeMemory,
  updateMemory,
  validateMemoryFrontmatter,
} from '../src/vault/index.js';

describe('MemLoom Vault & Config', () => {
  let tmpDir: string;
  let vaultDir: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'memloom-vault-test-'));
    vaultDir = path.join(tmpDir, 'vault');
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  describe('initVault & config', () => {
    it('initializes directory layout and config idempotently', async () => {
      expect(await vaultExists(vaultDir)).toBe(false);

      const cfg = await initVault(vaultDir, { defaultScope: 'project:memloom' });
      expect(await vaultExists(vaultDir)).toBe(true);
      expect(cfg.defaultScope).toBe('project:memloom');

      const paths = resolveVaultPaths(vaultDir);
      for (const dir of [
        paths.memoriesDir,
        paths.inboxDir,
        paths.sourcesDir,
        paths.metaDir,
      ]) {
        const stat = await fs.stat(dir);
        expect(stat.isDirectory()).toBe(true);
      }
      expect(paths.indexDbFile.endsWith(path.join('.memloom', 'index.sqlite'))).toBe(true);

      // Re-running initVault without overrides preserves existing config
      const cfg2 = await initVault(vaultDir);
      expect(cfg2.defaultScope).toBe('project:memloom');

      // saveVaultConfig + loadVaultConfig round-trip
      cfg2.search.defaultLimit = 25;
      await saveVaultConfig(vaultDir, cfg2);
      const reloaded = await loadVaultConfig(vaultDir);
      expect(reloaded.search.defaultLimit).toBe(25);
      expect(reloaded.defaultScope).toBe('project:memloom');
    });
  });

  describe('path safety & ID validation', () => {
    it('rejects traversal and unsafe memory IDs', () => {
      for (const bad of [
        '',
        '.',
        '..',
        '../etc/passwd',
        'foo/bar',
        'foo\\bar',
        'a..b',
        'bad\0id',
        '-leading-dash',
      ]) {
        expect(() => assertValidMemoryId(bad)).toThrow();
      }
      expect(() => assertValidMemoryId('decision-use-sqlite-a1b2c3d4')).not.toThrow();
    });

    it('blocks path traversal via resolveSafeVaultPath and getMemory', async () => {
      await initVault(vaultDir);
      expect(() => resolveSafeVaultPath(vaultDir, '../../etc/passwd')).toThrow(
        /Path traversal blocked/
      );
      expect(() => resolveSafeVaultPath(vaultDir, '/etc/passwd')).toThrow(
        /Path traversal blocked/
      );
      await expect(getMemory(vaultDir, '../secret')).rejects.toThrow();
    });

    it('slugifies Unicode/Chinese titles into readable, filesystem-safe slugs', async () => {
      await initVault(vaultDir);
      expect(slugify('Hello, World! SQLite FTS5')).toBe('hello-world-sqlite-fts5');
      expect(slugify('线上排障复盘')).toBe('线上排障复盘');
      expect(slugify('线上排障 ENOENT Fix')).toBe('线上排障-enoent-fix');
      expect(slugify('!!! @@@ ???')).toBe('memory');

      const zhMem = await createMemory(vaultDir, {
        title: '禁止在代码中硬编码数据库密钥',
        content: '所有密钥必须从环境变量或凭据管理器加载。',
        type: 'preference',
      });
      expect(zhMem.id).toMatch(/^pref-[a-f0-9]{8}$/);
      expect(zhMem.filePath).toBe(`memories/${zhMem.id}.md`);
      expect((await getMemory(vaultDir, zhMem.id))?.title).toBe(
        '禁止在代码中硬编码数据库密钥'
      );
    });

    it('strictly blocks symlink escapes on direct get/update/delete/recordAccess/create', async () => {
      await initVault(vaultDir);

      const outsideFile = path.join(tmpDir, 'top-secret.md');
      await fs.writeFile(
        outsideFile,
        '---\nid: sym-escape\ntitle: TOP SECRET\ntype: fact\nstatus: active\n---\n\nTOP_SECRET_DATA\n',
        'utf8'
      );

      // Symlink file inside memories/ pointing outside vault
      const symLinkPath = path.join(vaultDir, 'memories', 'sym-escape.md');
      await fs.symlink(outsideFile, symLinkPath);

      await expect(getMemory(vaultDir, 'sym-escape')).rejects.toThrow(
        /Symlink escape blocked/
      );
      await expect(
        updateMemory(vaultDir, 'sym-escape', { content: 'overwritten' })
      ).rejects.toThrow(/Symlink escape blocked/);
      await expect(deleteMemory(vaultDir, 'sym-escape')).rejects.toThrow(
        /Symlink escape blocked/
      );
      await expect(recordAccess(vaultDir, 'sym-escape')).rejects.toThrow(
        /Symlink escape blocked/
      );

      // Verify outside file was NOT modified or deleted
      const stillIntact = await fs.readFile(outsideFile, 'utf8');
      expect(stillIntact).toContain('TOP_SECRET_DATA');

      // Dangling symlink is also strictly blocked
      const danglingLink = path.join(vaultDir, 'memories', 'sym-dangling.md');
      await fs.symlink(path.join(tmpDir, 'does-not-exist.md'), danglingLink);
      await expect(getMemory(vaultDir, 'sym-dangling')).rejects.toThrow(
        /Symlink escape|broken symlink/
      );

      // Symlinked subdirectory escaping vault blocks createMemory writes
      const outsideDir = path.join(tmpDir, 'outside-dir');
      await fs.mkdir(outsideDir, { recursive: true });
      await fs.rm(path.join(vaultDir, 'sources'), { recursive: true, force: true });
      await fs.symlink(outsideDir, path.join(vaultDir, 'sources'));

      await expect(
        createMemory(vaultDir, {
          id: 'escaped-source',
          title: 'Escaped Source',
          content: 'Should never be written outside vault',
          type: 'source',
        })
      ).rejects.toThrow(/Symlink escape blocked/);
    });
  });

  describe('CRUD, frontmatter round-trip, and directory routing', () => {
    it('creates, reads, updates, and deletes memories across memories/inbox/sources', async () => {
      await initVault(vaultDir);

      const active = await createMemory(vaultDir, {
        title: 'Use WASM SQLite for zero-build portability',
        content: 'We chose `node-sqlite3-wasm` so FTS5 works across Node 20-26 without native ABI mismatches.',
        summary: 'Zero-native-addon SQLite FTS5 driver decision',
        type: 'decision',
        scope: 'project:memloom',
        tags: ['SQLite', 'Architecture', 'sqlite', '  '],
        confidence: 1.5, // clamped to 1
        source: {
          connector: 'manual',
          ref: 'session-001',
          title: 'Architecture Review',
          ingestedAt: '2026-12-23T00:00:00.000Z',
        },
      });

      expect(active.filePath).toBe(`memories/${active.id}.md`);
      expect(active.tags).toEqual(['sqlite', 'architecture']);
      expect(active.confidence).toBe(1);
      expect(active.accessCount).toBe(0);

      // Verify human-readable YAML frontmatter on disk and no leftover .tmp files
      const raw = await fs.readFile(path.join(vaultDir, active.filePath), 'utf8');
      expect(raw.startsWith('---\n')).toBe(true);
      expect(raw).toContain('type: decision');
      expect(raw).toContain('scope: project:memloom');

      const memFiles = await fs.readdir(path.join(vaultDir, 'memories'));
      expect(memFiles.some((f) => f.endsWith('.tmp'))).toBe(false);

      // Round-trip read
      const fetched = await getMemory(vaultDir, active.id);
      expect(fetched).toEqual(active);

      // Inbox routing
      const inboxItem = await createMemory(vaultDir, {
        id: 'lesson-check-oom-01',
        title: '线上排障：检查容器 OOMKilled',
        content: '先执行 `kubectl describe pod` 确认 Exit Code 137。',
        type: 'lesson',
        status: 'inbox',
        tags: ['k8s', 'ops'],
      });
      expect(inboxItem.filePath).toBe('inbox/lesson-check-oom-01.md');

      // Duplicate explicit ID rejected
      await expect(
        createMemory(vaultDir, {
          id: 'lesson-check-oom-01',
          title: 'Duplicate',
          content: 'Should fail',
        })
      ).rejects.toThrow(/already exists/);

      // Source routing
      const srcItem = await createMemory(vaultDir, {
        title: 'Obsidian Architecture Note',
        content: '# Notes\nDetails here.',
        type: 'source',
        status: 'active',
      });
      expect(srcItem.filePath).toBe(`sources/${srcItem.id}.md`);

      // Update migrating type from note -> source moves file from memories/ to sources/
      const migrated = await updateMemory(vaultDir, active.id, {
        type: 'source',
        summary: '', // clears summary
        tags: ['sqlite', 'wasm'],
      });
      expect(migrated.filePath).toBe(`sources/${active.id}.md`);
      expect(migrated.summary).toBeUndefined();
      expect(migrated.tags).toEqual(['sqlite', 'wasm']);
      await expect(fs.stat(path.join(vaultDir, `memories/${active.id}.md`))).rejects.toThrow();

      // Delete
      expect(await deleteMemory(vaultDir, active.id)).toBe(true);
      expect(await deleteMemory(vaultDir, active.id)).toBe(false);
      expect(await getMemory(vaultDir, active.id)).toBeNull();
    });
  });

  describe('listMemories filtering & sorting', () => {
    it('filters by type, status, scope, tags and supports sort/pagination', async () => {
      await initVault(vaultDir);

      await createMemory(vaultDir, {
        id: 'm-alpha',
        title: 'Alpha Preference',
        content: 'Prefer pnpm over yarn',
        type: 'preference',
        scope: 'global',
        tags: ['tooling', 'node'],
      });
      await createMemory(vaultDir, {
        id: 'm-beta',
        title: 'Beta Decision',
        content: 'Use strict TypeScript',
        type: 'decision',
        scope: 'project:memloom',
        tags: ['ts', 'tooling'],
      });
      await createMemory(vaultDir, {
        id: 'm-gamma',
        title: 'Gamma Inbox Lesson',
        content: 'Avoid native addons when ABI varies',
        type: 'lesson',
        scope: 'project:memloom',
        status: 'inbox',
        tags: ['node'],
      });

      const byScope = await listMemories(vaultDir, { scope: 'project:memloom' });
      expect(byScope.map((m) => m.id).sort()).toEqual(['m-beta', 'm-gamma']);

      const byTags = await listMemories(vaultDir, { tags: ['tooling', 'ts'] });
      expect(byTags.map((m) => m.id)).toEqual(['m-beta']);

      const sorted = await listMemories(vaultDir, {
        status: ['active', 'inbox'],
        sortBy: 'title',
        sortOrder: 'asc',
        offset: 1,
        limit: 2,
      });
      expect(sorted.map((m) => m.id)).toEqual(['m-beta', 'm-gamma']);
    });
  });

  describe('Inbox triage: approve & reject', () => {
    it('approves inbox memory into memories/ and rejects others cleanly', async () => {
      await initVault(vaultDir);

      const candidate1 = await createMemory(vaultDir, {
        id: 'inbox-1',
        title: 'Prefer concise PR reviews',
        content: 'Keep review comments actionable and concise.',
        type: 'preference',
        status: 'inbox',
      });
      const candidate2 = await createMemory(vaultDir, {
        id: 'inbox-2',
        title: 'Noise snippet',
        content: 'Temporary scratch note',
        status: 'inbox',
      });
      const candidate3 = await createMemory(vaultDir, {
        id: 'inbox-3',
        title: 'Archive candidate',
        content: 'Keep for audit',
        status: 'inbox',
      });

      const approved = await approveInboxMemory(vaultDir, candidate1.id, {
        scope: 'work',
        tags: ['code-review'],
      });
      expect(approved.status).toBe('active');
      expect(approved.scope).toBe('work');
      expect(approved.tags).toEqual(['code-review']);
      expect(approved.filePath).toBe('memories/inbox-1.md');
      await expect(fs.stat(path.join(vaultDir, 'inbox/inbox-1.md'))).rejects.toThrow();

      // Approving an already-active memory fails
      await expect(approveInboxMemory(vaultDir, candidate1.id)).rejects.toThrow(
        /not in the inbox/
      );

      // Reject (delete)
      const rejected = await rejectInboxMemory(vaultDir, candidate2.id);
      expect(rejected.deleted).toBe(true);
      expect(await getMemory(vaultDir, candidate2.id)).toBeNull();

      // Reject (archive)
      const archived = await rejectInboxMemory(vaultDir, candidate3.id, { archive: true });
      expect(archived.deleted).toBe(false);
      expect(archived.entry.status).toBe('archived');
      expect(archived.entry.filePath).toBe('memories/inbox-3.md');
    });
  });

  describe('Conflict governance: merge & supersede', () => {
    it('merges content with provenance, unions tags, and archives folded source memory', async () => {
      await initVault(vaultDir);

      const base = await createMemory(vaultDir, {
        id: 'lesson-redis',
        title: 'Redis timeout troubleshooting',
        content: 'Check slowlog and maxclients first.',
        type: 'lesson',
        tags: ['redis'],
      });
      const inboxDup = await createMemory(vaultDir, {
        id: 'inbox-redis-dup',
        title: 'Redis timeout extra detail',
        content: 'Also inspect client-output-buffer-limit.',
        type: 'lesson',
        status: 'inbox',
      });

      const merged = await mergeMemory(vaultDir, {
        targetId: base.id,
        content: 'Also inspect `client-output-buffer-limit` for pubsub spikes.',
        tags: ['pubsub', 'redis'],
        source: {
          connector: 'antigravity',
          ref: 'conv-42',
          title: 'Prod Incident #42',
          ingestedAt: '2026-12-23T01:00:00.000Z',
        },
        sourceMemoryId: inboxDup.id,
      });

      expect(merged.content).toContain('Check slowlog and maxclients first.');
      expect(merged.content).toContain('Merged from antigravity: Prod Incident #42 (conv-42)');
      expect(merged.content).toContain('client-output-buffer-limit');
      expect(merged.tags).toEqual(['redis', 'pubsub']);
      expect(merged.source?.connector).toBe('antigravity');

      const folded = await getMemory(vaultDir, inboxDup.id);
      expect(folded?.status).toBe('archived');
      expect(folded?.supersededBy).toBe(base.id);
    });

    it('supersedes an outdated memory with bidirectional links (new replacement & existing ID)', async () => {
      await initVault(vaultDir);

      const oldDecision = await createMemory(vaultDir, {
        id: 'decision-db-v1',
        title: 'Use JSON files for search',
        content: 'Linear scan over JSON files.',
        type: 'decision',
        scope: 'project:memloom',
        tags: ['search'],
      });

      const { oldEntry, newEntry } = await supersedeMemory(vaultDir, {
        oldId: oldDecision.id,
        replacement: {
          id: 'decision-db-v2',
          title: 'Use SQLite FTS5 + hybrid vector index',
          content: 'Rebuildable SQLite FTS5 index with CJK support and vector RRF.',
        },
        reason: 'Linear JSON scan did not scale past 500 notes',
      });

      expect(oldEntry.status).toBe('superseded');
      expect(oldEntry.supersededBy).toBe('decision-db-v2');
      expect(newEntry.status).toBe('active');
      expect(newEntry.supersedes).toBe('decision-db-v1');
      expect(newEntry.scope).toBe('project:memloom');
      expect(newEntry.type).toBe('decision');
      expect(newEntry.content).toContain('Linear JSON scan did not scale');

      // Verify persisted on disk
      const persistedOld = await getMemory(vaultDir, 'decision-db-v1');
      const persistedNew = await getMemory(vaultDir, 'decision-db-v2');
      expect(persistedOld?.supersededBy).toBe('decision-db-v2');
      expect(persistedNew?.supersedes).toBe('decision-db-v1');

      // Supersede using existing memory ID
      const v3 = await createMemory(vaultDir, {
        id: 'decision-db-v3',
        title: 'Add adaptive hybrid weights',
        content: 'Tune BM25/vector weights per query class.',
        type: 'decision',
      });
      const res2 = await supersedeMemory(vaultDir, {
        oldId: newEntry.id,
        newId: v3.id,
      });
      expect(res2.oldEntry.status).toBe('superseded');
      expect(res2.oldEntry.supersededBy).toBe('decision-db-v3');
      expect(res2.newEntry.supersedes).toBe('decision-db-v2');

      // Self-supersede rejected
      await expect(
        supersedeMemory(vaultDir, { oldId: v3.id, newId: v3.id })
      ).rejects.toThrow(/cannot supersede itself/);
    });
  });

  describe('recordAccess, scanAllVaultFiles, stats, and Vault class', () => {
    it('keeps .md files pure/immutable on recordAccess (CQRS read separation) while returning the entry', async () => {
      await initVault(vaultDir);
      const created = await createMemory(vaultDir, {
        id: 'fact-port',
        title: 'Default HTTP port is 4317',
        content: 'MemLoom Web UI listens on 127.0.0.1:4317 by default.',
        type: 'fact',
      });

      const absPath = path.join(vaultDir, created.filePath);
      const beforeStat = await fs.stat(absPath);
      const beforeRaw = await fs.readFile(absPath, 'utf8');

      const first = await recordAccess(vaultDir, created.id);
      const second = await recordAccess(vaultDir, created.id);
      const afterStat = await fs.stat(absPath);
      const afterRaw = await fs.readFile(absPath, 'utf8');

      expect(first?.id).toBe(created.id);
      expect(second?.id).toBe(created.id);
      expect(second?.updatedAt).toBe(created.updatedAt);
      expect(afterStat.mtimeMs).toBe(beforeStat.mtimeMs);
      expect(afterRaw).toBe(beforeRaw);
      expect(await recordAccess(vaultDir, 'non-existent-id')).toBeNull();
    });

    it('scans hand-authored markdown, reports broken YAML, ignores escaping symlinks, and computes stats', async () => {
      const vault = new Vault(vaultDir);
      await vault.init();

      await vault.create({
        id: 'known-fact',
        title: 'Known Fact',
        content: 'Stored via Vault API.',
        type: 'fact',
        scope: 'global',
      });

      // Hand-authored plain Markdown without frontmatter
      await fs.writeFile(
        path.join(vaultDir, 'memories', 'hand-written.md'),
        '# My Hand Written Note\n\nPlain markdown works cleanly.\n',
        'utf8'
      );

      // Malformed YAML frontmatter file
      await fs.writeFile(
        path.join(vaultDir, 'memories', 'broken.md'),
        '---\n- not-a-mapping\n---\nBody\n',
        'utf8'
      );

      // Symlink pointing outside vault root should be ignored
      const outsideFile = path.join(tmpDir, 'outside-secret.md');
      await fs.writeFile(outsideFile, '# Secret\nShould never be scanned.\n', 'utf8');
      await fs.symlink(outsideFile, path.join(vaultDir, 'memories', 'escape-link.md'));

      const scan = await scanAllVaultFiles(vaultDir);
      expect(scan.entries.map((e) => e.id).sort()).toEqual(['hand-written', 'known-fact']);
      const handWritten = scan.entries.find((e) => e.id === 'hand-written');
      expect(handWritten?.title).toBe('My Hand Written Note');
      expect(handWritten?.type).toBe('note');
      expect(handWritten?.status).toBe('active');
      expect(scan.errors).toHaveLength(1);
      expect(scan.errors[0].filePath).toBe('memories/broken.md');

      const stats = await getVaultStats(vaultDir);
      expect(stats.total).toBe(2);
      expect(stats.byStatus.active).toBe(2);
      expect(stats.byType.fact).toBe(1);
      expect(stats.byType.note).toBe(1);
      expect(stats.scopes.global).toBe(2);
    });

    it('serializes and parses markdown cleanly with CRLF normalization', () => {
      const parsed = parseMemoryMarkdown(
        '---\r\nid: crlf-test\r\ntitle: CRLF Note\r\ntype: lesson\r\nscope: work\r\ntags: a, b\r\nstatus: active\r\nconfidence: 0.8\r\naccessCount: 3\r\n---\r\n\r\nLine 1\r\nLine 2\r\n',
        'memories/crlf-test.md'
      );
      expect(parsed.id).toBe('crlf-test');
      expect(parsed.tags).toEqual(['a', 'b']);
      expect(parsed.content).toBe('Line 1\nLine 2');
      const reserialized = serializeMemoryMarkdown(parsed);
      expect(reserialized).not.toContain('\r\n');
      expect(parseMemoryMarkdown(reserialized, 'memories/crlf-test.md').content).toBe(
        'Line 1\nLine 2'
      );
    });
  });

  describe('v2 bi-temporal fields & trust governance', () => {
    it('persists validFrom, validTo, recordedAt, and trustLevel with backward-compatible defaults', async () => {
      await initVault(vaultDir);

      // Non-fast-path active memory defaults to auto trustLevel unless verified: true is passed
      const direct = await createMemory(vaultDir, {
        id: 'fact-bitemporal-1',
        title: 'Production cluster runs K8s 1.31',
        content: 'Primary production cluster is on Kubernetes 1.31.',
        type: 'fact',
        validFrom: '2026-01-01T00:00:00.000Z',
        recordedAt: '2026-01-02T00:00:00.000Z',
      });
      expect(direct.trustLevel).toBe('auto');
      expect(direct.validFrom).toBe('2026-01-01T00:00:00.000Z');
      expect(direct.recordedAt).toBe('2026-01-02T00:00:00.000Z');
      expect(direct.validTo).toBeUndefined();

      const reloaded = await getMemory(vaultDir, direct.id);
      expect(reloaded).toEqual(direct);

      // Untrusted external clip preserves trustLevel = 'untrusted'
      const clip = await createMemory(vaultDir, {
        id: 'clip-untrusted-1',
        title: 'External Blog Post Clip',
        content: 'Unverified web highlight.',
        type: 'source',
        trustLevel: 'untrusted',
      });
      expect(clip.trustLevel).toBe('untrusted');
      expect((await getMemory(vaultDir, clip.id))?.trustLevel).toBe('untrusted');

      // Legacy v1 Markdown file without v2 fields parses cleanly with backward-compatible defaults
      const legacyMd = [
        '---',
        'id: legacy-v1-note',
        'title: Legacy v1 Note',
        'type: note',
        'scope: global',
        'status: active',
        'confidence: 1',
        'tags: []',
        'createdAt: 2025-06-01T12:00:00.000Z',
        'updatedAt: 2025-06-01T12:00:00.000Z',
        'accessCount: 1',
        '---',
        '',
        'Legacy content from v1.',
        '',
      ].join('\n');
      const legacyParsed = parseMemoryMarkdown(legacyMd, 'memories/legacy-v1-note.md');
      expect(legacyParsed.validFrom).toBe('2025-06-01T12:00:00.000Z');
      expect(legacyParsed.recordedAt).toBe('2025-06-01T12:00:00.000Z');
      expect(legacyParsed.validTo).toBeUndefined();
      expect(legacyParsed.trustLevel).toBe('verified');

      // Invalid trustLevel is rejected
      await expect(
        createMemory(vaultDir, {
          title: 'Bad Trust',
          content: 'Nope',
          trustLevel: 'invalid' as unknown as 'verified',
        })
      ).rejects.toThrow(/Invalid memory trustLevel/);
    });

    it('promotes inbox trustLevel to verified on approveInboxMemory', async () => {
      await initVault(vaultDir);

      const inboxAuto = await createMemory(vaultDir, {
        id: 'inbox-auto-1',
        title: 'Distilled decision',
        content: 'Prefer strict ESLint rules.',
        type: 'decision',
        status: 'inbox',
      });
      expect(inboxAuto.trustLevel).toBe('auto');

      const approved = await approveInboxMemory(vaultDir, inboxAuto.id);
      expect(approved.status).toBe('active');
      expect(approved.trustLevel).toBe('verified');

      const reloaded = await getMemory(vaultDir, inboxAuto.id);
      expect(reloaded?.trustLevel).toBe('verified');

      // Untrusted inbox item also becomes verified when explicitly approved by human
      const inboxUntrusted = await createMemory(vaultDir, {
        id: 'inbox-untrusted-1',
        title: 'External bookmark',
        content: 'Reviewed and verified by user.',
        status: 'inbox',
        trustLevel: 'untrusted',
      });
      const approvedUntrusted = await approveInboxMemory(vaultDir, inboxUntrusted.id);
      expect(approvedUntrusted.trustLevel).toBe('verified');
    });

    it('stamps validTo on superseded entry and validFrom on replacement in supersedeMemory', async () => {
      await initVault(vaultDir);

      const t1 = '2026-01-01T00:00:00.000Z';
      const t2 = '2026-06-01T00:00:00.000Z';

      const oldMem = await createMemory(vaultDir, {
        id: 'pref-pkg-v1',
        title: 'Use npm for monorepos',
        content: 'Use npm workspaces.',
        type: 'preference',
        validFrom: t1,
      });

      const { oldEntry, newEntry } = await supersedeMemory(vaultDir, {
        oldId: oldMem.id,
        effectiveAt: t2,
        replacement: {
          id: 'pref-pkg-v2',
          title: 'Use pnpm for monorepos',
          content: 'Switched to pnpm workspaces for speed.',
        },
      });

      expect(oldEntry.status).toBe('superseded');
      expect(oldEntry.validFrom).toBe(t1);
      expect(oldEntry.validTo).toBe(t2);
      expect(newEntry.validFrom).toBe(t2);
      expect(newEntry.validTo).toBeUndefined();
      expect(newEntry.supersedes).toBe(oldEntry.id);
      expect(oldEntry.supersededBy).toBe(newEntry.id);

      // Update can also clear validTo when explicitly set to empty string
      const reopened = await updateMemory(vaultDir, oldEntry.id, { validTo: '' });
      expect(reopened.validTo).toBeUndefined();
    });

    it('resolves v2 vault paths cleanly via resolveVaultPaths', () => {
      const paths = resolveVaultPaths(vaultDir);
      expect(paths.memoryMdFile).toBe(path.join(path.resolve(vaultDir), 'MEMORY.md'));
      expect(paths.wikiDir).toBe(path.join(path.resolve(vaultDir), 'wiki'));
      expect(paths.dreamStateFile).toBe(
        path.join(path.resolve(vaultDir), '.memloom', 'dream-state.json')
      );
      expect(paths.prefetchSessionsFile).toBe(
        path.join(path.resolve(vaultDir), '.memloom', 'prefetch-sessions.json')
      );
      expect(paths.observationsDir).toBe(
        path.join(path.resolve(vaultDir), '.memloom', 'observations')
      );
    });
  });

  describe('anti-bloat governance: frontmatter, TTL, fast/slow intake, anchors & validation', () => {
    it('round-trips keywords/aliases, verbatim anchors, pinned, expiresAt, and needsReview/reviewReason', async () => {
      await initVault(vaultDir);

      const created = await createMemory(vaultDir, {
        id: 'postmortem-pgbouncer-01',
        title: 'PgBouncer 连接池耗尽故障复盘',
        content: '排查发现 `pool_mode=transaction` 未开启导致连接数飙升至 `max_connections=200` 并触发 `ECONNREFUSED`。',
        type: 'postmortem',
        scope: 'project:billing',
        tags: ['postgres', 'ops'],
        keywords: ['连接池', 'pgbouncer'],
        aliases: ['Connection Pool', '连接池', '数据库连接耗尽'],
        anchors: ['pool_mode=transaction', 'max_connections=200', 'ECONNREFUSED'],
        pinned: true,
        needsReview: true,
        reviewReason: 'User corrected pool_mode default in staging',
      });

      expect(created.type).toBe('postmortem');
      expect(created.status).toBe('active');
      expect(created.trustLevel).toBe('verified');
      expect(created.keywords).toEqual(['连接池', 'pgbouncer', 'Connection Pool', '数据库连接耗尽']);
      expect(created.anchors).toEqual(['pool_mode=transaction', 'max_connections=200', 'ECONNREFUSED']);
      expect(created.pinned).toBe(true);
      expect(created.expiresAt).toBeUndefined();
      expect(created.needsReview).toBe(true);
      expect(created.reviewReason).toBe('User corrected pool_mode default in staging');

      const reloaded = await getMemory(vaultDir, created.id);
      expect(reloaded).toEqual(created);

      // Hand-authored Markdown with YAML `aliases` + `keywords` merges cleanly
      const handMd = [
        '---',
        'id: hand-aliases-test',
        'title: Hand Authored Rule',
        'type: rule',
        'scope: global',
        'status: active',
        'confidence: 1',
        'tags: [k8s]',
        'keywords:',
        '  - CoreDNS',
        '  - 域名解析',
        'aliases: DNS timeout, coredns, 尾点',
        'anchors:',
        '  - ndots:5',
        '  - kubectl describe pod',
        'pinned: true',
        'createdAt: 2026-01-01T00:00:00.000Z',
        'updatedAt: 2026-01-01T00:00:00.000Z',
        'accessCount: 0',
        '---',
        '',
        'Always append trailing dot for external FQDNs.',
        '',
      ].join('\n');
      const parsed = parseMemoryMarkdown(handMd, 'memories/hand-aliases-test.md');
      expect(parsed.keywords).toEqual(['CoreDNS', '域名解析', 'DNS timeout', '尾点']);
      expect(parsed.anchors).toEqual(['ndots:5', 'kubectl describe pod']);
      expect(parsed.pinned).toBe(true);

      // Clearing needsReview, reviewReason, pinned, and setting/clearing ttlDays via updateMemory
      const withTtl = await updateMemory(vaultDir, created.id, {
        pinned: false,
        ttlDays: 7,
        needsReview: false,
      });
      expect(withTtl.pinned).toBeUndefined();
      expect(withTtl.needsReview).toBeUndefined();
      expect(withTtl.reviewReason).toBeUndefined();
      expect(withTtl.expiresAt).toBeDefined();

      const cleared = await updateMemory(vaultDir, created.id, {
        expiresAt: null,
      });
      expect(cleared.expiresAt).toBeUndefined();

      // Scope reclassification via updateMemory (project:<slug> -> global -> project:<other>) persists cleanly
      const promotedGlobal = await updateMemory(vaultDir, created.id, {
        scope: 'global',
      });
      expect(promotedGlobal.scope).toBe('global');
      expect((await getMemory(vaultDir, created.id))?.scope).toBe('global');

      const reboundProject = await updateMemory(vaultDir, created.id, {
        scope: 'project:memloom',
      });
      expect(reboundProject.scope).toBe('project:memloom');
      expect((await getMemory(vaultDir, created.id))?.scope).toBe('project:memloom');
    });

    it('enforces TTL defaults for inbox (21d) and working (14d), pinned immunity, approve clearing, and list filtering', async () => {
      await initVault(vaultDir);

      // Slow-path inbox gets ~21d default expiresAt
      const inboxItem = await createMemory(vaultDir, {
        id: 'inbox-slow-01',
        title: 'Low-confidence auto note',
        content: 'Maybe tune worker concurrency later.',
        type: 'note',
        status: 'inbox',
        confidence: 0.62,
        needsReview: true,
        reviewReason: 'Needs confirmation',
      });
      expect(inboxItem.trustLevel).toBe('auto');
      expect(inboxItem.expiresAt).toBeDefined();
      const inboxDeltaDays =
        (Date.parse(inboxItem.expiresAt!) - Date.parse(inboxItem.createdAt)) /
        86_400_000;
      expect(inboxDeltaDays).toBeGreaterThan(20.9);
      expect(inboxDeltaDays).toBeLessThan(21.1);

      // Approving inbox item clears expiresAt and needsReview/reviewReason
      const approved = await approveInboxMemory(vaultDir, inboxItem.id);
      expect(approved.status).toBe('active');
      expect(approved.trustLevel).toBe('verified');
      expect(approved.expiresAt).toBeUndefined();
      expect(approved.needsReview).toBeUndefined();
      expect(approved.reviewReason).toBeUndefined();

      // Working memory gets ~14d default expiresAt
      const workingItem = await createMemory(vaultDir, {
        id: 'working-ctx-01',
        title: 'Current PR migration checklist',
        content: 'Finish migrating vault tests before Friday.',
        type: 'working',
      });
      expect(workingItem.status).toBe('active');
      expect(workingItem.expiresAt).toBeDefined();
      const workingDeltaDays =
        (Date.parse(workingItem.expiresAt!) - Date.parse(workingItem.createdAt)) /
        86_400_000;
      expect(workingDeltaDays).toBeGreaterThan(13.9);
      expect(workingDeltaDays).toBeLessThan(14.1);

      // Pinned working/inbox items do NOT get default expiresAt and are immune to expiration
      const pinnedWorking = await createMemory(vaultDir, {
        id: 'working-pinned-01',
        title: 'Pinned working scratchpad',
        content: 'Keep until manually unpinned.',
        type: 'working',
        pinned: true,
      });
      expect(pinnedWorking.expiresAt).toBeUndefined();
      expect(isMemoryExpired({ expiresAt: '2020-01-01T00:00:00.000Z', pinned: true })).toBe(false);

      // Expired non-pinned entry excluded when includeExpired: false
      const expiredWorking = await createMemory(vaultDir, {
        id: 'working-expired-01',
        title: 'Old working note',
        content: 'Already expired.',
        type: 'working',
        expiresAt: '2020-01-01T00:00:00.000Z',
      });
      expect(isMemoryExpired(expiredWorking)).toBe(true);

      const nonExpired = await listMemories(vaultDir, { includeExpired: false });
      expect(nonExpired.map((e) => e.id)).not.toContain('working-expired-01');
      expect(nonExpired.map((e) => e.id)).toContain('working-pinned-01');

      const pinnedOnly = await listMemories(vaultDir, { pinned: true });
      expect(pinnedOnly.map((e) => e.id)).toEqual(['working-pinned-01']);

      // Negative cases: invalid expiresAt and invalid ttlDays rejected
      await expect(
        createMemory(vaultDir, {
          title: 'Bad Expiry',
          content: 'Invalid date',
          expiresAt: 'not-a-valid-timestamp',
        })
      ).rejects.toThrow(/Invalid ISO-8601 timestamp/);

      await expect(
        createMemory(vaultDir, {
          title: 'Negative TTL',
          content: 'Invalid ttl',
          ttlDays: -5,
        })
      ).rejects.toThrow(/Invalid ttlDays/);

      await expect(
        updateMemory(vaultDir, workingItem.id, { ttlDays: 0 })
      ).rejects.toThrow(/Invalid ttlDays/);
    });

    it('supports fast/slow intake flags, rule/postmortem/working stats, and verbatim anchor preservation on merge', async () => {
      await initVault(vaultDir);

      // Fast-path: rule & verified:true go straight to active + verified without expiry
      const ruleEntry = await createMemory(vaultDir, {
        id: 'rule-no-secrets',
        title: 'Never commit plaintext secrets',
        content: 'Always use environment variables like `OPENAI_API_KEY` or secret managers.',
        type: 'rule',
      });
      expect(ruleEntry.status).toBe('active');
      expect(ruleEntry.trustLevel).toBe('verified');
      expect(ruleEntry.expiresAt).toBeUndefined();

      const verifiedFact = await createMemory(vaultDir, {
        id: 'fact-verified-01',
        title: 'SQLite WASM version check',
        content: 'Verified runtime runs SQLite 3.55.0 on Node >= 20.11.',
        type: 'fact',
        verified: true,
      });
      expect(verifiedFact.status).toBe('active');
      expect(verifiedFact.trustLevel).toBe('verified');
      expect(verifiedFact.expiresAt).toBeUndefined();

      // Slow-path: verified:false (status omitted) routes to inbox + auto + default expiry
      const unverified = await createMemory(vaultDir, {
        id: 'fact-unverified-01',
        title: 'Tentative port observation',
        content: 'Maybe the staging proxy uses port 8080.',
        type: 'fact',
        verified: false,
      });
      expect(unverified.status).toBe('inbox');
      expect(unverified.trustLevel).toBe('auto');
      expect(unverified.expiresAt).toBeDefined();

      // Valid postmortem passes quality gate into active + verified
      const pmEntry = await createMemory(vaultDir, {
        id: 'postmortem-dns-valid',
        title: 'CoreDNS timeout postmortem',
        content:
          'Symptom: pod DNS lookups hit ETIMEDOUT spikes. Root cause: default `ndots:5` caused search-domain storms. Fix: set `ndots:2` and verified via `kubectl exec -it pod -- dig example.com.`.',
        type: 'postmortem',
        keywords: ['CoreDNS', '域名解析'],
        anchors: ['ndots:5', 'ETIMEDOUT'],
      });
      expect(pmEntry.status).toBe('active');
      expect(pmEntry.trustLevel).toBe('verified');

      // Merge unions keywords and preserves ALL anchors verbatim on mutable Track 2 target
      const target = await createMemory(vaultDir, {
        id: 'lesson-dns-base',
        title: 'CoreDNS timeout lesson',
        content: 'Pod default `ndots:5` caused lookup storms.',
        type: 'lesson',
        keywords: ['CoreDNS', '域名解析'],
        anchors: ['ndots:5', 'ETIMEDOUT'],
      });
      const sourceMem = await createMemory(vaultDir, {
        id: 'inbox-dns-extra',
        title: 'CoreDNS verification command',
        content: 'Run `kubectl exec -it pod -- dig example.com.` to verify.',
        type: 'lesson',
        status: 'inbox',
        keywords: ['DNS timeout', 'coredns'],
        anchors: ['kubectl exec -it pod -- dig example.com.', 'ndots:5'],
      });

      const merged = await mergeMemory(vaultDir, {
        targetId: target.id,
        sourceMemoryId: sourceMem.id,
        content: 'Also verify `single-request-reopen` option on Alpine >= 3.18.',
        keywords: ['FQDN'],
        anchors: ['single-request-reopen', 'Alpine >= 3.18'],
      });
      expect(merged.keywords).toEqual(['CoreDNS', '域名解析', 'DNS timeout', 'FQDN']);
      expect(merged.anchors).toEqual([
        'ndots:5',
        'ETIMEDOUT',
        'kubectl exec -it pod -- dig example.com.',
        'single-request-reopen',
        'Alpine >= 3.18',
      ]);

      const stats = await getVaultStats(vaultDir);
      expect(stats.byType.rule).toBe(1);
      expect(stats.byType.postmortem).toBe(1);
    });

    it('auto-extracts bilingual keywords and verbatim hard anchors when omitted (without leaking secrets)', async () => {
      await initVault(vaultDir);

      const auto = await createMemory(vaultDir, {
        id: 'auto-extract-01',
        title: 'Kubernetes Pod OOMKilled 排障记录',
        content:
          '线上容器出现 OOMKilled (exit code 137)，先运行 `kubectl describe pod api-0` 并检查 `GOMEMLIMIT=512MiB`（要求 Node >= 20.11，禁止泄露 sk-live-99998888777766665555）。',
        type: 'postmortem',
      });

      expect(auto.keywords).toBeDefined();
      expect(auto.keywords!.length).toBeGreaterThanOrEqual(4);
      expect(auto.keywords!.length).toBeLessThanOrEqual(8);
      // Should bridge ZH + EN synonyms
      const kwLower = auto.keywords!.map((k) => k.toLowerCase());
      expect(kwLower.some((k) => k === 'oom' || k === 'oomkilled' || k === '内存溢出')).toBe(true);
      expect(kwLower.some((k) => k === 'kubernetes' || k === 'k8s' || k === '容器')).toBe(true);

      expect(auto.anchors).toBeDefined();
      expect(auto.anchors).toContain('kubectl describe pod api-0');
      expect(auto.anchors).toContain('GOMEMLIMIT=512MiB');
      expect(auto.anchors).toContain('OOMKilled');
      expect(auto.anchors!.some((a) => /exit code 137/i.test(a))).toBe(true);
      expect(auto.anchors!.some((a) => /Node >= 20\.11/i.test(a))).toBe(true);
      // Secrets must never appear in anchors or keywords
      expect(JSON.stringify(auto.anchors)).not.toContain('sk-live-99998888777766665555');
      expect(JSON.stringify(auto.keywords)).not.toContain('sk-live-99998888777766665555');

      // Explicit empty arrays suppress auto-extraction
      const explicitEmpty = await createMemory(vaultDir, {
        id: 'explicit-empty-01',
        title: 'OOMKilled manual override',
        content: 'Run `kubectl describe pod foo`.',
        keywords: [],
        anchors: [],
      });
      expect(explicitEmpty.keywords).toBeUndefined();
      expect(explicitEmpty.anchors).toBeUndefined();

      // Direct extractor helper checks
      const kws = extractBilingualKeywords('PgBouncer 连接池超时', 'PostgreSQL timeout');
      expect(kws.some((k) => k === '连接池' || k === 'connection pool')).toBe(true);
      const ancs = extractHardAnchors('SQLite WAL', 'Run `PRAGMA wal_checkpoint(PASSIVE)` on SQLite 3.55.0');
      expect(ancs).toContain('PRAGMA wal_checkpoint(PASSIVE)');
      expect(ancs.some((a) => /SQLite 3\.55\.0/i.test(a))).toBe(true);
    });

    it('validates canonical frontmatter positively and catches malformed/invalid frontmatter negatively', async () => {
      await initVault(vaultDir);
      const validEntry = await createMemory(vaultDir, {
        id: 'valid-fm-01',
        title: 'Valid Governance Entry',
        content: 'Everything conforms to schema.',
        type: 'rule',
        keywords: ['governance', '规范'],
        anchors: ['maxTokens=1500'],
        pinned: true,
      });

      const okObj = validateMemoryFrontmatter(validEntry);
      expect(okObj).toEqual({ valid: true, errors: [] });

      const rawValid = serializeMemoryMarkdown(validEntry);
      const okRaw = validateMemoryFrontmatter(rawValid);
      expect(okRaw).toEqual({ valid: true, errors: [] });

      // Negative 1: missing delimiters
      const noDelim = validateMemoryFrontmatter('# Plain markdown without frontmatter');
      expect(noDelim.valid).toBe(false);
      expect(noDelim.errors[0]).toMatch(/Missing YAML frontmatter/i);

      // Negative 2: malformed YAML syntax
      const badYaml = validateMemoryFrontmatter('---\ntitle: [unclosed\n---\nBody');
      expect(badYaml.valid).toBe(false);
      expect(badYaml.errors[0]).toMatch(/Invalid YAML syntax/i);

      // Negative 3: multiple schema violations on an object
      const badObj = validateMemoryFrontmatter({
        id: '../escape',
        title: '',
        type: 'bogus-type',
        status: 'bogus-status',
        scope: '',
        confidence: 2.5,
        tags: 'not-an-array',
        createdAt: 'not-a-date',
        updatedAt: 'also-bad',
        expiresAt: 'invalid-expiry',
        trustLevel: 'root',
        accessCount: -1,
        supersedes: '../escape',
        pinned: 'yes',
        needsReview: 1,
        anchors: ['valid', ''],
        source: { connector: '', ref: '', ingestedAt: 'bad' },
      });
      expect(badObj.valid).toBe(false);
      expect(badObj.errors.length).toBeGreaterThanOrEqual(10);
      expect(badObj.errors.some((e) => e.includes('"type"'))).toBe(true);
      expect(badObj.errors.some((e) => e.includes('"status"'))).toBe(true);
      expect(badObj.errors.some((e) => e.includes('"expiresAt"'))).toBe(true);
      expect(badObj.errors.some((e) => e.includes('"pinned"'))).toBe(true);
      expect(badObj.errors.some((e) => e.includes('"anchors"'))).toBe(true);
    });

    it('handles YAML special characters in anchors/keywords, BOM/trailing delimiter spaces, V8 Date.parse quirks, self-loops, and pinned merge propagation', async () => {
      await initVault(vaultDir);

      // 1. YAML special chars in anchors & keywords survive round-trip verbatim
      const specialAnchors = [
        'kubectl patch svc api -p \'{"spec":{"type":"NodePort"}}\'',
        'error: "connection reset": peer #42 [retry]',
        '---',
        'ndots:5',
      ];
      const specialKeywords = [
        'key: value',
        '"quoted"',
        '连接池，超时',
      ];
      const special = await createMemory(vaultDir, {
        id: 'yaml-special-01',
        title: 'YAML Special Characters Round-Trip',
        content: 'Verify special YAML characters serialize and parse cleanly.',
        type: 'rule',
        keywords: specialKeywords,
        anchors: specialAnchors,
      });
      const reloadedSpecial = await getMemory(vaultDir, special.id);
      expect(reloadedSpecial?.anchors).toEqual(specialAnchors);
      expect(reloadedSpecial?.keywords).toEqual(specialKeywords);
      expect(
        validateMemoryFrontmatter(serializeMemoryMarkdown(special)).valid
      ).toBe(true);

      // 2. UTF-8 BOM, trailing spaces on `---`, Chinese comma in `aliases`, and garbage `expiresAt`
      const bomMd = [
        '\uFEFF---   ',
        'id: bom-test-01',
        'title: BOM & Chinese Comma Aliases',
        'type: note',
        'scope: global',
        'status: active',
        'confidence: 1',
        'tags: []',
        'aliases: 域名解析，连接池, DNS timeout',
        'expiresAt: maybe 2026',
        'createdAt: 2026-01-01T00:00:00.000Z',
        'updatedAt: 2026-01-01T00:00:00.000Z',
        'accessCount: 0',
        '---  ',
        '',
        'Body after BOM.',
      ].join('\n');
      const parsedBom = parseMemoryMarkdown(bomMd, 'memories/bom-test-01.md');
      expect(parsedBom.keywords).toEqual(['域名解析', '连接池', 'DNS timeout']);
      // Garbage V8-parseable date ("maybe 2026") must NOT pass into expiresAt
      expect(parsedBom.expiresAt).toBeUndefined();
      // And strict validator MUST reject "maybe 2026" on raw markdown
      const bomValidation = validateMemoryFrontmatter(bomMd);
      expect(bomValidation.valid).toBe(false);
      expect(bomValidation.errors.some((e) => e.includes('"expiresAt"'))).toBe(true);

      // 3. V8 Date.parse quirks ("foo 1", "1234") rejected by createMemory & updateMemory
      await expect(
        createMemory(vaultDir, {
          title: 'V8 Date Quirk',
          content: 'Should reject non-ISO date',
          expiresAt: 'foo 1',
        })
      ).rejects.toThrow(/Invalid ISO-8601 timestamp/);

      await expect(
        createMemory(vaultDir, {
          title: 'V8 Numeric Date Quirk',
          content: 'Should reject bare year',
          validFrom: '2026',
        })
      ).rejects.toThrow(/Invalid ISO-8601 timestamp/);

      // 4. Self-referencing supersedes/supersededBy rejected on createMemory & updateMemory
      await expect(
        createMemory(vaultDir, {
          id: 'self-loop-01',
          title: 'Self Loop',
          content: 'Cannot supersede itself',
          supersedes: 'self-loop-01',
        })
      ).rejects.toThrow(/cannot supersede itself/);

      await expect(
        updateMemory(vaultDir, special.id, { supersedes: special.id })
      ).rejects.toThrow(/cannot supersede itself/);

      await expect(
        updateMemory(vaultDir, special.id, { supersededBy: special.id })
      ).rejects.toThrow(/cannot be superseded by itself/);

      // 5. Multiline anchor rejected by validateMemoryFrontmatter
      const multilineRes = validateMemoryFrontmatter({
        ...special,
        anchors: ['line1\nline2'],
      });
      expect(multilineRes.valid).toBe(false);
      expect(multilineRes.errors.some((e) => e.includes('"anchors"'))).toBe(true);

      // 6. Redacted secrets must never leak "redacted" token into auto-extracted keywords
      const secretNote = await createMemory(vaultDir, {
        id: 'secret-kw-check',
        title: 'API key rule',
        content: 'Never commit sk-live-11112222333344445555 into repo.',
      });
      expect(
        (secretNote.keywords ?? []).some((k) => /redacted/i.test(k))
      ).toBe(false);

      // 7. mergeMemory propagates pinned:true from sourceMemoryId and skips anchors from superseded source
      const unpinnedTarget = await createMemory(vaultDir, {
        id: 'merge-target-unpinned',
        title: 'Target Memory',
        content: 'Base content.',
        type: 'note',
        anchors: ['base-anchor'],
      });
      const pinnedSource = await createMemory(vaultDir, {
        id: 'merge-source-pinned',
        title: 'Pinned Source',
        content: 'Important pinned fact.',
        type: 'note',
        status: 'inbox',
        pinned: true,
        anchors: ['pinned-anchor'],
      });
      const mergedPinned = await mergeMemory(vaultDir, {
        targetId: unpinnedTarget.id,
        sourceMemoryId: pinnedSource.id,
        content: 'Folded details.',
      });
      expect(mergedPinned.pinned).toBe(true);
      expect(mergedPinned.anchors).toContain('base-anchor');
      expect(mergedPinned.anchors).toContain('pinned-anchor');

      const unpinnedTarget2 = await createMemory(vaultDir, {
        id: 'merge-target-unpinned-2',
        title: 'Target Memory 2',
        content: 'Base content 2.',
        type: 'note',
        anchors: ['base-anchor'],
      });
      const supersededSource = await createMemory(vaultDir, {
        id: 'merge-source-superseded',
        title: 'Old Superseded Source',
        content: 'Outdated.',
        status: 'superseded',
        anchors: ['stale-obsolete-anchor'],
      });
      const mergedAfterSuperseded = await mergeMemory(vaultDir, {
        targetId: unpinnedTarget2.id,
        sourceMemoryId: supersededSource.id,
        content: 'Additional note.',
      });
      expect(mergedAfterSuperseded.anchors).not.toContain('stale-obsolete-anchor');
    });
  });
});
