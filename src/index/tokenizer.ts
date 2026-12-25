import type { MemoryEntry } from '../types.js';

/** Matches CJK Unified Ideographs, Hiragana, Katakana, and Hangul characters. */
const CJK_RUN_RE =
  /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]+/g;

/** Matches ASCII/Latin/digit/underscore identifiers and compound code/path tokens. */
const WORD_OR_CODE_RE = /[A-Za-z0-9_]+(?:[./:-][A-Za-z0-9_]+)*/g;

/** Matches pure single-token Latin/alphanumeric identifiers eligible for FTS5 prefix wildcard (`"tok"*`). */
const PURE_PREFIX_TOKEN_RE = /^[A-Za-z0-9_]{4,}$/;

/** Matches characters that contain at least one indexable letter, digit, underscore, or CJK char. */
const HAS_INDEXABLE_CHAR_RE =
  /[A-Za-z0-9_\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]/;

/**
 * High-frequency single CJK characters (particles, prepositions, common verbs/pronouns)
 * that cause false-positive matches when searched as standalone unigrams.
 */
export const CJK_STOP_UNIGRAMS = new Set<string>([
  '的', '了', '在', '是', '和', '中', '上', '下', '先', '去', '有', '这', '那',
  '就', '也', '都', '不', '我', '们', '你', '他', '她', '它', '把', '被', '让',
  '给', '对', '与', '或', '及', '为', '之', '以', '于', '到', '从', '会', '要',
  '能', '可', '很', '更', '再', '又', '还', '但', '而', '并', '且', '吗', '呢',
  '吧', '啊', '呀', '哦', '嗯', '真', '好', '大', '小', '多', '少', '个', '些',
  '每', '各', '一', '二', '三', '人', '事', '时', '后', '前', '里', '外', '内',
  '间', '边', '用', '做', '看', '说', '想', '来', '回', '走', '吃', '买', '找',
  '问', '写', '读', '把', '得', '着', '过', '么', '什', '怎', '样', '其', '所',
]);

export interface ParsedFtsQueries {
  /** High-precision AND query (requires all phrases, words, and CJK bigrams). */
  strict: string | null;
  /**
   * High-recall OR query across phrases, words, >=4-char Latin prefix wildcards,
   * and CJK bigrams (does NOT emit CJK unigrams when query has >= 2 CJK chars).
   */
  relaxed: string | null;
  /**
   * Last-resort fallback using non-stop CJK unigrams only when both strict and
   * bigram-relaxed queries return 0 hits.
   */
  cjkUnigramFallback: string | null;
  /** Canonical query units (phrases, words, CJK bigrams, standalone non-stop CJK chars) for coverage weighting. */
  queryUnits: string[];
  /** Non-stop CJK unigrams extracted from the query (for last-resort coverage checks). */
  cjkNonStopUnigrams: string[];
  /** Total count of CJK characters across the query. */
  totalCjkChars: number;
  /** Extracted human-meaningful search terms for snippet generation and UI highlighting. */
  terms: string[];
}

export interface QueryMatchInfo {
  /** Number of canonical queryUnits matched in the entry. */
  matchedUnits: number;
  /** Total canonical queryUnits in the query. */
  totalUnits: number;
  /** Fraction in [0, 1] of queryUnits matched. */
  coverage: number;
  /** Number of non-stop CJK unigrams matched in the entry. */
  matchedCjkUnigrams: number;
  /** Deduplicated human-readable matched terms for `<mark>` UI highlighting. */
  matchedTerms: string[];
}

/**
 * Extract CJK trigrams, bigrams, and unigrams from a text string.
 * Bigrams & trigrams capture phrase semantics (e.g. "线上排障" -> bigrams ["线上", "上排", "排障"],
 * trigrams ["线上排", "上排障"]), while unigrams support single-character lookups and partial recall.
 */
