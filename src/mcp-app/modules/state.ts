/**
 * Centralized UI State & Render Hook Registry (`src/mcp-app/modules/state.ts`).
 *
 * Keeps all client state in a single strongly-typed store and exposes a lightweight
 * hook registry so action modules and view renderers stay completely acyclic.
 */

import type {
  DreamReport,
  EmbeddingPresetId,
  EmbeddingPresetInfo,
  EmbeddingRuntimeStatus,
  EmbeddingTestResult,
  MemoryType,
  PrefetchResult,
  UiLanguage,
} from '../../types.js';
import type {
  ConnectorStatusItem,
  DoctorReport,
  EngineStats,
  MemoryMdDocument,
  ReindexResult,
} from '../../service.js';
import type {
  GraphCanvasEdgeKind,
  GraphCanvasNode,
  KnowledgeGraphView,
} from '../graph.js';
import { DEFAULT_UI_LANGUAGE } from '../i18n.js';
import type {
  AppGraphPayload,
  AppInboxItem,
  AppMemorySummary,
  AppReadWikiPayload,
  AppRuntimeInfo,
  AppView,
  AutoDreamConfigLike,
  DreamAuditChangeKind,
  DreamAuditRunDetailLike,
  DreamCircuitStatus,
  DreamLockLike,
  DreamRunRecordLike,
  DreamStateSummary,
  FeatureSwitchName,
  FeatureSwitchesStatus,
  GraphViewMode,
  HooksConfigLike,
  HostFeatureFlags,
  InboxBucket,
  InboxRecTab,
  InboxTriageSummary,
  LineageNode,
  MemoryEntryWithPath,
  ObservationalSessionSummary,
  SimilarHint,
  TimelineMilestoneFilter,
  TriageLlmConfig,
  VaultHealthStats,
  VaultScoreboard,
  WikiDuplicatePreview,
  WikiHandbookPayload,
  WikiPageRef,
} from '../types.js';
import {
  DEFAULT_APP_VIEW,
  DEFAULT_INBOX_VIEW_MODE,
  type OrganizeRunFilter,
} from './helpers.js';

export interface ToastItem {
  id: number;
  message: string;
  isError?: boolean;
}

export type SettingsTab = 'general' | 'embeddings' | 'diagnostics';
export type InboxViewMode = 'focus' | 'list';
export type WikiViewMode = 'handbook' | 'raw';

export type ModalKind =
  | null
  | { type: 'create' }
  | { type: 'supersede'; memory: MemoryEntryWithPath }
  | { type: 'merge'; target: MemoryEntryWithPath }
  | { type: 'palette' }
  | { type: 'settings' };

export interface AppState {
  connected: boolean;
  bootstrapping: boolean;
  bootError: string | null;
  features: HostFeatureFlags;

  lang: UiLanguage;
  langTouchedByUser: boolean;

  view: AppView;
  vaultPath: string;
  stats: EngineStats | null;
  dismissedHints: Record<string, boolean>;

  // Knowledge Graph view (4 modes + calm chrome)
  graphMode: GraphViewMode;
  graphLoading: boolean;
  graphLoadedOnce: boolean;
  graphError: string | null;
  graphData: AppGraphPayload | null;
  graphSearch: string;
  graphCluster: string;
  graphScope: string;
  graphFilterType: MemoryType | 'all';
  graphIncludeHubs: boolean;
  graphIncludeSuperseded: boolean;
  graphShowAllLabels: boolean;
  graphVisibleEdgeKinds: Set<GraphCanvasEdgeKind>;
  graphDisplayPopoverOpen: boolean;
  graphCollapsedClusters: Set<string>;
  graphMindmapFocusedTopic: string | null;
  graphTimelineFilter: TimelineMilestoneFilter;
  graphTimelineChainsOnly: boolean;
  graphFocusId: string | null;
  graphFocusTitle: string;
  graphFocusDepth: 1 | 2;
  graphSampleMode: boolean;
  graphInspectorOpen: boolean;
  graphInspectorNode: GraphCanvasNode | null;

  // Memories view
  searchQuery: string;
  filterType: MemoryType | 'all';
  filterGovernance: 'all' | 'needsReview' | 'pinned';
  filterTopic: string;
  filterScope: string;
  memoriesCatOpen: boolean;
  timeTravelOpen: boolean;
  memoriesFilterPopoverOpen: boolean;
  asOf: string;
  includeSuperseded: boolean;
  searching: boolean;
  allMemories: AppMemorySummary[];
  memories: AppMemorySummary[];
  listMode: 'search' | 'catalog';

