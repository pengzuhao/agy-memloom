/**
 * Canonical shared type contracts for MemLoom.
 *
 * All subsystems (vault storage, hybrid index, connectors, distiller,
 * MCP server, CLI, and HTTP/UI server) build against these interfaces.
 */

export const MEMORY_TYPES = [
  'fact',
  'decision',
  'preference',
  'lesson',
  'note',
  'source',
  'rule',
  'postmortem',
  'working',
] as const;

export type MemoryType = (typeof MEMORY_TYPES)[number];

/**
 * Memory types immune to recency/hit decay by default.
 * Retired only via explicit `supersede` or manual archive.
 * Note: `pinned: true` also grants decay immunity to any memory type.
 */
export const DECAY_EXEMPT_MEMORY_TYPES = [
  'rule',
  'preference',
  'postmortem',
] as const satisfies readonly MemoryType[];

export type DecayExemptMemoryType = (typeof DECAY_EXEMPT_MEMORY_TYPES)[number];

/**
 * Memory types eligible for fast-path intake directly to `active` + `verified`
 * (unless explicitly staged in `inbox` or marked `untrusted`).
 */
export const FAST_PATH_MEMORY_TYPES = [
  'rule',
  'preference',
  'postmortem',
] as const satisfies readonly MemoryType[];

/** Helper predicate for decay immunity (exempt type OR `pinned: true`). */
export function isDecayExempt(
  entry: Pick<MemoryEntry, 'type' | 'pinned'>
): boolean {
  return (
    entry.pinned === true ||
    (DECAY_EXEMPT_MEMORY_TYPES as readonly string[]).includes(entry.type)
  );
}

export const MEMORY_STATUSES = [
  'active',
  'inbox',
  'superseded',
  'archived',
] as const;

export type MemoryStatus = (typeof MEMORY_STATUSES)[number];

export const MEMORY_TRUST_LEVELS = [
  'verified',
  'auto',
  'untrusted',
] as const;

export type MemoryTrustLevel = (typeof MEMORY_TRUST_LEVELS)[number];

/** Convenience alias for `MemoryTrustLevel`. */
export type TrustLevel = MemoryTrustLevel;

export const MEMORY_REVIEW_KINDS = [
  'conflict',
  'hygiene',
  'scope',
  'general',
] as const;

export type MemoryReviewKind = (typeof MEMORY_REVIEW_KINDS)[number];

export const UI_LANGUAGES = ['zh', 'en'] as const;

export type UiLanguage = (typeof UI_LANGUAGES)[number];

/** Provenance metadata linking a memory back to an external or local source. */
export interface MemorySource {
  /** Connector identifier (e.g. "local-markdown", "github", "manual"). */
  connector: string;
  /** External reference, file path, or URL identifying the source item. */
  ref: string;
  /** Optional human-readable source title. */
  title?: string;
  /** ISO-8601 timestamp when the source was ingested. */
  ingestedAt: string;
}

/** Canonical persisted memory entry backed by a Markdown + YAML frontmatter file. */
export interface MemoryEntry {
  /** Unique, URL/filename-safe identifier. */
  id: string;
  /** Human-readable title. */
  title: string;
  /** Markdown body content (without YAML frontmatter). */
  content: string;
  /** Optional concise summary used for compact retrieval previews. */
  summary?: string;
  /** Semantic category of the memory. */
  type: MemoryType;
  /** Namespace / scope (e.g. "global", "project:memloom", "work", "personal"). */
  scope: string;
  /** Normalized deduplicated tags. */
  tags: string[];
  /** Bilingual trigger keywords / aliases (5-8 ZH/EN terms) boosted in FTS5 search. */
  keywords?: string[];
  /** Hard technical anchors (exact error strings, commands, config keys, version preconditions) preserved verbatim across consolidation. */
  anchors?: string[];
  /** When true, immune to recency/hit decay and automatic TTL expiration. */
  pinned?: boolean;
  /** Optional ISO-8601 expiration timestamp (used for inbox 14-30d auto-aging and working 7-14d TTL). */
  expiresAt?: string;
  /** Flagged when a recalled memory was corrected by the user; prioritized in next Dream consolidation. */
  needsReview?: boolean;
  /** Structured category separating true conflicts from hygiene/scope/general review items. */
  reviewKind?: MemoryReviewKind;
  /** Concise reason why this memory was flagged for review. */
  reviewReason?: string;
  /** IDs of other memories explicitly adjudicated to coexist with this entry (suppresses repeat conflict alerts). */
  resolvedConflictWith?: string[];
  /** Lifecycle status controlling retrieval visibility and review flow. */
  status: MemoryStatus;
  /** Confidence score in [0, 1]. */
  confidence: number;
  /** Optional ID of an older memory that this entry supersedes. */
  supersedes?: string;
  /** Optional ID of a newer memory that superseded this entry. */
  supersededBy?: string;
  /** Optional ingestion provenance. */
  source?: MemorySource;
  /** ISO-8601 creation timestamp. */
  createdAt: string;
  /** ISO-8601 last modification timestamp. */
  updatedAt: string;
  /** ISO-8601 timestamp when this memory became valid (defaults to createdAt). */
  validFrom?: string;
  /** ISO-8601 timestamp when this memory ceased to be valid (set when superseded/expired). */
  validTo?: string;
  /** ISO-8601 timestamp when MemLoom recorded this memory (defaults to createdAt). */
  recordedAt?: string;
  /** Trust boundary level used for MINJA anti-poisoning during automatic prefetch. */
  trustLevel?: MemoryTrustLevel;
  /** ISO-8601 timestamp when this memory was last accessed/recalled. */
  lastAccessedAt?: string;
  /** Total number of recorded accesses/recalls. */
  accessCount: number;
  /** When true, body is immutable (protected from Dream rewriting, date normalization, and destructive replace/merge). */
  verbatim?: boolean;
  /** SHA-256 hex digest of normalized body content for idempotent change/duplicate detection. */
  checksum?: string;
  /** Operational environment metadata (e.g. "prod", "ack-prod", "staging"). */
  env?: string;
  /** Concise 1-line symptom/anchor summary (<= 150 chars) used in compiled ops-index tables. */
  symptom?: string;
  /** Verification command/output proof confirming resolution. */
  verifiedProof?: string;
  /** Source-relative POSIX path for read-only synced external documents. */
  sourceRelPath?: string;
  /** Quality gate / lint warnings attached when staged or validated. */
  lintWarnings?: string[];
  /** Vault-relative POSIX path to the Markdown file (e.g. "memories/my-note.md"). */
  filePath: string;
}

/** YAML frontmatter structure serialized into Markdown files. */
export interface MemoryFrontmatter {
  id: string;
  title: string;
  summary?: string;
  type: MemoryType;
  scope: string;
  tags: string[];
  keywords?: string[];
  anchors?: string[];
  pinned?: boolean;
  expiresAt?: string;
  needsReview?: boolean;
  reviewKind?: MemoryReviewKind;
  reviewReason?: string;
  resolvedConflictWith?: string[];
  status: MemoryStatus;
  confidence: number;
  supersedes?: string;
  supersededBy?: string;
  source?: MemorySource;
  createdAt: string;
  updatedAt: string;
  validFrom?: string;
  validTo?: string;
  recordedAt?: string;
  trustLevel?: MemoryTrustLevel;
  lastAccessedAt?: string;
  accessCount: number;
  verbatim?: boolean;
  checksum?: string;
  env?: string;
  symptom?: string;
  verifiedProof?: string;
  sourceRelPath?: string;
  lintWarnings?: string[];
}

