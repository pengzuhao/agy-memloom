import { promises as fs } from 'node:fs';
import path from 'node:path';
import { resolveVaultPaths } from '../config.js';
import type {
  DreamAuditChange,
  DreamAuditChangeKind,
  DreamAuditRunDetail,
  DreamAuditSnapshot,
  DreamRunRecord,
  MemoryEntry,
} from '../types.js';
import { Vault, atomicWriteFile, resolveSafeVaultPath } from '../vault/index.js';
import { loadDreamHistory } from './state.js';

export const DEFAULT_MAX_DREAM_AUDIT_RUNS = 30;

const DREAM_AUDIT_RUN_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;

const VALID_CHANGE_KINDS = new Set<DreamAuditChangeKind>([
  'added',
  'merged',
  'superseded',
  'archived',
  'cleaned',
  'wiki',
]);

const VALID_RUN_MODES = new Set<DreamAuditRunDetail['mode']>([
  'helium',
  'rule',
  'llm',
  'triage',
]);

function toNonNegativeInt(value: unknown, fallback = 0): number {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
    return Math.floor(value);
  }
  return fallback;
}

function optionalTrimmedString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/** Validate a Dream audit runId strictly to prevent path traversal attacks. */
export function assertValidDreamRunId(rawRunId: string): string {
  const trimmed = typeof rawRunId === 'string' ? rawRunId.trim() : '';
  if (
    !trimmed ||
    trimmed.includes('\0') ||
    trimmed.includes('..') ||
    trimmed.includes('/') ||
    trimmed.includes('\\') ||
    !DREAM_AUDIT_RUN_ID_RE.test(trimmed)
  ) {
    throw new Error(
      `Invalid Dream runId "${trimmed}": must match ^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$ without path separators or "..".`
    );
  }
  return trimmed;
}

export function resolveDreamRunsDir(vaultPath: string): string {
  const paths = resolveVaultPaths(vaultPath);
  return paths.dreamRunsDir ?? path.join(paths.metaDir, 'dream-runs');
}

export function resolveDreamAuditRunPath(vaultPath: string, runId: string): string {
  const safeRunId = assertValidDreamRunId(runId);
  const runsDir = resolveDreamRunsDir(vaultPath);
  const target = resolveSafeVaultPath(
    vaultPath,
    path.posix.join('.memloom', 'dream-runs', `${safeRunId}.json`)
  );
  const rel = path.relative(runsDir, target);
  if (rel.startsWith('..') || path.isAbsolute(rel) || rel !== `${safeRunId}.json`) {
    throw new Error(`Path traversal blocked for Dream runId "${safeRunId}".`);
  }
  return target;
}

export function sanitizeDreamAuditSnapshot(
  raw: unknown,
  fallback?: Partial<DreamAuditSnapshot>
): DreamAuditSnapshot {
  const obj =
    raw && typeof raw === 'object' && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : {};
  return {
    active: toNonNegativeInt(obj.active, fallback?.active ?? 0),
    archived: toNonNegativeInt(obj.archived, fallback?.archived ?? 0),
    superseded: toNonNegativeInt(obj.superseded, fallback?.superseded ?? 0),
    inbox: toNonNegativeInt(obj.inbox, fallback?.inbox ?? 0),
    wikiPages: toNonNegativeInt(obj.wikiPages, fallback?.wikiPages ?? 0),
    memoryMdLines: toNonNegativeInt(obj.memoryMdLines, fallback?.memoryMdLines ?? 0),
    memoryMdBytes: toNonNegativeInt(obj.memoryMdBytes, fallback?.memoryMdBytes ?? 0),
  };
}

