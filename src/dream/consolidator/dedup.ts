import {
  isDecayExempt,
  type MemoryEntry,
  type MemoryTrustLevel,
  type SimilarityFinder,
} from '../../types.js';
import { isImmutableBodyMemory } from '../../vault/quality.js';
import { detectConflictReason, orderOlderNewer } from './conflict.js';
import type {
  ActiveDuplicatePair,
  ConflictCandidate,
  DuplicateCandidate,
} from './types.js';

const TRUST_RANK: Record<MemoryTrustLevel, number> = {
  verified: 3,
  auto: 2,
  untrusted: 1,
};

const STOP_WORDS = new Set([
  'the',
  'and',
  'for',
  'with',
  'that',
  'this',
  'from',
  'into',
  'have',
  'will',
  'should',
  'could',
  'would',
  'when',
  'where',
  'what',
  'which',
  'about',
  'always',
  'never',
  'use',
  'using',
  'prefer',
  'avoid',
  'project',
  'global',
  'memory',
  'note',
]);

/** Extract normalized CJK bigrams/unigrams + Latin/numeric tokens for lexical Jaccard scoring. */
export function tokenizeForSimilarity(text: string): Set<string> {
  const tokens = new Set<string>();
  const lower = text.toLowerCase();

  // Latin words and identifiers (numbers, ports, versions, tool names)
  const latinMatches = lower.match(/[a-z0-9][a-z0-9._:/-]{1,}/g);
  if (latinMatches) {
    for (const raw of latinMatches) {
      const cleaned = raw.replace(/^[._:/-]+|[._:/-]+$/g, '');
      if (cleaned.length >= 2 && !STOP_WORDS.has(cleaned)) {
        tokens.add(cleaned);
      }
    }
  }

  // CJK contiguous runs -> bigrams (and single char if run length === 1)
  const cjkRuns = lower.match(/[\u3400-\u9fff\uf900-\ufaff]+/g);
  if (cjkRuns) {
    for (const run of cjkRuns) {
      if (run.length === 1) {
        tokens.add(run);
      } else {
        for (let i = 0; i < run.length - 1; i++) {
          tokens.add(run.slice(i, i + 2));
        }
      }
    }
  }

  return tokens;
}

export function jaccardSimilarity(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let intersection = 0;
  for (const item of a) {
    if (b.has(item)) {
      intersection += 1;
    }
  }
  const union = a.size + b.size - intersection;
  return union > 0 ? intersection / union : 0;
}

export function overlapCoefficient(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let intersection = 0;
  for (const item of a) {
    if (b.has(item)) {
      intersection += 1;
    }
  }
  return intersection / Math.min(a.size, b.size);
}

export function normalizeTitleKey(title: string): string {
  return title
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

export function normalizeBodyForComparison(text: string): string {
  return text.trim().replace(/\s+/g, ' ').toLowerCase();
}

export function mergeKeywords(
  ...keywordLists: Array<readonly string[] | undefined>
): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const list of keywordLists) {
    if (!Array.isArray(list)) continue;
    for (const raw of list) {
      if (typeof raw !== 'string') continue;
      const cleaned = raw.trim();
      const key = cleaned.toLowerCase();
      if (cleaned && !seen.has(key)) {
        seen.add(key);
        result.push(cleaned);
      }
    }
  }
  return result;
}

/**
 * Determine how to merge `duplicateContent` into `targetContent` without doubling
 * identical or near-identical prose:
 * - `'contained'`: duplicate is already contained in or >=85% covered by target -> union tags & archive only
 * - `'superset'`: duplicate strictly contains target plus extra detail -> replace cleanly
 * - `'synthesize'`: duplicate carries distinct new details -> synthesize atomic claims or procedural delta
 */
export function classifyDuplicateMergeMode(
  targetContent: string,
  duplicateContent: string
): 'contained' | 'superset' | 'synthesize' {
  const normTarget = normalizeBodyForComparison(targetContent);
  const normDup = normalizeBodyForComparison(duplicateContent);

  if (!normDup || normTarget === normDup || normTarget.includes(normDup)) {
    return 'contained';
  }
  if (normTarget.length > 0 && normDup.includes(normTarget)) {
    return 'superset';
  }

  const targetTokens = tokenizeForSimilarity(targetContent);
  const dupTokens = tokenizeForSimilarity(duplicateContent);
  if (dupTokens.size === 0) {
    return 'contained';
  }

  let covered = 0;
  for (const token of dupTokens) {
    if (targetTokens.has(token)) {
      covered += 1;
    }
  }
  const dupCoverage = covered / dupTokens.size;
  const jaccard = jaccardSimilarity(targetTokens, dupTokens);

  if (dupCoverage >= 0.85 && jaccard >= 0.85) {
    return 'contained';
  }

  return 'synthesize';
}

