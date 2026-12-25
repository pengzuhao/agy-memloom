#!/usr/bin/env node
/**
 * MemLoom PreInvocation hook (cross-platform single-process Node ESM).
 * - Counts every user question (`invocationNum === 0`, even short queries) into
 *   `<vault>/.memloom/dream-state.json` (`questionsSinceLastDream` + `sessionsSinceLastDream`).
 * - Consumes the canonical two-stage AutoDream gate evaluator from `dist/dream/state.js`.
 * - Tries the live local single-owner daemon (`<vault>/.memloom/daemon.json`) with a
 *   fast 150ms timeout BEFORE falling back to cold in-process `MemLoomEngine`.
 * - Auto-derives project scope (`project:<slug>`) from workspace/cwd payload fields.
 * - Cross-deduplicates against MEMORY.md IDs ONLY when `config.hooks.sessionStartInject === true`.
 * - Logs errors cleanly to <vault>/.memloom/hook-errors.log (capped at 32 KB) without breaking host.
 */

import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const MAX_ERROR_LOG_BYTES = 32 * 1024;
const DAEMON_PREFETCH_TIMEOUT_MS = (() => {
  const raw = Number(process.env.MEMLOOM_DAEMON_TIMEOUT_MS);
  return Number.isFinite(raw) && raw >= 20 ? Math.floor(raw) : 150;
})();
const GENERIC_DIR_NAMES = new Set([
  '',
  '.',
  '..',
  'desktop',
  'documents',
  'downloads',
  'devops',
  'workspace',
  'workspaces',
  'projects',
  'project',
  'code',
  'repos',
  'repo',
  'src',
  'tmp',
  'temp',
  'users',
  'home',
  'var',
  'opt',
  'etc',
  'root',
  'private',
]);

function resolvePluginDir() {
  const fromEnv = (process.env.MEMLOOM_PLUGIN_DIR || '').trim();
  if (fromEnv) return fromEnv;
  return path.dirname(path.dirname(fileURLToPath(import.meta.url)));
}

function resolveDistModule(pluginDir, cliPath, relFromDist) {
  const candidates = [];
  if (cliPath) {
    candidates.push(path.resolve(path.dirname(cliPath), '..', relFromDist));
  }
  candidates.push(path.resolve(pluginDir, '../../dist', relFromDist));
  return candidates.find((p) => fs.existsSync(p)) || null;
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
      const trimmed = firstNl >= 0 ? tail.subarray(firstNl + 1) : tail;
      fs.writeFileSync(logPath, trimmed);
    }
  } catch {}
}

/**
 * Atomically increment `questionsSinceLastDream` (and `sessionsSinceLastDream` in sync)
 * on every user question (~1-2ms, zero SQLite lock).
 */
function incrementQuestionCounter(vaultDir) {
  try {
    const metaDir = path.join(vaultDir, '.memloom');
    if (!fs.existsSync(metaDir)) return null;
    const statePath = path.join(metaDir, 'dream-state.json');
    const existing = readJsonFile(statePath);
    const prevQ =
      typeof existing.questionsSinceLastDream === 'number' &&
      Number.isFinite(existing.questionsSinceLastDream)
        ? existing.questionsSinceLastDream
        : typeof existing.sessionsSinceLastDream === 'number' &&
            Number.isFinite(existing.sessionsSinceLastDream)
          ? existing.sessionsSinceLastDream
          : 0;
    const nextQ = Math.max(0, Math.floor(prevQ)) + 1;
    const nextState = {
      totalRuns: 0,
      ...existing,
      questionsSinceLastDream: nextQ,
      sessionsSinceLastDream: nextQ,
    };
    const rand = crypto.randomBytes(4).toString('hex');
    const tmpPath = `${statePath}.${process.pid}.${Date.now()}.${rand}.tmp`;
    try {
      fs.writeFileSync(tmpPath, JSON.stringify(nextState, null, 2) + '\n', 'utf8');
      fs.renameSync(tmpPath, statePath);
    } catch (writeErr) {
      try {
        fs.unlinkSync(tmpPath);
      } catch {}
      throw writeErr;
    }
    return nextState;
  } catch {
    return null;
  }
}

/**
 * Zero-latency AutoDream gate check using the canonical evaluator in `dist/dream/state.js`:
 * spawns `dream-gate.mjs` detached ONLY when Stage 1 or Stage 2 is due.
 */
