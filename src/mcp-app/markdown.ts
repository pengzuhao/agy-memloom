/**
 * Pure, zero-dependency, XSS-safe Markdown renderer & formatting utilities
 * for the MemLoom Antigravity MCP App.
 *
 * Security guarantees:
 * - Escapes ALL raw HTML tags/entities before formatting (never passes raw HTML).
 * - Blocks unsafe link schemes (`javascript:`, `data:`, `vbscript:`, etc.).
 * - Routes internal vault links (`memories/...`, `wiki/...`) to `data-internal-link`
 *   handlers and external `http(s)://` links to `data-external-link` (opened via `app.openLink`).
 */

const HTML_ESCAPE_MAP: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

export function escapeHtml(input: string): string {
  return String(input ?? '').replace(/[&<>"']/g, (ch) => HTML_ESCAPE_MAP[ch] ?? ch);
}

export function escapeAttr(input: string): string {
  return escapeHtml(input).replace(/`/g, '&#96;');
}

export interface SafeLinkClassification {
  kind: 'internal-memory' | 'internal-wiki' | 'external' | 'blocked';
  href: string;
  target: string;
}

/**
 * Classify a Markdown link target safely.
 * Allows:
 * - Internal vault links: `memories/...`, `./memories/...`, `wiki/...`, `./wiki/...`, `memory:<id>`
 * - External `http://` and `https://` URLs
 * Blocks everything else (`javascript:`, `data:`, `file:`, `vbscript:`, protocol-relative `//`, etc.).
 */
export function classifyLinkTarget(rawHref: string): SafeLinkClassification {
  const trimmed = rawHref.trim().replace(/[\u0000-\u001f\u007f]+/g, '');
  if (!trimmed) {
    return { kind: 'blocked', href: '', target: '' };
  }

  // Internal memory ID link: memory:some-id (Unicode safe, no path traversal)
  if (/^memory:[\p{L}\p{N}._-]+$/u.test(trimmed)) {
    const id = trimmed.slice('memory:'.length);
    return { kind: 'internal-memory', href: trimmed, target: id };
  }

  // Allow at most a single leading "./" or "../" (e.g. from wiki/*.md -> ../memories/*.md),
  // while strictly blocking any further ".." traversal or nested path segments.
  const stripped = trimmed.replace(/^(?:\.\.\/|\.\/)/, '');
  if (
    !stripped.includes('..') &&
    /^(?:memories|inbox|sources)\/[\p{L}\p{N}._%-]+\.md(?:#.*)?$/iu.test(stripped)
  ) {
    const targetPath = stripped.split('#')[0] ?? stripped;
    return { kind: 'internal-memory', href: targetPath, target: targetPath };
  }

  if (
    !stripped.includes('..') &&
    /^wiki\/[\p{L}\p{N}._%-]+\.md(?:#.*)?$/iu.test(stripped)
  ) {
    const file = (stripped.split('#')[0] ?? stripped)
      .replace(/^wiki\//i, '')
      .replace(/\.md$/i, '');
    return { kind: 'internal-wiki', href: stripped.split('#')[0] ?? stripped, target: file };
  }

  // External HTTP(S) only
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        return { kind: 'external', href: parsed.toString(), target: parsed.toString() };
      }
    } catch {
      return { kind: 'blocked', href: '', target: '' };
    }
  }

  return { kind: 'blocked', href: '', target: '' };
}

/** Render inline Markdown syntax onto already-escaped text. */
function renderInline(rawText: string): string {
  // 1. Protect inline code spans first so formatting chars inside code aren't parsed.
  const codeTokens: string[] = [];
  let text = rawText.replace(/`([^`\n]+)`/g, (_m, code: string) => {
    const idx = codeTokens.length;
    codeTokens.push(`<code class="md-inline-code">${escapeHtml(code)}</code>`);
    return `\u0000CODE${idx}\u0000`;
  });

  // 2. Escape all remaining raw HTML.
  text = escapeHtml(text);

  // 3. Markdown links [label](url) — strictly sanitized via classifyLinkTarget
  text = text.replace(/\[([^\]]+)\]\(([^)\s]+(?:\s+&quot;[^&]*&quot;)?)\)/g, (_m, label: string, rawUrlPart: string) => {
    const rawUrl = rawUrlPart.split(/\s+/)[0] ?? '';
    const unescapedUrl = rawUrl
      .replace(/&amp;/g, '&')
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'");
    const classified = classifyLinkTarget(unescapedUrl);
    if (classified.kind === 'internal-memory') {
      return `<a href="#" class="md-link md-link-internal" data-internal-memory="${escapeAttr(classified.target)}">${label}</a>`;
    }
    if (classified.kind === 'internal-wiki') {
      return `<a href="#" class="md-link md-link-wiki" data-internal-wiki="${escapeAttr(classified.target)}">${label}</a>`;
    }
    if (classified.kind === 'external') {
      return `<a href="${escapeAttr(classified.href)}" class="md-link md-link-external" data-external-link="${escapeAttr(classified.href)}" rel="noopener noreferrer">${label}<span class="md-ext-arrow" aria-hidden="true">↗</span></a>`;
    }
    // Blocked scheme: render harmless text only
    return `<span class="md-blocked-link">${label}</span>`;
  });

  // 4. Bare internal vault references like `memories/foo.md` or `wiki/bar.md` not already inside tags
  // 5. Bold + italic, bold, italic, strikethrough
  text = text.replace(/\*\*\*([^*]+)\*\*\*/g, '<strong><em>$1</em></strong>');
  text = text.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  text = text.replace(/__([^_]+)__/g, '<strong>$1</strong>');
  text = text.replace(/(^|[\s(])\*([^*\n]+)\*(?=[\s).,;:!?]|$)/g, '$1<em>$2</em>');
  text = text.replace(/~~([^~]+)~~/g, '<del>$1</del>');

  // 6. Restore inline code spans
  text = text.replace(/\u0000CODE(\d+)\u0000/g, (_m, idxStr: string) => {
    const idx = Number(idxStr);
    return codeTokens[idx] ?? '';
  });

  return text;
}

function isTableSeparator(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes('-')) return false;
  return /^\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?$/.test(trimmed);
}

function splitTableRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, '').replace(/\|$/, '');
  return trimmed.split('|').map((cell) => cell.trim());
}

/**
 * Render Markdown safely to HTML with:
 * - Headings (`#`..`######`)
 * - Fenced code blocks (` ```lang ... ``` `) with copy button and `data-code-copy` payload
 * - Blockquotes (`>`)
 * - Unordered & ordered lists (including task list checkboxes `- [x]` / `- [ ]`)
 * - GFM tables
 * - Horizontal rules (`---`, `***`)
 * - Paragraphs and inline formatting
 * - Zero raw HTML passthrough (100% XSS-safe)
 */
export interface RenderMarkdownOptions {
  copyLabel?: string;
  emptyLabel?: string;
}

export function renderMarkdown(markdown: string, options?: RenderMarkdownOptions): string {
  const copyLabel = escapeHtml(options?.copyLabel ?? 'Copy');
  const emptyLabel = escapeHtml(options?.emptyLabel ?? 'No content.');
  const normalized = String(markdown ?? '').replace(/\r\n?/g, '\n');
  if (!normalized.trim()) {
    return `<p class="md-empty">${emptyLabel}</p>`;
  }

  const lines = normalized.split('\n');
  const out: string[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i] ?? '';
    const trimmed = line.trim();

    // Blank line
    if (!trimmed) {
      i++;
      continue;
    }

    // Fenced code block ```
    const fenceMatch = trimmed.match(/^(`{3,}|~{3,})\s*([a-zA-Z0-9_+#.-]*)\s*$/);
    if (fenceMatch) {
      const fence = fenceMatch[1] ?? '```';
      const lang = fenceMatch[2] ?? '';
      const codeLines: string[] = [];
      i++;
      while (i < lines.length) {
        const cur = lines[i] ?? '';
        if (cur.trim().startsWith(fence) && cur.trim().replace(new RegExp(`^${fence[0]}+`), '').trim() === '') {
          i++;
          break;
        }
        codeLines.push(cur);
        i++;
      }
      const rawCode = codeLines.join('\n');
      const langBadge = lang ? `<span class="md-code-lang">${escapeHtml(lang)}</span>` : '<span class="md-code-lang">code</span>';
      out.push(
        `<div class="md-code-wrap"><div class="md-code-head">${langBadge}<button type="button" class="md-copy-btn" data-copy-code="${escapeAttr(rawCode)}">${copyLabel}</button></div><pre class="md-pre"><code>${escapeHtml(rawCode)}</code></pre></div>`
      );
      continue;
    }

    // Heading
    const headingMatch = line.match(/^(#{1,6})\s+(.+?)\s*#*$/);
    if (headingMatch) {
      const level = Math.min(6, Math.max(1, (headingMatch[1] ?? '#').length));
      out.push(`<h${level} class="md-h md-h${level}">${renderInline(headingMatch[2] ?? '')}</h${level}>`);
      i++;
      continue;
    }

    // Horizontal rule
    if (/^(?:-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
      out.push('<hr class="md-hr" />');
      i++;
      continue;
    }

    // Table (header + separator)
    if (line.includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1] ?? '')) {
      const headers = splitTableRow(line);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && (lines[i] ?? '').trim() && (lines[i] ?? '').includes('|')) {
        rows.push(splitTableRow(lines[i] ?? ''));
        i++;
      }
      const thead = `<thead><tr>${headers.map((h) => `<th>${renderInline(h)}</th>`).join('')}</tr></thead>`;
      const tbody = rows.length
        ? `<tbody>${rows
            .map(
              (r) =>
                `<tr>${headers.map((_, colIdx) => `<td>${renderInline(r[colIdx] ?? '')}</td>`).join('')}</tr>`
            )
            .join('')}</tbody>`
        : '';
      out.push(`<div class="md-table-wrap"><table class="md-table">${thead}${tbody}</table></div>`);
      continue;
    }

    // Blockquote
    if (/^\s*>\s?/.test(line)) {
      const quoteLines: string[] = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i] ?? '')) {
        quoteLines.push((lines[i] ?? '').replace(/^\s*>\s?/, ''));
        i++;
      }
      out.push(`<blockquote class="md-quote">${renderMarkdown(quoteLines.join('\n'), options)}</blockquote>`);
      continue;
    }

    // Unordered list
    if (/^\s*[-*+]\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i] ?? '')) {
        const rawItem = (lines[i] ?? '').replace(/^\s*[-*+]\s+/, '');
        const taskMatch = rawItem.match(/^\[( |x|X)\]\s+(.*)$/);
        if (taskMatch) {
          const checked = taskMatch[1]?.toLowerCase() === 'x';
          items.push(
            `<li class="md-task-item"><span class="md-check ${checked ? 'is-checked' : ''}" aria-hidden="true">${checked ? '✓' : ''}</span><span>${renderInline(taskMatch[2] ?? '')}</span></li>`
          );
        } else {
          items.push(`<li>${renderInline(rawItem)}</li>`);
        }
        i++;
      }
      out.push(`<ul class="md-ul">${items.join('')}</ul>`);
      continue;
    }

    // Ordered list
    if (/^\s*\d+\.\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i] ?? '')) {
        const rawItem = (lines[i] ?? '').replace(/^\s*\d+\.\s+/, '');
        items.push(`<li>${renderInline(rawItem)}</li>`);
        i++;
      }
      out.push(`<ol class="md-ol">${items.join('')}</ol>`);
      continue;
    }

    // Paragraph (consume until blank line or next block construct)
    const paraLines: string[] = [];
    while (i < lines.length) {
      const cur = lines[i] ?? '';
      const curTrim = cur.trim();
      if (
        !curTrim ||
        /^(`{3,}|~{3,})/.test(curTrim) ||
        /^#{1,6}\s+/.test(cur) ||
        /^(?:-{3,}|\*{3,}|_{3,})$/.test(curTrim) ||
        /^\s*>\s?/.test(cur) ||
        /^\s*[-*+]\s+/.test(cur) ||
        /^\s*\d+\.\s+/.test(cur)
      ) {
        break;
      }
      if (cur.includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1] ?? '')) {
        break;
      }
      paraLines.push(cur);
      i++;
    }
    out.push(`<p class="md-p">${paraLines.map((l) => renderInline(l)).join('<br />')}</p>`);
  }

  return out.join('\n');
}

/**
 * Safely escape plain text and highlight matched search terms with `<mark>`.
 */
export function highlightTerms(text: string, terms: string[] | undefined): string {
  const safe = escapeHtml(text);
  if (!terms || terms.length === 0) return safe;
  const cleaned = terms
    .map((t) => t.trim())
    .filter((t) => t.length >= 2)
    .sort((a, b) => b.length - a.length)
    .slice(0, 12);
  if (cleaned.length === 0) return safe;

  const pattern = cleaned
    .map((t) => escapeHtml(t).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('|');
  if (!pattern) return safe;

  return safe.replace(new RegExp(`(${pattern})`, 'gi'), '<mark class="ml-mark">$1</mark>');
}

/**
 * Human-friendly relative time string localized for Chinese (`zh`) or English (`en`).
 * Supports both `(iso, lang, nowMs?)` and legacy `(iso, nowMs)` call signatures.
 */
export function formatRelativeTime(
  iso: string | undefined,
  langOrNowMs: 'zh' | 'en' | number = 'zh',
  nowMsArg?: number
): string {
  const lang: 'zh' | 'en' = typeof langOrNowMs === 'string' ? langOrNowMs : 'en';
  const nowMs = typeof langOrNowMs === 'number' ? langOrNowMs : (nowMsArg ?? Date.now());
  if (!iso) return '—';
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return iso;
  const diffSec = Math.floor((nowMs - ts) / 1000);
  if (diffSec < 0) return iso.slice(0, 10);
  if (lang === 'zh') {
    if (diffSec < 45) return '刚刚';
    if (diffSec < 3600) return `${Math.floor(diffSec / 60)} 分钟前`;
    if (diffSec < 86400) return `${Math.floor(diffSec / 3600)} 小时前`;
    if (diffSec < 86400 * 14) return `${Math.floor(diffSec / 86400)} 天前`;
    return iso.slice(0, 10);
  }
  if (diffSec < 45) return 'just now';
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m ago`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h ago`;
  if (diffSec < 86400 * 14) return `${Math.floor(diffSec / 86400)}d ago`;
  return iso.slice(0, 10);
}

/** Format an absolute file path cleanly into a valid `file://` URI for Antigravity aux-pane fileView. */
export function toFileUri(vaultPath: string, relativeFilePath: string): string {
  const cleanRel = relativeFilePath.replace(/^\/+/, '');
  const isAbs = relativeFilePath.startsWith('/') || /^[A-Za-z]:[\\/]/.test(relativeFilePath);
  const fullPath = isAbs
    ? relativeFilePath
    : `${vaultPath.replace(/\/+$/, '')}/${cleanRel}`;
  const posix = fullPath.replace(/\\/g, '/');
  const encoded = posix
    .split('/')
    .map((seg, idx) => (idx === 0 && /^[A-Za-z]:$/.test(seg) ? seg : encodeURIComponent(seg)))
    .join('/');
  return encoded.startsWith('/') ? `file://${encoded}` : `file:///${encoded}`;
}
