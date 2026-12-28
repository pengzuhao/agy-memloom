import path from 'node:path';
import YAML from 'yaml';
import {
  MEMORY_REVIEW_KINDS,
  MEMORY_STATUSES,
  MEMORY_TRUST_LEVELS,
  MEMORY_TYPES,
  type MemoryEntry,
  type MemoryFrontmatter,
  type MemoryReviewKind,
  type MemorySource,
  type MemoryStatus,
  type MemoryTrustLevel,
  type MemoryType,
} from '../types.js';
import { normalizeAnchors, normalizeKeywords } from './extract.js';
import { assertValidMemoryId, slugify } from './paths.js';

const TYPE_SET = new Set<string>(MEMORY_TYPES);
const STATUS_SET = new Set<string>(MEMORY_STATUSES);
const TRUST_LEVEL_SET = new Set<string>(MEMORY_TRUST_LEVELS);
const REVIEW_KIND_SET = new Set<string>(MEMORY_REVIEW_KINDS);

export interface FrontmatterValidationResult {
  valid: boolean;
  errors: string[];
}

const ISO_8601_TIMESTAMP_RE =
  /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/;

/** Strict ISO-8601 date/timestamp check (rejects V8 Date.parse quirks like "foo 1" or "1234"). */
export function isValidIsoTimestamp(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed || !ISO_8601_TIMESTAMP_RE.test(trimmed)) return false;
  return !Number.isNaN(Date.parse(trimmed));
}

function parseTimestampField(value: unknown): string | undefined {
  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    return value.toISOString();
  }
  if (isValidIsoTimestamp(value)) {
    return value.trim();
  }
  return undefined;
}

function parseStringListField(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    return raw.filter((item): item is string => typeof item === 'string');
  }
  if (typeof raw === 'string' && raw.trim()) {
    return raw.split(/[,，]/);
  }
  return [];
}

/** Check whether a memory entry has expired (pinned memories never expire automatically). */
export function isMemoryExpired(
  entry: Pick<MemoryEntry, 'expiresAt' | 'pinned'>,
  now: Date | string | number = Date.now()
): boolean {
  if (entry.pinned === true) {
    return false;
  }
  if (!entry.expiresAt || typeof entry.expiresAt !== 'string') {
    return false;
  }
  const expiresMs = Date.parse(entry.expiresAt);
  if (Number.isNaN(expiresMs)) {
    return false;
  }
  const nowMs =
    typeof now === 'number'
      ? now
      : now instanceof Date
        ? now.getTime()
        : Date.parse(now);
  if (Number.isNaN(nowMs)) {
    return false;
  }
  return expiresMs <= nowMs;
}

/**
 * Programmatically validate a memory's frontmatter (or raw Markdown document)
 * against the canonical MemLoom schema. Used by vault checks and post-dream validation gates.
 */
