import crypto from 'node:crypto';
import fs from 'node:fs';
import { promises as fsp } from 'node:fs';
import path from 'node:path';
import type {
  EmbeddingProvider,
  EmbeddingRuntimeStatus,
  IndexStats,
  IndexSyncResult,
  KnowledgeGraphOptions,
  KnowledgeGraphResult,
  MemoryCatalogItem,
  MemoryEntry,
  MemoryIndexQuery,
  MemoryMetricsRecord,
  PrefetchQuery,
  PrefetchResult,
  SearchQuery,
  SearchResult,
  SimilarMemoryMatch,
  SimilarityFinder,
  VaultConfig,
  VaultFileFingerprint,
  VaultHealthStats,
} from '../types.js';
import {
  DEFAULT_OLLAMA_ENDPOINT,
  createEmbeddingProviderFromConfig,
  inspectEmbeddingProvider,
  probeOllamaLocal,
  resolveEmbeddingPresetId,
} from './embedding-presets.js';
import { buildKnowledgeGraph } from './graph.js';
import {
  SessionPrefetchTracker,
  prefetchMemories as runPrefetchMemories,
} from './prefetch.js';
import { executeHybridSearch } from './search.js';
import {
  findSimilarMemories as runFindSimilarMemories,
  type FindSimilarInput,
} from './similarity.js';
import {
  SqliteIndexStore,
  type CompactVectorMatrix,
  type EntityKind,
  type EntityRecord,
  type IndexEmbeddingMeta,
  type MemoryEdgeRecord,
  type MemoryMetaRow,
  type SqliteDriverKind,
  type SqliteDriverPreference,
  type TimelineQueryOptions,
  type TimelineResult,
  type UpsertIndexRowInput,
} from './sqlite-index.js';

export interface SqliteHybridIndexOptions {
  /** Absolute path to `<vault>/.memloom/index.sqlite` (or `:memory:` for tests). */
  dbPath: string;
  /** Optional explicit path to `<vault>/.memloom/prefetch-sessions.json` (defaults alongside `dbPath`). */
  prefetchSessionsFile?: string;
  /** Optional explicit EmbeddingProvider instance; overrides `embeddingConfig`. */
  embeddingProvider?: EmbeddingProvider;
  /** Embedding config section from `VaultConfig.embedding`. */
  embeddingConfig?: VaultConfig['embedding'];
  /** Search ranking weights & decay config from `VaultConfig.search`. */
  searchConfig?: Partial<VaultConfig['search']> & {
    rrfK?: number;
    minVectorSimilarity?: number;
  };
  /** Optional anti-bloat governance defaults (prefetch cap & hard scope isolation). */
  governanceConfig?: Partial<VaultConfig['governance']>;
  /** Optional vault root directory (used for MEMORY.md watermark stats in `getHealthStats`). */
  vaultRoot?: string;
  /** Optional clock provider for deterministic tests. */
  now?: () => Date;
  /** Optional idle auto-close timeout in ms for file-backed SQLite stores (defaults to 350; 0 disables). */
  idleCloseMs?: number;
  /** Optional SQLite driver override (`auto`, `node`, or `wasm`). */
  driver?: SqliteDriverPreference;
}

export interface GetEmbeddingStatusOptions {
  /** Probe localhost Ollama daemon (`/api/tags`). Defaults to false unless requested. */
  probeOllama?: boolean;
  /** Override localhost Ollama endpoint to probe. */
  ollamaEndpoint?: string;
  /** Timeout in ms for localhost Ollama probe. Defaults to 1500. */
  timeoutMs?: number;
  /** Optional custom fetch implementation for unit tests. */
  fetchImpl?: typeof fetch;
}

/** Build the text representation used to generate a memory's embedding vector. */
export function buildEmbeddingText(
  entry: Pick<MemoryEntry, 'title' | 'summary' | 'content' | 'tags'> & {
    keywords?: string[];
    anchors?: string[];
  }
): string {
  const parts: string[] = [entry.title];
  if (entry.keywords && entry.keywords.length > 0) {
    parts.push(entry.keywords.join(' '));
  }
  if (entry.summary) {
    parts.push(entry.summary);
  }
  if (entry.tags && entry.tags.length > 0) {
    parts.push(entry.tags.join(' '));
  }
  if (entry.anchors && entry.anchors.length > 0) {
    parts.push(entry.anchors.join('\n'));
  }
  if (entry.content) {
    parts.push(entry.content);
  }
  return parts.join('\n').trim();
}

