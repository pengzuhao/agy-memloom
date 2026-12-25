import type { MemoryEntry } from '../types.js';

/** Matches CJK Unified Ideographs, Hiragana, Katakana, and Hangul characters. */
const CJK_RUN_RE =
  /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]+/g;

/**
 * Matches ASCII/Latin/digit/underscore identifiers and compound code/path/flag/command tokens,
 * preserving leading syntax prefixes (`\restrict`, `--no-owner`, `-n`, `/internal/admin`).
 */
const WORD_OR_CODE_RE =
  /(?:\\|--?|\/)?[A-Za-z0-9_]+(?:[./:\\-][A-Za-z0-9_]+)*/g;

/** Matches pure single-token Latin/alphanumeric identifiers eligible for FTS5 prefix wildcard (`"tok"*`). */
const PURE_PREFIX_TOKEN_RE = /^[A-Za-z0-9_]{4,}$/;

/** Matches <= 3-char pure numeric tokens (e.g. `499`, `502`, `503`) excluded from trigram queries. */
const PURE_SHORT_NUMERIC_RE = /^\d{1,3}$/;

/** Matches IPv4 or wildcard IPv4 tokens (e.g. `198.18.0.12`, `198.18.x.x`). */
const IPV4_OR_WILDCARD_TOKEN_RE =
  /^(\d{1,3})\.(\d{1,3})\.(\d{1,3}|x)\.(\d{1,3}|x)(?:\/\d{1,2})?$/i;

/** Matches Kubernetes Deployment pod names `<stem>-<rsHash 7-10>-<podHash 5>`. */
const K8S_DEPLOY_POD_RE =
  /^([a-z][a-z0-9-]{2,})-([0-9a-z]{7,10})-([0-9a-z]{5})$/i;

/** Matches Kubernetes ReplicaSet / DaemonSet / Job pod names `<stem>-<hash>`. */
const K8S_SINGLE_HASH_POD_RE =
  /^([a-z][a-z0-9]+(?:-[a-z0-9]+)+)-(?:[0-9a-f]{8,10}|(?=[a-z0-9]*\d)[a-z0-9]{5})$/i;

/** Matches characters that contain at least one indexable letter, digit, underscore, or CJK char. */
const HAS_INDEXABLE_CHAR_RE =
  /[A-Za-z0-9_\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]/;

/** Cached Node built-in zero-dep Chinese word segmenter (`Intl.Segmenter`). */
const zhWordSegmenter = new Intl.Segmenter('zh', { granularity: 'word' });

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
  /** High-precision AND query (requires all phrases, words, and CJK word segments). */
  strict: string | null;
  /**
   * High-recall OR query across phrases, words, >=4-char Latin prefix wildcards,
   * CJK word segments, and short-query bigram fallbacks (does NOT emit CJK unigrams
   * when query has >= 2 CJK chars).
   */
  relaxed: string | null;
  /**
   * Last-resort fallback using non-stop CJK unigrams only when both strict and
   * relaxed queries return 0 hits.
   */
  cjkUnigramFallback: string | null;
  /** Canonical query units (phrases, words, CJK words/bigrams, standalone non-stop CJK chars) for coverage weighting. */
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
 * Strip Kubernetes Deployment / ReplicaSet / DaemonSet pod hash suffixes
 * (e.g. `wismodel-proxy-prod-7c64b499d9-92zzd` -> `wismodel-proxy-prod`).
 */
export function stripK8sPodHashSuffix(token: string): string | null {
  const trimmed = token.trim();
  const deployMatch = K8S_DEPLOY_POD_RE.exec(trimmed);
  if (deployMatch) {
    const stem = deployMatch[1]!;
    const rsHash = deployMatch[2]!;
    if (/\d/.test(rsHash) && stem.length >= 4) {
      return stem;
    }
  }
  const singleMatch = K8S_SINGLE_HASH_POD_RE.exec(trimmed);
  if (singleMatch) {
    const stem = singleMatch[1]!;
    if (stem.length >= 4) {
      return stem;
    }
  }
  return null;
}

/**
 * Extract the 2-octet IPv4 prefix (e.g. `198.18` from `198.18.0.12` or `198.18.x.x`)
 * so concrete IPs match wildcard IPv4 anchors cleanly in FTS5.
 */
export function extractIpv4Prefix(token: string): string | null {
  const m = IPV4_OR_WILDCARD_TOKEN_RE.exec(token.trim());
  if (!m) return null;
  const a = Number(m[1]);
  const b = Number(m[2]);
  if (a < 0 || a > 255 || b < 0 || b > 255) return null;
  return `${m[1]}.${m[2]}`;
}

