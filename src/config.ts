import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  AutoDreamAgentConfig,
  AutoDreamConfig,
  AutoDreamRuleConfig,
  GovernanceConfig,
  HooksConfig,
  TriageLlmConfig,
  UiLanguage,
  VaultConfig,
  VaultPaths,
} from './types.js';

export const DEFAULT_VAULT_CONFIG_VERSION = 1;
export const DEFAULT_INBOX_TTL_DAYS = 21;
export const DEFAULT_WORKING_TTL_DAYS = 14;
export const DEFAULT_PREFETCH_MAX_TOKENS_CAP = 1500;
export const DEFAULT_PREFETCH_DEFAULT_MAX_TOKENS = 800;
export const DEFAULT_DREAM_MIN_DAYS = 7;
export const DEFAULT_DREAM_MIN_INBOX_OR_DIRTY = 15;
export const DEFAULT_DREAM_MAX_BATCH_SIZE = 50;
export const DEFAULT_DREAM_MAX_INDEX_LINES = 200;
export const DEFAULT_DREAM_MAX_INDEX_BYTES = 4608;

export const DEFAULT_RULE_DREAM_COOLDOWN_HOURS = 12;
export const DEFAULT_RULE_DREAM_MIN_DAYS = 3;
export const DEFAULT_RULE_DREAM_MIN_NEW_OR_DIRTY = 10;
export const DEFAULT_RULE_DREAM_MAX_BATCH_SIZE = 50;

export const DEFAULT_AGENT_DREAM_COOLDOWN_HOURS = 168;
export const DEFAULT_AGENT_DREAM_MIN_DAYS = 7;
export const DEFAULT_AGENT_DREAM_MIN_SEMANTIC_ITEMS = 5;
export const DEFAULT_AGENT_DREAM_MAX_ITEMS_PER_RUN = 25;
export const DEFAULT_AGENT_DREAM_MAX_RUNS_PER_WEEK = 1;
export const DEFAULT_AGENT_DREAM_MAX_ESTIMATED_TOKENS = 30_000;
export const DEFAULT_AGENT_DREAM_MAX_CONSECUTIVE_FAILURES = 3;
export const DEFAULT_AGENT_DREAM_MODEL = 'gemini-helium-medium';
export const DEFAULT_OBSERVATIONAL_AUTO_GRADUATE_TO_INBOX = true;
export const DEFAULT_OBSERVATIONAL_FLUSH_DEBOUNCE_MS = 30_000;

export interface GraphDomainBucketConfig {
  id: string;
  label: string;
  keywords: string[];
}

export interface GraphVaultConfig {
  domainBuckets?: GraphDomainBucketConfig[];
}

export interface ObservationalVaultConfig {
  autoGraduateToInbox?: boolean;
  flushDebounceMs?: number;
}

export interface DistillerVaultConfig {
  provider: VaultConfig['distiller']['provider'];
  model?: string;
  apiKeyEnv?: string;
  baseUrl?: string;
  autoApproveConfidence?: number;
  customNoisePatterns?: string[];
}

/**
 * Backward-compatible VaultConfig extension carrying externalized distiller noise
 * patterns, custom graph domain buckets, and observational flush/graduation defaults.
 */
export type ExtendedVaultConfig = Omit<VaultConfig, 'distiller'> & {
  distiller: DistillerVaultConfig;
  graph?: GraphVaultConfig;
  observational?: ObservationalVaultConfig;
};

export function createDefaultObservationalVaultConfig(): Required<ObservationalVaultConfig> {
  return {
    autoGraduateToInbox: DEFAULT_OBSERVATIONAL_AUTO_GRADUATE_TO_INBOX,
    flushDebounceMs: DEFAULT_OBSERVATIONAL_FLUSH_DEBOUNCE_MS,
  };
}

