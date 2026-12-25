import { promises as fs } from 'node:fs';
import path from 'node:path';
import { extractText, getDocumentProxy, getMeta } from 'unpdf';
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
import { redactSecretsWithReport } from './redact.js';

export const DEFAULT_PDF_MAX_BYTES = 25 * 1024 * 1024;

export interface ExtractPdfOptions {
  /** Maximum PDF byte length (default 25MB). */
  maxBytes?: number;
  scope?: string;
  tags?: string[];
  sourcePath?: string;
}

export interface ExtractedPdfResult {
  title: string;
  content: string;
  pageCount: number;
  author?: string;
  redactedCount: number;
  contentHash: string;
  document: RawDocument;
}

export interface PdfConnectorConfig {
  defaultPaths?: string[];
  /** Maximum PDF file size in bytes (default 25MB). */
  maxBytes?: number;
}

/**
 * Extract clean, page-separated Markdown and metadata from an in-memory PDF
 * `Buffer` / `Uint8Array`, apply secret redaction, and return both structured
 * metadata and a ready-to-ingest `RawDocument`.
 *
 * Also used directly by `MemLoomEngine.importPdfBuffer` / `POST /api/import`.
 */
export async function extractPdfBuffer(
  buffer: Buffer | Uint8Array,
  filename: string,
  options: ExtractPdfOptions = {}
): Promise<ExtractedPdfResult> {
  const maxBytes = Math.max(1024, options.maxBytes ?? DEFAULT_PDF_MAX_BYTES);
  const safeName = path.basename(filename || 'document.pdf');

  if (!buffer || buffer.byteLength === 0) {
    throw new Error(`PDF "${safeName}" is empty (0 bytes).`);
  }
  if (buffer.byteLength > maxBytes) {
    throw new Error(
      `PDF "${safeName}" exceeds maxBytes limit (${buffer.byteLength} > ${maxBytes} bytes).`
    );
  }

  // Fast magic-header check before passing into PDF.js
  const headerPrefix = Buffer.from(
    buffer.buffer,
    buffer.byteOffset,
    Math.min(buffer.byteLength, 1024)
  ).toString('latin1');
  if (!headerPrefix.includes('%PDF-')) {
    throw new Error(
      `Failed to parse PDF "${safeName}": invalid or corrupted PDF header.`
    );
  }

  // Clone into a fresh Uint8Array so PDF.js worker transfers never detach caller's Buffer
  const pdfBytes = new Uint8Array(buffer.byteLength);
  pdfBytes.set(buffer);

  let rawPages: string[] = [];
  let totalPages = 0;
  let metaTitle: string | undefined;
  let metaAuthor: string | undefined;

  try {
    const pdf = await getDocumentProxy(pdfBytes);
    try {
      const meta = await getMeta(pdf).catch(() => null);
      const info = (meta?.info ?? {}) as Record<string, unknown>;
      if (typeof info.Title === 'string' && info.Title.trim()) {
        metaTitle = info.Title.trim();
      }
      if (typeof info.Author === 'string' && info.Author.trim()) {
        metaAuthor = info.Author.trim();
      }

      const extracted = await extractText(pdf, { mergePages: false });
      totalPages = extracted.totalPages;
      rawPages = Array.isArray(extracted.text)
        ? extracted.text
        : typeof extracted.text === 'string'
          ? [extracted.text]
          : [];
    } finally {
      await (pdf as { cleanup?: () => Promise<void> }).cleanup?.().catch(() => undefined);
    }
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/password|encrypt/i.test(msg)) {
      throw new Error(
        `Failed to parse PDF "${safeName}": file is password-protected or encrypted.`
      );
    }
    throw new Error(`Failed to parse PDF "${safeName}": ${msg}`);
  }

  const cleanedPages = rawPages
    .map((pageText, index) => ({
      pageNum: index + 1,
      text: normalizePdfPageText(pageText),
    }))
    .filter((p) => p.text.length > 0);

  if (cleanedPages.length === 0) {
    throw new Error(
      `PDF "${safeName}" contains no extractable text (it may be empty or scanned/image-only).`
    );
  }

  const pageCount = Math.max(totalPages, cleanedPages.length);
  const rawBody =
    pageCount > 1
      ? cleanedPages
          .map((p) => `## Page ${p.pageNum}\n\n${p.text}`)
          .join('\n\n')
      : cleanedPages[0].text;

  const stemTitle = path
    .basename(safeName, path.extname(safeName))
    .replace(/[-_]+/g, ' ')
    .trim();
  const rawTitle = (metaTitle || stemTitle || 'Untitled PDF').slice(0, 140);

  const redactedTitle = redactSecretsWithReport(rawTitle);
  const redactedBody = redactSecretsWithReport(rawBody);
  const redactedCount =
    redactedTitle.redactedCount + redactedBody.redactedCount;
  const contentHash = sha256(`${redactedTitle.text}\n${redactedBody.text}`);
  const now = new Date().toISOString();

  const tags = Array.from(
    new Set(
      ['pdf', ...(options.tags ?? [])]
        .map((t) => t.trim().toLowerCase())
        .filter(Boolean)
    )
  );

  const externalId = options.sourcePath
    ? `pdf:${options.sourcePath}`
    : `pdf:${safeName}:${contentHash.slice(0, 12)}`;

  const document: RawDocument = {
    externalId,
    connector: 'pdf',
    title: redactedTitle.text,
    content: redactedBody.text,
    path: options.sourcePath ?? safeName,
    scope: options.scope?.trim() || undefined,
    tags,
    ...(metaAuthor ? { author: metaAuthor } : {}),
    createdAt: now,
    updatedAt: now,
    contentHash,
    metadata: {
      sourceKind: 'pdf',
      filename: safeName,
      pageCount,
      redactedCount,
    },
  };

  return {
    title: redactedTitle.text,
    content: redactedBody.text,
    pageCount,
    ...(metaAuthor ? { author: metaAuthor } : {}),
    redactedCount,
    contentHash,
    document,
  };
}

