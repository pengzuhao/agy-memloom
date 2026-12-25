import { realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startMcpStdioServer } from './server.js';
import { startMcpSupervisor } from './supervisor.js';

export {
  MEMLOOM_APP_MIME_TYPE,
  MEMLOOM_APP_RESOURCE_URI,
  createMemLoomMcpServer,
  startMcpStdioServer,
} from './server.js';
export {
  McpSupervisor,
  computeMcpAppUiHash,
  startMcpSupervisor,
  type McpSupervisorOptions,
  type WorkerSpawnSpec,
} from './supervisor.js';

function isExecutedDirectly(): boolean {
  if (!process.argv[1]) return false;
  try {
    return (
      realpathSync(process.argv[1]) ===
      realpathSync(fileURLToPath(import.meta.url))
    );
  } catch {
    return (
      path.resolve(process.argv[1]) ===
      path.resolve(fileURLToPath(import.meta.url))
    );
  }
}

// Allow running directly via `tsx src/mcp/index.ts [--dir <vault>] [--direct]`
if (isExecutedDirectly()) {
  const dirFlagIdx = process.argv.indexOf('--dir');
  const vaultPath =
    dirFlagIdx >= 0 && process.argv[dirFlagIdx + 1]
      ? process.argv[dirFlagIdx + 1]
      : undefined;
  const direct = process.argv.includes('--direct');

  const runner = direct
    ? startMcpStdioServer({ vaultPath })
    : startMcpSupervisor({ vaultPath });

  runner.catch((err: unknown) => {
    console.error(
      '[memloom-mcp] Fatal error:',
      err instanceof Error ? err.message : String(err)
    );
    process.exit(1);
  });
}