export function pairKey(idA: string, idB: string): string {
  return idA < idB ? `${idA}::${idB}` : `${idB}::${idA}`;
}

export function chooseCanonicalPair(
  a: MemoryEntry,
  b: MemoryEntry
): { target: MemoryEntry; duplicate: MemoryEntry } {
  const verbatimA = a.verbatim === true ? 1 : 0;
  const verbatimB = b.verbatim === true ? 1 : 0;
  if (verbatimA !== verbatimB) {
    return verbatimA > verbatimB
      ? { target: a, duplicate: b }
      : { target: b, duplicate: a };
  }
  const pinnedA = a.pinned === true ? 1 : 0;
  const pinnedB = b.pinned === true ? 1 : 0;
  if (pinnedA !== pinnedB) {
    return pinnedA > pinnedB
      ? { target: a, duplicate: b }
      : { target: b, duplicate: a };
  }
  const rankA = TRUST_RANK[a.trustLevel ?? 'verified'] ?? 2;
  const rankB = TRUST_RANK[b.trustLevel ?? 'verified'] ?? 2;
  if (rankA !== rankB) {
    return rankA > rankB
      ? { target: a, duplicate: b }
      : { target: b, duplicate: a };
  }
  const exemptA = isDecayExempt(a) ? 1 : 0;
  const exemptB = isDecayExempt(b) ? 1 : 0;
  if (exemptA !== exemptB) {
    return exemptA > exemptB
      ? { target: a, duplicate: b }
      : { target: b, duplicate: a };
  }
  if (a.confidence !== b.confidence) {
    return a.confidence > b.confidence
      ? { target: a, duplicate: b }
      : { target: b, duplicate: a };
  }
  if (a.accessCount !== b.accessCount) {
    return a.accessCount > b.accessCount
      ? { target: a, duplicate: b }
      : { target: b, duplicate: a };
  }
  // Keep newer updatedAt as target when otherwise tied
  return a.updatedAt >= b.updatedAt
    ? { target: a, duplicate: b }
    : { target: b, duplicate: a };
}