export function extractCjkTokens(text: string): {
  trigrams: string[];
  bigrams: string[];
  unigrams: string[];
} {
  const trigrams: string[] = [];
  const bigrams: string[] = [];
  const unigrams: string[] = [];
  const runs = text.match(CJK_RUN_RE);
  if (!runs) {
    return { trigrams, bigrams, unigrams };
  }

  for (const run of runs) {
    const chars = Array.from(run);
    for (let i = 0; i < chars.length; i++) {
      unigrams.push(chars[i]!);
      if (i + 1 < chars.length) {
        bigrams.push(chars[i]! + chars[i + 1]!);
      }
      if (i + 2 < chars.length) {
        trigrams.push(chars[i]! + chars[i + 1]! + chars[i + 2]!);
      }
    }
  }
  return { trigrams, bigrams, unigrams };
}

/**
 * Extract normalized lexical tokens (words, split code sub-tokens, and CJK bigrams/unigrams)
 * suitable for Jaccard/Dice similarity and snippet matching.
 */
export function extractLexicalTokens(text: string): string[] {
  const tokens: string[] = [];
  const lower = text.toLowerCase();

  const words = lower.match(WORD_OR_CODE_RE);
  if (words) {
    for (const word of words) {
      tokens.push(word);
      const parts = word.split(/[./:_-]+/).filter((p) => p.length > 0);
      if (parts.length > 1) {
        for (const part of parts) {
          tokens.push(part);
        }
      }
    }
  }

  const { bigrams, unigrams } = extractCjkTokens(text);
  for (const bi of bigrams) {
    tokens.push(bi);
  }
  if (bigrams.length === 0) {
    for (const uni of unigrams) {
      if (!CJK_STOP_UNIGRAMS.has(uni)) {
        tokens.push(uni);
      }
    }
  } else {
    const runs = text.match(CJK_RUN_RE);
    if (runs) {
      for (const run of runs) {
        if (Array.from(run).length === 1 && !CJK_STOP_UNIGRAMS.has(run)) {
          tokens.push(run);
        }
      }
    }
  }

  return tokens;
}

/**
 * Prepare text for insertion into SQLite FTS5 (`unicode61 tokenchars '_'`).
 * Preserves original English/code text for exact matching and phrase proximity,
 * adds split sub-parts for snake_case identifiers, and appends CJK bigrams + unigrams.
 */
export function tokenizeForFts(text: string): string {
  if (!text) return '';

  const extras: string[] = [];

  // Split underscore identifiers so both `ERR_CONNECTION_REFUSED` and `connection refused` match.
  const identifiers = text.match(/[A-Za-z0-9]+(?:_[A-Za-z0-9]+)+/g);
  if (identifiers) {
    for (const ident of identifiers) {
      extras.push(ident.replaceAll('_', ' '));
    }
  }

  const { trigrams, bigrams, unigrams } = extractCjkTokens(text);
  if (trigrams.length > 0) {
    extras.push(trigrams.join(' '));
  }
  if (bigrams.length > 0) {
    extras.push(bigrams.join(' '));
  }
  if (unigrams.length > 0) {
    extras.push(unigrams.join(' '));
  }

  return extras.length > 0 ? `${text}\n${extras.join(' ')}` : text;
}

/** Matches ASCII control characters (including NUL) that can break FTS5 C-string parsing. */
const CONTROL_CHARS_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g;

const MAX_STRICT_FTS_CLAUSES = 64;
const MAX_RELAXED_FTS_CLAUSES = 128;
const MAX_FALLBACK_FTS_CLAUSES = 64;
const MAX_TRIGRAM_FTS_CLAUSES = 64;

/** Safely quote a token or phrase for SQLite FTS5 MATCH syntax. */
export function quoteFtsTerm(term: string): string | null {
  const cleaned = term.replace(CONTROL_CHARS_RE, ' ').trim();
  if (!cleaned || !HAS_INDEXABLE_CHAR_RE.test(cleaned)) {
    return null;
  }
  const escaped = cleaned.replaceAll('"', '""');
  return `"${escaped}"`;
}

