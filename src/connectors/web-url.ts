import { promises as fs } from 'node:fs';
import type {
  Connector,
  ConnectorSyncOptions,
  RawDocument,
  SyncCursor,
} from '../types.js';
import { assertNotSensitivePath, resolveInputPaths, sha256 } from './fs-utils.js';
import { htmlToMarkdown } from './html-to-md.js';
import {
  LONG_DOCUMENT_CHUNK_THRESHOLD,
  chunkLongMarkdown,
} from './notes-import.js';
import { redactSecretsWithReport } from './redact.js';
import {
  safeFetchPublicUrl,
  type DnsLookupFn,
  type SafeFetchOptions,
} from './ssrf.js';

export interface FetchWebUrlOptions extends SafeFetchOptions {
  scope?: string;
  tags?: string[];
}

/**
 * Fetch a single public web URL with strict SSRF protection, convert HTML to
 * clean Markdown, redact secrets, and return a `RawDocument`.
 *
 * Also used directly by `MemLoomEngine.importWebUrl` / `POST /api/import`.
 */
export async function fetchWebUrlDocument(
  rawUrl: string,
  options: FetchWebUrlOptions = {}
): Promise<RawDocument> {
  const fetched = await safeFetchPublicUrl(rawUrl, options);
  const contentType = fetched.contentType;
  const parsedFinalUrl = new URL(fetched.finalUrl);

  let rawTitle: string | undefined;
  let rawBody: string;
  let author: string | undefined;

  if (
    contentType.includes('html') ||
    contentType === 'application/xhtml+xml' ||
    (!contentType && /^\s*<(?:!doctype|html|head|body|article|main|h1)/i.test(fetched.text))
  ) {
    const converted = htmlToMarkdown(fetched.text, fetched.finalUrl);
    rawTitle = converted.title;
    rawBody = converted.markdown;
    author = converted.author;
  } else if (
    contentType.includes('markdown') ||
    contentType.startsWith('text/') ||
    contentType === 'application/json' ||
    contentType === 'application/xml'
  ) {
    rawBody = fetched.text.replace(/\r\n/g, '\n').trim();
    const h1 = rawBody.match(/^#\s+(.+)$/m);
    if (h1?.[1]) {
      rawTitle = h1[1].trim();
    }
  } else {
    throw new Error(
      `Unsupported content type "${contentType}" from "${fetched.finalUrl}" (expected HTML, Markdown, or plain text)`
    );
  }

  if (!rawBody.trim()) {
    throw new Error(
      `No readable text content extracted from "${fetched.finalUrl}"`
    );
  }

  const fallbackTitle =
    parsedFinalUrl.pathname && parsedFinalUrl.pathname !== '/'
      ? `${parsedFinalUrl.hostname}${parsedFinalUrl.pathname}`
      : parsedFinalUrl.hostname;
  const redactedTitle = redactSecretsWithReport(
    (rawTitle?.trim() || fallbackTitle).slice(0, 140)
  );
  const redactedBody = redactSecretsWithReport(rawBody);

  const finalBody = `Source: ${fetched.finalUrl}\n\n${redactedBody.text}`.trim();
  const contentHash = sha256(`${redactedTitle.text}\n${finalBody}`);
  const hostTag = parsedFinalUrl.hostname
    .toLowerCase()
    .replace(/^www\./, '')
    .replace(/[^a-z0-9.-]+/g, '-');

  const tags = Array.from(
    new Set(
      ['web-url', hostTag, ...(options.tags ?? [])]
        .map((t) => t.trim().toLowerCase())
        .filter(Boolean)
    )
  );

  const now = new Date().toISOString();

  return {
    externalId: `web-url:${sha256(fetched.finalUrl).slice(0, 16)}`,
    connector: 'web-url',
    title: redactedTitle.text,
    content: finalBody,
    url: fetched.finalUrl,
    scope: options.scope?.trim() || undefined,
    tags,
    ...(author ? { author } : {}),
    createdAt: now,
    updatedAt: now,
    contentHash,
    metadata: {
      sourceKind: 'web-url',
      originalUrl: rawUrl.trim(),
      finalUrl: fetched.finalUrl,
      contentType,
      redirectCount: fetched.redirectCount,
      redactedCount: redactedTitle.redactedCount + redactedBody.redactedCount,
    },
  };
}

/**
 * SSRF-safe Web URL Connector (`web-url`).
 *
 * Accepts `options.url`, `options.urls`, or a newline-delimited URLs file via
 * `options.paths` / `options.options.path`. Tracks per-URL content hashes for
 * incremental sync.
 */
export class WebUrlConnector implements Connector {
  readonly name = 'web-url';
  readonly description =
    'Fetches public web pages with OWASP SSRF protection, converts HTML to Markdown, and redacts secrets.';

  validateConfig(config: Record<string, unknown>): boolean {
    const hasUrl = typeof config.url === 'string' && config.url.trim().length > 0;
    const hasUrls =
      Array.isArray(config.urls) &&
      config.urls.length > 0 &&
      config.urls.every((u) => typeof u === 'string');
    const hasPath = typeof config.path === 'string' && config.path.trim().length > 0;
    return hasUrl || hasUrls || hasPath;
  }

  async fetch(
    options?: ConnectorSyncOptions
  ): Promise<{ documents: RawDocument[]; nextCursor?: SyncCursor }> {
    const targetUrls = await collectTargetUrls(options);
    if (targetUrls.length === 0) {
      throw new Error(
        'web-url connector requires at least one URL (pass `url`, `urls`, or a newline-delimited URLs file via `paths`).'
      );
    }

    const prevHashes = readUrlHashMap(options?.cursor);
    const nextHashes: Record<string, string> = { ...prevHashes };
    const limit = options?.limit;
    const lookup =
      typeof options?.options?.lookup === 'function'
        ? (options.options.lookup as DnsLookupFn)
        : undefined;
    const fetchImpl =
      options?.fetchImpl ??
      (typeof options?.options?.fetchImpl === 'function'
        ? (options.options.fetchImpl as typeof fetch)
        : undefined);

    const documents: RawDocument[] = [];

    for (const targetUrl of targetUrls) {
      if (limit !== undefined && documents.length >= limit) {
        break;
      }

      const doc = await fetchWebUrlDocument(targetUrl, {
        scope: options?.scope,
        maxBytes: options?.maxBytes,
        timeoutMs: options?.timeoutMs,
        fetchImpl,
        lookup,
      });

      const canonicalKey = doc.url ?? targetUrl;
      const hash = doc.contentHash ?? sha256(doc.content);

      if (prevHashes[canonicalKey] === hash) {
        continue;
      }

      nextHashes[canonicalKey] = hash;

      if (doc.content.length > LONG_DOCUMENT_CHUNK_THRESHOLD) {
        const chunks = chunkLongMarkdown(doc.title, doc.content);
        if (chunks.length > 1) {
          for (let i = 0; i < chunks.length; i += 1) {
            if (limit !== undefined && documents.length >= limit) {
              break;
            }
            const chunk = chunks[i]!;
            const partUrl = doc.url ? `${doc.url}#part-${i + 1}` : undefined;
            documents.push({
              ...doc,
              externalId: `${doc.externalId}#part-${i + 1}`,
              title: chunk.title,
              content: chunk.content,
              ...(partUrl ? { url: partUrl } : {}),
              contentHash: sha256(`${hash}:part-${i + 1}`),
              metadata: {
                ...doc.metadata,
                chunkIndex: i + 1,
                chunkCount: chunks.length,
              },
            });
          }
          continue;
        }
      }

      documents.push(doc);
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

async function collectTargetUrls(
  options?: ConnectorSyncOptions
): Promise<string[]> {
  const urls: string[] = [];

  if (typeof options?.url === 'string' && options.url.trim()) {
    urls.push(options.url.trim());
  }
  if (Array.isArray(options?.urls)) {
    for (const u of options.urls) {
      if (typeof u === 'string' && u.trim()) urls.push(u.trim());
    }
  }
  if (typeof options?.options?.url === 'string' && options.options.url.trim()) {
    urls.push(options.options.url.trim());
  }
  if (Array.isArray(options?.options?.urls)) {
    for (const u of options.options.urls) {
      if (typeof u === 'string' && u.trim()) urls.push(u.trim());
    }
  }

  const maxUrlListBytes = 2 * 1024 * 1024;
  const filePaths = resolveInputPaths(options);
  for (const filePath of filePaths) {
    await assertNotSensitivePath(filePath);
    const stat = await fs.stat(filePath);
    if (stat.size > maxUrlListBytes) {
      throw new Error(
        `URL list file "${filePath}" exceeds max size limit (${stat.size} > ${maxUrlListBytes} bytes).`
      );
    }
    const raw = await fs.readFile(filePath, 'utf8');
    for (const line of raw.replace(/\r\n/g, '\n').split('\n')) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      urls.push(trimmed);
    }
  }

  return Array.from(new Set(urls));
}

function readUrlHashMap(cursor?: SyncCursor): Record<string, string> {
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
