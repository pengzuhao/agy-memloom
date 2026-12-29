import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import { promises as fs, readFileSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { parse as parseYaml } from 'yaml';
import {
  DEFAULT_DREAM_MAX_BATCH_SIZE,
  DEFAULT_DREAM_MAX_INDEX_BYTES,
  DEFAULT_DREAM_MAX_INDEX_LINES,
  DEFAULT_DREAM_MIN_DAYS,
  DEFAULT_DREAM_MIN_INBOX_OR_DIRTY,
  DEFAULT_INBOX_TTL_DAYS,
  DEFAULT_PREFETCH_DEFAULT_MAX_TOKENS,
  DEFAULT_PREFETCH_MAX_TOKENS_CAP,
  DEFAULT_WORKING_TTL_DAYS,
  createDefaultAgentDreamConfig,
  createDefaultConfig,
  createDefaultRuleDreamConfig,
  getDefaultVaultPath,
  isZeroTokenModeEnabled,
  loadVaultConfig,
  mergeVaultConfig,
  vaultExists,
} from './config.js';
import {
  ConnectorRegistry,
  CursorStore,
  createDefaultConnectorRegistry,
  extractPdfBuffer,
  fetchWebUrlDocument,
  parseImportedFileBuffer,
  redactSecrets,
  type ConnectorSummary,
} from './connectors/index.js';
import {
  InboxTriageEvaluator,
  IngestPipeline,
  createDistillerFromConfig,
  sortEvaluatedInbox,
  type InboxTriageSummary,
  type IngestRunOptions,
} from './distiller/index.js';
import {
  DreamEngine,
  acquireDreamLock,
  appendDreamHistory,
  assertValidDreamRunId,
  captureDreamAuditSnapshot,
  compileOpsIndex,
  getActiveDreamLock,
  getDreamAuditRunDetail,
  getDreamCircuitStatus as loadDreamCircuitStatus,
  incrementDreamMemoryChangeCount,
  listDreamAuditRunIds,
  loadDreamAuditRun,
  loadDreamHistory,
  releaseDreamLock,
  renewDreamLock,
  resetDreamCircuit as resetDreamCircuitState,
  saveDreamAuditRun,
  updateDreamAuditChange,
  type AcquireDreamLockOptions,
  type ReleaseDreamLockOptions,
  type RenewDreamLockOptions,
  type WikiPagePreview,
} from './dream/index.js';
import {
  SqliteHybridIndex,
  createEmbeddingProviderFromConfig,
  resolveEmbeddingConfigFromPreset,
  testEmbeddingProvider,
} from './index/index.js';
import type {
  SqliteDriverPreference,
  TimelineQueryOptions,
  TimelineResult,
} from './index/sqlite-index.js';
import {
  MemLoomDaemonServer,
  type DaemonDiscoveryInfo,
  type MemLoomDaemonServerOptions,
} from './daemon/index.js';
import { ObservationalMemory } from './observational/index.js';
import {
  FEATURE_SWITCH_NAMES,
  MEMORY_TYPES,
  UI_LANGUAGES,
  type ApproveInboxOptions,
  type AutoDreamAgentConfig,
  type AutoDreamConfig,
  type AutoDreamRuleConfig,
  type Connector,
  type CreateMemoryInput,
  type Distiller,
  type DreamAuditChange,
  type DreamAuditRunDetail,
  type DreamAuditSnapshot,
  type DreamCircuitStatus,
  type DreamLLMConfig,
  type DreamLockAcquireResult,
  type DreamLockInfo,
  type DreamLockReleaseResult,
  type DreamOptions,
  type DreamReport,
  type DreamRunRecord,
  type DreamState,
  type EmbeddingPresetId,
  type EmbeddingProvider,
  type EmbeddingRuntimeStatus,
  type EmbeddingTestResult,
  type FeatureSwitchName,
  type FeatureSwitchesStatus,
  type GovernanceConfig,
  type HooksConfig,
  type InboxTriageEvaluation,
  type IndexStats,
  type IndexSyncResult,
  type IngestResult,
  type KnowledgeGraphOptions,
  type KnowledgeGraphResult,
  type ListMemoriesFilter,
  type MemoryCatalogItem,
  type MemoryEntry,
  type MemoryIndexQuery,
  type MemoryMetricsRecord,
  type MemoryStatus,
  type MemoryTrustLevel,
  type MemoryType,
  type MergeMemoryInput,
  type ObservationalConfig,
  type PrefetchQuery,
  type PrefetchResult,
  type RawDocument,
  type ScoreboardActionKind,
  type ScoreboardGoldenEvalSummary,
  type SearchQuery,
  type SearchResult,
  type SimilarMemoryMatch,
  type SupersedeMemoryInput,
  type SupersedeResult,
  type SyncCursor,
  type TriageLlmConfig,
  type UiLanguage,
  type UpdateMemoryInput,
  type VaultConfig,
  type VaultHealthStats,
  type VaultScoreboard,
  type VaultStats,
} from './types.js';
import {
  appendScoreboardSnapshot,
  computeVaultScoreboard,
  isMemoryStale90d,
  loadLatestGoldenEval,
  loadScoreboardHistory,
  saveLatestGoldenEval,
} from './scoreboard.js';
import {
  Vault,
  assertSafeVaultTarget,
  atomicWriteFile,
  computeNormalizedBodySha256,
  isImmutableBodyMemory,
  parseMemoryMarkdown,
} from './vault/index.js';

const execFileAsync = promisify(execFile);
const VALID_SCOREBOARD_ACTIONS = new Set<string>([
  'compress_memory_md',
  'flag_stale_90d',
  'bound_waste',
  'enrich_keywords',
  'review_conflicts',
  'reset_circuit',
  'pin',
  'unpin',
  'archive',
  'bound_single',
]);

const CONVERSATION_CONNECTORS = new Set(['antigravity', 'agent-jsonl']);
const VALID_MEMORY_TYPES = new Set<string>(MEMORY_TYPES);
const VALID_UI_LANGUAGES = new Set<string>(UI_LANGUAGES);
const VALID_FEATURE_SWITCHES = new Set<string>(FEATURE_SWITCH_NAMES);
const VALID_TRIAGE_LLM_PROVIDERS = new Set<string>([
  'auto',
  'ollama',
  'gemini',
  'openai-compatible',
  'none',
]);
const WIKI_SLUG_RE = /^[a-z0-9][a-z0-9._-]{0,127}$/;
const DEFAULT_GEMINI_OPENAI_ENDPOINT =
  'https://generativelanguage.googleapis.com/v1beta/openai';
const DEFAULT_GEMINI_MODEL = 'gemini-4-hydrogen';
const DEFAULT_GEMINI_API_KEY_ENV = 'GEMINI_API_KEY';
const DEFAULT_OLLAMA_ENDPOINT = 'http://127.0.0.1:11434';
const EMBEDDING_ONLY_MODEL_RE =
  /(?:embed|bge-m3|bge-large|bge-small|bge-base|nomic-embed|mxbai-embed|snowflake-arctic-embed|all-minilm|e5-large|e5-small|gte-)/i;

function isLocalhostEndpoint(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return false;
    }
    const host = parsed.hostname.toLowerCase();
    return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
  } catch {
    return false;
  }
}

function normalizeTriageLlmForEvaluator(cfg: TriageLlmConfig): TriageLlmConfig {
  if (cfg.provider === 'gemini') {
    return {
      provider: 'openai-compatible',
      endpoint: cfg.endpoint?.trim() || DEFAULT_GEMINI_OPENAI_ENDPOINT,
      model: cfg.model?.trim() || DEFAULT_GEMINI_MODEL,
      apiKeyEnv: cfg.apiKeyEnv?.trim() || DEFAULT_GEMINI_API_KEY_ENV,
    };
  }
  return cfg;
}

async function probeLocalOllamaChatModel(
  endpoint: string,
  preferredModel?: string,
  fetchImpl: typeof fetch = fetch
): Promise<string | undefined> {
  if (!isLocalhostEndpoint(endpoint)) {
    return undefined;
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 1200);
  try {
    const res = await fetchImpl(`${endpoint.replace(/\/$/, '')}/api/tags`, {
      method: 'GET',
      signal: controller.signal,
    });
    if (!res.ok) return undefined;
    const data = (await res.json()) as {
      models?: Array<{ name?: string; model?: string }>;
    };
    const names = (data.models ?? [])
      .map((m) => (m.name || m.model || '').trim())
      .filter((name) => name.length > 0 && !EMBEDDING_ONLY_MODEL_RE.test(name));
    if (names.length === 0) return undefined;
    if (preferredModel?.trim()) {
      const want = preferredModel.trim();
      const matched = names.find((n) => n === want || n.startsWith(`${want}:`));
      if (matched) return matched;
    }
    return names[0];
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

async function resolveDreamLlmConfig(
  cfg: TriageLlmConfig,
  options?: { fetchImpl?: typeof fetch }
): Promise<DreamLLMConfig | undefined> {
  if (cfg.provider === 'none') {
    return undefined;
  }
  if (cfg.provider === 'gemini') {
    return {
      provider: 'gemini',
      baseUrl: cfg.endpoint?.trim() || DEFAULT_GEMINI_OPENAI_ENDPOINT,
      model: cfg.model?.trim() || DEFAULT_GEMINI_MODEL,
      apiKeyEnv: cfg.apiKeyEnv?.trim() || DEFAULT_GEMINI_API_KEY_ENV,
    };
  }
  if (cfg.provider === 'openai-compatible') {
    return {
      provider: 'openai',
      ...(cfg.endpoint?.trim() ? { baseUrl: cfg.endpoint.trim() } : {}),
      model: cfg.model?.trim() || 'gpt-4o-mini',
      apiKeyEnv: cfg.apiKeyEnv?.trim() || 'OPENAI_API_KEY',
    };
  }
  if (cfg.provider === 'ollama') {
    const endpoint = cfg.endpoint?.trim() || DEFAULT_OLLAMA_ENDPOINT;
    const detected = await probeLocalOllamaChatModel(
      endpoint,
      cfg.model,
      options?.fetchImpl
    );
    const model = cfg.model?.trim() || detected;
    if (!model) return undefined;
    return {
      provider: 'ollama',
      baseUrl: endpoint,
      model,
    };
  }
  // 'auto': probe localhost Ollama for an installed chat model (skipping embedding-only models)
  const endpoint = cfg.endpoint?.trim() || DEFAULT_OLLAMA_ENDPOINT;
  const detected = await probeLocalOllamaChatModel(
    endpoint,
    cfg.model,
    options?.fetchImpl
  );
  if (!detected) return undefined;
  return {
    provider: 'ollama',
    baseUrl: endpoint,
    model: detected,
  };
}

export interface MemLoomEngineOptions {
  /** Vault directory path. Defaults to MEMLOOM_VAULT / MEMLOOM_DIR / ~/.memloom/vault. */
  vaultPath?: string;
  /** Optional custom embedding provider (overrides config.embedding). */
  embeddingProvider?: EmbeddingProvider;
  /** Optional custom distiller (overrides config.distiller). */
  distiller?: Distiller;
  /** Optional custom connector registry. Defaults to all built-in connectors. */
  registry?: ConnectorRegistry;
  /** Optional clock provider for deterministic tests. */
  now?: () => Date;
  /**
   * TTL debounce (ms) between automatic incremental sync checks on read hot paths
   * (`search`, `prefetch`, `getIndexCatalog`, `getKnowledgeGraph`, `getHealthStats`).
   * Defaults to `4000` ms (`0` checks on every call).
   */
  syncTtlMs?: number;
  /** Optional SQLite driver override (`auto`, `node`, or `wasm`). */
  sqliteDriver?: SqliteDriverPreference;
  /** Optional SQLite idle auto-close timeout in ms (defaults to 350; 0 disables). */
  idleCloseMs?: number;
}

export type SaveDuplicatePolicy = 'warn' | 'skip' | 'merge';

export interface SaveMemoryOptions {
  /** Pre-write duplicate policy: `'warn'` (default), `'skip'`, or `'merge'`. */
  onDuplicate?: SaveDuplicatePolicy;
  /** Bypass duplicate skip/merge protection when `true`. */
  force?: boolean;
}

export type SaveMemoryInput = CreateMemoryInput & SaveMemoryOptions;

export interface SaveMemoryResult {
  entry: MemoryEntry;
  similar: SimilarMemoryMatch[];
  /** Strong warning attached when an exact body-hash or >=0.90 content duplicate exists. */
  duplicateWarning?: string;
  /** True when `onDuplicate === 'skip'` returned the existing active entry without writing a duplicate. */
  skippedDuplicate?: boolean;
  /** Target memory ID when `onDuplicate === 'merge'` folded into an existing active entry. */
  mergedIntoId?: string;
}

export type { ApproveInboxOptions };

const OPS_INDEX_MAX_BYTES = 40 * 1024;

function tokenizeForDuplicateCheck(text: string): Set<string> {
  const normalized = text
    .toLowerCase()
    .replace(/[`*_#>\[\]()|]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const tokens = new Set<string>();
  for (const m of normalized.matchAll(/[a-z0-9_./:-]{2,}|[\u4e00-\u9fff]{2}/g)) {
    tokens.add(m[0]);
  }
  // Add CJK overlapping bigrams for Chinese similarity accuracy
  for (const seg of normalized.matchAll(/[\u4e00-\u9fff]{2,}/g)) {
    const s = seg[0];
    for (let i = 0; i < s.length - 1; i++) {
      tokens.add(s.slice(i, i + 2));
    }
  }
  return tokens;
}

function computeContentSimilarity(a: string, b: string): number {
  const normA = a.replace(/\s+/g, ' ').trim();
  const normB = b.replace(/\s+/g, ' ').trim();
  if (!normA || !normB) return 0;
  if (normA === normB) return 1;
  const setA = tokenizeForDuplicateCheck(normA);
  const setB = tokenizeForDuplicateCheck(normB);
  if (setA.size === 0 || setB.size === 0) return 0;
  let intersection = 0;
  for (const tok of setA) {
    if (setB.has(tok)) intersection++;
  }
  const union = setA.size + setB.size - intersection;
  return union > 0 ? intersection / union : 0;
}

function trimMarkdownToMaxBytes(markdown: string, maxBytes: number): string {
  if (Buffer.byteLength(markdown, 'utf8') <= maxBytes) {
    return markdown;
  }
  const suffix = '\n<!-- truncated to <= 40 KB ops-index cap -->\n';
  const suffixBytes = Buffer.byteLength(suffix, 'utf8');
  const budget = Math.max(256, maxBytes - suffixBytes);
  const lines = markdown.replace(/\r\n/g, '\n').split('\n');
  const kept: string[] = [];
  let used = 0;
  for (const line of lines) {
    const lineBytes = Buffer.byteLength(`${line}\n`, 'utf8');
    if (used + lineBytes > budget) break;
    kept.push(line);
    used += lineBytes;
  }
  return `${kept.join('\n')}${suffix}`;
}

export interface ReindexResult {
  indexed: number;
  errors: Array<{ filePath: string; message: string }>;
  durationMs: number;
}

export interface EngineStats {
  vaultDir: string;
  uiLanguage: UiLanguage;
  total: number;
  active: number;
  inbox: number;
  superseded: number;
  archived: number;
  indexed: number;
  byStatus: VaultStats['byStatus'];
  byType: VaultStats['byType'];
  scopes: VaultStats['scopes'];
  index: IndexStats;
  embedding: EmbeddingRuntimeStatus;
  health: VaultHealthStats;
  zeroTokenMode: boolean;
  switches: FeatureSwitchesStatus;
  dreamCircuit: DreamCircuitStatus;
}

export interface ConnectorStatusItem extends ConnectorSummary {
  cursor?: SyncCursor;
  lastSyncedAt?: string;
}

export interface MemoryMdDocument {
  exists: boolean;
  path: string;
  lines: number;
  content: string;
}

export interface WikiPageEntry extends WikiPagePreview {
  fileName: string;
}

export interface ImportFileItem {
  filename: string;
  content?: string;
  base64?: string;
}

export interface ImportContentInput {
  mode?: 'auto' | 'markdown' | 'files' | 'bookmarks';
  title?: string;
  content?: string;
  files?: ImportFileItem[];
  scope?: string;
  tags?: string[];
  type?: MemoryType;
  status?: Extract<MemoryStatus, 'active' | 'inbox'>;
  trustLevel?: MemoryTrustLevel;
}

export interface ImportContentResult {
  created: number;
  memories: MemoryEntry[];
  errors: Array<{ ref: string; message: string }>;
}

export interface ImportFileBufferOptions {
  scope?: string;
  tags?: string[];
  type?: MemoryType;
  status?: Extract<MemoryStatus, 'active' | 'inbox'>;
  trustLevel?: MemoryTrustLevel;
  maxBytes?: number;
}

export interface ImportFileBufferResult {
  created: number;
  memories: MemoryEntry[];
  errors: Array<{ ref: string; message: string }>;
  redactedCount: number;
}

export interface EvaluatedInboxSimilar {
  id: string;
  title: string;
  scope: string;
  type: MemoryType;
  similarity: number;
  reason?: string;
}

export interface EvaluatedInboxItem extends MemoryEntry {
  similar: EvaluatedInboxSimilar | null;
  triage: InboxTriageEvaluation;
}

export interface EvaluateInboxOptions {
  limit?: number;
  force?: boolean;
  useLlm?: boolean;
  fetchImpl?: typeof fetch;
}

export interface EvaluateInboxResult {
  items: EvaluatedInboxItem[];
  summary: InboxTriageSummary;
}

export interface SwitchEmbeddingPresetInput {
  preset: EmbeddingPresetId;
  model?: string;
  endpoint?: string;
  apiKeyEnv?: string;
  dimensions?: number;
}

export interface SwitchEmbeddingPresetResult {
  config: VaultConfig['embedding'];
  status: EmbeddingRuntimeStatus;
  reindexed?: ReindexResult;
}

export interface DoctorCheck {
  name: string;
  ok: boolean;
  detail: string;
}

export interface DoctorReport {
  ok: boolean;
  vaultDir: string;
  nodeVersion: string;
  checks: DoctorCheck[];
  embeddingStatus?: EmbeddingRuntimeStatus;
}

/** Resolve default vault directory honoring MEMLOOM_VAULT and MEMLOOM_DIR. */
export function resolveVaultDir(explicitDir?: string): string {
  const raw =
    explicitDir?.trim() ||
    process.env.MEMLOOM_VAULT?.trim() ||
    process.env.MEMLOOM_DIR?.trim();
  return raw ? new Vault(raw).root : getDefaultVaultPath();
}

function expandHomePath(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (trimmed === '~') return os.homedir();
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return path.join(os.homedir(), trimmed.slice(2));
  }
  return trimmed;
}

function redactStringArray(values: string[] | undefined): string[] | undefined {
  return values !== undefined ? values.map((v) => redactSecrets(v)) : undefined;
}

/**
 * Best-effort sync of `<pluginDir>/hooks.json` `enabled` booleans when the user
 * toggles `sessionStartInject`, `turnPrefetch`, or `autoCapture`.
 *
 * Vault-isolation guard: when `MEMLOOM_PLUGIN_DIR` is NOT explicitly set, only
 * updates `~/.gemini/config/plugins/memloom/hooks.json` if its bound vault matches
 * `vaultPath` — ensuring isolated tests against temp vaults never mutate the
 * user's real installed plugin.
 */
async function syncInstalledHooksJsonSafe(
  vaultPath: string,
  hooks: HooksConfig
): Promise<void> {
  try {
    const explicitPluginDir = process.env.MEMLOOM_PLUGIN_DIR?.trim();
    const pluginDir = explicitPluginDir
      ? path.resolve(explicitPluginDir)
      : path.join(os.homedir(), '.gemini', 'config', 'plugins', 'memloom');
    const hooksJsonPath = path.join(pluginDir, 'hooks.json');

    let rawHooks: string;
    try {
      rawHooks = await fs.readFile(hooksJsonPath, 'utf8');
    } catch {
      return; // Plugin not installed at this path
    }

    if (!explicitPluginDir) {
      let boundVault = path.join(os.homedir(), '.memloom', 'vault');
      try {
        const rawRuntime = await fs.readFile(
          path.join(pluginDir, '.memloom-runtime.json'),
          'utf8'
        );
        const runtime = JSON.parse(rawRuntime) as { vaultPath?: unknown };
        if (typeof runtime?.vaultPath === 'string' && runtime.vaultPath.trim()) {
          boundVault = path.resolve(runtime.vaultPath.trim());
        }
      } catch {
        // Use default home vault if runtime json absent
      }
      if (path.resolve(vaultPath) !== path.resolve(boundVault)) {
        return;
      }
    }

    const parsed = JSON.parse(rawHooks) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return;
    }

    let changed = false;
    const syncEntry = (key: string, desired: boolean) => {
      const entry = parsed[key];
      if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
        const rec = entry as Record<string, unknown>;
        if (rec.enabled !== desired) {
          rec.enabled = desired;
          changed = true;
        }
      }
    };

    syncEntry('memloom-session-start', hooks.sessionStartInject === true);
    syncEntry('memloom-turn-prefetch', hooks.turnPrefetch !== false);
    syncEntry('memloom-auto-capture', hooks.autoCapture === true);

    if (changed) {
      await atomicWriteFile(
        hooksJsonPath,
        `${JSON.stringify(parsed, null, 2)}\n`
      );
    }
  } catch {
    // Best-effort host hook sync; config.json remains canonical source of truth
  }
}

function parseMarkdownImport(
  rawContent: string,
  fallbackTitle: string
): {
  title: string;
  body: string;
  tags: string[];
  scope?: string;
  type?: MemoryType;
} {
  let content = rawContent.replace(/\r\n/g, '\n');
  let title = '';
  let tags: string[] = [];
  let scope: string | undefined;
  let type: MemoryType | undefined;

  const fmMatch = content.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/);
  if (fmMatch) {
    try {
      const parsed = parseYaml(fmMatch[1]) as Record<string, unknown> | null;
      if (parsed && typeof parsed === 'object') {
        if (typeof parsed.title === 'string' && parsed.title.trim()) {
          title = parsed.title.trim();
        }
        if (typeof parsed.scope === 'string' && parsed.scope.trim()) {
          scope = parsed.scope.trim();
        }
        if (
          typeof parsed.type === 'string' &&
          VALID_MEMORY_TYPES.has(parsed.type.trim())
        ) {
          type = parsed.type.trim() as MemoryType;
        }
        if (Array.isArray(parsed.tags)) {
          tags = parsed.tags.map((t) => String(t).trim()).filter(Boolean);
        } else if (typeof parsed.tags === 'string') {
          tags = parsed.tags
            .split(',')
            .map((t) => t.trim())
            .filter(Boolean);
        }
      }
      content = fmMatch[2] ?? '';
    } catch {
      // Ignore malformed frontmatter and keep full Markdown body
    }
  }

  const trimmedBody = content.trim();
  if (!title) {
    const h1 = trimmedBody.match(/^#\s+(.+)$/m);
    if (h1 && h1[1].trim()) {
      title = h1[1].trim();
    } else {
      const firstLine = trimmedBody
        .split('\n')
        .map((l) => l.replace(/^[#>*\-\s`]+/, '').trim())
        .find((l) => l.length > 0);
      title = (firstLine ?? fallbackTitle).slice(0, 96);
    }
  }

  return {
    title: title || fallbackTitle,
    body: trimmedBody || rawContent.trim(),
    tags,
    scope,
    type,
  };
}

