import { promises as fs } from 'node:fs';
import path from 'node:path';
import { resolveVaultPaths } from '../config.js';
import type {
  ConversationMessage,
  ObservationItem,
  ObservationalConfig,
  ObservationalState,
} from '../types.js';
import { atomicWriteFile } from '../vault/paths.js';
import { Observer } from './observer.js';
import { Reflector } from './reflector.js';
import {
  estimateMessagesTokens,
  estimateObservationsTokens,
} from './token-counter.js';

export interface ObservationalMemoryOptions extends ObservationalConfig {
  /** Optional vault root used as default path for `save()` / `load()`. */
  vaultPath?: string;
  observer?: Observer;
  reflector?: Reflector;
  /** Optional deterministic clock for tests. */
  now?: () => Date;
}

export interface ObserveStepResult {
  observed: boolean;
  reflected: boolean;
  state: ObservationalState;
}

const SAFE_SESSION_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;

function assertValidSessionId(sessionId: string): string {
  const trimmed = sessionId?.trim();
  if (
    !trimmed ||
    trimmed.includes('/') ||
    trimmed.includes('\\') ||
    trimmed.includes('..') ||
    trimmed.includes('\0') ||
    !SAFE_SESSION_ID_RE.test(trimmed)
  ) {
    throw new Error(
      `Invalid observational sessionId "${sessionId}": must match ${SAFE_SESSION_ID_RE.source}`
    );
  }
  return trimmed;
}

/**
 * Mastra-inspired Observational Memory middleware for long AI Agent sessions.
 *
 * Architecture:
 * 1. Keeps newest conversation messages verbatim in `recentMessages`.
 * 2. When `recentMessageTokens >= observeThresholdTokens`, the `Observer`
 *    compresses older messages into compact, dated, priority-tagged
 *    `ObservationItem`s appended strictly to `observations[]`.
 * 3. Because `observations[]` is append-only between reflections, the rendered
 *    prompt prefix (`buildStablePrefix()`) remains byte-for-byte identical across
 *    turns for maximum LLM prompt-cache hit rates.
 * 4. When `observationTokens >= reflectThresholdTokens`, the `Reflector`
 *    condenses accumulated observations into a tighter `reflectionSummary`.
 */
export class ObservationalMemory {
  readonly sessionId: string;
  private readonly observeThresholdTokens: number;
  private readonly keepRecentMessages: number;
  private readonly reflectThresholdTokens: number;
  private readonly vaultPath?: string;
  private readonly observer: Observer;
  private readonly reflector: Reflector;
  private readonly now: () => Date;
  private state: ObservationalState;
  private opQueue: Promise<void> = Promise.resolve();

