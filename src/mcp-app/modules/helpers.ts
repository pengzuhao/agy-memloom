/**
 * Exported Pure Helpers & Stateless HTML Renderers (`src/mcp-app/modules/helpers.ts`).
 *
 * Unit-tested directly in `tests/mcp-app.test.ts` and `tests/ui-unification.test.ts`.
 */

import type { DreamReport, UiLanguage } from '../../types.js';
import { t, type I18nKey } from '../i18n.js';
import { escapeAttr, escapeHtml, formatRelativeTime } from '../markdown.js';
import type {
  AppInboxItem,
  AppView,
  AutoDreamConfigLike,
  DreamAuditChangeItemLike,
  DreamAuditChangeKind,
  DreamAuditRunDetailLike,
  DreamCircuitStatus,
  DreamLockLike,
  DreamRunRecordLike,
  DreamStateSummary,
  FeatureSwitchName,
  FeatureSwitchesStatus,
  InboxBucket,
  InboxRecTab,
  InboxRecommendation,
  VaultHealthStats,
} from '../types.js';

export const HIGH_CONFIDENCE_DUPLICATE_THRESHOLD = 0.75;
export const DEFAULT_APP_VIEW: AppView = 'memories';

function buttonHtml(attrs: string, body: string, cls = 'ml-btn-sm'): string {
  return `<button type="button" class="ml-btn${cls ? ` ${cls}` : ''}" ${attrs}>${body}</button>`;
}

/** Only treat a similarity hint as a duplicate warning when confidence >= 75%. */
export function hasHighConfidenceSimilar(item: Pick<AppInboxItem, 'similar'>): boolean {
  return Boolean(item.similar && item.similar.similarity >= HIGH_CONFIDENCE_DUPLICATE_THRESHOLD);
}

/** Resolve an inbox item's smart bucket with safe fallback for older server payloads. */
export function resolveInboxBucket(item: Pick<AppInboxItem, 'bucket' | 'similar'>): InboxBucket {
  if (item.bucket === 'recommended' || item.bucket === 'duplicate' || item.bucket === 'chatter') {
    return item.bucket;
  }
  if (hasHighConfidenceSimilar(item)) return 'duplicate';
  return 'recommended';
}

/** Count items across the 3 smart inbox buckets + total. */
export function countInboxBuckets(
  items: Array<Pick<AppInboxItem, 'bucket' | 'similar'>>
): { all: number; recommended: number; duplicate: number; chatter: number } {
  const counts = { all: items.length, recommended: 0, duplicate: 0, chatter: 0 };
  for (const item of items) {
    counts[resolveInboxBucket(item)]++;
  }
  return counts;
}

/**
 * Return visible Inbox bucket filter pills while hiding all empty (0) buckets.
 * Returns an empty array when <= 1 non-empty bucket exists (avoiding redundant "All (31)" + "Recommended (31)").
 */
export function getVisibleInboxBuckets(counts: {
  all: number;
  recommended: number;
  duplicate: number;
  chatter: number;
}): Array<'all' | InboxBucket> {
  const nonEmpty: InboxBucket[] = [];
  if (counts.recommended > 0) nonEmpty.push('recommended');
  if (counts.duplicate > 0) nonEmpty.push('duplicate');
  if (counts.chatter > 0) nonEmpty.push('chatter');
  if (nonEmpty.length <= 1) return [];
  return ['all', ...nonEmpty];
}

/** Resolve targets for the Inbox subbar "Approve Recommended (N)" and "Cancel All (N)" actions. */
export function getInboxQuickActionTargets<T extends Pick<AppInboxItem, 'bucket' | 'similar'>>(
  items: T[],
  activeBucket: 'all' | InboxBucket
): { approveTargets: T[]; cancelTargets: T[] } {
  const visible = filterInboxByBucket(items, activeBucket);
  if (activeBucket === 'all') {
    const recommended = items.filter((i) => resolveInboxBucket(i) === 'recommended');
    return {
      approveTargets: recommended.length > 0 ? recommended : visible,
      cancelTargets: visible,
    };
  }
  return {
    approveTargets: visible,
    cancelTargets: visible,
  };
}

/** Build the `app_save_wiki_doc` tool arguments for either `MEMORY.md` or a `wiki/<slug>.md` page. */
export function buildSaveWikiDocArgs(
  activeWikiTab: 'memory-md' | string,
  content: string
): { target: 'memory-md' | 'wiki'; slug?: string; content: string } {
  if (activeWikiTab === 'memory-md') {
    return { target: 'memory-md', content };
  }
  return { target: 'wiki', slug: activeWikiTab, content };
}

/* ============================================================================
 * v0.6 Smart Inbox Recommendation Helpers (Mutually Exclusive Keep vs Discard)
 * ============================================================================ */

/** Resolve mutually exclusive recommendation ('keep' | 'discard') for an inbox item. */
export function resolveInboxRecommendation(
  item: Pick<AppInboxItem, 'triage' | 'bucket' | 'similar'>
): InboxRecommendation {
  if (item.triage?.recommendation === 'keep' || item.triage?.recommendation === 'discard') {
    return item.triage.recommendation;
  }
  const bucket = resolveInboxBucket(item);
  return bucket === 'recommended' ? 'keep' : 'discard';
}

/** Resolve integer 0–100 retention-value score for an inbox item (higher = more worth keeping). */
export function resolveInboxScore(
  item: Pick<AppInboxItem, 'triage' | 'confidence' | 'similar'>
): number {
  if (item.triage) {
    if (typeof item.triage.keepScore === 'number' && Number.isFinite(item.triage.keepScore)) {
      return Math.max(0, Math.min(100, Math.round(item.triage.keepScore)));
    }
    if (typeof item.triage.score === 'number' && Number.isFinite(item.triage.score)) {
      const raw = Math.max(0, Math.min(100, Math.round(item.triage.score)));
      return item.triage.recommendation === 'discard' ? 100 - raw : raw;
    }
  }
  if (hasHighConfidenceSimilar(item) && item.similar) {
    return Math.max(5, Math.min(45, 100 - Math.round(item.similar.similarity * 100)));
  }
  return Math.max(0, Math.min(100, Math.round((item.confidence ?? 0.6) * 100)));
}

/** Count mutually exclusive keep/discard recommendations plus total. */
export function countInboxRecommendations(
  items: Array<Pick<AppInboxItem, 'triage' | 'bucket' | 'similar'>>
): { all: number; keep: number; discard: number } {
  const counts = { all: items.length, keep: 0, discard: 0 };
  for (const item of items) {
    if (resolveInboxRecommendation(item) === 'keep') counts.keep++;
    else counts.discard++;
  }
  return counts;
}

/** Pick default Inbox recommendation tab: 'keep' when keep > 0, else 'discard' when discard > 0, else 'all'. */
export function getDefaultInboxRecTab(
  items: Array<Pick<AppInboxItem, 'triage' | 'bucket' | 'similar'>>
): InboxRecTab {
  const counts = countInboxRecommendations(items);
  if (counts.keep > 0) return 'keep';
  if (counts.discard > 0) return 'discard';
  return 'all';
}

/** Filter inbox items by mutually exclusive tab and sort descending by score (100 -> 0). */
export function filterAndSortInboxByRecTab<
  T extends Pick<AppInboxItem, 'id' | 'triage' | 'bucket' | 'similar' | 'confidence'>
>(items: T[], tab: InboxRecTab): T[] {
  const filtered =
    tab === 'all'
      ? items.slice()
      : items.filter((item) => resolveInboxRecommendation(item) === tab);
  return filtered.sort((a, b) => {
    const diff = resolveInboxScore(b) - resolveInboxScore(a);
    if (diff !== 0) return diff;
    return a.id.localeCompare(b.id);
  });
}

/**
 * Resolve strictly mutually exclusive bulk action targets for "Keep Rec / Keep Selected"
 * and "Cancel Rec / Cancel Selected" (NEVER mixing keep and discard items!).
 */
export function resolveInboxBulkActionTargets<
  T extends Pick<AppInboxItem, 'id' | 'triage' | 'bucket' | 'similar' | 'confidence'>
>(
  items: T[],
  tab: InboxRecTab,
  selectedIds: ReadonlySet<string>
): {
  keepTargets: T[];
  discardTargets: T[];
  keepIsSelection: boolean;
  discardIsSelection: boolean;
  visibleSelectedCount: number;
} {
  const visible = filterAndSortInboxByRecTab(items, tab);
  const visibleSelected = visible.filter((item) => selectedIds.has(item.id));
  const hasSelection = visibleSelected.length > 0;
  const keepItems = filterAndSortInboxByRecTab(items, 'keep');
  const discardItems = filterAndSortInboxByRecTab(items, 'discard');

  return {
    keepTargets: hasSelection ? visibleSelected : keepItems,
    discardTargets: hasSelection ? visibleSelected : discardItems,
    keepIsSelection: hasSelection,
    discardIsSelection: hasSelection,
    visibleSelectedCount: visibleSelected.length,
  };
}

