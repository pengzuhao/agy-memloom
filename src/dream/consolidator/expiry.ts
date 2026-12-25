import { promises as fs } from 'node:fs';
import path from 'node:path';
import {
  DEFAULT_WORKING_TTL_DAYS,
  resolveVaultPaths,
} from '../../config.js';
import {
  isDecayExempt,
  type MemoryEntry,
  type MemoryType,
} from '../../types.js';

export const MS_PER_DAY = 86_400_000;
export const MAX_SCOPE_REVIEW_CANDIDATES = 10;

export const SCOPE_PROMOTION_TYPES = new Set<MemoryType>([
  'preference',
  'rule',
  'lesson',
  'postmortem',
]);

const IGNORED_SCOPE_PATH_SEGMENTS = new Set([
  'users',
  'home',
  'desktop',
  'documents',
  'downloads',
  'workspace',
  'workspaces',
  'projects',
  'project',
  'repos',
  'repo',
  'devops',
  'code',
  'src',
  'lib',
  'dist',
  'build',
  'docs',
  'test',
  'tests',
  'scripts',
  'config',
  'tmp',
  'temp',
  'var',
  'etc',
  'opt',
  'root',
  'private',
  'node_modules',
  'mymacs',
]);

export function normalizeDetectedProjectScope(raw: string): string | null {
  const clean = raw
    .trim()
    .toLowerCase()
    .replace(/\.git$/i, '')
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[._-]+|[._-]+$/g, '');
  if (
    !clean ||
    clean.length < 2 ||
    clean.length > 40 ||
    IGNORED_SCOPE_PATH_SEGMENTS.has(clean) ||
    /^\d+$/.test(clean)
  ) {
    return null;
  }
  return `project:${clean}`;
}

/**
 * Detect whether a memory's own text/anchors explicitly cite a single concrete
 * `project:<slug>`, GitHub/GitLab repository URL, or concrete workspace/repo path.
 */
export function detectConcreteProjectScopeInText(text: string): string | null {
  const normalizedText = text.replace(/\\/g, '/');

  const explicitMatch = normalizedText.match(
    /\bproject:([a-zA-Z0-9][a-zA-Z0-9._-]{1,36})\b/i
  );
  if (explicitMatch?.[1]) {
    const scope = normalizeDetectedProjectScope(explicitMatch[1]);
    if (scope) return scope;
  }

  const repoUrlMatch = normalizedText.match(
    /https?:\/\/(?:github\.com|gitlab\.com)\/[a-zA-Z0-9_.-]+\/([a-zA-Z0-9._-]{2,40})/i
  );
  if (repoUrlMatch?.[1]) {
    const scope = normalizeDetectedProjectScope(repoUrlMatch[1]);
    if (scope) return scope;
  }

  const pathMatches = normalizedText.matchAll(
    /(?:\/(?:workspace|workspaces|projects|repos|devops|code)\/)([a-zA-Z0-9._-]{2,40})(?:\/([a-zA-Z0-9._-]{2,40}))?/gi
  );
  for (const m of pathMatches) {
    const seg2 =
      m[2] && !m[2].includes('.') ? normalizeDetectedProjectScope(m[2]) : null;
    if (seg2) return seg2;
    const seg1 =
      m[1] && !m[1].includes('.') ? normalizeDetectedProjectScope(m[1]) : null;
    if (seg1) return seg1;
  }

  return null;
}

/**
 * Count ONLY incremental new inbox Markdown files (`mtimeMs > sinceMs`) so
 * stagnant untouched inbox entries never trigger an infinite ghost loop.
 */
export async function countNewInboxMarkdownFilesSince(
  vaultRoot: string,
  sinceMs?: number
): Promise<number> {
  const paths = resolveVaultPaths(vaultRoot);
  let count = 0;
  const hasSince = typeof sinceMs === 'number' && Number.isFinite(sinceMs);
  const stack = [paths.inboxDir];
  while (stack.length > 0) {
    const dir = stack.pop()!;
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.') || entry.name.endsWith('.tmp')) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
      } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.md')) {
        if (!hasSince) {
          count += 1;
        } else {
          try {
            const st = await fs.stat(full);
            if (st.mtimeMs > sinceMs) {
              count += 1;
            }
          } catch {
            // Ignore disappearing file
          }
        }
      }
    }
  }
  return count;
}