export function mergeDreamAuditSnapshot(
  base: DreamAuditSnapshot,
  override?: Partial<DreamAuditSnapshot>
): DreamAuditSnapshot {
  if (!override || typeof override !== 'object') {
    return { ...base };
  }
  return {
    active:
      override.active !== undefined
        ? toNonNegativeInt(override.active, base.active)
        : base.active,
    archived:
      override.archived !== undefined
        ? toNonNegativeInt(override.archived, base.archived)
        : base.archived,
    superseded:
      override.superseded !== undefined
        ? toNonNegativeInt(override.superseded, base.superseded)
        : base.superseded,
    inbox:
      override.inbox !== undefined
        ? toNonNegativeInt(override.inbox, base.inbox)
        : base.inbox,
    wikiPages:
      override.wikiPages !== undefined
        ? toNonNegativeInt(override.wikiPages, base.wikiPages)
        : base.wikiPages,
    memoryMdLines:
      override.memoryMdLines !== undefined
        ? toNonNegativeInt(override.memoryMdLines, base.memoryMdLines)
        : base.memoryMdLines,
    memoryMdBytes:
      override.memoryMdBytes !== undefined
        ? toNonNegativeInt(override.memoryMdBytes, base.memoryMdBytes)
        : base.memoryMdBytes,
  };
}

export function sanitizeDreamAuditChange(
  raw: unknown,
  fallbackId: string
): DreamAuditChange | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return null;
  }
  const obj = raw as Record<string, unknown>;
  const kind =
    typeof obj.kind === 'string' &&
    VALID_CHANGE_KINDS.has(obj.kind as DreamAuditChangeKind)
      ? (obj.kind as DreamAuditChangeKind)
      : null;
  if (!kind) {
    return null;
  }

  const id = optionalTrimmedString(obj.id) ?? fallbackId;
  const change: DreamAuditChange = { id, kind };

  const scope = optionalTrimmedString(obj.scope);
  if (scope) change.scope = scope;
  const targetId = optionalTrimmedString(obj.targetId);
  if (targetId) change.targetId = targetId;
  const sourceId = optionalTrimmedString(obj.sourceId);
  if (sourceId) change.sourceId = sourceId;
  const oldId = optionalTrimmedString(obj.oldId);
  if (oldId) change.oldId = oldId;
  const newId = optionalTrimmedString(obj.newId);
  if (newId) change.newId = newId;
  const reason = optionalTrimmedString(obj.reason);
  if (reason) change.reason = reason;
  const beforeTitle = optionalTrimmedString(obj.beforeTitle);
  if (beforeTitle) change.beforeTitle = beforeTitle;
  const afterTitle = optionalTrimmedString(obj.afterTitle);
  if (afterTitle) change.afterTitle = afterTitle;
  const beforeSummary = optionalTrimmedString(obj.beforeSummary);
  if (beforeSummary) change.beforeSummary = beforeSummary;
  const afterSummary = optionalTrimmedString(obj.afterSummary);
  if (afterSummary) change.afterSummary = afterSummary;
  if (typeof obj.restored === 'boolean') {
    change.restored = obj.restored;
  }
  const restoredAt = optionalTrimmedString(obj.restoredAt);
  if (restoredAt && change.restored) {
    change.restoredAt = restoredAt;
  }

  return change;
}