/** Safely quote a >=4-char Latin token with FTS5 prefix wildcard (`"postgre"*`). */
function quoteFtsPrefix(term: string): string | null {
  const cleaned = term.replace(CONTROL_CHARS_RE, '').trim();
  if (!PURE_PREFIX_TOKEN_RE.test(cleaned)) {
    return null;
  }
  const escaped = cleaned.replaceAll('"', '""');
  return `"${escaped}"*`;
}

/**
 * Build a safe FTS5 `trigram` MATCH expression for >= 3-character CJK runs and Latin terms.
 * Returns null if the query contains no >= 3-char indexable substrings.
 */
export function buildFtsTrigramQuery(rawQuery: string): string | null {
  const trimmed = rawQuery.replace(CONTROL_CHARS_RE, ' ').trim();
  if (!trimmed) {
    return null;
  }

  const parts: string[] = [];
  const seen = new Set<string>();
  const add = (term: string): void => {
    if (parts.length >= MAX_TRIGRAM_FTS_CLAUSES) return;
    const clean = term.trim();
    if (Array.from(clean).length < 3) return;
    const quoted = quoteFtsTerm(clean);
    if (quoted && !seen.has(quoted)) {
      seen.add(quoted);
      parts.push(quoted);
    }
  };

  const cjkRuns = trimmed.match(CJK_RUN_RE);
  if (cjkRuns) {
    for (const run of cjkRuns) {
      const chars = Array.from(run);
      if (chars.length >= 3) {
        // Use 3-char sliding windows so partial 3+ char CJK phrase overlaps match cleanly in trigram FTS5
        for (let i = 0; i <= chars.length - 3; i++) {
          add(chars.slice(i, i + 3).join(''));
          if (parts.length >= MAX_TRIGRAM_FTS_CLAUSES) break;
        }
      }
      if (parts.length >= MAX_TRIGRAM_FTS_CLAUSES) break;
    }
  }

  const nonCjk = trimmed.replace(CJK_RUN_RE, ' ');
  const words = nonCjk.match(WORD_OR_CODE_RE);
  if (words) {
    for (const word of words) {
      add(word);
      const subParts = word.split(/[./:_-]+/).filter((p) => p.length >= 3);
      if (subParts.length > 1) {
        for (const sub of subParts) {
          add(sub);
        }
      }
      if (parts.length >= MAX_TRIGRAM_FTS_CLAUSES) break;
    }
  }

  return parts.length > 0 ? parts.join(' OR ') : null;
}

/**
 * Build safe, injection-proof SQLite FTS5 strict (AND), relaxed (OR), and last-resort
 * CJK unigram fallback queries from arbitrary user input.
 */
