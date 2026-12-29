/**
 * Dedicated Inbox Triage (Master-Detail) and Import Views
 * (`src/mcp-app/views/inbox.ts`).
 */

import { getReasonTagLabel, getTypeLabel, type I18nKey } from '../i18n.js';
import { escapeAttr, escapeHtml, formatRelativeTime } from '../markdown.js';
import {
  SUPPORTED_APP_IMPORT_EXTENSIONS,
  type AppInboxItem,
  type InboxBucket,
  type InboxReasonTag,
} from '../types.js';
import {
  at,
  btn,
  ht,
  renderMdLocalized,
  renderTypeDot,
  tr,
} from '../modules/dom.js';
import {
  countInboxRecommendations,
  filterAndSortInboxByRecTab,
  formatReviewReason,
  hasHighConfidenceSimilar,
  localizeLintWarning,
  renderInboxEmptyStateHtml,
  resolveInboxRecommendation,
  resolveInboxScore,
} from '../modules/helpers.js';
import { getEffectiveInboxRecTab } from '../modules/selectors.js';
import { EDITABLE_MEMORY_TYPES, state } from '../modules/state.js';

export function renderBucketBadge(bucket: InboxBucket): string {
  const key: I18nKey =
    bucket === 'recommended'
      ? 'inbox.bucketLabel.recommended'
      : bucket === 'duplicate'
      ? 'inbox.bucketLabel.duplicate'
      : 'inbox.bucketLabel.chatter';
  return `<span class="ml-bucket-badge is-${bucket}">${ht(key)}</span>`;
}

export function renderInboxEditForm(item: AppInboxItem): string {
  const eid = escapeAttr(item.id);
  const dis = state.inboxBusy ? ' disabled' : '';
  return `<form class="ml-form" data-inbox-edit-form="${eid}"><input class="ml-input" name="title" value="${escapeAttr(item.title)}" required /><div class="ml-form-row"><select class="ml-input" name="type">${EDITABLE_MEMORY_TYPES.map(
    (mt) => `<option value="${mt}" ${item.type === mt ? 'selected' : ''}>${escapeHtml(getTypeLabel(state.lang, mt))}</option>`
  ).join('')}</select><input class="ml-input" name="scope" value="${escapeAttr(item.scope)}" placeholder="${at('form.scope')}" /><input class="ml-input" name="tags" value="${escapeAttr(item.tags.join(', '))}" placeholder="${at('form.tagsShort')}" /></div><textarea class="ml-textarea" name="content" rows="5" required>${escapeHtml(item.content)}</textarea><div class="ml-inbox-actions"><button type="submit" class="ml-btn ml-btn-primary ml-btn-sm"${dis}>${ht('inbox.saveApprove')}</button>${btn('data-inbox-cancel-edit="1"', ht('detail.cancel'))}</div></form>`;
}

export function renderScoreBadge(item: AppInboxItem, includeRecLabel = false): string {
  const rec = resolveInboxRecommendation(item);
  const score = resolveInboxScore(item);
  const scoreText = tr('inbox.scoreLabel', { score });
  const prefix = includeRecLabel
    ? `${tr(rec === 'keep' ? 'inbox.recBadge.keep' : 'inbox.recBadge.discard')} `
    : '';
  return `<span class="ml-score-pill is-${rec}">${escapeHtml(prefix + scoreText)}</span>`;
}

export function hasInboxHygieneDefect(item: AppInboxItem): boolean {
  return (
    (item.needsReview === true && item.reviewKind === 'hygiene') ||
    (Array.isArray(item.lintWarnings) && item.lintWarnings.length > 0)
  );
}

export function renderHygieneWarningChips(item: AppInboxItem): string {
  if (!hasInboxHygieneDefect(item)) return '';
  return `<span class="ml-gov-pill is-review">${ht('inbox.hygieneBadge')}</span>`;
}