export function sanitizeDreamAuditRunDetail(
  raw: unknown
): DreamAuditRunDetail | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return null;
  }
  const obj = raw as Record<string, unknown>;
  const rawRunId = optionalTrimmedString(obj.runId);
  const ranAt = optionalTrimmedString(obj.ranAt);
  if (!rawRunId || !ranAt) {
    return null;
  }

  let runId: string;
  try {
    runId = assertValidDreamRunId(rawRunId);
  } catch {
    return null;
  }

  const mode =
    typeof obj.mode === 'string' &&
    VALID_RUN_MODES.has(obj.mode as DreamAuditRunDetail['mode'])
      ? (obj.mode as DreamAuditRunDetail['mode'])
      : 'rule';
  const trigger: 'auto' | 'manual' = obj.trigger === 'auto' ? 'auto' : 'manual';
  const model = optionalTrimmedString(obj.model) ?? 'local-rules';
  const summary = typeof obj.summary === 'string' ? obj.summary.trim() : '';

  const estimatedInputTokens = toNonNegativeInt(obj.estimatedInputTokens, 0);
  const estimatedOutputTokens = toNonNegativeInt(obj.estimatedOutputTokens, 0);
  const estimatedTotalTokens =
    obj.estimatedTotalTokens !== undefined
      ? toNonNegativeInt(
          obj.estimatedTotalTokens,
          estimatedInputTokens + estimatedOutputTokens
        )
      : estimatedInputTokens + estimatedOutputTokens;

  const rawChanges = Array.isArray(obj.changes) ? obj.changes : [];
  const changes: DreamAuditChange[] = [];
  const seenIds = new Set<string>();
  for (let i = 0; i < rawChanges.length; i++) {
    const sanitized = sanitizeDreamAuditChange(rawChanges[i], `chg-${i + 1}`);
    if (!sanitized) continue;
    if (seenIds.has(sanitized.id)) {
      let suffix = changes.length + 1;
      while (seenIds.has(`chg-${suffix}`)) suffix += 1;
      sanitized.id = `chg-${suffix}`;
    }
    seenIds.add(sanitized.id);
    changes.push(sanitized);
  }

  const rawCounts =
    obj.counts && typeof obj.counts === 'object' && !Array.isArray(obj.counts)
      ? (obj.counts as Record<string, unknown>)
      : {};

  const counts = {
    added: toNonNegativeInt(
      rawCounts.added,
      changes.filter((c) => c.kind === 'added').length
    ),
    merged: toNonNegativeInt(
      rawCounts.merged,
      changes.filter((c) => c.kind === 'merged').length
    ),
    superseded: toNonNegativeInt(
      rawCounts.superseded,
      changes.filter((c) => c.kind === 'superseded').length
    ),
    archived: toNonNegativeInt(
      rawCounts.archived,
      changes.filter((c) => c.kind === 'archived').length
    ),
    cleaned: toNonNegativeInt(
      rawCounts.cleaned,
      changes.filter((c) => c.kind === 'cleaned').length
    ),
    wiki: toNonNegativeInt(
      rawCounts.wiki,
      changes.filter((c) => c.kind === 'wiki').length
    ),
  };

  const detail: DreamAuditRunDetail = {
    runId,
    ranAt,
    mode,
    model,
    trigger,
    summary,
    ...(obj.durationMs !== undefined
      ? { durationMs: toNonNegativeInt(obj.durationMs, 0) }
      : {}),
    estimatedInputTokens,
    estimatedOutputTokens,
    estimatedTotalTokens,
    toolCalls: toNonNegativeInt(obj.toolCalls, 0),
    before: sanitizeDreamAuditSnapshot(obj.before),
    after: sanitizeDreamAuditSnapshot(obj.after),
    counts,
    changes,
  };

  return detail;
}

async function countWikiMarkdownPages(wikiDir: string): Promise<number> {
  try {
    const entries = await fs.readdir(wikiDir, { withFileTypes: true });
    return entries.filter(
      (e) => e.isFile() && e.name.endsWith('.md') && !e.name.startsWith('.')
    ).length;
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return 0;
    }
    throw err;
  }
}

async function measureMemoryMd(
  memoryMdFile: string
): Promise<{ lines: number; bytes: number }> {
  try {
    const content = await fs.readFile(memoryMdFile, 'utf8');
    const trimmed = content.replace(/\r?\n$/, '');
    const lines = trimmed ? trimmed.split(/\r?\n/).length : 0;
    const bytes = Buffer.byteLength(content, 'utf8');
    return { lines, bytes };
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return { lines: 0, bytes: 0 };
    }
    throw err;
  }
}