/**
 * Primary facade wiring Vault (Markdown source of truth), SqliteHybridIndex
 * (FTS5 + vector search + bi-temporal + L1 catalog + async prefetch + semantic presets),
 * DreamEngine (offline consolidation + MEMORY.md + Karpathy Wiki),
 * ConnectorRegistry, CursorStore, IngestPipeline, and ObservationalMemory.
 *
 * Every mutation automatically keeps the Markdown vault and SQLite index in sync.
 */
export class MemLoomEngine {
  readonly vaultPath: string;
  readonly vault: Vault;
  readonly connectors: ConnectorRegistry;
  readonly cursorStore: CursorStore;

  private readonly customEmbeddingProvider?: EmbeddingProvider;
  private readonly customDistiller?: Distiller;
  private readonly nowProvider?: () => Date;
  private readonly syncTtlMs: number;
  private readonly sqliteDriver?: SqliteDriverPreference;
  private readonly idleCloseMs?: number;

  private _config: VaultConfig | null = null;
  private _configMtimeMs: number | null = null;
  private _configSize: number | null = null;
  private _index: SqliteHybridIndex | null = null;
  private _pipeline: IngestPipeline | null = null;
  private _dream: DreamEngine | null = null;
  private _daemon: MemLoomDaemonServer | null = null;
  private _opened = false;
  private _lastSyncMs = 0;
  private _syncDirty = false;
  private _lastDirMtimes = new Map<string, number>();
  private _inFlightSync: Promise<IndexSyncResult> | null = null;

  constructor(vaultPathOrOptions?: string | MemLoomEngineOptions) {
    const opts: MemLoomEngineOptions =
      typeof vaultPathOrOptions === 'string'
        ? { vaultPath: vaultPathOrOptions }
        : (vaultPathOrOptions ?? {});

    this.vaultPath = resolveVaultDir(opts.vaultPath);
    this.vault = new Vault(this.vaultPath);
    this.connectors = opts.registry ?? createDefaultConnectorRegistry();
    this.cursorStore = new CursorStore(this.vaultPath);
    this.customEmbeddingProvider = opts.embeddingProvider;
    this.customDistiller = opts.distiller;
    this.nowProvider = opts.now;
    this.syncTtlMs =
      typeof opts.syncTtlMs === 'number' && Number.isFinite(opts.syncTtlMs)
        ? Math.max(0, Math.floor(opts.syncTtlMs))
        : 4_000;
    this.sqliteDriver = opts.sqliteDriver;
    this.idleCloseMs = opts.idleCloseMs;
  }

  get isOpen(): boolean {
    return this._opened;
  }

  /** Discovery info for an attached local IPC daemon, or `null` if not running. */
  get daemonInfo(): DaemonDiscoveryInfo | null {
    return this._daemon?.discoveryInfo ?? null;
  }

  /** Mark the SQLite index dirty so the next read triggers an incremental sync. */
  markIndexDirty(): void {
    this._syncDirty = true;
  }

  /** Start and attach a single-owner local IPC daemon (`<vault>/.memloom/daemon.json`) to this engine. */
  async startDaemon(
    options?: Omit<MemLoomDaemonServerOptions, 'engine'>
  ): Promise<DaemonDiscoveryInfo> {
    await this.ensureOpen();
    if (!this._daemon) {
      this._daemon = new MemLoomDaemonServer({
        ...options,
        engine: this,
      });
    }
    return this._daemon.start();
  }

  /** Stop the attached local IPC daemon cleanly if running. */
  async stopDaemon(): Promise<void> {
    if (!this._daemon) return;
    const daemon = this._daemon;
    this._daemon = null;
    await daemon.stop();
  }

  /** Attach a callback notified whenever daemon watchers or write RPCs mutate resources. */
  setDaemonResourceUpdateHandler(
    handler: ((uris: string[]) => void) | null
  ): void {
    this._daemon?.setResourceUpdateHandler(handler);
  }

  /** Return configured `distiller.customNoisePatterns` (if any). */
  getDistillerCustomNoisePatterns(): string[] {
    this.refreshConfigIfChangedSync();
    const patterns = this._config?.distiller?.customNoisePatterns;
    return Array.isArray(patterns)
      ? patterns.filter(
          (p): p is string => typeof p === 'string' && p.trim().length > 0
        )
      : [];
  }

  get config(): VaultConfig {
    if (!this._config) {
      throw new Error('MemLoomEngine is not open. Call engine.open() first.');
    }
    return this._config;
  }

  get index(): SqliteHybridIndex {
    if (!this._index) {
      throw new Error('MemLoomEngine is not open. Call engine.open() first.');
    }
    return this._index;
  }

  get pipeline(): IngestPipeline {
    if (!this._pipeline) {
      throw new Error('MemLoomEngine is not open. Call engine.open() first.');
    }
    return this._pipeline;
  }

  get dreamEngine(): DreamEngine {
    if (!this._dream) {
      throw new Error('MemLoomEngine is not open. Call engine.open() first.');
    }
    return this._dream;
  }

  /** Initialize vault directories & config on disk (idempotent), then open the engine. */
  async init(overrides?: Partial<VaultConfig>): Promise<VaultConfig> {
    const cfg = await this.vault.init(overrides);
    if (this._opened) {
      this.close();
    }
    await this.open({ autoInit: false });
    return cfg;
  }

  /** Open the vault configuration, SQLite hybrid index, ingestion pipeline, and dream engine. */
  async open(options?: { autoInit?: boolean }): Promise<this> {
    if (this._opened) {
      return this;
    }

    const shouldAutoInit = options?.autoInit ?? true;
    const exists = await vaultExists(this.vaultPath);
    if (!exists && shouldAutoInit) {
      await this.vault.init();
    }

    const config = await loadVaultConfig(this.vaultPath);
    this._config = config;
    await this.recordConfigStat();

    const embeddingProvider =
      this.customEmbeddingProvider ??
      createEmbeddingProviderFromConfig(config.embedding);

    const index = new SqliteHybridIndex({
      dbPath: this.vault.paths.indexDbFile,
      embeddingProvider,
      embeddingConfig: config.embedding,
      searchConfig: config.search,
      governanceConfig: config.governance,
      vaultRoot: this.vault.paths.root,
      now: this.nowProvider,
      driver: this.sqliteDriver,
      idleCloseMs: this.idleCloseMs,
    });
    index.open();
    this._index = index;

    const distiller =
      this.customDistiller ?? createDistillerFromConfig(config.distiller);

    this._pipeline = new IngestPipeline({
      vault: this.vault,
      registry: this.connectors,
      cursorStore: this.cursorStore,
      distiller,
      similarityFinder: index.asSimilarityFinder(),
      onMemoryUpserted: async (entry) => {
        await index.upsertMemory(entry);
        this.refreshVaultDirSnapshot();
      },
    });

    this._dream = new DreamEngine({
      vault: this.vault,
      similarityFinder: index.asSimilarityFinder(),
      onMemoryUpdated: async (entry) => {
        await index.upsertMemory(entry);
        this.refreshVaultDirSnapshot();
      },
      now: this.nowProvider,
    });

    // Incrementally sync SQLite derived index from Markdown source of truth via
    // mtime + sha256 (0-change scans perform zero SQLite write transactions).
    await index.syncIncremental(this.vaultPath, (raw, relPath) =>
      parseMemoryMarkdown(raw, relPath)
    );
    this.refreshVaultDirSnapshot();

    this._opened = true;
    return this;
  }

  /** Close the SQLite index cleanly, stop any attached daemon, and release file locks. */
  close(): void {
    if (this._daemon) {
      const daemon = this._daemon;
      this._daemon = null;
      void daemon.stop();
    }
    if (this._index) {
      this._index.close();
      this._index = null;
    }
    this._config = null;
    this._configMtimeMs = null;
    this._configSize = null;
    this._pipeline = null;
    this._dream = null;
    this._opened = false;
    this._lastSyncMs = 0;
    this._syncDirty = false;
    this._lastDirMtimes.clear();
    this._inFlightSync = null;
  }

  private snapshotVaultDirMtimes(): Map<string, number> {
    const snap = new Map<string, number>();
    const dirs = [
      this.vault.paths.memoriesDir,
      this.vault.paths.inboxDir,
      this.vault.paths.sourcesDir,
    ];
    for (const dir of dirs) {
      try {
        snap.set(dir, statSync(dir).mtimeMs);
      } catch {
        snap.set(dir, -1);
      }
    }
    return snap;
  }

  private hasVaultDirMtimeChanged(): boolean {
    if (this._lastDirMtimes.size === 0) return true;
    const dirs = [
      this.vault.paths.memoriesDir,
      this.vault.paths.inboxDir,
      this.vault.paths.sourcesDir,
    ];
    for (const dir of dirs) {
      let current = -1;
      try {
        current = statSync(dir).mtimeMs;
      } catch {
        current = -1;
      }
      if (this._lastDirMtimes.get(dir) !== current) {
        return true;
      }
    }
    return false;
  }

  private refreshVaultDirSnapshot(): void {
    this._lastDirMtimes = this.snapshotVaultDirMtimes();
    this._lastSyncMs = Date.now();
    this._syncDirty = false;
  }

  private async ensureIndexFresh(options?: {
    forceSync?: boolean;
  }): Promise<void> {
    if (
      options?.forceSync ||
      this._syncDirty ||
      this._lastSyncMs === 0 ||
      this.hasVaultDirMtimeChanged() ||
      this.syncTtlMs <= 0 ||
      Date.now() - this._lastSyncMs >= this.syncTtlMs
    ) {
      await this.syncIndex();
    }
  }

