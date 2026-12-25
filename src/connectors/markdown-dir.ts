import { promises as fs, type Stats } from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';
import type {
  Connector,
  ConnectorSyncOptions,
  MemoryType,
  RawDocument,
  SyncCursor,
} from '../types.js';
import {
  DEFAULT_TEXT_FILE_MAX_BYTES,
  collectMatchingFiles,
  parseTimestampMs,
  resolveInputPaths,
  sha256,
  type FileWatermark,
} from './fs-utils.js';
import { redactSecretsWithReport } from './redact.js';

const DEFAULT_EXCLUDED_DIRS = new Set([
  '.obsidian',
  '.git',
  'node_modules',
  '.memloom',
  '.trash',
  'dist',
  'build',
]);

export interface MarkdownDirConnectorConfig {
  defaultPaths?: string[];
  excludeDirs?: string[];
  exclude?: string[];
  /** Whether to redact secrets before emitting documents (defaults to true). */
  redact?: boolean;
}

// @contract: src/types.ts
export interface MarkdownDirSyncOptions extends ConnectorSyncOptions {
  /** Glob patterns to exclude (e.g. `INDEX.md`, `archive/**`, `personal/**`, `projects/**`). */
  exclude?: string[];
  /** Target memory type hint (e.g. `'postmortem'`, `'rule'`, `'lesson'`, `'source'`). */
  sourceType?: MemoryType;
  /** Pin synced memories for decay/TTL immunity. */
  pinned?: boolean;
  /** Mark synced memories as verbatim immutable body. */
  verbatim?: boolean;
  /** Enforce read-only external source sync (never mutate external `.md` files). */
  readOnly?: boolean;
  /** Emit `deletedExternalIds` for deleted/excluded files so downstream pipeline archives orphans. */
  pruneMissing?: boolean;
}

// @contract: src/types.ts
export interface MarkdownDirFetchResult {
  documents: RawDocument[];
  nextCursor?: SyncCursor;
  deletedExternalIds?: string[];
  deletedPaths?: string[];
}

interface MarkdownFileWatermark extends FileWatermark {
  rawHash?: string;
  externalId?: string;
  relPosix?: string;
}

/** Compute deterministic SHA-256 over a normalized Markdown body. */
export function computeNormalizedBodyHash(body: string): string {
  const normalized = (body ?? '')
    .replace(/^\uFEFF/, '')
    .replace(/\r\n/g, '\n')
    .trim();
  return sha256(normalized);
}

/**
 * Match a POSIX relative path against a simple gitignore/glob exclude pattern
 * (supports `*`, `?`, `**`, `dir/**`, `dir/`, and unanchored filename globs like `INDEX.md`).
 */
export function matchesExcludeGlob(relPosix: string, rawPattern: string): boolean {
  const rel = relPosix.replace(/\\/g, '/').replace(/^\/+/, '');
  const trimmed = rawPattern.trim().replace(/\\/g, '/');
  if (!trimmed || !rel) return false;

  const anchored = trimmed.startsWith('./') || trimmed.startsWith('/');
  const pattern = trimmed.replace(/^(?:\.\/|\/)+/, '');
  if (!pattern) return false;

  // Directory prefix shorthand: `archive/**` or `archive/`
  if (pattern.endsWith('/**')) {
    const prefix = pattern.slice(0, -3).replace(/\/+$/, '');
    if (prefix && !prefix.includes('*') && !prefix.includes('?')) {
      return rel === prefix || rel.startsWith(`${prefix}/`);
    }
  }
  if (pattern.endsWith('/')) {
    const prefix = pattern.slice(0, -1);
    if (prefix && !prefix.includes('*') && !prefix.includes('?')) {
      return rel === prefix || rel.startsWith(`${prefix}/`);
    }
  }

  const re = compileGlobRegExp(pattern);
  if (re.test(rel)) {
    return true;
  }

  // Unanchored pattern without `/` (e.g. `INDEX.md`, `*.draft.md`) also matches basename at any depth
  if (!anchored && !pattern.includes('/')) {
    const base = path.posix.basename(rel);
    return re.test(base);
  }

  return false;
}

