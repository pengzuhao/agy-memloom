import { promises as fs, existsSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import {
  DEFAULT_AGENT_DREAM_COOLDOWN_HOURS,
  DEFAULT_AGENT_DREAM_MAX_CONSECUTIVE_FAILURES,
  DEFAULT_AGENT_DREAM_MAX_ESTIMATED_TOKENS,
  DEFAULT_AGENT_DREAM_MAX_ITEMS_PER_RUN,
  DEFAULT_AGENT_DREAM_MAX_RUNS_PER_WEEK,
  DEFAULT_AGENT_DREAM_MIN_DAYS,
  DEFAULT_AGENT_DREAM_MIN_SEMANTIC_ITEMS,
  DEFAULT_AGENT_DREAM_MODEL,
  DEFAULT_DREAM_MAX_BATCH_SIZE,
  DEFAULT_DREAM_MIN_DAYS,
  DEFAULT_DREAM_MIN_INBOX_OR_DIRTY,
  DEFAULT_INBOX_TTL_DAYS,
  DEFAULT_RULE_DREAM_COOLDOWN_HOURS,
  DEFAULT_RULE_DREAM_MAX_BATCH_SIZE,
  DEFAULT_RULE_DREAM_MIN_DAYS,
  DEFAULT_RULE_DREAM_MIN_NEW_OR_DIRTY,
  isZeroTokenModeEnabled,
  resolveVaultPaths,
} from '../config.js';
import type {
  AutoDreamAgentConfig,
  AutoDreamConfig,
  AutoDreamRuleConfig,
  DreamCircuitStatus,
  DreamOptions,
  DreamRunRecord,
  DreamSemanticCandidate,
  DreamSemanticCandidateKind,
  DreamStage,
  DreamState,
} from '../types.js';
import { atomicWriteFile } from '../vault/paths.js';

export const DEFAULT_MIN_HOURS_SINCE_LAST = 24;
export const DEFAULT_MIN_MEMORY_CHANGES_SINCE_LAST = 20;
export const DEFAULT_MIN_QUESTIONS_SINCE_LAST = 100;
/** Exported for backward compatibility; synced with per-question turns (`questionsSinceLastDream`). */
export const DEFAULT_MIN_SESSIONS_SINCE_LAST = 100;
export const DEFAULT_MAX_DREAM_HISTORY = 30;

/** Anti-bloat dual-threshold OR branch 1: minimum days since last dream (7 days). */
export const DEFAULT_MIN_DAYS_SINCE_LAST = DEFAULT_DREAM_MIN_DAYS;
/** Anti-bloat dual-threshold OR branch 2: minimum new inbox + dirty items (15 items). */
export const DEFAULT_MIN_INBOX_OR_DIRTY_ITEMS = DEFAULT_DREAM_MIN_INBOX_OR_DIRTY;
/** Incremental processing batch cap per Dream run (50 items). */
export const DEFAULT_MAX_BATCH_SIZE = DEFAULT_DREAM_MAX_BATCH_SIZE;
/** Auto-aging threshold in days for uncorroborated inbox items (21 days). */
export const DEFAULT_INBOX_MAX_AGE_DAYS = DEFAULT_INBOX_TTL_DAYS;

/** Exponential backoff schedule (hours) for consecutive failed/abandoned Stage 2 Agent attempts. */
export const AGENT_BACKOFF_SCHEDULE_HOURS = [1, 6, 24] as const;

const ROLLING_WEEK_MS = 7 * 86_400_000;

const VALID_SEMANTIC_KINDS = new Set<DreamSemanticCandidateKind>([
  'needs_review',
  'semantic_duplicate',
  'semantic_conflict',
  'scope_review',
]);

/** Result of checking whether a Dream consolidation run should proceed. */
export interface DreamGateEvaluation {
  shouldRun: boolean;
  reason?: string;
  stage?: DreamStage;
  hoursSinceLast?: number;
  daysSinceLast?: number;
  sessionsSinceLast: number;
  questionsSinceLast: number;
  memoryChangesSinceLast: number;
  inboxCount: number;
  inboxOrDirtyItems: number;
  runsInLast7Days?: number;
  semanticQueueCount?: number;
  triggerBranch?:
    | 'forced'
    | 'dry-run'
    | 'initial-run'
    | 'days-threshold'
    | 'inbox-or-dirty-threshold'
    | 'agent-semantic-queue'
    | 'legacy-threshold';
}

function resolveDreamHistoryPath(vaultPath: string): string {
  const paths = resolveVaultPaths(vaultPath);
  return paths.dreamHistoryFile ?? path.join(paths.metaDir, 'dream-history.json');
}

function toNonNegativeInt(value: unknown, fallback = 0): number {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
    return Math.floor(value);
  }
  return fallback;
}

function sanitizeSemanticQueue(raw: unknown): DreamSemanticCandidate[] {
  if (!Array.isArray(raw)) return [];
  const out: DreamSemanticCandidate[] = [];
  for (const item of raw.slice(0, 50)) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    const kind =
      typeof obj.kind === 'string' &&
      VALID_SEMANTIC_KINDS.has(obj.kind as DreamSemanticCandidateKind)
        ? (obj.kind as DreamSemanticCandidateKind)
        : null;
    if (!kind) continue;
    const memoryIds = Array.isArray(obj.memoryIds)
      ? obj.memoryIds
          .filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
          .map((id) => id.trim())
      : [];
    if (memoryIds.length === 0) continue;
    const scope =
      typeof obj.scope === 'string' && obj.scope.trim() ? obj.scope.trim() : 'global';
    const reason =
      typeof obj.reason === 'string' && obj.reason.trim()
        ? obj.reason.trim()
        : kind;
    const candidate: DreamSemanticCandidate = {
      kind,
      memoryIds,
      scope,
      reason,
    };
    if (Array.isArray(obj.titles)) {
      const titles = obj.titles
        .filter((t): t is string => typeof t === 'string' && t.trim().length > 0)
        .map((t) => t.trim());
      if (titles.length > 0) {
        candidate.titles = titles;
      }
    }
    if (typeof obj.similarity === 'number' && Number.isFinite(obj.similarity)) {
      candidate.similarity = Math.round(obj.similarity * 1000) / 1000;
    }
    out.push(candidate);
  }
  return out;
}

function sanitizeIsoTimestampArray(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const valid: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed || !Number.isFinite(Date.parse(trimmed)) || seen.has(trimmed)) {
      continue;
    }
    seen.add(trimmed);
    valid.push(trimmed);
  }
  valid.sort((a, b) => Date.parse(a) - Date.parse(b));
  return valid.slice(-30);
}

/** Compute exponential backoff duration in ms for consecutive Agent Dream failures (1h -> 6h -> 24h). */
export function computeAgentBackoffMs(consecutiveFailures: number): number {
  const count = Math.max(0, Math.floor(consecutiveFailures));
  if (count <= 0) return 0;
  const idx = Math.min(count - 1, AGENT_BACKOFF_SCHEDULE_HOURS.length - 1);
  return AGENT_BACKOFF_SCHEDULE_HOURS[idx]! * 3_600_000;
}

/** Return valid ISO timestamps falling within the rolling 7-day window ending at `now`. */
export function pruneAgentRunTimestamps(
  timestamps: readonly string[] | undefined,
  now: Date = new Date()
): string[] {
  if (!Array.isArray(timestamps) || timestamps.length === 0) return [];
  const nowMs = now.getTime();
  const cutoffMs = nowMs - ROLLING_WEEK_MS;
  const kept: string[] = [];
  for (const ts of timestamps) {
    const ms = Date.parse(ts);
    if (!Number.isFinite(ms)) continue;
    if (ms > cutoffMs && ms <= nowMs + 60_000) {
      kept.push(ts);
    }
  }
  kept.sort((a, b) => Date.parse(a) - Date.parse(b));
  return kept;
}

/** Count completed Stage 2 Agent Dream runs in the rolling 7-day window ending at `now`. */
export function countRunsInLast7Days(
  timestamps: readonly string[] | undefined,
  now: Date = new Date()
): number {
  return pruneAgentRunTimestamps(timestamps, now).length;
}