  constructor(sessionId: string, options: ObservationalMemoryOptions = {}) {
    this.sessionId = assertValidSessionId(sessionId);
    this.observeThresholdTokens =
      typeof options.observeThresholdTokens === 'number' &&
      Number.isFinite(options.observeThresholdTokens)
        ? Math.max(1, Math.floor(options.observeThresholdTokens))
        : 1200;
    this.keepRecentMessages =
      typeof options.keepRecentMessages === 'number' &&
      Number.isFinite(options.keepRecentMessages)
        ? Math.max(0, Math.floor(options.keepRecentMessages))
        : 4;
    this.reflectThresholdTokens =
      typeof options.reflectThresholdTokens === 'number' &&
      Number.isFinite(options.reflectThresholdTokens)
        ? Math.max(1, Math.floor(options.reflectThresholdTokens))
        : 2400;
    this.vaultPath = options.vaultPath;
    this.now = options.now ?? (() => new Date());
    this.observer =
      options.observer ?? new Observer({ llm: options.llm, now: this.now });
    this.reflector =
      options.reflector ?? new Reflector({ llm: options.llm });

    const createdAt = this.now().toISOString();
    this.state = {
      sessionId: this.sessionId,
      reflectionSummary: '',
      observations: [],
      recentMessages: [],
      observationTokens: 0,
      recentMessageTokens: 0,
      totalObservedMessages: 0,
      reflectionCount: 0,
      createdAt,
      updatedAt: createdAt,
    };
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.opQueue.then(task, task);
    this.opQueue = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  /** Append a single conversation message and trigger Observer/Reflector if thresholds are crossed. */
  async addMessage(message: ConversationMessage): Promise<ObserveStepResult> {
    return this.enqueue(async () => {
      const normalizedContent =
        typeof message.content === 'string' ? message.content : String(message.content ?? '');
      this.state.recentMessages.push({
        ...message,
        content: normalizedContent,
        timestamp: message.timestamp ?? this.now().toISOString(),
      });
      this.recomputeTokens();
      return this.maybeCompress();
    });
  }

  /** Append multiple conversation messages sequentially, observing and reflecting as thresholds trigger. */
  async addMessages(messages: ConversationMessage[]): Promise<{
    observedCount: number;
    reflectedCount: number;
    state: ObservationalState;
  }> {
    let observedCount = 0;
    let reflectedCount = 0;

    for (const msg of messages) {
      const res = await this.addMessage(msg);
      if (res.observed) observedCount += 1;
      if (res.reflected) reflectedCount += 1;
    }

    return {
      observedCount,
      reflectedCount,
      state: this.getState(),
    };
  }

  /**
   * Flush pending messages through Observer and/or Reflector.
   * With `forceObserve: true`, compresses all remaining `recentMessages` into observations.
   * With `forceReflect: true`, condenses all current observations into `reflectionSummary`.
   */
  async flush(options?: {
    forceObserve?: boolean;
    forceReflect?: boolean;
  }): Promise<ObserveStepResult> {
    return this.enqueue(async () => {
      let observed = false;
      let reflected = false;

      if (options?.forceObserve && this.state.recentMessages.length > 0) {
        const batch = this.state.recentMessages.splice(0);
        const newItems = await this.observer.observe(batch);
        if (newItems.length > 0) {
          this.state.observations.push(...newItems);
        }
        this.state.totalObservedMessages += batch.length;
        observed = true;
        this.recomputeTokens();
      } else {
        const step = await this.maybeCompress();
        observed = step.observed;
        reflected = step.reflected;
      }

      if (options?.forceReflect && this.state.observations.length > 0) {
        await this.runReflector();
        reflected = true;
      } else if (
        !reflected &&
        this.state.observationTokens >= this.reflectThresholdTokens &&
        this.state.observations.length > 1
      ) {
        await this.runReflector();
        reflected = true;
      }

      this.state.updatedAt = this.now().toISOString();
      return {
        observed,
        reflected,
        state: this.getState(),
      };
    });
  }

  /**
   * Build the append-only, prompt-cache-stable observation prefix
   * (`reflectionSummary` + chronologically appended `observations`).
   */
  buildStablePrefix(): string {
    const sections: string[] = [];

    if (this.state.reflectionSummary.trim()) {
      sections.push(
        `## Session Reflection\n${this.state.reflectionSummary.trim()}`
      );
    }

    if (this.state.observations.length > 0) {
      const lines = this.state.observations.map(formatObservationLine);
      sections.push(`## Session Observations\n${lines.join('\n')}`);
    }

    return sections.join('\n\n').trim();
  }

  /**
   * Build the full Observational Memory context prompt:
   * stable cacheable prefix + verbatim recent messages.
   */
  buildContextPrompt(options?: { includeRecentMessages?: boolean }): string {
    const includeRecent = options?.includeRecentMessages ?? true;
    const sections: string[] = [];

    const prefix = this.buildStablePrefix();
    if (prefix) {
      sections.push(prefix);
    }

    if (includeRecent && this.state.recentMessages.length > 0) {
      const recentBlock = this.state.recentMessages
        .map((m) => {
          const role = m.toolName ? `${m.role}(${m.toolName})` : m.role;
          return `[${role}] ${m.content}`;
        })
        .join('\n\n');
      sections.push(`## Recent Messages\n${recentBlock}`);
    }

    return sections.join('\n\n').trim();
  }

  /** Return a defensive snapshot of the current observational state. */
  getState(): ObservationalState {
    this.recomputeTokens();
    return {
      ...this.state,
      observations: this.state.observations.map((o) => ({
        ...o,
        ...(o.sourceMessageIds ? { sourceMessageIds: [...o.sourceMessageIds] } : {}),
        ...(o.tags ? { tags: [...o.tags] } : {}),
      })),
      recentMessages: this.state.recentMessages.map((m) => ({ ...m })),
    };
  }

  /** Persist state atomically to `<vault>/.memloom/observations/<sessionId>.json`. */
  async save(vaultPath?: string): Promise<string> {
    return this.enqueue(async () => {
      const root = vaultPath ?? this.vaultPath;
      if (!root) {
        throw new Error(
          'ObservationalMemory.save() requires a vaultPath (constructor option or argument).'
        );
      }
      const paths = resolveVaultPaths(root);
      const filePath = path.join(paths.observationsDir, `${this.sessionId}.json`);
      this.recomputeTokens();
      this.state.updatedAt = this.now().toISOString();
      await atomicWriteFile(filePath, `${JSON.stringify(this.state, null, 2)}\n`);
      return filePath;
    });
  }

  /**
   * Load persisted state from `<vault>/.memloom/observations/<sessionId>.json`.
   * Recovers cleanly (returning `false` with fresh empty state) if the file is missing or corrupted.
   */
  async load(vaultPath?: string): Promise<boolean> {
    return this.enqueue(async () => {
      const root = vaultPath ?? this.vaultPath;
      if (!root) {
        throw new Error(
          'ObservationalMemory.load() requires a vaultPath (constructor option or argument).'
        );
      }
      const paths = resolveVaultPaths(root);
      const filePath = path.join(paths.observationsDir, `${this.sessionId}.json`);
      try {
        const raw = await fs.readFile(filePath, 'utf8');
        let parsed: Partial<ObservationalState>;
        try {
          parsed = JSON.parse(raw) as Partial<ObservationalState>;
        } catch {
          // Corrupted JSON file: recover cleanly with fresh state
          this.resetToEmptyState();
          return false;
        }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          this.resetToEmptyState();
          return false;
        }
        const nowIso = this.now().toISOString();
        const sanitizedObs = sanitizeLoadedObservations(
          parsed.observations,
          nowIso
        );
        const sanitizedMsgs = sanitizeLoadedMessages(parsed.recentMessages);
        this.state = {
          sessionId: this.sessionId,
          reflectionSummary:
            typeof parsed.reflectionSummary === 'string'
              ? parsed.reflectionSummary
              : '',
          observations: sanitizedObs,
          recentMessages: sanitizedMsgs,
          observationTokens:
            typeof parsed.observationTokens === 'number' &&
            Number.isFinite(parsed.observationTokens)
              ? Math.max(0, parsed.observationTokens)
              : 0,
          recentMessageTokens:
            typeof parsed.recentMessageTokens === 'number' &&
            Number.isFinite(parsed.recentMessageTokens)
              ? Math.max(0, parsed.recentMessageTokens)
              : 0,
          totalObservedMessages:
            typeof parsed.totalObservedMessages === 'number' &&
            Number.isFinite(parsed.totalObservedMessages)
              ? Math.max(0, Math.floor(parsed.totalObservedMessages))
              : 0,
          reflectionCount:
            typeof parsed.reflectionCount === 'number' &&
            Number.isFinite(parsed.reflectionCount)
              ? Math.max(0, Math.floor(parsed.reflectionCount))
              : 0,
          createdAt:
            typeof parsed.createdAt === 'string' ? parsed.createdAt : nowIso,
          updatedAt:
            typeof parsed.updatedAt === 'string' ? parsed.updatedAt : nowIso,
        };
        this.recomputeTokens();
        return true;
      } catch (err: unknown) {
        if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
          return false;
        }
        throw err;
      }
    });
  }

  private resetToEmptyState(): void {
    const nowIso = this.now().toISOString();
    this.state = {
      sessionId: this.sessionId,
      reflectionSummary: '',
      observations: [],
      recentMessages: [],
      observationTokens: 0,
      recentMessageTokens: 0,
      totalObservedMessages: 0,
      reflectionCount: 0,
      createdAt: nowIso,
      updatedAt: nowIso,
    };
  }

  /** Convenience factory that creates an ObservationalMemory and loads saved state if present. */
  static async loadFromVault(
    vaultPath: string,
    sessionId: string,
    options?: Omit<ObservationalMemoryOptions, 'vaultPath'>
  ): Promise<ObservationalMemory> {
    const mem = new ObservationalMemory(sessionId, {
      ...options,
      vaultPath,
    });
    await mem.load(vaultPath);
    return mem;
  }

  /** List all persisted observational session IDs in `<vault>/.memloom/observations/`. */
  static async listSessions(vaultPath: string): Promise<string[]> {
    const paths = resolveVaultPaths(vaultPath);
    try {
      const entries = await fs.readdir(paths.observationsDir);
      return entries
        .filter((f) => f.endsWith('.json') && !f.startsWith('.'))
        .map((f) => f.slice(0, -'.json'.length))
        .sort();
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
        return [];
      }
      throw err;
    }
  }

  private async maybeCompress(): Promise<ObserveStepResult> {
    let observed = false;
    let reflected = false;

    if (this.state.recentMessageTokens >= this.observeThresholdTokens) {
      // Decide how many older messages to compress while preserving newest turns verbatim
      let compressCount = Math.max(
        0,
        this.state.recentMessages.length - this.keepRecentMessages
      );

      // Only override keepRecentMessages when a massive message or tool dump blows past the budget
      if (
        compressCount === 0 &&
        this.state.recentMessages.length > 0 &&
        (this.state.recentMessageTokens >= this.observeThresholdTokens * 2 ||
          this.state.recentMessages[0].role === 'tool')
      ) {
        compressCount = 1;
      }

      if (compressCount > 0) {
        const batch = this.state.recentMessages.splice(0, compressCount);
        const newItems = await this.observer.observe(batch);
        if (newItems.length > 0) {
          this.state.observations.push(...newItems);
        }
        this.state.totalObservedMessages += batch.length;
        observed = true;
        this.recomputeTokens();
      }
    }

    if (
      this.state.observationTokens >= this.reflectThresholdTokens &&
      this.state.observations.length > 1
    ) {
      await this.runReflector();
      reflected = true;
    }

    this.state.updatedAt = this.now().toISOString();
    return {
      observed,
      reflected,
      state: this.getState(),
    };
  }

  private async runReflector(): Promise<void> {
    const output = await this.reflector.reflect(
      this.state.reflectionSummary,
      this.state.observations
    );
    this.state.reflectionSummary = output.reflectionSummary;
    this.state.observations = output.retainedObservations;
    this.state.reflectionCount += 1;
    this.recomputeTokens();
  }

  private recomputeTokens(): void {
    this.state.recentMessageTokens = estimateMessagesTokens(
      this.state.recentMessages
    );
    this.state.observationTokens = estimateObservationsTokens(
      this.state.observations,
      this.state.reflectionSummary
    );
  }
}