function compileGlobRegExp(pattern: string): RegExp {
  let out = '^';
  let i = 0;
  while (i < pattern.length) {
    const ch = pattern[i]!;
    if (ch === '*') {
      if (pattern[i + 1] === '*') {
        if (pattern[i + 2] === '/') {
          out += '(?:.*/)?';
          i += 3;
          continue;
        }
        out += '.*';
        i += 2;
        continue;
      }
      out += '[^/]*';
      i += 1;
      continue;
    }
    if (ch === '?') {
      out += '[^/]';
      i += 1;
      continue;
    }
    out += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    i += 1;
  }
  out += '$';
  return new RegExp(out);
}

/**
 * Extract a path-independent stable `externalId` for lesson/postmortem documents:
 * - H1 `# L076 ...` or `# P003 ...` -> `lessons:L076` / `lessons:P003`
 * - Filename `L076-foo.md` or `P003_bar.md` -> `lessons:L076` / `lessons:P003`
 * - Otherwise -> `markdown:<relPosix>`
 */
export function extractStableLessonExternalId(
  headingOrTitle: string | undefined,
  filePath: string,
  relPosix: string
): string {
  const headingMatch = headingOrTitle
    ?.trim()
    .match(/^\[?([LP]\d{2,5})\]?(?=[\s:：\-–—\]\.]|$)/i);
  if (headingMatch?.[1]) {
    return `lessons:${headingMatch[1].toUpperCase()}`;
  }

  const stem = path.basename(filePath, path.extname(filePath)).trim();
  const fileMatch = stem.match(/^([LP]\d{2,5})(?=[_\-\s.]|$)/i);
  if (fileMatch?.[1]) {
    return `lessons:${fileMatch[1].toUpperCase()}`;
  }

  return `markdown:${relPosix}`;
}

/**
 * Local Markdown folder & Obsidian vault importer (Dual-Surface Read-Only Sync).
 *
 * Preserves YAML frontmatter (`title`, `tags`, `scope`, dates), parses inline
 * `~/Desktop/lessons/` metadata (`**记录日期**`, `**环境**`, `**标签**`, `## 现象`),
 * decouples stable `externalId` / `contentHash` / `relPosix`, reconciles renames
 * in-place, and emits `deletedExternalIds` when `pruneMissing: true`.
 * NEVER mutates external `.md` files.
 */
export class MarkdownDirConnector implements Connector {
  readonly name = 'markdown-dir';
  readonly description =
    'Imports a local folder of Markdown files or an Obsidian vault with frontmatter & inline lesson metadata preservation, rename tracking, and read-only incremental sync.';

  private readonly defaultPaths: string[];
  private readonly excludeDirs: Set<string>;
  private readonly defaultExcludeGlobs: string[];
  private readonly redactByDefault: boolean;

  constructor(config?: MarkdownDirConnectorConfig) {
    this.defaultPaths = config?.defaultPaths ?? [];
    this.excludeDirs = new Set([
      ...DEFAULT_EXCLUDED_DIRS,
      ...(config?.excludeDirs ?? []),
    ]);
    this.defaultExcludeGlobs = Array.isArray(config?.exclude)
      ? config.exclude.filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
      : [];
    this.redactByDefault = config?.redact ?? true;
  }

  validateConfig(config: Record<string, unknown>): boolean {
    const hasPath = typeof config.path === 'string' && config.path.trim().length > 0;
    const hasDir = typeof config.dir === 'string' && config.dir.trim().length > 0;
    const hasPaths =
      Array.isArray(config.paths) &&
      config.paths.length > 0 &&
      config.paths.every((p) => typeof p === 'string');
    return hasPath || hasDir || hasPaths;
  }

