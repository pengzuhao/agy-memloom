import type { MemoryEntry, MemorySource, MemoryType } from '../../types.js';
import { extractHardAnchors } from '../../vault/extract.js';
import { isImmutableBodyMemory } from '../../vault/quality.js';
import { mergeAnchors } from '../wiki-compiler.js';
import {
  classifyDuplicateMergeMode,
  jaccardSimilarity,
  mergeKeywords,
  normalizeBodyForComparison,
  tokenizeForSimilarity,
} from './dedup.js';
import type {
  ProceduralDeltaSections,
  SynthesizedMergeResult,
} from './types.js';

export const PROCEDURAL_MEMORY_TYPES = new Set<MemoryType>([
  'lesson',
  'postmortem',
  'rule',
]);

export function isProceduralMemoryType(type: MemoryType): boolean {
  return PROCEDURAL_MEMORY_TYPES.has(type);
}

const TRIGGER_HEADER_RE = /^#{2,4}\s*(?:Trigger\s*\/\s*Symptom|Trigger|Symptom|触发条件|故障现象|根因现象)\s*$/i;
const ANTI_PATTERN_HEADER_RE =
  /^#{2,4}\s*(?:Anti-?Patterns?\s*(?:\(What Failed\))?|What Failed|Pitfalls?|反模式|失败尝试|避坑)\s*$/i;
const RESOLUTION_HEADER_RE =
  /^#{2,4}\s*(?:Verified Resolution|Resolution|Solution|Fix|Workaround|验证修复|修复方案|规范要求)\s*$/i;
const PROVENANCE_HEADER_RE = /^#{2,4}\s*(?:Provenance|Source|Sources|来源与演进|溯源)\s*$/i;

const PROVENANCE_LINE_RE = /^_?Merged from\s+.+_?$/i;
const HR_DIVIDER_RE = /^\s*(?:---+|\*\*\*+|___+)\s*$/;

const ANTI_PATTERN_CUE_RE =
  /\b(?:anti-?pattern|do not|don't|dont|never|avoid|failed attempt|didn't work|did not work|doesn't work|does not work|pitfall|gotcha|mistake|wrong approach|caused regression|breaks? when|tried\s+.{1,60}\s+but\s+(?:failed|broke|did not work|didn't work)|ineffective)\b|不要|切勿|禁止|避免|踩坑|失败尝试|无效|行不通|不要尝试|反模式|误区|千万别|试图.+但失败/i;

const TRIGGER_SYMPTOM_CUE_RE =
  /\b(?:trigger|symptom|root cause|caused by|fails? when|error|exception|timeout|oomkilled|econnreset|enoent|crash(?:es|ed)?|incident|occurs? when|reproduces? when|exit code\s+\d+|50[234]\b|429\b)\b|根因|报错|异常|超时|症状|触发|故障|崩溃|排查发现|出现.+错误|当.+失败|退出码/i;

function formatProvenanceEntry(
  source: MemorySource | undefined,
  fallbackEntry: MemoryEntry,
  ranAt: string
): string {
  const effectiveSource: MemorySource = source ?? {
    connector: 'dream',
    ref: fallbackEntry.filePath || fallbackEntry.id,
    title: fallbackEntry.title,
    ingestedAt: ranAt,
  };
  const label = effectiveSource.title
    ? `${effectiveSource.connector}: ${effectiveSource.title} (${effectiveSource.ref})`
    : `${effectiveSource.connector} (${effectiveSource.ref})`;
  const datePart = effectiveSource.ingestedAt || ranAt;
  return `Merged from ${label} on ${datePart}`;
}

function stripBulletPrefix(line: string): string {
  return line.replace(/^\s*(?:[-*•]|\d+[.)])\s+/, '').trim();
}

/**
 * Split prose/Markdown into atomic claims while preserving fenced code blocks
 * intact and stripping raw `---` concatenation dividers.
 */
