import { existsSync, promises as fs } from 'node:fs';
import os from 'node:os';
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

/** Container / workspace umbrella directory names that should not become project scopes themselves. */
const UMBRELLA_DIR_SEGMENTS = new Set([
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
  'tmp',
  'temp',
  'var',
  'etc',
  'opt',
  'root',
  'private',
  'monorepo',
]);

/** Common repo subdirectory names that must never be mistaken for project names. */
const IGNORED_SCOPE_PATH_SEGMENTS = new Set([
  ...UMBRELLA_DIR_SEGMENTS,
  'src',
  'lib',
  'dist',
  'build',
  'docs',
  'test',
  'tests',
  'scripts',
  'config',
  'node_modules',
  'app',
  'apps',
  'daemon',
  'server',
  'client',
  'web',
  'ui',
  'api',
  'cmd',
  'pkg',
  'internal',
  'packages',
  'modules',
  'components',
  'services',
  'hooks',
  'plugins',
  'bin',
  'tools',
  'migrations',
  'deploy',
  'k8s',
  'helm',
  'charts',
  'infra',
  'terraform',
  'ci',
  'workflows',
  'entries',
  'wiki',
  'memories',
  'inbox',
  'sources',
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
 * Walk upward from `fsPath` (when it or an ancestor exists on disk) to locate the nearest
 * `.git` root directory and infer `project:<repo>` accurately (e.g. `/devops/agy-pet/daemon`
 * -> `project:agy-pet`, NEVER `project:daemon`).
 */
export function inferScopeFromPath(fsPath: string): string | null {
  if (!fsPath || typeof fsPath !== 'string') return null;
  const cleaned = fsPath.trim().replace(/^file:\/\//i, '').replace(/\\/g, '/');
  if (!cleaned) return null;

  const homeDir = path.resolve(os.homedir());
  let candidate = path.isAbsolute(cleaned) ? path.resolve(cleaned) : null;

  // Walk upward on disk looking for `.git` if the path (or an ancestor inside filesystem) exists
  if (candidate) {
    const originalSegments = candidate.split(path.sep).filter(Boolean);
    let cur = candidate;
    let depth = 0;
    while (depth < 16) {
      depth += 1;
      if (cur === homeDir || cur === path.dirname(cur)) {
        break;
      }
      try {
        if (existsSync(path.join(cur, '.git'))) {
          const base = path.basename(cur);
          // If `.git` is on an umbrella monorepo (e.g. monorepo), pick the first sub-project directory beneath it
          if (UMBRELLA_DIR_SEGMENTS.has(base.toLowerCase())) {
            const rootSegs = cur.split(path.sep).filter(Boolean);
            const nextChild = originalSegments[rootSegs.length];
            if (nextChild && !nextChild.includes('.')) {
              const childScope = normalizeDetectedProjectScope(nextChild);
              if (childScope) return childScope;
            }
          }
          const rootScope = normalizeDetectedProjectScope(base);
          if (rootScope) return rootScope;
          break;
        }
      } catch {
        // Ignore fs permission errors and fall back to lexical path parsing
        break;
      }
      cur = path.dirname(cur);
    }
  }

  // Lexical fallback when path does not exist on disk (e.g. synthetic or remote paths):
  // Match `/<workspace-root>/<repo>[/<sub-project>]` preferring `<repo>` FIRST unless `<repo>` is an umbrella dir!
  const workspaceMatch = cleaned.match(
    /(?:\/(?:workspace|workspaces|projects|repos|devops|code)\/)([a-zA-Z0-9._-]{2,40})(?:\/([a-zA-Z0-9._-]{2,40}))?/i
  );
  if (workspaceMatch) {
    const seg1Raw = workspaceMatch[1];
    const seg2Raw = workspaceMatch[2];
    if (seg1Raw && !seg1Raw.includes('.')) {
      const seg1Scope = normalizeDetectedProjectScope(seg1Raw);
      if (seg1Scope) return seg1Scope;
    }
    if (seg2Raw && !seg2Raw.includes('.')) {
      const seg2Scope = normalizeDetectedProjectScope(seg2Raw);
      if (seg2Scope) return seg2Scope;
    }
  }

  return null;
}

/**
 * Detect whether a memory's own text/anchors explicitly cite a single concrete
 * `project:<slug>`, GitHub/GitLab repository URL, or concrete workspace/repo path
 * (walking upward to `.git` root when the path exists on disk).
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

  // 1. Check absolute filesystem paths on disk first via `.git` root walk
  const absPathMatches = normalizedText.matchAll(
    /(?:^|[\s(`"'])(?:file:\/\/)?(\/[a-zA-Z0-9._@~-]+(?:\/[a-zA-Z0-9._@~-]+)+)/g
  );
  for (const m of absPathMatches) {
    const candidatePath = m[1]?.replace(/[.,;:!?)}\]]+$/, '');
    if (!candidatePath) continue;
    const scope = inferScopeFromPath(candidatePath);
    if (scope) return scope;
  }

  // 2. Check workspace/repo path patterns (including Windows drive paths normalized to `/`)
  const pathMatches = normalizedText.matchAll(
    /(?:\/(?:workspace|workspaces|projects|repos|devops|code)\/)([a-zA-Z0-9._-]{2,40})(?:\/([a-zA-Z0-9._-]{2,40}))?/gi
  );
  for (const m of pathMatches) {
    const seg1 =
      m[1] && !m[1].includes('.') ? normalizeDetectedProjectScope(m[1]) : null;
    if (seg1) return seg1;
    const seg2 =
      m[2] && !m[2].includes('.') ? normalizeDetectedProjectScope(m[2]) : null;
    if (seg2) return seg2;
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

/**
 * Select a priority-ranked incremental Dream batch capped to `maxBatchSize`,
 * supporting a round-robin `lastScannedId` cursor across Priority-3 steady-state entries
 * so memories beyond the top-50 `updatedAt DESC` window are scanned evenly across runs.
 */
export function selectIncrementalBatch(
  entries: MemoryEntry[],
  opts: {
    maxBatchSize: number;
    nowMs: number;
    nowIso: string;
    inboxMaxAgeDays: number;
    lastDreamAtMs?: number;
    allowedMemoryIds?: string[];
    lastScannedId?: string;
  }
): {
  batch: MemoryEntry[];
  totalEligible: number;
  batchCapped: boolean;
  nextLastScannedId?: string;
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

  const highPriority: Array<{ entry: MemoryEntry; priority: number }> = [];
  const steadyPool: MemoryEntry[] = [];

  for (const entry of eligible) {
    if (entry.needsReview === true) {
      highPriority.push({ entry, priority: 0 });
    } else if (
      getExpirationReason(entry, opts.nowMs, opts.nowIso, opts.inboxMaxAgeDays) !==
      null
    ) {
      highPriority.push({ entry, priority: 1 });
    } else if (
      opts.lastDreamAtMs !== undefined &&
      Number.isFinite(opts.lastDreamAtMs)
    ) {
      const updatedMs = Date.parse(entry.updatedAt || entry.createdAt);
      if (Number.isFinite(updatedMs) && updatedMs > opts.lastDreamAtMs) {
        highPriority.push({ entry, priority: 2 });
      } else {
        steadyPool.push(entry);
      }
    } else {
      steadyPool.push(entry);
    }
  }

  highPriority.sort((a, b) => {
    if (a.priority !== b.priority) return a.priority - b.priority;
    const updCmp = b.entry.updatedAt.localeCompare(a.entry.updatedAt);
    if (updCmp !== 0) return updCmp;
    return a.entry.id.localeCompare(b.entry.id);
  });

  // Sort steady-state pool by ID ASC and rotate strictly after `lastScannedId`
  steadyPool.sort((a, b) => a.id.localeCompare(b.id));
  let orderedSteady = steadyPool;
  const cursorId = opts.lastScannedId?.trim();
  if (cursorId && steadyPool.length > 0) {
    const startIdx = steadyPool.findIndex((e) => e.id.localeCompare(cursorId) > 0);
    if (startIdx > 0) {
      orderedSteady = [
        ...steadyPool.slice(startIdx),
        ...steadyPool.slice(0, startIdx),
      ];
    }
  }

  const combined: Array<{ entry: MemoryEntry; isSteady: boolean }> = [
    ...highPriority.map((r) => ({ entry: r.entry, isSteady: false })),
    ...orderedSteady.map((entry) => ({ entry, isSteady: true })),
  ];

  const cap = Math.max(1, Math.floor(opts.maxBatchSize));
  const batchCapped = combined.length > cap;
  const selected = combined.slice(0, cap);
  const batch = selected.map((r) => r.entry);

  let nextLastScannedId = cursorId || undefined;
  for (let i = selected.length - 1; i >= 0; i--) {
    if (selected[i]!.isSteady) {
      nextLastScannedId = selected[i]!.entry.id;
      break;
    }
  }

  return {
    batch,
    totalEligible: combined.length,
    batchCapped,
    ...(nextLastScannedId ? { nextLastScannedId } : {}),
  };
}
