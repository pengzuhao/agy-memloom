import crypto from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { MemoryStatus, MemoryType } from '../types.js';

const VALID_ID_REGEX = /^[\p{L}\p{N}][\p{L}\p{N}._-]{0,127}$/u;
const MAX_ID_UTF8_BYTES = 180;

const TYPE_ID_PREFIX: Record<MemoryType, string> = {
  postmortem: 'pm',
  rule: 'rule',
  preference: 'pref',
  decision: 'dec',
  lesson: 'les',
  fact: 'fact',
  note: 'note',
  source: 'src',
  working: 'wrk',
};

const LESSONS_EXTERNAL_ID_RE = /^lessons:(L\d+|P\d+)$/i;

/**
 * Convert a title or arbitrary string into a readable, filesystem-safe slug.
 * Preserves ASCII and Unicode/CJK letters & digits while stripping path/shell/URL-unsafe chars.
 */
export function slugify(input: string, maxLength = 40): string {
  const normalized = input
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/g, '');

  const chars = [...normalized];
  const trimmed = chars.slice(0, maxLength).join('').replace(/-+$/g, '');
  return trimmed || 'memory';
}

/** Convert a title into a compact pure-ASCII slug (<= `maxLength` chars) for short filenames/links. */
export function asciiSlugify(input: string, maxLength = 20): string {
  const normalized = input
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');

  return normalized.slice(0, maxLength).replace(/-+$/g, '');
}

/**
 * Generate a compact, ASCII-only, collision-resistant memory ID safe for filenames and URLs.
 * - If `externalId` matches `lessons:(L\d+|P\d+)`, returns deterministic compact ID (`pm-l076` / `pm-p003`).
 * - Otherwise returns `<typePrefix>-<asciiSlug<=20>-<hash8>` (or `<typePrefix>-<hash8>` for non-ASCII titles).
 */
export function generateMemoryId(
  title: string,
  type: MemoryType = 'note',
  externalId?: string
): string {
  if (typeof externalId === 'string') {
    const lessonMatch = externalId.trim().match(LESSONS_EXTERNAL_ID_RE);
    if (lessonMatch?.[1]) {
      return `pm-${lessonMatch[1].toLowerCase()}`;
    }
  }
  const prefix = TYPE_ID_PREFIX[type] ?? 'mem';
  const slug = asciiSlugify(title, 20);
  const suffix = crypto.randomBytes(4).toString('hex');
  return slug ? `${prefix}-${slug}-${suffix}` : `${prefix}-${suffix}`;
}

/** Validate that a memory ID cannot cause path traversal or illegal filename errors. */
export function assertValidMemoryId(id: string): void {
  if (
    !id ||
    typeof id !== 'string' ||
    id.includes('\0') ||
    id.includes('/') ||
    id.includes('\\') ||
    id === '.' ||
    id === '..' ||
    id.includes('..') ||
    Buffer.byteLength(id, 'utf8') > MAX_ID_UTF8_BYTES ||
    !VALID_ID_REGEX.test(id)
  ) {
    throw new Error(
      `Invalid memory ID "${id}": must contain only letters, digits, '.', '_', '-' without path separators or traversal segments.`
    );
  }
}

/**
 * Resolve a vault-relative path safely inside `vaultRoot`, rejecting any path
 * traversal attempt (`../`, absolute escapes, or null bytes).
 */
export function resolveSafeVaultPath(
  vaultRoot: string,
  relativePath: string
): string {
  if (!relativePath || relativePath.includes('\0')) {
    throw new Error(`Invalid vault path: "${relativePath}"`);
  }
  const resolvedRoot = path.resolve(vaultRoot);
  if (path.isAbsolute(relativePath)) {
    const relFromRoot = path.relative(resolvedRoot, path.resolve(relativePath));
    if (
      !relFromRoot ||
      relFromRoot.startsWith('..') ||
      path.isAbsolute(relFromRoot)
    ) {
      throw new Error(
        `Path traversal blocked: "${relativePath}" escapes vault root "${resolvedRoot}"`
      );
    }
    return path.resolve(resolvedRoot, relFromRoot);
  }

  const resolvedTarget = path.resolve(resolvedRoot, relativePath);
  const rel = path.relative(resolvedRoot, resolvedTarget);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(
      `Path traversal blocked: "${relativePath}" escapes vault root "${resolvedRoot}"`
    );
  }
  return resolvedTarget;
}

