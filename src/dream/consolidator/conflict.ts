import type { MemoryEntry, MemoryType } from '../../types.js';

export const DIRECTIVE_TYPES = new Set<MemoryType>([
  'rule',
  'decision',
  'preference',
  'postmortem',
  'lesson',
  'fact',
]);

export const NEGATIVE_DIRECTIVE_RE =
  /\b(never|avoid|do not|don't|dont|forbid|forbidden|disable|disabled|ban|banned|stop using|deprecate|deprecated|no longer|drop|dropped)\b|禁止|不要|禁用|避免|不再|弃用|别用|切勿|停止使用/i;

export const POSITIVE_DIRECTIVE_RE =
  /\b(always|must|use|prefer|preferred|enable|enabled|require|required|default to|adopt|standardize)\b|必须|始终|总是|优先|使用|启用|默认|采用|统一用|只用/i;

export const REVERSAL_CUE_RE =
  /\b(instead of|instead|replace|replaces|replaced|switch(?:ed)? to|migrate(?:d)? to|moved to|changed to|supersedes?)\b|改为|改用|替换|迁移到|切换到|取代|替代/i;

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
  if (a.scope.toLowerCase() !== b.scope.toLowerCase()) {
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

  // 1. Direct polarity clash (one forbids/avoids while the other recommends/requires)
  if (
    (negA && !negB && posB) ||
    (negB && !negA && posA) ||
    (negA !== negB && (titleOverlap >= 0.5 || contentSim >= 0.25))
  ) {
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