/** Toggle select-all across currently visible inbox items without mutating other tabs' selections unexpectedly. */
export function toggleInboxSelectAllInTab(
  visibleIds: string[],
  selectedIds: Set<string>
): boolean {
  if (visibleIds.length === 0) return false;
  const allChecked = visibleIds.every((id) => selectedIds.has(id));
  if (allChecked) {
    for (const id of visibleIds) selectedIds.delete(id);
    return false;
  }
  for (const id of visibleIds) selectedIds.add(id);
  return true;
}

/** Render the centered Craft empty-state card when Inbox has 0 pending items (NO dead subbar!). */
export function renderInboxEmptyStateHtml(lang: UiLanguage, ingestBusy = false): string {
  const dis = ingestBusy ? ' disabled' : '';
  return `<div class="ml-inbox-empty-wrap"><div class="ml-inbox-empty-card"><div class="ml-inbox-empty-icon" aria-hidden="true">✓</div><h3>${escapeHtml(
    t(lang, 'inbox.emptyTitle')
  )}</h3><p>${escapeHtml(t(lang, 'inbox.emptyDescCraft'))}</p><div class="ml-inbox-empty-actions"><button type="button" class="ml-btn ml-btn-primary ml-btn-sm" data-ingest="antigravity"${dis}>${escapeHtml(
    t(lang, ingestBusy ? 'inbox.scanning' : 'inbox.scanLatestChat')
  )}</button><button type="button" class="ml-btn ml-btn-sm" data-import-sub="add">${escapeHtml(
    t(lang, 'import.goAddBtn')
  )}</button></div></div></div>`;
}

/* ============================================================================
 * v0.7 AutoDream Report Card & Observational Memory Pure Helpers
 * ============================================================================ */

/** Format elapsed seconds/minutes for an active Dream lock lease. */
export function formatLockElapsed(acquiredAt: string): string {
  const startMs = Date.parse(acquiredAt);
  if (!Number.isFinite(startMs)) return '0s';
  const secs = Math.max(0, Math.floor((Date.now() - startMs) / 1000));
  if (secs < 60) return `${secs}s`;
  const mins = Math.floor(secs / 60);
  const rem = secs % 60;
  return `${mins}m ${rem}s`;
}

/** Shared Dream lock status banner rendered on Memories, Wiki, and Organize views. */
export function renderDreamLockBannerHtml(
  lock: DreamLockLike | null,
  lang: UiLanguage,
  unlockConfirm = false,
  unlockBusy = false
): string {
  if (!lock) return '';
  const modeLabel = t(
    lang,
    lock.mode === 'helium' || lock.mode === 'agent'
      ? 'dream.lockedMode.helium'
      : 'dream.lockedMode.rule'
  );
  const dis = unlockBusy ? ' disabled' : '';
  const actionsHtml = unlockConfirm
    ? `${buttonHtml('data-cancel-unlock-dream="1"', escapeHtml(t(lang, 'detail.cancel')))}${buttonHtml(
        `data-force-unlock-dream="1"${dis}`,
        escapeHtml(t(lang, 'dream.forceUnlockConfirmBtn')),
        'ml-btn-danger ml-btn-sm'
      )}`
    : buttonHtml(
        `data-force-unlock-dream="1"${dis}`,
        escapeHtml(t(lang, 'dream.forceUnlockBtn')),
        'ml-btn-ghost ml-btn-sm'
      );

  return `<div class="ml-subbar ml-dream-lock-banner" style="background:var(--accent-soft, var(--bg2));border-bottom-color:var(--b1);min-height:38px;"><span style="display:inline-flex;align-items:center;gap:8px;font-size:12px;font-weight:500;"><span class="ml-spinner" style="width:12px;height:12px;border-width:2px;" aria-hidden="true"></span><span>${escapeHtml(
    t(lang, 'dream.lockedBanner', {
      mode: modeLabel,
      elapsed: formatLockElapsed(lock.acquiredAt),
    })
  )}</span></span><div class="ml-action-bar">${actionsHtml}</div></div>`;
}

/** Format compact Dream cadence pill text for the Wiki subbar (legacy helper). */
export function formatDreamCadenceLabel(
  dreamState: DreamStateSummary | null | undefined,
  lang: UiLanguage,
  nowMs?: number
): string {
  if (!dreamState?.lastDreamAt) {
    return t(lang, 'dream.cadenceNever');
  }
  return t(lang, 'dream.cadenceRan', {
    time: formatRelativeTime(dreamState.lastDreamAt, lang, nowMs),
    sessions: dreamState.sessionsSinceLastDream ?? 0,
    minSessions: dreamState.minSessionsSinceLast ?? 5,
  });
}

/** Format compact token counts (e.g. 0 -> "0", 4200 -> "4.2k", 12500 -> "13k"). */
export function formatCompactTokens(tokens: number | undefined): string {
  if (!tokens || !Number.isFinite(tokens) || tokens <= 0) return '0';
  if (tokens >= 1000) {
    const k = tokens / 1000;
    return `${k >= 10 ? Math.round(k) : Number(k.toFixed(1))}k`;
  }
  return String(Math.round(tokens));
}

/** Format live two-stage AutoDream progress (Stage 1 cooldown/days + Stage 2 queue/weekly quota). */
export function formatAutoDreamProgressLabel(
  dreamState: DreamStateSummary | null | undefined,
  autoDreamConfig: AutoDreamConfigLike | null | undefined,
  lang: UiLanguage,
  nowMs: number = Date.now(),
  circuit?: DreamCircuitStatus | null
): string {
  const ruleMinHours = autoDreamConfig?.rule?.minCooldownHours ?? 12;
  const ruleMinDays = autoDreamConfig?.rule?.minDaysSinceLast ?? 3;
  const agentMinHours = autoDreamConfig?.agent?.minCooldownHours ?? 24;
  const agentMinQueue = autoDreamConfig?.agent?.minSemanticItems ?? 5;
  const maxRuns = autoDreamConfig?.agent?.maxRunsPerWeek ?? circuit?.maxRunsPerWeek ?? 7;
  const runs = Math.max(0, circuit?.runsInLast7Days ?? 0);
  const queue = Math.max(
    0,
    circuit?.lastSemanticQueueCount ?? dreamState?.lastSemanticQueueCount ?? 0
  );

  const lastRuleIso =
    dreamState?.lastRuleDreamAt ?? circuit?.lastRuleDreamAt ?? dreamState?.lastDreamAt ?? null;
  if (!lastRuleIso) {
    return t(lang, 'dream.progressTwoStageNever', {
      ruleMinHours,
      ruleMinDays,
      queue,
      agentMinQueue,
      runs,
      maxRuns,
    });
  }

  const ts = Date.parse(lastRuleIso);
  const elapsedHours = Number.isFinite(ts) ? Math.max(0, (nowMs - ts) / 3_600_000) : 0;
  const ruleHours =
    elapsedHours < 10
      ? elapsedHours.toFixed(1).replace(/\.0$/, '')
      : String(Math.floor(elapsedHours));
  const elapsedDays = elapsedHours / 24;
  const ruleDays =
    elapsedDays < 10
      ? elapsedDays.toFixed(1).replace(/\.0$/, '')
      : String(Math.floor(elapsedDays));

  return t(lang, 'dream.progressTwoStage', {
    ruleHours,
    ruleMinHours,
    ruleDays,
    ruleMinDays,
    agentMinHours,
    queue,
    agentMinQueue,
    runs,
    maxRuns,
  });
}

