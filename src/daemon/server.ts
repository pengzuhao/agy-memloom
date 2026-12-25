import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import type {
  MemoryIndexQuery,
  PrefetchQuery,
  SearchQuery,
} from '../types.js';
import type { TimelineQueryOptions } from '../index/sqlite-schema.js';
import type { MemLoomEngine } from '../service.js';
import {
  DAEMON_PROTOCOL_VERSION,
  MAX_DAEMON_LINE_BYTES,
  generateDaemonToken,
  isPidAlive,
  parseDaemonDiscovery,
  resolveDaemonDiscoveryPath,
  resolveDefaultSocketPath,
  verifyTokenTimingSafe,
  writeDaemonDiscoveryAtomic,
  type DaemonDiscoveryInfo,
  type DaemonMethod,
  type DaemonPingResult,
  type DaemonRpcRequest,
  type DaemonRpcResponse,
  type DaemonTransportKind,
} from './protocol.js';

export interface MemLoomDaemonServerOptions {
  /** Single-owner `MemLoomEngine` instance served by this daemon. */
  engine: MemLoomEngine;
  /** Transport selection: `'auto'` uses UDS on POSIX and `127.0.0.1` TCP on Windows. */
  transport?: 'auto' | DaemonTransportKind;
  /** Explicit UDS socket path (when `transport` resolves to `'unix'`). */
  socketPath?: string;
  /** Localhost bind host (when `transport` resolves to `'tcp'`, defaults to `'127.0.0.1'`). */
  host?: string;
  /** Localhost bind port (when `transport` resolves to `'tcp'`, defaults to `0` ephemeral). */
  port?: number;
  /** Debounce window (ms) for `fs.watch` dirty notifications. Defaults to `150`. */
  watchDebounceMs?: number;
  /** Enable `fs.watch` on vault subdirectories (`memories/`, `inbox/`, `sources/`). Defaults to `true`. */
  watchVault?: boolean;
}

const SUPPORTED_METHODS = new Set<DaemonMethod>([
  'ping',
  'prefetch',
  'search',
  'get',
  'catalog',
  'index',
  'timeline',
  'stats',
  'health',
  'sync',
  'shutdown',
]);

/**
 * Single-owner local IPC JSON-RPC daemon server over UDS (POSIX) or localhost TCP
 * with bearer token auth (`0o600` `<vault>/.memloom/daemon.json`) and debounced
 * `fs.watch` dirty-sync notifications.
 */
export class MemLoomDaemonServer {
  private readonly engine: MemLoomEngine;
  private readonly transportPref: 'auto' | DaemonTransportKind;
  private readonly explicitSocketPath?: string;
  private readonly host: string;
  private readonly port: number;
  private readonly watchDebounceMs: number;
  private readonly watchVaultEnabled: boolean;

  private server: net.Server | null = null;
  private activeSockets = new Set<net.Socket>();
  private watchers: fs.FSWatcher[] = [];
  private watchDebounceTimer: ReturnType<typeof setTimeout> | null = null;
  private info: DaemonDiscoveryInfo | null = null;
  private startedAtMs = 0;
  private stopping = false;

  constructor(options: MemLoomDaemonServerOptions) {
    this.engine = options.engine;
    this.transportPref = options.transport ?? 'auto';
    this.explicitSocketPath = options.socketPath;
    this.host = options.host ?? '127.0.0.1';
    this.port = options.port ?? 0;
    this.watchDebounceMs = Math.max(20, Math.floor(options.watchDebounceMs ?? 150));
    this.watchVaultEnabled = options.watchVault !== false;
  }

  get isRunning(): boolean {
    return this.server !== null && this.info !== null;
  }

  get discoveryInfo(): DaemonDiscoveryInfo | null {
    return this.info;
  }

