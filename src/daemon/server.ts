import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import type {
  DreamOptions,
  ListMemoriesFilter,
  MemoryIndexQuery,
  MemoryTrustLevel,
  MergeMemoryInput,
  PrefetchQuery,
  SearchQuery,
  SupersedeMemoryInput,
  UpdateMemoryInput,
} from '../types.js';
import type { IngestRunOptions } from '../distiller/index.js';
import type { TimelineQueryOptions } from '../index/sqlite-schema.js';
import type {
  ApproveInboxOptions,
  MemLoomEngine,
  SaveMemoryInput,
  SaveMemoryOptions,
} from '../service.js';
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
  /** Enable `fs.watch` on vault subdirectories (`memories/`, `inbox/`, `sources/`, `wiki/`). Defaults to `true`. */
  watchVault?: boolean;
  /** Optional external read-only mount directories to watch with debounced resource updates (500–1000ms). */
  externalWatchPaths?: string[];
  /** Debounce window (ms) for external read-only mounts (defaults to `750`, within 500–1000ms). */
  externalWatchDebounceMs?: number;
  /** Optional callback fired when vault/external files or write RPCs update MCP resources. */
  onResourceUpdated?: (uris: string[]) => void;
}

export const SUPPORTED_METHODS = new Set<DaemonMethod>([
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
]);

// @contract: src/types.ts (optional read-only external mounts in VaultConfig)
interface ExternalMountConfigShape {
  externalMounts?: Array<string | { path?: string; dir?: string; readOnly?: boolean }>;
  readOnlyMounts?: Array<string | { path?: string; dir?: string }>;
  watchMounts?: Array<string | { path?: string; dir?: string }>;
}

function extractConfiguredMountPaths(config: unknown): string[] {
  if (!config || typeof config !== 'object') return [];
  const cfg = config as ExternalMountConfigShape;
  const rawLists = [
    ...(Array.isArray(cfg.externalMounts) ? cfg.externalMounts : []),
    ...(Array.isArray(cfg.readOnlyMounts) ? cfg.readOnlyMounts : []),
    ...(Array.isArray(cfg.watchMounts) ? cfg.watchMounts : []),
  ];
  const paths = new Set<string>();
  for (const item of rawLists) {
    if (typeof item === 'string' && item.trim()) {
      paths.add(path.resolve(item.trim()));
    } else if (item && typeof item === 'object') {
      const candidate =
        typeof item.path === 'string' && item.path.trim()
          ? item.path.trim()
          : typeof item.dir === 'string' && item.dir.trim()
            ? item.dir.trim()
            : '';
      if (candidate) {
        paths.add(path.resolve(candidate));
      }
    }
  }
  return Array.from(paths);
}

/**
 * Single-owner local IPC JSON-RPC daemon server over UDS (POSIX) or localhost TCP
 * with bearer token auth (`0o600` `<vault>/.memloom/daemon.json`), full read+write
 * MCP RPC support, and debounced `fs.watch` dirty-sync + resource update notifications.
 */
export class MemLoomDaemonServer {
  private readonly engine: MemLoomEngine;
  private readonly transportPref: 'auto' | DaemonTransportKind;
  private readonly explicitSocketPath?: string;
  private readonly host: string;
  private readonly port: number;
  private readonly watchDebounceMs: number;
  private readonly watchVaultEnabled: boolean;
  private readonly explicitExternalWatchPaths: string[];
  private readonly externalWatchDebounceMs: number;
  private resourceUpdateHandler: ((uris: string[]) => void) | null;