/** Capture a consistent `DreamAuditSnapshot` of the current vault state on disk. */
export async function captureDreamAuditSnapshot(
  vaultOrPath: Vault | string,
  options?: {
    entries?: MemoryEntry[];
    wikiPages?: number;
    memoryMdLines?: number;
    memoryMdBytes?: number;
  }
): Promise<DreamAuditSnapshot> {
  const vault =
    typeof vaultOrPath === 'string' ? new Vault(vaultOrPath) : vaultOrPath;
  const paths = resolveVaultPaths(vault.root);

  const [entries, wikiPages, memMd] = await Promise.all([
    options?.entries
      ? Promise.resolve(options.entries)
      : vault.scanAll().then((s) => s.entries),
    options?.wikiPages !== undefined
      ? Promise.resolve(toNonNegativeInt(options.wikiPages, 0))
      : countWikiMarkdownPages(paths.wikiDir),
    options?.memoryMdLines !== undefined && options?.memoryMdBytes !== undefined
      ? Promise.resolve({
          lines: toNonNegativeInt(options.memoryMdLines, 0),
          bytes: toNonNegativeInt(options.memoryMdBytes, 0),
        })
      : measureMemoryMd(paths.memoryMdFile),
  ]);

  let active = 0;
  let archived = 0;
  let superseded = 0;
  let inbox = 0;
  for (const entry of entries) {
    if (entry.status === 'active') active += 1;
    else if (entry.status === 'archived') archived += 1;
    else if (entry.status === 'superseded') superseded += 1;
    else if (entry.status === 'inbox') inbox += 1;
  }

  return {
    active,
    archived,
    superseded,
    inbox,
    wikiPages,
    memoryMdLines: memMd.lines,
    memoryMdBytes: memMd.bytes,
  };
}

/**
 * Prune `<vault>/.memloom/dream-runs/*.json` keeping the newest `maxRuns` files
 * ordered by `ranAt` (fallback file mtime) and never deleting `keepRunId`.
 */
export async function pruneDreamAuditRuns(
  vaultPath: string,
  maxRuns = DEFAULT_MAX_DREAM_AUDIT_RUNS,
  keepRunId?: string
): Promise<string[]> {
  const runsDir = resolveDreamRunsDir(vaultPath);
  const cap = Math.max(1, Math.floor(maxRuns));

  let dirents;
  try {
    dirents = await fs.readdir(runsDir, { withFileTypes: true });
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return [];
    }
    throw err;
  }

  const jsonFiles = dirents
    .filter((d) => d.isFile() && d.name.endsWith('.json') && !d.name.startsWith('.'))
    .map((d) => d.name);

  if (jsonFiles.length <= cap) {
    return [];
  }

  const metadata = await Promise.all(
    jsonFiles.map(async (fileName) => {
      const fullPath = path.join(runsDir, fileName);
      const runId = fileName.slice(0, -5);
      let sortMs = 0;
      let ranAtStr = '';
      try {
        const [raw, stat] = await Promise.all([
          fs.readFile(fullPath, 'utf8'),
          fs.stat(fullPath),
        ]);
        sortMs = stat.mtimeMs;
        try {
          const parsed = JSON.parse(raw) as { ranAt?: unknown };
          if (typeof parsed?.ranAt === 'string' && parsed.ranAt.trim()) {
            ranAtStr = parsed.ranAt.trim();
            const parsedMs = Date.parse(ranAtStr);
            if (Number.isFinite(parsedMs)) {
              sortMs = parsedMs;
            }
          }
        } catch {
          // Corrupt file falls back to mtimeMs
        }
      } catch {
        // Ignore racing disappearance
      }
      return { fileName, fullPath, runId, sortMs, ranAtStr };
    })
  );

  // Sort newest first; pin keepRunId ahead on ties
  metadata.sort((a, b) => {
    if (b.sortMs !== a.sortMs) return b.sortMs - a.sortMs;
    if (a.ranAtStr !== b.ranAtStr) return b.ranAtStr.localeCompare(a.ranAtStr);
    if (keepRunId && a.runId === keepRunId) return -1;
    if (keepRunId && b.runId === keepRunId) return 1;
    return b.fileName.localeCompare(a.fileName);
  });

  // Ensure keepRunId is in the kept slice if present
  let kept = metadata.slice(0, cap);
  let toDelete = metadata.slice(cap);
  if (keepRunId && toDelete.some((item) => item.runId === keepRunId)) {
    const pinned = toDelete.find((item) => item.runId === keepRunId)!;
    const evicted = kept[kept.length - 1];
    kept = [...kept.slice(0, cap - 1), pinned];
    toDelete = [...toDelete.filter((item) => item.runId !== keepRunId), evicted];
  }

  const removed: string[] = [];
  for (const item of toDelete) {
    try {
      await fs.unlink(item.fullPath);
      removed.push(item.runId);
    } catch {
      // Ignore already-deleted files
    }
  }
  return removed;
}