export function buildFtsQueries(rawQuery: string): ParsedFtsQueries {
  const trimmed = rawQuery.replace(CONTROL_CHARS_RE, ' ').trim();
  if (!trimmed) {
    return {
      strict: null,
      relaxed: null,
      cjkUnigramFallback: null,
      queryUnits: [],
      cjkNonStopUnigrams: [],
      totalCjkChars: 0,
      terms: [],
    };
  }

  const strictParts: string[] = [];
  const relaxedParts: string[] = [];
  const unigramFallbackParts: string[] = [];
  const queryUnits: string[] = [];
  const cjkNonStopUnigrams: string[] = [];
  const terms: string[] = [];

  const seenRelaxed = new Set<string>();
  const seenFallback = new Set<string>();
  const seenUnits = new Set<string>();
  const seenUnigrams = new Set<string>();
  const seenTerms = new Set<string>();
  let totalCjkChars = 0;

  const addTerm = (term: string): void => {
    const t = term.trim();
    if (!t) return;
    const key = t.toLowerCase();
    if (!seenTerms.has(key)) {
      seenTerms.add(key);
      terms.push(t);
    }
  };

  const addUnit = (unit: string): void => {
    const u = unit.trim();
    if (!u) return;
    const key = u.toLowerCase();
    if (!seenUnits.has(key)) {
      seenUnits.add(key);
      queryUnits.push(u);
    }
  };

  const addRelaxed = (expr: string | null): void => {
    if (!expr) return;
    if (!seenRelaxed.has(expr)) {
      seenRelaxed.add(expr);
      relaxedParts.push(expr);
    }
  };

  const addFallbackUnigram = (ch: string): void => {
    if (CJK_STOP_UNIGRAMS.has(ch)) return;
    if (!seenUnigrams.has(ch)) {
      seenUnigrams.add(ch);
      cjkNonStopUnigrams.push(ch);
    }
    const q = quoteFtsTerm(ch);
    if (q && !seenFallback.has(q)) {
      seenFallback.add(q);
      unigramFallbackParts.push(q);
    }
  };

  // Count total CJK characters across the entire query first
  const allCjkRuns = trimmed.match(CJK_RUN_RE);
  if (allCjkRuns) {
    for (const run of allCjkRuns) {
      totalCjkChars += Array.from(run).length;
    }
  }

  // 1. Extract explicit quoted phrases first (e.g. "kubectl get pods").
  const quotedPhraseRe = /"([^"]+)"/g;
  let match: RegExpExecArray | null;
  while ((match = quotedPhraseRe.exec(trimmed)) !== null) {
    const phrase = match[1]?.trim();
    if (!phrase) continue;
    addTerm(phrase);

    const hasCjk = CJK_RUN_RE.test(phrase);
    CJK_RUN_RE.lastIndex = 0;

    if (!hasCjk) {
      const q = quoteFtsTerm(phrase);
      if (q) {
        strictParts.push(q);
        addRelaxed(q);
        addUnit(phrase);
      }
    } else {
      const sub = extractSegmentParts(phrase, totalCjkChars);
      for (const s of sub.strict) strictParts.push(s);
      for (const r of sub.relaxed) addRelaxed(r);
      for (const u of sub.units) addUnit(u);
      for (const c of sub.cjkUnigrams) addFallbackUnigram(c);
      for (const t of sub.terms) addTerm(t);
    }
  }
  const remainder = trimmed.replace(quotedPhraseRe, ' ');

  // 2. Process remaining unquoted text.
  const seg = extractSegmentParts(remainder, totalCjkChars);
  for (const s of seg.strict) strictParts.push(s);
  for (const r of seg.relaxed) addRelaxed(r);
  for (const u of seg.units) addUnit(u);
  for (const c of seg.cjkUnigrams) addFallbackUnigram(c);
  for (const t of seg.terms) addTerm(t);

  const uniqueStrict = Array.from(new Set(strictParts)).slice(
    0,
    MAX_STRICT_FTS_CLAUSES
  );
  const boundedRelaxed = relaxedParts.slice(0, MAX_RELAXED_FTS_CLAUSES);
  const boundedFallback = unigramFallbackParts.slice(0, MAX_FALLBACK_FTS_CLAUSES);
  const strict = uniqueStrict.length > 0 ? uniqueStrict.join(' ') : null;
  const relaxed =
    boundedRelaxed.length > 0 ? boundedRelaxed.join(' OR ') : strict;
  const cjkUnigramFallback =
    boundedFallback.length > 0 ? boundedFallback.join(' OR ') : null;

  return {
    strict,
    relaxed,
    cjkUnigramFallback,
    queryUnits,
    cjkNonStopUnigrams,
    totalCjkChars,
    terms,
  };
}

