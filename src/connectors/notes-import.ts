import path from 'node:path';
import mammoth from 'mammoth';
import YAML from 'yaml';
import { decodeHtmlEntities, htmlToMarkdown } from './html-to-md.js';
import { DEFAULT_PDF_MAX_BYTES, extractPdfBuffer } from './pdf.js';
import { redactSecretsWithReport } from './redact.js';

export const SUPPORTED_IMPORT_EXTENSIONS = [
  '.md',
  '.markdown',
  '.txt',
  '.html',
  '.htm',
  '.pdf',
  '.docx',
  '.enex',
  '.note',
  '.json',
] as const;

export type SupportedImportExtension =
  (typeof SUPPORTED_IMPORT_EXTENSIONS)[number];

export interface ImportedNoteDocument {
  title: string;
  content: string;
  tags: string[];
  format: string;
  createdAt?: string;
  updatedAt?: string;
  url?: string;
  author?: string;
  scope?: string;
  redactedCount: number;
}

export interface ParsedImportFileResult {
  documents: ImportedNoteDocument[];
  errors: string[];
}

export interface ParseImportedFileOptions {
  /** Maximum file size in bytes (default 25MB). */
  maxBytes?: number;
}

const SUPPORTED_EXT_SET = new Set<string>(SUPPORTED_IMPORT_EXTENSIONS);

/** Documents at or below this character length stay intact as a single memory. */
export const LONG_DOCUMENT_CHUNK_THRESHOLD = 6000;

/** Default maximum character budget per chunk when splitting long documents. */
export const DEFAULT_MAX_CHUNK_CHARS = 4200;

/**
 * Split long Markdown documents (`> 6000` chars) along Markdown headings (`^#{1,3} `)
 * or paragraph boundaries into readable chunks `<= maxChunkChars`, titling multi-part
 * chunks `${title} (Part ${i}/${n})`. Leaves documents `<= 6000` chars untouched.
 */
export function chunkLongMarkdown(
  title: string,
  content: string,
  maxChunkChars = DEFAULT_MAX_CHUNK_CHARS
): Array<{ title: string; content: string }> {
  const normalized = (content ?? '').replace(/\r\n/g, '\n').trim();
  const limit = Math.max(500, maxChunkChars);
  if (!normalized || normalized.length <= LONG_DOCUMENT_CHUNK_THRESHOLD) {
    return [{ title, content: normalized }];
  }

  // 1. Split on top-level/sub-headings (h1..h3), keeping each heading with its body
  const lines = normalized.split('\n');
  const rawSections: string[] = [];
  let current: string[] = [];

  for (const line of lines) {
    if (/^#{1,3}\s+/.test(line) && current.length > 0) {
      const joined = current.join('\n').trim();
      if (joined) rawSections.push(joined);
      current = [line];
    } else {
      current.push(line);
    }
  }
  const trailing = current.join('\n').trim();
  if (trailing) rawSections.push(trailing);

  // 2. Break any section exceeding `limit` on paragraph/line/boundary splits
  const atomicPieces: string[] = [];
  for (const section of rawSections) {
    if (section.length <= limit) {
      atomicPieces.push(section);
      continue;
    }
    const paragraphs = section
      .split(/\n{2,}/)
      .map((p) => p.trim())
      .filter(Boolean);
    for (const para of paragraphs) {
      if (para.length <= limit) {
        atomicPieces.push(para);
        continue;
      }
      // Hard-split oversized single paragraph on newline or space near `limit`
      let remaining = para;
      while (remaining.length > limit) {
        const window = remaining.slice(0, limit);
        let cut = Math.max(
          window.lastIndexOf('\n'),
          window.lastIndexOf('。'),
          window.lastIndexOf('. '),
          window.lastIndexOf(' ')
        );
        if (cut < Math.floor(limit * 0.5)) {
          cut = limit;
        } else if (window[cut] === '。' || window[cut] === '.') {
          cut += 1;
        }
        const piece = remaining.slice(0, cut).trim();
        if (piece) atomicPieces.push(piece);
        remaining = remaining.slice(cut).trim();
      }
      if (remaining) atomicPieces.push(remaining);
    }
  }

  // 3. Greedily pack adjacent pieces up to `limit` chars
  const packed: string[] = [];
  let buffer = '';
  for (const piece of atomicPieces) {
    if (!buffer) {
      buffer = piece;
    } else if (buffer.length + 2 + piece.length <= limit) {
      buffer = `${buffer}\n\n${piece}`;
    } else {
      packed.push(buffer);
      buffer = piece;
    }
  }
  if (buffer) packed.push(buffer);

  if (packed.length <= 1) {
    return [{ title, content: packed[0] ?? normalized }];
  }

  return packed.map((chunkContent, index) => ({
    title: `${title} (Part ${index + 1}/${packed.length})`,
    content: chunkContent,
  }));
}