/**
 * High-level hybrid search & indexing engine for MemLoom.
 *
 * Combines SQLite FTS5 (CJK + English/code friendly BM25), dense vector cosine
 * similarity, Reciprocal Rank Fusion (RRF), bi-temporal `asOf` time-travel,
 * Progressive Disclosure L1 catalog, MINJA-safe async sidecar prefetch,
 * local semantic embedding presets with dimension safety, time decay,
 * scope boost, confidence weighting, and duplicate/conflict detection.
 */
export class SqliteHybridIndex {
  readonly dbPath: string;
  private readonly store: SqliteIndexStore;
  private embeddingProvider: EmbeddingProvider;
  private readonly searchConfig?: SqliteHybridIndexOptions['searchConfig'];
  private readonly governanceConfig?: Partial<VaultConfig['governance']>;
  private vaultRoot?: string;
  private readonly nowProvider?: () => Date;
  private readonly prefetchTracker: SessionPrefetchTracker;

  constructor(options: SqliteHybridIndexOptions) {
    this.dbPath = options.dbPath;
    this.store = new SqliteIndexStore(options.dbPath, {
      idleCloseMs: options.idleCloseMs,
      driver: options.driver,
    });
    this.embeddingProvider =
      options.embeddingProvider ??
      createEmbeddingProviderFromConfig(options.embeddingConfig);
    this.searchConfig = options.searchConfig;
    this.governanceConfig = options.governanceConfig;
    this.vaultRoot = options.vaultRoot ? path.resolve(options.vaultRoot) : undefined;
    this.nowProvider = options.now;

    const sessionsFile =
      options.prefetchSessionsFile ??
      (options.dbPath !== ':memory:'
        ? path.join(path.dirname(options.dbPath), 'prefetch-sessions.json')
        : undefined);
    this.prefetchTracker = new SessionPrefetchTracker({
      filePath: sessionsFile,
      now: options.now,
    });
  }

  get isOpen(): boolean {
    return this.store.isOpen;
  }

  /** Return the active SQLite driver (`node` or `wasm`). */
  get driver(): SqliteDriverKind {
    return this.store.driver;
  }

  /** Expose the underlying `SqliteIndexStore` for low-level graph/vector consumers. */
  getStore(): SqliteIndexStore {
    return this.store;
  }

  /** Run explicit SQLite integrity verification (`PRAGMA quick_check`), healing if corrupted. */
  verifyIntegrity(): boolean {
    return this.store.verifyOrHealIntegrity();
  }

  /** Open the SQLite index file and ensure schema exists. Safe to call repeatedly. */
  open(): void {
    this.store.open();
  }

  /** Close the SQLite database cleanly and release lock/file descriptor. */
  close(): void {
    this.store.close();
  }

  /** Return the active EmbeddingProvider instance. */
  getEmbeddingProvider(): EmbeddingProvider {
    return this.embeddingProvider;
  }

  /**
   * Swap the active EmbeddingProvider in-process (e.g., after switching embedding presets).
   * Existing stored vectors with mismatched dimensions are safely ignored by search/similarity
   * until `reindexAll()` rebuilds vectors under the new provider.
   */
  reconfigureEmbeddingProvider(provider: EmbeddingProvider): void {
    this.embeddingProvider = provider;
  }