function extractSegmentParts(
  text: string,
  totalQueryCjkChars: number
): {
  strict: string[];
  relaxed: string[];
  units: string[];
  cjkUnigrams: string[];
  terms: string[];
} {
  const strict: string[] = [];
  const relaxed: string[] = [];
  const units: string[] = [];
  const cjkUnigrams: string[] = [];
  const terms: string[] = [];

  // Handle CJK runs
  const cjkRuns = text.match(CJK_RUN_RE);
  if (cjkRuns) {
    for (const run of cjkRuns) {
      terms.push(run);
      const chars = Array.from(run);
      if (chars.length === 1) {
        const ch = chars[0]!;
        const q = quoteFtsTerm(ch);
        if (q) {
          // Only include single-char stop unigram if the entire query is that single char
          if (!CJK_STOP_UNIGRAMS.has(ch) || totalQueryCjkChars === 1) {
            strict.push(q);
            relaxed.push(q);
            units.push(ch);
          }
          if (!CJK_STOP_UNIGRAMS.has(ch)) {
            cjkUnigrams.push(ch);
          }
        }
      } else {
        // Multi-char CJK run: prioritize bigrams in BOTH strict and relaxed.
        // Do NOT emit CJK unigrams into relaxed when query has >= 2 CJK chars!
        for (let i = 0; i < chars.length - 1; i++) {
          const bi = chars[i]! + chars[i + 1]!;
          terms.push(bi);
          const q = quoteFtsTerm(bi);
          if (q) {
            strict.push(q);
            relaxed.push(q);
            units.push(bi);
          }
        }
        // Collect non-stop unigrams ONLY for last-resort fallback (never in relaxed)
        for (const ch of chars) {
          if (!CJK_STOP_UNIGRAMS.has(ch)) {
            cjkUnigrams.push(ch);
          }
        }
      }
    }
  }

  // Handle non-CJK words, commands, paths, error codes
  const nonCjk = text.replace(CJK_RUN_RE, ' ');
  const wordMatches = nonCjk.match(WORD_OR_CODE_RE);
  if (wordMatches) {
    for (const word of wordMatches) {
      terms.push(word);
      units.push(word);
      const q = quoteFtsTerm(word);
      if (q) {
        strict.push(q);
        relaxed.push(q);
      }
      // Add FTS5 prefix wildcard in relaxed for >= 4-char pure Latin tokens (e.g. "postgre"* -> postgresql)
      const prefixExpr = quoteFtsPrefix(word);
      if (prefixExpr) {
        relaxed.push(prefixExpr);
      }
      // Also allow sub-parts in relaxed fallback for paths/flags/snake_case
      const subParts = word.split(/[./:_-]+/).filter((p) => p.length >= 2);
      if (subParts.length > 1) {
        for (const part of subParts) {
          terms.push(part);
          const pq = quoteFtsTerm(part);
          if (pq) {
            relaxed.push(pq);
          }
          const subPrefix = quoteFtsPrefix(part);
          if (subPrefix) {
            relaxed.push(subPrefix);
          }
        }
      }
    }
  }

  return { strict, relaxed, units, cjkUnigrams, terms };
}

/**
 * Inspect how well a memory entry matches a parsed query, returning both unit
 * coverage (`matchedUnits / totalUnits`) and clean human-readable `matchedTerms`
 * for UI `<mark>` highlighting.
 */
