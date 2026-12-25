import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MemLoomEngine } from '../../src/service.js';
import type { EmbeddingProvider } from '../../src/types.js';
import {
  EVAL_CASES,
  EVAL_CORPUS,
  EVAL_DIMENSIONS,
  EVAL_DIMENSION_LABELS,
  EVAL_NOW,
  EVAL_SUPERSEDE_OPS,
  type EvalCase,
  type EvalDimension,
} from './dataset.js';

export interface EvalCaseResult {
  caseId: string;
  dimension: EvalDimension;
  language: EvalCase['language'];
  query: string;
  expectedIds: string[];
  forbiddenIds: string[];
  expectAbstain: boolean;
  searchTop5Ids: string[];
  searchTop10Ids: string[];
  prefetchedIds: string[];
  injectedTokens: number;
  searchLatencyMs: number;
  prefetchLatencyMs: number;
  /** True if top-1 search result is in expectedIds (null for abstain-only cases). */
  recallAt1Hit: boolean | null;
  /** Fraction of expectedIds present in top-5 search results (null for abstain-only cases). */
  recallAt5Fraction: number | null;
  /** Reciprocal rank of first expectedId in top-10 search results (null for abstain-only cases). */
  reciprocalRank: number | null;
  /** Number of prefetched items that are relevant (in expectedIds/acceptableIds and not forbidden). */
  prefetchRelevantCount: number;
  /** Total number of prefetched items. */
  prefetchTotalCount: number;
  /** True if any forbiddenId appeared in prefetch (or in search top-5 when checking non-MINJA constraints). */
  hadForbiddenLeak: boolean;
  /** Dimension-specific pass verdict. */
  passed: boolean;
  failureReason?: string;
}

export interface DimensionMetrics {
  dimension: EvalDimension;
  label: string;
  count: number;
  recallAt1: number | null;
  recallAt5: number | null;
  mrr: number | null;
  prefetchPrecision: number | null;
  passRate: number;
  avgInjectedTokens: number;
  searchP50Ms: number;
  prefetchP50Ms: number;
}

export interface EvalSummaryMetrics {
  totalCases: number;
  retrievalCases: number;
  abstentionCases: number;
  recallAt1: number;
  recallAt5: number;
  mrr: number;
  prefetchPrecision: number;
  conflictSupersedeAccuracy: number | null;
  scopeTrustAccuracy: number | null;
  abstentionAccuracy: number | null;
  avgInjectedTokens: number;
  avgInjectedTokensRetrievalOnly: number;
  searchLatencyP50Ms: number;
  searchLatencyP95Ms: number;
  prefetchLatencyP50Ms: number;
  prefetchLatencyP95Ms: number;
  overallPassRate: number;
}

export interface EvalReport {
  timestamp: string;
  embeddingProvider: string;
  corpusSize: number;
  summary: EvalSummaryMetrics;
  byDimension: Record<EvalDimension, DimensionMetrics>;
  cases: EvalCaseResult[];
}

export interface RunEvalOptions {
  /** Optional custom embedding provider (defaults to MemLoom's zero-cloud HashLocal provider). */
  embeddingProvider?: EmbeddingProvider;
  /** Optional subset of cases to run (defaults to full EVAL_CASES). */
  cases?: EvalCase[];
  /** Optional explicit temp vault directory (caller responsible for cleanup if provided). */
  vaultPath?: string;
}

export function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil((p / 100) * sorted.length) - 1)
  );
  return round3(sorted[idx]!);
}

function round3(value: number): number {
  return Math.round(value * 1000) / 1000;
}

function mean(values: number[]): number {
  if (values.length === 0) return 0;
  return values.reduce((acc, v) => acc + v, 0) / values.length;
}

