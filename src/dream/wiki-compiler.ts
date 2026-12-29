import crypto from 'node:crypto';
import type { MemoryEntry, MemoryTrustLevel, MemoryType } from '../types.js';

export const DEFAULT_MAX_INDEX_LINES = 200;
export const DEFAULT_MAX_INDEX_BYTES = 4_608;
export const DEFAULT_MAX_OPS_INDEX_BYTES = 40_960;

/** Result of compiling `<vault>/MEMORY.md`. */
export interface MemoryMdBuildResult {
  content: string;
  lineCount: number;
  byteLength: number;
  includedCount: number;
  omittedCount: number;
  includedIds: string[];
}

/** Result of compiling `<vault>/wiki/ops-index.md` (Track 1 verified postmortems & rules). */
export interface CompiledOpsIndexResult {
  slug: string;
  filePath: string;
  content: string;
  byteLength: number;
  includedCount: number;
  omittedCount: number;
  includedIds: string[];
}

/** Single compiled Karpathy-style Topic/Scope Wiki page. */
export interface CompiledWikiPage {
  scope: string;
  slug: string;
  /** Vault-relative POSIX path, e.g. `wiki/project-memloom.md`. */
  filePath: string;
  content: string;
  memoryIds: string[];
}

const TYPE_PRIORITY: Record<MemoryType, number> = {
  rule: 0,
  preference: 1,
  postmortem: 2,
  decision: 3,
  lesson: 4,
  fact: 5,
  note: 6,
  source: 7,
  working: 8,
};

const TRUST_PRIORITY: Record<MemoryTrustLevel, number> = {
  verified: 0,
  auto: 1,
  untrusted: 2,
};

/**
 * Deterministically union hard technical anchors verbatim while preserving order
 * and deduplicating exact matches. Never rewrites, lowercases, or strips punctuation.
 */
export function mergeAnchors(
  ...anchorLists: Array<readonly string[] | undefined>
): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const list of anchorLists) {
    if (!Array.isArray(list)) continue;
    for (const raw of list) {
      if (typeof raw !== 'string') continue;
      const cleaned = raw.trim();
      if (cleaned && !seen.has(cleaned)) {
        seen.add(cleaned);
        result.push(cleaned);
      }
    }
  }
  return result;
}

