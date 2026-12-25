#!/usr/bin/env node
/**
 * MemLoom UserPromptSubmit hook for Claude Code (cross-platform Node ESM).
 *
 * Prompt-Cache Prefix Stability:
 * - Never mutates static CLAUDE.md or MEMORY.md prefixes mid-session.
 * - Attaches MINJA-safe, session-deduplicated <memloom_prefetch> snippets
 *   strictly as append-only turn `additionalContext` via `hookSpecificOutput`.
 * - Honors unified config switch `hooks.turnPrefetch !== false` and strict
 *   scope isolation (`global + project:<slug>`).
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const MAX_ERROR_LOG_BYTES = 32 * 1024;
const GENERIC_DIR_NAMES = new Set([
  '', '.', '..', 'desktop', 'documents', 'downloads', 'devops',
  'workspace', 'workspaces', 'projects', 'project', 'code',
  'repos', 'repo', 'src', 'tmp', 'temp', 'users', 'home',
  'var', 'opt', 'etc', 'root', 'private',
]);

function resolvePluginDir() {
  const fromEnv = (process.env.MEMLOOM_PLUGIN_DIR || '').trim();
  if (fromEnv) return fromEnv;
  return path.dirname(path.dirname(fileURLToPath(import.meta.url)));
}

function readJsonFile(filePath) {
  try {
    if (fs.existsSync(filePath)) {
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8') || '{}');
      if (parsed && typeof parsed === 'object') return parsed;
    }
  } catch {}
  return {};
}

function appendHookError(vaultDir, hookName, err) {
  try {
    if (!vaultDir) return;
    const metaDir = path.join(vaultDir, '.memloom');
    fs.mkdirSync(metaDir, { recursive: true });
    const logPath = path.join(metaDir, 'hook-errors.log');
    const msg = err instanceof Error ? err.message : String(err);
    const line = `[${new Date().toISOString()}] [${hookName}] ${msg.replace(/\r?\n/g, ' ')}\n`;
    fs.appendFileSync(logPath, line, 'utf8');
    const stat = fs.statSync(logPath);
    if (stat.size > MAX_ERROR_LOG_BYTES) {
      const buf = fs.readFileSync(logPath);
      const tail = buf.subarray(buf.length - MAX_ERROR_LOG_BYTES);
      const firstNl = tail.indexOf(0x0a);
      fs.writeFileSync(logPath, firstNl >= 0 ? tail.subarray(firstNl + 1) : tail);
    }
  } catch {}
}

function deriveScopeFromCwd(cwd) {
  if (typeof cwd !== 'string' || !cwd.trim()) return undefined;
  const resolved = path.resolve(cwd.trim());
  const homeResolved = path.resolve(os.homedir());
  if (resolved === homeResolved || resolved === path.parse(resolved).root) {
    return undefined;
  }
  const slug = path
    .basename(resolved)
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (!slug || GENERIC_DIR_NAMES.has(slug)) return undefined;
  return `project:${slug}`;
}

function emit(payload) {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

async function main() {
  const pluginDir = resolvePluginDir();
  const runtime = readJsonFile(path.join(pluginDir, '.memloom-runtime.json'));
  let cliPath = (process.env.MEMLOOM_CLI || '').trim();
  if (!cliPath && typeof runtime.cliPath === 'string') {
    cliPath = runtime.cliPath.trim();
  }
  const runtimeVault =
    typeof runtime.vaultPath === 'string' ? runtime.vaultPath.trim() : '';
  const vaultDir =
    (process.env.MEMLOOM_VAULT || process.env.MEMLOOM_DIR || runtimeVault || '').trim() ||
    path.join(os.homedir(), '.memloom', 'vault');

  let data = {};
  try {
    const raw = fs.readFileSync(0, 'utf8');
    data = JSON.parse(raw || '{}');
  } catch {
    emit({});
    return;
  }

  const vaultConfig = readJsonFile(path.join(vaultDir, '.memloom', 'config.json'));
  if (vaultConfig?.hooks?.turnPrefetch === false) {
    emit({});
    return;
  }

  const query =
    typeof data.prompt === 'string'
      ? data.prompt.trim()
      : typeof data.user_prompt === 'string'
        ? data.user_prompt.trim()
        : '';
  if (!query || query.length < 4) {
    emit({});
    return;
  }

  const sessionId =
    typeof data.session_id === 'string' && data.session_id.trim()
      ? data.session_id.trim()
      : 'claude-code-default';
  const scope = deriveScopeFromCwd(data.cwd || data.project_dir);

  const rawCap = vaultConfig?.governance?.prefetchMaxTokensCap;
  const prefetchCap =
    typeof rawCap === 'number' && Number.isFinite(rawCap) && rawCap >= 64
      ? Math.min(1500, Math.floor(rawCap))
      : 1500;
  const rawBudget = vaultConfig?.governance?.prefetchDefaultMaxTokens;
  const prefetchMaxTokens =
    typeof rawBudget === 'number' && Number.isFinite(rawBudget) && rawBudget >= 64
      ? Math.min(prefetchCap, Math.floor(rawBudget))
      : Math.min(prefetchCap, 800);

  const serviceCandidates = [];
  if (cliPath) {
    serviceCandidates.push(path.resolve(path.dirname(cliPath), '../service.js'));
  }
  serviceCandidates.push(path.resolve(pluginDir, '../../dist/service.js'));
  const servicePath = serviceCandidates.find((p) => fs.existsSync(p));

  try {
    let parsed = null;
    if (servicePath) {
      const configPath = path.join(vaultDir, '.memloom', 'config.json');
      if (!fs.existsSync(configPath)) {
        emit({});
        return;
      }
      const { MemLoomEngine } = await import(pathToFileURL(servicePath).href);
      const engine = new MemLoomEngine({ vaultPath: vaultDir });
      try {
        await engine.open({ autoInit: false });
        parsed = await engine.prefetch({
          query,
          sessionId,
          scope,
          maxTokens: prefetchMaxTokens,
        });
      } finally {
        engine.close();
      }
    } else {
      const baseArgs = [
        'prefetch',
        '--session',
        sessionId,
        '--query',
        query,
        '--max-tokens',
        String(prefetchMaxTokens),
        '--json',
      ];
      if (scope) baseArgs.push('--scope', scope);
      if (vaultDir) baseArgs.push('--dir', vaultDir);

      const useJsCli = Boolean(cliPath && fs.existsSync(cliPath));
      const cmd = useJsCli ? process.execPath : 'memloom';
      const args = useJsCli ? [cliPath, ...baseArgs] : baseArgs;
      const out = execFileSync(cmd, args, {
        encoding: 'utf8',
        timeout: 4000,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      parsed = JSON.parse(out || '{}');
    }

    if (
      parsed &&
      parsed.formattedContext &&
      Array.isArray(parsed.injected) &&
      parsed.injected.length > 0
    ) {
      emit({
        hookSpecificOutput: {
          hookEventName: 'UserPromptSubmit',
          additionalContext: parsed.formattedContext,
        },
      });
      return;
    }
  } catch (err) {
    appendHookError(vaultDir, 'claude-user-prompt-submit', err);
  }

  emit({});
}

main().catch(() => {
  emit({});
});
