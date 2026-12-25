import crypto from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ConnectorSyncOptions, SyncCursor } from '../types.js';

export const DEFAULT_TEXT_FILE_MAX_BYTES = 25 * 1024 * 1024;

export interface FileWatermark {
  mtimeMs: number;
  size: number;
  contentHash?: string;
}

/** Expand leading `~` to the user's home directory and resolve to an absolute path. */
export function expandUserPath(inputPath: string): string {
  if (inputPath === '~') {
    return os.homedir();
  }
  if (inputPath.startsWith('~/') || inputPath.startsWith('~\\')) {
    return path.join(os.homedir(), inputPath.slice(2));
  }
  return path.resolve(inputPath);
}

/** Extract normalized target paths from ConnectorSyncOptions + optional constructor defaults. */
export function resolveInputPaths(
  options?: ConnectorSyncOptions,
  defaultPaths: string[] = []
): string[] {
  const collected: string[] = [];

  if (Array.isArray(options?.paths)) {
    for (const p of options.paths) {
      if (typeof p === 'string' && p.trim()) {
        collected.push(expandUserPath(p.trim()));
      }
    }
  }

  const extra = options?.options;
  if (extra) {
    if (typeof extra.path === 'string' && extra.path.trim()) {
      collected.push(expandUserPath(extra.path.trim()));
    }
    if (typeof extra.dir === 'string' && extra.dir.trim()) {
      collected.push(expandUserPath(extra.dir.trim()));
    }
    if (typeof extra.file === 'string' && extra.file.trim()) {
      collected.push(expandUserPath(extra.file.trim()));
    }
    if (Array.isArray(extra.paths)) {
      for (const p of extra.paths) {
        if (typeof p === 'string' && p.trim()) {
          collected.push(expandUserPath(p.trim()));
        }
      }
    }
  }

  if (collected.length === 0) {
    for (const p of defaultPaths) {
      if (p.trim()) {
        collected.push(expandUserPath(p.trim()));
      }
    }
  }

  return Array.from(new Set(collected));
}

/** Compute a deterministic SHA-256 hex digest for text content. */
export function sha256(content: string): string {
  return crypto.createHash('sha256').update(content, 'utf8').digest('hex');
}

/** Read the stored file watermark map from a SyncCursor. */
export function getCursorFileMap(
  cursor?: SyncCursor
): Record<string, FileWatermark> {
  const rawFiles = cursor?.metadata?.files;
  if (!rawFiles || typeof rawFiles !== 'object' || Array.isArray(rawFiles)) {
    return {};
  }
  const map: Record<string, FileWatermark> = {};
  for (const [key, val] of Object.entries(rawFiles as Record<string, unknown>)) {
    if (!val || typeof val !== 'object' || Array.isArray(val)) continue;
    const rec = val as Record<string, unknown>;
    if (typeof rec.mtimeMs === 'number' && typeof rec.size === 'number') {
      map[key] = {
        mtimeMs: rec.mtimeMs,
        size: rec.size,
        ...(typeof rec.contentHash === 'string'
          ? { contentHash: rec.contentHash }
          : {}),
      };
    }
  }
  return map;
}

/** Parse an ISO timestamp into epoch ms, returning undefined if invalid. */
export function parseTimestampMs(value?: string): number | undefined {
  if (!value) return undefined;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : undefined;
}

export interface WalkFilesOptions {
  extensions?: string[];
  fileNames?: string[];
  excludeDirs?: Set<string>;
  includeHiddenDirs?: boolean;
  maxDepth?: number;
}

const DEFAULT_EXCLUDED_DIRS = new Set([
  '.git',
  'node_modules',
  '.obsidian',
  '.memloom',
  '.trash',
  'dist',
  'build',
]);

const SENSITIVE_DIR_SEGMENTS = new Set([
  '.ssh',
  '.aws',
  '.kube',
  '.gnupg',
  '.docker',
  '.azure',
  '.aliyun',
]);

const SENSITIVE_DIR_PAIRS: Array<[string, string]> = [
  ['.config', 'gh'],
  ['.config', 'gcloud'],
];

const SENSITIVE_EXACT_SYSTEM_PATHS = new Set([
  '/etc/shadow',
  '/etc/passwd',
  '/private/etc/shadow',
  '/private/etc/passwd',
]);

const SENSITIVE_EXACT_FILENAMES = new Set([
  '.env',
  'id_rsa',
  'id_ed25519',
  'id_ecdsa',
  'id_dsa',
  'kubeconfig',
  'credentials',
  'application_default_credentials.json',
  '.netrc',
  '.npmrc',
  '.pypirc',
]);

const SENSITIVE_FILE_EXTENSIONS = ['.pem', '.key', '.p12', '.pfx'];

/**
 * Synchronously check whether a path points inside a sensitive credential
 * directory or matches a sensitive credential filename (case-insensitive).
 */