/** Input payload for creating a new memory in the vault. */
export interface CreateMemoryInput {
  /** Optional explicit ID; auto-generated from type + title slug + short hash if omitted. */
  id?: string;
  title: string;
  content: string;
  summary?: string;
  /** Defaults to "note". */
  type?: MemoryType;
  /** Defaults to VaultConfig.defaultScope ("global"). */
  scope?: string;
  tags?: string[];
  /** Bilingual trigger keywords (5-8 ZH/EN terms). */
  keywords?: string[];
  /** Alias for `keywords`; normalized and merged into `keywords` on save. */
  aliases?: string[];
  /** Hard technical anchors preserved verbatim during consolidation. */
  anchors?: string[];
  /** Pin this memory to make it immune to decay and automatic expiration. */
  pinned?: boolean;
  /** Explicit ISO-8601 expiration timestamp (overrides `ttlDays` when both provided). */
  expiresAt?: string;
  /** Relative TTL in days from creation time; converted to `expiresAt` on save. */
  ttlDays?: number;
  /** Convenience flag: when true, sets `trustLevel: 'verified'` and fast-paths intake to `active` (unless `status` is explicitly `'inbox'`). */
  verified?: boolean;
  /** Flag memory as needing review in the next Dream consolidation. */
  needsReview?: boolean;
  /** Structured review category (`conflict` | `hygiene` | `scope` | `general`). */
  reviewKind?: MemoryReviewKind;
  /** Concise reason why this memory needs review. */
  reviewReason?: string;
  /** IDs of memories adjudicated to coexist with this entry (suppresses repeat conflict alerts). */
  resolvedConflictWith?: string[];
  /** Defaults to "active". Use "inbox" for staged/unreviewed memories. */
  status?: MemoryStatus;
  /** Defaults to 1.0 (clamped to [0, 1]). */
  confidence?: number;
  supersedes?: string;
  source?: MemorySource;
  /** Optional ISO-8601 start of validity window (defaults to createdAt). */
  validFrom?: string;
  /** Optional ISO-8601 end of validity window. */
  validTo?: string;
  /** Optional ISO-8601 recording timestamp (defaults to createdAt). */
  recordedAt?: string;
  /** Optional trust level (defaults to "verified" for fast-path or explicitly verified saves, "auto" otherwise). */
  trustLevel?: MemoryTrustLevel;
  /** Optional external identifier (e.g. "lessons:L076") used for deterministic compact ID generation. */
  externalId?: string;
  /** Mark body as immutable (protected from Dream rewriting, date normalization, and destructive merge). */
  verbatim?: boolean;
  /** Optional pre-computed normalized body SHA-256 hex digest (auto-computed if omitted). */
  checksum?: string;
  /** Optional environment metadata (e.g. "prod", "ack-prod"). */
  env?: string;
  /** Optional concise 1-line symptom/anchor summary (<= 150 chars). */
  symptom?: string;
  /** Optional verification proof confirming fix worked. */
  verifiedProof?: string;
  /** Optional source-relative POSIX path for read-only synced documents. */
  sourceRelPath?: string;
  /** Optional quality gate / lint warnings. */
  lintWarnings?: string[];
}

/** Partial update payload for an existing memory. */
export interface UpdateMemoryInput {
  title?: string;
  content?: string;
  summary?: string;
  type?: MemoryType;
  scope?: string;
  tags?: string[];
  keywords?: string[];
  /** Alias for `keywords`; merged into `keywords` when provided. */
  aliases?: string[];
  anchors?: string[];
  pinned?: boolean;
  /** Set ISO-8601 expiration timestamp, or `null` to clear expiration. */
  expiresAt?: string | null;
  /** Relative TTL in days from now; converted to `expiresAt`. */
  ttlDays?: number;
  needsReview?: boolean;
  /** Set review kind, or `null` to clear. */
  reviewKind?: MemoryReviewKind | null;
  /** Set review reason, or `null` to clear. */
  reviewReason?: string | null;
  /** Set adjudicated coexisting memory IDs (empty array clears). */
  resolvedConflictWith?: string[];
  status?: MemoryStatus;
  confidence?: number;
  supersedes?: string;
  supersededBy?: string;
  source?: MemorySource;
  validFrom?: string;
  validTo?: string;
  recordedAt?: string;
  trustLevel?: MemoryTrustLevel;
  verbatim?: boolean;
  checksum?: string;
  env?: string;
  symptom?: string;
  verifiedProof?: string;
  sourceRelPath?: string;
  lintWarnings?: string[];
  /** Optional optimistic concurrency guard: rejects update if current entry's updatedAt differs. */
  expectedUpdatedAt?: string;
}

/** Options for approving a staged inbox memory. */
export interface ApproveInboxOptions extends Omit<UpdateMemoryInput, 'status'> {
  /** When true (bulk-approve), keeps `trustLevel: 'auto'` unless `trustLevel` is explicitly passed. */
  batch?: boolean;
  /** Explicit trust level override. */
  trustLevel?: TrustLevel;
}

/** Input payload for merging new knowledge into an existing memory. */
export interface MergeMemoryInput {
  /** ID of the existing memory to update/enrich. */
  targetId: string;
  /** Markdown content to merge into the target memory. */
  content: string;
  /** Optional replacement title. */
  title?: string;
  /** Optional replacement summary. */
  summary?: string;
  /** Additional tags to union with the target's existing tags. */
  tags?: string[];
  /** Additional bilingual trigger keywords to union with target's existing keywords. */
  keywords?: string[];
  /** Additional hard technical anchors to union and preserve verbatim on target. */
  anchors?: string[];
  /** Optional updated confidence score in [0, 1]. */
  confidence?: number;
  /** Optional provenance metadata for the merged information. */
  source?: MemorySource;
  /** Merge mode: "append" (default) appends content with separator; "replace" overwrites body. */
  strategy?: 'append' | 'replace';
  /** Markdown separator inserted between existing and appended content. Defaults to "\n\n---\n\n". */
  separator?: string;
  /** Optional ID of another memory (e.g. inbox item) being folded into target; archived if present. */
  sourceMemoryId?: string;
  /** Optional optimistic concurrency guard against concurrent modifications to targetId. */
  expectedTargetUpdatedAt?: string;
  /** Allow merging into non-active target (default false — prevents resurrecting archived/superseded memories). */
  allowInactiveTarget?: boolean;
}

/** Input payload for superseding an outdated memory with a newer one. */
export interface SupersedeMemoryInput {
  /** ID of the memory being marked as "superseded". */
  oldId: string;
  /** New memory payload to create as the replacement (mutually exclusive with newId). */
  replacement?: CreateMemoryInput;
  /** Existing memory ID to link as the replacement (mutually exclusive with replacement). */
  newId?: string;
  /** Optional note explaining why the old memory was superseded. */
  reason?: string;
  /** Optional ISO-8601 effective timestamp stamped onto old.validTo and new.validFrom (defaults to now). */
  effectiveAt?: string;
  /** Optional optimistic concurrency guard against concurrent modifications to oldId. */
  expectedOldUpdatedAt?: string;
}

/** Result returned when superseding an older memory with a newer one. */
export interface SupersedeResult {
  oldEntry: MemoryEntry;
  newEntry: MemoryEntry;
}

/** Candidate duplicate or conflicting memory returned by similarity detection. */
export interface SimilarMemoryMatch {
  entry: MemoryEntry;
  /** Similarity score in [0, 1]. */
  similarity: number;
  /** Optional explanation of why this entry is considered similar or conflicting. */
  reason?: string;
}

/** Callback used by ingestion/save pipelines to detect duplicates or conflicts without coupling to the index. */
export type SimilarityFinder = (
  input: {
    title: string;
    content: string;
    type?: MemoryType;
    scope?: string;
  },
  limit?: number
) => Promise<SimilarMemoryMatch[]> | SimilarMemoryMatch[];

/** Health and size metrics for the SQLite hybrid index. */
export interface IndexStats {
  totalIndexed: number;
  ftsRows: number;
  vectorRows: number;
  dbPath: string;
  dbSizeBytes?: number;
  lastIndexedAt?: string;
  lastSyncedAt?: string;
  syncMode?: 'incremental' | 'full';
}

/** Per-file sync fingerprint used by incremental `mtime + sha256` Markdown-to-SQLite sync. */
export interface VaultFileFingerprint {
  filePath: string;
  mtimeMs: number;
  size: number;
  sha256: string;
}

/** Summary returned after running incremental `mtime + sha256` sync from Markdown vault to SQLite. */
export interface IndexSyncResult {
  scanned: number;
  added: number;
  updated: number;
  removed: number;
  unchanged: number;
  rebuilt: boolean;
  errors: Array<{ filePath: string; message: string }>;
  durationMs: number;
}

/** Per-memory observability metrics persisted in SQLite (`memory_metrics`). */
export interface MemoryMetricsRecord {
  memoryId: string;
  hitCount: number;
  lastHitAt?: string;
  prefetchCount: number;
  readCount: number;
}

