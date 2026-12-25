import { promises as fs } from 'node:fs';
import path from 'node:path';
import {
  DEFAULT_OBSERVATIONAL_AUTO_GRADUATE_TO_INBOX,
  DEFAULT_OBSERVATIONAL_FLUSH_DEBOUNCE_MS,
  isZeroTokenModeEnabled,
  loadVaultConfig,
  resolveVaultPaths,
} from '../config.js';
import { redactSecrets } from '../connectors/redact.js';
import {
  detectChatter,
  extractCleanTakeaway,
  inferCandidateScope,
} from '../distiller/heuristic.js';
import { containsPromptInjectionSignal } from '../distiller/pipeline.js';
import {
  jaccardSimilarity,
  normalizeBodyForComparison,
  tokenizeForSimilarity,
} from '../dream/consolidator/dedup.js';
import type {
  MemoryEntry,
  MemoryType,
  ObservationItem,
  SimilarityFinder,
} from '../types.js';
import { extractBilingualKeywords, extractHardAnchors } from '../vault/extract.js';
import { Vault, atomicWriteFile } from '../vault/index.js';
import type { ObservationalMemory } from './engine.js';

export interface GraduateObservationsOptions {
  /** Vault instance or root vault directory path. */
  vault: Vault | string;
  /** Observational session identifier used for provenance and idempotency. */
  sessionId: string;
  /** Observations to evaluate and graduate into `inbox/`. */
  observations: readonly ObservationItem[];
  /** Optional explicit scope override (otherwise inferred per observation). */
  scope?: string;
  /** Default fallback scope when inference yields none (defaults to vault config `defaultScope` or `"global"`). */
  defaultScope?: string;
  /** Optional similarity finder for semantic deduplication against existing vault entries. */
  similarityFinder?: SimilarityFinder;
  /** Optional callback invoked after each graduated inbox entry is created. */
  onMemoryCreated?: (entry: MemoryEntry) => Promise<void> | void;
  /** Optional extra noise patterns merged with vault config `distiller.customNoisePatterns`. */
  customNoisePatterns?: readonly string[];
  /** Maximum observations to graduate in a single run (default 15). */
  maxGraduations?: number;
  /** Preview graduation counts without writing files to disk. */
  dryRun?: boolean;
  /** Optional deterministic clock for tests. */
  now?: () => Date;
}

export interface GraduateObservationsResult {
  sessionId: string;
  zeroTokenMode: boolean;
  evaluated: number;
  graduated: number;
  skippedLowSignal: number;
  skippedChatter: number;
  skippedInjection: number;
  skippedDuplicate: number;
  memoryIds: string[];
  entries: MemoryEntry[];
  dryRun: boolean;
}

export interface FlushDebounceEvaluation {
  shouldFlush: boolean;
  debounceMs: number;
  elapsedMs?: number;
  lastFlushedAt?: string;
}

export interface ObservationalFlushControllerOptions {
  vault: Vault | string;
  debounceMs?: number;
  autoGraduateToInbox?: boolean;
  scope?: string;
  similarityFinder?: SimilarityFinder;
  onMemoryCreated?: (entry: MemoryEntry) => Promise<void> | void;
  customNoisePatterns?: readonly string[];
  now?: () => Date;
}

export interface ObservationalFlushResult {
  sessionId: string;
  flushed: boolean;
  debounced: boolean;
  savedPath?: string;
  observed: boolean;
  reflected: boolean;
  graduation?: GraduateObservationsResult;
}

interface PersistedFlushState {
  sessions: Record<
    string,
    {
      lastFlushedAt: string;
      lastGraduatedCount: number;
    }
  >;
}

const DURABLE_OBSERVATION_CATEGORIES = new Set<string>([
  'decision',
  'lesson',
  'preference',
  'rule',
  'postmortem',
  'fact',
]);

const ERROR_ROOT_CAUSE_TOOL_RE =
  /\b(?:error|failed|exception|fatal|exit code [1-9]|oomkilled|econnreset|enoent|timeout|root cause)\b|根因|报错|失败|异常/i;