export function isSensitivePathString(targetPath: string): boolean {
  if (!targetPath || typeof targetPath !== 'string') return false;
  const resolved = path.resolve(targetPath);
  const posixLower = resolved.split(path.sep).join('/').toLowerCase();

  if (
    SENSITIVE_EXACT_SYSTEM_PATHS.has(posixLower) ||
    Array.from(SENSITIVE_EXACT_SYSTEM_PATHS).some((sys) =>
      posixLower.startsWith(`${sys}/`)
    )
  ) {
    return true;
  }

  const segments = posixLower.split('/').filter(Boolean);
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i]!;
    if (SENSITIVE_DIR_SEGMENTS.has(seg)) {
      return true;
    }
    if (i + 1 < segments.length) {
      const next = segments[i + 1]!;
      for (const [a, b] of SENSITIVE_DIR_PAIRS) {
        if (seg === a && next === b) {
          return true;
        }
      }
    }
  }

  const base = segments[segments.length - 1] ?? '';
  if (
    SENSITIVE_EXACT_FILENAMES.has(base) ||
    base.startsWith('.env.') ||
    SENSITIVE_FILE_EXTENSIONS.some((ext) => base.endsWith(ext))
  ) {
    return true;
  }

  return false;
}

/**
 * Verify that neither `targetPath` nor its symlink-resolved `fs.realpath`
 * points to a sensitive credential directory or file.
 */
export async function assertNotSensitivePath(targetPath: string): Promise<void> {
  if (isSensitivePathString(targetPath)) {
    throw new Error(`Blocked sensitive credential path: "${targetPath}"`);
  }
  const realTarget = await fs.realpath(targetPath).catch(() => null);
  if (realTarget && isSensitivePathString(realTarget)) {
    throw new Error(
      `Blocked sensitive credential path: "${targetPath}" resolves to "${realTarget}"`
    );
  }
}

function isWithinRoot(realTarget: string, realRoot: string): boolean {
  const rel = path.relative(realRoot, realTarget);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/**
 * Recursively collect matching files from a file or directory root, guarding
 * against sensitive credential paths, symlink cycles, external symlink escapes,
 * and excluded directories.
 */
export async function collectMatchingFiles(
  rootPath: string,
  options: WalkFilesOptions = {}
): Promise<string[]> {
  // Reject explicit targeting of sensitive credential directories or files
  await assertNotSensitivePath(rootPath);

  const results: string[] = [];
  const visitedDirs = new Set<string>();
  const excludeDirs = options.excludeDirs ?? DEFAULT_EXCLUDED_DIRS;
  const extensions = options.extensions?.map((e) => e.toLowerCase());
  const fileNames = options.fileNames?.map((n) => n.toLowerCase());
  const maxDepth = options.maxDepth ?? 16;

  let rootStat;
  try {
    rootStat = await fs.stat(rootPath);
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return [];
    }
    throw err;
  }

  const resolvedRoot = await fs.realpath(rootPath).catch(() => path.resolve(rootPath));

  const matchesFile = (filePath: string): boolean => {
    const base = path.basename(filePath).toLowerCase();
    if (fileNames && fileNames.includes(base)) {
      return true;
    }
    if (extensions && extensions.some((ext) => base.endsWith(ext))) {
      return true;
    }
    return !fileNames && !extensions;
  };

  if (rootStat.isFile()) {
    if (matchesFile(rootPath)) {
      results.push(rootPath);
    }
    return results;
  }

  if (!rootStat.isDirectory()) {
    return results;
  }

  const walk = async (dirPath: string, depth: number): Promise<void> => {
    if (depth > maxDepth) return;
    if (isSensitivePathString(dirPath)) return;
    const realDir = await fs.realpath(dirPath).catch(() => null);
    if (!realDir || !isWithinRoot(realDir, resolvedRoot) || isSensitivePathString(realDir)) {
      return;
    }
    if (visitedDirs.has(realDir)) return;
    visitedDirs.add(realDir);

    let entries;
    try {
      entries = await fs.readdir(dirPath, { withFileTypes: true });
    } catch {
      return;
    }

    for (const dirent of entries) {
      const fullPath = path.join(dirPath, dirent.name);
      if (isSensitivePathString(fullPath)) {
        continue;
      }
      if (dirent.isDirectory()) {
        if (excludeDirs.has(dirent.name)) continue;
        if (
          !options.includeHiddenDirs &&
          dirent.name.startsWith('.') &&
          dirent.name !== '.system_generated'
        ) {
          continue;
        }
        await walk(fullPath, depth + 1);
      } else if (dirent.isFile()) {
        if (dirent.name.startsWith('.') || dirent.name.endsWith('.tmp')) {
          continue;
        }
        if (matchesFile(fullPath)) {
          const realFile = await fs.realpath(fullPath).catch(() => null);
          if (
            realFile &&
            isWithinRoot(realFile, resolvedRoot) &&
            !isSensitivePathString(realFile)
          ) {
            results.push(fullPath);
          }
        }
      } else if (dirent.isSymbolicLink()) {
        const realTarget = await fs.realpath(fullPath).catch(() => null);
        if (
          !realTarget ||
          !isWithinRoot(realTarget, resolvedRoot) ||
          isSensitivePathString(realTarget)
        ) {
          // Reject symlinks escaping outside the configured root or into sensitive paths
          continue;
        }
        const stat = await fs.stat(realTarget).catch(() => null);
        if (!stat) continue;
        if (stat.isDirectory()) {
          if (excludeDirs.has(dirent.name)) continue;
          if (
            !options.includeHiddenDirs &&
            dirent.name.startsWith('.') &&
            dirent.name !== '.system_generated'
          ) {
            continue;
          }
          await walk(fullPath, depth + 1);
        } else if (stat.isFile() && matchesFile(fullPath)) {
          if (dirent.name.startsWith('.') || dirent.name.endsWith('.tmp')) {
            continue;
          }
          results.push(fullPath);
        }
      }
    }
  };

  await walk(rootPath, 0);
  results.sort();
  return results;
}
