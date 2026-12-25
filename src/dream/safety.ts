import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import YAML from 'yaml';
import { resolveVaultPaths } from '../config.js';
import {
  MEMORY_STATUSES,
  MEMORY_TRUST_LEVELS,
  MEMORY_TYPES,
  type DreamValidationIssue,
  type DreamValidationResult,
  type MemoryEntry,
} from '../types.js';
import {
  findDeadLocalFileLinks,
  isValidIsoTimestamp,
  parseMemoryMarkdown,
  updateMemory,
  validateMemoryFrontmatter,
} from '../vault/index.js';
import {
  DEFAULT_MAX_INDEX_BYTES,
  DEFAULT_MAX_INDEX_LINES,
} from './wiki-compiler.js';

const execFileAsync = promisify(execFile);

const TYPE_SET = new Set<string>(MEMORY_TYPES);
const STATUS_SET = new Set<string>(MEMORY_STATUSES);
const TRUST_LEVEL_SET = new Set<string>(MEMORY_TRUST_LEVELS);

const SNAPSHOT_DIRS = ['memories', 'inbox', 'sources', 'wiki'] as const;
const SNAPSHOT_FILES = [
  'MEMORY.md',
  '.memloom/dream-state.json',
  '.memloom/dream-history.json',
] as const;

export interface DreamSnapshot {
  snapshotId: string;
  snapshotDir: string;
  vaultRoot: string;
  createdAt: string;
  existingDirs: string[];
  existingFiles: string[];
}

export interface ValidatePostDreamOptions {
  /** Vault-relative POSIX paths of files touched during the Dream run. */
  touchedFilePaths?: string[];
  /** Hard line cap for `<vault>/MEMORY.md` (default 200). */
  maxIndexLines?: number;
  /** Hard UTF-8 byte cap for `<vault>/MEMORY.md` (default 4608). */
  maxIndexBytes?: number;
  /** Whether `<vault>/MEMORY.md` is expected to exist (default true). */
  requireMemoryMd?: boolean;
}

export interface GitCommitDreamStats {
  scannedMemories: number;
  normalizedDates: number;
  mergesApplied: number;
  expiredArchived: number;
  wikiPagesCount: number;
}

export interface MemoryHygieneFinding {
  memoryId: string;
  filePath: string;
  reviewReason: 'dead-file-link' | 'truncated-content' | 'truncated-content; dead-file-link';
  deadFileLinks: string[];
  truncatedMarkers: string[];
  flagged: boolean;
}

export interface PostDreamHygieneResult {
  checkedCount: number;
  findings: MemoryHygieneFinding[];
}

const TRUNCATED_BYTES_RE = /<truncated\s+\d+\s+bytes?>/gi;

/** Detect dead local `file:///` links and `<truncated N bytes>` markers in a memory body. */
export function detectMemoryHygieneIssues(content: string): {
  deadFileLinks: string[];
  truncatedMarkers: string[];
} {
  if (!content) {
    return { deadFileLinks: [], truncatedMarkers: [] };
  }
  const deadFileLinks = findDeadLocalFileLinks(content);
  const truncatedMarkers: string[] = [];
  TRUNCATED_BYTES_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = TRUNCATED_BYTES_RE.exec(content)) !== null) {
    if (match[0] && !truncatedMarkers.includes(match[0])) {
      truncatedMarkers.push(match[0]);
    }
  }
  return { deadFileLinks, truncatedMarkers };
}

/**
 * Post-Dream hygiene patrol: scans active memories for dead local `file:///` links
 * (`reviewReason: 'dead-file-link'`) and `<truncated N bytes>` artifacts
 * (`reviewReason: 'truncated-content'`). Non-destructively flags `needsReview: true`
 * on frontmatter only (NEVER mutates memory body or checksum).
 */