function resolveObservationMemoryType(obs: ObservationItem): MemoryType | null {
  const cat = obs.category;
  if (
    cat === 'decision' ||
    cat === 'lesson' ||
    cat === 'preference' ||
    cat === 'rule' ||
    cat === 'postmortem' ||
    cat === 'fact'
  ) {
    if (obs.priority === 'high' || obs.priority === 'medium') {
      return cat;
    }
    return null;
  }

  if (cat === 'tool_result') {
    if (obs.priority === 'high' && ERROR_ROOT_CAUSE_TOOL_RE.test(obs.summary)) {
      return 'lesson';
    }
    return null;
  }

  // Only graduate untyped/context items if explicitly marked high priority with clear durable signal
  if (obs.priority === 'high' && cat !== 'task') {
    return 'note';
  }
  return null;
}

function stripObservationRolePrefix(summary: string): string {
  return summary
    .replace(/^(?:User|Assistant|System):\s*/i, '')
    .replace(/^Tool\[[^\]]+\]:\s*/i, '')
    .replace(/^Tool output:\s*/i, '')
    .trim();
}

function deriveObservationTitle(cleanSummary: string, type: MemoryType): string {
  const takeaway = extractCleanTakeaway(cleanSummary, undefined, 78);
  const base = takeaway || cleanSummary.replace(/\s+/g, ' ').trim();
  if (!base) return `Observed ${type}`;
  if (base.length <= 78) return base;
  return `${base.slice(0, 75).trimEnd()}...`;
}

function isDuplicateAgainstExisting(
  candidateTitle: string,
  candidateSummary: string,
  sourceRef: string,
  existingEntries: readonly MemoryEntry[],
  seenRefs: Set<string>,
  seenTokenSets: Array<{ normText: string; tokens: Set<string> }>
): boolean {
  if (seenRefs.has(sourceRef)) {
    return true;
  }

  const normCand = normalizeBodyForComparison(candidateSummary);
  const candTokens = tokenizeForSimilarity(`${candidateTitle}\n${candidateSummary}`);

  for (const existing of existingEntries) {
    if (existing.status === 'archived' || existing.status === 'superseded') {
      continue;
    }
    if (
      existing.source?.connector === 'observational' &&
      existing.source?.ref === sourceRef
    ) {
      return true;
    }

    const normEx = normalizeBodyForComparison(
      `${existing.title}\n${existing.summary ?? ''}\n${existing.content}`
    );
    if (normCand.length >= 16 && normEx.includes(normCand)) {
      return true;
    }

    const exTokens = tokenizeForSimilarity(`${existing.title}\n${existing.content}`);
    if (candTokens.size > 0 && exTokens.size > 0) {
      const j = jaccardSimilarity(candTokens, exTokens);
      if (j >= 0.72) return true;
      let covered = 0;
      for (const t of candTokens) {
        if (exTokens.has(t)) covered += 1;
      }
      if (covered / candTokens.size >= 0.85 && j >= 0.52) {
        return true;
      }
    }
  }

  for (const prev of seenTokenSets) {
    if (prev.normText === normCand || prev.normText.includes(normCand)) {
      return true;
    }
    if (candTokens.size > 0 && prev.tokens.size > 0) {
      const j = jaccardSimilarity(candTokens, prev.tokens);
      if (j >= 0.72) return true;
    }
  }

  return false;
}

/**
 * Graduate high-signal durable observations from an Observational Memory session
 * into `<vault>/inbox/` as structured candidate memories with provenance.
 *
 * Enforces:
 * - Zero-token deterministic operation (honors `MEMLOOM_ZERO_TOKEN_MODE=1`)
 * - Secret redaction (`redactSecrets`) before any disk write
 * - Prompt-injection filtering (`containsPromptInjectionSignal`)
 * - Chatter & custom noise pattern filtering (`detectChatter`)
 * - Idempotent deduplication against existing active/inbox memories
 */