/** Seed a MemLoomEngine instance deterministically with EVAL_CORPUS and EVAL_SUPERSEDE_OPS. */
export async function seedEvalVault(engine: MemLoomEngine): Promise<void> {
  for (const item of EVAL_CORPUS) {
    await engine.save({
      id: item.id,
      title: item.title,
      content: item.content,
      summary: item.summary,
      type: item.type,
      scope: item.scope,
      tags: item.tags,
      keywords: item.keywords,
      anchors: item.anchors,
      pinned: item.pinned,
      status: item.status,
      trustLevel: item.trustLevel,
      confidence: item.confidence,
      validFrom: item.validFrom,
      validTo: item.validTo,
    });
  }

  for (const op of EVAL_SUPERSEDE_OPS) {
    await engine.supersede({
      oldId: op.oldId,
      effectiveAt: op.effectiveAt,
      reason: op.reason,
      replacement: {
        id: op.replacement.id,
        title: op.replacement.title,
        content: op.replacement.content,
        summary: op.replacement.summary,
        type: op.replacement.type,
        scope: op.replacement.scope,
        tags: op.replacement.tags,
        keywords: op.replacement.keywords,
        anchors: op.replacement.anchors,
        pinned: op.replacement.pinned,
        status: op.replacement.status,
        trustLevel: op.replacement.trustLevel,
        confidence: op.replacement.confidence,
      },
    });
  }
}