/** Render compact Dream History & Token Usage card for the Wiki Dream area. */
export function renderDreamHistoryCardHtml(
  history: DreamRunRecordLike[],
  lang: UiLanguage,
  collapsed = false,
  nowMs?: number
): string {
  if (!Array.isArray(history) || history.length === 0) return '';
  const visible = history.slice(0, 8);
  const toggleLabel = t(lang, collapsed ? 'dream.historyShow' : 'dream.historyHide');

  return `<div class="ml-dream-history-card" id="ml-dream-history-card"><div class="ml-dream-history-head"><span class="ml-dream-history-title">${escapeHtml(
    t(lang, 'dream.historyTitle', { count: visible.length })
  )}</span><button type="button" class="ml-btn ml-btn-ghost ml-btn-sm" data-toggle-dream-history="1">${escapeHtml(toggleLabel)}</button></div>${
    collapsed
      ? ''
      : `<div class="ml-dream-history-list">${visible
          .map((rec) => {
            const modeKey =
              rec.mode === 'helium'
                ? 'dream.historyMode.helium'
                : rec.mode === 'llm'
                  ? 'dream.historyMode.llm'
                  : 'dream.historyMode.rule';
            const modeBadgeClass =
              rec.mode === 'helium' || rec.mode === 'llm' ? 'ml-badge is-info' : 'ml-tag';
            const triggerKey =
              rec.trigger === 'auto' ? 'dream.historyTrigger.auto' : 'dream.historyTrigger.manual';
            const tokText =
              rec.mode === 'rule' || !rec.estimatedTotalTokens || rec.estimatedTotalTokens <= 0
                ? t(lang, 'dream.historyTokensZero')
                : t(lang, 'dream.historyTokensEst', {
                    tokens: formatCompactTokens(rec.estimatedTotalTokens),
                  });
            const tokTitle =
              rec.estimatedTotalTokens > 0
                ? `${rec.model || rec.mode} · in ${rec.estimatedInputTokens} / out ${rec.estimatedOutputTokens} · ${rec.toolCalls} calls`
                : `${rec.model || 'local-rules'}`;
            const countsText = t(lang, 'dream.historyCounts', {
              merged: rec.mergedCount ?? 0,
              superseded: rec.supersededCount ?? 0,
              archived: rec.archivedCount ?? 0,
              cleaned: rec.titlesCleanedCount ?? 0,
            });
            const timeLabel = formatRelativeTime(rec.ranAt, lang, nowMs);
            const localizedSummary = rec.summary?.trim()
              ? localizeDreamSummary(rec.summary.trim(), lang)
              : '';
            return `<div class="ml-dream-history-row"><div class="ml-dream-history-meta"><div class="ml-dream-history-left"><span>${escapeHtml(timeLabel)}</span><span class="${modeBadgeClass}">${escapeHtml(t(lang, modeKey))}</span><span class="ml-tag">${escapeHtml(t(lang, triggerKey))}</span><span>${escapeHtml(countsText)}</span></div><div class="ml-dream-history-right"><span class="ml-dream-tok-pill" title="${escapeAttr(tokTitle)}">${escapeHtml(tokText)}</span></div></div>${
              localizedSummary
                ? `<div class="ml-dream-history-summary" title="${escapeAttr(localizedSummary)}">${escapeHtml(localizedSummary)}</div>`
                : ''
            }</div>`;
          })
          .join('')}</div>`
  }</div>`;
}

/** Localize Dream consolidation summary sentences cleanly when rendering in Chinese. */
export function localizeDreamSummary(
  summary: string | undefined,
  lang: UiLanguage
): string {
  const raw = summary?.trim() ?? '';
  if (!raw || lang !== 'zh') return raw;

  const fullMatch = raw.match(
    /^(\[dry-run\]\s*)?Scanned\s+(\d+)\s+(?:active\s+)?memories(?:\s+\((\d+)\s+active,\s*(\d+)\s+inbox\))?(?:\s+\[batch cap\s+(\d+)\])?:\s*(\d+)\s+date\(s\)\s+normalized,\s*(\d+)\s+duplicate pair\(s\)\s*\((\d+)\s+merged\),\s*(\d+)\s+conflict\(s\),\s*(\d+)\s+expired archived,\s*MEMORY\.md\s+(\d+)\s+lines,\s*(\d+)\s+wiki page\(s\)\s+compiled\.?$/i
  );
  if (fullMatch) {
    const [, dryPrefix, total, active, inbox, cap, dates, dupes, merged, conflicts, expired, lines, wikiPages] = fullMatch;
    const prefix = dryPrefix ? '【预演】' : '';
    const scopePart =
      active !== undefined && inbox !== undefined
        ? `${total} 条记忆（${active} 活跃、${inbox} 待审）`
        : `${total} 条活跃记忆`;
    const capPart = cap ? `（批次上限 ${cap}）` : '';
    return `${prefix}已扫描 ${scopePart}${capPart}：规范化 ${dates} 处日期，发现 ${dupes} 组重复（已合并 ${merged}），${conflicts} 处冲突候选，归档过期 ${expired} 条，MEMORY.md 共 ${lines} 行，编译 ${wikiPages} 个主题页。`;
  }

  return localizeDreamReason(raw, lang);
}

/** Localize common English Dream audit reasons cleanly when rendering in Chinese. */
export function localizeDreamReason(
  reason: string | undefined,
  lang: UiLanguage
): string {
  const raw = reason?.trim() ?? '';
  if (!raw || lang !== 'zh') return raw;

  const wikiMatch = raw.match(/^Compiled wiki page\s+(.+?)\s*\((\d+)\s+memories\)$/i);
  if (wikiMatch) {
    return `已编译主题页 ${wikiMatch[1]}（${wikiMatch[2]} 条记忆）`;
  }
  const opsMatch = raw.match(/^Compiled ops index\s+(.+?)\s*\((\d+)\s+verified postmortems\/rules\)$/i);
  if (opsMatch) {
    return `已编译运维索引 ${opsMatch[1]}（${opsMatch[2]} 条已验证复盘/规则）`;
  }
  const dedupMatch = raw.match(
    /^Deduplicated\s+"(.+?)"\s+into\s+"(.+?)"\s*\(archived redundant duplicate,\s*similarity\s+([0-9.]+)\)$/i
  );
  if (dedupMatch) {
    return `已将「${dedupMatch[1]}」去重合并至「${dedupMatch[2]}」（归档冗余重复项，相似度 ${dedupMatch[3]}）`;
  }
  const nearDupMatch = raw.match(
    /^Near-duplicate pair detected:\s+"(.+?)"\s*->\s*"(.+?)"\s*\(similarity\s+([0-9.]+)\)$/i
  );
  if (nearDupMatch) {
    return `检测到近重复对：「${nearDupMatch[1]}」→「${nearDupMatch[2]}」（相似度 ${nearDupMatch[3]}）`;
  }
  const dateNormMatch = raw.match(/^Normalized relative date/i);
  if (dateNormMatch) {
    return raw.replace(/^Normalized relative date/i, '已规范化相对日期');
  }
  return formatReviewReason(raw, lang);
}

/** Humanize internal hygiene `reviewReason` codes into clear localized descriptions. */
export function formatReviewReason(
  reason: string | undefined,
  lang: UiLanguage
): string {
  const trimmed = reason?.trim() ?? '';
  if (!trimmed) return '';
  const normalized = trimmed.toLowerCase();
  if (
    normalized === 'truncated-content; dead-file-link' ||
    normalized === 'dead-file-link; truncated-content'
  ) {
    return t(lang, 'review.reason.truncatedAndDeadLink');
  }
  if (normalized === 'dead-file-link') {
    return t(lang, 'review.reason.deadFileLink');
  }
  if (normalized === 'truncated-content') {
    return t(lang, 'review.reason.truncatedContent');
  }
  return trimmed;
}

