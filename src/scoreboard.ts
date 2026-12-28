import { promises as fs } from 'node:fs';
import path from 'node:path';
import { resolveVaultPaths } from './config.js';
import { detectMemoryHygieneIssues } from './dream/index.js';
import type { ScoreboardMemoryMetricRow } from './index/sqlite-index.js';
import type {
  DreamAuditRunDetail,
  DreamCircuitStatus,
  DreamRunRecord,
  MemoryEntry,
  ScoreboardDeductionItem,
  ScoreboardDimensionScore,
  ScoreboardGoldenEvalSummary,
  ScoreboardMemoryRow,
  ScoreboardPrefetchSummary,
  ScoreboardTrendPoint,
  VaultScoreboard,
} from './types.js';
import { atomicWriteFile } from './vault/index.js';

export const SCOREBOARD_HISTORY_MAX_ENTRIES = 30;
export const SCOREBOARD_TREND_MAX_POINTS = 7;

export const PSEUDO_SCOPES = new Set([
  'project:app',
  'project:daemon',
  'project:scripts',
]);

export const STALE_90D_TYPES = new Set(['decision', 'lesson', 'fact']);
const MS_PER_DAY = 86_400_000;
const DIRTY_TITLE_PREFIX_RE = /^[-*•]\s+/;
const GENERIC_TRUNCATED_RE = /<truncated/i;

export interface ScoreboardHistorySnapshot {
  ranAt: string;
  score: number;
}

export interface ComputeVaultScoreboardInput {
  memories: ScoreboardMemoryMetricRow[];
  /** Optional map of memoryId -> content (or full MemoryEntry) for hygiene inspection. */
  entryContentById?: Map<string, string>;
  /** Optional map of memoryId -> MemoryEntry for fallback reviewKind / content checks. */
  vaultEntriesById?: Map<string, MemoryEntry>;
  prefetch: ScoreboardPrefetchSummary;
  dreamHistory: DreamRunRecord[];
  dreamAuditRuns: DreamAuditRunDetail[];
  circuit: DreamCircuitStatus;
  memoryMdLines: number;
  memoryMdBytes: number;
  maxIndexLines: number;
  maxIndexBytes: number;
  maxEstimatedTokensPerRun?: number;
  history: ScoreboardHistorySnapshot[];
  goldenEval: ScoreboardGoldenEvalSummary;
  now?: Date;
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function formatTrendLabel(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) {
    return iso.slice(5, 10) || iso;
  }
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(d.getUTCDate()).padStart(2, '0');
  return `${mm}-${dd}`;
}

export function resolveScoreboardHistoryPath(vaultPath: string): string {
  return path.join(resolveVaultPaths(vaultPath).metaDir, 'scoreboard-history.json');
}

export function resolveLatestGoldenEvalPath(vaultPath: string): string {
  return path.join(resolveVaultPaths(vaultPath).metaDir, 'eval-latest.json');
}

/** Load persisted scoreboard history snapshots (oldest -> newest). */
export async function loadScoreboardHistory(
  vaultPath: string
): Promise<ScoreboardHistorySnapshot[]> {
  const filePath = resolveScoreboardHistoryPath(vaultPath);
  try {
    const raw = await fs.readFile(filePath, 'utf8');
    const parsed = JSON.parse(raw) as unknown;
    const list = Array.isArray(parsed)
      ? parsed
      : parsed &&
          typeof parsed === 'object' &&
          Array.isArray((parsed as { snapshots?: unknown }).snapshots)
        ? (parsed as { snapshots: unknown[] }).snapshots
        : [];
    const cleaned: ScoreboardHistorySnapshot[] = [];
    for (const item of list) {
      if (!item || typeof item !== 'object') continue;
      const obj = item as Record<string, unknown>;
      const ranAt = typeof obj.ranAt === 'string' ? obj.ranAt.trim() : '';
      const score =
        typeof obj.score === 'number' && Number.isFinite(obj.score)
          ? clamp(Math.round(obj.score), 0, 100)
          : null;
      if (ranAt && score !== null) {
        cleaned.push({ ranAt, score });
      }
    }
    return cleaned.slice(-SCOREBOARD_HISTORY_MAX_ENTRIES);
  } catch {
    return [];
  }
}