  /** Start listening, register `<vault>/.memloom/daemon.json`, and attach vault watchers. */
  async start(): Promise<DaemonDiscoveryInfo> {
    if (this.info && this.server) {
      return this.info;
    }

    await this.engine.open();
    this.stopping = false;

    const effectiveTransport: DaemonTransportKind =
      this.transportPref === 'auto'
        ? process.platform === 'win32'
          ? 'tcp'
          : 'unix'
        : this.transportPref;

    const token = generateDaemonToken();
    const startedAt = new Date().toISOString();
    this.startedAtMs = Date.now();

    const server = net.createServer((socket) => {
      this.handleConnection(socket);
    });
    server.unref();

    let discovery: DaemonDiscoveryInfo;

    if (effectiveTransport === 'unix') {
      const socketPath =
        this.explicitSocketPath ?? resolveDefaultSocketPath(this.engine.vaultPath);
      fs.mkdirSync(path.dirname(socketPath), { recursive: true });
      this.cleanupStaleSocketIfSafe(socketPath);

      await new Promise<void>((resolve, reject) => {
        const onError = (err: Error) => {
          server.removeListener('listening', onListening);
          reject(err);
        };
        const onListening = () => {
          server.removeListener('error', onError);
          resolve();
        };
        server.once('error', onError);
        server.once('listening', onListening);
        server.listen(socketPath);
      });

      try {
        fs.chmodSync(socketPath, 0o600);
      } catch {
        // Best-effort permission hardening
      }

      discovery = {
        version: DAEMON_PROTOCOL_VERSION,
        pid: process.pid,
        vaultPath: this.engine.vaultPath,
        transport: 'unix',
        socketPath,
        token,
        startedAt,
      };
    } else {
      await new Promise<void>((resolve, reject) => {
        const onError = (err: Error) => {
          server.removeListener('listening', onListening);
          reject(err);
        };
        const onListening = () => {
          server.removeListener('error', onError);
          resolve();
        };
        server.once('error', onError);
        server.once('listening', onListening);
        server.listen(this.port, this.host);
      });

      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        server.close();
        throw new Error('Failed to bind MemLoom daemon TCP listener.');
      }

      discovery = {
        version: DAEMON_PROTOCOL_VERSION,
        pid: process.pid,
        vaultPath: this.engine.vaultPath,
        transport: 'tcp',
        host: this.host,
        port: addr.port,
        token,
        startedAt,
      };
    }

    this.server = server;
    this.info = discovery;
    writeDaemonDiscoveryAtomic(this.engine.vaultPath, discovery);

    if (this.watchVaultEnabled) {
      this.startWatchers();
    }