  private async recordConfigStat(): Promise<void> {
    try {
      const st = await fs.stat(this.vault.paths.configFile);
      this._configMtimeMs = st.mtimeMs;
      this._configSize = st.size;
    } catch {
      this._configMtimeMs = null;
      this._configSize = null;
    }
  }

  private applyReloadedConfig(nextConfig: VaultConfig): void {
    const prevEmbeddingJson = JSON.stringify(this._config?.embedding ?? null);
    const nextEmbeddingJson = JSON.stringify(nextConfig.embedding ?? null);
    this._config = nextConfig;
    if (
      prevEmbeddingJson !== nextEmbeddingJson &&
      this._index &&
      !this.customEmbeddingProvider
    ) {
      const nextProvider = createEmbeddingProviderFromConfig(nextConfig.embedding);
      this._index.reconfigureEmbeddingProvider(nextProvider);
    }
  }

  /**
   * Synchronously check if `.memloom/config.json` changed on disk (e.g. modified
   * by another CLI or MCP process) and reload `_config` if needed.
   */
  private refreshConfigIfChangedSync(): boolean {
    if (!this._opened) return false;
    try {
      const st = statSync(this.vault.paths.configFile);
      if (this._configMtimeMs === st.mtimeMs && this._configSize === st.size) {
        return false;
      }
      const raw = readFileSync(this.vault.paths.configFile, 'utf8');
      const parsed = JSON.parse(raw) as Partial<VaultConfig>;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return false;
      }
      const merged = mergeVaultConfig(createDefaultConfig(this.vaultPath), {
        ...parsed,
        vaultPath: this.vaultPath,
      });
      this._configMtimeMs = st.mtimeMs;
      this._configSize = st.size;
      this.applyReloadedConfig(merged);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Check whether `.memloom/config.json` was modified externally and reload
   * `_config` (plus embedding provider if embedding settings changed).
   */
  async refreshConfigIfChanged(): Promise<boolean> {
    if (!this._opened) return false;
    try {
      const st = await fs.stat(this.vault.paths.configFile);
      if (this._configMtimeMs === st.mtimeMs && this._configSize === st.size) {
        return false;
      }
      const nextConfig = await loadVaultConfig(this.vaultPath);
      this._configMtimeMs = st.mtimeMs;
      this._configSize = st.size;
      this.applyReloadedConfig(nextConfig);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Reload vault configuration from disk and reopen the SQLite hybrid index.
   * Used for in-process reloads (e.g. direct-mode `app_restart_server`).
   */
  async reload(): Promise<this> {
    this.close();
    await this.open({ autoInit: true });
    return this;
  }

  private async ensureOpen(): Promise<void> {
    if (!this._opened) {
      await this.open();
    }
  }

  private async recordMemoryChangeSafe(delta = 1): Promise<void> {
    try {
      await incrementDreamMemoryChangeCount(this.vaultPath, delta);
    } catch {
      // Best-effort AutoDream counter update; never fail a memory mutation
    }
  }

  /**
   * Save a new memory to the Markdown vault, update the SQLite index,
   * and return any similar/potentially conflicting existing memories.
   * Automatically redacts recognized secret patterns before persisting.
   *
   * Pre-write duplicate protection (`onDuplicate`: `'warn'` | `'skip'` | `'merge'`):
   * detects exact normalized body SHA-256 matches or high content similarity (`>= 0.90`)
   * against active memories unless `force: true`.
   */
  async save(
    input: SaveMemoryInput,
    options?: SaveMemoryOptions
  ): Promise<SaveMemoryResult> {
    await this.ensureOpen();
    const {
      onDuplicate: inputOnDuplicate,
      force: inputForce,
      ...createInput
    } = input;
    const onDuplicate: SaveDuplicatePolicy =
      options?.onDuplicate ?? inputOnDuplicate ?? 'warn';
    const force = options?.force === true || inputForce === true;

    const sanitizedInput: CreateMemoryInput = {
      ...createInput,
      title: redactSecrets(createInput.title),
      content: redactSecrets(createInput.content),
      ...(createInput.summary !== undefined
        ? { summary: redactSecrets(createInput.summary) }
        : {}),
      ...(createInput.keywords !== undefined
        ? { keywords: redactStringArray(createInput.keywords) }
        : {}),
      ...(createInput.aliases !== undefined
        ? { aliases: redactStringArray(createInput.aliases) }
        : {}),
      ...(createInput.anchors !== undefined
        ? { anchors: redactStringArray(createInput.anchors) }
        : {}),
      ...(createInput.reviewReason !== undefined
        ? { reviewReason: redactSecrets(createInput.reviewReason) }
        : {}),
    };
    const similar = await this.index.findSimilarMemories(
      {
        title: sanitizedInput.title,
        content: sanitizedInput.content,
        type: sanitizedInput.type,
        scope: sanitizedInput.scope,
      },
      5
    );

    let duplicateWarning: string | undefined;
    if (!force) {
      const targetBodyHash = computeNormalizedBodySha256(sanitizedInput.content);
      let duplicateEntry: MemoryEntry | null = null;
      let duplicateReason = '';
      let duplicateSim = 0;

      // 1. Exact normalized body SHA-256 check across active memories
      const activeEntries = await this.vault.list({ status: 'active' });
      for (const candidate of activeEntries) {
        if (sanitizedInput.id && candidate.id === sanitizedInput.id) continue;
        const candidateHash =
          typeof candidate.checksum === 'string' && candidate.checksum.length === 64
            ? candidate.checksum
            : computeNormalizedBodySha256(candidate.content);
        if (candidateHash === targetBodyHash) {
          duplicateEntry = candidate;
          duplicateSim = 1.0;
          duplicateReason = `Exact normalized body SHA-256 match with existing active memory "${candidate.id}" ("${candidate.title}")`;
          break;
        }
      }

      // 2. High content similarity (>= 0.90) check against top similar active matches
      if (!duplicateEntry) {
        for (const match of similar) {
          if (match.entry.status !== 'active') continue;
          if (sanitizedInput.id && match.entry.id === sanitizedInput.id) continue;
          const contentSim = computeContentSimilarity(
            sanitizedInput.content,
            match.entry.content
          );
          const effectiveSim = Math.max(contentSim, match.similarity);
          if (contentSim >= 0.90 || match.similarity >= 0.90) {
            duplicateEntry = match.entry;
            duplicateSim = Number(effectiveSim.toFixed(4));
            duplicateReason = `Near-duplicate content (${Math.round(duplicateSim * 100)}% similarity) with existing active memory "${match.entry.id}" ("${match.entry.title}")`;
            break;
          }
        }
      }

      if (duplicateEntry) {
        duplicateWarning = `Duplicate detected: ${duplicateReason}. Use memory_merge, memory_update, or pass force: true to save anyway.`;
        if (!similar.some((s) => s.entry.id === duplicateEntry!.id)) {
          similar.unshift({
            entry: duplicateEntry,
            similarity: duplicateSim,
            reason: duplicateReason,
          });
        }

        if (onDuplicate === 'skip') {
          return {
            entry: duplicateEntry,
            similar,
            skippedDuplicate: true,
            duplicateWarning,
          };
        }

        if (onDuplicate === 'merge') {
          const isProtectedImmutable = isImmutableBodyMemory(duplicateEntry);
          if (isProtectedImmutable) {
            return {
              entry: duplicateEntry,
              similar,
              skippedDuplicate: true,
              duplicateWarning: `${duplicateWarning} Skipped auto-merge because target "${duplicateEntry.id}" is immutable (${duplicateEntry.type}/pinned/verbatim).`,
            };
          }
          const merged = await this.merge({
            targetId: duplicateEntry.id,
            content: sanitizedInput.content,
            tags: sanitizedInput.tags,
            keywords: sanitizedInput.keywords,
            anchors: sanitizedInput.anchors,
            strategy: 'append',
          });
          return {
            entry: merged,
            similar,
            mergedIntoId: merged.id,
            duplicateWarning,
          };
        }
      }
    }

    const entry = await this.vault.create(sanitizedInput);
    await this.index.upsertMemory(entry);
    this.refreshVaultDirSnapshot();
    await this.recordMemoryChangeSafe(1);
    return {
      entry,
      similar,
      ...(duplicateWarning ? { duplicateWarning } : {}),
    };
  }

  /**
   * Fetch a memory by ID.
   *
   * Pure CQRS read separation: when `options.recordAccess` is true, ONLY updates
   * SQLite `memory_metrics` (`read_count`, `hit_count`, `last_hit_at`) and NEVER
   * rewrites `.md` frontmatter on disk (`.md` `mtimeMs` and `sha256` stay untouched).
   */
  async get(
    id: string,
    options?: { recordAccess?: boolean }
  ): Promise<MemoryEntry | null> {
    await this.ensureOpen();
    const entry = await this.vault.get(id);
    if (!entry) {
      return null;
    }
    let metrics: MemoryMetricsRecord | null = null;
    if (options?.recordAccess) {
      const nowIso = (this.nowProvider ? this.nowProvider() : new Date()).toISOString();
      metrics = this.index.recordAccessMetrics(id, nowIso);
      try {
        this.index.getStore().recordPrefetchAdoption(id, nowIso);
      } catch {
        // Adoption telemetry must never break memory reads.
      }
    } else {
      metrics = this.index.getMemoryMetrics(id);
    }
    if (metrics) {
      const accessCount = Math.max(entry.accessCount, metrics.readCount);
      const lastAccessedAt =
        metrics.lastHitAt &&
        (!entry.lastAccessedAt || metrics.lastHitAt > entry.lastAccessedAt)
          ? metrics.lastHitAt
          : entry.lastAccessedAt;
      return {
        ...entry,
        accessCount,
        ...(lastAccessedAt ? { lastAccessedAt } : {}),
      };
    }
    return entry;
  }

  /** List memories from the vault matching optional filters. */
  async list(filter?: ListMemoriesFilter): Promise<MemoryEntry[]> {
    await this.ensureOpen();
    return this.vault.list(filter);
  }

  /** List pending inbox candidate memories ordered by most recently updated. */
  async listInbox(limit?: number): Promise<MemoryEntry[]> {
    return this.list({
      status: 'inbox',
      limit,
      sortBy: 'updatedAt',
      sortOrder: 'desc',
    });
  }

  /** Update an existing memory (redacting secrets) and re-index it automatically. */
  async update(id: string, input: UpdateMemoryInput): Promise<MemoryEntry> {
    await this.ensureOpen();
    const sanitizedInput: UpdateMemoryInput = {
      ...input,
      ...(input.title !== undefined ? { title: redactSecrets(input.title) } : {}),
      ...(input.content !== undefined
        ? { content: redactSecrets(input.content) }
        : {}),
      ...(input.summary !== undefined
        ? { summary: redactSecrets(input.summary) }
        : {}),
      ...(input.keywords !== undefined
        ? { keywords: redactStringArray(input.keywords) }
        : {}),
      ...(input.aliases !== undefined
        ? { aliases: redactStringArray(input.aliases) }
        : {}),
      ...(input.anchors !== undefined
        ? { anchors: redactStringArray(input.anchors) }
        : {}),
      ...(typeof input.reviewReason === 'string'
        ? { reviewReason: redactSecrets(input.reviewReason) }
        : {}),
    };
    const updated = await this.vault.update(id, sanitizedInput);
    await this.index.upsertMemory(updated);
    if (input.needsReview === true) {
      try {
        this.index.getStore().recordPrefetchCorrection(id);
      } catch {
        // Correction telemetry must never break updates.
      }
    }
    this.refreshVaultDirSnapshot();
    await this.recordMemoryChangeSafe(1);
    await this.heartbeatHeliumLockSafe();
    return updated;
  }

  /** Flag a recalled memory for prioritized review in the next Dream consolidation (e.g. after user correction). */
  async flagNeedsReview(id: string, reason?: string): Promise<MemoryEntry> {
    return this.update(id, {
      needsReview: true,
      ...(reason !== undefined ? { reviewReason: reason } : {}),
    });
  }

  /** Clear the `needsReview` flag and reason on a memory after review/resolution. */
  async clearNeedsReview(id: string): Promise<MemoryEntry> {
    return this.update(id, {
      needsReview: false,
      reviewReason: null,
    });
  }

  /** Approve an inbox memory, moving to memories/ and updating index. Batch approvals preserve `trustLevel: 'auto'` unless explicitly `'verified'`. */
  async approve(
    id: string,
    overrides?: Omit<UpdateMemoryInput, 'status'>,
    options?: ApproveInboxOptions
  ): Promise<MemoryEntry> {
    await this.ensureOpen();
    const isBatch = options?.batch === true;
    const resolvedTrustLevel: MemoryTrustLevel | undefined =
      options?.trustLevel ??
      overrides?.trustLevel ??
      (isBatch ? 'auto' : undefined);
    const mergedOptions: ApproveInboxOptions | undefined =
      overrides || options || resolvedTrustLevel !== undefined
        ? {
            ...(overrides ?? {}),
            ...(options ?? {}),
            ...(resolvedTrustLevel !== undefined
              ? { trustLevel: resolvedTrustLevel }
              : {}),
          }
        : undefined;

    const entry = await this.vault.approve(id, mergedOptions);
    await this.index.upsertMemory(entry);
    this.refreshVaultDirSnapshot();
    await this.recordMemoryChangeSafe(1);
    return entry;
  }

  /** Reject an inbox memory (deletes by default, or archives when `archive: true`). */
  async reject(
    id: string,
    options?: { archive?: boolean }
  ): Promise<{ deleted: boolean; entry: MemoryEntry }> {
    await this.ensureOpen();
    const result = await this.vault.reject(id, options);
    if (result.deleted) {
      this.index.removeMemory(id);
    } else {
      await this.index.upsertMemory(result.entry);
    }
    this.refreshVaultDirSnapshot();
    return result;
  }

  /** Enrich an existing memory with new content/tags/provenance (redacting secrets) and sync the index. */
  async merge(input: MergeMemoryInput): Promise<MemoryEntry> {
    await this.ensureOpen();
    const sanitizedInput: MergeMemoryInput = {
      ...input,
      content: redactSecrets(input.content),
      ...(input.title !== undefined ? { title: redactSecrets(input.title) } : {}),
      ...(input.summary !== undefined
        ? { summary: redactSecrets(input.summary) }
        : {}),
      ...(input.keywords !== undefined
        ? { keywords: redactStringArray(input.keywords) }
        : {}),
      ...(input.anchors !== undefined
        ? { anchors: redactStringArray(input.anchors) }
        : {}),
    };
    const merged = await this.vault.merge(sanitizedInput);
    await this.index.upsertMemory(merged);
    if (sanitizedInput.sourceMemoryId) {
      const archivedSource = await this.vault.get(sanitizedInput.sourceMemoryId);
      if (archivedSource) {
        await this.index.upsertMemory(archivedSource);
      } else {
        this.index.removeMemory(sanitizedInput.sourceMemoryId);
      }
    }
    await this.recordMemoryChangeSafe(1);
    this.refreshVaultDirSnapshot();
    await this.heartbeatHeliumLockSafe();
    return merged;
  }

  /** Supersede an outdated memory with a new or existing entry (redacting secrets) and sync both in the index. */
  async supersede(input: SupersedeMemoryInput): Promise<SupersedeResult> {
    await this.ensureOpen();
    const sanitizedInput: SupersedeMemoryInput = {
      ...input,
      ...(input.reason !== undefined ? { reason: redactSecrets(input.reason) } : {}),
      ...(input.replacement
        ? {
            replacement: {
              ...input.replacement,
              title: redactSecrets(input.replacement.title),
              content: redactSecrets(input.replacement.content),
              ...(input.replacement.summary !== undefined
                ? { summary: redactSecrets(input.replacement.summary) }
                : {}),
              ...(input.replacement.keywords !== undefined
                ? { keywords: redactStringArray(input.replacement.keywords) }
                : {}),
              ...(input.replacement.aliases !== undefined
                ? { aliases: redactStringArray(input.replacement.aliases) }
                : {}),
              ...(input.replacement.anchors !== undefined
                ? { anchors: redactStringArray(input.replacement.anchors) }
                : {}),
              ...(input.replacement.reviewReason !== undefined
                ? { reviewReason: redactSecrets(input.replacement.reviewReason) }
                : {}),
            },
          }
        : {}),
    };
    const result = await this.vault.supersede(sanitizedInput);
    await this.index.upsertMemories([result.oldEntry, result.newEntry]);
    this.refreshVaultDirSnapshot();
    await this.recordMemoryChangeSafe(1);
    await this.heartbeatHeliumLockSafe();
    return result;
  }

  /** Delete a memory from both Markdown vault and SQLite index. */
  async delete(id: string): Promise<boolean> {
    await this.ensureOpen();
    const deleted = await this.vault.delete(id);
    if (deleted) {
      this.index.removeMemory(id);
      this.refreshVaultDirSnapshot();
      await this.recordMemoryChangeSafe(1);
    }
    return deleted;
  }

  /** Incrementally sync `.memloom/index.sqlite` from Markdown source of truth via `mtime + sha256`. */
  async syncIndex(options?: {
    forceFull?: boolean;
    verifyIntegrity?: boolean;
  }): Promise<IndexSyncResult> {
    await this.ensureOpen();
    if (!options?.forceFull && !options?.verifyIntegrity && this._inFlightSync) {
      return this._inFlightSync;
    }
    const run = this.index
      .syncIncremental(
        this.vaultPath,
        (raw, relPath) => parseMemoryMarkdown(raw, relPath),
        options
      )
      .then((res) => {
        this.refreshVaultDirSnapshot();
        return res;
      })
      .finally(() => {
        if (this._inFlightSync === run) {
          this._inFlightSync = null;
        }
      });

    if (!options?.forceFull && !options?.verifyIntegrity) {
      this._inFlightSync = run;
    }
    return run;
  }

  /** Execute hybrid search (FTS5 BM25 + Trigram + Vector RRF + Decay/Immunity + HitBoost + Scope + Bi-temporal asOf). */
  async search(
    query: SearchQuery,
    options?: { forceSync?: boolean }
  ): Promise<SearchResult[]> {
    await this.ensureOpen();
    await this.ensureIndexFresh(options);
    return this.index.search(query);
  }

  /** Progressive Disclosure L1: return compact metadata catalog without loading full Markdown bodies. */
  async getIndexCatalog(
    query?: MemoryIndexQuery,
    options?: { forceSync?: boolean }
  ): Promise<MemoryCatalogItem[]> {
    await this.ensureOpen();
    await this.ensureIndexFresh(options);
    return this.index.getCatalog(query);
  }

  /** Return chronologically adjacent memories around `memoryId` in the same scope/project. */
  async getTimeline(
    memoryId: string,
    options?: TimelineQueryOptions & { forceSync?: boolean }
  ): Promise<TimelineResult> {
    await this.ensureOpen();
    await this.ensureIndexFresh(
      options?.forceSync ? { forceSync: true } : undefined
    );
    return this.index.getTimeline(memoryId, options);
  }

  /** Build a Knowledge Graph snapshot (nodes, typed edges, scope clusters, and stats). */
  async getKnowledgeGraph(
    options?: KnowledgeGraphOptions & { forceSync?: boolean }
  ): Promise<KnowledgeGraphResult> {
    await this.ensureOpen();
    await this.ensureIndexFresh(
      options?.forceSync ? { forceSync: true } : undefined
    );
    return this.index.getKnowledgeGraph(options);
  }

  /** MINJA-safe async sidecar prefetch with hard scope isolation, per-session dedup, and <=1500 token budget cap. */
  async prefetch(
    query: PrefetchQuery,
    options?: { forceSync?: boolean }
  ): Promise<PrefetchResult> {
    await this.ensureOpen();
    await this.ensureIndexFresh(options);
    const result = await this.index.prefetch(query);
    for (const item of result.injected) {
      this.index.recordHit(item.id);
    }
    return result;
  }

  /** Record a recall hit in SQLite observability metrics (`hit_count`, `last_hit_at`). */
  async recordHit(memoryId: string): Promise<void> {
    await this.ensureOpen();
    this.index.recordHit(memoryId);
  }

  /** Read per-memory SQLite observability metrics (`hit_count`, `prefetch_count`, `read_count`). */
  async getMemoryMetrics(memoryId: string): Promise<MemoryMetricsRecord | null> {
    await this.ensureOpen();
    return this.index.getMemoryMetrics(memoryId);
  }

  /** Return cold/hot health watermark and observability stats (expansion ratio, 30d zero-hit ratio, needsReview, MEMORY.md size). */
  async getHealthStats(options?: {
    forceSync?: boolean;
  }): Promise<VaultHealthStats> {
    await this.ensureOpen();
    await this.ensureIndexFresh(options);
    return this.index.getHealthStats(this.nowProvider ? this.nowProvider() : undefined);
  }

  /** Inspect active semantic embedding status, index mismatch, and optional localhost Ollama probe. */
  async getEmbeddingStatus(options?: {
    probeOllama?: boolean;
    ollamaEndpoint?: string;
    timeoutMs?: number;
    fetchImpl?: typeof fetch;
  }): Promise<EmbeddingRuntimeStatus> {
    await this.ensureOpen();
    await this.refreshConfigIfChanged();
    return this.index.getEmbeddingStatus(this.config.embedding, options);
  }

  /**
   * Switch the active semantic embedding preset, persist safely to `.memloom/config.json`
   * (never storing plaintext API keys), reconfigure the live index provider, and optionally reindex.
   */
  async switchEmbeddingPreset(
    input: SwitchEmbeddingPresetInput,
    options?: { reindex?: boolean; fetchImpl?: typeof fetch }
  ): Promise<SwitchEmbeddingPresetResult> {
    await this.ensureOpen();
    await this.refreshConfigIfChanged();
    const nextEmbedding = resolveEmbeddingConfigFromPreset(input);
    const nextConfig: VaultConfig = {
      ...this.config,
      embedding: nextEmbedding,
    };
    await this.vault.saveConfig(nextConfig);
    this._config = nextConfig;
    await this.recordConfigStat();

    const nextProvider = createEmbeddingProviderFromConfig(nextEmbedding, {
      fetchImpl: options?.fetchImpl,
    });
    this.index.reconfigureEmbeddingProvider(nextProvider);

    let reindexed: ReindexResult | undefined;
    if (options?.reindex) {
      reindexed = await this.reindex();
    }

    const status = await this.getEmbeddingStatus({ probeOllama: false });
    return {
      config: nextEmbedding,
      status,
      reindexed,
    };
  }

  /** Run a live embedding smoke test against the active provider. */
  async testEmbedding(sampleText?: string): Promise<EmbeddingTestResult> {
    await this.ensureOpen();
    return testEmbeddingProvider(this.index.getEmbeddingProvider(), sampleText);
  }

  /** Fetch a public Web URL with OWASP SSRF guard, extract Markdown, redact secrets, and save. */
  async importWebUrl(
    url: string,
    options?: {
      scope?: string;
      tags?: string[];
      status?: Extract<MemoryStatus, 'active' | 'inbox'>;
      trustLevel?: MemoryTrustLevel;
      maxBytes?: number;
      timeoutMs?: number;
      fetchImpl?: typeof fetch;
    }
  ): Promise<{ entry: MemoryEntry; document: RawDocument }> {
    await this.ensureOpen();
    const defaultScope =
      options?.scope?.trim() || this.config.defaultScope || 'global';
    const doc = await fetchWebUrlDocument(url, {
      scope: defaultScope,
      tags: options?.tags,
      maxBytes: options?.maxBytes,
      timeoutMs: options?.timeoutMs,
      fetchImpl: options?.fetchImpl,
    });

    const nowIso = (
      this.nowProvider ? this.nowProvider() : new Date()
    ).toISOString();
    const entry = await this.vault.create({
      title: doc.title,
      content: doc.content,
      type: 'source',
      scope: doc.scope ?? defaultScope,
      tags: doc.tags ?? ['web-url'],
      status: options?.status ?? 'active',
      trustLevel: options?.trustLevel ?? 'untrusted',
      source: {
        connector: 'web-url',
        ref: doc.url ?? url,
        title: doc.title,
        ingestedAt: nowIso,
      },
    });
    await this.index.upsertMemory(entry);
    await this.recordMemoryChangeSafe(1);
    return { entry, document: doc };
  }

  /** Extract a PDF buffer into clean page-separated Markdown, redact secrets, and save. */
  async importPdfBuffer(
    buffer: Buffer | Uint8Array,
    filename: string,
    options?: {
      scope?: string;
      tags?: string[];
      status?: Extract<MemoryStatus, 'active' | 'inbox'>;
      trustLevel?: MemoryTrustLevel;
      maxBytes?: number;
    }
  ): Promise<{ entry: MemoryEntry; pageCount: number; redactedCount: number }> {
    await this.ensureOpen();
    const defaultScope =
      options?.scope?.trim() || this.config.defaultScope || 'global';
    const extracted = await extractPdfBuffer(buffer, filename, {
      scope: defaultScope,
      tags: options?.tags,
      maxBytes: options?.maxBytes,
    });

    const nowIso = (
      this.nowProvider ? this.nowProvider() : new Date()
    ).toISOString();
    const entry = await this.vault.create({
      title: extracted.title,
      content: extracted.content,
      type: 'source',
      scope: extracted.document.scope ?? defaultScope,
      tags: extracted.document.tags ?? ['pdf'],
      status: options?.status ?? 'active',
      trustLevel: options?.trustLevel ?? 'verified',
      source: {
        connector: 'pdf',
        ref: path.basename(filename || 'document.pdf'),
        title: extracted.title,
        ingestedAt: nowIso,
      },
    });
    await this.index.upsertMemory(entry);
    await this.recordMemoryChangeSafe(1);
    return {
      entry,
      pageCount: extracted.pageCount,
      redactedCount: extracted.redactedCount,
    };
  }

  /**
   * Parse and import any supported local document buffer (`.md`, `.markdown`,
   * `.txt`, `.html`, `.htm`, `.pdf`, `.docx`, `.enex`, `.note`, `.json`) into
   * the Markdown vault and SQLite index uniformly.
   */
  async importFileBuffer(
    buffer: Buffer | Uint8Array,
    filename: string,
    options?: ImportFileBufferOptions
  ): Promise<ImportFileBufferResult> {
    await this.ensureOpen();
    const safeName = path.basename((filename || 'imported-file').trim());
    const parsed = await parseImportedFileBuffer(buffer, safeName, {
      maxBytes: options?.maxBytes,
    });

    const defaultScope =
      options?.scope?.trim() || this.config.defaultScope || 'global';
    const baseTags = (options?.tags ?? []).map((t) => t.trim()).filter(Boolean);
    const targetStatus = options?.status ?? 'active';
    const nowIso = (
      this.nowProvider ? this.nowProvider() : new Date()
    ).toISOString();

    const memories: MemoryEntry[] = [];
    const errors: Array<{ ref: string; message: string }> = parsed.errors.map(
      (message) => ({ ref: safeName, message })
    );
    let redactedCount = 0;

    for (let i = 0; i < parsed.documents.length; i++) {
      const doc = parsed.documents[i];
      redactedCount += doc.redactedCount ?? 0;
      const inferredType: MemoryType =
        doc.format === 'pdf' ||
        doc.format === 'html' ||
        doc.format === 'enex' ||
        doc.format === 'json'
          ? 'source'
          : 'note';
      const inferredTrust: MemoryTrustLevel =
        doc.format === 'json' ? 'untrusted' : 'verified';
      const ref =
        parsed.documents.length > 1
          ? `${doc.url || safeName}#${i + 1}`
          : doc.url || safeName;

      try {
        const entry = await this.vault.create({
          title: doc.title,
          content: doc.content,
          type: options?.type ?? inferredType,
          scope: options?.scope?.trim() || doc.scope || defaultScope,
          tags: Array.from(new Set([...baseTags, ...(doc.tags ?? [])])),
          status: targetStatus,
          trustLevel: options?.trustLevel ?? inferredTrust,
          validFrom: doc.createdAt,
          source: {
            connector: 'local-files',
            ref,
            title: doc.title,
            ingestedAt: nowIso,
          },
        });
        await this.index.upsertMemory(entry);
        memories.push(entry);
      } catch (err: unknown) {
        errors.push({
          ref,
          message: err instanceof Error ? err.message : String(err),
        });
      }
    }

    if (memories.length > 0) {
      await this.recordMemoryChangeSafe(memories.length);
    }

    return {
      created: memories.length,
      memories,
      errors,
      redactedCount,
    };
  }

  /** Record completed session(s) toward the AutoDream threshold gate. */
  async recordDreamSession(delta = 1): Promise<DreamState> {
    await this.ensureOpen();
    return this.dreamEngine.recordSession(delta);
  }

  /** Run incremental offline Dream consolidation with two-stage funnel, dual-threshold gating, batch cap, validation & rollback guardrails. */
  async dream(options?: DreamOptions): Promise<DreamReport> {
    await this.ensureOpen();
    await this.refreshConfigIfChanged();
    const autoDream = this.getAutoDreamConfig();
    const zeroToken = isZeroTokenModeEnabled();
    const ruleCfg = autoDream.rule ?? createDefaultRuleDreamConfig();
    const agentCfg = autoDream.agent ?? createDefaultAgentDreamConfig();
    const effectiveStage =
      options?.ruleOnly === true
        ? 'rule'
        : options?.stage ?? (options?.useLlm === false ? 'rule' : undefined);

    const callerUsedLegacyOnly =
      options !== undefined &&
      options.stage === undefined &&
      options.ruleOnly !== true &&
      options.minDaysSinceLast === undefined &&
      options.minInboxOrDirtyItems === undefined &&
      (options.minHoursSinceLast !== undefined ||
        options.minMemoryChanges !== undefined ||
        options.minQuestionsSinceLast !== undefined ||
        options.minSessionsSinceLast !== undefined);

    const stageDefaults: Partial<DreamOptions> =
      effectiveStage === 'agent'
        ? {
            minCooldownHours: agentCfg.minCooldownHours,
            minDaysSinceLast: agentCfg.minDaysSinceLast,
            minSemanticItems: agentCfg.minSemanticItems,
            maxBatchSize: agentCfg.maxItemsPerRun,
            maxRunsPerWeek: agentCfg.maxRunsPerWeek,
            maxConsecutiveFailures: agentCfg.maxConsecutiveFailures,
          }
        : effectiveStage === 'rule'
          ? {
              minCooldownHours: ruleCfg.minCooldownHours,
              minDaysSinceLast: ruleCfg.minDaysSinceLast,
              minInboxOrDirtyItems: ruleCfg.minNewOrDirtyItems,
              maxBatchSize: ruleCfg.maxBatchSize,
            }
          : {
              minDaysSinceLast: autoDream.minDaysSinceLast,
              minInboxOrDirtyItems: autoDream.minInboxOrDirtyItems,
              maxBatchSize: autoDream.maxBatchSize,
            };

    let effectiveOptions: DreamOptions = {
      ...(callerUsedLegacyOnly
        ? {
            minHoursSinceLast: autoDream.minHoursSinceLast,
            minMemoryChanges: autoDream.minMemoryChanges,
            minQuestionsSinceLast: autoDream.minQuestionsSinceLast,
            maxBatchSize: autoDream.maxBatchSize,
          }
        : stageDefaults),
      inboxMaxAgeDays: autoDream.inboxMaxAgeDays,
      maxIndexLines: autoDream.maxIndexLines,
      maxIndexBytes: autoDream.maxIndexBytes,
      enableGitCommit: autoDream.enableGitCommit,
      rollbackOnValidationError: autoDream.rollbackOnValidationError,
      ...(options ?? {}),
      ...(zeroToken || options?.ruleOnly === true || effectiveStage === 'rule'
        ? { useLlm: false }
        : {}),
    };

    if (
      !zeroToken &&
      effectiveOptions.useLlm !== false &&
      effectiveOptions.ruleOnly !== true &&
      effectiveStage !== 'rule' &&
      !effectiveOptions.llmConfig
    ) {
      const triageLlm = this.getTriageLlmConfig();
      if (triageLlm.provider !== 'none') {
        const llmConfig = await resolveDreamLlmConfig(triageLlm);
        if (llmConfig) {
          effectiveOptions = {
            ...effectiveOptions,
            llmConfig,
          };
        }
      }
    }
    const report = await this.dreamEngine.run(effectiveOptions);
    if (!report.dryRun && !report.skipped) {
      await this.syncIndex(report.rolledBack ? { forceFull: true } : undefined);
      try {
        const postDreamScoreboard = await this.getScoreboard();
        await appendScoreboardSnapshot(this.vaultPath, {
          ranAt: report.ranAt ?? (this.nowProvider ? this.nowProvider() : new Date()).toISOString(),
          score: postDreamScoreboard.totalScore,
        });
      } catch {
        // Scoreboard snapshot persistence must never fail Dream.
      }
    }
    return report;
  }

  /** Inspect Stage 2 Agent Dream circuit breaker, backoff, and rolling 7-day weekly cap status. */
  async getDreamCircuitStatus(): Promise<DreamCircuitStatus> {
    await this.ensureOpen();
    const autoDream = this.getAutoDreamConfig();
    return loadDreamCircuitStatus(
      this.vaultPath,
      autoDream.agent,
      this.nowProvider ? this.nowProvider() : undefined
    );
  }

  /** Manually reset a tripped Stage 2 Agent Dream circuit breaker & backoff timer. */
  async resetDreamCircuit(): Promise<{
    state: DreamState;
    circuit: DreamCircuitStatus;
  }> {
    await this.ensureOpen();
    const state = await resetDreamCircuitState(this.vaultPath);
    const circuit = await this.getDreamCircuitStatus();
    return { state, circuit };
  }

  /** Load recent Dream consolidation history records (newest-first). */
  async getDreamHistory(limit = 30): Promise<DreamRunRecord[]> {
    await this.ensureOpen();
    return loadDreamHistory(this.vaultPath, limit);
  }

  /** Capture a point-in-time vault snapshot for Dream/Triage audit records. */
  async captureDreamAuditSnapshot(): Promise<DreamAuditSnapshot> {
    await this.ensureOpen();
    return captureDreamAuditSnapshot(this.vault);
  }

  /**
   * Load full structured audit detail for a Dream or triage run.
   * Strictly validates `runId` against path traversal and synthesizes a
   * `fallback: true` detail from `dream-history.json` for legacy records.
   */
  async getDreamRunDetail(
    runId: string
  ): Promise<{ detail: DreamAuditRunDetail; fallback?: boolean } | null> {
    await this.ensureOpen();
    return getDreamAuditRunDetail(this.vaultPath, runId);
  }

  /**
   * Persist a lightweight `mode: 'triage'` audit entry into `dream-history.json`
   * and `dream-runs/<runId>.json` WITHOUT resetting `dream-state.json` AutoDream
   * timers or counters.
   */
  async recordTriageAudit(input: {
    action: 'approve' | 'reject' | 'archive';
    before: DreamAuditSnapshot;
    changes: Array<Omit<DreamAuditChange, 'id'>>;
    durationMs?: number;
  }): Promise<{
    runId: string;
    detail: DreamAuditRunDetail;
    record: DreamRunRecord;
  }> {
    await this.ensureOpen();
    const now = this.nowProvider ? this.nowProvider() : new Date();
    const ranAt = now.toISOString();
    const runId = `triage-${ranAt.replace(/[:.]/g, '-')}-${crypto.randomBytes(3).toString('hex')}`;
    const after = await captureDreamAuditSnapshot(this.vault);

    const changes: DreamAuditChange[] = input.changes.map((item, idx) => ({
      id: `chg-${idx + 1}`,
      ...item,
    }));

    const addedCount = changes.filter((c) => c.kind === 'added').length;
    const archivedCount = changes.filter((c) => c.kind === 'archived').length;
    const durationMs =
      input.durationMs !== undefined && Number.isFinite(input.durationMs)
        ? Math.max(0, Math.floor(input.durationMs))
        : 0;

    const summary =
      input.action === 'approve'
        ? `Inbox triage: approved ${addedCount} item(s) into active memory`
        : input.action === 'archive'
          ? `Inbox triage: archived ${archivedCount} item(s)`
          : `Inbox triage: rejected ${archivedCount} item(s)`;

    const detail: DreamAuditRunDetail = {
      runId,
      ranAt,
      mode: 'triage',
      model: 'manual-triage',
      trigger: 'manual',
      summary,
      durationMs,
      estimatedInputTokens: 0,
      estimatedOutputTokens: 0,
      estimatedTotalTokens: 0,
      toolCalls: 0,
      before: input.before,
      after,
      counts: {
        added: addedCount,
        merged: 0,
        superseded: 0,
        archived: archivedCount,
        cleaned: 0,
        wiki: 0,
      },
      changes,
    };

    const record: DreamRunRecord = {
      id: runId,
      ranAt,
      mode: 'triage',
      model: 'manual-triage',
      trigger: 'manual',
      scannedMemories: input.before.inbox,
      addedCount,
      mergedCount: 0,
      supersededCount: 0,
      archivedCount,
      titlesCleanedCount: 0,
      memoryMdLines: after.memoryMdLines,
      memoryMdBytes: after.memoryMdBytes,
      wikiPagesCount: after.wikiPages,
      estimatedInputTokens: 0,
      estimatedOutputTokens: 0,
      estimatedTotalTokens: 0,
      toolCalls: 0,
      summary,
      beforeActive: input.before.active,
      afterActive: after.active,
      durationMs,
      hasAuditDetail: true,
    };

    const savedDetail = await saveDreamAuditRun(this.vaultPath, detail);
    await appendDreamHistory(this.vaultPath, record);
    return { runId, detail: savedDetail, record };
  }

  /**
   * Undo (or reapply) a specific reversible audit change (`archived` or `cleaned`),
   * syncing the Markdown vault, SQLite index, and persisted `dream-runs/<runId>.json`.
   */
  async undoDreamChange(input: {
    runId: string;
    changeId: string;
    action?: 'restore' | 'reapply';
  }): Promise<{
    ok: true;
    restored: boolean;
    detail: DreamAuditRunDetail;
    stats: EngineStats;
  }> {
    await this.ensureOpen();
    const safeRunId = assertValidDreamRunId(input.runId);
    const changeId = typeof input.changeId === 'string' ? input.changeId.trim() : '';
    if (!changeId) {
      throw new Error('changeId is required.');
    }

    const existingDetail = await loadDreamAuditRun(this.vaultPath, safeRunId);
    if (!existingDetail) {
      throw new Error(`Dream audit detail not found for run: ${safeRunId}`);
    }

    const change = existingDetail.changes.find((c) => c.id === changeId);
    if (!change) {
      throw new Error(`Audit change not found: ${changeId}`);
    }

    const targetRestored =
      input.action === 'restore'
        ? true
        : input.action === 'reapply'
          ? false
          : !Boolean(change.restored);

    let capturedAfterTitle: string | undefined;
    let capturedAfterSummary: string | undefined;

    if (change.kind === 'archived') {
      if (!change.targetId) {
        throw new Error(`Archived change "${changeId}" has no targetId to restore.`);
      }
      const mem = await this.vault.get(change.targetId);
      if (!mem) {
        throw new Error(`Memory not found: ${change.targetId}`);
      }
      const nextStatus: MemoryStatus = targetRestored ? 'active' : 'archived';
      const nowMs = (this.nowProvider ? this.nowProvider() : new Date()).getTime();
      const hasPastExpiry =
        typeof mem.expiresAt === 'string' &&
        Number.isFinite(Date.parse(mem.expiresAt)) &&
        Date.parse(mem.expiresAt) <= nowMs;
      const updated = await this.vault.update(change.targetId, {
        status: nextStatus,
        ...(targetRestored && mem.validTo ? { validTo: '' } : {}),
        ...(targetRestored && hasPastExpiry ? { expiresAt: null } : {}),
      });
      await this.index.upsertMemory(updated);
    } else if (change.kind === 'cleaned') {
      if (!change.targetId || !change.beforeTitle) {
        throw new Error(
          `Cleaned change "${changeId}" requires targetId and beforeTitle to roll back.`
        );
      }
      const mem = await this.vault.get(change.targetId);
      if (!mem) {
        throw new Error(`Memory not found: ${change.targetId}`);
      }
      if (targetRestored) {
        if (!change.afterTitle) {
          capturedAfterTitle = mem.title;
        }
        if (change.afterSummary === undefined && mem.summary !== undefined) {
          capturedAfterSummary = mem.summary;
        }
        const updated = await this.vault.update(change.targetId, {
          title: redactSecrets(change.beforeTitle),
          ...(change.beforeSummary !== undefined
            ? { summary: redactSecrets(change.beforeSummary) }
            : {}),
        });
        await this.index.upsertMemory(updated);
      } else {
        if (!change.afterTitle) {
          throw new Error(
            `Cleaned change "${changeId}" has no afterTitle to reapply.`
          );
        }
        const updated = await this.vault.update(change.targetId, {
          title: redactSecrets(change.afterTitle),
          ...(change.afterSummary !== undefined
            ? { summary: redactSecrets(change.afterSummary) }
            : {}),
        });
        await this.index.upsertMemory(updated);
      }
    } else {
      throw new Error(
        `Undo is only supported for "archived" and "cleaned" changes (got "${change.kind}").`
      );
    }

    const nowIso = (
      this.nowProvider ? this.nowProvider() : new Date()
    ).toISOString();
    const updatedDetail = await updateDreamAuditChange(
      this.vaultPath,
      safeRunId,
      changeId,
      {
        restored: targetRestored,
        restoredAt: nowIso,
        ...(capturedAfterTitle !== undefined
          ? { afterTitle: capturedAfterTitle }
          : {}),
        ...(capturedAfterSummary !== undefined
          ? { afterSummary: capturedAfterSummary }
          : {}),
      }
    );
    if (!updatedDetail) {
      throw new Error(
        `Failed to persist undo state for change "${changeId}" in run "${safeRunId}".`
      );
    }

    const stats = await this.stats();
    return {
      ok: true,
      restored: targetRestored,
      detail: updatedDetail,
      stats,
    };
  }

  /** Inspect the active cross-process Dream lock lease, if any. */
  async getDreamLock(): Promise<DreamLockInfo | null> {
    await this.ensureOpen();
    return getActiveDreamLock(this.vaultPath);
  }

  /** Atomically acquire `<vault>/.memloom/dream.lock` for cross-process Dream coordination. */
  async acquireDreamLock(
    options: AcquireDreamLockOptions
  ): Promise<DreamLockAcquireResult> {
    await this.ensureOpen();
    return acquireDreamLock(this.vaultPath, options);
  }

  /** Extend the heartbeat/expiration of an active Dream lock lease. */
  async renewDreamLock(
    options?: RenewDreamLockOptions
  ): Promise<DreamLockInfo | null> {
    await this.ensureOpen();
    return renewDreamLock(this.vaultPath, options);
  }

  /** Release `<vault>/.memloom/dream.lock` (optionally forced). */
  async releaseDreamLock(
    options?: ReleaseDreamLockOptions
  ): Promise<DreamLockReleaseResult> {
    await this.ensureOpen();
    return releaseDreamLock(this.vaultPath, options);
  }

  private async heartbeatHeliumLockSafe(): Promise<void> {
    try {
      await renewDreamLock(this.vaultPath, { mode: 'helium' });
    } catch {
      // Best-effort heartbeat: never fail a memory mutation on lock touch
    }
  }

  /** Enumerate curated active verified `postmortem`/`rule` entries (capped <= 200). */
  async listCuratedOpsMemories(limit = 200): Promise<MemoryEntry[]> {
    await this.ensureOpen();
    const cap = Math.min(200, Math.max(1, Math.floor(limit)));
    const allOps = await this.vault.list({
      status: 'active',
      type: ['postmortem', 'rule'],
      sortBy: 'updatedAt',
      sortOrder: 'desc',
    });
    return allOps
      .filter((entry) => (entry.trustLevel ?? 'verified') === 'verified')
      .slice(0, cap);
  }

  /**
   * Read `<vault>/wiki/ops-index.md` (`<= 40 KB` UTF-8) if compiled by `wiki-compiler.ts`,
   * falling back to dynamically building a dense pipe table of active verified
   * `postmortem` and `rule` entries if the file does not exist yet.
   */
  async getOpsIndexMarkdown(options?: { maxBytes?: number }): Promise<string> {
    await this.ensureOpen();
    const maxBytes = Math.max(
      1024,
      Math.floor(options?.maxBytes ?? OPS_INDEX_MAX_BYTES)
    );
    const opsIndexPath = path.join(this.vault.paths.wikiDir, 'ops-index.md');
    try {
      const compiled = await fs.readFile(opsIndexPath, 'utf8');
      if (compiled.trim().length > 0) {
        return trimMarkdownToMaxBytes(compiled, maxBytes);
      }
    } catch {
      // Fall back to dynamic table generation when wiki/ops-index.md is not yet compiled
    }

    const entries = await this.listCuratedOpsMemories(200);
    return compileOpsIndex(entries, { maxBytes }).content;
  }

  /** Read `<vault>/MEMORY.md` if generated. */
  async readMemoryMd(): Promise<MemoryMdDocument> {
    await this.ensureOpen();
    const content = await this.dreamEngine.readMemoryMd();
    const memPath = this.vault.paths.memoryMdFile;
    if (content === null) {
      return { exists: false, path: memPath, lines: 0, content: '' };
    }
    const trimmed = content.replace(/\r?\n$/, '');
    const lines = trimmed ? trimmed.split(/\r?\n/).length : 0;
    return { exists: true, path: memPath, lines, content };
  }

  /** Atomically save direct edits to `<vault>/MEMORY.md` with secret redaction & vault path/symlink confinement. */
  async saveMemoryMd(content: string): Promise<MemoryMdDocument> {
    if (typeof content !== 'string') {
      throw new Error('Invalid MEMORY.md content: expected a string.');
    }
    await this.ensureOpen();
    const safeContent = redactSecrets(content);
    const safePath = await assertSafeVaultTarget(this.vault.paths.root, 'MEMORY.md');
    await atomicWriteFile(safePath, safeContent);
    const trimmed = safeContent.replace(/\r?\n$/, '');
    const lines = trimmed ? trimmed.split(/\r?\n/).length : 0;
    return {
      exists: true,
      path: safePath,
      lines,
      content: safeContent,
    };
  }

  /** List compiled topic/scope Wiki pages under `<vault>/wiki/`. */
  async listWikiPages(): Promise<WikiPageEntry[]> {
    await this.ensureOpen();
    const pages = await this.dreamEngine.listWikiPages();
    return pages.map((p) => ({
      ...p,
      fileName: path.basename(p.filePath),
    }));
  }

  /**
   * Atomically save direct edits to `<vault>/wiki/<slug>.md` with secret redaction,
   * strict slug validation, and `assertSafeVaultTarget` symlink confinement.
   */
  async saveWikiPage(
    slug: string,
    content: string
  ): Promise<{ slug: string; fileName: string; filePath: string; content: string }> {
    if (typeof content !== 'string') {
      throw new Error('Invalid wiki page content: expected a string.');
    }
    const rawSlug = typeof slug === 'string' ? slug.trim() : '';
    if (
      !rawSlug ||
      rawSlug.includes('..') ||
      rawSlug.includes('/') ||
      rawSlug.includes('\\') ||
      !WIKI_SLUG_RE.test(rawSlug)
    ) {
      throw new Error(
        `Invalid wiki slug "${rawSlug}". Slug must match ^[a-z0-9][a-z0-9._-]{0,127}$ and cannot contain "..", "/", or "\\".`
      );
    }
    await this.ensureOpen();
    const safeContent = redactSecrets(content);
    await assertSafeVaultTarget(this.vault.paths.root, 'wiki');
    await fs.mkdir(this.vault.paths.wikiDir, { recursive: true });
    const fileName = `${rawSlug}.md`;
    const safePath = await assertSafeVaultTarget(
      this.vault.paths.root,
      path.posix.join('wiki', fileName)
    );
    await atomicWriteFile(safePath, safeContent);
    return {
      slug: rawSlug,
      fileName,
      filePath: safePath,
      content: safeContent,
    };
  }

  /** Create an ObservationalMemory instance bound to this vault's observations directory. */
  createObservationalMemory(
    sessionId: string,
    config?: ObservationalConfig
  ): ObservationalMemory {
    return new ObservationalMemory(sessionId, {
      ...config,
      vaultPath: this.vaultPath,
      now: this.nowProvider,
    });
  }

  /** Load an existing ObservationalMemory session from disk if present, or initialize a new one. */
  async loadObservationalMemory(
    sessionId: string,
    config?: ObservationalConfig
  ): Promise<ObservationalMemory> {
    const om = this.createObservationalMemory(sessionId, config);
    await om.load(this.vaultPath);
    return om;
  }

  /** Find similar or potentially conflicting memories for a draft input. */
  async findSimilar(
    input: {
      title: string;
      content: string;
      type?: MemoryType;
      scope?: string;
    },
    limit?: number
  ): Promise<SimilarMemoryMatch[]> {
    await this.ensureOpen();
    return this.index.findSimilarMemories(input, limit);
  }

  /** Find related memories for an existing memory ID (excluding itself). */
  async getRelated(id: string, limit = 5): Promise<SimilarMemoryMatch[]> {
    await this.ensureOpen();
    const entry = await this.vault.get(id);
    if (!entry) {
      throw new Error(`Memory not found: ${id}`);
    }
    const matches = await this.index.findSimilarMemories(
      {
        title: entry.title,
        content: entry.content,
        type: entry.type,
        scope: entry.scope,
      },
      limit + 2
    );
    return matches.filter((m) => m.entry.id !== id).slice(0, limit);
  }

  /** Walk bidirectional supersedes/supersededBy links to build an ordered history timeline (oldest -> newest). */
  async getLineage(id: string): Promise<MemoryEntry[]> {
    await this.ensureOpen();
    const current = await this.vault.get(id);
    if (!current) {
      throw new Error(`Memory not found: ${id}`);
    }

    const visited = new Set<string>([current.id]);
    const ancestors: MemoryEntry[] = [];
    let cursor: MemoryEntry | null = current;
    while (cursor?.supersedes && !visited.has(cursor.supersedes)) {
      visited.add(cursor.supersedes);
      const prev = await this.vault.get(cursor.supersedes);
      if (!prev) break;
      ancestors.unshift(prev);
      cursor = prev;
    }

    const descendants: MemoryEntry[] = [];
    cursor = current;
    while (cursor?.supersededBy && !visited.has(cursor.supersededBy)) {
      visited.add(cursor.supersededBy);
      const next = await this.vault.get(cursor.supersededBy);
      if (!next) break;
      descendants.push(next);
      cursor = next;
    }

    return [...ancestors, current, ...descendants];
  }

  /** Import pasted Markdown/notes, uploaded `.md`/`.pdf`/`.json` files, or JSON bookmarks directly into the vault. */
  async importContent(input: ImportContentInput): Promise<ImportContentResult> {
    await this.ensureOpen();
    const memories: MemoryEntry[] = [];
    const errors: Array<{ ref: string; message: string }> = [];
    const defaultScope = input.scope?.trim() || this.config.defaultScope || 'global';
    const baseTags = (input.tags ?? []).map((t) => t.trim()).filter(Boolean);
    const targetStatus = input.status ?? 'active';
    const nowIso = (this.nowProvider ? this.nowProvider() : new Date()).toISOString();

    const saveOne = async (
      ref: string,
      payload: CreateMemoryInput
    ): Promise<void> => {
      try {
        const entry = await this.vault.create(payload);
        await this.index.upsertMemory(entry);
        memories.push(entry);
        await this.recordMemoryChangeSafe(1);
      } catch (err: unknown) {
        errors.push({
          ref,
          message: err instanceof Error ? err.message : String(err),
        });
      }
    };

    const importBookmarksJson = async (
      ref: string,
      rawJson: string
    ): Promise<void> => {
      const parsed = JSON.parse(rawJson) as unknown;
      const list = Array.isArray(parsed)
        ? parsed
        : parsed &&
            typeof parsed === 'object' &&
            Array.isArray((parsed as Record<string, unknown>).bookmarks)
          ? ((parsed as Record<string, unknown>).bookmarks as unknown[])
          : null;
      if (!list) {
        throw new Error('Bookmarks JSON must be an array of bookmark objects');
      }
      for (let i = 0; i < list.length; i++) {
        const rawItem = list[i];
        if (!rawItem || typeof rawItem !== 'object') {
          errors.push({ ref: `${ref}[${i}]`, message: 'Bookmark item must be an object' });
          continue;
        }
        const obj = rawItem as Record<string, unknown>;
        const title =
          typeof obj.title === 'string' && obj.title.trim()
            ? redactSecrets(obj.title.trim())
            : `Imported Bookmark #${i + 1}`;
        const url = typeof obj.url === 'string' ? obj.url.trim() : '';
        const text =
          typeof obj.content === 'string'
            ? obj.content
            : typeof obj.notes === 'string'
              ? obj.notes
              : typeof obj.note === 'string'
                ? obj.note
                : '';
        const bodyParts = [
          url ? `Source URL: ${url}` : '',
          redactSecrets(text.trim()),
        ].filter(Boolean);
        const itemTags = Array.isArray(obj.tags)
          ? obj.tags.map((t) => String(t).trim()).filter(Boolean)
          : [];
        await saveOne(`${ref}[${i}]`, {
          title,
          content: bodyParts.join('\n\n') || title,
          type: input.type ?? 'source',
          scope: defaultScope,
          tags: Array.from(new Set([...baseTags, ...itemTags])),
          status: targetStatus,
          trustLevel: input.trustLevel ?? 'untrusted',
          source: {
            connector: 'quick-import',
            ref: url || `${ref}#${i}`,
            title,
            ingestedAt: nowIso,
          },
        });
      }
    };

    const files = Array.isArray(input.files) ? input.files : [];
    if (files.length > 0) {
      for (const f of files) {
        const fname = (f.filename || 'imported.md').trim();
        let buf: Buffer | null = null;
        if (typeof f.base64 === 'string' && f.base64.trim().length > 0) {
          buf = Buffer.from(f.base64.trim(), 'base64');
        } else if (typeof f.content === 'string' && f.content.trim().length > 0) {
          buf = Buffer.from(f.content, 'utf8');
        }
        if (!buf || buf.byteLength === 0) continue;

        const fileRes = await this.importFileBuffer(buf, fname, {
          scope: input.scope,
          tags: baseTags,
          type: input.type,
          status: targetStatus,
          trustLevel: input.trustLevel,
        });
        memories.push(...fileRes.memories);
        errors.push(...fileRes.errors);
      }
      return { created: memories.length, memories, errors };
    }

    const rawText = (input.content ?? '').trim();
    if (!rawText) {
      throw new Error('Provide "content" or non-empty "files" to import.');
    }

    const looksLikeJson =
      input.mode === 'bookmarks' ||
      (input.mode !== 'markdown' &&
        (rawText.startsWith('[') || rawText.startsWith('{')));

    if (looksLikeJson) {
      try {
        await importBookmarksJson('pasted-bookmarks.json', rawText);
        return { created: memories.length, memories, errors };
      } catch (err: unknown) {
        if (input.mode === 'bookmarks') {
          throw err;
        }
        // Fallback to Markdown import when mode is 'auto' and JSON parse fails
      }
    }

    const parsed = parseMarkdownImport(
      rawText,
      input.title?.trim() || 'Imported Note'
    );
    const safeTitle = redactSecrets(input.title?.trim() || parsed.title);
    const safeBody = redactSecrets(parsed.body);
    await saveOne('pasted-markdown', {
      title: safeTitle,
      content: safeBody,
      type: input.type ?? parsed.type ?? 'note',
      scope: parsed.scope ?? defaultScope,
      tags: Array.from(new Set([...baseTags, ...parsed.tags])),
      status: targetStatus,
      trustLevel: input.trustLevel ?? 'verified',
      source: {
        connector: 'quick-import',
        ref: 'quick-import:paste',
        title: safeTitle,
        ingestedAt: nowIso,
      },
    });

    return { created: memories.length, memories, errors };
  }

  /** Run connector ingestion & distillation; all written memories are indexed automatically. */
  async ingest(
    connectorOrName: string | Connector,
    options?: IngestRunOptions
  ): Promise<IngestResult> {
    await this.ensureOpen();
    const normalizedOptions: IngestRunOptions | undefined = options
      ? {
          ...options,
          paths: options.paths?.map(expandHomePath),
          options: options.options
            ? {
                ...options.options,
                ...(typeof options.options.path === 'string'
                  ? { path: expandHomePath(options.options.path) }
                  : {}),
                ...(typeof options.options.dir === 'string'
                  ? { dir: expandHomePath(options.options.dir) }
                  : {}),
              }
            : undefined,
        }
      : undefined;
    const result = await this.pipeline.ingest(connectorOrName, normalizedOptions);
    const connectorName =
      typeof connectorOrName === 'string'
        ? connectorOrName
        : connectorOrName.name;
    if (
      !options?.dryRun &&
      CONVERSATION_CONNECTORS.has(connectorName) &&
      (result.fetched > 0 || result.created > 0 || result.inboxCreated > 0)
    ) {
      await this.dreamEngine.recordSession(Math.max(1, result.fetched));
    }
    return result;
  }

  /** Completely rebuild `.memloom/index.sqlite` from Markdown files on disk. */
  async reindex(): Promise<ReindexResult> {
    await this.ensureOpen();
    const started = Date.now();
    const scan = await this.vault.scanAll();
    await this.index.reindexAll(scan.entries);
    this.refreshVaultDirSnapshot();
    return {
      indexed: scan.entries.length,
      errors: scan.errors,
      durationMs: Date.now() - started,
    };
  }

  /** Return the active UI language preference (defaults to `'zh'` when omitted). */
  getUiLanguage(): UiLanguage {
    this.refreshConfigIfChangedSync();
    const raw = this._config?.uiLanguage;
    return raw === 'en' || raw === 'zh' ? raw : 'zh';
  }

  /** Persist the UI language preference (`'zh'` or `'en'`) cleanly into `.memloom/config.json`. */
  async setUiLanguage(language: UiLanguage): Promise<UiLanguage> {
    if (typeof language !== 'string' || !VALID_UI_LANGUAGES.has(language)) {
      throw new Error(
        `Invalid UI language "${String(language)}". Supported: ${UI_LANGUAGES.join(', ')}`
      );
    }
    await this.ensureOpen();
    await this.refreshConfigIfChanged();
    const nextConfig: VaultConfig = {
      ...this.config,
      uiLanguage: language,
    };
    await this.vault.saveConfig(nextConfig);
    this._config = nextConfig;
    await this.recordConfigStat();
    return language;
  }

  /** Return lifecycle hook configuration (defaults to `{ sessionStartInject: false, turnPrefetch: true, autoCapture: false }`). */
  getHooksConfig(): HooksConfig {
    this.refreshConfigIfChangedSync();
    return {
      sessionStartInject: this._config?.hooks?.sessionStartInject === true,
      turnPrefetch: this._config?.hooks?.turnPrefetch !== false,
      autoCapture: this._config?.hooks?.autoCapture === true,
    };
  }

  /** Persist lifecycle hook toggles cleanly into `.memloom/config.json`. */
  async setHooksConfig(patch: Partial<HooksConfig>): Promise<HooksConfig> {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
      throw new Error('Invalid hooks config: expected an object.');
    }
    await this.ensureOpen();
    await this.refreshConfigIfChanged();
    const current = this.getHooksConfig();
    const normalized: HooksConfig = {
      sessionStartInject:
        typeof patch.sessionStartInject === 'boolean'
          ? patch.sessionStartInject
          : current.sessionStartInject,
      turnPrefetch:
        typeof patch.turnPrefetch === 'boolean'
          ? patch.turnPrefetch
          : current.turnPrefetch !== false,
      autoCapture:
        typeof patch.autoCapture === 'boolean'
          ? patch.autoCapture
          : current.autoCapture === true,
    };
    const nextConfig: VaultConfig = {
      ...this.config,
      hooks: normalized,
    };
    await this.vault.saveConfig(nextConfig);
    this._config = nextConfig;
    await this.recordConfigStat();
    await syncInstalledHooksJsonSafe(this.vaultPath, normalized);
    return normalized;
  }

  /** Return unified view of all feature switches plus `MEMLOOM_ZERO_TOKEN_MODE` kill-switch state. */
  getFeatureSwitches(): FeatureSwitchesStatus {
    const hooks = this.getHooksConfig();
    const autoDream = this.getAutoDreamConfig();
    const triageLlmCfg = this.getTriageLlmConfig();
    const zeroTokenMode = isZeroTokenModeEnabled();
    const ruleDream = autoDream.rule?.enabled !== false;
    const agentDream = autoDream.agent?.enabled === true;
    const triageLlm = triageLlmCfg.provider !== 'none';
    return {
      zeroTokenMode,
      sessionStartInject: hooks.sessionStartInject === true,
      turnPrefetch: hooks.turnPrefetch !== false,
      autoCapture: hooks.autoCapture === true,
      ruleDream,
      agentDream,
      effectiveAgentDream: !zeroTokenMode && agentDream,
      triageLlm,
      effectiveTriageLlm: !zeroTokenMode && triageLlm,
    };
  }

  /** Toggle an individual MemLoom feature switch cleanly in `.memloom/config.json`. */
  async setFeatureSwitch(
    feature: FeatureSwitchName,
    enabled: boolean
  ): Promise<FeatureSwitchesStatus> {
    if (typeof feature !== 'string' || !VALID_FEATURE_SWITCHES.has(feature)) {
      throw new Error(
        `Invalid feature switch "${String(feature)}". Supported: ${FEATURE_SWITCH_NAMES.join(', ')}`
      );
    }
    if (typeof enabled !== 'boolean') {
      throw new Error('Switch state "enabled" must be a boolean.');
    }
    await this.ensureOpen();
    await this.refreshConfigIfChanged();

    if (feature === 'sessionStartInject') {
      await this.setHooksConfig({ sessionStartInject: enabled });
    } else if (feature === 'turnPrefetch') {
      await this.setHooksConfig({ turnPrefetch: enabled });
    } else if (feature === 'autoCapture') {
      await this.setHooksConfig({ autoCapture: enabled });
    } else if (feature === 'ruleDream') {
      const current = this.getAutoDreamConfig();
      const baseRule = current.rule ?? createDefaultRuleDreamConfig();
      await this.setAutoDreamConfig({
        rule: { ...baseRule, enabled },
      });
    } else if (feature === 'agentDream') {
      const current = this.getAutoDreamConfig();
      const baseAgent = current.agent ?? createDefaultAgentDreamConfig();
      await this.setAutoDreamConfig({
        agent: { ...baseAgent, enabled },
      });
    } else if (feature === 'triageLlm') {
      await this.setTriageLlmConfig({
        provider: enabled ? 'auto' : 'none',
      });
    }

    return this.getFeatureSwitches();
  }

  /** Return AutoDream threshold and model configuration with defaults. */
  getAutoDreamConfig(): AutoDreamConfig {
    this.refreshConfigIfChangedSync();
    const raw = this._config?.autoDream;
    return {
      enabled: raw?.enabled ?? true,
      minHoursSinceLast:
        typeof raw?.minHoursSinceLast === 'number' &&
        Number.isFinite(raw.minHoursSinceLast) &&
        raw.minHoursSinceLast >= 0
          ? raw.minHoursSinceLast
          : 24,
      minMemoryChanges:
        typeof raw?.minMemoryChanges === 'number' &&
        Number.isFinite(raw.minMemoryChanges) &&
        raw.minMemoryChanges >= 1
          ? Math.floor(raw.minMemoryChanges)
          : 20,
      minQuestionsSinceLast:
        typeof raw?.minQuestionsSinceLast === 'number' &&
        Number.isFinite(raw.minQuestionsSinceLast) &&
        raw.minQuestionsSinceLast >= 1
          ? Math.floor(raw.minQuestionsSinceLast)
          : 100,
      model:
        typeof raw?.model === 'string' && raw.model.trim().length > 0
          ? raw.model.trim()
          : 'gemini-helium-medium',
      minDaysSinceLast:
        typeof raw?.minDaysSinceLast === 'number' &&
        Number.isFinite(raw.minDaysSinceLast) &&
        raw.minDaysSinceLast >= 0
          ? raw.minDaysSinceLast
          : DEFAULT_DREAM_MIN_DAYS,
      minInboxOrDirtyItems:
        typeof raw?.minInboxOrDirtyItems === 'number' &&
        Number.isFinite(raw.minInboxOrDirtyItems) &&
        raw.minInboxOrDirtyItems >= 1
          ? Math.floor(raw.minInboxOrDirtyItems)
          : DEFAULT_DREAM_MIN_INBOX_OR_DIRTY,
      maxBatchSize:
        typeof raw?.maxBatchSize === 'number' &&
        Number.isFinite(raw.maxBatchSize) &&
        raw.maxBatchSize >= 1
          ? Math.floor(raw.maxBatchSize)
          : DEFAULT_DREAM_MAX_BATCH_SIZE,
      inboxMaxAgeDays:
        typeof raw?.inboxMaxAgeDays === 'number' &&
        Number.isFinite(raw.inboxMaxAgeDays) &&
        raw.inboxMaxAgeDays >= 1
          ? Math.floor(raw.inboxMaxAgeDays)
          : DEFAULT_INBOX_TTL_DAYS,
      maxIndexLines:
        typeof raw?.maxIndexLines === 'number' &&
        Number.isFinite(raw.maxIndexLines) &&
        raw.maxIndexLines >= 20
          ? Math.floor(raw.maxIndexLines)
          : DEFAULT_DREAM_MAX_INDEX_LINES,
      maxIndexBytes:
        typeof raw?.maxIndexBytes === 'number' &&
        Number.isFinite(raw.maxIndexBytes) &&
        raw.maxIndexBytes >= 512
          ? Math.floor(raw.maxIndexBytes)
          : DEFAULT_DREAM_MAX_INDEX_BYTES,
      enableGitCommit: raw?.enableGitCommit ?? true,
      rollbackOnValidationError: raw?.rollbackOnValidationError ?? true,
      rule: {
        ...createDefaultRuleDreamConfig(),
        ...(raw?.rule ?? {}),
      },
      agent: {
        ...createDefaultAgentDreamConfig(),
        ...(raw?.agent ?? {}),
      },
    };
  }

  /** Return anti-bloat intake TTL and online prefetch governance defaults. */
  getGovernanceConfig(): GovernanceConfig {
    this.refreshConfigIfChangedSync();
    const raw = this._config?.governance;
    const cap =
      typeof raw?.prefetchMaxTokensCap === 'number' &&
      Number.isFinite(raw.prefetchMaxTokensCap) &&
      raw.prefetchMaxTokensCap >= 64
        ? Math.floor(raw.prefetchMaxTokensCap)
        : DEFAULT_PREFETCH_MAX_TOKENS_CAP;
    const defMax =
      typeof raw?.prefetchDefaultMaxTokens === 'number' &&
      Number.isFinite(raw.prefetchDefaultMaxTokens) &&
      raw.prefetchDefaultMaxTokens >= 64
        ? Math.floor(raw.prefetchDefaultMaxTokens)
        : DEFAULT_PREFETCH_DEFAULT_MAX_TOKENS;
    return {
      inboxTtlDays:
        typeof raw?.inboxTtlDays === 'number' &&
        Number.isFinite(raw.inboxTtlDays) &&
        raw.inboxTtlDays >= 1
          ? Math.floor(raw.inboxTtlDays)
          : DEFAULT_INBOX_TTL_DAYS,
      workingTtlDays:
        typeof raw?.workingTtlDays === 'number' &&
        Number.isFinite(raw.workingTtlDays) &&
        raw.workingTtlDays >= 1
          ? Math.floor(raw.workingTtlDays)
          : DEFAULT_WORKING_TTL_DAYS,
      prefetchMaxTokensCap: cap,
      prefetchDefaultMaxTokens: Math.min(defMax, cap),
      prefetchHardScopeIsolation: raw?.prefetchHardScopeIsolation ?? true,
    };
  }

  /** Persist AutoDream threshold & model settings cleanly into `.memloom/config.json`. */
  async setAutoDreamConfig(
    patch: Partial<AutoDreamConfig>
  ): Promise<AutoDreamConfig> {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
      throw new Error('Invalid autoDream config: expected an object.');
    }
    await this.ensureOpen();
    await this.refreshConfigIfChanged();
    const current = this.getAutoDreamConfig();
    const normalized: AutoDreamConfig = {
      enabled:
        typeof patch.enabled === 'boolean' ? patch.enabled : current.enabled,
      minHoursSinceLast:
        patch.minHoursSinceLast !== undefined
          ? Math.max(0, Number(patch.minHoursSinceLast))
          : current.minHoursSinceLast,
      minMemoryChanges:
        patch.minMemoryChanges !== undefined
          ? Math.max(1, Math.floor(Number(patch.minMemoryChanges)))
          : current.minMemoryChanges,
      minQuestionsSinceLast:
        patch.minQuestionsSinceLast !== undefined
          ? Math.max(1, Math.floor(Number(patch.minQuestionsSinceLast)))
          : current.minQuestionsSinceLast,
      model:
        patch.model !== undefined
          ? String(patch.model).trim() || current.model
          : current.model,
      minDaysSinceLast:
        patch.minDaysSinceLast !== undefined
          ? Math.max(0, Number(patch.minDaysSinceLast))
          : current.minDaysSinceLast,
      minInboxOrDirtyItems:
        patch.minInboxOrDirtyItems !== undefined
          ? Math.max(1, Math.floor(Number(patch.minInboxOrDirtyItems)))
          : current.minInboxOrDirtyItems,
      maxBatchSize:
        patch.maxBatchSize !== undefined
          ? Math.max(1, Math.floor(Number(patch.maxBatchSize)))
          : current.maxBatchSize,
      inboxMaxAgeDays:
        patch.inboxMaxAgeDays !== undefined
          ? Math.max(1, Math.floor(Number(patch.inboxMaxAgeDays)))
          : current.inboxMaxAgeDays,
      maxIndexLines:
        patch.maxIndexLines !== undefined
          ? Math.max(20, Math.floor(Number(patch.maxIndexLines)))
          : current.maxIndexLines,
      maxIndexBytes:
        patch.maxIndexBytes !== undefined
          ? Math.max(512, Math.floor(Number(patch.maxIndexBytes)))
          : current.maxIndexBytes,
      enableGitCommit:
        typeof patch.enableGitCommit === 'boolean'
          ? patch.enableGitCommit
          : current.enableGitCommit,
      rollbackOnValidationError:
        typeof patch.rollbackOnValidationError === 'boolean'
          ? patch.rollbackOnValidationError
          : current.rollbackOnValidationError,
      rule: patch.rule
        ? ({
            ...(current.rule ?? createDefaultRuleDreamConfig()),
            ...patch.rule,
          } as AutoDreamRuleConfig)
        : (current.rule ?? createDefaultRuleDreamConfig()),
      agent: patch.agent
        ? ({
            ...(current.agent ?? createDefaultAgentDreamConfig()),
            ...patch.agent,
          } as AutoDreamAgentConfig)
        : (current.agent ?? createDefaultAgentDreamConfig()),
    };
    if (
      !Number.isFinite(normalized.minHoursSinceLast) ||
      !Number.isFinite(normalized.minMemoryChanges) ||
      !Number.isFinite(normalized.minQuestionsSinceLast)
    ) {
      throw new Error('AutoDream thresholds must be finite numbers.');
    }
    const nextConfig: VaultConfig = {
      ...this.config,
      autoDream: normalized,
    };
    await this.vault.saveConfig(nextConfig);
    this._config = nextConfig;
    await this.recordConfigStat();
    return normalized;
  }

  /** Return the active Smart Inbox Triage LLM configuration (defaults to `{ provider: 'auto' }`). */
  getTriageLlmConfig(): TriageLlmConfig {
    this.refreshConfigIfChangedSync();
    const raw = this._config?.triageLlm;
    const provider =
      raw &&
      typeof raw.provider === 'string' &&
      VALID_TRIAGE_LLM_PROVIDERS.has(raw.provider)
        ? raw.provider
        : 'auto';
    return {
      provider,
      ...(raw?.endpoint?.trim() ? { endpoint: raw.endpoint.trim() } : {}),
      ...(raw?.model?.trim() ? { model: raw.model.trim() } : {}),
      ...(raw?.apiKeyEnv?.trim() ? { apiKeyEnv: raw.apiKeyEnv.trim() } : {}),
    };
  }

  /**
   * Persist Smart Inbox Triage LLM settings cleanly to `.memloom/config.json`.
   * Strictly rejects plaintext API keys — pass `apiKeyEnv` (e.g. `"OPENAI_API_KEY"`) instead.
   */
  async setTriageLlmConfig(
    input: Partial<TriageLlmConfig> & Record<string, unknown>
  ): Promise<TriageLlmConfig> {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw new Error('Invalid triageLlm config: expected an object.');
    }
    if (
      'apiKey' in input ||
      'api_key' in input ||
      'token' in input ||
      'secret' in input
    ) {
      throw new Error(
        'Plaintext API keys are forbidden. Set your key in your shell environment and pass "apiKeyEnv" (e.g. "OPENAI_API_KEY") instead.'
      );
    }
    if (
      input.provider !== undefined &&
      (typeof input.provider !== 'string' ||
        !VALID_TRIAGE_LLM_PROVIDERS.has(input.provider))
    ) {
      throw new Error(
        `Invalid triageLlm provider "${String(input.provider)}". Supported: auto, ollama, gemini, openai-compatible, none`
      );
    }

    await this.ensureOpen();
    const current = this.getTriageLlmConfig();
    const nextProvider = (input.provider ??
      current.provider) as TriageLlmConfig['provider'];
    const nextEndpoint =
      input.endpoint !== undefined
        ? String(input.endpoint).trim() || undefined
        : current.endpoint;
    const nextModel =
      input.model !== undefined
        ? String(input.model).trim() || undefined
        : current.model;
    const nextApiKeyEnv =
      input.apiKeyEnv !== undefined
        ? String(input.apiKeyEnv).trim() || undefined
        : current.apiKeyEnv;

    const normalized: TriageLlmConfig = {
      provider: nextProvider,
      ...(nextEndpoint ? { endpoint: nextEndpoint } : {}),
      ...(nextModel ? { model: nextModel } : {}),
      ...(nextApiKeyEnv ? { apiKeyEnv: nextApiKeyEnv } : {}),
    };

    const nextConfig: VaultConfig = {
      ...this.config,
      triageLlm: normalized,
    };
    await this.vault.saveConfig(nextConfig);
    this._config = nextConfig;
    await this.recordConfigStat();
    return normalized;
  }