  async fetch(
    options?: MarkdownDirSyncOptions
  ): Promise<MarkdownDirFetchResult> {
    const inputPaths = resolveInputPaths(options, this.defaultPaths);
    if (inputPaths.length === 0) {
      throw new Error(
        'markdown-dir connector requires at least one path (pass `paths: [<dir>]` or `options: { path: <dir> }`).'
      );
    }

    const extraOpts = options?.options ?? {};
    const extraExcludeDirs = Array.isArray(extraOpts.excludeDirs)
      ? (extraOpts.excludeDirs as unknown[]).filter(
          (v): v is string => typeof v === 'string'
        )
      : [];
    const excludeDirs = new Set([...this.excludeDirs, ...extraExcludeDirs]);

    const excludeGlobs = collectStringList(
      this.defaultExcludeGlobs,
      options?.exclude,
      extraOpts.exclude
    );
    const sourceType =
      options?.sourceType ??
      (typeof extraOpts.sourceType === 'string'
        ? (extraOpts.sourceType as MemoryType)
        : undefined);
    const pinned =
      typeof options?.pinned === 'boolean'
        ? options.pinned
        : typeof extraOpts.pinned === 'boolean'
          ? extraOpts.pinned
          : undefined;
    const verbatim =
      typeof options?.verbatim === 'boolean'
        ? options.verbatim
        : typeof extraOpts.verbatim === 'boolean'
          ? extraOpts.verbatim
          : undefined;
    // External Markdown directories are strictly read-only by default
    const readOnly =
      typeof options?.readOnly === 'boolean'
        ? options.readOnly
        : typeof extraOpts.readOnly === 'boolean'
          ? extraOpts.readOnly
          : true;
    const pruneMissing =
      options?.pruneMissing === true || extraOpts.pruneMissing === true;

    const shouldRedact =
      typeof extraOpts.redact === 'boolean'
        ? extraOpts.redact
        : this.redactByDefault;

    const prevFiles = getMarkdownCursorFileMap(options?.cursor);
    const nextFiles: Record<string, MarkdownFileWatermark> = {};
    const sinceMs = parseTimestampMs(options?.since);
    const limit = options?.limit;
    const maxBytes = Math.max(1024, options?.maxBytes ?? DEFAULT_TEXT_FILE_MAX_BYTES);

    // Collect all candidate Markdown files across inputPaths and filter out excluded globs
    const fileToRoot = new Map<string, string>();
    const fileToRel = new Map<string, string>();
    for (const root of inputPaths) {
      const files = await collectMatchingFiles(root, {
        extensions: ['.md', '.markdown'],
        excludeDirs,
      });
      for (const f of files) {
        const relPosix =
          root === f
            ? path.basename(f)
            : path.relative(root, f).split(path.sep).join('/');
        if (
          excludeGlobs.length > 0 &&
          excludeGlobs.some((pat) => matchesExcludeGlob(relPosix, pat))
        ) {
          continue;
        }
        if (!fileToRoot.has(f)) {
          fileToRoot.set(f, root);
          fileToRel.set(f, relPosix);
        }
      }
    }

    const sortedFiles = Array.from(fileToRoot.keys()).sort();
    const presentFileSet = new Set(sortedFiles);

    // Partition previous cursor entries:
    // - Entries outside the scanned inputPaths are preserved untouched in nextFiles.
    // - Entries inside inputPaths that are no longer in presentFileSet enter `missingMap`
    //   for rename reconciliation or deletion/pruning (fixing the `{ ...prevFiles }` leak).
    const missingMap = new Map<string, MarkdownFileWatermark>();
    for (const [oldPath, wm] of Object.entries(prevFiles)) {
      if (presentFileSet.has(oldPath)) {
        continue;
      }
      if (isPathUnderAnyRoot(oldPath, inputPaths)) {
        missingMap.set(oldPath, wm);
      } else {
        nextFiles[oldPath] = wm;
      }
    }

    const documents: RawDocument[] = [];
    const seenExternalIds = new Set<string>();
    let hitLimit = false;

    for (const filePath of sortedFiles) {
      const relPosix = fileToRel.get(filePath) ?? path.basename(filePath);
      const prev = prevFiles[filePath];

      if (limit !== undefined && documents.length >= limit) {
        hitLimit = true;
        if (prev) {
          nextFiles[filePath] = prev;
        }
        continue;
      }

      let stat: Stats;
      try {
        stat = await fs.stat(filePath);
      } catch {
        continue;
      }

      if (sinceMs !== undefined && stat.mtimeMs < sinceMs) {
        if (prev) {
          nextFiles[filePath] = prev;
        }
        continue;
      }

      if (stat.size > maxBytes) {
        if (prev) {
          nextFiles[filePath] = prev;
        }
        continue;
      }

      if (prev && prev.mtimeMs === stat.mtimeMs && prev.size === stat.size) {
        nextFiles[filePath] = prev;
        if (prev.externalId) {
          seenExternalIds.add(prev.externalId);
        }
        continue;
      }

      const rawText = await fs.readFile(filePath, 'utf8');
      const rawHash = sha256(rawText);
      const parsed = parseMarkdownWithFrontmatter(rawText);
      const hasFrontmatter = Object.keys(parsed.frontmatter).length > 0;
      const firstHeading = extractFirstHeading(parsed.body);
      const rawTitle =
        parsed.title ??
        firstHeading ??
        path.basename(filePath, path.extname(filePath)).replace(/[-_]+/g, ' ').trim();

      let title = rawTitle || 'Untitled Note';
      let content = parsed.body.trim();
      let redactedCount = 0;

      if (shouldRedact) {
        const redactedTitle = redactSecretsWithReport(title);
        const redactedBody = redactSecretsWithReport(content);
        title = redactedTitle.text;
        content = redactedBody.text;
        redactedCount =
          redactedTitle.redactedCount + redactedBody.redactedCount;
      }

      const bodyHash = computeNormalizedBodyHash(content);
      let externalId = extractStableLessonExternalId(
        firstHeading ?? parsed.title,
        filePath,
        relPosix
      );
      if (seenExternalIds.has(externalId)) {
        externalId = `markdown:${relPosix}`;
      }
      seenExternalIds.add(externalId);

      // Unchanged file check (mtime/size touched without content change)
      if (
        prev &&
        (prev.rawHash
          ? prev.rawHash === rawHash
          : prev.contentHash === rawHash || prev.contentHash === bodyHash)
      ) {
        nextFiles[filePath] = {
          mtimeMs: stat.mtimeMs,
          size: stat.size,
          contentHash: bodyHash,
          rawHash,
          externalId: prev.externalId ?? externalId,
          relPosix,
        };
        continue;
      }

      nextFiles[filePath] = {
        mtimeMs: stat.mtimeMs,
        size: stat.size,
        contentHash: bodyHash,
        rawHash,
        externalId,
        relPosix,
      };

      if (!content) {
        continue;
      }

      // Reconcile moved/renamed files against missing entries from prevFiles:
      // 1) Matching stable externalId (e.g. lessons:L076 moved to another subfolder)
      // 2) Matching normalized body contentHash (or rawHash for legacy cursors)
      let matchedMissingPath: string | undefined;
      let matchedMissingWm: MarkdownFileWatermark | undefined;
      if (!prev && missingMap.size > 0) {
        for (const [oldPath, wm] of missingMap.entries()) {
          if (wm.externalId && wm.externalId === externalId) {
            matchedMissingPath = oldPath;
            matchedMissingWm = wm;
            break;
          }
        }
        if (!matchedMissingPath) {
          for (const [oldPath, wm] of missingMap.entries()) {
            if (
              (wm.contentHash && wm.contentHash === bodyHash) ||
              (wm.contentHash && wm.contentHash === rawHash) ||
              (wm.rawHash && wm.rawHash === rawHash)
            ) {
              matchedMissingPath = oldPath;
              matchedMissingWm = wm;
              break;
            }
          }
        }
        if (matchedMissingPath) {
          missingMap.delete(matchedMissingPath);
        }
      }

      // Parse inline ~/Desktop/lessons/ metadata when frontmatter is absent (or fills missing fields)
      const inlineMeta = parseInlineLessonMetadata(content, title);
      const effectiveCreatedAt =
        parsed.createdAt ??
        (!hasFrontmatter ? inlineMeta.createdAt : inlineMeta.createdAt) ??
        stat.birthtime.toISOString();
      const effectiveValidFrom =
        parsed.createdAt ?? inlineMeta.createdAt ?? undefined;
      const effectiveEnv =
        (typeof parsed.frontmatter.env === 'string' && parsed.frontmatter.env.trim()
          ? parsed.frontmatter.env.trim()
          : undefined) ?? inlineMeta.env;
      const effectiveSymptom =
        (typeof parsed.frontmatter.symptom === 'string' &&
        parsed.frontmatter.symptom.trim()
          ? parsed.frontmatter.symptom.trim().slice(0, 150)
          : undefined) ?? inlineMeta.symptom;

      const tags = mergeTagLists(
        parsed.tags,
        mergeTagLists(inlineMeta.tags, extractInlineObsidianTags(content))
      );

      documents.push({
        externalId,
        connector: this.name,
        title,
        content,
        path: filePath,
        scope: options?.scope ?? parsed.scope,
        tags,
        author: parsed.author,
        createdAt: effectiveCreatedAt,
        updatedAt: parsed.updatedAt ?? stat.mtime.toISOString(),
        contentHash: bodyHash,
        metadata: {
          sourceKind: 'markdown',
          relativePath: relPosix,
          frontmatter: parsed.frontmatter,
          redactedCount,
          readOnly,
          ...(effectiveValidFrom ? { validFrom: effectiveValidFrom } : {}),
          ...(effectiveEnv ? { env: effectiveEnv } : {}),
          ...(effectiveSymptom ? { symptom: effectiveSymptom } : {}),
          ...(sourceType ? { sourceType } : {}),
          ...(pinned !== undefined ? { pinned } : {}),
          ...(verbatim !== undefined ? { verbatim } : {}),
          ...(matchedMissingPath
            ? {
                renamedFrom: matchedMissingWm?.relPosix ?? matchedMissingPath,
                previousPath: matchedMissingPath,
                ...(matchedMissingWm?.externalId
                  ? { previousExternalId: matchedMissingWm.externalId }
                  : {}),
              }
            : {}),
        },
      });
    }

    // Reconcile truly deleted/excluded files (skip pruning if limit cut the scan short)
    const deletedExternalIds: string[] = [];
    const deletedPaths: string[] = [];
    if (hitLimit) {
      // Partial scan: preserve unreconciled missing entries so they are not prematurely pruned
      for (const [oldPath, wm] of missingMap.entries()) {
        nextFiles[oldPath] = wm;
      }
    } else if (missingMap.size > 0) {
      for (const [oldPath, wm] of missingMap.entries()) {
        deletedPaths.push(oldPath);
        if (wm.externalId) {
          deletedExternalIds.push(wm.externalId);
        } else if (wm.relPosix) {
          deletedExternalIds.push(`markdown:${wm.relPosix}`);
        } else {
          deletedExternalIds.push(oldPath);
        }
      }
    }

    const now = new Date().toISOString();
    const nextCursor: SyncCursor = {
      connector: this.name,
      cursor: now,
      lastSyncedAt: now,
      itemCount: Object.keys(nextFiles).length,
      metadata: {
        files: nextFiles,
        ...(pruneMissing && deletedExternalIds.length > 0
          ? { deletedExternalIds, deletedPaths }
          : {}),
      },
    };

    return {
      documents,
      nextCursor,
      ...(pruneMissing && deletedExternalIds.length > 0
        ? { deletedExternalIds, deletedPaths }
        : {}),
    };
  }
}

