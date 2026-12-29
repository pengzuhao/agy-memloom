#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { promises as fs, realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Command } from 'commander';
import { loadVaultConfig } from '../config.js';
import { startMcpStdioServer } from '../mcp/server.js';
import { startMcpSupervisor } from '../mcp/supervisor.js';
import {
  evaluateFlushDebounce,
  graduateObservationsToInbox,
  parseMessagesFromJsonl,
  recordFlushTimestamp,
  type GraduateObservationsResult,
} from '../observational/index.js';
import { startMemLoomServer } from '../server/http-server.js';
import { MemLoomEngine, resolveVaultDir, type DoctorCheck } from '../service.js';
import {
  EMBEDDING_PRESET_IDS,
  FEATURE_SWITCH_NAMES,
  MEMORY_STATUSES,
  MEMORY_TRUST_LEVELS,
  MEMORY_TYPES,
  type EmbeddingPresetId,
  type FeatureSwitchName,
  type MemoryStatus,
  type MemoryTrustLevel,
  type MemoryType,
} from '../types.js';

function parseCsv(raw?: string): string[] | undefined {
  if (!raw) return undefined;
  const items = raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return items.length > 0 ? items : undefined;
}

function parseNumberOpt(
  raw: string | undefined,
  flagName: string,
  opts?: { integer?: boolean; min?: number; max?: number }
): number | undefined {
  if (raw === undefined) return undefined;
  const trimmed = String(raw).trim();
  const parsed = Number(trimmed);
  if (!trimmed || !Number.isFinite(parsed)) {
    throw new Error(`Invalid numeric value for ${flagName}: "${raw}"`);
  }
  if (opts?.integer && !Number.isInteger(parsed)) {
    throw new Error(`Expected integer for ${flagName}: "${raw}"`);
  }
  if (opts?.min !== undefined && parsed < opts.min) {
    throw new Error(`Value for ${flagName} must be >= ${opts.min}: "${raw}"`);
  }
  if (opts?.max !== undefined && parsed > opts.max) {
    throw new Error(`Value for ${flagName} must be <= ${opts.max}: "${raw}"`);
  }
  return parsed;
}

function collectCsvOption(value: string, previous: string[]): string[] {
  const parsed = parseCsv(value);
  return parsed ? [...previous, ...parsed] : previous;
}

async function pathExistsOnDisk(targetPath: string): Promise<boolean> {
  try {
    await fs.access(targetPath);
    return true;
  } catch {
    return false;
  }
}

function isLikelyFilesystemPath(token: string): boolean {
  const trimmed = token.trim();
  if (!trimmed) return false;
  return (
    path.isAbsolute(trimmed) ||
    trimmed.startsWith('~/') ||
    trimmed.endsWith('.js') ||
    trimmed.endsWith('.mjs') ||
    trimmed.endsWith('.cjs')
  );
}

/**
 * Inspect installed IDE plugin `.memloom-runtime.json` and `mcp_config.json` / `mcp.json`
 * files and verify that configured `cliPath` (and pinned Node / MCP entrypoint paths)
 * actually exist on disk — catching stale repo rename paths (e.g. `memloom` -> `agy-memloom`)
 * immediately.
 */
export async function checkInstalledPluginPaths(options?: {
  homeDir?: string;
  vaultDir?: string;
  pluginDirs?: string[];
  forceAll?: boolean;
}): Promise<DoctorCheck[]> {
  const homeDir = options?.homeDir ?? os.homedir();
  const defaultHomeVault = path.resolve(path.join(homeDir, '.memloom', 'vault'));
  const targetVault = options?.vaultDir ? path.resolve(options.vaultDir) : undefined;
  const explicitPluginEnv = process.env.MEMLOOM_PLUGIN_DIR?.trim();
  const explicitDirs = [
    ...(options?.pluginDirs ?? []),
    ...(explicitPluginEnv ? [explicitPluginEnv] : []),
  ].map((d) => path.resolve(d));

  const runtimeTargets: Array<{ label: string; filePath: string; forced: boolean }> = [];
  const mcpTargets: Array<{ label: string; filePath: string; forced: boolean }> = [];

  for (const dir of explicitDirs) {
    runtimeTargets.push({
      label: `plugin-runtime (${dir})`,
      filePath: path.join(dir, '.memloom-runtime.json'),
      forced: true,
    });
    mcpTargets.push({
      label: `plugin-mcp (${dir})`,
      filePath: path.join(dir, 'mcp_config.json'),
      forced: true,
    });
    mcpTargets.push({
      label: `plugin-mcp (${dir})`,
      filePath: path.join(dir, 'mcp.json'),
      forced: true,
    });
  }

  // Only inspect standard home-directory IDE plugin installs when no explicit pluginDirs
  // were passed (or when forceAll is true), guarding against host pollution during temp-vault tests.
  if (explicitDirs.length === 0 || options?.forceAll) {
    const standardRuntimeFiles: Array<{ label: string; filePath: string }> = [
      {
        label: 'antigravity-runtime',
        filePath: path.join(
          homeDir,
          '.gemini',
          'config',
          'plugins',
          'memloom',
          '.memloom-runtime.json'
        ),
      },
      {
        label: 'cursor-runtime',
        filePath: path.join(
          homeDir,
          '.cursor',
          'memloom',
          '.memloom-runtime.json'
        ),
      },
      {
        label: 'claude-code-runtime',
        filePath: path.join(
          homeDir,
          '.claude',
          'memloom',
          '.memloom-runtime.json'
        ),
      },
    ];
    for (const item of standardRuntimeFiles) {
      runtimeTargets.push({ ...item, forced: Boolean(options?.forceAll) });
    }

    const standardMcpFiles: Array<{ label: string; filePath: string }> = [
      {
        label: 'antigravity-mcp-config',
        filePath: path.join(
          homeDir,
          '.gemini',
          'config',
          'plugins',
          'memloom',
          'mcp_config.json'
        ),
      },
      {
        label: 'cursor-mcp-config',
        filePath: path.join(homeDir, '.cursor', 'mcp.json'),
      },
      {
        label: 'claude-code-mcp-config',
        filePath: path.join(homeDir, '.claude.json'),
      },
      {
        label: 'codex-mcp-config',
        filePath: path.join(homeDir, '.codex', 'mcp.json'),
      },
    ];
    for (const item of standardMcpFiles) {
      mcpTargets.push({ ...item, forced: Boolean(options?.forceAll) });
    }
  }

  const checks: DoctorCheck[] = [];

  for (const target of runtimeTargets) {
    let raw: string;
    try {
      raw = await fs.readFile(target.filePath, 'utf8');
    } catch {
      continue;
    }

    let parsed: Record<string, unknown>;
    try {
      const json = JSON.parse(raw) as unknown;
      if (!json || typeof json !== 'object' || Array.isArray(json)) {
        checks.push({
          name: `plugin-path:${target.label}`,
          ok: false,
          detail: `Malformed JSON in ${target.filePath} (expected object)`,
        });
        continue;
      }
      parsed = json as Record<string, unknown>;
    } catch (err: unknown) {
      checks.push({
        name: `plugin-path:${target.label}`,
        ok: false,
        detail: `Failed to parse ${target.filePath}: ${err instanceof Error ? err.message : String(err)}`,
      });
      continue;
    }

    // Vault-isolation guard: skip home plugin configs bound to a different vault
    // unless explicitly requested via --plugin-dir / MEMLOOM_PLUGIN_DIR / forceAll.
    if (!target.forced && targetVault) {
      const boundVault =
        typeof parsed.vaultPath === 'string' && parsed.vaultPath.trim()
          ? path.resolve(parsed.vaultPath.trim())
          : defaultHomeVault;
      if (boundVault !== targetVault) {
        continue;
      }
    }

    const cliPath =
      typeof parsed.cliPath === 'string' && parsed.cliPath.trim()
        ? parsed.cliPath.trim()
        : undefined;
    const nodePath =
      typeof parsed.nodePath === 'string' && parsed.nodePath.trim()
        ? parsed.nodePath.trim()
        : undefined;

    const missing: string[] = [];
    if (cliPath && !(await pathExistsOnDisk(cliPath))) {
      missing.push(`cliPath="${cliPath}"`);
    }
    if (nodePath && isLikelyFilesystemPath(nodePath) && !(await pathExistsOnDisk(nodePath))) {
      missing.push(`nodePath="${nodePath}"`);
    }

    if (missing.length > 0) {
      checks.push({
        name: `plugin-path:${target.label}`,
        ok: false,
        detail: `STALE PLUGIN PATH in ${target.filePath} — missing on disk: ${missing.join(', ')}. Reinstall via "memloom install-ide --ide antigravity,cursor" (or update repo path).`,
      });
    } else if (cliPath || nodePath) {
      checks.push({
        name: `plugin-path:${target.label}`,
        ok: true,
        detail: `${target.filePath} verified (${cliPath ?? nodePath})`,
      });
    }
  }

  for (const target of mcpTargets) {
    let raw: string;
    try {
      raw = await fs.readFile(target.filePath, 'utf8');
    } catch {
      continue;
    }

    let parsed: Record<string, unknown>;
    try {
      const json = JSON.parse(raw) as unknown;
      if (!json || typeof json !== 'object' || Array.isArray(json)) {
        continue;
      }
      parsed = json as Record<string, unknown>;
    } catch (err: unknown) {
      checks.push({
        name: `plugin-path:${target.label}`,
        ok: false,
        detail: `Failed to parse ${target.filePath}: ${err instanceof Error ? err.message : String(err)}`,
      });
      continue;
    }

    const servers = parsed.mcpServers;
    if (!servers || typeof servers !== 'object' || Array.isArray(servers)) {
      continue;
    }
    const memloomServer = (servers as Record<string, unknown>).memloom;
    if (
      !memloomServer ||
      typeof memloomServer !== 'object' ||
      Array.isArray(memloomServer)
    ) {
      continue;
    }
    const srv = memloomServer as Record<string, unknown>;

    if (!target.forced && targetVault) {
      const envObj =
        srv.env && typeof srv.env === 'object' && !Array.isArray(srv.env)
          ? (srv.env as Record<string, unknown>)
          : undefined;
      const boundVault =
        typeof envObj?.MEMLOOM_VAULT === 'string' && envObj.MEMLOOM_VAULT.trim()
          ? path.resolve(envObj.MEMLOOM_VAULT.trim())
          : defaultHomeVault;
      if (boundVault !== targetVault) {
        continue;
      }
    }

    const missing: string[] = [];
    const command =
      typeof srv.command === 'string' && srv.command.trim()
        ? srv.command.trim()
        : undefined;
    if (
      command &&
      isLikelyFilesystemPath(command) &&
      !(await pathExistsOnDisk(command))
    ) {
      missing.push(`command="${command}"`);
    }

    const args = Array.isArray(srv.args)
      ? srv.args.filter((a): a is string => typeof a === 'string')
      : [];
    const cliArg = args.find((a) => isLikelyFilesystemPath(a));
    if (cliArg && !(await pathExistsOnDisk(cliArg))) {
      missing.push(`cliPath="${cliArg}"`);
    }

    if (missing.length > 0) {
      checks.push({
        name: `plugin-path:${target.label}`,
        ok: false,
        detail: `STALE MCP PATH in ${target.filePath} — missing on disk: ${missing.join(', ')}. Reinstall via "memloom install-ide --ide antigravity,cursor".`,
      });
    } else if (cliArg || (command && isLikelyFilesystemPath(command))) {
      checks.push({
        name: `plugin-path:${target.label}`,
        ok: true,
        detail: `${target.filePath} verified (${cliArg ?? command})`,
      });
    }
  }

  return checks;
}

