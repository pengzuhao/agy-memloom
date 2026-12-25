#!/usr/bin/env node
/**
 * MemLoom Two-Stage 0-Token / Agent AutoDream Gate (cross-platform Node ESM).
 *
 * Delegates all Stage 1 (0-Token deterministic) & Stage 2 (opt-in Agent/LLM)
 * threshold, cooldown, backoff, weekly-cap, and circuit-breaker evaluation to
 * the single canonical evaluator in `dist/dream/state.js`.
 *
 * Usage:
 *   node dream-gate.mjs [--dir <vault>] [--dry-run] [--force] [--json]
 */

import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const AGENT_LOCK_TTL_MS = 10 * 60 * 1000; // 10 min lease (renewed by MCP writes)
const CORRUPT_LOCK_GRACE_MS = 5 * 1000;
const MAX_ERROR_LOG_BYTES = 32 * 1024;

function parseArgs(argv) {
  const opts = {
    dir: undefined,
    dryRun: false,
    force: false,
    json: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--dry-run') opts.dryRun = true;
    else if (arg === '--force') opts.force = true;
    else if (arg === '--json') opts.json = true;
    else if ((arg === '--dir' || arg === '-d') && argv[i + 1]) {
      opts.dir = path.resolve(argv[++i]);
    }
  }
  return opts;
}

function resolvePluginDir() {
  const fromEnv = (process.env.MEMLOOM_PLUGIN_DIR || '').trim();
  if (fromEnv) return fromEnv;
  return path.dirname(path.dirname(fileURLToPath(import.meta.url)));
}