function sanitizeLoadedObservations(
  raw: unknown,
  fallbackIso: string
): ObservationItem[] {
  if (!Array.isArray(raw)) return [];
  const out: ObservationItem[] = [];
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i];
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const summary = typeof rec.summary === 'string' ? rec.summary.trim() : '';
    if (!summary) continue;
    const priority =
      rec.priority === 'high' || rec.priority === 'medium' || rec.priority === 'low'
        ? rec.priority
        : 'medium';
    const timestamp =
      typeof rec.timestamp === 'string' && rec.timestamp.trim()
        ? rec.timestamp
        : fallbackIso;
    const id =
      typeof rec.id === 'string' && rec.id.trim() ? rec.id : `obs-recovered-${i}`;
    out.push({
      id,
      timestamp,
      priority,
      summary,
      ...(typeof rec.category === 'string'
        ? { category: rec.category as ObservationItem['category'] }
        : {}),
      ...(Array.isArray(rec.sourceMessageIds)
        ? {
            sourceMessageIds: rec.sourceMessageIds.filter(
              (s): s is string => typeof s === 'string'
            ),
          }
        : {}),
      ...(Array.isArray(rec.tags)
        ? { tags: rec.tags.filter((t): t is string => typeof t === 'string') }
        : {}),
    });
  }
  return out;
}

