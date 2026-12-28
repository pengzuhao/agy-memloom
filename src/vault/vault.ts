import crypto from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import {
  DEFAULT_INBOX_TTL_DAYS,
  DEFAULT_WORKING_TTL_DAYS,
  createDefaultConfig,
  loadVaultConfig,
  mergeVaultConfig,
  resolveVaultPaths,
  saveVaultConfig,
  vaultExists,
} from '../config.js';
import {
  FAST_PATH_MEMORY_TYPES,
  MEMORY_REVIEW_KINDS,
  MEMORY_STATUSES,
  MEMORY_TRUST_LEVELS,
  MEMORY_TYPES,
  type ApproveInboxOptions,
  type CreateMemoryInput,
  type ListMemoriesFilter,
  type MemoryEntry,
  type MemoryReviewKind,
  type MemoryStatus,
  type MemoryTrustLevel,
  type MemoryType,
  type MergeMemoryInput,
  type SupersedeMemoryInput,
  type SupersedeResult,
  type UpdateMemoryInput,
  type VaultConfig,
  type VaultScanResult,
  type VaultStats,
} from '../types.js';
import {
  extractBilingualKeywords,
  extractHardAnchors,
  normalizeAnchors,
  normalizeKeywords,
} from './extract.js';
import {
  clampConfidence,
  isMemoryExpired,
  isValidIsoTimestamp,
  normalizeResolvedConflictWith,
  normalizeTags,
  parseMemoryMarkdown,
  serializeMemoryMarkdown,
} from './markdown.js';
import {
  assertSafeVaultTarget,
  assertValidMemoryId,
  atomicWriteFile,
  buildMemoryRelativePath,
  generateMemoryId,
  toVaultRelativePosixPath,
} from './paths.js';
import {
  computeNormalizedBodySha256,
  isImmutableBodyMemory,
  stripPrivateAndRedactSecrets,
  stripPrivateBlocks,
  validatePostmortemQuality,
} from './quality.js';

const TYPE_SET = new Set<string>(MEMORY_TYPES);
const STATUS_SET = new Set<string>(MEMORY_STATUSES);
const TRUST_LEVEL_SET = new Set<string>(MEMORY_TRUST_LEVELS);
const REVIEW_KIND_SET = new Set<string>(MEMORY_REVIEW_KINDS);
const FAST_PATH_TYPE_SET = new Set<string>(FAST_PATH_MEMORY_TYPES);
const MS_PER_DAY = 86_400_000;

function assertValidIsoTimestamp(value: string, fieldName: string): string {
  const trimmed = value.trim();
  if (!isValidIsoTimestamp(trimmed)) {
    throw new Error(
      `Invalid ISO-8601 timestamp for "${fieldName}": "${value}".`
    );
  }
  return trimmed;
}

function resolveTtlExpiresAt(ttlDays: number, fromMs: number): string {
  if (typeof ttlDays !== 'number' || !Number.isFinite(ttlDays) || ttlDays <= 0) {
    throw new Error(
      `Invalid ttlDays "${String(ttlDays)}": must be a finite positive number.`
    );
  }
  return new Date(fromMs + ttlDays * MS_PER_DAY).toISOString();
}

function assertValidType(type: string): MemoryType {
  if (!TYPE_SET.has(type)) {
    throw new Error(
      `Invalid memory type "${type}". Expected one of: ${MEMORY_TYPES.join(', ')}`
    );
  }
  return type as MemoryType;
}

function assertValidStatus(status: string): MemoryStatus {
  if (!STATUS_SET.has(status)) {
    throw new Error(
      `Invalid memory status "${status}". Expected one of: ${MEMORY_STATUSES.join(', ')}`
    );
  }
  return status as MemoryStatus;
}

function assertValidTrustLevel(trustLevel: string): MemoryTrustLevel {
  if (!TRUST_LEVEL_SET.has(trustLevel)) {
    throw new Error(
      `Invalid memory trustLevel "${trustLevel}". Expected one of: ${MEMORY_TRUST_LEVELS.join(', ')}`
    );
  }
  return trustLevel as MemoryTrustLevel;
}

function assertValidReviewKind(reviewKind: string): MemoryReviewKind {
  if (!REVIEW_KIND_SET.has(reviewKind)) {
    throw new Error(
      `Invalid memory reviewKind "${reviewKind}". Expected one of: ${MEMORY_REVIEW_KINDS.join(', ')}`
    );
  }
  return reviewKind as MemoryReviewKind;
}

/**
 * Initialize a MemLoom vault directory structure (`memories/`, `inbox/`, `sources/`, `.memloom/`)
 * and create `.memloom/config.json` if it does not already exist. Idempotent.
 */
export async function initVault(
  vaultPath: string,
  overrides?: Partial<VaultConfig>
): Promise<VaultConfig> {
  const paths = resolveVaultPaths(vaultPath);
  await Promise.all([
    fs.mkdir(paths.memoriesDir, { recursive: true }),
    fs.mkdir(paths.inboxDir, { recursive: true }),
    fs.mkdir(paths.sourcesDir, { recursive: true }),
    fs.mkdir(paths.metaDir, { recursive: true }),
  ]);

  const exists = await vaultExists(paths.root);
  const current = exists
    ? await loadVaultConfig(paths.root)
    : createDefaultConfig(paths.root);

  const finalConfig = mergeVaultConfig(current, overrides);
  if (!exists || overrides) {
    await saveVaultConfig(paths.root, finalConfig);
  }
  return finalConfig;
}