  selectedId: string | null;
  detailLoading: boolean;
  detailMemory: MemoryEntryWithPath | null;
  detailRelated: SimilarHint[];
  detailLineage: LineageNode[];
  detailBreakdown: AppMemorySummary['breakdown'] | null;
  detailRenderMode: 'rendered' | 'raw';
  detailMetaOpen: boolean;
  detailMenuOpen: boolean;
  editingDetail: boolean;
  flagReviewOpen: boolean;
  flagReviewBusy: boolean;
  crudBusy: boolean;
  confirmDeleteId: string | null;

  // Inbox view (v0.6 Scored Keep/Discard Tabs + Master-Detail + Mandatory Confirmation)
  inboxItems: AppInboxItem[];
  inboxSummary: InboxTriageSummary | null;
  inboxRecTab: InboxRecTab;
  inboxRecTabTouched: boolean;
  inboxBucket: 'all' | InboxBucket;
  inboxViewMode: InboxViewMode;
  inboxViewTouchedByUser: boolean;
  inboxActiveId: string | null;
  inboxConfirmCancel: boolean;
  inboxPendingConfirm: null | {
    action: 'approve' | 'reject';
    ids: string[];
    isSelection: boolean;
  };
  inboxAnalyzing: boolean;
  inboxFocusSnippetOpen: boolean;
  inboxFocusTotal: number;
  inboxFocusDone: number;
  inboxFocusIndex: number;
  inboxSelectedIds: Set<string>;
  inboxEditingId: string | null;
  inboxBusy: boolean;

  // Wiki view (Topic Handbook Master-Detail + Direct Markdown Editing)
  wikiViewMode: WikiViewMode;
  wikiHandbook: WikiHandbookPayload | null;
  wikiDuplicateGroups: WikiDuplicatePreview[];
  wikiShowDupDetails: boolean;
  wikiJustMerged: boolean;
  wikiActiveChapterId: string | null;
  wikiSelectedMemoryId: string | null;
  wikiDocEditing: boolean;
  wikiDocDraft: string;
  wikiDocSaving: boolean;
  memoryMd: MemoryMdDocument | null;
  wikiPages: WikiPageRef[];
  activeWikiTab: 'memory-md' | string;
  wikiContentCache: Record<string, AppReadWikiPayload>;
  wikiLoading: boolean;
  dreamBusy: boolean;
  dreamLock: DreamLockLike | null;
  dreamUnlockBusy: boolean;
  dreamUnlockConfirm: boolean;
  dreamReport: DreamReport | null;
  dreamState: DreamStateSummary | null;
  dreamHeliumNotice: string | null;
  dreamHistory: DreamRunRecordLike[];
  dreamHistoryCollapsed: boolean;
  hooksConfig: HooksConfigLike;
  autoDreamConfig: AutoDreamConfigLike;
  switches: FeatureSwitchesStatus | null;
  zeroTokenMode: boolean;
  dreamCircuit: DreamCircuitStatus | null;
  health: VaultHealthStats | null;
  switchBusyFeature: FeatureSwitchName | null;
  circuitResetBusy: boolean;
  automationSaving: boolean;

  // Organize & Audit view (Plan A Master-Detail Audit Ledger)
  organizeRunFilter: OrganizeRunFilter;
  organizeSelectedRunId: string | null;
  organizeMobileDetailOpen: boolean;
  organizeDetailFilter: 'all' | DreamAuditChangeKind;
  dreamRunDetails: Record<string, { detail: DreamAuditRunDetailLike; fallback?: boolean }>;
  dreamRunDetailLoadingId: string | null;
  dreamRunDetailError: string | null;
  dreamUndoBusyKey: string | null;

  // Scoreboard audit console (Plan B)
  scoreboard: VaultScoreboard | null;
  scoreboardTab: 'deductions' | 'waste' | 'top';
  scoreboardScopeFilter: string;
  scoreboardEvalBusy: boolean;
  scoreboardActionBusyKey: string | null;

  // Observational Memory panel (in Settings -> Diagnostics)
  observationalSessions: ObservationalSessionSummary[];
  omSessionId: string;
  omInputText: string;
  omBusy: boolean;
  omResult: {
    sessionId: string;
    rawTokens?: number;
    compressedTokens?: number;
    savedPct?: number;
    observationCount: number;
    reflectionPresent: boolean;
    stablePrefix: string;
  } | null;

  // Import & Settings view (Import houses "新增导入" + "待确认" sub-views)
  importSubView: 'add' | 'inbox';
  settingsTab: SettingsTab;
  localPathOpen: boolean;
  connectors: ConnectorStatusItem[];
  ingestBusy: string | null;
  ingestBanner: { ok: boolean; text: string; inboxCreated?: number; canFullRescan?: boolean } | null;
  importBusy: boolean;
  importBanner: { ok: boolean; text: string; inboxCreated?: number } | null;
  importPasteOpen: boolean;
  dropActive: boolean;

