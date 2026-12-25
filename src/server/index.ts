import { realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startMemLoomServer } from './http-server.js';

export { renderWebUI } from './ui.js';
export {
  createMemLoomHttpServer,
  createMemLoomRequestHandler,
  startMemLoomServer,
  type StartedMemLoomServer,
} from './http-server.js';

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

// Allow running directly via `tsx src/server/index.ts [--port 4317] [--dir <vault>]`
if (isExecutedDirectly()) {
  const readFlag = (name: string): string | undefined => {
    const idx = process.argv.indexOf(name);
    return idx >= 0 && process.argv[idx + 1] ? process.argv[idx + 1] : undefined;
  };
  const vaultPath = readFlag('--dir');
  const host = readFlag('--host');
  const portRaw = readFlag('--port');
  const port = portRaw ? Number.parseInt(portRaw, 10) : undefined;

  startMemLoomServer({ vaultPath, host, port })
    .then((started) => {
      console.log(`MemLoom Web UI & API listening at ${started.url}`);
      console.log(`Vault: ${started.engine.vaultPath}`);
      const shutdown = () => {
        started.close().finally(() => process.exit(0));
      };
      process.once('SIGINT', shutdown);
      process.once('SIGTERM', shutdown);
    })
    .catch((err: unknown) => {
      console.error(
        'Failed to start MemLoom server:',
        err instanceof Error ? err.message : String(err)
      );
      process.exit(1);
    });
}
