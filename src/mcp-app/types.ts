/**
 * Shared TypeScript contracts, host capability helpers, and pure state reducers
 * for the MemLoom Antigravity MCP App (`src/mcp-app/`).
 *
 * Aligned 100% with the server-side `open_memloom` and `app_*` tool contracts.
 */

import type {
  DreamCircuitStatus,
  DreamReport,
  DreamState,
  EmbeddingPresetId,
  EmbeddingPresetInfo,
  EmbeddingRuntimeStatus,
  EmbeddingTestResult,
  FeatureSwitchName,
  FeatureSwitchesStatus,
  GraphCluster,
  GraphEdge,
  GraphEdgeKind,
  GraphEvolutionChain,
  GraphHubSummary,
  GraphNode,
  GraphNodeKind,
  GraphStats,
  InboxReasonTag,
  InboxRecommendation,
  InboxTriageEvaluation,
  IngestResult,
  KnowledgeGraphOptions,
  KnowledgeGraphResult,
  MemoryEntry,
  MemoryStatus,
  MemoryTrustLevel,
  MemoryType,
  ObservationalState,
  PrefetchResult,
  TriageLlmConfig,
  UiLanguage,
  VaultHealthStats,
} from '../types.js';
import type {
  ConnectorStatusItem,
  DoctorReport,
  EngineStats,
  MemoryMdDocument,
  ReindexResult,
} from '../service.js';

export interface HostCapabilitiesLike {
  serverTools?: unknown;
  updateModelContext?: unknown;
  message?: unknown;
  openLinks?: unknown;
}

export interface HostContextLike {
  theme?: 'light' | 'dark';
  styles?: {
    variables?: Record<string, string | undefined>;
    css?: { fonts?: string };
  };
  displayMode?: string;
  locale?: string;
  timeZone?: string;
}

export type AppView = 'memories' | 'inbox' | 'graph' | 'wiki' | 'import' | 'organize' | 'settings';

export type GraphViewMode = 'cluster' | 'mindmap' | 'board' | 'timeline';

export type TimelineMilestoneFilter = 'key' | 'decision' | 'lesson' | 'all';

export type InboxBucket = 'recommended' | 'duplicate' | 'chatter';
export type InboxRecTab = 'keep' | 'discard' | 'all';

export type {
  DreamCircuitStatus,
  FeatureSwitchName,
  FeatureSwitchesStatus,
  GraphCluster,
  GraphEdge,
  GraphEdgeKind,
  GraphEvolutionChain,
  GraphHubSummary,
  GraphNode,
  GraphNodeKind,
  GraphStats,
  InboxReasonTag,
  InboxRecommendation,
  InboxTriageEvaluation,
  KnowledgeGraphOptions,
  KnowledgeGraphResult,
  TriageLlmConfig,
  VaultHealthStats,
};

export interface InboxTriageSummary {
  total: number;
  keepCount: number;
  discardCount: number;
  analyzedBy: 'llm' | 'heuristic';
  model?: string;
  llmError?: string;
}

export type AppGraphPayload = KnowledgeGraphResult;

export interface AppGraphSummary {
  memoryCount: number;
  clusterCount: number;
  scopes: string[];
}

export type MemoryEntryWithPath = MemoryEntry & {
  absFilePath?: string;
};

export interface AppMemorySummary {
  id: string;
  title: string;
  type: MemoryType;
  scope: string;
  status: MemoryStatus;
  trustLevel?: MemoryTrustLevel;
  summary?: string;
  snippet?: string;
  tags: string[];
  keywords?: string[];
  anchors?: string[];
  pinned?: boolean;
  expiresAt?: string;
  needsReview?: boolean;
  reviewReason?: string;
  validFrom?: string;
  validTo?: string;
  updatedAt: string;
  filePath: string;
  absFilePath?: string;
  cluster?: string;
  clusterLabel?: string;
  clusterColorIndex?: number;
  score?: number;
  matchedTerms?: string[];
  breakdown?: {
    bm25: number;
    vector: number;
    recency: number;
    scopeBoost: number;
    finalScore: number;
  };
}

export interface SimilarHint {
  id: string;
  title: string;
  type: MemoryType;
  scope: string;
  status?: MemoryStatus;
  similarity: number;
  reason?: string;
}