  /**
   * Compare the active embedding provider/config against the persisted SQLite index
   * metadata & vector dimensions, optionally probing localhost Ollama.
   */
  async getEmbeddingStatus(
    vaultConfig?: VaultConfig['embedding'],
    options?: GetEmbeddingStatusOptions
  ): Promise<EmbeddingRuntimeStatus> {
    this.store.open();

    const inspected = inspectEmbeddingProvider(this.embeddingProvider);
    const preset =
      inspected.preset ?? resolveEmbeddingPresetId(vaultConfig);
    const provider = inspected.provider;
    const model = vaultConfig?.model?.trim() || inspected.model;
    const dimensions = inspected.dimensions;
    const endpoint = vaultConfig?.baseUrl?.trim() || inspected.endpoint;
    const apiKeyEnv = vaultConfig?.apiKeyEnv?.trim() || inspected.apiKeyEnv;

    const indexMeta = this.store.getIndexEmbeddingMeta();
    const stats = this.store.getStats();
    const distinctDims = this.store.getDistinctVectorDimensions();

    let reindexRequired = false;
    if (stats.totalIndexed > 0 && provider !== 'none' && dimensions > 0) {
      if (stats.vectorRows === 0) {
        reindexRequired = true;
      } else if (
        distinctDims.some((d) => d !== dimensions) ||
        (indexMeta.dimensions !== undefined &&
          indexMeta.dimensions !== dimensions) ||
        (indexMeta.provider !== undefined && indexMeta.provider !== provider) ||
        (indexMeta.model !== undefined &&
          model.length > 0 &&
          indexMeta.model !== model)
      ) {
        reindexRequired = true;
      }
    }

    const status: EmbeddingRuntimeStatus = {
      preset,
      provider,
      model,
      dimensions,
      reindexRequired,
      fallbackActive: inspected.fallbackActive,
    };

    if (endpoint) {
      status.endpoint = endpoint;
    }
    if (apiKeyEnv) {
      status.apiKeyEnv = apiKeyEnv;
    }
    if (indexMeta.provider !== undefined) {
      status.indexProvider = indexMeta.provider;
    }
    if (indexMeta.model !== undefined) {
      status.indexModel = indexMeta.model;
    }
    if (indexMeta.dimensions !== undefined) {
      status.indexDimensions = indexMeta.dimensions;
    }
    if (inspected.fallbackReason) {
      status.fallbackReason = inspected.fallbackReason;
    }

    if (options?.probeOllama) {
      const probeTarget =
        options.ollamaEndpoint ??
        (provider === 'ollama' && endpoint ? endpoint : DEFAULT_OLLAMA_ENDPOINT);
      status.ollama = await probeOllamaLocal(
        probeTarget,
        options.timeoutMs,
        options.fetchImpl
      );
    }

    return status;
  }

  /** Return the underlying SessionPrefetchTracker instance. */
  getPrefetchTracker(): SessionPrefetchTracker {
    return this.prefetchTracker;
  }

  /** Incrementally index or update a single memory entry (keeping `file_sync_state` consistent). */
  async upsertMemory(entry: MemoryEntry): Promise<void> {
    const [vector, fingerprint] = await Promise.all([
      this.embedSingle(entry),
      this.computeFileFingerprintSafe(entry.filePath),
    ]);
    const meta = this.resolveWrittenEmbeddingMeta(vector.length);
    const syncedAt = (this.nowProvider ? this.nowProvider() : new Date()).toISOString();
    this.store.upsertRow(
      {
        entry,
        vector,
        provider: meta.provider ?? this.embeddingProvider.name,
        ...(fingerprint ? { fingerprint, syncedAt } : {}),
      },
      meta
    );
  }

  /** Incrementally index or update multiple memory entries in one transaction (keeping `file_sync_state` consistent). */
  async upsertMemories(entries: MemoryEntry[]): Promise<void> {
    if (entries.length === 0) return;
    const [rows, fingerprints] = await Promise.all([
      this.buildRows(entries),
      Promise.all(entries.map((e) => this.computeFileFingerprintSafe(e.filePath))),
    ]);
    const syncedAt = (this.nowProvider ? this.nowProvider() : new Date()).toISOString();
    const enrichedRows: UpsertIndexRowInput[] = rows.map((row, idx) => {
      const fp = fingerprints[idx];
      return fp ? { ...row, fingerprint: fp, syncedAt } : row;
    });
    const actualDims = enrichedRows.find((r) => r.vector.length > 0)?.vector.length ?? 0;
    const meta = this.resolveWrittenEmbeddingMeta(actualDims);
    this.store.upsertRows(enrichedRows, meta);
  }

  /** Remove a memory by ID from metadata, FTS5, and vector tables. */
  removeMemory(id: string): boolean {
    return this.store.deleteRow(id);
  }