  /**
   * Evaluate all inbox entries with mutually exclusive `keep` vs `discard` recommendations,
   * 0–100 confidence scores, reason tags, and optional local Ollama / OpenAI-compatible LLM scoring.
   * Items are returned sorted descending by `triage.score`.
   */
  async evaluateInbox(
    options?: EvaluateInboxOptions
  ): Promise<EvaluateInboxResult> {
    await this.ensureOpen();
    const rawItems = await this.listInbox(options?.limit);
    const enrichedPairs = await Promise.all(
      rawItems.map(async (item) => {
        const matches = await this.index.findSimilarMemories(
          {
            title: item.title,
            content: item.content,
            type: item.type,
            scope: item.scope,
          },
          3
        );
        const activeMatch =
          matches.find(
            (m) => m.entry.id !== item.id && m.entry.status === 'active'
          ) ?? null;

        const similar: EvaluatedInboxSimilar | null = activeMatch
          ? {
              id: activeMatch.entry.id,
              title: activeMatch.entry.title,
              scope: activeMatch.entry.scope,
              type: activeMatch.entry.type,
              similarity: Number(activeMatch.similarity.toFixed(4)),
              reason: activeMatch.reason,
            }
          : null;

        return { item, similar };
      })
    );

    const evaluator = new InboxTriageEvaluator({
      vaultPath: this.vaultPath,
      triageLlm: normalizeTriageLlmForEvaluator(this.getTriageLlmConfig()),
      fetchImpl: options?.fetchImpl,
      now: this.nowProvider,
    });

    const batchRes = await evaluator.evaluateBatch(
      enrichedPairs.map(({ item, similar }) => ({
        item: {
          id: item.id,
          title: item.title,
          content: item.content,
          summary: item.summary,
          type: item.type,
          scope: item.scope,
          tags: item.tags,
          needsReview: item.needsReview,
          reviewKind: item.reviewKind,
          reviewReason: item.reviewReason,
          lintWarnings: item.lintWarnings,
          confidence: item.confidence,
          createdAt: item.createdAt,
          updatedAt: item.updatedAt,
          source: item.source,
        },
        similar: similar
          ? {
              id: similar.id,
              title: similar.title,
              similarity: similar.similarity,
              reason: similar.reason,
            }
          : null,
      })),
      {
        force: options?.force ?? false,
        useLlm: options?.useLlm ?? false,
      }
    );

    const inboxById = new Map(enrichedPairs.map((p) => [p.item.id, p.item]));
    const evaluated: EvaluatedInboxItem[] = enrichedPairs.map(
      ({ item, similar }) => {
        const batchSimilar = batchRes.effectiveSimilar?.get(item.id);
        let mergedSimilar: EvaluatedInboxSimilar | null = similar;
        if (batchSimilar && (!similar || batchSimilar.id !== similar.id)) {
          const refItem = inboxById.get(batchSimilar.id);
          mergedSimilar = {
            id: batchSimilar.id,
            title: batchSimilar.title,
            scope: refItem?.scope ?? item.scope,
            type: refItem?.type ?? item.type,
            similarity: batchSimilar.similarity,
            reason: batchSimilar.reason,
          };
        }
        return {
          ...item,
          similar: mergedSimilar,
          triage: batchRes.evaluations.get(item.id)!,
        };
      }
    );

    return {
      items: sortEvaluatedInbox(evaluated),
      summary: batchRes.summary,
    };
  }

