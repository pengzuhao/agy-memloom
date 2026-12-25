import type {
  DreamAction,
  MemoryEntry,
  SimilarityFinder,
} from '../../types.js';
import type { Vault } from '../../vault/index.js';
import type { DateNormalizationReplacement } from '../date-normalizer.js';

export interface DreamEngineOptions {
  /** Vault instance or vault directory path. */
  vault: Vault | string;
  /** Optional similarity finder (e.g. from SqliteHybridIndex.asSimilarityFinder()). */
  similarityFinder?: SimilarityFinder;
  /** Optional callback invoked whenever Dream mutates or archives a memory entry. */
  onMemoryUpdated?: (entry: MemoryEntry) => Promise<void> | void;
  /** Optional hook invoked after Dream writes files and before post-dream validation (primarily for testing rollback). */
  postDreamHook?: (ctx: {
    vaultRoot: string;
    touchedFiles: string[];
  }) => Promise<void> | void;
  /** Optional clock provider for deterministic tests. */
  now?: () => Date;
  /** Optional custom fetch implementation for testing LLM consolidation fallback. */
  fetchImpl?: typeof fetch;
}

export interface WikiPagePreview {
  slug: string;
  filePath: string;
  content: string;
}

export interface DateCandidate {
  entry: MemoryEntry;
  normalizedContent: string;
  replacements: DateNormalizationReplacement[];
}

export interface DuplicateCandidate {
  target: MemoryEntry;
  duplicate: MemoryEntry;
  similarity: number;
  reason: string;
  source?: 'rule' | 'llm';
}

export interface ConflictCandidate {
  older: MemoryEntry;
  newer: MemoryEntry;
  similarity: number;
  reason: string;
  source?: 'rule' | 'llm';
}

export interface LlmConsolidationResult {
  enhanced: boolean;
  model: string;
  error?: string;
  duplicates: DuplicateCandidate[];
  conflicts: ConflictCandidate[];
  suggestions: DreamAction[];
  estimatedInputTokens?: number;
  estimatedOutputTokens?: number;
}

/** Lightweight preview pair returned by `findActiveDuplicatePairs`. */
export interface ActiveDuplicatePair {
  target: MemoryEntry;
  duplicate: MemoryEntry;
  similarity: number;
}

/** Structured incremental Delta sections for procedural/experiential memories (`lesson`, `postmortem`, `rule`). */
export interface ProceduralDeltaSections {
  triggers: string[];
  antiPatterns: string[];
  resolutions: string[];
  provenance: string[];
}

export type SynthesizedMergeMode =
  | 'contained'
  | 'superset'
  | 'delta_procedural'
  | 'atomic_claims'
  | 'immutable_skip';

/** Result of synthesizing two near-duplicate memories without raw `---` concatenation bloat. */
export interface SynthesizedMergeResult {
  mode: SynthesizedMergeMode;
  content: string;
  /** True when `content` already embeds provenance so callers should not append a duplicate provenance footer. */
  includesProvenance: boolean;
  addedClaimsCount: number;
  preservedAntiPatternsCount: number;
  preservedAnchors: string[];
  mergedKeywords: string[];
  mergedTags: string[];
}