function sanitizeLoadedMessages(raw: unknown): ConversationMessage[] {
  if (!Array.isArray(raw)) return [];
  const validRoles = new Set(['user', 'assistant', 'system', 'tool']);
  const out: ConversationMessage[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    if (typeof rec.role !== 'string' || !validRoles.has(rec.role)) continue;
    if (typeof rec.content !== 'string') continue;
    out.push({
      role: rec.role as ConversationMessage['role'],
      content: rec.content,
      ...(typeof rec.id === 'string' ? { id: rec.id } : {}),
      ...(typeof rec.timestamp === 'string' ? { timestamp: rec.timestamp } : {}),
      ...(typeof rec.toolName === 'string' ? { toolName: rec.toolName } : {}),
    });
  }
  return out;
}

function formatObservationLine(item: ObservationItem): string {
  const datePart = (item.timestamp || '').replace('T', ' ').slice(0, 16);
  const prio = (item.priority || 'medium').toUpperCase();
  const cat = item.category ? `[${item.category}] ` : '';
  return `- [${datePart}] [${prio}] ${cat}${item.summary}`;
}

/**
 * Parse a JSONL transcript file into `ConversationMessage[]` including tool outputs
 * (unlike `parseJsonlConversation` which strips tool dumps for distillation).
 */