  /** Return combined vault, SQLite index, semantic embedding, cold/hot health watermarks, feature switches, and Dream circuit status. */
  async stats(options?: { forceSync?: boolean }): Promise<EngineStats> {
    await this.ensureOpen();
    await this.refreshConfigIfChanged();
    await this.ensureIndexFresh(options);
    const [vaultStats, indexStats, embeddingStatus, dreamCircuit] =
      await Promise.all([
        this.vault.stats(),
        Promise.resolve(this.index.getStats()),
        this.getEmbeddingStatus({ probeOllama: false }),
        this.getDreamCircuitStatus(),
      ]);
    const health = this.index.getHealthStats(
      this.nowProvider ? this.nowProvider() : undefined
    );
    const switches = this.getFeatureSwitches();
    return {
      vaultDir: this.vaultPath,
      uiLanguage: this.getUiLanguage(),
      total: vaultStats.total,
      active: vaultStats.byStatus.active ?? 0,
      inbox: vaultStats.byStatus.inbox ?? 0,
      superseded: vaultStats.byStatus.superseded ?? 0,
      archived: vaultStats.byStatus.archived ?? 0,
      indexed: indexStats.totalIndexed,
      byStatus: vaultStats.byStatus,
      byType: vaultStats.byType,
      scopes: vaultStats.scopes,
      index: indexStats,
      embedding: embeddingStatus,
      health,
      zeroTokenMode: switches.zeroTokenMode,
      switches,
      dreamCircuit,
    };
  }