export function renderReasonTagChips(item: AppInboxItem): string {
  const rec = resolveInboxRecommendation(item);
  const tags: InboxReasonTag[] = item.triage?.reasonTags ?? [];
  const hygieneChip = renderHygieneWarningChips(item);
  if (tags.length === 0 && !hygieneChip) return '';
  return `<div class="ml-reason-tags">${hygieneChip}${tags
    .slice(0, 3)
    .map(
      (tag) => `<span class="ml-reason-tag is-${rec}">${escapeHtml(getReasonTagLabel(state.lang, tag))}</span>`
    )
    .join('')}</div>`;
}

export function renderInboxListHtml(activeTab: 'keep' | 'discard'): string {
  const filtered = filterAndSortInboxByRecTab(state.inboxItems, activeTab);
  const dis = state.inboxBusy ? ' disabled' : '';

  if (filtered.length === 0) {
    return `<div class="ml-inbox-empty-wrap"><div class="ml-inbox-empty-card"><h3>${ht('inbox.bucketEmptyTitle')}</h3><p>${ht('inbox.bucketEmptyDesc')}</p><div class="ml-inbox-empty-actions">${btn(
      `data-inbox-rec-tab="${activeTab === 'keep' ? 'discard' : 'keep'}"`,
      ht(activeTab === 'keep' ? 'inbox.recBadge.discard' : 'inbox.recBadge.keep')
    )}${btn('data-nav="memories"', ht('nav.memories'), 'ml-btn-primary ml-btn-sm')}</div></div></div>`;
  }

  const active =
    filtered.find((i) => i.id === state.inboxActiveId) ??
    (window.innerWidth >= 860 ? filtered[0] ?? null : null);

  const listRowsHtml = filtered
    .map((item, idx) => {
      const eid = escapeAttr(item.id);
      const isSelectedRow = active?.id === item.id;
      const isChecked = state.inboxSelectedIds.has(item.id);
      const topicLabel = item.clusterLabel || item.scope;

      return `<div class="ml-inbox-row ${isSelectedRow ? 'is-selected' : ''}" data-inbox-select="${eid}" data-inbox-idx="${idx}"><input type="checkbox" data-inbox-check="${eid}" ${isChecked ? 'checked' : ''} aria-label="${escapeAttr(item.title)}" style="margin-top:3px;flex-shrink:0;" /><div class="ml-inbox-row-main"><div class="ml-inbox-row-top"><span class="ml-inbox-row-title">${renderTypeDot(item.type)}<span class="ml-inbox-row-title-text">${escapeHtml(item.title)}</span></span><span class="ml-inbox-row-actions">${renderScoreBadge(item, false)}</span></div>${renderReasonTagChips(item)}<div class="ml-inbox-row-meta"><span>${escapeHtml(topicLabel)}</span><span>·</span><span>${escapeHtml(formatRelativeTime(item.updatedAt, state.lang))}</span></div></div></div>`;
    })
    .join('');

  let previewHtml = `<div class="ml-detail-empty"><div style="font-weight:500;color:var(--t2);">${ht('detail.emptyTitle')}</div></div>`;
  if (active) {
    const eid = escapeAttr(active.id);
    const isEditing = state.inboxEditingId === active.id;
    const showDup = hasHighConfidenceSimilar(active);
    const isBatchDup = active.similar?.reason === '批内近重复候选';
    const hasBatchPrimaryInInbox = Boolean(
      isBatchDup &&
        active.similar?.id &&
        state.inboxItems.some((it) => it.id === active.similar!.id)
    );
    const isDiscardRec = resolveInboxRecommendation(active) === 'discard';
    const dupPct = active.similar ? Math.round(active.similar.similarity * 100) : 0;
    const hygieneDefect = hasInboxHygieneDefect(active);
    const lintWarnings = Array.isArray(active.lintWarnings)
      ? active.lintWarnings
          .map((w) => localizeLintWarning(w, state.lang))
          .filter(Boolean)
      : [];
    const hygieneDetailHtml = hygieneDefect
      ? `<div class="ml-gov-review-banner"><div><strong>${ht('inbox.hygieneBannerTitle')}</strong><div style="margin-top:2px;color:var(--t2);">${escapeHtml(
          lintWarnings.length > 0
            ? lintWarnings.join(' · ')
            : formatReviewReason(active.reviewReason, state.lang) ||
                tr('inbox.hygieneBannerFallback')
        )}</div></div></div>`
      : '';
    const topicLabel = active.clusterLabel || active.scope;
    const sourceLabel = active.source
      ? `${tr('inbox.fromSource', { connector: active.source.connector })} · ${formatRelativeTime(active.updatedAt, state.lang)}`
      : formatRelativeTime(active.updatedAt, state.lang);
    const itemAnalyzedLabel =
      active.triage?.analyzedBy === 'llm' && active.triage.model
        ? tr('inbox.analyzedByLlm', { model: active.triage.model })
        : tr('inbox.analyzedByHeuristic');

    previewHtml = isEditing
      ? `<div class="ml-editorial-wrap"><div class="ml-detail-header"><div class="ml-detail-title-row"><h2 class="ml-detail-title">${ht('detail.editHeading')}</h2>${btn('data-inbox-cancel-edit="1"', ht('detail.cancel'), 'ml-btn-ghost ml-btn-sm')}</div></div>${renderInboxEditForm(active)}</div>`
      : `<div class="ml-editorial-wrap"><div class="ml-detail-header"><div class="ml-meta-strip" style="margin-bottom:6px;">${renderScoreBadge(active, true)}<span class="ml-chip">${renderTypeDot(active.type)}${escapeHtml(getTypeLabel(state.lang, active.type))}</span><span>${escapeHtml(topicLabel)}</span><span class="ml-dot">·</span><span>${escapeHtml(sourceLabel)}</span></div><div class="ml-detail-title-row"><div style="display:flex;align-items:center;gap:8px;min-width:0;">${btn('data-inbox-back="1"', ht('detail.back'), 'ml-btn-ghost ml-btn-sm ml-back-btn')}<h2 class="ml-detail-title">${escapeHtml(active.title)}</h2></div><div class="ml-action-bar" style="flex-shrink:0;">${btn(
          `data-inbox-action="approve" data-inbox-id="${eid}"${dis}`,
          ht('inbox.keepToVault'),
          isDiscardRec ? 'ml-btn-sm' : 'ml-btn-primary ml-btn-sm'
        )}${
          showDup
            ? btn(`data-inbox-merge="${eid}"${dis}`, ht('inbox.mergeExisting'), 'ml-btn-warn ml-btn-sm')
            : ''
        }${btn(`data-inbox-edit="${eid}"${dis}`, ht('detail.edit'))}${btn(
          `data-inbox-action="reject" data-inbox-id="${eid}"${dis}`,
          ht('inbox.dismiss'),
          isDiscardRec ? 'ml-btn-danger-solid ml-btn-sm' : 'ml-btn-danger-ghost ml-btn-sm'
        )}</div></div>${renderReasonTagChips(active)}</div>${hygieneDetailHtml}${
          active.triage?.reason
            ? `<div class="ml-eval-rationale"><span><strong>${ht('inbox.reasonLabel')}</strong>${escapeHtml(
                localizeLintWarning(active.triage.reason, state.lang)
              )}</span><span class="ml-tag">${escapeHtml(itemAnalyzedLabel)}</span></div>`
            : ''
        }${
          showDup && active.similar
            ? `<div class="ml-dup-box"><div class="ml-dup-box-label"><span>${ht(isBatchDup ? 'inbox.dupBatchTitle' : 'inbox.dupHighTitle', { pct: dupPct })}</span>${
                isBatchDup
                  ? hasBatchPrimaryInInbox
                    ? btn(
                        `data-inbox-select="${escapeAttr(active.similar.id)}"`,
                        ht('inbox.viewBatchPrimary'),
                        'ml-btn-sm'
                      )
                    : ''
                  : btn(`data-inbox-merge="${eid}"${dis}`, ht('inbox.mergeExisting'))
              }</div><div class="ml-dup-box-ref">${ht(isBatchDup ? 'inbox.dupBatchPrefix' : 'inbox.dupExistingPrefix')}${escapeHtml(active.similar.title)}</div></div>`
            : ''
        }<div class="ml-md">${renderMdLocalized(active.content)}</div></div>`;
  }

  return `<div class="ml-inbox-split-wrap"><div class="ml-inbox-split ${state.inboxActiveId ? 'has-inbox-selection' : ''}"><div class="ml-inbox-list-pane">${listRowsHtml}</div><div class="ml-inbox-preview-pane">${previewHtml}</div></div></div>`;
}