/** Atomically append a scoreboard snapshot to `<vault>/.memloom/scoreboard-history.json` (cap 30). */
export async function appendScoreboardSnapshot(
  vaultPath: string,
  snapshot: ScoreboardHistorySnapshot
): Promise<ScoreboardHistorySnapshot[]> {
  const existing = await loadScoreboardHistory(vaultPath);
  const next: ScoreboardHistorySnapshot[] = [
    ...existing,
    {
      ranAt: snapshot.ranAt,
      score: clamp(Math.round(snapshot.score), 0, 100),
    },
  ].slice(-SCOREBOARD_HISTORY_MAX_ENTRIES);

  const filePath = resolveScoreboardHistoryPath(vaultPath);
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await atomicWriteFile(filePath, `${JSON.stringify(next, null, 2)}\n`);
  return next;
}

/** Load the latest persisted Golden Eval summary from `<vault>/.memloom/eval-latest.json`. */
export async function loadLatestGoldenEval(
  vaultPath: string
): Promise<ScoreboardGoldenEvalSummary> {
  const filePath = resolveLatestGoldenEvalPath(vaultPath);
  try {
    const raw = await fs.readFile(filePath, 'utf8');
    const parsed = JSON.parse(raw) as Partial<ScoreboardGoldenEvalSummary> | null;
    if (!parsed || typeof parsed !== 'object' || parsed.available !== true) {
      return { available: false };
    }
    const summary: ScoreboardGoldenEvalSummary = { available: true };
    if (typeof parsed.recallAt3 === 'number' && Number.isFinite(parsed.recallAt3)) {
      summary.recallAt3 = clamp(round1(parsed.recallAt3), 0, 100);
    }
    if (typeof parsed.mrr === 'number' && Number.isFinite(parsed.mrr)) {
      summary.mrr = clamp(Math.round(parsed.mrr * 1000) / 1000, 0, 1);
    }
    if (typeof parsed.anchorHit === 'number' && Number.isFinite(parsed.anchorHit)) {
      summary.anchorHit = clamp(round1(parsed.anchorHit), 0, 100);
    }
    if (
      typeof parsed.crossScopeZeroLeak === 'number' &&
      Number.isFinite(parsed.crossScopeZeroLeak)
    ) {
      summary.crossScopeZeroLeak = clamp(round1(parsed.crossScopeZeroLeak), 0, 100);
    }
    if (typeof parsed.totalCases === 'number' && Number.isFinite(parsed.totalCases)) {
      summary.totalCases = Math.max(0, Math.round(parsed.totalCases));
    }
    if (typeof parsed.ranAt === 'string' && parsed.ranAt.trim().length > 0) {
      summary.ranAt = parsed.ranAt.trim();
    }
    return summary;
  } catch {
    return { available: false };
  }
}

/** Atomically persist the latest Golden Eval summary to `<vault>/.memloom/eval-latest.json`. */
export async function saveLatestGoldenEval(
  vaultPath: string,
  summary: ScoreboardGoldenEvalSummary
): Promise<ScoreboardGoldenEvalSummary> {
  const filePath = resolveLatestGoldenEvalPath(vaultPath);
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await atomicWriteFile(filePath, `${JSON.stringify(summary, null, 2)}\n`);
  return summary;
}

/**
 * Determine whether a non-exempt active memory (`decision`/`lesson`/`fact`, not pinned)
 * is stale (> 90 days old with zero hits/accesses in the last 90 days).
 */
export function isMemoryStale90d(
  row: Pick<
    ScoreboardMemoryMetricRow,
    'type' | 'status' | 'pinned' | 'createdAt' | 'updatedAt' | 'lastAccessedAt' | 'hitCount' | 'accessCount'
  >,
  nowMs: number
): boolean {
  if (row.status !== 'active' || row.pinned || !STALE_90D_TYPES.has(row.type)) {
    return false;
  }
  const cutoffMs = nowMs - 90 * MS_PER_DAY;
  const createdMs = Date.parse(row.createdAt);
  const updatedMs = Date.parse(row.updatedAt);
  const ageAnchorMs = Math.max(
    Number.isFinite(createdMs) ? createdMs : -Infinity,
    Number.isFinite(updatedMs) ? updatedMs : -Infinity
  );
  if (!Number.isFinite(ageAnchorMs) || ageAnchorMs > cutoffMs) {
    return false;
  }
  const lastAccMs = row.lastAccessedAt ? Date.parse(row.lastAccessedAt) : Number.NaN;
  const hadRecentRecall =
    (row.hitCount > 0 || row.accessCount > 0) &&
    Number.isFinite(lastAccMs) &&
    lastAccMs >= cutoffMs;
  return !hadRecentRecall;
}