/** Cold/hot health watermark and observability metrics for a vault & index. */
export interface VaultHealthStats {
  activeCount: number;
  inboxCount: number;
  supersededCount: number;
  archivedCount: number;
  needsReviewCount: number;
  expiredCount: number;
  decayExemptCount: number;
  totalHits: number;
  totalPrefetches: number;
  totalReads: number;
  /** Expansion ratio: `totalReads / totalPrefetches` (0 when `totalPrefetches === 0`). */
  prefetchExpansionRatio: number;
  /** Active memories older than 30 days with 0 hits in the last 30 days. */
  zeroHit30dCount: number;
  /** Fraction of active memories with 0 hits in the last 30 days (in [0, 1]). */
  zeroHit30dRatio: number;
  /** Active memories hit within the last 30 days ("hot"). */
  hotCount30d: number;
  /** Active memories with no hit in the last 30 days ("cold"). */
  coldCount30d: number;
  memoryMdLines?: number;
  memoryMdBytes?: number;
  indexDbSizeBytes?: number;
}

/** Filter and pagination options for listing vault memories. */
export interface ListMemoriesFilter {
  type?: MemoryType | MemoryType[];
  status?: MemoryStatus | MemoryStatus[];
  scope?: string;
  /** Matches entries containing all specified tags. */
  tags?: string[];
  /** Filter by `needsReview` flag. */
  needsReview?: boolean;
  /** Filter by `pinned` flag. */
  pinned?: boolean;
  /** Include entries whose `expiresAt <= now` (defaults to true in list; set false to exclude expired). */
  includeExpired?: boolean;
  limit?: number;
  offset?: number;
  sortBy?: 'updatedAt' | 'createdAt' | 'accessCount' | 'title';
  sortOrder?: 'asc' | 'desc';
}

/** Result of scanning all Markdown memory files in a vault. */
export interface VaultScanResult {
  entries: MemoryEntry[];
  errors: Array<{ filePath: string; message: string }>;
}

/** High-level counts and health metrics for a vault. */
export interface VaultStats {
  total: number;
  byStatus: Record<MemoryStatus, number>;
  byType: Record<MemoryType, number>;
  scopes: Record<string, number>;
}

/** Hybrid search query parameters. */
export interface SearchQuery {
  query: string;
  /** Maximum number of results to return. Defaults to config.search.defaultLimit (10). */
  limit?: number;
  /** Preferred scope (boosted by default, or hard-filtered when strictScope is true). */
  scope?: string;
  /** When true, only return memories matching `scope` exactly. */
  strictScope?: boolean;
  /** Restrict results to specific memory types. */
  types?: MemoryType[];
  /** Restrict results to specific statuses. Defaults to ["active"]. */
  statuses?: MemoryStatus[];
  /** Restrict results to memories containing all given tags. */
  tags?: string[];
  /** Minimum finalScore threshold. */
  minScore?: number;
  /** Convenience flag to include "superseded" memories alongside "active". */
  includeSuperseded?: boolean;
  /** Convenience flag to include "inbox" memories alongside "active". */
  includeInbox?: boolean;
  /** Convenience flag to include expired (`expiresAt <= now`) memories. Defaults to false. */
  includeExpired?: boolean;
  /** Hard scope allowlist (e.g. `["global", "project:memloom"]`) enforcing strict scope isolation. */
  allowedScopes?: string[];
  /** Optional ISO-8601 point-in-time bi-temporal filter (`validFrom <= asOf < validTo`). */
  asOf?: string;
}

/** Transparent per-signal scoring details for explainable hybrid search. */
export interface SearchScoreBreakdown {
  bm25: number;
  vector: number;
  recency: number;
  scopeBoost: number;
  /** Normalized hit-count boost in [0, 1]. */
  hitBoost?: number;
  /** True when the entry is immune to recency/hit decay (`rule`/`preference`/`postmortem` or `pinned: true`). */
  decayExempt?: boolean;
  /** Effective time-decay multiplier in (0, 1] (`1.0` when `decayExempt` is true). */
  timeDecay?: number;
  finalScore: number;
  matchedSnippet: string;
  /** Optional list of query terms that matched this entry (for UI highlighting). */
  matchedTerms?: string[];
}

/** Single ranked hybrid search result. */
export interface SearchResult {
  entry: MemoryEntry;
  score: number;
  breakdown: SearchScoreBreakdown;
}

/** Pluggable text embedding provider interface. */
export interface EmbeddingProvider {
  readonly name: string;
  readonly dimensions: number;
  /** Compute normalized dense embedding vectors for one or more texts. */
  embed(texts: string[]): Promise<number[][]>;
  /** Optional specialized query embedding; callers fall back to embed([text])[0]. */
  embedQuery?(text: string): Promise<number[]>;
}

/** Persistent incremental sync cursor for a connector. */
export interface SyncCursor {
  connector: string;
  cursor?: string;
  lastSyncedAt: string;
  itemCount?: number;
  metadata?: Record<string, unknown>;
}

/** Raw external document fetched by a connector prior to distillation/ingestion. */
export interface RawDocument {
  /** Stable identifier unique within the connector (e.g. file path, issue URL, note ID). */
  externalId: string;
  connector: string;
  title: string;
  content: string;
  url?: string;
  path?: string;
  scope?: string;
  tags?: string[];
  author?: string;
  createdAt?: string;
  updatedAt?: string;
  contentHash?: string;
  metadata?: Record<string, unknown>;
}

/** Options passed to a connector's fetch/sync method. */
export interface ConnectorSyncOptions {
  cursor?: SyncCursor;
  /** Optional ISO-8601 lower bound timestamp. */
  since?: string;
  limit?: number;
  scope?: string;
  dryRun?: boolean;
  paths?: string[];
  /** Single remote URL for URL-based connectors (e.g. `web-url`). */
  url?: string;
  /** Multiple remote URLs for URL-based connectors (e.g. `web-url`). */
  urls?: string[];
  /** Maximum response/file payload size in bytes. */
  maxBytes?: number;
  /** Request timeout in milliseconds. */
  timeoutMs?: number;
  /** Optional custom `fetch` implementation for testing or proxying. */
  fetchImpl?: typeof fetch;
  options?: Record<string, unknown>;
}

/** Connector contract for pulling knowledge from external or local sources. */
export interface Connector {
  readonly name: string;
  readonly description: string;
  fetch(
    options?: ConnectorSyncOptions
  ): Promise<{
    documents: RawDocument[];
    nextCursor?: SyncCursor;
    deletedExternalIds?: string[];
    deletedPaths?: string[];
  }>;
  validateConfig?(config: Record<string, unknown>): Promise<boolean> | boolean;
}

/** Summary returned after running a connector ingestion pipeline. */
export interface IngestResult {
  connector: string;
  fetched: number;
  created: number;
  updated: number;
  skipped: number;
  inboxCreated: number;
  errors: Array<{ ref: string; message: string }>;
  cursor?: SyncCursor;
  memoryIds: string[];
}

/** Structured memory candidate extracted from a RawDocument by a Distiller. */
export interface DistillCandidate {
  title: string;
  content: string;
  summary?: string;
  type: MemoryType;
  scope: string;
  tags: string[];
  keywords?: string[];
  anchors?: string[];
  pinned?: boolean;
  ttlDays?: number;
  expiresAt?: string;
  verified?: boolean;
  confidence: number;
  source: MemorySource;
  suggestedAction?: 'create' | 'merge' | 'supersede' | 'skip';
  relatedMemoryId?: string;
  reason?: string;
  /** Optional trust level hint for downstream ingestion. */
  trustLevel?: MemoryTrustLevel;
}

/** Context supplied to a Distiller to improve classification and deduplication. */
export interface DistillContext {
  defaultScope?: string;
  existingMemories?: MemoryEntry[];
  maxCandidates?: number;
  minConfidence?: number;
  autoApproveThreshold?: number;
  customNoisePatterns?: readonly string[];
}

/** Pluggable distiller interface for turning raw documents into atomic memories. */
export interface Distiller {
  readonly name: string;
  distill(
    doc: RawDocument,
    context?: DistillContext
  ): Promise<DistillCandidate[]>;
}