/**
 * Verify that `targetPath` (via `fs.realpath` if it exists, or via its nearest
 * existing ancestor if not yet created) resolves strictly inside `fs.realpath(vaultRoot)`.
 * Strictly blocks both external symlink escapes and dangling symlinks.
 */
export async function assertSafeVaultTarget(
  vaultRoot: string,
  targetPath: string
): Promise<string> {
  const lexicalRoot = path.resolve(vaultRoot);
  const lexicalTarget = resolveSafeVaultPath(lexicalRoot, targetPath);
  const realRoot = await fs.realpath(lexicalRoot).catch(() => lexicalRoot);

  let lstatEntry;
  try {
    lstatEntry = await fs.lstat(lexicalTarget);
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      throw err;
    }
    lstatEntry = null;
  }

  if (lstatEntry) {
    let realTarget: string;
    try {
      realTarget = await fs.realpath(lexicalTarget);
    } catch {
      throw new Error(
        `Symlink escape or broken symlink blocked: "${targetPath}" cannot be safely resolved inside vault root.`
      );
    }
    const rel = path.relative(realRoot, realTarget);
    if (rel.startsWith('..') || path.isAbsolute(rel)) {
      throw new Error(
        `Symlink escape blocked: "${targetPath}" resolves outside vault root "${realRoot}".`
      );
    }
    return lexicalTarget;
  }

  // Target does not exist yet: ensure nearest existing ancestor stays inside realRoot
  let ancestor = path.dirname(lexicalTarget);
  while (true) {
    try {
      const realAncestor = await fs.realpath(ancestor);
      const rel = path.relative(realRoot, realAncestor);
      if (rel.startsWith('..') || path.isAbsolute(rel)) {
        throw new Error(
          `Symlink escape blocked: parent of "${targetPath}" resolves outside vault root "${realRoot}".`
        );
      }
      break;
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
        const parent = path.dirname(ancestor);
        if (parent === ancestor) break;
        ancestor = parent;
        continue;
      }
      throw err;
    }
  }

  return lexicalTarget;
}

/** Convert an absolute path inside `vaultRoot` to a normalized POSIX relative path. */
export function toVaultRelativePosixPath(
  vaultRoot: string,
  absolutePath: string
): string {
  const resolvedRoot = path.resolve(vaultRoot);
  const resolvedAbs = path.resolve(absolutePath);
  const rel = path.relative(resolvedRoot, resolvedAbs);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(
      `Path "${absolutePath}" is outside vault root "${resolvedRoot}"`
    );
  }
  return rel.split(path.sep).join('/');
}

/** Determine the canonical vault subdirectory ("inbox" | "sources" | "memories") for a memory. */
export function getTargetSubdir(
  status: MemoryStatus,
  type: MemoryType
): 'inbox' | 'sources' | 'memories' {
  if (status === 'inbox') {
    return 'inbox';
  }
  if (type === 'source') {
    return 'sources';
  }
  return 'memories';
}

/** Build the canonical vault-relative POSIX file path for a memory ID, status, and type. */
export function buildMemoryRelativePath(
  id: string,
  status: MemoryStatus,
  type: MemoryType
): string {
  assertValidMemoryId(id);
  const subdir = getTargetSubdir(status, type);
  return `${subdir}/${id}.md`;
}

/**
 * Atomically write text content to `targetPath` using a temp file in the same
 * directory followed by `fs.rename` so readers never observe partial writes.
 */
export async function atomicWriteFile(
  targetPath: string,
  content: string
): Promise<void> {
  const dir = path.dirname(targetPath);
  await fs.mkdir(dir, { recursive: true });
  const base = path.basename(targetPath);
  const tmpName = `.${base}.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  const tmpPath = path.join(dir, tmpName);
  try {
    const handle = await fs.open(tmpPath, 'w', 0o644);
    try {
      await handle.writeFile(content, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    await fs.rename(tmpPath, targetPath);
  } catch (err) {
    await fs.unlink(tmpPath).catch(() => undefined);
    throw err;
  }
}