  private server: net.Server | null = null;
  private activeSockets = new Set<net.Socket>();
  private watchers: fs.FSWatcher[] = [];
  private watchDebounceTimer: ReturnType<typeof setTimeout> | null = null;
  private externalWatchDebounceTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingVaultNotifyUris = new Set<string>();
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
    this.explicitExternalWatchPaths = Array.isArray(options.externalWatchPaths)
      ? options.externalWatchPaths
          .filter((p): p is string => typeof p === 'string' && p.trim().length > 0)
          .map((p) => path.resolve(p.trim()))
      : [];
    this.externalWatchDebounceMs = Math.max(
      50,
      Math.min(
        5_000,
        Math.floor(options.externalWatchDebounceMs ?? 750)
      )
    );
    this.resourceUpdateHandler = options.onResourceUpdated ?? null;
  }

  get isRunning(): boolean {
    return this.server !== null && this.info !== null;
  }

  get discoveryInfo(): DaemonDiscoveryInfo | null {
    return this.info;
  }

  setResourceUpdateHandler(
    handler: ((uris: string[]) => void) | null
  ): void {
    this.resourceUpdateHandler = handler;
  }

  private emitResourceUpdated(uris: string[]): void {
    if (!this.resourceUpdateHandler || uris.length === 0) return;
    try {
      this.resourceUpdateHandler(Array.from(new Set(uris)));
    } catch {
      // Never fail watcher or RPC because of notification listener errors
    }
  }

  /** Start listening, register `<vault>/.memloom/daemon.json`, and attach vault & external watchers. */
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
    this.startExternalMountWatchers();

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
      this.engine.vault.paths.wikiDir,
    ];
    for (const dir of dirs) {
      if (!fs.existsSync(dir)) continue;
      try {
        const watcher = fs.watch(dir, { persistent: false }, (_event, filename) => {
          const fname = filename ? String(filename) : '';
          if (fname.startsWith('.')) return;
          this.pendingVaultNotifyUris.add('memloom://stats');
          this.pendingVaultNotifyUris.add('memloom://ops-index');
          if (dir === this.engine.vault.paths.inboxDir) {
            this.pendingVaultNotifyUris.add('memloom://inbox');
          } else if (dir === this.engine.vault.paths.memoriesDir && fname.endsWith('.md')) {
            const memId = fname.slice(0, -3);
            if (memId) {
              this.pendingVaultNotifyUris.add(
                `memloom://memory/${encodeURIComponent(memId)}`
              );
            }
          }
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

  private startExternalMountWatchers(): void {
    const configuredMounts = extractConfiguredMountPaths(
      this.engine.isOpen ? this.engine.config : null
    );
    const rootMounts = Array.from(
      new Set([...this.explicitExternalWatchPaths, ...configuredMounts])
    );

    const watchTargets = new Set<string>();
    for (const mountDir of rootMounts) {
      if (!fs.existsSync(mountDir)) continue;
      watchTargets.add(mountDir);
      try {
        const entries = fs.readdirSync(mountDir, { withFileTypes: true });
        for (const entry of entries) {
          if (entry.isDirectory() && !entry.name.startsWith('.')) {
            watchTargets.add(path.join(mountDir, entry.name));
          }
        }
      } catch {
        // Non-fatal if mount dir cannot be listed
      }
    }

    for (const dir of watchTargets) {
      try {
        const watcher = fs.watch(dir, { persistent: false }, (_event, filename) => {
          const fname = filename ? String(filename) : '';
          if (fname.startsWith('.') || fname.includes('/.')) return;
          this.scheduleExternalMountUpdate();
        });
        watcher.on('error', () => {
          // Ignore transient watcher errors on external mounts
        });
        this.watchers.push(watcher);
      } catch {
        // Non-fatal if OS/FS does not support fs.watch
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
      const uris = Array.from(this.pendingVaultNotifyUris);
      this.pendingVaultNotifyUris.clear();
      this.emitResourceUpdated(uris);
    }, this.watchDebounceMs);
    this.watchDebounceTimer.unref?.();
  }

  private scheduleExternalMountUpdate(): void {
    if (this.externalWatchDebounceTimer !== null) {
      clearTimeout(this.externalWatchDebounceTimer);
    }
    this.externalWatchDebounceTimer = setTimeout(() => {
      this.externalWatchDebounceTimer = null;
      this.engine.markIndexDirty();
      this.emitResourceUpdated([
        'memloom://ops-index',
        'memloom://memory-md',
        'memloom://stats',
      ]);
    }, this.externalWatchDebounceMs);
    this.externalWatchDebounceTimer.unref?.();
  }

  private stopWatchers(): void {
    if (this.watchDebounceTimer !== null) {
      clearTimeout(this.watchDebounceTimer);
      this.watchDebounceTimer = null;
    }
    if (this.externalWatchDebounceTimer !== null) {
      clearTimeout(this.externalWatchDebounceTimer);
      this.externalWatchDebounceTimer = null;
    }
    this.pendingVaultNotifyUris.clear();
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
      case 'list':
        return this.engine.list(params as unknown as ListMemoriesFilter);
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
      case 'save': {
        const input = (
          params.input && typeof params.input === 'object'
            ? params.input
            : params
        ) as unknown as SaveMemoryInput;
        const options =
          params.options && typeof params.options === 'object'
            ? (params.options as SaveMemoryOptions)
            : undefined;
        const saved = await this.engine.save(input, options);
        this.emitResourceUpdated([
          'memloom://stats',
          'memloom://ops-index',
          `memloom://memory/${encodeURIComponent(saved.entry.id)}`,
        ]);
        return saved;
      }
      case 'update': {
        const id = typeof params.id === 'string' ? params.id : '';
        if (!id) throw new Error('Missing required param "id"');
        const patch = (
          params.patch && typeof params.patch === 'object'
            ? params.patch
            : (() => {
                const { id: _ignored, ...rest } = params;
                return rest;
              })()
        ) as unknown as UpdateMemoryInput;
        const updated = await this.engine.update(id, patch);
        this.emitResourceUpdated([
          'memloom://stats',
          'memloom://ops-index',
          `memloom://memory/${encodeURIComponent(updated.id)}`,
        ]);
        return updated;
      }
      case 'merge': {
        const merged = await this.engine.merge(params as unknown as MergeMemoryInput);
        this.emitResourceUpdated([
          'memloom://stats',
          'memloom://ops-index',
          `memloom://memory/${encodeURIComponent(merged.id)}`,
        ]);
        return merged;
      }
      case 'supersede': {
        const res = await this.engine.supersede(
          params as unknown as SupersedeMemoryInput
        );
        this.emitResourceUpdated([
          'memloom://stats',
          'memloom://ops-index',
          `memloom://memory/${encodeURIComponent(res.oldEntry.id)}`,
          `memloom://memory/${encodeURIComponent(res.newEntry.id)}`,
        ]);
        return res;
      }
      case 'approve': {
        const id = typeof params.id === 'string' ? params.id : '';
        if (!id) throw new Error('Missing required param "id"');
        const overrides =
          params.overrides && typeof params.overrides === 'object'
            ? (params.overrides as Omit<UpdateMemoryInput, 'status'>)
            : undefined;
        const options =
          params.options && typeof params.options === 'object'
            ? (params.options as ApproveInboxOptions)
            : undefined;
        const approved = await this.engine.approve(id, overrides, options);
        this.emitResourceUpdated([
          'memloom://stats',
          'memloom://inbox',
          'memloom://ops-index',
          `memloom://memory/${encodeURIComponent(approved.id)}`,
        ]);
        return approved;
      }
      case 'reject': {
        const id = typeof params.id === 'string' ? params.id : '';
        if (!id) throw new Error('Missing required param "id"');
        const rejected = await this.engine.reject(id, {
          archive: Boolean(params.archive),
        });
        this.emitResourceUpdated(['memloom://stats', 'memloom://inbox']);
        return rejected;
      }
      case 'triage': {
        const id = typeof params.id === 'string' ? params.id : '';
        const action = params.action === 'approve' || params.action === 'reject' ? params.action : '';
        if (!id || !action) {
          throw new Error('Missing required params "id" and "action" (approve|reject)');
        }
        if (action === 'approve') {
          const overrides: Omit<UpdateMemoryInput, 'status'> = {
            ...(typeof params.scope === 'string' ? { scope: params.scope } : {}),
            ...(Array.isArray(params.tags) ? { tags: params.tags as string[] } : {}),
          };
          const options: ApproveInboxOptions = {
            ...(typeof params.batch === 'boolean' ? { batch: params.batch } : {}),
            ...(typeof params.trustLevel === 'string'
              ? { trustLevel: params.trustLevel as MemoryTrustLevel }
              : {}),
          };
          const entry = await this.engine.approve(
            id,
            Object.keys(overrides).length > 0 ? overrides : undefined,
            Object.keys(options).length > 0 ? options : undefined
          );
          this.emitResourceUpdated([
            'memloom://stats',
            'memloom://inbox',
            'memloom://ops-index',
            `memloom://memory/${encodeURIComponent(entry.id)}`,
          ]);
          return { action: 'approved', memory: entry };
        }
        const res = await this.engine.reject(id, {
          archive: Boolean(params.archive),
        });
        this.emitResourceUpdated(['memloom://stats', 'memloom://inbox']);
        return { action: 'rejected', deleted: res.deleted, memory: res.entry };
      }
      case 'delete': {
        const id = typeof params.id === 'string' ? params.id : '';
        if (!id) throw new Error('Missing required param "id"');
        const deleted = await this.engine.delete(id);
        if (deleted) {
          this.emitResourceUpdated([
            'memloom://stats',
            'memloom://ops-index',
            `memloom://memory/${encodeURIComponent(id)}`,
          ]);
        }
        return deleted;
      }
      case 'flagReview': {
        const id = typeof params.id === 'string' ? params.id : '';
        if (!id) throw new Error('Missing required param "id"');
        const reason = typeof params.reason === 'string' ? params.reason : undefined;
        const flagged = await this.engine.flagNeedsReview(id, reason);
        this.emitResourceUpdated([
          'memloom://stats',
          `memloom://memory/${encodeURIComponent(flagged.id)}`,
        ]);
        return flagged;
      }
      case 'ingest': {
        const connector = typeof params.connector === 'string' ? params.connector : '';
        if (!connector) throw new Error('Missing required param "connector"');
        const options =
          params.options && typeof params.options === 'object'
            ? (params.options as IngestRunOptions)
            : undefined;
        const result = await this.engine.ingest(connector, options);
        this.emitResourceUpdated([
          'memloom://stats',
          'memloom://inbox',
          'memloom://ops-index',
        ]);
        return result;
      }
      case 'dream': {
        const report = await this.engine.dream(
          params as unknown as DreamOptions
        );
        this.emitResourceUpdated([
          'memloom://stats',
          'memloom://memory-md',
          'memloom://ops-index',
          'memloom://inbox',
        ]);
        return report;
      }
      case 'resetDreamCircuit':
        return this.engine.resetDreamCircuit();
      case 'listInbox': {
        const limit =
          typeof params.limit === 'number' && Number.isFinite(params.limit)
            ? params.limit
            : undefined;
        return this.engine.listInbox(limit);
      }
      case 'readMemoryMd':
        return this.engine.readMemoryMd();
      case 'opsIndex': {
        const maxBytes =
          typeof params.maxBytes === 'number' && Number.isFinite(params.maxBytes)
            ? params.maxBytes
            : undefined;
        return this.engine.getOpsIndexMarkdown(
          maxBytes !== undefined ? { maxBytes } : undefined
        );
      }
      case 'listCuratedOps': {
        const limit =
          typeof params.limit === 'number' && Number.isFinite(params.limit)
            ? params.limit
            : undefined;
        return this.engine.listCuratedOpsMemories(limit);
      }
      case 'shutdown':
        return { stopping: true };
    }
  }
}