/** Resolved filesystem layout for a MemLoom vault. */
export interface VaultPaths {
  root: string;
  memoriesDir: string;
  inboxDir: string;
  sourcesDir: string;
  metaDir: string;
  configFile: string;
  /** Path to `<vault>/.memloom/index.sqlite`. */
  indexDbFile: string;
  cursorsFile: string;
  /** Path to `<vault>/MEMORY.md` (L1 progressive-disclosure catalog). */
  memoryMdFile: string;
  /** Path to `<vault>/wiki` (compiled topic/scope wiki pages). */
  wikiDir: string;
  /** Path to `<vault>/.memloom/dream-state.json`. */
  dreamStateFile: string;
  /** Path to `<vault>/.memloom/dream-history.json`. */
  dreamHistoryFile: string;
  /** Path to `<vault>/.memloom/dream-runs` (per-run structured audit details). */
  dreamRunsDir: string;
  /** Path to `<vault>/.memloom/dream-snapshots` (pre-dream rollback backups). */
  dreamSnapshotsDir?: string;
  /** Path to `<vault>/.memloom/dream.lock` (atomic cross-process consolidation mutex). */
  dreamLockFile: string;
  /** Path to `<vault>/.memloom/prefetch-sessions.json`. */
  prefetchSessionsFile: string;
  /** Path to `<vault>/.memloom/observations`. */
  observationsDir: string;
}

/* ============================================================================
 * MemLoom v2 Contracts: Progressive Disclosure, Async Prefetch, Dream & Wiki,
 * and Observational Memory
 * ============================================================================ */

/** Lightweight L1 catalog entry returned without loading full Markdown bodies. */
export interface MemoryCatalogItem {
  id: string;
  title: string;
  type: MemoryType;
  scope: string;
  status: MemoryStatus;
  summary: string;
  tags: string[];
  keywords?: string[];
  anchors?: string[];
  pinned?: boolean;
  expiresAt?: string;
  needsReview?: boolean;
  validFrom?: string;
  validTo?: string;
  updatedAt: string;
  trustLevel: MemoryTrustLevel;
  filePath: string;
}

/** Query parameters for Progressive Disclosure L1 catalog lookup (`memory_index`). */
export interface MemoryIndexQuery {
  scope?: string;
  types?: MemoryType[];
  status?: MemoryStatus | MemoryStatus[];
  /** Optional ISO-8601 point-in-time bi-temporal filter. */
  asOf?: string;
  limit?: number;
}

/** Request payload for session-aware async sidecar prefetch (`memory_prefetch`). */
export interface PrefetchQuery {
  query: string;
  sessionId: string;
  scope?: string;
  limit?: number;
  maxTokens?: number;
  /** Optional ISO-8601 point-in-time bi-temporal filter. */
  asOf?: string;
  /** Allow injecting `trustLevel: 'auto'` memories in addition to `'verified'`. Defaults to false (MINJA safety). */
  allowAutoTrust?: boolean;
  /** Optional minimum relevance score threshold required for injection (default 0.38). */
  minScore?: number;
  /** Optional memory IDs to skip (e.g. already injected in MEMORY.md at SessionStart). */
  excludeIds?: string[];
  /** Enforce hard scope isolation (`global` + `scope` only; default true). */
  strictScopeIsolation?: boolean;
}

/** Compact memory snippet selected for turn-level injection. */
export interface PrefetchItem {
  id: string;
  title: string;
  type: MemoryType;
  scope: string;
  summary: string;
  snippet: string;
  score: number;
  filePath: string;
  validFrom?: string;
  /** Graceful degradation tier chosen to stay within token budget. */
  degradationTier?: 'snippet' | 'summary' | 'pointer';
  /** Preserved hard anchors when present. */
  anchors?: string[];
}

/** Result returned by `prefetchMemories` including dedup, trust-gate, and token budget stats. */
export interface PrefetchResult {
  sessionId: string;
  injected: PrefetchItem[];
  skippedAlreadyInjected: number;
  skippedUntrusted: number;
  formattedContext: string;
  estimatedTokens: number;
  latencyMs: number;
  /** Hard token budget cap enforced for this turn (<= 1500 by default). */
  budgetCapTokens?: number;
  /** Number of injected items degraded from full snippet to summary or pointer. */
  degradedCount?: number;
}

/** Optional LLM settings for enhanced Dream consolidation. */
export interface DreamLLMConfig {
  provider?: 'openai' | 'ollama' | 'anthropic' | 'gemini';
  model?: string;
  apiKey?: string;
  apiKeyEnv?: string;
  baseUrl?: string;
  timeoutMs?: number;
}

/** Mode of an active Dream consolidation lock lease. */
export type DreamLockMode = 'rule' | 'agent' | 'helium';

/** Two-stage Dream funnel execution stage (`'rule'` = 0-Token Stage 1, `'agent'` = LLM Stage 2). */
export type DreamStage = 'rule' | 'agent';

export type DreamSemanticCandidateKind =
  | 'needs_review'
  | 'semantic_duplicate'
  | 'semantic_conflict'
  | 'scope_review';

/** Unresolved semantic item emitted by Stage 1 (0-Token) for optional Stage 2 (Agent/LLM) consolidation. */
export interface DreamSemanticCandidate {
  kind: DreamSemanticCandidateKind;
  memoryIds: string[];
  /** Human-readable titles matching `memoryIds` (for UI dry-run preview & audit clarity). */
  titles?: string[];
  scope: string;
  reason: string;
  similarity?: number;
}

/** Cross-process consolidation lock payload stored in `<vault>/.memloom/dream.lock`. */
export interface DreamLockInfo {
  lockId: string;
  mode: DreamLockMode;
  trigger: 'auto' | 'manual';
  pid?: number;
  owner?: string;
  acquiredAt: string;
  heartbeatAt: string;
  expiresAt: string;
}

/** Result of attempting to acquire `<vault>/.memloom/dream.lock`. */
export interface DreamLockAcquireResult {
  acquired: boolean;
  lock?: DreamLockInfo;
  holder?: DreamLockInfo;
  reclaimedStale?: boolean;
}

/** Result of releasing `<vault>/.memloom/dream.lock`. */
export interface DreamLockReleaseResult {
  released: boolean;
  reason?: 'not_found' | 'lock_mismatch';
  previous?: DreamLockInfo;
}

/** Options controlling an offline Dream & Wiki consolidation run. */
export interface DreamOptions {
  /** Preview actions without mutating vault files or dream state. */
  dryRun?: boolean;
  /** Bypass time/session threshold gating. */
  force?: boolean;
  /** Minimum hours since last dream run before executing (default 24). */
  minHoursSinceLast?: number;
  /** Minimum sessions since last dream run before executing (default 100). */
  minSessionsSinceLast?: number;
  /** Minimum memory changes since last dream run before executing (default 20). */
  minMemoryChanges?: number;
  /** Minimum user questions since last dream run before executing (default 100). */
  minQuestionsSinceLast?: number;
  /** Optional observed memory change count from disk scan to combine with tracked state. */
  observedMemoryChanges?: number;
  /** Optional observed inbox item count for dual-threshold gate evaluation (legacy). */
  observedInboxCount?: number;
  /** Incremental new inbox count (`mtimeMs > lastDreamMs`) for ghost-loop-free gate evaluation. */
  observedNewInboxCount?: number;
  /** Execution stage: `'rule'` (Stage 1, 0-Token) or `'agent'` (Stage 2, Agent/LLM). */
  stage?: DreamStage;
  /** Convenience flag forcing Stage 1 0-Token deterministic execution (disables LLM pass). */
  ruleOnly?: boolean;
  /** Optional allowlist of memory IDs so Stage 2 only touches capped Stage 1 `semanticQueue` items. */
  allowedMemoryIds?: string[];
  /** Hard minimum cooldown hours between runs for the active stage. */
  minCooldownHours?: number;
  /** Minimum unresolved Stage 1 semantic candidates required to trigger Stage 2. */
  minSemanticItems?: number;
  /** Hard rolling 7-day cap on automatic Stage 2 runs (default 1). */
  maxRunsPerWeek?: number;
  /** Consecutive failed/abandoned Stage 2 attempts before tripping circuit breaker (default 3). */
  maxConsecutiveFailures?: number;
  /** Anti-bloat dual-threshold OR branch 1: minimum days since last dream (default 7). */
  minDaysSinceLast?: number;
  /** Anti-bloat dual-threshold OR branch 2: minimum inbox + dirty items (default 15). */
  minInboxOrDirtyItems?: number;
  /** Maximum items processed in a single incremental dream batch (default 50). */
  maxBatchSize?: number;
  /** Auto-aging threshold in days for uncorroborated inbox items (14-30d, default 21). */
  inboxMaxAgeDays?: number;
  /** Hard byte cap for `<vault>/MEMORY.md` (default 4608). */
  maxIndexBytes?: number;
  /** Create an atomic git commit after a valid dream run when vault root is a git repo (default true). */
  enableGitCommit?: boolean;
  /** Automatically restore pre-dream snapshot if post-dream validation fails (default true). */
  rollbackOnValidationError?: boolean;
  /** Optional external Dream execution summary (e.g. from Helium `memloom-dreamer`) to persist to dream-history.json. */
  externalReport?: DreamExternalReportInput;
  /** Existing lease lockId held by an external Dream runner (e.g. Helium `memloom-dreamer`) to reuse & release on completion. */
  lockId?: string;
  /** When `dryRun: true`, acquire a Helium consolidation lease atomically and return its `leaseLockId`. */
  acquireLease?: boolean;
  /** Optional owner tag recorded on an acquired lease (e.g. conversationId or runner name). */
  leaseOwner?: string;
  /** Trigger origin when acquiring a lease (`auto` or `manual`, default `manual`). */
  leaseTrigger?: 'auto' | 'manual';
  /** Hard cap on lines in `<vault>/MEMORY.md` (default 200). */
  maxIndexLines?: number;
  /** Compile `<vault>/wiki/<scope-slug>.md` topic/scope wiki pages (default true). */
  compileWiki?: boolean;
  /** Auto-merge detected near-duplicate pairs when not dryRun (default false). */
  autoApplyMerges?: boolean;
  /** Whether to enable optional LLM deep semantic consolidation when configured (defaults to true if configured). */
  useLlm?: boolean;
  /** Optional LLM configuration for consolidation enhancement (gracefully falls back if unavailable). */
  llmConfig?: DreamLLMConfig;
  /** Optional reference clock for deterministic date anchoring in tests. */
  now?: Date | string;
}

