import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import {
  SubscribeRequestSchema,
  UnsubscribeRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import {
  callDaemonRpcStrict,
  readDaemonDiscoverySync,
  tryDaemonPing,
  type DaemonDiscoveryInfo,
  type MemLoomDaemonServerOptions,
} from '../daemon/index.js';
import type { IngestRunOptions } from '../distiller/index.js';
import type { TimelineQueryOptions, TimelineResult } from '../index/sqlite-index.js';
import {
  MemLoomEngine,
  resolveVaultDir,
  type ApproveInboxOptions,
  type EngineStats,
  type MemoryMdDocument,
  type SaveMemoryInput,
  type SaveMemoryOptions,
  type SaveMemoryResult,
} from '../service.js';
import type {
  DreamCircuitStatus,
  DreamOptions,
  DreamReport,
  DreamState,
  IndexSyncResult,
  IngestResult,
  ListMemoriesFilter,
  MemoryCatalogItem,
  MemoryEntry,
  MemoryIndexQuery,
  MergeMemoryInput,
  PrefetchQuery,
  PrefetchResult,
  SearchQuery,
  SearchResult,
  SupersedeMemoryInput,
  SupersedeResult,
  UpdateMemoryInput,
  VaultHealthStats,
} from '../types.js';
import { registerAppMemoryTools } from './tools/app-memory-tools.js';
import { registerAppOpsTools } from './tools/app-ops-tools.js';
import { registerGovernanceTools } from './tools/governance-tools.js';
import { registerMemoryTools } from './tools/memory-tools.js';
import { registerResources } from './tools/resources.js';
import {
  MEMLOOM_APP_MIME_TYPE,
  MEMLOOM_APP_RESOURCE_URI,
  MEMLOOM_SERVER_VERSION,
} from './tools/shared.js';

export { MEMLOOM_APP_MIME_TYPE, MEMLOOM_APP_RESOURCE_URI };

export type McpServerRole = 'leader' | 'follower' | 'standalone';

export interface MemLoomMcpServerExtensions {
  /** Per-connection set of subscribed resource URIs (`resources/subscribe`). */
  readonly subscribedUris: Set<string>;
  /**
   * Notify subscribed clients that a resource URI updated (`notifications/resources/updated`)
   * and optionally emit `notifications/resources/list_changed`.
   */
  notifyResourceUpdated(
    uri: string,
    options?: { listChanged?: boolean }
  ): Promise<void>;
}

export type MemLoomMcpServer = McpServer & MemLoomMcpServerExtensions;

export interface StartMcpStdioServerOptions {
  /** Vault directory path (defaults to MEMLOOM_VAULT / ~/.memloom/vault). */
  vaultPath?: string;
  /**
   * Enable UDS Leader/Follower single-owner daemon mode.
   * When not explicitly `false`, probes `<vault>/.memloom/daemon.json` via `ping`
   * BEFORE opening SQLite: if a live leader responds, runs as a thin UDS proxy
   * follower (never touching local SQLite); if no leader responds and daemon mode
   * is enabled (`enableDaemon === true` or `MEMLOOM_MCP_DAEMON === '1'`), elects
   * self as leader and starts the sole UDS daemon server.
   */
  enableDaemon?: boolean;
  /** Optional overrides passed to `engine.startDaemon(...)` when leader starts daemon. */
  daemonOptions?: Omit<MemLoomDaemonServerOptions, 'engine'>;
  /** Optional transport override (defaults to `StdioServerTransport`; useful in tests). */
  transport?: Transport;
  /** Skip installing SIGINT/SIGTERM/stdin process exit listeners (useful in tests). */
  registerSignalHandlers?: boolean;
}

/**
 * Create a thin UDS JSON-RPC proxy facade that satisfies the `MemLoomEngine`
 * surface used by MCP tools & resources WITHOUT opening SQLite in this process.
 */
export function createDaemonProxyEngine(
  vaultPath: string,
  discovery: DaemonDiscoveryInfo
): MemLoomEngine {
  const rpc = <T>(method: Parameters<typeof callDaemonRpcStrict>[1], params?: Record<string, unknown>) =>
    callDaemonRpcStrict<T>(vaultPath, method, params, { discovery });

  const proxy = {
    vaultPath,
    isOpen: false,
    daemonInfo: discovery,
    close(): void {
      // Follower owns no SQLite handle or daemon server
    },
    async stopDaemon(): Promise<void> {
      // Follower never stops the shared leader daemon
    },
    setDaemonResourceUpdateHandler(): void {
      // Follower receives updates via leader polling/reads
    },
    getDistillerCustomNoisePatterns(): string[] {
      return [];
    },
    async getIndexCatalog(query?: MemoryIndexQuery): Promise<MemoryCatalogItem[]> {
      return rpc<MemoryCatalogItem[]>(
        'index',
        (query ?? {}) as unknown as Record<string, unknown>
      );
    },
    async search(query: SearchQuery): Promise<SearchResult[]> {
      return rpc<SearchResult[]>(
        'search',
        query as unknown as Record<string, unknown>
      );
    },
    async prefetch(query: PrefetchQuery): Promise<PrefetchResult> {
      return rpc<PrefetchResult>(
        'prefetch',
        query as unknown as Record<string, unknown>
      );
    },
    async get(
      id: string,
      options?: { recordAccess?: boolean }
    ): Promise<MemoryEntry | null> {
      return rpc<MemoryEntry | null>('get', {
        id,
        recordAccess: Boolean(options?.recordAccess),
      });
    },
    async list(filter?: ListMemoriesFilter): Promise<MemoryEntry[]> {
      return rpc<MemoryEntry[]>(
        'list',
        (filter ?? {}) as unknown as Record<string, unknown>
      );
    },
    async listInbox(limit?: number): Promise<MemoryEntry[]> {
      return rpc<MemoryEntry[]>(
        'listInbox',
        limit !== undefined ? { limit } : {}
      );
    },
    async getTimeline(
      memoryId: string,
      options?: TimelineQueryOptions
    ): Promise<TimelineResult> {
      return rpc<TimelineResult>('timeline', {
        memoryId,
        ...(options ? { options } : {}),
      });
    },
    async flagNeedsReview(id: string, reason?: string): Promise<MemoryEntry> {
      return rpc<MemoryEntry>('flagReview', {
        id,
        ...(reason !== undefined ? { reason } : {}),
      });
    },
    async save(
      input: SaveMemoryInput,
      options?: SaveMemoryOptions
    ): Promise<SaveMemoryResult> {
      return rpc<SaveMemoryResult>('save', {
        input,
        ...(options ? { options } : {}),
      });
    },
    async update(id: string, patch: UpdateMemoryInput): Promise<MemoryEntry> {
      return rpc<MemoryEntry>('update', { id, patch });
    },
    async delete(id: string): Promise<boolean> {
      return rpc<boolean>('delete', { id });
    },
    async supersede(input: SupersedeMemoryInput): Promise<SupersedeResult> {
      return rpc<SupersedeResult>(
        'supersede',
        input as unknown as Record<string, unknown>
      );
    },
    async merge(input: MergeMemoryInput): Promise<MemoryEntry> {
      return rpc<MemoryEntry>(
        'merge',
        input as unknown as Record<string, unknown>
      );
    },
    async approve(
      id: string,
      overrides?: Omit<UpdateMemoryInput, 'status'>,
      options?: ApproveInboxOptions
    ): Promise<MemoryEntry> {
      return rpc<MemoryEntry>('approve', {
        id,
        ...(overrides ? { overrides } : {}),
        ...(options ? { options } : {}),
      });
    },
    async reject(
      id: string,
      options?: { archive?: boolean }
    ): Promise<{ deleted: boolean; entry: MemoryEntry }> {
      return rpc<{ deleted: boolean; entry: MemoryEntry }>('reject', {
        id,
        archive: Boolean(options?.archive),
      });
    },
    async ingest(
      connector: string,
      options?: IngestRunOptions
    ): Promise<IngestResult> {
      return rpc<IngestResult>('ingest', {
        connector,
        ...(options ? { options } : {}),
      });
    },
    async dream(options?: DreamOptions): Promise<DreamReport> {
      return rpc<DreamReport>(
        'dream',
        (options ?? {}) as unknown as Record<string, unknown>
      );
    },
    async resetDreamCircuit(): Promise<{
      state: DreamState;
      circuit: DreamCircuitStatus;
    }> {
      return rpc<{ state: DreamState; circuit: DreamCircuitStatus }>(
        'resetDreamCircuit'
      );
    },
    async stats(): Promise<EngineStats> {
      return rpc<EngineStats>('stats');
    },
    async getHealthStats(): Promise<VaultHealthStats> {
      return rpc<VaultHealthStats>('health');
    },
    async syncIndex(options?: { forceFull?: boolean }): Promise<IndexSyncResult> {
      return rpc<IndexSyncResult>('sync', {
        forceFull: Boolean(options?.forceFull),
      });
    },
    async readMemoryMd(): Promise<MemoryMdDocument> {
      return rpc<MemoryMdDocument>('readMemoryMd');
    },
    async getOpsIndexMarkdown(options?: { maxBytes?: number }): Promise<string> {
      return rpc<string>(
        'opsIndex',
        options?.maxBytes !== undefined ? { maxBytes: options.maxBytes } : {}
      );
    },
    async listCuratedOpsMemories(limit?: number): Promise<MemoryEntry[]> {
      return rpc<MemoryEntry[]>(
        'listCuratedOps',
        limit !== undefined ? { limit } : {}
      );
    },
  };

  return proxy as unknown as MemLoomEngine;
}

/**
 * Create a configured MemLoom MCP server exposing:
 * - 16 model-facing `memory_*` tools with ToolAnnotations + typed `outputSchema`/`structuredContent`
 * - 1 MCP App entrypoint tool (`open_memloom`) for Antigravity Sidebar (`global`) & Side Pane (`aux_pane`)
 * - 37 app-only `app_*` tools (`_meta.ui.visibility: ["app"]`) hidden from model prompts
 * - 5 static MCP resources (`memloom://stats`, `memloom://inbox`, `memloom://memory-md`, `memloom://ops-index`, `ui://memloom/app.html`)
 * - 1 dynamic `ResourceTemplate` (`memloom://memory/{id}`) with curated listing & prefix autocomplete
 * - Official `resources/subscribe` & `resources/unsubscribe` support with `notifyResourceUpdated(uri)`
 */
export function createMemLoomMcpServer(engine: MemLoomEngine): MemLoomMcpServer {
  const server = new McpServer(
    {
      name: 'memloom',
      version: MEMLOOM_SERVER_VERSION,
    },
    {
      capabilities: {
        tools: {},
        resources: {
          subscribe: true,
          listChanged: true,
        },
      },
    }
  );

  const subscribedUris = new Set<string>();

  server.server.setRequestHandler(SubscribeRequestSchema, async (request) => {
    const uri = request.params.uri?.trim();
    if (uri) {
      subscribedUris.add(uri);
    }
    return {};
  });

  server.server.setRequestHandler(UnsubscribeRequestSchema, async (request) => {
    const uri = request.params.uri?.trim();
    if (uri) {
      subscribedUris.delete(uri);
    }
    return {};
  });

  const notifyResourceUpdated = async (
    uri: string,
    options?: { listChanged?: boolean }
  ): Promise<void> => {
    const normalized = uri.trim();
    if (!normalized || !server.isConnected()) {
      return;
    }
    if (subscribedUris.has(normalized)) {
      try {
        await server.server.sendResourceUpdated({ uri: normalized });
      } catch {
        // Ignore transport-closed notification errors
      }
    }
    if (options?.listChanged !== false) {
      try {
        server.sendResourceListChanged();
      } catch {
        // Ignore transport-closed notification errors
      }
    }
  };

  const onResourcesChanged = (uris: string[]) => {
    if (!server.isConnected() || uris.length === 0) return;
    let emittedListChanged = false;
    for (const uri of new Set(uris)) {
      const shouldEmitList = !emittedListChanged;
      emittedListChanged = true;
      void notifyResourceUpdated(uri, { listChanged: shouldEmitList });
    }
  };

  registerMemoryTools(server, engine, onResourcesChanged);
  registerGovernanceTools(server, engine, onResourcesChanged);
  registerAppMemoryTools(server, engine);
  registerAppOpsTools(server, engine);
  registerResources(server, engine);

  if (typeof engine.setDaemonResourceUpdateHandler === 'function') {
    engine.setDaemonResourceUpdateHandler(onResourcesChanged);
  }

  const extended = server as MemLoomMcpServer;
  Object.defineProperty(extended, 'subscribedUris', {
    value: subscribedUris,
    enumerable: true,
    configurable: false,
    writable: false,
  });
  Object.defineProperty(extended, 'notifyResourceUpdated', {
    value: notifyResourceUpdated,
    enumerable: true,
    configurable: false,
    writable: false,
  });

  return extended;
}

/**
 * Best-effort attach & start of the single-owner local IPC daemon for an open
 * `MemLoomEngine`. Returns `DaemonDiscoveryInfo` when started, or `null` when
 * disabled or if another live daemon already owns the vault socket.
 */
export async function attachMcpDaemonIfEnabled(
  engine: MemLoomEngine,
  options?: Pick<StartMcpStdioServerOptions, 'enableDaemon' | 'daemonOptions'>
): Promise<DaemonDiscoveryInfo | null> {
  const shouldStart =
    options?.enableDaemon === true ||
    (options?.enableDaemon !== false && process.env.MEMLOOM_MCP_DAEMON === '1');
  if (!shouldStart) {
    return null;
  }
  try {
    return await engine.startDaemon(options?.daemonOptions);
  } catch {
    // Non-fatal: another live daemon may already own the vault IPC endpoint
    return null;
  }
}

/**
 * Start MemLoom MCP server over stdio (or custom transport) using single-owner
 * UDS Leader/Follower arbitration:
 * 1. Probes `<vault>/.memloom/daemon.json` via `ping` BEFORE opening SQLite.
 * 2. If a live leader responds -> becomes a thin UDS proxy follower (NEVER opens SQLite).
 * 3. Otherwise -> elects self as leader/standalone, opens sole `MemLoomEngine`,
 *    starts UDS daemon server when enabled, and wires watcher resource notifications.
 */
export async function startMcpStdioServer(
  options?: StartMcpStdioServerOptions
): Promise<{
  server: MemLoomMcpServer;
  engine: MemLoomEngine;
  daemonInfo: DaemonDiscoveryInfo | null;
  role: McpServerRole;
}> {
  const vaultPath = resolveVaultDir(options?.vaultPath);
  const probeAllowed = options?.enableDaemon !== false;

  const connectAndRegister = async (
    server: MemLoomMcpServer,
    engine: MemLoomEngine,
    daemonInfo: DaemonDiscoveryInfo | null,
    role: McpServerRole
  ) => {
    const transport = options?.transport ?? new StdioServerTransport();
    const shouldRegisterSignals = options?.registerSignalHandlers !== false;

    let cleanedUp = false;
    const cleanup = () => {
      if (cleanedUp) return;
      cleanedUp = true;
      if (role !== 'follower') {
        void engine.stopDaemon().catch(() => {});
        engine.close();
      }
    };

    if (shouldRegisterSignals) {
      process.once('SIGINT', () => {
        cleanup();
        process.exit(0);
      });
      process.once('SIGTERM', () => {
        cleanup();
        process.exit(0);
      });
      if (!options?.transport) {
        process.stdin.once('end', cleanup);
      }
    }

    await server.connect(transport);
    return { server, engine, daemonInfo, role };
  };

  // Step 1: Probe existing live leader BEFORE opening SQLite
  if (probeAllowed) {
    const existingDiscovery = readDaemonDiscoverySync(vaultPath);
    if (existingDiscovery) {
      const ping = await tryDaemonPing(vaultPath, 250);
      if (ping?.ok) {
        const proxyEngine = createDaemonProxyEngine(vaultPath, existingDiscovery);
        const server = createMemLoomMcpServer(proxyEngine);
        return connectAndRegister(server, proxyEngine, existingDiscovery, 'follower');
      }
    }
  }

  // Step 2: Elect self as sole owner, open MemLoomEngine, and start UDS daemon if enabled
  const engine = new MemLoomEngine({ vaultPath });
  await engine.open();

  const daemonInfo = await attachMcpDaemonIfEnabled(engine, options);

  // Race guard: if daemon start was desired but failed because a sibling process
  // won leader election milliseconds earlier, yield and switch to thin follower!
  if (
    !daemonInfo &&
    (options?.enableDaemon === true ||
      (options?.enableDaemon !== false && process.env.MEMLOOM_MCP_DAEMON === '1'))
  ) {
    const winner = readDaemonDiscoverySync(vaultPath);
    if (winner) {
      const ping = await tryDaemonPing(vaultPath, 250);
      if (ping?.ok) {
        engine.close();
        const proxyEngine = createDaemonProxyEngine(vaultPath, winner);
        const server = createMemLoomMcpServer(proxyEngine);
        return connectAndRegister(server, proxyEngine, winner, 'follower');
      }
    }
  }

  const server = createMemLoomMcpServer(engine);
  return connectAndRegister(
    server,
    engine,
    daemonInfo,
    daemonInfo ? 'leader' : 'standalone'
  );
}
