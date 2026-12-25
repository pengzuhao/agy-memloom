import { promises as fs } from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';
import type {
  Connector,
  ConnectorSyncOptions,
  RawDocument,
  SyncCursor,
} from '../types.js';
import {
  DEFAULT_TEXT_FILE_MAX_BYTES,
  collectMatchingFiles,
  getCursorFileMap,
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
  /** Whether to redact secrets before emitting documents (defaults to true). */
  redact?: boolean;
}

/**
 * Local Markdown folder & Obsidian vault importer.
 *
 * Preserves YAML frontmatter (`title`, `tags`, `scope`, dates) and inline `#tags`,
 * skips `.obsidian`/`.git`/`node_modules`, and tracks file mtime/size/hash for
 * incremental sync.
 */
export class MarkdownDirConnector implements Connector {
  readonly name = 'markdown-dir';
  readonly description =
    'Imports a local folder of Markdown files or an Obsidian vault with frontmatter preservation and incremental sync.';

  private readonly defaultPaths: string[];
  private readonly excludeDirs: Set<string>;
  private readonly redactByDefault: boolean;

  constructor(config?: MarkdownDirConnectorConfig) {
    this.defaultPaths = config?.defaultPaths ?? [];
    this.excludeDirs = new Set([
      ...DEFAULT_EXCLUDED_DIRS,
      ...(config?.excludeDirs ?? []),
    ]);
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
    options?: ConnectorSyncOptions
  ): Promise<{ documents: RawDocument[]; nextCursor?: SyncCursor }> {
    const inputPaths = resolveInputPaths(options, this.defaultPaths);
    if (inputPaths.length === 0) {
      throw new Error(
        'markdown-dir connector requires at least one path (pass `paths: [<dir>]` or `options: { path: <dir> }`).'
      );
    }

    const extraExclude = Array.isArray(options?.options?.excludeDirs)
      ? (options.options.excludeDirs as unknown[]).filter(
          (v): v is string => typeof v === 'string'
        )
      : [];
    const excludeDirs = new Set([...this.excludeDirs, ...extraExclude]);
    const shouldRedact =
      typeof options?.options?.redact === 'boolean'
        ? options.options.redact
        : this.redactByDefault;

    const prevFiles = getCursorFileMap(options?.cursor);
    const nextFiles: Record<string, FileWatermark> = { ...prevFiles };
    const sinceMs = parseTimestampMs(options?.since);
    const limit = options?.limit;
    const maxBytes = Math.max(1024, options?.maxBytes ?? DEFAULT_TEXT_FILE_MAX_BYTES);

    const fileToRoot = new Map<string, string>();
    for (const root of inputPaths) {
      const files = await collectMatchingFiles(root, {
        extensions: ['.md', '.markdown'],
        excludeDirs,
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

      const rawText = await fs.readFile(filePath, 'utf8');
      const contentHash = sha256(rawText);

      if (prev && prev.contentHash === contentHash) {
        nextFiles[filePath] = {
          mtimeMs: stat.mtimeMs,
          size: stat.size,
          contentHash,
        };
        continue;
      }

      const parsed = parseMarkdownWithFrontmatter(rawText);
      const rootDir = fileToRoot.get(filePath) ?? path.dirname(filePath);
      const relPosix =
        rootDir === filePath
          ? path.basename(filePath)
          : path.relative(rootDir, filePath).split(path.sep).join('/');

      const rawTitle =
        parsed.title ??
        extractFirstHeading(parsed.body) ??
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

      nextFiles[filePath] = {
        mtimeMs: stat.mtimeMs,
        size: stat.size,
        contentHash,
      };

      if (!content) {
        continue;
      }

      const tags = mergeTagLists(
        parsed.tags,
        extractInlineObsidianTags(content)
      );

      documents.push({
        externalId: `markdown:${relPosix}`,
        connector: this.name,
        title,
        content,
        path: filePath,
        scope: options?.scope ?? parsed.scope,
        tags,
        author: parsed.author,
        createdAt: parsed.createdAt ?? stat.birthtime.toISOString(),
        updatedAt: parsed.updatedAt ?? stat.mtime.toISOString(),
        contentHash,
        metadata: {
          sourceKind: 'markdown',
          relativePath: relPosix,
          frontmatter: parsed.frontmatter,
          redactedCount,
        },
      });
    }

    const now = new Date().toISOString();
    const nextCursor: SyncCursor = {
      connector: this.name,
      cursor: now,
      lastSyncedAt: now,
      itemCount: Object.keys(nextFiles).length,
      metadata: {
        files: nextFiles,
      },
    };

    return { documents, nextCursor };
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
    createdAt: normalizeDateField(frontmatter.createdAt ?? frontmatter.created ?? frontmatter.date),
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
  const matches = withoutCode.matchAll(/(?:^|[\s(])#([a-zA-Z0-9\u4e00-\u9fff][a-zA-Z0-9\u4e00-\u9fff/_-]{0,40})/g);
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