export type DreamActionType =
  | 'normalize_date'
  | 'merge_duplicate'
  | 'flag_conflict'
  | 'rebuild_index'
  | 'compile_wiki'
  | 'prune_stale'
  | 'archive_expired'
  | 'flag_review'
  | 'llm_consolidate';

/** Single post-dream schema, budget, or referential integrity violation. */
export interface DreamValidationIssue {
  code:
    | 'invalid_frontmatter'
    | 'memory_md_lines_exceeded'
    | 'memory_md_bytes_exceeded'
    | 'dangling_supersedes';
  filePath?: string;
  memoryId?: string;
  message: string;
}

/** Result of the programmatic post-dream validation gate. */
export interface DreamValidationResult {
  valid: boolean;
  checkedFiles: number;
  memoryMdLines: number;
  memoryMdBytes: number;
  issues: DreamValidationIssue[];
}

/** Single proposed or applied consolidation action emitted by a Dream run. */
export interface DreamAction {
  type: DreamActionType;
  applied: boolean;
  memoryIds: string[];
  filePath?: string;
  description: string;
  details?: Record<string, unknown>;
}

/** Structured summary report produced by a Dream consolidation run. */
export interface DreamReport {
  /** Persisted audit run ID (present when `dryRun` is false and run was not skipped). */
  runId?: string;
  ranAt: string;
  dryRun: boolean;
  skipped: boolean;
  skipReason?: string;
  scannedMemories: number;
  normalizedDates: number;
  duplicatePairsFound: number;
  mergesApplied: number;
  conflictsDetected: number;
  memoryMdPath?: string;
  memoryMdLines: number;
  wikiPagesCompiled: string[];
  actions: DreamAction[];
  summary: string;
  durationMs: number;
  /** True when the optional LLM deep semantic consolidation pass succeeded. */
  llmEnhanced?: boolean;
  /** Model identifier used during the LLM consolidation pass. */
  llmModel?: string;
  /** Concise error note if an optional LLM consolidation pass failed and fell back. */
  llmError?: string;
  /** Active cross-process Dream lock holder when skipped due to contention or observed during dry-run. */
  activeLock?: DreamLockInfo;
  /** Lease lockId granted when `dryRun: true` and `acquireLease: true` succeeded. */
  leaseLockId?: string;
  /** True when eligible items exceeded `maxBatchSize` and this run processed an incremental batch. */
  batchCapped?: boolean;
  /** Effective batch cap applied to this run. */
  maxBatchSize?: number;
  /** Number of expired inbox / working TTL items auto-archived during this run. */
  expiredArchived?: number;
  /** Number of `needsReview` items prioritized during this run. */
  needsReviewPrioritized?: number;
  /** Post-dream schema, budget, and referential integrity validation result. */
  validation?: DreamValidationResult;
  /** True when post-dream validation or runtime failed and pre-dream snapshot was restored cleanly. */
  rolledBack?: boolean;
  /** Concise reason explaining why rollback occurred. */
  rollbackReason?: string;
  /** Git commit hash created when vault root is a git repo and `enableGitCommit` succeeded. */
  gitCommitHash?: string;
  /** Execution stage of this run (`'rule'` for 0-Token Stage 1, `'agent'` for LLM Stage 2). */
  stage?: DreamStage;
  /** Unresolved semantic candidates emitted by Stage 1 for optional Stage 2 Agent consolidation. */
  semanticQueue?: DreamSemanticCandidate[];
}

/** Persistent threshold-gating state stored at `<vault>/.memloom/dream-state.json`. */
export interface DreamState {
  lastDreamAt?: string;
  /** Timestamp of the last completed Stage 1 (0-Token deterministic) Dream run. */
  lastRuleDreamAt?: string;
  /** Timestamp of the last completed Stage 2 (Agent/LLM) Dream run. */
  lastAgentDreamAt?: string;
  /** Timestamp of the last Stage 2 Agent attempt (succeeded, failed, or abandoned). */
  lastAgentAttemptAt?: string;
  /** Consecutive failed or abandoned Stage 2 Agent attempts (reset on success or manual circuit reset). */
  consecutiveAgentFailures?: number;
  /** ISO-8601 timestamp until which automatic Stage 2 Agent runs are backed off. */
  agentBackoffUntil?: string;
  /** True when Stage 2 Agent circuit breaker tripped (`consecutiveAgentFailures >= maxConsecutiveFailures`). */
  agentCircuitBroken?: boolean;
  /** Concise reason explaining why the Stage 2 Agent circuit breaker tripped. */
  agentCircuitBrokenReason?: string;
  /** Rolling 7-day ISO timestamps of completed Stage 2 Agent runs (enforces `maxRunsPerWeek`). */
  agentRunTimestamps?: string[];
  /** Number of unresolved semantic candidates emitted by the most recent Stage 1 run. */
  lastSemanticQueueCount?: number;
  /** Most recent unresolved semantic candidates emitted by Stage 1 for Stage 2 handoff. */
  lastSemanticQueue?: DreamSemanticCandidate[];
  /** Round-robin cursor of the last scanned memory ID in Stage 1 incremental batches. */
  lastScannedId?: string;
  sessionsSinceLastDream: number;
  totalRuns: number;
  lastReportSummary?: string;
  lastMemoryMdLines?: number;
  lastWikiPages?: string[];
  questionsSinceLastDream?: number;
  memoryChangesSinceLastDream?: number;
  inFlightSince?: string;
  lastModel?: string;
  lastEstimatedTokens?: number;
}

export type DreamAuditChangeKind =
  | 'added'
  | 'merged'
  | 'superseded'
  | 'archived'
  | 'cleaned'
  | 'wiki';

export interface DreamAuditSnapshot {
  active: number;
  archived: number;
  superseded: number;
  inbox: number;
  wikiPages: number;
  memoryMdLines: number;
  memoryMdBytes: number;
}

export interface DreamAuditChange {
  id: string;
  kind: DreamAuditChangeKind;
  scope?: string;
  targetId?: string;
  sourceId?: string;
  oldId?: string;
  newId?: string;
  reason?: string;
  beforeTitle?: string;
  afterTitle?: string;
  beforeSummary?: string;
  afterSummary?: string;
  restored?: boolean;
  restoredAt?: string;
}

export interface DreamAuditRunDetail {
  runId: string;
  ranAt: string;
  mode: 'helium' | 'rule' | 'llm' | 'triage';
  model: string;
  trigger: 'auto' | 'manual';
  summary: string;
  durationMs?: number;
  estimatedInputTokens: number;
  estimatedOutputTokens: number;
  estimatedTotalTokens: number;
  toolCalls: number;
  before: DreamAuditSnapshot;
  after: DreamAuditSnapshot;
  counts: {
    added: number;
    merged: number;
    superseded: number;
    archived: number;
    cleaned: number;
    wiki: number;
  };
  changes: DreamAuditChange[];
}