  /**
   * Atomically rebuild the entire index from a full list of vault Markdown entries.
   * Safe to run after deleting `.memloom/index.sqlite` or switching embedding presets.
   */
  async reindexAll(entries: MemoryEntry[]): Promise<IndexStats> {
    const rows = await this.buildRows(entries);
    const actualDims =
      rows.find((r) => r.vector.length > 0)?.vector.length ??
      this.embeddingProvider.dimensions;
    const meta = this.resolveWrittenEmbeddingMeta(actualDims);
    this.store.replaceAllRows(rows, meta);
    return this.store.getStats();
  }

  /**
   * Incremental `mtime + sha256` sync from Markdown vault (`memories/`, `inbox/`, & `sources/`) into SQLite.
   *
   * Markdown is the single source of truth; SQLite is a disposable derived cache:
   * - Unchanged `mtimeMs + size` files are skipped without reading file bytes.
   * - Files whose `mtimeMs` or `size` changed are verified by `sha256` (content-identical touches skip re-indexing).
   * - Deleted Markdown files are pruned cleanly from SQLite.
   * - Deleted or corrupted `index.sqlite` files auto-heal and trigger a full rebuild cleanly (`rebuilt: true`).
   */
  async syncIncremental(
    vaultRoot: string,
    parseMarkdown: (raw: string, relFilePath: string) => MemoryEntry,
    options?: { forceFull?: boolean; verifyIntegrity?: boolean }
  ): Promise<IndexSyncResult> {
    const startMs = performance.now();
    const resolvedRoot = path.resolve(vaultRoot);
    this.vaultRoot = resolvedRoot;

    const dbMissingBeforeOpen =
      this.dbPath !== ':memory:' && !fs.existsSync(this.dbPath);

    // Move PRAGMA quick_check OUT of the sync hot path: only run on explicit verifyIntegrity
    // or corruption recovery; open() itself catches corrupt headers via CORRUPT_DB_ERROR_RE.
    let integrityOk = true;
    if (options?.verifyIntegrity) {
      integrityOk = this.store.verifyOrHealIntegrity();
    } else {
      this.store.open();
      integrityOk = !this.store.consumeRecoveredFlag();
    }

    const rebuilt = Boolean(
      options?.forceFull || dbMissingBeforeOpen || !integrityOk
    );

    const diskFiles = await collectVaultMarkdownFiles(resolvedRoot);
    const prevStates = rebuilt
      ? new Map<
          string,
          { memoryId: string; mtimeMs: number; size: number; sha256: string; syncedAt: string }
        >()
      : this.store.getFileSyncStates();

    const errors: Array<{ filePath: string; message: string }> = [];
    const toUpsert: Array<{ entry: MemoryEntry; fingerprint: VaultFileFingerprint }> = [];
    const touchedFingerprints: Array<{ memoryId: string; fingerprint: VaultFileFingerprint }> = [];
    const seenFilePaths = new Set<string>();
    const candidateDeleteIds = new Set<string>();
    const deleteFilePaths: string[] = [];

    // Racy-mtime window (ms): if a file's mtime is within 2s of wall-clock or last sync,
    // verify sha256 even when mtimeMs & size match so rapid same-ms same-size edits never drift.
    const wallNowMs = Date.now();
    const RACY_MTIME_WINDOW_MS = 2_000;

    let added = 0;
    let updated = 0;
    let unchanged = 0;

    for (const file of diskFiles) {
      seenFilePaths.add(file.relFilePath);
      const prev = prevStates.get(file.relFilePath);

      const prevSyncedMs = prev ? Date.parse(prev.syncedAt) : Number.NaN;
      const inRacyWindow =
        Math.abs(wallNowMs - file.mtimeMs) <= RACY_MTIME_WINDOW_MS ||
        (Number.isFinite(prevSyncedMs) &&
          Math.abs(prevSyncedMs - file.mtimeMs) <= RACY_MTIME_WINDOW_MS);

      // Fast path: mtimeMs and size match recorded fingerprint outside racy window -> skip reading bytes
      if (
        !rebuilt &&
        prev &&
        !inRacyWindow &&
        prev.mtimeMs === file.mtimeMs &&
        prev.size === file.size
      ) {
        unchanged += 1;
        continue;
      }

      let raw: string;
      try {
        raw = await fsp.readFile(file.absPath, 'utf8');
      } catch (err) {
        errors.push({
          filePath: file.relFilePath,
          message: err instanceof Error ? err.message : String(err),
        });
        continue;
      }

      const sha256 = crypto.createHash('sha256').update(raw, 'utf8').digest('hex');
      const fingerprint: VaultFileFingerprint = {
        filePath: file.relFilePath,
        mtimeMs: file.mtimeMs,
        size: file.size,
        sha256,
      };

      // Content-identical fast path (e.g. file touched or git checkout with same content)
      if (!rebuilt && prev && prev.sha256 === sha256) {
        touchedFingerprints.push({ memoryId: prev.memoryId, fingerprint });
        unchanged += 1;
        continue;
      }

      let entry: MemoryEntry;
      try {
        entry = parseMarkdown(raw, file.relFilePath);
      } catch (err) {
        errors.push({
          filePath: file.relFilePath,
          message: err instanceof Error ? err.message : String(err),
        });
        continue;
      }

      if (prev) {
        updated += 1;
        if (prev.memoryId !== entry.id) {
          candidateDeleteIds.add(prev.memoryId);
        }
      } else {
        added += 1;
      }

      toUpsert.push({ entry, fingerprint });
    }

    // Detect removed Markdown files
    let removed = 0;
    if (!rebuilt) {
      for (const [relPath, prev] of prevStates.entries()) {
        if (!seenFilePaths.has(relPath)) {
          deleteFilePaths.push(relPath);
          candidateDeleteIds.add(prev.memoryId);
          removed += 1;
        }
      }
      // If migrating from an index that had rows prior to file_sync_state tracking, prune missing disk paths too
      if (prevStates.size === 0) {
        const existingRows = this.store.listEntries();
        for (const existing of existingRows) {
          if (!seenFilePaths.has(existing.filePath)) {
            candidateDeleteIds.add(existing.id);
            removed += 1;
          }
        }
      }
    }

    // Never delete a memory ID that is being upserted (e.g. moved from inbox/ -> memories/)
    const upsertedIds = new Set(toUpsert.map((item) => item.entry.id));
    const deleteMemoryIds = Array.from(candidateDeleteIds).filter(
      (id) => !upsertedIds.has(id)
    );

    const rows =
      toUpsert.length > 0
        ? await this.buildRows(toUpsert.map((item) => item.entry))
        : [];
    const upserts = toUpsert.map((item, idx) => ({
      row: rows[idx]!,
      fingerprint: item.fingerprint,
    }));

    const actualDims =
      rows.find((r) => r.vector.length > 0)?.vector.length ??
      this.embeddingProvider.dimensions;
    const embeddingMeta =
      rebuilt || upserts.length > 0
        ? this.resolveWrittenEmbeddingMeta(actualDims)
        : undefined;

    const syncedAt = (this.nowProvider ? this.nowProvider() : new Date()).toISOString();

    const hasMutations =
      rebuilt ||
      upserts.length > 0 ||
      touchedFingerprints.length > 0 ||
      deleteMemoryIds.length > 0 ||
      deleteFilePaths.length > 0;

    if (hasMutations) {
      this.store.applySyncTransaction({
        upserts,
        touchedFingerprints,
        deleteMemoryIds,
        deleteFilePaths,
        embeddingMeta,
        syncMode: rebuilt ? 'full' : 'incremental',
        syncedAt,
        fullReplace: rebuilt,
      });
    } else {
      // Zero-change fast path: NEVER open or commit a SQLite write transaction!
      this.store.recordNoopSync('incremental', syncedAt);
    }

    return {
      scanned: diskFiles.length,
      added,
      updated,
      removed,
      unchanged,
      rebuilt,
      errors,
      durationMs: Math.round((performance.now() - startMs) * 100) / 100,
    };
  }