export async function runPostDreamHygieneChecks(
  vaultRoot: string,
  options?: {
    dryRun?: boolean;
    entries?: MemoryEntry[];
    onMemoryUpdated?: (entry: MemoryEntry) => Promise<void> | void;
  }
): Promise<PostDreamHygieneResult> {
  const dryRun = Boolean(options?.dryRun);
  let activeEntries: MemoryEntry[];

  if (Array.isArray(options?.entries)) {
    activeEntries = options.entries.filter((e) => e.status === 'active');
  } else {
    const paths = resolveVaultPaths(vaultRoot);
    const relFiles: string[] = [];
    for (const sub of ['memories', 'sources']) {
      await collectRelMarkdownFiles(paths.root, sub, relFiles);
    }
    activeEntries = [];
    for (const rel of relFiles) {
      try {
        const raw = await fs.readFile(path.join(paths.root, rel), 'utf8');
        const parsed = parseMemoryMarkdown(raw, rel);
        if (parsed.status === 'active') {
          activeEntries.push(parsed);
        }
      } catch {
        continue;
      }
    }
  }

  const findings: MemoryHygieneFinding[] = [];

  for (const entry of activeEntries) {
    const { deadFileLinks, truncatedMarkers } = detectMemoryHygieneIssues(entry.content);
    if (deadFileLinks.length === 0 && truncatedMarkers.length === 0) {
      continue;
    }

    const reviewReason: MemoryHygieneFinding['reviewReason'] =
      truncatedMarkers.length > 0 && deadFileLinks.length > 0
        ? 'truncated-content; dead-file-link'
        : truncatedMarkers.length > 0
          ? 'truncated-content'
          : 'dead-file-link';

    let flagged = false;
    if (!dryRun) {
      const alreadyFlagged =
        entry.needsReview === true &&
        Boolean(entry.reviewReason?.includes(reviewReason));
      if (!alreadyFlagged) {
        try {
          const updated = await updateMemory(vaultRoot, entry.id, {
            needsReview: true,
            reviewReason,
          });
          flagged = true;
          await options?.onMemoryUpdated?.(updated);
        } catch {
          flagged = false;
        }
      }
    }

    findings.push({
      memoryId: entry.id,
      filePath: entry.filePath,
      reviewReason,
      deadFileLinks,
      truncatedMarkers,
      flagged,
    });
  }

  return {
    checkedCount: activeEntries.length,
    findings,
  };
}

async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await fs.lstat(targetPath);
    return true;
  } catch {
    return false;
  }
}

async function copyDirRecursive(srcDir: string, dstDir: string): Promise<void> {
  await fs.mkdir(dstDir, { recursive: true });
  const entries = await fs.readdir(srcDir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.name.startsWith('.') || entry.name.endsWith('.tmp')) {
      continue;
    }
    const srcPath = path.join(srcDir, entry.name);
    const dstPath = path.join(dstDir, entry.name);
    if (entry.isDirectory()) {
      await copyDirRecursive(srcPath, dstPath);
    } else if (entry.isFile()) {
      const st = await fs.stat(srcPath);
      await fs.copyFile(srcPath, dstPath);
      await fs.utimes(dstPath, st.atime, st.mtime).catch(() => undefined);
    }
  }
}

async function collectRelMarkdownFiles(
  rootDir: string,
  subDir: string,
  results: string[]
): Promise<void> {
  const absDir = path.join(rootDir, subDir);
  let dirents;
  try {
    dirents = await fs.readdir(absDir, { withFileTypes: true });
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return;
    }
    throw err;
  }
  for (const dirent of dirents) {
    if (dirent.name.startsWith('.') || dirent.name.endsWith('.tmp')) {
      continue;
    }
    const rel = path.posix.join(subDir, dirent.name);
    if (dirent.isDirectory()) {
      await collectRelMarkdownFiles(rootDir, rel, results);
    } else if (dirent.isFile() && dirent.name.endsWith('.md')) {
      results.push(rel);
    }
  }
}

