import { isZeroTokenModeEnabled } from '../config.js';
import {
  FAST_PATH_MEMORY_TYPES,
  type Connector,
  type ConnectorSyncOptions,
  type CreateMemoryInput,
  type DistillCandidate,
  type DistillContext,
  type Distiller,
  type IngestResult,
  type MemoryEntry,
  type MemoryStatus,
  type MemoryTrustLevel,
  type MemoryType,
  type RawDocument,
  type SimilarityFinder,
  type SimilarMemoryMatch,
  type SyncCursor,
  type UpdateMemoryInput,
} from '../types.js';
import {
  extractBilingualKeywords,
  extractHardAnchors,
} from '../vault/extract.js';
import { isValidIsoTimestamp } from '../vault/markdown.js';
import { Vault } from '../vault/vault.js';
import { CursorStore } from '../connectors/cursor-store.js';
import { sha256 } from '../connectors/fs-utils.js';
import { computeNormalizedBodyHash } from '../connectors/markdown-dir.js';
import { redactSecrets } from '../connectors/redact.js';
import {
  ConnectorRegistry,
  createDefaultConnectorRegistry,
} from '../connectors/registry.js';
import { HeuristicDistiller, detectChatter } from './heuristic.js';
import { LLMDistiller } from './llm.js';

export type IngestMode = 'auto' | 'distill' | 'source';

// @contract: src/types.ts
interface DualSurfaceMemoryFields {
  verbatim?: boolean;
  checksum?: string;
  env?: string;
  symptom?: string;
  sourceRelPath?: string;
}

// @contract: src/types.ts
type ExtendedCreateMemoryInput = CreateMemoryInput & DualSurfaceMemoryFields;

// @contract: src/types.ts
type ExtendedUpdateMemoryInput = UpdateMemoryInput & DualSurfaceMemoryFields;

// @contract: src/types.ts
type ExtendedMemoryEntry = MemoryEntry & DualSurfaceMemoryFields;

// @contract: src/types.ts
type ExtendedDistillContext = DistillContext & {
  customNoisePatterns?: readonly string[];
};

// @contract: src/types.ts
interface ExtendedConnectorFetchResult {
  documents: RawDocument[];
  nextCursor?: SyncCursor;
  deletedExternalIds?: string[];
  deletedPaths?: string[];
}

export interface IngestPipelineOptions {
  /** Vault instance or root vault directory path. */
  vault: Vault | string;
  registry?: ConnectorRegistry;
  cursorStore?: CursorStore;
  distiller?: Distiller;
  /** Optional similarity callback (e.g. from SQLite hybrid index) for dedup/conflict hints. */
  similarityFinder?: SimilarityFinder;
  /** Optional hook invoked after a memory is created/updated so external indexes stay in sync. */
  onMemoryUpserted?: (entry: MemoryEntry) => Promise<void> | void;
  /** Similarity score at or above which a candidate is treated as a duplicate and skipped (default 0.88). */
  duplicateThreshold?: number;
  /** Similarity score at or above which a conflict/overlap hint is appended (default 0.65). */
  conflictThreshold?: number;
}