/** Render the dismissible AutoDream consolidation report card (dry-run preview or applied summary). */
export function renderDreamReportCardHtml(
  report: DreamReport,
  lang: UiLanguage,
  busy = false,
  heliumNotice?: string | null,
  titleById?: ReadonlyMap<string, string>
): string {
  const dis = busy ? ' disabled' : '';
  const dates = report.actions.filter((a) => a.type === 'normalize_date');
  const dupes = report.actions.filter((a) => a.type === 'merge_duplicate');
  const conflicts = report.actions.filter((a) => a.type === 'flag_conflict');
  const expired = report.actions.filter((a) => a.type === 'archive_expired');
  const semanticQueue = report.semanticQueue ?? [];
  const hasFindings =
    dates.length > 0 ||
    dupes.length > 0 ||
    conflicts.length > 0 ||
    expired.length > 0 ||
    semanticQueue.length > 0;
  const engineBadgeHtml = report.llmEnhanced
    ? `<span class="ml-badge is-info">${escapeHtml(
        t(lang, 'dream.engineLlm', { model: report.llmModel || 'LLM' })
      )}</span>`
    : `<span class="ml-tag">${escapeHtml(t(lang, 'dream.engineLocal'))}</span>`;
  const llmFallbackHtml = report.llmError?.trim()
    ? `<div class="ml-dream-fallback-notice">${escapeHtml(
        t(lang, 'dream.llmFallbackNotice', { error: report.llmError.trim() })
      )}</div>`
    : '';
  const rolledBackHtml = report.rolledBack
    ? `<div class="ml-dream-fallback-notice" style="color:var(--status-danger);">${escapeHtml(
        t(lang, 'dream.rolledBackNotice', {
          reason: report.rollbackReason?.trim() || 'validation failed',
        })
      )}</div>`
    : '';
  const heliumInlineHtml = heliumNotice?.trim()
    ? `<div class="ml-dream-helium-inline" role="status"><span>${escapeHtml(heliumNotice.trim())}</span></div>`
    : '';

  return `<div class="ml-dream-report-card" id="ml-dream-report-card"><div class="ml-dream-report-head"><div><div class="ml-dream-report-title-row"><span style="font-weight:600;font-size:13px;color:var(--t1);">${escapeHtml(
    t(lang, report.dryRun ? 'org.dryRunTitle' : 'dream.cardDoneTitle')
  )}</span>${engineBadgeHtml}</div><div style="font-size:12px;color:var(--t2);margin-top:2px;">${escapeHtml(
    t(lang, 'dream.summary', {
      scanned: report.scannedMemories,
      dates: report.normalizedDates,
      dupes: report.duplicatePairsFound,
      merged: report.mergesApplied,
      conflicts: report.conflictsDetected,
      lines: report.memoryMdLines,
    })
  )}</div>${llmFallbackHtml}${rolledBackHtml}</div><div class="ml-action-bar">${
    report.duplicatePairsFound > 0 && report.mergesApplied === 0
      ? `<button type="button" class="ml-btn ml-btn-primary ml-btn-sm" data-run-dream="merge"${dis}>${escapeHtml(t(lang, 'dream.applyMerge'))}</button>`
      : ''
  }<button type="button" class="ml-btn ml-btn-ghost ml-btn-sm" data-dismiss-dream-report="1" aria-label="${escapeAttr(t(lang, 'dream.dismissReport'))}">×</button></div></div>${heliumInlineHtml}${
    !hasFindings
      ? `<div style="font-size:12px;color:var(--t3);">${escapeHtml(t(lang, 'dream.noFindings'))}</div>`
      : ''
  }${
    conflicts.length > 0
      ? `<div class="ml-dream-section"><div class="ml-dream-section-title" style="color:var(--status-warn);">${escapeHtml(
          t(lang, 'dream.sectionConflicts', { count: conflicts.length })
        )}</div>${conflicts
          .slice(0, 6)
          .map(
            (c) => `<div class="ml-dream-row"><span>${escapeHtml(c.description)}</span><div style="display:flex;gap:4px;">${c.memoryIds
              .map(
                (mid, idx) => `<button type="button" class="ml-btn ml-btn-sm" data-wiki-select-memory="${escapeAttr(mid)}">${escapeHtml(t(lang, 'dream.inspect', { idx: idx + 1 }))}</button>`
              )
              .join('')}</div></div>`
          )
          .join('')}</div>`
      : ''
  }${
    dupes.length > 0
      ? `<div class="ml-dream-section"><div class="ml-dream-section-title">${escapeHtml(
          t(lang, 'dream.sectionDupes', { count: dupes.length })
        )}</div>${dupes
          .slice(0, 6)
          .map(
            (d) => `<div class="ml-dream-row"><span>${escapeHtml(d.description)}</span>${
              d.memoryIds[0]
                ? `<button type="button" class="ml-btn ml-btn-ghost ml-btn-sm" data-wiki-select-memory="${escapeAttr(d.memoryIds[0])}">${escapeHtml(t(lang, 'dream.open'))}</button>`
                : ''
            }</div>`
          )
          .join('')}</div>`
      : ''
  }${
    dates.length > 0
      ? `<div class="ml-dream-section"><div class="ml-dream-section-title">${escapeHtml(
          t(lang, 'dream.sectionDates', { count: dates.length })
        )}</div>${dates
          .slice(0, 6)
          .map(
            (d) => `<div class="ml-dream-row"><span>${escapeHtml(d.description)}</span>${
              d.memoryIds[0]
                ? `<button type="button" class="ml-btn ml-btn-ghost ml-btn-sm" data-wiki-select-memory="${escapeAttr(d.memoryIds[0])}">${escapeHtml(t(lang, 'dream.open'))}</button>`
                : ''
            }</div>`
          )
          .join('')}</div>`
      : ''
  }${
    expired.length > 0
      ? `<div class="ml-dream-section"><div class="ml-dream-section-title">${escapeHtml(
          t(lang, 'dream.sectionExpired', { count: expired.length })
        )}</div>${expired
          .slice(0, 6)
          .map(
            (e) => `<div class="ml-dream-row"><span>${escapeHtml(e.description)}</span>${
              e.memoryIds[0]
                ? `<button type="button" class="ml-btn ml-btn-ghost ml-btn-sm" data-wiki-select-memory="${escapeAttr(e.memoryIds[0])}">${escapeHtml(t(lang, 'dream.open'))}</button>`
                : ''
            }</div>`
          )
          .join('')}</div>`
      : ''
  }${
    semanticQueue.length > 0
      ? `<div class="ml-dream-section"><div class="ml-dream-section-title">${escapeHtml(
          t(lang, 'dream.sectionSemanticQueue', { count: semanticQueue.length })
        )}</div>${semanticQueue
          .slice(0, 6)
          .map((sq) => {
            const kindKey = `dream.sqKind.${sq.kind}` as I18nKey;
            const kindCls =
              sq.kind === 'semantic_conflict'
                ? 'is-danger'
                : sq.kind === 'needs_review'
                  ? 'is-warn'
                  : sq.kind === 'semantic_duplicate'
                    ? 'is-blue'
                    : 'is-purple';
            const resolvedTitles = sq.memoryIds
              .map((mid, idx) => sq.titles?.[idx]?.trim() || titleById?.get(mid)?.trim() || `#${mid}`)
              .filter(Boolean);
            const titleText = resolvedTitles.join(' ↔ ');
            const displayReason = formatReviewReason(sq.reason, lang);
            const buttonsHtml =
              sq.memoryIds.length > 1
                ? `<div style="display:flex;gap:4px;flex-shrink:0;">${sq.memoryIds
                    .map(
                      (mid, idx) =>
                        `<button type="button" class="ml-btn ml-btn-ghost ml-btn-sm" data-wiki-select-memory="${escapeAttr(mid)}">${escapeHtml(t(lang, 'dream.inspect', { idx: idx + 1 }))}</button>`
                    )
                    .join('')}</div>`
                : sq.memoryIds[0]
                  ? `<button type="button" class="ml-btn ml-btn-ghost ml-btn-sm" style="flex-shrink:0;" data-wiki-select-memory="${escapeAttr(sq.memoryIds[0])}">${escapeHtml(t(lang, 'dream.open'))}</button>`
                  : '';
            return `<div class="ml-dream-row"><div class="ml-dream-row-main"><div class="ml-dream-sq-head"><span class="ml-org-tag ${kindCls}">${escapeHtml(t(lang, kindKey))}</span>${
              sq.scope ? `<span class="ml-org-tag is-muted">${escapeHtml(sq.scope)}</span>` : ''
            }<span class="ml-dream-sq-title">${escapeHtml(titleText)}</span></div><div class="ml-dream-sq-reason">${escapeHtml(displayReason)}</div></div>${buttonsHtml}</div>`;
          })
          .join('')}${
          semanticQueue.length > 6
            ? `<div class="ml-dream-sq-more">${escapeHtml(
                t(lang, 'dream.sqMoreHint', {
                  shown: 6,
                  total: semanticQueue.length,
                })
              )}</div>`
            : ''
        }</div>`
      : ''
  }</div>`;
}

/**
 * Render unified Health Watermarks & Dream Circuit Breaker strip (used in Organize & Settings).
 * Pure and unit-testable.
 */
