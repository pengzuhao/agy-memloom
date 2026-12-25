#!/usr/bin/env node
/**
 * MemLoom PreCompact silent memory flush hook for Claude Code (cross-platform Node ESM).
 *
 * Triggered right before Claude Code compacts conversation history:
 * - Flushes Observational Memory (`memloom observe <transcript> --session <id> --flush`)
 *   so durable observations survive compaction without mutating early prompt prefixes.
 * - Optionally runs incremental `agent-jsonl` ingestion when `hooks.autoCapture === true`
 *   (or `MEMLOOM_PRECOMPACT_INGEST=1`).
 * - Always fails open (`{}`) so context compaction is never blocked.
 */

import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const MAX_ERROR_LOG_BYTES = 32 * 1024;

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

function sanitizeSessionId(raw) {
  const cleaned = String(raw || 'claude-session')
    .trim()
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/^[^a-zA-Z0-9]+/, '');
  return cleaned || 'claude-session';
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

  const transcriptPath =
    typeof data.transcript_path === 'string' ? data.transcript_path.trim() : '';
  if (!transcriptPath || !fs.existsSync(transcriptPath)) {
    process.stdout.write('{}\n');
    return;
  }

  const configPath = path.join(vaultDir, '.memloom', 'config.json');
  if (!fs.existsSync(configPath)) {
    process.stdout.write('{}\n');
    return;
  }

  const vaultConfig = readJsonFile(configPath);
  const sessionId = sanitizeSessionId(data.session_id || path.basename(transcriptPath, '.jsonl'));
  const useJsCli = Boolean(cliPath && fs.existsSync(cliPath));
  const cmd = useJsCli ? process.execPath : 'memloom';

  const tasks = [];
  {
    const args = ['observe', transcriptPath, '--session', sessionId, '--flush', '--dir', vaultDir];
    tasks.push(useJsCli ? [cliPath, ...args] : args);
  }
  if (vaultConfig?.hooks?.autoCapture === true || process.env.MEMLOOM_PRECOMPACT_INGEST === '1') {
    const args = ['ingest', 'agent-jsonl', '--path', transcriptPath, '--dir', vaultDir];
    tasks.push(useJsCli ? [cliPath, ...args] : args);
  }

  try {
    if (process.env.MEMLOOM_FLUSH_SYNC === '1') {
      for (const args of tasks) {
        try {
          execFileSync(cmd, args, {
            timeout: 8000,
            stdio: 'ignore',
            windowsHide: true,
          });
        } catch (err) {
          appendHookError(vaultDir, 'claude-pre-compact', err);
        }
      }
    } else {
      const worker = `
        const { execFileSync } = require("child_process");
        const cmd = process.argv[1];
        const tasks = JSON.parse(process.argv[2] || "[]");
        for (const args of tasks) {
          try { execFileSync(cmd, args, { timeout: 8000, stdio: "ignore", windowsHide: true }); } catch {}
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
    appendHookError(vaultDir, 'claude-pre-compact', err);
  }

  process.stdout.write('{}\n');
}

main();