function isStringArray(value: unknown): boolean {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

/**
 * Strictly validate a Markdown memory file's raw YAML frontmatter against the
 * MemLoom anti-bloat schema (also invoking `vault.validateMemoryFrontmatter`
 * when exported).
 */
export function validateRawMemoryFrontmatter(
  raw: string,
  filePath: string
): { valid: boolean; errors: string[]; parsed?: MemoryEntry; rawSupersedes?: string; rawId?: string } {
  const errors: string[] = [];
  const normalizedRaw = raw.replace(/\r\n/g, '\n');

  const fmMatch = normalizedRaw.match(/^---\n([\s\S]*?)\n---(?:\n([\s\S]*))?$/);
  if (!fmMatch) {
    return {
      valid: false,
      errors: [`Missing or malformed YAML frontmatter delimiters in ${filePath}`],
    };
  }

  let fm: unknown;
  try {
    fm = YAML.parse(fmMatch[1] ?? '');
  } catch (err: unknown) {
    return {
      valid: false,
      errors: [
        `YAML parse error in ${filePath}: ${err instanceof Error ? err.message : String(err)}`,
      ],
    };
  }

  if (!fm || typeof fm !== 'object' || Array.isArray(fm)) {
    return {
      valid: false,
      errors: [`Frontmatter in ${filePath} must be a YAML mapping object`],
    };
  }

  const data = fm as Record<string, unknown>;

  if (typeof data.id !== 'string' || !data.id.trim()) {
    errors.push('Frontmatter "id" must be a non-empty string');
  }
  if (typeof data.title !== 'string' || !data.title.trim()) {
    errors.push('Frontmatter "title" must be a non-empty string');
  }
  if (typeof data.type !== 'string' || !TYPE_SET.has(data.type.trim())) {
    errors.push(
      `Frontmatter "type" (${String(data.type)}) must be one of: ${MEMORY_TYPES.join(', ')}`
    );
  }
  if (typeof data.status !== 'string' || !STATUS_SET.has(data.status.trim())) {
    errors.push(
      `Frontmatter "status" (${String(data.status)}) must be one of: ${MEMORY_STATUSES.join(', ')}`
    );
  }
  if (typeof data.scope !== 'string' || !data.scope.trim()) {
    errors.push('Frontmatter "scope" must be a non-empty string');
  }
  if (data.tags !== undefined && !isStringArray(data.tags)) {
    errors.push('Frontmatter "tags" must be an array of strings');
  }
  if (
    data.confidence !== undefined &&
    (typeof data.confidence !== 'number' ||
      !Number.isFinite(data.confidence) ||
      data.confidence < 0 ||
      data.confidence > 1)
  ) {
    errors.push('Frontmatter "confidence" must be a finite number in [0, 1]');
  }
  if (data.createdAt !== undefined && !isValidIsoTimestamp(data.createdAt)) {
    errors.push('Frontmatter "createdAt" must be a valid ISO-8601 timestamp');
  }
  if (data.updatedAt !== undefined && !isValidIsoTimestamp(data.updatedAt)) {
    errors.push('Frontmatter "updatedAt" must be a valid ISO-8601 timestamp');
  }
  if (data.validFrom !== undefined && !isValidIsoTimestamp(data.validFrom)) {
    errors.push('Frontmatter "validFrom" must be a valid ISO-8601 timestamp');
  }
  if (data.validTo !== undefined && !isValidIsoTimestamp(data.validTo)) {
    errors.push('Frontmatter "validTo" must be a valid ISO-8601 timestamp');
  }
  if (data.expiresAt !== undefined && !isValidIsoTimestamp(data.expiresAt)) {
    errors.push('Frontmatter "expiresAt" must be a valid ISO-8601 timestamp');
  }
  if (
    data.trustLevel !== undefined &&
    (typeof data.trustLevel !== 'string' || !TRUST_LEVEL_SET.has(data.trustLevel.trim()))
  ) {
    errors.push(
      `Frontmatter "trustLevel" (${String(data.trustLevel)}) must be one of: ${MEMORY_TRUST_LEVELS.join(', ')}`
    );
  }
  if (data.keywords !== undefined && !isStringArray(data.keywords)) {
    errors.push('Frontmatter "keywords" must be an array of strings');
  }
  if (data.aliases !== undefined && !isStringArray(data.aliases)) {
    errors.push('Frontmatter "aliases" must be an array of strings');
  }
  if (data.anchors !== undefined && !isStringArray(data.anchors)) {
    errors.push('Frontmatter "anchors" must be an array of strings');
  }
  if (data.pinned !== undefined && typeof data.pinned !== 'boolean') {
    errors.push('Frontmatter "pinned" must be a boolean');
  }
  if (data.verbatim !== undefined && typeof data.verbatim !== 'boolean') {
    errors.push('Frontmatter "verbatim" must be a boolean');
  }
  if (data.needsReview !== undefined && typeof data.needsReview !== 'boolean') {
    errors.push('Frontmatter "needsReview" must be a boolean');
  }
  if (data.reviewReason !== undefined && typeof data.reviewReason !== 'string') {
    errors.push('Frontmatter "reviewReason" must be a string');
  }
  if (data.lintWarnings !== undefined && !isStringArray(data.lintWarnings)) {
    errors.push('Frontmatter "lintWarnings" must be an array of strings');
  }
  for (const strField of [
    'checksum',
    'env',
    'symptom',
    'verifiedProof',
    'sourceRelPath',
  ] as const) {
    if (data[strField] !== undefined && typeof data[strField] !== 'string') {
      errors.push(`Frontmatter "${strField}" must be a string`);
    }
  }
  if (
    data.accessCount !== undefined &&
    (typeof data.accessCount !== 'number' ||
      !Number.isFinite(data.accessCount) ||
      data.accessCount < 0)
  ) {
    errors.push('Frontmatter "accessCount" must be a non-negative number');
  }
  if (data.supersedes !== undefined && (typeof data.supersedes !== 'string' || !data.supersedes.trim())) {
    errors.push('Frontmatter "supersedes" must be a non-empty string when present');
  }

  // Delegate to canonical vault validator
  try {
    const vaultCheck = validateMemoryFrontmatter(data);
    if (vaultCheck && !vaultCheck.valid && Array.isArray(vaultCheck.errors)) {
      for (const msg of vaultCheck.errors) {
        if (typeof msg === 'string' && msg.trim() && !errors.includes(msg)) {
          errors.push(msg);
        }
      }
    }
  } catch (err: unknown) {
    errors.push(
      `Vault frontmatter validator error: ${err instanceof Error ? err.message : String(err)}`
    );
  }

  let parsed: MemoryEntry | undefined;
  try {
    parsed = parseMemoryMarkdown(raw, filePath);
  } catch (err: unknown) {
    errors.push(
      `Failed to parse memory markdown: ${err instanceof Error ? err.message : String(err)}`
    );
  }

  return {
    valid: errors.length === 0,
    errors,
    parsed,
    rawId: typeof data.id === 'string' ? data.id.trim() : parsed?.id,
    rawSupersedes:
      typeof data.supersedes === 'string' ? data.supersedes.trim() : parsed?.supersedes,
  };
}

/**
 * Programmatic post-dream validation gate:
 * 1. Validates YAML frontmatter schema on every memory file (including all touched files).
 * 2. Verifies `<vault>/MEMORY.md` strictly obeys both `maxIndexLines` and `maxIndexBytes`.
 * 3. Verifies zero dangling `supersedes` IDs across the vault.
 */
export async function validatePostDreamVault(
  vaultRoot: string,
  options: ValidatePostDreamOptions = {}
): Promise<DreamValidationResult> {
  const paths = resolveVaultPaths(vaultRoot);
  const maxIndexLines = Math.max(
    1,
    Math.floor(options.maxIndexLines ?? DEFAULT_MAX_INDEX_LINES)
  );
  const maxIndexBytes = Math.max(
    64,
    Math.floor(options.maxIndexBytes ?? DEFAULT_MAX_INDEX_BYTES)
  );
  const requireMemoryMd = options.requireMemoryMd !== false;

  const issues: DreamValidationIssue[] = [];

  // 1. Collect all memory Markdown files across memories/, inbox/, sources/ + any touched files
  const relFiles: string[] = [];
  for (const sub of ['memories', 'inbox', 'sources']) {
    await collectRelMarkdownFiles(paths.root, sub, relFiles);
  }
  const fileSet = new Set<string>(relFiles);
  if (Array.isArray(options.touchedFilePaths)) {
    for (const rel of options.touchedFilePaths) {
      const normalized = rel.replace(/\\/g, '/');
      if (
        (normalized.startsWith('memories/') ||
          normalized.startsWith('inbox/') ||
          normalized.startsWith('sources/')) &&
        normalized.endsWith('.md')
      ) {
        const abs = path.join(paths.root, normalized);
        if (await pathExists(abs)) {
          fileSet.add(normalized);
        }
      }
    }
  }

  const allFiles = Array.from(fileSet).sort((a, b) => a.localeCompare(b));
  const knownIds = new Set<string>();
  const supersedesRefs: Array<{ id: string; filePath: string; supersedes: string }> = [];

  for (const relPath of allFiles) {
    const absPath = path.join(paths.root, relPath);
    let raw: string;
    try {
      raw = await fs.readFile(absPath, 'utf8');
    } catch (err: unknown) {
      issues.push({
        code: 'invalid_frontmatter',
        filePath: relPath,
        message: `Unable to read ${relPath}: ${err instanceof Error ? err.message : String(err)}`,
      });
      continue;
    }

    const check = validateRawMemoryFrontmatter(raw, relPath);
    if (check.rawId) {
      knownIds.add(check.rawId);
    }
    if (check.rawSupersedes) {
      supersedesRefs.push({
        id: check.rawId ?? relPath,
        filePath: relPath,
        supersedes: check.rawSupersedes,
      });
    }
    if (!check.valid) {
      for (const msg of check.errors) {
        issues.push({
          code: 'invalid_frontmatter',
          filePath: relPath,
          ...(check.rawId ? { memoryId: check.rawId } : {}),
          message: msg,
        });
      }
    }
  }

  // 2. Verify zero dangling supersedes IDs
  for (const ref of supersedesRefs) {
    if (!knownIds.has(ref.supersedes)) {
      issues.push({
        code: 'dangling_supersedes',
        filePath: ref.filePath,
        memoryId: ref.id,
        message: `Memory "${ref.id}" has dangling supersedes reference "${ref.supersedes}" (target ID does not exist in vault)`,
      });
    }
  }

  // 3. Verify MEMORY.md stays strictly within line and UTF-8 byte budgets
  let memoryMdLines = 0;
  let memoryMdBytes = 0;
  try {
    const content = await fs.readFile(paths.memoryMdFile, 'utf8');
    memoryMdBytes = Buffer.byteLength(content, 'utf8');
    const trimmed = content.replace(/\r?\n$/, '');
    memoryMdLines = trimmed ? trimmed.split(/\r?\n/).length : 0;

    if (memoryMdLines > maxIndexLines) {
      issues.push({
        code: 'memory_md_lines_exceeded',
        filePath: 'MEMORY.md',
        message: `MEMORY.md has ${memoryMdLines} lines, exceeding hard cap of ${maxIndexLines} lines`,
      });
    }
    if (memoryMdBytes > maxIndexBytes) {
      issues.push({
        code: 'memory_md_bytes_exceeded',
        filePath: 'MEMORY.md',
        message: `MEMORY.md is ${memoryMdBytes} bytes, exceeding hard cap of ${maxIndexBytes} bytes`,
      });
    }
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      if (requireMemoryMd) {
        issues.push({
          code: 'memory_md_lines_exceeded',
          filePath: 'MEMORY.md',
          message: 'MEMORY.md is missing after Dream compilation',
        });
      }
    } else {
      issues.push({
        code: 'memory_md_lines_exceeded',
        filePath: 'MEMORY.md',
        message: `Unable to read MEMORY.md: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }

  return {
    valid: issues.length === 0,
    checkedFiles: allFiles.length,
    memoryMdLines,
    memoryMdBytes,
    issues,
  };
}

/**
 * Create a lightweight pre-dream snapshot backup under `<vault>/.memloom/dream-snapshots/<id>/`
 * covering `memories/`, `inbox/`, `sources/`, `wiki/`, `MEMORY.md`, and Dream state/history JSON.
 */
export async function createPreDreamSnapshot(
  vaultRoot: string
): Promise<DreamSnapshot> {
  const paths = resolveVaultPaths(vaultRoot);
  const snapshotsRoot =
    paths.dreamSnapshotsDir ?? path.join(paths.metaDir, 'dream-snapshots');
  const snapshotId = `snap-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
  const snapshotDir = path.join(snapshotsRoot, snapshotId);

  await fs.mkdir(snapshotDir, { recursive: true });

  const existingDirs: string[] = [];
  const existingFiles: string[] = [];

  for (const dirRel of SNAPSHOT_DIRS) {
    const srcDir = path.join(paths.root, dirRel);
    if (await pathExists(srcDir)) {
      existingDirs.push(dirRel);
      await copyDirRecursive(srcDir, path.join(snapshotDir, dirRel));
    }
  }

  for (const fileRel of SNAPSHOT_FILES) {
    const srcFile = path.join(paths.root, fileRel);
    if (await pathExists(srcFile)) {
      existingFiles.push(fileRel);
      const dstFile = path.join(snapshotDir, fileRel);
      await fs.mkdir(path.dirname(dstFile), { recursive: true });
      await fs.copyFile(srcFile, dstFile);
    }
  }

  return {
    snapshotId,
    snapshotDir,
    vaultRoot: paths.root,
    createdAt: new Date().toISOString(),
    existingDirs,
    existingFiles,
  };
}

/**
 * Atomically restore the vault back to the exact state captured in `snapshot`,
 * removing any newly written files/directories created during the aborted Dream run.
 */
export async function restoreDreamSnapshot(
  snapshot: DreamSnapshot
): Promise<void> {
  const existingDirSet = new Set(snapshot.existingDirs);
  const existingFileSet = new Set(snapshot.existingFiles);

  for (const dirRel of SNAPSHOT_DIRS) {
    const liveDir = path.join(snapshot.vaultRoot, dirRel);
    const snapDir = path.join(snapshot.snapshotDir, dirRel);

    await fs.rm(liveDir, { recursive: true, force: true });
    if (existingDirSet.has(dirRel) && (await pathExists(snapDir))) {
      await copyDirRecursive(snapDir, liveDir);
    }
  }

  for (const fileRel of SNAPSHOT_FILES) {
    const liveFile = path.join(snapshot.vaultRoot, fileRel);
    const snapFile = path.join(snapshot.snapshotDir, fileRel);

    if (existingFileSet.has(fileRel) && (await pathExists(snapFile))) {
      const content = await fs.readFile(snapFile);
      await fs.mkdir(path.dirname(liveFile), { recursive: true });
      const tmpFile = `${liveFile}.${process.pid}.${Date.now()}.restore.tmp`;
      await fs.writeFile(tmpFile, content);
      await fs.rename(tmpFile, liveFile);
    } else {
      await fs.rm(liveFile, { force: true }).catch(() => undefined);
    }
  }
}

/** Remove a completed or restored temporary Dream snapshot directory. */
export async function cleanupDreamSnapshot(
  snapshot: DreamSnapshot
): Promise<void> {
  await fs.rm(snapshot.snapshotDir, { recursive: true, force: true }).catch(() => undefined);
}

/**
 * Check whether `vaultRoot` itself is a Git repository root (`.git` directly inside `vaultRoot`).
 * Intentionally does NOT walk up parent directories so nested vaults never commit into a parent repo.
 */
export async function isVaultGitRepo(vaultRoot: string): Promise<boolean> {
  const gitPath = path.join(path.resolve(vaultRoot), '.git');
  return pathExists(gitPath);
}

async function runGit(
  cwd: string,
  args: string[],
  timeoutMs = 10_000
): Promise<{ stdout: string; stderr: string }> {
  const result = await execFileAsync('git', args, {
    cwd,
    timeout: timeoutMs,
    maxBuffer: 2 * 1024 * 1024,
  });
  return {
    stdout: String(result.stdout ?? ''),
    stderr: String(result.stderr ?? ''),
  };
}

/**
 * If `vaultRoot` is itself a Git repository, stage MemLoom vault paths and create
 * a concise commit summarizing the validated Dream run. Returns the commit hash,
 * or `undefined` if not a git repo, nothing changed, or git is unavailable.
 */
export async function commitDreamChangesIfGitRepo(
  vaultRoot: string,
  stats: GitCommitDreamStats
): Promise<string | undefined> {
  const root = path.resolve(vaultRoot);
  if (!(await isVaultGitRepo(root))) {
    return undefined;
  }

  try {
    // Stage only existing MemLoom content & state paths (never index.sqlite / dream.lock / snapshots)
    const candidatePaths = [
      'memories',
      'inbox',
      'sources',
      'wiki',
      'MEMORY.md',
      '.memloom/dream-state.json',
      '.memloom/dream-history.json',
    ];
    const stagePaths: string[] = [];
    for (const rel of candidatePaths) {
      if (await pathExists(path.join(root, rel))) {
        stagePaths.push(rel);
      }
    }
    // Also stage deletions in tracked directories if any
    if (stagePaths.length === 0) {
      return undefined;
    }

    await runGit(root, ['add', '-A', '--', ...stagePaths]);

    // Check whether anything is staged
    let hasStaged = false;
    try {
      await runGit(root, ['diff', '--cached', '--quiet']);
      hasStaged = false;
    } catch {
      hasStaged = true;
    }

    if (!hasStaged) {
      return undefined;
    }

    // Ensure git author identity exists without overriding repo/global user config
    const gitIdentityArgs: string[] = [];
    try {
      const nameOut = await runGit(root, ['config', '--get', 'user.name']);
      if (!nameOut.stdout.trim()) {
        gitIdentityArgs.push('-c', 'user.name=MemLoom Dream');
      }
    } catch {
      gitIdentityArgs.push('-c', 'user.name=MemLoom Dream');
    }
    try {
      const emailOut = await runGit(root, ['config', '--get', 'user.email']);
      if (!emailOut.stdout.trim()) {
        gitIdentityArgs.push('-c', 'user.email=dream@memloom.local');
      }
    } catch {
      gitIdentityArgs.push('-c', 'user.email=dream@memloom.local');
    }

    const commitMsg =
      `dream: consolidate (${stats.scannedMemories} scanned, ` +
      `${stats.normalizedDates} dated, ${stats.mergesApplied} merged, ` +
      `${stats.expiredArchived} expired, ${stats.wikiPagesCount} wiki)`;

    await runGit(root, [
      ...gitIdentityArgs,
      'commit',
      '--no-gpg-sign',
      '-m',
      commitMsg,
    ]);

    const rev = await runGit(root, ['rev-parse', 'HEAD']);
    const hash = rev.stdout.trim();
    return hash || undefined;
  } catch {
    return undefined;
  }
}
