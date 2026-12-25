import { promises as fs } from 'node:fs';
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
  collectMatchingFiles,
  getCursorFileMap,
  parseTimestampMs,
  resolveInputPaths,
  sha256,
  type FileWatermark,
} from './fs-utils.js';
import {
  computeNormalizedBodyHash,
  extractStableLessonExternalId,
  matchesExcludeGlob,
  parseInlineLessonMetadata,
} from './markdown-dir.js';
import {
  SUPPORTED_IMPORT_EXTENSIONS,
  parseImportedFileBuffer,
  type ImportedNoteDocument,
} from './notes-import.js';
import { DEFAULT_PDF_MAX_BYTES } from './pdf.js';
import { redactSecretsWithReport } from './redact.js';

export interface LocalFilesConnectorConfig {
  defaultPaths?: string[];
  maxBytes?: number;
  exclude?: string[];
}

// @contract: src/types.ts
export interface LocalFilesSyncOptions extends ConnectorSyncOptions {
  /** Skip 6000-char chunk splitting when importing long local files. */
  noChunk?: boolean;
  /** Glob patterns to exclude (e.g. `INDEX.md`, `archive/**`). */
  exclude?: string[];
  /** Target memory type hint (e.g. `'postmortem'`, `'rule'`, `'lesson'`, `'source'`). */
  sourceType?: MemoryType;
  /** Pin synced memories for decay/TTL immunity. */
  pinned?: boolean;
  /** Mark synced memories as verbatim immutable body. */
  verbatim?: boolean;
  /** Enforce read-only external source sync. */
  readOnly?: boolean;
  /** Emit `deletedExternalIds` for deleted/excluded files. */
  pruneMissing?: boolean;
}

// @contract: src/types.ts
export interface LocalFilesFetchResult {
  documents: RawDocument[];
  nextCursor?: SyncCursor;
  deletedExternalIds?: string[];
  deletedPaths?: string[];
}

/**
 * Universal local directory & file connector (`local-files`).
 *
 * Accepts any local file or directory, enforces strict `fs.realpath` symlink
 * confinement, recursively scans all `SUPPORTED_IMPORT_EXTENSIONS`
 * (`.md`, `.markdown`, `.txt`, `.html`, `.htm`, `.pdf`, `.docx`, `.enex`,
 * `.note`, `.json`), tracks incremental mtime/size/hash cursors, supports
 * `noChunk: true` to preserve long documents intact, and redacts secrets before
 * emitting `RawDocument[]`.
 */
export class LocalFilesConnector implements Connector {
  readonly name = 'local-files';
  readonly description =
    'Imports local directories or files across Markdown, TXT, HTML, PDF, Word (.docx), Evernote (.enex), Youdao Note (.note), and JSON bookmarks.';

  private readonly defaultPaths: string[];
  private readonly maxBytes: number;
  private readonly defaultExcludeGlobs: string[];