  /** Execute a hybrid BM25 + Vector RRF search query (with optional bi-temporal `asOf`). */
  async search(query: SearchQuery): Promise<SearchResult[]> {
    this.store.open();
    return executeHybridSearch(this.store, this.embeddingProvider, query, {
      config: this.searchConfig,
      now: this.nowProvider ? this.nowProvider() : undefined,
    });
  }

  /**
   * Fast Progressive Disclosure L1 catalog query returning compact metadata items
   * without loading full Markdown bodies.
   */
  getCatalog(query?: MemoryIndexQuery): MemoryCatalogItem[] {
    this.store.open();
    return this.store.queryCatalog(
      query,
      this.nowProvider ? this.nowProvider() : undefined
    );
  }

  /**
   * Session-aware async sidecar prefetch with hard scope isolation, per-session deduplication,
   * strict token budget cap (<= 1500 tokens), 3-tier graceful degradation, bi-temporal `asOf`,
   * and strict MINJA trust gating.
   */
  async prefetch(query: PrefetchQuery): Promise<PrefetchResult> {
    this.store.open();
    return runPrefetchMemories(this.store, this.embeddingProvider, query, {
      config: this.searchConfig,
      now: this.nowProvider ? this.nowProvider() : undefined,
      tracker: this.prefetchTracker,
      maxTokensCap: this.governanceConfig?.prefetchMaxTokensCap,
      defaultMaxTokens: this.governanceConfig?.prefetchDefaultMaxTokens,
      hardScopeIsolation: this.governanceConfig?.prefetchHardScopeIsolation,
    });
  }

