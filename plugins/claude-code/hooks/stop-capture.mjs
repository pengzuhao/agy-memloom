#!/usr/bin/env node
/**
 * MemLoom debounced Stop capture hook for Claude Code (cross-platform Node ESM).
 *
 * - Guards against re-entrant `stop_hook_active === true`.
 * - Opt-in via unified `config.hooks.autoCapture === true` (or `MEMLOOM_FORCE_CAPTURE=1`).
 * - Applies per-session debounce (default 60s, override via `MEMLOOM_STOP_DEBOUNCE_MS`)
 *   so consecutive assistant turns don't spawn redundant background capture workers.
 * - Spawns detached incremental `agent-jsonl` ingest + `dream --record-session`
 *   and returns `{}` immediately (<50ms). Set `MEMLOOM_CAPTURE_SYNC=1` in tests.
 */

import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const MAX_ERROR_LOG_BYTES = 32 * 1024;
const DEFAULT_DEBOUNCE_MS = 60_000;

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

function shouldDebounce(vaultDir, sessionKey, debounceMs) {
  if (debounceMs <= 0) return false;
  try {
    const metaDir = path.join(vaultDir, '.memloom');
    fs.mkdirSync(metaDir, { recursive: true });
    const statePath = path.join(metaDir, 'ide-stop-debounce.json');
    const state = readJsonFile(statePath);
    const now = Date.now();
    const last = typeof state[sessionKey] === 'number' ? state[sessionKey] : 0;
    if (last > 0 && now - last < debounceMs) {
      return true;
    }
    const next = {};
    for (const [k, ts] of Object.entries(state)) {
      if (typeof ts === 'number' && now - ts < 86_400_000) {
        next[k] = ts;
      }
    }
    next[sessionKey] = now;
    fs.writeFileSync(statePath, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
    return false;
  } catch {
    return false;
  }
}

function main() {
  const pluginDir = resolvePluginDir();
  const runtime = readJsonFile(path.join(pluginDir, '.memloom-runtime.json'));

  let cliPath = (process.env.MEMLOOM_CLI || '').trim();
  if (!cliPath && typeof runtime.cliPath === 'string') {
    cliPath = runtime.cliPath.trim();
  }
  if (!cliPath) {
    const repoCli = path.resolve(pluginDir, '../../dist/cli/index.js');
    if (fs.existsSync(repoCli)) cliPath = repoCli;
  }

  const runtimeVault =
    typeof runtime.vaultPath === 'string' ? runtime.vaultPath.trim() : '';
  const vaultDir =
    (process.env.MEMLOOM_VAULT || process.env.MEMLOOM_DIR || runtimeVault || '').trim() ||
    path.join(os.homedir(), '.memloom', 'vault');

  let data = {};
  try {
    data = JSON.parse(fs.readFileSync(0, 'utf8') || '{}');
  } catch {}

  if (data.stop_hook_active === true) {
    process.stdout.write('{}\n');
    return;
  }

  const vaultConfig = readJsonFile(path.join(vaultDir, '.memloom', 'config.json'));
  const forceCapture = process.env.MEMLOOM_FORCE_CAPTURE === '1';
  if (vaultConfig?.hooks?.autoCapture !== true && !forceCapture) {
    process.stdout.write('{}\n');
    return;
  }

  const sessionKey = `claude:${String(data.session_id || 'default').trim()}`;
  const rawDebounce = Number(process.env.MEMLOOM_STOP_DEBOUNCE_MS);
  const debounceMs =
    Number.isFinite(rawDebounce) && rawDebounce >= 0
      ? rawDebounce
      : DEFAULT_DEBOUNCE_MS;
  if (shouldDebounce(vaultDir, sessionKey, debounceMs)) {
    process.stdout.write('{}\n');
    return;
  }

  const transcriptPath =
    typeof data.transcript_path === 'string' && fs.existsSync(data.transcript_path.trim())
      ? data.transcript_path.trim()
      : '';

  const useJsCli = Boolean(cliPath && fs.existsSync(cliPath));
  const cmd = useJsCli ? process.execPath : 'memloom';
  const tasks = [];
  if (transcriptPath) {
    const args = ['ingest', 'agent-jsonl', '--path', transcriptPath, '--dir', vaultDir];
    tasks.push(useJsCli ? [cliPath, ...args] : args);
  }
  {
    const args = ['dream', '--record-session', '--dir', vaultDir];
    tasks.push(useJsCli ? [cliPath, ...args] : args);
  }

  try {
    if (process.env.MEMLOOM_CAPTURE_SYNC === '1') {
      for (const args of tasks) {
        try {
          execFileSync(cmd, args, {
            timeout: 12000,
            stdio: 'ignore',
            windowsHide: true,
          });
        } catch (err) {
          appendHookError(vaultDir, 'claude-stop-capture', err);
        }
      }
    } else {
      const worker = `
        const { execFileSync } = require("child_process");
        const cmd = process.argv[1];
        const tasks = JSON.parse(process.argv[2] || "[]");
        for (const args of tasks) {
          try { execFileSync(cmd, args, { timeout: 12000, stdio: "ignore", windowsHide: true }); } catch {}
        }
      `;
      const child = spawn(process.execPath, ['-e', worker, cmd, JSON.stringify(tasks)], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
        env: process.env,
      });
      child.unref();
    }
  } catch (err) {
    appendHookError(vaultDir, 'claude-stop-capture', err);
  }

  process.stdout.write('{}\n');
}

main();