export interface LineageNode {
  id: string;
  title: string;
  status: MemoryStatus;
  validFrom?: string;
  validTo?: string;
  createdAt: string;
  updatedAt: string;
}

export interface AppInboxItem extends MemoryEntryWithPath {
  similar: SimilarHint | null;
  bucket?: InboxBucket;
  bucketReason?: string;
  takeaway?: string;
  cluster?: string;
  clusterLabel?: string;
  triage?: InboxTriageEvaluation;
}

export interface WikiPageRef {
  slug: string;
  fileName: string;
  filePath: string;
}

export interface WikiHandbookItem {
  id: string;
  title: string;
  takeaway: string;
  type: MemoryType;
  scope: string;
  updatedAt: string;
  tags: string[];
  supersededCount?: number;
}

export interface WikiHandbookChapter {
  id: string;
  label: string;
  subtitle?: string;
  colorIndex?: number;
  items: WikiHandbookItem[];
}

export interface WikiDuplicatePreview {
  id: string;
  targetId: string;
  sourceId: string;
  targetTitle: string;
  sourceTitle: string;
  clusterLabel: string;
  similarity: number;
}

export interface WikiHandbookPayload {
  chapters: WikiHandbookChapter[];
  totalMemories: number;
  duplicateCount: number;
  duplicateGroups: WikiDuplicatePreview[];
}

export interface OpenMemLoomPayload {
  view?: AppView;
  query?: string;
  memoryId?: string;
  uiLanguage?: UiLanguage;
  vaultPath: string;
  stats: EngineStats;
  embeddingStatus: EmbeddingRuntimeStatus;
  recentMemories: AppMemorySummary[];
}

export type McpRuntimeMode = 'supervisor' | 'direct';

export interface AppRuntimeInfo {
  pid: number;
  mode: McpRuntimeMode;
  uiHash: string;
  version: string;
}

export interface AppRestartServerPayload {
  ok: boolean;
  mode: McpRuntimeMode;
  rolledBack: boolean;
  pid: number;
  previousPid: number;
  durationMs: number;
  restartedAt: string;
  toolsCount?: number;
  uiHash?: string;
  uiChanged?: boolean;
  error?: string;
}

export interface HooksConfigLike {
  sessionStartInject: boolean;
  turnPrefetch?: boolean;
  autoCapture?: boolean;
}

export interface AutoDreamRuleConfigLike {
  enabled?: boolean;
  minCooldownHours?: number;
  minDaysSinceLast?: number;
  minNewOrDirtyItems?: number;
  maxBatchSize?: number;
}

export interface AutoDreamAgentConfigLike {
  enabled?: boolean;
  minCooldownHours?: number;
  minDaysSinceLast?: number;
  minSemanticItems?: number;
  maxItemsPerRun?: number;
  maxRunsPerWeek?: number;
  maxEstimatedTokensPerRun?: number;
  maxConsecutiveFailures?: number;
  model?: string;
}

export interface AutoDreamConfigLike {
  enabled: boolean;
  minHoursSinceLast: number;
  minMemoryChanges: number;
  minQuestionsSinceLast: number;
  model: string;
  minDaysSinceLast?: number;
  minInboxOrDirtyItems?: number;
  maxBatchSize?: number;
  inboxMaxAgeDays?: number;
  maxIndexLines?: number;
  maxIndexBytes?: number;
  rule?: AutoDreamRuleConfigLike;
  agent?: AutoDreamAgentConfigLike;
}

export interface AppSetSwitchPayload {
  ok: boolean;
  switches: FeatureSwitchesStatus;
  zeroTokenMode: boolean;
  dreamCircuit?: DreamCircuitStatus;
  hooksConfig?: HooksConfigLike;
  autoDreamConfig?: AutoDreamConfigLike;
  triageLlm?: TriageLlmConfig;
  stats?: EngineStats;
}

export interface AppResetDreamCircuitPayload {
  ok: boolean;
  dreamCircuit: DreamCircuitStatus;
  stats?: EngineStats;
}

export interface DreamRunRecordLike {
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
  beforeActive?: number;
  afterActive?: number;
  durationMs?: number;
  hasAuditDetail?: boolean;
  memoryMdLines: number;
  memoryMdBytes: number;
  wikiPagesCount: number;
  estimatedInputTokens: number;
  estimatedOutputTokens: number;
  estimatedTotalTokens: number;
  toolCalls: number;
  summary: string;
  conversationId?: string;
}