  /** Pure CQRS atomic read+hit access metrics update in SQLite (never rewrites `.md`). */
  recordAccessMetrics(memoryId: string, at?: string): MemoryMetricsRecord | null {
    this.store.open();
    return this.store.recordAccess(
      memoryId,
      at ?? (this.nowProvider ? this.nowProvider() : new Date()).toISOString()
    );
  }

  /** Record a recall/search hit for a memory in SQLite `memory_metrics`. */
  recordHit(memoryId: string, at?: string): void {
    this.store.open();
    this.store.recordHit(
      memoryId,
      at ?? (this.nowProvider ? this.nowProvider() : new Date()).toISOString()
    );
  }

  /** Record online prefetch injection counts for one or more memory IDs in SQLite `memory_metrics`. */
  recordPrefetch(memoryIds: string[], at?: string): void {
    this.store.open();
    this.store.recordPrefetch(
      memoryIds,
      at ?? (this.nowProvider ? this.nowProvider() : new Date()).toISOString()
    );
  }

  /** Record a full-content read/expansion for a memory in SQLite `memory_metrics`. */
  recordRead(memoryId: string, at?: string): void {
    this.store.open();
    this.store.recordRead(
      memoryId,
      at ?? (this.nowProvider ? this.nowProvider() : new Date()).toISOString()
    );
  }

  /** Read lightweight observability metrics for a single memory ID. */
  getMemoryMetrics(memoryId: string): MemoryMetricsRecord | null {
    this.store.open();
    return this.store.getMemoryMetrics(memoryId);
  }

  /** Compute aggregate cold/hot watermark and observability health stats. */
  getHealthStats(now?: Date): VaultHealthStats {
    this.store.open();
    const effectiveNow = now ?? (this.nowProvider ? this.nowProvider() : new Date());
    const memoryMdStats = this.readMemoryMdWatermark();
    return this.store.getHealthStats(effectiveNow, memoryMdStats);
  }

  private readMemoryMdWatermark(): {
    memoryMdLines?: number;
    memoryMdBytes?: number;
  } {
    const inferredRoot =
      this.vaultRoot ??
      (this.dbPath !== ':memory:' &&
      path.basename(path.dirname(this.dbPath)) === '.memloom'
        ? path.dirname(path.dirname(this.dbPath))
        : undefined);
    if (!inferredRoot) {
      return {};
    }
    const memoryMdPath = path.join(inferredRoot, 'MEMORY.md');
    try {
      const content = fs.readFileSync(memoryMdPath, 'utf8');
      const stripped = content.replace(/\r?\n$/, '');
      const lines = stripped.length === 0 ? 0 : stripped.split(/\r?\n/).length;
      const bytes = Buffer.byteLength(content, 'utf8');
      return { memoryMdLines: lines, memoryMdBytes: bytes };
    } catch {
      return {};
    }
  }

  /** Build an anti-hairball Knowledge Graph snapshot from indexed memories & embeddings. */
  getKnowledgeGraph(options?: KnowledgeGraphOptions): KnowledgeGraphResult {
    this.store.open();
    return buildKnowledgeGraph(
      this.store,
      options,
      this.nowProvider ? this.nowProvider() : undefined
    );
  }