interface ParsedMarkdownFile {
  frontmatter: Record<string, unknown>;
  body: string;
  title?: string;
  tags: string[];
  scope?: string;
  author?: string;
  createdAt?: string;
  updatedAt?: string;
}

export interface ParsedInlineLessonMetadata {
  createdAt?: string;
  env?: string;
  tags: string[];
  symptom?: string;
}

/**
 * Parse inline metadata conventions used by `~/Desktop/lessons/` files when YAML
 * frontmatter is absent:
 * - `**记录日期**` / `- **日期**` -> ISO `createdAt` / `validFrom`
 * - `**环境**` / `- **环境**` -> `env`
 * - `**标签**：\`a\` \`b\`` -> normalized `tags`
 * - First 1–2 lines of `## 现象` (or H1 / table keywords) -> `symptom` (`<= 150` chars)
 */
export function parseInlineLessonMetadata(
  body: string,
  title?: string
): ParsedInlineLessonMetadata {
  const normalized = (body ?? '').replace(/\r\n/g, '\n');
  const withoutCode = normalized.replace(/```[\s\S]*?```/g, '\n');

  let createdAt: string | undefined;
  let env: string | undefined;
  const tags: string[] = [];

  const headerLines = withoutCode.split('\n').slice(0, 60);
  for (const rawLine of headerLines) {
    const line = rawLine.trim();
    if (!line) continue;

    // 1. Date: `**记录日期**：2026-03-15`, `- **日期**: 2026-03-15`, `| 记录日期 | 2026-03-15 |`
    if (!createdAt) {
      const dateMatch =
        line.match(
          /^(?:[-*•>]\s*)*(?:\*\*|__)?(?:记录日期|日期|Date|Recorded)(?:\*\*|__)?\s*[：:]\s*(.+)$/i
        ) ??
        line.match(/^\|\s*(?:\*\*|__)?(?:记录日期|日期)(?:\*\*|__)?\s*\|\s*([^|]+)\|/i);
      if (dateMatch?.[1]) {
        const cleanedDate = extractDateCandidate(dateMatch[1]);
        const iso = normalizeDateField(cleanedDate);
        if (iso) createdAt = iso;
      }
    }

    // 2. Env: `**环境**：prod-k8s / ACK`, `- **环境**: staging`, `| 环境 | prod |`
    if (!env) {
      const envMatch =
        line.match(
          /^(?:[-*•>]\s*)*(?:\*\*|__)?(?:环境|Environment|Env)(?:\*\*|__)?\s*[：:]\s*(.+)$/i
        ) ??
        line.match(/^\|\s*(?:\*\*|__)?(?:环境|Environment|Env)(?:\*\*|__)?\s*\|\s*([^|]+)\|/i);
      if (envMatch?.[1]) {
        const cleanedEnv = envMatch[1]
          .replace(/\|.*$/, '')
          .replace(/`([^`]+)`/g, '$1')
          .replace(/\*\*([^*]+)\*\*/g, '$1')
          .trim();
        if (cleanedEnv && !/^[-:\s]+$/.test(cleanedEnv)) {
          env = cleanedEnv.slice(0, 120);
        }
      }
    }

    // 3. Tags: `**标签**：\`k8s\` \`eci\` \`imagecache\`` or `- **标签**: a, b`
    const tagsMatch =
      line.match(
        /^(?:[-*•>]\s*)*(?:\*\*|__)?(?:标签|Tags?)(?:\*\*|__)?\s*[：:]\s*(.+)$/i
      ) ??
      line.match(/^\|\s*(?:\*\*|__)?(?:标签|Tags?)(?:\*\*|__)?\s*\|\s*([^|]+)\|/i);
    if (tagsMatch?.[1]) {
      const rawTagSegment = tagsMatch[1].replace(/\|.*$/, '').trim();
      const backtickTags = Array.from(rawTagSegment.matchAll(/`([^`\n]+)`/g))
        .map((m) => m[1]?.trim().replace(/^#/, '').toLowerCase() ?? '')
        .filter(Boolean);
      if (backtickTags.length > 0) {
        tags.push(...backtickTags);
      } else {
        for (const part of rawTagSegment.split(/[,，、;\s]+/)) {
          const cleaned = part
            .replace(/^[-*`#]+|[`*]+$/g, '')
            .trim()
            .toLowerCase();
          if (cleaned) tags.push(cleaned);
        }
      }
    }
  }

  const symptom = extractLessonSymptom(normalized, title);

  return {
    ...(createdAt ? { createdAt } : {}),
    ...(env ? { env } : {}),
    tags: mergeTagLists(tags, []),
    ...(symptom ? { symptom } : {}),
  };
}