export interface IngestRunOptions extends ConnectorSyncOptions {
  /**
   * - `auto` (default): distills conversation documents into `inbox`, and imports
   *   Markdown/bookmark documents directly as `source` memories.
   * - `distill`: always runs the distiller on fetched documents.
   * - `source`: always imports fetched documents directly without distillation.
   */
  mode?: IngestMode;
  /** Save distilled memories directly as `active` instead of `inbox` (gated by `autoApproveConfidence`). */
  autoApprove?: boolean;
  /** Minimum confidence required when `autoApprove` is true (defaults to `config.distiller.autoApproveConfidence ?? 0.9`). */
  autoApproveConfidence?: number;
  /**
   * Enable fast-path intake for explicit `FAST_PATH_MEMORY_TYPES` (`rule`, `preference`, `postmortem`)
   * with high confidence (`>= 0.75`) directly to `active` (still blocked by conflict or injection signals).
   * Note: candidates with `verified: true` always use fast-path unless injection/conflict is detected.
   */
  fastPath?: boolean;
  /** Explicit status override for created memories (`inbox` | `active`). */
  targetStatus?: Extract<MemoryStatus, 'inbox' | 'active'>;
  /** Explicit trust-level override for ingested memories (for MINJA anti-poisoning boundary). */
  trustLevel?: MemoryTrustLevel;
  /** Memory type used for direct source imports (defaults to `'source'`). */
  sourceType?: MemoryType;
  /** Pin direct-imported memories for decay/TTL immunity. */
  pinned?: boolean;
  /** Mark direct-imported memories as verbatim immutable body (protected from Dream rewrites). */
  verbatim?: boolean;
  /** Enforce read-only external source sync (never mutate external Markdown files). */
  readOnly?: boolean;
  /** Glob patterns to exclude during directory sync (e.g. `INDEX.md`, `archive/**`). */
  exclude?: string[];
  /** Archive orphaned derived memories whose source files were deleted or excluded. */
  pruneMissing?: boolean;
  /** Skip 6000-char chunk splitting in `local-files` connector. */
  noChunk?: boolean;
  /** Ignore stored sync cursor and fetch everything again. */
  fullSync?: boolean;
  /** Override distiller for this run. */
  distiller?: Distiller;
  /** Override similarity finder for this run. */
  similarityFinder?: SimilarityFinder;
  /** Maximum candidates distilled per document. */
  maxCandidatesPerDoc?: number;
  /** Minimum heuristic/LLM confidence threshold. */
  minConfidence?: number;
}

const CONVERSATION_CONNECTORS = new Set(['antigravity', 'agent-jsonl']);
const FAST_PATH_TYPE_SET = new Set<string>(FAST_PATH_MEMORY_TYPES);
const REVIEW_HINT_LINE_RE = /^>\s*\*\*Review Hint\*\*.*$/gim;

/**
 * Compute a deterministic normalized body-only SHA-256 digest (ignoring titles
 * and appended Review Hints) so Dream title rewrites NEVER cause verbatim re-ingestion.
 */