export async function graduateObservationsToInbox(
  options: GraduateObservationsOptions
): Promise<GraduateObservationsResult> {
  const vault =
    typeof options.vault === 'string' ? new Vault(options.vault) : options.vault;
  const now = options.now ?? (() => new Date());
  const ingestedAt = now().toISOString();
  const dryRun = Boolean(options.dryRun);
  const maxGraduations = Math.max(
    1,
    Math.floor(options.maxGraduations ?? 15)
  );
  const zeroTokenMode = isZeroTokenModeEnabled();

  let vaultConfig;
  try {
    vaultConfig = await loadVaultConfig(vault.root);
  } catch {
    vaultConfig = undefined;
  }

  const defaultScope =
    options.defaultScope?.trim() || vaultConfig?.defaultScope || 'global';
  const effectiveNoisePatterns = [
    ...(vaultConfig?.distiller?.customNoisePatterns ?? []),
    ...(options.customNoisePatterns ?? []),
  ];

  const existingEntries = await vault.list({
    status: ['active', 'inbox'],
  });
  const seenRefs = new Set<string>();
  const seenTokenSets: Array<{ normText: string; tokens: Set<string> }> = [];

  const result: GraduateObservationsResult = {
    sessionId: options.sessionId,
    zeroTokenMode,
    evaluated: options.observations.length,
    graduated: 0,
    skippedLowSignal: 0,
    skippedChatter: 0,
    skippedInjection: 0,
    skippedDuplicate: 0,
    memoryIds: [],
    entries: [],
    dryRun,
  };

  for (const obs of options.observations) {
    if (result.graduated >= maxGraduations) break;

    const rawSummary = typeof obs.summary === 'string' ? obs.summary.trim() : '';
    if (!rawSummary || rawSummary.length < 12) {
      result.skippedLowSignal += 1;
      continue;
    }

    // 1. Prompt-injection guard (inspect both raw and redacted text)
    if (containsPromptInjectionSignal(rawSummary)) {
      result.skippedInjection += 1;
      continue;
    }

    // 2. Durable high-signal type filter
    const memType = resolveObservationMemoryType(obs);
    if (!memType) {
      result.skippedLowSignal += 1;
      continue;
    }

    // 3. Redact secrets before chatter check, title derivation, or persistence
    const stripped = stripObservationRolePrefix(rawSummary);
    const safeSummary = redactSecrets(stripped).trim();
    if (!safeSummary || safeSummary.length < 12) {
      result.skippedLowSignal += 1;
      continue;
    }
    if (containsPromptInjectionSignal(safeSummary)) {
      result.skippedInjection += 1;
      continue;
    }

    // 4. Chatter & custom noise pattern filter
    const chatterCheck = detectChatter(
      '',
      safeSummary,
      undefined,
      effectiveNoisePatterns.length > 0
        ? { customNoisePatterns: effectiveNoisePatterns }
        : undefined
    );
    if (chatterCheck.isChatter) {
      result.skippedChatter += 1;
      continue;
    }

    const safeTitle = redactSecrets(deriveObservationTitle(safeSummary, memType));
    const sourceRef = `session:${options.sessionId}#${obs.id}`;

    // 5. Deduplicate against existing active/inbox memories + current batch
    let isDup = isDuplicateAgainstExisting(
      safeTitle,
      safeSummary,
      sourceRef,
      existingEntries,
      seenRefs,
      seenTokenSets
    );
    if (!isDup && options.similarityFinder) {
      try {
        const matches = await options.similarityFinder(
          {
            title: safeTitle,
            content: safeSummary,
            type: memType,
            scope: options.scope ?? defaultScope,
          },
          3
        );
        if (matches.some((m) => m.similarity >= 0.8)) {
          isDup = true;
        }
      } catch {
        // Ignore similarity finder errors; deterministic lexical dedup still applies
      }
    }
    if (isDup) {
      result.skippedDuplicate += 1;
      continue;
    }

    const inferredScope =
      options.scope?.trim() ||
      inferCandidateScope(memType, safeSummary, undefined, defaultScope);

    const tags = Array.from(
      new Set(
        [
          'observational',
          memType,
          ...(obs.tags ?? []),
        ]
          .map((t) => t.trim().toLowerCase())
          .filter(Boolean)
      )
    );
    const keywords = extractBilingualKeywords(safeTitle, safeSummary, tags);
    const anchors = extractHardAnchors(safeTitle, safeSummary).map((a) =>
      redactSecrets(a)
    );
    const confidence =
      obs.priority === 'high' && DURABLE_OBSERVATION_CATEGORIES.has(memType)
        ? 0.8
        : obs.priority === 'high'
          ? 0.72
          : 0.65;

    const structuredContent = [
      safeSummary,
      '',
      `_Observed in session \`${options.sessionId}\` (${obs.timestamp}, priority=${obs.priority})_`,
    ].join('\n');

    seenRefs.add(sourceRef);
    seenTokenSets.push({
      normText: normalizeBodyForComparison(safeSummary),
      tokens: tokenizeForSimilarity(`${safeTitle}\n${safeSummary}`),
    });

    if (dryRun) {
      result.graduated += 1;
      continue;
    }

    const created = await vault.create({
      title: safeTitle,
      content: structuredContent,
      summary: extractCleanTakeaway(safeSummary, safeTitle, 160),
      type: memType,
      scope: inferredScope,
      tags,
      ...(keywords.length > 0 ? { keywords } : {}),
      ...(anchors.length > 0 ? { anchors } : {}),
      status: 'inbox',
      trustLevel: 'auto',
      confidence,
      source: {
        connector: 'observational',
        ref: sourceRef,
        title: `Observational session ${options.sessionId}`,
        ingestedAt,
      },
    });

    await options.onMemoryCreated?.(created);
    existingEntries.push(created);
    result.graduated += 1;
    result.memoryIds.push(created.id);
    result.entries.push(created);
  }

  return result;
}

