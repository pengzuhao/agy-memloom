import { spawn, type ChildProcess } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type {
  AppBootstrapPayload,
  AppRestartServerPayload,
} from '../src/mcp-app/types.js';
import { createMemLoomMcpServer } from '../src/mcp/server.js';
import {
  McpSupervisor,
  computeMcpAppUiHash,
  startMcpSupervisor,
} from '../src/mcp/supervisor.js';
import { MemLoomEngine } from '../src/service.js';

const REPO_ROOT = path.resolve(process.cwd());
const CLI_PATH = path.join(REPO_ROOT, 'dist', 'cli', 'index.js');

interface RawJsonRpcMsg {
  jsonrpc?: string;
  id?: string | number;
  method?: string;
  params?: Record<string, unknown>;
  result?: any;
  error?: { code: number; message: string; data?: unknown };
}

class RawStdioRpcHarness {
  private nextId = 1;
  private buffer = '';
  private readonly pending = new Map<
    number,
    { resolve: (msg: RawJsonRpcMsg) => void; reject: (err: Error) => void }
  >();
  readonly notifications: RawJsonRpcMsg[] = [];

  constructor(
    private readonly writable: NodeJS.WritableStream,
    readable: NodeJS.ReadableStream
  ) {
    readable.on('data', (chunk: Buffer | string) => {
      this.buffer += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : chunk;
      let idx = this.buffer.indexOf('\n');
      while (idx !== -1) {
        const line = this.buffer.slice(0, idx).replace(/\r$/, '').trim();
        this.buffer = this.buffer.slice(idx + 1);
        if (line) {
          const msg = JSON.parse(line) as RawJsonRpcMsg;
          if (typeof msg.id === 'number' && !msg.method) {
            const waiter = this.pending.get(msg.id);
            if (waiter) {
              this.pending.delete(msg.id);
              waiter.resolve(msg);
            }
          } else if (typeof msg.method === 'string') {
            this.notifications.push(msg);
          }
        }
        idx = this.buffer.indexOf('\n');
      }
    });
  }

  sendNotification(method: string, params?: Record<string, unknown>): void {
    const payload: RawJsonRpcMsg = { jsonrpc: '2.0', method };
    if (params) payload.params = params;
    this.writable.write(JSON.stringify(payload) + '\n');
  }

