import type {
  EmbeddingProvider,
  MemoryEntry,
  MemoryType,
  SimilarMemoryMatch,
} from '../types.js';
import type {
  CompactVectorMatrix,
  MemoryMetaRow,
  SqliteIndexStore,
} from './sqlite-index.js';
import { extractLexicalTokens } from './tokenizer.js';

export interface FindSimilarInput {
  title: string;
  content: string;
  type?: MemoryType;
  scope?: string;
  keywords?: string[];
  /** Optional memory ID to ignore (e.g. when checking updates to an existing entry). */
  excludeId?: string;
  /** Minimum similarity score in [0, 1]. Defaults to 0.32. */
  minSimilarity?: number;
}

const CONFLICT_CUE_RE =
  /\b(instead|replace|replaces|replaced|switch|switched|migrate|migrated|never|avoid|do not|don't|deprecate|deprecated|stop using|prefer)\b|改为|不再|弃用|替换|迁移|禁用|不要|改成|切换/i;

const DIRECTIVE_TYPES = new Set<MemoryType>([
  'decision',
  'preference',
  'lesson',
  'rule',
  'postmortem',
]);

/** Compute Sørensen–Dice lexical similarity in [0, 1] between two token sets. */
function diceSimilarity(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let overlap = 0;
  for (const token of a) {
    if (b.has(token)) {
      overlap += 1;
    }
  }
  return (2 * overlap) / (a.size + b.size);
}

function normalizeTitle(title: string): string {
  return title.trim().toLowerCase().replace(/\s+/g, ' ');
}

function matrixRowCosine(
  inputVec: ArrayLike<number>,
  inputNorm: number,
  matrix: CompactVectorMatrix,
  rowIdx: number
): number {
  const dims = matrix.dimensions;
  if (dims === 0 || inputNorm === 0) return 0;
  const offset = rowIdx * dims;
  const data = matrix.data;
  let dot = 0;
  let rowNormSq = 0;
  for (let d = 0; d < dims; d++) {
    const a = inputVec[d] ?? 0;
    const b = data[offset + d]!;
    dot += a * b;
    rowNormSq += b * b;
  }
  if (rowNormSq === 0) return 0;
  const cos = dot / (inputNorm * Math.sqrt(rowNormSq));
  return Number.isFinite(cos) ? Math.max(0, cos) : 0;
}

/**
 * Find potential duplicate or conflicting memories before saving or ingesting a new memory.
 *
 * Two-stage zero-bloat scan:
 * 1. Scans lightweight `listMemoryMeta()` + cached compact `Float32Array` vector matrix
 *    without deserializing full Markdown bodies across the entire vault.
 * 2. Hydrates full `MemoryEntry` bodies ONLY for top pre-filtered candidates to compute
 *    exact content overlap and classify duplicate vs conflict reasons.
 */
export async function findSimilarMemories(
  store: SqliteIndexStore,
  embeddingProvider: EmbeddingProvider,
  input: FindSimilarInput,
  limit = 5
): Promise<SimilarMemoryMatch[]> {
  const combinedInput = [
    input.title,
    (input.keywords ?? []).join(' '),
    input.content,
  ]
    .filter(Boolean)
    .join('\n')
    .trim();
  if (!combinedInput) {
    return [];
  }

  const maxResults =
    typeof limit === 'number' && Number.isFinite(limit)
      ? Math.max(1, Math.floor(limit))
      : 5;
  const minSimilarity =
    typeof input.minSimilarity === 'number' && Number.isFinite(input.minSimilarity)
      ? Math.max(0, Math.min(1, input.minSimilarity))
      : 0.32;

  // Stage 1: Lightweight metadata scan (exclude superseded & archived clutter)
  const candidateMetas: MemoryMetaRow[] = store
    .listMemoryMeta({ statuses: ['active', 'inbox'] })
    .filter((meta) => meta.id !== input.excludeId);

  if (candidateMetas.length === 0) {
    return [];
  }

  // Compute embedding vector for the input when embeddings are enabled
  let inputVec: number[] = [];
  let inputNorm = 0;
  if (embeddingProvider.dimensions > 0) {
    inputVec = embeddingProvider.embedQuery
      ? await embeddingProvider.embedQuery(combinedInput)
      : ((await embeddingProvider.embed([combinedInput]))[0] ?? []);
    let normSq = 0;
    for (let i = 0; i < inputVec.length; i++) {
      const v = inputVec[i] ?? 0;
      normSq += v * v;
    }
    inputNorm = Math.sqrt(normSq);
  }

  const compactMatrix =
    inputVec.length > 0 && inputNorm > 0
      ? store.getCompactVectorMatrix(undefined, inputVec.length)
      : null;

  const inputTitleNorm = normalizeTitle(input.title);
  const inputTitleTokens = new Set(extractLexicalTokens(input.title));
  const inputAllTokens = new Set(extractLexicalTokens(combinedInput));
  const inputHasConflictCue = CONFLICT_CUE_RE.test(combinedInput);

  // Pre-score using compact vectors + metadata (title/summary/keywords) without loading Markdown bodies
  const prefilterCap = Math.max(maxResults * 6, 40);
  const preScored: Array<{
    meta: MemoryMetaRow;
    titleSim: number;
    vecSim: number;
    hasComparableVector: boolean;
    stage1Score: number;
  }> = [];

  for (const meta of candidateMetas) {
    const candTitleNorm = normalizeTitle(meta.title);
    const candTitleTokens = new Set(extractLexicalTokens(meta.title));
    const titleSim = diceSimilarity(inputTitleTokens, candTitleTokens);

    const candMetaText = [
      meta.title,
      (meta.keywords ?? []).join(' '),
      meta.summary ?? '',
    ]
      .filter(Boolean)
      .join('\n');
    const metaLexSim = diceSimilarity(
      inputAllTokens,
      new Set(extractLexicalTokens(candMetaText))
    );

    let hasComparableVector = false;
    let vecSim = 0;
    if (
      compactMatrix &&
      compactMatrix.dimensions === inputVec.length &&
      inputNorm > 0
    ) {
      const rowIdx = compactMatrix.indexById.get(meta.id);
      if (rowIdx !== undefined) {
        hasComparableVector = true;
        vecSim = matrixRowCosine(inputVec, inputNorm, compactMatrix, rowIdx);
      }
    }

    let stage1Score = hasComparableVector
      ? 0.5 * vecSim + 0.3 * titleSim + 0.2 * metaLexSim
      : 0.55 * titleSim + 0.45 * metaLexSim;

    if (inputTitleNorm.length > 0 && inputTitleNorm === candTitleNorm) {
      stage1Score = Math.max(stage1Score, 0.85);
    }

    preScored.push({
      meta,
      titleSim,
      vecSim,
      hasComparableVector,
      stage1Score,
    });
  }

  preScored.sort(
    (a, b) =>
      b.stage1Score - a.stage1Score ||
      b.meta.updatedAt.localeCompare(a.meta.updatedAt)
  );

  // Stage 2: Hydrate full Markdown content ONLY for top shortlisted candidates
  const shortlist =
    preScored.length <= prefilterCap
      ? preScored
      : preScored.slice(0, prefilterCap);
  const hydrated = store.getEntriesByIds(shortlist.map((s) => s.meta.id));

  const matches: SimilarMemoryMatch[] = [];

  for (const item of shortlist) {
    const candidate = hydrated.get(item.meta.id);
    if (!candidate) continue;

    const candTitleNorm = normalizeTitle(candidate.title);
    const candCombined = [
      candidate.title,
      (candidate.keywords ?? []).join(' '),
      candidate.content,
    ]
      .filter(Boolean)
      .join('\n');
    const candAllTokens = new Set(extractLexicalTokens(candCombined));
    const contentSim = diceSimilarity(inputAllTokens, candAllTokens);

    let similarity = item.hasComparableVector
      ? 0.5 * item.vecSim + 0.3 * item.titleSim + 0.2 * contentSim
      : 0.55 * item.titleSim + 0.45 * contentSim;

    if (inputTitleNorm.length > 0 && inputTitleNorm === candTitleNorm) {
      similarity = Math.max(similarity, 0.85);
    }

    // Small boost when same scope & same type so relevant conflicts stand out
    const sameScope =
      Boolean(input.scope) &&
      candidate.scope.toLowerCase() === input.scope!.trim().toLowerCase();
    const sameType = Boolean(input.type) && candidate.type === input.type;
    if (sameScope && sameType && similarity >= 0.25) {
      similarity = Math.min(1, similarity + 0.04);
    }

    const rounded =
      Math.round(Math.min(1, Math.max(0, similarity)) * 10_000) / 10_000;
    if (rounded < minSimilarity) {
      continue;
    }

    const reason = classifySimilarityReason({
      similarity: rounded,
      titleSim: item.titleSim,
      contentSim,
      vecSim: item.vecSim,
      sameScope,
      sameType,
      candidate,
      inputType: input.type,
      inputHasConflictCue,
    });

    matches.push({
      entry: candidate,
      similarity: rounded,
      reason,
    });
  }

  matches.sort((a, b) => {
    if (b.similarity !== a.similarity) return b.similarity - a.similarity;
    return b.entry.updatedAt.localeCompare(a.entry.updatedAt);
  });

  return matches.slice(0, maxResults);
}

function classifySimilarityReason(params: {
  similarity: number;
  titleSim: number;
  contentSim: number;
  vecSim: number;
  sameScope: boolean;
  sameType: boolean;
  candidate: MemoryEntry;
  inputType?: MemoryType;
  inputHasConflictCue: boolean;
}): string {
  const {
    similarity,
    titleSim,
    contentSim,
    vecSim,
    sameScope,
    sameType,
    candidate,
    inputType,
    inputHasConflictCue,
  } = params;

  const isDirective =
    DIRECTIVE_TYPES.has(candidate.type) ||
    (inputType !== undefined && DIRECTIVE_TYPES.has(inputType));

  if (similarity >= 0.82 && contentSim >= 0.65) {
    return `Potential duplicate: very high title and content overlap (${similarity.toFixed(2)})`;
  }

  const looksConflicting =
    isDirective &&
    contentSim < 0.82 &&
    (inputHasConflictCue ||
      (sameScope && (titleSim >= 0.45 || vecSim >= 0.52)) ||
      (sameType && titleSim >= 0.55));

  if (looksConflicting) {
    return `Potential conflict: overlapping ${candidate.type} in scope "${candidate.scope}" with differing guidance (${similarity.toFixed(2)})`;
  }

  if (similarity >= 0.6) {
    return `Near-duplicate or closely related memory (${similarity.toFixed(2)})`;
  }

  return `Related memory with overlapping topic (${similarity.toFixed(2)})`;
}