async function maybeTriggerAutoDream(
  pluginDir,
  cliPath,
  vaultDir,
  vaultConfig,
  dreamState
) {
  try {
    if (process.env.MEMLOOM_DISABLE_AUTO_DREAM_SPAWN === '1') return;
    const autoCfg = vaultConfig?.autoDream || {};
    if (autoCfg.enabled === false) return;
    if (!dreamState) return;

    const nowMs = Date.now();
    // Skip spawn if cross-process dream.lock is actively held (unexpired)
    const lockPath = path.join(vaultDir, '.memloom', 'dream.lock');
    if (fs.existsSync(lockPath)) {
      const lockObj = readJsonFile(lockPath);
      const expMs =
        typeof lockObj.expiresAt === 'string' ? Date.parse(lockObj.expiresAt) : Number.NaN;
      if (Number.isFinite(expMs) && nowMs < expMs) {
        return;
      }
    }
    if (typeof dreamState.inFlightSince === 'string' && dreamState.inFlightSince.trim()) {
      const inFlightMs = Date.parse(dreamState.inFlightSince);
      if (Number.isFinite(inFlightMs) && nowMs - inFlightMs < 30 * 60_000) {
        return;
      }
    }

    const dreamStateModPath = resolveDistModule(
      pluginDir,
      cliPath,
      'dream/state.js'
    );
    if (!dreamStateModPath) return;

    const { evaluateTwoStageDreamGate, countVaultDreamActivitySync } =
      await import(pathToFileURL(dreamStateModPath).href);

    const gate = evaluateTwoStageDreamGate({
      state: dreamState,
      autoDreamConfig: autoCfg,
      requireItemsOnInitialRun: true,
      shortCircuitStage2WhenStage1Due: true,
      observeVaultActivity: (sinceMs) =>
        countVaultDreamActivitySync(vaultDir, sinceMs),
      now: new Date(nowMs),
    });

    if (!gate.due) return;

    const gatePath = path.join(pluginDir, 'hooks', 'dream-gate.mjs');
    if (!fs.existsSync(gatePath)) return;

    const child = spawn(process.execPath, [gatePath, '--dir', vaultDir], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env: { ...process.env, MEMLOOM_PLUGIN_DIR: pluginDir },
    });
    child.unref();
  } catch {}
}

function deriveScopeFromPayload(data) {
  const candidates = [
    data.workspacePath,
    data.workspaceDir,
    data.projectRoot,
    data.cwd,
    Array.isArray(data.workspaceDirs) ? data.workspaceDirs[0] : undefined,
    Array.isArray(data.workspacePaths) ? data.workspacePaths[0] : undefined,
    data.workspace && typeof data.workspace === 'object'
      ? data.workspace.path || data.workspace.root
      : undefined,
  ];

  const homeResolved = path.resolve(os.homedir());
  for (const raw of candidates) {
    if (typeof raw !== 'string' || !raw.trim()) continue;
    const resolved = path.resolve(raw.trim());
    if (resolved === homeResolved || resolved === path.parse(resolved).root) {
      continue;
    }
    const base = path.basename(resolved).toLowerCase();
    const slug = base
      .replace(/[^a-z0-9._-]+/g, '-')
      .replace(/^-+|-+$/g, '');
    if (!slug || GENERIC_DIR_NAMES.has(slug)) {
      continue;
    }
    return `project:${slug}`;
  }
  return undefined;
}