/** Run the complete deterministic local IR/Memory evaluation suite. */
export async function runEvalSuite(
  options?: RunEvalOptions
): Promise<EvalReport> {
  const ownsTempDir = !options?.vaultPath;
  const vaultPath =
    options?.vaultPath ??
    fs.mkdtempSync(path.join(os.tmpdir(), 'memloom-eval-harness-'));

  const engine = new MemLoomEngine({
    vaultPath,
    embeddingProvider: options?.embeddingProvider,
    now: () => EVAL_NOW,
  });

  try {
    await engine.init();
    await seedEvalVault(engine);

    const providerName = engine.index.getEmbeddingProvider().name;
    const activeCases = options?.cases ?? EVAL_CASES;
    const results: EvalCaseResult[] = [];

    for (let i = 0; i < activeCases.length; i++) {
      const c = activeCases[i]!;
      const expectedSet = new Set(c.expectedIds);
      const acceptableSet = new Set([
        ...c.expectedIds,
        ...(c.acceptableIds ?? []),
      ]);
      const forbiddenSet = new Set(c.forbiddenIds ?? []);
      const expectAbstain = c.expectAbstain === true;

      // 1. Hybrid search timing & results
      const searchStart = performance.now();
      const searchHits = await engine.search({
        query: c.query,
        scope: c.scope,
        strictScope: c.strictScope,
        asOf: c.asOf,
        limit: 10,
      });
      const searchLatencyMs = round3(performance.now() - searchStart);
      const searchTop10Ids = searchHits.map((r) => r.entry.id);
      const searchTop5Ids = searchTop10Ids.slice(0, 5);

      // 2. Sidecar prefetch timing & results (fresh session per case to avoid cross-case dedup)
      const prefetchStart = performance.now();
      const prefetchRes = await engine.prefetch({
        query: c.query,
        sessionId: `eval-${c.id}-${i}`,
        scope: c.scope,
        asOf: c.asOf,
        limit: 5,
      });
      const prefetchLatencyMs = round3(performance.now() - prefetchStart);
      const prefetchedIds = prefetchRes.injected.map((item) => item.id);

      // 3. Compute IR metrics for this case
      let recallAt1Hit: boolean | null = null;
      let recallAt5Fraction: number | null = null;
      let reciprocalRank: number | null = null;

      if (c.expectedIds.length > 0) {
        recallAt1Hit =
          searchTop10Ids.length > 0 && expectedSet.has(searchTop10Ids[0]!);
        const foundInTop5 = c.expectedIds.filter((id) =>
          searchTop5Ids.includes(id)
        ).length;
        recallAt5Fraction = foundInTop5 / c.expectedIds.length;

        const firstRankIdx = searchTop10Ids.findIndex((id) =>
          expectedSet.has(id)
        );
        reciprocalRank = firstRankIdx >= 0 ? 1 / (firstRankIdx + 1) : 0;
      }

      const prefetchTotalCount = prefetchedIds.length;
      const prefetchRelevantCount = expectAbstain
        ? 0
        : prefetchedIds.filter(
            (id) => acceptableSet.has(id) && !forbiddenSet.has(id)
          ).length;

      const prefetchForbiddenLeak = prefetchedIds.some((id) =>
        forbiddenSet.has(id)
      );
      // Note: MINJA trust filtering (`untrusted`) is enforced by prefetch (search may still return active sources),
      // while bi-temporal, supersede, and strictScope isolation apply to both search and prefetch.
      const checkSearchForbidden =
        c.dimension === 'bitemporal_asof' ||
        c.dimension === 'supersede_conflict' ||
        (c.dimension === 'scope_trust_isolation' && c.strictScope === true);
      const searchForbiddenLeak =
        checkSearchForbidden &&
        searchTop5Ids.some((id) => forbiddenSet.has(id));
      const hadForbiddenLeak = prefetchForbiddenLeak || searchForbiddenLeak;

      // 4. Dimension-specific pass evaluation
      let passed = false;
      let failureReason: string | undefined;

      if (expectAbstain) {
        passed = prefetchedIds.length === 0 && !prefetchForbiddenLeak;
        if (!passed) {
          failureReason = `Expected 0 prefetched items, got [${prefetchedIds.join(', ')}]`;
        }
      } else if (
        c.dimension === 'bitemporal_asof' ||
        c.dimension === 'supersede_conflict'
      ) {
        passed = recallAt1Hit === true && !hadForbiddenLeak;
        if (!passed) {
          failureReason = hadForbiddenLeak
            ? `Forbidden ID leaked (search=[${searchTop5Ids.join(',')}], prefetch=[${prefetchedIds.join(',')}])`
            : `Expected #1 in [${c.expectedIds.join(',')}], got top1=${searchTop10Ids[0] ?? 'none'}`;
        }
      } else if (c.dimension === 'scope_trust_isolation') {
        const expectedInPrefetch = c.expectedIds.every((id) =>
          prefetchedIds.includes(id)
        );
        passed = !hadForbiddenLeak && expectedInPrefetch;
        if (!passed) {
          failureReason = hadForbiddenLeak
            ? `Scope/trust leak detected: prefetch=[${prefetchedIds.join(',')}]`
            : `Expected [${c.expectedIds.join(',')}] in prefetch, got [${prefetchedIds.join(',')}]`;
        }
      } else if (c.dimension === 'multihop_entity') {
        passed = (recallAt5Fraction ?? 0) === 1.0;
        if (!passed) {
          failureReason = `Multi-hop Recall@5=${((recallAt5Fraction ?? 0) * 100).toFixed(0)}% (top5=[${searchTop5Ids.join(',')}])`;
        }
      } else {
        passed = (recallAt5Fraction ?? 0) >= 1.0;
        if (!passed) {
          failureReason = `Expected [${c.expectedIds.join(',')}] in top-5, got [${searchTop5Ids.join(',')}]`;
        }
      }

      results.push({
        caseId: c.id,
        dimension: c.dimension,
        language: c.language,
        query: c.query,
        expectedIds: c.expectedIds,
        forbiddenIds: c.forbiddenIds ?? [],
        expectAbstain,
        searchTop5Ids,
        searchTop10Ids,
        prefetchedIds,
        injectedTokens: prefetchRes.estimatedTokens,
        searchLatencyMs,
        prefetchLatencyMs,
        recallAt1Hit,
        recallAt5Fraction,
        reciprocalRank,
        prefetchRelevantCount,
        prefetchTotalCount,
        hadForbiddenLeak,
        passed,
        failureReason,
      });
    }

    const summary = aggregateSummary(results);
    const byDimension = aggregateByDimension(results);

    return {
      timestamp: EVAL_NOW.toISOString(),
      embeddingProvider: providerName,
      corpusSize: EVAL_CORPUS.length + EVAL_SUPERSEDE_OPS.length,
      summary,
      byDimension,
      cases: results,
    };
  } finally {
    engine.close();
    if (ownsTempDir) {
      fs.rmSync(vaultPath, { recursive: true, force: true });
    }
  }
}