/**
 * Segment CJK runs using Node built-in `Intl.Segmenter('zh', { granularity: 'word' })`.
 * Emits word-level segments (length >= 2) plus joined pairs of adjacent 1-char
 * non-stop CJK segments (so ICU splits like `排`+`障` -> `排障`, `写`+`入` -> `写入`,
 * `密`+`钥` -> `密钥` remain searchable without 3× n-gram bloat).
 */
export function segmentCjkWords(text: string): string[] {
  const words: string[] = [];
  const runs = text.match(CJK_RUN_RE);
  if (!runs) return words;

  for (const run of runs) {
    const segments: string[] = [];
    for (const part of zhWordSegmenter.segment(run)) {
      if (part.isWordLike && part.segment) {
        segments.push(part.segment);
      }
    }

    for (let i = 0; i < segments.length; i++) {
      const cur = segments[i]!;
      const curLen = Array.from(cur).length;
      if (curLen >= 2) {
        words.push(cur);
      } else if (curLen === 1) {
        const next = segments[i + 1];
        if (next && Array.from(next).length === 1) {
          // Pair adjacent single-char CJK tokens when neither is a stop-particle (e.g. 排+障, 写+入, 密+钥)
          if (!CJK_STOP_UNIGRAMS.has(cur) || !CJK_STOP_UNIGRAMS.has(next)) {
            words.push(cur + next);
          }
        }
      }
    }
  }

  return words;
}

/**
 * Extract CJK trigrams, bigrams, and unigrams from a text string.
 * Kept for lexical similarity, hash embeddings, and short-query fallback.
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
 * Extract normalized lexical tokens (words, split code sub-tokens, and CJK words/bigrams)
 * suitable for Jaccard/Dice similarity and snippet matching.
 */