/** Return an empty initial DreamState for a vault that has not dreamed yet. */
export function createEmptyDreamState(): DreamState {
  return {
    sessionsSinceLastDream: 0,
    questionsSinceLastDream: 0,
    memoryChangesSinceLastDream: 0,
    totalRuns: 0,
  };
}

/** Load `<vault>/.memloom/dream-state.json`, falling back safely to an empty state if absent. */
export async function loadDreamState(vaultPath: string): Promise<DreamState> {
  const paths = resolveVaultPaths(vaultPath);
  try {
    const raw = await fs.readFile(paths.dreamStateFile, 'utf8');
    const parsed = JSON.parse(raw) as Partial<DreamState>;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return createEmptyDreamState();
    }

    const sessions = toNonNegativeInt(parsed.sessionsSinceLastDream, 0);
    const questions =
      parsed.questionsSinceLastDream !== undefined
        ? toNonNegativeInt(parsed.questionsSinceLastDream, sessions)
        : sessions;
    const memoryChanges = toNonNegativeInt(parsed.memoryChangesSinceLastDream, 0);
    const totalRuns = toNonNegativeInt(parsed.totalRuns, 0);

    const state: DreamState = {
      sessionsSinceLastDream: sessions,
      questionsSinceLastDream: questions,
      memoryChangesSinceLastDream: memoryChanges,
      totalRuns,
    };

    if (typeof parsed.lastDreamAt === 'string' && parsed.lastDreamAt.trim()) {
      state.lastDreamAt = parsed.lastDreamAt.trim();
    }
    if (typeof parsed.lastRuleDreamAt === 'string' && parsed.lastRuleDreamAt.trim()) {
      state.lastRuleDreamAt = parsed.lastRuleDreamAt.trim();
    }
    if (typeof parsed.lastAgentDreamAt === 'string' && parsed.lastAgentDreamAt.trim()) {
      state.lastAgentDreamAt = parsed.lastAgentDreamAt.trim();
    }
    if (
      typeof parsed.lastAgentAttemptAt === 'string' &&
      parsed.lastAgentAttemptAt.trim()
    ) {
      state.lastAgentAttemptAt = parsed.lastAgentAttemptAt.trim();
    }
    if (parsed.consecutiveAgentFailures !== undefined) {
      state.consecutiveAgentFailures = toNonNegativeInt(
        parsed.consecutiveAgentFailures,
        0
      );
    }
    if (
      typeof parsed.agentBackoffUntil === 'string' &&
      parsed.agentBackoffUntil.trim()
    ) {
      state.agentBackoffUntil = parsed.agentBackoffUntil.trim();
    }
    if (typeof parsed.agentCircuitBroken === 'boolean') {
      state.agentCircuitBroken = parsed.agentCircuitBroken;
    }
    if (
      typeof parsed.agentCircuitBrokenReason === 'string' &&
      parsed.agentCircuitBrokenReason.trim()
    ) {
      state.agentCircuitBrokenReason = parsed.agentCircuitBrokenReason.trim();
    }
    if (Array.isArray(parsed.agentRunTimestamps)) {
      state.agentRunTimestamps = sanitizeIsoTimestampArray(parsed.agentRunTimestamps);
    }
    if (parsed.lastSemanticQueueCount !== undefined) {
      state.lastSemanticQueueCount = toNonNegativeInt(
        parsed.lastSemanticQueueCount,
        0
      );
    }
    if (Array.isArray(parsed.lastSemanticQueue)) {
      state.lastSemanticQueue = sanitizeSemanticQueue(parsed.lastSemanticQueue);
    }
    if (
      typeof parsed.lastScannedId === 'string' &&
      parsed.lastScannedId.trim()
    ) {
      state.lastScannedId = parsed.lastScannedId.trim();
    }
    if (
      typeof parsed.lastReportSummary === 'string' &&
      parsed.lastReportSummary.trim()
    ) {
      state.lastReportSummary = parsed.lastReportSummary.trim();
    }
    if (
      typeof parsed.lastMemoryMdLines === 'number' &&
      Number.isFinite(parsed.lastMemoryMdLines)
    ) {
      state.lastMemoryMdLines = parsed.lastMemoryMdLines;
    }
    if (Array.isArray(parsed.lastWikiPages)) {
      state.lastWikiPages = parsed.lastWikiPages.filter(
        (p): p is string => typeof p === 'string' && p.trim().length > 0
      );
    }
    if (typeof parsed.inFlightSince === 'string' && parsed.inFlightSince.trim()) {
      state.inFlightSince = parsed.inFlightSince.trim();
    }
    if (typeof parsed.lastModel === 'string' && parsed.lastModel.trim()) {
      state.lastModel = parsed.lastModel.trim();
    }
    if (
      typeof parsed.lastEstimatedTokens === 'number' &&
      Number.isFinite(parsed.lastEstimatedTokens) &&
      parsed.lastEstimatedTokens >= 0
    ) {
      state.lastEstimatedTokens = Math.floor(parsed.lastEstimatedTokens);
    }

    return state;
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') {
      return createEmptyDreamState();
    }
    return createEmptyDreamState();
  }
}

/** Atomically persist `<vault>/.memloom/dream-state.json`. */
export async function saveDreamState(
  vaultPath: string,
  state: DreamState
): Promise<void> {
  const paths = resolveVaultPaths(vaultPath);
  const sessions = toNonNegativeInt(state.sessionsSinceLastDream, 0);
  const questions =
    state.questionsSinceLastDream !== undefined
      ? toNonNegativeInt(state.questionsSinceLastDream, sessions)
      : sessions;
  const memoryChanges = toNonNegativeInt(state.memoryChangesSinceLastDream, 0);

  const sanitized: DreamState = {
    ...(state.lastDreamAt ? { lastDreamAt: state.lastDreamAt } : {}),
    ...(state.lastRuleDreamAt ? { lastRuleDreamAt: state.lastRuleDreamAt } : {}),
    ...(state.lastAgentDreamAt ? { lastAgentDreamAt: state.lastAgentDreamAt } : {}),
    ...(state.lastAgentAttemptAt
      ? { lastAgentAttemptAt: state.lastAgentAttemptAt }
      : {}),
    ...(state.consecutiveAgentFailures !== undefined
      ? {
          consecutiveAgentFailures: toNonNegativeInt(
            state.consecutiveAgentFailures,
            0
          ),
        }
      : {}),
    ...(state.agentBackoffUntil
      ? { agentBackoffUntil: state.agentBackoffUntil }
      : {}),
    ...(typeof state.agentCircuitBroken === 'boolean'
      ? { agentCircuitBroken: state.agentCircuitBroken }
      : {}),
    ...(state.agentCircuitBrokenReason
      ? { agentCircuitBrokenReason: state.agentCircuitBrokenReason }
      : {}),
    ...(Array.isArray(state.agentRunTimestamps)
      ? { agentRunTimestamps: sanitizeIsoTimestampArray(state.agentRunTimestamps) }
      : {}),
    ...(state.lastSemanticQueueCount !== undefined
      ? {
          lastSemanticQueueCount: toNonNegativeInt(
            state.lastSemanticQueueCount,
            0
          ),
        }
      : {}),
    ...(Array.isArray(state.lastSemanticQueue)
      ? { lastSemanticQueue: sanitizeSemanticQueue(state.lastSemanticQueue) }
      : {}),
    ...(state.lastScannedId ? { lastScannedId: state.lastScannedId } : {}),
    sessionsSinceLastDream: sessions,
    questionsSinceLastDream: questions,
    memoryChangesSinceLastDream: memoryChanges,
    totalRuns: toNonNegativeInt(state.totalRuns, 0),
    ...(state.lastReportSummary
      ? { lastReportSummary: state.lastReportSummary }
      : {}),
    ...(state.lastMemoryMdLines !== undefined
      ? { lastMemoryMdLines: state.lastMemoryMdLines }
      : {}),
    ...(state.lastWikiPages ? { lastWikiPages: [...state.lastWikiPages] } : {}),
    ...(state.inFlightSince ? { inFlightSince: state.inFlightSince } : {}),
    ...(state.lastModel ? { lastModel: state.lastModel } : {}),
    ...(state.lastEstimatedTokens !== undefined &&
    Number.isFinite(state.lastEstimatedTokens) &&
    state.lastEstimatedTokens >= 0
      ? { lastEstimatedTokens: Math.floor(state.lastEstimatedTokens) }
      : {}),
  };
  await atomicWriteFile(
    paths.dreamStateFile,
    `${JSON.stringify(sanitized, null, 2)}\n`
  );
}