    return discovery;
  }

  /** Stop the daemon server, close watchers & sockets, and remove discovery metadata. */
  async stop(): Promise<void> {
    if (this.stopping) return;
    this.stopping = true;

    this.stopWatchers();

    for (const sock of Array.from(this.activeSockets)) {
      try {
        sock.destroy();
      } catch {
        // Ignore
      }
    }
    this.activeSockets.clear();

    const srv = this.server;
    const prevInfo = this.info;
    this.server = null;
    this.info = null;

    if (srv) {
      await new Promise<void>((resolve) => {
        try {
          srv.close(() => resolve());
        } catch {
          resolve();
        }
      });
    }

    if (prevInfo) {
      if (prevInfo.transport === 'unix' && prevInfo.socketPath) {
        try {
          fs.rmSync(prevInfo.socketPath, { force: true });
        } catch {
          // Ignore cleanup error
        }
      }

      // Only remove daemon.json if it still belongs to this daemon instance
      const discoveryPath = resolveDaemonDiscoveryPath(this.engine.vaultPath);
      try {
        const raw = fs.readFileSync(discoveryPath, 'utf8');
        const current = parseDaemonDiscovery(JSON.parse(raw));
        if (
          current &&
          current.pid === prevInfo.pid &&
          verifyTokenTimingSafe(current.token, prevInfo.token)
        ) {
          fs.rmSync(discoveryPath, { force: true });
        }
      } catch {
        // Already removed or replaced
      }
    }

    this.stopping = false;
  }

  private cleanupStaleSocketIfSafe(socketPath: string): void {
    if (!fs.existsSync(socketPath)) return;
    const discoveryPath = resolveDaemonDiscoveryPath(this.engine.vaultPath);
    try {
      const raw = fs.readFileSync(discoveryPath, 'utf8');
      const existing = parseDaemonDiscovery(JSON.parse(raw));
      if (
        existing &&
        existing.pid !== process.pid &&
        isPidAlive(existing.pid) &&
        existing.socketPath === socketPath
      ) {
        throw new Error(
          `Another live MemLoom daemon (PID ${existing.pid}) is already bound to ${socketPath}`
        );
      }
    } catch (err) {
      if (err instanceof Error && err.message.includes('Another live MemLoom daemon')) {
        throw err;
      }
    }
    try {
      fs.rmSync(socketPath, { force: true });
    } catch {
      // Ignore stale socket cleanup error
    }
  }

  private startWatchers(): void {
    const dirs = [
      this.engine.vault.paths.memoriesDir,
      this.engine.vault.paths.inboxDir,
      this.engine.vault.paths.sourcesDir,
    ];
    for (const dir of dirs) {
      if (!fs.existsSync(dir)) continue;
      try {
        const watcher = fs.watch(dir, { persistent: false }, (_event, filename) => {
          if (filename && String(filename).startsWith('.')) return;
          this.scheduleDirtyMark();
        });
        watcher.on('error', () => {
          // Ignore transient watcher errors
        });
        this.watchers.push(watcher);
      } catch {
        // Non-fatal on platforms/FS without fs.watch support
      }
    }
  }

  private scheduleDirtyMark(): void {
    if (this.watchDebounceTimer !== null) {
      clearTimeout(this.watchDebounceTimer);
    }
    this.watchDebounceTimer = setTimeout(() => {
      this.watchDebounceTimer = null;
      this.engine.markIndexDirty();
    }, this.watchDebounceMs);
    this.watchDebounceTimer.unref?.();
  }

  private stopWatchers(): void {
    if (this.watchDebounceTimer !== null) {
      clearTimeout(this.watchDebounceTimer);
      this.watchDebounceTimer = null;
    }
    for (const w of this.watchers) {
      try {
        w.close();
      } catch {
        // Ignore
      }
    }
    this.watchers = [];
  }

  private handleConnection(socket: net.Socket): void {
    this.activeSockets.add(socket);
    socket.on('close', () => {
      this.activeSockets.delete(socket);
    });
    socket.on('error', () => {
      this.activeSockets.delete(socket);
    });

    let buffer = '';
    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => {
      buffer += chunk;
      if (Buffer.byteLength(buffer, 'utf8') > MAX_DAEMON_LINE_BYTES) {
        this.writeResponse(socket, {
          id: '0',
          ok: false,
          error: { code: 'PAYLOAD_TOO_LARGE', message: 'Request line exceeds limit' },
        });
        socket.end();
        return;
      }

      let nlIdx: number;
      while ((nlIdx = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, nlIdx).trim();
        buffer = buffer.slice(nlIdx + 1);
        if (!line) continue;
        void this.processLine(socket, line);
      }
    });
  }

  private writeResponse(socket: net.Socket, response: DaemonRpcResponse): void {
    if (socket.destroyed || !socket.writable) return;
    try {
      socket.write(`${JSON.stringify(response)}\n`);
    } catch {
      // Socket closed mid-write
    }
  }

  private async processLine(socket: net.Socket, line: string): Promise<void> {
    let req: Partial<DaemonRpcRequest>;
    try {
      req = JSON.parse(line) as Partial<DaemonRpcRequest>;
    } catch {
      this.writeResponse(socket, {
        id: '0',
        ok: false,
        error: { code: 'PARSE_ERROR', message: 'Malformed JSON request' },
      });
      return;
    }

    const id = typeof req.id === 'string' && req.id ? req.id : '0';
    const expectedToken = this.info?.token ?? '';
    if (!verifyTokenTimingSafe(req.token, expectedToken)) {
      this.writeResponse(socket, {
        id,
        ok: false,
        error: { code: 'UNAUTHORIZED', message: 'Invalid daemon auth token' },
      });
      return;
    }

    const method = req.method as DaemonMethod;
    if (!SUPPORTED_METHODS.has(method)) {
      this.writeResponse(socket, {
        id,
        ok: false,
        error: {
          code: 'METHOD_NOT_FOUND',
          message: `Unknown daemon RPC method: ${String(req.method)}`,
        },
      });
      return;
    }

    const params =
      req.params && typeof req.params === 'object' && !Array.isArray(req.params)
        ? req.params
        : {};

    try {
      const result = await this.dispatchMethod(method, params);
      this.writeResponse(socket, { id, ok: true, result });
      if (method === 'shutdown') {
        setImmediate(() => {
          void this.stop();
        });
      }
    } catch (err: unknown) {
      this.writeResponse(socket, {
        id,
        ok: false,
        error: {
          code: 'INTERNAL_ERROR',
          message: err instanceof Error ? err.message : String(err),
        },
      });
    }
  }

  private async dispatchMethod(
    method: DaemonMethod,
    params: Record<string, unknown>
  ): Promise<unknown> {
    switch (method) {
      case 'ping': {
        const res: DaemonPingResult = {
          ok: true,
          pid: process.pid,
          vaultPath: this.engine.vaultPath,
          transport: this.info?.transport ?? 'unix',
          startedAt: this.info?.startedAt ?? new Date(this.startedAtMs).toISOString(),
          uptimeMs: Math.max(0, Date.now() - this.startedAtMs),
        };
        return res;
      }
      case 'prefetch':
        return this.engine.prefetch(params as unknown as PrefetchQuery);
      case 'search':
        return this.engine.search(params as unknown as SearchQuery);
      case 'get': {
        const id = typeof params.id === 'string' ? params.id : '';
        if (!id) throw new Error('Missing required param "id"');
        return this.engine.get(id, {
          recordAccess: Boolean(params.recordAccess),
        });
      }
      case 'catalog':
      case 'index':
        return this.engine.getIndexCatalog(params as unknown as MemoryIndexQuery);
      case 'timeline': {
        const memoryId =
          typeof params.memoryId === 'string' ? params.memoryId : '';
        if (!memoryId) throw new Error('Missing required param "memoryId"');
        const options =
          params.options && typeof params.options === 'object'
            ? (params.options as TimelineQueryOptions)
            : undefined;
        return this.engine.getTimeline(memoryId, options);
      }
      case 'stats':
        return this.engine.stats();
      case 'health':
        return this.engine.getHealthStats();
      case 'sync':
        return this.engine.syncIndex({
          forceFull: Boolean(params.forceFull),
        });
      case 'shutdown':
        return { stopping: true };
    }
  }
}