function expandChunkedImportResult(
  result: ParsedImportFileResult
): ParsedImportFileResult {
  if (result.documents.length === 0) return result;
  const expanded: ImportedNoteDocument[] = [];
  for (const doc of result.documents) {
    const chunks = chunkLongMarkdown(doc.title, doc.content);
    if (chunks.length <= 1) {
      expanded.push(doc);
      continue;
    }
    for (let i = 0; i < chunks.length; i += 1) {
      const chunk = chunks[i]!;
      expanded.push({
        ...doc,
        title: chunk.title,
        content: chunk.content,
        redactedCount: i === 0 ? doc.redactedCount : 0,
      });
    }
  }
  return { documents: expanded, errors: result.errors };
}

/** Check whether a filename has a supported MemLoom import extension. */
export function isSupportedImportFile(filename: string): boolean {
  const ext = path.extname(filename).toLowerCase();
  return SUPPORTED_EXT_SET.has(ext);
}

/**
 * Universal multi-format document importer for MemLoom.
 *
 * Supports:
 * - `.md` / `.markdown` (YAML frontmatter + inline `#tags`)
 * - `.txt` (plain text)
 * - `.html` / `.htm` (readable HTML -> Markdown)
 * - `.pdf` (pure-JS `unpdf` extraction)
 * - `.docx` (pure-JS `mammoth` Word -> HTML -> Markdown)
 * - `.enex` (Evernote / 印象笔记 XML archive -> multi-note Markdown)
 * - `.note` (Youdao Cloud Note / 有道云笔记 modern JSON tree & legacy XML)
 * - `.json` (structured bookmarks / clips / Readwise highlights / note JSON)
 *
 * Always scrubs obvious secrets via `redactSecretsWithReport` before returning.
 */
export async function parseImportedFileBuffer(
  buffer: Buffer | Uint8Array,
  filename: string,
  options: ParseImportedFileOptions = {}
): Promise<ParsedImportFileResult> {
  const safeName = path.basename(filename || 'imported-file');
  const ext = path.extname(safeName).toLowerCase();
  const maxBytes = Math.max(1024, options.maxBytes ?? DEFAULT_PDF_MAX_BYTES);

  if (!buffer || buffer.byteLength === 0) {
    return {
      documents: [],
      errors: [`File "${safeName}" is empty (0 bytes).`],
    };
  }
  if (buffer.byteLength > maxBytes) {
    return {
      documents: [],
      errors: [
        `File "${safeName}" exceeds maxBytes limit (${buffer.byteLength} > ${maxBytes} bytes).`,
      ],
    };
  }

  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
  const stemTitle = path
    .basename(safeName, ext)
    .replace(/[-_]+/g, ' ')
    .trim() || 'Untitled Note';

  try {
    let parsed: ParsedImportFileResult;
    switch (ext) {
      case '.docx':
        parsed = await parseDocxBuffer(buf, safeName, stemTitle);
        break;
      case '.pdf':
        parsed = await parsePdfAsImported(buf, safeName, maxBytes);
        break;
      case '.html':
      case '.htm':
        parsed = parseHtmlBuffer(buf, stemTitle);
        break;
      case '.txt':
        parsed = parseTextBuffer(buf, stemTitle);
        break;
      case '.enex':
        parsed = parseEnexBuffer(buf, safeName);
        break;
      case '.note':
        parsed = parseYoudaoNoteBuffer(buf, stemTitle);
        break;
      case '.md':
      case '.markdown':
        parsed = parseMarkdownBuffer(buf, stemTitle);
        break;
      case '.json':
        parsed = parseJsonBuffer(buf, safeName, stemTitle);
        break;
      default:
        return {
          documents: [],
          errors: [
            `Unsupported file format "${ext || '(none)'}" for "${safeName}". Supported: ${SUPPORTED_IMPORT_EXTENSIONS.join(', ')}`,
          ],
        };
    }
    return expandChunkedImportResult(parsed);
  } catch (err: unknown) {
    return {
      documents: [],
      errors: [
        `Failed to parse "${safeName}": ${
          err instanceof Error ? err.message : String(err)
        }`,
      ],
    };
  }
}