export function extractAtomicClaims(content: string): {
  claims: string[];
  provenance: string[];
} {
  const normalized = content.replace(/\r\n/g, '\n').trim();
  if (!normalized) {
    return { claims: [], provenance: [] };
  }

  const claims: string[] = [];
  const provenance: string[] = [];

  // Split out fenced code blocks so they are never broken mid-block
  const blockParts = normalized.split(/(```[\s\S]*?```|~~~[\s\S]*?~~~)/g);

  for (const part of blockParts) {
    if (!part || !part.trim()) continue;
    if (/^(?:```|~~~)/.test(part.trim())) {
      claims.push(part.trim());
      continue;
    }

    const lines = part.split('\n');
    let paraBuffer: string[] = [];

    const flushPara = () => {
      const joined = paraBuffer.join(' ').replace(/\s+/g, ' ').trim();
      paraBuffer = [];
      if (!joined) return;
      if (PROVENANCE_LINE_RE.test(joined)) {
        provenance.push(joined.replace(/^_+|_+$/g, '').trim());
        return;
      }
      // Split multi-sentence paragraphs into atomic claims so duplicate sentences can be dropped
      const sentences = splitIntoSentences(joined);
      for (const s of sentences) {
        if (s.trim()) claims.push(s.trim());
      }
    };

    for (const rawLine of lines) {
      const trimmed = rawLine.trim();
      if (!trimmed) {
        flushPara();
        continue;
      }
      if (HR_DIVIDER_RE.test(trimmed)) {
        flushPara();
        continue;
      }
      if (PROVENANCE_LINE_RE.test(trimmed)) {
        flushPara();
        provenance.push(trimmed.replace(/^_+|_+$/g, '').trim());
        continue;
      }
      if (/^#{1,6}\s+/.test(trimmed)) {
        flushPara();
        // Skip structural headers when extracting atomic body claims
        continue;
      }
      if (/^\s*(?:[-*•]|\d+[.)])\s+/.test(rawLine)) {
        flushPara();
        const bullet = stripBulletPrefix(rawLine);
        if (bullet) {
          if (PROVENANCE_LINE_RE.test(bullet)) {
            provenance.push(bullet.replace(/^_+|_+$/g, '').trim());
          } else {
            claims.push(bullet);
          }
        }
        continue;
      }
      paraBuffer.push(trimmed);
    }
    flushPara();
  }

  return { claims, provenance };
}

function splitIntoSentences(paragraph: string): string[] {
  // Protect inline code spans from sentence splitting
  const codePlaceholders: string[] = [];
  const masked = paragraph.replace(/`[^`]+`/g, (match) => {
    const idx = codePlaceholders.push(match) - 1;
    return `\uE000CODE${idx}\uE001`;
  });

  const parts = masked
    .split(/(?<=[.!?])\s+(?=[A-Z0-9\u4e00-\u9fff`"'“（(])|(?<=[。！？；])(?!\s*$)/)
    .map((s) =>
      s
        .replace(/\uE000CODE(\d+)\uE001/g, (_m, i) => codePlaceholders[Number(i)] ?? '')
        .trim()
    )
    .filter(Boolean);

  return parts.length > 0 ? parts : [paragraph];
}

function extractInlineTechnicalTokens(text: string): Set<string> {
  const tokens = new Set<string>();
  for (const anchor of extractHardAnchors('', text)) {
    tokens.add(anchor.toLowerCase());
  }
  const backticks = text.match(/`([^`]+)`/g);
  if (backticks) {
    for (const b of backticks) {
      const inner = b.slice(1, -1).trim().toLowerCase();
      if (inner.length >= 2) tokens.add(inner);
    }
  }
  return tokens;
}

/** Check whether `incoming` is already semantically/lexically covered by any claim in `existing`. */
function isClaimRedundant(existing: readonly string[], incoming: string): boolean {
  const normInc = normalizeBodyForComparison(incoming);
  if (!normInc) return true;

  const incTokens = tokenizeForSimilarity(incoming);
  const incTech = extractInlineTechnicalTokens(incoming);

  for (const ex of existing) {
    const normEx = normalizeBodyForComparison(ex);
    if (normEx === normInc || normEx.includes(normInc)) {
      return true;
    }

    // Never drop a claim that introduces a new verbatim command/flag/error anchor
    const exTech = extractInlineTechnicalTokens(ex);
    let hasNovelAnchor = false;
    for (const tok of incTech) {
      if (!exTech.has(tok) && !normEx.includes(tok)) {
        hasNovelAnchor = true;
        break;
      }
    }
    if (hasNovelAnchor) {
      continue;
    }

    if (incTokens.size === 0) continue;
    const exTokens = tokenizeForSimilarity(ex);
    let covered = 0;
    for (const t of incTokens) {
      if (exTokens.has(t)) covered += 1;
    }
    const coverage = covered / incTokens.size;
    const jaccard = jaccardSimilarity(exTokens, incTokens);
    if (coverage >= 0.85 && jaccard >= 0.65) {
      return true;
    }
  }

  return false;
}

function appendUniqueClaims(
  targetList: string[],
  incoming: readonly string[]
): number {
  let added = 0;
  for (const raw of incoming) {
    const cleaned = raw.trim();
    if (!cleaned) continue;
    if (!isClaimRedundant(targetList, cleaned)) {
      targetList.push(cleaned);
      added += 1;
    }
  }
  return added;
}

function classifyProceduralClaim(
  claim: string
): 'triggers' | 'antiPatterns' | 'resolutions' {
  // Always check anti-patterns FIRST so failed attempts / warnings are never collapsed away
  if (ANTI_PATTERN_CUE_RE.test(claim)) {
    return 'antiPatterns';
  }
  if (TRIGGER_SYMPTOM_CUE_RE.test(claim)) {
    return 'triggers';
  }
  return 'resolutions';
}

/** Parse structured procedural Delta sections (and classify any unstructured prose) from Markdown content. */
export function parseProceduralSections(content: string): ProceduralDeltaSections {
  const sections: ProceduralDeltaSections = {
    triggers: [],
    antiPatterns: [],
    resolutions: [],
    provenance: [],
  };

  const normalized = content.replace(/\r\n/g, '\n').trim();
  if (!normalized) return sections;

  const lines = normalized.split('\n');
  let activeBucket: keyof ProceduralDeltaSections | null = null;
  let chunkLines: string[] = [];

  const flushChunk = () => {
    const chunkText = chunkLines.join('\n').trim();
    chunkLines = [];
    if (!chunkText) return;

    const { claims, provenance } = extractAtomicClaims(chunkText);
    appendUniqueClaims(sections.provenance, provenance);

    if (activeBucket === 'provenance') {
      appendUniqueClaims(sections.provenance, claims);
      return;
    }

    if (activeBucket) {
      appendUniqueClaims(sections[activeBucket], claims);
      return;
    }

    for (const claim of claims) {
      const bucket = classifyProceduralClaim(claim);
      appendUniqueClaims(sections[bucket], [claim]);
    }
  };

  let inFence = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (/^(?:```|~~~)/.test(trimmed)) {
      inFence = !inFence;
      chunkLines.push(line);
      continue;
    }
    if (!inFence) {
      if (TRIGGER_HEADER_RE.test(trimmed)) {
        flushChunk();
        activeBucket = 'triggers';
        continue;
      }
      if (ANTI_PATTERN_HEADER_RE.test(trimmed)) {
        flushChunk();
        activeBucket = 'antiPatterns';
        continue;
      }
      if (RESOLUTION_HEADER_RE.test(trimmed)) {
        flushChunk();
        activeBucket = 'resolutions';
        continue;
      }
      if (PROVENANCE_HEADER_RE.test(trimmed)) {
        flushChunk();
        activeBucket = 'provenance';
        continue;
      }
    }
    chunkLines.push(line);
  }
  flushChunk();

  return sections;
}

function formatBulletItem(item: string): string {
  const trimmed = item.trim();
  if (/^(?:```|~~~)/.test(trimmed)) {
    return trimmed;
  }
  return `- ${trimmed}`;
}

function renderProceduralSections(sections: ProceduralDeltaSections): string {
  const blocks: string[] = [];

  if (sections.triggers.length > 0) {
    blocks.push(
      `### Trigger / Symptom\n${sections.triggers.map(formatBulletItem).join('\n')}`
    );
  }
  if (sections.antiPatterns.length > 0) {
    blocks.push(
      `### Anti-Patterns (What Failed)\n${sections.antiPatterns.map(formatBulletItem).join('\n')}`
    );
  }
  if (sections.resolutions.length > 0) {
    blocks.push(
      `### Verified Resolution\n${sections.resolutions.map(formatBulletItem).join('\n')}`
    );
  }
  if (sections.provenance.length > 0) {
    blocks.push(
      `### Provenance\n${sections.provenance.map(formatBulletItem).join('\n')}`
    );
  }

  return blocks.join('\n\n').trim();
}

/**
 * Synthesize two near-duplicate memories cleanly without raw `---` concatenation bloat:
 * - Identical / >=85% covered duplicates -> `'contained'` (no prose mutation)
 * - Strict superset duplicate -> `'superset'` (replace cleanly with provenance)
 * - Procedural/experiential types (`lesson`, `postmortem`, `rule`) -> `'delta_procedural'`
 *   structured incremental Delta sections preserving all anti-patterns, edge-case details,
 *   and verbatim `anchors`
 * - Declarative types (`fact`, `decision`, `preference`, `note`, etc.) -> `'atomic_claims'`
 *   deduplicating restated facts/sentences and appending only novel atomic claims + provenance.
 */
export function synthesizeMergedMemoryContent(
  target: MemoryEntry,
  duplicate: MemoryEntry,
  options?: { ranAt?: string }
): SynthesizedMergeResult {
  const ranAt = options?.ranAt ?? new Date().toISOString();
  const preservedAnchors = mergeAnchors(target.anchors, duplicate.anchors);
  const mergedKeywords = mergeKeywords(target.keywords, duplicate.keywords);
  const mergedTags = Array.from(new Set([...target.tags, ...duplicate.tags]));
  const baseMode = classifyDuplicateMergeMode(target.content, duplicate.content);

  // Hard verbatim barrier: NEVER run delta_procedural, superset replace, or heading-stripping
  // synthesis on postmortem/rule/verbatim:true/pinned:true memories.
  if (isImmutableBodyMemory(target) || isImmutableBodyMemory(duplicate)) {
    if (
      baseMode === 'contained' &&
      duplicate.verbatim !== true &&
      duplicate.pinned !== true
    ) {
      return {
        mode: 'contained',
        content: target.content,
        includesProvenance: false,
        addedClaimsCount: 0,
        preservedAntiPatternsCount: 0,
        preservedAnchors,
        mergedKeywords,
        mergedTags,
      };
    }
    return {
      mode: 'immutable_skip',
      content: target.content,
      includesProvenance: false,
      addedClaimsCount: 0,
      preservedAntiPatternsCount: 0,
      preservedAnchors,
      mergedKeywords,
      mergedTags,
    };
  }

  if (baseMode === 'contained') {
    return {
      mode: 'contained',
      content: target.content,
      includesProvenance: false,
      addedClaimsCount: 0,
      preservedAntiPatternsCount: 0,
      preservedAnchors,
      mergedKeywords,
      mergedTags,
    };
  }

  const provenanceLine = formatProvenanceEntry(duplicate.source, duplicate, ranAt);

  if (isProceduralMemoryType(target.type) || isProceduralMemoryType(duplicate.type)) {
    const mergedSections = parseProceduralSections(target.content);
    const incomingSections = parseProceduralSections(duplicate.content);

    let added = 0;
    added += appendUniqueClaims(mergedSections.triggers, incomingSections.triggers);
    added += appendUniqueClaims(
      mergedSections.antiPatterns,
      incomingSections.antiPatterns
    );
    added += appendUniqueClaims(
      mergedSections.resolutions,
      incomingSections.resolutions
    );
    appendUniqueClaims(mergedSections.provenance, incomingSections.provenance);
    appendUniqueClaims(mergedSections.provenance, [provenanceLine]);

    // Ensure every verbatim technical anchor survives visibly as well as in frontmatter
    const renderedPreview = renderProceduralSections(mergedSections);
    for (const anchor of preservedAnchors) {
      if (!renderedPreview.includes(anchor)) {
        appendUniqueClaims(mergedSections.resolutions, [`Anchor: \`${anchor}\``]);
      }
    }

    return {
      mode: 'delta_procedural',
      content: renderProceduralSections(mergedSections),
      includesProvenance: true,
      addedClaimsCount: added,
      preservedAntiPatternsCount: mergedSections.antiPatterns.length,
      preservedAnchors,
      mergedKeywords,
      mergedTags,
    };
  }

  if (baseMode === 'superset') {
    const body = `${duplicate.content.replace(/\r\n/g, '\n').trim()}\n\n_${provenanceLine}_`;
    return {
      mode: 'superset',
      content: body,
      includesProvenance: true,
      addedClaimsCount: 1,
      preservedAntiPatternsCount: 0,
      preservedAnchors,
      mergedKeywords,
      mergedTags,
    };
  }

  // Atomic claim deduplication for declarative memories (fact, decision, preference, note, etc.)
  const targetExtracted = extractAtomicClaims(target.content);
  const dupExtracted = extractAtomicClaims(duplicate.content);

  const mergedClaims = [...targetExtracted.claims];
  const addedClaimsCount = appendUniqueClaims(mergedClaims, dupExtracted.claims);

  const mergedProvenance = [...targetExtracted.provenance];
  appendUniqueClaims(mergedProvenance, dupExtracted.provenance);
  appendUniqueClaims(mergedProvenance, [provenanceLine]);

  // Preserve verbatim anchors visibly if any anchor from duplicate isn't already in body
  const joinedClaims = mergedClaims.join('\n');
  for (const anchor of preservedAnchors) {
    if (!joinedClaims.includes(anchor)) {
      mergedClaims.push(`Anchor: \`${anchor}\``);
    }
  }

  const bodyLines = mergedClaims.map((claim) => formatBulletItem(claim)).join('\n');
  const provFooter = mergedProvenance.map((p) => `_${p}_`).join('\n');
  const synthesizedBody = [bodyLines, provFooter].filter(Boolean).join('\n\n').trim();

  return {
    mode: 'atomic_claims',
    content: synthesizedBody,
    includesProvenance: true,
    addedClaimsCount,
    preservedAntiPatternsCount: 0,
    preservedAnchors,
    mergedKeywords,
    mergedTags,
  };
}
