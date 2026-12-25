/**
 * Zero-dependency HTML-to-Markdown readable content extractor.
 *
 * Extracts `<title>` / `og:title` and prefers `<article>` or `<main>` content,
 * strips noisy chrome (`<script>`, `<style>`, `<nav>`, `<aside>`, `<footer>`, `<svg>`),
 * preserves headings, paragraphs, lists, blockquotes, links, and fenced code blocks,
 * and decodes HTML entities cleanly.
 */

export interface HtmlToMarkdownResult {
  title?: string;
  description?: string;
  author?: string;
  markdown: string;
}

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  mdash: '—',
  ndash: '–',
  hellip: '…',
  copy: '©',
  reg: '®',
  trade: '™',
  laquo: '«',
  raquo: '»',
  ldquo: '“',
  rdquo: '”',
  lsquo: '‘',
  rsquo: '’',
  middot: '·',
  bull: '•',
};

export function decodeHtmlEntities(input: string): string {
  if (!input || !input.includes('&')) return input;
  return input.replace(
    /&(#x[0-9a-fA-F]+|#[0-9]+|[a-zA-Z]+);/g,
    (match, body: string) => {
      if (body.startsWith('#x') || body.startsWith('#X')) {
        const code = parseInt(body.slice(2), 16);
        return Number.isFinite(code) && code > 0 && code <= 0x10ffff
          ? String.fromCodePoint(code)
          : match;
      }
      if (body.startsWith('#')) {
        const code = parseInt(body.slice(1), 10);
        return Number.isFinite(code) && code > 0 && code <= 0x10ffff
          ? String.fromCodePoint(code)
          : match;
      }
      const mapped = NAMED_ENTITIES[body.toLowerCase()];
      return mapped ?? match;
    }
  );
}

function extractMetaContent(html: string, attrName: string, attrValue: string): string | undefined {
  const escapedVal = attrValue.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re1 = new RegExp(
    `<meta\\b[^>]*\\b${attrName}\\s*=\\s*["']${escapedVal}["'][^>]*\\bcontent\\s*=\\s*["']([^"']+)["'][^>]*>`,
    'i'
  );
  const re2 = new RegExp(
    `<meta\\b[^>]*\\bcontent\\s*=\\s*["']([^"']+)["'][^>]*\\b${attrName}\\s*=\\s*["']${escapedVal}["'][^>]*>`,
    'i'
  );
  const match = html.match(re1) ?? html.match(re2);
  const raw = match?.[1]?.trim();
  return raw ? decodeHtmlEntities(raw).replace(/\s+/g, ' ').trim() : undefined;
}

function extractTitle(html: string): string | undefined {
  const ogTitle = extractMetaContent(html, 'property', 'og:title');
  if (ogTitle) return ogTitle;
  const titleMatch = html.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i);
  if (titleMatch?.[1]) {
    const cleaned = decodeHtmlEntities(titleMatch[1].replace(/<[^>]+>/g, ''))
      .replace(/\s+/g, ' ')
      .trim();
    if (cleaned) return cleaned;
  }
  const h1Match = html.match(/<h1\b[^>]*>([\s\S]*?)<\/h1>/i);
  if (h1Match?.[1]) {
    const cleaned = decodeHtmlEntities(h1Match[1].replace(/<[^>]+>/g, ''))
      .replace(/\s+/g, ' ')
      .trim();
    if (cleaned) return cleaned;
  }
  return undefined;
}

function pickPrimaryHtmlRegion(html: string): string {
  // Prefer `<article>` if present with meaningful text, then `<main>`, then `<body>`
  const articleMatch = html.match(/<article\b[^>]*>([\s\S]*?)<\/article>/i);
  if (articleMatch?.[1] && stripTagsQuick(articleMatch[1]).length >= 80) {
    return articleMatch[1];
  }
  const mainMatch = html.match(/<main\b[^>]*>([\s\S]*?)<\/main>/i);
  if (mainMatch?.[1] && stripTagsQuick(mainMatch[1]).length >= 80) {
    return mainMatch[1];
  }
  const bodyMatch = html.match(/<body\b[^>]*>([\s\S]*?)<\/body>/i);
  if (bodyMatch?.[1]) {
    return bodyMatch[1];
  }
  return html;
}