async function parseDocxBuffer(
  buf: Buffer,
  safeName: string,
  stemTitle: string
): Promise<ParsedImportFileResult> {
  const htmlResult = await mammoth.convertToHtml({ buffer: buf });
  let markdown = '';
  let title: string | undefined;

  if (htmlResult.value?.trim()) {
    const converted = htmlToMarkdown(htmlResult.value);
    title = converted.title;
    markdown = converted.markdown;
  }

  if (!markdown.trim()) {
    const textResult = await mammoth.extractRawText({ buffer: buf });
    markdown = (textResult.value ?? '').replace(/\r\n/g, '\n').trim();
  }

  if (!markdown.trim()) {
    return {
      documents: [],
      errors: [`Word document "${safeName}" contains no extractable text.`],
    };
  }

  const h1 = markdown.match(/^#\s+(.+)$/m)?.[1]?.trim();
  const redactedTitle = redactSecretsWithReport((title || h1 || stemTitle).slice(0, 140));
  const redactedBody = redactSecretsWithReport(markdown);

  return {
    documents: [
      {
        title: redactedTitle.text,
        content: redactedBody.text,
        tags: ['docx', 'word'],
        format: 'docx',
        redactedCount: redactedTitle.redactedCount + redactedBody.redactedCount,
      },
    ],
    errors: [],
  };
}

async function parsePdfAsImported(
  buf: Buffer,
  safeName: string,
  maxBytes: number
): Promise<ParsedImportFileResult> {
  const extracted = await extractPdfBuffer(buf, safeName, { maxBytes });
  return {
    documents: [
      {
        title: extracted.title,
        content: extracted.content,
        tags: ['pdf'],
        format: 'pdf',
        ...(extracted.author ? { author: extracted.author } : {}),
        redactedCount: extracted.redactedCount,
      },
    ],
    errors: [],
  };
}

function parseHtmlBuffer(
  buf: Buffer,
  stemTitle: string
): ParsedImportFileResult {
  const rawHtml = buf.toString('utf8');
  const converted = htmlToMarkdown(rawHtml);
  if (!converted.markdown.trim()) {
    return {
      documents: [],
      errors: [`HTML document "${stemTitle}" contains no readable text.`],
    };
  }

  const redactedTitle = redactSecretsWithReport(
    (converted.title || stemTitle).slice(0, 140)
  );
  const redactedBody = redactSecretsWithReport(converted.markdown);

  return {
    documents: [
      {
        title: redactedTitle.text,
        content: redactedBody.text,
        tags: ['html'],
        format: 'html',
        ...(converted.author ? { author: converted.author } : {}),
        redactedCount: redactedTitle.redactedCount + redactedBody.redactedCount,
      },
    ],
    errors: [],
  };
}

function parseTextBuffer(
  buf: Buffer,
  stemTitle: string
): ParsedImportFileResult {
  const raw = buf.toString('utf8').replace(/\r\n/g, '\n').trim();
  if (!raw) {
    return {
      documents: [],
      errors: [`Text file "${stemTitle}" is empty.`],
    };
  }

  const redactedTitle = redactSecretsWithReport(stemTitle.slice(0, 140));
  const redactedBody = redactSecretsWithReport(raw);

  return {
    documents: [
      {
        title: redactedTitle.text,
        content: redactedBody.text,
        tags: ['txt'],
        format: 'txt',
        redactedCount: redactedTitle.redactedCount + redactedBody.redactedCount,
      },
    ],
    errors: [],
  };
}

function parseMarkdownBuffer(
  buf: Buffer,
  stemTitle: string
): ParsedImportFileResult {
  const normalized = buf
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
  if (!trimmedBody) {
    return { documents: [], errors: [] };
  }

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

  return {
    documents: [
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
        createdAt: parseOptionalDate(frontmatter.createdAt ?? frontmatter.created ?? frontmatter.date),
        updatedAt: parseOptionalDate(frontmatter.updatedAt ?? frontmatter.updated),
        redactedCount: redactedTitle.redactedCount + redactedBody.redactedCount,
      },
    ],
    errors: [],
  };
}