/** Detect near-duplicates, conflicts, and medium-similarity semantic queue pairs across active memories. */
export async function gatherPairSignals(
  entries: MemoryEntry[],
  similarityFinder?: SimilarityFinder,
  allActiveEntries?: MemoryEntry[]
): Promise<{
  duplicates: DuplicateCandidate[];
  conflicts: ConflictCandidate[];
  mediumSimilarityPairs: DuplicateCandidate[];
}> {
  if (entries.length === 0) {
    return { duplicates: [], conflicts: [], mediumSimilarityPairs: [] };
  }

  const allById = new Map<string, MemoryEntry>();
  if (allActiveEntries) {
    for (const entry of allActiveEntries) {
      allById.set(entry.id, entry);
    }
  }
  for (const entry of entries) {
    allById.set(entry.id, entry);
  }
  if (allById.size < 2) {
    return { duplicates: [], conflicts: [], mediumSimilarityPairs: [] };
  }

  const titleTokensMap = new Map<string, Set<string>>();
  const bodyTokensMap = new Map<string, Set<string>>();
  const contentTokensMap = new Map<string, Set<string>>();
  const normTitleMap = new Map<string, string>();

  for (const entry of allById.values()) {
    titleTokensMap.set(entry.id, tokenizeForSimilarity(entry.title));
    bodyTokensMap.set(entry.id, tokenizeForSimilarity(entry.content));
    contentTokensMap.set(
      entry.id,
      tokenizeForSimilarity(`${entry.title}\n${entry.content}`)
    );
    normTitleMap.set(entry.id, normalizeTitleKey(entry.title));
  }

  // Initiate similarityFinder calls only from `entries` (the batch) to bound cost,
  // while indexing matches against `allById` so cross-batch matches are preserved.
  const externalScores = new Map<string, { score: number; reason?: string }>();
  if (similarityFinder && entries.length <= 400) {
    for (const entry of entries) {
      try {
        const matches = await similarityFinder(
          {
            title: entry.title,
            content: entry.content,
            type: entry.type,
            scope: entry.scope,
          },
          6
        );
        for (const match of matches) {
          if (match.entry.id === entry.id || !allById.has(match.entry.id)) {
            continue;
          }
          const key = pairKey(entry.id, match.entry.id);
          const prev = externalScores.get(key);
          if (!prev || match.similarity > prev.score) {
            externalScores.set(key, {
              score: match.similarity,
              reason: match.reason,
            });
          }
        }
      } catch {
        // Fall back silently to deterministic lexical similarity if similarityFinder errors
      }
    }
  }

  const duplicates: DuplicateCandidate[] = [];
  const conflicts: ConflictCandidate[] = [];
  const mediumSimilarityPairs: DuplicateCandidate[] = [];
  const evaluatedPairs = new Set<string>();

  // Group by scope for fast O(k^2) within-scope checks; also inspect any cross-scope external matches
  const scopeBuckets = new Map<string, MemoryEntry[]>();
  for (const entry of entries) {
    const scopeKey = entry.scope.toLowerCase();
    const list = scopeBuckets.get(scopeKey);
    if (list) {
      list.push(entry);
    } else {
      scopeBuckets.set(scopeKey, [entry]);
    }
  }

  const evaluatePair = (a: MemoryEntry, b: MemoryEntry) => {
    const key = pairKey(a.id, b.id);
    if (evaluatedPairs.has(key)) return;
    evaluatedPairs.add(key);

    const titleA = titleTokensMap.get(a.id)!;
    const titleB = titleTokensMap.get(b.id)!;
    const bodyA = bodyTokensMap.get(a.id)!;
    const bodyB = bodyTokensMap.get(b.id)!;
    const contentA = contentTokensMap.get(a.id)!;
    const contentB = contentTokensMap.get(b.id)!;

    const titleSim = jaccardSimilarity(titleA, titleB);
    const titleOverlap = overlapCoefficient(titleA, titleB);
    const bodySim = jaccardSimilarity(bodyA, bodyB);
    const bodyOverlap = overlapCoefficient(bodyA, bodyB);
    const contentSim = jaccardSimilarity(contentA, contentB);
    const contentOverlap = overlapCoefficient(contentA, contentB);

    const exactTitle =
      normTitleMap.get(a.id)!.length > 0 &&
      normTitleMap.get(a.id) === normTitleMap.get(b.id);

    const lexicalSim = exactTitle
      ? Math.max(0.75, 0.45 * titleSim + 0.55 * contentSim)
      : 0.45 * titleSim + 0.55 * contentSim;

    const ext = externalScores.get(key);
    const combinedSim = ext
      ? Math.max(lexicalSim, 0.6 * ext.score + 0.4 * lexicalSim)
      : lexicalSim;

    // Check conflict FIRST so contradictory decisions are never auto-merged as duplicates
    const conflictReason = detectConflictReason(
      a,
      b,
      titleSim,
      contentSim,
      bodySim,
      bodyOverlap,
      titleOverlap
    );
    if (conflictReason) {
      const { older, newer } = orderOlderNewer(a, b);
      conflicts.push({
        older,
        newer,
        similarity: Math.round(combinedSim * 1000) / 1000,
        reason: conflictReason,
      });
      return;
    }

    // Near-duplicate check
    const sameScope = a.scope.toLowerCase() === b.scope.toLowerCase();
    const sharedAnchor =
      !sameScope &&
      Array.isArray(a.anchors) &&
      Array.isArray(b.anchors) &&
      a.anchors.length > 0 &&
      b.anchors.length > 0 &&
      a.anchors.some((anc) => {
        const clean = anc.trim();
        return clean.length > 0 && b.anchors!.some((other) => other.trim() === clean);
      });
    const isNearDuplicate =
      (sameScope &&
        ((exactTitle && (contentSim >= 0.25 || contentOverlap >= 0.4)) ||
          lexicalSim >= 0.52 ||
          contentSim >= 0.6 ||
          (contentOverlap >= 0.78 && titleOverlap >= 0.5) ||
          (ext !== undefined && ext.score >= 0.72 && contentSim >= 0.35))) ||
      (!sameScope &&
        ((sharedAnchor && combinedSim >= 0.8 && contentSim >= 0.65) ||
          (combinedSim >= 0.94 && contentSim >= 0.9)));

    if (isNearDuplicate) {
      // Never auto-merge two distinct verbatim entries (e.g. separate synced lessons files)
      if (a.verbatim === true && b.verbatim === true) {
        return;
      }
      const { target, duplicate } = chooseCanonicalPair(a, b);
      const similarity = Math.min(
        1,
        Math.round(Math.max(combinedSim, contentSim, exactTitle ? 0.85 : 0) * 1000) /
          1000
      );
      // If either entry has an immutable body and the duplicate is not strictly contained,
      // route to semantic review queue instead of destructive merge.
      if (
        (isImmutableBodyMemory(target) || isImmutableBodyMemory(duplicate)) &&
        (duplicate.verbatim === true ||
          duplicate.pinned === true ||
          classifyDuplicateMergeMode(target.content, duplicate.content) !== 'contained')
      ) {
        mediumSimilarityPairs.push({
          target,
          duplicate,
          similarity,
          reason: `Protected immutable pair in scope "${target.scope}" (non-destructive review only; similarity=${similarity.toFixed(2)})`,
        });
        return;
      }
      duplicates.push({
        target,
        duplicate,
        similarity,
        reason:
          ext?.reason ??
          `High lexical overlap in scope "${target.scope}" (title=${titleSim.toFixed(2)}, content=${contentSim.toFixed(2)})`,
      });
    } else if (sameScope) {
      // Medium-similarity candidate pair [0.45..0.78] handed off to Stage 2 semanticQueue
      const medScore = Math.max(
        combinedSim,
        contentSim,
        titleSim,
        0.65 * contentOverlap
      );
      if (medScore >= 0.45 && medScore <= 0.78) {
        const { target, duplicate } = chooseCanonicalPair(a, b);
        mediumSimilarityPairs.push({
          target,
          duplicate,
          similarity: Math.round(medScore * 1000) / 1000,
          reason: `Medium lexical overlap in scope "${target.scope}" (score=${medScore.toFixed(2)}, needs semantic review)`,
        });
      }
    }
  };

  // Within-scope pairwise comparison (bounded per bucket so huge vaults stay fast)
  for (const bucket of scopeBuckets.values()) {
    const capped = bucket.length > 250 ? bucket.slice(0, 250) : bucket;
    for (let i = 0; i < capped.length; i++) {
      for (let j = i + 1; j < capped.length; j++) {
        evaluatePair(capped[i], capped[j]);
      }
    }
  }

  // Any cross-scope or cross-batch pairs surfaced by injected similarityFinder
  for (const key of externalScores.keys()) {
    if (evaluatedPairs.has(key)) continue;
    const [idA, idB] = key.split('::');
    const a = allById.get(idA);
    const b = allById.get(idB);
    if (a && b) {
      evaluatePair(a, b);
    }
  }

  duplicates.sort((a, b) => b.similarity - a.similarity);
  conflicts.sort((a, b) => b.similarity - a.similarity);
  mediumSimilarityPairs.sort((a, b) => b.similarity - a.similarity);

  return { duplicates, conflicts, mediumSimilarityPairs };
}

