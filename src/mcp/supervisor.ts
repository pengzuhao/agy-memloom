/**
 * Zero-Drop Atomic MCP Supervisor for MemLoom.
 *
 * Pure Node.js stdlib only (zero external dependencies) so startup is instant
 * and the supervisor stays isolated even if a newly built worker fails to load.
 *
 * Responsibilities:
 * - Proxy line-delimited JSON-RPC 2.0 over stdin/stdout transparently between
 *   the MCP host (e.g. Antigravity) and the active child worker (`mcp --direct`).
 * - Capture host `initialize` params & `notifications/initialized` for replay.
 * - Intercept `tools/call` for `app_restart_server`:
 *   1. Spawn standby candidate worker (`mcp --direct`).
 *   2. Run a real 3-step readiness probe (`initialize` -> `notifications/initialized` -> `tools/list`).
 *   3. On ANY failure or timeout: kill candidate, keep the old healthy worker
 *      untouched & active, and return a structured rollback payload.
 *   4. On success: atomically swap active worker, drain & gracefully terminate
 *      the old worker (SIGTERM -> SIGKILL fallback), emit
 *      `notifications/tools/list_changed` & `notifications/resources/list_changed`,
 *      and return a structured restart payload with `uiHash` / `uiChanged`.
 * - Self-heal if the active worker crashes unexpectedly (fail orphaned pending
 *   requests cleanly, respawn with backoff, and replay initialization).
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export type JsonRpcId = string | number;

export interface JsonRpcMessage {
  jsonrpc?: string;
  id?: JsonRpcId | null;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: {
    code: number;
    message: string;
    data?: unknown;
  };
  [key: string]: unknown;
}

export interface WorkerSpawnSpec {
  command: string;
  args: string[];
  env?: NodeJS.ProcessEnv;
  cwd?: string;
}

export interface McpSupervisorOptions {
  /** Vault directory path passed as `--dir <vaultPath>` to the worker. */
  vaultPath?: string;
  /** Optional explicit CLI entry file path for default worker spawning. */
  cliEntryPath?: string;
  /** Optional static override for worker command (primarily for tests). */
  workerCommand?: string;
  /** Optional static override for worker args (primarily for tests). */
  workerArgs?: string[];
  /** Optional per-attempt worker factory (primarily for rollback/timeout tests). */
  resolveWorkerSpec?: (context: {
    attempt: number;
    reason: 'initial' | 'restart' | 'respawn';
  }) => WorkerSpawnSpec;
  /** Host input stream (defaults to `process.stdin`). */
  stdin?: NodeJS.ReadableStream;
  /** Host output stream (defaults to `process.stdout`). */
  stdout?: NodeJS.WritableStream;
  /** Diagnostic stderr stream (defaults to `process.stderr`). */
  stderr?: NodeJS.WritableStream;
  /** Timeout for the 3-step readiness probe in ms (default: 10000). */
  probeTimeoutMs?: number;
  /** Wait time after SIGTERM before SIGKILL when stopping an old worker (default: 2000). */
  gracefulKillTimeoutMs?: number;
  /** Base delay in ms for unexpected-crash self-healing respawn (default: 250). */
  respawnBaseDelayMs?: number;
  /** Optional explicit path to `app.html` for `uiHash` computation. */
  appHtmlPath?: string;
  /** Bind SIGINT/SIGTERM/stdin-end shutdown handlers (defaults to true when using `process.stdin`). */
  bindProcessSignals?: boolean;
  /** Optional exit hook instead of calling `process.exit()` (useful for in-process tests). */
  onExit?: (code: number) => void;
}

const MAX_LINE_BUFFER_BYTES = 32 * 1024 * 1024;
const MAX_STDERR_TAIL_CHARS = 4096;
const DEFAULT_PROBE_TIMEOUT_MS = 10_000;
const DEFAULT_GRACEFUL_KILL_MS = 2_000;
const DEFAULT_RESPAWN_BASE_DELAY_MS = 250;
const MAX_RESPAWN_DELAY_MS = 5_000;
const OLD_WORKER_DRAIN_MS = 500;

/**
 * Compute the 12-character SHA-256 hex digest of the compiled MemLoom MCP App
 * HTML bundle (`dist/mcp/app.html`). Returns `''` if the bundle is not found.
 */