  embeddingPresets: EmbeddingPresetInfo[];
  embeddingStatus: EmbeddingRuntimeStatus | null;
  selectedPreset: EmbeddingPresetId;
  customModel: string;
  customEndpoint: string;
  customApiKeyEnv: string;
  embeddingBusy: boolean;
  embeddingTestResult: EmbeddingTestResult | null;
  triageLlm: TriageLlmConfig;
  triageLlmBusy: boolean;

  prefetchResult: PrefetchResult | null;
  prefetchBusy: boolean;
  doctorReport: DoctorReport | null;
  doctorBusy: boolean;
  reindexResult: ReindexResult | null;
  reindexBusy: boolean;
  loadedUiHash: string;
  runtime: AppRuntimeInfo | null;
  restartBusy: boolean;
  restartBanner: { ok: boolean; rolledBack?: boolean; uiChanged?: boolean; text: string } | null;

  // Overlays & toasts
  modal: ModalKind;
  paletteQuery: string;
  paletteIndex: number;
  toasts: ToastItem[];
}

export const VALID_VIEWS: AppView[] = [
  'memories',
  'inbox',
  'graph',
  'wiki',
  'import',
  'organize',
  'settings',
];

export const MEMORY_FILTER_TYPES: Array<MemoryType | 'all'> = [
  'all',
  'rule',
  'decision',
  'postmortem',
  'lesson',
  'preference',
  'fact',
  'working',
  'source',
  'note',
];

export const EDITABLE_MEMORY_TYPES: MemoryType[] = [
  'rule',
  'decision',
  'postmortem',
  'lesson',
  'preference',
  'fact',
  'working',
  'source',
  'note',
];

