import { spawn } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, describe, expect, it } from 'vitest';
import { createDefaultConfig, saveVaultConfig } from '../src/config.js';
import {
  acquireDreamLock,
  getActiveDreamLock,
  releaseDreamLock,
  renewDreamLock,
  resolveDreamLockPath,
  saveDreamState,
} from '../src/dream/index.js';
import { createMemLoomMcpServer } from '../src/mcp/server.js';
import { MemLoomEngine } from '../src/service.js';
import { Vault } from '../src/vault/index.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DREAM_GATE_SCRIPT = path.resolve(
  __dirname,
  '../plugins/antigravity/hooks/dream-gate.mjs'
);

const tempDirs: string[] = [];

async function createTempVaultDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'memloom-lock-test-'));
  tempDirs.push(dir);
  const vault = new Vault(dir);
  await vault.init();
  return dir;
}

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true }))
  );
});

describe('Dream Cross-Process Atomic Lock (dream.lock)', () => {
  it('allows strictly one winner among 8 concurrent acquire attempts', async () => {
    const vaultDir = await createTempVaultDir();
    const results = await Promise.all(
      Array.from({ length: 8 }, (_, idx) =>
        acquireDreamLock(vaultDir, {
          mode: idx % 2 === 0 ? 'helium' : 'rule',
          trigger: 'manual',
          owner: `worker-${idx}`,
        })
      )
    );

    const winners = results.filter((r) => r.acquired);
    const losers = results.filter((r) => !r.acquired);

    expect(winners).toHaveLength(1);
    expect(losers).toHaveLength(7);

    const winnerLockId = winners[0]!.lock!.lockId;
    for (const loser of losers) {
      expect(loser.holder?.lockId).toBe(winnerLockId);
    }

    // Wrong lockId cannot release
    const mismatch = await releaseDreamLock(vaultDir, { lockId: 'wrong-lock-id' });
    expect(mismatch.released).toBe(false);
    expect(mismatch.reason).toBe('lock_mismatch');

    // Correct lockId releases cleanly
    const released = await releaseDreamLock(vaultDir, { lockId: winnerLockId });
    expect(released.released).toBe(true);
    expect(await getActiveDreamLock(vaultDir)).toBeNull();
  });

  it('reclaims expired helium leases and dead-PID rule locks automatically', async () => {
    const vaultDir = await createTempVaultDir();

    // 1. Expired helium lease
    const t0 = new Date('2026-12-24T10:00:00.000Z');
    const first = await acquireDreamLock(vaultDir, {
      mode: 'helium',
      ttlMs: 60_000,
      now: t0,
    });
    expect(first.acquired).toBe(true);

    // Still active at +30s
    const blocked = await acquireDreamLock(vaultDir, {
      mode: 'rule',
      now: new Date(t0.getTime() + 30_000),
    });
    expect(blocked.acquired).toBe(false);
    expect(blocked.holder?.lockId).toBe(first.lock!.lockId);

    // Expired at +65s -> reclaimed atomically
    const reclaimed = await acquireDreamLock(vaultDir, {
      mode: 'rule',
      now: new Date(t0.getTime() + 65_000),
    });
    expect(reclaimed.acquired).toBe(true);
    expect(reclaimed.reclaimedStale).toBe(true);
    await releaseDreamLock(vaultDir, { lockId: reclaimed.lock!.lockId });

    // 2. Dead PID rule lock is reclaimed immediately even before TTL
    const deadRule = await acquireDreamLock(vaultDir, {
      mode: 'rule',
      pid: 99999999,
      ttlMs: 300_000,
      now: t0,
    });
    expect(deadRule.acquired).toBe(true);
    expect(await getActiveDreamLock(vaultDir, { now: t0 })).toBeNull();

    const takeover = await acquireDreamLock(vaultDir, {
      mode: 'helium',
      now: t0,
    });
    expect(takeover.acquired).toBe(true);
    expect(takeover.reclaimedStale).toBe(true);
  });

  it('supports force release for stuck locks', async () => {
    const vaultDir = await createTempVaultDir();
    const res = await acquireDreamLock(vaultDir, { mode: 'helium' });
    expect(res.acquired).toBe(true);

    const forced = await releaseDreamLock(vaultDir, { force: true });
    expect(forced.released).toBe(true);
    expect(await getActiveDreamLock(vaultDir)).toBeNull();
  });
});