  /** Detect potential duplicate or conflicting memories before creating new entries. */
  async findSimilarMemories(
    input: FindSimilarInput,
    limit = 5
  ): Promise<SimilarMemoryMatch[]> {
    this.store.open();
    return runFindSimilarMemories(
      this.store,
      this.embeddingProvider,
      input,
      limit
    );
  }

  /** Return a bound `SimilarityFinder` callback suitable for `IngestPipeline`. */
  asSimilarityFinder(): SimilarityFinder {
    return (input, limit) => this.findSimilarMemories(input, limit);
  }

  /** Lightweight metadata listing WITHOUT full Markdown `content` body. */
  listMemoryMeta(filter?: {
    statuses?: MemoryEntry['status'][];
    types?: MemoryEntry['type'][];
    scope?: string;
    allowedScopes?: string[];
    limit?: number;
  }): MemoryMetaRow[] {
    this.store.open();
    return this.store.listMemoryMeta(filter);
  }

  /** Return compact contiguous Float32Array vector matrix for fast in-memory cosine search. */
  getCompactVectorMatrix(
    ids?: string[],
    expectedDimensions?: number
  ): CompactVectorMatrix {
    this.store.open();
    return this.store.getCompactVectorMatrix(ids, expectedDimensions);
  }

  /** Return chronologically adjacent memories around `memoryId` in the same scope/project. */
  getTimeline(
    memoryId: string,
    options?: TimelineQueryOptions
  ): TimelineResult {
    this.store.open();
    return this.store.getTimeline(memoryId, options);
  }

  /** Return deterministic entities extracted for a memory. */
  getEntitiesForMemory(memoryId: string): EntityRecord[] {
    this.store.open();
    return this.store.getEntitiesForMemory(memoryId);
  }

  /** List persisted entities with optional kind/scope filter. */
  listEntities(filter?: {
    kind?: EntityKind;
    scope?: string;
    limit?: number;
  }): EntityRecord[] {
    this.store.open();
    return this.store.listEntities(filter);
  }

  /** Return persisted edges for a memory. */
  getEdgesForMemory(
    memoryId: string,
    options?: {
      relations?: string[];
      direction?: 'out' | 'in' | 'both';
      limit?: number;
    }
  ): MemoryEdgeRecord[] {
    this.store.open();
    return this.store.getEdgesForMemory(memoryId, options);
  }

  /** Return 1-hop related memory IDs via persisted `memory_edges`. */
  getRelatedMemoryIds(
    memoryId: string,
    options?: { relations?: string[]; limit?: number }
  ): Array<{ memoryId: string; relation: string; weight: number }> {
    this.store.open();
    return this.store.getRelatedMemoryIds(memoryId, options);
  }

  /** Look up a cached indexed entry by ID. */
  getEntry(id: string): MemoryEntry | null {
    this.store.open();
    return this.store.getEntry(id);
  }

  /** Return current index row counts, DB file size, and last indexed timestamp. */
  getStats(): IndexStats {
    this.store.open();
    return this.store.getStats();
  }

  private resolveVaultRootSafe(): string | undefined {
    if (this.vaultRoot) {
      return this.vaultRoot;
    }
    if (
      this.dbPath !== ':memory:' &&
      path.basename(path.dirname(this.dbPath)) === '.memloom'
    ) {
      return path.dirname(path.dirname(this.dbPath));
    }
    return undefined;
  }

  private async computeFileFingerprintSafe(
    relFilePath?: string
  ): Promise<VaultFileFingerprint | undefined> {
    if (!relFilePath) return undefined;
    const root = this.resolveVaultRootSafe();
    if (!root) return undefined;
    const absPath = path.resolve(root, relFilePath);
    try {
      const [st, raw] = await Promise.all([
        fsp.stat(absPath),
        fsp.readFile(absPath, 'utf8'),
      ]);
      if (!st.isFile()) return undefined;
      const sha256 = crypto.createHash('sha256').update(raw, 'utf8').digest('hex');
      return {
        filePath: relFilePath.split(path.sep).join('/'),
        mtimeMs: st.mtimeMs,
        size: st.size,
        sha256,
      };
    } catch {
      return undefined;
    }
  }