/** Sanitize user-defined custom noise patterns (trimmed, non-empty, deduplicated). */
export function normalizeCustomNoisePatterns(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed || trimmed.length > 500 || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

/** Sanitize user-defined custom graph domain buckets. */
export function normalizeGraphDomainBuckets(
  raw: unknown
): GraphDomainBucketConfig[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const seenIds = new Set<string>();
  const out: GraphDomainBucketConfig[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const id = typeof rec.id === 'string' ? rec.id.trim() : '';
    const label = typeof rec.label === 'string' ? rec.label.trim() : '';
    if (!id || !label || seenIds.has(id)) continue;
    const keywords = Array.isArray(rec.keywords)
      ? Array.from(
          new Set(
            rec.keywords
              .filter((k): k is string => typeof k === 'string')
              .map((k) => k.trim())
              .filter(Boolean)
          )
        )
      : [];
    if (keywords.length === 0) continue;
    seenIds.add(id);
    out.push({ id, label, keywords });
  }
  return out;
}

/**
 * Global zero-token kill switch.
 * When `MEMLOOM_ZERO_TOKEN_MODE=1` or `true`, ALL background LLM/Agent calls
 * (Stage 2 agentDream, triageLlm, LLM distiller) are hard-disabled (0 tokens).
 */
export function isZeroTokenModeEnabled(): boolean {
  const raw = process.env.MEMLOOM_ZERO_TOKEN_MODE?.trim().toLowerCase();
  return raw === '1' || raw === 'true';
}

export function createDefaultRuleDreamConfig(): AutoDreamRuleConfig {
  return {
    enabled: true,
    minCooldownHours: DEFAULT_RULE_DREAM_COOLDOWN_HOURS,
    minDaysSinceLast: DEFAULT_RULE_DREAM_MIN_DAYS,
    minNewOrDirtyItems: DEFAULT_RULE_DREAM_MIN_NEW_OR_DIRTY,
    maxBatchSize: DEFAULT_RULE_DREAM_MAX_BATCH_SIZE,
  };
}

export function createDefaultAgentDreamConfig(): AutoDreamAgentConfig {
  return {
    enabled: false,
    minCooldownHours: DEFAULT_AGENT_DREAM_COOLDOWN_HOURS,
    minDaysSinceLast: DEFAULT_AGENT_DREAM_MIN_DAYS,
    minSemanticItems: DEFAULT_AGENT_DREAM_MIN_SEMANTIC_ITEMS,
    maxItemsPerRun: DEFAULT_AGENT_DREAM_MAX_ITEMS_PER_RUN,
    maxRunsPerWeek: DEFAULT_AGENT_DREAM_MAX_RUNS_PER_WEEK,
    maxEstimatedTokensPerRun: DEFAULT_AGENT_DREAM_MAX_ESTIMATED_TOKENS,
    maxConsecutiveFailures: DEFAULT_AGENT_DREAM_MAX_CONSECUTIVE_FAILURES,
    model: DEFAULT_AGENT_DREAM_MODEL,
  };
}

/** Resolve the default MemLoom vault directory from env or user home. */
export function getDefaultVaultPath(): string {
  const envPath = process.env.MEMLOOM_VAULT?.trim();
  if (envPath) {
    return path.resolve(envPath);
  }
  return path.join(os.homedir(), '.memloom', 'vault');
}

/** Resolve all standard subdirectories and metadata file paths for a vault. */
export function resolveVaultPaths(vaultPath: string): VaultPaths {
  const root = path.resolve(vaultPath);
  const metaDir = path.join(root, '.memloom');
  return {
    root,
    memoriesDir: path.join(root, 'memories'),
    inboxDir: path.join(root, 'inbox'),
    sourcesDir: path.join(root, 'sources'),
    metaDir,
    configFile: path.join(metaDir, 'config.json'),
    indexDbFile: path.join(metaDir, 'index.sqlite'),
    cursorsFile: path.join(metaDir, 'cursors.json'),
    memoryMdFile: path.join(root, 'MEMORY.md'),
    wikiDir: path.join(root, 'wiki'),
    dreamStateFile: path.join(metaDir, 'dream-state.json'),
    dreamHistoryFile: path.join(metaDir, 'dream-history.json'),
    dreamRunsDir: path.join(metaDir, 'dream-runs'),
    dreamSnapshotsDir: path.join(metaDir, 'dream-snapshots'),
    dreamLockFile: path.join(metaDir, 'dream.lock'),
    prefetchSessionsFile: path.join(metaDir, 'prefetch-sessions.json'),
    observationsDir: path.join(metaDir, 'observations'),
  };
}

/** Create a complete default VaultConfig for the given vault root path. */
export function createDefaultConfig(vaultPath: string): ExtendedVaultConfig {
  return {
    version: DEFAULT_VAULT_CONFIG_VERSION,
    vaultPath: path.resolve(vaultPath),
    defaultScope: 'global',
    uiLanguage: 'zh',
    embedding: {
      preset: 'hash-local',
      provider: 'local',
      dimensions: 256,
    },
    distiller: {
      provider: 'heuristic',
      autoApproveConfidence: 0.9,
    },
    triageLlm: {
      provider: 'auto',
    },
    hooks: {
      sessionStartInject: false,
      turnPrefetch: true,
      autoCapture: false,
    },
    observational: createDefaultObservationalVaultConfig(),
    autoDream: {
      enabled: true,
      minHoursSinceLast: 24,
      minMemoryChanges: 20,
      minQuestionsSinceLast: 100,
      model: DEFAULT_AGENT_DREAM_MODEL,
      minDaysSinceLast: DEFAULT_DREAM_MIN_DAYS,
      minInboxOrDirtyItems: DEFAULT_DREAM_MIN_INBOX_OR_DIRTY,
      maxBatchSize: DEFAULT_DREAM_MAX_BATCH_SIZE,
      inboxMaxAgeDays: DEFAULT_INBOX_TTL_DAYS,
      maxIndexLines: DEFAULT_DREAM_MAX_INDEX_LINES,
      maxIndexBytes: DEFAULT_DREAM_MAX_INDEX_BYTES,
      enableGitCommit: true,
      rollbackOnValidationError: true,
      rule: createDefaultRuleDreamConfig(),
      agent: createDefaultAgentDreamConfig(),
    },
    governance: {
      inboxTtlDays: DEFAULT_INBOX_TTL_DAYS,
      workingTtlDays: DEFAULT_WORKING_TTL_DAYS,
      prefetchMaxTokensCap: DEFAULT_PREFETCH_MAX_TOKENS_CAP,
      prefetchDefaultMaxTokens: DEFAULT_PREFETCH_DEFAULT_MAX_TOKENS,
      prefetchHardScopeIsolation: true,
    },
    search: {
      defaultLimit: 10,
      bm25Weight: 0.5,
      vectorWeight: 0.35,
      recencyWeight: 0.1,
      scopeBoostWeight: 0.15,
      recencyHalfLifeDays: 30,
      hitBoostWeight: 0.1,
    },
    connectors: {},
    server: {
      host: '127.0.0.1',
      port: 4317,
    },
  };
}

/** Check whether a vault has already been initialized on disk. */
export async function vaultExists(vaultPath: string): Promise<boolean> {
  const paths = resolveVaultPaths(vaultPath);
  try {
    const stat = await fs.stat(paths.configFile);
    return stat.isFile();
  } catch {
    return false;
  }
}

/** Deep-merge partial overrides onto a base VaultConfig. */
export function mergeVaultConfig(
  base: VaultConfig | ExtendedVaultConfig,
  overrides?: Partial<ExtendedVaultConfig> | Partial<VaultConfig>
): ExtendedVaultConfig {
  const extBase = base as ExtendedVaultConfig;
  const extOverrides = overrides as Partial<ExtendedVaultConfig> | undefined;
  const baseObs: Required<ObservationalVaultConfig> = {
    autoGraduateToInbox:
      typeof extBase.observational?.autoGraduateToInbox === 'boolean'
        ? extBase.observational.autoGraduateToInbox
        : DEFAULT_OBSERVATIONAL_AUTO_GRADUATE_TO_INBOX,
    flushDebounceMs:
      typeof extBase.observational?.flushDebounceMs === 'number' &&
      Number.isFinite(extBase.observational.flushDebounceMs) &&
      extBase.observational.flushDebounceMs >= 0
        ? Math.floor(extBase.observational.flushDebounceMs)
        : DEFAULT_OBSERVATIONAL_FLUSH_DEBOUNCE_MS,
  };
  if (!overrides || !extOverrides) {
    return {
      ...extBase,
      observational: baseObs,
    };
  }
  const rawLang = extOverrides.uiLanguage ?? extBase.uiLanguage;
  const uiLanguage: UiLanguage = rawLang === 'en' || rawLang === 'zh' ? rawLang : 'zh';
  const mergedTriage = {
    ...(base.triageLlm ?? { provider: 'auto' as const }),
    ...(overrides.triageLlm ?? {}),
  };
  const validTriageProviders = new Set([
    'auto',
    'ollama',
    'gemini',
    'openai-compatible',
    'none',
  ]);
  const triageLlm: TriageLlmConfig = {
    ...mergedTriage,
    provider: validTriageProviders.has(mergedTriage.provider)
      ? mergedTriage.provider
      : 'auto',
  };
  const hooks: HooksConfig = {
    sessionStartInject:
      typeof overrides.hooks?.sessionStartInject === 'boolean'
        ? overrides.hooks.sessionStartInject
        : typeof base.hooks?.sessionStartInject === 'boolean'
          ? base.hooks.sessionStartInject
          : false,
    turnPrefetch:
      typeof overrides.hooks?.turnPrefetch === 'boolean'
        ? overrides.hooks.turnPrefetch
        : typeof base.hooks?.turnPrefetch === 'boolean'
          ? base.hooks.turnPrefetch
          : true,
    autoCapture:
      typeof overrides.hooks?.autoCapture === 'boolean'
        ? overrides.hooks.autoCapture
        : typeof base.hooks?.autoCapture === 'boolean'
          ? base.hooks.autoCapture
          : false,
  };
  const baseRule = {
    ...createDefaultRuleDreamConfig(),
    ...(base.autoDream?.rule ?? {}),
  };
  const overrideRule = overrides.autoDream?.rule;
  const ruleDream: AutoDreamRuleConfig = {
    enabled:
      typeof overrideRule?.enabled === 'boolean'
        ? overrideRule.enabled
        : baseRule.enabled,
    minCooldownHours:
      typeof overrideRule?.minCooldownHours === 'number' &&
      Number.isFinite(overrideRule.minCooldownHours) &&
      overrideRule.minCooldownHours >= 0
        ? overrideRule.minCooldownHours
        : baseRule.minCooldownHours,
    minDaysSinceLast:
      typeof overrideRule?.minDaysSinceLast === 'number' &&
      Number.isFinite(overrideRule.minDaysSinceLast) &&
      overrideRule.minDaysSinceLast >= 0
        ? overrideRule.minDaysSinceLast
        : baseRule.minDaysSinceLast,
    minNewOrDirtyItems:
      typeof overrideRule?.minNewOrDirtyItems === 'number' &&
      Number.isFinite(overrideRule.minNewOrDirtyItems) &&
      overrideRule.minNewOrDirtyItems >= 1
        ? Math.floor(overrideRule.minNewOrDirtyItems)
        : baseRule.minNewOrDirtyItems,
    maxBatchSize:
      typeof overrideRule?.maxBatchSize === 'number' &&
      Number.isFinite(overrideRule.maxBatchSize) &&
      overrideRule.maxBatchSize >= 1
        ? Math.floor(overrideRule.maxBatchSize)
        : baseRule.maxBatchSize,
  };

  const baseAgent = {
    ...createDefaultAgentDreamConfig(),
    ...(base.autoDream?.agent ?? {}),
  };
  const overrideAgent = overrides.autoDream?.agent;
  const agentDream: AutoDreamAgentConfig = {
    enabled:
      typeof overrideAgent?.enabled === 'boolean'
        ? overrideAgent.enabled
        : baseAgent.enabled,
    minCooldownHours:
      typeof overrideAgent?.minCooldownHours === 'number' &&
      Number.isFinite(overrideAgent.minCooldownHours) &&
      overrideAgent.minCooldownHours >= 0
        ? overrideAgent.minCooldownHours
        : baseAgent.minCooldownHours,
    minDaysSinceLast:
      typeof overrideAgent?.minDaysSinceLast === 'number' &&
      Number.isFinite(overrideAgent.minDaysSinceLast) &&
      overrideAgent.minDaysSinceLast >= 0
        ? overrideAgent.minDaysSinceLast
        : baseAgent.minDaysSinceLast,
    minSemanticItems:
      typeof overrideAgent?.minSemanticItems === 'number' &&
      Number.isFinite(overrideAgent.minSemanticItems) &&
      overrideAgent.minSemanticItems >= 1
        ? Math.floor(overrideAgent.minSemanticItems)
        : baseAgent.minSemanticItems,
    maxItemsPerRun:
      typeof overrideAgent?.maxItemsPerRun === 'number' &&
      Number.isFinite(overrideAgent.maxItemsPerRun) &&
      overrideAgent.maxItemsPerRun >= 1
        ? Math.floor(overrideAgent.maxItemsPerRun)
        : baseAgent.maxItemsPerRun,
    maxRunsPerWeek:
      typeof overrideAgent?.maxRunsPerWeek === 'number' &&
      Number.isFinite(overrideAgent.maxRunsPerWeek) &&
      overrideAgent.maxRunsPerWeek >= 1
        ? Math.floor(overrideAgent.maxRunsPerWeek)
        : baseAgent.maxRunsPerWeek,
    maxEstimatedTokensPerRun:
      typeof overrideAgent?.maxEstimatedTokensPerRun === 'number' &&
      Number.isFinite(overrideAgent.maxEstimatedTokensPerRun) &&
      overrideAgent.maxEstimatedTokensPerRun >= 1000
        ? Math.floor(overrideAgent.maxEstimatedTokensPerRun)
        : baseAgent.maxEstimatedTokensPerRun,
    maxConsecutiveFailures:
      typeof overrideAgent?.maxConsecutiveFailures === 'number' &&
      Number.isFinite(overrideAgent.maxConsecutiveFailures) &&
      overrideAgent.maxConsecutiveFailures >= 1
        ? Math.floor(overrideAgent.maxConsecutiveFailures)
        : baseAgent.maxConsecutiveFailures,
    model:
      typeof overrideAgent?.model === 'string' &&
      overrideAgent.model.trim().length > 0
        ? overrideAgent.model.trim()
        : baseAgent.model,
  };

  const baseAutoDream: AutoDreamConfig = {
    enabled: base.autoDream?.enabled ?? true,
    minHoursSinceLast: base.autoDream?.minHoursSinceLast ?? 24,
    minMemoryChanges: base.autoDream?.minMemoryChanges ?? 20,
    minQuestionsSinceLast: base.autoDream?.minQuestionsSinceLast ?? 100,
    model: base.autoDream?.model || DEFAULT_AGENT_DREAM_MODEL,
    minDaysSinceLast: base.autoDream?.minDaysSinceLast ?? DEFAULT_DREAM_MIN_DAYS,
    minInboxOrDirtyItems:
      base.autoDream?.minInboxOrDirtyItems ?? DEFAULT_DREAM_MIN_INBOX_OR_DIRTY,
    maxBatchSize: base.autoDream?.maxBatchSize ?? DEFAULT_DREAM_MAX_BATCH_SIZE,
    inboxMaxAgeDays: base.autoDream?.inboxMaxAgeDays ?? DEFAULT_INBOX_TTL_DAYS,
    maxIndexLines: base.autoDream?.maxIndexLines ?? DEFAULT_DREAM_MAX_INDEX_LINES,
    maxIndexBytes: base.autoDream?.maxIndexBytes ?? DEFAULT_DREAM_MAX_INDEX_BYTES,
    enableGitCommit: base.autoDream?.enableGitCommit ?? true,
    rollbackOnValidationError: base.autoDream?.rollbackOnValidationError ?? true,
    rule: ruleDream,
    agent: agentDream,
  };
  const overrideAutoDream = overrides.autoDream;
  const autoDream: AutoDreamConfig = {
    enabled:
      typeof overrideAutoDream?.enabled === 'boolean'
        ? overrideAutoDream.enabled
        : baseAutoDream.enabled,
    minHoursSinceLast:
      typeof overrideAutoDream?.minHoursSinceLast === 'number' &&
      Number.isFinite(overrideAutoDream.minHoursSinceLast) &&
      overrideAutoDream.minHoursSinceLast >= 0
        ? overrideAutoDream.minHoursSinceLast
        : baseAutoDream.minHoursSinceLast,
    minMemoryChanges:
      typeof overrideAutoDream?.minMemoryChanges === 'number' &&
      Number.isFinite(overrideAutoDream.minMemoryChanges) &&
      overrideAutoDream.minMemoryChanges >= 1
        ? Math.floor(overrideAutoDream.minMemoryChanges)
        : baseAutoDream.minMemoryChanges,
    minQuestionsSinceLast:
      typeof overrideAutoDream?.minQuestionsSinceLast === 'number' &&
      Number.isFinite(overrideAutoDream.minQuestionsSinceLast) &&
      overrideAutoDream.minQuestionsSinceLast >= 1
        ? Math.floor(overrideAutoDream.minQuestionsSinceLast)
        : baseAutoDream.minQuestionsSinceLast,
    model:
      typeof overrideAutoDream?.model === 'string' &&
      overrideAutoDream.model.trim().length > 0
        ? overrideAutoDream.model.trim()
        : baseAutoDream.model,
    minDaysSinceLast:
      typeof overrideAutoDream?.minDaysSinceLast === 'number' &&
      Number.isFinite(overrideAutoDream.minDaysSinceLast) &&
      overrideAutoDream.minDaysSinceLast >= 0
        ? overrideAutoDream.minDaysSinceLast
        : baseAutoDream.minDaysSinceLast,
    minInboxOrDirtyItems:
      typeof overrideAutoDream?.minInboxOrDirtyItems === 'number' &&
      Number.isFinite(overrideAutoDream.minInboxOrDirtyItems) &&
      overrideAutoDream.minInboxOrDirtyItems >= 1
        ? Math.floor(overrideAutoDream.minInboxOrDirtyItems)
        : baseAutoDream.minInboxOrDirtyItems,
    maxBatchSize:
      typeof overrideAutoDream?.maxBatchSize === 'number' &&
      Number.isFinite(overrideAutoDream.maxBatchSize) &&
      overrideAutoDream.maxBatchSize >= 1
        ? Math.floor(overrideAutoDream.maxBatchSize)
        : baseAutoDream.maxBatchSize,
    inboxMaxAgeDays:
      typeof overrideAutoDream?.inboxMaxAgeDays === 'number' &&
      Number.isFinite(overrideAutoDream.inboxMaxAgeDays) &&
      overrideAutoDream.inboxMaxAgeDays >= 1
        ? Math.floor(overrideAutoDream.inboxMaxAgeDays)
        : baseAutoDream.inboxMaxAgeDays,
    maxIndexLines:
      typeof overrideAutoDream?.maxIndexLines === 'number' &&
      Number.isFinite(overrideAutoDream.maxIndexLines) &&
      overrideAutoDream.maxIndexLines >= 20
        ? Math.floor(overrideAutoDream.maxIndexLines)
        : baseAutoDream.maxIndexLines,
    maxIndexBytes:
      typeof overrideAutoDream?.maxIndexBytes === 'number' &&
      Number.isFinite(overrideAutoDream.maxIndexBytes) &&
      overrideAutoDream.maxIndexBytes >= 512
        ? Math.floor(overrideAutoDream.maxIndexBytes)
        : baseAutoDream.maxIndexBytes,
    enableGitCommit:
      typeof overrideAutoDream?.enableGitCommit === 'boolean'
        ? overrideAutoDream.enableGitCommit
        : baseAutoDream.enableGitCommit,
    rollbackOnValidationError:
      typeof overrideAutoDream?.rollbackOnValidationError === 'boolean'
        ? overrideAutoDream.rollbackOnValidationError
        : baseAutoDream.rollbackOnValidationError,
    rule: ruleDream,
    agent: agentDream,
  };
  const baseGov: GovernanceConfig = {
    inboxTtlDays: base.governance?.inboxTtlDays ?? DEFAULT_INBOX_TTL_DAYS,
    workingTtlDays: base.governance?.workingTtlDays ?? DEFAULT_WORKING_TTL_DAYS,
    prefetchMaxTokensCap:
      base.governance?.prefetchMaxTokensCap ?? DEFAULT_PREFETCH_MAX_TOKENS_CAP,
    prefetchDefaultMaxTokens:
      base.governance?.prefetchDefaultMaxTokens ??
      DEFAULT_PREFETCH_DEFAULT_MAX_TOKENS,
    prefetchHardScopeIsolation:
      base.governance?.prefetchHardScopeIsolation ?? true,
  };
  const overrideGov = overrides.governance;
  const prefetchMaxTokensCap =
    typeof overrideGov?.prefetchMaxTokensCap === 'number' &&
    Number.isFinite(overrideGov.prefetchMaxTokensCap) &&
    overrideGov.prefetchMaxTokensCap >= 64
      ? Math.floor(overrideGov.prefetchMaxTokensCap)
      : baseGov.prefetchMaxTokensCap;
  const rawDefaultPrefetch =
    typeof overrideGov?.prefetchDefaultMaxTokens === 'number' &&
    Number.isFinite(overrideGov.prefetchDefaultMaxTokens) &&
    overrideGov.prefetchDefaultMaxTokens >= 64
      ? Math.floor(overrideGov.prefetchDefaultMaxTokens)
      : baseGov.prefetchDefaultMaxTokens;
  const governance: GovernanceConfig = {
    inboxTtlDays:
      typeof overrideGov?.inboxTtlDays === 'number' &&
      Number.isFinite(overrideGov.inboxTtlDays) &&
      overrideGov.inboxTtlDays >= 1
        ? Math.floor(overrideGov.inboxTtlDays)
        : baseGov.inboxTtlDays,
    workingTtlDays:
      typeof overrideGov?.workingTtlDays === 'number' &&
      Number.isFinite(overrideGov.workingTtlDays) &&
      overrideGov.workingTtlDays >= 1
        ? Math.floor(overrideGov.workingTtlDays)
        : baseGov.workingTtlDays,
    prefetchMaxTokensCap,
    prefetchDefaultMaxTokens: Math.min(rawDefaultPrefetch, prefetchMaxTokensCap),
    prefetchHardScopeIsolation:
      typeof overrideGov?.prefetchHardScopeIsolation === 'boolean'
        ? overrideGov.prefetchHardScopeIsolation
        : baseGov.prefetchHardScopeIsolation,
  };
  const mergedNoisePatterns =
    extOverrides.distiller &&
    Object.prototype.hasOwnProperty.call(extOverrides.distiller, 'customNoisePatterns')
      ? normalizeCustomNoisePatterns(extOverrides.distiller.customNoisePatterns)
      : normalizeCustomNoisePatterns(extBase.distiller?.customNoisePatterns);

  const mergedDistiller: DistillerVaultConfig = {
    ...extBase.distiller,
    ...(extOverrides.distiller ?? {}),
    ...(mergedNoisePatterns !== undefined
      ? { customNoisePatterns: mergedNoisePatterns }
      : {}),
  };
  if (mergedNoisePatterns === undefined) {
    delete mergedDistiller.customNoisePatterns;
  }

  const mergedDomainBuckets =
    extOverrides.graph &&
    Object.prototype.hasOwnProperty.call(extOverrides.graph, 'domainBuckets')
      ? normalizeGraphDomainBuckets(extOverrides.graph.domainBuckets)
      : normalizeGraphDomainBuckets(extBase.graph?.domainBuckets);
  const mergedGraph: GraphVaultConfig | undefined =
    mergedDomainBuckets !== undefined
      ? { domainBuckets: mergedDomainBuckets }
      : undefined;

  const overrideObs = extOverrides.observational;
  const observational: Required<ObservationalVaultConfig> = {
    autoGraduateToInbox:
      typeof overrideObs?.autoGraduateToInbox === 'boolean'
        ? overrideObs.autoGraduateToInbox
        : baseObs.autoGraduateToInbox,
    flushDebounceMs:
      typeof overrideObs?.flushDebounceMs === 'number' &&
      Number.isFinite(overrideObs.flushDebounceMs) &&
      overrideObs.flushDebounceMs >= 0
        ? Math.floor(overrideObs.flushDebounceMs)
        : baseObs.flushDebounceMs,
  };

  const result: ExtendedVaultConfig = {
    ...extBase,
    ...extOverrides,
    vaultPath: path.resolve(extOverrides.vaultPath ?? extBase.vaultPath),
    uiLanguage,
    embedding: {
      ...extBase.embedding,
      ...(extOverrides.embedding ?? {}),
    },
    distiller: mergedDistiller,
    triageLlm,
    hooks,
    autoDream,
    governance,
    observational,
    ...(mergedGraph ? { graph: mergedGraph } : {}),
    search: {
      ...extBase.search,
      ...(extOverrides.search ?? {}),
    },
    connectors: {
      ...extBase.connectors,
      ...(extOverrides.connectors ?? {}),
    },
    server: {
      host: extOverrides.server?.host ?? extBase.server?.host ?? '127.0.0.1',
      port: extOverrides.server?.port ?? extBase.server?.port ?? 4317,
    },
  };
  if (!mergedGraph) {
    delete result.graph;
  }
  return result;
}

/** Load `<vault>/.memloom/config.json`, merged safely with defaults. */
export async function loadVaultConfig(vaultPath: string): Promise<ExtendedVaultConfig> {
  const paths = resolveVaultPaths(vaultPath);
  const defaults = createDefaultConfig(paths.root);
  try {
    const raw = await fs.readFile(paths.configFile, 'utf8');
    const parsed = JSON.parse(raw) as Partial<ExtendedVaultConfig>;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Config JSON root must be an object');
    }
    return mergeVaultConfig(defaults, {
      ...parsed,
      vaultPath: paths.root,
    });
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') {
      return defaults;
    }
    throw new Error(
      `Failed to load MemLoom config at ${paths.configFile}: ${
        err instanceof Error ? err.message : String(err)
      }`
    );
  }
}