/**
 * Increment BOTH `questionsSinceLastDream` and `sessionsSinceLastDream` in
 * `<vault>/.memloom/dream-state.json` (each user question = +1).
 */
export async function incrementDreamQuestionCount(
  vaultPath: string,
  delta = 1
): Promise<DreamState> {
  const state = await loadDreamState(vaultPath);
  const step = Number.isFinite(delta) ? Math.max(0, Math.floor(delta)) : 1;
  const base = Math.max(
    state.questionsSinceLastDream ?? 0,
    state.sessionsSinceLastDream ?? 0
  );
  const updatedCount = base + step;
  const next: DreamState = {
    ...state,
    sessionsSinceLastDream: updatedCount,
    questionsSinceLastDream: updatedCount,
  };
  await saveDreamState(vaultPath, next);
  return next;
}

/**
 * Backward-compatible alias for `incrementDreamQuestionCount` keeping
 * `sessionsSinceLastDream` and `questionsSinceLastDream` in sync.
 */
export async function incrementDreamSessionCount(
  vaultPath: string,
  delta = 1
): Promise<DreamState> {
  return incrementDreamQuestionCount(vaultPath, delta);
}

/** Increment `memoryChangesSinceLastDream` in `<vault>/.memloom/dream-state.json`. */
export async function incrementDreamMemoryChangeCount(
  vaultPath: string,
  delta = 1
): Promise<DreamState> {
  const state = await loadDreamState(vaultPath);
  const step = Number.isFinite(delta) ? Math.max(0, Math.floor(delta)) : 1;
  const next: DreamState = {
    ...state,
    memoryChangesSinceLastDream: (state.memoryChangesSinceLastDream ?? 0) + step,
  };
  await saveDreamState(vaultPath, next);
  return next;
}

/**
 * Record a failed or abandoned Stage 2 Agent Dream attempt:
 * - Increments `consecutiveAgentFailures`
 * - Sets `lastAgentAttemptAt` and exponential `agentBackoffUntil` (1h -> 6h -> 24h)
 * - Trips `agentCircuitBroken = true` when `consecutiveAgentFailures >= maxConsecutiveFailures` (default 3)
 */
export async function recordAgentDreamFailure(
  vaultPath: string,
  options?: {
    reason?: string;
    attemptedAt?: string;
    maxConsecutiveFailures?: number;
    now?: Date;
  }
): Promise<DreamState> {
  const state = await loadDreamState(vaultPath);
  const now = options?.now ?? new Date();
  const nowMs = now.getTime();
  const nowIso = now.toISOString();
  const maxFailures = Math.max(
    1,
    Math.floor(
      options?.maxConsecutiveFailures ??
        DEFAULT_AGENT_DREAM_MAX_CONSECUTIVE_FAILURES
    )
  );
  const nextFailures = toNonNegativeInt(state.consecutiveAgentFailures, 0) + 1;
  const backoffMs = computeAgentBackoffMs(nextFailures);
  const backoffUntil = new Date(nowMs + backoffMs).toISOString();
  const tripped = nextFailures >= maxFailures;
  const reason = options?.reason?.trim();

  const next: DreamState = {
    ...state,
    lastAgentAttemptAt: options?.attemptedAt?.trim() || nowIso,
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
  await saveDreamState(vaultPath, next);
  return next;
}

/** Pure helper applying a successful Stage 2 Agent Dream completion onto `DreamState`. */
export function applyAgentDreamSuccess(
  state: DreamState,
  ranAt: string,
  now: Date = new Date()
): DreamState {
  const prunedRuns = pruneAgentRunTimestamps(state.agentRunTimestamps, now);
  if (!prunedRuns.includes(ranAt)) {
    prunedRuns.push(ranAt);
  }
  const next: DreamState = {
    ...state,
    lastAgentDreamAt: ranAt,
    lastAgentAttemptAt: ranAt,
    consecutiveAgentFailures: 0,
    agentCircuitBroken: false,
    agentRunTimestamps: prunedRuns,
  };
  delete next.agentBackoffUntil;
  delete next.agentCircuitBrokenReason;
  return next;
}

/**
 * Reset the Stage 2 Agent Dream circuit breaker and exponential backoff cleanly.
 * Clears `consecutiveAgentFailures` (0), `agentBackoffUntil`, `agentCircuitBroken` (false),
 * and `agentCircuitBrokenReason`.
 */
export async function resetDreamCircuit(vaultPath: string): Promise<DreamState> {
  const state = await loadDreamState(vaultPath);
  const next: DreamState = {
    ...state,
    consecutiveAgentFailures: 0,
    agentCircuitBroken: false,
  };
  delete next.agentBackoffUntil;
  delete next.agentCircuitBrokenReason;
  await saveDreamState(vaultPath, next);
  return next;
}

/** Build a `DreamCircuitStatus` snapshot synchronously from a `DreamState`. */
export function buildDreamCircuitStatus(
  state: DreamState,
  agentConfig?: Partial<AutoDreamAgentConfig>,
  now: Date = new Date()
): DreamCircuitStatus {
  const maxConsecutiveFailures = Math.max(
    1,
    Math.floor(
      agentConfig?.maxConsecutiveFailures ??
        DEFAULT_AGENT_DREAM_MAX_CONSECUTIVE_FAILURES
    )
  );
  const maxRunsPerWeek = Math.max(
    1,
    Math.floor(
      agentConfig?.maxRunsPerWeek ?? DEFAULT_AGENT_DREAM_MAX_RUNS_PER_WEEK
    )
  );
  const consecutiveAgentFailures = toNonNegativeInt(
    state.consecutiveAgentFailures,
    0
  );
  const runsInLast7Days = countRunsInLast7Days(state.agentRunTimestamps, now);
  const lastSemanticQueueCount =
    state.lastSemanticQueueCount !== undefined
      ? toNonNegativeInt(state.lastSemanticQueueCount, 0)
      : Array.isArray(state.lastSemanticQueue)
        ? state.lastSemanticQueue.length
        : 0;

  return {
    agentCircuitBroken: Boolean(state.agentCircuitBroken),
    ...(state.agentCircuitBrokenReason
      ? { agentCircuitBrokenReason: state.agentCircuitBrokenReason }
      : {}),
    consecutiveAgentFailures,
    maxConsecutiveFailures,
    ...(state.agentBackoffUntil
      ? { agentBackoffUntil: state.agentBackoffUntil }
      : {}),
    ...(state.lastAgentAttemptAt
      ? { lastAgentAttemptAt: state.lastAgentAttemptAt }
      : {}),
    ...(state.lastAgentDreamAt
      ? { lastAgentDreamAt: state.lastAgentDreamAt }
      : {}),
    ...(state.lastRuleDreamAt ? { lastRuleDreamAt: state.lastRuleDreamAt } : {}),
    runsInLast7Days,
    maxRunsPerWeek,
    lastSemanticQueueCount,
  };
}

/** Load `dream-state.json` and return a `DreamCircuitStatus` snapshot for the vault. */
export async function getDreamCircuitStatus(
  vaultPath: string,
  agentConfig?: Partial<AutoDreamAgentConfig>,
  now: Date = new Date()
): Promise<DreamCircuitStatus> {
  const state = await loadDreamState(vaultPath);
  return buildDreamCircuitStatus(state, agentConfig, now);
}

function sanitizeDreamRunRecord(raw: unknown): DreamRunRecord | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return null;
  }
  const obj = raw as Record<string, unknown>;
  const id = typeof obj.id === 'string' && obj.id.trim() ? obj.id.trim() : '';
  const ranAt =
    typeof obj.ranAt === 'string' && obj.ranAt.trim() ? obj.ranAt.trim() : '';
  if (!id || !ranAt) {
    return null;
  }

  const mode =
    obj.mode === 'helium' ||
    obj.mode === 'rule' ||
    obj.mode === 'llm' ||
    obj.mode === 'triage'
      ? obj.mode
      : 'rule';
  const trigger =
    obj.trigger === 'auto' || obj.trigger === 'manual' ? obj.trigger : 'manual';
  const model =
    typeof obj.model === 'string' && obj.model.trim()
      ? obj.model.trim()
      : 'local-rules';
  const summary =
    typeof obj.summary === 'string' ? obj.summary.trim() : '';

  const estimatedInputTokens = toNonNegativeInt(obj.estimatedInputTokens, 0);
  const estimatedOutputTokens = toNonNegativeInt(obj.estimatedOutputTokens, 0);
  const estimatedTotalTokens =
    obj.estimatedTotalTokens !== undefined
      ? toNonNegativeInt(
          obj.estimatedTotalTokens,
          estimatedInputTokens + estimatedOutputTokens
        )
      : estimatedInputTokens + estimatedOutputTokens;

  const record: DreamRunRecord = {
    id,
    ranAt,
    mode,
    model,
    trigger,
    scannedMemories: toNonNegativeInt(obj.scannedMemories, 0),
    mergedCount: toNonNegativeInt(obj.mergedCount, 0),
    supersededCount: toNonNegativeInt(obj.supersededCount, 0),
    archivedCount: toNonNegativeInt(obj.archivedCount, 0),
    titlesCleanedCount: toNonNegativeInt(obj.titlesCleanedCount, 0),
    memoryMdLines: toNonNegativeInt(obj.memoryMdLines, 0),
    memoryMdBytes: toNonNegativeInt(obj.memoryMdBytes, 0),
    wikiPagesCount: toNonNegativeInt(obj.wikiPagesCount, 0),
    estimatedInputTokens,
    estimatedOutputTokens,
    estimatedTotalTokens,
    toolCalls: toNonNegativeInt(obj.toolCalls, 0),
    summary,
  };

  if (typeof obj.conversationId === 'string' && obj.conversationId.trim()) {
    record.conversationId = obj.conversationId.trim();
  }
  if (obj.addedCount !== undefined) {
    record.addedCount = toNonNegativeInt(obj.addedCount, 0);
  }
  if (obj.beforeActive !== undefined) {
    record.beforeActive = toNonNegativeInt(obj.beforeActive, 0);
  }
  if (obj.afterActive !== undefined) {
    record.afterActive = toNonNegativeInt(obj.afterActive, 0);
  }
  if (obj.durationMs !== undefined) {
    record.durationMs = toNonNegativeInt(obj.durationMs, 0);
  }
  if (typeof obj.hasAuditDetail === 'boolean') {
    record.hasAuditDetail = obj.hasAuditDetail;
  }

  return record;
}

