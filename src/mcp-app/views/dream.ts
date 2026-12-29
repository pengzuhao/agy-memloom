/**
 * Organize & Dream Audit Ledger View (`src/mcp-app/views/dream.ts`).
 */

import { t, type I18nKey } from '../i18n.js';
import { escapeAttr, escapeHtml, formatRelativeTime } from '../markdown.js';
import type {
  DreamAuditChangeKind,
  DreamAuditRunDetailLike,
  DreamRunRecordLike,
} from '../types.js';
import { at, btn, ht, tr } from '../modules/dom.js';
import {
  filterDreamHistoryRuns,
  formatAutoDreamProgressLabel,
  formatCompactTokens,
  formatDurationCompact,
  formatKbCompact,
  localizeDreamSummary,
  renderDreamLockBannerHtml,
  renderDreamReportCardHtml,
  renderHealthAndCircuitStripHtml,
  renderOrganizeChangesHtml,
  type OrganizeRunFilter,
} from '../modules/helpers.js';
import { state } from '../modules/state.js';
import { renderScoreboardAuditConsoleHtml } from './scoreboard.js';

export function renderAutoDreamProgressPillHtml(): string {
  const progressText = formatAutoDreamProgressLabel(
    state.dreamState,
    state.autoDreamConfig,
    state.lang,
    undefined,
    state.dreamCircuit ?? state.stats?.dreamCircuit
  );
  return `<button type="button" class="ml-tag ml-dream-progress-pill" data-open-auto-settings="1" title="${at('dream.progressTooltip')}" style="cursor:pointer;"><span class="ml-label-full">${escapeHtml(progressText)}</span><span class="ml-label-short">${ht('dream.progressShort')}</span></button>`;
}

export function renderAutoDreamToggleBtnHtml(): string {
  if (state.zeroTokenMode) {
    return `<button type="button" class="ml-btn ml-btn-sm ml-zero-token-pill" disabled aria-pressed="false" title="${at('dream.zeroTokenToggleTooltip')}"><span class="ml-dot-off" aria-hidden="true"></span><span>${escapeHtml(tr('dream.zeroTokenToggleLabel'))}</span></button>`;
  }
  const autoEnabled = state.autoDreamConfig.enabled !== false;
  const autoDot = autoEnabled
    ? `<span class="ml-dot-ok" aria-hidden="true"></span>`
    : `<span class="ml-dot-off" aria-hidden="true"></span>`;
  return `<button type="button" class="ml-btn ml-btn-sm ${autoEnabled ? 'is-active' : ''}" data-toggle-auto-dream="1" aria-pressed="${autoEnabled ? 'true' : 'false'}" title="${at('dream.autoToggleTooltip')}"${state.automationSaving ? ' disabled' : ''}>${autoDot}<span>${escapeHtml(tr(autoEnabled ? 'dream.autoToggleOn' : 'dream.autoToggleOff'))}</span></button>`;
}

export function renderHeliumDreamBtnHtml(): string {
  const isDisabled = state.dreamBusy || Boolean(state.dreamLock) || state.zeroTokenMode;
  const dis = isDisabled ? ' disabled' : '';
  const tooltipKey: I18nKey = state.zeroTokenMode
    ? 'org.btnAiOrganizeZeroTokenTooltip'
    : 'org.btnAiOrganizeTooltip';
  const heliumBtnLabel = state.dreamBusy
    ? escapeHtml(tr('wiki.working'))
    : `<span class="ml-label-full">${ht('org.btnAiOrganize')}</span><span class="ml-label-short">${ht('org.btnAiOrganizeShort')}</span>`;
  return btn(
    `data-dream-helium="1" title="${at(tooltipKey)}"${dis}`,
    heliumBtnLabel,
    'ml-btn-primary ml-btn-sm'
  );
}

export function renderDreamHeliumNoticeHtml(): string {
  if (!state.dreamHeliumNotice) return '';
  return `<div class="ml-dream-report-card" id="ml-dream-report-card"><div class="ml-dream-helium-inline" role="status"><span>${escapeHtml(state.dreamHeliumNotice)}</span><button type="button" class="ml-btn ml-btn-ghost ml-btn-sm" data-dismiss-dream-report="1" aria-label="${escapeAttr(t(state.lang, 'dream.dismissReport'))}">×</button></div></div>`;
}