/** Atomically save `<vault>/.memloom/config.json`. */
export async function saveVaultConfig(
  vaultPath: string,
  config: VaultConfig | ExtendedVaultConfig
): Promise<void> {
  const paths = resolveVaultPaths(vaultPath);
  await fs.mkdir(paths.metaDir, { recursive: true });
  const normalized = mergeVaultConfig(createDefaultConfig(paths.root), {
    ...config,
    vaultPath: paths.root,
  });
  // Defense-in-depth: never persist plaintext apiKey fields into config.json
  delete (normalized.embedding as unknown as Record<string, unknown>).apiKey;
  delete (normalized.distiller as unknown as Record<string, unknown>).apiKey;
  if (normalized.triageLlm) {
    const rawTriage = normalized.triageLlm as unknown as Record<string, unknown>;
    delete rawTriage.apiKey;
    delete rawTriage.api_key;
    delete rawTriage.token;
    delete rawTriage.secret;
  }
  const tmpPath = path.join(
    paths.metaDir,
    `.config.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`
  );
  const serialized = `${JSON.stringify(normalized, null, 2)}\n`;
  try {
    await fs.writeFile(tmpPath, serialized, 'utf8');
    await fs.rename(tmpPath, paths.configFile);
  } catch (err) {
    await fs.unlink(tmpPath).catch(() => undefined);
    throw err;
  }
}