/**
 * Atomically persist `<vault>/.memloom/dream-runs/<runId>.json` and automatically
 * prune older audit files to retain the most recent `maxRuns` (default 30).
 */
export async function saveDreamAuditRun(
  vaultPath: string,
  detail: DreamAuditRunDetail,
  maxRuns = DEFAULT_MAX_DREAM_AUDIT_RUNS
): Promise<DreamAuditRunDetail> {
  const sanitized = sanitizeDreamAuditRunDetail(detail);
  if (!sanitized) {
    throw new Error(`Invalid DreamAuditRunDetail payload for runId "${detail?.runId ?? ''}".`);
  }
  const targetPath = resolveDreamAuditRunPath(vaultPath, sanitized.runId);
  await atomicWriteFile(targetPath, `${JSON.stringify(sanitized, null, 2)}\n`);
  await pruneDreamAuditRuns(vaultPath, maxRuns, sanitized.runId);
  return sanitized;
}

/** Load `<vault>/.memloom/dream-runs/<runId>.json` safely; returns null if absent or unreadable. */
export async function loadDreamAuditRun(
  vaultPath: string,
  runId: string
): Promise<DreamAuditRunDetail | null> {
  const targetPath = resolveDreamAuditRunPath(vaultPath, runId);
  try {
    const raw = await fs.readFile(targetPath, 'utf8');
    const parsed = JSON.parse(raw) as unknown;
    return sanitizeDreamAuditRunDetail(parsed);
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') {
      return null;
    }
    return null;
  }
}

/** Synthesize a complete fallback `DreamAuditRunDetail` from a legacy `DreamRunRecord`. */
export function synthesizeFallbackAuditDetail(
  record: DreamRunRecord
): DreamAuditRunDetail {
  const added = toNonNegativeInt(record.addedCount, 0);
  const merged = toNonNegativeInt(record.mergedCount, 0);
  const superseded = toNonNegativeInt(record.supersededCount, 0);
  const archived = toNonNegativeInt(record.archivedCount, 0);
  const cleaned = toNonNegativeInt(record.titlesCleanedCount, 0);
  const wiki = toNonNegativeInt(record.wikiPagesCount, 0);

  const beforeActive = toNonNegativeInt(
    record.beforeActive,
    record.scannedMemories
  );
  const afterActive =
    record.afterActive !== undefined
      ? toNonNegativeInt(record.afterActive, beforeActive)
      : Math.max(0, beforeActive + added - merged - superseded - archived);

  const before: DreamAuditSnapshot = {
    active: beforeActive,
    archived: 0,
    superseded: 0,
    inbox: 0,
    wikiPages: wiki,
    memoryMdLines: toNonNegativeInt(record.memoryMdLines, 0),
    memoryMdBytes: toNonNegativeInt(record.memoryMdBytes, 0),
  };

  const after: DreamAuditSnapshot = {
    active: afterActive,
    archived,
    superseded,
    inbox: 0,
    wikiPages: wiki,
    memoryMdLines: toNonNegativeInt(record.memoryMdLines, 0),
    memoryMdBytes: toNonNegativeInt(record.memoryMdBytes, 0),
  };

  return {
    runId: record.id,
    ranAt: record.ranAt,
    mode: record.mode,
    model: record.model,
    trigger: record.trigger,
    summary: record.summary,
    ...(record.durationMs !== undefined
      ? { durationMs: toNonNegativeInt(record.durationMs, 0) }
      : {}),
    estimatedInputTokens: toNonNegativeInt(record.estimatedInputTokens, 0),
    estimatedOutputTokens: toNonNegativeInt(record.estimatedOutputTokens, 0),
    estimatedTotalTokens: toNonNegativeInt(record.estimatedTotalTokens, 0),
    toolCalls: toNonNegativeInt(record.toolCalls, 0),
    before,
    after,
    counts: {
      added,
      merged,
      superseded,
      archived,
      cleaned,
      wiki,
    },
    changes: [],
  };
}

