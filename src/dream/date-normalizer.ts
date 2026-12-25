import type { MemoryEntry } from '../types.js';
import { isImmutableBodyMemory } from '../vault/quality.js';

/** Single relative-to-absolute date normalization replacement. */
export interface DateNormalizationReplacement {
  original: string;
  replacement: string;
  resolvedDate: string;
}

/** Result of normalizing relative date expressions inside memory content. */
export interface DateNormalizationResult {
  content: string;
  changed: boolean;
  replacements: DateNormalizationReplacement[];
}

interface AnchorDateParts {
  year: number;
  month: number; // 1-12
  day: number; // 1-31
}

const ISO_DATE_PREFIX_RE = /^(\d{4})-(\d{2})-(\d{2})/;

/**
 * Matches an already-anchored parenthetical date immediately after a relative expression,
 * e.g. ` (2026-12-22)`, `(2026-12-22)`, `（2026-12-22）`, ` (2026-12-14..2026-12-20)`, ` (2026-11)`, ` (2025)`.
 */
const ALREADY_ANCHORED_RE =
  /^\s*[(\uFF08]\s*\d{4}(?:-\d{2}(?:-\d{2})?)?(?:\s*(?:\.\.|~|–|—|to|-)\s*\d{4}(?:-\d{2}(?:-\d{2})?)?)?\s*[)\uFF09]/;

/** Non-temporal Chinese idiom cues around `后天` (acquired / nurture vs innate). */
const NON_TEMPORAL_HOUTIAN_RE =
  /先天|养成|形成|获得|习得|因素|条件|环境|培养|教育|造就|努力|学习|锻炼|影响|积累/;

const ZH_WEEKDAY_OFFSET: Record<string, number> = {
  一: 0,
  二: 1,
  三: 2,
  四: 3,
  五: 4,
  六: 5,
  日: 6,
  天: 6,
};

const EN_WEEKDAY_OFFSET: Record<string, number> = {
  monday: 0,
  mon: 0,
  tuesday: 1,
  tue: 1,
  tues: 1,
  wednesday: 2,
  wed: 2,
  thursday: 3,
  thu: 3,
  thur: 3,
  thurs: 3,
  friday: 4,
  fri: 4,
  saturday: 5,
  sat: 5,
  sunday: 6,
  sun: 6,
};

const ZH_DIGIT_VALUE: Record<string, number> = {
  一: 1,
  二: 2,
  两: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  七: 7,
  八: 8,
  九: 9,
};

function parseChineseSmallInt(raw: string): number {
  if (raw === '十') return 10;
  if (raw.startsWith('十') && raw.length === 2) {
    const unit = ZH_DIGIT_VALUE[raw[1]] ?? 0;
    return 10 + unit;
  }
  return ZH_DIGIT_VALUE[raw] ?? 0;
}