/** Load newest-first Dream run history from `<vault>/.memloom/dream-history.json`. */
export async function loadDreamHistory(
  vaultPath: string,
  limit = DEFAULT_MAX_DREAM_HISTORY
): Promise<DreamRunRecord[]> {
  const historyPath = resolveDreamHistoryPath(vaultPath);
  const maxItems = Math.max(0, Math.floor(limit));
  if (maxItems === 0) {
    return [];
  }

  try {
    const raw = await fs.readFile(historyPath, 'utf8');
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) {
      return [];
    }
    const records: DreamRunRecord[] = [];
    for (const item of parsed) {
      const sanitized = sanitizeDreamRunRecord(item);
      if (sanitized) {
        records.push(sanitized);
      }
      if (records.length >= maxItems) {
        break;
      }
    }
    return records;
  } catch {
    return [];
  }
}

/**
 * Prepend a new `DreamRunRecord` (newest-first, capped at `maxEntries`, default 30)
 * atomically into `<vault>/.memloom/dream-history.json`.
 */
export async function appendDreamHistory(
  vaultPath: string,
  record: DreamRunRecord,
  maxEntries = DEFAULT_MAX_DREAM_HISTORY
): Promise<DreamRunRecord[]> {
  const historyPath = resolveDreamHistoryPath(vaultPath);
  const cap = Math.max(1, Math.floor(maxEntries));
  const existing = await loadDreamHistory(vaultPath, cap);
  const sanitized = sanitizeDreamRunRecord(record) ?? record;
  const deduped = [sanitized, ...existing.filter((r) => r.id !== sanitized.id)].slice(
    0,
    cap
  );
  await atomicWriteFile(historyPath, `${JSON.stringify(deduped, null, 2)}\n`);
  return deduped;
}

/**
 * Evaluate AutoDream threshold gating with ghost-loop protection, hard cooldown
 * floors, and Stage 2 anti-token-burn circuit breakers:
 *
 * - Always allowed when `options.dryRun === true`.
 * - For Stage 2 (`options.stage === 'agent'`):
 *   - Hard-blocked when `MEMLOOM_ZERO_TOKEN_MODE=1` (unless `dryRun`).
 *   - Enforces `agentCircuitBroken`, exponential `agentBackoffUntil`, rolling 7-day
 *     `maxRunsPerWeek`, hard `minCooldownHours` (default 168h), and Stage 1
 *     `semanticQueue` count `>= minSemanticItems` (default 5) unless `force === true`.
 * - For Stage 1 (`options.stage === 'rule'` / `ruleOnly`) and default dual-threshold gate:
 *   - Always allowed when `options.force === true` or on initial run (`lastDreamAt` unset).
 *   - Enforces hard `minCooldownHours` floor (default 12h) BEFORE any OR-trigger can fire.
 *   - Uses incremental `observedNewInboxCount` (`mtimeMs > lastDreamMs`) + dirty count
 *     (NEVER static total inbox count) so stagnant inbox files never cause ghost loops.
 *   - Triggers when `elapsedDays >= minDays` OR `newInbox + dirty >= minInboxOrDirty`.
 * - Legacy compatibility: explicit legacy thresholds (`minHoursSinceLast` /
 *   `minMemoryChanges` / `minQuestionsSinceLast` / `minSessionsSinceLast`) without
 *   `minDaysSinceLast`, `minInboxOrDirtyItems`, `minCooldownHours`, or `stage`.
 */
