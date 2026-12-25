#!/usr/bin/env node
/**
 * MemLoom beforeSubmitPrompt hook for Cursor (cross-platform Node ESM).
 *
 * Prompt-Cache Prefix Stability:
 * - Never mutates static `.cursor/rules/memloom.mdc` or `MEMORY.md` early prefixes.
 * - Attaches MINJA-safe, session-deduplicated `<memloom_prefetch>` snippets strictly
 *   as append-only turn `additional_context` while always returning `continue: true`.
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

function deriveScopeFromPayload(data) {
  const candidates = [
    ...(Array.isArray(data.workspace_roots) ? data.workspace_roots : []),
    data.workspace_root,
    data.cwd,
  ];
  const homeResolved = path.resolve(os.homedir());
  for (const raw of candidates) {
    if (typeof raw !== 'string' || !raw.trim()) continue;
    const resolved = path.resolve(raw.trim());
    if (resolved === homeResolved || resolved === path.parse(resolved).root) {
      continue;
    }
    const slug = path
      .basename(resolved)
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, '-')
      .replace(/^-+|-+$/g, '');
    if (!slug || GENERIC_DIR_NAMES.has(slug)) continue;
    return `project:${slug}`;
  }
  return undefined;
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
    data = JSON.parse(fs.readFileSync(0, 'utf8') || '{}');
  } catch {
    emit({ continue: true });
    return;
  }

  const vaultConfig = readJsonFile(path.join(vaultDir, '.memloom', 'config.json'));
  if (vaultConfig?.hooks?.turnPrefetch === false) {
    emit({ continue: true });
    return;
  }

  const query =
    typeof data.prompt === 'string'
      ? data.prompt.trim()
      : typeof data.text === 'string'
        ? data.text.trim()
        : '';
  if (!query || query.length < 4) {
    emit({ continue: true });
    return;
  }

  const sessionId =
    typeof data.conversation_id === 'string' && data.conversation_id.trim()
      ? data.conversation_id.trim()
      : typeof data.generation_id === 'string' && data.generation_id.trim()
        ? data.generation_id.trim()
        : 'cursor-default';

  const scope = deriveScopeFromPayload(data);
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
        emit({ continue: true });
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
        continue: true,
        additional_context: parsed.formattedContext,
      });
      return;
    }
  } catch (err) {
    appendHookError(vaultDir, 'cursor-before-submit-prompt', err);
  }

  emit({ continue: true });
}

main().catch(() => {
  emit({ continue: true });
});