/**
 * Retrieve a run's `DreamAuditRunDetail`.
 * - Enforces strict path traversal protection on `runId`.
 * - If `<vault>/.memloom/dream-runs/<runId>.json` is missing or unreadable,
 *   synthesizes a `fallback: true` detail from `<vault>/.memloom/dream-history.json`.
 */
export async function getDreamAuditRunDetail(
  vaultPath: string,
  runId: string
): Promise<{ detail: DreamAuditRunDetail; fallback?: boolean } | null> {
  const safeRunId = assertValidDreamRunId(runId);
  const persisted = await loadDreamAuditRun(vaultPath, safeRunId);
  if (persisted) {
    return { detail: persisted };
  }

  const history = await loadDreamHistory(vaultPath, 100);
  const record = history.find((r) => r.id === safeRunId);
  if (record) {
    return {
      detail: synthesizeFallbackAuditDetail(record),
      fallback: true,
    };
  }
  return null;
}

/**
 * Persist updated `restored` / `restoredAt` (and optional captured `afterTitle`/`afterSummary`)
 * for a specific change inside `<vault>/.memloom/dream-runs/<runId>.json`.
 */
export async function updateDreamAuditChange(
  vaultPath: string,
  runId: string,
  changeId: string,
  patch: {
    restored: boolean;
    restoredAt?: string;
    afterTitle?: string;
    afterSummary?: string;
  }
): Promise<DreamAuditRunDetail | null> {
  const safeRunId = assertValidDreamRunId(runId);
  const existing = await loadDreamAuditRun(vaultPath, safeRunId);
  if (!existing) {
    return null;
  }

  const safeAfterTitle = optionalTrimmedString(patch.afterTitle);
  const safeAfterSummary = optionalTrimmedString(patch.afterSummary);
  let matched = false;
  const nextChanges = existing.changes.map((c) => {
    if (c.id !== changeId) return c;
    matched = true;
    const next: DreamAuditChange = {
      ...c,
      ...(safeAfterTitle !== undefined ? { afterTitle: safeAfterTitle } : {}),
      ...(safeAfterSummary !== undefined
        ? { afterSummary: safeAfterSummary }
        : {}),
      restored: patch.restored,
    };
    if (patch.restored) {
      next.restoredAt = patch.restoredAt ?? new Date().toISOString();
    } else {
      delete next.restoredAt;
    }
    return next;
  });

  if (!matched) {
    return null;
  }

  const updated: DreamAuditRunDetail = {
    ...existing,
    changes: nextChanges,
  };
  const targetPath = resolveDreamAuditRunPath(vaultPath, safeRunId);
  await atomicWriteFile(targetPath, `${JSON.stringify(updated, null, 2)}\n`);
  return updated;
}

/** List persisted audit run IDs currently stored under `<vault>/.memloom/dream-runs/`. */
export async function listDreamAuditRunIds(vaultPath: string): Promise<string[]> {
  const runsDir = resolveDreamRunsDir(vaultPath);
  try {
    const entries = await fs.readdir(runsDir, { withFileTypes: true });
    return entries
      .filter((e) => e.isFile() && e.name.endsWith('.json') && !e.name.startsWith('.'))
      .map((e) => e.name.slice(0, -5))
      .sort((a, b) => a.localeCompare(b));
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return [];
    }
    throw err;
  }
}