function stripTagsQuick(html: string): string {
  return html
    .replace(/<(script|style|noscript|svg)\b[\s\S]*?<\/\1>/gi, '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function resolveHref(rawHref: string, baseUrl?: string): string | null {
  const trimmed = decodeHtmlEntities(rawHref).trim();
  if (
    !trimmed ||
    trimmed.startsWith('#') ||
    /^(?:javascript|vbscript|data):/i.test(trimmed)
  ) {
    return null;
  }
  if (!baseUrl) return trimmed;
  try {
    return new URL(trimmed, baseUrl).toString();
  } catch {
    return trimmed;
  }
}

/**
 * Convert an HTML document or fragment into clean, readable Markdown.
 */
export function htmlToMarkdown(
  html: string,
  baseUrl?: string
): HtmlToMarkdownResult {
  const title = extractTitle(html);
  const description =
    extractMetaContent(html, 'name', 'description') ??
    extractMetaContent(html, 'property', 'og:description');
  const author = extractMetaContent(html, 'name', 'author');

  let region = pickPrimaryHtmlRegion(html);

  // Remove HTML comments
  region = region.replace(/<!--[\s\S]*?-->/g, '');

  // Strip noisy non-content elements completely
  region = region.replace(
    /<(script|style|noscript|svg|template|iframe|nav|aside|footer|form|button|select|textarea)\b[^>]*>[\s\S]*?<\/\1>/gi,
    '\n'
  );

  // Protect <pre><code>...</code></pre> blocks before inline/whitespace normalization
  const codeBlocks: string[] = [];
  region = region.replace(
    /<pre\b[^>]*>\s*(?:<code\b([^>]*)>)?([\s\S]*?)(?:<\/code>)?\s*<\/pre>/gi,
    (_match, codeAttrs: string | undefined, inner: string) => {
      const langMatch = codeAttrs?.match(/\b(?:language|lang)-([a-zA-Z0-9_+-]+)/i);
      const lang = langMatch?.[1]?.toLowerCase() ?? '';
      const rawCode = decodeHtmlEntities(inner.replace(/<[^>]+>/g, ''))
        .replace(/\r\n/g, '\n')
        .replace(/^\n+|\n+$/g, '');
      const token = `__MEMLOOM_CODE_BLOCK_${codeBlocks.length}__`;
      codeBlocks.push(`\n\n\`\`\`${lang}\n${rawCode}\n\`\`\`\n\n`);
      return token;
    }
  );

  // Inline code
  region = region.replace(/<code\b[^>]*>([\s\S]*?)<\/code>/gi, (_m, inner: string) => {
    const text = decodeHtmlEntities(inner.replace(/<[^>]+>/g, ''))
      .replace(/\s+/g, ' ')
      .trim();
    return text ? `\`${text}\`` : '';
  });

  // Headings h1..h6
  region = region.replace(
    /<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi,
    (_m, levelStr: string, inner: string) => {
      const level = Number(levelStr);
      const text = decodeHtmlEntities(inner.replace(/<[^>]+>/g, ''))
        .replace(/\s+/g, ' ')
        .trim();
      if (!text) return '\n';
      return `\n\n${'#'.repeat(level)} ${text}\n\n`;
    }
  );

  // Blockquotes
  region = region.replace(
    /<blockquote\b[^>]*>([\s\S]*?)<\/blockquote>/gi,
    (_m, inner: string) => {
      const text = decodeHtmlEntities(inner.replace(/<[^>]+>/g, ' '))
        .replace(/\s+/g, ' ')
        .trim();
      if (!text) return '\n';
      return `\n\n> ${text}\n\n`;
    }
  );

  // Links
  region = region.replace(
    /<a\b[^>]*\bhref\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi,
    (_m, href: string, inner: string) => {
      const text = decodeHtmlEntities(inner.replace(/<[^>]+>/g, ''))
        .replace(/\s+/g, ' ')
        .trim();
      const resolved = resolveHref(href, baseUrl);
      if (!text) return resolved ?? '';
      if (!resolved || resolved === text) return text;
      return `[${text}](${resolved})`;
    }
  );

  // Emphasis & bold
  region = region.replace(/<(strong|b)\b[^>]*>([\s\S]*?)<\/\1>/gi, (_m, _t, inner: string) => {
    const text = inner.replace(/\s+/g, ' ').trim();
    return text ? `**${text}**` : '';
  });
  region = region.replace(/<(em|i)\b[^>]*>([\s\S]*?)<\/\1>/gi, (_m, _t, inner: string) => {
    const text = inner.replace(/\s+/g, ' ').trim();
    return text ? `*${text}*` : '';
  });

  // List items & horizontal rules & breaks
  region = region.replace(/<li\b[^>]*>([\s\S]*?)<\/li>/gi, (_m, inner: string) => {
    const text = inner.replace(/\s+/g, ' ').trim();
    return text ? `\n- ${text}` : '';
  });
  region = region.replace(/<hr\b[^>]*\/?>/gi, '\n\n---\n\n');
  region = region.replace(/<br\b[^>]*\/?>/gi, '\n');

  // Block boundaries
  region = region.replace(
    /<\/?(p|div|section|article|main|ul|ol|table|thead|tbody|tr|dl|dt|dd|figcaption|figure|header)\b[^>]*>/gi,
    '\n\n'
  );
  region = region.replace(/<\/?(td|th)\b[^>]*>/gi, ' | ');

  // Strip remaining HTML tags
  region = region.replace(/<[^>]+>/g, '');

  // Decode entities and clean whitespace line by line
  let markdown = decodeHtmlEntities(region)
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => line.replace(/[ \t]+/g, ' ').trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  // Restore protected code blocks (use function replacer so `$&`, `$'`, `` $` `` in code are never interpreted)
  for (let i = 0; i < codeBlocks.length; i += 1) {
    const block = codeBlocks[i]!;
    markdown = markdown.replace(`__MEMLOOM_CODE_BLOCK_${i}__`, () => block);
  }
  markdown = markdown.replace(/\n{3,}/g, '\n\n').trim();

  return {
    ...(title ? { title } : {}),
    ...(description ? { description } : {}),
    ...(author ? { author } : {}),
    markdown,
  };
}