export function renderHealthAndCircuitStripHtml(opts: {
  health: VaultHealthStats | null | undefined;
  circuit: DreamCircuitStatus | null | undefined;
  zeroTokenMode: boolean;
  maxIndexLines?: number;
  maxIndexBytes?: number;
  pinnedCountFallback?: number;
  lang: UiLanguage;
  resetBusy?: boolean;
  nowMs?: number;
}): string {
  const {
    health,
    circuit,
    zeroTokenMode,
    maxIndexLines = 200,
    maxIndexBytes = 4608,
    pinnedCountFallback,
    lang,
    resetBusy = false,
    nowMs = Date.now(),
  } = opts;
  if (!health && !circuit) return '';

  const zeroBannerHtml = zeroTokenMode
    ? `<div class="ml-banner ml-banner-info" style="margin:0;"><span>${escapeHtml(
        t(lang, 'switches.zeroTokenBanner')
      )}</span></div>`
    : '';

  let healthGridHtml = '';
  if (health) {
    const mdLines = health.memoryMdLines ?? 0;
    const mdBytes = health.memoryMdBytes ?? 0;
    const lineRatio = maxIndexLines > 0 ? mdLines / maxIndexLines : 0;
    const byteRatio = maxIndexBytes > 0 ? mdBytes / maxIndexBytes : 0;
    const capPct = Math.min(100, Math.round(Math.max(lineRatio, byteRatio) * 100));
    const capCls = capPct >= 100 ? 'is-danger' : capPct >= 85 ? 'is-warn' : '';

    const zeroHitPct = Math.round((health.zeroHit30dRatio ?? 0) * 100);
    const zeroHitCls = zeroHitPct >= 70 ? 'is-warn' : '';
    const prefetchPct = Math.round((health.prefetchExpansionRatio ?? 0) * 100);
    const pinnedDisplay =
      typeof pinnedCountFallback === 'number'
        ? pinnedCountFallback
        : (health.decayExemptCount ?? 0);

    healthGridHtml = `<div class="ml-health-grid"><div class="ml-health-card"><div class="ml-health-label"><span>${escapeHtml(
      t(lang, 'health.memoryMdCap')
    )}</span><span>${capPct}%</span></div><div class="ml-health-val">${escapeHtml(
      t(lang, 'health.memoryMdVal', {
        lines: mdLines,
        maxLines: maxIndexLines,
        kb: formatKbCompact(mdBytes),
        maxKb: formatKbCompact(maxIndexBytes),
      })
    )}</div><div class="ml-health-bar-track"><div class="ml-health-bar-fill ${capCls}" style="width:${capPct}%;"></div></div></div><div class="ml-health-card"><div class="ml-health-label"><span>${escapeHtml(
      t(lang, 'health.zeroHit30d')
    )}</span></div><div class="ml-health-val">${escapeHtml(
      t(lang, 'health.zeroHitVal', {
        pct: zeroHitPct,
        count: health.zeroHit30dCount ?? 0,
        active: health.activeCount ?? 0,
      })
    )}</div><div class="ml-health-sub">${escapeHtml(
      t(lang, 'health.hotCold', {
        hot: health.hotCount30d ?? 0,
        cold: health.coldCount30d ?? 0,
      })
    )}</div><div class="ml-health-bar-track"><div class="ml-health-bar-fill ${zeroHitCls}" style="width:${Math.min(100, zeroHitPct)}%;"></div></div></div><div class="ml-health-card"><div class="ml-health-label"><span>${escapeHtml(
      t(lang, 'health.title')
    )}</span></div><div class="ml-health-val">${health.activeCount} / ${health.inboxCount} / ${health.archivedCount}</div><div class="ml-health-sub" title="${escapeAttr(
      t(lang, 'health.countsSummary', {
        active: health.activeCount,
        inbox: health.inboxCount,
        archived: health.archivedCount,
        review: health.needsReviewCount,
        pinned: pinnedDisplay,
      })
    )}">${escapeHtml(
      t(lang, 'health.countsSummary', {
        active: health.activeCount,
        inbox: health.inboxCount,
        archived: health.archivedCount,
        review: health.needsReviewCount,
        pinned: pinnedDisplay,
      })
    )}</div></div><div class="ml-health-card"><div class="ml-health-label"><span>${escapeHtml(
      t(lang, 'health.prefetchExpansion')
    )}</span></div><div class="ml-health-val">${prefetchPct}%</div><div class="ml-health-sub">${escapeHtml(
      t(lang, 'health.prefetchVal', {
        pct: prefetchPct,
        reads: health.totalReads ?? 0,
        prefetches: health.totalPrefetches ?? 0,
      })
    )}</div></div></div>`;
  }

  let circuitBarHtml = '';
  if (circuit) {
    const backoffMs = circuit.agentBackoffUntil ? Date.parse(circuit.agentBackoffUntil) : NaN;
    const isBackedOff = Number.isFinite(backoffMs) && backoffMs > nowMs;
    const needsReset =
      Boolean(circuit.agentCircuitBroken) ||
      isBackedOff ||
      (circuit.consecutiveAgentFailures ?? 0) > 0;
    const stateCls = circuit.agentCircuitBroken
      ? 'is-broken'
      : isBackedOff
        ? 'is-backed-off'
        : '';
    const badgeCls = circuit.agentCircuitBroken
      ? 'is-danger'
      : isBackedOff
        ? 'is-warn'
        : 'is-success';
    const badgeLabel = circuit.agentCircuitBroken
      ? t(lang, 'circuit.broken')
      : isBackedOff
        ? t(lang, 'circuit.backedOff')
        : t(lang, 'circuit.healthy');

    circuitBarHtml = `<div class="ml-circuit-bar ${stateCls}"><div class="ml-circuit-meta"><strong>${escapeHtml(
      t(lang, 'circuit.title')
    )}</strong><span class="ml-badge ${badgeCls}">${escapeHtml(badgeLabel)}</span><span class="ml-tag">${escapeHtml(
      t(lang, 'circuit.failures', {
        cur: circuit.consecutiveAgentFailures ?? 0,
        max: circuit.maxConsecutiveFailures ?? 3,
      })
    )}</span><span class="ml-tag">${escapeHtml(
      t(lang, 'circuit.weeklyRuns', {
        cur: circuit.runsInLast7Days ?? 0,
        max: circuit.maxRunsPerWeek ?? 1,
      })
    )}</span><span class="ml-tag">${escapeHtml(
      t(lang, 'circuit.semanticQueue', {
        count: circuit.lastSemanticQueueCount ?? 0,
      })
    )}</span>${
      isBackedOff && circuit.agentBackoffUntil
        ? `<span class="ml-tag">${escapeHtml(
            t(lang, 'circuit.backoffUntil', {
              time: circuit.agentBackoffUntil.slice(0, 16).replace('T', ' '),
            })
          )}</span>`
        : ''
    }${
      circuit.agentCircuitBroken && circuit.agentCircuitBrokenReason
        ? `<span style="color:var(--status-danger);font-size:11.5px;">${escapeHtml(
            localizeCircuitReason(circuit.agentCircuitBrokenReason, lang)
          )}</span>`
        : ''
    }</div>${
      needsReset
        ? `<button type="button" class="ml-btn ml-btn-sm ${
            circuit.agentCircuitBroken ? 'ml-btn-danger' : ''
          }" data-reset-dream-circuit="1"${resetBusy ? ' disabled' : ''}>${escapeHtml(
            t(lang, resetBusy ? 'circuit.resetting' : 'circuit.resetBtn')
          )}</button>`
        : ''
    }</div>`;
  }

  return `<div class="ml-health-strip">${zeroBannerHtml}${healthGridHtml}${circuitBarHtml}</div>`;
}

/** Localize Stage 2 Dream circuit-breaker / backoff reason strings for Chinese UI mode. */
export function localizeCircuitReason(raw: string, lang: UiLanguage): string {
  const trimmed = (raw ?? '').trim();
  if (!trimmed || lang === 'en') return trimmed;
  const tripped = trimmed.match(/^Tripped after (\d+) consecutive failures?$/i);
  if (tripped) {
    return `连续失败 ${tripped[1]} 次后已触发熔断`;
  }
  const retryDelayed = trimmed.match(/^Retry delayed until (.+)$/i);
  if (retryDelayed) {
    const ts = retryDelayed[1]!.replace('T', ' ').slice(0, 19);
    return `重试已退避至 ${ts}`;
  }
  return trimmed;
}

const POSTMORTEM_DIM_ZH: Record<string, string> = {
  symptom: '现象',
  root_cause: '根因',
  fix: '处理',
  verification: '验证',
};

/** Localize `validatePostmortemQuality` lint warnings/errors (standalone or embedded) for Chinese UI mode. */
export function localizeLintWarning(raw: string, lang: UiLanguage): string {
  const trimmed = (raw ?? '').trim();
  if (!trimmed || lang === 'en') return trimmed;
  return trimmed
    .replace(
      /Postmortem body is too short \((\d+) chars; minimum (\d+) chars required\)\.?/gi,
      (_m, len: string, min: string) =>
        `复盘正文过短（当前 ${len} 字符，至少需要 ${min} 字符）。`
    )
    .replace(
      /Postmortem must cover at least 2 of \([^)]+\); found (\d+)(?: \(([^)]+)\))?\.?/gi,
      (_m, count: string, dimsRaw?: string) => {
        const dimsZh = dimsRaw
          ? dimsRaw
              .split(',')
              .map((d) => POSTMORTEM_DIM_ZH[d.trim().toLowerCase()] ?? d.trim())
              .join('、')
          : '';
        return `复盘需至少覆盖 2 项要素（现象、根因、处理、验证）；当前仅找到 ${count} 项${
          dimsZh ? `（${dimsZh}）` : ''
        }。`;
      }
    )
    .replace(
      /Consider adding verification\/验证 evidence confirming the fix\.?/gi,
      '建议补充验证证据以确认修复已生效。'
    )
    .replace(
      /Postmortem must include at least 1 technical anchor, error string, config key, or code\/command token\.?/gi,
      '复盘需至少包含 1 个技术锚点、报错文本、配置键或命令/代码标识。'
    )
    .replace(
      /Postmortem contains "<truncated N bytes>" placeholder content\.?/gi,
      '复盘包含 "<truncated N bytes>" 截断占位内容。'
    )
    .replace(
      /Postmortem contains unfinished TODO\/TBD placeholder text\.?/gi,
      '复盘包含未完成的 TODO/TBD 占位文本。'
    )
    .replace(
      /Postmortem references dead local file link\(s\): ([^；\n]+?)\.?/gi,
      (_m, links: string) => `复盘引用了失效的本地文件链接：${links}。`
    );
}