/**
 * Determine whether an inbox or working-TTL memory is expired and eligible for
 * automatic archival during Dream consolidation.
 * Pinned memories and decay-exempt active memories (`rule`/`preference`/`postmortem`)
 * are strictly immune to automatic expiration.
 */
export function getExpirationReason(
  entry: MemoryEntry,
  nowMs: number,
  nowIso: string,
  inboxMaxAgeDays: number
): string | null {
  if (entry.pinned === true) {
    return null;
  }

  if (entry.status === 'inbox') {
    if (entry.expiresAt) {
      const expMs = Date.parse(entry.expiresAt);
      if (Number.isFinite(expMs) && expMs <= nowMs) {
        return `Inbox item expired (expiresAt ${entry.expiresAt} <= ${nowIso})`;
      }
      return null;
    }
    const refMs = Date.parse(entry.updatedAt || entry.createdAt);
    if (Number.isFinite(refMs)) {
      const ageDays = (nowMs - refMs) / MS_PER_DAY;
      if (ageDays >= inboxMaxAgeDays) {
        return `Uncorroborated inbox item aged ${Math.floor(ageDays)}d >= ${inboxMaxAgeDays}d threshold`;
      }
    }
    return null;
  }

  if (entry.status === 'active') {
    if (isDecayExempt(entry)) {
      return null;
    }
    if (entry.expiresAt) {
      const expMs = Date.parse(entry.expiresAt);
      if (Number.isFinite(expMs) && expMs <= nowMs) {
        return `${entry.type === 'working' ? 'Working context' : 'Temporary'} memory TTL expired (expiresAt ${entry.expiresAt} <= ${nowIso})`;
      }
      return null;
    }
    if (entry.type === 'working') {
      const refMs = Date.parse(entry.updatedAt || entry.createdAt);
      if (Number.isFinite(refMs)) {
        const ageDays = (nowMs - refMs) / MS_PER_DAY;
        if (ageDays >= DEFAULT_WORKING_TTL_DAYS) {
          return `Working context memory aged ${Math.floor(ageDays)}d >= ${DEFAULT_WORKING_TTL_DAYS}d TTL`;
        }
      }
    }
  }

  return null;
}

/** Select a priority-ranked incremental Dream batch capped to `maxBatchSize`. */
export function selectIncrementalBatch(
  entries: MemoryEntry[],
  opts: {
    maxBatchSize: number;
    nowMs: number;
    nowIso: string;
    inboxMaxAgeDays: number;
    lastDreamAtMs?: number;
    allowedMemoryIds?: string[];
  }
): {
  batch: MemoryEntry[];
  totalEligible: number;
  batchCapped: boolean;
} {
  const allowedSet =
    Array.isArray(opts.allowedMemoryIds) && opts.allowedMemoryIds.length > 0
      ? new Set(opts.allowedMemoryIds.map((id) => id.trim()).filter(Boolean))
      : null;

  const eligible = entries.filter(
    (e) =>
      (e.status === 'active' || e.status === 'inbox') &&
      (!allowedSet || allowedSet.has(e.id))
  );

  const ranked = eligible.map((entry) => {
    let priority = 3;
    if (entry.needsReview === true) {
      priority = 0;
    } else if (
      getExpirationReason(entry, opts.nowMs, opts.nowIso, opts.inboxMaxAgeDays) !==
      null
    ) {
      priority = 1;
    } else if (
      opts.lastDreamAtMs !== undefined &&
      Number.isFinite(opts.lastDreamAtMs)
    ) {
      const updatedMs = Date.parse(entry.updatedAt || entry.createdAt);
      if (Number.isFinite(updatedMs) && updatedMs > opts.lastDreamAtMs) {
        priority = 2;
      }
    }
    return { entry, priority };
  });

  ranked.sort((a, b) => {
    if (a.priority !== b.priority) return a.priority - b.priority;
    const updCmp = b.entry.updatedAt.localeCompare(a.entry.updatedAt);
    if (updCmp !== 0) return updCmp;
    return a.entry.id.localeCompare(b.entry.id);
  });

  const cap = Math.max(1, Math.floor(opts.maxBatchSize));
  const batchCapped = ranked.length > cap;
  const batch = ranked.slice(0, cap).map((r) => r.entry);

  return {
    batch,
    totalEligible: ranked.length,
    batchCapped,
  };
}