/**
 * Local PDF Connector (`pdf`).
 *
 * Accepts a single `.pdf` file or directory of `.pdf` files with strict symlink
 * confinement (`fs.realpath`), enforces a 25MB default file size cap, extracts
 * page-separated Markdown via `unpdf`, redacts secrets, and syncs incrementally.
 */
export class PdfConnector implements Connector {
  readonly name = 'pdf';
  readonly description =
    'Extracts text and metadata from local PDF files or directories into page-separated Markdown with secret redaction.';

  private readonly defaultPaths: string[];
  private readonly maxBytes: number;

  constructor(config?: PdfConnectorConfig) {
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
        'pdf connector requires at least one PDF file or directory path (pass `paths: [<file-or-dir>]` or `options: { path: <path> }`).'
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
        extensions: ['.pdf'],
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
        throw new Error(
          `PDF "${path.basename(filePath)}" exceeds maxBytes limit (${stat.size} > ${maxBytes} bytes).`
        );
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

      const rootDir = fileToRoot.get(filePath) ?? path.dirname(filePath);
      const relPosix =
        rootDir === filePath
          ? path.basename(filePath)
          : path.relative(rootDir, filePath).split(path.sep).join('/');

      const extracted = await extractPdfBuffer(
        rawBuffer,
        path.basename(filePath),
        {
          maxBytes,
          scope: options?.scope,
          sourcePath: filePath,
        }
      );

      nextFiles[filePath] = {
        mtimeMs: stat.mtimeMs,
        size: stat.size,
        contentHash: fileHash,
      };

      documents.push({
        ...extracted.document,
        externalId: `pdf:${relPosix}`,
        path: filePath,
        createdAt: stat.birthtime.toISOString(),
        updatedAt: stat.mtime.toISOString(),
        contentHash: fileHash,
        metadata: {
          ...extracted.document.metadata,
          relativePath: relPosix,
        },
      });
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

function normalizePdfPageText(text: string): string {
  return text
    .replace(/\r\n/g, '\n')
    .replace(/\u0000/g, '')
    .split('\n')
    .map((line) => line.replace(/[ \t]+/g, ' ').trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