export async function computeMcpAppUiHash(explicitPath?: string): Promise<string> {
  const candidates: string[] = [];
  if (explicitPath?.trim()) {
    candidates.push(path.resolve(explicitPath.trim()));
  }
  const envHtmlPath = process.env.MEMLOOM_APP_HTML?.trim();
  if (envHtmlPath) {
    candidates.push(path.resolve(envHtmlPath));
  }

  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  // Built layout: dist/mcp/supervisor.js -> dist/mcp/app.html
  candidates.push(path.resolve(currentDir, 'app.html'));
  // Source / dev / Vitest layout: src/mcp/supervisor.ts -> dist/mcp/app.html
  candidates.push(path.resolve(currentDir, '../../dist/mcp/app.html'));
  candidates.push(path.resolve(process.cwd(), 'dist/mcp/app.html'));

  for (const filePath of candidates) {
    try {
      const buf = await fs.readFile(filePath);
      if (buf.byteLength > 0) {
        return createHash('sha256').update(buf).digest('hex').slice(0, 12);
      }
    } catch {
      // Try next candidate
    }
  }
  return '';
}

class LineFramingBuffer {
  private buffer: Buffer | undefined;
  private readonly maxBytes: number;

  constructor(maxBytes = MAX_LINE_BUFFER_BYTES) {
    this.maxBytes = maxBytes;
  }

  append(chunk: Buffer | string): string[] {
    const incoming = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
    const nextSize = (this.buffer?.byteLength ?? 0) + incoming.byteLength;
    if (nextSize > this.maxBytes) {
      this.buffer = undefined;
      throw new Error(`JSON-RPC stdio line exceeded maximum size of ${this.maxBytes} bytes`);
    }
    this.buffer = this.buffer ? Buffer.concat([this.buffer, incoming]) : incoming;

    const lines: string[] = [];
    while (this.buffer) {
      const buf: Buffer = this.buffer;
      const nlIdx = buf.indexOf(0x0a);
      if (nlIdx === -1) break;
      const line = buf.subarray(0, nlIdx).toString('utf8').replace(/\r$/, '');
      this.buffer =
        nlIdx + 1 < buf.byteLength ? buf.subarray(nlIdx + 1) : undefined;
      if (line.trim().length > 0) {
        lines.push(line);
      }
    }
    return lines;
  }

  clear(): void {
    this.buffer = undefined;
  }
}

function idKey(id: JsonRpcId): string {
  return `${typeof id}:${String(id)}`;
}

function hasRequestId(msg: JsonRpcMessage): msg is JsonRpcMessage & { id: JsonRpcId } {
  return typeof msg.id === 'string' || typeof msg.id === 'number';
}

function formatStderrSnippet(stderrTail: string, maxChars = 400): string {
  const cleaned = stderrTail
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .join(' | ');
  if (!cleaned) return '';
  return cleaned.length > maxChars ? `...${cleaned.slice(-maxChars)}` : cleaned;
}

function resolveDefaultWorkerSpec(options: McpSupervisorOptions): WorkerSpawnSpec {
  const dirArgs = options.vaultPath ? ['--dir', options.vaultPath] : [];
  if (options.workerCommand) {
    return {
      command: options.workerCommand,
      args: options.workerArgs ? [...options.workerArgs] : ['mcp', '--direct', ...dirArgs],
    };
  }

  if (options.cliEntryPath) {
    return {
      command: process.execPath,
      args: [path.resolve(options.cliEntryPath), 'mcp', '--direct', ...dirArgs],
    };
  }

  const currentFile = fileURLToPath(import.meta.url);
  const currentDir = path.dirname(currentFile);

  if (currentFile.endsWith('.js') || currentFile.endsWith('.mjs')) {
    const builtCli = path.resolve(currentDir, '../cli/index.js');
    if (existsSync(builtCli)) {
      return {
        command: process.execPath,
        args: [builtCli, 'mcp', '--direct', ...dirArgs],
      };
    }
  }

  // Dev / tsx execution: preserve tsx preload execArgv when invoking src/cli/index.ts
  const srcCli = path.resolve(currentDir, '../cli/index.ts');
  const hasTsxLoader = process.execArgv.some((arg) => arg.toLowerCase().includes('tsx'));
  if (hasTsxLoader && existsSync(srcCli)) {
    return {
      command: process.execPath,
      args: [...process.execArgv, srcCli, 'mcp', '--direct', ...dirArgs],
    };
  }

  // Fallback to built dist/cli/index.js (e.g., when called from Vitest in source mode)
  const distCli = path.resolve(currentDir, '../../dist/cli/index.js');
  if (existsSync(distCli)) {
    return {
      command: process.execPath,
      args: [distCli, 'mcp', '--direct', ...dirArgs],
    };
  }

  // Last resort: use process.argv[1]
  const fallbackEntry = process.argv[1] ? path.resolve(process.argv[1]) : distCli;
  return {
    command: process.execPath,
    args: [fallbackEntry, 'mcp', '--direct', ...dirArgs],
  };
}