function resolveFlushStatePath(vaultPath: string): string {
  const paths = resolveVaultPaths(vaultPath);
  return path.join(paths.observationsDir, '.flush-state.json');
}

async function loadFlushState(vaultPath: string): Promise<PersistedFlushState> {
  const filePath = resolveFlushStatePath(vaultPath);
  try {
    const raw = await fs.readFile(filePath, 'utf8');
    const parsed = JSON.parse(raw) as Partial<PersistedFlushState>;
    if (
      parsed &&
      typeof parsed === 'object' &&
      parsed.sessions &&
      typeof parsed.sessions === 'object' &&
      !Array.isArray(parsed.sessions)
    ) {
      return { sessions: parsed.sessions };
    }
  } catch {
    // Missing or malformed flush state recovers cleanly
  }
  return { sessions: {} };
}

async function saveFlushState(
  vaultPath: string,
  state: PersistedFlushState
): Promise<void> {
  const filePath = resolveFlushStatePath(vaultPath);
  await atomicWriteFile(filePath, `${JSON.stringify(state, null, 2)}\n`);
}

/**
 * Check cross-process flush debounce state stored under
 * `<vault>/.memloom/observations/.flush-state.json`.
 */
export async function evaluateFlushDebounce(
  vaultPath: string,
  sessionId: string,
  options?: { debounceMs?: number; force?: boolean; now?: Date }
): Promise<FlushDebounceEvaluation> {
  let configDebounce = DEFAULT_OBSERVATIONAL_FLUSH_DEBOUNCE_MS;
  try {
    const cfg = await loadVaultConfig(vaultPath);
    if (
      typeof cfg.observational?.flushDebounceMs === 'number' &&
      Number.isFinite(cfg.observational.flushDebounceMs) &&
      cfg.observational.flushDebounceMs >= 0
    ) {
      configDebounce = Math.floor(cfg.observational.flushDebounceMs);
    }
  } catch {
    // Use default debounce window
  }

  const debounceMs =
    typeof options?.debounceMs === 'number' &&
    Number.isFinite(options.debounceMs) &&
    options.debounceMs >= 0
      ? Math.floor(options.debounceMs)
      : configDebounce;

  if (options?.force || debounceMs === 0) {
    return { shouldFlush: true, debounceMs };
  }

  const state = await loadFlushState(vaultPath);
  const prev = state.sessions[sessionId];
  if (!prev?.lastFlushedAt) {
    return { shouldFlush: true, debounceMs };
  }

  const lastMs = Date.parse(prev.lastFlushedAt);
  const nowMs = (options?.now ?? new Date()).getTime();
  if (!Number.isFinite(lastMs)) {
    return { shouldFlush: true, debounceMs };
  }

  const elapsedMs = Math.max(0, nowMs - lastMs);
  return {
    shouldFlush: elapsedMs >= debounceMs,
    debounceMs,
    elapsedMs,
    lastFlushedAt: prev.lastFlushedAt,
  };
}