export function evaluateDreamGate(
  state: DreamState,
  options?: Pick<
    DreamOptions,
    | 'force'
    | 'dryRun'
    | 'stage'
    | 'ruleOnly'
    | 'minCooldownHours'
    | 'minHoursSinceLast'
    | 'minSessionsSinceLast'
    | 'minMemoryChanges'
    | 'minQuestionsSinceLast'
    | 'observedMemoryChanges'
    | 'observedInboxCount'
    | 'observedNewInboxCount'
    | 'minDaysSinceLast'
    | 'minInboxOrDirtyItems'
    | 'minSemanticItems'
    | 'maxRunsPerWeek'
  >,
  now: Date = new Date()
): DreamGateEvaluation {
  const effectiveStage: DreamStage | undefined =
    options?.ruleOnly === true ? 'rule' : options?.stage;
  const sessionsSinceLast = toNonNegativeInt(state.sessionsSinceLastDream, 0);
  const questionsSinceLast =
    state.questionsSinceLastDream !== undefined
      ? toNonNegativeInt(state.questionsSinceLastDream, sessionsSinceLast)
      : sessionsSinceLast;
  const observedChanges = toNonNegativeInt(options?.observedMemoryChanges, 0);
  const memoryChangesSinceLast = Math.max(
    toNonNegativeInt(state.memoryChangesSinceLastDream, 0),
    observedChanges
  );
  // Prefer incremental observedNewInboxCount (mtimeMs > lastDreamMs) to eliminate ghost loops
  const inboxCount =
    options?.observedNewInboxCount !== undefined
      ? toNonNegativeInt(options.observedNewInboxCount, 0)
      : toNonNegativeInt(options?.observedInboxCount, 0);
  const inboxOrDirtyItems = inboxCount + memoryChangesSinceLast;

  const refTimestamp =
    effectiveStage === 'agent'
      ? state.lastAgentDreamAt
      : effectiveStage === 'rule'
        ? (state.lastRuleDreamAt ?? state.lastDreamAt)
        : state.lastDreamAt;

  let hoursSinceLast: number | undefined;
  let daysSinceLast: number | undefined;
  if (refTimestamp) {
    const lastMs = Date.parse(refTimestamp);
    if (Number.isFinite(lastMs)) {
      hoursSinceLast = Math.max(0, (now.getTime() - lastMs) / 3_600_000);
      daysSinceLast = hoursSinceLast / 24;
    }
  }

  const runsInLast7Days = countRunsInLast7Days(state.agentRunTimestamps, now);
  const semanticQueueCount =
    state.lastSemanticQueueCount !== undefined
      ? toNonNegativeInt(state.lastSemanticQueueCount, 0)
      : Array.isArray(state.lastSemanticQueue)
        ? state.lastSemanticQueue.length
        : 0;

  if (options?.dryRun) {
    return {
      shouldRun: true,
      reason: 'dry-run',
      ...(effectiveStage ? { stage: effectiveStage } : {}),
      triggerBranch: 'dry-run',
      hoursSinceLast,
      daysSinceLast,
      sessionsSinceLast,
      questionsSinceLast,
      memoryChangesSinceLast,
      inboxCount,
      inboxOrDirtyItems,
      runsInLast7Days,
      semanticQueueCount,
    };
  }

  // Stage 2 (Agent/LLM) anti-token-burn circuit breakers & funnel gate
  if (effectiveStage === 'agent') {
    if (isZeroTokenModeEnabled()) {
      return {
        shouldRun: false,
        stage: 'agent',
        reason:
          'Blocked: MEMLOOM_ZERO_TOKEN_MODE is active (0-token kill switch disables Stage 2 Agent Dream).',
        hoursSinceLast,
        daysSinceLast,
        sessionsSinceLast,
        questionsSinceLast,
        memoryChangesSinceLast,
        inboxCount,
        inboxOrDirtyItems,
        runsInLast7Days,
        semanticQueueCount,
      };
    }

    if (options?.force) {
      return {
        shouldRun: true,
        stage: 'agent',
        reason: 'forced',
        triggerBranch: 'forced',
        hoursSinceLast,
        daysSinceLast,
        sessionsSinceLast,
        questionsSinceLast,
        memoryChangesSinceLast,
        inboxCount,
        inboxOrDirtyItems,
        runsInLast7Days,
        semanticQueueCount,
      };
    }

    if (state.agentCircuitBroken) {
      return {
        shouldRun: false,
        stage: 'agent',
        reason: `Circuit breaker tripped: ${state.agentCircuitBrokenReason ?? 'repeated Agent Dream failures'}. Call resetDreamCircuit to recover.`,
        hoursSinceLast,
        daysSinceLast,
        sessionsSinceLast,
        questionsSinceLast,
        memoryChangesSinceLast,
        inboxCount,
        inboxOrDirtyItems,
        runsInLast7Days,
        semanticQueueCount,
      };
    }

    if (state.agentBackoffUntil) {
      const backoffMs = Date.parse(state.agentBackoffUntil);
      if (Number.isFinite(backoffMs) && now.getTime() < backoffMs) {
        return {
          shouldRun: false,
          stage: 'agent',
          reason: `Backoff active until ${state.agentBackoffUntil} after ${toNonNegativeInt(state.consecutiveAgentFailures, 1)} consecutive Agent Dream failure(s).`,
          hoursSinceLast,
          daysSinceLast,
          sessionsSinceLast,
          questionsSinceLast,
          memoryChangesSinceLast,
          inboxCount,
          inboxOrDirtyItems,
          runsInLast7Days,
          semanticQueueCount,
        };
      }
    }

    const maxRunsPerWeek = Math.max(
      1,
      Math.floor(options?.maxRunsPerWeek ?? DEFAULT_AGENT_DREAM_MAX_RUNS_PER_WEEK)
    );
    if (runsInLast7Days >= maxRunsPerWeek) {
      return {
        shouldRun: false,
        stage: 'agent',
        reason: `Weekly cap reached: ${runsInLast7Days}/${maxRunsPerWeek} Stage 2 Agent Dream run(s) completed in the last 7 days.`,
        hoursSinceLast,
        daysSinceLast,
        sessionsSinceLast,
        questionsSinceLast,
        memoryChangesSinceLast,
        inboxCount,
        inboxOrDirtyItems,
        runsInLast7Days,
        semanticQueueCount,
      };
    }

    const minAgentCooldown = Math.max(
      0,
      options?.minCooldownHours ?? DEFAULT_AGENT_DREAM_COOLDOWN_HOURS
    );
    if (hoursSinceLast !== undefined && hoursSinceLast < minAgentCooldown) {
      return {
        shouldRun: false,
        stage: 'agent',
        reason: `Cooldown active: only ${hoursSinceLast.toFixed(1)}h elapsed since last Agent Dream (requires >= ${minAgentCooldown}h).`,
        hoursSinceLast,
        daysSinceLast,
        sessionsSinceLast,
        questionsSinceLast,
        memoryChangesSinceLast,
        inboxCount,
        inboxOrDirtyItems,
        runsInLast7Days,
        semanticQueueCount,
      };
    }

    const minSemantic = Math.max(
      1,
      Math.floor(
        options?.minSemanticItems ?? DEFAULT_AGENT_DREAM_MIN_SEMANTIC_ITEMS
      )
    );
    if (semanticQueueCount < minSemantic) {
      return {
        shouldRun: false,
        stage: 'agent',
        reason: `Threshold not met: only ${semanticQueueCount}/${minSemantic} unresolved semantic candidate(s) in Stage 1 queue.`,
        hoursSinceLast,
        daysSinceLast,
        sessionsSinceLast,
        questionsSinceLast,
        memoryChangesSinceLast,
        inboxCount,
        inboxOrDirtyItems,
        runsInLast7Days,
        semanticQueueCount,
      };
    }

    return {
      shouldRun: true,
      stage: 'agent',
      reason: `Stage 2 due: ${semanticQueueCount} >= ${minSemantic} semantic candidates`,
      triggerBranch: 'agent-semantic-queue',
      hoursSinceLast,
      daysSinceLast,
      sessionsSinceLast,
      questionsSinceLast,
      memoryChangesSinceLast,
      inboxCount,
      inboxOrDirtyItems,
      runsInLast7Days,
      semanticQueueCount,
    };
  }

  if (options?.force) {
    return {
      shouldRun: true,
      ...(effectiveStage ? { stage: effectiveStage } : {}),
      reason: 'forced',
      triggerBranch: 'forced',
      hoursSinceLast,
      daysSinceLast,
      sessionsSinceLast,
      questionsSinceLast,
      memoryChangesSinceLast,
      inboxCount,
      inboxOrDirtyItems,
      runsInLast7Days,
      semanticQueueCount,
    };
  }

  // First-ever dream run for this vault proceeds immediately
  if (hoursSinceLast === undefined || daysSinceLast === undefined) {
    return {
      shouldRun: true,
      ...(effectiveStage ? { stage: effectiveStage } : {}),
      reason: 'initial-run',
      triggerBranch: 'initial-run',
      sessionsSinceLast,
      questionsSinceLast,
      memoryChangesSinceLast,
      inboxCount,
      inboxOrDirtyItems,
      runsInLast7Days,
      semanticQueueCount,
    };
  }

  const hasDualThresholdOverride =
    effectiveStage === 'rule' ||
    options?.minDaysSinceLast !== undefined ||
    options?.minInboxOrDirtyItems !== undefined ||
    options?.minCooldownHours !== undefined;
  const hasExplicitLegacyOverride =
    !hasDualThresholdOverride &&
    (options?.minHoursSinceLast !== undefined ||
      options?.minMemoryChanges !== undefined ||
      options?.minQuestionsSinceLast !== undefined ||
      options?.minSessionsSinceLast !== undefined);

  if (hasExplicitLegacyOverride) {
    const minHours = Math.max(
      0,
      options?.minHoursSinceLast ?? DEFAULT_MIN_HOURS_SINCE_LAST
    );
    const minMemoryChanges = Math.max(
      0,
      options?.minMemoryChanges ?? DEFAULT_MIN_MEMORY_CHANGES_SINCE_LAST
    );
    const minQuestions = Math.max(
      0,
      options?.minQuestionsSinceLast ??
        options?.minSessionsSinceLast ??
        DEFAULT_MIN_QUESTIONS_SINCE_LAST
    );

    const unmetReasons: string[] = [];
    if (hoursSinceLast < minHours) {
      unmetReasons.push(
        `only ${hoursSinceLast.toFixed(1)}h elapsed since last dream (requires >= ${minHours}h)`
      );
    }
    const activityMet =
      memoryChangesSinceLast >= minMemoryChanges ||
      questionsSinceLast >= minQuestions;
    if (!activityMet) {
      unmetReasons.push(
        `only ${memoryChangesSinceLast}/${minMemoryChanges} memory change(s) and ${questionsSinceLast}/${minQuestions} question(s)/session(s) since last dream`
      );
    }

    if (unmetReasons.length > 0) {
      return {
        shouldRun: false,
        reason: `Threshold not met: ${unmetReasons.join('; ')}. Pass force=true to override.`,
        hoursSinceLast,
        daysSinceLast,
        sessionsSinceLast,
        questionsSinceLast,
        memoryChangesSinceLast,
        inboxCount,
        inboxOrDirtyItems,
        runsInLast7Days,
        semanticQueueCount,
      };
    }

    return {
      shouldRun: true,
      triggerBranch: 'legacy-threshold',
      hoursSinceLast,
      daysSinceLast,
      sessionsSinceLast,
      questionsSinceLast,
      memoryChangesSinceLast,
      inboxCount,
      inboxOrDirtyItems,
      runsInLast7Days,
      semanticQueueCount,
    };
  }

  // Hard minimum cooldown floor (prevents burst re-triggering before OR-triggers can fire)
  const minCooldownHours = Math.max(
    0,
    options?.minCooldownHours ?? DEFAULT_RULE_DREAM_COOLDOWN_HOURS
  );
  if (hoursSinceLast < minCooldownHours) {
    return {
      shouldRun: false,
      ...(effectiveStage ? { stage: effectiveStage } : {}),
      reason: `Cooldown active: only ${hoursSinceLast.toFixed(1)}h elapsed since last dream (requires >= ${minCooldownHours}h cooldown). Pass force=true to override.`,
      hoursSinceLast,
      daysSinceLast,
      sessionsSinceLast,
      questionsSinceLast,
      memoryChangesSinceLast,
      inboxCount,
      inboxOrDirtyItems,
      runsInLast7Days,
      semanticQueueCount,
    };
  }

  // Dual-threshold incremental OR gate (Stage 1 defaults: 3d / 10 items; legacy default: 7d / 15 items)
  const minDays = Math.max(
    0,
    options?.minDaysSinceLast ??
      (effectiveStage === 'rule'
        ? DEFAULT_RULE_DREAM_MIN_DAYS
        : DEFAULT_MIN_DAYS_SINCE_LAST)
  );
  const minInboxOrDirty = Math.max(
    1,
    Math.floor(
      options?.minInboxOrDirtyItems ??
        (effectiveStage === 'rule'
          ? DEFAULT_RULE_DREAM_MIN_NEW_OR_DIRTY
          : DEFAULT_MIN_INBOX_OR_DIRTY_ITEMS)
    )
  );

  if (daysSinceLast >= minDays) {
    return {
      shouldRun: true,
      ...(effectiveStage ? { stage: effectiveStage } : {}),
      reason: `elapsed ${daysSinceLast.toFixed(1)}d >= ${minDays}d`,
      triggerBranch: 'days-threshold',
      hoursSinceLast,
      daysSinceLast,
      sessionsSinceLast,
      questionsSinceLast,
      memoryChangesSinceLast,
      inboxCount,
      inboxOrDirtyItems,
      runsInLast7Days,
      semanticQueueCount,
    };
  }

  if (inboxOrDirtyItems >= minInboxOrDirty) {
    return {
      shouldRun: true,
      ...(effectiveStage ? { stage: effectiveStage } : {}),
      reason: `new inbox/dirty items ${inboxOrDirtyItems} >= ${minInboxOrDirty} (newInbox=${inboxCount}, dirty=${memoryChangesSinceLast})`,
      triggerBranch: 'inbox-or-dirty-threshold',
      hoursSinceLast,
      daysSinceLast,
      sessionsSinceLast,
      questionsSinceLast,
      memoryChangesSinceLast,
      inboxCount,
      inboxOrDirtyItems,
      runsInLast7Days,
      semanticQueueCount,
    };
  }

  return {
    shouldRun: false,
    ...(effectiveStage ? { stage: effectiveStage } : {}),
    reason: `Threshold not met: only ${daysSinceLast.toFixed(1)}d elapsed since last dream (requires >= ${minDays}d) and only ${inboxOrDirtyItems}/${minInboxOrDirty} new inbox/dirty item(s) (newInbox=${inboxCount}, dirty=${memoryChangesSinceLast}). Pass force=true to override.`,
    hoursSinceLast,
    daysSinceLast,
    sessionsSinceLast,
    questionsSinceLast,
    memoryChangesSinceLast,
    inboxCount,
    inboxOrDirtyItems,
    runsInLast7Days,
    semanticQueueCount,
  };
}