function extractMemoryMdIds(vaultDir) {
  try {
    const memPath = path.join(vaultDir, 'MEMORY.md');
    if (!fs.existsSync(memPath)) return [];
    const text = fs.readFileSync(memPath, 'utf8');
    const ids = new Set();
    const re = /\((?:\.\.?\/)?(?:memories|sources|inbox)\/([^/)\s]+?)\.md(?:#[^)\s]*)?\)/g;
    let m;
    while ((m = re.exec(text)) !== null) {
      if (m[1]) {
        try {
          ids.add(decodeURIComponent(m[1]));
        } catch {
          ids.add(m[1]);
        }
      }
    }
    return Array.from(ids);
  } catch {
    return [];
  }
}

function emit(payload) {
  process.stdout.write(JSON.stringify(payload) + '\n');
}

async function main() {
  let data = {};
  try {
    const raw = fs.readFileSync(0, 'utf8');
    data = JSON.parse(raw || '{}');
  } catch {
    emit({});
    return;
  }

  // Only run at turn boundary (invocationNum === 0)
  if (typeof data.invocationNum === 'number' && data.invocationNum !== 0) {
    emit({});
    return;
  }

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

  const vaultConfig = readJsonFile(path.join(vaultDir, '.memloom', 'config.json'));

  // Unified feature switch: honor `hooks.turnPrefetch === false` immediately
  if (vaultConfig?.hooks?.turnPrefetch === false) {
    emit({});
    return;
  }

  // Count EVERY user question toward AutoDream (even short queries or empty recalls)
  const updatedDreamState = incrementQuestionCounter(vaultDir);
  await maybeTriggerAutoDream(
    pluginDir,
    cliPath,
    vaultDir,
    vaultConfig,
    updatedDreamState
  );

  const query =
    typeof data.lastUserInput === 'string' ? data.lastUserInput.trim() : '';
  if (!query || query.length < 4) {
    emit({});
    return;
  }

  const sessionId =
    typeof data.conversationId === 'string' && data.conversationId.trim()
      ? data.conversationId.trim()
      : 'default-session';

  const scope = deriveScopeFromPayload(data);
  const sessionStartInject = vaultConfig?.hooks?.sessionStartInject === true;
  const excludeIds = sessionStartInject ? extractMemoryMdIds(vaultDir) : [];

  const DEFAULT_TURN_PREFETCH_TOKENS = 350;
  const rawCap = vaultConfig?.governance?.prefetchMaxTokensCap;
  const prefetchCap =
    typeof rawCap === 'number' && Number.isFinite(rawCap) && rawCap >= 64
      ? Math.min(DEFAULT_TURN_PREFETCH_TOKENS, Math.floor(rawCap))
      : DEFAULT_TURN_PREFETCH_TOKENS;
  const rawBudget = vaultConfig?.governance?.prefetchDefaultMaxTokens;
  const prefetchMaxTokens =
    typeof rawBudget === 'number' && Number.isFinite(rawBudget) && rawBudget >= 64
      ? Math.min(prefetchCap, Math.floor(rawBudget))
      : prefetchCap;

  const prefetchPayload = {
    query,
    sessionId,
    scope,
    maxTokens: prefetchMaxTokens,
    ...(excludeIds.length > 0 ? { excludeIds } : {}),
  };

  try {
    let parsed = null;

    // 1. Fast path: try live single-owner daemon via <vault>/.memloom/daemon.json (~150ms cap)
    const daemonDiscoveryPath = path.join(vaultDir, '.memloom', 'daemon.json');
    if (fs.existsSync(daemonDiscoveryPath)) {
      const daemonClientPath = resolveDistModule(
        pluginDir,
        cliPath,
        'daemon/client.js'
      );
      if (daemonClientPath) {
        try {
          const { tryDaemonPrefetch } = await import(
            pathToFileURL(daemonClientPath).href
          );
          if (typeof tryDaemonPrefetch === 'function') {
            parsed = await tryDaemonPrefetch(
              vaultDir,
              prefetchPayload,
              DAEMON_PREFETCH_TIMEOUT_MS
            );
          }
        } catch {
          parsed = null;
        }
      }
    }

    // 2. Cold fallback: in-process MemLoomEngine (single sync, zero SQLite writes on 0-change)
    if (!parsed) {
      const servicePath = resolveDistModule(pluginDir, cliPath, 'service.js');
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
          parsed = await engine.prefetch(prefetchPayload);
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
        if (excludeIds.length > 0) baseArgs.push('--exclude-ids', excludeIds.join(','));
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
    }

    if (
      parsed &&
      parsed.formattedContext &&
      Array.isArray(parsed.injected) &&
      parsed.injected.length > 0
    ) {
      emit({
        injectSteps: [
          { systemMessage: { systemMessage: parsed.formattedContext } },
        ],
      });
      return;
    }
  } catch (err) {
    appendHookError(vaultDir, 'turn-prefetch', err);
  }

  emit({});
}

main().catch((err) => {
  try {
    const pluginDir = resolvePluginDir();
    const runtime = readJsonFile(path.join(pluginDir, '.memloom-runtime.json'));
    const runtimeVault =
      typeof runtime.vaultPath === 'string' ? runtime.vaultPath.trim() : '';
    const vaultDir =
      (process.env.MEMLOOM_VAULT || process.env.MEMLOOM_DIR || runtimeVault || '').trim() ||
      path.join(os.homedir(), '.memloom', 'vault');
    appendHookError(vaultDir, 'turn-prefetch', err);
  } catch {}
  emit({});
});