/** Record a completed observational flush timestamp for cross-process debounce tracking. */
export async function recordFlushTimestamp(
  vaultPath: string,
  sessionId: string,
  graduatedCount = 0,
  now: Date = new Date()
): Promise<void> {
  const state = await loadFlushState(vaultPath);
  state.sessions[sessionId] = {
    lastFlushedAt: now.toISOString(),
    lastGraduatedCount: Math.max(0, Math.floor(graduatedCount)),
  };
  await saveFlushState(vaultPath, state);
}

/**
 * Debounced Observational Memory flush + inbox graduation controller for
 * PreCompact / Stop lifecycle hooks and long-lived server processes.
 */
export class ObservationalFlushController {
  private readonly vault: Vault;
  private readonly debounceMs?: number;
  private readonly autoGraduateToInbox?: boolean;
  private readonly scope?: string;
  private readonly similarityFinder?: SimilarityFinder;
  private readonly onMemoryCreated?: (entry: MemoryEntry) => Promise<void> | void;
  private readonly customNoisePatterns?: readonly string[];
  private readonly now: () => Date;
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly waiters = new Map<
    string,
    Array<{
      resolve: (res: ObservationalFlushResult) => void;
      reject: (err: unknown) => void;
    }>
  >();

  constructor(options: ObservationalFlushControllerOptions) {
    this.vault =
      typeof options.vault === 'string'
        ? new Vault(options.vault)
        : options.vault;
    this.debounceMs = options.debounceMs;
    this.autoGraduateToInbox = options.autoGraduateToInbox;
    this.scope = options.scope;
    this.similarityFinder = options.similarityFinder;
    this.onMemoryCreated = options.onMemoryCreated;
    this.customNoisePatterns = options.customNoisePatterns;
    this.now = options.now ?? (() => new Date());
  }

  private async resolveEffectiveSettings(): Promise<{
    debounceMs: number;
    autoGraduateToInbox: boolean;
  }> {
    let cfgDebounce = DEFAULT_OBSERVATIONAL_FLUSH_DEBOUNCE_MS;
    let cfgAutoGrad = DEFAULT_OBSERVATIONAL_AUTO_GRADUATE_TO_INBOX;
    try {
      const cfg = await loadVaultConfig(this.vault.root);
      if (typeof cfg.observational?.flushDebounceMs === 'number') {
        cfgDebounce = Math.max(0, Math.floor(cfg.observational.flushDebounceMs));
      }
      if (typeof cfg.observational?.autoGraduateToInbox === 'boolean') {
        cfgAutoGrad = cfg.observational.autoGraduateToInbox;
      }
    } catch {
      // Fall back to defaults
    }
    return {
      debounceMs:
        typeof this.debounceMs === 'number' &&
        Number.isFinite(this.debounceMs) &&
        this.debounceMs >= 0
          ? Math.floor(this.debounceMs)
          : cfgDebounce,
      autoGraduateToInbox:
        typeof this.autoGraduateToInbox === 'boolean'
          ? this.autoGraduateToInbox
          : cfgAutoGrad,
    };
  }