  /** List registered connectors along with their latest incremental sync cursor. */
  async listConnectors(): Promise<ConnectorStatusItem[]> {
    await this.ensureOpen();
    const cursors = await this.cursorStore.loadAll();
    return this.connectors.listSummaries().map((summary) => {
      const cursor = cursors[summary.name];
      return {
        ...summary,
        cursor,
        lastSyncedAt: cursor?.lastSyncedAt,
      };
    });
  }

  /** Run diagnostic health checks across vault, index sync, Node runtime, and embeddings. */
  async doctor(): Promise<DoctorReport> {
    const checks: DoctorCheck[] = [];
    let embeddingStatus: EmbeddingRuntimeStatus | undefined;

    const majorNode = Number.parseInt(process.versions.node.split('.')[0] ?? '0', 10);
    checks.push({
      name: 'node-runtime',
      ok: majorNode >= 20,
      detail: `Node.js v${process.versions.node} (requires >=20)`,
    });

    const initialized = await vaultExists(this.vaultPath);
    checks.push({
      name: 'vault-initialized',
      ok: initialized,
      detail: initialized
        ? `Vault found at ${this.vaultPath}`
        : `Vault not initialized at ${this.vaultPath} (run "memloom init")`,
    });

    if (initialized) {
      try {
        await this.open({ autoInit: false });
        const scan = await this.vault.scanAll();
        checks.push({
          name: 'vault-markdown',
          ok: scan.errors.length === 0,
          detail:
            scan.errors.length === 0
              ? `${scan.entries.length} Markdown files parsed cleanly`
              : `${scan.entries.length} parsed, ${scan.errors.length} malformed file(s)`,
        });

        const integrityOk = this.index.verifyIntegrity();
        if (!integrityOk) {
          await this.syncIndex({ forceFull: true });
        }
        const indexStats = this.index.getStats();
        const inSync = indexStats.totalIndexed === scan.entries.length;
        checks.push({
          name: 'sqlite-index-sync',
          ok: inSync && integrityOk,
          detail: inSync
            ? `SQLite (${this.index.driver}) FTS5 + vector index in sync (${indexStats.totalIndexed}/${scan.entries.length}) at ${indexStats.dbPath}`
            : `Index drift detected (${indexStats.totalIndexed} indexed vs ${scan.entries.length} vault files; run "memloom reindex")`,
        });

        embeddingStatus = await this.getEmbeddingStatus({ probeOllama: false });
        checks.push({
          name: 'embedding-provider',
          ok: !embeddingStatus.reindexRequired,
          detail: embeddingStatus.reindexRequired
            ? `${embeddingStatus.preset} (${embeddingStatus.model}, ${embeddingStatus.dimensions}d) — reindex required (indexed: ${embeddingStatus.indexModel ?? embeddingStatus.indexProvider ?? 'unknown'} ${embeddingStatus.indexDimensions ?? '?'}d; run "memloom reindex")`
            : `${embeddingStatus.preset} (${embeddingStatus.model}, ${embeddingStatus.dimensions}d${embeddingStatus.fallbackActive ? ', fallback active' : ''})`,
        });

        checks.push({
          name: 'distiller-provider',
          ok: true,
          detail: `Configured: ${this.config.distiller.provider}${this.config.distiller.model ? ` (${this.config.distiller.model})` : ''}`,
        });
      } catch (err: unknown) {
        checks.push({
          name: 'engine-open',
          ok: false,
          detail: err instanceof Error ? err.message : String(err),
        });
      }
    }

    return {
      ok: checks.every((c) => c.ok),
      vaultDir: this.vaultPath,
      nodeVersion: process.versions.node,
      checks,
      embeddingStatus,
    };
  }