/** Extract calendar date parts in UTC to avoid host-timezone off-by-one drift. */
function parseAnchorDate(anchorTimestamp: string | Date): AnchorDateParts | null {
  if (typeof anchorTimestamp === 'string') {
    const trimmed = anchorTimestamp.trim();
    const match = trimmed.match(ISO_DATE_PREFIX_RE);
    if (match) {
      const year = Number.parseInt(match[1], 10);
      const month = Number.parseInt(match[2], 10);
      const day = Number.parseInt(match[3], 10);
      if (month >= 1 && month <= 12 && day >= 1 && day <= 31) {
        // Verify real calendar date (reject impossible dates like 2026-02-31)
        const check = new Date(Date.UTC(year, month - 1, day));
        if (
          check.getUTCFullYear() === year &&
          check.getUTCMonth() + 1 === month &&
          check.getUTCDate() === day
        ) {
          return { year, month, day };
        }
        return null;
      }
      return null;
    }
    const parsed = new Date(trimmed);
    if (!Number.isFinite(parsed.getTime())) {
      return null;
    }
    return {
      year: parsed.getUTCFullYear(),
      month: parsed.getUTCMonth() + 1,
      day: parsed.getUTCDate(),
    };
  }

  if (!Number.isFinite(anchorTimestamp.getTime())) {
    return null;
  }
  return {
    year: anchorTimestamp.getUTCFullYear(),
    month: anchorTimestamp.getUTCMonth() + 1,
    day: anchorTimestamp.getUTCDate(),
  };
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function formatUtcDate(date: Date): string {
  return `${date.getUTCFullYear()}-${pad2(date.getUTCMonth() + 1)}-${pad2(date.getUTCDate())}`;
}

function addDays(anchor: AnchorDateParts, offsetDays: number): string {
  const utc = new Date(Date.UTC(anchor.year, anchor.month - 1, anchor.day + offsetDays));
  return formatUtcDate(utc);
}

function getWeekMonday(anchor: AnchorDateParts, weekOffset: number): Date {
  const utc = new Date(Date.UTC(anchor.year, anchor.month - 1, anchor.day));
  // Convert JS Sunday=0..Saturday=6 into Monday=0..Sunday=6
  const dayOfWeek = (utc.getUTCDay() + 6) % 7;
  return new Date(
    Date.UTC(anchor.year, anchor.month - 1, anchor.day - dayOfWeek + weekOffset * 7)
  );
}

/** Return ISO Monday..Sunday range for the week offset (0 = this week, -1 = last week, 1 = next week). */
function getWeekRange(anchor: AnchorDateParts, weekOffset: number): string {
  const monday = getWeekMonday(anchor, weekOffset);
  const sunday = new Date(
    Date.UTC(
      monday.getUTCFullYear(),
      monday.getUTCMonth(),
      monday.getUTCDate() + 6
    )
  );
  return `${formatUtcDate(monday)}..${formatUtcDate(sunday)}`;
}

/** Return exact date for a specific weekday offset (Monday=0..Sunday=6) within the target week offset. */
function getWeekdayDateByOffset(
  anchor: AnchorDateParts,
  weekOffset: number,
  weekdayOffset: number
): string {
  const monday = getWeekMonday(anchor, weekOffset);
  const target = new Date(
    Date.UTC(
      monday.getUTCFullYear(),
      monday.getUTCMonth(),
      monday.getUTCDate() + weekdayOffset
    )
  );
  return formatUtcDate(target);
}

/** Return exact date for a specific Chinese weekday (`一`..`日`/`天`) within the target week offset. */
function getWeekdayDate(
  anchor: AnchorDateParts,
  weekOffset: number,
  weekdayChar: string
): string {
  return getWeekdayDateByOffset(anchor, weekOffset, ZH_WEEKDAY_OFFSET[weekdayChar] ?? 0);
}

/** Return Saturday..Sunday range for the target week offset. */
function getWeekendRange(anchor: AnchorDateParts, weekOffset: number): string {
  const monday = getWeekMonday(anchor, weekOffset);
  const sat = new Date(
    Date.UTC(monday.getUTCFullYear(), monday.getUTCMonth(), monday.getUTCDate() + 5)
  );
  const sun = new Date(
    Date.UTC(monday.getUTCFullYear(), monday.getUTCMonth(), monday.getUTCDate() + 6)
  );
  return `${formatUtcDate(sat)}..${formatUtcDate(sun)}`;
}

/** Return first..last day range for the month offset (0 = this month, -1 = last month, 1 = next month). */
function getMonthRange(anchor: AnchorDateParts, monthOffset: number): string {
  const firstDay = new Date(
    Date.UTC(anchor.year, anchor.month - 1 + monthOffset, 1)
  );
  const lastDay = new Date(
    Date.UTC(firstDay.getUTCFullYear(), firstDay.getUTCMonth() + 1, 0)
  );
  return `${formatUtcDate(firstDay)}..${formatUtcDate(lastDay)}`;
}

/** Return first..last day range for the year offset (0 = this year, -1 = last year, 1 = next year, -2 = 2 years ago). */
function getYearRange(anchor: AnchorDateParts, yearOffset: number): string {
  const targetYear = anchor.year + yearOffset;
  return `${targetYear}-01-01..${targetYear}-12-31`;
}

/** Return first..last day range for calendar quarter `quarter` (1..4) in `year`. */
function getQuarterRange(year: number, quarter: number): string {
  const startMonth = (quarter - 1) * 3; // 0, 3, 6, 9
  const firstDay = new Date(Date.UTC(year, startMonth, 1));
  const lastDay = new Date(Date.UTC(year, startMonth + 3, 0));
  return `${formatUtcDate(firstDay)}..${formatUtcDate(lastDay)}`;
}

function resolveTwoOrFourDigitYear(rawYear: string): number {
  const n = Number.parseInt(rawYear, 10);
  return rawYear.length === 2 ? 2000 + n : n;
}

interface RelativeRule {
  pattern: RegExp;
  resolve: (match: RegExpExecArray, anchor: AnchorDateParts) => string;
  shouldSkip?: (prose: string, start: number, end: number) => boolean;
}

const RELATIVE_RULES: RelativeRule[] = [
  // Chinese multi-character expressions (quarters/years/specific weekdays/weekends & longer phrases first)
  {
    pattern: /(大前年|前年|去年|今年|明年|后年)\s*Q([1-4])(?![A-Za-z0-9_])/gi,
    resolve: (m, anchor) => {
      const offsetMap: Record<string, number> = {
        大前年: -3,
        前年: -2,
        去年: -1,
        今年: 0,
        明年: 1,
        后年: 2,
      };
      const year = anchor.year + (offsetMap[m[1]] ?? 0);
      return getQuarterRange(year, Number.parseInt(m[2], 10));
    },
  },
  {
    pattern: /大前年(?!\s*Q[1-4](?![A-Za-z0-9_]))/gi,
    resolve: (_m, anchor) => getYearRange(anchor, -3),
  },
  {
    pattern: /(?<!大)前年(?!\s*Q[1-4](?![A-Za-z0-9_]))/gi,
    resolve: (_m, anchor) => getYearRange(anchor, -2),
  },
  {
    pattern: /去年(?!\s*Q[1-4](?![A-Za-z0-9_]))/gi,
    resolve: (_m, anchor) => getYearRange(anchor, -1),
  },
  {
    pattern: /今年(?!\s*Q[1-4](?![A-Za-z0-9_]))/gi,
    resolve: (_m, anchor) => getYearRange(anchor, 0),
  },
  {
    pattern: /明年(?!\s*Q[1-4](?![A-Za-z0-9_]))/gi,
    resolve: (_m, anchor) => getYearRange(anchor, 1),
  },
  {
    pattern: /(?<!大)后年(?!\s*Q[1-4](?![A-Za-z0-9_]))/gi,
    resolve: (_m, anchor) => getYearRange(anchor, 2),
  },
  {
    pattern: /上周([一二三四五六日天])/g,
    resolve: (m, anchor) => getWeekdayDate(anchor, -1, m[1]),
  },
  {
    pattern: /(?:本周|这周)([一二三四五六日天])/g,
    resolve: (m, anchor) => getWeekdayDate(anchor, 0, m[1]),
  },
  {
    pattern: /下周([一二三四五六日天])/g,
    resolve: (m, anchor) => getWeekdayDate(anchor, 1, m[1]),
  },
  {
    pattern: /上周末/g,
    resolve: (_m, anchor) => getWeekendRange(anchor, -1),
  },
  {
    pattern: /本周末|这周末/g,
    resolve: (_m, anchor) => getWeekendRange(anchor, 0),
  },
  {
    pattern: /下周末/g,
    resolve: (_m, anchor) => getWeekendRange(anchor, 1),
  },
  {
    pattern: /上个月|上月/g,
    resolve: (_m, anchor) => getMonthRange(anchor, -1),
  },
  {
    pattern: /这个月|本月/g,
    resolve: (_m, anchor) => getMonthRange(anchor, 0),
  },
  {
    pattern: /下个月|下月/g,
    resolve: (_m, anchor) => getMonthRange(anchor, 1),
  },
  {
    pattern: /上周(?![一二三四五六日天末])/g,
    resolve: (_m, anchor) => getWeekRange(anchor, -1),
  },
  {
    pattern: /(?:本周|这周)(?![一二三四五六日天末])/g,
    resolve: (_m, anchor) => getWeekRange(anchor, 0),
  },
  {
    pattern: /下周(?![一二三四五六日天末])/g,
    resolve: (_m, anchor) => getWeekRange(anchor, 1),
  },
  {
    pattern: /大前天/g,
    resolve: (_m, anchor) => addDays(anchor, -3),
  },
  {
    pattern: /大后天/g,
    resolve: (_m, anchor) => addDays(anchor, 3),
  },
  {
    pattern: /(?<!大)前天/g,
    resolve: (_m, anchor) => addDays(anchor, -2),
  },
  {
    pattern: /昨天|昨日/g,
    resolve: (_m, anchor) => addDays(anchor, -1),
  },
  {
    pattern: /今天|今日/g,
    resolve: (_m, anchor) => addDays(anchor, 0),
  },
  {
    pattern: /明天|明日/g,
    resolve: (_m, anchor) => addDays(anchor, 1),
  },
  {
    pattern: /(?<!大)后天/g,
    resolve: (_m, anchor) => addDays(anchor, 2),
    shouldSkip: (prose, start, end) => {
      // Restrict idiom check to the current clause (stop at punctuation boundaries)
      let clauseStart = Math.max(0, start - 10);
      for (let i = start - 1; i >= clauseStart; i--) {
        if (/[,，。；;！!？?\n]/.test(prose[i])) {
          clauseStart = i + 1;
          break;
        }
      }
      let clauseEnd = Math.min(prose.length, end + 10);
      for (let i = end; i < clauseEnd; i++) {
        if (/[,，。；;！!？?\n]/.test(prose[i])) {
          clauseEnd = i;
          break;
        }
      }
      const clauseWindow = prose.slice(clauseStart, clauseEnd);
      return NON_TEMPORAL_HOUTIAN_RE.test(clauseWindow);
    },
  },
  {
    pattern: /(\d{1,3})\s*天前/g,
    resolve: (m, anchor) => addDays(anchor, -Number.parseInt(m[1], 10)),
  },
  {
    pattern: /(?<![十\d])(十[一二三四五六七八九]?|[一二两三四五六七八九])\s*天前/g,
    resolve: (m, anchor) => addDays(anchor, -parseChineseSmallInt(m[1])),
  },
  {
    pattern: /(\d{1,3})\s*天后/g,
    resolve: (m, anchor) => addDays(anchor, Number.parseInt(m[1], 10)),
  },
  {
    pattern: /(?<![十\d])(十[一二三四五六七八九]?|[一二两三四五六七八九])\s*天后/g,
    resolve: (m, anchor) => addDays(anchor, parseChineseSmallInt(m[1])),
  },
  {
    pattern: /(\d{1,3})\s*(?:周前|个?星期前)/g,
    resolve: (m, anchor) => addDays(anchor, -Number.parseInt(m[1], 10) * 7),
  },
  {
    pattern: /(?<![十\d])(十[一二三四五六七八九]?|[一二两三四五六七八九])\s*(?:周前|个?星期前)/g,
    resolve: (m, anchor) => addDays(anchor, -parseChineseSmallInt(m[1]) * 7),
  },
  {
    pattern: /(\d{1,3})\s*(?:周后|个?星期后)/g,
    resolve: (m, anchor) => addDays(anchor, Number.parseInt(m[1], 10) * 7),
  },
  {
    pattern: /(?<![十\d])(十[一二三四五六七八九]?|[一二两三四五六七八九])\s*(?:周后|个?星期后)/g,
    resolve: (m, anchor) => addDays(anchor, parseChineseSmallInt(m[1]) * 7),
  },
  {
    pattern: /(\d{1,3})\s*个月前/g,
    resolve: (m, anchor) => getMonthRange(anchor, -Number.parseInt(m[1], 10)),
  },
  {
    pattern: /(\d{1,3})\s*个月后/g,
    resolve: (m, anchor) => getMonthRange(anchor, Number.parseInt(m[1], 10)),
  },

  // Quarters (Q1–Q4 with explicit year, relative year, or anchored to reference year)
  {
    pattern: /(?<![A-Za-z0-9_/-])(\d{4})[\s-]?Q([1-4])(?![A-Za-z0-9_/-])/gi,
    resolve: (m) => getQuarterRange(Number.parseInt(m[1], 10), Number.parseInt(m[2], 10)),
  },
  {
    pattern: /(?<![A-Za-z0-9_/-])Q([1-4])(?:\s+|'|-)(\d{4}|\d{2})(?![A-Za-z0-9_/-])/gi,
    resolve: (m) =>
      getQuarterRange(resolveTwoOrFourDigitYear(m[2]), Number.parseInt(m[1], 10)),
  },
  {
    pattern: /(?<![A-Za-z0-9_/-])(last|this|next)\s+year(?:'s)?\s+Q([1-4])(?![A-Za-z0-9_/-])/gi,
    resolve: (m, anchor) => {
      const rel = m[1].toLowerCase();
      const offset = rel === 'last' ? -1 : rel === 'next' ? 1 : 0;
      return getQuarterRange(anchor.year + offset, Number.parseInt(m[2], 10));
    },
  },
  {
    pattern:
      /(?<![A-Za-z0-9_/-])Q([1-4])(?!(?:\s+|'|-)(?:\d{4}|\d{2})(?![A-Za-z0-9_/-]))(?![A-Za-z0-9_/-])/g,
    resolve: (m, anchor) => getQuarterRange(anchor.year, Number.parseInt(m[1], 10)),
  },

  // English relative expressions (longer phrases first; avoid identifiers & paths)
  {
    pattern: /(?<![A-Za-z0-9_/-])the\s+day\s+before\s+yesterday(?![A-Za-z0-9_/-])/gi,
    resolve: (_m, anchor) => addDays(anchor, -2),
  },
  {
    pattern:
      /(?<![A-Za-z0-9_/-])(last|this|next)\s+(monday|tuesday|wednesday|thursday|friday|saturday|sunday)(?![A-Za-z0-9_/-])/gi,
    resolve: (m, anchor) => {
      const rel = m[1].toLowerCase();
      const weekOffset = rel === 'last' ? -1 : rel === 'next' ? 1 : 0;
      const dayOffset = EN_WEEKDAY_OFFSET[m[2].toLowerCase()] ?? 0;
      return getWeekdayDateByOffset(anchor, weekOffset, dayOffset);
    },
  },
  {
    pattern:
      /(?<![A-Za-z0-9_/-])last\s+year(?!(?:'s)?\s+Q[1-4](?![A-Za-z0-9_/-]))(?![A-Za-z0-9_/-])/gi,
    resolve: (_m, anchor) => getYearRange(anchor, -1),
  },
  {
    pattern:
      /(?<![A-Za-z0-9_/-])this\s+year(?!(?:'s)?\s+Q[1-4](?![A-Za-z0-9_/-]))(?![A-Za-z0-9_/-])/gi,
    resolve: (_m, anchor) => getYearRange(anchor, 0),
  },
  {
    pattern:
      /(?<![A-Za-z0-9_/-])next\s+year(?!(?:'s)?\s+Q[1-4](?![A-Za-z0-9_/-]))(?![A-Za-z0-9_/-])/gi,
    resolve: (_m, anchor) => getYearRange(anchor, 1),
  },
  {
    pattern: /(?<![A-Za-z0-9_/-])last\s+month(?![A-Za-z0-9_/-])/gi,
    resolve: (_m, anchor) => getMonthRange(anchor, -1),
  },
  {
    pattern: /(?<![A-Za-z0-9_/-])this\s+month(?![A-Za-z0-9_/-])/gi,
    resolve: (_m, anchor) => getMonthRange(anchor, 0),
  },
  {
    pattern: /(?<![A-Za-z0-9_/-])next\s+month(?![A-Za-z0-9_/-])/gi,
    resolve: (_m, anchor) => getMonthRange(anchor, 1),
  },
  {
    pattern: /(?<![A-Za-z0-9_/-])last\s+week(?![A-Za-z0-9_/-])/gi,
    resolve: (_m, anchor) => getWeekRange(anchor, -1),
  },
  {
    pattern: /(?<![A-Za-z0-9_/-])this\s+week(?![A-Za-z0-9_/-])/gi,
    resolve: (_m, anchor) => getWeekRange(anchor, 0),
  },
  {
    pattern: /(?<![A-Za-z0-9_/-])next\s+week(?![A-Za-z0-9_/-])/gi,
    resolve: (_m, anchor) => getWeekRange(anchor, 1),
  },
  {
    pattern: /(?<![A-Za-z0-9_/-])(\d{1,3})\s+weeks?\s+ago(?![A-Za-z0-9_/-])/gi,
    resolve: (m, anchor) => addDays(anchor, -Number.parseInt(m[1], 10) * 7),
  },
  {
    pattern: /(?<![A-Za-z0-9_/-])in\s+(\d{1,3})\s+weeks?(?![A-Za-z0-9_/-])/gi,
    resolve: (m, anchor) => addDays(anchor, Number.parseInt(m[1], 10) * 7),
  },
  {
    pattern: /(?<![A-Za-z0-9_/-])(\d{1,3})\s+months?\s+ago(?![A-Za-z0-9_/-])/gi,
    resolve: (m, anchor) => getMonthRange(anchor, -Number.parseInt(m[1], 10)),
  },
  {
    pattern: /(?<![A-Za-z0-9_/-])in\s+(\d{1,3})\s+months?(?![A-Za-z0-9_/-])/gi,
    resolve: (m, anchor) => getMonthRange(anchor, Number.parseInt(m[1], 10)),
  },
  {
    pattern: /(?<![A-Za-z0-9_/-])(\d{1,3})\s+days?\s+ago(?![A-Za-z0-9_/-])/gi,
    resolve: (m, anchor) => addDays(anchor, -Number.parseInt(m[1], 10)),
  },
  {
    pattern: /(?<![A-Za-z0-9_/-])in\s+(\d{1,3})\s+days?(?![A-Za-z0-9_/-])/gi,
    resolve: (m, anchor) => addDays(anchor, Number.parseInt(m[1], 10)),
  },
  {
    pattern: /(?<![A-Za-z0-9_/-])yesterday(?![A-Za-z0-9_/-])/gi,
    resolve: (_m, anchor) => addDays(anchor, -1),
  },
  {
    pattern: /(?<![A-Za-z0-9_/-])today(?![A-Za-z0-9_/-])/gi,
    resolve: (_m, anchor) => addDays(anchor, 0),
  },
  {
    pattern: /(?<![A-Za-z0-9_/-])tomorrow(?![A-Za-z0-9_/-])/gi,
    resolve: (_m, anchor) => addDays(anchor, 1),
  },
];

interface TextSegment {
  text: string;
  isProtected: boolean;
}

function escapeRegexLiteral(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Split Markdown text into prose vs protected segments (fenced code blocks
 * using ``` or ~~~, single/double-backtick inline code spans, Markdown link
 * targets `](...)`, `http(s)://` URLs, and optional verbatim `protectedStrings`
 * such as hard technical `anchors`) so code, links, and anchors are never altered.
 */
function splitProtectedSegments(
  text: string,
  protectedStrings?: readonly string[]
): TextSegment[] {
  const segments: TextSegment[] = [];
  const basePattern =
    '```[\\s\\S]*?```|~~~[\\s\\S]*?~~~|``(?:[^`]|`(?!`))+``|`[^`\\n]+`|\\]\\([^)\\n]+\\)|https?:\\/\\/[^\\s<>\\)\\]"\']+';

  const extras = Array.isArray(protectedStrings)
    ? Array.from(
        new Set(
          protectedStrings
            .filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
            .map((s) => s.trim())
        )
      ).sort((a, b) => b.length - a.length)
    : [];

  const fullPattern =
    extras.length > 0
      ? `${basePattern}|${extras.map(escapeRegexLiteral).join('|')}`
      : basePattern;

  const protectedRe = new RegExp(fullPattern, 'g');
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = protectedRe.exec(text)) !== null) {
    if (match.index > lastIndex) {
      segments.push({ text: text.slice(lastIndex, match.index), isProtected: false });
    }
    segments.push({ text: match[0], isProtected: true });
    lastIndex = match.index + match[0].length;
  }

  if (lastIndex < text.length) {
    segments.push({ text: text.slice(lastIndex), isProtected: false });
  }

  return segments;
}

interface PendingMatch {
  start: number;
  end: number;
  original: string;
  resolvedDate: string;
}

/** Normalize prose segment without overlapping replacements and skipping already-anchored matches. */
function normalizeProseSegment(
  prose: string,
  anchor: AnchorDateParts,
  replacements: DateNormalizationReplacement[]
): string {
  const candidates: PendingMatch[] = [];

  for (const rule of RELATIVE_RULES) {
    rule.pattern.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = rule.pattern.exec(prose)) !== null) {
      const start = match.index;
      const end = start + match[0].length;
      const trailing = prose.slice(end);
      if (ALREADY_ANCHORED_RE.test(trailing)) {
        continue;
      }
      if (rule.shouldSkip?.(prose, start, end)) {
        continue;
      }
      candidates.push({
        start,
        end,
        original: match[0],
        resolvedDate: rule.resolve(match, anchor),
      });
    }
  }

  if (candidates.length === 0) {
    return prose;
  }

  // Sort by earliest start, then longest match first so longer phrases win over sub-matches
  candidates.sort((a, b) => {
    if (a.start !== b.start) return a.start - b.start;
    return b.end - b.start - (a.end - a.start);
  });

  const accepted: PendingMatch[] = [];
  let cursor = 0;
  for (const item of candidates) {
    if (item.start < cursor) {
      continue;
    }
    accepted.push(item);
    cursor = item.end;
  }

  let output = '';
  let pos = 0;
  for (const item of accepted) {
    output += prose.slice(pos, item.start);
    const replacement = `${item.original} (${item.resolvedDate})`;
    output += replacement;
    replacements.push({
      original: item.original,
      replacement,
      resolvedDate: item.resolvedDate,
    });
    pos = item.end;
  }
  output += prose.slice(pos);
  return output;
}

/**
 * Convert relative time expressions (Chinese & English) in Markdown prose into explicit
 * anchored absolute dates (e.g. `昨天 (2026-12-22)`, `yesterday (2026-12-22)`,
 * `上周三 (2026-12-16)`, `last week (2026-12-14..2026-12-20)`).
 *
 * Strictly idempotent: expressions already followed by an explicit date in parentheses
 * are skipped; fenced/inline code blocks, URLs, Markdown link targets, and non-temporal
 * idioms (e.g. `后天养成`) are preserved untouched.
 */
export function normalizeRelativeDates(
  content: string,
  anchorTimestamp: string | Date,
  options?: {
    protectedStrings?: readonly string[];
    verbatim?: boolean;
    entry?: Pick<MemoryEntry, 'type' | 'verbatim' | 'pinned'>;
  }
): DateNormalizationResult {
  if (!content) {
    return { content, changed: false, replacements: [] };
  }
  if (
    options?.verbatim === true ||
    (options?.entry && isImmutableBodyMemory(options.entry))
  ) {
    return { content, changed: false, replacements: [] };
  }

  const anchor = parseAnchorDate(anchorTimestamp);
  if (!anchor) {
    return { content, changed: false, replacements: [] };
  }

  const replacements: DateNormalizationReplacement[] = [];
  const segments = splitProtectedSegments(content, options?.protectedStrings);
  const rebuilt = segments
    .map((seg) =>
      seg.isProtected ? seg.text : normalizeProseSegment(seg.text, anchor, replacements)
    )
    .join('');

  return {
    content: rebuilt,
    changed: replacements.length > 0 && rebuilt !== content,
    replacements,
  };
}

/** Check whether a Markdown body contains any unnormalized relative date expressions. */
export function hasUnnormalizedRelativeDates(
  content: string,
  anchorTimestamp: string | Date,
  options?: {
    protectedStrings?: readonly string[];
    verbatim?: boolean;
    entry?: Pick<MemoryEntry, 'type' | 'verbatim' | 'pinned'>;
  }
): boolean {
  return normalizeRelativeDates(content, anchorTimestamp, options).changed;
}