class ManagedWorker {
  readonly child: ChildProcess;
  readonly framer = new LineFramingBuffer();
  stderrTail = '';
  stopping = false;
  exited = false;
  closed = false;
  exitCode: number | null = null;
  exitSignal: NodeJS.Signals | null = null;
  spawnError: Error | null = null;

  private readonly exitResolvers: Array<() => void> = [];
  private exitNotified = false;
  private closeFallbackTimer: NodeJS.Timeout | null = null;
  private onLineHandler: ((line: string) => void) | null = null;
  private onFrameErrorHandler: ((err: Error) => void) | null = null;
  private onExitHandler: ((code: number | null, signal: NodeJS.Signals | null) => void) | null = null;
  private onErrorHandler: ((err: Error) => void) | null = null;
  private readonly forwardStderr?: NodeJS.WritableStream;

  constructor(
    spec: WorkerSpawnSpec,
    options?: { forwardStderr?: NodeJS.WritableStream }
  ) {
    this.forwardStderr = options?.forwardStderr;
    this.child = spawn(spec.command, spec.args, {
      cwd: spec.cwd,
      env: {
        ...process.env,
        ...(spec.env ?? {}),
        MEMLOOM_MCP_SUPERVISED: '1',
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    this.child.stdin?.on('error', () => {
      // Ignore EPIPE / broken pipe errors when child exits mid-write
    });

    this.child.stdout?.on('data', (chunk: Buffer | string) => {
      try {
        const lines = this.framer.append(chunk);
        for (const line of lines) {
          this.onLineHandler?.(line);
        }
      } catch (err) {
        const error = err instanceof Error ? err : new Error(String(err));
        this.onFrameErrorHandler?.(error);
      }
    });

    this.child.stderr?.on('data', (chunk: Buffer | string) => {
      const text = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : chunk;
      this.stderrTail += text;
      if (this.stderrTail.length > MAX_STDERR_TAIL_CHARS) {
        this.stderrTail = this.stderrTail.slice(-MAX_STDERR_TAIL_CHARS);
      }
      if (this.forwardStderr && !this.stopping) {
        try {
          this.forwardStderr.write(text);
        } catch {
          // Ignore stderr write errors
        }
      }
    });

    this.child.on('error', (err) => {
      this.spawnError = err;
      this.onErrorHandler?.(err);
    });

    this.child.on('exit', (code, signal) => {
      this.exited = true;
      this.exitCode = code;
      this.exitSignal = signal;
      this.resolveExitWaiters();
      // Defer exit notification briefly until 'close' so stderr finishes flushing
      if (!this.exitNotified && !this.closeFallbackTimer) {
        this.closeFallbackTimer = setTimeout(() => {
          this.closeFallbackTimer = null;
          this.notifyExitOnce();
        }, 120);
        this.closeFallbackTimer.unref?.();
      }
    });

    this.child.on('close', (code, signal) => {
      this.closed = true;
      if (!this.exited) {
        this.exited = true;
        this.exitCode = code;
        this.exitSignal = signal;
        this.resolveExitWaiters();
      }
      if (this.closeFallbackTimer) {
        clearTimeout(this.closeFallbackTimer);
        this.closeFallbackTimer = null;
      }
      this.notifyExitOnce();
    });
  }

  private notifyExitOnce(): void {
    if (this.exitNotified) return;
    this.exitNotified = true;
    this.onExitHandler?.(this.exitCode, this.exitSignal);
  }

  get pid(): number {
    return this.child.pid ?? 0;
  }

  setHandlers(handlers: {
    onLine?: ((line: string) => void) | null;
    onFrameError?: ((err: Error) => void) | null;
    onExit?: ((code: number | null, signal: NodeJS.Signals | null) => void) | null;
    onError?: ((err: Error) => void) | null;
  }): void {
    this.onLineHandler = handlers.onLine ?? null;
    this.onFrameErrorHandler = handlers.onFrameError ?? null;
    this.onExitHandler = handlers.onExit ?? null;
    this.onErrorHandler = handlers.onError ?? null;
  }

  sendMessage(msg: JsonRpcMessage): boolean {
    if (this.exited || !this.child.stdin || this.child.stdin.destroyed) {
      return false;
    }
    try {
      this.child.stdin.write(JSON.stringify(msg) + '\n');
      return true;
    } catch {
      return false;
    }
  }

  waitForExit(): Promise<void> {
    if (this.exited) return Promise.resolve();
    return new Promise((resolve) => {
      this.exitResolvers.push(resolve);
    });
  }

  private resolveExitWaiters(): void {
    while (this.exitResolvers.length > 0) {
      const resolve = this.exitResolvers.shift();
      resolve?.();
    }
  }

  async terminateGracefully(gracefulMs = DEFAULT_GRACEFUL_KILL_MS): Promise<void> {
    this.stopping = true;
    if (this.exited) return;

    try {
      this.child.stdin?.end();
    } catch {
      // Ignore
    }

    try {
      this.child.kill('SIGTERM');
    } catch {
      // Process may already be gone
    }

    if (this.exited) return;

    let killTimer: NodeJS.Timeout | null = null;
    const waitPromise = this.waitForExit();
    const timeoutPromise = new Promise<void>((resolve) => {
      killTimer = setTimeout(() => {
        if (!this.exited) {
          try {
            this.child.kill('SIGKILL');
          } catch {
            // Ignore
          }
        }
        resolve();
      }, Math.max(50, gracefulMs));
      killTimer.unref?.();
    });

    await Promise.race([waitPromise, timeoutPromise]);
    if (killTimer) {
      clearTimeout(killTimer);
    }
    if (!this.exited) {
      // Give SIGKILL a brief moment to reap the process cleanly
      await Promise.race([
        waitPromise,
        new Promise<void>((resolve) => {
          const t = setTimeout(resolve, 500);
          t.unref?.();
        }),
      ]);
    }
  }
}

interface PendingHostRequest {
  id: JsonRpcId;
  method: string;
  worker: ManagedWorker;
}

export class McpSupervisor {
  private readonly options: McpSupervisorOptions;
  private readonly stdin: NodeJS.ReadableStream;
  private readonly stdout: NodeJS.WritableStream;
  private readonly stderr: NodeJS.WritableStream;
  private readonly probeTimeoutMs: number;
  private readonly gracefulKillTimeoutMs: number;
  private readonly respawnBaseDelayMs: number;
  private readonly bindProcessSignals: boolean;

  private readonly hostFramer = new LineFramingBuffer();
  private readonly pendingHostRequests = new Map<string, PendingHostRequest>();
  private readonly queuedDuringRespawn: JsonRpcMessage[] = [];

  private activeWorker: ManagedWorker | null = null;
  private candidateWorker: ManagedWorker | null = null;
  private spawnAttempt = 0;
  private started = false;
  private shuttingDown = false;
  private restartInFlight = false;
  private consecutiveCrashes = 0;
  private respawnTimer: NodeJS.Timeout | null = null;
  private respawning = false;

  private capturedInitializeParams: Record<string, unknown> | null = null;
  private hostInitializedNotified = false;

  private readonly onHostData: (chunk: Buffer | string) => void;
  private readonly onHostEnd: () => void;
  private readonly onHostError: () => void;
  private readonly onSigInt: () => void;
  private readonly onSigTerm: () => void;

  constructor(options: McpSupervisorOptions = {}) {
    this.options = options;
    this.stdin = options.stdin ?? process.stdin;
    this.stdout = options.stdout ?? process.stdout;
    this.stderr = options.stderr ?? process.stderr;
    this.probeTimeoutMs = options.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
    this.gracefulKillTimeoutMs =
      options.gracefulKillTimeoutMs ?? DEFAULT_GRACEFUL_KILL_MS;
    this.respawnBaseDelayMs =
      options.respawnBaseDelayMs ?? DEFAULT_RESPAWN_BASE_DELAY_MS;
    this.bindProcessSignals =
      options.bindProcessSignals ?? this.stdin === process.stdin;

    this.onHostData = (chunk) => {
      if (this.shuttingDown) return;
      try {
        const lines = this.hostFramer.append(chunk);
        for (const line of lines) {
          this.handleHostLine(line);
        }
      } catch (err) {
        this.logStderr(
          `Host stdin framing error: ${err instanceof Error ? err.message : String(err)}`
        );
      }
    };

    this.onHostEnd = () => {
      void this.shutdown(0);
    };

    this.onHostError = () => {
      void this.shutdown(0);
    };

    this.onSigInt = () => {
      void this.shutdown(0);
    };

    this.onSigTerm = () => {
      void this.shutdown(0);
    };
  }

  get activePid(): number {
    return this.activeWorker?.pid ?? 0;
  }

  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;

    const initialWorker = this.spawnWorker('initial');
    this.attachActiveWorker(initialWorker);

    this.stdin.on('data', this.onHostData);
    this.stdin.on('end', this.onHostEnd);
    this.stdin.on('close', this.onHostEnd);
    this.stdin.on('error', this.onHostError);

    if (this.bindProcessSignals) {
      process.once('SIGINT', this.onSigInt);
      process.once('SIGTERM', this.onSigTerm);
    }
  }

  private logStderr(message: string): void {
    try {
      this.stderr.write(`[memloom-supervisor] ${message}\n`);
    } catch {
      // Ignore stderr failures
    }
  }

  private sendToHost(msg: JsonRpcMessage): void {
    if (this.shuttingDown) return;
    try {
      this.stdout.write(JSON.stringify(msg) + '\n');
    } catch {
      // Host pipe may have closed
    }
  }

  private spawnWorker(reason: 'initial' | 'restart' | 'respawn'): ManagedWorker {
    this.spawnAttempt += 1;
    const spec = this.options.resolveWorkerSpec
      ? this.options.resolveWorkerSpec({ attempt: this.spawnAttempt, reason })
      : resolveDefaultWorkerSpec(this.options);
    return new ManagedWorker(spec, {
      forwardStderr: reason === 'restart' ? undefined : this.stderr,
    });
  }

  private attachActiveWorker(worker: ManagedWorker): void {
    this.activeWorker = worker;
    worker.setHandlers({
      onLine: (line) => {
        if (this.shuttingDown) return;
        let parsed: JsonRpcMessage;
        try {
          parsed = JSON.parse(line) as JsonRpcMessage;
        } catch {
          this.logStderr(
            `Dropped non-JSON stdout line from active worker (pid=${worker.pid}): ${line.slice(0, 200)}`
          );
          return;
        }

        // Remove from pending tracking if this is a JSON-RPC response
        if (hasRequestId(parsed) && typeof parsed.method !== 'string') {
          this.pendingHostRequests.delete(idKey(parsed.id));
        }

        // Once worker responds cleanly, reset consecutive crash counter
        if (worker === this.activeWorker) {
          this.consecutiveCrashes = 0;
        }

        this.sendToHost(parsed);
      },
      onFrameError: (err) => {
        this.logStderr(`Active worker framing error (pid=${worker.pid}): ${err.message}`);
      },
      onError: (err) => {
        this.logStderr(`Active worker spawn error: ${err.message}`);
        if (!worker.stopping && !this.shuttingDown && worker === this.activeWorker) {
          this.handleUnexpectedWorkerExit(worker, null, null, err.message);
        }
      },
      onExit: (code, signal) => {
        if (worker.stopping || this.shuttingDown) {
          return;
        }
        if (worker === this.activeWorker) {
          this.handleUnexpectedWorkerExit(worker, code, signal);
        }
      },
    });
  }

  private handleUnexpectedWorkerExit(
    worker: ManagedWorker,
    code: number | null,
    signal: NodeJS.Signals | null,
    spawnErrorMsg?: string
  ): void {
    if (this.activeWorker === worker) {
      this.activeWorker = null;
    }

    const detail = spawnErrorMsg
      ? `spawn error: ${spawnErrorMsg}`
      : `code=${code ?? 'null'}, signal=${signal ?? 'null'}`;
    const stderrSnippet = formatStderrSnippet(worker.stderrTail, 240);
    const fullDetail = stderrSnippet ? `${detail} (${stderrSnippet})` : detail;

    // Fail any orphaned pending requests that were in flight on the crashed worker
    for (const [key, pending] of this.pendingHostRequests.entries()) {
      if (pending.worker === worker) {
        this.pendingHostRequests.delete(key);
        this.sendToHost({
          jsonrpc: '2.0',
          id: pending.id,
          error: {
            code: -32000,
            message: `MCP worker exited unexpectedly (${fullDetail}); supervisor is auto-restarting worker`,
          },
        });
      }
    }

    if (this.shuttingDown || this.respawning) {
      return;
    }

    this.consecutiveCrashes += 1;
    const delayMs = Math.min(
      MAX_RESPAWN_DELAY_MS,
      this.respawnBaseDelayMs * Math.pow(2, Math.max(0, this.consecutiveCrashes - 1))
    );
    this.logStderr(
      `Active worker exited unexpectedly (${fullDetail}). Respawning in ${delayMs}ms (attempt #${this.consecutiveCrashes})...`
    );

    this.respawning = true;
    this.respawnTimer = setTimeout(() => {
      this.respawnTimer = null;
      void this.performSelfHealRespawn();
    }, delayMs);
    this.respawnTimer.unref?.();
  }

  private async performSelfHealRespawn(): Promise<void> {
    if (this.shuttingDown) {
      this.respawning = false;
      return;
    }

    const replacement = this.spawnWorker('respawn');
    try {
      if (this.capturedInitializeParams) {
        await this.probeCandidate(replacement, { skipToolsList: false });
      }
      if (this.shuttingDown) {
        await replacement.terminateGracefully(300);
        return;
      }

      this.attachActiveWorker(replacement);
      this.respawning = false;
      this.consecutiveCrashes = 0;

      // Notify host that tools/resources may have refreshed
      this.sendToHost({
        jsonrpc: '2.0',
        method: 'notifications/tools/list_changed',
      });
      this.sendToHost({
        jsonrpc: '2.0',
        method: 'notifications/resources/list_changed',
      });

      // Flush any host messages buffered while respawning
      const queued = this.queuedDuringRespawn.splice(0, this.queuedDuringRespawn.length);
      for (const msg of queued) {
        this.forwardMessageToActiveWorker(msg);
      }
    } catch (err) {
      await replacement.terminateGracefully(300);
      this.respawning = false;
      const errMsg = err instanceof Error ? err.message : String(err);
      this.logStderr(`Self-heal respawn failed: ${errMsg}`);

      // Fail any queued messages so the host does not hang forever
      const queued = this.queuedDuringRespawn.splice(0, this.queuedDuringRespawn.length);
      for (const msg of queued) {
        if (hasRequestId(msg)) {
          this.sendToHost({
            jsonrpc: '2.0',
            id: msg.id,
            error: {
              code: -32000,
              message: `MCP worker respawn failed: ${errMsg}`,
            },
          });
        }
      }
    }
  }

  private handleHostLine(line: string): void {
    let msg: JsonRpcMessage;
    try {
      msg = JSON.parse(line) as JsonRpcMessage;
    } catch {
      this.logStderr(`Ignored invalid JSON line from host stdin: ${line.slice(0, 200)}`);
      return;
    }

    // Capture session init handshake for candidate replay
    if (msg.method === 'initialize') {
      this.capturedInitializeParams =
        msg.params && typeof msg.params === 'object'
          ? { ...msg.params }
          : {};
    } else if (msg.method === 'notifications/initialized') {
      this.hostInitializedNotified = true;
    }

    // Intercept app_restart_server tool calls
    if (
      msg.method === 'tools/call' &&
      hasRequestId(msg) &&
      msg.params &&
      typeof msg.params === 'object' &&
      msg.params.name === 'app_restart_server'
    ) {
      void this.handleRestartServerCall(msg);
      return;
    }

    this.forwardMessageToActiveWorker(msg);
  }

  private forwardMessageToActiveWorker(msg: JsonRpcMessage): void {
    const worker = this.activeWorker;
    if (!worker || worker.exited) {
      if (this.respawning) {
        this.queuedDuringRespawn.push(msg);
        return;
      }
      if (hasRequestId(msg)) {
        this.sendToHost({
          jsonrpc: '2.0',
          id: msg.id,
          error: {
            code: -32000,
            message: 'No active MCP worker available',
          },
        });
      }
      return;
    }

    if (hasRequestId(msg) && typeof msg.method === 'string') {
      this.pendingHostRequests.set(idKey(msg.id), {
        id: msg.id,
        method: msg.method,
        worker,
      });
    }

    const ok = worker.sendMessage(msg);
    if (!ok && hasRequestId(msg)) {
      this.pendingHostRequests.delete(idKey(msg.id));
      this.sendToHost({
        jsonrpc: '2.0',
        id: msg.id,
        error: {
          code: -32000,
          message: 'Failed to write request to active MCP worker stdin',
        },
      });
    }
  }

  private buildToolCallResponse(
    reqId: JsonRpcId,
    payload: Record<string, unknown>
  ): JsonRpcMessage {
    return {
      jsonrpc: '2.0',
      id: reqId,
      result: {
        isError: false,
        content: [
          {
            type: 'text',
            text: JSON.stringify(payload),
          },
        ],
        structuredContent: payload,
      },
    };
  }

  private async handleRestartServerCall(
    req: JsonRpcMessage & { id: JsonRpcId }
  ): Promise<void> {
    const started = Date.now();
    const oldWorker = this.activeWorker;
    const oldPid = oldWorker?.pid ?? 0;

    if (this.restartInFlight) {
      this.sendToHost(
        this.buildToolCallResponse(req.id, {
          ok: false,
          mode: 'supervisor',
          rolledBack: false,
          pid: oldPid,
          previousPid: oldPid,
          durationMs: 0,
          error: 'Restart already in progress',
          restartedAt: new Date().toISOString(),
        })
      );
      return;
    }

    this.restartInFlight = true;
    const rawArgs =
      req.params?.arguments && typeof req.params.arguments === 'object'
        ? (req.params.arguments as Record<string, unknown>)
        : {};
    const clientUiHash =
      typeof rawArgs.clientUiHash === 'string' ? rawArgs.clientUiHash.trim() : '';

    const candidate = this.spawnWorker('restart');
    this.candidateWorker = candidate;

    try {
      // 3-step readiness probe against the standby candidate:
      // 1) initialize -> verify result.serverInfo
      // 2) notifications/initialized
      // 3) tools/list -> verify result.tools.length > 0
      const { toolsCount } = await this.probeCandidate(candidate);

      if (this.shuttingDown) {
        await candidate.terminateGracefully(300);
        return;
      }

      // Atomic swap: point activeWorker to the verified candidate
      this.candidateWorker = null;
      this.attachActiveWorker(candidate);

      // Drain any brief in-flight requests on oldWorker, then terminate cleanly
      if (oldWorker && oldWorker !== candidate) {
        await this.drainWorkerPendingRequests(oldWorker, OLD_WORKER_DRAIN_MS);
        await oldWorker.terminateGracefully(this.gracefulKillTimeoutMs);
        // Fail and clean up any undrained requests still mapped to the terminated worker
        for (const [key, pending] of this.pendingHostRequests.entries()) {
          if (pending.worker === oldWorker) {
            this.pendingHostRequests.delete(key);
            this.sendToHost({
              jsonrpc: '2.0',
              id: pending.id,
              error: {
                code: -32000,
                message: 'MCP worker restarted before in-flight request completed',
              },
            });
          }
        }
      }

      const uiHash = await computeMcpAppUiHash(this.options.appHtmlPath);
      const uiChanged = Boolean(clientUiHash && uiHash && clientUiHash !== uiHash);
      const durationMs = Math.max(0, Date.now() - started);
      const restartedAt = new Date().toISOString();

      // Emit MCP list_changed notifications so host refreshes tools & UI resources
      this.sendToHost({
        jsonrpc: '2.0',
        method: 'notifications/tools/list_changed',
      });
      this.sendToHost({
        jsonrpc: '2.0',
        method: 'notifications/resources/list_changed',
      });

      this.sendToHost(
        this.buildToolCallResponse(req.id, {
          ok: true,
          mode: 'supervisor',
          rolledBack: false,
          previousPid: oldPid,
          pid: candidate.pid,
          durationMs,
          toolsCount,
          uiHash,
          uiChanged,
          restartedAt,
        })
      );
    } catch (err) {
      // Rollback path: kill failed candidate and leave oldWorker completely untouched!
      this.candidateWorker = null;
      await candidate.terminateGracefully(300);

      const durationMs = Math.max(0, Date.now() - started);
      const restartedAt = new Date().toISOString();
      const reason = err instanceof Error ? err.message : String(err);

      this.sendToHost(
        this.buildToolCallResponse(req.id, {
          ok: false,
          mode: 'supervisor',
          rolledBack: true,
          pid: oldPid,
          previousPid: oldPid,
          durationMs,
          error: reason,
          restartedAt,
        })
      );
    } finally {
      this.restartInFlight = false;
    }
  }

  private async drainWorkerPendingRequests(
    worker: ManagedWorker,
    maxWaitMs: number
  ): Promise<void> {
    const hasPending = () => {
      for (const req of this.pendingHostRequests.values()) {
        if (req.worker === worker) return true;
      }
      return false;
    };

    if (!hasPending()) return;

    const deadline = Date.now() + maxWaitMs;
    while (hasPending() && Date.now() < deadline && !worker.exited) {
      await new Promise<void>((resolve) => setTimeout(resolve, 20));
    }
  }

  /**
   * Execute the 3-step readiness probe against a standby candidate worker:
   * 1. `initialize` -> validate `result.serverInfo`
   * 2. `notifications/initialized`
   * 3. `tools/list` -> validate non-empty `result.tools`
   */
  private probeCandidate(
    candidate: ManagedWorker,
    opts?: { skipToolsList?: boolean }
  ): Promise<{ toolsCount: number }> {
    const initId = '__memloom_probe_init__';
    const toolsId = '__memloom_probe_tools__';
    const timeoutMs = this.probeTimeoutMs;

    const initParams = this.capturedInitializeParams ?? {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'memloom-supervisor', version: '0.4.0' },
    };

    return new Promise<{ toolsCount: number }>((resolve, reject) => {
      let settled = false;
      let stage: 'initialize' | 'tools/list' = 'initialize';

      const fail = (reason: string) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        candidate.setHandlers({});
        const stderrSnippet = formatStderrSnippet(candidate.stderrTail);
        const fullMessage =
          stderrSnippet && !reason.includes(stderrSnippet)
            ? `${reason} (stderr: ${stderrSnippet})`
            : reason;
        reject(new Error(fullMessage));
      };

      const succeed = (toolsCount: number) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        candidate.setHandlers({});
        resolve({ toolsCount });
      };

      const timer = setTimeout(() => {
        fail(`Candidate readiness probe timed out after ${timeoutMs}ms during ${stage}`);
      }, timeoutMs);
      timer.unref?.();

      candidate.setHandlers({
        onError: (err) => {
          fail(`Failed to spawn candidate worker: ${err.message}`);
        },
        onFrameError: (err) => {
          fail(`Candidate worker framing error during ${stage}: ${err.message}`);
        },
        onExit: (code, signal) => {
          const exitDesc =
            code !== null
              ? `code ${code}`
              : signal
                ? `signal ${signal}`
                : 'unknown status';
          fail(`Candidate worker exited prematurely with ${exitDesc} during ${stage}`);
        },
        onLine: (line) => {
          let msg: JsonRpcMessage;
          try {
            msg = JSON.parse(line) as JsonRpcMessage;
          } catch {
            fail(
              `Candidate worker emitted invalid JSON during ${stage}: ${line.slice(0, 160)}`
            );
            return;
          }

          // Ignore server-initiated notifications during probe
          if (!hasRequestId(msg)) {
            return;
          }

          if (stage === 'initialize' && msg.id === initId) {
            if (msg.error) {
              fail(
                `Candidate initialize failed: ${msg.error.message || JSON.stringify(msg.error)}`
              );
              return;
            }
            const res = msg.result as Record<string, unknown> | undefined;
            const serverInfo = res?.serverInfo as Record<string, unknown> | undefined;
            if (!serverInfo || typeof serverInfo.name !== 'string') {
              fail('Candidate initialize response missing valid result.serverInfo');
              return;
            }

            // Step 2: Send notifications/initialized
            const sentNotif = candidate.sendMessage({
              jsonrpc: '2.0',
              method: 'notifications/initialized',
            });
            if (!sentNotif) {
              fail('Failed to send notifications/initialized to candidate worker');
              return;
            }

            if (opts?.skipToolsList) {
              succeed(0);
              return;
            }

            // Step 3: Send tools/list
            stage = 'tools/list';
            const sentTools = candidate.sendMessage({
              jsonrpc: '2.0',
              id: toolsId,
              method: 'tools/list',
              params: {},
            });
            if (!sentTools) {
              fail('Failed to send tools/list probe to candidate worker');
            }
            return;
          }

          if (stage === 'tools/list' && msg.id === toolsId) {
            if (msg.error) {
              fail(
                `Candidate tools/list failed: ${msg.error.message || JSON.stringify(msg.error)}`
              );
              return;
            }
            const res = msg.result as Record<string, unknown> | undefined;
            const tools = res?.tools;
            if (!Array.isArray(tools) || tools.length === 0) {
              fail('Candidate tools/list returned empty or invalid result.tools');
              return;
            }
            succeed(tools.length);
          }
        },
      });

      if (candidate.spawnError) {
        fail(`Failed to spawn candidate worker: ${candidate.spawnError.message}`);
        return;
      }
      if (candidate.closed) {
        fail(
          `Candidate worker exited prematurely with code ${candidate.exitCode ?? 'null'} during ${stage}`
        );
        return;
      }

      // Step 1: Send initialize (skip write error if already exiting and waiting for close)
      const sentInit = candidate.sendMessage({
        jsonrpc: '2.0',
        id: initId,
        method: 'initialize',
        params: initParams,
      });
      if (!sentInit && !candidate.exited) {
        fail('Failed to send initialize probe to candidate worker');
      }
    });
  }

  async shutdown(exitCode = 0): Promise<void> {
    if (this.shuttingDown) return;
    this.shuttingDown = true;

    if (this.respawnTimer) {
      clearTimeout(this.respawnTimer);
      this.respawnTimer = null;
    }

    this.stdin.off('data', this.onHostData);
    this.stdin.off('end', this.onHostEnd);
    this.stdin.off('close', this.onHostEnd);
    this.stdin.off('error', this.onHostError);

    if (this.bindProcessSignals) {
      process.off('SIGINT', this.onSigInt);
      process.off('SIGTERM', this.onSigTerm);
    }

    const workersToStop: ManagedWorker[] = [];
    if (this.candidateWorker) {
      workersToStop.push(this.candidateWorker);
      this.candidateWorker = null;
    }
    if (this.activeWorker) {
      workersToStop.push(this.activeWorker);
      this.activeWorker = null;
    }

    await Promise.all(
      workersToStop.map((w) => w.terminateGracefully(this.gracefulKillTimeoutMs))
    );

    if (this.options.onExit) {
      this.options.onExit(exitCode);
    } else if (this.bindProcessSignals) {
      process.exit(exitCode);
    }
  }
}

/**
 * Start the MemLoom Zero-Drop Atomic MCP Supervisor over stdio.
 */
export async function startMcpSupervisor(
  options?: McpSupervisorOptions
): Promise<McpSupervisor> {
  const supervisor = new McpSupervisor(options);
  await supervisor.start();
  return supervisor;
}