/* ============================================================================
 * Canonical Two-Stage AutoDream Gate Evaluator (shared by Engine, turn-prefetch.mjs,
 * and dream-gate.mjs — single source of truth for Stage 1 & Stage 2 gating)
 * ============================================================================ */

export interface NormalizedAutoDreamGateConfig {
  enabled: boolean;
  inboxMaxAgeDays: number;
  model: string;
  rule: AutoDreamRuleConfig;
  agent: AutoDreamAgentConfig;
}

export interface VaultDreamActivityCounts {
  newInboxCount: number;
  observedChanges: number;
}

export interface Stage1RuleGateResult {
  due: boolean;
  reason: string;
  elapsedRuleHours: number | null;
  elapsedRuleDays: number | null;
  newInboxCount: number;
  observedChanges: number;
  recordedChanges: number;
  effectiveChanges: number;
  newOrDirtyItems: number;
}

export interface Stage2AgentGateResult {
  due: boolean;
  reason: string;
  zeroTokenMode: boolean;
  elapsedAgentHours: number | null;
  runsInLast7Days: number;
  semanticQueueCount: number;
  inboxCount: number;
  pendingSemanticOrInbox: number;
  inBackoff: boolean;
}

export interface TwoStageDreamGateInput {
  state: Partial<DreamState> | null | undefined;
  autoDreamConfig?: Partial<AutoDreamConfig> | Record<string, unknown>;
  force?: boolean;
  zeroTokenMode?: boolean;
  /** Optional pending inbox count combined with `semanticQueueCount` for Stage 2 triggering. */
  inboxCount?: number;
  /** When true (e.g. background hook spawn), initial run requires `newInbox + changes >= minNewOrDirtyItems`. */
  requireItemsOnInitialRun?: boolean;
  /** Pre-computed vault activity counts (skips `observeVaultActivity` when provided). */
  activity?: VaultDreamActivityCounts;
  /** Lazy callback invoked ONLY when Stage 1 needs on-disk mtime counts (avoids FS walk during cooldown). */
  observeVaultActivity?: (sinceMs: number) => VaultDreamActivityCounts;
  /** Skip Stage 2 evaluation when Stage 1 is already due (fast hook spawn check). */
  shortCircuitStage2WhenStage1Due?: boolean;
  now?: Date;
}

export interface TwoStageDreamGateResult {
  due: boolean;
  zeroTokenMode: boolean;
  config: NormalizedAutoDreamGateConfig;
  stage1: Stage1RuleGateResult;
  stage2: Stage2AgentGateResult;
}

