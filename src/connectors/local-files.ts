import { promises as fs } from 'node:fs';
import path from 'node:path';
import type {
  Connector,
  ConnectorSyncOptions,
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
  SUPPORTED_IMPORT_EXTENSIONS,
  parseImportedFileBuffer,
} from './notes-import.js';
import { DEFAULT_PDF_MAX_BYTES } from './pdf.js';

export interface LocalFilesConnectorConfig {
  defaultPaths?: string[];
  maxBytes?: number;
}

/**
 * Universal local directory & file connector (`local-files`).
 *
 * Accepts any local file or directory, enforces strict `fs.realpath` symlink
 * confinement, recursively scans all `SUPPORTED_IMPORT_EXTENSIONS`
 * (`.md`, `.markdown`, `.txt`, `.html`, `.htm`, `.pdf`, `.docx`, `.enex`,
 * `.note`, `.json`), tracks incremental mtime/size/hash cursors, and redacts
 * secrets before emitting `RawDocument[]`.
 */
export class LocalFilesConnector implements Connector {
  readonly name = 'local-files';
  readonly description =
    'Imports local directories or files across Markdown, TXT, HTML, PDF, Word (.docx), Evernote (.enex), Youdao Note (.note), and JSON bookmarks.';

  private readonly defaultPaths: string[];
  private readonly maxBytes: number;

  constructor(config?: LocalFilesConnectorConfig) {
    this.defaultPaths = config?.defaultPaths ?? [];
    this.maxBytes = config?.maxBytes ?? DEFAULT_PDF_MAX_BYTES;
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
    options?: ConnectorSyncOptions
  ): Promise<{ documents: RawDocument[]; nextCursor?: SyncCursor }> {
    const inputPaths = resolveInputPaths(options, this.defaultPaths);
    if (inputPaths.length === 0) {
      throw new Error(
        'local-files connector requires at least one file or directory path (pass `paths: [<dir-or-file>]` or `options: { path: <path> }`).'
      );
    }

    const maxBytes = options?.maxBytes ?? this.maxBytes;
    const prevFiles = getCursorFileMap(options?.cursor);
    const nextFiles: Record<string, FileWatermark> = { ...prevFiles };
    const sinceMs = parseTimestampMs(options?.since);
    const limit = options?.limit;

    const fileToRoot = new Map<string, string>();
    for (const root of inputPaths) {
      const files = await collectMatchingFiles(root, {
        extensions: [...SUPPORTED_IMPORT_EXTENSIONS],
      });
      for (const f of files) {
        if (!fileToRoot.has(f)) {
          fileToRoot.set(f, root);
        }
      }
    }

    const sortedFiles = Array.from(fileToRoot.keys()).sort();
    const documents: RawDocument[] = [];

    for (const filePath of sortedFiles) {
      if (limit !== undefined && documents.length >= limit) {
        break;
      }

      let stat;
      try {
        stat = await fs.stat(filePath);
      } catch {
        continue;
      }

      if (sinceMs !== undefined && stat.mtimeMs < sinceMs) {
        continue;
      }

      if (stat.size > maxBytes) {
        continue;
      }

      const prev = prevFiles[filePath];
      if (prev && prev.mtimeMs === stat.mtimeMs && prev.size === stat.size) {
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
        continue;
      }

      const parsed = await parseImportedFileBuffer(
        rawBuffer,
        path.basename(filePath),
        { maxBytes }
      );

      nextFiles[filePath] = {
        mtimeMs: stat.mtimeMs,
        size: stat.size,
        contentHash: fileHash,
      };

      if (parsed.documents.length === 0) {
        continue;
      }

      const rootDir = fileToRoot.get(filePath) ?? path.dirname(filePath);
      const relPosix =
        rootDir === filePath
          ? path.basename(filePath)
          : path.relative(rootDir, filePath).split(path.sep).join('/');

      const isMulti = parsed.documents.length > 1;

      for (let idx = 0; idx < parsed.documents.length; idx += 1) {
        if (limit !== undefined && documents.length >= limit) {
          break;
        }
        const doc = parsed.documents[idx];
        const uniquePath = isMulti ? `${filePath}#${idx + 1}` : filePath;
        const externalId = isMulti
          ? `local-files:${relPosix}#${idx + 1}`
          : `local-files:${relPosix}`;

        documents.push({
          externalId,
          connector: this.name,
          title: doc.title,
          content: doc.content,
          path: uniquePath,
          ...(doc.url ? { url: doc.url } : {}),
          scope: options?.scope ?? doc.scope,
          tags: Array.from(new Set(['local-files', ...doc.tags])),
          ...(doc.author ? { author: doc.author } : {}),
          createdAt: doc.createdAt ?? stat.birthtime.toISOString(),
          updatedAt: doc.updatedAt ?? stat.mtime.toISOString(),
          contentHash: isMulti
            ? sha256(`${fileHash}:${idx}:${doc.title}`)
            : fileHash,
          metadata: {
            sourceKind: 'local-file',
            relativePath: relPosix,
            format: doc.format,
            redactedCount: doc.redactedCount,
          },
        });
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
        },
      },
    };
  }
}
