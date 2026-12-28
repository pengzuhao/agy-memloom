import crypto from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import {
  DEFAULT_DREAM_MAX_BATCH_SIZE,
  DEFAULT_INBOX_TTL_DAYS,
  isZeroTokenModeEnabled,
  resolveVaultPaths,
} from '../config.js';
import type {
  DreamAction,
  DreamAuditChange,
  DreamAuditRunDetail,
  DreamLockInfo,
  DreamOptions,
  DreamReport,
  DreamRunRecord,
  DreamSemanticCandidate,
  DreamStage,
  DreamState,
  DreamValidationResult,
  MemoryEntry,
  SimilarityFinder,
} from '../types.js';
import {
  Vault,
  atomicWriteFile,
  isImmutableBodyMemory,
  resolveSafeVaultPath,
} from '../vault/index.js';
import {
  captureDreamAuditSnapshot,
  mergeDreamAuditSnapshot,
  sanitizeDreamAuditChange,
  saveDreamAuditRun,
} from './audit.js';
import { normalizeRelativeDates } from './date-normalizer.js';
import {
  acquireDreamLock,
  getActiveDreamLock,
  reclaimExpiredAgentLock,
  releaseDreamLock,
} from './lock.js';
import {
  cleanupDreamSnapshot,
  commitDreamChangesIfGitRepo,
  createPreDreamSnapshot,
  restoreDreamSnapshot,
  runPostDreamHygieneChecks,
  validatePostDreamVault,
  type DreamSnapshot,
} from './safety.js';
import {
  appendDreamHistory,
  applyAgentDreamSuccess,
  evaluateDreamGate,
  incrementDreamMemoryChangeCount,
  incrementDreamQuestionCount,
  incrementDreamSessionCount,
  loadDreamHistory,
  loadDreamState,
  recordAgentDreamFailure,
  saveDreamState,
  type DreamGateEvaluation,
} from './state.js';
import {
  DEFAULT_MAX_INDEX_BYTES,
  DEFAULT_MAX_INDEX_LINES,
  buildMemoryMd,
  compileOpsIndex,
  compileWikiPages,
  mergeAnchors,
} from './wiki-compiler.js';
import {
  findActiveDuplicatePairs,
  gatherPairSignals,
  mergeKeywords,
  pairKey,
} from './consolidator/dedup.js';
import {
  MAX_SCOPE_REVIEW_CANDIDATES,
  MS_PER_DAY,
  SCOPE_PROMOTION_TYPES,
  countNewInboxMarkdownFilesSince,
  detectConcreteProjectScopeInText,
  getExpirationReason,
  selectIncrementalBatch,
} from './consolidator/expiry.js';
import { runOptionalLlmConsolidationPass } from './consolidator/llm-pass.js';
import {
  extractAtomicClaims,
  isProceduralMemoryType,
  parseProceduralSections,
  synthesizeMergedMemoryContent,
} from './consolidator/synthesis.js';
import type {
  ActiveDuplicatePair,
  DateCandidate,
  DreamEngineOptions,
  ProceduralDeltaSections,
  SynthesizedMergeMode,
  SynthesizedMergeResult,
  WikiPagePreview,
} from './consolidator/types.js';

export {
  extractAtomicClaims,
  findActiveDuplicatePairs,
  isProceduralMemoryType,
  parseProceduralSections,
  synthesizeMergedMemoryContent,
  type ActiveDuplicatePair,
  type DreamEngineOptions,
  type ProceduralDeltaSections,
  type SynthesizedMergeMode,
  type SynthesizedMergeResult,
  type WikiPagePreview,
};

function resolveClock(optionNow?: Date | string, provider?: () => Date): Date {
  if (optionNow instanceof Date && Number.isFinite(optionNow.getTime())) {
    return optionNow;
  }
  if (typeof optionNow === 'string') {
    const parsed = new Date(optionNow);
    if (Number.isFinite(parsed.getTime())) {
      return parsed;
    }
  }
  return provider ? provider() : new Date();
}

/**
 * AutoDream 4-Phase Offline Consolidation & Karpathy Wiki Engine.
 *
 * Phases:
 * 1. Orient      — read active memories, existing MEMORY.md, and dream state
 * 2. Gather      — detect unnormalized relative dates, near-duplicates, and conflicts
 * 3. Consolidate — apply date normalization, atomic/delta duplicate merges, flag conflicts (+ optional LLM pass)
 * 4. Prune/Index — rebuild <=200-line MEMORY.md and compile `<vault>/wiki/<scope-slug>.md`
 */
export class DreamEngine {
  readonly vault: Vault;
  private readonly similarityFinder?: SimilarityFinder;
  private readonly onMemoryUpdated?: (entry: MemoryEntry) => Promise<void> | void;
  private readonly postDreamHook?: (ctx: {
    vaultRoot: string;
    touchedFiles: string[];
  }) => Promise<void> | void;
  private readonly nowProvider?: () => Date;
  private readonly fetchImpl: typeof fetch;

  constructor(options: DreamEngineOptions) {
    this.vault =
      typeof options.vault === 'string'
        ? new Vault(options.vault)
        : options.vault;
    this.similarityFinder = options.similarityFinder;
    this.onMemoryUpdated = options.onMemoryUpdated;
    this.postDreamHook = options.postDreamHook;
    this.nowProvider = options.now;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
  }

  /** Read persisted `.memloom/dream-state.json`. */
  getState(): Promise<DreamState> {
    return loadDreamState(this.vault.root);
  }

  /** Increment `sessionsSinceLastDream` & `questionsSinceLastDream` (kept in sync). */
  recordSession(delta = 1): Promise<DreamState> {
    return incrementDreamSessionCount(this.vault.root, delta);
  }

  /** Increment per-question counter (`questionsSinceLastDream` + `sessionsSinceLastDream`). */
  recordQuestion(delta = 1): Promise<DreamState> {
    return incrementDreamQuestionCount(this.vault.root, delta);
  }

  /** Increment memory change counter (`memoryChangesSinceLastDream`). */
  recordMemoryChange(delta = 1): Promise<DreamState> {
    return incrementDreamMemoryChangeCount(this.vault.root, delta);
  }

  /** Read newest-first Dream run history from `.memloom/dream-history.json`. */
  getHistory(limit?: number): Promise<DreamRunRecord[]> {
    return loadDreamHistory(this.vault.root, limit);
  }

  /** Check whether threshold gating allows a Dream run right now. */
  async evaluateGate(options?: DreamOptions): Promise<DreamGateEvaluation> {
    const state = await loadDreamState(this.vault.root);
    const now = resolveClock(options?.now, this.nowProvider);
    const refTs =
      options?.stage === 'agent'
        ? state.lastAgentDreamAt
        : options?.ruleOnly || options?.stage === 'rule'
          ? (state.lastRuleDreamAt ?? state.lastDreamAt)
          : state.lastDreamAt;
    const sinceMs = refTs ? Date.parse(refTs) : undefined;
    const observedNewInboxCount =
      options?.observedNewInboxCount !== undefined
        ? options.observedNewInboxCount
        : options?.observedInboxCount !== undefined
          ? options.observedInboxCount
          : await countNewInboxMarkdownFilesSince(this.vault.root, sinceMs);
    return evaluateDreamGate(
      state,
      { ...(options ?? {}), observedNewInboxCount },
      now
    );
  }

