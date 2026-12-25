import { promises as fs } from 'node:fs';
import path from 'node:path';
import type {
  Connector,
  ConnectorSyncOptions,
  RawDocument,
  SyncCursor,
} from '../types.js';
import {
  DEFAULT_TEXT_FILE_MAX_BYTES,
  collectMatchingFiles,
  parseTimestampMs,
  resolveInputPaths,
  sha256,
} from './fs-utils.js';
import { redactSecretsWithReport } from './redact.js';

export interface BookmarkRecord {
  id?: string | number;
  title?: string;
  url?: string;
  content?: string;
  notes?: string;
  note?: string;
  summary?: string;
  highlight?: string;
  highlights?: Array<string | { text?: string; note?: string }>;
  tags?: string[] | string;
  scope?: string;
  author?: string;
  createdAt?: string;
  created_at?: string;
  updatedAt?: string;
  updated_at?: string;
}

/**
 * Reference structured third-party software importer (<160 lines).
 *
 * Imports JSON bookmarks, web clips, and Readwise-style highlights from a
 * JSON file, directory of JSON files, or in-memory `options.items` array.
 */
export class BookmarksJsonConnector implements Connector {
  readonly name = 'bookmarks-json';
  readonly description =
    'Imports structured JSON bookmarks, web clips, and Readwise-style highlights.';

  private readonly defaultPaths: string[];

  constructor(config?: { defaultPaths?: string[] }) {
    this.defaultPaths = config?.defaultPaths ?? [];
  }