describe('Helium vs Rule Dream End-to-End Serialization', () => {
  it('blocks rule Dream while Helium holds a lease, renews on mutations, and releases on finalize', async () => {
    const vaultDir = await createTempVaultDir();
    const engine = new MemLoomEngine({ vaultPath: vaultDir });
    await engine.open();

    try {
      const saved = await engine.save({
        title: 'Use PostgreSQL for primary DB',
        content: 'Standardize on PostgreSQL 16 for OLTP workloads.',
        type: 'decision',
        scope: 'global',
      });

      // Step 1: Helium acquires lease via dryRun + acquireLease
      const preview = await engine.dream({
        dryRun: true,
        force: true,
        compileWiki: true,
        acquireLease: true,
        leaseOwner: 'helium-test-conv',
      });
      expect(preview.skipped).toBe(false);
      expect(preview.leaseLockId).toBeTruthy();
      const leaseLockId = preview.leaseLockId!;

      // Step 2: Concurrent Rule Dream must be skipped without writing MEMORY.md
      const ruleAttempt = await engine.dream({ force: true, compileWiki: true });
      expect(ruleAttempt.skipped).toBe(true);
      expect(ruleAttempt.activeLock?.lockId).toBe(leaseLockId);
      expect(ruleAttempt.activeLock?.mode).toBe('helium');
      expect((await engine.readMemoryMd()).exists).toBe(false);

      // Concurrent 2nd Helium acquireLease attempt is also blocked
      const secondHelium = await engine.dream({
        dryRun: true,
        force: true,
        acquireLease: true,
      });
      expect(secondHelium.skipped).toBe(true);
      expect(secondHelium.activeLock?.lockId).toBe(leaseLockId);

      // Step 3: Memory mutation automatically heartbeats/renews the Helium lock
      const beforeLock = await engine.getDreamLock();
      expect(beforeLock?.lockId).toBe(leaseLockId);
      await new Promise((r) => setTimeout(r, 15));
      await engine.update(saved.entry.id, {
        summary: 'PostgreSQL 16 standard for OLTP',
      });
      const afterLock = await engine.getDreamLock();
      expect(afterLock?.lockId).toBe(leaseLockId);
      expect(Date.parse(afterLock!.heartbeatAt)).toBeGreaterThanOrEqual(
        Date.parse(beforeLock!.heartbeatAt)
      );

      // Step 4: Wrong lockId cannot finalize
      const wrongFinalize = await engine.dream({
        force: true,
        compileWiki: true,
        lockId: 'not-my-lock',
        externalReport: { mode: 'helium', model: 'gemini-helium-medium' },
      });
      expect(wrongFinalize.skipped).toBe(true);

      // Step 5: Correct lockId finalizes MEMORY.md + history and releases the lock
      const finalized = await engine.dream({
        force: true,
        compileWiki: true,
        lockId: leaseLockId,
        externalReport: {
          mode: 'helium',
          model: 'gemini-helium-medium',
          trigger: 'manual',
          titlesCleanedCount: 1,
          summary: 'Helium test consolidation complete',
        },
      });
      expect(finalized.skipped).toBe(false);
      expect(await engine.getDreamLock()).toBeNull();
      expect((await engine.readMemoryMd()).exists).toBe(true);

      // Step 6: Rule Dream now succeeds cleanly
      const ruleAfter = await engine.dream({ force: true, compileWiki: true });
      expect(ruleAfter.skipped).toBe(false);
      expect(await engine.getDreamLock()).toBeNull();
    } finally {
      engine.close();
    }
  });
});