  /** Read `<vault>/MEMORY.md` if it exists, or return null. */
  async readMemoryMd(): Promise<string | null> {
    const paths = resolveVaultPaths(this.vault.root);
    try {
      return await fs.readFile(paths.memoryMdFile, 'utf8');
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
        return null;
      }
      throw err;
    }
  }

  /** List all compiled Markdown wiki pages currently stored under `<vault>/wiki/`. */
  async listWikiPages(): Promise<WikiPagePreview[]> {
    const paths = resolveVaultPaths(this.vault.root);
    let entries;
    try {
      entries = await fs.readdir(paths.wikiDir, { withFileTypes: true });
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
        return [];
      }
      throw err;
    }

    const pages: WikiPagePreview[] = [];
    const mdFiles = entries
      .filter((e) => e.isFile() && e.name.endsWith('.md') && !e.name.startsWith('.'))
      .map((e) => e.name)
      .sort((a, b) => a.localeCompare(b));

    for (const fileName of mdFiles) {
      const absPath = path.join(paths.wikiDir, fileName);
      const content = await fs.readFile(absPath, 'utf8');
      pages.push({
        slug: fileName.slice(0, -3),
        filePath: `wiki/${fileName}`,
        content,
      });
    }

    return pages;
  }

  /** Execute the 4-phase AutoDream consolidation pipeline. */
  async run(options: DreamOptions = {}): Promise<DreamReport> {
    const startedMs = Date.now();
    const dryRun = Boolean(options.dryRun);
    const compileWiki = options.compileWiki !== false;
    const autoApplyMerges = Boolean(options.autoApplyMerges);
    const maxIndexLines = options.maxIndexLines ?? DEFAULT_MAX_INDEX_LINES;
    const maxIndexBytes = options.maxIndexBytes ?? DEFAULT_MAX_INDEX_BYTES;
    const maxBatchSize = Math.max(
      1,
      Math.floor(options.maxBatchSize ?? DEFAULT_DREAM_MAX_BATCH_SIZE)
    );
    const inboxMaxAgeDays = Math.max(
      1,
      Math.floor(options.inboxMaxAgeDays ?? DEFAULT_INBOX_TTL_DAYS)
    );
    const enableGitCommit = options.enableGitCommit !== false;
    const rollbackOnValidationError = options.rollbackOnValidationError !== false;
    const stage: DreamStage =
      options.ruleOnly === true
        ? 'rule'
        : options.stage
          ? options.stage
          : options.externalReport?.mode === 'helium'
            ? 'agent'
            : 'rule';
    const zeroTokenMode = isZeroTokenModeEnabled();
    const now = resolveClock(options.now, this.nowProvider);
    const nowMs = now.getTime();
    const ranAt = now.toISOString();
    const paths = resolveVaultPaths(this.vault.root);

    // Phase 1 (Orient): load dream state, detect abandoned agent locks, and evaluate gate
    let state = await loadDreamState(this.vault.root);

    if (!dryRun && !options.externalReport && !options.lockId) {
      const abandonedLock = await reclaimExpiredAgentLock(this.vault.root, { now });
      if (abandonedLock) {
        const lockAcquiredMs = Date.parse(abandonedLock.acquiredAt);
        const lastAgentDoneMs = state.lastAgentDreamAt
          ? Date.parse(state.lastAgentDreamAt)
          : Number.NaN;
        const neverCompleted =
          !Number.isFinite(lastAgentDoneMs) ||
          (Number.isFinite(lockAcquiredMs) && lockAcquiredMs > lastAgentDoneMs);
        if (neverCompleted) {
          state = await recordAgentDreamFailure(this.vault.root, {
            reason: `Abandoned ${abandonedLock.mode} Dream lock (${abandonedLock.lockId}) expired at ${abandonedLock.expiresAt} without completing`,
            attemptedAt: abandonedLock.acquiredAt,
            maxConsecutiveFailures: options.maxConsecutiveFailures,
            now,
          });
        }
      }
    }

    const refTsForInbox =
      stage === 'agent'
        ? state.lastAgentDreamAt
        : options.ruleOnly || options.stage === 'rule'
          ? (state.lastRuleDreamAt ?? state.lastDreamAt)
          : state.lastDreamAt;
    const refMsForInbox = refTsForInbox ? Date.parse(refTsForInbox) : undefined;
    const observedNewInboxCount =
      options.observedNewInboxCount !== undefined
        ? options.observedNewInboxCount
        : options.observedInboxCount !== undefined
          ? options.observedInboxCount
          : !options.force && !dryRun && refMsForInbox !== undefined && Number.isFinite(refMsForInbox)
            ? await countNewInboxMarkdownFilesSince(this.vault.root, refMsForInbox)
            : 0;
    const gate = evaluateDreamGate(
      state,
      { ...options, observedNewInboxCount },
      now
    );

    if (!gate.shouldRun) {
      const skipReason = gate.reason ?? 'Threshold not met';
      return {
        ranAt,
        dryRun,
        skipped: true,
        skipReason,
        stage,
        scannedMemories: 0,
        normalizedDates: 0,
        duplicatePairsFound: 0,
        mergesApplied: 0,
        conflictsDetected: 0,
        memoryMdLines: state.lastMemoryMdLines ?? 0,
        wikiPagesCompiled: [],
        actions: [],
        semanticQueue: state.lastSemanticQueue ?? [],
        summary: `Dream skipped: ${skipReason}`,
        durationMs: Date.now() - startedMs,
        maxBatchSize,
      };
    }

    // Cross-process mutex guard
    let acquiredLockId: string | undefined;
    let releaseLockOnExit = false;
    let observedActiveLock: DreamLockInfo | undefined;
    let grantedLeaseLockId: string | undefined;

    if (dryRun) {
      if (options.acquireLease) {
        const leaseRes = await acquireDreamLock(this.vault.root, {
          mode: options.stage === 'agent' ? 'agent' : 'helium',
          trigger: options.leaseTrigger ?? 'manual',
          owner: options.leaseOwner,
          lockId: options.lockId,
          now,
        });
        if (!leaseRes.acquired) {
          const holder = leaseRes.holder;
          const skipReason = holder
            ? `Locked by active ${holder.mode} Dream run (started ${holder.acquiredAt})`
            : 'Locked by another active Dream run';
          return {
            ranAt,
            dryRun: true,
            skipped: true,
            skipReason,
            stage,
            scannedMemories: 0,
            normalizedDates: 0,
            duplicatePairsFound: 0,
            mergesApplied: 0,
            conflictsDetected: 0,
            memoryMdLines: state.lastMemoryMdLines ?? 0,
            wikiPagesCompiled: [],
            actions: [],
            summary: `Dream skipped: ${skipReason}`,
            durationMs: Date.now() - startedMs,
            ...(holder ? { activeLock: holder } : {}),
          };
        }
        grantedLeaseLockId = leaseRes.lock?.lockId;
        observedActiveLock = leaseRes.lock;
      } else {
        const active = await getActiveDreamLock(this.vault.root, { now });
        if (active) {
          observedActiveLock = active;
        }
      }
    } else {
      const isHeliumReport = options.externalReport?.mode === 'helium';
      const isAgentStage = isHeliumReport || options.stage === 'agent';
      let effectiveLockId = options.lockId?.trim() || undefined;

      if (!effectiveLockId && isAgentStage) {
        const existing = await getActiveDreamLock(this.vault.root, { now });
        if (existing?.mode === 'helium' || existing?.mode === 'agent') {
          effectiveLockId = existing.lockId;
        }
      }

      const lockRes = await acquireDreamLock(this.vault.root, {
        mode: isHeliumReport ? 'helium' : options.stage === 'agent' ? 'agent' : 'rule',
        trigger:
          options.externalReport?.trigger ?? (options.force ? 'manual' : 'auto'),
        owner: options.leaseOwner ?? options.externalReport?.conversationId,
        lockId: effectiveLockId,
        now,
      });

      if (!lockRes.acquired) {
        const holder = lockRes.holder;
        const skipReason = holder
          ? `Locked by active ${holder.mode} Dream run (started ${holder.acquiredAt})`
          : 'Locked by another active Dream run';
        return {
          ranAt,
          dryRun: false,
          skipped: true,
          skipReason,
          stage,
          scannedMemories: 0,
          normalizedDates: 0,
          duplicatePairsFound: 0,
          mergesApplied: 0,
          conflictsDetected: 0,
          memoryMdLines: state.lastMemoryMdLines ?? 0,
          wikiPagesCompiled: [],
          actions: [],
          summary: `Dream skipped: ${skipReason}`,
          durationMs: Date.now() - startedMs,
          ...(holder ? { activeLock: holder } : {}),
        };
      }

      acquiredLockId = lockRes.lock?.lockId;
      releaseLockOnExit = Boolean(acquiredLockId);
    }

    let snapshot: DreamSnapshot | undefined;
    try {
      if (!dryRun) {
        snapshot = await createPreDreamSnapshot(this.vault.root);
      }

      const scan = await this.vault.scanAll();
      const beforeSnapshot = !dryRun
        ? await captureDreamAuditSnapshot(this.vault, { entries: scan.entries })
        : undefined;
      const localAuditChanges: Array<Omit<DreamAuditChange, 'id'>> = [];
      const touchedFilePaths = new Set<string>();

      const activeMap = new Map<string, MemoryEntry>();
      for (const entry of scan.entries) {
        if (entry.status === 'active') {
          activeMap.set(entry.id, entry);
        }
      }

      const lastDreamAtMs = state.lastDreamAt ? Date.parse(state.lastDreamAt) : undefined;
      const { batch, batchCapped, nextLastScannedId } = selectIncrementalBatch(
        scan.entries,
        {
          maxBatchSize,
          nowMs,
          nowIso: ranAt,
          inboxMaxAgeDays,
          lastDreamAtMs,
          allowedMemoryIds: options.allowedMemoryIds,
          lastScannedId: state.lastScannedId,
        }
      );

      const actions: DreamAction[] = [];

      // Phase 1.5 (Lifecycle Maintenance): prioritize needsReview + archive expired inbox/working TTL items
      let needsReviewPrioritized = 0;
      let expiredArchived = 0;
      const archivedExpiredIds = new Set<string>();

      for (const entry of batch) {
        if (entry.needsReview === true) {
          needsReviewPrioritized += 1;
          actions.push({
            type: 'flag_review',
            applied: false,
            memoryIds: [entry.id],
            filePath: entry.filePath,
            description: `Prioritized needsReview ${entry.status} memory "${entry.title}"${entry.reviewReason ? `: ${entry.reviewReason}` : ''}`,
            details: {
              status: entry.status,
              scope: entry.scope,
              type: entry.type,
              ...(entry.reviewReason ? { reviewReason: entry.reviewReason } : {}),
            },
          });
        }

        const expirationReason = getExpirationReason(
          entry,
          nowMs,
          ranAt,
          inboxMaxAgeDays
        );
        if (expirationReason) {
          if (!dryRun) {
            try {
              const updated = await this.vault.update(entry.id, {
                status: 'archived',
                validTo: ranAt,
                expectedUpdatedAt: entry.updatedAt,
              });
              touchedFilePaths.add(entry.filePath);
              touchedFilePaths.add(updated.filePath);
              activeMap.delete(entry.id);
              archivedExpiredIds.add(entry.id);
              expiredArchived += 1;
              await this.onMemoryUpdated?.(updated);
              localAuditChanges.push({
                kind: 'archived',
                scope: updated.scope,
                targetId: updated.id,
                beforeTitle: entry.title,
                afterTitle: updated.title,
                ...(entry.summary !== undefined
                  ? { beforeSummary: entry.summary }
                  : {}),
                ...(updated.summary !== undefined
                  ? { afterSummary: updated.summary }
                  : {}),
                reason: expirationReason,
              });
            } catch {
              continue;
            }
          } else {
            activeMap.delete(entry.id);
            archivedExpiredIds.add(entry.id);
            expiredArchived += 1;
          }
          actions.push({
            type: 'archive_expired',
            applied: !dryRun,
            memoryIds: [entry.id],
            filePath: entry.filePath,
            description: `${dryRun ? 'Would archive' : 'Archived'} expired ${entry.status === 'inbox' ? 'inbox' : entry.type} memory "${entry.title}": ${expirationReason}`,
            details: {
              previousStatus: entry.status,
              type: entry.type,
              ...(entry.expiresAt ? { expiresAt: entry.expiresAt } : {}),
              reason: expirationReason,
            },
          });
        }
      }

      const batchActive = batch.filter(
        (e) => e.status === 'active' && !archivedExpiredIds.has(e.id)
      );
      const batchInboxCount = batch.filter((e) => e.status === 'inbox').length;

      // Phase 2 (Gather Signal): relative dates, near-duplicates, medium-similarity queue, and potential conflicts
      const dateCandidates = this.gatherDateCandidates(batchActive, ranAt);
      const { duplicates, conflicts, mediumSimilarityPairs } =
        await gatherPairSignals(
          batchActive,
          this.similarityFinder,
          Array.from(activeMap.values())
        );

      // Phase 3 (Consolidate): apply date normalization, optional deep LLM pass, atomic/delta merges, conflicts
      let normalizedDates = 0;
      for (const item of dateCandidates) {
        if (!dryRun) {
          try {
            const updated = await this.vault.update(item.entry.id, {
              content: item.normalizedContent,
              expectedUpdatedAt: item.entry.updatedAt,
            });
            touchedFilePaths.add(updated.filePath);
            activeMap.set(updated.id, updated);
            await this.onMemoryUpdated?.(updated);
            normalizedDates += 1;
            localAuditChanges.push({
              kind: 'cleaned',
              scope: updated.scope,
              targetId: updated.id,
              beforeTitle: item.entry.title,
              afterTitle: updated.title,
              ...(item.entry.summary !== undefined
                ? { beforeSummary: item.entry.summary }
                : {}),
              ...(updated.summary !== undefined
                ? { afterSummary: updated.summary }
                : {}),
              reason: `Normalized ${item.replacements.length} relative date expression(s)`,
            });
          } catch {
            continue;
          }
        } else {
          normalizedDates += 1;
        }
        actions.push({
          type: 'normalize_date',
          applied: !dryRun,
          memoryIds: [item.entry.id],
          filePath: item.entry.filePath,
          description: `Normalized ${item.replacements.length} relative date expression(s) in "${item.entry.title}"`,
          details: {
            replacements: item.replacements,
          },
        });
      }

      let llmEnhanced = false;
      let llmModel: string | undefined;
      let llmError: string | undefined;
      let llmEstimatedInputTokens = 0;
      let llmEstimatedOutputTokens = 0;
      const llmSuggestions: DreamAction[] = [];

      const allowLlmPass =
        !zeroTokenMode &&
        options.ruleOnly !== true &&
        options.stage !== 'rule' &&
        options.useLlm !== false &&
        Boolean(options.llmConfig);

      if (allowLlmPass && options.llmConfig) {
        const existingPairKeys = new Set<string>();
        for (const dup of duplicates) {
          existingPairKeys.add(pairKey(dup.target.id, dup.duplicate.id));
        }
        for (const conflict of conflicts) {
          existingPairKeys.add(pairKey(conflict.older.id, conflict.newer.id));
        }

        const batchActiveUpdated = batchActive
          .map((e) => activeMap.get(e.id) ?? e)
          .filter((e) => e.status === 'active');

        const llmResult = await runOptionalLlmConsolidationPass(
          batchActiveUpdated,
          options.llmConfig,
          existingPairKeys,
          this.fetchImpl
        );
        llmEnhanced = llmResult.enhanced;
        llmModel = llmResult.model;
        llmError = llmResult.error;
        llmEstimatedInputTokens = llmResult.estimatedInputTokens ?? 0;
        llmEstimatedOutputTokens = llmResult.estimatedOutputTokens ?? 0;
        duplicates.push(...llmResult.duplicates);
        conflicts.push(...llmResult.conflicts);
        llmSuggestions.push(...llmResult.suggestions);
      }

      let mergesApplied = 0;
      const foldedIds = new Set<string>();
      for (const dup of duplicates) {
        if (foldedIds.has(dup.target.id) || foldedIds.has(dup.duplicate.id)) {
          continue;
        }

        const currentTarget = activeMap.get(dup.target.id) ?? dup.target;
        const currentDuplicate = activeMap.get(dup.duplicate.id) ?? dup.duplicate;
        const synthesized = synthesizeMergedMemoryContent(
          currentTarget,
          currentDuplicate,
          { ranAt }
        );
        const { preservedAnchors, mergedKeywords } = synthesized;

        // Hard verbatim barrier: never destructively mutate immutable memories (postmortem/rule/verbatim/pinned)
        if (synthesized.mode === 'immutable_skip') {
          actions.push({
            type: 'flag_review',
            applied: false,
            memoryIds: [currentTarget.id, currentDuplicate.id],
            filePath: currentTarget.filePath,
            description: `Skipped destructive merge on protected immutable memory "${currentTarget.title}" vs "${currentDuplicate.title}" (similarity ${dup.similarity.toFixed(2)})`,
            details: {
              targetId: currentTarget.id,
              sourceMemoryId: currentDuplicate.id,
              similarity: dup.similarity,
              mergeMode: synthesized.mode,
              reason: dup.reason,
            },
          });
          continue;
        }

        if (autoApplyMerges && !dryRun) {
          let merged: MemoryEntry;

          if (synthesized.mode === 'contained') {
            const tagsChanged =
              synthesized.mergedTags.length !== currentTarget.tags.length;
            const prevAnchors = mergeAnchors(currentTarget.anchors);
            const anchorsChanged =
              preservedAnchors.length !== prevAnchors.length ||
              preservedAnchors.some((a, idx) => a !== prevAnchors[idx]);
            const prevKeywords = mergeKeywords(currentTarget.keywords);
            const keywordsChanged =
              mergedKeywords.length !== prevKeywords.length ||
              mergedKeywords.some((k, idx) => k !== prevKeywords[idx]);
            const addSource =
              !currentTarget.source && Boolean(currentDuplicate.source);

            if (tagsChanged || anchorsChanged || keywordsChanged || addSource) {
              merged = await this.vault.update(currentTarget.id, {
                ...(tagsChanged ? { tags: synthesized.mergedTags } : {}),
                ...(anchorsChanged ? { anchors: preservedAnchors } : {}),
                ...(keywordsChanged ? { keywords: mergedKeywords } : {}),
                ...(addSource && currentDuplicate.source
                  ? { source: currentDuplicate.source }
                  : {}),
              });
              touchedFilePaths.add(merged.filePath);
            } else {
              merged = currentTarget;
            }

            const archivedDup = await this.vault.update(currentDuplicate.id, {
              status: 'archived',
              supersededBy: merged.id,
            });
            touchedFilePaths.add(currentDuplicate.filePath);
            touchedFilePaths.add(archivedDup.filePath);
          } else {
            merged = await this.vault.merge({
              targetId: currentTarget.id,
              content: synthesized.content,
              tags: synthesized.mergedTags,
              ...(mergedKeywords.length > 0 ? { keywords: mergedKeywords } : {}),
              ...(preservedAnchors.length > 0
                ? { anchors: preservedAnchors }
                : {}),
              strategy: 'replace',
              ...(synthesized.includesProvenance
                ? {}
                : {
                    source: currentDuplicate.source ?? {
                      connector: 'dream',
                      ref: currentDuplicate.filePath,
                      title: currentDuplicate.title,
                      ingestedAt: ranAt,
                    },
                  }),
              sourceMemoryId: currentDuplicate.id,
            });
            if (!merged.source && currentDuplicate.source) {
              merged = await this.vault.update(merged.id, {
                source: currentDuplicate.source,
              });
            }
            touchedFilePaths.add(merged.filePath);
            touchedFilePaths.add(currentDuplicate.filePath);
          }

          if (preservedAnchors.length > 0) {
            merged = {
              ...merged,
              anchors: mergeAnchors(merged.anchors, preservedAnchors),
            };
          }

          activeMap.set(merged.id, merged);
          activeMap.delete(currentDuplicate.id);
          foldedIds.add(currentDuplicate.id);
          mergesApplied += 1;

          await this.onMemoryUpdated?.(merged);
          const archivedSource = await this.vault.get(currentDuplicate.id);
          if (archivedSource) {
            touchedFilePaths.add(archivedSource.filePath);
            await this.onMemoryUpdated?.(archivedSource);
          }

          localAuditChanges.push({
            kind: 'merged',
            scope: merged.scope,
            targetId: merged.id,
            sourceId: currentDuplicate.id,
            beforeTitle: currentDuplicate.title,
            afterTitle: merged.title,
            ...(currentDuplicate.summary !== undefined
              ? { beforeSummary: currentDuplicate.summary }
              : {}),
            ...(merged.summary !== undefined
              ? { afterSummary: merged.summary }
              : {}),
            reason: dup.reason,
          });

          actions.push({
            type: 'merge_duplicate',
            applied: true,
            memoryIds: [merged.id, currentDuplicate.id],
            filePath: merged.filePath,
            description:
              synthesized.mode === 'contained'
                ? `Deduplicated "${currentDuplicate.title}" into "${merged.title}" (archived redundant duplicate, similarity ${dup.similarity.toFixed(2)})`
                : `Synthesized (${synthesized.mode}) "${currentDuplicate.title}" into "${merged.title}" (similarity ${dup.similarity.toFixed(2)})`,
            details: {
              targetId: merged.id,
              targetTitle: merged.title,
              sourceMemoryId: currentDuplicate.id,
              sourceTitle: currentDuplicate.title,
              similarity: dup.similarity,
              mergeMode: synthesized.mode,
              addedClaimsCount: synthesized.addedClaimsCount,
              preservedAntiPatternsCount: synthesized.preservedAntiPatternsCount,
              preservedAnchorsCount: preservedAnchors.length,
              reason: dup.reason,
              ...(dup.source ? { source: dup.source } : {}),
              ...(dup.source === 'llm' && llmModel ? { llmModel } : {}),
            },
          });
        } else {
          actions.push({
            type: 'merge_duplicate',
            applied: false,
            memoryIds: [currentTarget.id, currentDuplicate.id],
            filePath: currentTarget.filePath,
            description: `Near-duplicate pair detected: "${currentDuplicate.title}" -> "${currentTarget.title}" (similarity ${dup.similarity.toFixed(2)})`,
            details: {
              targetId: currentTarget.id,
              targetTitle: currentTarget.title,
              sourceMemoryId: currentDuplicate.id,
              sourceTitle: currentDuplicate.title,
              similarity: dup.similarity,
              mergeMode: synthesized.mode,
              preservedAnchorsCount: preservedAnchors.length,
              reason: dup.reason,
              ...(dup.source ? { source: dup.source } : {}),
              ...(dup.source === 'llm' && llmModel ? { llmModel } : {}),
            },
          });
        }
      }

      for (const conflict of conflicts) {
        // Non-destructive conflict handling: flag older Track 2 entry with needsReview + reviewKind:'conflict'
        const conflictReasonTag = `conflict-with:${conflict.newer.id}`;
        const canFlagConflict =
          autoApplyMerges &&
          !dryRun &&
          !isImmutableBodyMemory(conflict.older) &&
          (!conflict.older.needsReview ||
            (Boolean(conflict.older.reviewReason?.startsWith('conflict-with:')) &&
              conflict.older.reviewKind !== 'conflict'));
        if (canFlagConflict) {
          try {
            const flagged = await this.vault.update(conflict.older.id, {
              needsReview: true,
              reviewKind: 'conflict',
              reviewReason: conflict.older.reviewReason ?? conflictReasonTag,
            });
            touchedFilePaths.add(flagged.filePath);
            activeMap.set(flagged.id, flagged);
            await this.onMemoryUpdated?.(flagged);
          } catch {
            // Best-effort non-destructive review flag
          }
        }
        actions.push({
          type: 'flag_conflict',
          applied: false,
          memoryIds: [conflict.older.id, conflict.newer.id],
          filePath: conflict.newer.filePath,
          description: conflict.reason,
          details: {
            scope: conflict.older.scope,
            olderTitle: conflict.older.title,
            newerTitle: conflict.newer.title,
            similarity: conflict.similarity,
            suggestedSupersede: {
              oldId: conflict.older.id,
              newId: conflict.newer.id,
            },
            ...(conflict.source ? { source: conflict.source } : {}),
            ...(conflict.source === 'llm' && llmModel ? { llmModel } : {}),
          },
        });
      }

      actions.push(...llmSuggestions);

      // Post-Dream hygiene patrol: flag dead local file:/// links and <truncated N bytes> artifacts
      const hygiene = await runPostDreamHygieneChecks(this.vault.root, {
        dryRun,
        entries: Array.from(activeMap.values()),
        onMemoryUpdated: async (updated) => {
          touchedFilePaths.add(updated.filePath);
          activeMap.set(updated.id, updated);
          await this.onMemoryUpdated?.(updated);
        },
      });
      for (const finding of hygiene.findings) {
        if (!dryRun) {
          const current = activeMap.get(finding.memoryId);
          if (current && current.reviewKind !== 'hygiene') {
            try {
              const updated = await this.vault.update(finding.memoryId, {
                needsReview: true,
                reviewKind: 'hygiene',
                reviewReason: current.reviewReason ?? finding.reviewReason,
              });
              touchedFilePaths.add(updated.filePath);
              activeMap.set(updated.id, updated);
              await this.onMemoryUpdated?.(updated);
            } catch {
              // Best-effort non-destructive reviewKind tagging
            }
          }
        }
        actions.push({
          type: 'flag_review',
          applied: finding.flagged,
          memoryIds: [finding.memoryId],
          filePath: finding.filePath,
          description: `Hygiene check flagged "${finding.memoryId}": ${finding.reviewReason}`,
          details: {
            reviewKind: 'hygiene',
            reviewReason: finding.reviewReason,
            ...(finding.deadFileLinks.length > 0
              ? { deadFileLinks: finding.deadFileLinks }
              : {}),
            ...(finding.truncatedMarkers.length > 0
              ? { truncatedMarkers: finding.truncatedMarkers }
              : {}),
          },
        });
      }

      // Build unresolved Stage 1 -> Stage 2 semanticQueue with balanced priority quotas (cap 50)
      // so a flood of `needs_review` items cannot starve conflicts, duplicates, or scope reviews.
      const conflictCandidates: DreamSemanticCandidate[] = [];
      for (const conflict of conflicts) {
        if (!foldedIds.has(conflict.older.id) && !foldedIds.has(conflict.newer.id)) {
          conflictCandidates.push({
            kind: 'semantic_conflict',
            memoryIds: [conflict.older.id, conflict.newer.id],
            titles: [conflict.older.title, conflict.newer.title],
            scope: conflict.older.scope,
            reason: conflict.reason,
            similarity: conflict.similarity,
          });
        }
      }

      const duplicateCandidates: DreamSemanticCandidate[] = [];
      for (const dup of duplicates) {
        if (!foldedIds.has(dup.target.id) && !foldedIds.has(dup.duplicate.id)) {
          duplicateCandidates.push({
            kind: 'semantic_duplicate',
            memoryIds: [dup.target.id, dup.duplicate.id],
            titles: [dup.target.title, dup.duplicate.title],
            scope: dup.target.scope,
            reason: dup.reason,
            similarity: dup.similarity,
          });
        }
      }
      for (const med of mediumSimilarityPairs) {
        if (!foldedIds.has(med.target.id) && !foldedIds.has(med.duplicate.id)) {
          duplicateCandidates.push({
            kind: 'semantic_duplicate',
            memoryIds: [med.target.id, med.duplicate.id],
            titles: [med.target.title, med.duplicate.title],
            scope: med.target.scope,
            reason: med.reason,
            similarity: med.similarity,
          });
        }
      }

      // Conservative scope_review candidates for Stage 2 Agent semantic scope judgment
      const scopeCandidates: DreamSemanticCandidate[] = [];
      let scopeReviewAdded = 0;
      for (const entry of batchActive) {
        if (scopeReviewAdded >= MAX_SCOPE_REVIEW_CANDIDATES) break;
        if (foldedIds.has(entry.id)) continue;
        const current = activeMap.get(entry.id) ?? entry;
        if (current.status !== 'active') continue;

        const scopeLower = current.scope.toLowerCase();
        const entryText = [
          current.title,
          current.summary ?? '',
          current.content,
          current.source?.ref ?? '',
          current.sourceRelPath ?? '',
          ...(current.anchors ?? []),
        ].join('\n');
        const concreteProjectScope = detectConcreteProjectScopeInText(entryText);

        if (
          scopeLower.startsWith('project:') &&
          SCOPE_PROMOTION_TYPES.has(current.type) &&
          current.verbatim !== true &&
          !concreteProjectScope
        ) {
          scopeCandidates.push({
            kind: 'scope_review',
            memoryIds: [current.id],
            titles: [current.title],
            scope: current.scope,
            reason: `Candidate to abstract/promote ${current.type} from "${current.scope}" to "global" (no concrete repo URL/path found; keep project-scoped if truly repo-coupled)`,
          });
          scopeReviewAdded += 1;
        } else if (scopeLower === 'global' && concreteProjectScope) {
          scopeCandidates.push({
            kind: 'scope_review',
            memoryIds: [current.id],
            titles: [current.title],
            scope: current.scope,
            reason: `Candidate to bind ${current.type} from "global" to "${concreteProjectScope}" (concrete project/repo reference found; keep "global" only if truly cross-project)`,
          });
          scopeReviewAdded += 1;
        }
      }

      // Rule ⑦: stale 90-day zero-hit decision/lesson/fact candidates for periodic review
      const staleCandidates: DreamSemanticCandidate[] = [];
      const STALE_REVIEW_TYPES = new Set(['decision', 'lesson', 'fact']);
      const STALE_REVIEW_MS = 90 * MS_PER_DAY;
      for (const entry of batchActive) {
        if (foldedIds.has(entry.id)) continue;
        const current = activeMap.get(entry.id) ?? entry;
        if (current.status !== 'active' || current.pinned === true) continue;
        if (!STALE_REVIEW_TYPES.has(current.type)) continue;
        if ((current.accessCount ?? 0) > 0 || Boolean(current.lastAccessedAt)) {
          continue;
        }
        const refMs = Date.parse(current.updatedAt || current.createdAt);
        if (Number.isFinite(refMs) && nowMs - refMs >= STALE_REVIEW_MS) {
          staleCandidates.push({
            kind: 'needs_review',
            memoryIds: [current.id],
            titles: [current.title],
            scope: current.scope,
            reason: 'stale-zero-hit-90d',
          });
        }
      }

      const needsReviewCandidates: DreamSemanticCandidate[] = [];
      for (const entry of batch) {
        if (entry.needsReview === true && !archivedExpiredIds.has(entry.id)) {
          needsReviewCandidates.push({
            kind: 'needs_review',
            memoryIds: [entry.id],
            titles: [entry.title],
            scope: entry.scope,
            reason:
              entry.reviewReason?.trim() || `Flagged for review: "${entry.title}"`,
          });
        }
      }

      const semanticQueue: DreamSemanticCandidate[] = [];
      const seenSemanticKeys = new Set<string>();
      const overflowCandidates: DreamSemanticCandidate[] = [];
      const takeWithQuota = (
        list: DreamSemanticCandidate[],
        quota: number
      ) => {
        let taken = 0;
        for (const cand of list) {
          if (cand.memoryIds.length === 0) continue;
          const key = `${cand.kind}::${[...cand.memoryIds].sort().join(',')}`;
          if (seenSemanticKeys.has(key)) continue;
          if (taken < quota && semanticQueue.length < 50) {
            seenSemanticKeys.add(key);
            semanticQueue.push(cand);
            taken += 1;
          } else {
            overflowCandidates.push(cand);
          }
        }
      };

      takeWithQuota(conflictCandidates, 15);
      takeWithQuota(duplicateCandidates, 15);
      takeWithQuota(scopeCandidates, 10);
      takeWithQuota(staleCandidates, 5);
      takeWithQuota(needsReviewCandidates, 10);
      for (const cand of overflowCandidates) {
        if (semanticQueue.length >= 50) break;
        const key = `${cand.kind}::${[...cand.memoryIds].sort().join(',')}`;
        if (seenSemanticKeys.has(key)) continue;
        seenSemanticKeys.add(key);
        semanticQueue.push(cand);
      }

      // Phase 4 (Prune & Index + Karpathy Wiki Compilation)
      const finalActive = Array.from(activeMap.values());
      const wikiCompilation = compileWiki
        ? compileWikiPages(finalActive, { generatedAt: ranAt })
        : { pages: [], slugsByScope: new Map<string, string>() };

      const memoryMd = buildMemoryMd(finalActive, {
        maxIndexLines,
        maxIndexBytes,
        generatedAt: ranAt,
        wikiSlugsByScope: compileWiki ? wikiCompilation.slugsByScope : undefined,
      });

      if (!dryRun) {
        await atomicWriteFile(paths.memoryMdFile, memoryMd.content);
        touchedFilePaths.add('MEMORY.md');
      }
      actions.push({
        type: 'rebuild_index',
        applied: !dryRun,
        memoryIds: memoryMd.includedIds,
        filePath: 'MEMORY.md',
        description: `${dryRun ? 'Would rebuild' : 'Rebuilt'} MEMORY.md (${memoryMd.lineCount} lines, ${memoryMd.includedCount}/${finalActive.length} active memories)`,
        details: {
          lineCount: memoryMd.lineCount,
          byteLength: memoryMd.byteLength,
          includedCount: memoryMd.includedCount,
          omittedCount: memoryMd.omittedCount,
          maxIndexLines,
          maxIndexBytes,
        },
      });

      const readWikiMetrics = async (
        absFilePath: string
      ): Promise<{ lines: number; bytes: number } | null> => {
        try {
          const prev = await fs.readFile(absFilePath, 'utf8');
          const trimmed = prev.replace(/\r?\n$/, '');
          return {
            lines: trimmed ? trimmed.split(/\r?\n/).length : 0,
            bytes: Buffer.byteLength(prev, 'utf8'),
          };
        } catch {
          return null;
        }
      };
      const formatMetrics = (lines: number, bytes: number): string =>
        `${lines} lines · ${(bytes / 1024).toFixed(1)} KB`;

      const wikiPagesCompiled: string[] = [];
      if (compileWiki) {
        for (const page of wikiCompilation.pages) {
          const absWikiPath = resolveSafeVaultPath(this.vault.root, page.filePath);
          if (!dryRun) {
            const prevMetrics = await readWikiMetrics(absWikiPath);
            const nextTrimmed = page.content.replace(/\r?\n$/, '');
            const nextLines = nextTrimmed ? nextTrimmed.split(/\r?\n/).length : 0;
            const nextBytes = Buffer.byteLength(page.content, 'utf8');
            await atomicWriteFile(absWikiPath, page.content);
            touchedFilePaths.add(page.filePath);
            wikiPagesCompiled.push(page.filePath);
            localAuditChanges.push({
              kind: 'wiki',
              scope: page.scope,
              targetId: page.slug,
              ...(prevMetrics
                ? {
                    beforeTitle: page.filePath,
                    beforeSummary: formatMetrics(prevMetrics.lines, prevMetrics.bytes),
                  }
                : {}),
              afterTitle: page.filePath,
              afterSummary: `${formatMetrics(nextLines, nextBytes)} · ${page.memoryIds.length} memories`,
              reason: `Compiled wiki page ${page.filePath} (${page.memoryIds.length} memories)`,
            });
          }
          actions.push({
            type: 'compile_wiki',
            applied: !dryRun,
            memoryIds: page.memoryIds,
            filePath: page.filePath,
            description: `${dryRun ? 'Would compile' : 'Compiled'} wiki page ${page.filePath} for scope "${page.scope}" (${page.memoryIds.length} memories)`,
            details: {
              scope: page.scope,
              slug: page.slug,
            },
          });
        }

        // Compile Track 1 ops-index.md when active verified postmortems or rules exist
        const opsIndex = compileOpsIndex(finalActive, { generatedAt: ranAt });
        if (opsIndex.includedCount > 0) {
          const absOpsPath = resolveSafeVaultPath(this.vault.root, opsIndex.filePath);
          if (!dryRun) {
            const prevMetrics = await readWikiMetrics(absOpsPath);
            const nextTrimmed = opsIndex.content.replace(/\r?\n$/, '');
            const nextLines = nextTrimmed ? nextTrimmed.split(/\r?\n/).length : 0;
            await atomicWriteFile(absOpsPath, opsIndex.content);
            touchedFilePaths.add(opsIndex.filePath);
            wikiPagesCompiled.push(opsIndex.filePath);
            localAuditChanges.push({
              kind: 'wiki',
              scope: 'ops',
              targetId: opsIndex.slug,
              ...(prevMetrics
                ? {
                    beforeTitle: opsIndex.filePath,
                    beforeSummary: formatMetrics(prevMetrics.lines, prevMetrics.bytes),
                  }
                : {}),
              afterTitle: opsIndex.filePath,
              afterSummary: `${formatMetrics(nextLines, opsIndex.byteLength)} · ${opsIndex.includedCount} verified postmortems/rules`,
              reason: `Compiled ops index ${opsIndex.filePath} (${opsIndex.includedCount} verified postmortems/rules)`,
            });
          }
          actions.push({
            type: 'compile_wiki',
            applied: !dryRun,
            memoryIds: opsIndex.includedIds,
            filePath: opsIndex.filePath,
            description: `${dryRun ? 'Would compile' : 'Compiled'} ops index ${opsIndex.filePath} (${opsIndex.includedCount} verified postmortems/rules, ${opsIndex.byteLength} bytes)`,
            details: {
              scope: 'ops',
              slug: opsIndex.slug,
              byteLength: opsIndex.byteLength,
              omittedCount: opsIndex.omittedCount,
            },
          });
        }
      }

      // Post-dream schema, budget & referential integrity validation gate (with atomic rollback on failure)
      let validation: DreamValidationResult | undefined;
      if (!dryRun) {
        if (this.postDreamHook) {
          await this.postDreamHook({
            vaultRoot: this.vault.root,
            touchedFiles: Array.from(touchedFilePaths),
          });
        }

        validation = await validatePostDreamVault(this.vault.root, {
          touchedFilePaths: Array.from(touchedFilePaths),
          maxIndexLines,
          maxIndexBytes,
          requireMemoryMd: true,
        });

        if (!validation.valid && rollbackOnValidationError) {
          if (snapshot) {
            await restoreDreamSnapshot(snapshot);
            await cleanupDreamSnapshot(snapshot);
            snapshot = undefined;
          }
          const rollbackReason = validation.issues
            .slice(0, 5)
            .map((i) => `[${i.code}] ${i.message}`)
            .join('; ');
          const rolledBackActions = actions.map((a) => ({ ...a, applied: false }));
          const durationMs = Math.max(0, Date.now() - startedMs);
          return {
            ranAt,
            dryRun: false,
            skipped: false,
            scannedMemories: batch.length,
            normalizedDates: 0,
            duplicatePairsFound: duplicates.length,
            mergesApplied: 0,
            conflictsDetected: conflicts.length,
            memoryMdPath: paths.memoryMdFile,
            memoryMdLines: state.lastMemoryMdLines ?? 0,
            wikiPagesCompiled: [],
            actions: rolledBackActions,
            summary: `Dream validation failed (${validation.issues.length} issue(s)) and rolled back cleanly: ${rollbackReason}`,
            durationMs,
            llmEnhanced,
            ...(llmModel ? { llmModel } : {}),
            ...(llmError ? { llmError } : {}),
            ...(observedActiveLock ? { activeLock: observedActiveLock } : {}),
            batchCapped,
            maxBatchSize,
            expiredArchived: 0,
            needsReviewPrioritized,
            validation,
            rolledBack: true,
            rollbackReason,
          };
        }
      }

      const scannedLabel =
        batchInboxCount > 0
          ? `${batch.length} memories (${batchActive.length} active, ${batchInboxCount} inbox)`
          : `${batchActive.length} active memories`;

      const summary =
        `${dryRun ? '[dry-run] ' : ''}Scanned ${scannedLabel}` +
        `${batchCapped ? ` [batch cap ${maxBatchSize}]` : ''}: ` +
        `${normalizedDates} date(s) normalized, ` +
        `${duplicates.length} duplicate pair(s) (${mergesApplied} merged), ` +
        `${conflicts.length} conflict(s), ` +
        `${expiredArchived} expired archived, ` +
        `MEMORY.md ${memoryMd.lineCount} lines, ` +
        `${wikiPagesCompiled.length} wiki page(s) compiled.`;

      let persistedRunId: string | undefined;
      let gitCommitHash: string | undefined;
      const durationMs = Math.max(0, Date.now() - startedMs);

      if (!dryRun) {
        const ext = options.externalReport;
        const runId = `dream-${ranAt.replace(/[:.]/g, '-')}-${crypto.randomBytes(3).toString('hex')}`;
        persistedRunId = runId;

        const capturedAfter = await captureDreamAuditSnapshot(this.vault, {
          memoryMdLines: memoryMd.lineCount,
          memoryMdBytes: memoryMd.byteLength,
        });
        const before = mergeDreamAuditSnapshot(
          beforeSnapshot ?? capturedAfter,
          ext?.before
        );
        const after = mergeDreamAuditSnapshot(capturedAfter, ext?.after);

        const mergedChanges: DreamAuditChange[] = [];
        const seenChangeIds = new Set<string>();
        const pushChange = (raw: unknown) => {
          let nextIdx = mergedChanges.length + 1;
          while (seenChangeIds.has(`chg-${nextIdx}`)) nextIdx += 1;
          const sanitized = sanitizeDreamAuditChange(raw, `chg-${nextIdx}`);
          if (!sanitized) return;
          if (seenChangeIds.has(sanitized.id)) {
            sanitized.id = `chg-${nextIdx}`;
          }
          seenChangeIds.add(sanitized.id);
          mergedChanges.push(sanitized);
        };

        if (Array.isArray(ext?.changes)) {
          for (const item of ext.changes) {
            pushChange(item);
          }
        }
        for (const localItem of localAuditChanges) {
          pushChange(localItem);
        }

        const changesByKind = {
          added: 0,
          merged: 0,
          superseded: 0,
          archived: 0,
          cleaned: 0,
          wiki: 0,
        };
        for (const chg of mergedChanges) {
          changesByKind[chg.kind] += 1;
        }

        let runRecord: DreamRunRecord;
        if (ext) {
          const mode = ext.mode ?? 'helium';
          const model =
            ext.model?.trim() ||
            (mode === 'helium'
              ? 'gemini-helium-medium'
              : llmModel || 'local-rules');
          const inputTokens = Math.max(0, Math.floor(ext.estimatedInputTokens ?? 0));
          const outputTokens = Math.max(0, Math.floor(ext.estimatedOutputTokens ?? 0));
          const totalTokens = Math.max(
            0,
            Math.floor(ext.estimatedTotalTokens ?? inputTokens + outputTokens)
          );
          const addedCount = Math.max(
            Math.max(0, Math.floor(ext.addedCount ?? 0)),
            changesByKind.added
          );
          const mergedCount = Math.max(
            Math.max(0, Math.floor(ext.mergedCount ?? mergesApplied)),
            changesByKind.merged
          );
          const supersededCount = Math.max(
            Math.max(0, Math.floor(ext.supersededCount ?? 0)),
            changesByKind.superseded
          );
          const archivedCount = Math.max(
            Math.max(0, Math.floor(ext.archivedCount ?? expiredArchived)),
            changesByKind.archived
          );
          const titlesCleanedCount = Math.max(
            Math.max(0, Math.floor(ext.titlesCleanedCount ?? 0)),
            changesByKind.cleaned
          );
          runRecord = {
            id: runId,
            ranAt,
            mode,
            model,
            trigger: ext.trigger ?? (options.force ? 'manual' : 'auto'),
            scannedMemories: batch.length,
            addedCount,
            mergedCount,
            supersededCount,
            archivedCount,
            titlesCleanedCount,
            memoryMdLines: memoryMd.lineCount,
            memoryMdBytes: memoryMd.byteLength,
            wikiPagesCount: Math.max(wikiPagesCompiled.length, changesByKind.wiki),
            estimatedInputTokens: inputTokens,
            estimatedOutputTokens: outputTokens,
            estimatedTotalTokens: totalTokens,
            toolCalls: Math.max(0, Math.floor(ext.toolCalls ?? 0)),
            summary: ext.summary?.trim() || summary,
            beforeActive: before.active,
            afterActive: after.active,
            durationMs,
            hasAuditDetail: true,
            ...(ext.conversationId?.trim()
              ? { conversationId: ext.conversationId.trim() }
              : {}),
          };
        } else {
          const mode: DreamRunRecord['mode'] = llmEnhanced ? 'llm' : 'rule';
          const model = llmEnhanced && llmModel ? llmModel : 'local-rules';
          const inputTokens = llmEnhanced ? llmEstimatedInputTokens : 0;
          const outputTokens = llmEnhanced ? llmEstimatedOutputTokens : 0;
          runRecord = {
            id: runId,
            ranAt,
            mode,
            model,
            trigger: options.force ? 'manual' : 'auto',
            scannedMemories: batch.length,
            addedCount: changesByKind.added,
            mergedCount: Math.max(mergesApplied, changesByKind.merged),
            supersededCount: changesByKind.superseded,
            archivedCount: Math.max(expiredArchived, changesByKind.archived),
            titlesCleanedCount: changesByKind.cleaned,
            memoryMdLines: memoryMd.lineCount,
            memoryMdBytes: memoryMd.byteLength,
            wikiPagesCount: Math.max(wikiPagesCompiled.length, changesByKind.wiki),
            estimatedInputTokens: inputTokens,
            estimatedOutputTokens: outputTokens,
            estimatedTotalTokens: inputTokens + outputTokens,
            toolCalls: 0,
            summary,
            beforeActive: before.active,
            afterActive: after.active,
            durationMs,
            hasAuditDetail: true,
          };
        }

        const auditDetail: DreamAuditRunDetail = {
          runId,
          ranAt,
          mode: runRecord.mode,
          model: runRecord.model,
          trigger: runRecord.trigger,
          summary: runRecord.summary,
          durationMs,
          estimatedInputTokens: runRecord.estimatedInputTokens,
          estimatedOutputTokens: runRecord.estimatedOutputTokens,
          estimatedTotalTokens: runRecord.estimatedTotalTokens,
          toolCalls: runRecord.toolCalls,
          before,
          after,
          counts: {
            added: runRecord.addedCount ?? 0,
            merged: runRecord.mergedCount,
            superseded: runRecord.supersededCount,
            archived: runRecord.archivedCount,
            cleaned: runRecord.titlesCleanedCount,
            wiki: runRecord.wikiPagesCount,
          },
          changes: mergedChanges,
        };

        let nextState: DreamState = {
          ...state,
          lastDreamAt: ranAt,
          ...(stage === 'rule' ? { lastRuleDreamAt: ranAt } : {}),
          sessionsSinceLastDream: 0,
          questionsSinceLastDream: 0,
          memoryChangesSinceLastDream: 0,
          totalRuns: state.totalRuns + 1,
          lastReportSummary: runRecord.summary,
          lastMemoryMdLines: memoryMd.lineCount,
          lastWikiPages: wikiPagesCompiled,
          lastModel: runRecord.model,
          lastEstimatedTokens: runRecord.estimatedTotalTokens,
          lastSemanticQueueCount: semanticQueue.length,
          lastSemanticQueue: semanticQueue,
          ...(nextLastScannedId ? { lastScannedId: nextLastScannedId } : {}),
        };
        delete nextState.inFlightSince;
        if (stage === 'agent') {
          nextState = applyAgentDreamSuccess(nextState, ranAt, now);
        }
        await saveDreamAuditRun(this.vault.root, auditDetail);
        await saveDreamState(this.vault.root, nextState);
        await appendDreamHistory(this.vault.root, runRecord);

        if (snapshot) {
          await cleanupDreamSnapshot(snapshot);
          snapshot = undefined;
        }

        if (enableGitCommit) {
          gitCommitHash = await commitDreamChangesIfGitRepo(this.vault.root, {
            scannedMemories: batch.length,
            normalizedDates,
            mergesApplied,
            expiredArchived,
            wikiPagesCount: wikiPagesCompiled.length,
          });
        }
      }

      return {
        ...(persistedRunId ? { runId: persistedRunId } : {}),
        ranAt,
        dryRun,
        skipped: false,
        stage,
        scannedMemories: batch.length,
        normalizedDates,
        duplicatePairsFound: duplicates.length,
        mergesApplied,
        conflictsDetected: conflicts.length,
        memoryMdPath: paths.memoryMdFile,
        memoryMdLines: memoryMd.lineCount,
        wikiPagesCompiled,
        actions,
        semanticQueue,
        summary,
        durationMs,
        llmEnhanced,
        ...(llmModel ? { llmModel } : {}),
        ...(llmError ? { llmError } : {}),
        ...(observedActiveLock ? { activeLock: observedActiveLock } : {}),
        ...(grantedLeaseLockId ? { leaseLockId: grantedLeaseLockId } : {}),
        batchCapped,
        maxBatchSize,
        expiredArchived,
        needsReviewPrioritized,
        ...(validation ? { validation } : {}),
        rolledBack: false,
        ...(gitCommitHash ? { gitCommitHash } : {}),
      };
    } catch (err) {
      if (snapshot) {
        await restoreDreamSnapshot(snapshot).catch(() => undefined);
        await cleanupDreamSnapshot(snapshot).catch(() => undefined);
        snapshot = undefined;
      }
      throw err;
    } finally {
      if (releaseLockOnExit && acquiredLockId) {
        await releaseDreamLock(this.vault.root, { lockId: acquiredLockId }).catch(
          () => undefined
        );
      }
    }
  }

  private gatherDateCandidates(
    entries: MemoryEntry[],
    fallbackAnchor: string
  ): DateCandidate[] {
    const results: DateCandidate[] = [];
    for (const entry of entries) {
      // Hard verbatim barrier: NEVER run relative date normalization on immutable memories
      if (isImmutableBodyMemory(entry)) {
        continue;
      }
      const anchor = entry.recordedAt ?? entry.createdAt ?? fallbackAnchor;
      const normalized = normalizeRelativeDates(entry.content, anchor, {
        protectedStrings: entry.anchors,
        entry,
      });
      if (normalized.changed) {
        results.push({
          entry,
          normalizedContent: normalized.content,
          replacements: normalized.replacements,
        });
      }
    }
    return results;
  }
}

/** Convenience one-shot helper to run AutoDream consolidation on a vault path. */
export async function runDream(
  vaultPath: string,
  options?: DreamOptions & {
    similarityFinder?: SimilarityFinder;
    onMemoryUpdated?: (entry: MemoryEntry) => Promise<void> | void;
    postDreamHook?: (ctx: {
      vaultRoot: string;
      touchedFiles: string[];
    }) => Promise<void> | void;
    fetchImpl?: typeof fetch;
  }
): Promise<DreamReport> {
  const engine = new DreamEngine({
    vault: vaultPath,
    similarityFinder: options?.similarityFinder,
    onMemoryUpdated: options?.onMemoryUpdated,
    postDreamHook: options?.postDreamHook,
    fetchImpl: options?.fetchImpl,
  });
  return engine.run(options);
}