export function parseMessagesFromJsonl(rawText: string): ConversationMessage[] {
  const lines = rawText.replace(/\r\n/g, '\n').split('\n');
  const messages: ConversationMessage[] = [];

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].trim();
    if (!line) continue;

    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }

    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      continue;
    }
    const rec = parsed as Record<string, unknown>;
    const nested =
      rec.message && typeof rec.message === 'object' && !Array.isArray(rec.message)
        ? (rec.message as Record<string, unknown>)
        : undefined;

    const rawRole = String(
      rec.role ?? nested?.role ?? rec.type ?? ''
    ).toLowerCase();
    let role: ConversationMessage['role'] | null = null;
    if (rawRole === 'user' || rawRole === 'human') role = 'user';
    else if (rawRole === 'assistant' || rawRole === 'model' || rawRole === 'ai')
      role = 'assistant';
    else if (rawRole === 'system') role = 'system';
    else if (
      rawRole === 'tool' ||
      rawRole === 'tool_result' ||
      rawRole === 'tool_response' ||
      rawRole === 'function'
    )
      role = 'tool';

    if (!role) continue;

    const rawContent =
      nested?.content ?? rec.content ?? rec.text ?? rec.output ?? '';
    let content = '';
    if (typeof rawContent === 'string') {
      content = rawContent;
    } else if (Array.isArray(rawContent)) {
      content = rawContent
        .map((p) => {
          if (typeof p === 'string') return p;
          if (p && typeof p === 'object') {
            const pr = p as Record<string, unknown>;
            if (typeof pr.text === 'string') return pr.text;
            if (typeof pr.content === 'string') return pr.content;
          }
          return '';
        })
        .filter(Boolean)
        .join('\n');
    } else if (rawContent && typeof rawContent === 'object') {
      content = JSON.stringify(rawContent);
    }

    if (!content.trim()) continue;

    const timestamp =
      typeof rec.timestamp === 'string'
        ? rec.timestamp
        : typeof rec.createdAt === 'string'
          ? rec.createdAt
          : undefined;
    const toolName =
      typeof rec.toolName === 'string'
        ? rec.toolName
        : typeof rec.name === 'string'
          ? rec.name
          : typeof rec.tool === 'string'
            ? rec.tool
            : undefined;
    const id =
      typeof rec.id === 'string'
        ? rec.id
        : typeof rec.uuid === 'string'
          ? rec.uuid
          : `msg-${i + 1}`;

    messages.push({
      id,
      role,
      content,
      ...(timestamp ? { timestamp } : {}),
      ...(toolName ? { toolName } : {}),
    });
  }

  return messages;
}