export function validateMemoryFrontmatter(
  entryOrFm: Partial<MemoryFrontmatter> | MemoryEntry | Record<string, unknown> | string
): FrontmatterValidationResult {
  const errors: string[] = [];
  let data: Record<string, unknown>;

  if (typeof entryOrFm === 'string') {
    const normalizedRaw = entryOrFm.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
    const fmMatch = normalizedRaw.match(
      /^---[ \t]*\n([\s\S]*?)\n---[ \t]*(?:\n[\s\S]*)?$/
    );
    if (!fmMatch) {
      return {
        valid: false,
        errors: ['Missing YAML frontmatter delimiters ("---").'],
      };
    }
    try {
      const parsed = YAML.parse(fmMatch[1] ?? '');
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return {
          valid: false,
          errors: ['YAML frontmatter must parse to a key-value mapping object.'],
        };
      }
      data = parsed as Record<string, unknown>;
    } catch (err: unknown) {
      return {
        valid: false,
        errors: [
          `Invalid YAML syntax: ${err instanceof Error ? err.message : String(err)}`,
        ],
      };
    }
  } else if (
    entryOrFm &&
    typeof entryOrFm === 'object' &&
    !Array.isArray(entryOrFm)
  ) {
    data = entryOrFm as Record<string, unknown>;
  } else {
    return {
      valid: false,
      errors: ['Frontmatter must be a non-null object.'],
    };
  }

  // id
  if (typeof data.id !== 'string' || !data.id.trim()) {
    errors.push('Field "id" must be a non-empty string.');
  } else {
    try {
      assertValidMemoryId(data.id.trim());
    } catch (err: unknown) {
      errors.push(err instanceof Error ? err.message : String(err));
    }
  }

  // title
  if (typeof data.title !== 'string' || !data.title.trim()) {
    errors.push('Field "title" must be a non-empty string.');
  }

  // type
  if (typeof data.type !== 'string' || !TYPE_SET.has(data.type.trim())) {
    errors.push(
      `Field "type" must be one of: ${MEMORY_TYPES.join(', ')} (got "${String(data.type)}").`
    );
  }

  // status
  if (typeof data.status !== 'string' || !STATUS_SET.has(data.status.trim())) {
    errors.push(
      `Field "status" must be one of: ${MEMORY_STATUSES.join(', ')} (got "${String(data.status)}").`
    );
  }

  // scope
  if (typeof data.scope !== 'string' || !data.scope.trim()) {
    errors.push('Field "scope" must be a non-empty string.');
  }

  // confidence
  if (
    typeof data.confidence !== 'number' ||
    !Number.isFinite(data.confidence) ||
    data.confidence < 0 ||
    data.confidence > 1
  ) {
    errors.push(
      `Field "confidence" must be a finite number in [0, 1] (got ${String(data.confidence)}).`
    );
  }

  // tags
  if (
    !Array.isArray(data.tags) ||
    data.tags.some((t) => typeof t !== 'string')
  ) {
    errors.push('Field "tags" must be an array of strings.');
  }

  // createdAt / updatedAt
  if (!isValidIsoTimestamp(data.createdAt)) {
    errors.push('Field "createdAt" must be a valid ISO-8601 timestamp.');
  }
  if (!isValidIsoTimestamp(data.updatedAt)) {
    errors.push('Field "updatedAt" must be a valid ISO-8601 timestamp.');
  }

  // Optional ISO timestamp fields
  for (const field of [
    'validFrom',
    'validTo',
    'recordedAt',
    'lastAccessedAt',
    'expiresAt',
  ] as const) {
    if (data[field] !== undefined && !isValidIsoTimestamp(data[field])) {
      errors.push(
        `Field "${field}" must be a valid ISO-8601 timestamp when present.`
      );
    }
  }

  // trustLevel
  if (
    data.trustLevel !== undefined &&
    (typeof data.trustLevel !== 'string' ||
      !TRUST_LEVEL_SET.has(data.trustLevel.trim()))
  ) {
    errors.push(
      `Field "trustLevel" must be one of: ${MEMORY_TRUST_LEVELS.join(', ')}.`
    );
  }

  // accessCount
  if (
    data.accessCount !== undefined &&
    (typeof data.accessCount !== 'number' ||
      !Number.isFinite(data.accessCount) ||
      data.accessCount < 0 ||
      !Number.isInteger(data.accessCount))
  ) {
    errors.push('Field "accessCount" must be a non-negative integer.');
  }

  // supersedes / supersededBy
  const selfId = typeof data.id === 'string' ? data.id.trim() : '';
  for (const linkField of ['supersedes', 'supersededBy'] as const) {
    if (data[linkField] !== undefined) {
      if (typeof data[linkField] !== 'string' || !data[linkField].trim()) {
        errors.push(`Field "${linkField}" must be a non-empty string when present.`);
      } else {
        const refId = data[linkField].trim();
        try {
          assertValidMemoryId(refId);
        } catch (err: unknown) {
          errors.push(
            `Field "${linkField}": ${err instanceof Error ? err.message : String(err)}`
          );
        }
        if (selfId && refId === selfId) {
          errors.push(`Field "${linkField}" cannot reference its own ID "${selfId}".`);
        }
      }
    }
  }

  // Optional string-array fields: keywords, aliases, anchors, lintWarnings
  for (const listField of ['keywords', 'aliases', 'anchors', 'lintWarnings'] as const) {
    if (data[listField] !== undefined) {
      if (
        !Array.isArray(data[listField]) ||
        (data[listField] as unknown[]).some(
          (item) =>
            typeof item !== 'string' ||
            !item.trim() ||
            item.includes('\n') ||
            item.includes('\r')
        )
      ) {
        errors.push(
          `Field "${listField}" must be an array of non-empty single-line strings when present.`
        );
      }
    }
  }

  // Optional booleans: pinned, needsReview, verbatim
  for (const boolField of ['pinned', 'needsReview', 'verbatim'] as const) {
    if (data[boolField] !== undefined && typeof data[boolField] !== 'boolean') {
      errors.push(`Field "${boolField}" must be a boolean when present.`);
    }
  }

  // Optional strings: summary, reviewReason, checksum, env, symptom, verifiedProof, sourceRelPath
  for (const strField of [
    'summary',
    'reviewReason',
    'checksum',
    'env',
    'symptom',
    'verifiedProof',
    'sourceRelPath',
  ] as const) {
    if (data[strField] !== undefined && typeof data[strField] !== 'string') {
      errors.push(`Field "${strField}" must be a string when present.`);
    }
  }

  // Optional reviewKind
  if (
    data.reviewKind !== undefined &&
    (typeof data.reviewKind !== 'string' ||
      !REVIEW_KIND_SET.has(data.reviewKind.trim()))
  ) {
    errors.push(
      `Field "reviewKind" must be one of: ${MEMORY_REVIEW_KINDS.join(', ')}.`
    );
  }

  // Optional resolvedConflictWith
  if (data.resolvedConflictWith !== undefined) {
    if (!Array.isArray(data.resolvedConflictWith)) {
      errors.push(
        'Field "resolvedConflictWith" must be an array of valid memory IDs when present.'
      );
    } else {
      for (const item of data.resolvedConflictWith as unknown[]) {
        if (
          typeof item !== 'string' ||
          !item.trim() ||
          item.includes('\n') ||
          item.includes('\r')
        ) {
          errors.push(
            'Field "resolvedConflictWith" must be an array of non-empty single-line memory IDs when present.'
          );
          break;
        }
        const refId = item.trim();
        try {
          assertValidMemoryId(refId);
        } catch (err: unknown) {
          errors.push(
            `Field "resolvedConflictWith": ${err instanceof Error ? err.message : String(err)}`
          );
          break;
        }
        if (selfId && refId === selfId) {
          errors.push(
            `Field "resolvedConflictWith" cannot reference its own ID "${selfId}".`
          );
          break;
        }
      }
    }
  }

  // Optional source object
  if (data.source !== undefined) {
    if (
      !data.source ||
      typeof data.source !== 'object' ||
      Array.isArray(data.source)
    ) {
      errors.push('Field "source" must be an object when present.');
    } else {
      const src = data.source as Record<string, unknown>;
      if (typeof src.connector !== 'string' || !src.connector.trim()) {
        errors.push('Field "source.connector" must be a non-empty string.');
      }
      if (typeof src.ref !== 'string' || !src.ref.trim()) {
        errors.push('Field "source.ref" must be a non-empty string.');
      }
      if (!isValidIsoTimestamp(src.ingestedAt)) {
        errors.push(
          'Field "source.ingestedAt" must be a valid ISO-8601 timestamp.'
        );
      }
    }
  }

  return { valid: errors.length === 0, errors };
}