/** Normalize raw `config.autoDream` JSON into canonical Stage 1 & Stage 2 gate defaults. */
export function normalizeAutoDreamGateConfig(
  rawAutoDream?: Partial<AutoDreamConfig> | Record<string, unknown>
): NormalizedAutoDreamGateConfig {
  const rawAuto =
    rawAutoDream && typeof rawAutoDream === 'object' && !Array.isArray(rawAutoDream)
      ? (rawAutoDream as Record<string, unknown>)
      : {};
  const rawRule =
    rawAuto.rule && typeof rawAuto.rule === 'object' && !Array.isArray(rawAuto.rule)
      ? (rawAuto.rule as Record<string, unknown>)
      : {};
  const rawAgent =
    rawAuto.agent && typeof rawAuto.agent === 'object' && !Array.isArray(rawAuto.agent)
      ? (rawAuto.agent as Record<string, unknown>)
      : {};

  const numGe = (v: unknown, min: number, fallback: number, floor = false): number => {
    if (typeof v === 'number' && Number.isFinite(v) && v >= min) {
      return floor ? Math.floor(v) : v;
    }
    return fallback;
  };

  const rule: AutoDreamRuleConfig = {
    enabled: typeof rawRule.enabled === 'boolean' ? rawRule.enabled : true,
    minCooldownHours: numGe(rawRule.minCooldownHours, 0, DEFAULT_RULE_DREAM_COOLDOWN_HOURS),
    minDaysSinceLast: numGe(rawRule.minDaysSinceLast, 0, DEFAULT_RULE_DREAM_MIN_DAYS),
    minNewOrDirtyItems: numGe(
      rawRule.minNewOrDirtyItems,
      1,
      DEFAULT_RULE_DREAM_MIN_NEW_OR_DIRTY,
      true
    ),
    maxBatchSize: numGe(rawRule.maxBatchSize, 1, DEFAULT_RULE_DREAM_MAX_BATCH_SIZE, true),
  };

  const model =
    typeof rawAgent.model === 'string' && rawAgent.model.trim()
      ? rawAgent.model.trim()
      : typeof rawAuto.model === 'string' && rawAuto.model.trim()
        ? rawAuto.model.trim()
        : DEFAULT_AGENT_DREAM_MODEL;

  const agent: AutoDreamAgentConfig = {
    enabled: typeof rawAgent.enabled === 'boolean' ? rawAgent.enabled : false,
    minCooldownHours: numGe(
      rawAgent.minCooldownHours,
      0,
      DEFAULT_AGENT_DREAM_COOLDOWN_HOURS
    ),
    minDaysSinceLast: numGe(rawAgent.minDaysSinceLast, 0, DEFAULT_AGENT_DREAM_MIN_DAYS),
    minSemanticItems: numGe(
      rawAgent.minSemanticItems,
      1,
      DEFAULT_AGENT_DREAM_MIN_SEMANTIC_ITEMS,
      true
    ),
    maxItemsPerRun: numGe(
      rawAgent.maxItemsPerRun,
      1,
      DEFAULT_AGENT_DREAM_MAX_ITEMS_PER_RUN,
      true
    ),
    maxRunsPerWeek: numGe(
      rawAgent.maxRunsPerWeek,
      1,
      DEFAULT_AGENT_DREAM_MAX_RUNS_PER_WEEK,
      true
    ),
    maxEstimatedTokensPerRun: numGe(
      rawAgent.maxEstimatedTokensPerRun,
      1000,
      DEFAULT_AGENT_DREAM_MAX_ESTIMATED_TOKENS,
      true
    ),
    maxConsecutiveFailures: numGe(
      rawAgent.maxConsecutiveFailures,
      1,
      DEFAULT_AGENT_DREAM_MAX_CONSECUTIVE_FAILURES,
      true
    ),
    model,
  };

  return {
    enabled: typeof rawAuto.enabled === 'boolean' ? rawAuto.enabled : true,
    inboxMaxAgeDays: numGe(rawAuto.inboxMaxAgeDays, 1, DEFAULT_INBOX_TTL_DAYS, true),
    model,
    rule,
    agent,
  };
}

function countMarkdownFilesModifiedSinceSync(
  dirPath: string,
  sinceMs: number
): number {
  if (!existsSync(dirPath)) return 0;
  let count = 0;
  const hasSince = Number.isFinite(sinceMs);
  const stack = [dirPath];
  while (stack.length > 0) {
    const current = stack.pop()!;
    let entries;
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.') || entry.name.endsWith('.tmp')) continue;
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
      } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.md')) {
        if (!hasSince) {
          count += 1;
        } else {
          try {
            const st = statSync(full);
            if (st.mtimeMs > sinceMs) {
              count += 1;
            }
          } catch {
            // Skip transiently vanished file
          }
        }
      }
    }
  }
  return count;
}

/**
 * Synchronously count incremental new `inbox/*.md` files and modified
 * `memories/*.md` + `sources/*.md` files (`mtimeMs > sinceMs`) for ghost-loop-free
 * AutoDream gate evaluation.
 */
export function countVaultDreamActivitySync(
  vaultDir: string,
  sinceMs: number
): VaultDreamActivityCounts {
  const newInboxCount = countMarkdownFilesModifiedSinceSync(
    path.join(vaultDir, 'inbox'),
    sinceMs
  );
  const observedChanges =
    countMarkdownFilesModifiedSinceSync(path.join(vaultDir, 'memories'), sinceMs) +
    countMarkdownFilesModifiedSinceSync(path.join(vaultDir, 'sources'), sinceMs);
  return { newInboxCount, observedChanges };
}

/** Evaluate Stage 1 (0-Token deterministic Rule Dream) gate canonically. */
export function evaluateStage1RuleGate(
  state: Partial<DreamState> | null | undefined,
  cfg: NormalizedAutoDreamGateConfig,
  options?: {
    force?: boolean;
    requireItemsOnInitialRun?: boolean;
    activity?: VaultDreamActivityCounts;
    observeVaultActivity?: (sinceMs: number) => VaultDreamActivityCounts;
    now?: Date;
  }
): Stage1RuleGateResult {
  const safeState = state ?? {};
  const now = options?.now ?? new Date();
  const nowMs = now.getTime();
  const force = options?.force === true;

  const lastRuleStr = safeState.lastRuleDreamAt || safeState.lastDreamAt;
  const lastRuleMs =
    typeof lastRuleStr === 'string' ? Date.parse(lastRuleStr) : Number.NaN;
  const hasLastRule = Number.isFinite(lastRuleMs);
  const elapsedRuleHours = hasLastRule
    ? Math.max(0, (nowMs - lastRuleMs) / 3_600_000)
    : Number.POSITIVE_INFINITY;
  const elapsedRuleDays = hasLastRule
    ? elapsedRuleHours / 24
    : Number.POSITIVE_INFINITY;

  const recordedChanges = toNonNegativeInt(
    safeState.memoryChangesSinceLastDream,
    0
  );

  let newInboxCount = options?.activity?.newInboxCount ?? 0;
  let observedChanges = options?.activity?.observedChanges ?? 0;
  let activityResolved = options?.activity !== undefined;
  const ensureActivity = (): void => {
    if (activityResolved) return;
    activityResolved = true;
    if (options?.observeVaultActivity) {
      const counts = options.observeVaultActivity(
        hasLastRule ? lastRuleMs : Number.NaN
      );
      newInboxCount = toNonNegativeInt(counts.newInboxCount, 0);
      observedChanges = toNonNegativeInt(counts.observedChanges, 0);
    }
  };

  let due = false;
  let reason = '';

  if (!force && (!cfg.enabled || !cfg.rule.enabled)) {
    due = false;
    reason = !cfg.enabled
      ? 'disabled: autoDream.enabled is false'
      : 'disabled: autoDream.rule.enabled is false';
  } else if (force) {
    due = true;
    reason = 'forced via --force';
  } else if (!hasLastRule) {
    if (options?.requireItemsOnInitialRun) {
      if (recordedChanges >= cfg.rule.minNewOrDirtyItems) {
        due = true;
        reason = `initial-run: recorded changes ${recordedChanges} >= ${cfg.rule.minNewOrDirtyItems}`;
      } else {
        ensureActivity();
        const initialTotal = newInboxCount + Math.max(recordedChanges, observedChanges);
        due = initialTotal >= cfg.rule.minNewOrDirtyItems;
        reason = due
          ? `initial-run: accumulated items ${initialTotal} >= ${cfg.rule.minNewOrDirtyItems}`
          : `initial-run: waiting for ${initialTotal}/${cfg.rule.minNewOrDirtyItems} items`;
      }
    } else {
      due = true;
      reason = 'initial-run: no previous Rule Dream recorded';
    }
  } else if (elapsedRuleHours < cfg.rule.minCooldownHours) {
    due = false;
    reason = `cooldown: elapsed ${elapsedRuleHours.toFixed(1)}h < ${cfg.rule.minCooldownHours}h`;
  } else if (elapsedRuleDays >= cfg.rule.minDaysSinceLast) {
    due = true;
    reason = `due: elapsed ${elapsedRuleDays.toFixed(1)}d >= ${cfg.rule.minDaysSinceLast}d`;
  } else {
    ensureActivity();
    const effectiveChangesNow = Math.max(recordedChanges, observedChanges);
    const totalNow = newInboxCount + effectiveChangesNow;
    if (totalNow >= cfg.rule.minNewOrDirtyItems) {
      due = true;
      reason = `due: newInbox/dirty ${totalNow} >= ${cfg.rule.minNewOrDirtyItems} (newInbox=${newInboxCount}, dirty=${effectiveChangesNow})`;
    } else {
      due = false;
      reason = `skipped: elapsed ${elapsedRuleDays.toFixed(1)}d < ${cfg.rule.minDaysSinceLast}d and newInbox/dirty ${totalNow} < ${cfg.rule.minNewOrDirtyItems}`;
    }
  }

  const effectiveChanges = Math.max(recordedChanges, observedChanges);
  const newOrDirtyItems = newInboxCount + effectiveChanges;

  return {
    due,
    reason,
    elapsedRuleHours: Number.isFinite(elapsedRuleHours)
      ? Number(elapsedRuleHours.toFixed(2))
      : null,
    elapsedRuleDays: Number.isFinite(elapsedRuleDays)
      ? Number(elapsedRuleDays.toFixed(2))
      : null,
    newInboxCount,
    observedChanges,
    recordedChanges,
    effectiveChanges,
    newOrDirtyItems,
  };
}