function toMemoryRow(row: ScoreboardMemoryMetricRow): ScoreboardMemoryRow {
  const injected = Math.max(0, row.prefetchCount);
  const expanded = Math.min(injected, Math.max(0, row.adoptedCount));
  const adoptionRate =
    injected > 0 ? clamp(round1((expanded / injected) * 100), 0, 100) : 0;
  return {
    id: row.id,
    title: row.title,
    scope: row.scope,
    injected,
    expanded,
    adoptionRate,
    pinned: row.pinned,
    needsReview: row.needsReview,
  };
}

/**
 * Pure deterministic computation of the 4-dimension `VaultScoreboard`:
 * - `cleanliness` (0..30): hygiene clean ratio (12) + zero pseudo-scope (8) + rich keywords >=4 (10)
 * - `trust` (0..25): Gemini/LLM non-undo rate (18) + circuit health (7)
 * - `activity` (0..25): MEMORY.md headroom (8) + zero hard conflicts (7) + 90d freshness (10)
 * - `efficiency` (0..20): Stage 1 0-token share & Stage 2 budget (10) + low-waste prefetch (10)
 */
export function computeVaultScoreboard(
  input: ComputeVaultScoreboardInput
): VaultScoreboard {
  const nowDate = input.now ?? new Date();
  const nowMs = nowDate.getTime();
  const computedAt = nowDate.toISOString();

  const activeMemories = input.memories.filter((m) => m.status === 'active');
  const activeCount = activeMemories.length;

  const scopeSet = new Set<string>(['global']);
  for (const m of activeMemories) {
    if (m.scope.trim()) scopeSet.add(m.scope.trim());
  }
  const scopes = Array.from(scopeSet).sort((a, b) => {
    if (a === 'global') return -1;
    if (b === 'global') return 1;
    return a.localeCompare(b);
  });

  const deductions: ScoreboardDeductionItem[] = [];

  // ---------------------------------------------------------------------------
  // 1. Cleanliness (0..30): hygiene (12) + zero pseudo-scope (8) + keywords (10)
  // ---------------------------------------------------------------------------
  const hygieneDirtyIds: string[] = [];
  const pseudoScopeIds: string[] = [];
  const sparseKeywordIds: string[] = [];

  for (const m of activeMemories) {
    const content =
      input.entryContentById?.get(m.id) ??
      input.vaultEntriesById?.get(m.id)?.content ??
      '';
    const hasDirtyTitle = DIRTY_TITLE_PREFIX_RE.test(m.title.trim());
    const hygiene = detectMemoryHygieneIssues(content);
    const hasDeadLink = hygiene.deadFileLinks.length > 0;
    const hasTruncated =
      hygiene.truncatedMarkers.length > 0 || GENERIC_TRUNCATED_RE.test(content);
    if (hasDirtyTitle || hasDeadLink || hasTruncated) {
      hygieneDirtyIds.push(m.id);
    }

    if (PSEUDO_SCOPES.has(m.scope.trim().toLowerCase())) {
      pseudoScopeIds.push(m.id);
    }

    if (m.keywords.length < 4) {
      sparseKeywordIds.push(m.id);
    }
  }

  const hygieneScore =
    activeCount === 0
      ? 12
      : Math.round(12 * ((activeCount - hygieneDirtyIds.length) / activeCount));
  const pseudoScopeScore =
    activeCount === 0
      ? 8
      : Math.round(8 * ((activeCount - pseudoScopeIds.length) / activeCount));
  const keywordScore =
    activeCount === 0
      ? 10
      : Math.round(10 * ((activeCount - sparseKeywordIds.length) / activeCount));
  const cleanlinessScore = clamp(
    hygieneScore + pseudoScopeScore + keywordScore,
    0,
    30
  );

  if (hygieneScore < 12) {
    deductions.push({
      id: 'cleanliness-hygiene',
      category: 'cleanliness',
      title: 'Hygiene issues in active memories',
      symptom: `${hygieneDirtyIds.length} active item(s) have dead file:// links, <truncated> markers, or dirty "- " title prefixes`,
      gain: 12 - hygieneScore,
      scope: 'global',
      actionKind: 'review_conflicts',
      memoryIds: hygieneDirtyIds.slice(0, 20),
    });
  }
  if (pseudoScopeScore < 8) {
    deductions.push({
      id: 'cleanliness-pseudo-scope',
      category: 'cleanliness',
      title: 'Pseudo-scopes detected',
      symptom: `${pseudoScopeIds.length} active item(s) use legacy pseudo-scopes (project:app/daemon/scripts)`,
      gain: 8 - pseudoScopeScore,
      scope: 'global',
      actionKind: 'review_conflicts',
      memoryIds: pseudoScopeIds.slice(0, 20),
    });
  }
  if (keywordScore < 10) {
    deductions.push({
      id: 'cleanliness-keywords',
      category: 'cleanliness',
      title: 'Sparse trigger keywords',
      symptom: `${sparseKeywordIds.length}/${activeCount} active item(s) have fewer than 4 bilingual trigger keywords`,
      gain: 10 - keywordScore,
      scope: 'global',
      actionKind: 'enrich_keywords',
      memoryIds: sparseKeywordIds.slice(0, 20),
    });
  }

  // ---------------------------------------------------------------------------
  // 2. Trust (0..25): Gemini/LLM non-undo rate (18) + circuit health (7)
  // ---------------------------------------------------------------------------
  let totalAutoChanges = 0;
  let undoneAutoChanges = 0;
  for (const run of input.dreamAuditRuns) {
    if (run.mode !== 'helium' && run.mode !== 'llm') continue;
    for (const ch of run.changes) {
      if (ch.kind === 'wiki') continue;
      totalAutoChanges += 1;
      if (ch.restored === true) {
        undoneAutoChanges += 1;
      }
    }
  }

  const nonUndoScore =
    totalAutoChanges === 0
      ? 18
      : Math.round(18 * ((totalAutoChanges - undoneAutoChanges) / totalAutoChanges));

  const backoffMs = input.circuit.agentBackoffUntil
    ? Date.parse(input.circuit.agentBackoffUntil)
    : Number.NaN;
  const inBackoff = Number.isFinite(backoffMs) && nowMs < backoffMs;
  const circuitScore = input.circuit.agentCircuitBroken
    ? 0
    : inBackoff
      ? 3
      : 7;
  const trustScore = clamp(nonUndoScore + circuitScore, 0, 25);

  if (nonUndoScore < 18) {
    deductions.push({
      id: 'trust-auto-undo',
      category: 'trust',
      title: 'Automated Dream edits were undone',
      symptom: `${undoneAutoChanges}/${totalAutoChanges} automated Gemini/LLM change(s) required manual undo`,
      gain: 18 - nonUndoScore,
      scope: 'global',
      actionKind: 'review_conflicts',
    });
  }
  if (circuitScore < 7) {
    deductions.push({
      id: 'trust-circuit',
      category: 'trust',
      title: input.circuit.agentCircuitBroken
        ? 'Stage 2 Agent Dream circuit broken'
        : 'Stage 2 Agent Dream in backoff',
      symptom: input.circuit.agentCircuitBroken
        ? input.circuit.agentCircuitBrokenReason ??
          `Tripped after ${input.circuit.consecutiveAgentFailures} consecutive failures`
        : `Retry delayed until ${input.circuit.agentBackoffUntil ?? 'later'}`,
      gain: 7 - circuitScore,
      scope: 'global',
      actionKind: 'reset_circuit',
    });
  }

  // ---------------------------------------------------------------------------
  // 3. Activity (0..25): MEMORY.md cap (8) + zero conflicts (7) + 90d fresh (10)
  // ---------------------------------------------------------------------------
  const lineRatio =
    input.maxIndexLines > 0 ? input.memoryMdLines / input.maxIndexLines : 0;
  const byteRatio =
    input.maxIndexBytes > 0 ? input.memoryMdBytes / input.maxIndexBytes : 0;
  const capRatio = Math.max(lineRatio, byteRatio);
  const memoryMdScore =
    capRatio >= 1.0 ? 0 : capRatio > 0.95 ? 2 : capRatio >= 0.85 ? 4 : 8;

  const conflictIds: string[] = [];
  const staleEligibleIds: string[] = [];
  const stale90dIds: string[] = [];
  for (const m of activeMemories) {
    const effectiveReviewKind =
      m.reviewKind ?? input.vaultEntriesById?.get(m.id)?.reviewKind;
    if (effectiveReviewKind === 'conflict') {
      conflictIds.push(m.id);
    }
    if (!m.pinned && STALE_90D_TYPES.has(m.type)) {
      staleEligibleIds.push(m.id);
      if (isMemoryStale90d(m, nowMs)) {
        stale90dIds.push(m.id);
      }
    }
  }

  const conflictScore = Math.max(0, 7 - conflictIds.length * 2);
  const freshnessScore =
    staleEligibleIds.length === 0
      ? 10
      : Math.round(
          10 * ((staleEligibleIds.length - stale90dIds.length) / staleEligibleIds.length)
        );
  const activityScore = clamp(
    memoryMdScore + conflictScore + freshnessScore,
    0,
    25
  );

  if (memoryMdScore < 8) {
    deductions.push({
      id: 'activity-memory-md-cap',
      category: 'activity',
      title: 'MEMORY.md nearing capacity',
      symptom: `MEMORY.md is at ${Math.round(capRatio * 100)}% of cap (${input.memoryMdLines}/${input.maxIndexLines} lines, ${input.memoryMdBytes}/${input.maxIndexBytes} bytes)`,
      gain: 8 - memoryMdScore,
      scope: 'global',
      actionKind: 'compress_memory_md',
    });
  }
  if (conflictScore < 7) {
    deductions.push({
      id: 'activity-hard-conflicts',
      category: 'activity',
      title: 'Unresolved hard conflicts',
      symptom: `${conflictIds.length} active memory item(s) flagged with reviewKind="conflict"`,
      gain: 7 - conflictScore,
      scope: 'global',
      actionKind: 'review_conflicts',
      memoryIds: conflictIds.slice(0, 20),
    });
  }
  if (freshnessScore < 10) {
    deductions.push({
      id: 'activity-stale-90d',
      category: 'activity',
      title: '90-day zero-hit memories',
      symptom: `${stale90dIds.length}/${staleEligibleIds.length} non-exempt decision/lesson/fact item(s) have no hit in 90 days`,
      gain: 10 - freshnessScore,
      scope: 'global',
      actionKind: 'flag_stale_90d',
      memoryIds: stale90dIds.slice(0, 20),
    });
  }

  // ---------------------------------------------------------------------------
  // 4. Efficiency (0..20): Stage 1/2 budget (10) + low-waste prefetch (10)
  // ---------------------------------------------------------------------------
  const maxTokensPerRun = Math.max(1_000, input.maxEstimatedTokensPerRun ?? 30_000);
  const stageRuns = input.dreamHistory.filter(
    (r) => r.mode === 'rule' || r.mode === 'helium' || r.mode === 'llm'
  );
  let stageBudgetScore = 10;
  let overBudgetCount = 0;
  let zeroTokenShare = 1;
  if (stageRuns.length > 0) {
    const zeroTokenRuns = stageRuns.filter(
      (r) => r.mode === 'rule' || (r.estimatedTotalTokens ?? 0) === 0
    ).length;
    const stage2Runs = stageRuns.filter(
      (r) => r.mode === 'helium' || r.mode === 'llm'
    );
    zeroTokenShare = zeroTokenRuns / stageRuns.length;
    const sharePts =
      stage2Runs.length === 0 || zeroTokenShare >= 0.5
        ? 5
        : Math.round(5 * (zeroTokenShare / 0.5));
    overBudgetCount = stage2Runs.filter(
      (r) => (r.estimatedTotalTokens ?? 0) > maxTokensPerRun
    ).length;
    const compliancePts = Math.max(0, 5 - overBudgetCount * 2);
    stageBudgetScore = clamp(sharePts + compliancePts, 0, 10);
  }

  const highWasteIds: string[] = [];
  for (const m of activeMemories) {
    if (m.prefetchCount >= 5 && m.adoptedCount === 0) {
      highWasteIds.push(m.id);
    }
  }
  const lowWasteScore = Math.max(0, 10 - highWasteIds.length * 2);
  const efficiencyScore = clamp(stageBudgetScore + lowWasteScore, 0, 20);

  if (stageBudgetScore < 10) {
    deductions.push({
      id: 'efficiency-dream-budget',
      category: 'efficiency',
      title: 'Dream Stage 1/2 budget efficiency',
      symptom:
        overBudgetCount > 0
          ? `${overBudgetCount} Stage 2 run(s) exceeded ${maxTokensPerRun} tokens; Stage 1 0-token share is ${Math.round(zeroTokenShare * 100)}%`
          : `Stage 1 0-token share is ${Math.round(zeroTokenShare * 100)}% (target >= 50%)`,
      gain: 10 - stageBudgetScore,
      scope: 'global',
      actionKind: 'compress_memory_md',
    });
  }
  if (lowWasteScore < 10) {
    deductions.push({
      id: 'efficiency-prefetch-waste',
      category: 'efficiency',
      title: 'High-waste prefetch memories',
      symptom: `${highWasteIds.length} active memory item(s) injected >= 5 times with 0 adoptions`,
      gain: 10 - lowWasteScore,
      scope: 'global',
      actionKind: 'bound_waste',
      memoryIds: highWasteIds.slice(0, 20),
    });
  }

  // Sort deductions by largest gain first
  deductions.sort((a, b) => b.gain - a.gain || a.id.localeCompare(b.id));

  const dimensions: ScoreboardDimensionScore[] = [
    {
      key: 'cleanliness',
      score: cleanlinessScore,
      maxScore: 30,
      hint: `${hygieneDirtyIds.length} hygiene, ${pseudoScopeIds.length} pseudo-scope, ${sparseKeywordIds.length} sparse kw`,
    },
    {
      key: 'trust',
      score: trustScore,
      maxScore: 25,
      hint:
        totalAutoChanges === 0
          ? `0 auto edits yet; circuit ${input.circuit.agentCircuitBroken ? 'broken' : inBackoff ? 'backoff' : 'healthy'}`
          : `${totalAutoChanges - undoneAutoChanges}/${totalAutoChanges} kept; circuit ${input.circuit.agentCircuitBroken ? 'broken' : inBackoff ? 'backoff' : 'healthy'}`,
    },
    {
      key: 'activity',
      score: activityScore,
      maxScore: 25,
      hint: `MEMORY.md ${Math.round(capRatio * 100)}%, ${conflictIds.length} conflict, ${stale90dIds.length} stale 90d`,
    },
    {
      key: 'efficiency',
      score: efficiencyScore,
      maxScore: 20,
      hint: `0-tok share ${Math.round(zeroTokenShare * 100)}%, ${highWasteIds.length} high-waste`,
    },
  ];

  const totalScore = clamp(
    cleanlinessScore + trustScore + activityScore + efficiencyScore,
    0,
    100
  );

  // Trend (oldest -> current, up to 7 points)
  const historyPoints: ScoreboardTrendPoint[] = input.history
    .slice(-(SCOREBOARD_TREND_MAX_POINTS - 1))
    .map((pt) => ({
      ranAt: pt.ranAt,
      label: formatTrendLabel(pt.ranAt),
      score: clamp(Math.round(pt.score), 0, 100),
    }));
  const previousPoint =
    input.history.length > 0 ? input.history[input.history.length - 1]! : null;
  const deltaFromPrevious = previousPoint ? totalScore - Math.round(previousPoint.score) : 0;

  const trend: ScoreboardTrendPoint[] = [
    ...historyPoints,
    { ranAt: computedAt, label: 'Now', score: totalScore },
  ].slice(-SCOREBOARD_TREND_MAX_POINTS);

  // Top 10 waste (injected >= 3, lowest adoptionRate then highest injected)
  const wasteTop = activeMemories
    .filter((m) => m.prefetchCount >= 3)
    .map(toMemoryRow)
    .sort((a, b) => a.adoptionRate - b.adoptionRate || b.injected - a.injected || a.id.localeCompare(b.id))
    .slice(0, 10);

  // Top 10 aces (expanded > 0 || hitCount > 0, highest expanded then adoptionRate then hitCount)
  const aceTop = activeMemories
    .filter((m) => m.adoptedCount > 0 || m.hitCount > 0)
    .map((m) => ({ row: toMemoryRow(m), hitCount: m.hitCount }))
    .sort(
      (a, b) =>
        b.row.expanded - a.row.expanded ||
        b.row.adoptionRate - a.row.adoptionRate ||
        b.hitCount - a.hitCount ||
        a.row.id.localeCompare(b.row.id)
    )
    .slice(0, 10)
    .map((item) => item.row);

  return {
    computedAt,
    totalScore,
    deltaFromPrevious,
    dimensions,
    trend,
    goldenEval: input.goldenEval,
    prefetch: input.prefetch,
    deductions,
    wasteTop,
    aceTop,
    scopes,
  };
}
