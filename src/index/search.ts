import {
  isDecayExempt,
  type EmbeddingProvider,
  type MemoryEntry,
  type MemoryMetricsRecord,
  type MemoryStatus,
  type SearchQuery,
  type SearchResult,
  type VaultConfig,
} from '../types.js';
import {
  isEntryExpired,
  isEntryValidAsOf,
  matchesAllowedScopes,
  parseAsOfTimestamp,
  readContextualFields,
  type CompactVectorMatrix,
  type MemoryMetaRow,
  type SqliteIndexStore,
} from './sqlite-index.js';
import {
  CJK_STOP_UNIGRAMS,
  buildFtsQueries,
  buildFtsTrigramQuery,
  buildMatchedSnippet,
  computeQueryMatchInfo,
  extractIpv4Prefix,
  extractLexicalTokens,
  quoteFtsTerm,
  stripK8sPodHashSuffix,
  type ParsedFtsQueries,
} from './tokenizer.js';

export interface HybridSearchConfig {
  defaultLimit: number;
  bm25Weight: number;
  vectorWeight: number;
  recencyWeight: number;
  scopeBoostWeight: number;
  recencyHalfLifeDays: number;
  /** Weight applied to normalized hit-count boost. Defaults to 0.1. */
  hitBoostWeight: number;
  /** Weight applied to 1-hop associative graph expansion signal. Defaults to 0.22. */
  graphWeight: number;
  /** Maximum top direct hits used as 1-hop graph expansion seeds. Defaults to 5. */
  graphSeedCount: number;
  /** MMR diversity lambda in [0, 1] (`1.0` disables MMR). Defaults to 0.78. */
  mmrLambda: number;
  /** Reciprocal Rank Fusion constant k. Defaults to 60. */
  rrfK: number;
  /** Minimum cosine similarity for vector-only candidates. Defaults to 0.14. */
  minVectorSimilarity: number;
}

export const DEFAULT_HYBRID_SEARCH_CONFIG: HybridSearchConfig = {
  defaultLimit: 10,
  bm25Weight: 0.5,
  vectorWeight: 0.35,
  recencyWeight: 0.1,
  scopeBoostWeight: 0.15,
  recencyHalfLifeDays: 30,
  hitBoostWeight: 0.1,
  graphWeight: 0.22,
  graphSeedCount: 5,
  mmrLambda: 0.78,
  rrfK: 60,
  minVectorSimilarity: 0.14,
};

export interface ExecuteHybridSearchOptions {
  config?: Partial<VaultConfig['search']> & {
    rrfK?: number;
    minVectorSimilarity?: number;
    graphWeight?: number;
    graphSeedCount?: number;
    mmrLambda?: number;
  };
  /** Optional clock override for deterministic recency testing. */
  now?: Date;
}

type Bm25Tier = 'strict' | 'relaxed' | 'unigram_fallback';

/** Pure English function/question stopwords excluded from content-unit coverage & noisy FTS OR flooding. */
const ENGLISH_QUERY_STOPWORDS = new Set<string>([
  'a', 'an', 'the', 'and', 'or', 'but', 'if', 'of', 'in', 'on', 'at', 'to',
  'for', 'with', 'by', 'from', 'as', 'into', 'onto', 'about', 'is', 'are',
  'was', 'were', 'be', 'been', 'being', 'am', 'do', 'does', 'did', 'have',
  'has', 'had', 'can', 'could', 'will', 'would', 'should', 'shall', 'may',
  'might', 'must', 'this', 'that', 'these', 'those', 'it', 'its', 'we',
  'our', 'us', 'you', 'your', 'they', 'their', 'them', 'my', 'me', 'he',
  'she', 'his', 'her', 'how', 'what', 'which', 'when', 'where', 'why',
  'who', 'whom', 'whose', 'not', 'no', 'nor', 'so', 'too', 'very', 'just',
  'also', 'then', 'than', 'only', 'some', 'any', 'all', 'each', 'both',
  'more', 'most', 'other', 'such', 'there', 'here', 'now', 'currently',
  'explain', 'describe', 'tell', 'please', 'thanks', 'thank', 'hello', 'hi',
]);

const PURE_ASCII_WORD_RE = /^[a-z0-9_]+$/;
const PURE_PREFIX_TOKEN_RE = /^[a-z0-9_]{4,}$/;
const CJK_CHAR_SINGLE_RE =
  /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]/;

const GRAPH_RELATION_WEIGHTS: Record<string, number> = {
  wikilink: 1.0,
  shared_anchor: 0.85,
  supersedes: 0.7,
  superseded_by: 0.7,
};

const GRAPH_EXPANSION_RELATIONS = [
  'wikilink',
  'shared_anchor',
  'supersedes',
  'superseded_by',
];

/** Resolve which memory statuses are eligible for a search query. */
export function resolveAllowedStatuses(query: SearchQuery): MemoryStatus[] {
  if (query.statuses && query.statuses.length > 0) {
    return Array.from(new Set(query.statuses));
  }
  const statuses: MemoryStatus[] = ['active'];
  if (query.includeSuperseded || (query.asOf && query.asOf.trim() !== '')) {
    statuses.push('superseded');
  }
  if (query.includeInbox) {
    statuses.push('inbox');
  }
  return statuses;
}

/** Exponential half-life time decay in (0, 1] based on most recent update, access, or hit timestamp. */
export function computeRecencyScore(
  entry: Pick<MemoryEntry, 'createdAt' | 'updatedAt' | 'lastAccessedAt'>,
  nowMs: number,
  halfLifeDays: number,
  lastHitAt?: string
): number {
  if (!Number.isFinite(halfLifeDays) || halfLifeDays <= 0) {
    return 1;
  }

  const effectiveNowMs = Number.isFinite(nowMs) ? nowMs : Date.now();
  const timestamps = [
    entry.updatedAt,
    entry.lastAccessedAt,
    lastHitAt,
    entry.createdAt,
  ]
    .map((ts) => (ts ? Date.parse(ts) : Number.NaN))
    .filter((ms) => Number.isFinite(ms));

  if (timestamps.length === 0) {
    return 0.5;
  }

  const mostRecentMs = Math.max(...timestamps);
  const ageDays = Math.max(0, (effectiveNowMs - mostRecentMs) / 86_400_000);
  const decayed = Math.pow(0.5, ageDays / halfLifeDays);
  return Number.isFinite(decayed) ? Math.min(1, Math.max(0, decayed)) : 0.5;
}

/** Normalized logarithmic hit-count boost in [0, 1] based on accessCount & SQLite hit_count. */
export function computeHitBoost(
  entry: Pick<MemoryEntry, 'accessCount'>,
  metrics?: Pick<MemoryMetricsRecord, 'hitCount'> | null
): number {
  const accessCount =
    typeof entry.accessCount === 'number' && Number.isFinite(entry.accessCount)
      ? Math.max(0, entry.accessCount)
      : 0;
  const hitCount =
    typeof metrics?.hitCount === 'number' && Number.isFinite(metrics.hitCount)
      ? Math.max(0, metrics.hitCount)
      : 0;
  const effectiveHits = Math.max(accessCount, hitCount);
  if (effectiveHits <= 0) {
    return 0;
  }
  return Math.min(1, Math.log1p(effectiveHits) / Math.log1p(20));
}

/**
 * Scope relevance boost in [0, 1].
 * - Exact scope match: 1.0
 * - Hierarchical parent/child scope match (e.g. `project:app/ui` vs `project:app`): 0.65
 * - Global rules/preferences: 0.45 (or 0.35 for other global entries) so high-relevance
 *   global knowledge still surfaces while current project scope wins on comparable relevance.
 * - Unrelated scope: 0.0
 */