/** Evaluate Stage 2 (opt-in Agent/LLM semantic consolidation) gate canonically. */
export function evaluateStage2AgentGate(
  state: Partial<DreamState> | null | undefined,
  cfg: NormalizedAutoDreamGateConfig,
  options?: {
    force?: boolean;
    zeroTokenMode?: boolean;
    inboxCount?: number;
    now?: Date;
  }
): Stage2AgentGateResult {
  const safeState = state ?? {};
  const now = options?.now ?? new Date();
  const nowMs = now.getTime();
  const force = options?.force === true;
  const zeroTokenMode =
    options?.zeroTokenMode !== undefined
      ? options.zeroTokenMode
      : isZeroTokenModeEnabled();

  const lastAgentMs =
    typeof safeState.lastAgentDreamAt === 'string'
      ? Date.parse(safeState.lastAgentDreamAt)
      : Number.NaN;
  const hasLastAgent = Number.isFinite(lastAgentMs);
  const elapsedAgentHours = hasLastAgent
    ? Math.max(0, (nowMs - lastAgentMs) / 3_600_000)
    : Number.POSITIVE_INFINITY;

  const runsInLast7Days = countRunsInLast7Days(safeState.agentRunTimestamps, now);
  const queueLen = Array.isArray(safeState.lastSemanticQueue)
    ? safeState.lastSemanticQueue.length
    : 0;
  const semanticQueueCount = Math.max(
    queueLen,
    toNonNegativeInt(safeState.lastSemanticQueueCount, 0)
  );
  const inboxCount = toNonNegativeInt(options?.inboxCount, 0);
  const pendingSemanticOrInbox = semanticQueueCount + inboxCount;
  const backoffMs =
    typeof safeState.agentBackoffUntil === 'string'
      ? Date.parse(safeState.agentBackoffUntil)
      : Number.NaN;
  const inBackoff = Number.isFinite(backoffMs) && nowMs < backoffMs;

  let due = false;
  let reason = '';

  if (zeroTokenMode) {
    due = false;
    reason = 'blocked: MEMLOOM_ZERO_TOKEN_MODE is active (0-token kill switch)';
  } else if (!cfg.enabled || !cfg.agent.enabled) {
    due = false;
    reason = !cfg.enabled
      ? 'disabled: autoDream.enabled is false'
      : 'disabled: autoDream.agent.enabled is false';
  } else if (force) {
    due = true;
    reason = 'forced via --force';
  } else if (safeState.agentCircuitBroken) {
    due = false;
    reason = `circuit-broken: ${safeState.agentCircuitBrokenReason || 'repeated Agent Dream failures'}`;
  } else if (inBackoff) {
    due = false;
    reason = `backoff: retry delayed until ${safeState.agentBackoffUntil}`;
  } else if (runsInLast7Days >= cfg.agent.maxRunsPerWeek) {
    due = false;
    reason = `weekly-cap: ${runsInLast7Days}/${cfg.agent.maxRunsPerWeek} Agent Dream run(s) in last 7 days`;
  } else if (hasLastAgent && elapsedAgentHours < cfg.agent.minCooldownHours) {
    due = false;
    reason = `cooldown: elapsed ${elapsedAgentHours.toFixed(1)}h < ${cfg.agent.minCooldownHours}h`;
  } else if (pendingSemanticOrInbox < cfg.agent.minSemanticItems) {
    due = false;
    reason =
      inboxCount > 0
        ? `insufficient-semantic-queue: ${pendingSemanticOrInbox}/${cfg.agent.minSemanticItems} candidate(s) (semantic=${semanticQueueCount}, inbox=${inboxCount})`
        : `insufficient-semantic-queue: ${semanticQueueCount}/${cfg.agent.minSemanticItems} candidate(s)`;
  } else {
    due = true;
    reason =
      inboxCount > 0
        ? `due: ${pendingSemanticOrInbox} >= ${cfg.agent.minSemanticItems} pending items ready (semantic=${semanticQueueCount}, inbox=${inboxCount})`
        : `due: ${semanticQueueCount} >= ${cfg.agent.minSemanticItems} semantic candidates ready`;
  }

  return {
    due,
    reason,
    zeroTokenMode,
    elapsedAgentHours: Number.isFinite(elapsedAgentHours)
      ? Number(elapsedAgentHours.toFixed(2))
      : null,
    runsInLast7Days,
    semanticQueueCount,
    inboxCount,
    pendingSemanticOrInbox,
    inBackoff,
  };
}

/**
 * Canonical single-source-of-truth two-stage AutoDream gate evaluator consumed by
 * `turn-prefetch.mjs`, `dream-gate.mjs`, and `MemLoomEngine`.
 */
export function evaluateTwoStageDreamGate(
  input: TwoStageDreamGateInput
): TwoStageDreamGateResult {
  const now = input.now ?? new Date();
  const zeroTokenMode =
    input.zeroTokenMode !== undefined
      ? input.zeroTokenMode
      : isZeroTokenModeEnabled();
  const config = normalizeAutoDreamGateConfig(input.autoDreamConfig);

  const stage1 = evaluateStage1RuleGate(input.state, config, {
    force: input.force,
    requireItemsOnInitialRun: input.requireItemsOnInitialRun,
    activity: input.activity,
    observeVaultActivity: input.observeVaultActivity,
    now,
  });

  const inboxCount = toNonNegativeInt(input.inboxCount, 0);
  const semanticQueueCount = Math.max(
    Array.isArray(input.state?.lastSemanticQueue)
      ? input.state.lastSemanticQueue.length
      : 0,
    toNonNegativeInt(input.state?.lastSemanticQueueCount, 0)
  );
  const stage2: Stage2AgentGateResult =
    input.shortCircuitStage2WhenStage1Due && stage1.due
      ? {
          due: false,
          reason: 'deferred: stage1 due first',
          zeroTokenMode,
          elapsedAgentHours: null,
          runsInLast7Days: countRunsInLast7Days(input.state?.agentRunTimestamps, now),
          semanticQueueCount,
          inboxCount,
          pendingSemanticOrInbox: semanticQueueCount + inboxCount,
          inBackoff: false,
        }
      : evaluateStage2AgentGate(input.state, config, {
          force: input.force,
          zeroTokenMode,
          inboxCount,
          now,
        });

  return {
    due: stage1.due || stage2.due,
    zeroTokenMode,
    config,
    stage1,
    stage2,
  };
}
