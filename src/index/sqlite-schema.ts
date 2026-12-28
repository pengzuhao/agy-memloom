import type {
  MemoryEntry,
  MemoryReviewKind,
  MemorySource,
  MemoryStatus,
  MemoryTrustLevel,
  MemoryType,
} from '../types.js';
import type { SqliteDatabaseAdapter, SqliteRow } from './sqlite-driver.js';
import { tokenizeForFts } from './tokenizer.js';

export const SCHEMA_VERSION = '5';

/** FTS5 unicode61 tokenizer preserving technical syntax prefixes (`_`, `-`, `.`, `/`, `:`, `\`). */
export const FTS5_TOKENIZER_CLAUSE =
  `tokenize="unicode61 tokenchars '_-./:\\' remove_diacritics 2"`;

/** Read optional `env` / `symptom` metadata from a MemoryEntry. */
export function readContextualFields(
  entry: MemoryEntry
): { env?: string; symptom?: string } {
  const env =
    typeof entry.env === 'string' && entry.env.trim().length > 0
      ? entry.env.trim()
      : undefined;
  const symptom =
    typeof entry.symptom === 'string' && entry.symptom.trim().length > 0
      ? entry.symptom.trim()
      : undefined;
  return { env, symptom };
}

/**
 * Build deterministic Zero-LLM Contextual Indexing header prepended to FTS5 / embedding
 * input text (NEVER modifying Markdown files on disk).
 */
export function buildContextualHeader(entry: MemoryEntry): string {
  const { env, symptom } = readContextualFields(entry);
  const metaParts: string[] = [
    `type:${entry.type}`,
    `scope:${entry.scope}`,
  ];
  if (env) {
    metaParts.push(`env:${env}`);
  }
  if (entry.tags && entry.tags.length > 0) {
    metaParts.push(`tags:${entry.tags.join(', ')}`);
  }
  if (entry.anchors && entry.anchors.length > 0) {
    metaParts.push(`anchors:${entry.anchors.join(', ')}`);
  }
  const segments: string[] = [
    `[${metaParts.join(' | ')}]`,
    `Title: ${entry.title}`,
  ];
  const effectiveSymptom = symptom ?? entry.summary?.trim();
  if (effectiveSymptom) {
    segments.push(`Symptom: ${effectiveSymptom}`);
  }
  return segments.join(' ');
}

/**
 * Build contextualized body text for FTS5 / embedding indexing without mutating
 * the persisted Markdown body.
 */
export function buildContextualIndexText(entry: MemoryEntry): string {
  const header = buildContextualHeader(entry);
  const body = entry.content ?? '';
  const anchorsTail =
    entry.anchors && entry.anchors.length > 0
      ? `\n${entry.anchors.join('\n')}`
      : '';
  return body ? `${header}\n${body}${anchorsTail}` : `${header}${anchorsTail}`;
}

export type EntityKind =
  | 'error_code'
  | 'file_path'
  | 'domain'
  | 'symbol'
  | 'anchor'
  | 'tag'
  | 'wikilink';

export type MemoryEdgeRelation =
  | 'supersedes'
  | 'superseded_by'
  | 'wikilink'
  | 'has_anchor'
  | 'tagged'
  | 'mentions'
  | 'shared_anchor';

export interface EntityRecord {
  id: string;
  name: string;
  kind: EntityKind;
  scope: string;
  createdAt: string;
  updatedAt: string;
}

export interface MemoryEdgeRecord {
  sourceId: string;
  targetId: string;
  relation: MemoryEdgeRelation | string;
  weight: number;
  createdAt: string;
}

/**
 * Lightweight metadata row returned by `listMemoryMeta(...)` WITHOUT the
 * potentially large Markdown `content` body.
 */
export interface MemoryMetaRow {
  id: string;
  title: string;
  summary?: string;
  type: MemoryType;
  scope: string;
  tags: string[];
  keywords?: string[];
  anchors?: string[];
  env?: string;
  symptom?: string;
  pinned?: boolean;
  expiresAt?: string;
  needsReview?: boolean;
  reviewKind?: MemoryReviewKind;
  reviewReason?: string;
  status: MemoryStatus;
  confidence: number;
  supersedes?: string;
  supersededBy?: string;
  source?: MemorySource;
  createdAt: string;
  updatedAt: string;
  validFrom: string;
  validTo?: string;
  recordedAt: string;
  trustLevel: MemoryTrustLevel;
  lastAccessedAt?: string;
  accessCount: number;
  filePath: string;
}

/** Query options for chronological adjacent memory lookup (`getTimeline`). */
export interface TimelineQueryOptions {
  /** Number of chronologically earlier memories to return (default 5). */
  before?: number;
  /** Number of chronologically later memories to return (default 5). */
  after?: number;
  /** Restrict results to the target memory's scope (default true). */
  sameScope?: boolean;
  /** Optional explicit scope override (takes precedence over target's scope). */
  scope?: string;
  /** Allowed statuses (default `['active', 'superseded']`). */
  statuses?: MemoryStatus[];
  /** Include target memory inside `timeline` array (default true). */
  includeTarget?: boolean;
}

export interface TimelineResult {
  target: MemoryMetaRow | null;
  scope?: string;
  anchorTimestamp?: string;
  before: MemoryMetaRow[];
  after: MemoryMetaRow[];
  /** Chronologically ordered (oldest -> newest) timeline entries. */
  timeline: MemoryMetaRow[];
}