  /**
   * Compute the live 4-dimension `VaultScoreboard` combining SQLite prefetch telemetry,
   * vault hygiene/keyword checks, Dream undo/circuit trust, and Golden Eval snapshot.
   */
  async getScoreboard(): Promise<VaultScoreboard> {
    await this.ensureOpen();
    await this.ensureIndexFresh();
    const now = this.nowProvider ? this.nowProvider() : new Date();
    const store = this.index.getStore();
    store.open();

    const prefetch = store.getPrefetchTelemetrySummary(30, now);
    const memories = store.getScoreboardMemoryMetrics();
    const activeEntries = await this.vault.list({ status: 'active' });
    const vaultEntriesById = new Map<string, MemoryEntry>();
    for (const entry of activeEntries) {
      vaultEntriesById.set(entry.id, entry);
    }

    const [dreamHistory, auditIds, circuit, history, goldenEval] = await Promise.all([
      loadDreamHistory(this.vaultPath, 30),
      listDreamAuditRunIds(this.vaultPath).catch(() => [] as string[]),
      this.getDreamCircuitStatus(),
      loadScoreboardHistory(this.vaultPath),
      loadLatestGoldenEval(this.vaultPath),
    ]);

    const dreamAuditRuns: DreamAuditRunDetail[] = [];
    for (const runId of auditIds.slice(0, 30)) {
      const detail = await loadDreamAuditRun(this.vaultPath, runId).catch(() => null);
      if (detail) {
        dreamAuditRuns.push(detail);
      }
    }

    let memoryMdLines = 0;
    let memoryMdBytes = 0;
    try {
      const content = await fs.readFile(this.vault.paths.memoryMdFile, 'utf8');
      memoryMdBytes = Buffer.byteLength(content, 'utf8');
      const stripped = content.replace(/\r?\n$/, '');
      memoryMdLines = stripped.length === 0 ? 0 : stripped.split(/\r?\n/).length;
    } catch {
      memoryMdLines = 0;
      memoryMdBytes = 0;
    }

    const autoDream = this.getAutoDreamConfig();
    const maxIndexLines = autoDream.maxIndexLines ?? DEFAULT_DREAM_MAX_INDEX_LINES;
    const maxIndexBytes = autoDream.maxIndexBytes ?? DEFAULT_DREAM_MAX_INDEX_BYTES;
    const maxEstimatedTokensPerRun =
      autoDream.agent?.maxEstimatedTokensPerRun ?? 30_000;

    return computeVaultScoreboard({
      memories,
      vaultEntriesById,
      prefetch,
      dreamHistory,
      dreamAuditRuns,
      circuit,
      memoryMdLines,
      memoryMdBytes,
      maxIndexLines,
      maxIndexBytes,
      maxEstimatedTokensPerRun,
      history,
      goldenEval,
      now,
    });
  }