export const state: AppState = {
  connected: false,
  bootstrapping: true,
  bootError: null,
  features: {
    canCallTools: true,
    canAttachToChat: false,
    canAskAgent: false,
    canOpenLinks: true,
  },

  lang: DEFAULT_UI_LANGUAGE,
  langTouchedByUser: false,

  view: DEFAULT_APP_VIEW,
  vaultPath: '',
  stats: null,
  dismissedHints: {},

  graphMode: 'cluster',
  graphLoading: false,
  graphLoadedOnce: false,
  graphError: null,
  graphData: null,
  graphSearch: '',
  graphCluster: '',
  graphScope: '',
  graphFilterType: 'all',
  graphIncludeHubs: true,
  graphIncludeSuperseded: false,
  graphShowAllLabels: false,
  graphVisibleEdgeKinds: new Set<GraphCanvasEdgeKind>([
    'supersedes',
    'link',
    'semantic',
    'scope',
    'tag',
  ]),
  graphDisplayPopoverOpen: false,
  graphCollapsedClusters: new Set<string>(),
  graphMindmapFocusedTopic: null,
  graphTimelineFilter: 'key',
  graphTimelineChainsOnly: false,
  graphFocusId: null,
  graphFocusTitle: '',
  graphFocusDepth: 1,
  graphSampleMode: false,
  graphInspectorOpen: false,
  graphInspectorNode: null,

  searchQuery: '',
  filterType: 'all',
  filterGovernance: 'all',
  filterTopic: '',
  filterScope: '',
  memoriesCatOpen: false,
  timeTravelOpen: false,
  memoriesFilterPopoverOpen: false,
  asOf: '',
  includeSuperseded: false,
  searching: false,
  allMemories: [],
  memories: [],
  listMode: 'catalog',

  selectedId: null,
  detailLoading: false,
  detailMemory: null,
  detailRelated: [],
  detailLineage: [],
  detailBreakdown: null,
  detailRenderMode: 'rendered',
  detailMetaOpen: false,
  detailMenuOpen: false,
  editingDetail: false,
  flagReviewOpen: false,
  flagReviewBusy: false,
  crudBusy: false,
  confirmDeleteId: null,

  inboxItems: [],
  inboxSummary: null,
  inboxRecTab: 'keep',
  inboxRecTabTouched: false,
  inboxBucket: 'all',
  inboxViewMode: DEFAULT_INBOX_VIEW_MODE,
  inboxViewTouchedByUser: false,
  inboxActiveId: null,
  inboxConfirmCancel: false,
  inboxPendingConfirm: null,
  inboxAnalyzing: false,
  inboxFocusSnippetOpen: false,
  inboxFocusTotal: 0,
  inboxFocusDone: 0,
  inboxFocusIndex: 0,
  inboxSelectedIds: new Set(),
  inboxEditingId: null,
  inboxBusy: false,

  wikiViewMode: 'handbook',
  wikiHandbook: null,
  wikiDuplicateGroups: [],
  wikiShowDupDetails: false,
  wikiJustMerged: false,
  wikiActiveChapterId: null,
  wikiSelectedMemoryId: null,
  wikiDocEditing: false,
  wikiDocDraft: '',
  wikiDocSaving: false,
  memoryMd: null,
  wikiPages: [],
  activeWikiTab: 'memory-md',
  wikiContentCache: {},
  wikiLoading: false,
  dreamBusy: false,
  dreamLock: null,
  dreamUnlockBusy: false,
  dreamUnlockConfirm: false,
  dreamReport: null,
  dreamState: null,
  dreamHeliumNotice: null,
  dreamHistory: [],
  dreamHistoryCollapsed: false,
  hooksConfig: { sessionStartInject: false, turnPrefetch: true, autoCapture: false },
  autoDreamConfig: {
    enabled: true,
    minHoursSinceLast: 24,
    minMemoryChanges: 20,
    minQuestionsSinceLast: 100,
    model: 'gemini-helium-medium',
    maxIndexLines: 200,
    maxIndexBytes: 4608,
  },
  switches: null,
  zeroTokenMode: false,
  dreamCircuit: null,
  health: null,
  switchBusyFeature: null,
  circuitResetBusy: false,
  automationSaving: false,

  organizeRunFilter: 'all',
  organizeSelectedRunId: null,
  organizeMobileDetailOpen: false,
  organizeDetailFilter: 'all',
  dreamRunDetails: {},
  dreamRunDetailLoadingId: null,
  dreamRunDetailError: null,
  dreamUndoBusyKey: null,

  scoreboard: null,
  scoreboardTab: 'deductions',
  scoreboardScopeFilter: 'all',
  scoreboardEvalBusy: false,
  scoreboardActionBusyKey: null,

  observationalSessions: [],
  omSessionId: 'debug-k8s-oom-demo',
  omInputText: '',
  omBusy: false,
  omResult: null,

  importSubView: 'add',
  settingsTab: 'general',
  localPathOpen: false,
  connectors: [],
  ingestBusy: null,
  ingestBanner: null,
  importBusy: false,
  importBanner: null,
  importPasteOpen: false,
  dropActive: false,

  embeddingPresets: [],
  embeddingStatus: null,
  selectedPreset: 'hash-local',
  customModel: '',
  customEndpoint: '',
  customApiKeyEnv: '',
  embeddingBusy: false,
  embeddingTestResult: null,
  triageLlm: { provider: 'auto' },
  triageLlmBusy: false,

  prefetchResult: null,
  prefetchBusy: false,
  doctorReport: null,
  doctorBusy: false,
  reindexResult: null,
  reindexBusy: false,
  loadedUiHash: '',
  runtime: null,
  restartBusy: false,
  restartBanner: null,

  modal: null,
  paletteQuery: '',
  paletteIndex: 0,
  toasts: [],
};

export interface RuntimeUiRefs {
  toastSeq: number;
  searchDebounceTimer: ReturnType<typeof setTimeout> | null;
  bootstrapPromise: Promise<void> | null;
  graphRequestSeq: number;
  shellMounted: boolean;
  graphView: KnowledgeGraphView | null;
  lastCanvasSignature: string;
  dreamLockPollTimer: number | null;
  dreamLockPollInFlight: boolean;
}

export const uiRefs: RuntimeUiRefs = {
  toastSeq: 0,
  searchDebounceTimer: null,
  bootstrapPromise: null,
  graphRequestSeq: 0,
  shellMounted: false,
  graphView: null,
  lastCanvasSignature: '',
  dreamLockPollTimer: null,
  dreamLockPollInFlight: false,
};

export interface UiRenderHooks {
  render: () => void;
  renderToastsOnly: () => void;
  renderListPaneOnly: () => void;
  renderPaletteListOnly: () => void;
  renderGraphChromeOnly: () => void;
  renderGraphAltStageOnly: () => void;
  renderGraphInspectorOnly: () => void;
  renderGraphViewSlots: () => void;
  syncGraphCanvas: (forceFit?: boolean) => void;
}

const noop = () => undefined;

export const uiHooks: UiRenderHooks = {
  render: noop,
  renderToastsOnly: noop,
  renderListPaneOnly: noop,
  renderPaletteListOnly: noop,
  renderGraphChromeOnly: noop,
  renderGraphAltStageOnly: noop,
  renderGraphInspectorOnly: noop,
  renderGraphViewSlots: noop,
  syncGraphCanvas: noop,
};