export type DreamAuditChangeKind =
  | 'added'
  | 'merged'
  | 'superseded'
  | 'archived'
  | 'cleaned'
  | 'wiki';

export interface DreamAuditSnapshotLike {
  active: number;
  archived: number;
  superseded: number;
  inbox: number;
  wikiPages: number;
  memoryMdLines: number;
  memoryMdBytes: number;
}

export interface DreamAuditCountsLike {
  added: number;
  merged: number;
  superseded: number;
  archived: number;
  cleaned: number;
  wiki: number;
}

export interface DreamAuditChangeItemLike {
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

export interface DreamAuditRunDetailLike {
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
  before: DreamAuditSnapshotLike;
  after: DreamAuditSnapshotLike;
  counts: DreamAuditCountsLike;
  changes: DreamAuditChangeItemLike[];
}

export interface AppGetDreamRunDetailPayload {
  detail: DreamAuditRunDetailLike;
  fallback?: boolean;
}

export interface AppUndoDreamChangePayload {
  ok: boolean;
  restored: boolean;
  detail: DreamAuditRunDetailLike;
  stats?: EngineStats;
}

export interface DreamStateSummary extends Omit<Partial<DreamState>, 'lastDreamAt'> {
  lastDreamAt?: string | null;
  sessionsSinceLastDream: number;
  questionsSinceLastDream?: number;
  memoryChangesSinceLastDream?: number;
  totalRuns?: number;
  minHoursSinceLast?: number;
  minMemoryChanges?: number;
  minQuestionsSinceLast?: number;
  minSessionsSinceLast?: number;
  lastModel?: string;
  lastEstimatedTokens?: number;
  lastReportSummary?: string;
}

export interface ObservationalSessionSummary {
  sessionId: string;
  observationCount: number;
  reflectionPresent: boolean;
  updatedAt: string;
}

export interface AppObserveSessionPayload {
  sessionId: string;
  state: ObservationalState;
  stablePrefix: string;
  contextPrompt: string;
  rawTokens: number;
  compressedTokens: number;
  savedPct: number;
  savedSessions?: ObservationalSessionSummary[];
}

export interface AppListObservationsPayload {
  sessions: ObservationalSessionSummary[];
  activeSession?: {
    sessionId: string;
    state: ObservationalState;
    stablePrefix: string;
  };
}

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

export interface AppScoreboardPayload {
  scoreboard: VaultScoreboard;
}

export interface AppRunGoldenEvalPayload {
  ok: boolean;
  goldenEval: ScoreboardGoldenEvalSummary;
  scoreboard: VaultScoreboard;
  error?: string;
}

export interface AppScoreboardActionPayload {
  ok: boolean;
  message: string;
  scoreboard: VaultScoreboard;
}

export interface AppBootstrapPayload {
  uiLanguage?: UiLanguage;
  vaultPath: string;
  runtime?: AppRuntimeInfo;
  stats: EngineStats;
  health?: VaultHealthStats;
  scoreboard?: VaultScoreboard | null;
  zeroTokenMode?: boolean;
  switches?: FeatureSwitchesStatus;
  dreamCircuit?: DreamCircuitStatus;
  recentMemories: AppMemorySummary[];
  inboxItems: AppInboxItem[];
  inboxSummary?: InboxTriageSummary;
  triageLlm?: TriageLlmConfig;
  connectors: ConnectorStatusItem[];
  embeddings: {
    presets: EmbeddingPresetInfo[];
    status: EmbeddingRuntimeStatus;
  };
  memoryMd: MemoryMdDocument;
  wikiPages: WikiPageRef[];
  wikiHandbook?: WikiHandbookPayload;
  duplicateGroups?: WikiDuplicatePreview[];
  graphSummary?: AppGraphSummary;
  dreamState?: DreamStateSummary;
  hooksConfig?: HooksConfigLike;
  autoDreamConfig?: AutoDreamConfigLike;
  dreamHistory?: DreamRunRecordLike[];
  dreamLock?: DreamLockLike | null;
  observationalSessions?: ObservationalSessionSummary[];
}

export interface DreamLockLike {
  lockId: string;
  mode: 'rule' | 'agent' | 'helium';
  trigger: 'auto' | 'manual';
  pid?: number;
  owner?: string;
  acquiredAt: string;
  heartbeatAt: string;
  expiresAt: string;
}

export interface AppDreamLockStatusPayload {
  locked: boolean;
  dreamLock: DreamLockLike | null;
  dreamState?: DreamStateSummary;
}

export interface AppAcquireDreamLockPayload {
  acquired: boolean;
  lock: DreamLockLike | null;
  holder: DreamLockLike | null;
  dreamLock: DreamLockLike | null;
}

export interface AppReleaseDreamLockPayload {
  released: boolean;
  reason?: string | null;
  dreamLock: DreamLockLike | null;
}

export interface AppSaveAutomationConfigInput {
  sessionStartInject?: boolean;
  turnPrefetch?: boolean;
  autoCapture?: boolean;
  switches?: Partial<Record<FeatureSwitchName, boolean>>;
  autoDream?: Partial<Omit<AutoDreamConfigLike, 'rule' | 'agent'>> & {
    rule?: AutoDreamRuleConfigLike;
    agent?: AutoDreamAgentConfigLike;
  };
}

export interface AppSaveAutomationConfigPayload {
  hooksConfig: HooksConfigLike;
  autoDreamConfig: AutoDreamConfigLike;
  dreamState?: DreamStateSummary;
  switches?: FeatureSwitchesStatus;
  zeroTokenMode?: boolean;
  dreamCircuit?: DreamCircuitStatus;
  triageLlm?: TriageLlmConfig;
}

export interface AppSetUiLanguagePayload {
  uiLanguage: UiLanguage;
}

export interface AppAnalyzeInboxPayload {
  inboxItems: AppInboxItem[];
  summary: InboxTriageSummary;
}

export interface AppTriageLlmConfigPayload {
  triageLlm: TriageLlmConfig;
}

export interface AppSearchPayload {
  query: string;
  asOf?: string;
  mode: 'search' | 'catalog';
  count: number;
  results: AppMemorySummary[];
}

export interface AppGetMemoryPayload {
  memory: MemoryEntryWithPath;
  related: SimilarHint[];
  lineage: LineageNode[];
}

export interface AppSaveMemoryPayload {
  memory: MemoryEntryWithPath;
  similar: SimilarHint[];
}

export interface AppUpdateMemoryPayload {
  memory: MemoryEntryWithPath;
}

export interface AppDeleteMemoryPayload {
  ok: boolean;
  deleted: boolean;
  id: string;
}

export interface AppTriagePayload {
  action: 'approve' | 'reject' | 'archive';
  processed: number;
  results: Array<{
    id: string;
    ok: boolean;
    memory?: MemoryEntryWithPath;
    error?: string;
  }>;
}

export interface AppImportPayload {
  created: number;
  memories: MemoryEntryWithPath[];
  errors: Array<{ ref: string; message: string }>;
}

export interface AppIngestPayload {
  result: IngestResult;
}

export interface AppDreamPayload {
  ok?: boolean;
  circuitReset?: boolean;
  report?: DreamReport;
  memoryMd?: MemoryMdDocument;
  wikiPages?: WikiPageRef[];
  stats?: EngineStats;
  health?: VaultHealthStats;
  scoreboard?: VaultScoreboard | null;
  switches?: FeatureSwitchesStatus;
  zeroTokenMode?: boolean;
  dreamCircuit?: DreamCircuitStatus;
  wikiHandbook?: WikiHandbookPayload;
  duplicateGroups?: WikiDuplicatePreview[];
  graphSummary?: AppGraphSummary;
  dreamState?: DreamStateSummary;
  hooksConfig?: HooksConfigLike;
  autoDreamConfig?: AutoDreamConfigLike;
  dreamHistory?: DreamRunRecordLike[];
  dreamLock?: DreamLockLike | null;
}

export interface AppReadWikiPayload {
  slug: string;
  fileName: string;
  filePath: string;
  content: string;
}

export interface AppSaveWikiDocPayload {
  ok: boolean;
  target: 'memory-md' | 'wiki';
  slug?: string;
  filePath: string;
  lines: number;
  content: string;
}

export interface AppEmbeddingsStatusPayload {
  presets: EmbeddingPresetInfo[];
  status: EmbeddingRuntimeStatus;
}

export interface AppEmbeddingsUsePayload {
  config: {
    preset?: EmbeddingPresetId;
    provider: string;
    model?: string;
    dimensions?: number;
    apiKeyEnv?: string;
    baseUrl?: string;
  };
  status: EmbeddingRuntimeStatus;
  reindexed?: ReindexResult;
}

export interface AppEmbeddingsTestPayload {
  result: EmbeddingTestResult;
}

export interface AppPrefetchTestPayload {
  result: PrefetchResult;
}

export interface AppDoctorPayload {
  report: DoctorReport;
}

export interface AppReindexPayload {
  result: ReindexResult;
}

/** Normalized host capabilities for UI gating (e.g. global full-page vs aux_pane). */
export interface HostFeatureFlags {
  canCallTools: boolean;
  canAttachToChat: boolean;
  canAskAgent: boolean;
  canOpenLinks: boolean;
}

/**
 * Derive UI feature flags from MCP Apps host capabilities.
 * - `updateModelContext` gates "Attach to Chat" (hidden in global sidebar view).
 * - `message` gates "Ask Agent" (hidden in global sidebar view).
 * - `openLinks` gates external HTTP(S) link opening.
 */
export function deriveHostFeatures(
  caps: HostCapabilitiesLike | undefined | null
): HostFeatureFlags {
  return {
    canCallTools: Boolean(caps?.serverTools),
    canAttachToChat: Boolean(caps?.updateModelContext),
    canAskAgent: Boolean(caps?.message),
    canOpenLinks: Boolean(caps?.openLinks),
  };
}

/**
 * Extract typed `structuredContent` from an MCP `CallToolResult`, falling back to
 * parsing JSON from the first text block if needed. Throws on `isError: true`.
 */
export function unwrapToolResult<T>(result: {
  isError?: boolean;
  structuredContent?: Record<string, unknown>;
  content?: Array<{ type: string; text?: string }>;
}): T {
  const firstText =
    result.content?.find((c) => c.type === 'text' && typeof c.text === 'string')?.text ?? '';

  if (result.isError) {
    throw new Error(firstText || 'Tool execution failed');
  }

  if (result.structuredContent && typeof result.structuredContent === 'object') {
    return result.structuredContent as unknown as T;
  }

  if (firstText) {
    try {
      return JSON.parse(firstText) as T;
    } catch {
      return { text: firstText } as unknown as T;
    }
  }

  return {} as T;
}

/** Build the Antigravity-native `updateModelContext` payload for attaching a memory as a clean pill. */
export function buildAttachContextPayload(memory: MemoryEntryWithPath): {
  content: Array<{
    type: 'text';
    text: string;
    _meta: {
      'com.google.antigravity/ui': {
        label: string;
        description: string;
      };
    };
  }>;
} {
  const header = [
    `# ${memory.title}`,
    `Type: ${memory.type} | Scope: ${memory.scope} | Trust: ${memory.trustLevel ?? 'verified'} | File: ${memory.filePath}`,
    memory.tags.length > 0 ? `Tags: ${memory.tags.join(', ')}` : '',
  ]
    .filter(Boolean)
    .join('\n');

  return {
    content: [
      {
        type: 'text',
        text: `${header}\n\n${memory.content}`,
        _meta: {
          'com.google.antigravity/ui': {
            label: memory.title,
            description: `${memory.type} · ${memory.scope}${memory.summary ? ` — ${memory.summary}` : ''}`,
          },
        },
      },
    ],
  };
}

export interface CommandPaletteAction {
  id: string;
  label: string;
  hint?: string;
  keywords: string;
  category: 'Navigation' | 'Actions' | 'Memory';
  memoryId?: string;
}

/** Pure filter helper for the global ⌘K command palette. */
export function filterPaletteActions(
  actions: CommandPaletteAction[],
  query: string
): CommandPaletteAction[] {
  const q = query.trim().toLowerCase();
  if (!q) return actions;
  const tokens = q.split(/\s+/).filter(Boolean);
  return actions.filter((a) => {
    const hay = `${a.label} ${a.hint ?? ''} ${a.keywords} ${a.category}`.toLowerCase();
    return tokens.every((tok) => hay.includes(tok));
  });
}

/** Clamp and move focus index for Inbox `j` / `k` keyboard triage navigation. */
export function moveFocusIndex(current: number, delta: number, length: number): number {
  if (length <= 0) return -1;
  if (current < 0) return delta >= 0 ? 0 : length - 1;
  const next = current + delta;
  if (next < 0) return 0;
  if (next >= length) return length - 1;
  return next;
}

/** Parse comma-separated tag input into deduplicated normalized tags. */
export function parseTagInput(raw: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of raw.split(/[,，]/)) {
    const clean = part.trim().toLowerCase();
    if (clean && !seen.has(clean)) {
      seen.add(clean);
      out.push(clean);
    }
  }
  return out;
}