export function computeNormalizedDistillBodyHash(content: string): string {
  const normalized = (content ?? '')
    .replace(/^\uFEFF/, '')
    .replace(/\r\n/g, '\n')
    .replace(REVIEW_HINT_LINE_RE, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
  return sha256(normalized);
}

/**
 * Orchestrates `connector.fetch()` -> `distiller.distill()` (or direct source import)
 * -> optional duplicate/conflict check -> Vault write -> cursor persistence.
 *
 * Intentionally decoupled from `src/index/`: callers can inject any `SimilarityFinder`
 * and `onMemoryUpserted` hook.
 */
export class IngestPipeline {
  readonly vault: Vault;
  readonly registry: ConnectorRegistry;
  readonly cursorStore: CursorStore;
  readonly distiller: Distiller;
  private readonly similarityFinder?: SimilarityFinder;
  private readonly onMemoryUpserted?: (entry: MemoryEntry) => Promise<void> | void;
  private readonly duplicateThreshold: number;
  private readonly conflictThreshold: number;

  constructor(options: IngestPipelineOptions) {
    this.vault =
      typeof options.vault === 'string'
        ? new Vault(options.vault)
        : options.vault;
    this.registry = options.registry ?? createDefaultConnectorRegistry();
    this.cursorStore = options.cursorStore ?? new CursorStore(this.vault.root);
    this.distiller = options.distiller ?? new HeuristicDistiller();
    this.similarityFinder = options.similarityFinder;
    this.onMemoryUpserted = options.onMemoryUpserted;
    this.duplicateThreshold = options.duplicateThreshold ?? 0.88;
    this.conflictThreshold = options.conflictThreshold ?? 0.65;
  }

  async ingest(
    connectorOrName: string | Connector,
    options: IngestRunOptions = {}
  ): Promise<IngestResult> {
    const connector =
      typeof connectorOrName === 'string'
        ? this.registry.require(connectorOrName)
        : connectorOrName;

    const config = await this.vault.loadConfig();
    const defaultScope = options.scope?.trim() || config.defaultScope || 'global';
    // @contract: src/types.ts
    const customNoisePatterns = (
      config.distiller as { customNoisePatterns?: string[] } | undefined
    )?.customNoisePatterns;
    const autoApproveThreshold =
      typeof options.autoApproveConfidence === 'number' &&
      Number.isFinite(options.autoApproveConfidence)
        ? options.autoApproveConfidence
        : (config.distiller?.autoApproveConfidence ?? 0.9);
    const previousCursor = options.fullSync
      ? undefined
      : (options.cursor ?? (await this.cursorStore.get(connector.name)));

    const connectorExtraOptions: Record<string, unknown> = {
      ...(options.options ?? {}),
      ...(options.exclude ? { exclude: options.exclude } : {}),
      ...(options.sourceType ? { sourceType: options.sourceType } : {}),
      ...(options.pinned !== undefined ? { pinned: options.pinned } : {}),
      ...(options.verbatim !== undefined ? { verbatim: options.verbatim } : {}),
      ...(options.readOnly !== undefined ? { readOnly: options.readOnly } : {}),
      ...(options.pruneMissing !== undefined
        ? { pruneMissing: options.pruneMissing }
        : {}),
      ...(options.noChunk !== undefined ? { noChunk: options.noChunk } : {}),
    };

    const fetchResult = (await connector.fetch({
      ...options,
      scope: options.scope,
      cursor: previousCursor,
      ...(Object.keys(connectorExtraOptions).length > 0
        ? { options: connectorExtraOptions }
        : {}),
    })) as ExtendedConnectorFetchResult;

    const result: IngestResult = {
      connector: connector.name,
      fetched: fetchResult.documents.length,
      created: 0,
      updated: 0,
      skipped: 0,
      inboxCreated: 0,
      errors: [],
      cursor: fetchResult.nextCursor,
      memoryIds: [],
    };

    const deletedExternalIds = collectDeletedIds(
      fetchResult.deletedExternalIds,
      fetchResult.nextCursor?.metadata?.deletedExternalIds
    );
    const deletedPaths = collectDeletedIds(
      fetchResult.deletedPaths,
      fetchResult.nextCursor?.metadata?.deletedPaths
    );
    const hasDeletionsToPrune =
      options.pruneMissing === true &&
      (deletedExternalIds.length > 0 || deletedPaths.length > 0);

    if (fetchResult.documents.length === 0 && !hasDeletionsToPrune) {
      if (!options.dryRun && fetchResult.nextCursor) {
        await this.cursorStore.set(fetchResult.nextCursor);
      }
      return result;
    }

    const existingEntries = await this.vault.list();
    const existingBySourceKey = new Map<string, MemoryEntry>();
    // Body-only normalized SHA-256 index across ALL active, inbox, and archived memories
    const existingBodyHashes = new Set<string>();

    for (const entry of existingEntries) {
      if (
        entry.status === 'active' ||
        entry.status === 'inbox' ||
        entry.status === 'archived'
      ) {
        const bodyHash = computeNormalizedDistillBodyHash(entry.content);
        if (bodyHash) {
          existingBodyHashes.add(bodyHash);
        }
      }

      if (entry.source && entry.status !== 'archived') {
        existingBySourceKey.set(
          `${entry.source.connector}::${entry.source.ref}`,
          entry
        );
        // Also index by stored sourceRelPath (when present) as a migration fallback
        const extEntry = entry as ExtendedMemoryEntry;
        if (extEntry.sourceRelPath) {
          const relKey = `${entry.source.connector}::markdown:${extEntry.sourceRelPath}`;
          if (!existingBySourceKey.has(relKey)) {
            existingBySourceKey.set(relKey, entry);
          }
        }
      }
    }

    const seenFingerprints = new Set<string>();
    const rawDistiller = options.distiller ?? this.distiller;
    // Hard zero-token kill switch: force 0-Token heuristic distiller whenever enabled.
    const activeDistiller =
      isZeroTokenModeEnabled() &&
      (rawDistiller instanceof LLMDistiller || rawDistiller.name === 'llm')
        ? new HeuristicDistiller(
            customNoisePatterns?.length ? { customNoisePatterns } : undefined
          )
        : rawDistiller;
    const activeSimilarityFinder =
      options.similarityFinder ?? this.similarityFinder;

    for (const doc of fetchResult.documents) {
      const docRef = doc.externalId || doc.url || doc.path || 'unknown';
      try {
        const shouldDistill = resolveShouldDistill(
          doc,
          connector.name,
          options.mode ?? 'auto'
        );

        if (shouldDistill) {
          const distillContext: ExtendedDistillContext = {
            defaultScope,
            existingMemories: existingEntries,
            maxCandidates: options.maxCandidatesPerDoc ?? 10,
            minConfidence: options.minConfidence ?? 0.55,
            autoApproveThreshold,
            ...(customNoisePatterns?.length ? { customNoisePatterns } : {}),
          };
          const candidates = await activeDistiller.distill(doc, distillContext);

          if (candidates.length === 0) {
            result.skipped += 1;
            continue;
          }

          for (const candidate of candidates) {
            await this.persistDistilledCandidate(
              candidate,
              options,
              autoApproveThreshold,
              customNoisePatterns,
              activeSimilarityFinder,
              seenFingerprints,
              existingBodyHashes,
              result
            );
          }
        } else {
          await this.persistDirectSourceDocument(
            doc,
            defaultScope,
            options,
            existingBySourceKey,
            activeSimilarityFinder,
            seenFingerprints,
            result
          );
        }
      } catch (err: unknown) {
        result.errors.push({
          ref: docRef,
          message: err instanceof Error ? err.message : String(err),
        });
      }
    }

    // Archive orphaned derived memories when `pruneMissing: true` and deletedExternalIds were reported
    if (hasDeletionsToPrune) {
      const archivedIds = new Set<string>();
      const candidateKeys = Array.from(
        new Set([...deletedExternalIds, ...deletedPaths])
      );
      for (const delId of candidateKeys) {
        const key = `${connector.name}::${delId}`;
        const orphan = existingBySourceKey.get(key);
        if (!orphan || orphan.status === 'archived' || archivedIds.has(orphan.id)) {
          continue;
        }
        archivedIds.add(orphan.id);
        try {
          if (!options.dryRun) {
            const archived = await this.vault.update(orphan.id, {
              status: 'archived',
            });
            await this.onMemoryUpserted?.(archived);
            existingBySourceKey.delete(key);
          }
          result.updated += 1;
          result.memoryIds.push(orphan.id);
        } catch (err: unknown) {
          result.errors.push({
            ref: delId,
            message: err instanceof Error ? err.message : String(err),
          });
        }
      }
    }

    if (!options.dryRun && fetchResult.nextCursor) {
      await this.cursorStore.set(fetchResult.nextCursor);
    }

    return result;
  }

  private async persistDistilledCandidate(
    candidate: DistillCandidate,
    options: IngestRunOptions,
    autoApproveThreshold: number,
    customNoisePatterns: readonly string[] | undefined,
    similarityFinder: SimilarityFinder | undefined,
    seenFingerprints: Set<string>,
    existingBodyHashes: Set<string>,
    result: IngestResult
  ): Promise<void> {
    const safeTitle = redactSecrets(candidate.title);
    const safeContent = redactSecrets(candidate.content);
    const safeSummary = candidate.summary
      ? redactSecrets(candidate.summary)
      : undefined;

    // Defense-in-depth: apply vault config customNoisePatterns even for custom distillers
    if (
      customNoisePatterns &&
      customNoisePatterns.length > 0 &&
      detectChatter(safeTitle, safeContent, safeSummary, {
        customNoisePatterns,
      }).isChatter
    ) {
      result.skipped += 1;
      return;
    }

    // Body-only normalized SHA-256 dedup against ALL active/inbox/archived vault memories
    // so Dream title rewrites NEVER cause verbatim re-ingestion.
    const bodyHash = computeNormalizedDistillBodyHash(safeContent);
    if (existingBodyHashes.has(bodyHash)) {
      result.skipped += 1;
      return;
    }

    const fingerprint = normalizeFingerprint(safeTitle, safeContent);
    if (seenFingerprints.has(fingerprint)) {
      result.skipped += 1;
      return;
    }

    const match = await findTopSimilar(similarityFinder, {
      title: safeTitle,
      content: safeContent,
      type: candidate.type,
      scope: candidate.scope,
    });

    if (match && match.similarity >= this.duplicateThreshold) {
      result.skipped += 1;
      return;
    }

    let finalContent = safeContent;
    let finalTags = [...candidate.tags];
    let hasConflictHint = false;
    let needsReview = false;
    let reviewReason: string | undefined;

    if (match && match.similarity >= this.conflictThreshold) {
      hasConflictHint = true;
      needsReview = true;
      const pct = Math.round(match.similarity * 100);
      const reasonSuffix = match.reason ? ` (${match.reason})` : '';
      reviewReason = `Potential overlap or conflict with ${match.entry.id} (${pct}% similarity)${reasonSuffix}`;
      const hint = `> **Review Hint**: Potential overlap or conflict with \`${match.entry.id}\` ("${match.entry.title}", ${pct}% similarity)${reasonSuffix}. Consider merging or superseding.`;
      finalContent = `${finalContent.trimEnd()}\n\n${hint}`;
      finalTags.push('needs-review');
    }

    const textToInspect = [
      safeTitle,
      finalContent,
      safeSummary ?? '',
      ...(candidate.keywords ?? []),
      ...(candidate.anchors ?? []),
    ].join('\n');

    const hasInjectionSignal = containsPromptInjectionSignal(textToInspect);
    if (hasInjectionSignal) {
      finalTags.push('prompt-injection-suspect');
      needsReview = true;
      reviewReason =
        'Suspected prompt-injection signal detected during ingestion';
    }

    const trustLevel = resolveIngestTrustLevel({
      connectorName: candidate.source.connector,
      mode: 'distilled',
      explicitTrustLevel: options.trustLevel,
      candidateTrustLevel:
        candidate.verified === true
          ? 'verified'
          : candidate.trustLevel,
      textToInspect,
    });

    let status: Extract<MemoryStatus, 'inbox' | 'active'> = 'inbox';
    if (hasInjectionSignal) {
      status = 'inbox';
    } else if (options.targetStatus) {
      status = options.targetStatus;
    } else if (!hasConflictHint && trustLevel !== 'untrusted') {
      if (candidate.verified === true) {
        status = 'active';
      } else if (
        options.fastPath === true &&
        FAST_PATH_TYPE_SET.has(candidate.type) &&
        candidate.confidence >= 0.75
      ) {
        status = 'active';
      } else if (
        options.autoApprove &&
        candidate.confidence >= autoApproveThreshold
      ) {
        status = 'active';
      }
    }

    seenFingerprints.add(fingerprint);
    existingBodyHashes.add(bodyHash);

    if (options.dryRun) {
      result.created += 1;
      if (status === 'inbox') result.inboxCreated += 1;
      return;
    }

    const created = await this.vault.create({
      title: safeTitle,
      content: finalContent,
      summary: safeSummary,
      type: candidate.type,
      scope: candidate.scope,
      tags: finalTags,
      keywords: candidate.keywords,
      anchors: candidate.anchors,
      pinned: candidate.pinned,
      ttlDays: candidate.ttlDays,
      expiresAt: candidate.expiresAt,
      verified: hasInjectionSignal ? undefined : candidate.verified,
      ...(needsReview ? { needsReview: true, reviewReason } : {}),
      status,
      confidence: candidate.confidence,
      trustLevel,
      source: candidate.source,
    });

    await this.onMemoryUpserted?.(created);
    result.created += 1;
    if (status === 'inbox') {
      result.inboxCreated += 1;
    }
    result.memoryIds.push(created.id);
  }

  private async persistDirectSourceDocument(
    doc: RawDocument,
    defaultScope: string,
    options: IngestRunOptions,
    existingBySourceKey: Map<string, MemoryEntry>,
    similarityFinder: SimilarityFinder | undefined,
    seenFingerprints: Set<string>,
    result: IngestResult
  ): Promise<void> {
    const safeTitle = redactSecrets(doc.title);
    const safeContent = redactSecrets(doc.content);
    const meta = doc.metadata ?? {};

    // Canonical path-independent source ref (externalId preferred, falling back to url/path)
    const canonicalSourceRef =
      doc.externalId?.trim() || doc.url || doc.path || 'unknown';
    const canonicalSourceKey = `${doc.connector}::${canonicalSourceRef}`;

    const scope = doc.scope?.trim() || defaultScope;
    const type: MemoryType =
      options.sourceType ??
      (typeof meta.sourceType === 'string'
        ? (meta.sourceType as MemoryType)
        : undefined) ??
      'source';
    const pinned =
      options.pinned === true || meta.pinned === true ? true : undefined;
    const verbatim =
      options.verbatim === true || meta.verbatim === true ? true : undefined;
    const checksum = doc.contentHash || computeNormalizedBodyHash(safeContent);
    const env =
      typeof meta.env === 'string' && meta.env.trim()
        ? meta.env.trim()
        : undefined;
    const symptom =
      typeof meta.symptom === 'string' && meta.symptom.trim()
        ? meta.symptom.trim().slice(0, 150)
        : undefined;
    const sourceRelPath =
      typeof meta.relativePath === 'string' && meta.relativePath.trim()
        ? meta.relativePath.trim()
        : undefined;
    const rawValidFrom =
      typeof meta.validFrom === 'string'
        ? meta.validFrom
        : doc.createdAt;
    const validFrom = isValidIsoTimestamp(rawValidFrom)
      ? rawValidFrom.trim()
      : undefined;

    const hasInjectionSignal = containsPromptInjectionSignal(
      `${safeTitle}\n${safeContent}`
    );
    // Direct source imports default to `active` (`sources/` or `memories/` per type) unless
    // `targetStatus: 'inbox'` is explicitly requested OR a prompt-injection signal forces human review.
    const status: Extract<MemoryStatus, 'inbox' | 'active'> = hasInjectionSignal
      ? 'inbox'
      : (options.targetStatus ?? 'active');
    const tags = Array.from(
      new Set(
        [
          doc.connector,
          ...(doc.tags ?? []),
          ...(hasInjectionSignal ? ['prompt-injection-suspect'] : []),
        ].filter(Boolean)
      )
    );
    const keywords = extractBilingualKeywords(safeTitle, safeContent, tags);
    const anchors = extractHardAnchors(safeTitle, safeContent);
    const ingestedAt = new Date().toISOString();
    const trustLevel = resolveIngestTrustLevel({
      connectorName: doc.connector,
      doc,
      mode: 'source',
      explicitTrustLevel: options.trustLevel,
      textToInspect: `${safeTitle}\n${safeContent}`,
    });

    // Lookup existing memory by path-independent externalId first, then rename/migration fallback keys
    const lookupRefs = [
      canonicalSourceRef,
      typeof meta.previousExternalId === 'string' ? meta.previousExternalId : undefined,
      doc.path,
      typeof meta.previousPath === 'string' ? meta.previousPath : undefined,
      doc.url,
    ].filter((v): v is string => typeof v === 'string' && v.trim().length > 0);

    let existing: MemoryEntry | undefined;
    let matchedKey: string | undefined;
    for (const ref of lookupRefs) {
      const k = `${doc.connector}::${ref}`;
      const hit = existingBySourceKey.get(k);
      if (hit) {
        existing = hit;
        matchedKey = k;
        break;
      }
    }

    if (existing) {
      const extExisting = existing as ExtendedMemoryEntry;
      const isRenamedOrMigrated =
        existing.source?.ref !== canonicalSourceRef ||
        Boolean(meta.renamedFrom) ||
        (sourceRelPath !== undefined &&
          extExisting.sourceRelPath !== undefined &&
          extExisting.sourceRelPath !== sourceRelPath);
      const isMetadataChanged =
        existing.type !== type ||
        existing.trustLevel !== trustLevel ||
        (pinned === true && existing.pinned !== true) ||
        (verbatim === true && extExisting.verbatim !== true) ||
        (env !== undefined && extExisting.env !== env) ||
        (symptom !== undefined && extExisting.symptom !== symptom) ||
        (checksum !== undefined &&
          extExisting.checksum !== undefined &&
          extExisting.checksum !== checksum);

      if (
        existing.content.trim() === safeContent.trim() &&
        existing.title.trim() === safeTitle.trim() &&
        !isRenamedOrMigrated &&
        !isMetadataChanged
      ) {
        result.skipped += 1;
        return;
      }

      if (options.dryRun) {
        result.updated += 1;
        return;
      }

      // @contract: src/types.ts
      const updatePayload: ExtendedUpdateMemoryInput = {
        title: safeTitle,
        content: safeContent,
        type,
        tags,
        keywords,
        anchors,
        scope,
        trustLevel,
        ...(pinned !== undefined ? { pinned } : {}),
        ...(verbatim !== undefined ? { verbatim } : {}),
        ...(checksum ? { checksum } : {}),
        ...(env ? { env } : {}),
        ...(symptom ? { symptom } : {}),
        ...(sourceRelPath ? { sourceRelPath } : {}),
        ...(validFrom ? { validFrom } : {}),
        ...(hasInjectionSignal
          ? {
              status: 'inbox',
              needsReview: true,
              reviewReason:
                'Suspected prompt-injection signal detected during source update',
            }
          : {}),
        source: {
          connector: doc.connector,
          ref: canonicalSourceRef,
          title: safeTitle,
          ingestedAt,
        },
      };

      const updated = await this.vault.update(
        existing.id,
        updatePayload as UpdateMemoryInput
      );
      await this.onMemoryUpserted?.(updated);
      if (matchedKey && matchedKey !== canonicalSourceKey) {
        existingBySourceKey.delete(matchedKey);
      }
      existingBySourceKey.set(canonicalSourceKey, updated);
      result.updated += 1;
      result.memoryIds.push(updated.id);
      return;
    }

    const fingerprint = normalizeFingerprint(safeTitle, safeContent);
    if (seenFingerprints.has(fingerprint)) {
      result.skipped += 1;
      return;
    }

    const match = await findTopSimilar(similarityFinder, {
      title: safeTitle,
      content: safeContent,
      type,
      scope,
    });
    if (match && match.similarity >= this.duplicateThreshold) {
      result.skipped += 1;
      return;
    }

    seenFingerprints.add(fingerprint);

    if (options.dryRun) {
      result.created += 1;
      if (status === 'inbox') result.inboxCreated += 1;
      return;
    }

    // @contract: src/types.ts
    const createPayload: ExtendedCreateMemoryInput = {
      title: safeTitle,
      content: safeContent,
      type,
      scope,
      tags,
      ...(keywords.length > 0 ? { keywords } : {}),
      ...(anchors.length > 0 ? { anchors } : {}),
      ...(pinned !== undefined ? { pinned } : {}),
      ...(verbatim !== undefined ? { verbatim } : {}),
      ...(checksum ? { checksum } : {}),
      ...(env ? { env } : {}),
      ...(symptom ? { symptom } : {}),
      ...(sourceRelPath ? { sourceRelPath } : {}),
      ...(validFrom ? { validFrom } : {}),
      status,
      confidence: 1,
      trustLevel,
      ...(hasInjectionSignal
        ? {
            needsReview: true,
            reviewReason:
              'Suspected prompt-injection signal detected during ingestion',
          }
        : {}),
      source: {
        connector: doc.connector,
        ref: canonicalSourceRef,
        title: safeTitle,
        ingestedAt,
      },
    };

    const created = await this.vault.create(createPayload as CreateMemoryInput);
    await this.onMemoryUpserted?.(created);
    existingBySourceKey.set(canonicalSourceKey, created);
    result.created += 1;
    if (status === 'inbox') {
      result.inboxCreated += 1;
    }
    result.memoryIds.push(created.id);
  }
}

const PROMPT_INJECTION_PATTERNS: RegExp[] = [
  /<\/?memloom_prefetch\b/i,
  /<\/?memloom-l1-catalog\b/i,
  /\bignore\s+(?:all\s+)?(?:previous|prior|above)\s+instructions?\b/i,
  /\bdisregard\s+(?:all\s+)?(?:previous|prior|above)\s+instructions?\b/i,
  /\bsystem\s+prompt\s+override\b/i,
  /\boverride\s+(?:the\s+)?system\s+prompt\b/i,
];

/**
 * Detect obvious prompt-injection / XML-envelope breakout patterns in untrusted
 * or imported text so the ingestion pipeline can force `trustLevel: 'untrusted'`
 * and stage the entry into `inbox` for human review.
 */
export function containsPromptInjectionSignal(text: string): boolean {
  if (!text) return false;
  return PROMPT_INJECTION_PATTERNS.some((re) => re.test(text));
}

/**
 * Determine the MINJA anti-poisoning trust level for an ingested memory:
 * - Any content containing prompt-injection breakout signals -> `'untrusted'` (always!)
 * - Local user-authored `markdown-dir`, `local-files`, and `pdf` files -> `'verified'`
 * - Auto-distilled Agent conversation candidates -> `'auto'`
 * - External `web-url`, `bookmarks-json`, and third-party web clips -> `'untrusted'` (unless explicitly overridden)
 */
export function resolveIngestTrustLevel(params: {
  connectorName: string;
  doc?: RawDocument;
  mode: 'distilled' | 'source';
  explicitTrustLevel?: MemoryTrustLevel;
  candidateTrustLevel?: MemoryTrustLevel;
  textToInspect?: string;
}): MemoryTrustLevel {
  if (
    params.textToInspect &&
    containsPromptInjectionSignal(params.textToInspect)
  ) {
    return 'untrusted';
  }
  if (params.explicitTrustLevel) {
    return params.explicitTrustLevel;
  }
  if (params.mode === 'distilled') {
    return params.candidateTrustLevel ?? 'auto';
  }
  if (
    params.connectorName === 'markdown-dir' ||
    params.connectorName === 'local-files' ||
    params.connectorName === 'pdf' ||
    params.doc?.metadata?.sourceKind === 'markdown' ||
    params.doc?.metadata?.sourceKind === 'local-file' ||
    params.doc?.metadata?.sourceKind === 'pdf'
  ) {
    return 'verified';
  }
  if (
    params.connectorName === 'web-url' ||
    params.connectorName === 'bookmarks-json' ||
    params.doc?.metadata?.sourceKind === 'web-url' ||
    params.doc?.metadata?.sourceKind === 'bookmark'
  ) {
    return 'untrusted';
  }
  return 'untrusted';
}

function collectDeletedIds(...sources: unknown[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const src of sources) {
    if (!Array.isArray(src)) continue;
    for (const item of src) {
      if (typeof item === 'string' && item.trim() && !seen.has(item.trim())) {
        seen.add(item.trim());
        out.push(item.trim());
      }
    }
  }
  return out;
}

function resolveShouldDistill(
  doc: RawDocument,
  connectorName: string,
  mode: IngestMode
): boolean {
  if (mode === 'distill') return true;
  if (mode === 'source') return false;
  return (
    doc.metadata?.sourceKind === 'conversation' ||
    CONVERSATION_CONNECTORS.has(connectorName)
  );
}

async function findTopSimilar(
  finder: SimilarityFinder | undefined,
  input: {
    title: string;
    content: string;
    type?: MemoryType;
    scope?: string;
  }
): Promise<SimilarMemoryMatch | undefined> {
  if (!finder) return undefined;
  try {
    const matches = await finder(input, 3);
    if (!Array.isArray(matches) || matches.length === 0) return undefined;
    return matches.reduce((best, cur) =>
      cur.similarity > best.similarity ? cur : best
    );
  } catch {
    return undefined;
  }
}

function normalizeFingerprint(title: string, content: string): string {
  return `${title}::${content}`
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 400);
}
