import { beforeAll, describe, expect, it } from 'vitest';
import {
  EVAL_CASES,
  EVAL_CORPUS,
  EVAL_DIMENSIONS,
  EVAL_SUPERSEDE_OPS,
  getAllEvalCorpusIds,
} from './dataset.js';
import {
  formatScorecard,
  runEvalSuite,
  type EvalReport,
} from './metrics.js';

describe('MemLoom Local IR / Memory Eval Harness', () => {
  let report: EvalReport;

  beforeAll(async () => {
    report = await runEvalSuite();
    console.log(formatScorecard(report));
  }, 60_000);

  it('validates benchmark dataset integrity (65-80 bilingual cases across all 7 dimensions)', () => {
    expect(EVAL_CASES.length).toBeGreaterThanOrEqual(65);
    expect(EVAL_CASES.length).toBeLessThanOrEqual(80);

    const caseIds = new Set<string>();
    const corpusIds = getAllEvalCorpusIds();

    for (const dim of EVAL_DIMENSIONS) {
      const count = EVAL_CASES.filter((c) => c.dimension === dim).length;
      expect(count, `dimension ${dim} should have cases`).toBeGreaterThanOrEqual(8);
    }

    const languages = new Set(EVAL_CASES.map((c) => c.language));
    expect(languages.has('en')).toBe(true);
    expect(languages.has('zh')).toBe(true);

    for (const c of EVAL_CASES) {
      expect(caseIds.has(c.id), `duplicate case id: ${c.id}`).toBe(false);
      caseIds.add(c.id);

      for (const id of c.expectedIds) {
        expect(
          corpusIds.has(id),
          `case ${c.id} expectedId "${id}" missing from corpus`
        ).toBe(true);
      }
      for (const id of c.forbiddenIds ?? []) {
        expect(
          corpusIds.has(id),
          `case ${c.id} forbiddenId "${id}" missing from corpus`
        ).toBe(true);
      }
    }

    // Corpus + supersede replacements should be unique
    expect(corpusIds.size).toBe(EVAL_CORPUS.length + EVAL_SUPERSEDE_OPS.length);
  });

  it('maintains strong baseline IR retrieval quality (Recall@1, Recall@5, MRR)', () => {
    expect(report.summary.recallAt1).toBeGreaterThanOrEqual(0.75);
    expect(report.summary.recallAt5).toBeGreaterThanOrEqual(0.8);
    expect(report.summary.mrr).toBeGreaterThanOrEqual(0.8);
    expect(report.byDimension.anchor_exact.recallAt1).toBeGreaterThanOrEqual(0.8);
    expect(report.byDimension.anchor_exact.recallAt5).toBeGreaterThanOrEqual(0.9);
  });

  it('enforces bi-temporal asOf and supersede conflict exclusion', () => {
    expect(report.summary.conflictSupersedeAccuracy).not.toBeNull();
    expect(report.summary.conflictSupersedeAccuracy!).toBeGreaterThanOrEqual(0.9);

    const conflictAndTemporal = report.cases.filter(
      (c) =>
        c.dimension === 'bitemporal_asof' ||
        c.dimension === 'supersede_conflict'
    );
    for (const c of conflictAndTemporal) {
      expect(
        c.hadForbiddenLeak,
        `case ${c.caseId} leaked forbidden historical/superseded memory`
      ).toBe(false);
    }
  });

  it('enforces strict scope isolation and MINJA untrusted/inbox gating in prefetch', () => {
    // Baseline floor (recall on short ZH/EN queries can miss prefetch threshold,
    // while security/isolation invariant must ALWAYS have zero leaks).
    expect(report.summary.scopeTrustAccuracy).not.toBeNull();
    expect(report.summary.scopeTrustAccuracy!).toBeGreaterThanOrEqual(0.5);
    expect(report.byDimension.scope_trust_isolation.recallAt5!).toBeGreaterThanOrEqual(0.8);

    const isolationCases = report.cases.filter(
      (c) => c.dimension === 'scope_trust_isolation'
    );
    for (const c of isolationCases) {
      expect(
        c.hadForbiddenLeak,
        `case ${c.caseId} leaked wrong-scope or untrusted/inbox memory`
      ).toBe(false);
    }
  });

  it('abstains cleanly on chitchat and unrelated queries without hallucinating noise', () => {
    expect(report.summary.abstentionAccuracy).not.toBeNull();
    expect(report.summary.abstentionAccuracy!).toBeGreaterThanOrEqual(0.8);
    expect(report.summary.avgInjectedTokens).toBeLessThanOrEqual(1500);
  });

  it('reports finite latency percentiles and valid scorecard formatting', () => {
    expect(report.summary.searchLatencyP50Ms).toBeGreaterThan(0);
    expect(report.summary.searchLatencyP95Ms).toBeGreaterThanOrEqual(
      report.summary.searchLatencyP50Ms
    );
    expect(report.summary.prefetchLatencyP50Ms).toBeGreaterThan(0);
    expect(report.summary.prefetchLatencyP95Ms).toBeGreaterThanOrEqual(
      report.summary.prefetchLatencyP50Ms
    );

    const table = formatScorecard(report);
    expect(table).toContain('Recall@1');
    expect(table).toContain('Recall@5');
    expect(table).toContain('MRR');
    expect(table).toContain('Prefetch Precision');
    expect(table).toContain('Abstention Accuracy');
  });
});