function extractDateCandidate(raw: string): string {
  const cleaned = raw
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .trim();
  const isoLike = cleaned.match(
    /(\d{4}[-/.]\d{1,2}[-/.]\d{1,2}(?:[T\s]\d{1,2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?)?)/
  );
  if (isoLike?.[1]) {
    const parts = isoLike[1].replace(/[/.]/g, '-');
    // Zero-pad month/day when written as e.g. 2026-3-5
    return parts.replace(
      /^(\d{4})-(\d{1,2})-(\d{1,2})/,
      (_m, y: string, mo: string, d: string) =>
        `${y}-${mo.padStart(2, '0')}-${d.padStart(2, '0')}`
    );
  }
  return cleaned;
}

function extractLessonSymptom(body: string, title?: string): string | undefined {
  // 1. Prefer `## 现象` / `## 故障现象` / `## 问题现象` / `## 症状` / `## Symptom(s)`
  const sectionMatch = body.match(
    /^#{2,3}\s+(?:(?:故障|问题)?现象|症状|Symptoms?)(?=$|[\s:：（(\[])[^\n]*\n([\s\S]*?)(?=\n#{1,3}\s+|$)/im
  );
  if (sectionMatch?.[1]) {
    const lines = sectionMatch[1]
      .split('\n')
      .map((l) => l.trim())
      .filter(
        (l) =>
          l.length > 0 &&
          !l.startsWith('```') &&
          !/^\|?[\s:-]+\|[\s|:-]*$/.test(l)
      )
      .map((l) =>
        l
          .replace(/^[-*•>]\s+/, '')
          .replace(/^\|\s*|\s*\|$/g, '')
          .replace(/\s*\|\s*/g, ' · ')
          .replace(/\*\*([^*]+)\*\*/g, '$1')
          .replace(/`([^`]+)`/g, '$1')
          .replace(/\s+/g, ' ')
          .trim()
      )
      .filter((l) => l.length >= 2);

    if (lines.length > 0) {
      const joined = lines.slice(0, 2).join(' ').replace(/\s+/g, ' ').trim();
      return truncateSymptom(joined, 150);
    }
  }

  // 2. Fallback: inline `**现象**：...` or table row `| 现象 | ... |`
  const inlineMatch =
    body.match(
      /^(?:[-*•>]\s*)*(?:\*\*|__)?(?:故障现象|现象|症状|Symptom)(?:\*\*|__)?\s*[：:]\s*(.+)$/im
    ) ??
    body.match(/^\|\s*(?:\*\*|__)?(?:现象|症状|报错)(?:\*\*|__)?\s*\|\s*([^|]+)\|/im);
  if (inlineMatch?.[1]) {
    const cleaned = inlineMatch[1]
      .replace(/\*\*([^*]+)\*\*/g, '$1')
      .replace(/`([^`]+)`/g, '$1')
      .replace(/\s+/g, ' ')
      .trim();
    if (cleaned) {
      return truncateSymptom(cleaned, 150);
    }
  }

  // 3. Fallback: H1 heading / title (plus table keywords if present)
  const h1 = extractFirstHeading(body) ?? title?.trim();
  if (h1) {
    const cleanedH1 = h1.replace(/`([^`]+)`/g, '$1').replace(/\s+/g, ' ').trim();
    if (cleanedH1) {
      return truncateSymptom(cleanedH1, 150);
    }
  }

  return undefined;
}

function truncateSymptom(text: string, maxChars: number): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  if (flat.length <= maxChars) return flat;
  return `${flat.slice(0, maxChars - 1).trimEnd()}…`;
}

function getMarkdownCursorFileMap(
  cursor?: SyncCursor
): Record<string, MarkdownFileWatermark> {
  const rawFiles = cursor?.metadata?.files;
  if (!rawFiles || typeof rawFiles !== 'object' || Array.isArray(rawFiles)) {
    return {};
  }
  const map: Record<string, MarkdownFileWatermark> = {};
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
        ...(typeof rec.rawHash === 'string' ? { rawHash: rec.rawHash } : {}),
        ...(typeof rec.externalId === 'string'
          ? { externalId: rec.externalId }
          : {}),
        ...(typeof rec.relPosix === 'string' ? { relPosix: rec.relPosix } : {}),
      };
    }
  }
  return map;
}

function isPathUnderAnyRoot(targetPath: string, roots: string[]): boolean {
  const resolvedTarget = path.resolve(targetPath);
  for (const root of roots) {
    const resolvedRoot = path.resolve(root);
    if (resolvedTarget === resolvedRoot) return true;
    const rel = path.relative(resolvedRoot, resolvedTarget);
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
      return true;
    }
  }
  return false;
}

function collectStringList(...sources: unknown[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const src of sources) {
    if (Array.isArray(src)) {
      for (const item of src) {
        if (typeof item === 'string' && item.trim() && !seen.has(item.trim())) {
          seen.add(item.trim());
          out.push(item.trim());
        }
      }
    } else if (typeof src === 'string' && src.trim()) {
      for (const part of src.split(',')) {
        const cleaned = part.trim();
        if (cleaned && !seen.has(cleaned)) {
          seen.add(cleaned);
          out.push(cleaned);
        }
      }
    }
  }
  return out;
}

function parseMarkdownWithFrontmatter(raw: string): ParsedMarkdownFile {
  const normalized = raw.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  const match = normalized.match(
    /^---[ \t]*\n([\s\S]*?)\n---[ \t]*(?:\n([\s\S]*))?$/
  );
  let frontmatter: Record<string, unknown> = {};
  let body = normalized;

  if (match) {
    try {
      const parsed = YAML.parse(match[1] ?? '');
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        frontmatter = parsed as Record<string, unknown>;
      }
      body = (match[2] ?? '').replace(/^\n+/, '');
    } catch {
      // Malformed YAML frontmatter: preserve full markdown content cleanly
      frontmatter = {};
      body = normalized;
    }
  }

  const rawTags = frontmatter.tags;
  const tags: string[] = [];
  if (Array.isArray(rawTags)) {
    for (const t of rawTags) {
      if (typeof t === 'string' && t.trim()) {
        tags.push(t.trim().replace(/^#/, '').toLowerCase());
      }
    }
  } else if (typeof rawTags === 'string') {
    for (const part of rawTags.split(/[,\s]+/)) {
      const cleaned = part.trim().replace(/^#/, '').toLowerCase();
      if (cleaned) tags.push(cleaned);
    }
  }

  return {
    frontmatter,
    body,
    title:
      typeof frontmatter.title === 'string' && frontmatter.title.trim()
        ? frontmatter.title.trim()
        : undefined,
    tags,
    scope:
      typeof frontmatter.scope === 'string' && frontmatter.scope.trim()
        ? frontmatter.scope.trim()
        : undefined,
    author:
      typeof frontmatter.author === 'string' && frontmatter.author.trim()
        ? frontmatter.author.trim()
        : undefined,
    createdAt: normalizeDateField(
      frontmatter.createdAt ?? frontmatter.created ?? frontmatter.date
    ),
    updatedAt: normalizeDateField(frontmatter.updatedAt ?? frontmatter.updated),
  };
}

function normalizeDateField(val: unknown): string | undefined {
  if (val instanceof Date && !Number.isNaN(val.getTime())) {
    return val.toISOString();
  }
  if (typeof val === 'string' && val.trim()) {
    const ms = Date.parse(val.trim());
    return Number.isFinite(ms) ? new Date(ms).toISOString() : undefined;
  }
  return undefined;
}

function extractFirstHeading(body: string): string | undefined {
  const match = body.match(/^#\s+(.+)$/m);
  return match?.[1]?.trim();
}

function extractInlineObsidianTags(body: string): string[] {
  // Remove fenced code blocks before scanning inline #tags
  const withoutCode = body.replace(/```[\s\S]*?```/g, '');
  const matches = withoutCode.matchAll(
    /(?:^|[\s(])#([a-zA-Z0-9\u4e00-\u9fff][a-zA-Z0-9\u4e00-\u9fff/_-]{0,40})/g
  );
  const tags: string[] = [];
  for (const m of matches) {
    if (m[1]) {
      tags.push(m[1].toLowerCase());
    }
  }
  return tags;
}

function mergeTagLists(a: string[], b: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of [...a, ...b]) {
    const cleaned = item.trim().toLowerCase();
    if (cleaned && !seen.has(cleaned)) {
      seen.add(cleaned);
      out.push(cleaned);
    }
  }
  return out;
}
