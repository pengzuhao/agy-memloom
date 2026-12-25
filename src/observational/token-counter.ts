import type { ConversationMessage, ObservationItem } from '../types.js';

const CJK_REGEX =
  /[\u3000-\u303f\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af\uf900-\ufaff\uff00-\uffef]/g;

/**
 * Fast, zero-dependency CJK + Latin token estimator.
 *
 * Approximates subword tokenization conservatively:
 * - CJK characters & fullwidth punctuation average ~1 token per character (safe upper bound for budgets)
 * - Latin / code characters average ~4 characters per token
 */
export function estimateTokens(text: string): number {
  if (typeof text !== 'string' || !text) return 0;
  const trimmed = text.trim();
  if (!trimmed) return 0;

  const cjkMatches = trimmed.match(CJK_REGEX);
  const cjkCount = cjkMatches ? cjkMatches.length : 0;
  const nonCjkLen = Math.max(0, trimmed.length - cjkCount);
  const nonCjkTokens = Math.ceil(nonCjkLen / 4);

  return Math.max(1, cjkCount + nonCjkTokens);
}

/** Estimate total tokens across a list of conversation messages (including role framing overhead). */
export function estimateMessagesTokens(messages: ConversationMessage[]): number {
  let total = 0;
  for (const msg of messages) {
    const toolOverhead = msg.toolName ? estimateTokens(msg.toolName) + 2 : 0;
    total += 4 + toolOverhead + estimateTokens(msg.content);
  }
  return total;
}

/** Estimate total tokens across a list of formatted observations plus optional reflection summary. */
export function estimateObservationsTokens(
  observations: ObservationItem[],
  reflectionSummary = ''
): number {
  let total = reflectionSummary ? estimateTokens(reflectionSummary) + 8 : 0;
  for (const item of observations) {
    total += 6 + estimateTokens(item.summary);
  }
  return total;
}
