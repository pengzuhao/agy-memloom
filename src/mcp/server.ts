import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import type {
  DaemonDiscoveryInfo,
  MemLoomDaemonServerOptions,
} from '../daemon/index.js';
import { MemLoomEngine } from '../service.js';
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

export interface StartMcpStdioServerOptions {
  /** Vault directory path (defaults to MEMLOOM_VAULT / ~/.memloom/vault). */
  vaultPath?: string;
  /**
   * Attach and start the single-owner local IPC `MemLoomDaemonServer` alongside
   * the MCP stdio server so hook/CLI prefetch requests execute in <10ms over IPC.
   * Defaults to `true` only when `process.env.MEMLOOM_MCP_DAEMON === '1'`.
   */
  enableDaemon?: boolean;
  /** Optional overrides passed to `engine.startDaemon(...)` when daemon is enabled. */
  daemonOptions?: Omit<MemLoomDaemonServerOptions, 'engine'>;
}

/**
 * Create a configured MemLoom MCP server exposing:
 * - 16 model-facing `memory_*` tools (incl. `memory_timeline` and `memory_flag_review`)
 * - 1 MCP App entrypoint tool (`open_memloom`) for Antigravity Sidebar (`global`) & Side Pane (`aux_pane`)
 * - 34 app-only `app_*` tools (`_meta.ui.visibility: ["app"]`) hidden from model prompts
 * - 4 MCP resources (`memloom://stats`, `memloom://inbox`, `memloom://memory-md`, `ui://memloom/app.html`)
 */
export function createMemLoomMcpServer(engine: MemLoomEngine): McpServer {
  const server = new McpServer(
    {
      name: 'memloom',
      version: MEMLOOM_SERVER_VERSION,
    },
    {
      capabilities: {
        tools: {},
        resources: {},
      },
    }
  );

  registerMemoryTools(server, engine);
  registerGovernanceTools(server, engine);
  registerAppMemoryTools(server, engine);
  registerAppOpsTools(server, engine);
  registerResources(server, engine);

  return server;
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

/** Open MemLoomEngine, optionally attach the local IPC daemon, and serve MCP over stdio. */
export async function startMcpStdioServer(
  options?: StartMcpStdioServerOptions
): Promise<{
  server: McpServer;
  engine: MemLoomEngine;
  daemonInfo: DaemonDiscoveryInfo | null;
}> {
  const engine = new MemLoomEngine({ vaultPath: options?.vaultPath });
  await engine.open();

  const daemonInfo = await attachMcpDaemonIfEnabled(engine, options);
  const server = createMemLoomMcpServer(engine);
  const transport = new StdioServerTransport();

  let cleanedUp = false;
  const cleanup = () => {
    if (cleanedUp) return;
    cleanedUp = true;
    void engine.stopDaemon().catch(() => {});
    engine.close();
  };

  process.once('SIGINT', () => {
    cleanup();
    process.exit(0);
  });
  process.once('SIGTERM', () => {
    cleanup();
    process.exit(0);
  });
  process.stdin.once('end', cleanup);

  await server.connect(transport);
  return { server, engine, daemonInfo };
}