async function readEntryFromRelativePath(
  vaultRoot: string,
  relativePath: string
): Promise<MemoryEntry | null> {
  const absPath = await assertSafeVaultTarget(vaultRoot, relativePath);
  try {
    const [raw, stat] = await Promise.all([
      fs.readFile(absPath, 'utf8'),
      fs.stat(absPath),
    ]);
    return parseMemoryMarkdown(raw, relativePath, stat.mtime.toISOString());
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return null;
    }
    throw err;
  }
}

async function collectMarkdownFiles(
  vaultRoot: string,
  dirPath: string,
  results: string[]
): Promise<void> {
  let entries;
  try {
    entries = await fs.readdir(dirPath, { withFileTypes: true });
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return;
    }
    throw err;
  }

  const resolvedRoot = await fs.realpath(vaultRoot).catch(() => path.resolve(vaultRoot));

  for (const dirent of entries) {
    // Skip dotfiles, hidden folders, and atomic write temp files
    if (dirent.name.startsWith('.') || dirent.name.endsWith('.tmp')) {
      continue;
    }
    const fullPath = path.join(dirPath, dirent.name);
    if (dirent.isSymbolicLink()) {
      // Protect against symlinks escaping the vault root
      const realTarget = await fs.realpath(fullPath).catch(() => null);
      if (!realTarget) continue;
      const rel = path.relative(resolvedRoot, realTarget);
      if (rel.startsWith('..') || path.isAbsolute(rel)) {
        continue;
      }
      const stat = await fs.stat(realTarget).catch(() => null);
      if (stat?.isDirectory()) {
        await collectMarkdownFiles(vaultRoot, fullPath, results);
      } else if (stat?.isFile() && dirent.name.endsWith('.md')) {
        results.push(fullPath);
      }
      continue;
    }

    if (dirent.isDirectory()) {
      await collectMarkdownFiles(vaultRoot, fullPath, results);
    } else if (dirent.isFile() && dirent.name.endsWith('.md')) {
      results.push(fullPath);
    }
  }
}

/**
 * Scan all Markdown memory files across `memories/`, `inbox/`, and `sources/`.
 * Malformed files are recorded in `errors` rather than aborting the scan.
 */