/**
 * Render the unified 6-switch panel (Settings -> General) with 0-Token kill-switch indicator.
 * Pure and unit-testable.
 */
export function renderFeatureSwitchesCardHtml(opts: {
  switches: FeatureSwitchesStatus | null | undefined;
  zeroTokenMode: boolean;
  lang: UiLanguage;
  busyFeature?: FeatureSwitchName | null;
}): string {
  const { switches, zeroTokenMode, lang, busyFeature = null } = opts;
  const sw: FeatureSwitchesStatus = switches ?? {
    zeroTokenMode,
    sessionStartInject: false,
    turnPrefetch: true,
    autoCapture: false,
    ruleDream: true,
    agentDream: false,
    effectiveAgentDream: false,
    triageLlm: true,
    effectiveTriageLlm: !zeroTokenMode,
  };
  const ztm = Boolean(zeroTokenMode || sw.zeroTokenMode);

  const items: Array<{
    key: FeatureSwitchName;
    titleKey: I18nKey;
    descKey: I18nKey;
    checked: boolean;
    overridden: boolean;
  }> = [
    {
      key: 'sessionStartInject',
      titleKey: 'switches.sessionStartInject',
      descKey: 'switches.sessionStartInjectDesc',
      checked: Boolean(sw.sessionStartInject),
      overridden: false,
    },
    {
      key: 'turnPrefetch',
      titleKey: 'switches.turnPrefetch',
      descKey: 'switches.turnPrefetchDesc',
      checked: Boolean(sw.turnPrefetch),
      overridden: false,
    },
    {
      key: 'autoCapture',
      titleKey: 'switches.autoCapture',
      descKey: 'switches.autoCaptureDesc',
      checked: Boolean(sw.autoCapture),
      overridden: false,
    },
    {
      key: 'ruleDream',
      titleKey: 'switches.ruleDream',
      descKey: 'switches.ruleDreamDesc',
      checked: Boolean(sw.ruleDream),
      overridden: false,
    },
    {
      key: 'agentDream',
      titleKey: 'switches.agentDream',
      descKey: 'switches.agentDreamDesc',
      checked: Boolean(sw.agentDream),
      overridden: ztm && Boolean(sw.agentDream) && !sw.effectiveAgentDream,
    },
    {
      key: 'triageLlm',
      titleKey: 'switches.triageLlm',
      descKey: 'switches.triageLlmDesc',
      checked: Boolean(sw.triageLlm),
      overridden: ztm && Boolean(sw.triageLlm) && !sw.effectiveTriageLlm,
    },
  ];

  return `<section class="ml-card" id="ml-feature-switches-card"><div class="ml-card-inline"><div class="ml-card-inline-head"><h3 class="ml-card-title">${escapeHtml(
    t(lang, 'switches.title')
  )}</h3><p class="ml-card-desc" style="margin-bottom:0;">${escapeHtml(
    t(lang, 'switches.desc')
  )}</p></div>${
    ztm
      ? `<span class="ml-badge is-info">${escapeHtml(t(lang, 'switches.zeroTokenBadge'))}</span>`
      : ''
  }</div>${
    ztm
      ? `<div class="ml-banner ml-banner-info" style="margin-top:10px;margin-bottom:0;"><span>${escapeHtml(
          t(lang, 'switches.zeroTokenBanner')
        )}</span></div>`
      : ''
  }<div class="ml-switch-list">${items
    .map((item) => {
      const isBusy = busyFeature === item.key;
      return `<div class="ml-switch-row ${item.overridden ? 'is-overridden' : ''}"><div class="ml-switch-meta"><div class="ml-switch-title"><span>${escapeHtml(
        t(lang, item.titleKey)
      )}</span>${
        item.overridden
          ? `<span class="ml-badge is-warn">${escapeHtml(
              t(lang, 'switches.overriddenByZeroToken')
            )}</span>`
          : ''
      }</div><div class="ml-switch-desc">${escapeHtml(t(lang, item.descKey))}</div></div><button type="button" role="switch" aria-checked="${
        item.checked ? 'true' : 'false'
      }" aria-label="${escapeAttr(t(lang, item.titleKey))}" class="ml-switch-btn ${
        item.checked ? 'is-on' : ''
      }" data-toggle-switch="${item.key}"${isBusy ? ' disabled' : ''}></button></div>`;
    })
    .join('')}</div></section>`;
}

export type OrganizeRunFilter = 'all' | 'ai' | 'auto' | 'triage';

/** Filter Dream/Organize history runs by the Plan A left-pane segmented filter. */
export function filterDreamHistoryRuns(
  runs: DreamRunRecordLike[],
  filter: OrganizeRunFilter
): DreamRunRecordLike[] {
  if (!Array.isArray(runs)) return [];
  if (filter === 'all') return runs;
  if (filter === 'auto') return runs.filter((r) => r.trigger === 'auto');
  if (filter === 'triage') return runs.filter((r) => r.mode === 'triage');
  return runs.filter((r) => r.mode === 'helium' || r.mode === 'llm');
}

/** Format compact duration label (e.g. 200 -> "0.2s", 48000 -> "48s", 75000 -> "1m15s"). */
export function formatDurationCompact(durationMs: number | undefined): string {
  if (!durationMs || !Number.isFinite(durationMs) || durationMs <= 0) return '';
  if (durationMs < 1000) {
    return `${Math.max(0.1, Number((durationMs / 1000).toFixed(1)))}s`;
  }
  const totalSec = Math.round(durationMs / 1000);
  if (totalSec < 60) return `${totalSec}s`;
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return secs > 0 ? `${mins}m${secs}s` : `${mins}m`;
}

/** Format byte size into KB with up to 2 decimal places (e.g. 4577 -> "4.47"). */
export function formatKbCompact(bytes: number | undefined): string {
  if (!bytes || !Number.isFinite(bytes) || bytes <= 0) return '0';
  return (bytes / 1024).toFixed(2).replace(/\.00$/, '');
}

/** Build a clean Markdown audit report for clipboard export. */
export function buildAuditReportMarkdown(
  detail: DreamAuditRunDetailLike,
  lang: UiLanguage
): string {
  const modeLabel =
    detail.mode === 'helium' || detail.mode === 'llm'
      ? t(lang, 'org.mode.ai')
      : detail.mode === 'triage'
        ? t(lang, 'org.mode.triage')
        : t(lang, 'org.mode.rule');
  const triggerLabel = t(
    lang,
    detail.trigger === 'auto' ? 'org.trigger.auto' : 'org.trigger.manual'
  );
  const tokLabel =
    detail.mode === 'rule' || !detail.estimatedTotalTokens || detail.estimatedTotalTokens <= 0
      ? t(lang, 'dream.historyTokensZero')
      : t(lang, 'dream.historyTokensEst', {
          tokens: formatCompactTokens(detail.estimatedTotalTokens),
        });
  const dur = formatDurationCompact(detail.durationMs);
  const lines: string[] = [
    `# MemLoom ${modeLabel} (${triggerLabel})`,
    '',
    `- **Run ID**: \`${detail.runId}\``,
    `- **Time**: ${detail.ranAt}`,
    `- **Engine**: ${detail.model || detail.mode} · ${tokLabel}${dur ? ` · ${dur}` : ''}`,
    `- **Active Memories**: ${detail.before.active} → ${detail.after.active} (+${detail.counts.added} / -${detail.counts.merged} merged / ${detail.counts.superseded} superseded / -${detail.counts.archived} archived / ${detail.counts.cleaned} cleaned)`,
    `- **Handbook & Index**: ${detail.after.wikiPages} pages · MEMORY.md ${detail.after.memoryMdLines} lines (${formatKbCompact(detail.after.memoryMdBytes)} KB)`,
  ];
  if (detail.summary?.trim()) {
    lines.push('', `> ${localizeDreamSummary(detail.summary.trim(), lang)}`);
  }
  if (detail.changes.length > 0) {
    lines.push('', lang === 'zh' ? '## 逐条变更明细' : '## Change Details', '');
    for (const ch of detail.changes) {
      const kindLabel = t(lang, `org.cat.${ch.kind}` as I18nKey);
      const idRef = ch.sourceId && ch.targetId
        ? `#${ch.sourceId} → #${ch.targetId}`
        : ch.oldId && ch.newId
          ? `#${ch.oldId} → #${ch.newId}`
          : ch.targetId
            ? `#${ch.targetId}`
            : '';
      const scopePart = ch.scope ? ` [${ch.scope}]` : '';
      const restoredPart = ch.restored ? (lang === 'zh' ? ' *(已恢复)*' : ' *(restored)*') : '';
      const diffPart =
        ch.beforeTitle && ch.afterTitle
          ? `~~${ch.beforeTitle}~~ → **${ch.afterTitle}**`
          : ch.afterTitle
            ? `**${ch.afterTitle}**`
            : ch.beforeTitle ?? '';
      lines.push(
        `- **[${kindLabel}]**${scopePart}${idRef ? ` \`${idRef}\`` : ''}${restoredPart}: ${diffPart}${
          ch.reason ? ` — ${ch.reason}` : ''
        }`
      );
    }
  }
  return lines.join('\n');
}

function renderAuditKindTagHtml(kind: DreamAuditChangeKind, lang: UiLanguage): string {
  const clsMap: Record<DreamAuditChangeKind, string> = {
    added: 'is-ok',
    merged: 'is-blue',
    superseded: 'is-purple',
    archived: 'is-danger',
    cleaned: 'is-warn',
    wiki: 'is-muted',
  };
  return `<span class="ml-org-tag ${clsMap[kind] ?? 'is-muted'}">${escapeHtml(
    t(lang, `org.cat.${kind}` as I18nKey)
  )}</span>`;
}

/** Render Plan A per-item audit diff cards and compact title-cleaning diff table. */
export function renderOrganizeChangesHtml(
  detail: DreamAuditRunDetailLike,
  filter: 'all' | DreamAuditChangeKind,
  lang: UiLanguage,
  undoBusyKey: string | null = null
): string {
  const list =
    filter === 'all' ? detail.changes : detail.changes.filter((c) => c.kind === filter);
  if (list.length === 0) {
    return `<div class="ml-org-empty-cat">${escapeHtml(t(lang, 'org.diff.emptyCategory'))}</div>`;
  }

  const cleanedItems = list.filter((c) => c.kind === 'cleaned');
  const otherItems = list.filter((c) => c.kind !== 'cleaned');
  let html = '';

  if (otherItems.length > 0) {
    html += `<div class="ml-org-change-list">${otherItems
      .map((c: DreamAuditChangeItemLike) => {
        const busyKey = `${detail.runId}:${c.id}`;
        const isUndoing = undoBusyKey === busyKey;
        const scopeHtml = c.scope
          ? `<span class="ml-org-tag is-muted">${escapeHtml(c.scope)}</span>`
          : '';
        if (c.kind === 'archived') {
          const restoreCls = c.restored ? 'ml-btn-ok-outline' : 'ml-btn-undo';
          const restoreLabel = isUndoing
            ? t(lang, 'org.diff.restoringBtn')
            : t(lang, c.restored ? 'org.diff.restoredBtn' : 'org.diff.restoreBtn');
          return `<div class="ml-org-change-card ${c.restored ? 'is-restored' : ''}"><div class="ml-org-change-head"><div class="ml-org-change-head-left">${renderAuditKindTagHtml('archived', lang)}${scopeHtml}${
            c.targetId
              ? `<span class="ml-org-change-id">#${escapeHtml(c.targetId)}</span>`
              : ''
          }</div><button type="button" class="ml-btn ml-btn-sm ${restoreCls}" data-undo-dream-change="${escapeAttr(c.id)}" data-undo-run-id="${escapeAttr(detail.runId)}"${isUndoing ? ' disabled' : ''}>${escapeHtml(restoreLabel)}</button></div>${
            c.reason
              ? `<div class="ml-org-change-reason">${escapeHtml(
                  t(lang, 'org.diff.archivedReason', { reason: c.reason })
                )}</div>`
              : ''
          }<div class="ml-org-diff-col is-before"><div class="ml-org-diff-cap">${escapeHtml(
            t(lang, 'org.diff.archivedCap')
          )}</div><div class="${c.restored ? 'ml-org-diff-new' : 'ml-org-diff-old'}">${escapeHtml(
            c.beforeTitle || c.targetId || ''
          )}</div>${
            c.beforeSummary
              ? `<div class="ml-org-diff-sub">${escapeHtml(c.beforeSummary)}</div>`
              : ''
          }</div></div>`;
        }

        if (c.kind === 'added') {
          const inspectBtn = c.targetId
            ? `<button type="button" class="ml-btn ml-btn-ghost ml-btn-sm" data-select-memory="${escapeAttr(c.targetId)}" data-switch-memories="1">${escapeHtml(t(lang, 'org.diff.viewSource'))}</button>`
            : '';
          return `<div class="ml-org-change-card"><div class="ml-org-change-head"><div class="ml-org-change-head-left">${renderAuditKindTagHtml('added', lang)}${scopeHtml}${
            c.targetId
              ? `<span class="ml-org-change-id">#${escapeHtml(c.targetId)}</span>`
              : ''
          }</div>${inspectBtn}</div>${
            c.reason ? `<div class="ml-org-change-reason">${escapeHtml(localizeDreamReason(c.reason, lang))}</div>` : ''
          }<div class="ml-org-diff-col is-after"><div class="ml-org-diff-cap">${escapeHtml(
            t(lang, 'org.diff.addedCap')
          )}</div><div class="ml-org-diff-new">${escapeHtml(
            c.afterTitle || c.targetId || ''
          )}</div>${
            c.afterSummary
              ? `<div class="ml-org-diff-sub">${escapeHtml(c.afterSummary)}</div>`
              : ''
          }</div></div>`;
        }

        if (c.kind === 'wiki') {
          const rawSlug = c.targetId?.trim() || '';
          const wikiSlug =
            rawSlug === 'MEMORY.md' || c.afterTitle === 'MEMORY.md'
              ? 'memory-md'
              : rawSlug.replace(/^wiki\//, '').replace(/\.md$/i, '');
          const openWikiBtn = wikiSlug
            ? `<button type="button" class="ml-btn ml-btn-ghost ml-btn-sm" data-open-wiki="${escapeAttr(wikiSlug)}">${escapeHtml(t(lang, 'org.diff.openWiki'))}</button>`
            : '';
          const hasBefore = Boolean(c.beforeTitle || c.beforeSummary);
          const bodyHtml = hasBefore
            ? `<div class="ml-org-diff-grid"><div class="ml-org-diff-col is-wiki-before"><div class="ml-org-diff-cap">${escapeHtml(
                t(lang, 'org.diff.wikiBefore')
              )}</div><div class="ml-org-diff-wiki-old">${escapeHtml(
                c.beforeTitle || c.afterTitle || ''
              )}</div>${
                c.beforeSummary
                  ? `<div class="ml-org-diff-sub">${escapeHtml(c.beforeSummary)}</div>`
                  : ''
              }</div><div class="ml-org-diff-col is-after"><div class="ml-org-diff-cap">${escapeHtml(
                t(lang, 'org.diff.wikiAfter')
              )}</div><div class="ml-org-diff-new">${escapeHtml(
                c.afterTitle || rawSlug || ''
              )}</div>${
                c.afterSummary
                  ? `<div class="ml-org-diff-sub">${escapeHtml(c.afterSummary)}</div>`
                  : ''
              }</div></div>`
            : `<div class="ml-org-diff-col is-after"><div class="ml-org-diff-cap">${escapeHtml(
                t(lang, 'org.diff.wikiCap')
              )}</div><div class="ml-org-diff-new">${escapeHtml(
                c.afterTitle || rawSlug || ''
              )}</div>${
                c.afterSummary
                  ? `<div class="ml-org-diff-sub">${escapeHtml(c.afterSummary)}</div>`
                  : ''
              }</div>`;
          return `<div class="ml-org-change-card"><div class="ml-org-change-head"><div class="ml-org-change-head-left">${renderAuditKindTagHtml('wiki', lang)}${scopeHtml}${
            rawSlug ? `<span class="ml-org-change-id">${escapeHtml(rawSlug)}</span>` : ''
          }</div>${openWikiBtn}</div>${
            c.reason ? `<div class="ml-org-change-reason">${escapeHtml(localizeDreamReason(c.reason, lang))}</div>` : ''
          }${bodyHtml}</div>`;
        }

        const idLabel =
          c.sourceId && c.targetId
            ? `#${c.sourceId} → #${c.targetId}`
            : c.oldId && c.newId
              ? `#${c.oldId} → #${c.newId}`
              : c.targetId
                ? `#${c.targetId}`
                : '';
        const inspectId = c.newId || c.targetId || '';
        const inspectBtn = inspectId
          ? `<button type="button" class="ml-btn ml-btn-ghost ml-btn-sm" data-select-memory="${escapeAttr(inspectId)}" data-switch-memories="1">${escapeHtml(t(lang, 'org.diff.viewSource'))}</button>`
          : '';
        const hasBeforeInfo = Boolean(c.beforeTitle || c.beforeSummary);
        const diffBodyHtml = hasBeforeInfo
          ? `<div class="ml-org-diff-grid"><div class="ml-org-diff-col is-before"><div class="ml-org-diff-cap">${escapeHtml(
              t(lang, 'org.diff.before')
            )}</div><div class="ml-org-diff-old">${escapeHtml(c.beforeTitle || '—')}</div>${
              c.beforeSummary
                ? `<div class="ml-org-diff-sub">${escapeHtml(c.beforeSummary)}</div>`
                : ''
            }</div><div class="ml-org-diff-col is-after"><div class="ml-org-diff-cap">${escapeHtml(
              t(lang, 'org.diff.after')
            )}</div><div class="ml-org-diff-new">${escapeHtml(c.afterTitle || '—')}</div>${
              c.afterSummary
                ? `<div class="ml-org-diff-sub">${escapeHtml(c.afterSummary)}</div>`
                : ''
            }</div></div>`
          : `<div class="ml-org-diff-col is-after"><div class="ml-org-diff-cap">${escapeHtml(
              t(lang, 'org.diff.after')
            )}</div><div class="ml-org-diff-new">${escapeHtml(c.afterTitle || '—')}</div>${
              c.afterSummary
                ? `<div class="ml-org-diff-sub">${escapeHtml(c.afterSummary)}</div>`
                : ''
            }</div>`;
        return `<div class="ml-org-change-card"><div class="ml-org-change-head"><div class="ml-org-change-head-left">${renderAuditKindTagHtml(c.kind, lang)}${scopeHtml}${
          idLabel ? `<span class="ml-org-change-id">${escapeHtml(idLabel)}</span>` : ''
        }</div>${inspectBtn}</div>${
          c.reason ? `<div class="ml-org-change-reason">${escapeHtml(localizeDreamReason(c.reason, lang))}</div>` : ''
        }${diffBodyHtml}</div>`;
      })
      .join('')}</div>`;
  }

  if (cleanedItems.length > 0) {
    html += `<div class="ml-org-clean-wrap" style="margin-top:${otherItems.length ? '14px' : '0'};"><div class="ml-org-clean-heading"><strong>${escapeHtml(
      t(lang, 'org.diff.cleanTableHeading')
    )}</strong></div><div class="ml-org-clean-table-scroll"><table class="ml-org-clean-table"><thead><tr><th style="width:104px;">${escapeHtml(
      t(lang, 'org.diff.cleanColId')
    )}</th><th style="width:38%;">${escapeHtml(
      t(lang, 'org.diff.cleanColBefore')
    )}</th><th>${escapeHtml(t(lang, 'org.diff.cleanColAfter'))}</th><th style="width:92px;">${escapeHtml(
      t(lang, 'org.diff.cleanColAction')
    )}</th></tr></thead><tbody>${cleanedItems
      .map((c) => {
        const busyKey = `${detail.runId}:${c.id}`;
        const isUndoing = undoBusyKey === busyKey;
        const revertLabel = isUndoing
          ? t(lang, 'org.diff.restoringBtn')
          : t(lang, c.restored ? 'org.diff.restoredTitleBtn' : 'org.diff.restoreTitleBtn');
        return `<tr class="${c.restored ? 'is-restored' : ''}"><td>${
          c.targetId
            ? `<button type="button" class="ml-org-id-link" data-select-memory="${escapeAttr(c.targetId)}" data-switch-memories="1">#${escapeHtml(c.targetId)}</button>`
            : ''
        }${
          c.scope ? `<div class="ml-org-clean-scope">${escapeHtml(c.scope)}</div>` : ''
        }</td><td class="ml-org-diff-old">${escapeHtml(
          c.beforeTitle || '—'
        )}</td><td class="ml-org-diff-new">${escapeHtml(
          c.afterTitle || '—'
        )}</td><td><button type="button" class="ml-btn ml-btn-sm ${
          c.restored ? 'ml-btn-ok-outline' : 'ml-btn-ghost'
        }" data-undo-dream-change="${escapeAttr(c.id)}" data-undo-run-id="${escapeAttr(detail.runId)}"${isUndoing ? ' disabled' : ''}>${escapeHtml(revertLabel)}</button></td></tr>`;
      })
      .join('')}</tbody></table></div></div>`;
  }

  return html;
}

/** Realistic 8-turn debugging conversation sample for 1-click Observational Memory demo. */
export function getObservationalSampleConversation(lang: UiLanguage): {
  sessionId: string;
  transcript: string;
} {
  if (lang === 'en') {
    return {
      sessionId: 'debug-k8s-oom-demo',
      transcript: [
        'User: Our billing-api Pod restarted 4 times in prod with Exit Code 137.',
        'Assistant: Let us inspect kubectl describe pod and kubectl logs --previous first before touching memory limits.',
        'User: Here is the previous stack trace: FATAL ERROR: Ineffective mark-compacts near heap limit Allocation failed - JavaScript heap out of memory at PDFReportBuilder.mergeBuffers (/app/dist/pdf.js:142:19) at processTicksAndRejections (node:internal/process/task_queues:95:5) [repeated 40x buffer chunks dumped...]',
        'Assistant: The heap spike comes from buffering full PDF chunks in memory inside PDFReportBuilder instead of streaming.',
        'User: Confirmed! Switching PDFReportBuilder to streaming dropped RSS from 1.8 GB to 210 MB.',
        'Assistant: Great. Let us also set NODE_OPTIONS=--max-old-space-size=1024 to match the 1.5 GiB container limit.',
        'User: Agreed. Decision: all export workers must stream buffers and never blindly raise Pod memory limits on OOMKilled.',
        'Assistant: Recorded the incident lesson and architecture rule for future deployments.',
      ].join('\n'),
    };
  }
  return {
    sessionId: 'debug-k8s-oom-demo',
    transcript: [
      'User: 线上 billing-api 的 Kubernetes Pod 连续重启 4 次，状态是 OOMKilled (Exit Code 137)。',
      'Assistant: 先不要盲目调大容器 memory limits，先执行 kubectl describe pod 和 kubectl logs --previous 抓取崩溃前日志。',
      'User: 抓到崩溃前堆栈了：FATAL ERROR: Ineffective mark-compacts near heap limit Allocation failed - JavaScript heap out of memory at PDFReportBuilder.mergeBuffers (/app/dist/pdf.js:142:19) at Array.concat (native) at ExportWorker.run (/app/dist/worker.js:88:11) [大量重复 Buffer dump 日志省略...]',
      'Assistant: 定位清晰了：PDFReportBuilder 一次性把整个报表 Buffer 拼接在堆内存里导致 GC 抖动触发 OOM。',
      'User: 已改成流式写入并加了背压控制，压测后常驻内存 RSS 从 1.8 GB 降到了 210 MB。',
      'Assistant: 建议同时在 Deployment 中显式配置 NODE_OPTIONS=--max-old-space-size=1024 与 1.5Gi limits 对齐。',
      'User: 同意。形成长期规范：所有导出类 Worker 必须流式处理，排查 OOMKilled 禁止未经根因分析直接扩容内存。',
      'Assistant: 已整理为排障教训与部署规范，后续发布前可直接复用。',
    ].join('\n'),
  };
}

/** Filter inbox items by active bucket pill. */
export function filterInboxByBucket<T extends Pick<AppInboxItem, 'bucket' | 'similar'>>(
  items: T[],
  bucket: 'all' | InboxBucket
): T[] {
  if (bucket === 'all') return items;
  return items.filter((item) => resolveInboxBucket(item) === bucket);
}

/** Strip markdown noise, paths, and review hint banners into a crisp 1-line takeaway. */
export function cleanTakeawayFallback(raw: string | undefined, content?: string): string {
  const source = (raw && raw.trim()) || (content ?? '');
  const stripped = source
    .replace(/^>\s*\*\*Review Hint\*\*[^\n]*\n?/gim, '')
    .replace(/<truncated[^>]*>/gi, ' ')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/[#>*`_]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!stripped) return '';
  return stripped.length > 140 ? `${stripped.slice(0, 139)}…` : stripped;
}