/** Parse comma-separated bilingual trigger keywords while preserving original casing/CJK. */
export function parseKeywordInput(raw: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of raw.split(/[,，]/)) {
    const clean = part.trim();
    const key = clean.toLowerCase();
    if (clean && !seen.has(key)) {
      seen.add(key);
      out.push(clean);
    }
  }
  return out;
}

/** Parse newline-separated verbatim technical anchors (deduped, preserving exact characters). */
export function parseAnchorInput(raw: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const line of raw.replace(/\r\n?/g, '\n').split('\n')) {
    const clean = line.trim();
    if (clean && !seen.has(clean)) {
      seen.add(clean);
      out.push(clean);
    }
  }
  return out;
}

/** Return true when an ISO expiration timestamp is valid and <= now. */
export function isMemoryExpired(
  expiresAt: string | undefined,
  nowMs: number = Date.now()
): boolean {
  if (!expiresAt) return false;
  const ts = Date.parse(expiresAt);
  return Number.isFinite(ts) && ts <= nowMs;
}

/** Check whether a keyboard event target is an editable form control (to suppress single-key shortcuts). */
export function isEditableTarget(tagName: string | undefined, isContentEditable?: boolean): boolean {
  if (isContentEditable) return true;
  if (!tagName) return false;
  const upper = tagName.toUpperCase();
  return upper === 'INPUT' || upper === 'TEXTAREA' || upper === 'SELECT';
}