function resolveDistModule(pluginDir, runtime, relFromDist) {
  const cliPath =
    (process.env.MEMLOOM_CLI || '').trim() ||
    (typeof runtime.cliPath === 'string' ? runtime.cliPath.trim() : '');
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

function writeJsonAtomic(filePath, data) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const rand = crypto.randomBytes(4).toString('hex');
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${rand}.tmp`;
  try {
    fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2) + '\n', 'utf8');
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {}
    throw err;
  }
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

function resolveAgentApiBinary() {
  const fromEnv = (process.env.MEMLOOM_AGENTAPI || '').trim();
  if (fromEnv) return fromEnv;
  const binName = process.platform === 'win32' ? 'agentapi.exe' : 'agentapi';
  const defaultPath = path.join(os.homedir(), '.gemini', 'antigravity', 'bin', binName);
  if (fs.existsSync(defaultPath)) {
    return defaultPath;
  }
  return binName;
}

function isPidAlive(pid) {
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err && err.code === 'EPERM';
  }
}

function parseLockRecord(raw) {
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    if (
      typeof parsed.lockId !== 'string' ||
      !parsed.lockId.trim() ||
      (parsed.mode !== 'helium' && parsed.mode !== 'agent' && parsed.mode !== 'rule') ||
      typeof parsed.acquiredAt !== 'string' ||
      typeof parsed.expiresAt !== 'string'
    ) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

function isLockStale(lock, nowMs) {
  const expiresMs = Date.parse(lock.expiresAt);
  if (!Number.isFinite(expiresMs) || nowMs >= expiresMs) return true;
  if (lock.mode === 'rule' && typeof lock.pid === 'number' && !isPidAlive(lock.pid)) {
    return true;
  }
  return false;
}

function readRawDreamLock(lockPath) {
  try {
    const raw = fs.readFileSync(lockPath, 'utf8');
    return parseLockRecord(raw);
  } catch {
    return null;
  }
}

function readActiveDreamLock(lockPath, nowMs) {
  const parsed = readRawDreamLock(lockPath);
  if (!parsed || isLockStale(parsed, nowMs)) return null;
  return parsed;
}

function removeLockIfMatchesSync(lockPath, expectedLockId) {
  if (expectedLockId) {
    try {
      const current = parseLockRecord(fs.readFileSync(lockPath, 'utf8'));
      if (current && current.lockId !== expectedLockId) return false;
    } catch (err) {
      if (err && err.code === 'ENOENT') return false;
    }
  }
  const tombstone = `${lockPath}.stale.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}`;
  try {
    fs.renameSync(lockPath, tombstone);
  } catch (err) {
    if (err && err.code === 'ENOENT') return false;
    throw err;
  }
  try {
    fs.unlinkSync(tombstone);
  } catch {}
  return true;
}

function recordAgentFailureSync(
  statePath,
  fallbackState,
  reason,
  nowMs,
  maxConsecutiveFailures,
  attemptedAtIso,
  computeAgentBackoffMs
) {
  const latestOnDisk = readJsonFile(statePath);
  const baseState =
    latestOnDisk && Object.keys(latestOnDisk).length > 0 ? latestOnDisk : fallbackState;
  const prevFailures =
    typeof baseState.consecutiveAgentFailures === 'number' &&
    Number.isFinite(baseState.consecutiveAgentFailures) &&
    baseState.consecutiveAgentFailures >= 0
      ? Math.floor(baseState.consecutiveAgentFailures)
      : 0;
  const nextFailures = prevFailures + 1;
  const backoffMs = computeAgentBackoffMs(nextFailures);
  const backoffUntil = new Date(nowMs + backoffMs).toISOString();
  const tripped = nextFailures >= maxConsecutiveFailures;

  const nextState = {
    totalRuns: 0,
    sessionsSinceLastDream: 0,
    ...baseState,
    lastAgentAttemptAt: attemptedAtIso || new Date(nowMs).toISOString(),
    consecutiveAgentFailures: nextFailures,
    agentBackoffUntil: backoffUntil,
    agentCircuitBroken: tripped,
    ...(tripped
      ? {
          agentCircuitBrokenReason:
            reason ||
            `Circuit breaker tripped after ${nextFailures} consecutive failed/abandoned Agent Dream attempts`,
        }
      : {}),
  };
  writeJsonAtomic(statePath, nextState);
  return nextState;
}

/**
 * Atomically acquire `<vault>/.memloom/dream.lock` using POSIX O_CREAT | O_EXCL (`wx`).
 * Eliminates TOCTOU race conditions between overlapping hooks and manual Dream runs.
 */
function acquireDreamLockSync(lockPath, nowMs, mode = 'agent') {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  const nowIso = new Date(nowMs).toISOString();
  const lockId = `dream-lock-${mode}-${crypto.randomBytes(6).toString('hex')}`;
  const candidate = {
    lockId,
    mode,
    trigger: 'auto',
    owner: 'dream-gate',
    acquiredAt: nowIso,
    heartbeatAt: nowIso,
    expiresAt: new Date(nowMs + AGENT_LOCK_TTL_MS).toISOString(),
  };

  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      const fd = fs.openSync(lockPath, 'wx', 0o644);
      try {
        fs.writeFileSync(fd, JSON.stringify(candidate, null, 2) + '\n', 'utf8');
        fs.fsyncSync(fd);
      } catch (writeErr) {
        try { fs.closeSync(fd); } catch {}
        try { fs.unlinkSync(lockPath); } catch {}
        throw writeErr;
      }
      fs.closeSync(fd);
      return { acquired: true, lock: candidate };
    } catch (err) {
      if (!err || err.code !== 'EEXIST') throw err;
      let raw = '';
      let mtimeMs = nowMs;
      try {
        raw = fs.readFileSync(lockPath, 'utf8');
        mtimeMs = fs.statSync(lockPath).mtimeMs;
      } catch (readErr) {
        if (readErr && readErr.code === 'ENOENT') continue;
        throw readErr;
      }
      const existing = parseLockRecord(raw);
      if (!existing) {
        if (nowMs - mtimeMs >= CORRUPT_LOCK_GRACE_MS) {
          removeLockIfMatchesSync(lockPath);
        }
        continue;
      }
      if (isLockStale(existing, nowMs)) {
        removeLockIfMatchesSync(lockPath, existing.lockId);
        continue;
      }
      return { acquired: false, holder: existing };
    }
  }
  return { acquired: false, holder: readActiveDreamLock(lockPath, nowMs) };
}

function extractCappedSemanticIds(semanticQueue, maxItemsPerRun) {
  if (!Array.isArray(semanticQueue) || semanticQueue.length === 0) return [];
  const seen = new Set();
  const ids = [];
  for (const cand of semanticQueue) {
    if (!cand || !Array.isArray(cand.memoryIds)) continue;
    for (const id of cand.memoryIds) {
      if (typeof id !== 'string') continue;
      const trimmed = id.trim();
      if (trimmed && !seen.has(trimmed)) {
        seen.add(trimmed);
        ids.push(trimmed);
        if (ids.length >= maxItemsPerRun) return ids;
      }
    }
  }
  return ids;
}

function buildAutoDreamPrompt(model, lockId, agentCfg, allowedMemoryIds, semanticQueue) {
  const cappedQueue = Array.isArray(semanticQueue)
    ? semanticQueue.slice(0, agentCfg.maxItemsPerRun)
    : [];
  const hasExplicitIds = Array.isArray(allowedMemoryIds) && allowedMemoryIds.length > 0;
  const idsJson = JSON.stringify(allowedMemoryIds);
  const queueSummary = cappedQueue
    .map(
      (c, i) =>
        `   ${i + 1}. [${c.kind}] scope=${c.scope} ids=${JSON.stringify(c.memoryIds)} — ${c.reason}`
    )
    .join('\n');
  const scopeClause = hasExplicitIds
    ? `1. 严格范围与预算上限：Stage 1（0-Token 规则整理）已完成确定性预处理，本次仅允许处理以下 ${allowedMemoryIds.length} 条队列记忆（上限 <= ${agentCfg.maxItemsPerRun} 条，预估 Token 上限 <= ${agentCfg.maxEstimatedTokensPerRun}，严禁全库盲扫）：\n   allowedMemoryIds = ${idsJson}`
    : `1. 严格范围与预算上限：本次强制整理最多仅处理 <= ${agentCfg.maxItemsPerRun} 条高优先记忆（通过 memory_index 浏览 needsReview / 近期变更项，预估 Token 上限 <= ${agentCfg.maxEstimatedTokensPerRun}，严禁全库盲扫）。`;
  const allowedIdsArg = hasExplicitIds ? `allowedMemoryIds: ${idsJson}, ` : '';

  return [
    '请对本地 MemLoom 知识库执行 Stage 2 增量语义整理（AutoDream Agent，请严格遵循 memloom-dreamer 反膨胀与防烧 Token 治理规范）：',
    `0. 本次整理已由 AutoDream 网关原子持有并发锁 lockId="${lockId}"，请在最终调用 memory_dream 时透传该 lockId 与 stage="agent" 以便收尾自动释放锁并重置失败熔断计数。`,
    scopeClause,
    ...(queueSummary ? ['   Stage 1 semanticQueue 候选清单：', queueSummary] : []),
    '2. 按 scope/主题仅对上述候选记忆调用 memory_get 并执行精准治理：',
    '   - 优先消解 needsReview 标记的纠错项；',
    '   - **Scope 语义归类与抽象（scope_review）**：由你主动语义判断每条记忆应属于 `global` 还是 `project:<slug>`（严禁一刀切全转 `global`）：尽量将可跨项目复用的排查经验、通用方法论与个人习惯抽象提升到 `global`（`memory_update({ id, scope: "global", ... })`，去除临时项目噪音但原样保留 `anchors`）；凡是与单个仓库强耦合的事实/决策/约束（具体代码路径、架构、端口、域名、Schema、部署限制）必须留在或改绑至对应 `project:<slug>`；若同一条混杂了通用规律与项目特例，可拆分保存；',
    '   - 语义重复记忆 -> 使用 memory_merge 合并归档重复项，且必须原样无损保留所有非 superseded 的 anchors（精确报错串、命令、配置键、版本前提）；',
    '   - 隐式语义冲突 -> 明确替代关系时调用 memory_supersede（确保无悬空 supersedes ID），歧义项仅在报告中提示；',
    '   - 严禁自动过期 pinned 或 rule/preference/postmortem 免疫类型；脏乱标题/摘要通过 memory_update 清洗。',
    '3. 统计本次整理的精确操作次数（addedCount、mergedCount、supersededCount、archivedCount、titlesCleanedCount、toolCalls）、估算 Token 消耗（estimatedInputTokens、estimatedOutputTokens、estimatedTotalTokens），并将每一条 added/merged/superseded/archived/cleaned 变更整理进结构化数组 changes（每项包含 kind、scope、targetId/sourceId/oldId/newId、beforeTitle、afterTitle、reason，便于审计与一键撤销）。',
    `4. 调用 memory_dream({ force: true, stage: "agent", ${allowedIdsArg}compileWiki: true, maxBatchSize: ${agentCfg.maxItemsPerRun}, lockId: "${lockId}", externalReport: { mode: "helium", model: "${model}", trigger: "auto", addedCount, mergedCount, supersededCount, archivedCount, titlesCleanedCount, estimatedInputTokens, estimatedOutputTokens, estimatedTotalTokens, toolCalls, summary, changes } }) 重建 <=200 行 / <=4.5KB 的 MEMORY.md 与保留 anchors 的 wiki/*.md，执行 schema 与预算校验（失败则自动回滚快照），将本次记录与审计明细写入 dream-history.json 及 dream-runs/<runId>.json，并释放并发锁。`,
    '5. 最后输出简洁中文汇总报告，必须包含【整理结果】与【估算 Token 消耗（输入 / 输出 / 合计 + 工具调用次数）】两节，禁止使用 Mermaid 代码块。',
  ].join('\n');
}

async function runStage1RuleDream(pluginDir, runtime, vaultDir, ruleCfg, inboxMaxAgeDays) {
  const cliPath =
    (process.env.MEMLOOM_CLI || '').trim() ||
    (typeof runtime.cliPath === 'string' ? runtime.cliPath.trim() : '');
  const servicePath = resolveDistModule(pluginDir, runtime, 'service.js');
  const configPath = path.join(vaultDir, '.memloom', 'config.json');

  if (servicePath && fs.existsSync(configPath)) {
    const { MemLoomEngine } = await import(pathToFileURL(servicePath).href);
    if (typeof MemLoomEngine === 'function') {
      const engine = new MemLoomEngine({ vaultPath: vaultDir });
      try {
        await engine.open({ autoInit: false });
        return await engine.dream({
          force: true,
          ruleOnly: true,
          stage: 'rule',
          autoApplyMerges: true,
          compileWiki: true,
          maxBatchSize: ruleCfg.maxBatchSize,
          inboxMaxAgeDays,
        });
      } finally {
        engine.close();
      }
    }
  }

  const dreamModulePath = resolveDistModule(pluginDir, runtime, 'dream/index.js');
  if (dreamModulePath) {
    const mod = await import(pathToFileURL(dreamModulePath).href);
    if (typeof mod.runDream === 'function') {
      return await mod.runDream(vaultDir, {
        force: true,
        ruleOnly: true,
        stage: 'rule',
        autoApplyMerges: true,
        compileWiki: true,
        maxBatchSize: ruleCfg.maxBatchSize,
        inboxMaxAgeDays,
      });
    }
  }

  const useJsCli = Boolean(cliPath && fs.existsSync(cliPath));
  const cmd = useJsCli ? process.execPath : 'memloom';
  const baseArgs = [
    'dream',
    '--force',
    '--rule-only',
    '--auto-merge',
    '--dir',
    vaultDir,
    '--json',
  ];
  const args = useJsCli ? [cliPath, ...baseArgs] : baseArgs;
  const out = execFileSync(cmd, args, {
    encoding: 'utf8',
    timeout: 20_000,
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  return JSON.parse(out || '{}');
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const pluginDir = resolvePluginDir();
  const runtime = readJsonFile(path.join(pluginDir, '.memloom-runtime.json'));
  const runtimeVault =
    typeof runtime.vaultPath === 'string' ? runtime.vaultPath.trim() : '';

  const vaultDir =
    opts.dir ||
    (process.env.MEMLOOM_VAULT || process.env.MEMLOOM_DIR || runtimeVault || '').trim() ||
    path.join(os.homedir(), '.memloom', 'vault');

  const configPath = path.join(vaultDir, '.memloom', 'config.json');
  const statePath = path.join(vaultDir, '.memloom', 'dream-state.json');
  const lockPath = path.join(vaultDir, '.memloom', 'dream.lock');

  const dreamStateModPath = resolveDistModule(pluginDir, runtime, 'dream/state.js');
  if (!dreamStateModPath) {
    throw new Error('Compiled dist/dream/state.js not found; run "npm run build".');
  }
  const {
    computeAgentBackoffMs,
    countVaultDreamActivitySync,
    evaluateStage1RuleGate,
    evaluateStage2AgentGate,
    normalizeAutoDreamGateConfig,
  } = await import(pathToFileURL(dreamStateModPath).href);

  const vaultConfig = readJsonFile(configPath);
  const gateCfg = normalizeAutoDreamGateConfig(vaultConfig.autoDream);
  const ruleCfg = gateCfg.rule;
  const agentCfg = gateCfg.agent;

  let state = readJsonFile(statePath);
  const nowMs = Date.now();
  const nowDate = new Date(nowMs);
  const nowIso = nowDate.toISOString();

  // Step A: Detect expired/abandoned Stage 2 Agent lock & record failure/backoff/circuit breaker
  let abandonedAgentLockDetected = false;
  if (!opts.dryRun) {
    const rawLock = readRawDreamLock(lockPath);
    if (
      rawLock &&
      (rawLock.mode === 'agent' || rawLock.mode === 'helium') &&
      isLockStale(rawLock, nowMs)
    ) {
      const removed = removeLockIfMatchesSync(lockPath, rawLock.lockId);
      if (removed) {
        const lockAcqMs = Date.parse(rawLock.acquiredAt);
        const lastAgentDoneMs =
          typeof state.lastAgentDreamAt === 'string'
            ? Date.parse(state.lastAgentDreamAt)
            : Number.NaN;
        const neverCompleted =
          !Number.isFinite(lastAgentDoneMs) ||
          (Number.isFinite(lockAcqMs) && lockAcqMs > lastAgentDoneMs);
        if (neverCompleted) {
          abandonedAgentLockDetected = true;
          state = recordAgentFailureSync(
            statePath,
            state,
            `Abandoned ${rawLock.mode} Dream lock (${rawLock.lockId}) expired at ${rawLock.expiresAt} without completing`,
            nowMs,
            agentCfg.maxConsecutiveFailures,
            rawLock.acquiredAt,
            computeAgentBackoffMs
          );
        }
      }
    }
  }

  // Step B: Active lock guard
  const activeLock = readActiveDreamLock(lockPath, nowMs);
  if (activeLock) {
    const preStage2 = evaluateStage2AgentGate(state, gateCfg, { now: nowDate });
    const lockedReport = {
      due: false,
      triggered: false,
      dryRun: opts.dryRun,
      zeroTokenMode: preStage2.zeroTokenMode,
      stage1Due: false,
      stage1Executed: false,
      stage2Due: false,
      reason: `locked: active ${activeLock.mode} Dream run since ${activeLock.acquiredAt}`,
      vaultDir,
      model: agentCfg.model,
    };
    if (opts.json || opts.dryRun) {
      process.stdout.write(JSON.stringify(lockedReport, null, 2) + '\n');
    }
    return;
  }

  // Step C: Evaluate Stage 1 canonically (always reporting incremental activity counts)
  const lastRuleStr = state.lastRuleDreamAt || state.lastDreamAt;
  const lastRuleMs =
    typeof lastRuleStr === 'string' ? Date.parse(lastRuleStr) : Number.NaN;
  const activity = countVaultDreamActivitySync(
    vaultDir,
    Number.isFinite(lastRuleMs) ? lastRuleMs : Number.NaN
  );

  const stage1Eval = evaluateStage1RuleGate(state, gateCfg, {
    force: opts.force,
    requireItemsOnInitialRun: false,
    activity,
    now: nowDate,
  });

  const stage1Due = stage1Eval.due;
  let stage1Reason = stage1Eval.reason;
  let stage1Executed = false;
  let stage1Error;
  let stage1ReportSummary;

  if (stage1Due && !opts.dryRun) {
    try {
      const s1Res = await runStage1RuleDream(
        pluginDir,
        runtime,
        vaultDir,
        ruleCfg,
        gateCfg.inboxMaxAgeDays
      );
      if (s1Res && !s1Res.skipped && !s1Res.rolledBack) {
        stage1Executed = true;
        stage1ReportSummary = s1Res.summary;
      } else if (s1Res && s1Res.skipReason) {
        stage1Reason = `stage1-skipped: ${s1Res.skipReason}`;
      }
      // Reload dream-state.json so Stage 2 reads Stage 1's fresh semanticQueue
      state = readJsonFile(statePath);
    } catch (err) {
      stage1Error = err instanceof Error ? err.message : String(err);
      appendHookError(vaultDir, 'dream-gate-stage1', err);
    }
  }

  // Step D: Evaluate Stage 2 canonically against fresh post-Stage-1 dream-state.json
  const stage2Eval = evaluateStage2AgentGate(state, gateCfg, {
    force: opts.force,
    now: nowDate,
  });

  const stage2Due = stage2Eval.due;
  const stage2Reason = stage2Eval.reason;
  const zeroTokenMode = stage2Eval.zeroTokenMode;
  const semanticQueue = Array.isArray(state.lastSemanticQueue)
    ? state.lastSemanticQueue
    : [];

  const due = stage1Due || stage2Due;
  const reason = stage2Due
    ? `stage2 ${stage2Reason}`
    : stage1Executed
      ? `stage1 completed (0 tokens); stage2 ${stage2Reason}`
      : `stage1 ${stage1Reason}; stage2 ${stage2Reason}`;

  const baseReport = {
    due,
    triggered: false,
    dryRun: opts.dryRun,
    zeroTokenMode,
    stage1Due,
    stage1Executed,
    stage1Reason,
    ...(stage1ReportSummary ? { stage1Summary: stage1ReportSummary } : {}),
    ...(stage1Error ? { stage1Error } : {}),
    stage2Due,
    stage2Reason,
    abandonedAgentLockDetected,
    reason,
    vaultDir,
    model: agentCfg.model,
    elapsedRuleHours: stage1Eval.elapsedRuleHours,
    elapsedRuleDays: stage1Eval.elapsedRuleDays,
    elapsedDays: stage1Eval.elapsedRuleDays,
    minDaysSinceLast: ruleCfg.minDaysSinceLast,
    minCooldownHours: ruleCfg.minCooldownHours,
    newInboxCount: stage1Eval.newInboxCount,
    inboxCount: stage1Eval.newInboxCount,
    effectiveChanges: stage1Eval.effectiveChanges,
    observedChanges: stage1Eval.observedChanges,
    recordedChanges: stage1Eval.recordedChanges,
    newOrDirtyItems: stage1Eval.newOrDirtyItems,
    inboxOrDirtyItems: stage1Eval.newOrDirtyItems,
    minNewOrDirtyItems: ruleCfg.minNewOrDirtyItems,
    minInboxOrDirtyItems: ruleCfg.minNewOrDirtyItems,
    maxBatchSize: ruleCfg.maxBatchSize,
    semanticQueueCount: stage2Eval.semanticQueueCount,
    minSemanticItems: agentCfg.minSemanticItems,
    maxItemsPerRun: agentCfg.maxItemsPerRun,
    maxEstimatedTokensPerRun: agentCfg.maxEstimatedTokensPerRun,
    runsInLast7Days: stage2Eval.runsInLast7Days,
    maxRunsPerWeek: agentCfg.maxRunsPerWeek,
    agentCircuitBroken: Boolean(state.agentCircuitBroken),
    ...(state.agentBackoffUntil ? { agentBackoffUntil: state.agentBackoffUntil } : {}),
  };

  if (!stage2Due || opts.dryRun) {
    if (opts.json || opts.dryRun) {
      process.stdout.write(JSON.stringify(baseReport, null, 2) + '\n');
    }
    return;
  }

  // Atomically acquire `<vault>/.memloom/dream.lock` (mode: 'agent') before spawning agentapi
  const lockAttempt = acquireDreamLockSync(lockPath, nowMs, 'agent');
  if (!lockAttempt.acquired || !lockAttempt.lock) {
    const holder = lockAttempt.holder;
    const lockedReason = holder
      ? `locked: active ${holder.mode} Dream run since ${holder.acquiredAt}`
      : 'locked: another Dream run acquired the lock concurrently';
    if (opts.json) {
      process.stdout.write(
        JSON.stringify(
          { ...baseReport, due: stage1Executed, triggered: false, reason: lockedReason },
          null,
          2
        ) + '\n'
      );
    }
    return;
  }

  const lockId = lockAttempt.lock.lockId;
  try {
    writeJsonAtomic(statePath, {
      totalRuns: 0,
      sessionsSinceLastDream: 0,
      ...state,
      lastAgentAttemptAt: nowIso,
    });
  } catch {}

  const allowedMemoryIds = extractCappedSemanticIds(
    semanticQueue,
    agentCfg.maxItemsPerRun
  );
  const agentApiBin = resolveAgentApiBinary();
  const prompt = buildAutoDreamPrompt(
    agentCfg.model,
    lockId,
    agentCfg,
    allowedMemoryIds,
    semanticQueue
  );

  try {
    const out = execFileSync(
      agentApiBin,
      [
        'new-conversation',
        `--model=${agentCfg.model}`,
        '--title=MemLoom 自动增量语义整理 (Stage 2)',
        '--',
        prompt,
      ],
      {
        encoding: 'utf8',
        timeout: 15_000,
        stdio: ['ignore', 'pipe', 'pipe'],
      }
    );
    const finalReport = {
      ...baseReport,
      triggered: true,
      lockId,
      allowedMemoryIds,
      agentApiBin,
      output: String(out || '').trim(),
    };
    if (opts.json) {
      process.stdout.write(JSON.stringify(finalReport, null, 2) + '\n');
    }
  } catch (err) {
    try {
      removeLockIfMatchesSync(lockPath, lockId);
    } catch {}
    const errMsg = err instanceof Error ? err.message : String(err);
    const failedState = recordAgentFailureSync(
      statePath,
      state,
      `agentapi spawn failed: ${errMsg}`,
      nowMs,
      agentCfg.maxConsecutiveFailures,
      nowIso,
      computeAgentBackoffMs
    );
    appendHookError(vaultDir, 'dream-gate', err);
    if (opts.json) {
      process.stdout.write(
        JSON.stringify(
          {
            ...baseReport,
            triggered: false,
            error: errMsg,
            consecutiveAgentFailures: failedState.consecutiveAgentFailures,
            agentBackoffUntil: failedState.agentBackoffUntil,
            agentCircuitBroken: failedState.agentCircuitBroken,
          },
          null,
          2
        ) + '\n'
      );
    } else {
      process.stderr.write(`[dream-gate] failed to trigger agentapi: ${errMsg}\n`);
    }
    process.exitCode = 1;
  }
}

main().catch((err) => {
  process.stderr.write(
    `[dream-gate] unexpected error: ${err instanceof Error ? err.message : String(err)}\n`
  );
  process.exitCode = 1;
});