export interface SchemaInitResult {
  ftsAvailable: boolean;
  anchorsFtsAvailable: boolean;
  trigramAvailable: boolean;
  migratedFromVersion?: string;
}

interface ExtractedEntity {
  id: string;
  name: string;
  kind: EntityKind;
  relation: 'has_anchor' | 'tagged' | 'mentions';
  weight: number;
  shareable: boolean;
}

interface ExtractedDirectEdge {
  targetId: string;
  relation: 'supersedes' | 'superseded_by' | 'wikilink';
  weight: number;
}

const FENCED_CODE_BLOCK_RE = /```[\s\S]*?```/g;
const WIKILINK_RE = /\[\[([^\]|#\n]+)(?:#[^\]|\n]*)?(?:\|[^\]\n]*)?\]\]/g;
const MD_MEMORY_LINK_RE =
  /\[[^\]]*\]\((?:\.\.?\/)?(?:memories|inbox|sources)\/([a-zA-Z0-9._-]+)\.md(?:#[^)\s]*)?\)/g;
const BARE_MEMORY_URI_RE = /(?<![a-zA-Z0-9_/:])memory:([a-zA-Z0-9._-]+)/g;

const ERROR_CODE_RE =
  /\b(?:E[A-Z]{3,16}|ERR_[A-Z0-9_]{3,}|SQLITE_[A-Z_]{3,}|OOMKilled|CrashLoopBackOff|ImagePullBackOff|SIGKILL|SIGTERM|SIGSEGV|TypeError|ReferenceError|RangeError|SyntaxError|HTTP\s+[45]\d{2}|exit\s+code\s+\d+)\b/g;
const FILE_PATH_RE =
  /(?:^|[\s(`'"])((?:\/(?:etc|var|usr|opt|tmp|home|Users|Library)|(?:src|tests|plugins|scripts|docs|config|packages|apps|cmd|internal|pkg|\.github)\/)[a-zA-Z0-9._/-]+\.[a-zA-Z0-9]{1,10})(?=$|[\s)`'",:;])/gm;
const DOMAIN_RE =
  /(?:https?:\/\/)?\b([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+\.(?:com|org|net|io|dev|ai|app|cloud|cn|co|edu|gov|local|internal)(?::\d{2,5})?)\b/gi;
const BACKTICK_SYMBOL_RE = /`([a-zA-Z_][a-zA-Z0-9_.:-]{2,64})`/g;

const GENERIC_TAG_SKIP = new Set([
  'global',
  'note',
  'fact',
  'decision',
  'lesson',
  'preference',
  'source',
  'rule',
  'postmortem',
  'working',
  'active',
  'inbox',
  'auto',
  'verified',
  'untrusted',
  'general',
  'misc',
]);

const GENERIC_SYMBOL_SKIP = new Set([
  'true',
  'false',
  'null',
  'undefined',
  'none',
  'auto',
  'global',
  'active',
  'inbox',
  'note',
  'fact',
  'rule',
  'json',
  'yaml',
  'utf8',
  'utf-8',
]);

const MAX_ENTITIES_PER_MEMORY = 32;
const MAX_SHARED_ANCHOR_PEERS_PER_ENTITY = 15;

/** Normalize a raw string into a deterministic entity ID slug. */
export function buildEntityId(kind: EntityKind, name: string): string {
  const normalized = name.trim().toLowerCase().replace(/\s+/g, ' ');
  return `${kind}:${normalized}`;
}

function classifyAnchorKind(raw: string): EntityKind {
  const trimmed = raw.trim();
  if (
    /^(?:E[A-Z]{3,16}|ERR_[A-Z0-9_]{3,}|SQLITE_[A-Z_]{3,}|OOMKilled|CrashLoopBackOff|ImagePullBackOff|SIGKILL|SIGTERM|SIGSEGV|HTTP\s+[45]\d{2}|exit\s+code\s+\d+)$/i.test(
      trimmed
    )
  ) {
    return 'error_code';
  }
  if (
    !trimmed.includes(' ') &&
    !trimmed.startsWith('http://') &&
    !trimmed.startsWith('https://') &&
    trimmed.includes('/') &&
    /\.[a-zA-Z0-9]{1,10}$/.test(trimmed)
  ) {
    return 'file_path';
  }
  if (
    !trimmed.includes(' ') &&
    /^(?:[a-z0-9-]+\.)+(?:com|org|net|io|dev|ai|app|cloud|cn|co|edu|gov|local|internal)(?::\d{2,5})?$/i.test(
      trimmed
    )
  ) {
    return 'domain';
  }
  if (/^[a-zA-Z_][a-zA-Z0-9_.:-]{2,64}$/.test(trimmed)) {
    return 'symbol';
  }
  return 'anchor';
}

function normalizeWikilinkKey(raw: string): string {
  return raw
    .trim()
    .replace(/\.md$/i, '')
    .replace(/\s+/g, '-')
    .toLowerCase();
}

/**
 * Deterministically (zero-LLM) extract entities (`error_code`, `file_path`, `domain`,
 * `symbol`, `anchor`, `tag`, `wikilink`) and direct memory links (`supersedes`,
 * `superseded_by`, `wikilink`) from a memory entry.
 */
export function extractDeterministicEntitiesAndLinks(entry: MemoryEntry): {
  entities: ExtractedEntity[];
  directEdges: ExtractedDirectEdge[];
} {
  const entities: ExtractedEntity[] = [];
  const seenEntityIds = new Set<string>();
  const directEdges: ExtractedDirectEdge[] = [];
  const seenDirectEdgeKeys = new Set<string>();

  const pushEntity = (
    kind: EntityKind,
    rawName: string,
    relation: 'has_anchor' | 'tagged' | 'mentions',
    weight: number,
    shareable: boolean
  ): void => {
    if (entities.length >= MAX_ENTITIES_PER_MEMORY) return;
    const name = rawName.trim();
    if (!name || name.length < 2 || name.length > 120) return;
    if (/\[REDACTED/i.test(name)) return;
    const id = buildEntityId(kind, name);
    if (seenEntityIds.has(id)) return;
    seenEntityIds.add(id);
    entities.push({ id, name, kind, relation, weight, shareable });
  };

  const pushDirectEdge = (
    targetId: string,
    relation: 'supersedes' | 'superseded_by' | 'wikilink',
    weight: number
  ): void => {
    const cleanTarget = targetId.trim();
    if (!cleanTarget || cleanTarget === entry.id) return;
    const key = `${relation}:${cleanTarget}`;
    if (seenDirectEdgeKeys.has(key)) return;
    seenDirectEdgeKeys.add(key);
    directEdges.push({ targetId: cleanTarget, relation, weight });
  };

  // 1. Explicit lineage edges
  if (entry.supersedes?.trim()) {
    pushDirectEdge(entry.supersedes.trim(), 'supersedes', 1.0);
  }
  if (entry.supersededBy?.trim()) {
    pushDirectEdge(entry.supersededBy.trim(), 'superseded_by', 1.0);
  }

  // 2. Wikilinks and internal memory links (outside fenced code blocks)
  const contentWithoutFences = (entry.content || '').replace(
    FENCED_CODE_BLOCK_RE,
    ' '
  );
  for (const m of contentWithoutFences.matchAll(WIKILINK_RE)) {
    const target = m[1]?.trim();
    if (!target) continue;
    const normalizedTarget = normalizeWikilinkKey(target);
    if (normalizedTarget) {
      pushDirectEdge(normalizedTarget, 'wikilink', 0.9);
      pushEntity('wikilink', target, 'mentions', 0.8, true);
    }
  }
  for (const m of contentWithoutFences.matchAll(MD_MEMORY_LINK_RE)) {
    const target = m[1]?.trim();
    if (target) {
      pushDirectEdge(target, 'wikilink', 0.95);
    }
  }
  for (const m of contentWithoutFences.matchAll(BARE_MEMORY_URI_RE)) {
    const target = m[1]?.trim();
    if (target) {
      pushDirectEdge(target, 'wikilink', 0.95);
    }
  }

  // 3. Explicit verbatim anchors (highest precision)
  for (const anchor of entry.anchors ?? []) {
    const kind = classifyAnchorKind(anchor);
    const weight = kind === 'error_code' || kind === 'file_path' ? 0.92 : 0.85;
    pushEntity(kind, anchor, 'has_anchor', weight, true);
  }

  // 4. Deterministic extraction from title + content (error codes, file paths, domains, symbols)
  const fullText = `${entry.title || ''}\n${entry.content || ''}`;
  for (const m of fullText.matchAll(ERROR_CODE_RE)) {
    if (m[0]) {
      pushEntity('error_code', m[0], 'has_anchor', 0.9, true);
    }
  }
  for (const m of contentWithoutFences.matchAll(FILE_PATH_RE)) {
    if (m[1]) {
      pushEntity('file_path', m[1], 'has_anchor', 0.88, true);
    }
  }
  for (const m of contentWithoutFences.matchAll(DOMAIN_RE)) {
    if (m[1]) {
      pushEntity('domain', m[1].toLowerCase(), 'has_anchor', 0.82, true);
    }
  }
  for (const m of `${entry.title || ''}\n${contentWithoutFences}`.matchAll(
    BACKTICK_SYMBOL_RE
  )) {
    const sym = m[1]?.trim() ?? '';
    if (!sym || GENERIC_SYMBOL_SKIP.has(sym.toLowerCase())) continue;
    // Skip plain file paths already captured above
    if (sym.includes('/')) {
      if (/\.[a-zA-Z0-9]{1,10}$/.test(sym)) {
        pushEntity('file_path', sym, 'has_anchor', 0.88, true);
      }
      continue;
    }
    // Prefer code-like identifiers (camelCase, PascalCase, snake_case, kebab-case, dotted)
    if (/[A-Z_.-]/.test(sym) || sym.length >= 5) {
      pushEntity('symbol', sym, 'has_anchor', 0.78, true);
    }
  }

  // 5. Explicit non-generic tags
  for (const tag of entry.tags ?? []) {
    const norm = tag.trim().toLowerCase();
    if (!norm || GENERIC_TAG_SKIP.has(norm)) continue;
    pushEntity('tag', norm, 'tagged', 0.6, false);
  }

  return { entities, directEdges };
}

/**
 * Synchronize `entities` and `memory_edges` for a single memory entry inside
 * an active transaction (deterministic, zero LLM).
 */
export function syncMemoryGraphRows(
  db: SqliteDatabaseAdapter,
  entry: MemoryEntry
): void {
  const nowIso = entry.updatedAt || entry.createdAt || new Date().toISOString();

  // Remove old outgoing edges owned by this memory and stale shared_anchor reverse edges
  db.run('DELETE FROM memory_edges WHERE source_id = ?', [entry.id]);
  db.run(
    "DELETE FROM memory_edges WHERE target_id = ? AND relation = 'shared_anchor'",
    [entry.id]
  );

  const { entities, directEdges } = extractDeterministicEntitiesAndLinks(entry);

  for (const edge of directEdges) {
    db.run(
      `INSERT OR REPLACE INTO memory_edges (source_id, target_id, relation, weight, created_at)
       VALUES (?, ?, ?, ?, ?)`,
      [entry.id, edge.targetId, edge.relation, edge.weight, nowIso]
    );
  }

  const shareableEntityIds: string[] = [];
  for (const ent of entities) {
    db.run(
      `INSERT INTO entities (id, name, kind, scope, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         updated_at = CASE
           WHEN excluded.updated_at >= entities.updated_at THEN excluded.updated_at
           ELSE entities.updated_at
         END,
         scope = CASE
           WHEN entities.scope = excluded.scope THEN entities.scope
           ELSE 'global'
         END`,
      [ent.id, ent.name, ent.kind, entry.scope, nowIso, nowIso]
    );

    db.run(
      `INSERT OR REPLACE INTO memory_edges (source_id, target_id, relation, weight, created_at)
       VALUES (?, ?, ?, ?, ?)`,
      [entry.id, ent.id, ent.relation, ent.weight, nowIso]
    );

    if (ent.shareable && ent.relation === 'has_anchor') {
      shareableEntityIds.push(ent.id);
    }
  }

  // Link memories sharing exact verbatim anchors/error codes/file paths/domains/symbols
  if (shareableEntityIds.length > 0) {
    const peerScores = new Map<string, number>();
    for (const entityId of shareableEntityIds) {
      const peers = db.all(
        `SELECT DISTINCT source_id
         FROM memory_edges
         WHERE target_id = ? AND relation = 'has_anchor' AND source_id != ?
         LIMIT ?`,
        [entityId, entry.id, MAX_SHARED_ANCHOR_PEERS_PER_ENTITY]
      );
      for (const peer of peers) {
        const peerId = String(peer.source_id);
        peerScores.set(peerId, (peerScores.get(peerId) ?? 0) + 1);
      }
    }

    for (const [peerId, sharedCount] of peerScores.entries()) {
      const weight = Math.min(0.95, 0.65 + 0.1 * Math.min(3, sharedCount));
      db.run(
        `INSERT OR REPLACE INTO memory_edges (source_id, target_id, relation, weight, created_at)
         VALUES (?, ?, 'shared_anchor', ?, ?)`,
        [entry.id, peerId, weight, nowIso]
      );
      db.run(
        `INSERT OR REPLACE INTO memory_edges (source_id, target_id, relation, weight, created_at)
         VALUES (?, ?, 'shared_anchor', ?, ?)`,
        [peerId, entry.id, weight, nowIso]
      );
    }
  }
}

/** Remove all graph edges referencing a deleted memory ID. */
export function deleteMemoryGraphRows(
  db: SqliteDatabaseAdapter,
  memoryId: string
): void {
  db.run('DELETE FROM memory_edges WHERE source_id = ? OR target_id = ?', [
    memoryId,
    memoryId,
  ]);
}

function tableExists(db: SqliteDatabaseAdapter, tableName: string): boolean {
  const row = db.get(
    "SELECT name FROM sqlite_master WHERE type IN ('table', 'view') AND name = ?",
    [tableName]
  );
  return row !== null;
}

function hasColumn(
  db: SqliteDatabaseAdapter,
  tableName: string,
  columnName: string
): boolean {
  const cols = db.all(`PRAGMA table_info(${tableName})`);
  return cols.some((c) => String(c.name) === columnName);
}

function parseStringArrayJson(raw: unknown): string[] {
  if (typeof raw !== 'string') return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    return [];
  }
}

function buildFtsContentText(
  entry: Pick<MemoryEntry, 'content' | 'anchors'>
): string {
  if (!entry.anchors || entry.anchors.length === 0) {
    return entry.content;
  }
  return `${entry.content}\n${entry.anchors.join('\n')}`;
}

function rowToBasicEntry(row: SqliteRow): MemoryEntry {
  const tags = parseStringArrayJson(row.tags_json);
  const keywords = parseStringArrayJson(row.keywords_json);
  const anchors = parseStringArrayJson(row.anchors_json);

  let source: MemorySource | undefined;
  if (typeof row.source_json === 'string') {
    try {
      source = JSON.parse(row.source_json) as MemorySource;
    } catch {
      source = undefined;
    }
  }

  const status = String(row.status) as MemoryStatus;
  const createdAt = String(row.created_at);
  const trustRaw =
    typeof row.trust_level === 'string' ? row.trust_level : undefined;
  const trustLevel: MemoryTrustLevel =
    trustRaw === 'verified' || trustRaw === 'auto' || trustRaw === 'untrusted'
      ? trustRaw
      : status === 'inbox'
        ? 'auto'
        : 'verified';

  const entry: MemoryEntry = {
    id: String(row.id),
    title: String(row.title),
    content: String(row.content ?? ''),
    type: String(row.type) as MemoryType,
    scope: String(row.scope),
    tags,
    status,
    confidence: Number(row.confidence ?? 1),
    createdAt,
    updatedAt: String(row.updated_at),
    validFrom: typeof row.valid_from === 'string' ? row.valid_from : createdAt,
    recordedAt:
      typeof row.recorded_at === 'string' ? row.recorded_at : createdAt,
    trustLevel,
    accessCount: Number(row.access_count ?? 0),
    filePath: String(row.file_path),
  };

  if (keywords.length > 0) entry.keywords = keywords;
  if (anchors.length > 0) entry.anchors = anchors;
  if (Number(row.pinned ?? 0) === 1) entry.pinned = true;
  if (typeof row.expires_at === 'string') entry.expiresAt = row.expires_at;
  if (Number(row.needs_review ?? 0) === 1) entry.needsReview = true;
  if (typeof row.review_reason === 'string')
    entry.reviewReason = row.review_reason;
  if (typeof row.summary === 'string') entry.summary = row.summary;
  if (typeof row.supersedes === 'string') entry.supersedes = row.supersedes;
  if (typeof row.superseded_by === 'string')
    entry.supersededBy = row.superseded_by;
  if (typeof row.valid_to === 'string') entry.validTo = row.valid_to;
  if (source) entry.source = source;
  if (typeof row.last_accessed_at === 'string') {
    entry.lastAccessedAt = row.last_accessed_at;
  }
  if (typeof row.env === 'string' && row.env.trim().length > 0) {
    entry.env = row.env;
  }
  if (typeof row.symptom === 'string' && row.symptom.trim().length > 0) {
    entry.symptom = row.symptom;
  }

  return entry;
}

/**
 * Initialize or migrate SQLite schema idempotently to Schema v5.
 *
 * Pure read-only fast path: when `meta.schema_version === '5'` AND the v5 tables
 * already exist, performs ZERO DDL or write transactions on open!
 */
export function initializeAndMigrateSchema(
  db: SqliteDatabaseAdapter
): SchemaInitResult {
  // Fast read-only path for already-migrated v5 databases (avoids write txn on open!)
  try {
    if (tableExists(db, 'meta')) {
      const versionRow = db.get(
        "SELECT value FROM meta WHERE key = 'schema_version'"
      );
      if (
        versionRow &&
        String(versionRow.value) === SCHEMA_VERSION &&
        tableExists(db, 'memories') &&
        tableExists(db, 'entities') &&
        tableExists(db, 'memory_edges') &&
        tableExists(db, 'prefetch_sessions') &&
        tableExists(db, 'prefetch_events') &&
        hasColumn(db, 'memory_metrics', 'adopted_count') &&
        hasColumn(db, 'memory_metrics', 'corrected_count') &&
        hasColumn(db, 'prefetch_sessions', 'expanded_at') &&
        hasColumn(db, 'memories', 'review_kind') &&
        (!db.supportsFts5 || tableExists(db, 'memories_fts_anchors'))
      ) {
        const ftsAvailable =
          db.supportsFts5 && tableExists(db, 'memories_fts');
        const anchorsFtsAvailable =
          db.supportsFts5 && tableExists(db, 'memories_fts_anchors');
        const trigramAvailable =
          db.supportsFts5 && tableExists(db, 'memories_fts_trigram');
        return { ftsAvailable, anchorsFtsAvailable, trigramAvailable };
      }
    }
  } catch {
    // Fall through to full initialization/migration
  }

  let previousVersion: string | undefined;
  try {
    if (tableExists(db, 'meta')) {
      const row = db.get("SELECT value FROM meta WHERE key = 'schema_version'");
      if (row && typeof row.value === 'string') {
        previousVersion = row.value;
      }
    }
  } catch {
    previousVersion = undefined;
  }

  db.exec(`
    CREATE TABLE IF NOT EXISTS meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS memories (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      content TEXT NOT NULL,
      summary TEXT,
      type TEXT NOT NULL,
      scope TEXT NOT NULL,
      tags_json TEXT NOT NULL,
      keywords_json TEXT,
      anchors_json TEXT,
      env TEXT,
      symptom TEXT,
      pinned INTEGER NOT NULL DEFAULT 0,
      expires_at TEXT,
      needs_review INTEGER NOT NULL DEFAULT 0,
      review_kind TEXT,
      review_reason TEXT,
      status TEXT NOT NULL,
      confidence REAL NOT NULL,
      supersedes TEXT,
      superseded_by TEXT,
      source_json TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      valid_from TEXT,
      valid_to TEXT,
      recorded_at TEXT,
      trust_level TEXT,
      last_accessed_at TEXT,
      access_count INTEGER NOT NULL DEFAULT 0,
      file_path TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_memories_status ON memories(status);
    CREATE INDEX IF NOT EXISTS idx_memories_scope ON memories(scope);
    CREATE INDEX IF NOT EXISTS idx_memories_type ON memories(type);
    CREATE INDEX IF NOT EXISTS idx_memories_updated_at ON memories(updated_at);

    CREATE TABLE IF NOT EXISTS memories_vec (
      id TEXT PRIMARY KEY,
      dimensions INTEGER NOT NULL,
      provider TEXT NOT NULL,
      vector BLOB NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS file_sync_state (
      file_path TEXT PRIMARY KEY,
      memory_id TEXT NOT NULL,
      mtime_ms REAL NOT NULL,
      size INTEGER NOT NULL,
      sha256 TEXT NOT NULL,
      synced_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS memory_metrics (
      memory_id TEXT PRIMARY KEY,
      hit_count INTEGER NOT NULL DEFAULT 0,
      last_hit_at TEXT,
      prefetch_count INTEGER NOT NULL DEFAULT 0,
      read_count INTEGER NOT NULL DEFAULT 0,
      adopted_count INTEGER NOT NULL DEFAULT 0,
      corrected_count INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS prefetch_sessions (
      session_id TEXT NOT NULL,
      memory_id TEXT NOT NULL,
      injected_at TEXT NOT NULL,
      expanded_at TEXT,
      PRIMARY KEY (session_id, memory_id)
    );

    CREATE INDEX IF NOT EXISTS idx_prefetch_sessions_injected_at
      ON prefetch_sessions(injected_at);

    CREATE TABLE IF NOT EXISTS prefetch_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      created_at TEXT NOT NULL,
      session_id TEXT NOT NULL,
      zone TEXT NOT NULL,
      scope TEXT,
      injected_ids TEXT NOT NULL,
      injected_count INTEGER NOT NULL,
      injected_tokens INTEGER NOT NULL,
      latency_ms INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_prefetch_events_created_at
      ON prefetch_events(created_at);

    CREATE TABLE IF NOT EXISTS entities (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      kind TEXT NOT NULL,
      scope TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_entities_name_kind ON entities(name, kind);
    CREATE INDEX IF NOT EXISTS idx_entities_scope ON entities(scope);
    CREATE INDEX IF NOT EXISTS idx_entities_kind ON entities(kind);

    CREATE TABLE IF NOT EXISTS memory_edges (
      source_id TEXT NOT NULL,
      target_id TEXT NOT NULL,
      relation TEXT NOT NULL,
      weight REAL NOT NULL DEFAULT 1.0,
      created_at TEXT NOT NULL,
      PRIMARY KEY (source_id, target_id, relation)
    );

    CREATE INDEX IF NOT EXISTS idx_memory_edges_source ON memory_edges(source_id);
    CREATE INDEX IF NOT EXISTS idx_memory_edges_target ON memory_edges(target_id);
    CREATE INDEX IF NOT EXISTS idx_memory_edges_relation ON memory_edges(relation);
  `);

  let ftsAvailable = false;
  let anchorsFtsAvailable = false;
  let trigramAvailable = false;

  if (db.supportsFts5) {
    try {
      db.exec(`
        CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(
          id UNINDEXED,
          title_text,
          keywords_text,
          summary_text,
          content_text,
          tags_text,
          ${FTS5_TOKENIZER_CLAUSE}
        );
      `);
      ftsAvailable = true;
    } catch {
      ftsAvailable = false;
    }

    if (ftsAvailable) {
      try {
        db.exec(`
          CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts_anchors USING fts5(
            id UNINDEXED,
            title,
            anchors,
            tags,
            env,
            scope,
            ${FTS5_TOKENIZER_CLAUSE}
          );
        `);
        anchorsFtsAvailable = true;
      } catch {
        anchorsFtsAvailable = false;
      }

      try {
        db.exec(`
          CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts_trigram USING fts5(
            id UNINDEXED,
            title_text,
            keywords_text,
            summary_text,
            content_text,
            tags_text,
            tokenize="trigram case_sensitive 0"
          );
        `);
        trigramAvailable = true;
      } catch {
        trigramAvailable = false;
      }
    }
  }

  migrateToV2(db);
  migrateToV3(db, ftsAvailable, trigramAvailable);
  migrateToV4(db, previousVersion);
  migrateToV5(db, previousVersion, ftsAvailable, anchorsFtsAvailable);
  migrateScoreboardTelemetry(db);

  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_memories_valid_from ON memories(valid_from);
    CREATE INDEX IF NOT EXISTS idx_memories_valid_to ON memories(valid_to);
    CREATE INDEX IF NOT EXISTS idx_memories_trust_level ON memories(trust_level);
    CREATE INDEX IF NOT EXISTS idx_memories_expires_at ON memories(expires_at);
    CREATE INDEX IF NOT EXISTS idx_memories_needs_review ON memories(needs_review);
    CREATE INDEX IF NOT EXISTS idx_memories_pinned ON memories(pinned);
    CREATE INDEX IF NOT EXISTS idx_memories_scope_valid_from ON memories(scope, valid_from);
  `);

  db.run('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)', [
    'schema_version',
    SCHEMA_VERSION,
  ]);

  return {
    ftsAvailable,
    anchorsFtsAvailable,
    trigramAvailable,
    ...(previousVersion && previousVersion !== SCHEMA_VERSION
      ? { migratedFromVersion: previousVersion }
      : {}),
  };
}

function migrateToV2(db: SqliteDatabaseAdapter): void {
  const cols = db.all('PRAGMA table_info(memories)');
  const existing = new Set<string>(cols.map((c) => String(c.name)));

  let migrated = false;
  for (const col of ['valid_from', 'valid_to', 'recorded_at', 'trust_level']) {
    if (!existing.has(col)) {
      db.exec(`ALTER TABLE memories ADD COLUMN ${col} TEXT`);
      migrated = true;
    }
  }

  if (migrated) {
    db.exec(`
      UPDATE memories SET valid_from = created_at WHERE valid_from IS NULL;
      UPDATE memories SET recorded_at = created_at WHERE recorded_at IS NULL;
      UPDATE memories
      SET trust_level = CASE WHEN status = 'inbox' THEN 'auto' ELSE 'verified' END
      WHERE trust_level IS NULL;
    `);
  }
}

function migrateToV3(
  db: SqliteDatabaseAdapter,
  ftsAvailable: boolean,
  trigramAvailable: boolean
): void {
  const cols = db.all('PRAGMA table_info(memories)');
  const existing = new Set<string>(cols.map((c) => String(c.name)));

  const v3ColumnDefs: Array<[string, string]> = [
    ['keywords_json', 'TEXT'],
    ['anchors_json', 'TEXT'],
    ['pinned', 'INTEGER NOT NULL DEFAULT 0'],
    ['expires_at', 'TEXT'],
    ['needs_review', 'INTEGER NOT NULL DEFAULT 0'],
    ['review_reason', 'TEXT'],
  ];
  for (const [col, def] of v3ColumnDefs) {
    if (!existing.has(col)) {
      db.exec(`ALTER TABLE memories ADD COLUMN ${col} ${def}`);
    }
  }

  if (!ftsAvailable) {
    return;
  }

  const ftsCols = db.all('PRAGMA table_info(memories_fts)');
  const ftsColNames = new Set<string>(ftsCols.map((c) => String(c.name)));
  let needFtsBackfill = false;
  if (!ftsColNames.has('keywords_text')) {
    db.exec(`
      DROP TABLE IF EXISTS memories_fts;
      CREATE VIRTUAL TABLE memories_fts USING fts5(
        id UNINDEXED,
        title_text,
        keywords_text,
        summary_text,
        content_text,
        tags_text,
        tokenize="unicode61 tokenchars '_' remove_diacritics 2"
      );
    `);
    needFtsBackfill = true;
  }

  let needTrigramBackfill = false;
  if (trigramAvailable) {
    const trigramCols = db.all('PRAGMA table_info(memories_fts_trigram)');
    const trigramColNames = new Set<string>(
      trigramCols.map((c) => String(c.name))
    );
    if (!trigramColNames.has('keywords_text')) {
      db.exec(`
        DROP TABLE IF EXISTS memories_fts_trigram;
        CREATE VIRTUAL TABLE memories_fts_trigram USING fts5(
          id UNINDEXED,
          title_text,
          keywords_text,
          summary_text,
          content_text,
          tags_text,
          tokenize="trigram case_sensitive 0"
        );
      `);
      needTrigramBackfill = true;
    } else {
      const memCnt = Number(
        db.get('SELECT COUNT(*) AS cnt FROM memories')?.cnt ?? 0
      );
      const triCnt = Number(
        db.get('SELECT COUNT(*) AS cnt FROM memories_fts_trigram')?.cnt ?? 0
      );
      if (memCnt > 0 && triCnt === 0) {
        needTrigramBackfill = true;
      }
    }
  }

  if (needFtsBackfill || needTrigramBackfill) {
    const rows = db.all('SELECT * FROM memories');
    for (const row of rows) {
      const entry = rowToBasicEntry(row);
      const keywordsJoined = (entry.keywords ?? []).join(' ');
      const tagsJoined = (entry.tags ?? []).join(' ');
      const contentWithAnchors = buildFtsContentText(entry);
      if (needFtsBackfill) {
        db.run(
          `INSERT INTO memories_fts (id, title_text, keywords_text, summary_text, content_text, tags_text)
           VALUES (?, ?, ?, ?, ?, ?)`,
          [
            entry.id,
            tokenizeForFts(entry.title),
            tokenizeForFts(keywordsJoined),
            tokenizeForFts(entry.summary ?? ''),
            tokenizeForFts(contentWithAnchors),
            tokenizeForFts(tagsJoined),
          ]
        );
      }
      if (needTrigramBackfill && trigramAvailable) {
        db.run(
          `INSERT INTO memories_fts_trigram (id, title_text, keywords_text, summary_text, content_text, tags_text)
           VALUES (?, ?, ?, ?, ?, ?)`,
          [
            entry.id,
            entry.title,
            keywordsJoined,
            entry.summary ?? '',
            contentWithAnchors,
            tagsJoined,
          ]
        );
      }
    }
  }
}

/**
 * Migrate cleanly from v1/v2/v3 -> v4:
 * Backfill `entities` and `memory_edges` deterministically for existing memories.
 */
function migrateToV4(
  db: SqliteDatabaseAdapter,
  previousVersion?: string
): void {
  const prevNum = previousVersion ? Number.parseInt(previousVersion, 10) : 0;
  const memCnt = Number(
    db.get('SELECT COUNT(*) AS cnt FROM memories')?.cnt ?? 0
  );
  if (memCnt === 0) {
    return;
  }
  const edgeCnt = Number(
    db.get('SELECT COUNT(*) AS cnt FROM memory_edges')?.cnt ?? 0
  );
  const entCnt = Number(
    db.get('SELECT COUNT(*) AS cnt FROM entities')?.cnt ?? 0
  );
  const shouldBackfill =
    (Number.isFinite(prevNum) && prevNum > 0 && prevNum < 4) ||
    (edgeCnt === 0 && entCnt === 0);

  if (!shouldBackfill) {
    return;
  }

  const rows = db.all('SELECT * FROM memories');
  for (const row of rows) {
    const entry = rowToBasicEntry(row);
    syncMemoryGraphRows(db, entry);
  }
}

/**
 * Migrate cleanly from v1/v2/v3/v4 -> v5:
 * - Add optional `env` and `symptom` columns to `memories`.
 * - Ensure `prefetch_sessions` table exists.
 * - Upgrade `memories_fts` tokenizer to `unicode61 tokenchars '_-./:\' remove_diacritics 2`
 *   with Zero-LLM Contextual Indexing + Intl.Segmenter word segmentation.
 * - Create and backfill dedicated `memories_fts_anchors` virtual table so 200-line bodies
 *   never dilute exact anchor BM25 `|D|`.
 */
function migrateToV5(
  db: SqliteDatabaseAdapter,
  previousVersion: string | undefined,
  ftsAvailable: boolean,
  anchorsFtsAvailable: boolean
): void {
  const cols = db.all('PRAGMA table_info(memories)');
  const existing = new Set<string>(cols.map((c) => String(c.name)));
  for (const col of ['env', 'symptom']) {
    if (!existing.has(col)) {
      db.exec(`ALTER TABLE memories ADD COLUMN ${col} TEXT`);
    }
  }

  if (!ftsAvailable) {
    return;
  }

  const prevNum = previousVersion ? Number.parseInt(previousVersion, 10) : 0;
  const ftsMasterRow = db.get(
    "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'memories_fts'"
  );
  const ftsSql = typeof ftsMasterRow?.sql === 'string' ? ftsMasterRow.sql : '';
  const hasNewTokenchars = ftsSql.includes("_-./:\\");

  const memCnt = Number(
    db.get('SELECT COUNT(*) AS cnt FROM memories')?.cnt ?? 0
  );

  const needRebuildMainFts =
    !hasNewTokenchars || (Number.isFinite(prevNum) && prevNum > 0 && prevNum < 5);

  if (needRebuildMainFts) {
    db.exec(`
      DROP TABLE IF EXISTS memories_fts;
      CREATE VIRTUAL TABLE memories_fts USING fts5(
        id UNINDEXED,
        title_text,
        keywords_text,
        summary_text,
        content_text,
        tags_text,
        ${FTS5_TOKENIZER_CLAUSE}
      );
    `);
  }

  let needRebuildAnchorsFts = false;
  if (anchorsFtsAvailable) {
    const anchorsMasterRow = db.get(
      "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'memories_fts_anchors'"
    );
    const anchorsSql =
      typeof anchorsMasterRow?.sql === 'string' ? anchorsMasterRow.sql : '';
    const anchorsHasNewTokenchars = anchorsSql.includes("_-./:\\");
    const anchorsCnt = Number(
      db.get('SELECT COUNT(*) AS cnt FROM memories_fts_anchors')?.cnt ?? 0
    );
    if (
      !anchorsHasNewTokenchars ||
      (Number.isFinite(prevNum) && prevNum > 0 && prevNum < 5) ||
      (memCnt > 0 && anchorsCnt === 0)
    ) {
      db.exec(`
        DROP TABLE IF EXISTS memories_fts_anchors;
        CREATE VIRTUAL TABLE memories_fts_anchors USING fts5(
          id UNINDEXED,
          title,
          anchors,
          tags,
          env,
          scope,
          ${FTS5_TOKENIZER_CLAUSE}
        );
      `);
      needRebuildAnchorsFts = true;
    }
  }

  if (memCnt === 0 || (!needRebuildMainFts && !needRebuildAnchorsFts)) {
    return;
  }

  const rows = db.all('SELECT * FROM memories');
  for (const row of rows) {
    const entry = rowToBasicEntry(row);
    const { env, symptom } = readContextualFields(entry);
    const keywordsJoined = (entry.keywords ?? []).join(' ');
    const tagsJoined = (entry.tags ?? []).join(' ');
    const anchorsJoined = (entry.anchors ?? []).join(' ');
    const contextualText = buildContextualIndexText(entry);

    if (needRebuildMainFts) {
      db.run(
        `INSERT INTO memories_fts (id, title_text, keywords_text, summary_text, content_text, tags_text)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [
          entry.id,
          tokenizeForFts(entry.title),
          tokenizeForFts(keywordsJoined),
          tokenizeForFts(entry.summary ?? symptom ?? ''),
          tokenizeForFts(contextualText),
          tokenizeForFts(tagsJoined),
        ]
      );
    }

    if (needRebuildAnchorsFts && anchorsFtsAvailable) {
      db.run(
        `INSERT INTO memories_fts_anchors (id, title, anchors, tags, env, scope)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [
          entry.id,
          tokenizeForFts(entry.title),
          tokenizeForFts(anchorsJoined),
          tokenizeForFts(tagsJoined),
          tokenizeForFts(env ?? ''),
          tokenizeForFts(entry.scope),
        ]
      );
    }
  }
}

/**
 * Purely additive scoreboard telemetry migration (keeps SCHEMA_VERSION = '5'):
 * - Adds `memories.review_kind` if missing
 * - Adds `memory_metrics.adopted_count` and `memory_metrics.corrected_count` if missing
 * - Adds `prefetch_sessions.expanded_at` if missing
 * - Ensures `prefetch_events` table and `idx_prefetch_events_created_at` index exist
 */
function migrateScoreboardTelemetry(db: SqliteDatabaseAdapter): void {
  if (!hasColumn(db, 'memories', 'review_kind')) {
    db.exec('ALTER TABLE memories ADD COLUMN review_kind TEXT');
  }
  if (!hasColumn(db, 'memory_metrics', 'adopted_count')) {
    db.exec('ALTER TABLE memory_metrics ADD COLUMN adopted_count INTEGER NOT NULL DEFAULT 0');
  }
  if (!hasColumn(db, 'memory_metrics', 'corrected_count')) {
    db.exec('ALTER TABLE memory_metrics ADD COLUMN corrected_count INTEGER NOT NULL DEFAULT 0');
  }
  if (!hasColumn(db, 'prefetch_sessions', 'expanded_at')) {
    db.exec('ALTER TABLE prefetch_sessions ADD COLUMN expanded_at TEXT');
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS prefetch_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      created_at TEXT NOT NULL,
      session_id TEXT NOT NULL,
      zone TEXT NOT NULL,
      scope TEXT,
      injected_ids TEXT NOT NULL,
      injected_count INTEGER NOT NULL,
      injected_tokens INTEGER NOT NULL,
      latency_ms INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_prefetch_events_created_at
      ON prefetch_events(created_at);
  `);
}