export function computeQueryMatchInfo(
  entry: Pick<MemoryEntry, 'title' | 'summary' | 'content' | 'tags'> & {
    keywords?: string[];
    anchors?: string[];
  },
  parsed: ParsedFtsQueries
): QueryMatchInfo {
  const haystack = [
    entry.title,
    (entry.keywords ?? []).join(' '),
    entry.summary ?? '',
    (entry.tags ?? []).join(' '),
    (entry.anchors ?? []).join(' '),
    entry.content,
  ]
    .join('\n')
    .toLowerCase();

  let matchedUnits = 0;
  const rawMatched: string[] = [];

  for (const unit of parsed.queryUnits) {
    const lowerUnit = unit.toLowerCase();
    if (haystack.includes(lowerUnit)) {
      matchedUnits += 1;
      rawMatched.push(unit);
      continue;
    }
    // Check >= 4-char Latin prefix match against word boundary
    if (PURE_PREFIX_TOKEN_RE.test(lowerUnit)) {
      const prefixRe = new RegExp(`(?:^|[^a-z0-9_])${escapeRegExp(lowerUnit)}[a-z0-9_]*`, 'i');
      if (prefixRe.test(haystack)) {
        matchedUnits += 1;
        rawMatched.push(unit);
      }
    }
  }

  // Also check full CJK runs / quoted phrases from `parsed.terms` for cleaner UI highlights
  const fullTermMatches: string[] = [];
  for (const term of parsed.terms) {
    const lower = term.toLowerCase();
    if (lower.length >= 2 && haystack.includes(lower)) {
      fullTermMatches.push(term);
    }
  }

  let matchedCjkUnigrams = 0;
  for (const ch of parsed.cjkNonStopUnigrams) {
    if (haystack.includes(ch)) {
      matchedCjkUnigrams += 1;
    }
  }

  // Deduplicate and drop redundant sub-bigrams already covered by a longer matched term
  const combined = [...fullTermMatches, ...rawMatched].sort(
    (a, b) => b.length - a.length
  );
  const matchedTerms: string[] = [];
  const seenLower = new Set<string>();
  for (const term of combined) {
    const lower = term.toLowerCase();
    if (seenLower.has(lower)) continue;
    const coveredByLonger = matchedTerms.some((existing) =>
      existing.toLowerCase().includes(lower)
    );
    if (coveredByLonger) continue;
    seenLower.add(lower);
    matchedTerms.push(term);
  }

  const totalUnits = parsed.queryUnits.length;
  const coverage = totalUnits > 0 ? matchedUnits / totalUnits : 0;

  return {
    matchedUnits,
    totalUnits,
    coverage,
    matchedCjkUnigrams,
    matchedTerms,
  };
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Extract a concise, human-readable snippet from a memory entry centered
 * around the strongest query match (never exposing internal FTS tokenization artifacts).
 */
export function buildMatchedSnippet(
  entry: Pick<MemoryEntry, 'title' | 'summary' | 'content'>,
  rawQuery: string,
  maxLength = 200
): string {
  const sourceText = (entry.content || entry.summary || entry.title || '')
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{2,}/g, ' · ')
    .replace(/\n/g, ' ')
    .trim();

  if (!sourceText) {
    return entry.title.slice(0, maxLength);
  }

  if (sourceText.length <= maxLength) {
    return sourceText;
  }

  const trimmedQuery = rawQuery.trim();
  const { terms } = buildFtsQueries(trimmedQuery);
  const lowerSource = sourceText.toLowerCase();

  // Prefer exact query match, then longest matching term
  const candidates = [trimmedQuery, ...terms]
    .filter((t) => t.length > 0)
    .sort((a, b) => b.length - a.length);

  let matchIdx = -1;
  let matchLen = 0;
  for (const term of candidates) {
    const idx = lowerSource.indexOf(term.toLowerCase());
    if (idx !== -1) {
      matchIdx = idx;
      matchLen = term.length;
      break;
    }
  }

  if (matchIdx === -1) {
    return `${sourceText.slice(0, maxLength - 3).trimEnd()}...`;
  }

  const contextBefore = Math.floor((maxLength - matchLen) * 0.35);
  let start = Math.max(0, matchIdx - contextBefore);
  let end = Math.min(sourceText.length, start + maxLength);
  if (end - start < maxLength && start > 0) {
    start = Math.max(0, end - maxLength);
  }

  // Nudge start/end to whitespace boundaries for ASCII text when nearby
  if (start > 0) {
    const spaceIdx = sourceText.indexOf(' ', start);
    if (spaceIdx !== -1 && spaceIdx - start <= 12 && spaceIdx < matchIdx) {
      start = spaceIdx + 1;
    }
  }
  if (end < sourceText.length) {
    const lastSpace = sourceText.lastIndexOf(' ', end);
    if (
      lastSpace !== -1 &&
      end - lastSpace <= 12 &&
      lastSpace > matchIdx + matchLen
    ) {
      end = lastSpace;
    }
  }

  const prefix = start > 0 ? '...' : '';
  const suffix = end < sourceText.length ? '...' : '';
  return `${prefix}${sourceText.slice(start, end).trim()}${suffix}`;
}