  private resolveWrittenEmbeddingMeta(actualVectorLength: number): IndexEmbeddingMeta {
    const inspected = inspectEmbeddingProvider(this.embeddingProvider);
    if (inspected.fallbackActive) {
      return {
        provider: 'local',
        model: 'hash-local-v1',
        dimensions: actualVectorLength > 0 ? actualVectorLength : 256,
      };
    }
    return {
      provider: inspected.provider,
      model: inspected.model,
      dimensions:
        actualVectorLength > 0 ? actualVectorLength : inspected.dimensions,
    };
  }

  private async embedSingle(entry: MemoryEntry): Promise<number[]> {
    if (this.embeddingProvider.dimensions <= 0) {
      return [];
    }
    const text = buildEmbeddingText(entry);
    const [vec] = await this.embeddingProvider.embed([text]);
    return vec ?? [];
  }

  private async buildRows(entries: MemoryEntry[]): Promise<UpsertIndexRowInput[]> {
    if (entries.length === 0) return [];
    let vectors: number[][] = [];
    if (this.embeddingProvider.dimensions > 0) {
      const texts = entries.map((e) => buildEmbeddingText(e));
      vectors = await this.embeddingProvider.embed(texts);
    }

    const inspected = inspectEmbeddingProvider(this.embeddingProvider);
    const providerLabel = inspected.fallbackActive
      ? 'local'
      : inspected.provider;

    return entries.map((entry, idx) => ({
      entry,
      vector: vectors[idx] ?? [],
      provider: providerLabel,
    }));
  }
}

/** Alias for callers preferring the `MemoryIndexer` name. */
export { SqliteHybridIndex as MemoryIndexer };

/** Functional convenience wrapper for `index.upsertMemory(entry)`. */
export async function upsertMemory(
  index: SqliteHybridIndex,
  entry: MemoryEntry
): Promise<void> {
  return index.upsertMemory(entry);
}

/** Functional convenience wrapper for `index.removeMemory(id)`. */
export function removeMemory(index: SqliteHybridIndex, id: string): boolean {
  return index.removeMemory(id);
}

/** Functional convenience wrapper for `index.reindexAll(entries)`. */
export async function reindexAll(
  index: SqliteHybridIndex,
  entries: MemoryEntry[]
): Promise<IndexStats> {
  return index.reindexAll(entries);
}

/** Functional convenience wrapper for `index.getCatalog(query)`. */
export function getCatalog(
  index: SqliteHybridIndex,
  query?: MemoryIndexQuery
): MemoryCatalogItem[] {
  return index.getCatalog(query);
}

/** Functional convenience wrapper for `index.prefetch(query)`. */
export async function prefetchMemoriesForIndex(
  index: SqliteHybridIndex,
  query: PrefetchQuery
): Promise<PrefetchResult> {
  return index.prefetch(query);
}

/** Functional convenience wrapper for `index.getStats()`. */
export function getStats(index: SqliteHybridIndex): IndexStats {
  return index.getStats();
}

interface DiscoveredVaultFile {
  absPath: string;
  relFilePath: string;
  mtimeMs: number;
  size: number;
}

async function collectVaultMarkdownFiles(
  vaultRoot: string
): Promise<DiscoveredVaultFile[]> {
  const results: DiscoveredVaultFile[] = [];
  const subdirs = ['memories', 'inbox', 'sources'];

  async function walk(currentDir: string): Promise<void> {
    let dirents: fs.Dirent[];
    try {
      dirents = await fsp.readdir(currentDir, { withFileTypes: true });
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        return;
      }
      throw err;
    }

    for (const dirent of dirents) {
      if (dirent.name.startsWith('.')) {
        continue;
      }
      const absPath = path.join(currentDir, dirent.name);
      if (dirent.isDirectory()) {
        await walk(absPath);
      } else if (dirent.isFile() && dirent.name.endsWith('.md')) {
        try {
          const st = await fsp.stat(absPath);
          const relFilePath = path
            .relative(vaultRoot, absPath)
            .split(path.sep)
            .join('/');
          results.push({
            absPath,
            relFilePath,
            mtimeMs: st.mtimeMs,
            size: st.size,
          });
        } catch {
          // File disappeared concurrently; skip
        }
      }
    }
  }

  for (const sub of subdirs) {
    await walk(path.join(vaultRoot, sub));
  }

  results.sort((a, b) => a.relFilePath.localeCompare(b.relFilePath));
  return results;
}