export function renderOrganizeTriggerBadge(
  trigger: DreamRunRecordLike['trigger']
): string {
  const trigCls = trigger === 'auto' ? 'is-ok' : 'is-muted';
  const trigKey: I18nKey = trigger === 'auto' ? 'org.trigger.auto' : 'org.trigger.manual';
  return `<span class="ml-org-tag ${trigCls}">${ht(trigKey)}</span>`;
}

export function renderOrganizeModeTriggerBadges(
  mode: DreamRunRecordLike['mode'],
  trigger: DreamRunRecordLike['trigger']
): string {
  const modeCls =
    mode === 'helium' || mode === 'llm'
      ? 'is-blue'
      : mode === 'triage'
        ? 'is-purple'
        : 'is-muted';
  const modeKey: I18nKey =
    mode === 'helium' || mode === 'llm'
      ? 'org.mode.ai'
      : mode === 'triage'
        ? 'org.mode.triage'
        : 'org.mode.rule';
  return `<span class="ml-org-tag ${modeCls}">${ht(modeKey)}</span>${renderOrganizeTriggerBadge(trigger)}`;
}

export function renderOrganizeCompareStripHtml(detail: DreamAuditRunDetailLike): string {
  const activeDelta = detail.after.active - detail.before.active;
  const deltaHtml =
    activeDelta === 0
      ? `<span class="ml-org-delta is-pos">${ht('org.kpi.noDelta')}</span>`
      : `<span class="ml-org-delta ${activeDelta > 0 ? 'is-pos' : 'is-neg'}">${activeDelta > 0 ? '+' : ''}${activeDelta}</span>`;
  const tokText =
    detail.mode === 'rule' || !detail.estimatedTotalTokens || detail.estimatedTotalTokens <= 0
      ? tr('dream.historyTokensZero')
      : tr('dream.historyTokensEst', {
          tokens: formatCompactTokens(detail.estimatedTotalTokens),
        });
  const dur = formatDurationCompact(detail.durationMs);
  const modelLabel = detail.model || (detail.mode === 'rule' ? tr('dream.engineLocal') : detail.mode);
  const engineHint = dur
    ? tr('org.kpi.engineHintWithDur', { model: modelLabel, duration: dur })
    : tr('org.kpi.engineHint', { model: modelLabel, calls: detail.toolCalls ?? 0 });

  return `<div class="ml-org-compare-strip"><div class="ml-org-metric"><div class="ml-org-metric-label">${ht('org.kpi.activeLabel')}</div><div class="ml-org-metric-val"><span>${detail.before.active}</span><span class="ml-org-arrow">→</span><span>${detail.after.active}</span>${deltaHtml}</div><div class="ml-org-metric-hint">${ht('org.kpi.activeHint', { added: detail.counts.added, merged: detail.counts.merged, archived: detail.counts.archived })}</div></div><div class="ml-org-metric"><div class="ml-org-metric-label">${ht('org.kpi.evoLabel')}</div><div class="ml-org-metric-val">${ht('org.kpi.evoVal', { superseded: detail.counts.superseded, archived: detail.counts.archived })}</div><div class="ml-org-metric-hint">${ht('org.kpi.evoHint')}</div></div><div class="ml-org-metric"><div class="ml-org-metric-label">${ht('org.kpi.wikiLabel')}</div><div class="ml-org-metric-val">${ht('org.kpi.wikiVal', { pages: detail.after.wikiPages, lines: detail.after.memoryMdLines })}</div><div class="ml-org-metric-hint">${ht('org.kpi.wikiHint', { kb: formatKbCompact(detail.after.memoryMdBytes) })}</div></div><div class="ml-org-metric"><div class="ml-org-metric-label">${ht('org.kpi.engineLabel')}</div><div class="ml-org-metric-val">${escapeHtml(tokText)}</div><div class="ml-org-metric-hint">${escapeHtml(engineHint)}</div></div></div>`;
}

function buildMemoryTitleMap(): ReadonlyMap<string, string> {
  const map = new Map<string, string>();
  for (const m of state.allMemories) {
    if (m.id && m.title) map.set(m.id, m.title);
  }
  for (const m of state.memories) {
    if (m.id && m.title && !map.has(m.id)) map.set(m.id, m.title);
  }
  return map;
}