  async fetch(
    options?: ConnectorSyncOptions
  ): Promise<{ documents: RawDocument[]; nextCursor?: SyncCursor }> {
    const prevHashes = readItemHashMap(options?.cursor);
    const nextHashes: Record<string, string> = { ...prevHashes };
    const sinceMs = parseTimestampMs(options?.since);
    const limit = options?.limit;

    const loadedItems: Array<{ record: BookmarkRecord; sourceFile?: string }> = [];

    if (Array.isArray(options?.options?.items)) {
      for (const item of options.options.items) {
        if (item && typeof item === 'object') {
          loadedItems.push({ record: item as BookmarkRecord });
        }
      }
    } else {
      const inputPaths = resolveInputPaths(options, this.defaultPaths);
      if (inputPaths.length === 0) {
        throw new Error(
          'bookmarks-json connector requires a JSON file/directory path or `options.items`.'
        );
      }

      const jsonFiles: string[] = [];
      for (const root of inputPaths) {
        const found = await collectMatchingFiles(root, { extensions: ['.json'] });
        jsonFiles.push(...found);
      }

      const maxBytes = Math.max(1024, options?.maxBytes ?? DEFAULT_TEXT_FILE_MAX_BYTES);
      for (const filePath of jsonFiles) {
        let stat;
        try {
          stat = await fs.stat(filePath);
        } catch {
          continue;
        }
        if (stat.size > maxBytes) {
          continue;
        }
        const raw = await fs.readFile(filePath, 'utf8');
        let parsed: unknown;
        try {
          parsed = JSON.parse(raw) as unknown;
        } catch {
          // Skip malformed JSON files gracefully so one corrupt file never aborts a multi-file batch
          continue;
        }
        for (const item of extractBookmarkRecords(parsed)) {
          loadedItems.push({ record: item, sourceFile: filePath });
        }
      }
    }

    const documents: RawDocument[] = [];

    for (const { record, sourceFile } of loadedItems) {
      if (limit !== undefined && documents.length >= limit) {
        break;
      }

      const createdAt = record.createdAt ?? record.created_at;
      const updatedAt = record.updatedAt ?? record.updated_at ?? createdAt;
      const itemMs = parseTimestampMs(updatedAt ?? createdAt);
      if (sinceMs !== undefined && itemMs !== undefined && itemMs < sinceMs) {
        continue;
      }

      const rawTitle = (record.title?.trim() || record.url?.trim() || 'Untitled Bookmark');
      const rawBody = buildBookmarkMarkdown(record);
      if (!rawBody) {
        continue;
      }

      const externalKey =
        record.id !== undefined
          ? String(record.id)
          : record.url?.trim() || sha256(`${rawTitle}\n${rawBody}`).slice(0, 16);
      const externalId = `bookmark:${externalKey}`;

      const redactedTitle = redactSecretsWithReport(rawTitle);
      const redactedBody = redactSecretsWithReport(rawBody);
      const contentHash = sha256(`${redactedTitle.text}\n${redactedBody.text}`);

      if (prevHashes[externalId] === contentHash) {
        continue;
      }
      nextHashes[externalId] = contentHash;

      documents.push({
        externalId,
        connector: this.name,
        title: redactedTitle.text,
        content: redactedBody.text,
        url: record.url?.trim() || undefined,
        path: sourceFile,
        scope: options?.scope ?? record.scope?.trim(),
        tags: normalizeBookmarkTags(record.tags),
        author: record.author?.trim() || undefined,
        createdAt,
        updatedAt,
        contentHash,
        metadata: {
          sourceKind: 'bookmark',
          url: record.url?.trim(),
          sourceFile: sourceFile ? path.basename(sourceFile) : undefined,
          redactedCount:
            redactedTitle.redactedCount + redactedBody.redactedCount,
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
        itemCount: Object.keys(nextHashes).length,
        metadata: { items: nextHashes },
      },
    };
  }
}

function extractBookmarkRecords(parsed: unknown): BookmarkRecord[] {
  if (Array.isArray(parsed)) {
    return parsed.filter((v): v is BookmarkRecord => Boolean(v && typeof v === 'object'));
  }
  if (parsed && typeof parsed === 'object') {
    const obj = parsed as Record<string, unknown>;
    const list = obj.bookmarks ?? obj.items ?? obj.highlights ?? obj.results;
    if (Array.isArray(list)) {
      return list.filter((v): v is BookmarkRecord => Boolean(v && typeof v === 'object'));
    }
  }
  return [];
}

function buildBookmarkMarkdown(record: BookmarkRecord): string {
  const sections: string[] = [];
  if (record.url?.trim()) {
    sections.push(`Source: ${record.url.trim()}`);
  }
  if (record.summary?.trim()) {
    sections.push(record.summary.trim());
  }
  if (record.content?.trim()) {
    sections.push(record.content.trim());
  }
  const notes = record.notes?.trim() || record.note?.trim();
  if (notes) {
    sections.push(`### Notes\n${notes}`);
  }
  if (record.highlight?.trim()) {
    sections.push(`> ${record.highlight.trim()}`);
  }
  if (Array.isArray(record.highlights) && record.highlights.length > 0) {
    const lines = record.highlights
      .map((h) => {
        if (typeof h === 'string' && h.trim()) return `> ${h.trim()}`;
        if (h && typeof h === 'object' && typeof h.text === 'string' && h.text.trim()) {
          return h.note?.trim()
            ? `> ${h.text.trim()}\n\nNote: ${h.note.trim()}`
            : `> ${h.text.trim()}`;
        }
        return '';
      })
      .filter(Boolean);
    if (lines.length > 0) {
      sections.push(`### Highlights\n${lines.join('\n\n')}`);
    }
  }
  return sections.join('\n\n').trim();
}

function normalizeBookmarkTags(tags?: string[] | string): string[] {
  const base = ['bookmark'];
  if (Array.isArray(tags)) {
    for (const t of tags) {
      if (typeof t === 'string' && t.trim()) {
        base.push(t.trim().replace(/^#/, '').toLowerCase());
      }
    }
  } else if (typeof tags === 'string') {
    for (const part of tags.split(',')) {
      const cleaned = part.trim().replace(/^#/, '').toLowerCase();
      if (cleaned) base.push(cleaned);
    }
  }
  return Array.from(new Set(base));
}

function readItemHashMap(cursor?: SyncCursor): Record<string, string> {
  const raw = cursor?.metadata?.items;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {};
  }
  const result: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === 'string') result[k] = v;
  }
  return result;
}