function getEffectiveDir(cmd: Command, localDir?: string): string | undefined {
  if (localDir) return localDir;
  const rootOpts = cmd.optsWithGlobals<{ dir?: string }>();
  return rootOpts.dir;
}

async function withEngine<T>(
  dir: string | undefined,
  fn: (engine: MemLoomEngine) => Promise<T>,
  options?: { autoInit?: boolean }
): Promise<T> {
  const engine = new MemLoomEngine({ vaultPath: dir });
  try {
    await engine.open(options);
    return await fn(engine);
  } finally {
    engine.close();
  }
}

export function createCliProgram(): Command {
  const program = new Command();

  program
    .name('memloom')
    .description(
      'Local-first personal knowledge base and AI Agent memory engine'
    )
    .version('0.8.0')
    .option('-d, --dir <path>', 'Vault directory path (defaults to MEMLOOM_VAULT or ~/.memloom/vault)');

  // memloom init [--dir <path>]
  program
    .command('init')
    .description('Initialize a MemLoom vault directory and config')
    .option('-d, --dir <path>', 'Target vault directory')
    .option('--scope <scope>', 'Default scope for new memories', 'global')
    .option('--json', 'Output JSON')
    .action(async (opts, cmd: Command) => {
      const targetDir = resolveVaultDir(getEffectiveDir(cmd, opts.dir));
      const engine = new MemLoomEngine({ vaultPath: targetDir });
      try {
        const config = await engine.init({ defaultScope: opts.scope });
        if (opts.json) {
          console.log(JSON.stringify({ ok: true, vaultPath: targetDir, config }, null, 2));
        } else {
          console.log(`Initialized MemLoom vault at ${targetDir}`);
          console.log(`  memories/  ${engine.vault.paths.memoriesDir}`);
          console.log(`  inbox/     ${engine.vault.paths.inboxDir}`);
          console.log(`  sources/   ${engine.vault.paths.sourcesDir}`);
          console.log(`  config     ${engine.vault.paths.configFile}`);
        }
      } finally {
        engine.close();
      }
    });

  // memloom add <title> --content ... [--type ...] [--scope ...] [--tags ...] [--keywords ...] [--anchors ...] [--pinned] [--ttl-days ...] [--inbox]
  program
    .command('add <title>')
    .description('Add a new memory to the vault')
    .requiredOption('-c, --content <text>', 'Markdown body content')
    .option('-t, --type <type>', `Memory type (${MEMORY_TYPES.join('|')})`, 'note')
    .option('-s, --scope <scope>', 'Scope (e.g. global, project:app)', 'global')
    .option('--tags <csv>', 'Comma-separated tags')
    .option('--keywords <csv>', 'Comma-separated bilingual trigger keywords/aliases')
    .option('--anchors <csv>', 'Comma-separated verbatim technical anchors')
    .option('--pinned', 'Pin memory for decay and TTL immunity')
    .option('--ttl-days <number>', 'Relative TTL in days from now')
    .option('--expires-at <iso>', 'Explicit ISO-8601 expiration timestamp')
    .option('--verified', 'Fast-path verified intake directly to active')
    .option('--needs-review', 'Flag memory for prioritized review in next Dream run')
    .option('--review-reason <text>', 'Reason why this memory needs review')
    .option('--summary <text>', 'Optional short summary')
    .option('--valid-from <iso>', 'Optional ISO-8601 start of validity window')
    .option('--valid-to <iso>', 'Optional ISO-8601 end of validity window')
    .option('--trust <level>', `Trust level (${MEMORY_TRUST_LEVELS.join('|')})`)
    .option('--inbox', 'Stage memory in inbox/ instead of active')
    .option('-d, --dir <path>', 'Vault directory path')
    .option('--json', 'Output JSON')
    .action(async (title: string, opts, cmd: Command) => {
      const dir = getEffectiveDir(cmd, opts.dir);
      await withEngine(dir, async (engine) => {
        const { entry, similar } = await engine.save({
          title,
          content: opts.content,
          summary: opts.summary,
          type: opts.type as MemoryType,
          scope: opts.scope,
          tags: parseCsv(opts.tags),
          keywords: parseCsv(opts.keywords),
          anchors: parseCsv(opts.anchors),
          ...(opts.pinned ? { pinned: true } : {}),
          ...(opts.ttlDays !== undefined
            ? { ttlDays: parseNumberOpt(opts.ttlDays, '--ttl-days', { min: 0.0001 }) }
            : {}),
          ...(opts.expiresAt !== undefined ? { expiresAt: opts.expiresAt } : {}),
          ...(opts.verified ? { verified: true } : {}),
          ...(opts.needsReview ? { needsReview: true } : {}),
          ...(opts.reviewReason !== undefined
            ? { reviewReason: opts.reviewReason }
            : {}),
          status: opts.inbox ? 'inbox' : undefined,
          validFrom: opts.validFrom,
          validTo: opts.validTo,
          trustLevel: opts.trust as MemoryTrustLevel | undefined,
        });

        if (opts.json) {
          console.log(JSON.stringify({ memory: entry, similar }, null, 2));
          return;
        }

        console.log(`Saved [${entry.status}] ${entry.id}`);
        console.log(`  Title: ${entry.title}`);
        console.log(`  File:  ${entry.filePath}`);
        if (entry.status === 'active' && (entry.trustLevel ?? 'auto') === 'auto') {
          console.log(
            `  Trust: auto (excluded from default auto-prefetch). To enable auto-prefetch, pass --trust verified or run: memloom update ${entry.id} --trust verified`
          );
        }
        if (similar.length > 0) {
          console.log('  Similar existing memories:');
          for (const s of similar.slice(0, 3)) {
            console.log(
              `    - ${s.entry.id} (${(s.similarity * 100).toFixed(0)}%) ${s.entry.title}${s.reason ? ` — ${s.reason}` : ''}`
            );
          }
        }
      });
    });

  // memloom get <id>
  program
    .command('get <id>')
    .description('Fetch full Markdown content and metadata of a memory by ID')
    .option('--track', 'Increment accessCount on this recall')
    .option('-d, --dir <path>', 'Vault directory path')
    .option('--json', 'Output JSON')
    .action(async (id: string, opts, cmd: Command) => {
      const dir = getEffectiveDir(cmd, opts.dir);
      await withEngine(dir, async (engine) => {
        const memory = await engine.get(id, { recordAccess: Boolean(opts.track) });
        if (!memory) {
          throw new Error(`Memory not found: ${id}`);
        }
        if (opts.json) {
          console.log(JSON.stringify({ memory }, null, 2));
          return;
        }
        console.log(`# ${memory.title}`);
        console.log(
          `id=${memory.id}  type=${memory.type}  scope=${memory.scope}  status=${memory.status}  trust=${memory.trustLevel ?? 'verified'}`
        );
        if (memory.tags.length > 0) {
          console.log(`tags=${memory.tags.join(', ')}`);
        }
        console.log(`\n${memory.content}`);
      });
    });

  // memloom update <id>
  program
    .command('update <id>')
    .description('Update fields of an existing memory in place')
    .option('--title <title>', 'Updated title')
    .option('-c, --content <text>', 'Updated Markdown body')
    .option('--summary <text>', 'Updated short summary')
    .option('-t, --type <type>', `Memory type (${MEMORY_TYPES.join('|')})`)
    .option('-s, --scope <scope>', 'Updated scope')
    .option('--tags <csv>', 'Replacement comma-separated tags')
    .option('--keywords <csv>', 'Replacement comma-separated bilingual trigger keywords')
    .option('--anchors <csv>', 'Replacement comma-separated verbatim technical anchors')
    .option('--pinned', 'Pin memory for decay/TTL immunity')
    .option('--no-pinned', 'Remove decay/TTL immunity pin')
    .option('--ttl-days <number>', 'Set relative TTL in days from now')
    .option('--expires-at <iso>', 'Set explicit ISO-8601 expiration timestamp')
    .option('--clear-expires', 'Clear expiresAt timestamp')
    .option('--needs-review', 'Flag memory as needing review in next Dream run')
    .option('--no-needs-review', 'Clear needsReview flag')
    .option('--review-reason <text>', 'Reason why this memory needs review')
    .option('--status <status>', `Updated status (${MEMORY_STATUSES.join('|')})`)
    .option('--valid-from <iso>', 'Updated ISO-8601 validFrom')
    .option('--valid-to <iso>', 'Updated ISO-8601 validTo')
    .option('--trust <level>', `Trust level (${MEMORY_TRUST_LEVELS.join('|')})`)
    .option('-d, --dir <path>', 'Vault directory path')
    .option('--json', 'Output JSON')
    .action(async (id: string, opts, cmd: Command) => {
      const dir = getEffectiveDir(cmd, opts.dir);
      await withEngine(dir, async (engine) => {
        const memory = await engine.update(id, {
          ...(opts.title !== undefined ? { title: opts.title } : {}),
          ...(opts.content !== undefined ? { content: opts.content } : {}),
          ...(opts.summary !== undefined ? { summary: opts.summary } : {}),
          ...(opts.type !== undefined ? { type: opts.type as MemoryType } : {}),
          ...(opts.scope !== undefined ? { scope: opts.scope } : {}),
          ...(opts.tags !== undefined ? { tags: parseCsv(opts.tags) ?? [] } : {}),
          ...(opts.keywords !== undefined
            ? { keywords: parseCsv(opts.keywords) ?? [] }
            : {}),
          ...(opts.anchors !== undefined
            ? { anchors: parseCsv(opts.anchors) ?? [] }
            : {}),
          ...(opts.pinned !== undefined ? { pinned: Boolean(opts.pinned) } : {}),
          ...(opts.ttlDays !== undefined
            ? { ttlDays: parseNumberOpt(opts.ttlDays, '--ttl-days', { min: 0.0001 }) }
            : {}),
          ...(opts.clearExpires
            ? { expiresAt: null }
            : opts.expiresAt !== undefined
              ? { expiresAt: opts.expiresAt }
              : {}),
          ...(opts.needsReview !== undefined
            ? { needsReview: Boolean(opts.needsReview) }
            : {}),
          ...(opts.reviewReason !== undefined
            ? { reviewReason: opts.reviewReason }
            : opts.needsReview === false
              ? { reviewReason: null }
              : {}),
          ...(opts.status !== undefined
            ? { status: opts.status as MemoryStatus }
            : {}),
          ...(opts.validFrom !== undefined ? { validFrom: opts.validFrom } : {}),
          ...(opts.validTo !== undefined ? { validTo: opts.validTo } : {}),
          ...(opts.trust !== undefined
            ? { trustLevel: opts.trust as MemoryTrustLevel }
            : {}),
        });
        if (opts.json) {
          console.log(JSON.stringify({ memory }, null, 2));
        } else {
          console.log(`Updated ${memory.id} (${memory.filePath})`);
        }
      });
    });

  // memloom flag-review <id> [--reason <text>] [--clear]
  program
    .command('flag-review <id>')
    .description('Flag a recalled memory as needsReview (or --clear) for prioritized Dream consolidation')
    .option('--reason <text>', 'Reason why the memory was corrected / needs review')
    .option('--clear', 'Clear the needsReview flag instead of setting it')
    .option('-d, --dir <path>', 'Vault directory path')
    .option('--json', 'Output JSON')
    .action(async (id: string, opts, cmd: Command) => {
      const dir = getEffectiveDir(cmd, opts.dir);
      await withEngine(dir, async (engine) => {
        const memory = opts.clear
          ? await engine.clearNeedsReview(id)
          : await engine.flagNeedsReview(id, opts.reason);
        if (opts.json) {
          console.log(JSON.stringify({ memory }, null, 2));
        } else {
          console.log(
            opts.clear
              ? `Cleared needsReview on ${memory.id}`
              : `Flagged ${memory.id} for review${memory.reviewReason ? `: ${memory.reviewReason}` : ''}`
          );
        }
      });
    });

  // memloom delete <id>
  program
    .command('delete <id>')
    .description('Permanently delete a memory from vault and SQLite index')
    .option('-d, --dir <path>', 'Vault directory path')
    .option('--json', 'Output JSON')
    .action(async (id: string, opts, cmd: Command) => {
      const dir = getEffectiveDir(cmd, opts.dir);
      await withEngine(dir, async (engine) => {
        const deleted = await engine.delete(id);
        if (!deleted) {
          throw new Error(`Memory not found: ${id}`);
        }
        if (opts.json) {
          console.log(JSON.stringify({ ok: true, deleted: true, id }, null, 2));
        } else {
          console.log(`Deleted ${id}`);
        }
      });
    });

  // memloom index [--scope ...] [--as-of ...] [--json]
  program
    .command('index')
    .description('Progressive Disclosure L1: list compact memory catalog without full bodies')
    .option('-s, --scope <scope>', 'Filter by scope')
    .option('-t, --types <csv>', 'Comma-separated memory types')
    .option('--status <csv>', `Filter by status (${MEMORY_STATUSES.join('|')})`)
    .option('--as-of <iso>', 'Point-in-time ISO-8601 bi-temporal filter')
    .option('-l, --limit <number>', 'Max catalog items', '50')
    .option('-d, --dir <path>', 'Vault directory path')
    .option('--json', 'Output JSON')
    .action(async (opts, cmd: Command) => {
      const dir = getEffectiveDir(cmd, opts.dir);
      await withEngine(dir, async (engine) => {
        const statuses = parseCsv(opts.status) as MemoryStatus[] | undefined;
        const items = await engine.getIndexCatalog({
          scope: opts.scope,
          types: parseCsv(opts.types) as MemoryType[] | undefined,
          status:
            statuses && statuses.length === 1 ? statuses[0] : statuses,
          asOf: opts.asOf,
          limit: Number.parseInt(opts.limit, 10) || 50,
        });

        if (opts.json) {
          console.log(JSON.stringify({ count: items.length, items }, null, 2));
          return;
        }

        if (items.length === 0) {
          console.log('No memories found in L1 catalog.');
          return;
        }

        for (const item of items) {
          console.log(
            `${item.id}  [${item.type} | ${item.scope} | ${item.status} | ${item.trustLevel}]  ${item.title}`
          );
          if (item.summary) {
            console.log(`  ${item.summary.replace(/\s+/g, ' ').slice(0, 140)}`);
          }
        }
      });
    });

  // memloom search <query> [--scope ...] [--as-of ...] [--limit ...] [--json]
  program
    .command('search <query>')
    .description('Run hybrid search across the vault (supports bi-temporal --as-of)')
    .option('-s, --scope <scope>', 'Preferred scope')
    .option('--strict-scope', 'Only match the exact scope')
    .option('-t, --types <csv>', 'Comma-separated memory types')
    .option('-l, --limit <number>', 'Max results', '10')
    .option('--as-of <iso>', 'Bi-temporal point-in-time ISO-8601 filter')
    .option('--include-superseded', 'Include superseded memories')
    .option('--include-inbox', 'Include inbox candidates')
    .option('--include-expired', 'Include TTL-expired memories')
    .option('--allowed-scopes <csv>', 'Hard scope allowlist (comma-separated)')
    .option('-d, --dir <path>', 'Vault directory path')
    .option('--json', 'Output JSON')
    .action(async (query: string, opts, cmd: Command) => {
      const dir = getEffectiveDir(cmd, opts.dir);
      await withEngine(dir, async (engine) => {
        const results = await engine.search({
          query,
          scope: opts.scope,
          strictScope: Boolean(opts.strictScope),
          types: parseCsv(opts.types) as MemoryType[] | undefined,
          limit: Number.parseInt(opts.limit, 10) || 10,
          asOf: opts.asOf,
          includeSuperseded: Boolean(opts.includeSuperseded),
          includeInbox: Boolean(opts.includeInbox),
          includeExpired: Boolean(opts.includeExpired),
          allowedScopes: parseCsv(opts.allowedScopes),
        });

        if (opts.json) {
          console.log(
            JSON.stringify(
              { query, asOf: opts.asOf, count: results.length, results },
              null,
              2
            )
          );
          return;
        }

        if (results.length === 0) {
          console.log(`No memories matched "${query}".`);
          return;
        }

        for (const r of results) {
          const b = r.breakdown;
          console.log(
            `[${r.score.toFixed(3)}] ${r.entry.id} (${r.entry.type} | ${r.entry.scope} | ${r.entry.status})`
          );
          console.log(`  ${r.entry.title}`);
          console.log(
            `  scores: bm25=${b.bm25.toFixed(3)} vec=${b.vector.toFixed(3)} rec=${b.recency.toFixed(3)} scope=${b.scopeBoost.toFixed(3)}`
          );
          if (b.matchedSnippet) {
            console.log(`  snippet: ${b.matchedSnippet.replace(/\s+/g, ' ').slice(0, 160)}`);
          }
        }
      });
    });

  // memloom prefetch [query] --session <id> [--query <q>] [--scope ...] [--max-tokens ...] [--json]
  program
    .command('prefetch [query]')
    .description('Session-aware MINJA-safe async memory prefetch for turn-level context injection')
    .requiredOption('--session <id>', 'Session identifier for deduplication across turns')
    .option('-q, --query <text>', 'Turn prompt / query (alternative to positional argument)')
    .option('-s, --scope <scope>', 'Preferred scope')
    .option('-l, --limit <number>', 'Max items to inject')
    .option('--max-tokens <number>', 'Token budget cap for injected context', '600')
    .option('--min-score <number>', 'Minimum relevance score threshold')
    .option('--as-of <iso>', 'Optional bi-temporal point-in-time ISO-8601 filter')
    .option('--exclude-ids <csv>', 'Comma-separated memory IDs to exclude (e.g. already injected in MEMORY.md)')
    .option('--allow-auto-trust', 'Allow injecting trustLevel="auto" in addition to "verified"')
    .option('--no-strict-scope', 'Disable hard scope isolation (allow sibling project scopes)')
    .option('-d, --dir <path>', 'Vault directory path')
    .option('--json', 'Output JSON')
    .action(async (positionalQuery: string | undefined, opts, cmd: Command) => {
      const effectiveQuery = (positionalQuery ?? opts.query ?? '').trim();
      if (!effectiveQuery) {
        throw new Error('A query is required (pass positional <query> or --query <text>).');
      }
      const dir = getEffectiveDir(cmd, opts.dir);
      const excludeIds = parseCsv(opts.excludeIds);
      await withEngine(dir, async (engine) => {
        const result = await engine.prefetch({
          query: effectiveQuery,
          sessionId: opts.session,
          scope: opts.scope,
          limit: parseNumberOpt(opts.limit, '--limit', { integer: true, min: 1 }),
          maxTokens: parseNumberOpt(opts.maxTokens, '--max-tokens', { integer: true, min: 1 }),
          minScore: parseNumberOpt(opts.minScore, '--min-score', { min: 0, max: 1 }),
          asOf: opts.asOf,
          ...(excludeIds ? { excludeIds } : {}),
          allowAutoTrust: Boolean(opts.allowAutoTrust),
          strictScopeIsolation: opts.strictScope !== false,
        });

        if (opts.json) {
          console.log(JSON.stringify(result, null, 2));
          return;
        }

        if (result.injected.length === 0) {
          console.log(
            `Prefetch [${result.sessionId}]: 0 injected (skippedAlreadyInjected=${result.skippedAlreadyInjected}, skippedUntrusted=${result.skippedUntrusted})`
          );
          return;
        }
        console.log(result.formattedContext);
      });
    });

  // memloom dream [--dry-run] [--force] [--rule-only] [--stage <rule|agent>] [--reset-circuit] [--no-wiki] [--auto-merge] [--record-session] [--json]
  program
    .command('dream')
    .description('Run offline Dream consolidation (Stage 1 0-Token / Stage 2 Agent), <=200-line MEMORY.md rebuild, and Karpathy Wiki compilation')
    .option('--dry-run', 'Preview consolidation actions without mutating files or dream state')
    .option('--force', 'Bypass time/session threshold gating')
    .option('--rule-only', 'Run Stage 1 0-Token deterministic consolidation only (0 LLM tokens)')
    .option('--stage <stage>', 'Explicit execution stage (rule|agent)')
    .option('--min-cooldown-hours <number>', 'Hard minimum cooldown hours between runs')
    .option('--reset-circuit', 'Reset tripped Stage 2 Agent Dream circuit breaker & backoff timer')
    .option('--record-session', 'Increment completed session counter before evaluating the Dream threshold gate')
    .option('--no-wiki', 'Skip compiling <vault>/wiki/<scope>.md pages')
    .option('--auto-merge', 'Automatically merge detected near-duplicate pairs')
    .option('--max-lines <number>', 'Hard line cap for MEMORY.md', '200')
    .option('--max-bytes <number>', 'Hard byte cap for MEMORY.md', '4608')
    .option('--min-days <number>', 'Dual-threshold OR branch 1: min days since last dream (default 7)')
    .option('--min-inbox-dirty <number>', 'Dual-threshold OR branch 2: min inbox+dirty items (default 15)')
    .option('--max-batch <number>', 'Hard cap on items processed per incremental batch (default 50)')
    .option('--inbox-max-age <number>', 'Auto-aging expiry in days for inbox items (default 21)')
    .option('--no-git-commit', 'Disable atomic git commit after valid dream run')
    .option('--no-rollback', 'Disable automatic snapshot rollback on validation error')
    .option('--min-hours <number>', 'Legacy: minimum hours since last dream run')
    .option('--min-changes <number>', 'Legacy: minimum memory changes since last dream run')
    .option('--min-questions <number>', 'Legacy: minimum user questions since last dream run')
    .option('--min-sessions <number>', 'Legacy: minimum sessions/questions since last dream run')
    .option('-d, --dir <path>', 'Vault directory path')
    .option('--json', 'Output JSON')
    .action(async (opts, cmd: Command) => {
      const dir = getEffectiveDir(cmd, opts.dir);
      if (opts.stage !== undefined && opts.stage !== 'rule' && opts.stage !== 'agent') {
        throw new Error(`Invalid --stage "${opts.stage}". Expected "rule" or "agent".`);
      }
      await withEngine(dir, async (engine) => {
        if (opts.resetCircuit) {
          const resetRes = await engine.resetDreamCircuit();
          const hasRunIntent =
            Boolean(opts.force) ||
            Boolean(opts.dryRun) ||
            Boolean(opts.ruleOnly) ||
            opts.stage !== undefined;
          if (!hasRunIntent) {
            if (opts.json) {
              console.log(
                JSON.stringify(
                  { ok: true, circuitReset: true, dreamCircuit: resetRes.circuit },
                  null,
                  2
                )
              );
            } else {
              console.log('Reset Stage 2 Agent Dream circuit breaker and backoff timer.');
            }
            return;
          }
        }
        if (opts.recordSession && !opts.dryRun) {
          await engine.recordDreamSession(1);
        }
        const report = await engine.dream({
          dryRun: Boolean(opts.dryRun),
          force: Boolean(opts.force),
          ...(opts.ruleOnly ? { ruleOnly: true } : {}),
          ...(opts.stage ? { stage: opts.stage as 'rule' | 'agent' } : {}),
          ...(opts.minCooldownHours !== undefined
            ? {
                minCooldownHours: parseNumberOpt(
                  opts.minCooldownHours,
                  '--min-cooldown-hours',
                  { min: 0 }
                ),
              }
            : {}),
          compileWiki: opts.wiki !== false,
          autoApplyMerges: Boolean(opts.autoMerge),
          maxIndexLines: parseNumberOpt(opts.maxLines, '--max-lines', { integer: true, min: 20 }),
          maxIndexBytes: parseNumberOpt(opts.maxBytes, '--max-bytes', { integer: true, min: 512 }),
          minDaysSinceLast: parseNumberOpt(opts.minDays, '--min-days', { min: 0 }),
          minInboxOrDirtyItems: parseNumberOpt(opts.minInboxDirty, '--min-inbox-dirty', { integer: true, min: 1 }),
          maxBatchSize: parseNumberOpt(opts.maxBatch, '--max-batch', { integer: true, min: 1 }),
          inboxMaxAgeDays: parseNumberOpt(opts.inboxMaxAge, '--inbox-max-age', { integer: true, min: 1 }),
          enableGitCommit: opts.gitCommit !== false,
          rollbackOnValidationError: opts.rollback !== false,
          minHoursSinceLast: parseNumberOpt(opts.minHours, '--min-hours', { min: 0 }),
          minMemoryChanges: parseNumberOpt(opts.minChanges, '--min-changes', { integer: true, min: 0 }),
          minQuestionsSinceLast: parseNumberOpt(opts.minQuestions, '--min-questions', { integer: true, min: 0 }),
          minSessionsSinceLast: parseNumberOpt(opts.minSessions, '--min-sessions', { integer: true, min: 0 }),
        });

        if (opts.json) {
          console.log(JSON.stringify(report, null, 2));
          return;
        }

        if (report.skipped) {
          console.log(`Dream skipped: ${report.skipReason ?? 'threshold not met'}`);
          return;
        }
        console.log(
          `Dream ${report.dryRun ? '(dry-run) ' : ''}complete in ${report.durationMs}ms: ${report.summary}`
        );
        console.log(
          `  scanned=${report.scannedMemories} normalizedDates=${report.normalizedDates} duplicates=${report.duplicatePairsFound} merges=${report.mergesApplied} conflicts=${report.conflictsDetected}`
        );
        console.log(
          `  MEMORY.md=${report.memoryMdLines} lines | wikiPages=${report.wikiPagesCompiled.length}`
        );
      });
    });

  // memloom observe <jsonl-file> [--session <id>] [--observe-threshold <n>] [--flush] [--graduate] [--json]
  program
    .command('observe <jsonlFile>')
    .description('Run Observational Memory (Observer + Reflector) over a JSONL conversation file with optional inbox graduation')
    .option('--session <id>', 'Observational session ID (defaults to sanitized filename)')
    .option('--observe-threshold <number>', 'Token threshold to trigger Observer compression')
    .option('--reflect-threshold <number>', 'Token threshold to trigger Reflector condensation')
    .option('--keep-recent <number>', 'Number of newest turns retained verbatim')
    .option('--flush', 'Force final observation pass on remaining messages')
    .option('--graduate', 'Graduate high-signal durable observations into inbox/ (respecting secret redaction, injection checks & zero-token mode)')
    .option('--no-graduate', 'Skip automatic inbox graduation during --flush')
    .option('-s, --scope <scope>', 'Optional scope override for graduated inbox memories')
    .option('--debounce', 'Enforce cross-process flush debounce window from observational.flushDebounceMs')
    .option('--debounce-ms <number>', 'Override flush debounce window in milliseconds')
    .option('-d, --dir <path>', 'Vault directory path')
    .option('--json', 'Output JSON')
    .action(async (jsonlFile: string, opts, cmd: Command) => {
      const dir = getEffectiveDir(cmd, opts.dir);
      const raw = await fs.readFile(path.resolve(jsonlFile), 'utf8');
      const messages = parseMessagesFromJsonl(raw);
      const fallbackSession = path
        .basename(jsonlFile, path.extname(jsonlFile))
        .replace(/[^a-zA-Z0-9._-]+/g, '-')
        .replace(/^[^a-zA-Z0-9]+/, '') || 'session';
      const sessionId = (opts.session as string | undefined)?.trim() || fallbackSession;
      const explicitGraduateFlag =
        cmd.getOptionValueSource('graduate') === 'cli';
      const debounceMs = parseNumberOpt(opts.debounceMs, '--debounce-ms', {
        integer: true,
        min: 0,
      });

      await withEngine(dir, async (engine) => {
        if (opts.debounce) {
          const debounceEval = await evaluateFlushDebounce(
            engine.vaultPath,
            sessionId,
            { debounceMs }
          );
          if (!debounceEval.shouldFlush) {
            if (opts.json) {
              console.log(
                JSON.stringify(
                  {
                    sessionId,
                    debounced: true,
                    debounceMs: debounceEval.debounceMs,
                    elapsedMs: debounceEval.elapsedMs,
                    lastFlushedAt: debounceEval.lastFlushedAt,
                    inputMessages: messages.length,
                  },
                  null,
                  2
                )
              );
            } else {
              console.log(
                `Observe [${sessionId}] skipped by debounce (${debounceEval.elapsedMs ?? 0}ms < ${debounceEval.debounceMs}ms).`
              );
            }
            return;
          }
        }

        const om = await engine.loadObservationalMemory(sessionId, {
          observeThresholdTokens: opts.observeThreshold
            ? Number.parseInt(opts.observeThreshold, 10)
            : undefined,
          reflectThresholdTokens: opts.reflectThreshold
            ? Number.parseInt(opts.reflectThreshold, 10)
            : undefined,
          keepRecentMessages: opts.keepRecent
            ? Number.parseInt(opts.keepRecent, 10)
            : undefined,
        });

        await om.addMessages(messages);
        const shouldFlush = Boolean(opts.flush || (explicitGraduateFlag && opts.graduate === true));
        if (shouldFlush) {
          await om.flush({ forceObserve: true });
          await engine.recordDreamSession(1);
        } else if (messages.length > 0) {
          await engine.recordDreamSession(1);
        }
        const savedPath = await om.save();
        const state = om.getState();

        const vaultConfig = await loadVaultConfig(engine.vaultPath);
        const autoGradEnabled =
          vaultConfig.observational?.autoGraduateToInbox ?? true;
        const shouldGraduate = explicitGraduateFlag
          ? opts.graduate === true
          : Boolean(opts.flush && autoGradEnabled);

        let graduation: GraduateObservationsResult | undefined;
        if (shouldGraduate && state.observations.length > 0) {
          graduation = await graduateObservationsToInbox({
            vault: engine.vault,
            sessionId,
            observations: state.observations,
            scope: opts.scope,
            onMemoryCreated: async (entry) => {
              await engine.index.upsertMemory(entry);
            },
          });
        }

        if (shouldFlush || opts.debounce) {
          await recordFlushTimestamp(
            engine.vaultPath,
            sessionId,
            graduation?.graduated ?? 0
          );
        }

        const stablePrefix = om.buildStablePrefix();
        const contextPrompt = om.buildContextPrompt();

        if (opts.json) {
          console.log(
            JSON.stringify(
              {
                sessionId,
                savedPath,
                inputMessages: messages.length,
                state,
                stablePrefix,
                contextPrompt,
                ...(graduation ? { graduation } : {}),
              },
              null,
              2
            )
          );
          return;
        }

        console.log(
          `Observed [${sessionId}]: input=${messages.length} observed=${state.totalObservedMessages} observations=${state.observations.length} reflections=${state.reflectionCount} recent=${state.recentMessages.length}`
        );
        console.log(`  State saved: ${savedPath}`);
        if (graduation) {
          console.log(
            `  Graduated to inbox: ${graduation.graduated}/${graduation.evaluated} (dup=${graduation.skippedDuplicate}, injection=${graduation.skippedInjection}, chatter=${graduation.skippedChatter}, lowSignal=${graduation.skippedLowSignal})`
          );
        }
        if (stablePrefix) {
          console.log('\n' + stablePrefix);
        }
      });
    });

  // memloom install-ide --ide <claude-code|cursor|codex|antigravity|all> [--target-dir <dir>] [--vault <dir>] [--use-global-bin] [--dry-run] [--json]
  program
    .command('install-ide')
    .description('Install MemLoom MCP configs, prompt-cache-safe rules, skills, and hooks across IDEs')
    .requiredOption(
      '--ide <targets>',
      'Target IDE(s): claude-code | cursor | codex | antigravity | all (comma-separated allowed)'
    )
    .option('--target-dir <dir>', 'Isolated target root directory (defaults to user home IDE directories)')
    .option('--vault <dir>', 'Custom MEMLOOM_VAULT path bound into MCP configs and hooks')
    .option('--use-global-bin', 'Use global "memloom" binary instead of pinned node + dist/cli/index.js')
    .option('--dry-run', 'Preview planned writes/merges without modifying disk')
    .option('-d, --dir <path>', 'Vault directory path (fallback for --vault)')
    .option('--json', 'Output JSON summary')
    .action((opts, cmd: Command) => {
      const cliDir = path.dirname(fileURLToPath(import.meta.url));
      const installerScript = path.resolve(cliDir, '../../scripts/install-ide.mjs');
      const vaultArg = opts.vault ?? getEffectiveDir(cmd, opts.dir);
      const args = [installerScript, '--ide', String(opts.ide)];
      if (opts.targetDir) {
        args.push('--target-dir', String(opts.targetDir));
      }
      if (vaultArg) {
        args.push('--vault', String(vaultArg));
      }
      if (opts.useGlobalBin) {
        args.push('--use-global-bin');
      }
      if (opts.dryRun) {
        args.push('--dry-run');
      }
      if (opts.json) {
        args.push('--json');
      }
      const stdout = execFileSync(process.execPath, args, {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      if (stdout) {
        process.stdout.write(stdout);
      }
    });

  // memloom inbox
  program
    .command('inbox')
    .description('List candidate memories waiting in inbox/')
    .option('-l, --limit <number>', 'Max items')
    .option('-d, --dir <path>', 'Vault directory path')
    .option('--json', 'Output JSON')
    .action(async (opts, cmd: Command) => {
      const dir = getEffectiveDir(cmd, opts.dir);
      await withEngine(dir, async (engine) => {
        const limit = opts.limit ? Number.parseInt(opts.limit, 10) : undefined;
        const items = await engine.listInbox(limit);
        if (opts.json) {
          console.log(JSON.stringify({ count: items.length, items }, null, 2));
          return;
        }
        if (items.length === 0) {
          console.log('Inbox is empty.');
          return;
        }
        for (const item of items) {
          console.log(
            `${item.id}  [${item.type}] (${item.scope}, conf=${item.confidence.toFixed(2)})  ${item.title}`
          );
        }
      });
    });

  // memloom approve <id>
  program
    .command('approve <id>')
    .description('Approve an inbox memory into verified active recall')
    .option('-s, --scope <scope>', 'Optional scope override')
    .option('--tags <csv>', 'Optional comma-separated tags override')
    .option('-d, --dir <path>', 'Vault directory path')
    .option('--json', 'Output JSON')
    .action(async (id: string, opts, cmd: Command) => {
      const dir = getEffectiveDir(cmd, opts.dir);
      await withEngine(dir, async (engine) => {
        const entry = await engine.approve(id, {
          ...(opts.scope ? { scope: opts.scope } : {}),
          ...(opts.tags ? { tags: parseCsv(opts.tags) } : {}),
        });
        if (opts.json) {
          console.log(JSON.stringify({ memory: entry }, null, 2));
        } else {
          console.log(`Approved ${entry.id} -> ${entry.filePath}`);
        }
      });
    });

  // memloom reject <id>
  program
    .command('reject <id>')
    .description('Reject an inbox candidate memory')
    .option('--archive', 'Archive the entry instead of deleting the file')
    .option('-d, --dir <path>', 'Vault directory path')
    .option('--json', 'Output JSON')
    .action(async (id: string, opts, cmd: Command) => {
      const dir = getEffectiveDir(cmd, opts.dir);
      await withEngine(dir, async (engine) => {
        const res = await engine.reject(id, { archive: Boolean(opts.archive) });
        if (opts.json) {
          console.log(JSON.stringify(res, null, 2));
        } else {
          console.log(
            res.deleted
              ? `Rejected and removed ${id}`
              : `Rejected and archived ${id}`
          );
        }
      });
    });

  // memloom supersede <oldId> --title ... --content ...
  program
    .command('supersede <oldId>')
    .description('Mark an outdated memory as superseded by a replacement memory')
    .requiredOption('--title <title>', 'Replacement memory title')
    .requiredOption('-c, --content <content>', 'Replacement Markdown content')
    .option('-t, --type <type>', 'Optional memory type override')
    .option('-s, --scope <scope>', 'Optional scope override')
    .option('--tags <csv>', 'Optional comma-separated tags')
    .option('--keywords <csv>', 'Optional comma-separated bilingual trigger keywords')
    .option('--anchors <csv>', 'Optional comma-separated verbatim technical anchors')
    .option('--pinned', 'Pin replacement memory for decay/TTL immunity')
    .option('--reason <text>', 'Reason for superseding')
    .option('--effective-at <iso>', 'Optional ISO-8601 timestamp for bi-temporal validTo/validFrom')
    .option('-d, --dir <path>', 'Vault directory path')
    .option('--json', 'Output JSON')
    .action(async (oldId: string, opts, cmd: Command) => {
      const dir = getEffectiveDir(cmd, opts.dir);
      await withEngine(dir, async (engine) => {
        const res = await engine.supersede({
          oldId,
          reason: opts.reason,
          effectiveAt: opts.effectiveAt,
          replacement: {
            title: opts.title,
            content: opts.content,
            type: opts.type as MemoryType | undefined,
            scope: opts.scope,
            tags: parseCsv(opts.tags),
            keywords: parseCsv(opts.keywords),
            anchors: parseCsv(opts.anchors),
            ...(opts.pinned ? { pinned: true } : {}),
          },
        });
        if (opts.json) {
          console.log(JSON.stringify(res, null, 2));
        } else {
          console.log(`Superseded ${res.oldEntry.id} -> ${res.newEntry.id}`);
          console.log(`  New file: ${res.newEntry.filePath}`);
        }
      });
    });

  // memloom ingest <connector> [--path <dir>] [--url <url>] [--source-type <type>] [--pinned] [--verbatim] [--exclude <globs>] [--prune-missing] [--no-chunk] [--auto-approve]
  program
    .command('ingest <connector>')
    .description('Run incremental ingestion from a connector (local-files, antigravity, agent-jsonl, markdown-dir, bookmarks-json, web-url, pdf)')
    .option('-p, --path <dir>', 'Local directory or file path to ingest')
    .option('-u, --url <url>', 'Public HTTP(S) URL to ingest (for web-url connector)')
    .option('-s, --scope <scope>', 'Scope applied to ingested memories')
    .option(
      '--source-type <type>',
      `Memory type for direct source imports (${MEMORY_TYPES.join('|')})`
    )
    .option('--pinned', 'Pin imported memories for decay and TTL immunity')
    .option(
      '--verbatim',
      'Mark imported memories as verbatim immutable body (protected from Dream rewrites)'
    )
    .option(
      '--read-only',
      'Enforce read-only external source sync (never mutate external Markdown files)'
    )
    .option(
      '--exclude <globs>',
      'Comma-separated glob patterns to exclude (e.g. INDEX.md,archive/**,personal/**)',
      collectCsvOption,
      []
    )
    .option(
      '--prune-missing',
      'Archive orphaned derived memories whose source files were deleted or excluded'
    )
    .option(
      '--no-chunk',
      'Skip 6000-char chunk splitting when importing long local files'
    )
    .option('--auto-approve', 'Save distilled memories directly as active instead of inbox')
    .option('--full-sync', 'Ignore saved sync cursor and rescan all items')
    .option('--dry-run', 'Run without writing files or updating cursor')
    .option('-d, --dir <path>', 'Vault directory path')
    .option('--json', 'Output JSON')
    .action(async (connector: string, opts, cmd: Command) => {
      if (
        opts.sourceType !== undefined &&
        !(MEMORY_TYPES as readonly string[]).includes(String(opts.sourceType))
      ) {
        throw new Error(
          `Invalid --source-type "${opts.sourceType}". Expected one of: ${MEMORY_TYPES.join(', ')}`
        );
      }
      const excludePatterns: string[] | undefined =
        Array.isArray(opts.exclude) && opts.exclude.length > 0
          ? opts.exclude
          : undefined;
      const noChunk = opts.chunk === false ? true : undefined;
      const extraConnectorOptions: Record<string, unknown> = {
        ...(opts.path ? { path: opts.path } : {}),
        ...(excludePatterns ? { exclude: excludePatterns } : {}),
        ...(opts.sourceType ? { sourceType: opts.sourceType } : {}),
        ...(opts.pinned ? { pinned: true } : {}),
        ...(opts.verbatim ? { verbatim: true } : {}),
        ...(opts.readOnly ? { readOnly: true } : {}),
        ...(opts.pruneMissing ? { pruneMissing: true } : {}),
        ...(noChunk ? { noChunk: true } : {}),
      };
      const dir = getEffectiveDir(cmd, opts.dir);
      await withEngine(dir, async (engine) => {
        const result = await engine.ingest(connector, {
          paths: opts.path ? [opts.path] : undefined,
          url: opts.url,
          options:
            Object.keys(extraConnectorOptions).length > 0
              ? extraConnectorOptions
              : undefined,
          scope: opts.scope,
          sourceType: opts.sourceType as MemoryType | undefined,
          pinned: opts.pinned ? true : undefined,
          verbatim: opts.verbatim ? true : undefined,
          readOnly: opts.readOnly ? true : undefined,
          exclude: excludePatterns,
          pruneMissing: opts.pruneMissing ? true : undefined,
          noChunk,
          autoApprove: opts.autoApprove ? true : undefined,
          fullSync: Boolean(opts.fullSync),
          dryRun: Boolean(opts.dryRun),
        });
        if (opts.json) {
          console.log(JSON.stringify(result, null, 2));
          return;
        }
        console.log(
          `Ingested [${result.connector}]: fetched=${result.fetched} created=${result.created} updated=${result.updated} inbox=${result.inboxCreated} skipped=${result.skipped} errors=${result.errors.length}`
        );
        for (const err of result.errors) {
          console.error(`  error (${err.ref}): ${err.message}`);
        }
      });
    });

  // memloom embeddings <status|use|test>
  const embeddingsCmd = program
    .command('embeddings')
    .description('Inspect, switch, or test local/remote semantic embedding presets');

  embeddingsCmd
    .command('status')
    .description('Show active embedding preset, index dimensions, and localhost Ollama availability')
    .option('--no-probe', 'Skip localhost Ollama /api/tags probe')
    .option('-d, --dir <path>', 'Vault directory path')
    .option('--json', 'Output JSON')
    .action(async (opts, cmd: Command) => {
      const dir = getEffectiveDir(cmd, opts.dir);
      await withEngine(dir, async (engine) => {
        const status = await engine.getEmbeddingStatus({
          probeOllama: opts.probe !== false,
        });
        if (opts.json) {
          console.log(JSON.stringify(status, null, 2));
          return;
        }
        console.log(`Embedding preset: ${status.preset} (${status.provider} / ${status.model}, ${status.dimensions}d)`);
        if (status.endpoint) console.log(`  Endpoint: ${status.endpoint}`);
        if (status.apiKeyEnv) console.log(`  API key env: ${status.apiKeyEnv}`);
        console.log(`  Reindex required: ${status.reindexRequired ? 'YES (run "memloom reindex")' : 'no'}`);
        if (status.fallbackActive) {
          console.log(`  Fallback active: ${status.fallbackReason ?? 'using hash-local fallback'}`);
        }
        if (status.ollama) {
          console.log(
            `  Local Ollama (${status.ollama.endpoint}): ${
              status.ollama.reachable
                ? `reachable (${status.ollama.models.length} model(s): ${status.ollama.models.join(', ') || 'none'})`
                : `offline (${status.ollama.error ?? 'not running'})`
            }`
          );
        }
      });
    });

  embeddingsCmd
    .command('use <preset>')
    .description(`Switch embedding preset (${EMBEDDING_PRESET_IDS.join(' | ')})`)
    .option('--model <model>', 'Override model name')
    .option('--endpoint <url>', 'Override endpoint URL')
    .option('--api-key-env <envVar>', 'Environment variable name holding API key (never pass raw keys)')
    .option('--reindex', 'Immediately reindex all vault memories using the new preset')
    .option('-d, --dir <path>', 'Vault directory path')
    .option('--json', 'Output JSON')
    .action(async (preset: string, opts, cmd: Command) => {
      if (!(EMBEDDING_PRESET_IDS as readonly string[]).includes(preset)) {
        throw new Error(
          `Unknown embedding preset "${preset}". Supported: ${EMBEDDING_PRESET_IDS.join(', ')}`
        );
      }
      const dir = getEffectiveDir(cmd, opts.dir);
      await withEngine(dir, async (engine) => {
        const res = await engine.switchEmbeddingPreset(
          {
            preset: preset as EmbeddingPresetId,
            model: opts.model,
            endpoint: opts.endpoint,
            apiKeyEnv: opts.apiKeyEnv,
          },
          { reindex: Boolean(opts.reindex) }
        );
        if (opts.json) {
          console.log(JSON.stringify(res, null, 2));
          return;
        }
        console.log(
          `Switched embedding preset to ${res.status.preset} (${res.status.model}, ${res.status.dimensions}d)`
        );
        if (res.reindexed) {
          console.log(
            `  Reindexed ${res.reindexed.indexed} memories in ${res.reindexed.durationMs}ms`
          );
        } else if (res.status.reindexRequired) {
          console.log('  Note: existing vectors use a different model/dimension. Run "memloom reindex".');
        }
      });
    });

  embeddingsCmd
    .command('test [query]')
    .description('Run a live embedding smoke test against the active provider')
    .option('-d, --dir <path>', 'Vault directory path')
    .option('--json', 'Output JSON')
    .action(async (query: string | undefined, opts, cmd: Command) => {
      const dir = getEffectiveDir(cmd, opts.dir);
      await withEngine(dir, async (engine) => {
        const result = await engine.testEmbedding(query);
        if (opts.json) {
          console.log(JSON.stringify(result, null, 2));
          return;
        }
        console.log(
          `Embedding test [${result.ok ? 'OK' : 'FAIL'}]: provider=${result.provider} model=${result.model} dims=${result.dimensions} latency=${result.latencyMs}ms fallback=${result.fallbackActive}`
        );
        if (result.error) {
          console.error(`  detail: ${result.error}`);
        }
      });
    });

  // memloom switches [--json]
  program
    .command('switches')
    .description('Show all unified feature switches, zero-token kill switch, and Dream circuit breaker status')
    .option('-d, --dir <path>', 'Vault directory path')
    .option('--json', 'Output JSON')
    .action(async (opts, cmd: Command) => {
      const dir = getEffectiveDir(cmd, opts.dir);
      await withEngine(dir, async (engine) => {
        const switches = engine.getFeatureSwitches();
        const dreamCircuit = await engine.getDreamCircuitStatus();
        if (opts.json) {
          console.log(
            JSON.stringify(
              {
                switches,
                zeroTokenMode: switches.zeroTokenMode,
                dreamCircuit,
              },
              null,
              2
            )
          );
          return;
        }
        console.log(`MemLoom Feature Switches (zeroTokenMode=${switches.zeroTokenMode ? 'ON' : 'off'})`);
        console.log(`  sessionStartInject : ${switches.sessionStartInject ? 'on' : 'off'}`);
        console.log(`  turnPrefetch       : ${switches.turnPrefetch ? 'on' : 'off'}`);
        console.log(`  autoCapture        : ${switches.autoCapture ? 'on' : 'off'}`);
        console.log(`  ruleDream          : ${switches.ruleDream ? 'on' : 'off'}`);
        console.log(
          `  agentDream         : ${switches.agentDream ? 'on' : 'off'} (effective: ${switches.effectiveAgentDream ? 'on' : 'off'})`
        );
        console.log(
          `  triageLlm          : ${switches.triageLlm ? 'on' : 'off'} (effective: ${switches.effectiveTriageLlm ? 'on' : 'off'})`
        );
        console.log(
          `  dreamCircuit       : broken=${dreamCircuit.agentCircuitBroken} failures=${dreamCircuit.consecutiveAgentFailures}/${dreamCircuit.maxConsecutiveFailures} runs7d=${dreamCircuit.runsInLast7Days}/${dreamCircuit.maxRunsPerWeek}`
        );
      });
    });

  // memloom toggle <feature> <on|off> [--json]
  program
    .command('toggle <feature> <state>')
    .description(`Toggle a MemLoom feature switch (${FEATURE_SWITCH_NAMES.join('|')}) on or off`)
    .option('-d, --dir <path>', 'Vault directory path')
    .option('--json', 'Output JSON')
    .action(async (feature: string, rawState: string, opts, cmd: Command) => {
      const normalizedState = rawState.trim().toLowerCase();
      let enabled: boolean;
      if (normalizedState === 'on' || normalizedState === 'true' || normalizedState === '1') {
        enabled = true;
      } else if (normalizedState === 'off' || normalizedState === 'false' || normalizedState === '0') {
        enabled = false;
      } else {
        throw new Error(
          `Invalid toggle state "${rawState}". Expected one of: on, off, true, false, 1, 0.`
        );
      }
      const dir = getEffectiveDir(cmd, opts.dir);
      await withEngine(dir, async (engine) => {
        const switches = await engine.setFeatureSwitch(
          feature as FeatureSwitchName,
          enabled
        );
        if (opts.json) {
          console.log(
            JSON.stringify(
              { ok: true, feature, enabled, switches, zeroTokenMode: switches.zeroTokenMode },
              null,
              2
            )
          );
          return;
        }
        console.log(`Set ${feature} = ${enabled ? 'on' : 'off'}`);
      });
    });

  // memloom sync [--full]
  program
    .command('sync')
    .description('Incrementally sync .memloom/index.sqlite from Markdown vault via mtime + sha256')
    .option('--full', 'Force full rebuild instead of incremental diff')
    .option('-d, --dir <path>', 'Vault directory path')
    .option('--json', 'Output JSON')
    .action(async (opts, cmd: Command) => {
      const dir = getEffectiveDir(cmd, opts.dir);
      await withEngine(dir, async (engine) => {
        const res = await engine.syncIndex({ forceFull: Boolean(opts.full) });
        if (opts.json) {
          console.log(JSON.stringify(res, null, 2));
        } else {
          console.log(
            `Synced ${res.scanned} file(s) in ${res.durationMs}ms (added=${res.added}, updated=${res.updated}, removed=${res.removed}, unchanged=${res.unchanged}, rebuilt=${res.rebuilt}, errors=${res.errors.length})`
          );
        }
      });
    });

  // memloom stats / health
  program
    .command('stats')
    .alias('health')
    .description('Show vault counts and cold/hot health watermark stats (expansion ratio, 30d zero-hit, needsReview)')
    .option('-d, --dir <path>', 'Vault directory path')
    .option('--json', 'Output JSON')
    .action(async (opts, cmd: Command) => {
      const dir = getEffectiveDir(cmd, opts.dir);
      await withEngine(dir, async (engine) => {
        const stats = await engine.stats();
        if (opts.json) {
          console.log(JSON.stringify(stats, null, 2));
          return;
        }
        const h = stats.health;
        console.log(`MemLoom Vault Stats (${stats.vaultDir})`);
        console.log(
          `  Memories: total=${stats.total} active=${stats.active} inbox=${stats.inbox} superseded=${stats.superseded} archived=${stats.archived} indexed=${stats.indexed}`
        );
        console.log(
          `  Governance: needsReview=${h.needsReviewCount} expired=${h.expiredCount} decayExempt=${h.decayExemptCount}`
        );
        console.log(
          `  Recall: hits=${h.totalHits} prefetches=${h.totalPrefetches} reads=${h.totalReads} expansionRatio=${h.prefetchExpansionRatio.toFixed(2)}`
        );
        console.log(
          `  Cold/Hot (30d): hot=${h.hotCount30d} cold=${h.coldCount30d} zeroHit30d=${h.zeroHit30dCount} (${(h.zeroHit30dRatio * 100).toFixed(1)}%)`
        );
        if (h.memoryMdLines !== undefined || h.indexDbSizeBytes !== undefined) {
          console.log(
            `  Watermarks: MEMORY.md=${h.memoryMdLines ?? 0} lines / ${h.memoryMdBytes ?? 0} bytes | index.sqlite=${h.indexDbSizeBytes ?? 0} bytes`
          );
        }
      });
    });

  // memloom reindex
  program
    .command('reindex')
    .description('Rebuild .memloom/index.sqlite completely from Markdown vault files')
    .option('-d, --dir <path>', 'Vault directory path')
    .option('--json', 'Output JSON')
    .action(async (opts, cmd: Command) => {
      const dir = getEffectiveDir(cmd, opts.dir);
      await withEngine(dir, async (engine) => {
        const res = await engine.reindex();
        if (opts.json) {
          console.log(JSON.stringify(res, null, 2));
        } else {
          console.log(
            `Reindexed ${res.indexed} memories in ${res.durationMs}ms (${res.errors.length} parse error(s))`
          );
        }
      });
    });

  // memloom doctor
  program
    .command('doctor')
    .description('Check vault health, SQLite index sync, Node runtime, embedding config, and installed plugin cliPath existence')
    .option('--plugin-dir <dir>', 'Explicit installed plugin directory to verify (.memloom-runtime.json / mcp_config.json)')
    .option('-d, --dir <path>', 'Vault directory path')
    .option('--json', 'Output JSON')
    .action(async (opts, cmd: Command) => {
      const dir = getEffectiveDir(cmd, opts.dir);
      const engine = new MemLoomEngine({ vaultPath: dir });
      try {
        const report = await engine.doctor();
        const pluginChecks = await checkInstalledPluginPaths({
          vaultDir: report.vaultDir,
          ...(opts.pluginDir ? { pluginDirs: [String(opts.pluginDir)] } : {}),
        });
        if (pluginChecks.length > 0) {
          report.checks.push(...pluginChecks);
          report.ok = report.checks.every((c) => c.ok);
        }
        if (opts.json) {
          console.log(JSON.stringify(report, null, 2));
        } else {
          console.log(`MemLoom Doctor — ${report.ok ? 'OK' : 'ISSUES FOUND'}`);
          console.log(`Vault: ${report.vaultDir}`);
          for (const c of report.checks) {
            console.log(`  [${c.ok ? 'PASS' : 'FAIL'}] ${c.name}: ${c.detail}`);
          }
        }
        if (!report.ok) {
          process.exitCode = 1;
        }
      } finally {
        engine.close();
      }
    });

  // memloom mcp
  program
    .command('mcp')
    .description(
      'Start the MCP stdio server (supervised by default for zero-drop atomic restart; use --direct for single-process mode)'
    )
    .option('-d, --dir <path>', 'Vault directory path')
    .option('--direct', 'Run the MCP stdio server directly without the supervisor wrapper')
    .action(async (opts, cmd: Command) => {
      const dir = getEffectiveDir(cmd, opts.dir);
      if (opts.direct) {
        await startMcpStdioServer({ vaultPath: dir });
        return;
      }
      await startMcpSupervisor({ vaultPath: dir });
    });

  // memloom serve [--port 4317]
  program
    .command('serve')
    .description('Start the local Web UI and HTTP REST API')
    .option('-p, --port <number>', 'Port to listen on (0 for ephemeral)')
    .option('--host <host>', 'Host to bind to', '127.0.0.1')
    .option('-d, --dir <path>', 'Vault directory path')
    .action(async (opts, cmd: Command) => {
      const dir = getEffectiveDir(cmd, opts.dir);
      const port = parseNumberOpt(opts.port, '--port', {
        integer: true,
        min: 0,
        max: 65535,
      });
      const started = await startMemLoomServer({
        vaultPath: dir,
        host: opts.host,
        port,
      });
      console.log(`MemLoom Web UI listening at ${started.url}`);
      console.log(`Vault: ${started.engine.vaultPath}`);

      const shutdown = () => {
        started.close().finally(() => process.exit(0));
      };
      process.once('SIGINT', shutdown);
      process.once('SIGTERM', shutdown);
    });

  return program;
}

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

if (isExecutedDirectly()) {
  const program = createCliProgram();
  program.parseAsync(process.argv).catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