/** Normalize, lowercase, trim, and deduplicate tags. */
export function normalizeTags(tags?: string[]): string[] {
  if (!Array.isArray(tags)) {
    return [];
  }
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of tags) {
    if (typeof raw !== 'string') continue;
    const cleaned = raw.trim().toLowerCase();
    if (cleaned && !seen.has(cleaned)) {
      seen.add(cleaned);
      result.push(cleaned);
    }
  }
  return result;
}

/** Normalize, deduplicate, and keep valid non-empty single-line memory IDs for `resolvedConflictWith`. */
export function normalizeResolvedConflictWith(
  raw: unknown,
  selfId?: string
): string[] {
  const items = parseStringListField(raw);
  const seen = new Set<string>();
  const result: string[] = [];
  const normalizedSelf = selfId?.trim();
  for (const item of items) {
    const cleaned = item.trim();
    if (!cleaned || cleaned.includes('\n') || cleaned.includes('\r')) continue;
    if (normalizedSelf && cleaned === normalizedSelf) continue;
    try {
      assertValidMemoryId(cleaned);
    } catch {
      continue;
    }
    if (!seen.has(cleaned)) {
      seen.add(cleaned);
      result.push(cleaned);
    }
  }
  return result;
}

/** Clamp confidence score into [0, 1]. */
export function clampConfidence(value: unknown, fallback = 1): number {
  const num = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(num)) {
    return fallback;
  }
  return Math.max(0, Math.min(1, Math.round(num * 1000) / 1000));
}