export async function scanAllVaultFiles(
  vaultPath: string
): Promise<VaultScanResult> {
  const paths = resolveVaultPaths(vaultPath);
  const absFiles: string[] = [];

  for (const dir of [paths.memoriesDir, paths.inboxDir, paths.sourcesDir]) {
    await collectMarkdownFiles(paths.root, dir, absFiles);
  }

  absFiles.sort();

  const entries: MemoryEntry[] = [];
  const errors: Array<{ filePath: string; message: string }> = [];

  for (const absFile of absFiles) {
    const relPath = toVaultRelativePosixPath(paths.root, absFile);
    try {
      const [raw, stat] = await Promise.all([
        fs.readFile(absFile, 'utf8'),
        fs.stat(absFile),
      ]);
      const entry = parseMemoryMarkdown(raw, relPath, stat.mtime.toISOString());
      entries.push(entry);
    } catch (err: unknown) {
      errors.push({
        filePath: relPath,
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return { entries, errors };
}

/** Look up a single memory by ID. Protects against path traversal. */
export async function getMemory(
  vaultPath: string,
  id: string
): Promise<MemoryEntry | null> {
  assertValidMemoryId(id);
  const paths = resolveVaultPaths(vaultPath);

  // Fast path: check canonical locations first
  const candidates = [
    `memories/${id}.md`,
    `inbox/${id}.md`,
    `sources/${id}.md`,
  ];
  for (const rel of candidates) {
    const entry = await readEntryFromRelativePath(paths.root, rel);
    if (entry && entry.id === id) {
      return entry;
    }
  }

  // Fallback: scan in case the file lives in a nested subfolder or has a custom filename
  const { entries } = await scanAllVaultFiles(paths.root);
  return entries.find((e) => e.id === id) ?? null;
}

/** Create and atomically persist a new Markdown memory file in the vault. */
export async function createMemory(
  vaultPath: string,
  input: CreateMemoryInput
): Promise<MemoryEntry> {
  const title = input.title?.trim();
  if (!title) {
    throw new Error('Memory title must be a non-empty string.');
  }
  if (typeof input.content !== 'string') {
    throw new Error('Memory content must be a string.');
  }

  const paths = resolveVaultPaths(vaultPath);
  const config = await loadVaultConfig(paths.root);

  const type = assertValidType(input.type ?? 'note');
  const explicitTrust =
    input.trustLevel !== undefined
      ? assertValidTrustLevel(input.trustLevel)
      : undefined;
  const isFastPath =
    input.verified === true || FAST_PATH_TYPE_SET.has(type);

  // Fast/slow intake routing:
  // - Explicit `status` always wins (unless postmortem quality gate auto-stages to inbox).
  // - Explicit `verified: false` (with omitted status) routes to slow-path `inbox` + `auto`.
  // - `verified: true` or fast-path types (`rule`/`preference`/`postmortem`, when not `untrusted`)
  //   default to `verified`; non-fast-path types default to `auto` unless explicitly verified.
  let status: MemoryStatus =
    input.status !== undefined
      ? assertValidStatus(input.status)
      : input.verified === false
        ? 'inbox'
        : 'active';

  let trustLevel: MemoryTrustLevel =
    explicitTrust !== undefined
      ? explicitTrust
      : input.verified === true
        ? 'verified'
        : input.verified === false || status === 'inbox'
          ? 'auto'
          : isFastPath
            ? 'verified'
            : 'auto';

  const verbatim = input.verbatim === true;
  const scope = (input.scope?.trim() || config.defaultScope || 'global');
  const tags = normalizeTags(input.tags);
  const confidence = clampConfidence(input.confidence, 1);

  const sanitizedBody = verbatim
    ? stripPrivateBlocks(input.content).content
    : stripPrivateAndRedactSecrets(input.content).content;
  const normalizedContent = sanitizedBody.replace(/\r\n/g, '\n').trimEnd();
  const checksum = computeNormalizedBodySha256(normalizedContent);

  const keywords =
    input.keywords !== undefined || input.aliases !== undefined
      ? normalizeKeywords(input.keywords, input.aliases)
      : extractBilingualKeywords(title, normalizedContent, tags);
  const anchors =
    input.anchors !== undefined
      ? normalizeAnchors(input.anchors)
      : extractHardAnchors(title, normalizedContent, { type });

  let needsReview = input.needsReview === true;
  let reviewKind =
    input.reviewKind !== undefined
      ? assertValidReviewKind(input.reviewKind)
      : undefined;
  let reviewReason = input.reviewReason?.trim() || undefined;
  let lintWarnings = Array.isArray(input.lintWarnings)
    ? input.lintWarnings.map((w) => w.replace(/[\r\n]+/g, ' ').trim()).filter(Boolean)
    : [];

  // Quality gate for non-verbatim postmortems: auto-stage incomplete entries to inbox
  if (type === 'postmortem' && !verbatim) {
    const quality = validatePostmortemQuality({
      title,
      content: normalizedContent,
      anchors,
      type,
    });
    if (!quality.ok) {
      if (status === 'active' || status === 'inbox') {
        status = 'inbox';
      }
      trustLevel = explicitTrust === 'untrusted' ? 'untrusted' : 'auto';
      needsReview = true;
      reviewKind = reviewKind ?? 'hygiene';
      reviewReason = reviewReason
        ? reviewReason.includes('schema-incomplete')
          ? reviewReason
          : `${reviewReason}; schema-incomplete`
        : 'schema-incomplete';
      lintWarnings = Array.from(new Set([...lintWarnings, ...quality.errors]));
    }
  }

  let id: string;
  if (input.id !== undefined) {
    assertValidMemoryId(input.id);
    const existing = await getMemory(paths.root, input.id);
    if (existing) {
      throw new Error(`Memory with ID "${input.id}" already exists at ${existing.filePath}.`);
    }
    id = input.id;
  } else {
    const candidateId = generateMemoryId(
      title,
      type,
      input.externalId ?? input.source?.ref
    );
    const existingWithId = await getMemory(paths.root, candidateId);
    id = existingWithId
      ? `${candidateId}-${crypto.randomBytes(2).toString('hex')}`
      : candidateId;
  }

  const now = new Date().toISOString();
  const nowMs = Date.parse(now);
  const relPath = buildMemoryRelativePath(id, status, type);
  const absPath = await assertSafeVaultTarget(paths.root, relPath);
  const validFrom = input.validFrom?.trim()
    ? assertValidIsoTimestamp(input.validFrom, 'validFrom')
    : now;
  const recordedAt = input.recordedAt?.trim()
    ? assertValidIsoTimestamp(input.recordedAt, 'recordedAt')
    : now;
  const pinned = input.pinned === true;

  // TTL / auto-aging expiration policy:
  // 1. Explicit expiresAt takes precedence over ttlDays.
  // 2. Explicit ttlDays sets expiresAt = now + ttlDays.
  // 3. Otherwise (unless pinned): 'working' gets workingTtlDays (default 14d),
  //    'inbox' gets inboxTtlDays (default 21d).
  let expiresAt: string | undefined;
  if (input.expiresAt !== undefined) {
    expiresAt = assertValidIsoTimestamp(input.expiresAt, 'expiresAt');
  } else if (input.ttlDays !== undefined) {
    expiresAt = resolveTtlExpiresAt(input.ttlDays, nowMs);
  } else if (!pinned) {
    if (type === 'working') {
      const workingTtlDays =
        config.governance?.workingTtlDays ?? DEFAULT_WORKING_TTL_DAYS;
      expiresAt = resolveTtlExpiresAt(workingTtlDays, nowMs);
    } else if (status === 'inbox') {
      const inboxTtlDays =
        config.governance?.inboxTtlDays ?? DEFAULT_INBOX_TTL_DAYS;
      expiresAt = resolveTtlExpiresAt(inboxTtlDays, nowMs);
    }
  }

  const entry: MemoryEntry = {
    id,
    title,
    content: normalizedContent,
    type,
    scope,
    tags,
    status,
    confidence,
    createdAt: now,
    updatedAt: now,
    validFrom,
    recordedAt,
    trustLevel,
    accessCount: 0,
    checksum,
    filePath: relPath,
  };

  if (keywords.length > 0) {
    entry.keywords = keywords;
  }
  if (anchors.length > 0) {
    entry.anchors = anchors;
  }
  if (pinned) {
    entry.pinned = true;
  }
  if (verbatim) {
    entry.verbatim = true;
  }
  if (input.env?.trim()) {
    entry.env = input.env.trim();
  }
  if (input.symptom?.trim()) {
    entry.symptom = input.symptom.trim();
  }
  if (input.verifiedProof?.trim()) {
    entry.verifiedProof = input.verifiedProof.trim();
  }
  if (input.sourceRelPath?.trim()) {
    entry.sourceRelPath = input.sourceRelPath.trim();
  }
  if (lintWarnings.length > 0) {
    entry.lintWarnings = lintWarnings;
  }
  if (expiresAt) {
    entry.expiresAt = expiresAt;
  }
  if (needsReview) {
    entry.needsReview = true;
  }
  if (reviewKind) {
    entry.reviewKind = reviewKind;
  }
  if (reviewReason) {
    entry.reviewReason = reviewReason;
  }
  const resolvedConflictWith = normalizeResolvedConflictWith(
    input.resolvedConflictWith,
    id
  );
  if (resolvedConflictWith.length > 0) {
    entry.resolvedConflictWith = resolvedConflictWith;
  }

  if (input.validTo?.trim()) {
    entry.validTo = assertValidIsoTimestamp(input.validTo, 'validTo');
  }

  if (input.summary?.trim()) {
    const cleanSummary = verbatim
      ? stripPrivateBlocks(input.summary.trim()).content.trim()
      : stripPrivateAndRedactSecrets(input.summary.trim()).content.trim();
    if (cleanSummary) {
      entry.summary = cleanSummary;
    }
  }
  if (input.supersedes) {
    assertValidMemoryId(input.supersedes);
    if (input.supersedes === id) {
      throw new Error(`Memory "${id}" cannot supersede itself.`);
    }
    entry.supersedes = input.supersedes;
  }
  if (input.source) {
    entry.source = {
      connector: input.source.connector.trim(),
      ref: input.source.ref.trim(),
      ingestedAt: input.source.ingestedAt || now,
      ...(input.source.title?.trim() ? { title: input.source.title.trim() } : {}),
    };
  }

  const markdown = serializeMemoryMarkdown(entry);
  await atomicWriteFile(absPath, markdown);
  return entry;
}

/** List vault memories with optional filtering, sorting, and pagination. */
export async function listMemories(
  vaultPath: string,
  filter?: ListMemoriesFilter
): Promise<MemoryEntry[]> {
  const { entries } = await scanAllVaultFiles(vaultPath);
  let filtered = entries;

  if (filter?.type) {
    const allowed = new Set(
      Array.isArray(filter.type) ? filter.type : [filter.type]
    );
    filtered = filtered.filter((e) => allowed.has(e.type));
  }

  if (filter?.status) {
    const allowed = new Set(
      Array.isArray(filter.status) ? filter.status : [filter.status]
    );
    filtered = filtered.filter((e) => allowed.has(e.status));
  }

  if (filter?.scope) {
    const targetScope = filter.scope.trim();
    filtered = filtered.filter((e) => e.scope === targetScope);
  }

  if (filter?.tags && filter.tags.length > 0) {
    const requiredTags = normalizeTags(filter.tags);
    filtered = filtered.filter((e) => {
      const entryTagSet = new Set(e.tags);
      return requiredTags.every((t) => entryTagSet.has(t));
    });
  }

  if (typeof filter?.needsReview === 'boolean') {
    filtered = filtered.filter((e) => Boolean(e.needsReview) === filter.needsReview);
  }

  if (typeof filter?.pinned === 'boolean') {
    filtered = filtered.filter((e) => Boolean(e.pinned) === filter.pinned);
  }

  if (filter?.includeExpired === false) {
    const nowMs = Date.now();
    filtered = filtered.filter((e) => !isMemoryExpired(e, nowMs));
  }

  const sortBy = filter?.sortBy ?? 'updatedAt';
  const sortOrder = filter?.sortOrder ?? 'desc';
  const dir = sortOrder === 'asc' ? 1 : -1;

  filtered.sort((a, b) => {
    let cmp = 0;
    switch (sortBy) {
      case 'accessCount':
        cmp = a.accessCount - b.accessCount;
        break;
      case 'title':
        cmp = a.title.localeCompare(b.title);
        break;
      case 'createdAt':
        cmp = a.createdAt.localeCompare(b.createdAt);
        break;
      case 'updatedAt':
      default:
        cmp = a.updatedAt.localeCompare(b.updatedAt);
        break;
    }
    if (cmp !== 0) return cmp * dir;
    return a.id.localeCompare(b.id) * dir;
  });

  const offset = Math.max(0, filter?.offset ?? 0);
  const limit = filter?.limit !== undefined ? Math.max(0, filter.limit) : undefined;
  return limit !== undefined
    ? filtered.slice(offset, offset + limit)
    : filtered.slice(offset);
}

/** Update an existing memory, moving its file atomically if its status/type changes folder. */
export async function updateMemory(
  vaultPath: string,
  id: string,
  input: UpdateMemoryInput
): Promise<MemoryEntry> {
  assertValidMemoryId(id);
  const paths = resolveVaultPaths(vaultPath);
  const existing = await getMemory(paths.root, id);
  if (!existing) {
    throw new Error(`Memory "${id}" not found.`);
  }
  if (
    input.expectedUpdatedAt &&
    existing.updatedAt !== input.expectedUpdatedAt
  ) {
    throw new Error(
      `Concurrent modification conflict on memory "${id}" (expected updatedAt=${input.expectedUpdatedAt}, actual=${existing.updatedAt}).`
    );
  }

  const nextType = input.type !== undefined ? assertValidType(input.type) : existing.type;
  const nextStatus =
    input.status !== undefined ? assertValidStatus(input.status) : existing.status;

  const nextTitle =
    input.title !== undefined ? input.title.trim() : existing.title;
  if (!nextTitle) {
    throw new Error('Memory title must be a non-empty string.');
  }

  const nextRelPath = buildMemoryRelativePath(existing.id, nextStatus, nextType);
  const oldAbsPath = await assertSafeVaultTarget(paths.root, existing.filePath);
  const nextAbsPath = await assertSafeVaultTarget(paths.root, nextRelPath);

  const nextVerbatim =
    input.verbatim !== undefined ? input.verbatim === true : existing.verbatim === true;

  const nextContent =
    input.content !== undefined
      ? (nextVerbatim
          ? stripPrivateBlocks(input.content).content
          : stripPrivateAndRedactSecrets(input.content).content
        )
          .replace(/\r\n/g, '\n')
          .trimEnd()
      : existing.content;

  const nextChecksum =
    input.content !== undefined
      ? computeNormalizedBodySha256(nextContent)
      : input.checksum !== undefined
        ? input.checksum.trim() || computeNormalizedBodySha256(nextContent)
        : existing.checksum ?? computeNormalizedBodySha256(nextContent);

  const updated: MemoryEntry = {
    ...existing,
    title: nextTitle,
    content: nextContent,
    checksum: nextChecksum,
    type: nextType,
    status: nextStatus,
    scope: input.scope !== undefined ? input.scope.trim() || 'global' : existing.scope,
    tags: input.tags !== undefined ? normalizeTags(input.tags) : existing.tags,
    confidence:
      input.confidence !== undefined
        ? clampConfidence(input.confidence, existing.confidence)
        : existing.confidence,
    updatedAt: new Date().toISOString(),
    filePath: nextRelPath,
  };

  if (input.verbatim !== undefined) {
    if (input.verbatim) {
      updated.verbatim = true;
    } else {
      delete updated.verbatim;
    }
  }
  if (input.env !== undefined) {
    const trimmed = input.env.trim();
    if (trimmed) {
      updated.env = trimmed;
    } else {
      delete updated.env;
    }
  }
  if (input.symptom !== undefined) {
    const trimmed = input.symptom.trim();
    if (trimmed) {
      updated.symptom = trimmed;
    } else {
      delete updated.symptom;
    }
  }
  if (input.verifiedProof !== undefined) {
    const trimmed = input.verifiedProof.trim();
    if (trimmed) {
      updated.verifiedProof = trimmed;
    } else {
      delete updated.verifiedProof;
    }
  }
  if (input.sourceRelPath !== undefined) {
    const trimmed = input.sourceRelPath.trim();
    if (trimmed) {
      updated.sourceRelPath = trimmed;
    } else {
      delete updated.sourceRelPath;
    }
  }
  if (input.lintWarnings !== undefined) {
    const cleaned = input.lintWarnings
      .map((w) => w.replace(/[\r\n]+/g, ' ').trim())
      .filter(Boolean);
    if (cleaned.length > 0) {
      updated.lintWarnings = cleaned;
    } else {
      delete updated.lintWarnings;
    }
  }

  if (input.summary !== undefined) {
    const trimmed = input.summary.trim();
    if (trimmed) {
      updated.summary = trimmed;
    } else {
      delete updated.summary;
    }
  }
  if (input.supersedes !== undefined) {
    if (input.supersedes) {
      assertValidMemoryId(input.supersedes);
      if (input.supersedes === existing.id) {
        throw new Error(`Memory "${existing.id}" cannot supersede itself.`);
      }
      updated.supersedes = input.supersedes;
    } else {
      delete updated.supersedes;
    }
  }
  if (input.supersededBy !== undefined) {
    if (input.supersededBy) {
      assertValidMemoryId(input.supersededBy);
      if (input.supersededBy === existing.id) {
        throw new Error(`Memory "${existing.id}" cannot be superseded by itself.`);
      }
      updated.supersededBy = input.supersededBy;
    } else {
      delete updated.supersededBy;
    }
  }
  if (input.source !== undefined) {
    updated.source = input.source;
  }
  if (input.validFrom !== undefined) {
    const trimmed = input.validFrom.trim();
    if (trimmed) {
      updated.validFrom = assertValidIsoTimestamp(trimmed, 'validFrom');
    }
  }
  if (input.validTo !== undefined) {
    const trimmed = input.validTo.trim();
    if (trimmed) {
      updated.validTo = assertValidIsoTimestamp(trimmed, 'validTo');
    } else {
      delete updated.validTo;
    }
  }
  if (input.recordedAt !== undefined) {
    const trimmed = input.recordedAt.trim();
    if (trimmed) {
      updated.recordedAt = assertValidIsoTimestamp(trimmed, 'recordedAt');
    }
  }
  if (input.keywords !== undefined || input.aliases !== undefined) {
    const nextKeywords = normalizeKeywords(input.keywords, input.aliases);
    if (nextKeywords.length > 0) {
      updated.keywords = nextKeywords;
    } else {
      delete updated.keywords;
    }
  }
  if (input.anchors !== undefined) {
    const nextAnchors = normalizeAnchors(input.anchors);
    if (nextAnchors.length > 0) {
      updated.anchors = nextAnchors;
    } else {
      delete updated.anchors;
    }
  }
  if (input.pinned !== undefined) {
    if (input.pinned) {
      updated.pinned = true;
    } else {
      delete updated.pinned;
    }
  }
  if (input.expiresAt !== undefined) {
    if (input.expiresAt === null || input.expiresAt.trim() === '') {
      delete updated.expiresAt;
    } else {
      updated.expiresAt = assertValidIsoTimestamp(input.expiresAt, 'expiresAt');
    }
  } else if (input.ttlDays !== undefined) {
    updated.expiresAt = resolveTtlExpiresAt(input.ttlDays, Date.now());
  }
  if (input.needsReview !== undefined) {
    if (input.needsReview) {
      updated.needsReview = true;
    } else {
      delete updated.needsReview;
      if (input.reviewReason === undefined) {
        delete updated.reviewReason;
      }
      if (input.reviewKind === undefined) {
        delete updated.reviewKind;
      }
    }
  }
  if (input.reviewKind !== undefined) {
    if (input.reviewKind === null) {
      delete updated.reviewKind;
    } else {
      updated.reviewKind = assertValidReviewKind(input.reviewKind);
    }
  }
  if (input.reviewReason !== undefined) {
    if (input.reviewReason === null || input.reviewReason.trim() === '') {
      delete updated.reviewReason;
    } else {
      updated.reviewReason = input.reviewReason.trim();
    }
  }
  if (input.resolvedConflictWith !== undefined) {
    const nextResolved = normalizeResolvedConflictWith(
      input.resolvedConflictWith,
      existing.id
    );
    if (nextResolved.length > 0) {
      updated.resolvedConflictWith = nextResolved;
    } else {
      delete updated.resolvedConflictWith;
    }
  }
  if (input.trustLevel !== undefined) {
    updated.trustLevel = assertValidTrustLevel(input.trustLevel);
  }

  await atomicWriteFile(nextAbsPath, serializeMemoryMarkdown(updated));

  if (oldAbsPath !== nextAbsPath) {
    await fs.unlink(oldAbsPath).catch((err: unknown) => {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        throw err;
      }
    });
  }

  return updated;
}

/**
 * Approve a staged inbox memory: transitions status from `inbox` to `active`
 * and moves the file from `inbox/` to `memories/` (or `sources/` for `source` type).
 *
 * When `options?.batch === true` and `options?.trustLevel` is not explicitly provided,
 * keeps `trustLevel: 'auto'` so bulk-approve never mints `'verified'` authority.
 */
export async function approveInboxMemory(
  vaultPath: string,
  id: string,
  options?: ApproveInboxOptions
): Promise<MemoryEntry> {
  assertValidMemoryId(id);
  const existing = await getMemory(vaultPath, id);
  if (!existing) {
    throw new Error(`Inbox memory "${id}" not found.`);
  }
  if (existing.status !== 'inbox') {
    throw new Error(
      `Memory "${id}" has status "${existing.status}" and is not in the inbox.`
    );
  }
  const { batch, ...overrides } = options ?? {};
  const finalType = overrides.type ?? existing.type;
  const shouldClearExpiresAt =
    overrides.expiresAt === undefined &&
    overrides.ttlDays === undefined &&
    finalType !== 'working';

  const resolvedTrustLevel: MemoryTrustLevel =
    overrides.trustLevel !== undefined
      ? overrides.trustLevel
      : batch === true
        ? 'auto'
        : 'verified';

  return updateMemory(vaultPath, id, {
    ...overrides,
    status: 'active',
    trustLevel: resolvedTrustLevel,
    ...(shouldClearExpiresAt ? { expiresAt: null } : {}),
    needsReview: overrides.needsReview ?? false,
    reviewKind:
      overrides.reviewKind !== undefined ? overrides.reviewKind : null,
    reviewReason:
      overrides.reviewReason !== undefined ? overrides.reviewReason : null,
  });
}

/**
 * Reject a staged inbox memory: deletes it from `inbox/` by default,
 * or moves it to `archived` status when `{ archive: true }` is specified.
 */
export async function rejectInboxMemory(
  vaultPath: string,
  id: string,
  options?: { archive?: boolean }
): Promise<{ deleted: boolean; entry: MemoryEntry }> {
  assertValidMemoryId(id);
  const paths = resolveVaultPaths(vaultPath);
  const existing = await getMemory(paths.root, id);
  if (!existing) {
    throw new Error(`Inbox memory "${id}" not found.`);
  }
  if (existing.status !== 'inbox') {
    throw new Error(
      `Memory "${id}" has status "${existing.status}" and is not in the inbox.`
    );
  }

  if (options?.archive) {
    const archived = await updateMemory(paths.root, id, { status: 'archived' });
    return { deleted: false, entry: archived };
  }

  const absPath = await assertSafeVaultTarget(paths.root, existing.filePath);
  await fs.unlink(absPath);
  return { deleted: true, entry: existing };
}

/**
 * Merge new information into an existing memory, preserving provenance and
 * unioning tags. Optionally archives a folded `sourceMemoryId`.
 */
export async function mergeMemory(
  vaultPath: string,
  input: MergeMemoryInput
): Promise<MemoryEntry> {
  assertValidMemoryId(input.targetId);
  const paths = resolveVaultPaths(vaultPath);
  const target = await getMemory(paths.root, input.targetId);
  if (!target) {
    throw new Error(`Target memory "${input.targetId}" not found.`);
  }
  if (
    !input.allowInactiveTarget &&
    (target.status === 'archived' || target.status === 'superseded')
  ) {
    throw new Error(
      `Target memory "${input.targetId}" has status "${target.status}" and cannot be merged into.`
    );
  }
  if (
    input.expectedTargetUpdatedAt &&
    target.updatedAt !== input.expectedTargetUpdatedAt
  ) {
    throw new Error(
      `Concurrent modification conflict on target memory "${input.targetId}" (expected updatedAt=${input.expectedTargetUpdatedAt}, actual=${target.updatedAt}).`
    );
  }

  const strategy = input.strategy ?? 'append';
  const separator = input.separator ?? '\n\n---\n\n';
  const incomingBody = input.content.replace(/\r\n/g, '\n').trim();

  // Hard verbatim barrier: never allow replace or body mutation on postmortem/rule/verbatim/pinned targets
  if (
    isImmutableBodyMemory(target) &&
    (strategy === 'replace' || incomingBody.length > 0)
  ) {
    throw new Error(
      `Immutable verbatim barrier: refusing to mutate body of memory "${target.id}" (type=${target.type}, verbatim=${Boolean(target.verbatim)}, pinned=${Boolean(target.pinned)}). Use supersedeMemory or flag needsReview instead.`
    );
  }

  let provenanceLine = '';
  if (input.source) {
    const label = input.source.title
      ? `${input.source.connector}: ${input.source.title} (${input.source.ref})`
      : `${input.source.connector} (${input.source.ref})`;
    provenanceLine = `_Merged from ${label} on ${input.source.ingestedAt}_`;
  }

  let mergedContent: string;
  if (strategy === 'replace') {
    mergedContent = provenanceLine
      ? `${incomingBody}\n\n${provenanceLine}`.trim()
      : incomingBody;
  } else {
    const addition = provenanceLine
      ? `${provenanceLine}\n\n${incomingBody}`.trim()
      : incomingBody;
    if (!target.content.trim()) {
      mergedContent = addition;
    } else if (!addition) {
      mergedContent = target.content;
    } else {
      mergedContent = `${target.content.trimEnd()}${separator}${addition}`;
    }
  }

  let sourceEntry: MemoryEntry | null = null;
  if (input.sourceMemoryId && input.sourceMemoryId !== target.id) {
    assertValidMemoryId(input.sourceMemoryId);
    sourceEntry = await getMemory(paths.root, input.sourceMemoryId);
  }

  const mergedTags = normalizeTags([
    ...target.tags,
    ...(input.tags ?? []),
  ]);

  const sourceEligibleForMerge =
    sourceEntry && sourceEntry.status !== 'superseded' ? sourceEntry : null;

  const mergedKeywords = normalizeKeywords([
    ...(target.keywords ?? []),
    ...(sourceEligibleForMerge?.keywords ?? []),
    ...(input.keywords ?? []),
  ]);

  // Deterministically preserve ALL non-superseded hard anchors verbatim across merge
  const mergedAnchors = normalizeAnchors([
    ...(target.anchors ?? []),
    ...(sourceEligibleForMerge?.anchors ?? []),
    ...(input.anchors ?? []),
    ...(input.anchors === undefined ? extractHardAnchors('', incomingBody) : []),
  ]);

  const updatePayload: UpdateMemoryInput = {
    content: mergedContent,
    tags: mergedTags,
  };
  if (mergedKeywords.length > 0) {
    updatePayload.keywords = mergedKeywords;
  }
  if (mergedAnchors.length > 0) {
    updatePayload.anchors = mergedAnchors;
  }
  if (sourceEligibleForMerge?.pinned === true) {
    updatePayload.pinned = true;
  }
  if (input.title !== undefined) {
    updatePayload.title = input.title;
  }
  if (input.summary !== undefined) {
    updatePayload.summary = input.summary;
  }
  if (input.confidence !== undefined) {
    updatePayload.confidence = input.confidence;
  }
  if (input.source && !target.source) {
    updatePayload.source = input.source;
  }

  const updatedTarget = await updateMemory(paths.root, target.id, updatePayload);

  if (
    sourceEntry &&
    sourceEntry.status !== 'archived' &&
    sourceEntry.status !== 'superseded'
  ) {
    await updateMemory(paths.root, sourceEntry.id, {
      status: 'archived',
      supersededBy: updatedTarget.id,
    });
  }

  return updatedTarget;
}

/**
 * Supersede an outdated memory with either a newly created replacement or an
 * existing memory ID. Marks the old entry `superseded` and maintains
 * bidirectional `supersededBy` / `supersedes` links.
 */
export async function supersedeMemory(
  vaultPath: string,
  input: SupersedeMemoryInput
): Promise<SupersedeResult> {
  assertValidMemoryId(input.oldId);
  const paths = resolveVaultPaths(vaultPath);

  const hasReplacement = input.replacement !== undefined;
  const hasNewId = input.newId !== undefined;
  if (hasReplacement === hasNewId) {
    throw new Error(
      'supersedeMemory requires exactly one of `replacement` or `newId`.'
    );
  }

  const oldEntry = await getMemory(paths.root, input.oldId);
  if (!oldEntry) {
    throw new Error(`Memory to supersede "${input.oldId}" not found.`);
  }
  if (oldEntry.status === 'superseded' || oldEntry.status === 'archived') {
    throw new Error(
      `Memory "${input.oldId}" already has status "${oldEntry.status}" and cannot be superseded again.`
    );
  }
  if (
    input.expectedOldUpdatedAt &&
    oldEntry.updatedAt !== input.expectedOldUpdatedAt
  ) {
    throw new Error(
      `Concurrent modification conflict on memory "${input.oldId}" (expected updatedAt=${input.expectedOldUpdatedAt}, actual=${oldEntry.updatedAt}).`
    );
  }

  const effectiveAt = input.effectiveAt?.trim() || new Date().toISOString();

  let newEntry: MemoryEntry;
  if (input.replacement) {
    let replacementContent = input.replacement.content;
    if (input.reason?.trim()) {
      const note = `> Supersedes \`${oldEntry.id}\`: ${input.reason.trim()}`;
      replacementContent = replacementContent.trim()
        ? `${replacementContent.trimEnd()}\n\n${note}`
        : note;
    }

    newEntry = await createMemory(paths.root, {
      ...input.replacement,
      content: replacementContent,
      type: input.replacement.type ?? oldEntry.type,
      scope: input.replacement.scope ?? oldEntry.scope,
      tags: input.replacement.tags ?? oldEntry.tags,
      status: input.replacement.status ?? 'active',
      trustLevel: input.replacement.trustLevel ?? oldEntry.trustLevel,
      supersedes: oldEntry.id,
      validFrom: input.replacement.validFrom ?? effectiveAt,
    });
  } else {
    const targetNewId = input.newId as string;
    assertValidMemoryId(targetNewId);
    if (targetNewId === oldEntry.id) {
      throw new Error(`Memory "${oldEntry.id}" cannot supersede itself.`);
    }
    const existingNew = await getMemory(paths.root, targetNewId);
    if (!existingNew) {
      throw new Error(`Replacement memory "${targetNewId}" not found.`);
    }
    if (existingNew.status === 'archived' || existingNew.status === 'superseded') {
      throw new Error(
        `Replacement memory "${targetNewId}" has status "${existingNew.status}" and cannot supersede "${oldEntry.id}".`
      );
    }
    newEntry = await updateMemory(paths.root, existingNew.id, {
      supersedes: oldEntry.id,
      validFrom: input.effectiveAt?.trim() || existingNew.validFrom || effectiveAt,
    });
  }

  const updatedOld = await updateMemory(paths.root, oldEntry.id, {
    status: 'superseded',
    supersededBy: newEntry.id,
    validTo: effectiveAt,
  });

  return {
    oldEntry: updatedOld,
    newEntry,
  };
}

/**
 * Pure CQRS read lookup for recall access: validates ID & symlink boundary and
 * returns the memory entry WITHOUT rewriting `.md` frontmatter on disk.
 *
 * Persistent read/recall metrics (`read_count`, `hit_count`, `last_hit_at`) are
 * stored exclusively in SQLite `memory_metrics` via `MemLoomEngine.get(id, { recordAccess: true })`
 * so `.md` files remain clean write-side canonical documents (zero mtime/sha256 churn).
 */
export async function recordAccess(
  vaultPath: string,
  id: string
): Promise<MemoryEntry | null> {
  assertValidMemoryId(id);
  const paths = resolveVaultPaths(vaultPath);
  return getMemory(paths.root, id);
}

/** Delete a memory file from the vault by ID. Returns true if removed, false if absent. */
export async function deleteMemory(
  vaultPath: string,
  id: string
): Promise<boolean> {
  assertValidMemoryId(id);
  const paths = resolveVaultPaths(vaultPath);
  const existing = await getMemory(paths.root, id);
  if (!existing) {
    return false;
  }
  const absPath = await assertSafeVaultTarget(paths.root, existing.filePath);
  await fs.unlink(absPath);
  return true;
}

/** Compute high-level statistics across all memories in the vault. */
export async function getVaultStats(vaultPath: string): Promise<VaultStats> {
  const { entries } = await scanAllVaultFiles(vaultPath);

  const byStatus: Record<MemoryStatus, number> = {
    active: 0,
    inbox: 0,
    superseded: 0,
    archived: 0,
  };
  const byType: Record<MemoryType, number> = {
    fact: 0,
    decision: 0,
    preference: 0,
    lesson: 0,
    note: 0,
    source: 0,
    rule: 0,
    postmortem: 0,
    working: 0,
  };
  const scopes: Record<string, number> = {};

  for (const entry of entries) {
    byStatus[entry.status] = (byStatus[entry.status] ?? 0) + 1;
    byType[entry.type] = (byType[entry.type] ?? 0) + 1;
    scopes[entry.scope] = (scopes[entry.scope] ?? 0) + 1;
  }

  return {
    total: entries.length,
    byStatus,
    byType,
    scopes,
  };
}

/** Object-oriented facade bound to a single vault root path. */
export class Vault {
  readonly root: string;

  constructor(vaultPath: string) {
    this.root = path.resolve(vaultPath);
  }

  get paths() {
    return resolveVaultPaths(this.root);
  }

  init(overrides?: Partial<VaultConfig>): Promise<VaultConfig> {
    return initVault(this.root, overrides);
  }

  loadConfig(): Promise<VaultConfig> {
    return loadVaultConfig(this.root);
  }

  saveConfig(config: VaultConfig): Promise<void> {
    return saveVaultConfig(this.root, config);
  }

  create(input: CreateMemoryInput): Promise<MemoryEntry> {
    return createMemory(this.root, input);
  }

  get(id: string): Promise<MemoryEntry | null> {
    return getMemory(this.root, id);
  }

  list(filter?: ListMemoriesFilter): Promise<MemoryEntry[]> {
    return listMemories(this.root, filter);
  }

  update(id: string, input: UpdateMemoryInput): Promise<MemoryEntry> {
    return updateMemory(this.root, id, input);
  }

  approve(
    id: string,
    options?: ApproveInboxOptions
  ): Promise<MemoryEntry> {
    return approveInboxMemory(this.root, id, options);
  }

  reject(
    id: string,
    options?: { archive?: boolean }
  ): Promise<{ deleted: boolean; entry: MemoryEntry }> {
    return rejectInboxMemory(this.root, id, options);
  }

  merge(input: MergeMemoryInput): Promise<MemoryEntry> {
    return mergeMemory(this.root, input);
  }

  supersede(input: SupersedeMemoryInput): Promise<SupersedeResult> {
    return supersedeMemory(this.root, input);
  }

  recordAccess(id: string): Promise<MemoryEntry | null> {
    return recordAccess(this.root, id);
  }

  delete(id: string): Promise<boolean> {
    return deleteMemory(this.root, id);
  }

  scanAll(): Promise<VaultScanResult> {
    return scanAllVaultFiles(this.root);
  }

  stats(): Promise<VaultStats> {
    return getVaultStats(this.root);
  }
}