export function renderOrganizeDetailPaneHtml(selectedRun: DreamRunRecordLike | null): string {
  const mobileBackHtml = `<div class="ml-org-mobile-back"><button type="button" class="ml-btn ml-btn-ghost ml-btn-sm" data-org-back="1">${ht('org.backToRuns')}</button></div>`;
  const previewBannerHtml = state.dreamReport
    ? renderDreamReportCardHtml(
        state.dreamReport,
        state.lang,
        state.dreamBusy,
        state.dreamHeliumNotice,
        buildMemoryTitleMap()
      )
    : renderDreamHeliumNoticeHtml();

  if (!selectedRun) {
    return `${mobileBackHtml}${previewBannerHtml}<div class="ml-org-empty-cat">${ht('org.selectRunHint')}</div>`;
  }

  const cached = state.dreamRunDetails[selectedRun.id];
  const isLoading = state.dreamRunDetailLoadingId === selectedRun.id && !cached;

  if (isLoading) {
    return `${mobileBackHtml}${previewBannerHtml}<div class="ml-detail-empty"><div class="ml-spinner" aria-hidden="true"></div><span>${ht('org.loadingDetail')}</span></div>`;
  }

  if (!cached && state.dreamRunDetailError) {
    return `${mobileBackHtml}${previewBannerHtml}<div class="ml-banner ml-banner-danger"><span>${ht('org.detailError', { error: state.dreamRunDetailError })}</span>${btn(`data-org-retry-detail="${escapeAttr(selectedRun.id)}"`, ht('org.retryDetail'))}</div>`;
  }

  if (!cached) {
    return `${mobileBackHtml}${previewBannerHtml}<div class="ml-detail-empty"><div class="ml-spinner" aria-hidden="true"></div><span>${ht('org.loadingDetail')}</span></div>`;
  }

  const { detail, fallback } = cached;
  const timeLabel = formatRelativeTime(detail.ranAt, state.lang);
  const heroTitle =
    detail.mode === 'helium' || detail.mode === 'llm'
      ? tr('org.mode.ai')
      : detail.mode === 'triage'
        ? tr('org.mode.triage')
        : tr('org.mode.rule');

  const countByKind = (k: DreamAuditChangeKind): number => {
    const inChanges = detail.changes.filter((c) => c.kind === k).length;
    if (k === 'wiki') return inChanges > 0 ? inChanges : detail.counts.wiki;
    return Math.max(inChanges, detail.counts[k] ?? 0);
  };
  const allCount = detail.changes.length > 0
    ? detail.changes.length
    : detail.counts.added +
      detail.counts.merged +
      detail.counts.superseded +
      detail.counts.archived +
      detail.counts.cleaned +
      (detail.counts.wiki > 0 ? 1 : 0);

  const filterTabs: Array<['all' | DreamAuditChangeKind, I18nKey, number]> = [
    ['all', 'org.cat.all', allCount],
    ['added', 'org.cat.added', countByKind('added')],
    ['merged', 'org.cat.merged', countByKind('merged')],
    ['superseded', 'org.cat.superseded', countByKind('superseded')],
    ['archived', 'org.cat.archived', countByKind('archived')],
    ['cleaned', 'org.cat.cleaned', countByKind('cleaned')],
    ['wiki', 'org.cat.wiki', countByKind('wiki')],
  ];

  const fallbackHtml = fallback
    ? `<div class="ml-org-fallback-notice">${ht('org.fallbackNotice')}</div>`
    : '';

  return `${mobileBackHtml}${previewBannerHtml}<div class="ml-org-hero"><div class="ml-org-hero-main"><div class="ml-org-hero-title"><span>${escapeHtml(heroTitle)}</span>${renderOrganizeTriggerBadge(detail.trigger)}</div><div class="ml-org-hero-sub">${escapeHtml(timeLabel)}${detail.summary?.trim() ? ` · ${escapeHtml(localizeDreamSummary(detail.summary.trim(), state.lang))}` : ''}</div></div><button type="button" class="ml-btn ml-btn-ghost ml-btn-sm" data-org-copy-report="${escapeAttr(detail.runId)}">${ht('org.copyReport')}</button></div>${fallbackHtml}${renderOrganizeCompareStripHtml(detail)}<div class="ml-org-filter-bar"><div class="ml-org-pill-tabs">${filterTabs
    .map(
      ([k, labelKey, cnt]) => `<button type="button" class="ml-org-pill-tab ${
        state.organizeDetailFilter === k ? 'is-active' : ''
      }" data-org-detail-filter="${k}">${ht(labelKey)} <span class="ml-org-pill-cnt">${cnt}</span></button>`
    )
    .join('')}</div></div>${renderOrganizeChangesHtml(
    detail,
    state.organizeDetailFilter,
    state.lang,
    state.dreamUndoBusyKey
  )}`;
}

export function renderOrganizeView(): string {
  const dis = state.dreamBusy || state.dreamLock ? ' disabled' : '';
  const dryBtnLabel = state.dreamBusy
    ? escapeHtml(tr('wiki.working'))
    : `<span class="ml-label-full">${ht('org.btnDryRun')}</span><span class="ml-label-short">${ht('org.btnDryRunShort')}</span>`;
  const ruleDreamBtnLabel = state.dreamBusy
    ? escapeHtml(tr('wiki.working'))
    : `<span class="ml-label-full">${ht('circuit.runRuleDream')}</span><span class="ml-label-short">${ht('circuit.runRuleDreamShort')}</span>`;

  const topControlBarHtml = `<div class="ml-subbar ml-org-subbar"><div class="ml-subbar-group ml-org-subbar-left">${renderAutoDreamToggleBtnHtml()}${renderAutoDreamProgressPillHtml()}</div><div class="ml-subbar-group ml-org-subbar-right">${btn(`data-run-dream="dry" title="${at('org.btnDryRunTooltip')}"${dis}`, dryBtnLabel)}${btn(`data-run-dream="rule" title="${at('circuit.runRuleDreamTooltip')}"${dis}`, ruleDreamBtnLabel)}${renderHeliumDreamBtnHtml()}</div></div>`;

  const pinnedFallback = state.allMemories.filter((m) => m.pinned).length;
  const scoreboardHtml = state.scoreboard
    ? renderScoreboardAuditConsoleHtml({
        scoreboard: state.scoreboard,
        activeTab: state.scoreboardTab,
        scopeFilter: state.scoreboardScopeFilter,
        evalBusy: state.scoreboardEvalBusy,
        actionBusyKey: state.scoreboardActionBusyKey,
        pendingInboxCount: state.stats?.inbox ?? state.inboxItems.length,
        lang: state.lang,
      })
    : '';
  const healthAndCircuitHtml = renderHealthAndCircuitStripHtml({
    health: state.scoreboard ? null : state.health ?? state.stats?.health,
    circuit: state.dreamCircuit ?? state.stats?.dreamCircuit,
    zeroTokenMode: state.zeroTokenMode,
    maxIndexLines: state.autoDreamConfig.maxIndexLines ?? 200,
    maxIndexBytes: state.autoDreamConfig.maxIndexBytes ?? 4608,
    pinnedCountFallback: pinnedFallback > 0 ? pinnedFallback : undefined,
    lang: state.lang,
    resetBusy: state.circuitResetBusy,
  });

  const lockBannerHtml = renderDreamLockBannerHtml(
    state.dreamLock,
    state.lang,
    state.dreamUnlockConfirm,
    state.dreamUnlockBusy
  );

  const autonomyHintHtml = `<div class="ml-card-desc" style="margin:0;padding:6px 16px;font-size:11.5px;border-bottom:1px solid var(--b1);background:var(--bg1);">${ht(state.zeroTokenMode ? 'dream.autonomyHintZeroToken' : 'dream.autonomyHint')}</div>`;

  if (state.dreamHistory.length === 0) {
    const topNoticeHtml = state.dreamReport
      ? renderDreamReportCardHtml(
          state.dreamReport,
          state.lang,
          state.dreamBusy,
          state.dreamHeliumNotice,
          buildMemoryTitleMap()
        )
      : renderDreamHeliumNoticeHtml();
    const heliumEmptyDis = state.dreamBusy || Boolean(state.dreamLock) || state.zeroTokenMode ? ' disabled' : '';
    const heliumEmptyTitle = at(state.zeroTokenMode ? 'org.btnAiOrganizeZeroTokenTooltip' : 'org.btnAiOrganizeTooltip');
    return `${topControlBarHtml}${scoreboardHtml}${healthAndCircuitHtml}${lockBannerHtml}${autonomyHintHtml}${topNoticeHtml}<div class="ml-org-empty-wrap"><div class="ml-org-empty-card"><div class="ml-org-empty-icon" aria-hidden="true">✦</div><h3>${ht('org.emptyTitle')}</h3><p>${ht('org.emptyDesc')}</p><div class="ml-org-empty-actions">${btn(`data-run-dream="rule"${dis}`, ht('circuit.runRuleDream'))}${btn(`data-dream-helium="1" title="${heliumEmptyTitle}"${heliumEmptyDis}`, ht('org.emptyAiRun'), 'ml-btn-primary ml-btn-sm')}</div></div></div>`;
  }

  const filteredRuns = filterDreamHistoryRuns(state.dreamHistory, state.organizeRunFilter);
  const selectedRun =
    filteredRuns.find((r) => r.id === state.organizeSelectedRunId) ??
    filteredRuns[0] ??
    null;

  const filterSegHtml = (['all', 'ai', 'auto', 'triage'] as OrganizeRunFilter[])
    .map(
      (f) => `<button type="button" class="ml-org-seg-btn ${
        state.organizeRunFilter === f ? 'is-active' : ''
      }" data-org-run-filter="${f}">${ht(`org.filter.${f}` as I18nKey)}</button>`
    )
    .join('');

  const runListHtml =
    filteredRuns.length === 0
      ? `<div class="ml-org-no-runs">${ht('org.noFilteredRuns')}</div>`
      : filteredRuns
          .map((r) => {
            const isSelected = selectedRun?.id === r.id;
            const timeLabel = formatRelativeTime(r.ranAt, state.lang);
            const hasBeforeAfter =
              typeof r.beforeActive === 'number' && typeof r.afterActive === 'number';
            const deltaText = hasBeforeAfter
              ? tr('org.runDelta', {
                  before: r.beforeActive!,
                  after: r.afterActive!,
                  pages: r.wikiPagesCount ?? 0,
                })
              : tr('org.runDeltaSimple', {
                  scanned: r.scannedMemories ?? 0,
                  pages: r.wikiPagesCount ?? 0,
                });
            const chips: string[] = [];
            if ((r.addedCount ?? 0) > 0) {
              chips.push(
                `<span class="ml-org-tag is-ok">${ht('org.chip.added', { count: r.addedCount! })}</span>`
              );
            }
            if ((r.mergedCount ?? 0) > 0) {
              chips.push(
                `<span class="ml-org-tag is-blue">${ht('org.chip.merged', { count: r.mergedCount })}</span>`
              );
            }
            if ((r.supersededCount ?? 0) > 0) {
              chips.push(
                `<span class="ml-org-tag is-purple">${ht('org.chip.superseded', { count: r.supersededCount })}</span>`
              );
            }
            if ((r.archivedCount ?? 0) > 0) {
              chips.push(
                `<span class="ml-org-tag is-danger">${ht('org.chip.archived', { count: r.archivedCount })}</span>`
              );
            }
            if ((r.titlesCleanedCount ?? 0) > 0) {
              chips.push(
                `<span class="ml-org-tag is-warn">${ht('org.chip.cleaned', { count: r.titlesCleanedCount })}</span>`
              );
            }
            if (chips.length === 0) {
              chips.push(`<span class="ml-org-tag is-muted">${ht('org.chip.refreshOnly')}</span>`);
            }
            const tokText =
              r.mode === 'rule' || !r.estimatedTotalTokens || r.estimatedTotalTokens <= 0
                ? tr('dream.historyTokensZero')
                : tr('dream.historyTokensEst', {
                    tokens: formatCompactTokens(r.estimatedTotalTokens),
                  });
            const modelText =
              r.model || (r.mode === 'rule' ? tr('dream.engineLocal') : r.mode);

            return `<button type="button" class="ml-org-run-item ${
              isSelected ? 'is-selected' : ''
            }" data-org-select-run="${escapeAttr(r.id)}"><div class="ml-org-run-top"><div class="ml-org-run-badges">${renderOrganizeModeTriggerBadges(r.mode, r.trigger)}</div><span class="ml-org-run-time">${escapeHtml(timeLabel)}</span></div><div class="ml-org-run-delta">${escapeHtml(deltaText)}</div><div class="ml-org-run-chips">${chips.join('')}</div><div class="ml-org-run-foot"><span>${escapeHtml(modelText)}</span><span>${escapeHtml(tokText)}</span></div></button>`;
          })
          .join('');

  return `${topControlBarHtml}${scoreboardHtml}${healthAndCircuitHtml}${lockBannerHtml}${autonomyHintHtml}<div class="ml-org-split ${
    state.organizeMobileDetailOpen ? 'is-mobile-detail' : ''
  }"><aside class="ml-org-left"><div class="ml-org-left-head"><span class="ml-org-left-title">${ht('org.runsTitle', { count: filteredRuns.length })}</span><div class="ml-org-seg">${filterSegHtml}</div></div><div class="ml-org-run-list">${runListHtml}</div></aside><section class="ml-org-right">${renderOrganizeDetailPaneHtml(selectedRun)}</section></div>`;
}