export function extractLexicalTokens(text: string): string[] {
  const tokens: string[] = [];
  const lower = text.toLowerCase();

  const words = lower.match(WORD_OR_CODE_RE);
  if (words) {
    for (const word of words) {
      tokens.push(word);
      const parts = word.split(/[./:\\_-]+/).filter((p) => p.length > 0);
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
 * Prepare text for insertion into SQLite FTS5 (`unicode61 tokenchars '_-./:\' remove_diacritics 2`).
 * - Preserves original English/code text verbatim so syntax-prefixed tokens
 *   (`\restrict`, `--no-owner`, `/internal/admin`, `198.18.0.12`) match exactly.
 * - Splits compound identifiers (`[_./:\\-]`) into sub-parts so both
 *   `ERR_CONNECTION_REFUSED` and `connection refused` (or `src/auth/jwt-verifier.ts` and `jwt verifier`) match.
 * - Adds 2-octet IPv4 prefixes (`198.18`) for wildcard IPv4 matching (`198.18.x.x` <-> `198.18.0.12`).
 * - Uses Node built-in `Intl.Segmenter('zh', { granularity: 'word' })` instead of
 *   the 3×-bloated CJK unigram+bigram+trigram dump.
 */
export function tokenizeForFts(text: string): string {
  if (!text) return '';

  const extras: string[] = [];

  // Split compound identifiers & syntax-prefixed code tokens into sub-parts
  const codeTokens = text.match(WORD_OR_CODE_RE);
  if (codeTokens) {
    for (const tok of codeTokens) {
      // Emit 2-octet IPv4 prefix for concrete or wildcard IPv4 tokens (e.g. `198.18.x.x` -> `198.18`)
      const ipPrefix = extractIpv4Prefix(tok);
      if (ipPrefix) {
        extras.push(ipPrefix);
      }

      if (/[_./:\\-]/.test(tok)) {
        // Preserve colon-delimited values intact (e.g. `env:ack-prod-cn-hangzhou` -> `ack-prod-cn-hangzhou`)
        if (tok.includes(':')) {
          const colonParts = tok.split(':').filter((p) => p.length >= 2);
          if (colonParts.length > 1) {
            extras.push(colonParts.join(' '));
            const tail = tok.slice(tok.indexOf(':') + 1);
            if (tail.includes(':') && tail.length >= 2) {
              extras.push(tail);
            }
          }
        }
        const subParts = tok
          .split(/[_./:\\-]+/)
          .filter((p) => p.length >= 2 && !PURE_SHORT_NUMERIC_RE.test(p));
        if (subParts.length > 0) {
          extras.push(subParts.join(' '));
        }
      }
    }
  }

  // Zero-dep word-level Chinese segmentation via Intl.Segmenter (no unigram/trigram bloat!)
  const cjkWords = segmentCjkWords(text);
  if (cjkWords.length > 0) {
    extras.push(cjkWords.join(' '));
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
 * Strictly excludes `<= 3`-char pure numeric tokens (`499`, `502`, `503`) so status codes
 * never collide with unrelated substrings like `4990ms`.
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
    // Exclude <=3-char pure numeric tokens (499, 502, 503) so 499 never matches 4990ms
    if (PURE_SHORT_NUMERIC_RE.test(clean)) return;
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
      if (PURE_SHORT_NUMERIC_RE.test(word)) continue;
      add(word);
      const subParts = word
        .split(/[./:\\_-]+/)
        .filter((p) => p.length >= 3 && !PURE_SHORT_NUMERIC_RE.test(p));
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

  // Handle CJK runs using Intl.Segmenter word segmentation (+ short-query bigram fallback)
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
        const segmentedWords = segmentCjkWords(run);
        const addedWords = new Set<string>();
        for (const word of segmentedWords) {
          if (addedWords.has(word)) continue;
          addedWords.add(word);
          terms.push(word);
          const q = quoteFtsTerm(word);
          if (q) {
            strict.push(q);
            relaxed.push(q);
            units.push(word);
          }
        }

        // Keep bigrams ONLY for short CJK runs (<= 4 chars) or when Intl.Segmenter yielded 0 words
        if (chars.length <= 4 || addedWords.size === 0) {
          for (let i = 0; i < chars.length - 1; i++) {
            const bi = chars[i]! + chars[i + 1]!;
            if (addedWords.has(bi)) continue;
            terms.push(bi);
            const q = quoteFtsTerm(bi);
            if (q) {
              if (addedWords.size === 0) {
                strict.push(q);
                units.push(bi);
              }
              relaxed.push(q);
            }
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

  // Handle non-CJK words, commands, paths, syntax-prefixed flags, error codes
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

      // IPv4 prefix fallback: `198.18.0.12` -> `"198.18"` so wildcard `198.18.x.x` matches cleanly
      const ipPrefix = extractIpv4Prefix(word);
      if (ipPrefix) {
        const ipq = quoteFtsTerm(ipPrefix);
        if (ipq) {
          relaxed.push(ipq);
        }
      }

      // Kubernetes pod hash stripping: `wismodel-proxy-prod-7c64b499d9-92zzd` -> `"wismodel-proxy-prod"`
      const podStem = stripK8sPodHashSuffix(word);
      if (podStem) {
        terms.push(podStem);
        const sq = quoteFtsTerm(podStem);
        if (sq) {
          relaxed.push(sq);
        }
      }

      // Also allow sub-parts in relaxed fallback for paths/flags/snake_case/backslash commands
      const subParts = word
        .split(/[./:\\_-]+/)
        .filter((p) => p.length >= 2);
      if (subParts.length > 1 || (subParts.length === 1 && subParts[0] !== word)) {
        for (const part of subParts) {
          // Skip short numeric octets in relaxed fallback so IPv4 `198.18.0.12` doesn't flood on `12`
          if (ipPrefix && PURE_SHORT_NUMERIC_RE.test(part)) continue;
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
    // Check IPv4 wildcard match (`198.18.0.12` <-> `198.18.x.x`)
    const ipPrefix = extractIpv4Prefix(lowerUnit);
    if (
      ipPrefix &&
      (haystack.includes(`${ipPrefix}.x.x`) ||
        haystack.includes(`${ipPrefix}.*`) ||
        haystack.includes(`${ipPrefix}.0.0/`))
    ) {
      matchedUnits += 1;
      rawMatched.push(unit);
      continue;
    }
    // Check K8s pod hash stem match (`wismodel-proxy-prod-7c64b499d9-92zzd` <-> `wismodel-proxy-prod`)
    const podStem = stripK8sPodHashSuffix(lowerUnit);
    if (podStem && haystack.includes(podStem)) {
      matchedUnits += 1;
      rawMatched.push(unit);
      continue;
    }
    // Check >= 4-char Latin prefix match against word boundary
    if (PURE_PREFIX_TOKEN_RE.test(lowerUnit)) {
      const prefixRe = new RegExp(
        `(?:^|[^a-z0-9_])${escapeRegExp(lowerUnit)}[a-z0-9_]*`,
        'i'
      );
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