  constructor(config?: LocalFilesConnectorConfig) {
    this.defaultPaths = config?.defaultPaths ?? [];
    this.maxBytes = config?.maxBytes ?? DEFAULT_PDF_MAX_BYTES;
    this.defaultExcludeGlobs = Array.isArray(config?.exclude)
      ? config.exclude.filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
      : [];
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
    options?: LocalFilesSyncOptions
  ): Promise<LocalFilesFetchResult> {
    const inputPaths = resolveInputPaths(options, this.defaultPaths);
    if (inputPaths.length === 0) {
      throw new Error(
        'local-files connector requires at least one file or directory path (pass `paths: [<dir-or-file>]` or `options: { path: <path> }`).'
      );
    }

    const extraOpts = options?.options ?? {};
    const noChunk =
      options?.noChunk === true || extraOpts.noChunk === true;
    const pruneMissing =
      options?.pruneMissing === true || extraOpts.pruneMissing === true;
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
    const readOnly =
      typeof options?.readOnly === 'boolean'
        ? options.readOnly
        : typeof extraOpts.readOnly === 'boolean'
          ? extraOpts.readOnly
          : true;

    const excludeGlobs = collectExcludeGlobs(
      this.defaultExcludeGlobs,
      options?.exclude,
      extraOpts.exclude
    );

    const maxBytes = options?.maxBytes ?? this.maxBytes;
    const prevFiles = getCursorFileMap(options?.cursor);
    const prevMetaExternalIds = readExternalIdMap(options?.cursor);
    const nextFiles: Record<string, FileWatermark> = {};
    const nextExternalIds: Record<string, string[]> = {};
    const sinceMs = parseTimestampMs(options?.since);
    const limit = options?.limit;

    const fileToRoot = new Map<string, string>();
    const fileToRel = new Map<string, string>();
    for (const root of inputPaths) {
      const files = await collectMatchingFiles(root, {
        extensions: [...SUPPORTED_IMPORT_EXTENSIONS],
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
    const presentSet = new Set(sortedFiles);
    const missingPaths: string[] = [];

    for (const [oldPath, wm] of Object.entries(prevFiles)) {
      if (presentSet.has(oldPath)) continue;
      if (isPathUnderRoots(oldPath, inputPaths)) {
        missingPaths.push(oldPath);
      } else {
        nextFiles[oldPath] = wm;
        if (prevMetaExternalIds[oldPath]) {
          nextExternalIds[oldPath] = prevMetaExternalIds[oldPath]!;
        }
      }
    }

    const documents: RawDocument[] = [];
    let hitLimit = false;

    for (const filePath of sortedFiles) {
      const prev = prevFiles[filePath];
      if (limit !== undefined && documents.length >= limit) {
        hitLimit = true;
        if (prev) {
          nextFiles[filePath] = prev;
          if (prevMetaExternalIds[filePath]) {
            nextExternalIds[filePath] = prevMetaExternalIds[filePath]!;
          }
        }
        continue;
      }

      let stat;
      try {
        stat = await fs.stat(filePath);
      } catch {
        continue;
      }

      if (sinceMs !== undefined && stat.mtimeMs < sinceMs) {
        if (prev) {
          nextFiles[filePath] = prev;
          if (prevMetaExternalIds[filePath]) {
            nextExternalIds[filePath] = prevMetaExternalIds[filePath]!;
          }
        }
        continue;
      }

      if (stat.size > maxBytes) {
        if (prev) {
          nextFiles[filePath] = prev;
          if (prevMetaExternalIds[filePath]) {
            nextExternalIds[filePath] = prevMetaExternalIds[filePath]!;
          }
        }
        continue;
      }

      if (prev && prev.mtimeMs === stat.mtimeMs && prev.size === stat.size) {
        nextFiles[filePath] = prev;
        if (prevMetaExternalIds[filePath]) {
          nextExternalIds[filePath] = prevMetaExternalIds[filePath]!;
        }
        continue;
      }

      const rawBuffer = await fs.readFile(filePath);
      const fileHash = sha256(rawBuffer.toString('base64'));

      if (prev && prev.contentHash === fileHash) {
        nextFiles[filePath] = {
          mtimeMs: stat.mtimeMs,
          size: stat.size,
          contentHash: fileHash,
        };
        if (prevMetaExternalIds[filePath]) {
          nextExternalIds[filePath] = prevMetaExternalIds[filePath]!;
        }
        continue;
      }

      const parsedDocs = noChunk
        ? await parseFileUnchunked(rawBuffer, path.basename(filePath), maxBytes)
        : (
            await parseImportedFileBuffer(rawBuffer, path.basename(filePath), {
              maxBytes,
            })
          ).documents;

      nextFiles[filePath] = {
        mtimeMs: stat.mtimeMs,
        size: stat.size,
        contentHash: fileHash,
      };

      if (parsedDocs.length === 0) {
        continue;
      }

      const relPosix = fileToRel.get(filePath) ?? path.basename(filePath);
      const isMulti = parsedDocs.length > 1;
      const emittedIds: string[] = [];

      for (let idx = 0; idx < parsedDocs.length; idx += 1) {
        if (limit !== undefined && documents.length >= limit) {
          hitLimit = true;
          break;
        }
        const doc = parsedDocs[idx]!;
        const uniquePath = isMulti ? `${filePath}#${idx + 1}` : filePath;
        const isMarkdown = doc.format === 'markdown';
        const lessonExternalId =
          isMarkdown && !isMulti
            ? extractStableLessonExternalId(doc.title, filePath, relPosix)
            : undefined;
        const externalId =
          lessonExternalId && lessonExternalId.startsWith('lessons:')
            ? lessonExternalId
            : isMulti
              ? `local-files:${relPosix}#${idx + 1}`
              : `local-files:${relPosix}`;
        emittedIds.push(externalId);

        const inlineMeta = isMarkdown
          ? parseInlineLessonMetadata(doc.content, doc.title)
          : undefined;
        const bodyHash = computeNormalizedBodyHash(doc.content);

        documents.push({
          externalId,
          connector: this.name,
          title: doc.title,
          content: doc.content,
          path: uniquePath,
          ...(doc.url ? { url: doc.url } : {}),
          scope: options?.scope ?? doc.scope,
          tags: Array.from(
            new Set([
              'local-files',
              ...doc.tags,
              ...(inlineMeta?.tags ?? []),
            ])
          ),
          ...(doc.author ? { author: doc.author } : {}),
          createdAt:
            doc.createdAt ?? inlineMeta?.createdAt ?? stat.birthtime.toISOString(),
          updatedAt: doc.updatedAt ?? stat.mtime.toISOString(),
          contentHash: isMulti
            ? sha256(`${fileHash}:${idx}:${doc.title}`)
            : bodyHash,
          metadata: {
            sourceKind: 'local-file',
            relativePath: relPosix,
            format: doc.format,
            redactedCount: doc.redactedCount,
            readOnly,
            ...(noChunk ? { noChunk: true } : {}),
            ...(inlineMeta?.createdAt ? { validFrom: inlineMeta.createdAt } : {}),
            ...(inlineMeta?.env ? { env: inlineMeta.env } : {}),
            ...(inlineMeta?.symptom ? { symptom: inlineMeta.symptom } : {}),
            ...(sourceType ? { sourceType } : {}),
            ...(pinned !== undefined ? { pinned } : {}),
            ...(verbatim !== undefined ? { verbatim } : {}),
          },
        });
      }

      if (emittedIds.length > 0) {
        nextExternalIds[filePath] = emittedIds;
      }
    }

    const deletedExternalIds: string[] = [];
    const deletedPaths: string[] = [];
    if (hitLimit) {
      for (const oldPath of missingPaths) {
        if (prevFiles[oldPath]) {
          nextFiles[oldPath] = prevFiles[oldPath]!;
        }
        if (prevMetaExternalIds[oldPath]) {
          nextExternalIds[oldPath] = prevMetaExternalIds[oldPath]!;
        }
      }
    } else {
      for (const oldPath of missingPaths) {
        deletedPaths.push(oldPath);
        const oldIds = prevMetaExternalIds[oldPath];
        if (oldIds && oldIds.length > 0) {
          deletedExternalIds.push(...oldIds);
        } else {
          deletedExternalIds.push(oldPath);
        }
      }
    }

    const now = new Date().toISOString();
    return {
      documents,
      nextCursor: {
        connector: this.name,
        cursor: now,
        lastSyncedAt: now,
        itemCount: Object.keys(nextFiles).length,
        metadata: {
          files: nextFiles,
          externalIds: nextExternalIds,
          ...(pruneMissing && deletedExternalIds.length > 0
            ? { deletedExternalIds, deletedPaths }
            : {}),
        },
      },
      ...(pruneMissing && deletedExternalIds.length > 0
        ? { deletedExternalIds, deletedPaths }
        : {}),
    };
  }
}

/**
 * Parse a local file without 6000-char chunk splitting:
 * - `.md`/`.markdown`/`.txt` are parsed directly preserving exact body verbatim.
 * - Other formats are parsed via `parseImportedFileBuffer` and any `(Part i/n)`
 *   chunks are coalesced back into a single unchunked document.
 */
async function parseFileUnchunked(
  rawBuffer: Buffer,
  filename: string,
  maxBytes: number
): Promise<ImportedNoteDocument[]> {
  if (!rawBuffer || rawBuffer.byteLength === 0 || rawBuffer.byteLength > maxBytes) {
    return [];
  }
  const safeName = path.basename(filename || 'imported-file');
  const ext = path.extname(safeName).toLowerCase();
  const stemTitle =
    path.basename(safeName, ext).replace(/[-_]+/g, ' ').trim() ||
    'Untitled Note';

  if (ext === '.md' || ext === '.markdown') {
    const normalized = rawBuffer
      .toString('utf8')
      .replace(/^\uFEFF/, '')
      .replace(/\r\n/g, '\n');
    const fmMatch = normalized.match(
      /^---[ \t]*\n([\s\S]*?)\n---[ \t]*(?:\n([\s\S]*))?$/
    );
    let frontmatter: Record<string, unknown> = {};
    let body = normalized;
    if (fmMatch) {
      try {
        const parsed = YAML.parse(fmMatch[1] ?? '');
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          frontmatter = parsed as Record<string, unknown>;
        }
        body = (fmMatch[2] ?? '').replace(/^\n+/, '');
      } catch {
        frontmatter = {};
        body = normalized;
      }
    }
    const trimmedBody = body.trim();
    if (!trimmedBody) return [];

    const fmTitle =
      typeof frontmatter.title === 'string' && frontmatter.title.trim()
        ? frontmatter.title.trim()
        : undefined;
    const h1 = trimmedBody.match(/^#\s+(.+)$/m)?.[1]?.trim();

    const tags = new Set<string>();
    const rawTags = frontmatter.tags;
    if (Array.isArray(rawTags)) {
      for (const t of rawTags) {
        if (typeof t === 'string' && t.trim()) {
          tags.add(t.trim().replace(/^#/, '').toLowerCase());
        }
      }
    } else if (typeof rawTags === 'string') {
      for (const part of rawTags.split(/[,\s]+/)) {
        const cleaned = part.trim().replace(/^#/, '').toLowerCase();
        if (cleaned) tags.add(cleaned);
      }
    }
    const withoutCode = trimmedBody.replace(/```[\s\S]*?```/g, '');
    for (const m of withoutCode.matchAll(
      /(?:^|[\s(])#([a-zA-Z0-9\u4e00-\u9fff][a-zA-Z0-9\u4e00-\u9fff/_-]{0,40})/g
    )) {
      if (m[1]) tags.add(m[1].toLowerCase());
    }

    const redactedTitle = redactSecretsWithReport(
      (fmTitle || h1 || stemTitle).slice(0, 140)
    );
    const redactedBody = redactSecretsWithReport(trimmedBody);

    return [
      {
        title: redactedTitle.text,
        content: redactedBody.text,
        tags: Array.from(tags),
        format: 'markdown',
        ...(typeof frontmatter.scope === 'string' && frontmatter.scope.trim()
          ? { scope: frontmatter.scope.trim() }
          : {}),
        ...(typeof frontmatter.author === 'string' && frontmatter.author.trim()
          ? { author: frontmatter.author.trim() }
          : {}),
        createdAt: parseOptionalDate(
          frontmatter.createdAt ?? frontmatter.created ?? frontmatter.date
        ),
        updatedAt: parseOptionalDate(frontmatter.updatedAt ?? frontmatter.updated),
        redactedCount: redactedTitle.redactedCount + redactedBody.redactedCount,
      },
    ];
  }

  if (ext === '.txt') {
    const raw = rawBuffer.toString('utf8').replace(/\r\n/g, '\n').trim();
    if (!raw) return [];
    const redactedTitle = redactSecretsWithReport(stemTitle.slice(0, 140));
    const redactedBody = redactSecretsWithReport(raw);
    return [
      {
        title: redactedTitle.text,
        content: redactedBody.text,
        tags: ['txt'],
        format: 'txt',
        redactedCount: redactedTitle.redactedCount + redactedBody.redactedCount,
      },
    ];
  }

  // Other formats (.html, .pdf, .docx, .enex, .note, .json): parse and coalesce any `(Part i/n)` chunks
  const parsed = await parseImportedFileBuffer(rawBuffer, safeName, { maxBytes });
  return coalescePartChunks(parsed.documents);
}

const PART_SUFFIX_RE = /^([\s\S]+?)\s+\(Part\s+(\d+)\/(\d+)\)$/;

function coalescePartChunks(
  docs: ImportedNoteDocument[]
): ImportedNoteDocument[] {
  if (docs.length <= 1) return docs;
  const out: ImportedNoteDocument[] = [];
  let i = 0;
  while (i < docs.length) {
    const cur = docs[i]!;
    const match = cur.title.match(PART_SUFFIX_RE);
    if (match && Number(match[2]) === 1) {
      const baseTitle = match[1]!;
      const total = Number(match[3]);
      if (total > 1 && i + total <= docs.length) {
        let allMatch = true;
        for (let k = 0; k < total; k += 1) {
          if (docs[i + k]!.title !== `${baseTitle} (Part ${k + 1}/${total})`) {
            allMatch = false;
            break;
          }
        }
        if (allMatch) {
          const slice = docs.slice(i, i + total);
          out.push({
            ...cur,
            title: baseTitle,
            content: slice.map((d) => d.content).join('\n\n'),
            redactedCount: slice.reduce((sum, d) => sum + d.redactedCount, 0),
          });
          i += total;
          continue;
        }
      }
    }
    out.push(cur);
    i += 1;
  }
  return out;
}

function parseOptionalDate(val: unknown): string | undefined {
  if (val instanceof Date && !Number.isNaN(val.getTime())) {
    return val.toISOString();
  }
  if (typeof val === 'string' && val.trim()) {
    const ms = Date.parse(val.trim());
    return Number.isFinite(ms) ? new Date(ms).toISOString() : undefined;
  }
  return undefined;
}

function readExternalIdMap(cursor?: SyncCursor): Record<string, string[]> {
  const raw = cursor?.metadata?.externalIds;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {};
  }
  const out: Record<string, string[]> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (Array.isArray(v)) {
      const ids = v.filter((x): x is string => typeof x === 'string' && x.length > 0);
      if (ids.length > 0) out[k] = ids;
    }
  }
  return out;
}

function isPathUnderRoots(targetPath: string, roots: string[]): boolean {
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

function collectExcludeGlobs(...sources: unknown[]): string[] {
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