describe('Single-Memory Optimistic Concurrency & Anti-Resurrection Guards', () => {
  it('rejects stale expectedUpdatedAt and prevents merging/superseding archived or superseded memories', async () => {
    const vaultDir = await createTempVaultDir();
    const vault = new Vault(vaultDir);

    const a = await vault.create({
      title: 'Cache choice',
      content: 'Use Redis for caching.',
      type: 'decision',
    });
    const b = await vault.create({
      title: 'Cache choice v2',
      content: 'Use Valkey for caching.',
      type: 'decision',
    });

    // Optimistic concurrency rejection on update
    await expect(
      vault.update(a.id, {
        title: 'Stale write',
        expectedUpdatedAt: '2020-01-01T00:00:00.000Z',
      })
    ).rejects.toThrow(/Concurrent modification conflict/i);

    // Supersede a -> b
    const sup = await vault.supersede({
      oldId: a.id,
      newId: b.id,
      reason: 'Switched to Valkey',
    });
    expect(sup.oldEntry.status).toBe('superseded');

    // Re-superseding an already superseded entry must fail
    await expect(
      vault.supersede({
        oldId: a.id,
        newId: b.id,
      })
    ).rejects.toThrow(/cannot be superseded again/i);

    // Merging into a superseded entry must fail (prevents resurrection)
    await expect(
      vault.merge({
        targetId: a.id,
        content: 'Extra stale detail',
      })
    ).rejects.toThrow(/cannot be merged into/i);

    // Archiving b and attempting to use it as a supersede replacement must fail
    await vault.update(b.id, { status: 'archived' });
    const c = await vault.create({
      title: 'Another active memory',
      content: 'Active content',
      type: 'decision',
    });
    await expect(
      vault.supersede({
        oldId: c.id,
        newId: b.id,
      })
    ).rejects.toThrow(/cannot supersede/i);
  });
});

describe('Multi-Process dream-gate.mjs Concurrency Test', () => {
  it('launches agentapi strictly once when 4 dream-gate processes race simultaneously', async () => {
    const vaultDir = await createTempVaultDir();
    const logFile = path.join(vaultDir, 'agentapi-invocations.log');
    const fakeAgentApi = path.join(vaultDir, 'fake-agentapi.mjs');

    // Create a cross-platform fake agentapi executable script
    await fs.writeFile(
      fakeAgentApi,
      `#!/usr/bin/env node
import fs from 'node:fs';
fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(process.argv.slice(2)) + '\\n', 'utf8');
console.log('conv-fake-' + process.pid);
`,
      { mode: 0o755 }
    );

    // Enable Stage 2 Agent Dream explicitly (defaults to false) and seed a ready semanticQueue
    const cfg = createDefaultConfig(vaultDir);
    cfg.autoDream!.rule!.enabled = false;
    cfg.autoDream!.agent!.enabled = true;
    cfg.autoDream!.agent!.minSemanticItems = 1;
    await saveVaultConfig(vaultDir, cfg);

    await saveDreamState(vaultDir, {
      lastDreamAt: '2026-12-20T00:00:00.000Z',
      lastRuleDreamAt: new Date().toISOString(),
      lastSemanticQueueCount: 2,
      lastSemanticQueue: [
        {
          kind: 'needs_review',
          memoryIds: ['mem-review-1'],
          scope: 'global',
          reason: 'User flagged for review',
        },
        {
          kind: 'semantic_conflict',
          memoryIds: ['mem-a', 'mem-b'],
          scope: 'project:app',
          reason: 'Conflicting queue choices',
        },
      ],
      sessionsSinceLastDream: 150,
      questionsSinceLastDream: 150,
      memoryChangesSinceLastDream: 30,
      totalRuns: 1,
    });

    const spawnGate = () =>
      new Promise<{ code: number | null; stdout: string; stderr: string }>(
        (resolve) => {
          const child = spawn(
            process.execPath,
            [DREAM_GATE_SCRIPT, '--dir', vaultDir, '--json'],
            {
              env: {
                ...process.env,
                MEMLOOM_AGENTAPI: fakeAgentApi,
              },
            }
          );
          let stdout = '';
          let stderr = '';
          child.stdout.on('data', (d) => {
            stdout += String(d);
          });
          child.stderr.on('data', (d) => {
            stderr += String(d);
          });
          child.on('close', (code) => resolve({ code, stdout, stderr }));
        }
      );

    const runs = await Promise.all([
      spawnGate(),
      spawnGate(),
      spawnGate(),
      spawnGate(),
    ]);

    for (const r of runs) {
      expect(r.code).toBe(0);
    }

    const parsed = runs.map((r) => JSON.parse(r.stdout));
    const triggered = parsed.filter((p) => p.triggered === true);
    const blocked = parsed.filter((p) => p.triggered === false);

    expect(triggered).toHaveLength(1);
    expect(blocked).toHaveLength(3);
    expect(triggered[0].lockId).toMatch(/^dream-lock-(?:agent|helium)-/);

    // Verify fake agentapi was invoked strictly once and received the exact lockId
    const invocationLines = (await fs.readFile(logFile, 'utf8'))
      .trim()
      .split('\n')
      .filter(Boolean);
    expect(invocationLines).toHaveLength(1);
    expect(invocationLines[0]).toContain(triggered[0].lockId);

    // Lock file remains held until Agent finishes & releases it
    const activeLock = await getActiveDreamLock(vaultDir);
    expect(activeLock?.lockId).toBe(triggered[0].lockId);
    expect(['agent', 'helium']).toContain(activeLock?.mode);
    expect(activeLock?.trigger).toBe('auto');

    // Ensure lock file path matches resolveDreamLockPath
    const stat = await fs.stat(resolveDreamLockPath(vaultDir));
    expect(stat.isFile()).toBe(true);
    await renewDreamLock(vaultDir, { lockId: activeLock!.lockId });
  });
});