export function computeScopeBoost(
  entry: Pick<MemoryEntry, 'scope' | 'type'>,
  preferredScope?: string
): number {
  const target = preferredScope?.trim().toLowerCase();
  if (!target) {
    return 0;
  }

  const entryScope = entry.scope.trim().toLowerCase();
  if (entryScope === target) {
    return 1.0;
  }

  if (
    entryScope.startsWith(`${target}/`) ||
    entryScope.startsWith(`${target}:`) ||
    target.startsWith(`${entryScope}/`) ||
    target.startsWith(`${entryScope}:`)
  ) {
    return 0.65;
  }

  if (entryScope === 'global') {
    return entry.type === 'preference' ||
      entry.type === 'decision' ||
      entry.type === 'rule' ||
      entry.type === 'postmortem'
      ? 0.45
      : 0.35;
  }

  return 0;
}

/** Confidence multiplier in [0.5, 1.0] so higher-confidence memories rank higher without zeroing out tentative notes. */
export function computeConfidenceFactor(confidence: number): number {
  const clamped = Number.isFinite(confidence)
    ? Math.min(1, Math.max(0, confidence))
    : 1;
  return 0.5 + 0.5 * clamped;
}

/** Check whether a memory metadata row satisfies all required query tags (case-insensitive). */
function matchesAllTags(
  entry: Pick<MemoryEntry, 'tags'>,
  requiredTags?: string[]
): boolean {
  if (!requiredTags || requiredTags.length === 0) {
    return true;
  }
  const entryTags = new Set(entry.tags.map((t) => t.toLowerCase()));
  return requiredTags.every((t) => entryTags.has(t.trim().toLowerCase()));
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Pure CJK grammatical particles whose boundary bigrams (e.g. "的生", "略是", "什么") should not dilute query coverage. */
const CJK_BIGRAM_PARTICLES = new Set<string>([
  '的', '了', '是', '在', '和', '与', '或', '也', '都', '就', '把', '被',
  '让', '给', '吗', '呢', '吧', '啊', '呀', '什', '么', '怎', '样', '我',
  '你', '他', '她', '它', '们', '这', '那',
]);

function isStopUnit(unit: string): boolean {
  const lower = unit.trim().toLowerCase();
  if (!lower) return true;
  if (ENGLISH_QUERY_STOPWORDS.has(lower)) {
    return true;
  }
  const chars = Array.from(lower);
  if (
    chars.length === 2 &&
    CJK_CHAR_SINGLE_RE.test(chars[0]!) &&
    CJK_CHAR_SINGLE_RE.test(chars[1]!)
  ) {
    if (
      CJK_BIGRAM_PARTICLES.has(chars[0]!) ||
      CJK_BIGRAM_PARTICLES.has(chars[1]!)
    ) {
      return true;
    }
  }
  if (chars.length === 1 && CJK_STOP_UNIGRAMS.has(chars[0]!)) {
    return true;
  }
  return false;
}

/** Extract content-bearing query units (filtering pure English/CJK grammatical stopwords). */
export function extractContentQueryUnits(parsed: ParsedFtsQueries): string[] {
  const content = parsed.queryUnits.filter((u) => !isStopUnit(u));
  return content.length > 0 ? content : parsed.queryUnits;
}

/**
 * Build a stopword-cleaned FTS5 query expression so high-frequency English
 * function words ("the", "of", "and", "in", "how", "what") cannot flood
 * relaxed OR top-K slots or create false positives on unrelated queries.
 */
function buildCleanedFtsExpressions(parsed: ParsedFtsQueries): {
  strict: string | null;
  relaxed: string | null;
  contentUnits: string[];
  hasNonStopContent: boolean;
} {
  const nonStopUnits = parsed.queryUnits.filter((u) => !isStopUnit(u));
  const hasNonStopContent = nonStopUnits.length > 0;
  if (!hasNonStopContent) {
    return {
      strict: parsed.strict,
      relaxed: parsed.relaxed,
      contentUnits: parsed.queryUnits,
      hasNonStopContent: false,
    };
  }

  const strictParts: string[] = [];
  const relaxedParts: string[] = [];
  const seenStrict = new Set<string>();
  const seenRelaxed = new Set<string>();

  const pushStrict = (expr: string | null): void => {
    if (!expr || seenStrict.has(expr)) return;
    seenStrict.add(expr);
    strictParts.push(expr);
  };
  const pushRelaxed = (expr: string | null): void => {
    if (!expr || seenRelaxed.has(expr)) return;
    seenRelaxed.add(expr);
    relaxedParts.push(expr);
  };

  for (const unit of nonStopUnits) {
    const q = quoteFtsTerm(unit);
    pushStrict(q);
    pushRelaxed(q);
    const lower = unit.toLowerCase();
    if (PURE_PREFIX_TOKEN_RE.test(lower)) {
      const escaped = unit.replaceAll('"', '""');
      pushRelaxed(`"${escaped}"*`);
    }
    const ipPrefix = extractIpv4Prefix(unit);
    if (ipPrefix) {
      pushRelaxed(quoteFtsTerm(ipPrefix));
    }
    const podStem = stripK8sPodHashSuffix(unit);
    if (podStem) {
      pushRelaxed(quoteFtsTerm(podStem));
    }
    const subParts = unit.split(/[./:\\_-]+/).filter((p) => p.length >= 2);
    if (subParts.length > 1 || (subParts.length === 1 && subParts[0] !== unit)) {
      for (const part of subParts) {
        if (ENGLISH_QUERY_STOPWORDS.has(part.toLowerCase())) continue;
        if (ipPrefix && /^\d{1,3}$/.test(part)) continue;
        pushRelaxed(quoteFtsTerm(part));
        if (PURE_PREFIX_TOKEN_RE.test(part.toLowerCase())) {
          const escaped = part.replaceAll('"', '""');
          pushRelaxed(`"${escaped}"*`);
        }
      }
    }
  }

  return {
    strict: strictParts.length > 0 ? strictParts.slice(0, 64).join(' ') : parsed.strict,
    relaxed:
      relaxedParts.length > 0 ? relaxedParts.slice(0, 128).join(' OR ') : parsed.relaxed,
    contentUnits: nonStopUnits,
    hasNonStopContent: true,
  };
}

interface ContentMatchStats {
  matchedContentUnits: number;
  totalContentUnits: number;
  contentCoverage: number;
  exactAnchorHit: boolean;
  exactKeywordHits: number;
  specificKeywordHits: number;
  titleMatchCount: number;
  matchedTerms: string[];
}

const WILDCARD_IPV4_RE =
  /^(\d{1,3})\.(\d{1,3})\.(\d{1,3}|x)\.(\d{1,3}|x)$/i;

function matchesIpv4WildcardInText(haystackLower: string, unitLower: string): boolean {
  const ipPrefix = extractIpv4Prefix(unitLower);
  if (!ipPrefix) return false;
  if (
    haystackLower.includes(`${ipPrefix}.x.x`) ||
    haystackLower.includes(`${ipPrefix}.*`) ||
    haystackLower.includes(`${ipPrefix}.0.0/`)
  ) {
    return true;
  }
  const octets = unitLower.split('.');
  if (octets.length === 4 && haystackLower.includes(`${octets[0]}.${octets[1]}.${octets[2]}.x`)) {
    return true;
  }
  return false;
}

function matchesUnitInText(haystackLower: string, unit: string): boolean {
  const lower = unit.toLowerCase();
  if (!lower) return false;
  // Short ASCII/numeric tokens (<= 3 chars, e.g. "en", "go", "db", "ssh", "499", "502")
  // require word boundaries so "en" doesn't match "when" and "499" never matches "4990ms".
  if (PURE_ASCII_WORD_RE.test(lower) && lower.length <= 3) {
    const re = new RegExp(`(?:^|[^a-z0-9_])${escapeRegExp(lower)}(?:$|[^a-z0-9_])`);
    return re.test(haystackLower);
  }
  if (haystackLower.includes(lower)) {
    return true;
  }
  // Compound IPv4 wildcard match (`198.18.0.12` matches `198.18.x.x` / `198.18.0.0/15`)
  if (matchesIpv4WildcardInText(haystackLower, lower)) {
    return true;
  }
  // Compound K8s pod hash prefix match (`wismodel-proxy-prod-7c64b499d9-92zzd` matches `wismodel-proxy-prod`)
  const podStem = stripK8sPodHashSuffix(lower);
  if (podStem && haystackLower.includes(podStem)) {
    return true;
  }
  if (PURE_PREFIX_TOKEN_RE.test(lower)) {
    const prefixRe = new RegExp(
      `(?:^|[^a-z0-9_])${escapeRegExp(lower)}[a-z0-9_]*`
    );
    return prefixRe.test(haystackLower);
  }
  // General compound token sub-part match (skip backslash commands like `\restrict` so exact prefix matters)
  if (!lower.startsWith('\\') && /[./:_-]/.test(lower)) {
    const significantParts = lower
      .split(/[./:_-]+/)
      .filter((p) => p.length >= 3 && !/^\d+$/.test(p) && !ENGLISH_QUERY_STOPWORDS.has(p));
    if (
      significantParts.length >= 2 &&
      significantParts.every((p) => haystackLower.includes(p))
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Check whether an anchor or keyword phrase matches the query (with word-boundary
 * protection for short/numeric tokens, wildcard IPv4 expansion `198.18.x.x` -> `198.18.0.12`,
 * and trailing-period tolerance for bracketed log prefixes like `[eci.imagecache]Missed image cache.`).
 */
export function matchesAnchorInQuery(queryLower: string, phrase: string): boolean {
  const lower = phrase.trim().toLowerCase();
  if (!lower) return false;
  const hasCjk = CJK_CHAR_SINGLE_RE.test(lower);
  if (hasCjk) {
    return lower.length >= 2 && queryLower.includes(lower);
  }
  if (lower.length < 3 || ENGLISH_QUERY_STOPWORDS.has(lower)) {
    return false;
  }
  // Wildcard IPv4 anchor (`198.18.x.x`, `198.18.0.x`) matching concrete IPv4 in query (`198.18.0.12`)
  if (lower.includes('x')) {
    const ipMatch = WILDCARD_IPV4_RE.exec(lower);
    if (ipMatch) {
      const pattern = ipMatch
        .slice(1, 5)
        .map((oct) => (oct === 'x' ? '\\d{1,3}' : escapeRegExp(oct)))
        .join('\\.');
      const ipRe = new RegExp(`(?:^|[^0-9.])${pattern}(?:$|[^0-9.])`);
      if (ipRe.test(queryLower)) {
        return true;
      }
    }
  }
  // Pure ASCII word OR space-separated token ending in short digits (e.g. `HTTP 499` vs `HTTP 4990`)
  if (PURE_ASCII_WORD_RE.test(lower) || /^[a-z0-9_ ]+\d{1,3}$/.test(lower)) {
    const re = new RegExp(`(?:^|[^a-z0-9_])${escapeRegExp(lower)}(?:$|[^a-z0-9_])`);
    return re.test(queryLower);
  }
  if (queryLower.includes(lower)) {
    return true;
  }
  // Tolerate optional trailing period on bracketed log anchors (e.g. `[eci.imagecache]Missed image cache.`)
  if (lower.endsWith('.') && lower.length > 4 && queryLower.includes(lower.slice(0, -1))) {
    return true;
  }
  return false;
}

function matchesPhraseInQuery(queryLower: string, phrase: string): boolean {
  return matchesAnchorInQuery(queryLower, phrase);
}

function computeContentMatchStats(
  entry: Pick<MemoryEntry, 'title' | 'summary' | 'content' | 'tags' | 'keywords' | 'anchors'>,
  rawQuery: string,
  contentUnits: string[],
  baseMatchedTerms: string[]
): ContentMatchStats {
  const queryLower = rawQuery.toLowerCase();
  const titleLower = (entry.title || '').toLowerCase();
  const { env, symptom } = readContextualFields(entry as MemoryEntry);
  const haystackLower = [
    entry.title,
    (entry.keywords ?? []).join(' '),
    entry.summary ?? '',
    symptom ?? '',
    env ?? '',
    (entry.tags ?? []).join(' '),
    (entry.anchors ?? []).join(' '),
    entry.content,
  ]
    .join('\n')
    .toLowerCase();

  let matchedContentUnits = 0;
  let titleMatchCount = 0;
  const matchedTermsSet = new Set<string>(
    baseMatchedTerms.filter((t) => !isStopUnit(t))
  );

  for (const unit of contentUnits) {
    if (matchesUnitInText(haystackLower, unit)) {
      matchedContentUnits += 1;
      matchedTermsSet.add(unit);
      if (matchesUnitInText(titleLower, unit)) {
        titleMatchCount += 1;
      }
    }
  }

  let exactAnchorHit = false;
  for (const anchor of entry.anchors ?? []) {
    if (matchesPhraseInQuery(queryLower, anchor)) {
      exactAnchorHit = true;
      matchedTermsSet.add(anchor);
    }
  }

  let exactKeywordHits = 0;
  let specificKeywordHits = 0;
  for (const kw of entry.keywords ?? []) {
    if (matchesPhraseInQuery(queryLower, kw)) {
      exactKeywordHits += 1;
      matchedTermsSet.add(kw);
      const trimmedKw = kw.trim();
      const isSpecificPhrase =
        trimmedKw.includes(' ') ||
        (CJK_CHAR_SINGLE_RE.test(trimmedKw) && Array.from(trimmedKw).length >= 2) ||
        /[./:_-]/.test(trimmedKw);
      if (isSpecificPhrase) {
        specificKeywordHits += 1;
      }
    }
  }

  const totalContentUnits = contentUnits.length;
  const contentCoverage =
    totalContentUnits > 0 ? matchedContentUnits / totalContentUnits : 0;

  return {
    matchedContentUnits,
    totalContentUnits,
    contentCoverage,
    exactAnchorHit,
    exactKeywordHits,
    specificKeywordHits,
    titleMatchCount,
    matchedTerms: Array.from(matchedTermsSet),
  };
}

/** Cosine similarity directly between a query vector and row `rowIdx` of a CompactVectorMatrix. */
function matrixRowCosine(
  queryVector: ArrayLike<number>,
  queryNorm: number,
  matrix: CompactVectorMatrix,
  rowIdx: number
): number {
  const dims = matrix.dimensions;
  if (dims === 0 || queryNorm === 0) return 0;
  const offset = rowIdx * dims;
  const data = matrix.data;
  let dot = 0;
  let rowNormSq = 0;
  for (let d = 0; d < dims; d++) {
    const qv = queryVector[d] ?? 0;
    const rv = data[offset + d]!;
    dot += qv * rv;
    rowNormSq += rv * rv;
  }
  if (rowNormSq === 0) return 0;
  const cos = dot / (queryNorm * Math.sqrt(rowNormSq));
  return Number.isFinite(cos) ? cos : 0;
}

/** Cosine similarity between two rows in the same CompactVectorMatrix. */
function matrixPairCosine(
  matrix: CompactVectorMatrix,
  rowA: number,
  rowB: number
): number {
  const dims = matrix.dimensions;
  if (dims === 0) return 0;
  const offA = rowA * dims;
  const offB = rowB * dims;
  const data = matrix.data;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let d = 0; d < dims; d++) {
    const a = data[offA + d]!;
    const b = data[offB + d]!;
    dot += a * b;
    normA += a * a;
    normB += b * b;
  }
  if (normA === 0 || normB === 0) return 0;
  const cos = dot / (Math.sqrt(normA) * Math.sqrt(normB));
  return Number.isFinite(cos) ? Math.max(0, cos) : 0;
}

function tokenDice(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let overlap = 0;
  for (const tok of a) {
    if (b.has(tok)) overlap += 1;
  }
  return (2 * overlap) / (a.size + b.size);
}

/**
 * Maximal Marginal Relevance (MMR) diversity reranker.
 * Always preserves Rank #1 to protect Recall@1, then greedily selects up to `limit`
 * candidates while penalizing near-duplicates (similarity > 0.65) so repetitive notes
 * cannot crowd out diverse Top-K results.
 */
export function applyMmrDiversification(
  ranked: SearchResult[],
  limit: number,
  mmrLambda: number,
  matrix?: CompactVectorMatrix | null
): SearchResult[] {
  if (ranked.length <= 1 || limit <= 1 || mmrLambda >= 1) {
    return ranked.slice(0, limit);
  }

  const lambda = Math.max(0, Math.min(1, mmrLambda));
  const pool = ranked.slice(0, Math.max(limit * 3, 25));
  const maxScore = Math.max(pool[0]?.score ?? 0, 1e-6);

  // Precompute lightweight lexical token sets for title + summary/tags
  const tokenSets = new Map<string, Set<string>>();
  for (const item of pool) {
    const text = `${item.entry.title} ${item.entry.summary ?? ''} ${(item.entry.tags ?? []).join(' ')}`;
    tokenSets.set(item.entry.id, new Set(extractLexicalTokens(text)));
  }

  const pairSimilarity = (a: SearchResult, b: SearchResult): number => {
    const setA = tokenSets.get(a.entry.id)!;
    const setB = tokenSets.get(b.entry.id)!;
    const lexSim = tokenDice(setA, setB);

    if (matrix && matrix.dimensions > 0) {
      const idxA = matrix.indexById.get(a.entry.id);
      const idxB = matrix.indexById.get(b.entry.id);
      if (idxA !== undefined && idxB !== undefined) {
        const vecSim = matrixPairCosine(matrix, idxA, idxB);
        return Math.max(vecSim, 0.55 * vecSim + 0.45 * lexSim);
      }
    }
    return lexSim;
  };

  // Always preserve Rank #1 (protects R@1 exact hits)
  const selected: SearchResult[] = [pool[0]!];
  const remaining = pool.slice(1);
  const NEAR_DUP_FLOOR = 0.65;

  while (selected.length < limit && remaining.length > 0) {
    let bestIdx = 0;
    let bestMmr = -Infinity;

    for (let i = 0; i < remaining.length; i++) {
      const cand = remaining[i]!;
      const normRel = cand.score / maxScore;

      let maxSim = 0;
      for (const picked of selected) {
        const sim = pairSimilarity(cand, picked);
        if (sim > maxSim) maxSim = sim;
      }

      // Soft hinge above NEAR_DUP_FLOOR so distinct multi-hop companions aren't penalized,
      // while near-duplicate memories (sim > 0.65) receive a clear MMR diversity penalty.
      const redundancy =
        maxSim > NEAR_DUP_FLOOR
          ? (maxSim - NEAR_DUP_FLOOR) / (1 - NEAR_DUP_FLOOR)
          : 0;
      const mmrScore = lambda * normRel - (1 - lambda) * redundancy;

      if (mmrScore > bestMmr + 1e-9) {
        bestMmr = mmrScore;
        bestIdx = i;
      }
    }

    selected.push(remaining.splice(bestIdx, 1)[0]!);
  }

  return selected;
}

/**
 * Execute hybrid BM25 + Vector + 1-Hop Associative Graph RRF search with:
 * - Zero-body metadata candidate scanning (`listMemoryMeta`) & cached compact `Float32Array` vector matrix
 * - Stopword-cleaned FTS5 lexical retrieval + verbatim anchor/keyword precision
 * - 1-hop graph expansion via Schema v4 `memory_edges` (`wikilink`, `shared_anchor`, `supersedes`)
 * - Position-aware RRF fusion protecting Top 1-3 direct lexical/anchor hits from drift
 * - MMR diversity deduplication (`mmrLambda`)
 * - Bi-temporal `asOf` time-travel, recency decay/immunity, hitBoost, scope boost & confidence weighting
 */
export async function executeHybridSearch(
  store: SqliteIndexStore,
  embeddingProvider: EmbeddingProvider,
  query: SearchQuery,
  options?: ExecuteHybridSearchOptions
): Promise<SearchResult[]> {
  const rawQuery = query.query.trim();
  if (!rawQuery) {
    return [];
  }

  const asOfMs =
    query.asOf !== undefined && query.asOf.trim() !== ''
      ? parseAsOfTimestamp(query.asOf)
      : null;

  const rawCfg = {
    ...DEFAULT_HYBRID_SEARCH_CONFIG,
    ...(options?.config ?? {}),
  };
  const finiteOr = (val: unknown, fallback: number, min = 0): number =>
    typeof val === 'number' && Number.isFinite(val) ? Math.max(min, val) : fallback;
  const cfg: HybridSearchConfig = {
    defaultLimit: Math.floor(
      finiteOr(rawCfg.defaultLimit, DEFAULT_HYBRID_SEARCH_CONFIG.defaultLimit, 1)
    ),
    bm25Weight: finiteOr(rawCfg.bm25Weight, DEFAULT_HYBRID_SEARCH_CONFIG.bm25Weight),
    vectorWeight: finiteOr(rawCfg.vectorWeight, DEFAULT_HYBRID_SEARCH_CONFIG.vectorWeight),
    recencyWeight: finiteOr(rawCfg.recencyWeight, DEFAULT_HYBRID_SEARCH_CONFIG.recencyWeight),
    scopeBoostWeight: finiteOr(
      rawCfg.scopeBoostWeight,
      DEFAULT_HYBRID_SEARCH_CONFIG.scopeBoostWeight
    ),
    recencyHalfLifeDays: finiteOr(
      rawCfg.recencyHalfLifeDays,
      DEFAULT_HYBRID_SEARCH_CONFIG.recencyHalfLifeDays
    ),
    hitBoostWeight: finiteOr(
      rawCfg.hitBoostWeight,
      DEFAULT_HYBRID_SEARCH_CONFIG.hitBoostWeight
    ),
    graphWeight: finiteOr(rawCfg.graphWeight, DEFAULT_HYBRID_SEARCH_CONFIG.graphWeight),
    graphSeedCount: Math.floor(
      finiteOr(rawCfg.graphSeedCount, DEFAULT_HYBRID_SEARCH_CONFIG.graphSeedCount, 0)
    ),
    mmrLambda: Math.min(
      1,
      finiteOr(rawCfg.mmrLambda, DEFAULT_HYBRID_SEARCH_CONFIG.mmrLambda, 0)
    ),
    rrfK: finiteOr(rawCfg.rrfK, DEFAULT_HYBRID_SEARCH_CONFIG.rrfK, 1),
    minVectorSimilarity: finiteOr(
      rawCfg.minVectorSimilarity,
      DEFAULT_HYBRID_SEARCH_CONFIG.minVectorSimilarity
    ),
  };

  const limit =
    typeof query.limit === 'number' && Number.isFinite(query.limit)
      ? Math.max(1, Math.floor(query.limit))
      : cfg.defaultLimit;
  const minScore =
    typeof query.minScore === 'number' && Number.isFinite(query.minScore)
      ? query.minScore
      : undefined;
  const candidateLimit = Math.max(limit * 5, 50);
  const statuses = resolveAllowedStatuses(query);
  const strictScope = query.strictScope && query.scope ? query.scope : undefined;
  const allowedScopes =
    query.allowedScopes && query.allowedScopes.length > 0
      ? query.allowedScopes
      : undefined;
  const includeExpired = query.includeExpired === true;
  const candidateNowMs = asOfMs ?? (options?.now ?? new Date()).getTime();
  const nowMs = Number.isFinite(candidateNowMs) ? candidateNowMs : Date.now();

  const passesFilters = (
    entry: Pick<
      MemoryMetaRow,
      'tags' | 'scope' | 'validFrom' | 'validTo' | 'createdAt' | 'updatedAt' | 'status' | 'expiresAt' | 'pinned'
    >
  ): boolean => {
    if (!matchesAllTags(entry, query.tags)) {
      return false;
    }
    if (allowedScopes && !matchesAllowedScopes(entry.scope, allowedScopes)) {
      return false;
    }
    if (asOfMs !== null) {
      if (!isEntryValidAsOf(entry, asOfMs)) {
        return false;
      }
    } else if (!includeExpired && isEntryExpired(entry, nowMs)) {
      return false;
    }
    return true;
  };

  // 0. Lightweight metadata scan (ZERO Markdown body deserialization!)
  const eligibleMetas = store
    .listMemoryMeta({
      statuses,
      types: query.types,
      scope: strictScope,
      allowedScopes,
    })
    .filter(passesFilters);

  if (eligibleMetas.length === 0) {
    return [];
  }

  const eligibleMetaById = new Map<string, MemoryMetaRow>();
  for (const meta of eligibleMetas) {
    eligibleMetaById.set(meta.id, meta);
  }

  // 1. Dual FTS5 lexical BM25 retrieval (`memories_fts_anchors` + `memories_fts`, stopword-cleaned)
  const ftsQueries = buildFtsQueries(rawQuery);
  const cleanedFts = buildCleanedFtsExpressions(ftsQueries);
  const tierById = new Map<string, Bm25Tier>();
  const anchorFtsHitIds = new Set<string>();
  const bm25OrderedIds: string[] = [];

  const pushFtsHit = (id: string, tier: Bm25Tier, fromAnchorsTable = false): void => {
    if (!eligibleMetaById.has(id)) return;
    if (fromAnchorsTable) {
      anchorFtsHitIds.add(id);
    }
    if (!tierById.has(id)) {
      tierById.set(id, tier);
      bm25OrderedIds.push(id);
    }
  };

  // Tier 1a: Dedicated `memories_fts_anchors` strict query (immune to 200-line body |D| dilution)
  if (cleanedFts.strict && store.hasAnchorsFtsIndex) {
    try {
      const anchorStrictRows = store.queryFtsAnchors(cleanedFts.strict, {
        limit: candidateLimit,
        statuses,
        types: query.types,
        strictScope,
        allowedScopes,
      });
      for (const row of anchorStrictRows) {
        pushFtsHit(row.id, 'strict', true);
      }
    } catch {
      // Defensive guard: fall through cleanly.
    }
  }

  // Tier 1b: Main `memories_fts` strict query
  if (cleanedFts.strict) {
    try {
      const strictRows = store.queryFts(cleanedFts.strict, {
        limit: candidateLimit,
        statuses,
        types: query.types,
        strictScope,
        allowedScopes,
      });
      for (const row of strictRows) {
        pushFtsHit(row.id, 'strict', false);
      }
    } catch {
      // Defensive guard: fall through to relaxed/vector retrieval on unexpected FTS syntax edge cases.
    }
  }

  // Tier 2a-anchors: Dedicated `memories_fts_anchors` relaxed query
  if (
    cleanedFts.relaxed &&
    cleanedFts.relaxed !== cleanedFts.strict &&
    store.hasAnchorsFtsIndex &&
    bm25OrderedIds.length < candidateLimit
  ) {
    try {
      const anchorRelaxedRows = store.queryFtsAnchors(cleanedFts.relaxed, {
        limit: candidateLimit,
        statuses,
        types: query.types,
        strictScope,
        allowedScopes,
      });
      for (const row of anchorRelaxedRows) {
        pushFtsHit(row.id, 'relaxed', true);
      }
    } catch {
      // Defensive guard: fall through cleanly.
    }
  }

  // Tier 2a-main: Main `memories_fts` relaxed query
  if (
    cleanedFts.relaxed &&
    cleanedFts.relaxed !== cleanedFts.strict &&
    bm25OrderedIds.length < candidateLimit
  ) {
    try {
      const relaxedRows = store.queryFts(cleanedFts.relaxed, {
        limit: candidateLimit,
        statuses,
        types: query.types,
        strictScope,
        allowedScopes,
      });
      for (const row of relaxedRows) {
        pushFtsHit(row.id, 'relaxed', false);
      }
    } catch {
      // Defensive guard: fall through cleanly.
    }
  }

  // Ensure any eligible entry with an exact verbatim anchor (including wildcard IPv4) or explicit keyword match enters lexical pool BEFORE trigram/fuzzy probe
  const queryLower = rawQuery.toLowerCase();
  const exactAnchorMetaIds: string[] = [];
  for (const meta of eligibleMetas) {
    const hasExactAnchor = (meta.anchors ?? []).some((a) =>
      matchesPhraseInQuery(queryLower, a)
    );
    if (hasExactAnchor) {
      exactAnchorMetaIds.push(meta.id);
      if (!tierById.has(meta.id)) {
        tierById.set(meta.id, 'relaxed');
        bm25OrderedIds.unshift(meta.id);
      }
      continue;
    }
    if (tierById.has(meta.id)) continue;
    const hasExactKeyword = (meta.keywords ?? []).some((k) =>
      matchesPhraseInQuery(queryLower, k)
    );
    if (hasExactKeyword) {
      tierById.set(meta.id, 'relaxed');
      bm25OrderedIds.push(meta.id);
    }
  }

  // QMD Strong-Signal BM25 Short-Circuit pre-check:
  // If we already have an exactAnchorHit OR a clear dominant strict lexical hit,
  // skip fuzzy trigram / CJK unigram dilution completely!
  const hasDirectExactAnchor = exactAnchorMetaIds.length > 0;
  const directStrictIds = bm25OrderedIds.filter((id) => tierById.get(id) === 'strict');
  const skipFuzzyTrigramDilution =
    hasDirectExactAnchor ||
    (directStrictIds.length === 1 && anchorFtsHitIds.has(directStrictIds[0]!));

  // Tier 2b: FTS5 trigram substring recall for >=3-char CJK/English substrings (skipped on QMD strong-signal short-circuit)
  if (
    !skipFuzzyTrigramDilution &&
    store.hasTrigramIndex &&
    bm25OrderedIds.length < candidateLimit
  ) {
    const trigramQuery = buildFtsTrigramQuery(rawQuery);
    if (trigramQuery) {
      try {
        const trigramRows = store.queryFtsTrigram(trigramQuery, {
          limit: candidateLimit,
          statuses,
          types: query.types,
          strictScope,
          allowedScopes,
        });
        for (const row of trigramRows) {
          if (eligibleMetaById.has(row.id) && !tierById.has(row.id)) {
            tierById.set(row.id, 'relaxed');
            bm25OrderedIds.push(row.id);
          }
        }
      } catch {
        // Defensive guard: fall through cleanly.
      }
    }
  }

  // Tier 3: Last-resort CJK unigram fallback ONLY if strict, relaxed, and trigram returned 0 hits
  if (bm25OrderedIds.length === 0 && ftsQueries.cjkUnigramFallback) {
    try {
      const fallbackRows = store.queryFts(ftsQueries.cjkUnigramFallback, {
        limit: candidateLimit,
        statuses,
        types: query.types,
        strictScope,
        allowedScopes,
      });
      for (const row of fallbackRows) {
        if (eligibleMetaById.has(row.id) && !tierById.has(row.id)) {
          tierById.set(row.id, 'unigram_fallback');
          bm25OrderedIds.push(row.id);
        }
      }
    } catch {
      // Defensive guard: fall through cleanly.
    }
  }

  // 2. Vector cosine similarity retrieval via cached compact Float32Array matrix (ZERO body deserialization!)
  const isLocalHashProvider = embeddingProvider.name === 'local';
  const vectorScoresRaw = new Map<string, number>();
  const vectorRanks = new Map<string, number>();
  let compactMatrix: CompactVectorMatrix | null = null;

  if (embeddingProvider.dimensions > 0 && cfg.vectorWeight > 0) {
    const queryVector = embeddingProvider.embedQuery
      ? await embeddingProvider.embedQuery(rawQuery)
      : ((await embeddingProvider.embed([rawQuery]))[0] ?? []);

    if (queryVector.length > 0) {
      let queryNormSq = 0;
      for (let d = 0; d < queryVector.length; d++) {
        const v = queryVector[d] ?? 0;
        queryNormSq += v * v;
      }
      const queryNorm = Math.sqrt(queryNormSq);

      if (queryNorm > 0) {
        compactMatrix = store.getCompactVectorMatrix(undefined, queryVector.length);
        if (compactMatrix.dimensions === queryVector.length && compactMatrix.ids.length > 0) {
          const scoredVec: Array<{ id: string; cos: number }> = [];
          for (const meta of eligibleMetas) {
            const rowIdx = compactMatrix.indexById.get(meta.id);
            if (rowIdx === undefined) continue;
            const cos = matrixRowCosine(queryVector, queryNorm, compactMatrix, rowIdx);
            if (!Number.isFinite(cos)) continue;
            // Under 256d hash-local, require a higher cosine bar when lexical BM25 === 0
            // so long unrelated hub documents cannot hijack unrelated queries.
            const minThreshold = tierById.has(meta.id)
              ? 0.01
              : isLocalHashProvider
                ? Math.max(cfg.minVectorSimilarity, 0.36)
                : cfg.minVectorSimilarity;
            if (cos >= minThreshold) {
              scoredVec.push({ id: meta.id, cos });
            }
          }

          scoredVec.sort((a, b) => b.cos - a.cos || a.id.localeCompare(b.id));
          const topVec = scoredVec.slice(0, candidateLimit);
          for (let i = 0; i < topVec.length; i++) {
            const item = topVec[i]!;
            vectorRanks.set(item.id, i + 1);
            vectorScoresRaw.set(item.id, item.cos);
          }
        }
      }
    }
  }

  // Hydrate full entries ONLY for initial lexical + vector candidates
  const initialCandidateIds = Array.from(
    new Set<string>([...bm25OrderedIds, ...vectorRanks.keys()])
  );
  const hydratedEntries = store.getEntriesByIds(initialCandidateIds);

  // Filter BM25 hits & compute stopword-cleaned content coverage + exact anchor/keyword signals
  const matchInfoById = new Map<string, ReturnType<typeof computeQueryMatchInfo>>();
  const contentStatsById = new Map<string, ContentMatchStats>();
  const bm25Ranks = new Map<string, { rank: number; tier: Bm25Tier }>();
  let bm25RankCounter = 0;
  let eligibleStrictCount = 0;

  for (const id of bm25OrderedIds) {
    const entry = hydratedEntries.get(id);
    if (!entry) continue;

    const tier = tierById.get(id) ?? 'relaxed';
    const matchInfo = computeQueryMatchInfo(entry, ftsQueries);
    const contentStats = computeContentMatchStats(
      entry,
      rawQuery,
      cleanedFts.contentUnits,
      matchInfo.matchedTerms
    );

    // Filter out noisy single-char CJK unigram collisions on multi-char unrelated queries
    if (tier === 'unigram_fallback') {
      const totalNonStop = ftsQueries.cjkNonStopUnigrams.length;
      const unigramCoverage =
        totalNonStop > 0 ? matchInfo.matchedCjkUnigrams / totalNonStop : 0;
      const minRequiredUnigrams = ftsQueries.totalCjkChars >= 3 ? 2 : 1;
      if (
        matchInfo.matchedCjkUnigrams < minRequiredUnigrams ||
        unigramCoverage < 0.4
      ) {
        continue;
      }
    } else if (
      cleanedFts.hasNonStopContent &&
      contentStats.matchedContentUnits === 0 &&
      !contentStats.exactAnchorHit &&
      contentStats.exactKeywordHits === 0
    ) {
      // Matched ONLY stopwords or trigram substring noise without any content unit
      continue;
    }

    matchInfoById.set(id, matchInfo);
    contentStatsById.set(id, contentStats);
    bm25RankCounter += 1;
    if (tier === 'strict') {
      eligibleStrictCount += 1;
    }
    bm25Ranks.set(id, { rank: bm25RankCounter, tier });
  }

  // Compute direct lexical + vector signals first so we can select high-confidence seeds
  // for 1-hop associative graph expansion.
  const hasAnyStrictBm25 = eligibleStrictCount > 0;
  const rrfK = Math.max(1, cfg.rrfK);
  const bm25SignalById = new Map<string, number>();
  const vectorSignalById = new Map<string, number>();

  const computeBm25SignalForId = (id: string, entry: MemoryEntry): number => {
    const bm25Info = bm25Ranks.get(id);
    if (!bm25Info) return 0;

    let matchInfo = matchInfoById.get(id);
    if (!matchInfo) {
      matchInfo = computeQueryMatchInfo(entry, ftsQueries);
      matchInfoById.set(id, matchInfo);
    }
    let contentStats = contentStatsById.get(id);
    if (!contentStats) {
      contentStats = computeContentMatchStats(
        entry,
        rawQuery,
        cleanedFts.contentUnits,
        matchInfo.matchedTerms
      );
      contentStatsById.set(id, contentStats);
    }

    const normalizedRrf = (rrfK + 1) / (rrfK + bm25Info.rank);
    let signal = 0;

    if (bm25Info.tier === 'strict') {
      signal = contentStats.exactAnchorHit
        ? Math.max(0.95, normalizedRrf)
        : normalizedRrf;
    } else if (bm25Info.tier === 'relaxed') {
      const coverage =
        contentStats.totalContentUnits > 0
          ? Math.max(0.05, contentStats.contentCoverage)
          : matchInfo.totalUnits > 0
            ? Math.max(0.1, matchInfo.coverage)
            : 0.5;
      const distinctMatched = contentStats.matchedContentUnits;

      if (contentStats.exactAnchorHit) {
        // Verbatim technical anchor hit (error code, file path, host, CLI flag, IP wildcard):
        // raised BM25 floor 0.82 -> 0.95 (immune to 200-line body dilution via memories_fts_anchors)
        const anchorFloor = anchorFtsHitIds.has(id) ? 0.97 : 0.95;
        signal = Math.min(
          1.0,
          Math.max(anchorFloor, normalizedRrf * Math.max(0.95, 0.9 + 0.1 * coverage))
        );
      } else if (hasAnyStrictBm25) {
        signal = Math.min(0.6, normalizedRrf * coverage * 0.65);
      } else if (distinctMatched >= 2 && coverage >= 0.4) {
        // Strong multi-term natural-language match
        signal = Math.min(0.82, normalizedRrf * (0.48 + 0.42 * coverage));
      } else if (
        contentStats.specificKeywordHits >= 1 &&
        (distinctMatched >= 1 || contentStats.titleMatchCount >= 1)
      ) {
        // Specific multi-word or CJK bilingual trigger phrase hit (e.g. "密钥轮换", "rate limit")
        const kwFloor =
          contentStats.specificKeywordHits >= 2 || distinctMatched >= 2
            ? 0.78
            : 0.72;
        signal = Math.min(0.82, normalizedRrf * Math.max(kwFloor, 0.48 + 0.35 * coverage));
      } else if (
        contentStats.exactKeywordHits >= 1 &&
        coverage >= 0.3 &&
        (distinctMatched >= 2 || contentStats.titleMatchCount >= 1)
      ) {
        // Single-word keyword corroborated by title or another content term with solid coverage
        signal = Math.min(0.62, normalizedRrf * (0.36 + 0.4 * coverage));
      } else if (
        distinctMatched >= 2 &&
        coverage >= (contentStats.totalContentUnits >= 6 ? 0.45 : 0.3) &&
        contentStats.titleMatchCount >= 1
      ) {
        // Multi-term hit anchored in title with solid coverage (strong cross-lingual recall signal;
        // requires >= 45% coverage on long >=6-unit queries so generic CJK hub docs stay < 0.15)
        signal = Math.min(0.62, normalizedRrf * (0.36 + 0.4 * coverage));
      } else if (distinctMatched === 1 && contentStats.totalContentUnits === 1) {
        // Single-term query matching its sole content unit
        signal = Math.min(0.78, normalizedRrf * 0.75);
      } else {
        // Single-term or low-coverage partial match stays capped so unrelated hub docs stay < 0.15
        signal = Math.min(0.3, normalizedRrf * 0.3 * coverage);
      }
    } else {
      // Last-resort CJK unigram fallback: heavily discounted
      const totalNonStop = Math.max(1, ftsQueries.cjkNonStopUnigrams.length);
      const uniCov = matchInfo.matchedCjkUnigrams / totalNonStop;
      signal = Math.min(0.2, normalizedRrf * 0.2 * uniCov);
    }

    return signal;
  };

  const directSeeds: Array<{ id: string; strength: number }> = [];
  const lexicalForShortCircuit: Array<{
    id: string;
    bm25: number;
    exactAnchorHit: boolean;
  }> = [];
  for (const id of initialCandidateIds) {
    const entry = hydratedEntries.get(id);
    if (!entry) continue;

    const bm25Sig = computeBm25SignalForId(id, entry);
    bm25SignalById.set(id, bm25Sig);
    const stats = contentStatsById.get(id);
    if (bm25Sig > 0) {
      lexicalForShortCircuit.push({
        id,
        bm25: bm25Sig,
        exactAnchorHit: stats?.exactAnchorHit === true,
      });
    }

    const vecRank = vectorRanks.get(id);
    const vecCos = vectorScoresRaw.get(id) ?? 0;
    let vecSig = 0;
    if (vecRank !== undefined && vecCos > 0) {
      if (isLocalHashProvider && bm25Sig < 0.15) {
        if (vecCos >= 0.36) {
          const normalizedVecRrf = (rrfK + 1) / (rrfK + vecRank);
          const rawVecSignal = normalizedVecRrf * Math.min(1, Math.max(0, vecCos));
          vecSig = Math.min(0.25, rawVecSignal * 0.45);
        }
      } else {
        const normalizedVecRrf = (rrfK + 1) / (rrfK + vecRank);
        vecSig = normalizedVecRrf * Math.min(1, Math.max(0, vecCos));
      }
    }
    vectorSignalById.set(id, vecSig);

    const seedStrength =
      cfg.bm25Weight * bm25Sig + cfg.vectorWeight * vecSig;
    if (bm25Sig >= 0.32 || (!isLocalHashProvider && vecSig >= 0.38)) {
      directSeeds.push({ id, strength: seedStrength });
    }
  }

  // QMD Strong-Signal BM25 Short-Circuit pin detection:
  // Pin top lexical hit(s) when `exactAnchorHit` OR `top1 >= 0.85 && (top1 - top2) >= 0.15`
  // so generic preferences, fuzzy noise, or vector drift never displace exact lexical winners.
  lexicalForShortCircuit.sort((a, b) => {
    if (a.exactAnchorHit !== b.exactAnchorHit) {
      return a.exactAnchorHit ? -1 : 1;
    }
    if (b.bm25 !== a.bm25) return b.bm25 - a.bm25;
    return a.id.localeCompare(b.id);
  });
  const pinnedStrongSignalIds = new Set<string>();
  if (lexicalForShortCircuit.length > 0) {
    const top1 = lexicalForShortCircuit[0]!;
    const top2 = lexicalForShortCircuit[1];
    const hasDominantGap =
      top1.bm25 >= 0.85 && top1.bm25 - (top2?.bm25 ?? 0) >= 0.15;
    if (top1.exactAnchorHit || hasDominantGap) {
      pinnedStrongSignalIds.add(top1.id);
      if (top1.exactAnchorHit) {
        for (const item of lexicalForShortCircuit) {
          if (item.exactAnchorHit) {
            pinnedStrongSignalIds.add(item.id);
          }
        }
      }
    }
  }

  // 3. 1-Hop Associative Graph Expansion via Schema v4 `memory_edges`
  const graphStrengthById = new Map<string, number>();
  const graphRanks = new Map<string, number>();

  if (
    cfg.graphWeight > 0 &&
    cfg.graphSeedCount > 0 &&
    directSeeds.length > 0 &&
    typeof store.getRelatedMemoryIds === 'function'
  ) {
    directSeeds.sort((a, b) => b.strength - a.strength || a.id.localeCompare(b.id));
    const topSeeds = directSeeds.slice(0, cfg.graphSeedCount);

    for (let sIdx = 0; sIdx < topSeeds.length; sIdx++) {
      const seed = topSeeds[sIdx]!;
      const seedRankDecay = 1 / (1 + 0.25 * sIdx);
      let peers: Array<{ memoryId: string; relation: string; weight: number }> = [];
      try {
        peers = store.getRelatedMemoryIds(seed.id, {
          relations: GRAPH_EXPANSION_RELATIONS,
          limit: 6,
        });
      } catch {
        peers = [];
      }

      for (const peer of peers) {
        if (peer.memoryId === seed.id) continue;
        // Strict filter parity: graph neighbors MUST pass status/scope/tag/asOf/expiry gates!
        if (!eligibleMetaById.has(peer.memoryId)) continue;
        const relMult = GRAPH_RELATION_WEIGHTS[peer.relation] ?? 0.65;
        const edgeWeight = Math.min(1, Math.max(0.1, peer.weight || 0.7));
        const contrib = seedRankDecay * Math.min(1, seed.strength * 1.4) * edgeWeight * relMult;
        const prev = graphStrengthById.get(peer.memoryId) ?? 0;
        if (contrib > prev) {
          graphStrengthById.set(peer.memoryId, contrib);
        }
      }
    }

    if (graphStrengthById.size > 0) {
      const sortedGraph = Array.from(graphStrengthById.entries()).sort(
        (a, b) => b[1] - a[1] || a[0].localeCompare(b[0])
      );
      for (let i = 0; i < sortedGraph.length; i++) {
        graphRanks.set(sortedGraph[i]![0], i + 1);
      }

      // Hydrate any graph-only neighbors not yet loaded
      const missingGraphIds = sortedGraph
        .map(([id]) => id)
        .filter((id) => !hydratedEntries.has(id));
      if (missingGraphIds.length > 0) {
        const extraEntries = store.getEntriesByIds(missingGraphIds);
        for (const [id, entry] of extraEntries.entries()) {
          hydratedEntries.set(id, entry);
        }
      }
    }
  }

  // 4. Fuse candidates with Position-Aware RRF + decay/immunity + hitBoost + scope + confidence
  const candidateIds = new Set<string>([
    ...bm25Ranks.keys(),
    ...vectorRanks.keys(),
    ...graphRanks.keys(),
  ]);

  const metricsMap = store.getMetricsByIds(Array.from(candidateIds));
  const vectorActive = embeddingProvider.dimensions > 0 && cfg.vectorWeight > 0;
  const effectiveBm25Weight = vectorActive
    ? cfg.bm25Weight
    : Math.min(0.85, cfg.bm25Weight + cfg.vectorWeight * 0.6);
  const decaySpan =
    cfg.recencyWeight <= 0
      ? 0
      : Math.min(0.65, Math.max(0.35, cfg.recencyWeight * 2.5));
  const hitBoostWeight = Math.max(0, cfg.hitBoostWeight ?? 0.1);
  const results: SearchResult[] = [];

  for (const id of candidateIds) {
    const entry = hydratedEntries.get(id);
    if (!entry) continue;

    let matchInfo = matchInfoById.get(id);
    if (!matchInfo) {
      matchInfo = computeQueryMatchInfo(entry, ftsQueries);
      matchInfoById.set(id, matchInfo);
    }
    let contentStats = contentStatsById.get(id);
    if (!contentStats) {
      contentStats = computeContentMatchStats(
        entry,
        rawQuery,
        cleanedFts.contentUnits,
        matchInfo.matchedTerms
      );
      contentStatsById.set(id, contentStats);
    }

    const bm25Signal = bm25SignalById.get(id) ?? 0;
    const vectorSignal = vectorSignalById.get(id) ?? 0;

    const graphRank = graphRanks.get(id);
    let graphSignal = 0;
    if (graphRank !== undefined) {
      const normalizedGraphRrf = (rrfK + 1) / (rrfK + graphRank);
      const strength = Math.min(1, graphStrengthById.get(id) ?? 0);
      graphSignal = normalizedGraphRrf * strength;
    }

    const metrics = metricsMap.get(id);
    const decayExempt = isDecayExempt(entry);
    const recency = computeRecencyScore(
      entry,
      nowMs,
      cfg.recencyHalfLifeDays,
      metrics?.lastHitAt
    );
    const timeDecay = decayExempt ? 1.0 : recency;
    const hitBoost = computeHitBoost(entry, metrics);
    const scopeBoost = computeScopeBoost(entry, query.scope);
    const confidenceFactor = computeConfidenceFactor(entry.confidence);

    // RRF (k=60) Top-Rank lexical bonus (+0.05 for #1, +0.02 for #2–3)
    const bm25Info = bm25Ranks.get(id);
    let positionProtection = 0;
    if (
      bm25Info &&
      bm25Info.rank <= 3 &&
      (bm25Info.tier === 'strict' ||
        contentStats.exactAnchorHit ||
        anchorFtsHitIds.has(id) ||
        (contentStats.matchedContentUnits >= 2 && contentStats.contentCoverage >= 0.5))
    ) {
      positionProtection = bm25Info.rank === 1 ? 0.05 : 0.02;
    }

    // 1-hop graph expansion boosts linked neighbors into Top-5 without displacing Top-1 exact hits.
    const graphContribution =
      bm25Signal === 0 && vectorSignal === 0
        ? Math.min(0.24, cfg.graphWeight * graphSignal)
        : cfg.graphWeight * graphSignal;

    const relevance =
      effectiveBm25Weight * bm25Signal +
      cfg.vectorWeight * vectorSignal +
      graphContribution +
      positionProtection +
      cfg.scopeBoostWeight * scopeBoost;

    const timeDecayFactor = decayExempt
      ? 1.0
      : 1 - decaySpan + decaySpan * timeDecay;
    const hitBoostFactor = 1 + hitBoostWeight * hitBoost;

    // OpenClaw pattern: apply `minScore` BEFORE temporal decay so older relevant memories
    // pass the relevance threshold and are only ranked lower by decay.
    const preDecayScore = roundScore(
      Math.max(0, relevance * hitBoostFactor * confidenceFactor)
    );
    if (minScore !== undefined && preDecayScore < minScore) {
      continue;
    }

    const rawScore = relevance * timeDecayFactor * hitBoostFactor;
    const scaledScore = rawScore * confidenceFactor;
    const finalScore = Number.isFinite(scaledScore)
      ? roundScore(Math.max(0, scaledScore))
      : 0;

    results.push({
      entry,
      score: finalScore,
      breakdown: {
        bm25: roundScore(bm25Signal),
        vector: roundScore(vectorSignal),
        recency: roundScore(recency),
        scopeBoost: roundScore(scopeBoost),
        hitBoost: roundScore(hitBoost),
        decayExempt,
        timeDecay: roundScore(timeDecay),
        finalScore,
        matchedSnippet: buildMatchedSnippet(entry, rawQuery),
        matchedTerms:
          contentStats.matchedTerms.length > 0
            ? contentStats.matchedTerms
            : matchInfo.matchedTerms,
      },
    });
  }

  results.sort((a, b) => {
    // QMD Strong-Signal BM25 Short-Circuit: pinned exact-anchor / dominant lexical winners
    // always outrank non-pinned fuzzy/vector/preference candidates.
    const aPinned = pinnedStrongSignalIds.has(a.entry.id);
    const bPinned = pinnedStrongSignalIds.has(b.entry.id);
    if (aPinned !== bPinned) return aPinned ? -1 : 1;

    if (b.score !== a.score) return b.score - a.score;
    if (b.breakdown.bm25 !== a.breakdown.bm25) {
      return b.breakdown.bm25 - a.breakdown.bm25;
    }
    if (b.breakdown.vector !== a.breakdown.vector) {
      return b.breakdown.vector - a.breakdown.vector;
    }
    const timeCmp = b.entry.updatedAt.localeCompare(a.entry.updatedAt);
    if (timeCmp !== 0) return timeCmp;
    return a.entry.id.localeCompare(b.entry.id);
  });

  // 5. MMR diversity deduplication so near-duplicates don't crowd out Top-K
  return applyMmrDiversification(results, limit, cfg.mmrLambda, compactMatrix);
}

function roundScore(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}