  /**
   * Run the deterministic Golden Eval harness (`scripts/run-eval.mjs --json`) with a 45s timeout,
   * parse its structured metrics, persist `.memloom/eval-latest.json`, and return the summary.
   */
  async runGoldenEval(scriptPath?: string): Promise<ScoreboardGoldenEvalSummary> {
    await this.ensureOpen();
    const defaultScriptPath = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      '..',
      'scripts',
      'run-eval.mjs'
    );
    const resolvedScript = scriptPath ? path.resolve(scriptPath) : defaultScriptPath;

    try {
      await fs.access(resolvedScript);
    } catch {
      throw new Error(`Golden eval script not found: ${resolvedScript}`);
    }

    let stdout = '';
    try {
      const result = await execFileAsync(
        process.execPath,
        [resolvedScript, '--json'],
        {
          timeout: 45_000,
          maxBuffer: 10 * 1024 * 1024,
          cwd: path.resolve(path.dirname(resolvedScript), '..'),
        }
      );
      stdout = result.stdout;
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      throw new Error(`Golden eval execution failed: ${message}`);
    }

    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(stdout) as Record<string, unknown>;
    } catch {
      throw new Error('Golden eval script did not emit valid JSON output.');
    }

    const summaryObj = parsed.summary as Record<string, unknown> | undefined;
    const byDimensionObj = parsed.byDimension as Record<string, Record<string, unknown>> | undefined;
    const casesArr = Array.isArray(parsed.cases)
      ? (parsed.cases as Array<Record<string, unknown>>)
      : null;

    if (!summaryObj || typeof summaryObj !== 'object') {
      throw new Error('Golden eval JSON output is missing required "summary" object.');
    }

    const round1 = (v: number): number => Math.round(v * 10) / 10;
    const round3 = (v: number): number => Math.round(v * 1000) / 1000;

    // Compute exact Recall@3 from per-case top-5 rankings when available.
    let recallAt3: number | undefined;
    if (casesArr) {
      const retrievalCases = casesArr.filter(
        (c) => Array.isArray(c.expectedIds) && c.expectedIds.length > 0
      );
      if (retrievalCases.length > 0) {
        let sumFrac = 0;
        for (const c of retrievalCases) {
          const expected = (c.expectedIds as unknown[]).map(String);
          const top5 = Array.isArray(c.searchTop5Ids)
            ? (c.searchTop5Ids as unknown[]).map(String)
            : [];
          const top3 = top5.slice(0, 3);
          const found = expected.filter((id) => top3.includes(id)).length;
          sumFrac += found / expected.length;
        }
        recallAt3 = round1((sumFrac / retrievalCases.length) * 100);
      }
    } else if (typeof summaryObj.recallAt5 === 'number' && Number.isFinite(summaryObj.recallAt5)) {
      recallAt3 = round1(summaryObj.recallAt5 * 100);
    }

    const mrr =
      typeof summaryObj.mrr === 'number' && Number.isFinite(summaryObj.mrr)
        ? round3(summaryObj.mrr)
        : undefined;

    const anchorDim = byDimensionObj?.anchor_exact;
    let anchorHit: number | undefined;
    if (anchorDim) {
      const rawAnchor =
        typeof anchorDim.recallAt1 === 'number' && Number.isFinite(anchorDim.recallAt1)
          ? anchorDim.recallAt1
          : typeof anchorDim.recallAt5 === 'number' && Number.isFinite(anchorDim.recallAt5)
            ? anchorDim.recallAt5
            : typeof anchorDim.passRate === 'number' && Number.isFinite(anchorDim.passRate)
              ? anchorDim.passRate
              : undefined;
      if (rawAnchor !== undefined) {
        anchorHit = round1(rawAnchor * 100);
      }
    }

    let crossScopeZeroLeak: number | undefined;
    if (casesArr) {
      const scopeCases = casesArr.filter((c) => c.dimension === 'scope_trust_isolation');
      if (scopeCases.length > 0) {
        const cleanCount = scopeCases.filter((c) => c.hadForbiddenLeak !== true).length;
        crossScopeZeroLeak = round1((cleanCount / scopeCases.length) * 100);
      }
    }
    if (
      crossScopeZeroLeak === undefined &&
      typeof summaryObj.scopeTrustAccuracy === 'number' &&
      Number.isFinite(summaryObj.scopeTrustAccuracy)
    ) {
      crossScopeZeroLeak = round1(summaryObj.scopeTrustAccuracy * 100);
    }

    const totalCases =
      typeof summaryObj.totalCases === 'number' && Number.isFinite(summaryObj.totalCases)
        ? Math.max(0, Math.round(summaryObj.totalCases))
        : casesArr?.length;

    if (mrr === undefined && recallAt3 === undefined) {
      throw new Error('Golden eval JSON output is missing required MRR / recall metrics.');
    }

    const ranAt = (this.nowProvider ? this.nowProvider() : new Date()).toISOString();
    const evalSummary: ScoreboardGoldenEvalSummary = {
      available: true,
      ...(recallAt3 !== undefined ? { recallAt3 } : {}),
      ...(mrr !== undefined ? { mrr } : {}),
      ...(anchorHit !== undefined ? { anchorHit } : {}),
      ...(crossScopeZeroLeak !== undefined ? { crossScopeZeroLeak } : {}),
      ...(totalCases !== undefined ? { totalCases } : {}),
      ranAt,
    };

    await saveLatestGoldenEval(this.vaultPath, evalSummary);
    return evalSummary;
  }

  /**
   * Execute an explicit Scoreboard remediation action with strict target validation
   * so invalid IDs never mutate unrelated memories.
   */
  async applyScoreboardAction(input: {
    actionKind: ScoreboardActionKind | 'pin' | 'unpin' | 'archive' | 'bound_single';
    memoryId?: string;
    memoryIds?: string[];
  }): Promise<{ ok: boolean; message: string; scoreboard: VaultScoreboard }> {
    await this.ensureOpen();
    if (!input || !VALID_SCOREBOARD_ACTIONS.has(input.actionKind)) {
      throw new Error(
        `Invalid scoreboard action "${String(input?.actionKind ?? '')}".`
      );
    }

    const action = input.actionKind;
    const singleItemActions = new Set(['pin', 'unpin', 'archive', 'bound_single']);

    if (singleItemActions.has(action)) {
      const targetId = typeof input.memoryId === 'string' ? input.memoryId.trim() : '';
      if (!targetId) {
        throw new Error(`Action "${action}" requires a non-empty memoryId.`);
      }
      const existing = await this.vault.get(targetId);
      if (!existing) {
        throw new Error(`Memory not found: "${targetId}".`);
      }

      if (action === 'pin') {
        await this.update(targetId, { pinned: true });
        return {
          ok: true,
          message: `Pinned "${existing.title}" (${targetId}).`,
          scoreboard: await this.getScoreboard(),
        };
      }
      if (action === 'unpin') {
        await this.update(targetId, { pinned: false });
        return {
          ok: true,
          message: `Unpinned "${existing.title}" (${targetId}).`,
          scoreboard: await this.getScoreboard(),
        };
      }
      if (action === 'archive') {
        await this.update(targetId, { status: 'archived' });
        return {
          ok: true,
          message: `Archived "${existing.title}" (${targetId}).`,
          scoreboard: await this.getScoreboard(),
        };
      }
      // bound_single
      await this.update(targetId, {
        trustLevel: 'auto',
        needsReview: true,
        reviewKind: 'general',
        reviewReason: 'High-waste prefetch entry bounded via Scoreboard',
      });
      return {
        ok: true,
        message: `Bounded prefetch for "${existing.title}" (${targetId}).`,
        scoreboard: await this.getScoreboard(),
      };
    }

    if (action === 'reset_circuit') {
      await this.resetDreamCircuit();
      return {
        ok: true,
        message: 'Reset Stage 2 Agent Dream circuit breaker and backoff timer.',
        scoreboard: await this.getScoreboard(),
      };
    }

    if (action === 'compress_memory_md') {
      const report = await this.dream({ force: true, ruleOnly: true, dryRun: false });
      return {
        ok: true,
        message: `Rebuilt MEMORY.md via Stage 1 rule consolidation (${report.memoryMdLines} lines).`,
        scoreboard: await this.getScoreboard(),
      };
    }

    // Batch actions: validate explicit memoryIds first before mutating anything.
    const resolveTargetIds = async (fallbackIds: () => string[]): Promise<string[]> => {
      if (Array.isArray(input.memoryIds) && input.memoryIds.length > 0) {
        const cleaned = Array.from(
          new Set(input.memoryIds.map((id) => id.trim()).filter((id) => id.length > 0))
        );
        for (const id of cleaned) {
          const exists = await this.vault.get(id);
          if (!exists) {
            throw new Error(`Memory not found: "${id}".`);
          }
        }
        return cleaned;
      }
      return fallbackIds();
    };

    const store = this.index.getStore();
    store.open();
    const nowMs = (this.nowProvider ? this.nowProvider() : new Date()).getTime();
    const metricRows = store.getScoreboardMemoryMetrics();

    if (action === 'flag_stale_90d') {
      const targetIds = await resolveTargetIds(() =>
        metricRows.filter((r) => isMemoryStale90d(r, nowMs)).map((r) => r.id)
      );
      let count = 0;
      for (const id of targetIds) {
        await this.update(id, {
          needsReview: true,
          reviewKind: 'hygiene',
          reviewReason: 'Stale > 90 days with zero hits',
        });
        count += 1;
      }
      return {
        ok: true,
        message: `Flagged ${count} stale (90d zero-hit) memor${count === 1 ? 'y' : 'ies'} for review.`,
        scoreboard: await this.getScoreboard(),
      };
    }

    if (action === 'bound_waste') {
      const targetIds = await resolveTargetIds(() =>
        metricRows
          .filter((r) => r.status === 'active' && r.prefetchCount >= 5 && r.adoptedCount === 0)
          .map((r) => r.id)
      );
      let count = 0;
      for (const id of targetIds) {
        await this.update(id, {
          trustLevel: 'auto',
          needsReview: true,
          reviewKind: 'general',
          reviewReason: 'High-waste prefetch entry bounded via Scoreboard',
        });
        count += 1;
      }
      return {
        ok: true,
        message: `Bounded ${count} high-waste prefetch memor${count === 1 ? 'y' : 'ies'}.`,
        scoreboard: await this.getScoreboard(),
      };
    }

    if (action === 'enrich_keywords') {
      const targetIds = await resolveTargetIds(() =>
        metricRows
          .filter((r) => r.status === 'active' && r.keywords.length < 4)
          .map((r) => r.id)
      );
      let count = 0;
      for (const id of targetIds) {
        const entry = await this.vault.get(id);
        if (!entry) continue;
        const kwSet = new Set<string>(
          (entry.keywords ?? []).map((k) => k.trim()).filter((k) => k.length > 0)
        );
        const candidates = [
          ...entry.tags,
          ...(entry.anchors ?? []),
          ...entry.title
            .split(/[\s/_,.:;()[\]{}|]+/)
            .map((t) => t.trim())
            .filter((t) => t.length >= 2),
          entry.type,
        ];
        for (const tok of candidates) {
          if (kwSet.size >= 6) break;
          if (tok.length >= 2 && tok.length <= 40) {
            kwSet.add(tok.toLowerCase());
          }
        }
        const nextKeywords = Array.from(kwSet);
        if (nextKeywords.length > (entry.keywords?.length ?? 0)) {
          await this.update(id, { keywords: nextKeywords });
          count += 1;
        }
      }
      return {
        ok: true,
        message: `Enriched trigger keywords on ${count} active memor${count === 1 ? 'y' : 'ies'}.`,
        scoreboard: await this.getScoreboard(),
      };
    }

    // review_conflicts
    const targetIds = await resolveTargetIds(() =>
      metricRows
        .filter((r) => r.status === 'active' && r.reviewKind === 'conflict')
        .map((r) => r.id)
    );
    let count = 0;
    for (const id of targetIds) {
      const entry = await this.vault.get(id);
      if (!entry) continue;
      if (!entry.needsReview) {
        await this.update(id, {
          needsReview: true,
          reviewKind: entry.reviewKind ?? 'conflict',
          reviewReason: entry.reviewReason ?? 'Flagged via Scoreboard review queue',
        });
      }
      count += 1;
    }
    return {
      ok: true,
      message: `${count} conflict/review item(s) queued for inspection.`,
      scoreboard: await this.getScoreboard(),
    };
  }
}
