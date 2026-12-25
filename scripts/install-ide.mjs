#!/usr/bin/env node
/**
 * Unified Multi-IDE First-Class Installer for MemLoom.
 *
 * Supports:
 *   --ide claude-code|cursor|codex|antigravity|all  (comma-separated also accepted)
 *   --target-dir <dir>   Isolated target root (for project-local install or tests)
 *   --vault <dir>        Custom MEMLOOM_VAULT path bound into MCP config & hooks
 *   --use-global-bin     Use global "memloom" binary instead of pinned node + dist CLI
 *   --dry-run            Preview planned writes/merges without modifying disk
 *   --json               Emit machine-readable JSON summary
 *
 * Guarantees:
 *   - Idempotent: repeated runs produce identical configs with zero duplicate entries.
 *   - Non-destructive: merges into existing user JSON/TOML/Markdown configs without
 *     clobbering other MCP servers, hooks, permissions, or custom instructions.
 *   - Runtime pinning: resolves stable Homebrew symlink (/opt/homebrew/bin/node or
 *     /usr/local/bin/node) and writes .memloom-runtime.json for GUI IDE safety.
 */

import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SUPPORTED_IDES = ['claude-code', 'cursor', 'codex', 'antigravity'];
const MD_START_MARKER = '<!-- memloom:start -->';
const MD_END_MARKER = '<!-- memloom:end -->';
const TOML_START_MARKER = '# BEGIN MEMLOOM MCP';
const TOML_END_MARKER = '# END MEMLOOM MCP';