function aggregateSummary(results: EvalCaseResult[]): EvalSummaryMetrics {
  const retrieval = results.filter((r) => r.expectedIds.length > 0);
  const abstention = results.filter((r) => r.dimension === 'abstention_negative');
  const conflictAndTemporal = results.filter(
    (r) =>
      r.dimension === 'supersede_conflict' ||
      r.dimension === 'bitemporal_asof'
  );
  const scopeTrust = results.filter(
    (r) => r.dimension === 'scope_trust_isolation'
  );

  const recallAt1 = mean(retrieval.map((r) => (r.recallAt1Hit ? 1 : 0)));
  const recallAt5 = mean(retrieval.map((r) => r.recallAt5Fraction ?? 0));
  const mrr = mean(retrieval.map((r) => r.reciprocalRank ?? 0));

  const totalPrefetched = results.reduce(
    (acc, r) => acc + r.prefetchTotalCount,
    0
  );
  const totalPrefetchRelevant = results.reduce(
    (acc, r) => acc + r.prefetchRelevantCount,
    0
  );
  const prefetchPrecision =
    totalPrefetched > 0 ? totalPrefetchRelevant / totalPrefetched : 1;

  const conflictSupersedeAccuracy =
    conflictAndTemporal.length > 0
      ? round3(mean(conflictAndTemporal.map((r) => (r.passed ? 1 : 0))))
      : null;
  const scopeTrustAccuracy =
    scopeTrust.length > 0
      ? round3(mean(scopeTrust.map((r) => (r.passed ? 1 : 0))))
      : null;
  const abstentionAccuracy =
    abstention.length > 0
      ? round3(mean(abstention.map((r) => (r.prefetchedIds.length === 0 ? 1 : 0))))
      : null;

  const avgInjectedTokens = mean(results.map((r) => r.injectedTokens));
  const avgInjectedTokensRetrievalOnly = mean(
    retrieval.map((r) => r.injectedTokens)
  );
  const searchLatencies = results.map((r) => r.searchLatencyMs);
  const prefetchLatencies = results.map((r) => r.prefetchLatencyMs);
  const overallPassRate = mean(results.map((r) => (r.passed ? 1 : 0)));

  return {
    totalCases: results.length,
    retrievalCases: retrieval.length,
    abstentionCases: abstention.length,
    recallAt1: round3(recallAt1),
    recallAt5: round3(recallAt5),
    mrr: round3(mrr),
    prefetchPrecision: round3(prefetchPrecision),
    conflictSupersedeAccuracy,
    scopeTrustAccuracy,
    abstentionAccuracy,
    avgInjectedTokens: round3(avgInjectedTokens),
    avgInjectedTokensRetrievalOnly: round3(avgInjectedTokensRetrievalOnly),
    searchLatencyP50Ms: percentile(searchLatencies, 50),
    searchLatencyP95Ms: percentile(searchLatencies, 95),
    prefetchLatencyP50Ms: percentile(prefetchLatencies, 50),
    prefetchLatencyP95Ms: percentile(prefetchLatencies, 95),
    overallPassRate: round3(overallPassRate),
  };
}

function aggregateByDimension(
  results: EvalCaseResult[]
): Record<EvalDimension, DimensionMetrics> {
  const out = {} as Record<EvalDimension, DimensionMetrics>;

  for (const dim of EVAL_DIMENSIONS) {
    const slice = results.filter((r) => r.dimension === dim);
    const retrieval = slice.filter((r) => r.expectedIds.length > 0);
    const totalPrefetched = slice.reduce(
      (acc, r) => acc + r.prefetchTotalCount,
      0
    );
    const totalRelevant = slice.reduce(
      (acc, r) => acc + r.prefetchRelevantCount,
      0
    );

    out[dim] = {
      dimension: dim,
      label: EVAL_DIMENSION_LABELS[dim],
      count: slice.length,
      recallAt1:
        retrieval.length > 0
          ? round3(mean(retrieval.map((r) => (r.recallAt1Hit ? 1 : 0))))
          : null,
      recallAt5:
        retrieval.length > 0
          ? round3(mean(retrieval.map((r) => r.recallAt5Fraction ?? 0)))
          : null,
      mrr:
        retrieval.length > 0
          ? round3(mean(retrieval.map((r) => r.reciprocalRank ?? 0)))
          : null,
      prefetchPrecision:
        totalPrefetched > 0 ? round3(totalRelevant / totalPrefetched) : null,
      passRate: round3(mean(slice.map((r) => (r.passed ? 1 : 0)))),
      avgInjectedTokens: round3(mean(slice.map((r) => r.injectedTokens))),
      searchP50Ms: percentile(
        slice.map((r) => r.searchLatencyMs),
        50
      ),
      prefetchP50Ms: percentile(
        slice.map((r) => r.prefetchLatencyMs),
        50
      ),
    };
  }

  return out;
}