function normalizeSource(value: unknown): MemorySource | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  const connector = typeof record.connector === 'string' ? record.connector.trim() : '';
  const ref = typeof record.ref === 'string' ? record.ref.trim() : '';
  if (!connector || !ref) {
    return undefined;
  }
  const source: MemorySource = {
    connector,
    ref,
    ingestedAt:
      typeof record.ingestedAt === 'string' && record.ingestedAt.trim()
        ? record.ingestedAt.trim()
        : new Date().toISOString(),
  };
  if (typeof record.title === 'string' && record.title.trim()) {
    source.title = record.title.trim();
  }
  return source;
}

/** Serialize a MemoryEntry into human-readable Markdown with YAML frontmatter. */
export function serializeMemoryMarkdown(entry: MemoryEntry): string {
  const frontmatter: Record<string, unknown> = {
    id: entry.id,
    title: entry.title,
    type: entry.type,
    scope: entry.scope,
    status: entry.status,
    confidence: clampConfidence(entry.confidence, 1),
    tags: normalizeTags(entry.tags),
  };

  const keywords = normalizeKeywords(entry.keywords);
  if (keywords.length > 0) {
    frontmatter.keywords = keywords;
  }
  const anchors = normalizeAnchors(entry.anchors);
  if (anchors.length > 0) {
    frontmatter.anchors = anchors;
  }
  if (entry.pinned === true) {
    frontmatter.pinned = true;
  }
  if (entry.verbatim === true) {
    frontmatter.verbatim = true;
  }
  if (entry.checksum && entry.checksum.trim()) {
    frontmatter.checksum = entry.checksum.trim();
  }
  if (entry.env && entry.env.trim()) {
    frontmatter.env = entry.env.trim();
  }
  if (entry.symptom && entry.symptom.trim()) {
    frontmatter.symptom = entry.symptom.trim();
  }
  if (entry.verifiedProof && entry.verifiedProof.trim()) {
    frontmatter.verifiedProof = entry.verifiedProof.trim();
  }
  if (entry.sourceRelPath && entry.sourceRelPath.trim()) {
    frontmatter.sourceRelPath = entry.sourceRelPath.trim();
  }
  if (Array.isArray(entry.lintWarnings) && entry.lintWarnings.length > 0) {
    const cleanedWarnings = entry.lintWarnings
      .map((w) => w.replace(/[\r\n]+/g, ' ').trim())
      .filter(Boolean);
    if (cleanedWarnings.length > 0) {
      frontmatter.lintWarnings = cleanedWarnings;
    }
  }
  if (entry.expiresAt && entry.expiresAt.trim()) {
    frontmatter.expiresAt = entry.expiresAt.trim();
  }
  if (entry.needsReview === true) {
    frontmatter.needsReview = true;
  }
  if (entry.reviewKind && REVIEW_KIND_SET.has(entry.reviewKind)) {
    frontmatter.reviewKind = entry.reviewKind;
  }
  if (entry.reviewReason && entry.reviewReason.trim()) {
    frontmatter.reviewReason = entry.reviewReason.trim();
  }
  const resolvedConflictWith = normalizeResolvedConflictWith(
    entry.resolvedConflictWith,
    entry.id
  );
  if (resolvedConflictWith.length > 0) {
    frontmatter.resolvedConflictWith = resolvedConflictWith;
  }

  if (entry.summary !== undefined && entry.summary.trim() !== '') {
    frontmatter.summary = entry.summary;
  }
  if (entry.supersedes) {
    frontmatter.supersedes = entry.supersedes;
  }
  if (entry.supersededBy) {
    frontmatter.supersededBy = entry.supersededBy;
  }
  if (entry.source) {
    const src: Record<string, string> = {
      connector: entry.source.connector,
      ref: entry.source.ref,
      ingestedAt: entry.source.ingestedAt,
    };
    if (entry.source.title) {
      src.title = entry.source.title;
    }
    frontmatter.source = src;
  }

  frontmatter.createdAt = entry.createdAt;
  frontmatter.updatedAt = entry.updatedAt;
  if (entry.validFrom) {
    frontmatter.validFrom = entry.validFrom;
  }
  if (entry.validTo) {
    frontmatter.validTo = entry.validTo;
  }
  if (entry.recordedAt) {
    frontmatter.recordedAt = entry.recordedAt;
  }
  if (entry.trustLevel && TRUST_LEVEL_SET.has(entry.trustLevel)) {
    frontmatter.trustLevel = entry.trustLevel;
  }
  if (entry.lastAccessedAt) {
    frontmatter.lastAccessedAt = entry.lastAccessedAt;
  }
  frontmatter.accessCount = Math.max(0, Math.floor(entry.accessCount || 0));

  const yamlBlock = YAML.stringify(frontmatter, {
    lineWidth: 120,
  }).trimEnd();

  const body = entry.content.replace(/\r\n/g, '\n').trimEnd();
  if (!body) {
    return `---\n${yamlBlock}\n---\n`;
  }
  return `---\n${yamlBlock}\n---\n\n${body}\n`;
}