/** Input change item accepted inside `DreamExternalReportInput.changes` (`id` auto-generated if omitted). */
export interface DreamExternalAuditChangeInput {
  id?: string;
  kind: DreamAuditChangeKind;
  scope?: string;
  targetId?: string;
  sourceId?: string;
  oldId?: string;
  newId?: string;
  reason?: string;
  beforeTitle?: string;
  afterTitle?: string;
  beforeSummary?: string;
  afterSummary?: string;
}

/** Single historical Dream consolidation record persisted in `<vault>/.memloom/dream-history.json`. */
export interface DreamRunRecord {
  id: string;
  ranAt: string;
  mode: 'helium' | 'rule' | 'llm' | 'triage';
  model: string;
  trigger: 'auto' | 'manual';
  scannedMemories: number;
  addedCount?: number;
  mergedCount: number;
  supersededCount: number;
  archivedCount: number;
  titlesCleanedCount: number;
  memoryMdLines: number;
  memoryMdBytes: number;
  wikiPagesCount: number;
  estimatedInputTokens: number;
  estimatedOutputTokens: number;
  estimatedTotalTokens: number;
  toolCalls: number;
  summary: string;
  conversationId?: string;
  beforeActive?: number;
  afterActive?: number;
  durationMs?: number;
  hasAuditDetail?: boolean;
}

/** Optional summary payload supplied by an external Dream runner (e.g. Helium `memloom-dreamer`). */
export interface DreamExternalReportInput {
  mode?: 'helium' | 'rule' | 'llm' | 'triage';
  model?: string;
  trigger?: 'auto' | 'manual';
  addedCount?: number;
  mergedCount?: number;
  supersededCount?: number;
  archivedCount?: number;
  titlesCleanedCount?: number;
  estimatedInputTokens?: number;
  estimatedOutputTokens?: number;
  estimatedTotalTokens?: number;
  toolCalls?: number;
  summary?: string;
  conversationId?: string;
  before?: Partial<DreamAuditSnapshot>;
  after?: Partial<DreamAuditSnapshot>;
  changes?: DreamExternalAuditChangeInput[];
}

/** Lifecycle hook behavior toggles persisted in `<vault>/.memloom/config.json`. */
export interface HooksConfig {
  /** Whether SessionStart injects `<vault>/MEMORY.md` into every new conversation (default false). */
  sessionStartInject: boolean;
  /** Whether UserPromptSubmit sidecar turn prefetch is enabled (default true). */
  turnPrefetch?: boolean;
  /** Whether SessionEnd automatic conversation capture is enabled (default false). */
  autoCapture?: boolean;
}

/** Stage 1 (0-Token deterministic rule consolidation) configuration. */
export interface AutoDreamRuleConfig {
  /** Enable Stage 1 0-Token deterministic consolidation (default true). */
  enabled: boolean;
  /** Hard minimum cooldown hours between Stage 1 runs (default 12). */
  minCooldownHours: number;
  /** Time-branch trigger threshold in days since last Stage 1 run (default 3). */
  minDaysSinceLast: number;
  /** Incremental new inbox (`mtime > lastDreamAt`) + dirty items trigger threshold (default 10). */
  minNewOrDirtyItems: number;
  /** Hard cap on items processed per incremental Stage 1 batch (default 50). */
  maxBatchSize: number;
}

/** Stage 2 (Agent/LLM semantic consolidation) configuration with anti-token-burn circuit breakers. */
export interface AutoDreamAgentConfig {
  /** Enable Stage 2 automatic Agent/LLM consolidation (default false — safe opt-in). */
  enabled: boolean;
  /** Hard minimum cooldown hours between Stage 2 runs (default 168 = 7 days). */
  minCooldownHours: number;
  /** Time-branch trigger threshold in days since last Stage 2 run (default 7). */
  minDaysSinceLast: number;
  /** Minimum unresolved items in Stage 1 `semanticQueue` required to launch Stage 2 (default 5). */
  minSemanticItems: number;
  /** Hard cap on semantic queue items passed to Stage 2 per run (default 25). */
  maxItemsPerRun: number;
  /** Hard rolling 7-day cap on automatic Stage 2 runs (default 1). */
  maxRunsPerWeek: number;
  /** Estimated token budget cap per Stage 2 run (default 30000). */
  maxEstimatedTokensPerRun: number;
  /** Consecutive failed/abandoned attempts before tripping `agentCircuitBroken` (default 3). */
  maxConsecutiveFailures: number;
  /** Preferred LLM/Agent model identifier (default `'gemini-helium-medium'`). */
  model: string;
}

export const FEATURE_SWITCH_NAMES = [
  'sessionStartInject',
  'turnPrefetch',
  'autoCapture',
  'ruleDream',
  'agentDream',
  'triageLlm',
] as const;

export type FeatureSwitchName = (typeof FEATURE_SWITCH_NAMES)[number];

/** Unified view of all MemLoom feature switches and effective zero-token kill-switch state. */
export interface FeatureSwitchesStatus {
  zeroTokenMode: boolean;
  sessionStartInject: boolean;
  turnPrefetch: boolean;
  autoCapture: boolean;
  ruleDream: boolean;
  agentDream: boolean;
  /** Effective state of `agentDream` after applying `MEMLOOM_ZERO_TOKEN_MODE`. */
  effectiveAgentDream: boolean;
  triageLlm: boolean;
  /** Effective state of `triageLlm` after applying `MEMLOOM_ZERO_TOKEN_MODE`. */
  effectiveTriageLlm: boolean;
}

/** Snapshot of Stage 2 Agent Dream anti-token-burn circuit breaker and weekly budget state. */
export interface DreamCircuitStatus {
  agentCircuitBroken: boolean;
  agentCircuitBrokenReason?: string;
  consecutiveAgentFailures: number;
  maxConsecutiveFailures: number;
  agentBackoffUntil?: string;
  lastAgentAttemptAt?: string;
  lastAgentDreamAt?: string;
  lastRuleDreamAt?: string;
  runsInLast7Days: number;
  maxRunsPerWeek: number;
  lastSemanticQueueCount: number;
}

/** AutoDream threshold and model configuration persisted in `<vault>/.memloom/config.json`. */
export interface AutoDreamConfig {
  enabled: boolean;
  minHoursSinceLast: number;
  minMemoryChanges: number;
  minQuestionsSinceLast: number;
  model: string;
  /** Anti-bloat dual-threshold OR branch 1: minimum days since last dream (default 7). */
  minDaysSinceLast?: number;
  /** Anti-bloat dual-threshold OR branch 2: minimum inbox + dirty items (default 15). */
  minInboxOrDirtyItems?: number;
  /** Hard cap on items processed per incremental dream run (default 50). */
  maxBatchSize?: number;
  /** Auto-aging threshold in days for uncorroborated inbox items (14-30d, default 21). */
  inboxMaxAgeDays?: number;
  /** Hard line cap for `<vault>/MEMORY.md` (default 200). */
  maxIndexLines?: number;
  /** Hard byte cap for `<vault>/MEMORY.md` (default 4608). */
  maxIndexBytes?: number;
  /** Create an atomic git commit after a valid dream run when vault root is a git repo (default true). */
  enableGitCommit?: boolean;
  /** Automatically restore pre-dream snapshot if post-dream validation fails (default true). */
  rollbackOnValidationError?: boolean;
  /** Stage 1 (0-Token deterministic consolidation) settings. */
  rule?: AutoDreamRuleConfig;
  /** Stage 2 (Agent/LLM semantic consolidation + circuit breakers) settings. */
  agent?: AutoDreamAgentConfig;
}

/** Anti-bloat lifecycle and online prefetch governance defaults persisted in `<vault>/.memloom/config.json`. */
export interface GovernanceConfig {
  /** Default auto-aging expiry in days for staged `inbox` items (14-30d, default 21). */
  inboxTtlDays: number;
  /** Default TTL in days for temporary `working` context memories (7-14d, default 14). */
  workingTtlDays: number;
  /** Hard per-turn token budget cap for online prefetch injection (default 1500). */
  prefetchMaxTokensCap: number;
  /** Default per-turn token budget when caller omits `maxTokens` (default 800, <= prefetchMaxTokensCap). */
  prefetchDefaultMaxTokens: number;
  /** Enforce hard scope isolation (`global` + current `scope` only) in prefetch (default true). */
  prefetchHardScopeIsolation: boolean;
}