export function renderInboxView(): string {
  const inboxCount = state.inboxItems.length;
  if (inboxCount === 0) {
    return `<div class="ml-inbox-stage" style="padding:0;overflow:hidden;display:flex;flex-direction:column;">${renderInboxEmptyStateHtml(
      state.lang,
      Boolean(state.ingestBusy)
    )}</div>`;
  }

  const counts = countInboxRecommendations(state.inboxItems);
  const activeTab = getEffectiveInboxRecTab();
  const visibleList = filterAndSortInboxByRecTab(state.inboxItems, activeTab);
  const checkedInList = visibleList.filter((i) => state.inboxSelectedIds.has(i.id));
  const allSelected = visibleList.length > 0 && checkedInList.length === visibleList.length;
  const dis = state.inboxBusy ? ' disabled' : '';

  let confirmBarHtml = '';
  if (state.inboxPendingConfirm && state.inboxPendingConfirm.ids.length > 0) {
    const p = state.inboxPendingConfirm;
    const isApprove = p.action === 'approve';
    const msgKey: I18nKey = isApprove ? 'inbox.confirmKeepSel' : 'inbox.confirmCancelSel';
    const autoHintHtml = isApprove
      ? `<span style="color:var(--t2);font-size:11.5px;"> · ${ht('inbox.confirmKeepAutoHint')}</span>`
      : '';
    confirmBarHtml = `<div class="ml-inbox-confirm-bar ${isApprove ? 'is-approve' : ''}"><span>${ht(msgKey, { count: p.ids.length })}${autoHintHtml}</span><div class="ml-action-bar">${btn('data-inbox-abort-cancel="1"', ht('detail.cancel'))}${btn(`data-inbox-confirm-cancel="1"${dis}`, ht(isApprove ? 'inbox.confirmKeepBtn' : 'inbox.cancelConfirmBtn'), isApprove ? 'ml-btn-primary ml-btn-sm' : 'ml-btn-danger-solid ml-btn-sm')}</div></div>`;
  }

  const contextualActionsHtml =
    checkedInList.length > 0
      ? activeTab === 'keep'
        ? `${btn(`data-inbox-batch-sel="approve"${dis}`, ht('inbox.bulkApproveSelected', { count: checkedInList.length }), 'ml-btn-primary ml-btn-sm')}${btn(`data-inbox-batch-sel="reject"${dis}`, ht('inbox.bulkIgnoreSelected'))}`
        : `${btn(`data-inbox-batch-sel="reject"${dis}`, ht('inbox.bulkClearIgnore', { count: checkedInList.length }), 'ml-btn-danger ml-btn-sm')}${btn(`data-inbox-batch-sel="approve"${dis}`, ht('inbox.bulkSwitchApprove'))}`
      : '';

  const inboxSubbarHtml = `<div class="ml-subbar"><div class="ml-subbar-group"><div class="ml-segmented" role="tablist" aria-label="Inbox recommendations"><button type="button" role="tab" aria-selected="${activeTab === 'keep' ? 'true' : 'false'}" class="ml-seg-tab ${activeTab === 'keep' ? 'is-active' : ''}" data-inbox-rec-tab="keep"><span class="ml-dot-ok" aria-hidden="true"></span><span>${ht('inbox.segKeep', { count: counts.keep })}</span></button><button type="button" role="tab" aria-selected="${activeTab === 'discard' ? 'true' : 'false'}" class="ml-seg-tab ${activeTab === 'discard' ? 'is-active' : ''}" data-inbox-rec-tab="discard"><span style="display:inline-block;width:6px;height:6px;border-radius:50%;background:var(--t3);" aria-hidden="true"></span><span>${ht('inbox.segIgnore', { count: counts.discard })}</span></button></div></div><div class="ml-subbar-group"><label style="display:inline-flex;align-items:center;gap:6px;font-size:12px;color:var(--t2);cursor:pointer;user-select:none;"><input type="checkbox" id="ml-inbox-select-all" ${allSelected ? 'checked' : ''} /><span>${ht('inbox.selectAllFraction', { checked: checkedInList.length, total: visibleList.length })}</span></label>${contextualActionsHtml}${btn(`data-inbox-analyze="1"${state.inboxAnalyzing || state.inboxBusy ? ' disabled' : ''}`, escapeHtml(state.inboxAnalyzing ? tr('inbox.analyzing') : tr('inbox.aiReevalShort')), 'ml-btn-ghost ml-btn-sm')}</div></div>`;

  const totalVaultInbox = Math.max(state.stats?.inbox ?? 0, state.inboxItems.length);
  const truncatedBannerHtml =
    totalVaultInbox > state.inboxItems.length
      ? `<div class="ml-banner ml-banner-info" style="margin:8px 14px 0;"><span>${ht('inbox.truncatedBanner', { loaded: state.inboxItems.length, total: totalVaultInbox })}</span></div>`
      : '';

  return `${inboxSubbarHtml}${truncatedBannerHtml}${confirmBarHtml}<div class="ml-inbox-stage" style="padding:0;overflow:hidden;display:flex;flex-direction:column;">${renderInboxListHtml(activeTab)}</div>`;
}