function parseArgs(argv) {
  const opts = {
    ides: [],
    targetDir: undefined,
    vault: undefined,
    useGlobalBin: false,
    dryRun: false,
    json: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      opts.help = true;
    } else if (arg === '--ide' && argv[i + 1]) {
      const raw = argv[++i];
      for (const token of raw.split(',')) {
        const cleaned = token.trim().toLowerCase();
        if (cleaned) opts.ides.push(cleaned);
      }
    } else if ((arg === '--target-dir' || arg === '--target') && argv[i + 1]) {
      opts.targetDir = path.resolve(argv[++i]);
    } else if (arg === '--vault' && argv[i + 1]) {
      opts.vault = path.resolve(argv[++i]);
    } else if (arg === '--use-global-bin') {
      opts.useGlobalBin = true;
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

function resolveIdeList(rawIdes) {
  if (rawIdes.length === 0) {
    throw new Error(
      `Missing required --ide option. Choose one of: ${SUPPORTED_IDES.join(', ')}, all`
    );
  }
  const out = new Set();
  for (const ide of rawIdes) {
    if (ide === 'all') {
      for (const s of SUPPORTED_IDES) out.add(s);
    } else if (SUPPORTED_IDES.includes(ide)) {
      out.add(ide);
    } else {
      throw new Error(
        `Unsupported --ide value "${ide}". Expected one of: ${SUPPORTED_IDES.join(', ')}, all`
      );
    }
  }
  return Array.from(out);
}

function printHelp() {
  console.log(`Usage: node scripts/install-ide.mjs --ide <target> [options]

Install MemLoom MCP configs, prompt-cache-safe rules, skills, and hooks across IDEs.

Options:
  --ide <name>        Target IDE: claude-code | cursor | codex | antigravity | all (comma-separated allowed)
  --target-dir <dir>  Target root directory (defaults to standard user home IDE directories)
  --vault <dir>       Custom MEMLOOM_VAULT path to bind in MCP configs and hooks
  --use-global-bin    Use global "memloom" instead of pinned node + dist/cli/index.js
  --dry-run           Preview planned file writes/merges without modifying disk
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

function quoteCmdArg(p) {
  return `"${String(p).replace(/"/g, '\\"')}"`;
}

function escapeTomlString(str) {
  return String(str).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function isMemloomHookCommand(command) {
  if (typeof command !== 'string') return false;
  const normalized = command.replace(/\\/g, '/').toLowerCase();
  return normalized.includes('memloom/hooks/') || normalized.includes('memloom-');
}

async function readExistingJsonObject(filePath) {
  if (!(await fileExists(filePath))) {
    return { existed: false, data: {} };
  }
  const raw = await fs.readFile(filePath, 'utf8');
  if (!raw.trim()) {
    return { existed: true, data: {} };
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(
      `Refusing to overwrite malformed JSON file ${filePath}: ${err instanceof Error ? err.message : String(err)}`
    );
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(
      `Refusing to overwrite non-object JSON root in ${filePath}`
    );
  }
  return { existed: true, data: parsed };
}

function mergeJsonMcpConfig(existingObj, memloomServerEntry) {
  const existingServers =
    existingObj.mcpServers &&
    typeof existingObj.mcpServers === 'object' &&
    !Array.isArray(existingObj.mcpServers)
      ? existingObj.mcpServers
      : {};
  return {
    ...existingObj,
    mcpServers: {
      ...existingServers,
      memloom: memloomServerEntry,
    },
  };
}

function mergeClaudeSettingsHooks(existingObj, memloomHookMap) {
  const existingHooks =
    existingObj.hooks &&
    typeof existingObj.hooks === 'object' &&
    !Array.isArray(existingObj.hooks)
      ? existingObj.hooks
      : {};
  const nextHooks = { ...existingHooks };

  for (const [eventName, desiredEntry] of Object.entries(memloomHookMap)) {
    const prevList = Array.isArray(existingHooks[eventName])
      ? existingHooks[eventName]
      : [];
    let replaced = false;
    const updatedList = [];

    for (const group of prevList) {
      const innerHooks = Array.isArray(group?.hooks) ? group.hooks : null;
      const isMemloomGroup =
        innerHooks !== null &&
        innerHooks.length > 0 &&
        innerHooks.every((h) => isMemloomHookCommand(h?.command));
      if (isMemloomGroup) {
        if (!replaced) {
          updatedList.push(desiredEntry);
          replaced = true;
        }
        // Drop any duplicate MemLoom-managed entries if present
      } else {
        updatedList.push(group);
      }
    }

    if (!replaced) {
      updatedList.push(desiredEntry);
    }
    nextHooks[eventName] = updatedList;
  }

  return {
    ...existingObj,
    hooks: nextHooks,
  };
}

function mergeCursorHooksJson(existingObj, memloomHookMap) {
  const existingHooks =
    existingObj.hooks &&
    typeof existingObj.hooks === 'object' &&
    !Array.isArray(existingObj.hooks)
      ? existingObj.hooks
      : {};
  const nextHooks = { ...existingHooks };

  for (const [eventName, desiredEntry] of Object.entries(memloomHookMap)) {
    const prevList = Array.isArray(existingHooks[eventName])
      ? existingHooks[eventName]
      : [];
    let replaced = false;
    const updatedList = [];

    for (const item of prevList) {
      if (isMemloomHookCommand(item?.command)) {
        if (!replaced) {
          updatedList.push(desiredEntry);
          replaced = true;
        }
      } else {
        updatedList.push(item);
      }
    }

    if (!replaced) {
      updatedList.push(desiredEntry);
    }
    nextHooks[eventName] = updatedList;
  }

  return {
    version: typeof existingObj.version === 'number' ? existingObj.version : 1,
    ...existingObj,
    hooks: nextHooks,
  };
}

function mergeMarkedSection(existingText, newBlock, startMarker, endMarker) {
  const normalizedBlock = newBlock.trim();
  const existing = existingText.replace(/\r\n/g, '\n');

  const startIdx = existing.indexOf(startMarker);
  const endIdx = existing.indexOf(endMarker);
  if (startIdx !== -1 && endIdx !== -1 && endIdx > startIdx) {
    const before = existing.slice(0, startIdx);
    const after = existing.slice(endIdx + endMarker.length);
    const merged = `${before}${normalizedBlock}${after}`;
    return merged.endsWith('\n') ? merged : `${merged}\n`;
  }

  if (!existing.trim()) {
    return `${normalizedBlock}\n`;
  }

  return `${existing.trimEnd()}\n\n${normalizedBlock}\n`;
}

function buildCodexTomlBlock(mcpServerEntry) {
  const argsToml = mcpServerEntry.args
    .map((a) => `"${escapeTomlString(a)}"`)
    .join(', ');
  const lines = [
    TOML_START_MARKER,
    '[mcp_servers.memloom]',
    `command = "${escapeTomlString(mcpServerEntry.command)}"`,
    `args = [${argsToml}]`,
  ];
  const envEntries = Object.entries(mcpServerEntry.env || {});
  if (envEntries.length > 0) {
    lines.push('');
    lines.push('[mcp_servers.memloom.env]');
    for (const [k, v] of envEntries) {
      lines.push(`${k} = "${escapeTomlString(v)}"`);
    }
  }
  lines.push(TOML_END_MARKER);
  return lines.join('\n');
}

async function writeTextFileIfNotDryRun(filePath, content, dryRun, mode) {
  if (dryRun) return;
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, content, 'utf8');
  if (mode !== undefined) {
    await fs.chmod(filePath, mode);
  }
}

async function copyFileIfNotDryRun(srcPath, dstPath, dryRun, mode) {
  if (dryRun) return;
  await fs.mkdir(path.dirname(dstPath), { recursive: true });
  await fs.copyFile(srcPath, dstPath);
  if (mode !== undefined) {
    await fs.chmod(dstPath, mode);
  }
}

async function installClaudeCode(ctx) {
  const srcRoot = path.join(ctx.repoRoot, 'plugins', 'claude-code');
  const isIsolated = Boolean(ctx.targetDir);
  const root = ctx.targetDir ?? os.homedir();

  const mcpFile = isIsolated
    ? path.join(root, '.mcp.json')
    : path.join(root, '.claude.json');
  const claudeDir = path.join(root, '.claude');
  const settingsFile = path.join(claudeDir, 'settings.json');
  const memloomDir = path.join(claudeDir, 'memloom');
  const hooksDir = path.join(memloomDir, 'hooks');
  const runtimeFile = path.join(memloomDir, '.memloom-runtime.json');
  const skillDst = path.join(claudeDir, 'skills', 'memloom', 'SKILL.md');
  const claudeMdDst = isIsolated
    ? path.join(root, 'CLAUDE.md')
    : path.join(claudeDir, 'CLAUDE.md');

  const actions = [];

  // 1. Merge MCP config
  const { existed: mcpExisted, data: existingMcp } =
    await readExistingJsonObject(mcpFile);
  const nextMcp = mergeJsonMcpConfig(existingMcp, ctx.mcpServerEntry);
  await writeTextFileIfNotDryRun(
    mcpFile,
    `${JSON.stringify(nextMcp, null, 2)}\n`,
    ctx.dryRun
  );
  actions.push({ path: mcpFile, action: mcpExisted ? 'merge-json' : 'create-json' });

  // 2. Copy hooks & write .memloom-runtime.json
  for (const scriptName of [
    'user-prompt-submit.mjs',
    'pre-compact.mjs',
    'stop-capture.mjs',
  ]) {
    const dst = path.join(hooksDir, scriptName);
    await copyFileIfNotDryRun(
      path.join(srcRoot, 'hooks', scriptName),
      dst,
      ctx.dryRun,
      0o755
    );
    actions.push({ path: dst, action: 'copy-executable' });
  }
  await writeTextFileIfNotDryRun(
    runtimeFile,
    `${JSON.stringify(ctx.runtimeConfig, null, 2)}\n`,
    ctx.dryRun
  );
  actions.push({ path: runtimeFile, action: 'write-json' });

  // 3. Merge Claude Code hooks into .claude/settings.json
  const buildHookCmd = (scriptName) =>
    `${quoteCmdArg(ctx.stableNodePath)} ${quoteCmdArg(path.join(hooksDir, scriptName))}`;
  const memloomHooks = {
    UserPromptSubmit: {
      hooks: [
        {
          type: 'command',
          command: buildHookCmd('user-prompt-submit.mjs'),
          timeout: 5,
        },
      ],
    },
    PreCompact: {
      hooks: [
        {
          type: 'command',
          command: buildHookCmd('pre-compact.mjs'),
          timeout: 10,
        },
      ],
    },
    Stop: {
      hooks: [
        {
          type: 'command',
          command: buildHookCmd('stop-capture.mjs'),
          timeout: 5,
        },
      ],
    },
  };
  const { existed: settingsExisted, data: existingSettings } =
    await readExistingJsonObject(settingsFile);
  const nextSettings = mergeClaudeSettingsHooks(existingSettings, memloomHooks);
  await writeTextFileIfNotDryRun(
    settingsFile,
    `${JSON.stringify(nextSettings, null, 2)}\n`,
    ctx.dryRun
  );
  actions.push({
    path: settingsFile,
    action: settingsExisted ? 'merge-json' : 'create-json',
  });

  // 4. Copy SKILL.md
  await copyFileIfNotDryRun(
    path.join(srcRoot, 'skills', 'memloom', 'SKILL.md'),
    skillDst,
    ctx.dryRun
  );
  actions.push({ path: skillDst, action: 'copy' });

  // 5. Merge CLAUDE.md snippet non-destructively
  const claudeSnippet = await fs.readFile(path.join(srcRoot, 'CLAUDE.md'), 'utf8');
  const existingClaudeMd = (await fileExists(claudeMdDst))
    ? await fs.readFile(claudeMdDst, 'utf8')
    : '';
  const mergedClaudeMd = mergeMarkedSection(
    existingClaudeMd,
    claudeSnippet,
    MD_START_MARKER,
    MD_END_MARKER
  );
  await writeTextFileIfNotDryRun(claudeMdDst, mergedClaudeMd, ctx.dryRun);
  actions.push({
    path: claudeMdDst,
    action: existingClaudeMd ? 'merge-markdown' : 'create-markdown',
  });

  return { ide: 'claude-code', actions };
}

async function installCursor(ctx) {
  const srcRoot = path.join(ctx.repoRoot, 'plugins', 'cursor');
  const root = ctx.targetDir ?? os.homedir();
  const cursorDir = path.join(root, '.cursor');
  const mcpFile = path.join(cursorDir, 'mcp.json');
  const hooksFile = path.join(cursorDir, 'hooks.json');
  const memloomDir = path.join(cursorDir, 'memloom');
  const hooksDir = path.join(memloomDir, 'hooks');
  const runtimeFile = path.join(memloomDir, '.memloom-runtime.json');
  const ruleDst = path.join(cursorDir, 'rules', 'memloom.mdc');
  const opsRuleDst = path.join(cursorDir, 'rules', 'memloom-ops.mdc');

  const actions = [];

  // 1. Merge .cursor/mcp.json
  const { existed: mcpExisted, data: existingMcp } =
    await readExistingJsonObject(mcpFile);
  const nextMcp = mergeJsonMcpConfig(existingMcp, ctx.mcpServerEntry);
  await writeTextFileIfNotDryRun(
    mcpFile,
    `${JSON.stringify(nextMcp, null, 2)}\n`,
    ctx.dryRun
  );
  actions.push({ path: mcpFile, action: mcpExisted ? 'merge-json' : 'create-json' });

  // 2. Copy hooks & write .memloom-runtime.json
  for (const scriptName of [
    'session-start.mjs',
    'before-submit-prompt.mjs',
    'stop-capture.mjs',
  ]) {
    const dst = path.join(hooksDir, scriptName);
    await copyFileIfNotDryRun(
      path.join(srcRoot, 'hooks', scriptName),
      dst,
      ctx.dryRun,
      0o755
    );
    actions.push({ path: dst, action: 'copy-executable' });
  }
  await writeTextFileIfNotDryRun(
    runtimeFile,
    `${JSON.stringify(ctx.runtimeConfig, null, 2)}\n`,
    ctx.dryRun
  );
  actions.push({ path: runtimeFile, action: 'write-json' });

  // 3. Merge .cursor/hooks.json
  const buildHookCmd = (scriptName) =>
    `${quoteCmdArg(ctx.stableNodePath)} ${quoteCmdArg(path.join(hooksDir, scriptName))}`;
  const cursorHooks = {
    sessionStart: {
      command: buildHookCmd('session-start.mjs'),
    },
    beforeSubmitPrompt: {
      command: buildHookCmd('before-submit-prompt.mjs'),
    },
    stop: {
      command: buildHookCmd('stop-capture.mjs'),
    },
  };
  const { existed: hooksExisted, data: existingHooks } =
    await readExistingJsonObject(hooksFile);
  const nextHooks = mergeCursorHooksJson(existingHooks, cursorHooks);
  await writeTextFileIfNotDryRun(
    hooksFile,
    `${JSON.stringify(nextHooks, null, 2)}\n`,
    ctx.dryRun
  );
  actions.push({
    path: hooksFile,
    action: hooksExisted ? 'merge-json' : 'create-json',
  });

  // 4. Copy .cursor/rules/memloom.mdc and on-demand .cursor/rules/memloom-ops.mdc
  await copyFileIfNotDryRun(
    path.join(srcRoot, 'rules', 'memloom.mdc'),
    ruleDst,
    ctx.dryRun
  );
  actions.push({ path: ruleDst, action: 'copy' });

  await copyFileIfNotDryRun(
    path.join(srcRoot, 'rules', 'memloom-ops.mdc'),
    opsRuleDst,
    ctx.dryRun
  );
  actions.push({ path: opsRuleDst, action: 'copy' });

  return { ide: 'cursor', actions };
}

async function installCodex(ctx) {
  const srcRoot = path.join(ctx.repoRoot, 'plugins', 'codex');
  const isIsolated = Boolean(ctx.targetDir);
  const root = ctx.targetDir ?? os.homedir();
  const codexDir = path.join(root, '.codex');
  const tomlFile = path.join(codexDir, 'config.toml');
  const mcpJsonFile = path.join(codexDir, 'mcp.json');
  const agentsMdDst = isIsolated
    ? path.join(root, 'AGENTS.md')
    : path.join(codexDir, 'AGENTS.md');
  const skillDst = path.join(root, '.agents', 'skills', 'memloom', 'SKILL.md');

  const actions = [];

  // 1. Merge .codex/config.toml non-destructively
  const existingToml = (await fileExists(tomlFile))
    ? await fs.readFile(tomlFile, 'utf8')
    : '';
  const tomlBlock = buildCodexTomlBlock(ctx.mcpServerEntry);
  const mergedToml = mergeMarkedSection(
    existingToml,
    tomlBlock,
    TOML_START_MARKER,
    TOML_END_MARKER
  );
  await writeTextFileIfNotDryRun(tomlFile, mergedToml, ctx.dryRun);
  actions.push({
    path: tomlFile,
    action: existingToml ? 'merge-toml' : 'create-toml',
  });

  // 2. Merge .codex/mcp.json non-destructively
  const { existed: mcpExisted, data: existingMcp } =
    await readExistingJsonObject(mcpJsonFile);
  const nextMcp = mergeJsonMcpConfig(existingMcp, ctx.mcpServerEntry);
  await writeTextFileIfNotDryRun(
    mcpJsonFile,
    `${JSON.stringify(nextMcp, null, 2)}\n`,
    ctx.dryRun
  );
  actions.push({
    path: mcpJsonFile,
    action: mcpExisted ? 'merge-json' : 'create-json',
  });

  // 3. Merge AGENTS.md pointer non-destructively
  const agentsSnippet = await fs.readFile(path.join(srcRoot, 'AGENTS.md'), 'utf8');
  const existingAgentsMd = (await fileExists(agentsMdDst))
    ? await fs.readFile(agentsMdDst, 'utf8')
    : '';
  const mergedAgentsMd = mergeMarkedSection(
    existingAgentsMd,
    agentsSnippet,
    MD_START_MARKER,
    MD_END_MARKER
  );
  await writeTextFileIfNotDryRun(agentsMdDst, mergedAgentsMd, ctx.dryRun);
  actions.push({
    path: agentsMdDst,
    action: existingAgentsMd ? 'merge-markdown' : 'create-markdown',
  });

  // 4. Copy .agents/skills/memloom/SKILL.md
  await copyFileIfNotDryRun(
    path.join(srcRoot, '.agents', 'skills', 'memloom', 'SKILL.md'),
    skillDst,
    ctx.dryRun
  );
  actions.push({ path: skillDst, action: 'copy' });

  return { ide: 'codex', actions };
}

async function installAntigravity(ctx) {
  const agyScript = path.join(ctx.repoRoot, 'scripts', 'install-agy-plugin.mjs');
  const agyTarget = ctx.targetDir
    ? path.join(ctx.targetDir, '.gemini', 'config', 'plugins', 'memloom')
    : path.join(os.homedir(), '.gemini', 'config', 'plugins', 'memloom');

  const args = [agyScript, '--target', agyTarget, '--json'];
  if (ctx.vault) args.push('--vault', ctx.vault);
  if (ctx.useGlobalBin) args.push('--use-global-bin');
  if (ctx.dryRun) args.push('--dry-run');

  const raw = execFileSync(process.execPath, args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const parsed = JSON.parse(raw);

  return {
    ide: 'antigravity',
    targetDir: parsed.targetDir,
    actions: (parsed.installedItems || []).map((item) => ({
      path: path.join(agyTarget, item.replace(/\s+\(.*\)$/, '')),
      action: ctx.dryRun ? 'dry-run-copy' : 'install-agy',
    })),
  };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    return;
  }

  const ides = resolveIdeList(opts.ides);
  const scriptDir = path.dirname(fileURLToPath(import.meta.url));
  const repoRoot = await fs.realpath(path.resolve(scriptDir, '..')).catch(() =>
    path.resolve(scriptDir, '..')
  );
  const distCliPath = path.resolve(repoRoot, 'dist', 'cli', 'index.js');

  if (!opts.useGlobalBin && !(await fileExists(distCliPath))) {
    throw new Error(
      `Built CLI not found at ${distCliPath}. Run "npm run build" first or pass --use-global-bin.`
    );
  }

  const stableNodePath = await resolveStableNodePath();
  const envBlock = {
    MEMLOOM_MCP_DAEMON: '1',
    ...(opts.vault ? { MEMLOOM_VAULT: opts.vault } : {}),
  };
  const mcpServerEntry = opts.useGlobalBin
    ? {
        command: 'memloom',
        args: ['mcp'],
        env: envBlock,
      }
    : {
        command: stableNodePath,
        args: [distCliPath, 'mcp'],
        env: envBlock,
      };

  const runtimeConfig = {
    nodePath: stableNodePath,
    ...(opts.useGlobalBin ? {} : { cliPath: distCliPath }),
    ...(opts.vault ? { vaultPath: opts.vault } : {}),
  };

  const ctx = {
    repoRoot,
    targetDir: opts.targetDir,
    vault: opts.vault,
    useGlobalBin: opts.useGlobalBin,
    dryRun: opts.dryRun,
    stableNodePath,
    distCliPath,
    mcpServerEntry,
    runtimeConfig,
  };

  const results = [];
  for (const ide of ides) {
    if (ide === 'claude-code') {
      results.push(await installClaudeCode(ctx));
    } else if (ide === 'cursor') {
      results.push(await installCursor(ctx));
    } else if (ide === 'codex') {
      results.push(await installCodex(ctx));
    } else if (ide === 'antigravity') {
      results.push(await installAntigravity(ctx));
    }
  }

  const summary = {
    ok: true,
    dryRun: opts.dryRun,
    ides,
    targetDir: opts.targetDir ?? os.homedir(),
    mcpServer: mcpServerEntry,
    runtime: runtimeConfig,
    results,
  };

  if (opts.json) {
    console.log(JSON.stringify(summary, null, 2));
    return;
  }

  const prefix = opts.dryRun ? '[dry-run] Would install' : 'Installed';
  console.log(`${prefix} MemLoom adapters for: ${ides.join(', ')}`);
  console.log(`  Target root: ${summary.targetDir}`);
  console.log(
    `  MCP command: ${mcpServerEntry.command} ${mcpServerEntry.args.join(' ')}`
  );
  if (opts.vault) {
    console.log(`  Vault:       ${opts.vault}`);
  }
  for (const r of results) {
    console.log(`\n  [${r.ide}] (${r.actions.length} items)`);
    for (const a of r.actions) {
      console.log(`    - (${a.action}) ${a.path}`);
    }
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