/** Single message processed by Observational Memory middleware. */
export interface ConversationMessage {
  id?: string;
  role: 'user' | 'assistant' | 'system' | 'tool';
  content: string;
  timestamp?: string;
  toolName?: string;
  metadata?: Record<string, unknown>;
}

export type ObservationPriority = 'high' | 'medium' | 'low';

/** Compact, dated, priority-tagged observation produced by the Observer. */
export interface ObservationItem {
  id: string;
  timestamp: string;
  priority: ObservationPriority;
  summary: string;
  category?: MemoryType | 'task' | 'tool_result' | 'context';
  sourceMessageIds?: string[];
  tags?: string[];
}

/** Persisted per-session state for Observational Memory (`<vault>/.memloom/observations/<sessionId>.json`). */
export interface ObservationalState {
  sessionId: string;
  /** Stable reflection summary condensed by the Reflector when observations cross threshold. */
  reflectionSummary: string;
  /** Append-only dated observations for prompt-cache-stable prefixes. */
  observations: ObservationItem[];
  /** Recent verbatim conversation messages not yet compressed by the Observer. */
  recentMessages: ConversationMessage[];
  observationTokens: number;
  recentMessageTokens: number;
  totalObservedMessages: number;
  reflectionCount: number;
  createdAt: string;
  updatedAt: string;
}

/** Configuration for Observational Memory Observer + Reflector thresholds and optional LLM mode. */
export interface ObservationalConfig {
  /** Token threshold on `recentMessages` that triggers Observer compression. */
  observeThresholdTokens?: number;
  /** Number of newest messages retained verbatim after Observer compression. */
  keepRecentMessages?: number;
  /** Token threshold on accumulated observations that triggers Reflector condensation. */
  reflectThresholdTokens?: number;
  /** Optional OpenAI-compatible/Ollama LLM config (falls back to zero-API-key heuristic mode). */
  llm?: {
    provider?: 'heuristic' | 'openai' | 'ollama' | 'anthropic';
    model?: string;
    apiKey?: string;
    apiKeyEnv?: string;
    baseUrl?: string;
    timeoutMs?: number;
  };
}

/* ============================================================================
 * MemLoom v2.2 Contracts: Local Semantic Embedding Presets & Runtime Probing
 * ============================================================================ */

export const EMBEDDING_PRESET_IDS = [
  'hash-local',
  'ollama-bge-m3',
  'ollama-nomic',
  'ollama-qwen3',
  'openai-small',
  'custom',
] as const;

export type EmbeddingPresetId = (typeof EMBEDDING_PRESET_IDS)[number];

/** Metadata describing a selectable embedding preset for CLI, MCP, and Web UI. */
export interface EmbeddingPresetInfo {
  id: EmbeddingPresetId;
  label: string;
  provider: 'local' | 'ollama' | 'openai' | 'none';
  model: string;
  dimensions: number;
  endpoint?: string;
  /** Environment variable name for API keys (never stores plaintext secrets). */
  apiKeyEnv?: string;
  description: string;
  installHint?: string;
  bilingualRecommended?: boolean;
}

/** Result of probing a localhost Ollama daemon (`/api/tags`). */
export interface OllamaProbeResult {
  reachable: boolean;
  endpoint: string;
  models: string[];
  error?: string;
}

/** Live runtime status comparing active embedding config against persisted SQLite index vectors. */
export interface EmbeddingRuntimeStatus {
  preset: EmbeddingPresetId;
  provider: 'local' | 'ollama' | 'openai' | 'none';
  model: string;
  dimensions: number;
  endpoint?: string;
  apiKeyEnv?: string;
  indexProvider?: string;
  indexModel?: string;
  indexDimensions?: number;
  reindexRequired: boolean;
  fallbackActive: boolean;
  fallbackReason?: string;
  ollama?: OllamaProbeResult;
}

/** Result of executing a live embedding smoke test against the active provider. */
export interface EmbeddingTestResult {
  ok: boolean;
  provider: string;
  model: string;
  dimensions: number;
  latencyMs: number;
  fallbackActive: boolean;
  error?: string;
}

/* ============================================================================
 * MemLoom v0.6 Contracts: Smart Inbox Triage Scoring & Reason Tags
 * ============================================================================ */

export const INBOX_RECOMMENDATIONS = ['keep', 'discard'] as const;

export type InboxRecommendation = (typeof INBOX_RECOMMENDATIONS)[number];

export const INBOX_KEEP_REASON_TAGS = [
  'architecture-decision',
  'incident-lesson',
  'user-preference',
  'reusable-knowledge',
  'high-novelty',
] as const;

export type InboxKeepReasonTag = (typeof INBOX_KEEP_REASON_TAGS)[number];

export const INBOX_DISCARD_REASON_TAGS = [
  'near-duplicate',
  'small-talk',
  'transient-chatter',
  'low-density',
  'likely-stale',
] as const;

export type InboxDiscardReasonTag = (typeof INBOX_DISCARD_REASON_TAGS)[number];

export type InboxReasonTag = InboxKeepReasonTag | InboxDiscardReasonTag;

/** Structured triage score, recommendation, and reason tags for an inbox candidate. */
export interface InboxTriageEvaluation {
  recommendation: InboxRecommendation;
  /** Primary confidence/priority score in [0, 100] for the chosen recommendation bucket. */
  score: number;
  /** Keep signal score in [0, 100]. */
  keepScore: number;
  /** Discard signal score in [0, 100]. */
  discardScore: number;
  /** Structured tags matching the recommendation bucket (keep tags for 'keep', discard tags for 'discard'). */
  reasonTags: InboxReasonTag[];
  /** Concise human-readable explanation for the recommendation. */
  reason: string;
  analyzedBy: 'llm' | 'heuristic';
  model?: string;
  evaluatedAt: string;
}

/** Persistent configuration for Smart Inbox Triage LLM analysis (never stores plaintext API keys). */
export interface TriageLlmConfig {
  provider: 'auto' | 'ollama' | 'gemini' | 'openai-compatible' | 'none';
  endpoint?: string;
  model?: string;
  /** Environment variable name holding an API key (NEVER store plaintext API keys in config). */
  apiKeyEnv?: string;
}

/* ============================================================================
 * MemLoom v0.5 Contracts: Knowledge Graph Engine
 * ============================================================================ */

export const GRAPH_NODE_KINDS = ['memory', 'scope', 'tag'] as const;

export type GraphNodeKind = (typeof GRAPH_NODE_KINDS)[number];

export const GRAPH_EDGE_KINDS = [
  'supersedes',
  'link',
  'semantic',
  'scope',
  'tag',
] as const;

export type GraphEdgeKind = (typeof GRAPH_EDGE_KINDS)[number];

/** Query options for building a Knowledge Graph snapshot. */
export interface KnowledgeGraphOptions {
  /** Restrict memory nodes to a single scope. */
  scope?: string;
  /** Restrict memory nodes to specific memory types. */
  types?: MemoryType[];
  /** Restrict memory nodes to explicit statuses (overrides includeSuperseded / includeInbox). */
  statuses?: MemoryStatus[];
  /** Include superseded memories alongside active memories (default false). */
  includeSuperseded?: boolean;
  /** Include inbox memories alongside active memories (default false). */
  includeInbox?: boolean;
  /** Emit scope and recurring tag hub nodes for constellation grouping (default true). */
  includeHubs?: boolean;
  /** Focus on a local ego-graph centered on this memory or hub node ID. */
  focusId?: string;
  /** Hop radius for focusId ego-graph (default 1, clamped 1..3). */
  depth?: number;
  /** Minimum cosine similarity threshold for semantic edges (default 0.42). */
  minSimilarity?: number;
  /** Max semantic edges per memory node to prevent hairballs (default 3). */
  maxSemanticEdgesPerNode?: number;
  /** Maximum number of memory nodes included (default 150, sorted by importance/recency). */
  maxNodes?: number;
  /** Optional filter restricting emitted edge kinds (defaults to all kinds). */
  edgeKinds?: GraphEdgeKind[];
}