function extractLeadingHeading(body: string): string | undefined {
  const match = body.match(/^#\s+(.+)$/m);
  return match?.[1]?.trim();
}

function inferDefaultsFromPath(filePath: string): {
  id: string;
  title: string;
  type: MemoryType;
  status: MemoryStatus;
} {
  const normalized = filePath.replace(/\\/g, '/');
  const stem = path.posix.basename(normalized, path.posix.extname(normalized));
  const topDir = normalized.split('/')[0];
  const status: MemoryStatus = topDir === 'inbox' ? 'inbox' : 'active';
  const type: MemoryType = topDir === 'sources' ? 'source' : 'note';
  return {
    id: slugify(stem, 80),
    title: stem.replace(/[-_]+/g, ' ').trim() || 'Untitled Memory',
    type,
    status,
  };
}

/**
 * Parse a Markdown file with optional YAML frontmatter into a canonical MemoryEntry.
 * Supports hand-authored Markdown files with partial or missing frontmatter.
 */
export function parseMemoryMarkdown(
  raw: string,
  filePath: string,
  fallbackTimestamp?: string
): MemoryEntry {
  const normalizedRaw = raw.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  let frontmatterData: Partial<MemoryFrontmatter> & Record<string, unknown> = {};
  let body = normalizedRaw;

  const fmMatch = normalizedRaw.match(
    /^---[ \t]*\n([\s\S]*?)\n---[ \t]*(?:\n([\s\S]*))?$/
  );
  if (fmMatch) {
    const yamlText = fmMatch[1] ?? '';
    const parsed = YAML.parse(yamlText);
    if (parsed !== null && parsed !== undefined) {
      if (typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error(`Invalid YAML frontmatter in ${filePath}: expected mapping`);
      }
      frontmatterData = parsed as Partial<MemoryFrontmatter> &
        Record<string, unknown>;
    }
    body = (fmMatch[2] ?? '').replace(/^\n+/, '');
  }

  const defaults = inferDefaultsFromPath(filePath);
  const nowIso = fallbackTimestamp ?? new Date().toISOString();

  const id =
    typeof frontmatterData.id === 'string' && frontmatterData.id.trim()
      ? frontmatterData.id.trim()
      : defaults.id;

  const title =
    typeof frontmatterData.title === 'string' && frontmatterData.title.trim()
      ? frontmatterData.title.trim()
      : extractLeadingHeading(body) ?? defaults.title;

  const rawType =
    typeof frontmatterData.type === 'string' ? frontmatterData.type.trim() : '';
  const type: MemoryType = TYPE_SET.has(rawType)
    ? (rawType as MemoryType)
    : defaults.type;

  const rawStatus =
    typeof frontmatterData.status === 'string'
      ? frontmatterData.status.trim()
      : '';
  const status: MemoryStatus = STATUS_SET.has(rawStatus)
    ? (rawStatus as MemoryStatus)
    : defaults.status;

  const scope =
    typeof frontmatterData.scope === 'string' && frontmatterData.scope.trim()
      ? frontmatterData.scope.trim()
      : 'global';

  const rawTags: unknown = frontmatterData.tags;
  const tags = normalizeTags(parseStringListField(rawTags));

  const keywords = normalizeKeywords(
    parseStringListField(frontmatterData.keywords),
    parseStringListField(frontmatterData.aliases)
  );

  const rawAnchors: unknown = frontmatterData.anchors;
  const anchors = normalizeAnchors(
    Array.isArray(rawAnchors)
      ? rawAnchors.filter((item): item is string => typeof item === 'string')
      : typeof rawAnchors === 'string' && rawAnchors.trim()
        ? [rawAnchors]
        : []
  );

  const pinned = frontmatterData.pinned === true;
  const verbatim = frontmatterData.verbatim === true;
  const checksum =
    typeof frontmatterData.checksum === 'string' && frontmatterData.checksum.trim()
      ? frontmatterData.checksum.trim()
      : undefined;
  const env =
    typeof frontmatterData.env === 'string' && frontmatterData.env.trim()
      ? frontmatterData.env.trim()
      : undefined;
  const symptom =
    typeof frontmatterData.symptom === 'string' && frontmatterData.symptom.trim()
      ? frontmatterData.symptom.trim()
      : undefined;
  const verifiedProof =
    typeof frontmatterData.verifiedProof === 'string' &&
    frontmatterData.verifiedProof.trim()
      ? frontmatterData.verifiedProof.trim()
      : undefined;
  const sourceRelPath =
    typeof frontmatterData.sourceRelPath === 'string' &&
    frontmatterData.sourceRelPath.trim()
      ? frontmatterData.sourceRelPath.trim()
      : undefined;
  const lintWarnings = Array.isArray(frontmatterData.lintWarnings)
    ? frontmatterData.lintWarnings
        .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
        .map((item) => item.trim())
    : [];
  const expiresAt = parseTimestampField(frontmatterData.expiresAt);
  const needsReview = frontmatterData.needsReview === true;
  const rawReviewKind =
    typeof frontmatterData.reviewKind === 'string'
      ? frontmatterData.reviewKind.trim()
      : '';
  const reviewKind: MemoryReviewKind | undefined = REVIEW_KIND_SET.has(
    rawReviewKind
  )
    ? (rawReviewKind as MemoryReviewKind)
    : undefined;
  const reviewReason =
    typeof frontmatterData.reviewReason === 'string' &&
    frontmatterData.reviewReason.trim()
      ? frontmatterData.reviewReason.trim()
      : undefined;
  const resolvedConflictWith = normalizeResolvedConflictWith(
    frontmatterData.resolvedConflictWith,
    id
  );

  const confidence = clampConfidence(frontmatterData.confidence, 1);

  const createdAt = parseTimestampField(frontmatterData.createdAt) ?? nowIso;

  const updatedAt = parseTimestampField(frontmatterData.updatedAt) ?? createdAt;

  const validFrom = parseTimestampField(frontmatterData.validFrom) ?? createdAt;

  const validTo = parseTimestampField(frontmatterData.validTo);

  const recordedAt = parseTimestampField(frontmatterData.recordedAt) ?? createdAt;

  const rawTrustLevel =
    typeof frontmatterData.trustLevel === 'string'
      ? frontmatterData.trustLevel.trim()
      : '';
  const trustLevel: MemoryTrustLevel = TRUST_LEVEL_SET.has(rawTrustLevel)
    ? (rawTrustLevel as MemoryTrustLevel)
    : status === 'inbox'
      ? 'auto'
      : 'verified';

  const accessCount =
    typeof frontmatterData.accessCount === 'number' &&
    Number.isFinite(frontmatterData.accessCount) &&
    frontmatterData.accessCount >= 0
      ? Math.floor(frontmatterData.accessCount)
      : 0;

  const entry: MemoryEntry = {
    id,
    title,
    content: body.trimEnd(),
    type,
    scope,
    tags,
    status,
    confidence,
    createdAt,
    updatedAt,
    validFrom,
    recordedAt,
    trustLevel,
    accessCount,
    filePath: filePath.replace(/\\/g, '/'),
  };

  if (keywords.length > 0) {
    entry.keywords = keywords;
  }
  if (anchors.length > 0) {
    entry.anchors = anchors;
  }
  if (pinned) {
    entry.pinned = true;
  }
  if (verbatim) {
    entry.verbatim = true;
  }
  if (checksum) {
    entry.checksum = checksum;
  }
  if (env) {
    entry.env = env;
  }
  if (symptom) {
    entry.symptom = symptom;
  }
  if (verifiedProof) {
    entry.verifiedProof = verifiedProof;
  }
  if (sourceRelPath) {
    entry.sourceRelPath = sourceRelPath;
  }
  if (lintWarnings.length > 0) {
    entry.lintWarnings = lintWarnings;
  }
  if (expiresAt) {
    entry.expiresAt = expiresAt;
  }
  if (needsReview) {
    entry.needsReview = true;
  }
  if (reviewKind) {
    entry.reviewKind = reviewKind;
  }
  if (reviewReason) {
    entry.reviewReason = reviewReason;
  }
  if (resolvedConflictWith.length > 0) {
    entry.resolvedConflictWith = resolvedConflictWith;
  }

  if (validTo) {
    entry.validTo = validTo;
  }

  if (typeof frontmatterData.summary === 'string' && frontmatterData.summary.trim()) {
    entry.summary = frontmatterData.summary.trim();
  }
  if (
    typeof frontmatterData.supersedes === 'string' &&
    frontmatterData.supersedes.trim()
  ) {
    entry.supersedes = frontmatterData.supersedes.trim();
  }
  if (
    typeof frontmatterData.supersededBy === 'string' &&
    frontmatterData.supersededBy.trim()
  ) {
    entry.supersededBy = frontmatterData.supersededBy.trim();
  }
  const source = normalizeSource(frontmatterData.source);
  if (source) {
    entry.source = source;
  }
  if (
    typeof frontmatterData.lastAccessedAt === 'string' &&
    frontmatterData.lastAccessedAt.trim()
  ) {
    entry.lastAccessedAt = frontmatterData.lastAccessedAt.trim();
  }

  return entry;
}