describe('MCP App Lock Tools Integration', () => {
  it('acquires, observes, blocks app_dream, and force-releases dream.lock over MCP protocol', async () => {
    const vaultDir = await createTempVaultDir();
    const engine = new MemLoomEngine({ vaultPath: vaultDir });
    await engine.open();
    const server = createMemLoomMcpServer(engine);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'lock-test-client', version: '1.0.0' });

    await Promise.all([
      server.connect(serverTransport),
      client.connect(clientTransport),
    ]);

    try {
      // 1. Acquire Helium lock from UI
      const acq = (await client.callTool({
        name: 'app_acquire_dream_lock',
        arguments: { mode: 'helium', trigger: 'manual', owner: 'mcp-app-ui' },
      })) as any;
      expect(acq.isError).not.toBe(true);
      expect(acq.structuredContent.acquired).toBe(true);
      const lockId = acq.structuredContent.lock.lockId;

      // 2. Second acquire attempt is denied with current holder
      const acq2 = (await client.callTool({
        name: 'app_acquire_dream_lock',
        arguments: { mode: 'helium', trigger: 'manual', owner: 'mcp-app-ui-2' },
      })) as any;
      expect(acq2.structuredContent.acquired).toBe(false);
      expect(acq2.structuredContent.holder.lockId).toBe(lockId);

      // 3. app_dream_lock_status reports locked
      const status = (await client.callTool({
        name: 'app_dream_lock_status',
        arguments: {},
      })) as any;
      expect(status.structuredContent.locked).toBe(true);
      expect(status.structuredContent.dreamLock.lockId).toBe(lockId);

      // 4. app_dream is skipped while Helium lock is held
      const blockedDream = (await client.callTool({
        name: 'app_dream',
        arguments: { force: true, compileWiki: true },
      })) as any;
      expect(blockedDream.structuredContent.report.skipped).toBe(true);
      expect(blockedDream.structuredContent.report.activeLock.lockId).toBe(lockId);
      expect(blockedDream.structuredContent.dreamLock.lockId).toBe(lockId);

      // 5. Force unlock clears stuck lock
      const rel = (await client.callTool({
        name: 'app_release_dream_lock',
        arguments: { force: true },
      })) as any;
      expect(rel.structuredContent.released).toBe(true);
      expect(rel.structuredContent.dreamLock).toBeNull();

      // 6. app_dream now succeeds cleanly
      const okDream = (await client.callTool({
        name: 'app_dream',
        arguments: { force: true, compileWiki: true },
      })) as any;
      expect(okDream.structuredContent.report.skipped).toBe(false);
      expect(okDream.structuredContent.dreamLock).toBeNull();
    } finally {
      await client.close();
      await server.close();
      engine.close();
    }
  });
});