  request(
    method: string,
    params?: Record<string, unknown>,
    timeoutMs = 15_000
  ): Promise<RawJsonRpcMsg> {
    const id = this.nextId++;
    const payload: RawJsonRpcMsg = { jsonrpc: '2.0', id, method };
    if (params !== undefined) payload.params = params;

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`RPC request "${method}" (id=${id}) timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref?.();

      this.pending.set(id, {
        resolve: (msg) => {
          clearTimeout(timer);
          resolve(msg);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
      this.writable.write(JSON.stringify(payload) + '\n');
    });
  }

  async initialize(): Promise<RawJsonRpcMsg> {
    const res = await this.request('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'memloom-supervisor-test', version: '0.4.0' },
    });
    expect(res.error).toBeUndefined();
    expect(res.result?.serverInfo?.name).toBe('memloom');
    this.sendNotification('notifications/initialized');
    return res;
  }

  async callTool<T = any>(
    name: string,
    args: Record<string, unknown> = {}
  ): Promise<{ isError?: boolean; structuredContent?: T; content?: Array<{ type: string; text?: string }> }> {
    const res = await this.request('tools/call', { name, arguments: args });
    expect(res.error).toBeUndefined();
    return res.result;
  }
}

function isPidAlive(pid: number): boolean {
  if (!pid || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

let tmpRoot: string;

beforeEach(async () => {
  tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'memloom-supervisor-'));
});

afterEach(async () => {
  await fs.rm(tmpRoot, { recursive: true, force: true });
});

describe('Zero-Drop Atomic MCP Supervisor', () => {
  it(
    'Positive E2E: spawns real supervised `memloom mcp`, swaps to a new OS PID cleanly, emits list_changed, and serves subsequent requests',
    async () => {
      const vaultDir = path.join(tmpRoot, 'positive-vault');
      const expectedUiHash = await computeMcpAppUiHash();
      expect(expectedUiHash.length).toBe(12);

      const child: ChildProcess = spawn(
        process.execPath,
        [CLI_PATH, 'mcp', '--dir', vaultDir],
        {
          cwd: REPO_ROOT,
          stdio: ['pipe', 'pipe', 'pipe'],
        }
      );

      let stderrLog = '';
      child.stderr?.on('data', (chunk: Buffer) => {
        stderrLog += chunk.toString('utf8');
      });

      const rpc = new RawStdioRpcHarness(child.stdin!, child.stdout!);

      try {
        await rpc.initialize();

        // 1. Initial app_bootstrap verifies supervised mode and records pid1
        const boot1 = await rpc.callTool<AppBootstrapPayload>('app_bootstrap', {
          probeOllama: false,
        });
        expect(boot1.isError).not.toBe(true);
        expect(boot1.structuredContent?.runtime).toBeDefined();
        expect(boot1.structuredContent?.runtime?.mode).toBe('supervisor');
        expect(boot1.structuredContent?.runtime?.version).toBe('0.8.0');
        expect(boot1.structuredContent?.runtime?.uiHash).toBe(expectedUiHash);
        const pid1 = boot1.structuredContent!.runtime!.pid;
        expect(pid1).toBeGreaterThan(0);
        expect(pid1).not.toBe(child.pid); // child worker is separate from supervisor

        // 2. Atomic restart with stale clientUiHash
        const restart1 = await rpc.callTool<AppRestartServerPayload>(
          'app_restart_server',
          { clientUiHash: 'stale-hash-00' }
        );
        expect(restart1.isError).toBe(false);
        const r1 = restart1.structuredContent!;
        expect(r1.ok).toBe(true);
        expect(r1.mode).toBe('supervisor');
        expect(r1.rolledBack).toBe(false);
        expect(r1.previousPid).toBe(pid1);
        expect(r1.pid).toBeGreaterThan(0);
        expect(r1.pid).not.toBe(pid1);
        expect(r1.toolsCount).toBeGreaterThan(30);
        expect(r1.uiHash).toBe(expectedUiHash);
        expect(r1.uiChanged).toBe(true);
        expect(r1.durationMs).toBeGreaterThanOrEqual(0);
        expect(Date.parse(r1.restartedAt)).not.toBeNaN();

        // Verify list_changed notifications were emitted on stdout
        const notifMethods = rpc.notifications.map((n) => n.method);
        expect(notifMethods).toContain('notifications/tools/list_changed');
        expect(notifMethods).toContain('notifications/resources/list_changed');

        // Old worker process should be terminated (no zombie/leak)
        expect(isPidAlive(pid1)).toBe(false);

        // 3. Subsequent memory_save + app_get_graph + app_bootstrap work on the NEW pid
        const saved = await rpc.callTool('memory_save', {
          title: 'Post-Restart Zero-Drop Verification',
          content: 'Saved immediately after atomic supervisor worker swap without dropping stdio.',
          type: 'lesson',
          scope: 'project:memloom',
          tags: ['supervisor', 'restart'],
        });
        expect(saved.isError).not.toBe(true);

        const graph = await rpc.callTool('app_get_graph', {});
        expect(graph.isError).not.toBe(true);
        expect(graph.structuredContent.stats.memoryNodeCount).toBe(1);

        const boot2 = await rpc.callTool<AppBootstrapPayload>('app_bootstrap', {
          probeOllama: false,
        });
        expect(boot2.structuredContent?.runtime?.pid).toBe(r1.pid);
        expect(boot2.structuredContent?.runtime?.mode).toBe('supervisor');
        expect(boot2.structuredContent?.stats.active).toBe(1);

        // 4. Restart with matching uiHash reports uiChanged: false
        const restart2 = await rpc.callTool<AppRestartServerPayload>(
          'app_restart_server',
          { clientUiHash: expectedUiHash }
        );
        expect(restart2.structuredContent?.ok).toBe(true);
        expect(restart2.structuredContent?.uiChanged).toBe(false);
        expect(restart2.structuredContent?.previousPid).toBe(r1.pid);
        expect(restart2.structuredContent?.pid).not.toBe(r1.pid);
      } finally {
        // Close host stdin so supervisor shuts down cleanly and exits 0
        const exitPromise = new Promise<number | null>((resolve) => {
          child.once('exit', (code) => resolve(code));
        });
        child.stdin?.end();
        const exitCode = await Promise.race([
          exitPromise,
          new Promise<number | null>((resolve) =>
            setTimeout(() => {
              child.kill('SIGKILL');
              resolve(-1);
            }, 4000)
          ),
        ]);
        expect(exitCode, `Supervisor stderr: ${stderrLog}`).toBe(0);
      }
    },
    30_000
  );

  it(
    'Negative Rollback E2E (防重启失败): failing candidate exits non-zero with stderr, rolls back to old healthy worker pid1',
    async () => {
      const vaultDir = path.join(tmpRoot, 'rollback-vault');
      const hostToSup = new PassThrough();
      const supToHost = new PassThrough();
      const supStderr = new PassThrough();

      const supervisor: McpSupervisor = await startMcpSupervisor({
        vaultPath: vaultDir,
        stdin: hostToSup,
        stdout: supToHost,
        stderr: supStderr,
        bindProcessSignals: false,
        resolveWorkerSpec: ({ attempt }) => {
          if (attempt === 1) {
            return {
              command: process.execPath,
              args: [CLI_PATH, 'mcp', '--direct', '--dir', vaultDir],
              cwd: REPO_ROOT,
            };
          }
          // Simulated broken build on restart attempt
          return {
            command: process.execPath,
            args: [
              '-e',
              'console.error("Simulated broken build: SyntaxError in dist/mcp/server.js"); process.exit(1);',
            ],
          };
        },
      });

      const rpc = new RawStdioRpcHarness(hostToSup, supToHost);

      try {
        await rpc.initialize();
        const boot1 = await rpc.callTool<AppBootstrapPayload>('app_bootstrap', {
          probeOllama: false,
        });
        const pid1 = boot1.structuredContent!.runtime!.pid;
        expect(pid1).toBeGreaterThan(0);

        // Attempt restart -> candidate crashes -> must roll back cleanly to pid1
        const restartRes = await rpc.callTool<AppRestartServerPayload>(
          'app_restart_server',
          {}
        );
        expect(restartRes.isError).toBe(false);
        const payload = restartRes.structuredContent!;
        expect(payload.ok).toBe(false);
        expect(payload.mode).toBe('supervisor');
        expect(payload.rolledBack).toBe(true);
        expect(payload.pid).toBe(pid1);
        expect(payload.previousPid).toBe(pid1);
        expect(payload.error).toContain('Simulated broken build');

        // Verify original worker pid1 is STILL alive and serving MCP requests!
        expect(isPidAlive(pid1)).toBe(true);
        const bootAfterRollback = await rpc.callTool<AppBootstrapPayload>(
          'app_bootstrap',
          { probeOllama: false }
        );
        expect(bootAfterRollback.isError).not.toBe(true);
        expect(bootAfterRollback.structuredContent?.runtime?.pid).toBe(pid1);
        expect(bootAfterRollback.structuredContent?.runtime?.mode).toBe('supervisor');
      } finally {
        await supervisor.shutdown(0);
      }
    },
    20_000
  );

  it(
    'Timeout Rollback E2E: hanging candidate times out during readiness probe, is killed, and old healthy worker stays active',
    async () => {
      const vaultDir = path.join(tmpRoot, 'timeout-vault');
      const hostToSup = new PassThrough();
      const supToHost = new PassThrough();
      const supStderr = new PassThrough();

      const supervisor = await startMcpSupervisor({
        vaultPath: vaultDir,
        stdin: hostToSup,
        stdout: supToHost,
        stderr: supStderr,
        probeTimeoutMs: 450,
        bindProcessSignals: false,
        resolveWorkerSpec: ({ attempt }) => {
          if (attempt === 1) {
            return {
              command: process.execPath,
              args: [CLI_PATH, 'mcp', '--direct', '--dir', vaultDir],
              cwd: REPO_ROOT,
            };
          }
          // Hanging candidate that never answers `initialize`
          return {
            command: process.execPath,
            args: ['-e', 'setInterval(() => {}, 10000);'],
          };
        },
      });

      const rpc = new RawStdioRpcHarness(hostToSup, supToHost);

      try {
        await rpc.initialize();
        const boot1 = await rpc.callTool<AppBootstrapPayload>('app_bootstrap', {
          probeOllama: false,
        });
        const pid1 = boot1.structuredContent!.runtime!.pid;
        expect(pid1).toBeGreaterThan(0);

        const restartRes = await rpc.callTool<AppRestartServerPayload>(
          'app_restart_server',
          {}
        );
        expect(restartRes.isError).toBe(false);
        const payload = restartRes.structuredContent!;
        expect(payload.ok).toBe(false);
        expect(payload.mode).toBe('supervisor');
        expect(payload.rolledBack).toBe(true);
        expect(payload.pid).toBe(pid1);
        expect(payload.previousPid).toBe(pid1);
        expect(payload.error).toMatch(/timed out/i);

        // Old worker must remain completely healthy
        expect(isPidAlive(pid1)).toBe(true);
        const boot2 = await rpc.callTool<AppBootstrapPayload>('app_bootstrap', {
          probeOllama: false,
        });
        expect(boot2.structuredContent?.runtime?.pid).toBe(pid1);
      } finally {
        await supervisor.shutdown(0);
      }
    },
    20_000
  );

  it(
    'Concurrent Restart Guard: rejects overlapping app_restart_server call while a restart is already in flight',
    async () => {
      const vaultDir = path.join(tmpRoot, 'concurrent-vault');
      const hostToSup = new PassThrough();
      const supToHost = new PassThrough();
      const supStderr = new PassThrough();

      const supervisor = await startMcpSupervisor({
        vaultPath: vaultDir,
        stdin: hostToSup,
        stdout: supToHost,
        stderr: supStderr,
        probeTimeoutMs: 600,
        bindProcessSignals: false,
        resolveWorkerSpec: ({ attempt }) => {
          if (attempt === 1) {
            return {
              command: process.execPath,
              args: [CLI_PATH, 'mcp', '--direct', '--dir', vaultDir],
              cwd: REPO_ROOT,
            };
          }
          // Slow hanging candidate so second call overlaps with first
          return {
            command: process.execPath,
            args: ['-e', 'setInterval(() => {}, 10000);'],
          };
        },
      });

      const rpc = new RawStdioRpcHarness(hostToSup, supToHost);

      try {
        await rpc.initialize();

        const firstPromise = rpc.callTool<AppRestartServerPayload>(
          'app_restart_server',
          {}
        );
        // Fire second restart immediately while first is in flight
        const secondRes = await rpc.callTool<AppRestartServerPayload>(
          'app_restart_server',
          {}
        );
        expect(secondRes.isError).toBe(false);
        expect(secondRes.structuredContent?.ok).toBe(false);
        expect(secondRes.structuredContent?.error).toMatch(/already in progress/i);

        const firstRes = await firstPromise;
        expect(firstRes.structuredContent?.ok).toBe(false);
        expect(firstRes.structuredContent?.rolledBack).toBe(true);
      } finally {
        await supervisor.shutdown(0);
      }
    },
    20_000
  );

  it(
    'Direct-mode fallback: app_restart_server on createMemLoomMcpServer hot-reloads engine cleanly',
    async () => {
      const vaultDir = path.join(tmpRoot, 'direct-vault');
      const engine = new MemLoomEngine({ vaultPath: vaultDir });
      await engine.init();

      const server = createMemLoomMcpServer(engine);
      const client = new Client(
        { name: 'memloom-direct-test', version: '0.4.0' },
        { capabilities: {} }
      );
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

      await Promise.all([
        server.connect(serverTransport),
        client.connect(clientTransport),
      ]);

      try {
        const boot = (await client.callTool({
          name: 'app_bootstrap',
          arguments: { probeOllama: false },
        })) as any;
        expect(boot.isError).not.toBe(true);
        expect(boot.structuredContent.runtime.mode).toBe('direct');
        expect(boot.structuredContent.runtime.pid).toBe(process.pid);
        expect(boot.structuredContent.runtime.version).toBe('0.8.0');

        const restartRes = (await client.callTool({
          name: 'app_restart_server',
          arguments: { clientUiHash: 'outdated-hash' },
        })) as any;
        expect(restartRes.isError).not.toBe(true);
        const payload = restartRes.structuredContent as AppRestartServerPayload;
        expect(payload.ok).toBe(true);
        expect(payload.mode).toBe('direct');
        expect(payload.rolledBack).toBe(false);
        expect(payload.pid).toBe(process.pid);
        expect(payload.previousPid).toBe(process.pid);
        expect(payload.toolsCount).toBe(51);
        expect(payload.durationMs).toBeGreaterThanOrEqual(0);
        expect(Date.parse(payload.restartedAt)).not.toBeNaN();
        if (payload.uiHash) {
          expect(payload.uiChanged).toBe(true);
        }

        // Verify engine works cleanly after hot reload
        const saveRes = (await client.callTool({
          name: 'app_save_memory',
          arguments: {
            title: 'Post-Direct-Reload Memory',
            content: 'Engine remains fully functional after direct-mode reload.',
          },
        })) as any;
        expect(saveRes.isError).not.toBe(true);
        expect(saveRes.structuredContent.memory.title).toBe(
          'Post-Direct-Reload Memory'
        );
      } finally {
        await client.close();
        await server.close();
        engine.close();
      }
    }
  );

  it(
    'Self-healing guard: auto-respawns worker and replays initialize if active worker crashes unexpectedly',
    async () => {
      const vaultDir = path.join(tmpRoot, 'self-heal-vault');
      const hostToSup = new PassThrough();
      const supToHost = new PassThrough();
      const supStderr = new PassThrough();

      const supervisor = await startMcpSupervisor({
        vaultPath: vaultDir,
        stdin: hostToSup,
        stdout: supToHost,
        stderr: supStderr,
        respawnBaseDelayMs: 50,
        bindProcessSignals: false,
        cliEntryPath: CLI_PATH,
      });

      const rpc = new RawStdioRpcHarness(hostToSup, supToHost);

      try {
        await rpc.initialize();
        const boot1 = await rpc.callTool<AppBootstrapPayload>('app_bootstrap', {
          probeOllama: false,
        });
        const pid1 = boot1.structuredContent!.runtime!.pid;
        expect(pid1).toBeGreaterThan(0);

        // Simulate unexpected crash of active worker
        process.kill(pid1, 'SIGKILL');

        // Wait until supervisor spawns a fresh worker PID
        const deadline = Date.now() + 8000;
        while (
          (supervisor.activePid === 0 || supervisor.activePid === pid1) &&
          Date.now() < deadline
        ) {
          await new Promise((r) => setTimeout(r, 50));
        }
        expect(supervisor.activePid).toBeGreaterThan(0);
        expect(supervisor.activePid).not.toBe(pid1);

        // Subsequent tool calls work seamlessly without host re-initializing!
        const boot2 = await rpc.callTool<AppBootstrapPayload>('app_bootstrap', {
          probeOllama: false,
        });
        expect(boot2.isError).not.toBe(true);
        expect(boot2.structuredContent?.runtime?.pid).toBe(supervisor.activePid);
        expect(boot2.structuredContent?.runtime?.mode).toBe('supervisor');
      } finally {
        await supervisor.shutdown(0);
      }
    },
    20_000
  );
});
