import type { MemoryEntry, MemoryType } from '../../types.js';

export const DIRECTIVE_TYPES = new Set<MemoryType>([
  'rule',
  'decision',
  'preference',
  'postmortem',
  'lesson',
  'fact',
]);

export const PERMANENT_DIRECTIVE_TYPES = new Set<MemoryType>([
  'rule',
  'preference',
  'postmortem',
]);

const CONFLICT_STOP_WORDS = new Set([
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
  'must',
  'not',
  'dont',
  'forbid',
  'forbidden',
  'disable',
  'disabled',
  'enable',
  'enabled',
  'ban',
  'banned',
  'require',
  'required',
  'default',
  'all',
  'are',
  'was',
  'were',
  'been',
  'being',
  'also',
  'only',
  'more',
  'than',
  'then',
  'project',
  'global',
  'memory',
  'note',
  'service',
  'services',
  'system',
  'rule',
  'rules',
]);

export const NEGATIVE_DIRECTIVE_RE =
  /\b(never|avoid|do not|don't|dont|forbid|forbidden|disable|disabled|ban|banned|stop using|deprecate|deprecated|no longer|drop|dropped)\b|禁止|不要|禁用|避免|不再|弃用|别用|切勿|停止使用/i;

export const POSITIVE_DIRECTIVE_RE =
  /\b(always|must|use|prefer|preferred|enable|enabled|require|required|default to|adopt|standardize)\b|必须|始终|总是|优先|使用|启用|默认|采用|统一用|只用/i;

export const REVERSAL_CUE_RE =
  /\b(instead of|instead|replace|replaces|replaced|switch(?:ed)? to|migrate(?:d)? to|moved to|changed to|supersedes?)\b|改为|改用|替换|迁移到|切换到|取代|替代/i;

/** Exact lowercase intersection of hard technical anchors between two memories. */
function sharedLowercaseAnchors(a: MemoryEntry, b: MemoryEntry): string[] {
  if (!a.anchors?.length || !b.anchors?.length) return [];
  const setB = new Set(
    b.anchors.map((s) => s.trim().toLowerCase()).filter(Boolean)
  );
  const shared: string[] = [];
  const seen = new Set<string>();
  for (const raw of a.anchors) {
    const key = raw.trim().toLowerCase();
    if (key && setB.has(key) && !seen.has(key)) {
      seen.add(key);
      shared.push(key);
    }
  }
  return shared;
}

/** Extract lexical tokens (Latin identifiers + CJK bigrams/unigrams) excluding directive stop words. */
function extractConflictTokens(text: string): Set<string> {
  const tokens = new Set<string>();
  const lower = text.toLowerCase();

  const latinMatches = lower.match(/[a-z0-9][a-z0-9._:/-]{1,}/g);
  if (latinMatches) {
    for (const raw of latinMatches) {
      const cleaned = raw.replace(/^[._:/-]+|[._:/-]+$/g, '');
      if (cleaned.length >= 2 && !CONFLICT_STOP_WORDS.has(cleaned)) {
        tokens.add(cleaned);
      }
    }
  }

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

/** Count shared non-stop lexical tokens across title + body of two memories. */
function countSharedLexicalTokens(a: MemoryEntry, b: MemoryEntry): number {
  const tokensA = extractConflictTokens(`${a.title}\n${a.content}`);
  const tokensB = extractConflictTokens(`${b.title}\n${b.content}`);
  let shared = 0;
  for (const tok of tokensA) {
    if (tokensB.has(tok)) {
      shared += 1;
    }
  }
  return shared;
}

export function orderOlderNewer(
  a: MemoryEntry,
  b: MemoryEntry
): { older: MemoryEntry; newer: MemoryEntry } {
  const timeA = a.validFrom ?? a.createdAt;
  const timeB = b.validFrom ?? b.createdAt;
  if (timeA !== timeB) {
    return timeA < timeB ? { older: a, newer: b } : { older: b, newer: a };
  }
  return a.updatedAt <= b.updatedAt
    ? { older: a, newer: b }
    : { older: b, newer: a };
}

/**
 * Deterministically detect contradictory or superseding directive memories in the
 * same scope so conflicting decisions are flagged rather than auto-merged.
 */
export function detectConflictReason(
  a: MemoryEntry,
  b: MemoryEntry,
  titleSim: number,
  contentSim: number,
  bodySim: number,
  bodyOverlap: number,
  titleOverlap: number
): string | null {
  // Rule ⑤ anti-reask: never re-flag pairs explicitly adjudicated to coexist.
  if (
    a.resolvedConflictWith?.includes(b.id) ||
    b.resolvedConflictWith?.includes(a.id)
  ) {
    return null;
  }

  // Rule ③: cross-scope `project:<slug>` vs `global` is legal override inheritance, not a conflict.
  if (a.scope.toLowerCase() !== b.scope.toLowerCase()) {
    return null;
  }

  // Rule ④ step 3: temporary `working` entries never conflict with permanent directives
  // (`rule` / `preference` / `postmortem`); permanent directives supersede/archive temporary items.
  if (
    (a.type === 'working' && PERMANENT_DIRECTIVE_TYPES.has(b.type)) ||
    (b.type === 'working' && PERMANENT_DIRECTIVE_TYPES.has(a.type))
  ) {
    return null;
  }

  if (!DIRECTIVE_TYPES.has(a.type) || !DIRECTIVE_TYPES.has(b.type)) {
    return null;
  }
  // Identical or near-identical content is a duplicate, not a conflict
  if (contentSim >= 0.85 || bodySim >= 0.78) {
    return null;
  }

  const sharedTags = a.tags.filter(
    (t) => b.tags.includes(t) && t !== a.type && t !== b.type
  );
  const topicRelated =
    titleSim >= 0.32 ||
    titleOverlap >= 0.5 ||
    (sharedTags.length > 0 && contentSim >= 0.18) ||
    contentSim >= 0.3;

  if (!topicRelated) {
    return null;
  }

  const textA = `${a.title}\n${a.content}`;
  const textB = `${b.title}\n${b.content}`;

  const negA = NEGATIVE_DIRECTIVE_RE.test(textA);
  const negB = NEGATIVE_DIRECTIVE_RE.test(textB);
  const posA = POSITIVE_DIRECTIVE_RE.test(textA);
  const posB = POSITIVE_DIRECTIVE_RE.test(textB);

  const hasPolarityClash =
    (negA && !negB && posB) || (negB && !negA && posA) || negA !== negB;
  const sharedAnchors = sharedLowercaseAnchors(a, b);
  const sharedContentTokens = countSharedLexicalTokens(a, b);
  const strongSharedSubject =
    titleOverlap >= 0.45 ||
    sharedAnchors.length > 0 ||
    sharedContentTokens >= 3;

  // 1. Direct polarity clash (one forbids/avoids while the other recommends/requires).
  //    Tightened to require strong shared topic/entity/anchor overlap to eliminate
  //    false positives on complementary rules.
  if (hasPolarityClash && strongSharedSubject) {
    return `Contradictory polarity in scope "${a.scope}" between "${a.title}" and "${b.title}"`;
  }

  // 2. One-sided replacement / migration / reversal cue on an overlapping topic
  const revA = REVERSAL_CUE_RE.test(textA);
  const revB = REVERSAL_CUE_RE.test(textB);
  if (
    revA !== revB &&
    bodySim < 0.55 &&
    (titleOverlap >= 0.4 || sharedTags.length > 0 || contentSim >= 0.22)
  ) {
    return `Superseding/migration guidance detected in scope "${a.scope}" between "${a.title}" and "${b.title}"`;
  }

  // 3. Same directive type & strongly overlapping topic title with divergent body
  if (
    a.type === b.type &&
    (a.type === 'decision' || a.type === 'preference') &&
    (titleSim >= 0.45 || titleOverlap >= 0.6) &&
    bodySim < 0.48 &&
    bodyOverlap < 0.65
  ) {
    return `Divergent ${a.type} entries on overlapping topic in scope "${a.scope}": "${a.title}" vs "${b.title}"`;
  }

  return null;
}