export const SUPPORTED_APP_IMPORT_EXTENSIONS = [
  '.md',
  '.markdown',
  '.txt',
  '.html',
  '.htm',
  '.pdf',
  '.docx',
  '.enex',
  '.note',
  '.json',
] as const;

const BINARY_IMPORT_EXTENSIONS = new Set<string>(['.pdf', '.docx']);
const TEXT_IMPORT_EXTENSIONS = new Set<string>([
  '.md',
  '.markdown',
  '.txt',
  '.html',
  '.htm',
  '.enex',
  '.note',
  '.json',
]);

/** Classify a local file for `app_import` handling. */
export function classifyImportFile(
  filename: string
): 'binary' | 'text' | 'unsupported' {
  const lower = filename.trim().toLowerCase();
  const dotIdx = lower.lastIndexOf('.');
  if (dotIdx < 0) return 'unsupported';
  const ext = lower.slice(dotIdx);
  if (BINARY_IMPORT_EXTENSIONS.has(ext)) return 'binary';
  if (TEXT_IMPORT_EXTENSIONS.has(ext)) return 'text';
  return 'unsupported';
}

/** Skip VCS, dependency, and OS metadata paths when importing a selected folder. */
export function isIgnoredImportPath(relativePath: string): boolean {
  const segments = relativePath.replace(/\\/g, '/').split('/').filter(Boolean);
  for (const seg of segments) {
    if (
      seg === '.git' ||
      seg === 'node_modules' ||
      seg === '__MACOSX' ||
      seg === '.DS_Store' ||
      seg === 'Thumbs.db' ||
      seg.startsWith('~$')
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Guard against users accidentally pasting a raw API secret into the `apiKeyEnv` field.
 * Valid env var names match `^[A-Z_][A-Z0-9_]*$` (case-insensitive allowed, no spaces/dashes/prefixes like `sk-`).
 */
export function validateEnvVarName(raw: string): { ok: boolean; error?: string } {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true };
  if (/^(sk-|pk-|ghp_|xox[bpas]-|bearer\s)/i.test(trimmed) || trimmed.length > 64) {
    return {
      ok: false,
      error: 'Enter an environment variable name (e.g. OPENAI_API_KEY), never a plaintext API key.',
    };
  }
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(trimmed)) {
    return {
      ok: false,
      error: 'Environment variable name must use only letters, digits, and underscores (e.g. OPENAI_API_KEY).',
    };
  }
  return { ok: true };
}