/** Parse Evernote / 印象笔记 `.enex` XML archives into one document per `<note>`. */
function parseEnexBuffer(
  buf: Buffer,
  safeName: string
): ParsedImportFileResult {
  const xml = buf.toString('utf8');
  const noteBlocks = Array.from(xml.matchAll(/<note\b[^>]*>([\s\S]*?)<\/note>/gi));

  if (noteBlocks.length === 0) {
    return {
      documents: [],
      errors: [`Evernote archive "${safeName}" contains no <note> entries.`],
    };
  }

  const documents: ImportedNoteDocument[] = [];
  const errors: string[] = [];

  for (let i = 0; i < noteBlocks.length; i += 1) {
    const block = noteBlocks[i][1] ?? '';
    const rawTitle = extractXmlTag(block, 'title') || `Evernote Note ${i + 1}`;
    const rawContent = extractXmlTag(block, 'content', true);
    if (!rawContent.trim()) {
      errors.push(`Skipped empty Evernote note "${rawTitle}".`);
      continue;
    }

    // Normalize ENML tags before converting to Markdown
    const cleanedEnml = rawContent
      .replace(/<\?xml[\s\S]*?\?>/gi, '')
      .replace(/<!DOCTYPE[\s\S]*?>/gi, '')
      .replace(/<en-todo\b[^>]*checked\s*=\s*["']true["'][^>]*\/?>/gi, '[x] ')
      .replace(/<en-todo\b[^>]*\/?>/gi, '[ ] ')
      .replace(/<en-media\b[^>]*\/?>/gi, '')
      .replace(/<\/?en-note\b[^>]*>/gi, '');

    const converted = htmlToMarkdown(cleanedEnml);
    const body = converted.markdown.trim();
    if (!body) {
      continue;
    }

    const tags = new Set<string>(['evernote']);
    for (const tagMatch of block.matchAll(/<tag\b[^>]*>([\s\S]*?)<\/tag>/gi)) {
      const t = decodeHtmlEntities(tagMatch[1] ?? '').trim().toLowerCase();
      if (t) tags.add(t);
    }

    const created = parseEvernoteTimestamp(extractXmlTag(block, 'created'));
    const updated = parseEvernoteTimestamp(extractXmlTag(block, 'updated'));
    const author = extractXmlTag(block, 'author') || undefined;
    const sourceUrl = extractXmlTag(block, 'source-url') || undefined;

    const redactedTitle = redactSecretsWithReport(rawTitle.slice(0, 140));
    const redactedBody = redactSecretsWithReport(
      sourceUrl ? `Source: ${sourceUrl}\n\n${body}` : body
    );

    documents.push({
      title: redactedTitle.text,
      content: redactedBody.text,
      tags: Array.from(tags),
      format: 'enex',
      ...(created ? { createdAt: created } : {}),
      ...(updated ? { updatedAt: updated } : {}),
      ...(sourceUrl ? { url: sourceUrl } : {}),
      ...(author ? { author } : {}),
      redactedCount: redactedTitle.redactedCount + redactedBody.redactedCount,
    });
  }

  return { documents, errors };
}

/**
 * Parse Youdao Cloud Note (有道云笔记) `.note` files:
 * - Modern JSON document trees (numeric keys like `"5"`/`"8"` or structured `nodes`/`children`)
 * - Legacy XML `<note><title>...<content>...` format
 * - Plain text / Markdown fallback
 */
function parseYoudaoNoteBuffer(
  buf: Buffer,
  stemTitle: string
): ParsedImportFileResult {
  const raw = buf.toString('utf8').trim();
  if (!raw) {
    return {
      documents: [],
      errors: [`Youdao note "${stemTitle}" is empty.`],
    };
  }

  let title = stemTitle;
  let content = '';
  let createdAt: string | undefined;
  let updatedAt: string | undefined;

  // 1. Modern Youdao JSON `.note` format
  if (raw.startsWith('{') || raw.startsWith('[')) {
    try {
      const parsed = JSON.parse(raw) as unknown;
      const extracted = extractYoudaoJsonTree(parsed);
      if (extracted.title) title = extracted.title;
      content = extracted.markdown;
      createdAt = extracted.createdAt;
      updatedAt = extracted.updatedAt;
    } catch {
      // Not valid JSON; fall through to XML/text parsing
    }
  }

  // 2. Legacy Youdao XML `.note` format
  if (
    !content &&
    (raw.startsWith('<?xml') || /<(?:note|content|body|co|title)\b/i.test(raw))
  ) {
    const xmlTitle = extractXmlTag(raw, 'title');
    if (xmlTitle) title = xmlTitle;
    const xmlBody =
      extractXmlTag(raw, 'content', true) ||
      extractXmlTag(raw, 'body', true) ||
      raw;
    const converted = htmlToMarkdown(xmlBody);
    if (!xmlTitle && converted.title) title = converted.title;
    content = converted.markdown;
  }

  // 3. Fallback: plain text / Markdown
  if (!content) {
    content = raw.replace(/\r\n/g, '\n').trim();
  }

  if (!content.trim()) {
    return {
      documents: [],
      errors: [`Youdao note "${stemTitle}" contains no extractable text.`],
    };
  }

  const redactedTitle = redactSecretsWithReport(title.slice(0, 140));
  const redactedBody = redactSecretsWithReport(content);

  return {
    documents: [
      {
        title: redactedTitle.text,
        content: redactedBody.text,
        tags: ['youdao-note'],
        format: 'youdao-note',
        ...(createdAt ? { createdAt } : {}),
        ...(updatedAt ? { updatedAt } : {}),
        redactedCount: redactedTitle.redactedCount + redactedBody.redactedCount,
      },
    ],
    errors: [],
  };
}

function parseJsonBuffer(
  buf: Buffer,
  safeName: string,
  stemTitle: string
): ParsedImportFileResult {
  const raw = buf.toString('utf8').trim();
  const parsed = JSON.parse(raw) as unknown;

  // Handle array or wrapped bookmarks/items/highlights/results
  let records: Record<string, unknown>[] = [];
  if (Array.isArray(parsed)) {
    records = parsed.filter(
      (v): v is Record<string, unknown> =>
        Boolean(v && typeof v === 'object' && !Array.isArray(v))
    );
  } else if (parsed && typeof parsed === 'object') {
    const obj = parsed as Record<string, unknown>;
    const list = obj.bookmarks ?? obj.items ?? obj.highlights ?? obj.results ?? obj.notes;
    if (Array.isArray(list)) {
      records = list.filter(
        (v): v is Record<string, unknown> =>
          Boolean(v && typeof v === 'object' && !Array.isArray(v))
      );
    } else if (typeof obj.content === 'string' || typeof obj.notes === 'string') {
      records = [obj];
    }
  }

  if (records.length === 0) {
    return {
      documents: [],
      errors: [`JSON file "${safeName}" contains no recognized notes or bookmarks.`],
    };
  }

  const documents: ImportedNoteDocument[] = [];
  for (let i = 0; i < records.length; i += 1) {
    const rec = records[i];
    const url = typeof rec.url === 'string' ? rec.url.trim() : undefined;
    const rawTitle =
      (typeof rec.title === 'string' && rec.title.trim()) ||
      url ||
      `${stemTitle} #${i + 1}`;

    const parts: string[] = [];
    if (url) parts.push(`Source: ${url}`);
    if (typeof rec.summary === 'string' && rec.summary.trim()) {
      parts.push(rec.summary.trim());
    }
    if (typeof rec.content === 'string' && rec.content.trim()) {
      parts.push(rec.content.trim());
    }
    const notes =
      (typeof rec.notes === 'string' && rec.notes.trim()) ||
      (typeof rec.note === 'string' && rec.note.trim()) ||
      '';
    if (notes) parts.push(`### Notes\n${notes}`);
    if (typeof rec.highlight === 'string' && rec.highlight.trim()) {
      parts.push(`> ${rec.highlight.trim()}`);
    }
    if (Array.isArray(rec.highlights)) {
      const hLines = rec.highlights
        .map((h) => {
          if (typeof h === 'string' && h.trim()) return `> ${h.trim()}`;
          if (h && typeof h === 'object') {
            const hr = h as Record<string, unknown>;
            if (typeof hr.text === 'string' && hr.text.trim()) {
              return typeof hr.note === 'string' && hr.note.trim()
                ? `> ${hr.text.trim()}\n\nNote: ${hr.note.trim()}`
                : `> ${hr.text.trim()}`;
            }
          }
          return '';
        })
        .filter(Boolean);
      if (hLines.length > 0) parts.push(`### Highlights\n${hLines.join('\n\n')}`);
    }

    const body = parts.join('\n\n').trim();
    if (!body) continue;

    const tags = new Set<string>(['json']);
    if (Array.isArray(rec.tags)) {
      for (const t of rec.tags) {
        if (typeof t === 'string' && t.trim()) {
          tags.add(t.trim().replace(/^#/, '').toLowerCase());
        }
      }
    } else if (typeof rec.tags === 'string') {
      for (const p of rec.tags.split(',')) {
        const cleaned = p.trim().replace(/^#/, '').toLowerCase();
        if (cleaned) tags.add(cleaned);
      }
    }

    const redactedTitle = redactSecretsWithReport(rawTitle.slice(0, 140));
    const redactedBody = redactSecretsWithReport(body);

    documents.push({
      title: redactedTitle.text,
      content: redactedBody.text,
      tags: Array.from(tags),
      format: 'json',
      ...(url ? { url } : {}),
      ...(typeof rec.author === 'string' && rec.author.trim()
        ? { author: rec.author.trim() }
        : {}),
      ...(typeof rec.scope === 'string' && rec.scope.trim()
        ? { scope: rec.scope.trim() }
        : {}),
      createdAt: parseOptionalDate(rec.createdAt ?? rec.created_at),
      updatedAt: parseOptionalDate(rec.updatedAt ?? rec.updated_at),
      redactedCount: redactedTitle.redactedCount + redactedBody.redactedCount,
    });
  }

  return { documents, errors: [] };
}

/* ============================================================================
 * Youdao JSON Tree & XML Helpers
 * ============================================================================ */

const YOUDAO_IGNORED_KEYS = new Set([
  'id',
  'uuid',
  'fileid',
  'parentid',
  'version',
  'ver',
  'style',
  'styles',
  'attr',
  'attrs',
  'format',
  'font',
  'fontsize',
  'color',
  'bgcolor',
  'align',
  'indent',
  'op',
  'checksum',
  'md5',
  'hash',
  'createtime',
  'modifytime',
  'timestamp',
  'size',
  'mimetype',
  'width',
  'height',
  'src',
  'resourceid',
  '2', // Youdao schema internal version/id key
  '3', // Youdao schema internal id/meta key
  '6', // Youdao schema node type/style key
  '7', // Youdao schema inline style/attrs key
]);

const YOUDAO_INTERNAL_TOKENS = new Set([
  'p',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'li',
  'ul',
  'ol',
  'span',
  'div',
  'br',
  'hr',
  'img',
  'a',
  'pre',
  'code',
  'table',
  'tr',
  'td',
  'th',
  'block',
  'inline',
  'paragraph',
  'heading',
  'list',
  'list-item',
  'code-block',
  'quote',
  'blockquote',
  'text',
  'bold',
  'italic',
  'underline',
  'left',
  'center',
  'right',
  'root',
  'doc',
]);

function isYoudaoNoiseString(value: string): boolean {
  const s = value.trim();
  if (!s) return true;
  if (YOUDAO_INTERNAL_TOKENS.has(s.toLowerCase())) return true;
  // UUID / hex IDs / pure numeric IDs
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s)) {
    return true;
  }
  if (/^[0-9a-f]{24,}$/i.test(s)) return true;
  if (/^\d{10,}$/.test(s)) return true;
  return false;
}

function detectHeadingLevel(node: Record<string, unknown>): number | null {
  const typeVal = String(node.type ?? node.tag ?? node['6'] ?? '').toLowerCase();
  const hMatch = typeVal.match(/^h([1-6])$/);
  if (hMatch) return Number(hMatch[1]);
  if (typeVal === 'heading' || typeVal === 'h') {
    const level = Number(node.level ?? (node['4'] as Record<string, unknown>)?.l ?? 2);
    if (Number.isInteger(level) && level >= 1 && level <= 6) return level;
    return 2;
  }
  const attr4 = node['4'];
  if (attr4 && typeof attr4 === 'object' && !Array.isArray(attr4)) {
    const l = (attr4 as Record<string, unknown>).l ?? (attr4 as Record<string, unknown>).level;
    const hVal = String(l ?? '').toLowerCase().match(/^h?([1-6])$/);
    if (hVal) return Number(hVal[1]);
  }
  return null;
}

const MAX_YOUDAO_TREE_DEPTH = 64;

function collectInlineText(node: unknown, depth = 0): string {
  if (depth > MAX_YOUDAO_TREE_DEPTH) {
    return '';
  }
  if (typeof node === 'string') {
    return isYoudaoNoiseString(node) ? '' : node;
  }
  if (Array.isArray(node)) {
    return node.map((item) => collectInlineText(item, depth + 1)).filter(Boolean).join('');
  }
  if (node && typeof node === 'object') {
    const rec = node as Record<string, unknown>;
    // Direct text leaf keys used by Youdao JSON ("8") and generic rich-text trees ("text", "value")
    if (typeof rec['8'] === 'string' && !isYoudaoNoiseString(rec['8'])) {
      return rec['8'];
    }
    if (typeof rec.text === 'string' && !isYoudaoNoiseString(rec.text)) {
      return rec.text;
    }
    if (typeof rec.value === 'string' && !isYoudaoNoiseString(rec.value)) {
      return rec.value;
    }
    const childList = rec['5'] ?? rec.children ?? rec.nodes ?? rec.content;
    if (Array.isArray(childList)) {
      return childList.map((item) => collectInlineText(item, depth + 1)).filter(Boolean).join('');
    }
    if (typeof childList === 'string' && !isYoudaoNoiseString(childList)) {
      return childList;
    }
  }
  return '';
}

function extractYoudaoJsonTree(parsed: unknown): {
  title?: string;
  markdown: string;
  createdAt?: string;
  updatedAt?: string;
} {
  let title: string | undefined;
  let createdAt: string | undefined;
  let updatedAt: string | undefined;

  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    const root = parsed as Record<string, unknown>;
    if (typeof root.title === 'string' && root.title.trim()) {
      title = root.title.trim();
    }
    createdAt = parseOptionalDate(root.createdAt ?? root.createTime ?? root.created);
    updatedAt = parseOptionalDate(root.updatedAt ?? root.modifyTime ?? root.updated);
  }

  const blocks: string[] = [];

  const visit = (node: unknown, depth = 0): void => {
    if (!node || depth > MAX_YOUDAO_TREE_DEPTH) return;
    if (typeof node === 'string') {
      if (!isYoudaoNoiseString(node)) {
        blocks.push(node.trim());
      }
      return;
    }
    if (Array.isArray(node)) {
      for (const item of node) visit(item, depth + 1);
      return;
    }
    if (typeof node !== 'object') return;

    const rec = node as Record<string, unknown>;
    const headingLevel = detectHeadingLevel(rec);
    const nodeType = String(rec.type ?? rec.tag ?? rec['6'] ?? '').toLowerCase();

    // Leaf text object directly containing `"8"` or `"text"` without structural children
    const children = rec['5'] ?? rec.children ?? rec.nodes;
    if (headingLevel !== null) {
      const text = collectInlineText(children ?? rec.text ?? rec['8'] ?? rec.content, depth + 1).trim();
      if (text) {
        if (!title && headingLevel === 1) title = text;
        blocks.push(`${'#'.repeat(headingLevel)} ${text}`);
      }
      return;
    }

    if (nodeType === 'list-item' || nodeType === 'li' || nodeType === 'l') {
      const text = collectInlineText(children ?? rec.text ?? rec['8'] ?? rec.content, depth + 1).trim();
      if (text) blocks.push(`- ${text}`);
      return;
    }

    if (nodeType === 'code-block' || nodeType === 'cd' || nodeType === 'code') {
      const text = collectInlineText(children ?? rec.text ?? rec['8'] ?? rec.content, depth + 1).trim();
      if (text) blocks.push(`\`\`\`\n${text}\n\`\`\``);
      return;
    }

    if (nodeType === 'paragraph' || nodeType === 'p') {
      const text = collectInlineText(children ?? rec.text ?? rec['8'] ?? rec.content, depth + 1).trim();
      if (text) blocks.push(text);
      return;
    }

    // Youdao block element with array of inline runs under key "5" where items have leaf "8"
    if (Array.isArray(children) && children.length > 0) {
      const allLeafRuns = children.every(
        (c) =>
          c &&
          typeof c === 'object' &&
          !Array.isArray(c) &&
          (typeof (c as Record<string, unknown>)['8'] === 'string' ||
            typeof (c as Record<string, unknown>).text === 'string') &&
          !Array.isArray((c as Record<string, unknown>)['5']) &&
          !Array.isArray((c as Record<string, unknown>).children)
      );
      if (allLeafRuns) {
        const line = collectInlineText(children, depth + 1).trim();
        if (line) blocks.push(line);
        return;
      }
      for (const child of children) visit(child, depth + 1);
      return;
    }

    if (typeof rec['8'] === 'string' && !isYoudaoNoiseString(rec['8'])) {
      blocks.push(rec['8'].trim());
      return;
    }
    if (typeof rec.text === 'string' && !isYoudaoNoiseString(rec.text)) {
      blocks.push(rec.text.trim());
      return;
    }

    // Generic object fallback: recurse into non-metadata fields
    for (const [key, val] of Object.entries(rec)) {
      const lowerKey = key.toLowerCase();
      if (YOUDAO_IGNORED_KEYS.has(lowerKey) || lowerKey === 'title' || lowerKey === 'type') {
        continue;
      }
      visit(val, depth + 1);
    }
  };

  visit(parsed, 0);

  // Deduplicate adjacent identical blocks
  const deduped: string[] = [];
  for (const b of blocks) {
    const cleaned = b.replace(/\s+\n/g, '\n').trim();
    if (!cleaned) continue;
    if (deduped[deduped.length - 1] !== cleaned) {
      deduped.push(cleaned);
    }
  }

  return {
    ...(title ? { title } : {}),
    markdown: deduped.join('\n\n'),
    ...(createdAt ? { createdAt } : {}),
    ...(updatedAt ? { updatedAt } : {}),
  };
}

function extractXmlTag(
  xml: string,
  tagName: string,
  preserveInnerHtml = false
): string {
  const re = new RegExp(`<${tagName}\\b[^>]*>([\\s\\S]*?)<\\/${tagName}>`, 'i');
  const match = xml.match(re);
  if (!match?.[1]) return '';
  const inner = match[1].trim();
  const cdata = inner.match(/^<!\[CDATA\[([\s\S]*?)\]\]>$/);
  const value = cdata ? cdata[1] : inner;
  return preserveInnerHtml ? value : decodeHtmlEntities(value).trim();
}

function parseEvernoteTimestamp(raw: string): string | undefined {
  const m = raw.trim().match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/);
  if (!m) return parseOptionalDate(raw);
  return `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}Z`;
}

function parseOptionalDate(val: unknown): string | undefined {
  if (val instanceof Date && !Number.isNaN(val.getTime())) {
    return val.toISOString();
  }
  if (typeof val === 'number' && Number.isFinite(val)) {
    const ms = val > 1e12 ? val : val * 1000;
    const d = new Date(ms);
    return Number.isNaN(d.getTime()) ? undefined : d.toISOString();
  }
  if (typeof val === 'string' && val.trim()) {
    const ms = Date.parse(val.trim());
    return Number.isFinite(ms) ? new Date(ms).toISOString() : undefined;
  }
  return undefined;
}