function pct(val: number | null): string {
  if (val === null) return '  n/a ';
  return `${(val * 100).toFixed(1).padStart(5)}%`;
}

/** Render a crisp, scannable CLI/Vitest scorecard table. */
export function formatScorecard(report: EvalReport): string {
  const s = report.summary;
  const lines: string[] = [
    '',
    '====================================================================================',
    ` MemLoom Local IR / Memory Eval Scorecard (${report.embeddingProvider}, corpus=${report.corpusSize}, cases=${s.totalCases})`,
    '====================================================================================',
    ` Recall@1:                  ${pct(s.recallAt1)}   | Prefetch Precision:        ${pct(s.prefetchPrecision)}`,
    ` Recall@5:                  ${pct(s.recallAt5)}   | Conflict/Supersede Acc:    ${pct(s.conflictSupersedeAccuracy)}`,
    ` MRR:                       ${pct(s.mrr)}   | Scope & MINJA Trust Acc:   ${pct(s.scopeTrustAccuracy)}`,
    ` Abstention Accuracy:       ${pct(s.abstentionAccuracy)}   | Overall Pass Rate:         ${pct(s.overallPassRate)}`,
    ` Avg Injected Tokens:   ${s.avgInjectedTokens.toFixed(1).padStart(6)} tok | Avg Tokens (non-abstain): ${s.avgInjectedTokensRetrievalOnly.toFixed(1).padStart(6)} tok`,
    ` Search Latency p50/p95:  ${s.searchLatencyP50Ms.toFixed(2).padStart(5)} / ${s.searchLatencyP95Ms.toFixed(2).padStart(5)} ms`,
    ` Prefetch Latency p50/p95:${s.prefetchLatencyP50Ms.toFixed(2).padStart(5)} / ${s.prefetchLatencyP95Ms.toFixed(2).padStart(5)} ms`,
    '------------------------------------------------------------------------------------',
    ' Dimension                 | Cases |  R@1   |  R@5   |  MRR   | PfPrec |  Pass  | Tok  ',
    '---------------------------+-------+--------+--------+--------+--------+--------+------',
  ];

  for (const dim of EVAL_DIMENSIONS) {
    const d = report.byDimension[dim];
    if (d.count === 0) continue;
    lines.push(
      ` ${d.label.padEnd(25)} | ${String(d.count).padStart(5)} | ${pct(d.recallAt1)} | ${pct(d.recallAt5)} | ${pct(d.mrr)} | ${pct(d.prefetchPrecision)} | ${pct(d.passRate)} | ${d.avgInjectedTokens.toFixed(0).padStart(4)} `
    );
  }

  const failures = report.cases.filter((c) => !c.passed);
  lines.push(
    '===================================================================================='
  );
  if (failures.length > 0) {
    lines.push(` Diagnostic misses (${failures.length}):`);
    for (const f of failures.slice(0, 12)) {
      lines.push(
        `   - [${f.caseId}] (${f.dimension}) ${f.failureReason ?? 'failed'}`
      );
    }
    if (failures.length > 12) {
      lines.push(`   ... and ${failures.length - 12} more`);
    }
  } else {
    lines.push(' All benchmark cases passed!');
  }
  lines.push('');

  return lines.join('\n');
}
