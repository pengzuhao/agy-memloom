#!/usr/bin/env node
/**
 * Cross-platform native Antigravity (AGY) plugin installer for MemLoom.
 *
 * Installs `plugins/antigravity/` into `~/.gemini/config/plugins/memloom/` (or `--target <dir>`),
 * wires `mcp_config.json` and `.memloom-runtime.json` with a stable Node path (preferring
 * Homebrew's stable symlink `/opt/homebrew/bin/node` over versioned Cellar paths) + dist CLI path
 * so desktop GUI apps work out-of-the-box without requiring `npm link` or shell `$PATH` overrides.
 */

import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

function parseArgs(argv) {
  const opts = {
    target: path.join(os.homedir(), '.gemini', 'config', 'plugins', 'memloom'),
    vault: undefined,
    useGlobalBin: false,
    initVault: false,
    dryRun: false,
    json: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      opts.help = true;
    } else if (arg === '--target' && argv[i + 1]) {
      opts.target = path.resolve(argv[++i]);
    } else if (arg === '--vault' && argv[i + 1]) {
      opts.vault = path.resolve(argv[++i]);
    } else if (arg === '--use-global-bin') {
      opts.useGlobalBin = true;
    } else if (arg === '--init-vault') {
      opts.initVault = true;
    } else if (arg === '--dry-run') {
      opts.dryRun = true;
    } else if (arg === '--json') {
      opts.json = true;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return opts;
}

function printHelp() {
  console.log(`Usage: node scripts/install-agy-plugin.mjs [options]

Install MemLoom as a native Antigravity plugin (with built-in Sidebar & Side Pane MCP App UI).

Options:
  --target <dir>      Target plugin directory (default: ~/.gemini/config/plugins/memloom)
  --vault <dir>       Custom MEMLOOM_VAULT path to bind in mcp_config.json & hooks
  --use-global-bin    Configure MCP server to run global "memloom" instead of node + dist/cli/index.js
  --init-vault        Initialize the MemLoom vault if not yet initialized
  --dry-run           Preview planned installation without writing files
  --json              Output machine-readable JSON summary
  -h, --help          Show this help message`);
}

async function fileExists(p) {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

/**
 * Prefer stable Homebrew symlink (`/opt/homebrew/bin/node` or `/usr/local/bin/node`)
 * over versioned Cellar paths so `brew upgrade node` never breaks installed MCP configs.
 */
async function resolveStableNodePath() {
  const execPath = process.execPath;
  if (
    execPath.includes('/opt/homebrew/Cellar/node/') &&
    (await fileExists('/opt/homebrew/bin/node'))
  ) {
    return '/opt/homebrew/bin/node';
  }
  if (
    execPath.includes('/usr/local/Cellar/node/') &&
    (await fileExists('/usr/local/bin/node'))
  ) {
    return '/usr/local/bin/node';
  }
  return execPath;
}

async function copyDirRecursive(srcDir, dstDir) {
  await fs.mkdir(dstDir, { recursive: true });
  const entries = await fs.readdir(srcDir, { withFileTypes: true });
  const copied = [];
  for (const entry of entries) {
    const srcPath = path.join(srcDir, entry.name);
    const dstPath = path.join(dstDir, entry.name);
    if (entry.isDirectory()) {
      const nested = await copyDirRecursive(srcPath, dstPath);
      copied.push(...nested);
    } else if (entry.isFile()) {
      await fs.copyFile(srcPath, dstPath);
      copied.push(dstPath);
    }
  }
  return copied;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    return;
  }

  const scriptDir = path.dirname(fileURLToPath(import.meta.url));
  const repoRoot = await fs.realpath(path.resolve(scriptDir, '..')).catch(() =>
    path.resolve(scriptDir, '..')
  );
  const pluginSrc = path.join(repoRoot, 'plugins', 'antigravity');
  const distCliPath = path.resolve(repoRoot, 'dist', 'cli', 'index.js');
  const distAppHtmlPath = path.resolve(repoRoot, 'dist', 'mcp', 'app.html');

  if (!(await fileExists(pluginSrc))) {
    throw new Error(`Plugin source directory not found: ${pluginSrc}`);
  }

  if (!opts.useGlobalBin && !(await fileExists(distCliPath))) {
    throw new Error(
      `Built CLI not found at ${distCliPath}. Run "npm run build" first before installing the Antigravity plugin.`
    );
  }

  const stableNodePath = await resolveStableNodePath();
  const hasAppHtml = await fileExists(distAppHtmlPath);

  const envBlock = {
    MEMLOOM_MCP_DAEMON: '1',
    ...(opts.vault ? { MEMLOOM_VAULT: opts.vault } : {}),
  };
  const mcpConfig = {
    mcpServers: {
      memloom: opts.useGlobalBin
        ? {
            command: 'memloom',
            args: ['mcp'],
            env: envBlock,
          }
        : {
            command: stableNodePath,
            args: [distCliPath, 'mcp'],
            env: envBlock,
          },
    },
  };

  const runtimeConfig = {
    nodePath: stableNodePath,
    ...(opts.useGlobalBin ? {} : { cliPath: distCliPath }),
    ...(opts.vault ? { vaultPath: opts.vault } : {}),
  };

  const quoteCmdArg = (p) => `"${String(p).replace(/"/g, '\\"')}"`;
  const buildHookCommand = (scriptName) =>
    `${quoteCmdArg(stableNodePath)} ${quoteCmdArg(path.join(opts.target, 'hooks', scriptName))}`;

  // Preserve existing hook toggles from vault config.json when installing for an
  // explicit --vault or the default user plugin target; use safe defaults otherwise.
  const defaultPluginTarget = path.join(
    os.homedir(),
    '.gemini',
    'config',
    'plugins',
    'memloom'
  );
  let sessionStartEnabled = false;
  let turnPrefetchEnabled = true;
  let autoCaptureEnabled = false;
  const shouldReadExistingVaultConfig =
    Boolean(opts.vault) || path.resolve(opts.target) === path.resolve(defaultPluginTarget);
  if (shouldReadExistingVaultConfig) {
    const effectiveVault =
      opts.vault ||
      (process.env.MEMLOOM_VAULT || '').trim() ||
      path.join(os.homedir(), '.memloom', 'vault');
    try {
      const rawCfg = await fs.readFile(
        path.join(effectiveVault, '.memloom', 'config.json'),
        'utf8'
      );
      const parsedCfg = JSON.parse(rawCfg);
      if (parsedCfg && typeof parsedCfg === 'object' && parsedCfg.hooks) {
        if (typeof parsedCfg.hooks.sessionStartInject === 'boolean') {
          sessionStartEnabled = parsedCfg.hooks.sessionStartInject;
        }
        if (typeof parsedCfg.hooks.turnPrefetch === 'boolean') {
          turnPrefetchEnabled = parsedCfg.hooks.turnPrefetch;
        }
        if (typeof parsedCfg.hooks.autoCapture === 'boolean') {
          autoCaptureEnabled = parsedCfg.hooks.autoCapture;
        }
      }
    } catch {
      // Fresh vault or unreadable config -> keep safe defaults
    }
  }

  const generatedHooksConfig = {
    'memloom-session-start': {
      enabled: sessionStartEnabled,
      SessionStart: [
        {
          type: 'command',
          command: buildHookCommand('session-start.mjs'),
          timeout: 5,
        },
      ],
    },
    'memloom-turn-prefetch': {
      enabled: turnPrefetchEnabled,
      PreInvocation: [
        {
          type: 'command',
          command: buildHookCommand('turn-prefetch.mjs'),
          timeout: 5,
        },
      ],
    },
    'memloom-auto-capture': {
      enabled: autoCaptureEnabled,
      Stop: [
        {
          type: 'command',
          command: buildHookCommand('session-capture.mjs'),
          timeout: 5,
        },
      ],
    },
  };

  const plannedItems = [
    'plugin.json',
    'README.md',
    'hooks.json (generated)',
    'mcp_config.json (generated)',
    '.memloom-runtime.json (generated)',
    'agents/memloom-dreamer.md',
    'assets/logo.svg',
    'hooks/dream-gate.mjs',
    'hooks/session-start.mjs',
    'hooks/turn-prefetch.mjs',
    'hooks/session-capture.mjs',
    'hooks/session-start.sh (+x)',
    'hooks/turn-prefetch.sh (+x)',
    'hooks/session-capture.sh (+x)',
    'rules/AGENTS.md',
    'skills/memloom-dream/SKILL.md',
    'skills/memloom-ops/SKILL.md',
    'skills/memloom-triage/SKILL.md',
  ];

  let vaultInitialized = false;

  if (!opts.dryRun) {
    await fs.mkdir(opts.target, { recursive: true });

    // Top-level files (hooks.json is generated with cross-platform absolute Node + .mjs paths)
    for (const fileName of ['plugin.json', 'README.md']) {
      await fs.copyFile(
        path.join(pluginSrc, fileName),
        path.join(opts.target, fileName)
      );
    }

    // Subdirectories: agents/, assets/, hooks/, skills/
    for (const dirName of ['agents', 'assets', 'hooks', 'skills']) {
      await copyDirRecursive(
        path.join(pluginSrc, dirName),
        path.join(opts.target, dirName)
      );
    }

    // Rules: install ONLY canonical AGENTS.md (clean AGY plugin spec, avoids duplicate rule injection)
    const rulesDst = path.join(opts.target, 'rules');
    await fs.mkdir(rulesDst, { recursive: true });
    await fs.copyFile(
      path.join(pluginSrc, 'rules', 'AGENTS.md'),
      path.join(rulesDst, 'AGENTS.md')
    );

    // Ensure hook scripts are executable on POSIX
    const hooksDst = path.join(opts.target, 'hooks');
    const hookEntries = await fs.readdir(hooksDst);
    for (const name of hookEntries) {
      if (name.endsWith('.sh') || name.endsWith('.mjs')) {
        await fs.chmod(path.join(hooksDst, name), 0o755);
      }
    }

    // Write generated hooks.json, mcp_config.json & .memloom-runtime.json
    await fs.writeFile(
      path.join(opts.target, 'hooks.json'),
      `${JSON.stringify(generatedHooksConfig, null, 2)}\n`,
      'utf8'
    );
    await fs.writeFile(
      path.join(opts.target, 'mcp_config.json'),
      `${JSON.stringify(mcpConfig, null, 2)}\n`,
      'utf8'
    );
    await fs.writeFile(
      path.join(opts.target, '.memloom-runtime.json'),
      `${JSON.stringify(runtimeConfig, null, 2)}\n`,
      'utf8'
    );

    // Optional idempotent vault initialization with clear error surfacing
    if (opts.initVault) {
      const initArgs = opts.vault
        ? ['init', '--dir', opts.vault]
        : ['init'];
      try {
        if (opts.useGlobalBin) {
          execFileSync('memloom', initArgs, { encoding: 'utf8', stdio: 'pipe' });
        } else {
          execFileSync(process.execPath, [distCliPath, ...initArgs], {
            encoding: 'utf8',
            stdio: 'pipe',
          });
        }
        vaultInitialized = true;
      } catch (err) {
        const stderr = err?.stderr ? String(err.stderr).trim() : '';
        const stdout = err?.stdout ? String(err.stdout).trim() : '';
        const detail = stderr || stdout || (err instanceof Error ? err.message : String(err));
        throw new Error(`Failed to initialize MemLoom vault: ${detail}`);
      }
    }
  }

  const summary = {
    ok: true,
    dryRun: opts.dryRun,
    targetDir: opts.target,
    mcpServer: mcpConfig.mcpServers.memloom,
    runtime: runtimeConfig,
    mcpAppBundled: hasAppHtml,
    vaultInitialized,
    installedItems: plannedItems,
  };

  if (opts.json) {
    console.log(JSON.stringify(summary, null, 2));
    return;
  }

  console.log(
    opts.dryRun
      ? `[dry-run] Would install MemLoom Antigravity plugin to ${opts.target}`
      : `Installed MemLoom Antigravity plugin to ${opts.target}`
  );
  console.log(`  MCP command: ${mcpConfig.mcpServers.memloom.command} ${mcpConfig.mcpServers.memloom.args.join(' ')}`);
  console.log(`  Runtime:     node=${runtimeConfig.nodePath}${runtimeConfig.cliPath ? ` cli=${runtimeConfig.cliPath}` : ''}`);
  console.log(`  MCP App UI:  ${hasAppHtml ? distAppHtmlPath : 'not built yet (run "npm run build")'}`);
  if (opts.vault) {
    console.log(`  Vault:       ${opts.vault}`);
  }
  if (vaultInitialized) {
    console.log('  Vault init:  ready');
  }
  console.log('\nNext step: reload MCP servers or reopen Antigravity to see MemLoom in the Left Sidebar and Side Pane "+" menu.');
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