/**
 * Fast, pure, synchronous high-confidence duplicate detector for active memories.
 * Uses the same canonical pairing & conflict-exclusion logic as `DreamEngine.run()`,
 * deduplicated by folded duplicate ID so `totalCount` matches what 1-click merge cleans up.
 */
export function findActiveDuplicatePairs(
  entries: MemoryEntry[],
  options?: { minSimilarity?: number; maxPairs?: number }
): { totalCount: number; pairs: ActiveDuplicatePair[] } {
  const active = entries.filter((e) => e.status === 'active');
  if (active.length < 2) {
    return { totalCount: 0, pairs: [] };
  }

  const minSimilarity = options?.minSimilarity ?? 0.85;
  const maxPairs = options?.maxPairs ?? 10;

  const titleTokensMap = new Map<string, Set<string>>();
  const bodyTokensMap = new Map<string, Set<string>>();
  const contentTokensMap = new Map<string, Set<string>>();
  const normTitleMap = new Map<string, string>();
  const normBodyMap = new Map<string, string>();

  for (const entry of active) {
    titleTokensMap.set(entry.id, tokenizeForSimilarity(entry.title));
    bodyTokensMap.set(entry.id, tokenizeForSimilarity(entry.content));
    contentTokensMap.set(
      entry.id,
      tokenizeForSimilarity(`${entry.title}\n${entry.content}`)
    );
    normTitleMap.set(entry.id, normalizeTitleKey(entry.title));
    normBodyMap.set(entry.id, normalizeBodyForComparison(entry.content));
  }

  const scopeBuckets = new Map<string, MemoryEntry[]>();
  for (const entry of active) {
    const scopeKey = entry.scope.toLowerCase();
    const list = scopeBuckets.get(scopeKey);
    if (list) {
      list.push(entry);
    } else {
      scopeBuckets.set(scopeKey, [entry]);
    }
  }

  const rawCandidates: ActiveDuplicatePair[] = [];

  for (const bucket of scopeBuckets.values()) {
    const capped = bucket.length > 250 ? bucket.slice(0, 250) : bucket;
    for (let i = 0; i < capped.length; i++) {
      const a = capped[i]!;
      const titleA = titleTokensMap.get(a.id)!;
      const bodyA = bodyTokensMap.get(a.id)!;
      const contentA = contentTokensMap.get(a.id)!;
      const normTitleA = normTitleMap.get(a.id)!;
      const normBodyA = normBodyMap.get(a.id)!;

      for (let j = i + 1; j < capped.length; j++) {
        const b = capped[j]!;
        const titleB = titleTokensMap.get(b.id)!;
        const bodyB = bodyTokensMap.get(b.id)!;
        const contentB = contentTokensMap.get(b.id)!;

        const titleSim = jaccardSimilarity(titleA, titleB);
        const titleOverlap = overlapCoefficient(titleA, titleB);
        const bodySim = jaccardSimilarity(bodyA, bodyB);
        const bodyOverlap = overlapCoefficient(bodyA, bodyB);
        const contentSim = jaccardSimilarity(contentA, contentB);
        const contentOverlap = overlapCoefficient(contentA, contentB);

        // Exclude conflicting decisions/preferences
        if (
          detectConflictReason(
            a,
            b,
            titleSim,
            contentSim,
            bodySim,
            bodyOverlap,
            titleOverlap
          )
        ) {
          continue;
        }

        const exactTitle =
          normTitleA.length > 0 && normTitleA === normTitleMap.get(b.id);
        const exactBody =
          normBodyA.length >= 20 && normBodyA === normBodyMap.get(b.id);

        const lexicalSim = exactTitle
          ? Math.max(0.75, 0.45 * titleSim + 0.55 * contentSim)
          : 0.45 * titleSim + 0.55 * contentSim;

        const isNearDuplicate =
          exactBody ||
          (exactTitle && (contentSim >= 0.25 || contentOverlap >= 0.4)) ||
          lexicalSim >= 0.52 ||
          contentSim >= 0.6 ||
          (contentOverlap >= 0.78 && titleOverlap >= 0.5);

        if (!isNearDuplicate) continue;

        const similarity = Math.min(
          1,
          Math.round(
            Math.max(
              lexicalSim,
              contentSim,
              bodySim,
              exactTitle ? 0.85 : 0,
              exactBody ? 0.98 : 0
            ) * 1000
          ) / 1000
        );

        if (similarity < minSimilarity) continue;

        if (a.verbatim === true && b.verbatim === true) continue;

        const { target, duplicate } = chooseCanonicalPair(a, b);
        if (
          (isImmutableBodyMemory(target) || isImmutableBodyMemory(duplicate)) &&
          (duplicate.verbatim === true ||
            duplicate.pinned === true ||
            classifyDuplicateMergeMode(target.content, duplicate.content) !== 'contained')
        ) {
          continue;
        }
        rawCandidates.push({ target, duplicate, similarity });
      }
    }
  }

  rawCandidates.sort(
    (a, b) =>
      b.similarity - a.similarity ||
      a.target.id.localeCompare(b.target.id) ||
      a.duplicate.id.localeCompare(b.duplicate.id)
  );

  // Deduplicate by folded duplicate ID (mirrors DreamEngine.run autoApplyMerges)
  const foldedIds = new Set<string>();
  const deduped: ActiveDuplicatePair[] = [];
  for (const cand of rawCandidates) {
    if (foldedIds.has(cand.target.id) || foldedIds.has(cand.duplicate.id)) {
      continue;
    }
    foldedIds.add(cand.duplicate.id);
    deduped.push(cand);
  }

  return {
    totalCount: deduped.length,
    pairs: deduped.slice(0, maxPairs),
  };
}