export function renderImportView(): string {
  const acceptExts = SUPPORTED_APP_IMPORT_EXTENSIONS.join(',');
  const localScanning = state.ingestBusy === 'local-files';
  const dis = state.importBusy ? ' disabled' : '';
  const idis = state.ingestBusy ? ' disabled' : '';
  const inboxCount = Math.max(state.stats?.inbox ?? 0, state.inboxItems.length);
  const pendingLinkHtml =
    inboxCount > 0
      ? `<div class="ml-banner ml-banner-info" style="margin:0;"><span>${ht('import.pendingHint', { count: inboxCount })}</span>${btn('data-nav="inbox"', ht('empty.reviewInbox'), 'ml-btn-sm')}</div>`
      : '';

  return `<div class="ml-scroll-view"><div class="ml-import-center"><div class="ml-import-header"><h2>${ht('import.heroTitle')}</h2><p>${ht('import.heroSub')}</p></div>${pendingLinkHtml}${
    state.importBanner
      ? `<div class="ml-banner ${state.importBanner.ok ? 'ml-banner-success' : 'ml-banner-danger'}" style="margin:0;"><span>${escapeHtml(state.importBanner.text)}</span>${state.importBanner.inboxCreated ? btn('data-nav="inbox"', ht('empty.reviewInbox')) : ''}</div>`
      : ''
  }${
    state.ingestBanner
      ? `<div class="ml-banner ${state.ingestBanner.ok ? 'ml-banner-success' : 'ml-banner-danger'}" style="margin:0;"><span>${escapeHtml(state.ingestBanner.text)}</span><div style="display:flex;gap:6px;">${state.ingestBanner.canFullRescan ? btn('data-ingest="antigravity" data-full-sync="1"', ht('settings.scanFullRescan')) : ''}${state.ingestBanner.inboxCreated ? btn('data-nav="inbox"', ht('empty.reviewInbox')) : ''}</div></div>`
      : ''
  }<section class="ml-import-hero-drop ${state.dropActive ? 'is-dragover' : ''}" id="ml-dropzone"><input type="file" id="ml-folder-input" webkitdirectory multiple style="display:none;" /><input type="file" id="ml-file-input" multiple accept="${escapeAttr(acceptExts)}" style="display:none;" /><div class="ml-import-hero-icon" aria-hidden="true"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/></svg></div><div class="ml-import-hero-title">${escapeHtml(state.importBusy ? tr('settings.importingFiles') : tr('import.dropHeroTitle'))}</div><div class="ml-import-hero-formats">${ht('import.dropHeroFormats')}</div><div class="ml-import-hero-actions">${btn(`data-browse-folder="1"${dis}`, ht('settings.browseFolder'), 'ml-btn-primary ml-btn-sm')}${btn(`data-browse-files="1"${dis}`, ht('settings.browseFiles'))}</div><form class="ml-form ml-import-local-inline" id="ml-local-path-form"><div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center;"><input class="ml-input" style="flex:1;min-width:170px;" id="ml-local-path" name="path" placeholder="${at('settings.localPathPlaceholder')}" required /><input class="ml-input" style="width:130px;font-size:12px;" name="scope" placeholder="${at('settings.localScopePlaceholder')}" /><button type="submit" class="ml-btn ml-btn-sm"${localScanning || state.importBusy ? ' disabled' : ''}>${escapeHtml(localScanning ? tr('settings.localScanning') : tr('settings.localScanBtn'))}</button></div></form></section><section class="ml-import-source-list"><div class="ml-import-source-row"><div class="ml-import-source-info"><div class="ml-import-source-badge is-agy" aria-hidden="true">A</div><div style="min-width:0;"><div class="ml-import-source-title">${ht('import.sourceAgyTitle')}</div><div class="ml-import-source-desc">${ht('import.sourceAgyDesc')}</div></div></div><div class="ml-action-bar" style="flex-shrink:0;">${btn(`data-ingest="antigravity"${idis}`, escapeHtml(state.ingestBusy === 'antigravity' ? tr('settings.scanningAgy') : tr('import.sourceAgyBtn')), 'ml-btn-subtle ml-btn-sm')}${btn(`data-ingest="antigravity" data-full-sync="1"${idis}`, ht('settings.scanFullRescan'), 'ml-btn-ghost ml-btn-sm')}</div></div><div class="ml-import-source-row"><div class="ml-import-source-info"><div class="ml-import-source-badge is-claude" aria-hidden="true">C</div><div style="min-width:0;"><div class="ml-import-source-title">${ht('import.sourceClaudeTitle')}</div><div class="ml-import-source-desc">${ht('import.sourceClaudeDesc')}</div></div></div>${btn(`data-ingest="agent-jsonl"${idis}`, escapeHtml(state.ingestBusy === 'agent-jsonl' ? tr('settings.scanningOther') : tr('import.sourceClaudeBtn')))}</div><div class="ml-import-source-row"><div class="ml-import-source-info"><div class="ml-import-source-badge is-web" aria-hidden="true">W</div><div style="min-width:0;"><div class="ml-import-source-title">${ht('import.sourceWebTitle')}</div><div class="ml-import-source-desc">${ht('import.sourceWebDesc')}</div></div></div><form class="ml-import-web-form" id="ml-url-import-form"><input class="ml-input" id="ml-import-url" name="url" type="url" placeholder="https://docs.example.com/..." required /><button type="submit" class="ml-btn ml-btn-sm"${dis}>${ht('import.sourceWebBtn')}</button></form></div></section><section class="ml-import-paste-drawer"><button type="button" class="ml-import-paste-toggle" data-toggle-import-paste="1" aria-expanded="${state.importPasteOpen ? 'true' : 'false'}"><span>${ht('import.pasteDrawerTitle')}</span><span style="color:var(--t3);">${ht(state.importPasteOpen ? 'import.pasteCollapse' : 'import.pasteExpand')}</span></button>${
    state.importPasteOpen
      ? `<div class="ml-import-paste-body"><form class="ml-form" id="ml-md-import-form" style="margin-top:12px;"><textarea class="ml-textarea" name="content" rows="4" placeholder="${at('settings.mdContentPlaceholder')}" required></textarea><div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;"><div style="display:flex;gap:6px;flex:1;min-width:180px;"><input class="ml-input" id="ml-import-title" name="title" placeholder="${at('settings.mdTitlePlaceholder')}" /><input class="ml-input" style="max-width:140px;" id="ml-import-scope" name="scope" value="global" placeholder="${at('form.scope')}" /></div><button type="submit" class="ml-btn ml-btn-primary ml-btn-sm"${dis}>${ht('settings.mdImportBtn')}</button></div></form></div>`
      : ''
  }</section></div></div>`;
}