/** Wrap a verbatim anchor safely in a Markdown inline code span without altering its text. */
function formatVerbatimInlineCode(text: string): string {
  const matches = text.match(/`+/g);
  const maxRun = matches ? Math.max(...matches.map((m) => m.length)) : 0;
  const fence = '`'.repeat(maxRun + 1);
  const needsSpacePadding =
    text.startsWith('`') || text.endsWith('`') || (text.startsWith(' ') && text.endsWith(' '));
  return needsSpacePadding ? `${fence} ${text} ${fence}` : `${fence}${text}${fence}`;
}

/**
 * Convert a MemLoom scope (e.g. `global`, `project:memloom`, `团队/后端`) into a
 * collision-free, filesystem-safe ASCII filename slug (without `.md`).
 */
export function scopeToWikiSlug(scope: string): string {
  const trimmed = (scope || 'global').trim();
  const lowered = trimmed
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();

  const ascii = lowered
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
    .replace(/-+$/g, '');

  const hasNonAscii = /[^\x20-\x7E]/.test(trimmed);
  if (!ascii || hasNonAscii) {
    const hash = crypto
      .createHash('sha256')
      .update(trimmed.toLowerCase())
      .digest('hex')
      .slice(0, 8);
    return ascii ? `${ascii}-${hash}` : `scope-${hash}`;
  }

  return ascii;
}

function toIsoDate(timestamp?: string): string {
  if (!timestamp) return '';
  const match = timestamp.match(/^(\d{4}-\d{2}-\d{2})/);
  return match ? match[1] : timestamp.slice(0, 10);
}

function utf8Bytes(text: string): number {
  return Buffer.byteLength(text, 'utf8');
}

function truncateUtf8ToBytes(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return '';
  if (utf8Bytes(text) <= maxBytes) return text;
  let out = '';
  let used = 0;
  for (const ch of text) {
    const chBytes = utf8Bytes(ch);
    if (used + chBytes > maxBytes) break;
    out += ch;
    used += chBytes;
  }
  return out;
}

function collapseOneLine(text: string, maxChars: number): string {
  const cleaned = text
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/^#+\s*/gm, '')
    .replace(/[\r\n]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleaned.length <= maxChars) {
    return cleaned;
  }
  return `${cleaned.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

/**
 * Sanitize and cap text for ultra-compact `MEMORY.md` bullets:
 * strips `file://` URIs, table pipes, XML angle brackets (`<`/`>`), Markdown
 * brackets/formatting, and collapses whitespace so untrusted text cannot escape
 * hook envelopes like `<memloom-l1-catalog>` or `<memloom_prefetch>`.
 */
function sanitizeIndexText(text: string, maxChars: number): string {
  const cleaned = text
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/\[([^\]\n]+)\]\([^)\n]+\)/g, '$1')
    .replace(/file:\/\/\S+/gi, ' ')
    .replace(/^#+\s*/gm, '')
    .replace(/^>\s*/gm, '')
    .replace(/[|\[\]`*_~<>]+/g, ' ')
    .replace(/[\r\n]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleaned.length <= maxChars) {
    return cleaned;
  }
  return `${cleaned.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

function sanitizeIndexPath(filePath: string): string {
  return filePath.replace(/[<>)\s]+/g, '');
}

function normalizeForRepeatCheck(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '')
    .trim();
}

function isSummaryRepeatingTitle(title: string, summary: string): boolean {
  const normTitle = normalizeForRepeatCheck(title);
  const normSummary = normalizeForRepeatCheck(summary);
  if (!normSummary) return true;
  if (!normTitle) return false;
  if (
    normSummary === normTitle ||
    normTitle.includes(normSummary) ||
    normSummary.startsWith(normTitle) && normSummary.length - normTitle.length <= 6
  ) {
    return true;
  }
  return false;
}

function extractConciseSummary(entry: MemoryEntry, maxChars = 52): string {
  const raw = entry.summary?.trim() || entry.content.trim();
  if (!raw) {
    return '';
  }
  const firstLine = raw
    .split('\n')
    .map((l) => l.trim())
    .find((l) => l.length > 0 && !l.startsWith('```') && !l.startsWith('---'));
  return sanitizeIndexText(firstLine ?? raw, maxChars);
}

function sortMemoriesByImportance(entries: MemoryEntry[]): MemoryEntry[] {
  return [...entries].sort((a, b) => {
    const pinnedA = a.pinned === true ? 0 : 1;
    const pinnedB = b.pinned === true ? 0 : 1;
    if (pinnedA !== pinnedB) return pinnedA - pinnedB;

    const typeCmp = (TYPE_PRIORITY[a.type] ?? 9) - (TYPE_PRIORITY[b.type] ?? 9);
    if (typeCmp !== 0) return typeCmp;

    const trustA = TRUST_PRIORITY[a.trustLevel ?? 'verified'] ?? 1;
    const trustB = TRUST_PRIORITY[b.trustLevel ?? 'verified'] ?? 1;
    if (trustA !== trustB) return trustA - trustB;

    if (b.confidence !== a.confidence) return b.confidence - a.confidence;
    if (b.accessCount !== a.accessCount) return b.accessCount - a.accessCount;
    const updatedCmp = b.updatedAt.localeCompare(a.updatedAt);
    if (updatedCmp !== 0) return updatedCmp;
    return a.id.localeCompare(b.id);
  });
}

function formatIndexBullet(entry: MemoryEntry, compact = false): string {
  const maxTitle = compact ? 38 : 46;
  const title =
    sanitizeIndexText(entry.title, maxTitle) || sanitizeIndexText(entry.id, maxTitle);
  const safePath = sanitizeIndexPath(entry.filePath);
  const trustTag = entry.trustLevel === 'auto' ? ' [auto]' : '';
  if (compact) {
    return `- [${entry.type}]${trustTag} **${title}** ([↗](${safePath}))`;
  }
  const summary = extractConciseSummary(entry, 52);
  const date = toIsoDate(entry.validFrom ?? entry.updatedAt);
  const summaryPart =
    summary && !isSummaryRepeatingTitle(title, summary)
      ? ` — ${summary}`
      : '';
  const suffix = date ? `[↗](${safePath}) ${date}` : `[↗](${safePath})`;
  return `- [${entry.type}]${trustTag} **${title}**${summaryPart} (${suffix})`;
}

const MEMORY_MD_LINK_RE =
  /\[[^\]\n]*\]\((?:\.\/)?(?:memories|sources|inbox)\/([^/)\s]+?)\.md(?:#[^)\s]*)?\)/g;

/**
 * Extract all unique memory IDs referenced by links in `MEMORY.md`
 * (e.g. `[↗](memories/<id>.md)` or `[...](sources/<id>.md)`), ignoring `wiki/` links.
 * Used by turn-level prefetch hooks to avoid re-injecting memories already loaded at SessionStart.
 */
export function extractMemoryMdIds(content: string): string[] {
  if (!content) return [];
  const seen = new Set<string>();
  const ids: string[] = [];
  MEMORY_MD_LINK_RE.lastIndex = 0;

  let match: RegExpExecArray | null;
  while ((match = MEMORY_MD_LINK_RE.exec(content)) !== null) {
    const raw = match[1]?.trim();
    if (!raw) continue;
    let decoded = raw;
    try {
      decoded = decodeURIComponent(raw);
    } catch {
      decoded = raw;
    }
    if (decoded && !seen.has(decoded)) {
      seen.add(decoded);
      ids.push(decoded);
    }
  }

  return ids;
}

function formatOmissionFooter(omittedCount: number): string {
  return `... (+${omittedCount} more memories — use memory_search)`;
}

/**
 * Build `<vault>/MEMORY.md` as a progressive-disclosure L1 catalog strictly capped
 * at BOTH `maxIndexLines` lines (default 200) AND `maxIndexBytes` UTF-8 bytes
 * (default 4.5 KB), grouped by Global Rules/Preferences and Project Scopes with
 * ultra-compact one-liners and `[↗](...)` links.
 */
export function buildMemoryMd(
  activeMemories: MemoryEntry[],
  options?: {
    maxIndexLines?: number;
    maxIndexBytes?: number;
    generatedAt?: string;
    wikiSlugsByScope?: Map<string, string>;
  }
): MemoryMdBuildResult {
  const requestedCap = options?.maxIndexLines ?? DEFAULT_MAX_INDEX_LINES;
  const maxLines = Math.max(1, Math.floor(requestedCap));
  // Reserve 1 slot so even with a trailing newline, `content.split('\n').length <= maxLines`
  const maxContentLines = maxLines > 1 ? maxLines - 1 : 1;
  const requestedBytes = options?.maxIndexBytes ?? DEFAULT_MAX_INDEX_BYTES;
  const maxBytes = Math.max(64, Math.floor(requestedBytes));
  const trailingNewlineBytes = maxLines > 1 ? 1 : 0;
  const dateLabel = toIsoDate(options?.generatedAt ?? new Date().toISOString());
  const wikiSlugs = options?.wikiSlugsByScope;

  const sortedAll = sortMemoriesByImportance(activeMemories);
  const totalActive = sortedAll.length;

  // Partition into Global Rules/Preferences vs Project/Topic Scopes
  const globalEntries: MemoryEntry[] = [];
  const scopeMap = new Map<string, MemoryEntry[]>();

  for (const entry of sortedAll) {
    const scope = entry.scope?.trim() || 'global';
    if (scope.toLowerCase() === 'global') {
      globalEntries.push(entry);
    } else {
      const list = scopeMap.get(scope);
      if (list) {
        list.push(entry);
      } else {
        scopeMap.set(scope, [entry]);
      }
    }
  }

  const orderedScopes = Array.from(scopeMap.entries()).sort((a, b) => {
    if (b[1].length !== a[1].length) return b[1].length - a[1].length;
    return a[0].localeCompare(b[0]);
  });

  // Minimal case: very tiny cap
  if (maxContentLines <= 4 || maxBytes < 220) {
    const tinyLines = [
      '# MemLoom Memory Index',
      `> Compiled ${dateLabel} · Active: ${totalActive}`,
    ].slice(0, maxContentLines);
    let content = maxLines > 1 ? `${tinyLines.join('\n')}\n` : tinyLines.join('\n');
    if (utf8Bytes(content) > maxBytes) {
      content = truncateUtf8ToBytes(content, maxBytes);
    }
    const finalLineCount = content ? content.trimEnd().split('\n').length : 0;
    return {
      content,
      lineCount: finalLineCount,
      byteLength: utf8Bytes(content),
      includedCount: 0,
      omittedCount: totalActive,
      includedIds: [],
    };
  }

  const headerLines = [
    '# MemLoom Memory Index',
    '',
    `> Compiled by MemLoom Dream on ${dateLabel} · Active memories: ${totalActive}. Use \`memory_search\` or \`memory_get\` for full details.`,
  ];

  // Explicit 1-line link to compiled ops-index.md / MCP resource memloom://ops-index
  if (maxContentLines >= 8 && maxBytes >= 380) {
    headerLines.push(
      '> Ops Index: [wiki/ops-index.md](wiki/ops-index.md) (`memloom://ops-index`) — verified postmortems & rules'
    );
  }

  const headerBytes = utf8Bytes(headerLines.join('\n'));

  // Optional compact wiki footer line (takes 3 lines: blank + heading + links)
  const wikiEntries: Array<{ scope: string; slug: string }> = [];
  if (wikiSlugs && wikiSlugs.size > 0) {
    for (const [scope, slug] of Array.from(wikiSlugs.entries()).sort((a, b) =>
      a[0].localeCompare(b[0])
    )) {
      wikiEntries.push({ scope, slug });
    }
  }
  const hasWikiFooter = wikiEntries.length > 0 && maxContentLines >= 14;
  const wikiFooterLines = hasWikiFooter
    ? [
        '',
        '## Topic Wiki',
        wikiEntries
          .slice(0, 12)
          .map((w) => `[${sanitizeIndexText(w.scope, 32)}](wiki/${w.slug}.md)`)
          .join(' · ') +
          (wikiEntries.length > 12 ? ` · +${wikiEntries.length - 12} more` : ''),
      ]
    : [];
  const wikiFooterBytes =
    wikiFooterLines.length > 0 ? utf8Bytes(`\n${wikiFooterLines.join('\n')}`) : 0;

  // Reserve lines & bytes for potential omission footer so we never exceed either cap
  const reserveNoticeLines = 2;
  const reserveNoticeBytes = utf8Bytes(`\n\n${formatOmissionFooter(Math.max(totalActive, 1))}`);

  const includeWikiFooter =
    wikiFooterLines.length > 0 &&
    headerBytes + wikiFooterBytes + reserveNoticeBytes + trailingNewlineBytes + 256 <= maxBytes;

  const reservedFooterLines =
    reserveNoticeLines + (includeWikiFooter ? wikiFooterLines.length : 0);
  const reservedFooterBytes =
    reserveNoticeBytes +
    trailingNewlineBytes +
    (includeWikiFooter ? wikiFooterBytes : 0);

  let remainingLineBudget = Math.max(
    0,
    maxContentLines - headerLines.length - reservedFooterLines
  );
  let remainingByteBudget = Math.max(
    0,
    maxBytes - headerBytes - reservedFooterBytes
  );

  // Build section buckets: Global first, then each non-global scope
  interface PreparedBullet {
    entry: MemoryEntry;
    line: string;
    bytes: number;
  }

  interface SectionPlan {
    headingLines: string[];
    headingBytes: number;
    entries: PreparedBullet[];
    selected: PreparedBullet[];
  }

  const prepareBullets = (entries: MemoryEntry[], compact: boolean): PreparedBullet[] =>
    entries.map((entry) => {
      const line = formatIndexBullet(entry, compact);
      return { entry, line, bytes: utf8Bytes(line) + 1 }; // +1 for leading '\n'
    });

  const buildSectionPlans = (compact: boolean): SectionPlan[] => {
    const plans: SectionPlan[] = [];
    if (globalEntries.length > 0) {
      const globalWiki = wikiSlugs?.get('global');
      const wikiSuffix = globalWiki ? ` — [Wiki](wiki/${globalWiki}.md)` : '';
      const headingLines = [
        '',
        `## Global Rules & Preferences (${globalEntries.length})${wikiSuffix}`,
        '',
      ];
      plans.push({
        headingLines,
        headingBytes: utf8Bytes(`\n${headingLines.join('\n')}`),
        entries: prepareBullets(globalEntries, compact),
        selected: [],
      });
    }

    if (orderedScopes.length > 0) {
      orderedScopes.forEach(([scope, entries], idx) => {
        const slug = wikiSlugs?.get(scope);
        const wikiSuffix = slug ? ` — [Wiki](wiki/${slug}.md)` : '';
        const safeScope = sanitizeIndexText(scope, 40) || scope;
        const headingLines =
          idx === 0
            ? ['', '## Project & Topic Scopes', '', `### ${safeScope} (${entries.length})${wikiSuffix}`, '']
            : ['', `### ${safeScope} (${entries.length})${wikiSuffix}`, ''];
        plans.push({
          headingLines,
          headingBytes: utf8Bytes(`\n${headingLines.join('\n')}`),
          entries: prepareBullets(entries, compact),
          selected: [],
        });
      });
    }
    return plans;
  };

  let sections = buildSectionPlans(false);
  const fullTotalBytes = sections.reduce(
    (sum, s) => sum + s.headingBytes + s.entries.reduce((b, e) => b + e.bytes, 0),
    0
  );
  // Adaptive density: when full title+summary+date bullets would exceed the byte cap,
  // switch to compact bullets and reserve headroom so the L1 index stays healthy (<85%)
  // with an explicit omission footer pointing to wiki/<scope>.md instead of jamming at 97-99%.
  if (fullTotalBytes > remainingByteBudget && totalActive > 0) {
    sections = buildSectionPlans(true);
    const compactTotalBytes = sections.reduce(
      (sum, s) => sum + s.headingBytes + s.entries.reduce((b, e) => b + e.bytes, 0),
      0
    );
    const healthyTargetTotal = Math.floor(maxBytes * 0.82);
    if (
      maxBytes >= 1024 &&
      headerBytes + compactTotalBytes + (includeWikiFooter ? wikiFooterBytes : 0) + trailingNewlineBytes >
        healthyTargetTotal
    ) {
      const healthyBudget = Math.max(
        256,
        healthyTargetTotal - headerBytes - reservedFooterBytes
      );
      remainingByteBudget = Math.min(remainingByteBudget, healthyBudget);
    }
  }

  // Round-robin line & byte allocation across sections so all scopes get fair representation
  const activeSections: SectionPlan[] = [];

  for (const section of sections) {
    const firstBullet = section.entries[0];
    if (!firstBullet) continue;
    const minLinesNeeded = section.headingLines.length + 1;
    const minBytesNeeded = section.headingBytes + firstBullet.bytes;
    if (remainingLineBudget >= minLinesNeeded && remainingByteBudget >= minBytesNeeded) {
      remainingLineBudget -= section.headingLines.length + 1;
      remainingByteBudget -= section.headingBytes + firstBullet.bytes;
      section.selected.push(firstBullet);
      activeSections.push(section);
    }
  }

  let progress = true;
  while (remainingLineBudget > 0 && remainingByteBudget > 0 && progress) {
    progress = false;
    for (const section of activeSections) {
      if (remainingLineBudget <= 0 || remainingByteBudget <= 0) break;
      const nextIndex = section.selected.length;
      if (nextIndex < section.entries.length) {
        const candidate = section.entries[nextIndex]!;
        if (candidate.bytes <= remainingByteBudget) {
          section.selected.push(candidate);
          remainingLineBudget -= 1;
          remainingByteBudget -= candidate.bytes;
          progress = true;
        }
      }
    }
  }

  const lines: string[] = [...headerLines];
  const includedIds: string[] = [];

  if (totalActive === 0) {
    lines.push('', '_No active memories in this vault yet._');
  } else {
    for (const section of activeSections) {
      if (section.selected.length === 0) continue;
      lines.push(...section.headingLines);
      for (const item of section.selected) {
        lines.push(item.line);
        includedIds.push(item.entry.id);
      }
    }
  }

  const omittedCount = Math.max(0, totalActive - includedIds.length);
  if (omittedCount > 0) {
    const noticeLine = formatOmissionFooter(omittedCount);
    const candidateLines = [...lines, '', noticeLine];
    const candidateBytes = utf8Bytes(candidateLines.join('\n')) + trailingNewlineBytes;
    if (candidateLines.length <= maxContentLines && candidateBytes <= maxBytes) {
      lines.push('', noticeLine);
    }
  }

  if (includeWikiFooter) {
    const candidateLines = [...lines, ...wikiFooterLines];
    const candidateBytes = utf8Bytes(candidateLines.join('\n')) + trailingNewlineBytes;
    if (candidateLines.length <= maxContentLines && candidateBytes <= maxBytes) {
      lines.push(...wikiFooterLines);
    }
  }

  // Final strict safety guard: guarantee BOTH line cap and UTF-8 byte cap
  if (lines.length > maxContentLines) {
    lines.length = maxContentLines;
  }
  while (
    lines.length > 1 &&
    utf8Bytes(lines.join('\n')) + trailingNewlineBytes > maxBytes
  ) {
    lines.pop();
  }

  let content = maxLines > 1 ? `${lines.join('\n')}\n` : lines.join('\n');
  if (utf8Bytes(content) > maxBytes) {
    content = truncateUtf8ToBytes(content, maxBytes);
  }
  const finalLineCount = content
    ? content.replace(/\r?\n$/, '').split('\n').length
    : 0;

  return {
    content,
    lineCount: finalLineCount,
    byteLength: utf8Bytes(content),
    includedCount: includedIds.length,
    omittedCount,
    includedIds,
  };
}

interface WikiSectionGroup {
  heading: string;
  types: MemoryType[];
}

const WIKI_GROUPS: WikiSectionGroup[] = [
  { heading: 'Preferences & Rules', types: ['rule', 'preference'] },
  { heading: 'Decisions', types: ['decision'] },
  { heading: 'Postmortems', types: ['postmortem'] },
  { heading: 'Lessons Learned', types: ['lesson'] },
  { heading: 'Facts', types: ['fact'] },
  { heading: 'Notes & Sources', types: ['note', 'source'] },
  { heading: 'Working Context', types: ['working'] },
];

function escapeTableCell(text: string): string {
  return text.replace(/\|/g, '\\|').replace(/[\r\n]+/g, ' ').trim();
}

function buildOpsSymptomCell(entry: MemoryEntry, maxChars = 150): string {
  const baseRaw = entry.symptom?.trim()
    ? entry.symptom.trim()
    : entry.summary?.trim() && !isSummaryRepeatingTitle(entry.title, entry.summary)
      ? `${entry.title} — ${entry.summary.trim()}`
      : entry.title;

  let text = collapseOneLine(baseRaw, maxChars);
  const anchors = mergeAnchors(entry.anchors);
  if (anchors.length > 0 && text.length < maxChars - 10) {
    const missingAnchors: string[] = [];
    for (const anchor of anchors) {
      if (text.includes(anchor)) continue;
      missingAnchors.push(anchor);
      if (missingAnchors.length >= 3) break;
    }
    if (missingAnchors.length > 0) {
      const suffix = ` [${missingAnchors.join(', ')}]`;
      if (text.length + suffix.length <= maxChars) {
        text = `${text}${suffix}`;
      } else {
        const room = maxChars - text.length - 4;
        if (room > 8) {
          text = `${text} [${missingAnchors.join(', ').slice(0, room).trimEnd()}…]`;
        }
      }
    }
  }
  return escapeTableCell(collapseOneLine(text, maxChars));
}

/**
 * Compile `<vault>/wiki/ops-index.md` (`<= 40 KB` UTF-8) as a scannable dense pipe table
 * strictly filtered to Track 1 verified operational knowledge:
 * `status === 'active' && trustLevel === 'verified' && (type === 'postmortem' || type === 'rule')`.
 * Zero `preference`, `fact`, `decision`, `note`, `working`, or unverified chatter.
 */
export function compileOpsIndex(
  memories: MemoryEntry[],
  options?: {
    generatedAt?: string;
    maxBytes?: number;
  }
): CompiledOpsIndexResult {
  const dateLabel = toIsoDate(options?.generatedAt ?? new Date().toISOString());
  const maxBytes = Math.max(
    256,
    Math.floor(options?.maxBytes ?? DEFAULT_MAX_OPS_INDEX_BYTES)
  );

  const eligible = sortMemoriesByImportance(
    memories.filter(
      (entry) =>
        entry.status === 'active' &&
        entry.trustLevel === 'verified' &&
        (entry.type === 'postmortem' || entry.type === 'rule')
    )
  );

  const headerLines = [
    '# MemLoom Ops Index',
    '',
    `> Compiled by MemLoom Dream on ${dateLabel} · Verified postmortems & rules: ${eligible.length} · MCP: \`memloom://ops-index\` · [Back to MEMORY.md](../MEMORY.md)`,
    '',
  ];

  if (eligible.length === 0) {
    const content = `${headerLines.join('\n')}_No active verified postmortem or rule entries yet._\n`;
    return {
      slug: 'ops-index',
      filePath: 'wiki/ops-index.md',
      content,
      byteLength: utf8Bytes(content),
      includedCount: 0,
      omittedCount: 0,
      includedIds: [],
    };
  }

  const tableHeader = [
    '| ID | 症状/关键锚点 | 环境 | 路径 |',
    '| --- | --- | --- | --- |',
  ];

  const lines: string[] = [...headerLines, ...tableHeader];
  const reserveFooterBytes =
    utf8Bytes(`\n\n... (+${eligible.length} more ops entries — use memory_search)\n`) + 16;
  let usedBytes = utf8Bytes(lines.join('\n')) + 1;
  const includedIds: string[] = [];

  for (const entry of eligible) {
    const safeId = escapeTableCell(entry.id);
    const symptomCell = buildOpsSymptomCell(entry, 150);
    const envCell = escapeTableCell(
      collapseOneLine(entry.env?.trim() || entry.scope || 'global', 36)
    );
    const safePath = sanitizeIndexPath(entry.filePath);
    const pathLabel = entry.sourceRelPath?.trim()
      ? escapeTableCell(collapseOneLine(entry.sourceRelPath.trim(), 48))
      : safePath;
    const row = `| \`${safeId}\` | ${symptomCell} | ${envCell} | [${pathLabel}](../${safePath}) |`;
    const rowBytes = utf8Bytes(row) + 1;
    if (usedBytes + rowBytes + reserveFooterBytes > maxBytes) {
      break;
    }
    lines.push(row);
    usedBytes += rowBytes;
    includedIds.push(entry.id);
  }

  const omittedCount = Math.max(0, eligible.length - includedIds.length);
  if (omittedCount > 0) {
    lines.push('', `... (+${omittedCount} more ops entries — use memory_search)`);
  }

  let content = `${lines.join('\n')}\n`;
  if (utf8Bytes(content) > maxBytes) {
    content = truncateUtf8ToBytes(content, maxBytes);
  }

  return {
    slug: 'ops-index',
    filePath: 'wiki/ops-index.md',
    content,
    byteLength: utf8Bytes(content),
    includedCount: includedIds.length,
    omittedCount,
    includedIds,
  };
}

function renderWikiTableRow(entry: MemoryEntry): string {
  const safePath = sanitizeIndexPath(entry.filePath);
  const idCell = `[\`${escapeTableCell(entry.id)}\`](../${safePath})`;

  const title = escapeTableCell(collapseOneLine(entry.title, 80));
  const rawSummary = entry.symptom?.trim() || entry.summary?.trim() || '';
  const summaryClean = rawSummary
    ? escapeTableCell(collapseOneLine(rawSummary, 100))
    : '';
  const badges: string[] = [];
  if (entry.pinned) badges.push('pinned');
  if (entry.needsReview) badges.push('review');
  if (entry.env?.trim()) badges.push(escapeTableCell(entry.env.trim()));
  const badgePrefix = badges.length > 0 ? ` _(${badges.join(', ')})_` : '';
  const titleSummaryCell =
    summaryClean && !isSummaryRepeatingTitle(entry.title, summaryClean)
      ? `**${title}**${badgePrefix} — ${summaryClean}`
      : `**${title}**${badgePrefix}`;

  // Deterministically preserve ALL hard technical anchors verbatim (never truncated)
  const anchors = mergeAnchors(entry.anchors);
  const anchorsCell =
    anchors.length > 0
      ? anchors.map((a) => escapeTableCell(formatVerbatimInlineCode(a))).join(' · ')
      : entry.tags.length > 0
        ? entry.tags.slice(0, 4).map((t) => `\`${escapeTableCell(t)}\``).join(' ')
        : '—';

  const updatedCell = toIsoDate(entry.updatedAt) || '—';

  return `| ${idCell} | ${titleSummaryCell} | ${anchorsCell} | ${updatedCell} |`;
}

/**
 * Compile Karpathy-style compounding Topic/Scope Wiki pages (`<vault>/wiki/<scope-slug>.md`)
 * from active memories. Pure function — callers persist pages atomically when not dry-run.
 */
export function compileWikiPages(
  activeMemories: MemoryEntry[],
  options?: { generatedAt?: string }
): { pages: CompiledWikiPage[]; slugsByScope: Map<string, string> } {
  const dateLabel = toIsoDate(options?.generatedAt ?? new Date().toISOString());

  const byScope = new Map<string, MemoryEntry[]>();
  for (const entry of activeMemories) {
    const scope = entry.scope?.trim() || 'global';
    const list = byScope.get(scope);
    if (list) {
      list.push(entry);
    } else {
      byScope.set(scope, [entry]);
    }
  }

  // Assign deterministic, collision-free slugs for every active scope
  const sortedScopes = Array.from(byScope.keys()).sort((a, b) => a.localeCompare(b));
  const slugsByScope = new Map<string, string>();
  const usedSlugs = new Set<string>();

  for (const scope of sortedScopes) {
    let slug = scopeToWikiSlug(scope);
    if (usedSlugs.has(slug)) {
      const hash = crypto
        .createHash('sha256')
        .update(scope)
        .digest('hex')
        .slice(0, 6);
      slug = `${slug}-${hash}`;
    }
    usedSlugs.add(slug);
    slugsByScope.set(scope, slug);
  }

  const pages: CompiledWikiPage[] = [];

  for (const scope of sortedScopes) {
    const slug = slugsByScope.get(scope)!;
    const entries = sortMemoriesByImportance(byScope.get(scope) ?? []);
    const filePath = `wiki/${slug}.md`;

    const lines: string[] = [
      `# ${scope} — Knowledge Wiki`,
      '',
      `> Compiled by MemLoom Dream on ${dateLabel} · Active memories: ${entries.length} · [Back to MEMORY.md](../MEMORY.md)`,
      '',
    ];

    // Tag overview
    const tagCounts = new Map<string, number>();
    for (const entry of entries) {
      for (const tag of entry.tags) {
        tagCounts.set(tag, (tagCounts.get(tag) ?? 0) + 1);
      }
    }
    const topTags = Array.from(tagCounts.entries())
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, 12);
    if (topTags.length > 0) {
      lines.push(
        `**Key Topics**: ${topTags.map(([t, c]) => `\`${t}\` (${c})`).join(' · ')}`,
        ''
      );
    }

    for (const group of WIKI_GROUPS) {
      const groupEntries = entries.filter((e) => group.types.includes(e.type));
      if (groupEntries.length === 0) continue;

      lines.push(
        `## ${group.heading} (${groupEntries.length})`,
        '',
        '| ID | Title & Summary | Anchors / Tags | Updated |',
        '| --- | --- | --- | --- |'
      );
      for (const entry of groupEntries) {
        lines.push(renderWikiTableRow(entry));
      }
      lines.push('');
    }

    // Cross-links to sibling scope wiki pages
    const otherScopes = sortedScopes.filter((s) => s !== scope);
    if (otherScopes.length > 0) {
      lines.push('## Related Wiki Scopes', '');
      for (const other of otherScopes) {
        const otherSlug = slugsByScope.get(other)!;
        const count = byScope.get(other)?.length ?? 0;
        lines.push(`- [${other}](./${otherSlug}.md) (${count} active memories)`);
      }
      lines.push('');
    }

    pages.push({
      scope,
      slug,
      filePath,
      content: `${lines.join('\n').trimEnd()}\n`,
      memoryIds: entries.map((e) => e.id),
    });
  }

  return { pages, slugsByScope };
}
