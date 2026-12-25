#!/usr/bin/env node
/**
 * MemLoom Stop hook (cross-platform Node ESM).
 * Spawns incremental transcript capture + threshold-gated Dream recording in a
 * detached background process so Stop returns `{"decision":"allow"}` in < 50ms.
 * Set `MEMLOOM_CAPTURE_SYNC=1` for synchronous execution in tests.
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

function readRuntimeConfig(pluginDir) {
  return readJsonFile(path.join(pluginDir, '.memloom-runtime.json'));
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

let data = {};
try {
  data = JSON.parse(fs.readFileSync(0, 'utf8') || '{}');
} catch {}

const pluginDir = resolvePluginDir();
const runtime = readRuntimeConfig(pluginDir);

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

// Unified feature switch: autoCapture defaults to false (opt-in)
const vaultConfig = readJsonFile(path.join(vaultDir, '.memloom', 'config.json'));
if (vaultConfig?.hooks?.autoCapture !== true) {
  process.stdout.write('{"decision":"allow"}\n');
  process.exit(0);
}

let transcriptDir = '';
if (typeof data.transcriptPath === 'string' && data.transcriptPath.trim()) {
  const candidateDir = path.dirname(data.transcriptPath.trim());
  if (fs.existsSync(candidateDir)) {
    transcriptDir = candidateDir;
  }
}

const useJsCli = Boolean(cliPath && fs.existsSync(cliPath));
const cmd = useJsCli ? process.execPath : 'memloom';
const tasks = [];
if (transcriptDir) {
  const args = ['ingest', 'antigravity', '--path', transcriptDir];
  if (vaultDir) args.push('--dir', vaultDir);
  tasks.push(useJsCli ? [cliPath, ...args] : args);
}
{
  const args = ['dream', '--record-session'];
  if (vaultDir) args.push('--dir', vaultDir);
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
        appendHookError(vaultDir, 'session-capture', err);
      }
    }
  } else {
    const workerCode = `
      const { execFileSync } = require("child_process");
      const fs = require("fs");
      const path = require("path");
      const cmd = process.argv[1];
      const tasks = JSON.parse(process.argv[2] || "[]");
      const vaultDir = process.argv[3] || "";
      const logErr = (err) => {
        try {
          if (!vaultDir) return;
          const metaDir = path.join(vaultDir, ".memloom");
          fs.mkdirSync(metaDir, { recursive: true });
          const logPath = path.join(metaDir, "hook-errors.log");
          const msg = err && err.message ? err.message : String(err);
          fs.appendFileSync(logPath, "[" + new Date().toISOString() + "] [session-capture-worker] " + msg.replace(/\\r?\\n/g, " ") + "\\n", "utf8");
          const stat = fs.statSync(logPath);
          if (stat.size > 32768) {
            const buf = fs.readFileSync(logPath);
            const tail = buf.subarray(buf.length - 32768);
            const nl = tail.indexOf(10);
            fs.writeFileSync(logPath, nl >= 0 ? tail.subarray(nl + 1) : tail);
          }
        } catch {}
      };
      for (const args of tasks) {
        try { execFileSync(cmd, args, { timeout: 12000, stdio: "ignore", windowsHide: true }); } catch (e) { logErr(e); }
      }
    `;
    const child = spawn(
      process.execPath,
      ['-e', workerCode, cmd, JSON.stringify(tasks), vaultDir],
      {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
        env: process.env,
      }
    );
    child.unref();
  }
} catch (err) {
  appendHookError(vaultDir, 'session-capture', err);
}

// Never block stop; return immediately.
process.stdout.write('{"decision":"allow"}\n');
