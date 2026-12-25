import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { ResourceUpdatedNotificationSchema } from '@modelcontextprotocol/sdk/types.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  SUPPORTED_METHODS,
  callDaemonRpcStrict,
  tryDaemonPing,
} from '../src/daemon/index.js';
import {
  createMemLoomMcpServer,
  startMcpStdioServer,
} from '../src/mcp/server.js';
import { buildInboxWithSimilar } from '../src/mcp/tools/shared.js';
import { MemLoomEngine } from '../src/service.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

const tempDirs: string[] = [];

function createTempDir(prefix = 'memloom-snr-mcp-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function parseMcpTextJson<T = any>(result: any): T {
  const text = result?.content?.[0]?.text;
  if (typeof text !== 'string') {
    throw new Error(`Expected text content in MCP result: ${JSON.stringify(result)}`);
  }
  return JSON.parse(text) as T;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('SNR MCP & Daemon Upgrades (Deliverables 1-4)', () => {
  describe('1. Single-Owner Daemon RPCs, Leader/Follower Proxy & External Mount Watcher', () => {
    it('supports all read and write MCP RPC methods on MemLoomDaemonServer', async () => {
      const expectedMethods = [
        'ping',
        'prefetch',
        'search',
        'get',
        'list',
        'catalog',
        'index',
        'timeline',
        'stats',
        'health',
        'sync',
        'save',
        'update',
        'merge',
        'supersede',
        'triage',
        'approve',
        'reject',
        'delete',
        'flagReview',
        'ingest',
        'dream',
        'resetDreamCircuit',
        'listInbox',
        'readMemoryMd',
        'opsIndex',
        'listCuratedOps',
        'shutdown',
      ] as const;
      for (const m of expectedMethods) {
        expect(SUPPORTED_METHODS.has(m)).toBe(true);
      }

      const vaultDir = createTempDir('memloom-daemon-rw-');
      const engine = new MemLoomEngine({ vaultPath: vaultDir, idleCloseMs: 0 });
      await engine.init();
      try {
        const discovery = await engine.startDaemon({
          transport: 'tcp',
          watchVault: false,
        });

        const ping = await tryDaemonPing(vaultDir, 2_000);
        expect(ping?.ok).toBe(true);
        expect(ping?.pid).toBe(process.pid);

        // save (postmortem)
        const saved = await callDaemonRpcStrict<{ entry: { id: string; title: string } }>(
          vaultDir,
          'save',
          {
            input: {
              id: 'pm-l076',
              title: 'ECI Missed image cache troubleshooting',
              content:
                '## 现象\n[eci.imagecache]Missed image cache.\n## 根因\nImage tag mismatch.\n## 处理\nPin exact digest.',
              type: 'postmortem',
              scope: 'global',
              anchors: ['[eci.imagecache]Missed image cache.'],
              trustLevel: 'verified',
            },
          },
          { discovery }
        );
        expect(saved.entry.id).toBe('pm-l076');

        // opsIndex + listCuratedOps
        const opsMd = await callDaemonRpcStrict<string>(
          vaultDir,
          'opsIndex',
          {},
          { discovery }
        );
        expect(opsMd).toContain('pm-l076');
        expect(opsMd).toContain('[eci.imagecache]Missed image cache.');

        const curated = await callDaemonRpcStrict<Array<{ id: string }>>(
          vaultDir,
          'listCuratedOps',
          { limit: 50 },
          { discovery }
        );
        expect(curated.map((c) => c.id)).toContain('pm-l076');

        // update + flagReview + merge + supersede + inbox triage + delete
        const updated = await callDaemonRpcStrict<{ title: string }>(
          vaultDir,
          'update',
          { id: 'pm-l076', patch: { title: 'ECI Missed image cache (verified)' } },
          { discovery }
        );
        expect(updated.title).toBe('ECI Missed image cache (verified)');

        const flagged = await callDaemonRpcStrict<{ needsReview: boolean }>(
          vaultDir,
          'flagReview',
          { id: 'pm-l076', reason: 'Verify new ACK version' },
          { discovery }
        );
        expect(flagged.needsReview).toBe(true);

        // Inbox save -> listInbox -> triage approve
        await callDaemonRpcStrict(
          vaultDir,
          'save',
          {
            input: {
              id: 'inbox-rpc-1',
              title: 'Pending daemon candidate',
              content: 'Candidate note staged in inbox.',
              type: 'note',
              status: 'inbox',
            },
          },
          { discovery }
        );
        const inboxList = await callDaemonRpcStrict<Array<{ id: string }>>(
          vaultDir,
          'listInbox',
          { limit: 10 },
          { discovery }
        );
        expect(inboxList.map((i) => i.id)).toContain('inbox-rpc-1');

        const triaged = await callDaemonRpcStrict<{
          action: string;
          memory: { id: string; status: string };
        }>(
          vaultDir,
          'triage',
          { id: 'inbox-rpc-1', action: 'approve' },
          { discovery }
        );
        expect(triaged.action).toBe('approved');
        expect(triaged.memory.status).toBe('active');

        const merged = await callDaemonRpcStrict<{ id: string; content: string }>(
          vaultDir,
          'merge',
          { targetId: 'inbox-rpc-1', content: 'Extra verified detail.' },
          { discovery }
        );
        expect(merged.content).toContain('Extra verified detail.');

        const superseded = await callDaemonRpcStrict<{
          oldEntry: { status: string };
          newEntry: { id: string; supersedes: string };
        }>(
          vaultDir,
          'supersede',
          {
            oldId: 'inbox-rpc-1',
            replacement: {
              id: 'inbox-rpc-2',
              title: 'Replacement note',
              content: 'New authoritative note.',
            },
          },
          { discovery }
        );
        expect(superseded.oldEntry.status).toBe('superseded');
        expect(superseded.newEntry.supersedes).toBe('inbox-rpc-1');

        const dreamReport = await callDaemonRpcStrict<{ skipped?: boolean }>(
          vaultDir,
          'dream',
          { dryRun: true, force: true, ruleOnly: true },
          { discovery }
        );
        expect(dreamReport).toBeTruthy();

        const deleted = await callDaemonRpcStrict<boolean>(
          vaultDir,
          'delete',
          { id: 'inbox-rpc-2' },
          { discovery }
        );
        expect(deleted).toBe(true);
      } finally {
        await engine.stopDaemon();
        engine.close();
      }
    });

    it('elects leader first, then runs second MCP server as thin proxy follower without opening SQLite', async () => {
      const vaultDir = createTempDir('memloom-leader-follower-');
      const [leaderClientTx, leaderServerTx] = InMemoryTransport.createLinkedPair();
      const [followerClientTx, followerServerTx] = InMemoryTransport.createLinkedPair();

      const leader = await startMcpStdioServer({
        vaultPath: vaultDir,
        enableDaemon: true,
        daemonOptions: { transport: 'tcp', watchVault: false },
        transport: leaderServerTx,
        registerSignalHandlers: false,
      });

      const follower = await startMcpStdioServer({
        vaultPath: vaultDir,
        enableDaemon: true,
        transport: followerServerTx,
        registerSignalHandlers: false,
      });

      const leaderClient = new Client({ name: 'leader-test', version: '1.0.0' });
      const followerClient = new Client({ name: 'follower-test', version: '1.0.0' });

      try {
        expect(leader.role).toBe('leader');
        expect(leader.engine.isOpen).toBe(true);
        expect(leader.daemonInfo).not.toBeNull();

        expect(follower.role).toBe('follower');
        expect(follower.engine.isOpen).toBe(false); // Follower NEVER opened SQLite!
        expect(follower.daemonInfo?.token).toBe(leader.daemonInfo?.token);

        await leaderClient.connect(leaderClientTx);
        await followerClient.connect(followerClientTx);

        // Write via follower -> persisted by sole leader -> readable by both
        const saveRes = await followerClient.callTool({
          name: 'memory_save',
          arguments: {
            title: 'Leader/Follower HTTP 499 fix',
            content:
              '## 现象\nHTTP 499 client closed request.\n## 根因\nDownstream timeout.\n## 处理\nAlign ALB timeout.',
            type: 'postmortem',
            scope: 'global',
            anchors: ['HTTP 499'],
            verified: true,
          },
        });
        const savedPayload = parseMcpTextJson<{ memory: { id: string } }>(saveRes);
        const savedId = savedPayload.memory.id;

        const searchRes = await followerClient.callTool({
          name: 'memory_search',
          arguments: { query: 'HTTP 499' },
        });
        const searchStructured = (searchRes as any).structuredContent;
        expect(searchStructured.count).toBeGreaterThanOrEqual(1);
        expect(searchStructured.results[0].id).toBe(savedId);

        const opsIndexRes = await followerClient.readResource({
          uri: 'memloom://ops-index',
        });
        expect((opsIndexRes.contents[0] as any).text).toContain(savedId);

        const memRes = await followerClient.readResource({
          uri: `memloom://memory/${encodeURIComponent(savedId)}`,
        });
        expect((memRes.contents[0] as any).text).toContain('HTTP 499 client closed request.');
      } finally {
        await followerClient.close().catch(() => {});
        await leaderClient.close().catch(() => {});
        await follower.server.close().catch(() => {});
        await leader.server.close().catch(() => {});
        await leader.engine.stopDaemon();
        leader.engine.close();
      }
    });

    it('debounces external read-only mount watcher events and emits resource update callbacks', async () => {
      const vaultDir = createTempDir('memloom-ext-watch-vault-');
      const mountDir = createTempDir('memloom-ext-mount-');
      const engine = new MemLoomEngine({ vaultPath: vaultDir, idleCloseMs: 0 });
      await engine.init();

      const notified: string[][] = [];
      try {
        await engine.startDaemon({
          transport: 'tcp',
          watchVault: false,
          externalWatchPaths: [mountDir],
          externalWatchDebounceMs: 100,
          onResourceUpdated: (uris) => {
            notified.push(uris);
          },
        });

        // Burst 3 rapid writes -> should coalesce into debounced notification
        fs.writeFileSync(path.join(mountDir, 'L099.md'), '# L099 v1\n', 'utf8');
        fs.writeFileSync(path.join(mountDir, 'L099.md'), '# L099 v2\n', 'utf8');
        fs.writeFileSync(path.join(mountDir, 'L099.md'), '# L099 v3\n', 'utf8');

        await new Promise((r) => setTimeout(r, 350));
        expect(notified.length).toBeGreaterThanOrEqual(1);
        expect(notified.flat()).toContain('memloom://ops-index');
      } finally {
        await engine.stopDaemon();
        engine.close();
      }
    });
  });

  describe('2. MCP SDK v1.29.0 Resources, Subscriptions, ToolAnnotations & outputSchema', () => {
    it('exposes memloom://ops-index (compiled + fallback), memloom://memory/{id} template (list + complete), resources/subscribe, ToolAnnotations on all 16 tools, and structuredContent on read tools', async () => {
      const vaultDir = createTempDir('memloom-mcp-v129-');
      const engine = new MemLoomEngine({ vaultPath: vaultDir, idleCloseMs: 0 });
      await engine.init();

      await engine.save({
        id: 'pm-l042',
        title: 'pg_dump restrict directive restore error',
        summary: 'Strip \\restrict when restoring pg_dump 17 output on older psql',
        content:
          '## 现象\npsql fails on `\\restrict` meta-command.\n## 根因\npg_dump 17.6 emits \\restrict.\n## 处理\nUpgrade psql or strip line.',
        type: 'postmortem',
        scope: 'global',
        anchors: ['\\restrict', 'pg_dump'],
        trustLevel: 'verified',
      });
      await engine.save({
        id: 'rule-k8s-prod',
        title: 'Never apply unverified kubectl delete in prod',
        summary: 'Always dry-run before mutating prod K8s',
        content: 'Run `kubectl --dry-run=server` before deleting production objects.',
        type: 'rule',
        scope: 'global',
        anchors: ['kubectl --dry-run=server'],
        trustLevel: 'verified',
      });
      // Non-ops preference should NOT appear in ops-index or memloom://memory/{id} curated list
      await engine.save({
        id: 'pref-dark-mode',
        title: 'Prefer dark theme in IDE',
        content: 'Use dark mode everywhere.',
        type: 'preference',
        scope: 'global',
        trustLevel: 'verified',
      });

      const server = createMemLoomMcpServer(engine);
      const client = new Client({ name: 'snr-spec-client', version: '1.0.0' });
      const [clientTx, serverTx] = InMemoryTransport.createLinkedPair();

      const updatedNotifications: string[] = [];
      client.setNotificationHandler(
        ResourceUpdatedNotificationSchema,
        async (notification) => {
          updatedNotifications.push(notification.params.uri);
        }
      );

      try {
        await server.connect(serverTx);
        await client.connect(clientTx);

        // 1. Capabilities include resources.subscribe & listChanged
        const caps = client.getServerCapabilities();
        expect(caps?.resources?.subscribe).toBe(true);
        expect(caps?.resources?.listChanged).toBe(true);

        // 2. memloom://ops-index dynamic fallback (no wiki/ops-index.md yet)
        const fallbackOps = await client.readResource({ uri: 'memloom://ops-index' });
        const fallbackText = (fallbackOps.contents[0] as any).text as string;
        expect(fallbackText).toContain('pm-l042');
        expect(fallbackText).toContain('rule-k8s-prod');
        expect(fallbackText).not.toContain('pref-dark-mode');
        expect(Buffer.byteLength(fallbackText, 'utf8')).toBeLessThanOrEqual(40 * 1024);

        // 3. memloom://ops-index prefers compiled <vault>/wiki/ops-index.md when present
        fs.mkdirSync(engine.vault.paths.wikiDir, { recursive: true });
        fs.writeFileSync(
          path.join(engine.vault.paths.wikiDir, 'ops-index.md'),
          '# Compiled Ops Index\n\n| ID | Symptom | Env | Path |\n|---|---|---|---|\n| `pm-l042` | compiled-marker | prod | entries/L042.md |\n',
          'utf8'
        );
        const compiledOps = await client.readResource({ uri: 'memloom://ops-index' });
        expect((compiledOps.contents[0] as any).text).toContain('compiled-marker');

        // 4. ResourceTemplate memloom://memory/{id}: list + complete + read
        const { resourceTemplates } = await client.listResourceTemplates();
        expect(
          resourceTemplates.some((t) => t.uriTemplate === 'memloom://memory/{id}')
        ).toBe(true);

        const { resources } = await client.listResources();
        const uris = resources.map((r) => r.uri);
        expect(uris).toContain('memloom://ops-index');
        expect(uris).toContain('memloom://memory/pm-l042');
        expect(uris).toContain('memloom://memory/rule-k8s-prod');
        expect(uris).not.toContain('memloom://memory/pref-dark-mode');

        const compPrefix = await client.complete({
          ref: { type: 'ref/resource', uri: 'memloom://memory/{id}' },
          argument: { name: 'id', value: 'pm-l' },
        });
        expect(compPrefix.completion.values).toContain('pm-l042');

        const compShort = await client.complete({
          ref: { type: 'ref/resource', uri: 'memloom://memory/{id}' },
          argument: { name: 'id', value: 'l0' },
        });
        expect(compShort.completion.values).toContain('pm-l042');

        const memEntry = await client.readResource({
          uri: 'memloom://memory/pm-l042',
        });
        expect((memEntry.contents[0] as any).text).toContain('\\restrict');

        // 5. Subscribe / notifyResourceUpdated / Unsubscribe
        await client.subscribeResource({ uri: 'memloom://ops-index' });
        expect(server.subscribedUris.has('memloom://ops-index')).toBe(true);
        await server.notifyResourceUpdated('memloom://ops-index');
        await new Promise((r) => setTimeout(r, 30));
        expect(updatedNotifications).toEqual(['memloom://ops-index']);

        await client.unsubscribeResource({ uri: 'memloom://ops-index' });
        expect(server.subscribedUris.has('memloom://ops-index')).toBe(false);
        await server.notifyResourceUpdated('memloom://ops-index');
        await new Promise((r) => setTimeout(r, 30));
        expect(updatedNotifications).toEqual(['memloom://ops-index']); // no second notification

        // 6. All 16 model-facing memory_* tools declare ToolAnnotations
        const { tools } = await client.listTools();
        const memoryTools = tools.filter((t) => t.name.startsWith('memory_'));
        expect(memoryTools).toHaveLength(16);
        for (const tool of memoryTools) {
          expect(tool.annotations, `Missing annotations on ${tool.name}`).toBeDefined();
          expect(typeof tool.annotations?.readOnlyHint).toBe('boolean');
          expect(typeof tool.annotations?.destructiveHint).toBe('boolean');
          expect(typeof tool.annotations?.idempotentHint).toBe('boolean');
          expect(typeof tool.annotations?.openWorldHint).toBe('boolean');
        }

        // Verify outputSchema on the 4 high-frequency read tools
        for (const toolName of [
          'memory_search',
          'memory_index',
          'memory_get',
          'memory_stats',
        ]) {
          const t = memoryTools.find((item) => item.name === toolName);
          expect(t?.outputSchema, `Missing outputSchema on ${toolName}`).toBeDefined();
        }

        // Verify structuredContent + text content on all 4 high-frequency read tools
        const idxRes = (await client.callTool({
          name: 'memory_index',
          arguments: { limit: 10 },
        })) as any;
        expect(idxRes.structuredContent.count).toBe(3);
        expect(parseMcpTextJson<any>(idxRes).count).toBe(3);

        const srchRes = (await client.callTool({
          name: 'memory_search',
          arguments: { query: 'pg_dump' },
        })) as any;
        expect(srchRes.structuredContent.count).toBeGreaterThanOrEqual(1);
        expect(srchRes.structuredContent.results[0].id).toBe('pm-l042');

        const getRes = (await client.callTool({
          name: 'memory_get',
          arguments: { id: 'pm-l042' },
        })) as any;
        expect(getRes.structuredContent.memory.id).toBe('pm-l042');

        const statsRes = (await client.callTool({
          name: 'memory_stats',
          arguments: {},
        })) as any;
        expect(statsRes.structuredContent.active).toBe(3);
        expect(statsRes.structuredContent.vaultDir).toBe(vaultDir);
      } finally {
        await client.close().catch(() => {});
        await server.close().catch(() => {});
        engine.close();
      }
    });
  });

  describe('3. Pre-Write Duplicate Protection, Custom Noise Patterns, Batch Approve & memory_ingest Params', () => {
    it('enforces exact normalized SHA-256 and >=0.90 duplicate protection in engine.save()', async () => {
      const vaultDir = createTempDir('memloom-dup-guard-');
      const engine = new MemLoomEngine({ vaultPath: vaultDir, idleCloseMs: 0 });
      await engine.init();
      try {
        const original = await engine.save({
          id: 'note-orig',
          title: 'Original Redis Timeout Note',
          content: 'Set Redis connectTimeout to 3000ms and enable keepalive.\n\nVerify with redis-cli ping.',
          type: 'note',
          scope: 'global',
        });
        expect(original.duplicateWarning).toBeUndefined();

        // Exact normalized body match (CRLF + trailing whitespace + extra blank lines)
        const skipped = await engine.save({
          title: 'Different Title Same Body',
          content:
            'Set Redis connectTimeout to 3000ms and enable keepalive.   \r\n\r\n\r\nVerify with redis-cli ping.  ',
          type: 'note',
          scope: 'global',
          onDuplicate: 'skip',
        });
        expect(skipped.skippedDuplicate).toBe(true);
        expect(skipped.entry.id).toBe('note-orig');
        expect(skipped.duplicateWarning).toContain('Duplicate detected');

        // Default onDuplicate: 'warn' creates with strong duplicateWarning
        const warned = await engine.save({
          title: 'Warned Copy',
          content: 'Set Redis connectTimeout to 3000ms and enable keepalive.\n\nVerify with redis-cli ping.',
          type: 'note',
          scope: 'global',
        });
        expect(warned.skippedDuplicate).toBeUndefined();
        expect(warned.entry.id).not.toBe('note-orig');
        expect(warned.duplicateWarning).toContain('Duplicate detected');

        // force: true bypasses duplicate warning & skip
        const forced = await engine.save({
          title: 'Forced Copy',
          content: 'Set Redis connectTimeout to 3000ms and enable keepalive.\n\nVerify with redis-cli ping.',
          type: 'note',
          scope: 'global',
          onDuplicate: 'skip',
          force: true,
        });
        expect(forced.skippedDuplicate).toBeUndefined();
        expect(forced.duplicateWarning).toBeUndefined();
      } finally {
        engine.close();
      }
    });

    it('wires distiller.customNoisePatterns + analyzedBy badges in buildInboxWithSimilar and keeps bulk-approved inbox items at trustLevel: auto', async () => {
      const vaultDir = createTempDir('memloom-triage-batch-');
      const engine = new MemLoomEngine({ vaultPath: vaultDir, idleCloseMs: 0 });
      await engine.init();

      // Inject customNoisePatterns into config.json (// @contract: src/types.ts)
      const cfgPath = engine.vault.paths.configFile;
      const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
      cfg.distiller = {
        ...cfg.distiller,
        customNoisePatterns: ['INTERNAL_STANDUP_NOISE_TOKEN'],
      };
      fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2), 'utf8');
      await engine.refreshConfigIfChanged();

      await engine.save({
        id: 'inbox-custom-noise',
        title: 'Standup note',
        content: 'INTERNAL_STANDUP_NOISE_TOKEN architecture decision note for testing custom noise',
        type: 'decision',
        status: 'inbox',
      });
      await engine.save({
        id: 'inbox-bulk-1',
        title: 'Bulk item 1',
        content: 'Always pin Go toolchain version in CI workflow.',
        type: 'fact',
        status: 'inbox',
      });
      await engine.save({
        id: 'inbox-bulk-2',
        title: 'Bulk item 2',
        content: 'Always run go test -race before release.',
        type: 'fact',
        status: 'inbox',
      });

      const server = createMemLoomMcpServer(engine);
      const client = new Client({ name: 'triage-client', version: '1.0.0' });
      const [clientTx, serverTx] = InMemoryTransport.createLinkedPair();

      try {
        const evalRes = await buildInboxWithSimilar(engine, {
          force: true,
          useLlm: false,
        });
        expect(evalRes.summary.analyzedBy).toBe('heuristic');
        expect(evalRes.summary.analyzedByBadge).toContain('Heuristic');
        const noiseItem = evalRes.items.find((i) => i.id === 'inbox-custom-noise');
        expect(noiseItem?.bucket).toBe('chatter');
        expect(noiseItem?.triage.recommendation).toBe('discard');
        expect(noiseItem?.analyzedByBadge).toContain('Heuristic');

        await server.connect(serverTx);
        await client.connect(clientTx);

        // Bulk approve (>1 id) MUST NOT mint trustLevel: 'verified'
        const bulkRes = (await client.callTool({
          name: 'app_triage_inbox',
          arguments: {
            ids: ['inbox-bulk-1', 'inbox-bulk-2'],
            action: 'approve',
          },
        })) as any;
        expect(bulkRes.structuredContent.processed).toBe(2);
        const b1 = await engine.get('inbox-bulk-1');
        const b2 = await engine.get('inbox-bulk-2');
        expect(b1?.status).toBe('active');
        expect(b1?.trustLevel).toBe('auto');
        expect(b2?.trustLevel).toBe('auto');

        // Single approve promotes to trustLevel: 'verified'
        const singleRes = (await client.callTool({
          name: 'app_triage_inbox',
          arguments: {
            ids: ['inbox-custom-noise'],
            action: 'approve',
          },
        })) as any;
        expect(singleRes.structuredContent.processed).toBe(1);
        const s1 = await engine.get('inbox-custom-noise');
        expect(s1?.trustLevel).toBe('verified');

        // memory_ingest forwards sourceType/pinned/verbatim/exclude/pruneMissing/noChunk
        const ingestSpy = vi.spyOn(engine, 'ingest').mockResolvedValue({
          connector: 'markdown-dir',
          fetched: 0,
          created: 0,
          updated: 0,
          skipped: 0,
          inboxCreated: 0,
          errors: [],
          memoryIds: [],
        });
        await client.callTool({
          name: 'memory_ingest',
          arguments: {
            connector: 'markdown-dir',
            path: '/tmp/sample-lessons',
            sourceType: 'postmortem',
            pinned: true,
            verbatim: true,
            exclude: ['INDEX.md', 'archive/**'],
            pruneMissing: true,
            noChunk: true,
            dryRun: true,
          },
        });
        expect(ingestSpy).toHaveBeenCalledWith(
          'markdown-dir',
          expect.objectContaining({
            sourceType: 'postmortem',
            pinned: true,
            verbatim: true,
            exclude: ['INDEX.md', 'archive/**'],
            pruneMissing: true,
            noChunk: true,
          })
        );
        ingestSpy.mockRestore();
      } finally {
        await client.close().catch(() => {});
        await server.close().catch(() => {});
        engine.close();
      }
    });
  });

  describe('4. Antigravity & Cursor Plugins, Hooks & Installers', () => {
    it('keeps AGY rules <= 15 lines, ships memloom-ops skill + Cursor memloom-ops.mdc + session-start pointer, and injects MEMLOOM_MCP_DAEMON=1 via installers', () => {
      const agyAgents = fs.readFileSync(
        path.join(REPO_ROOT, 'plugins', 'antigravity', 'rules', 'AGENTS.md'),
        'utf8'
      );
      const agyRecall = fs.readFileSync(
        path.join(REPO_ROOT, 'plugins', 'antigravity', 'rules', 'memloom-recall.md'),
        'utf8'
      );
      expect(agyAgents.trim().split('\n').length).toBeLessThanOrEqual(15);
      expect(agyRecall.trim().split('\n').length).toBeLessThanOrEqual(15);
      expect(agyAgents).toContain('memloom-ops');
      expect(agyAgents).toContain('memloom://ops-index');

      const agyOpsSkill = fs.readFileSync(
        path.join(
          REPO_ROOT,
          'plugins',
          'antigravity',
          'skills',
          'memloom-ops',
          'SKILL.md'
        ),
        'utf8'
      );
      expect(agyOpsSkill).toContain('memloom://ops-index');
      expect(agyOpsSkill).toContain('memloom://memory/{id}');
      expect(agyOpsSkill).toContain('memory_get');

      const cursorOpsRule = fs.readFileSync(
        path.join(REPO_ROOT, 'plugins', 'cursor', 'rules', 'memloom-ops.mdc'),
        'utf8'
      );
      expect(cursorOpsRule).toContain('alwaysApply: false');
      expect(cursorOpsRule).toContain('Dockerfile*');
      expect(cursorOpsRule).toContain('memloom://ops-index');
      expect(cursorOpsRule).toContain('memloom://memory/{id}');

      // Verify Cursor sessionStart hook emits <=150-token pointer
      const cursorSessionStart = path.join(
        REPO_ROOT,
        'plugins',
        'cursor',
        'hooks',
        'session-start.mjs'
      );
      const sessionOut = JSON.parse(
        execFileSync(process.execPath, [cursorSessionStart], {
          input: '{}',
          encoding: 'utf8',
        })
      );
      expect(sessionOut.continue).toBe(true);
      expect(sessionOut.additional_context).toContain('memloom://ops-index');
      // Rough token estimate: chars / 4 <= 150 tokens
      expect(
        Math.ceil(sessionOut.additional_context.length / 4)
      ).toBeLessThanOrEqual(150);

      // Verify install-ide.mjs installs both Antigravity & Cursor with MEMLOOM_MCP_DAEMON=1 + ops rules/skills + dynamic cliPath
      const targetDir = createTempDir('memloom-install-snr-');
      const vaultDir = createTempDir('memloom-install-vault-');
      execFileSync(
        process.execPath,
        [
          path.join(REPO_ROOT, 'scripts', 'install-ide.mjs'),
          '--ide',
          'antigravity,cursor',
          '--target-dir',
          targetDir,
          '--vault',
          vaultDir,
          '--json',
        ],
        { encoding: 'utf8' }
      );

      const expectedCliPath = fs.realpathSync(
        path.join(REPO_ROOT, 'dist', 'cli', 'index.js')
      );

      const agyPluginDir = path.join(
        targetDir,
        '.gemini',
        'config',
        'plugins',
        'memloom'
      );
      const agyMcp = JSON.parse(
        fs.readFileSync(path.join(agyPluginDir, 'mcp_config.json'), 'utf8')
      );
      expect(agyMcp.mcpServers.memloom.env.MEMLOOM_MCP_DAEMON).toBe('1');
      expect(
        fs.existsSync(
          path.join(agyPluginDir, 'skills', 'memloom-ops', 'SKILL.md')
        )
      ).toBe(true);
      const agyRuntime = JSON.parse(
        fs.readFileSync(path.join(agyPluginDir, '.memloom-runtime.json'), 'utf8')
      );
      expect(agyRuntime.cliPath).toBe(expectedCliPath);

      const cursorMcp = JSON.parse(
        fs.readFileSync(path.join(targetDir, '.cursor', 'mcp.json'), 'utf8')
      );
      expect(cursorMcp.mcpServers.memloom.env.MEMLOOM_MCP_DAEMON).toBe('1');
      expect(
        fs.existsSync(
          path.join(targetDir, '.cursor', 'rules', 'memloom-ops.mdc')
        )
      ).toBe(true);
      expect(
        fs.existsSync(
          path.join(targetDir, '.cursor', 'memloom', 'hooks', 'session-start.mjs')
        )
      ).toBe(true);
      const cursorHooks = JSON.parse(
        fs.readFileSync(path.join(targetDir, '.cursor', 'hooks.json'), 'utf8')
      );
      expect(cursorHooks.hooks.sessionStart).toHaveLength(1);
      const cursorRuntime = JSON.parse(
        fs.readFileSync(
          path.join(targetDir, '.cursor', 'memloom', '.memloom-runtime.json'),
          'utf8'
        )
      );
      expect(cursorRuntime.cliPath).toBe(expectedCliPath);
    });
  });
});