  /**
   * Schedule a debounced flush + optional graduation for `sessionId`.
   * Repeated calls within `debounceMs` reset the timer and resolve together when the single flush executes.
   */
  scheduleFlush(
    memory: ObservationalMemory,
    opts?: { graduate?: boolean; forceReflect?: boolean; dryRun?: boolean }
  ): Promise<ObservationalFlushResult> {
    const sessionId = memory.sessionId;
    const prevTimer = this.timers.get(sessionId);
    if (prevTimer) {
      clearTimeout(prevTimer);
      this.timers.delete(sessionId);
    }

    return new Promise<ObservationalFlushResult>((resolve, reject) => {
      const list = this.waiters.get(sessionId) ?? [];
      list.push({ resolve, reject });
      this.waiters.set(sessionId, list);

      void this.resolveEffectiveSettings().then(({ debounceMs }) => {
        // Guard against dispose/cancel racing with settings load
        if (!this.waiters.has(sessionId)) return;
        const existing = this.timers.get(sessionId);
        if (existing) clearTimeout(existing);

        const timer = setTimeout(() => {
          this.timers.delete(sessionId);
          const pending = this.waiters.get(sessionId) ?? [];
          this.waiters.delete(sessionId);
          void this.flushNow(memory, {
            ...opts,
            force: true,
          })
            .then((res) => {
              for (const w of pending) w.resolve(res);
            })
            .catch((err) => {
              for (const w of pending) w.reject(err);
            });
        }, debounceMs);
        if (typeof timer.unref === 'function') {
          timer.unref();
        }
        this.timers.set(sessionId, timer);
      });
    });
  }

  /**
   * Immediately flush pending observations and (when enabled) graduate high-signal
   * durable observations to `inbox/`. Respects cross-process debounce unless `force: true`.
   */
  async flushNow(
    memory: ObservationalMemory,
    opts?: {
      force?: boolean;
      graduate?: boolean;
      forceReflect?: boolean;
      dryRun?: boolean;
    }
  ): Promise<ObservationalFlushResult> {
    const sessionId = memory.sessionId;
    this.cancel(sessionId);

    const settings = await this.resolveEffectiveSettings();
    const debounceEval = await evaluateFlushDebounce(this.vault.root, sessionId, {
      debounceMs: settings.debounceMs,
      force: opts?.force,
      now: this.now(),
    });

    if (!debounceEval.shouldFlush) {
      return {
        sessionId,
        flushed: false,
        debounced: true,
        observed: false,
        reflected: false,
      };
    }

    const step = await memory.flush({
      forceObserve: true,
      forceReflect: Boolean(opts?.forceReflect),
    });

    const savedPath = opts?.dryRun ? undefined : await memory.save(this.vault.root);
    const shouldGraduate =
      opts?.graduate !== undefined
        ? opts.graduate
        : settings.autoGraduateToInbox;

    let graduation: GraduateObservationsResult | undefined;
    if (shouldGraduate && step.state.observations.length > 0) {
      graduation = await graduateObservationsToInbox({
        vault: this.vault,
        sessionId,
        observations: step.state.observations,
        scope: this.scope,
        similarityFinder: this.similarityFinder,
        onMemoryCreated: this.onMemoryCreated,
        customNoisePatterns: this.customNoisePatterns,
        dryRun: opts?.dryRun,
        now: this.now,
      });
    }

    if (!opts?.dryRun) {
      await recordFlushTimestamp(
        this.vault.root,
        sessionId,
        graduation?.graduated ?? 0,
        this.now()
      );
    }

    return {
      sessionId,
      flushed: true,
      debounced: false,
      ...(savedPath ? { savedPath } : {}),
      observed: step.observed,
      reflected: step.reflected,
      ...(graduation ? { graduation } : {}),
    };
  }

  /** Cancel a pending scheduled timer for one session (or all sessions if omitted). */
  cancel(sessionId?: string): void {
    if (sessionId) {
      const timer = this.timers.get(sessionId);
      if (timer) {
        clearTimeout(timer);
        this.timers.delete(sessionId);
      }
      const pending = this.waiters.get(sessionId);
      if (pending) {
        this.waiters.delete(sessionId);
        for (const w of pending) {
          w.resolve({
            sessionId,
            flushed: false,
            debounced: true,
            observed: false,
            reflected: false,
          });
        }
      }
      return;
    }
    for (const id of Array.from(this.timers.keys())) {
      this.cancel(id);
    }
  }

  /** Dispose all pending timers cleanly. */
  dispose(): void {
    this.cancel();
  }
}