/** Single node in the Knowledge Graph (memory, scope hub, or tag hub). */
export interface GraphNode {
  /** Memory ID for `kind='memory'`, `scope:<scope>` for scope hubs, `tag:<tag>` for tag hubs. */
  id: string;
  kind: GraphNodeKind;
  /** Display label (memory title, scope name, or `#tag`). */
  title: string;
  /** Memory category (present on memory nodes). */
  type?: MemoryType;
  /** Scope namespace (e.g. "project:memloom", "global"). */
  scope: string;
  /** Normalized deduplicated tags. */
  tags: string[];
  /** Lifecycle status (present on memory nodes). */
  status?: MemoryStatus;
  /** Trust boundary level (present on memory nodes). */
  trustLevel?: MemoryTrustLevel;
  /** Concise summary preview for hover tooltips and quick cards. */
  summary?: string;
  /** Clean 1-line human takeaway stripped of markdown links, file paths, truncated dumps, and Review Hints. */
  takeaway?: string;
  /** Total recorded recalls/accesses. */
  accessCount: number;
  /** Confidence score in [0, 1]. */
  confidence: number;
  /** ISO-8601 updatedAt timestamp. */
  updatedAt: string;
  /** Computed total incident edge count in the returned graph. */
  degree: number;
  /** Cluster identifier (scope name or auto-topic cluster ID). */
  cluster: string;
  /** Readable short display label for the cluster. */
  clusterLabel?: string;
  /** Vault-relative Markdown path (memory nodes). */
  filePath?: string;
  /** Absolute file path (populated by MCP App server). */
  absFilePath?: string;
  /** True when this node is the requested ego-graph `focusId`. */
  isFocus?: boolean;
  /** Hop distance from `focusId` (0 for center, 1 for 1-hop, etc.) when focused. */
  hop?: number;
  /** Number of constituent memories (hub nodes). */
  memberCount?: number;
  /** Optional ID of an older memory that this node supersedes. */
  supersedes?: string;
  /** Optional ID of a newer memory that superseded this node. */
  supersededBy?: string;
}

/** Single typed, weighted, deduplicated edge in the Knowledge Graph. */
export interface GraphEdge {
  /** Deterministic unique edge ID. */
  id: string;
  source: string;
  target: string;
  kind: GraphEdgeKind;
  /** Normalized weight in (0, 1]. */
  weight: number;
  /** True for semantically directed edges (`supersedes`, `link`). */
  directed: boolean;
  /** Optional concise edge label (e.g. shared tag or similarity). */
  label?: string;
}

/** Topic or scope-based cluster summary for visual halos and cluster navigation. */
export interface GraphCluster {
  id: string;
  label: string;
  /** Concise human-readable subtitle describing the cluster theme. */
  subtitle?: string;
  /** Deterministic palette slot index (0..7) for consistent theme coloring. */
  colorIndex?: number;
  count: number;
  hubNodeId?: string;
  topTags: string[];
}

/** Evolution chain entry ("old experience -> new decision") derived from supersedes edges. */
export interface GraphEvolutionChain {
  fromId: string;
  fromTitle: string;
  toId: string;
  toTitle: string;
  cluster: string;
  clusterLabel?: string;
  date: string;
}

/** High-degree hub summary entry returned in `GraphStats.topHubs`. */
export interface GraphHubSummary {
  id: string;
  kind: GraphNodeKind;
  title: string;
  degree: number;
  scope: string;
  type?: MemoryType;
}

/** Aggregate statistics for a returned Knowledge Graph snapshot. */
export interface GraphStats {
  nodeCount: number;
  memoryNodeCount: number;
  hubNodeCount: number;
  totalMemoriesMatching: number;
  truncated: boolean;
  edgeCount: number;
  clusterCount: number;
  edgeCountsByKind: Record<GraphEdgeKind, number>;
  topHubs: GraphHubSummary[];
  scopes: Record<string, number>;
}

/** Complete Knowledge Graph payload produced by `buildKnowledgeGraph` and `MemLoomEngine.getKnowledgeGraph`. */
export interface KnowledgeGraphResult {
  nodes: GraphNode[];
  edges: GraphEdge[];
  clusters: GraphCluster[];
  stats: GraphStats;
  evolutionChains?: GraphEvolutionChain[];
  focus?: {
    id: string;
    depth: number;
    found: boolean;
  };
}

/** Persistent configuration stored in `<vault>/.memloom/config.json`. */
export interface VaultConfig {
  version: number;
  vaultPath: string;
  defaultScope: string;
  /** Default UI language for Web UI and Antigravity MCP App ('zh' | 'en', defaults to 'zh'). */
  uiLanguage?: UiLanguage;
  embedding: {
    /** Named semantic embedding preset (defaults to "hash-local"). */
    preset?: EmbeddingPresetId;
    provider: 'local' | 'openai' | 'ollama' | 'none';
    model?: string;
    dimensions?: number;
    /** Environment variable name holding an API key (NEVER store plaintext API keys in config). */
    apiKeyEnv?: string;
    baseUrl?: string;
  };
  distiller: {
    provider: 'heuristic' | 'openai' | 'anthropic' | 'ollama';
    model?: string;
    apiKeyEnv?: string;
    baseUrl?: string;
    autoApproveConfidence?: number;
    customNoisePatterns?: string[];
  };
  /** Optional read-only external directory mounts watched by the daemon. */
  externalMounts?: Array<
    string | { path?: string; dir?: string; readOnly?: boolean }
  >;
  readOnlyMounts?: Array<string | { path?: string; dir?: string }>;
  watchMounts?: Array<string | { path?: string; dir?: string }>;
  /** Optional LLM configuration for Smart Inbox Triage scoring & reason tagging. */
  triageLlm?: TriageLlmConfig;
  /** Optional lifecycle hook behavior toggles. */
  hooks?: HooksConfig;
  /** Optional AutoDream threshold & model settings. */
  autoDream?: AutoDreamConfig;
  /** Optional anti-bloat intake TTL and online prefetch governance settings. */
  governance?: GovernanceConfig;
  search: {
    defaultLimit: number;
    bm25Weight: number;
    vectorWeight: number;
    recencyWeight: number;
    scopeBoostWeight: number;
    recencyHalfLifeDays: number;
    /** Weight applied to normalized hit-count boost (default 0.1). */
    hitBoostWeight?: number;
  };
  connectors: Record<string, Record<string, unknown>>;
  server?: {
    host: string;
    port: number;
  };
}

/* ============================================================================
 * Vault Scoreboard & Prefetch Telemetry Contracts
 * ============================================================================ */

export type ScoreboardDimensionKey = 'cleanliness' | 'trust' | 'activity' | 'efficiency';
export type ScoreboardActionKind =
  | 'compress_memory_md'
  | 'flag_stale_90d'
  | 'bound_waste'
  | 'enrich_keywords'
  | 'review_conflicts'
  | 'reset_circuit';

export interface ScoreboardDimensionScore {
  key: ScoreboardDimensionKey;
  score: number;
  maxScore: number;
  hint: string;
}

export interface ScoreboardGoldenEvalSummary {
  available: boolean;
  recallAt3?: number;       // 0..100
  mrr?: number;             // 0..1
  anchorHit?: number;       // 0..100
  crossScopeZeroLeak?: number; // 0..100
  totalCases?: number;
  ranAt?: string;
}

export interface ScoreboardPrefetchSummary {
  windowDays: number;
  totalRounds: number;
  skippedRounds: number;
  abstainRate: number;      // 0..100
  injectedItems: number;
  adoptedItems: number;
  adoptionRate: number;     // 0..100 (strictly session-scoped, <= 100)
  avgTokensPerInjectedRound: number;
  correctedCount: number;
  correctionRate: number;   // 0..100
}

export interface ScoreboardDeductionItem {
  id: string;
  category: ScoreboardDimensionKey;
  title: string;
  symptom: string;
  gain: number;
  scope: string;
  actionKind: ScoreboardActionKind;
  memoryIds?: string[];
}

export interface ScoreboardMemoryRow {
  id: string;
  title: string;
  scope: string;
  injected: number;
  expanded: number;
  adoptionRate: number;     // 0..100
  pinned: boolean;
  needsReview: boolean;
}

export interface ScoreboardTrendPoint {
  ranAt: string;
  label: string;
  score: number;
}

export interface VaultScoreboard {
  computedAt: string;
  totalScore: number;       // 0..100
  deltaFromPrevious: number;
  dimensions: ScoreboardDimensionScore[];
  trend: ScoreboardTrendPoint[]; // up to 7 points (oldest -> current)
  goldenEval: ScoreboardGoldenEvalSummary;
  prefetch: ScoreboardPrefetchSummary;
  deductions: ScoreboardDeductionItem[];
  wasteTop: ScoreboardMemoryRow[];
  aceTop: ScoreboardMemoryRow[];
  scopes: string[];
}
