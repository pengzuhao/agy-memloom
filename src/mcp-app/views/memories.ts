/**
 * Memories 3-Column Craft View & Shared Memory Detail Renderer
 * (`src/mcp-app/views/memories.ts`).
 */

import { getClusterColor, type GraphCanvasNode } from '../graph.js';
import { getStatusLabel, getTypeLabel } from '../i18n.js';
import {
  escapeAttr,
  escapeHtml,
  formatRelativeTime,
  highlightTerms,
} from '../markdown.js';
import { isMemoryExpired, type AppMemorySummary } from '../types.js';
import { getLockModeLabel } from '../modules/actions-governance.js';
import {
  at,
  btn,
  ht,
  isDarkTheme,
  renderMdLocalized,
  renderTypeDot,
  tr,
} from '../modules/dom.js';
import {
  cleanTakeawayFallback,
  formatLockElapsed,
  formatReviewReason,
} from '../modules/helpers.js';
import {
  buildMemoryTopicLookup,
  getEffectiveGraphInput,
  getVisibleMemories,
} from '../modules/selectors.js';
import { EDITABLE_MEMORY_TYPES, state } from '../modules/state.js';

export function renderOnboardingActionCards(): string {
  const scanning = state.ingestBusy === 'antigravity';
  return `<div class="ml-action-cards"><button type="button" class="ml-action-card" data-ingest="antigravity" ${scanning ? 'disabled' : ''}><span class="ml-action-card-title">${ht(scanning ? 'empty.card.scan.scanning' : 'empty.card.scan.title')}</span><span class="ml-action-card-desc">${ht('empty.card.scan.desc')}</span><span class="ml-action-card-cta">${ht(scanning ? 'empty.card.scan.working' : 'empty.card.scan.cta')}</span></button><button type="button" class="ml-action-card" data-open-create="1"><span class="ml-action-card-title">${ht('empty.card.create.title')}</span><span class="ml-action-card-desc">${ht('empty.card.create.desc')}</span><span class="ml-action-card-cta">${ht('empty.card.create.cta')}</span></button><button type="button" class="ml-action-card" data-nav="import"><span class="ml-action-card-title">${ht('empty.card.import.title')}</span><span class="ml-action-card-desc">${ht('empty.card.import.desc')}</span><span class="ml-action-card-cta">${ht('empty.card.import.cta')}</span></button></div>`;
}

export function renderOnboardingBanners(): string {
  const pendingInbox = state.stats?.inbox ?? state.inboxItems.length;
  return `${pendingInbox > 0 ? `<div class="ml-banner ml-banner-info"><span>${ht('empty.pendingInbox', { count: pendingInbox })}</span>${btn('data-nav="inbox"', ht('empty.reviewInbox'), 'ml-btn-primary ml-btn-sm')}</div>` : ''}${state.ingestBanner ? `<div class="ml-banner ${state.ingestBanner.ok ? 'ml-banner-success' : 'ml-banner-danger'}"><span>${escapeHtml(state.ingestBanner.text)}</span><div style="display:flex;gap:6px;">${state.ingestBanner.canFullRescan ? btn('data-ingest="antigravity" data-full-sync="1"', ht('settings.scanFullRescan')) : ''}${state.ingestBanner.inboxCreated ? btn('data-nav="inbox"', ht('empty.reviewInbox')) : ''}</div></div>` : ''}`;
}

export function renderMemoryDetailContent(opts?: {
  inGraphInspector?: boolean;
  inWikiHandbook?: boolean;
  graphNode?: GraphCanvasNode;
}): string {
  const inInspector = Boolean(opts?.inGraphInspector);
  const inHandbook = Boolean(opts?.inWikiHandbook);
  const isSample = inInspector && state.graphSampleMode;

  if (!inInspector && !inHandbook && !state.selectedId) {
    return `<div class="ml-detail-empty"><div style="font-weight:500;color:var(--t2);">${ht('detail.emptyTitle')}</div><div>${ht('detail.emptyHint')}</div></div>`;
  }
  if (inHandbook && !state.wikiSelectedMemoryId) {
    return `<div class="ml-detail-empty"><div style="font-weight:500;color:var(--t2);">${ht('wiki.selectEntryPrompt')}</div></div>`;
  }

  if (state.detailLoading && (!state.detailMemory || state.detailMemory.id !== state.selectedId)) {
    return `<div>${
      inInspector
        ? `<div class="ml-detail-header"><div class="ml-detail-title-row"><h2 class="ml-detail-title">${escapeHtml(opts?.graphNode?.title ?? '')}</h2><button type="button" class="ml-btn ml-btn-ghost ml-btn-sm" data-graph-close-inspector="1">×</button></div></div>`
        : ''
    }<div class="ml-detail-empty"><div class="ml-spinner"></div><span>${ht('detail.loading')}</span></div></div>`;
  }

  const m = state.detailMemory;
  if (!m) {
    return `<div>${
      inInspector
        ? `<div class="ml-detail-header"><div class="ml-detail-title-row"><h2 class="ml-detail-title">${escapeHtml(opts?.graphNode?.title ?? '')}</h2><button type="button" class="ml-btn ml-btn-ghost ml-btn-sm" data-graph-close-inspector="1">×</button></div></div>`
        : ''
    }<div class="ml-detail-empty"><span>${ht('detail.loadError')}</span></div></div>`;
  }

  if (state.editingDetail && !isSample) {
    return `<div><div class="ml-detail-header"><div class="ml-detail-title-row"><h2 class="ml-detail-title">${ht('detail.editHeading')}</h2><button type="button" class="ml-btn ml-btn-ghost ml-btn-sm" data-cancel-edit="1">${ht('detail.cancel')}</button></div></div><form class="ml-form" id="ml-edit-form"><div class="ml-field"><label class="ml-label" for="edit-title">${ht('form.title')}</label><input class="ml-input" id="edit-title" name="title" required value="${escapeAttr(m.title)}" /></div><div class="ml-form-row"><div class="ml-field"><label class="ml-label" for="edit-type">${ht('form.type')}</label><select class="ml-input" id="edit-type" name="type">${EDITABLE_MEMORY_TYPES.map(
      (mt) => `<option value="${mt}" ${m.type === mt ? 'selected' : ''}>${escapeHtml(getTypeLabel(state.lang, mt))}</option>`
    ).join('')}</select></div><div class="ml-field"><label class="ml-label" for="edit-scope">${ht('form.scope')}</label><input class="ml-input" id="edit-scope" name="scope" value="${escapeAttr(m.scope)}" /></div><div class="ml-field"><label class="ml-label" for="edit-tags">${ht('form.tags')}</label><input class="ml-input" id="edit-tags" name="tags" value="${escapeAttr(m.tags.join(', '))}" /></div></div><div class="ml-gov-form-grid"><div class="ml-field"><label class="ml-label" for="edit-keywords">${ht('gov.keywords')}</label><input class="ml-input" id="edit-keywords" name="keywords" value="${escapeAttr((m.keywords ?? []).join(', '))}" placeholder="${at('gov.keywordsPlaceholder')}" /></div><div class="ml-field"><label class="ml-label" for="edit-expires">${ht('gov.expiresInputLabel')}</label><input class="ml-input" id="edit-expires" name="expiresAt" type="date" value="${escapeAttr(m.expiresAt ? m.expiresAt.slice(0, 10) : '')}" /></div></div><div class="ml-field"><label class="ml-label" for="edit-anchors">${ht('gov.anchors')}</label><textarea class="ml-textarea" id="edit-anchors" name="anchors" rows="2" placeholder="${at('gov.anchorsPlaceholder')}">${escapeHtml((m.anchors ?? []).join('\n'))}</textarea></div><div class="ml-gov-check-row"><label class="ml-auto-toggle-label"><input type="checkbox" id="edit-pinned" name="pinned" value="1" ${m.pinned ? 'checked' : ''} /><span>${ht('gov.pinnedToggle')}</span></label><label class="ml-auto-toggle-label"><input type="checkbox" id="edit-needs-review" name="needsReview" value="1" ${m.needsReview ? 'checked' : ''} /><span>${ht('gov.needsReviewToggle')}</span></label></div><div class="ml-field"><label class="ml-label" for="edit-review-reason">${ht('gov.reviewReasonLabel')}</label><input class="ml-input" id="edit-review-reason" name="reviewReason" value="${escapeAttr(m.reviewReason ?? '')}" placeholder="${at('gov.reviewReasonPlaceholder')}" /></div><div class="ml-field"><label class="ml-label" for="edit-content">${ht('form.content')}</label><textarea class="ml-textarea" id="edit-content" name="content" rows="9" required>${escapeHtml(m.content)}</textarea></div><div class="ml-action-bar"><button type="submit" class="ml-btn ml-btn-primary"${state.crudBusy ? ' disabled' : ''}>${ht('detail.saveChanges')}</button><button type="button" class="ml-btn" data-cancel-edit="1"${state.crudBusy ? ' disabled' : ''}>${ht('detail.cancel')}</button></div></form></div>`;
  }

  const handbookChapter = state.wikiHandbook?.chapters.find((ch) =>
    ch.items.some((it) => it.id === m.id)
  );
  const summaryMatch =
    state.memories.find((it) => it.id === m.id) ?? state.allMemories.find((it) => it.id === m.id);
  const clusterId =
    opts?.graphNode?.cluster || summaryMatch?.cluster || handbookChapter?.id || m.scope || 'global';
  const clusterLabel =
    opts?.graphNode?.clusterLabel ||
    summaryMatch?.clusterLabel ||
    handbookChapter?.label ||
    m.scope;
  const clusterColor = getClusterColor(
    clusterId,
    summaryMatch?.clusterColorIndex ?? handbookChapter?.colorIndex,
    isDarkTheme()
  );
  const takeaway = cleanTakeawayFallback(opts?.graphNode?.takeaway ?? m.summary);
  const supersedesId = m.supersedes ?? opts?.graphNode?.supersedes;
  const supersededById = m.supersededBy ?? opts?.graphNode?.supersededBy;

  const findTitleById = (targetId: string): string => {
    const fromGraph = getEffectiveGraphInput().nodes.find((n) => n.id === targetId)?.title;
    if (fromGraph) return fromGraph;
    const fromLineage = state.detailLineage.find((l) => l.id === targetId)?.title;
    if (fromLineage) return fromLineage;
    return targetId;
  };

  let evoCalloutHtml = '';
  if (supersedesId) {
    const jumpAttr = inInspector
      ? `data-graph-jump="${escapeAttr(supersedesId)}"`
      : `data-select-memory="${escapeAttr(supersedesId)}"`;
    evoCalloutHtml = `<div class="ml-inspector-evo"><div class="ml-inspector-evo-title">${ht('graph.inspectorEvoTitle')}</div><div><span>${ht('graph.inspectorSupersedes')}</span><button type="button" class="ml-evo-jump-link" ${jumpAttr}>${escapeHtml(findTitleById(supersedesId))}</button></div></div>`;
  } else if (supersededById) {
    const jumpAttr = inInspector
      ? `data-graph-jump="${escapeAttr(supersededById)}"`
      : `data-select-memory="${escapeAttr(supersededById)}"`;
    evoCalloutHtml = `<div class="ml-inspector-evo is-old"><div class="ml-inspector-evo-title">${ht('graph.inspectorSupersededBy')}</div><div><span>${ht('graph.inspectorLatest')}</span><button type="button" class="ml-evo-jump-link" ${jumpAttr}>${escapeHtml(findTitleById(supersededById))}</button></div></div>`;
  }

  const isConfirmingDelete = state.confirmDeleteId === m.id;
  const expiredNow = isMemoryExpired(m.expiresAt);
  const govPillsHtml = `${m.pinned ? `<span class="ml-gov-pill is-pin">${ht('gov.pinned')}</span>` : ''}${m.needsReview ? `<span class="ml-gov-pill is-review">${ht('gov.needsReview')}</span>` : ''}${
    m.expiresAt
      ? `<span class="ml-gov-pill ${expiredNow ? 'is-expired' : ''}">${
          expiredNow
            ? ht('gov.expired')
            : ht('gov.expiresAt', { date: m.expiresAt.slice(0, 10) })
        }</span>`
      : ''
  }`;
  const reviewBannerHtml =
    !isSample && m.needsReview
      ? `<div class="ml-gov-review-banner"><div><strong>${ht('gov.reviewBannerTitle')}</strong><div style="margin-top:2px;color:var(--t2);">${escapeHtml(formatReviewReason(m.reviewReason, state.lang) || tr('gov.reviewBannerDefault'))}</div></div>${btn(`data-clear-review="${escapeAttr(m.id)}"${state.flagReviewBusy ? ' disabled' : ''}`, ht('gov.clearReview'))}</div>`
      : '';
  const flagReviewFormHtml =
    !isSample && state.flagReviewOpen && !m.needsReview
      ? `<form class="ml-gov-flag-form" id="ml-flag-review-form" data-mem-id="${escapeAttr(m.id)}"><span style="font-size:12px;color:var(--t2);">${ht('gov.flagReviewPrompt')}</span><input class="ml-input" style="flex:1;min-width:160px;" name="reason" placeholder="${at('gov.reviewReasonPlaceholder')}" /><button type="submit" class="ml-btn ml-btn-primary ml-btn-sm"${state.flagReviewBusy ? ' disabled' : ''}>${ht('gov.flagReviewConfirm')}</button>${btn('data-cancel-flag-review="1"', ht('detail.cancel'))}</form>`
      : '';
  const keywordsBlockHtml =
    m.keywords && m.keywords.length > 0
      ? `<div class="ml-gov-block"><div class="ml-gov-block-title">${ht('gov.keywords')}</div><div class="ml-keyword-list">${m.keywords
          .map((kw) => `<span class="ml-tag">${escapeHtml(kw)}</span>`)
          .join('')}</div></div>`
      : '';
  const anchorsBlockHtml =
    m.anchors && m.anchors.length > 0
      ? `<div class="ml-gov-block"><div class="ml-gov-block-title">${ht('gov.anchors')}</div><div class="ml-anchor-list">${m.anchors
          .map(
            (anc) => `<div class="ml-anchor-item"><span>${escapeHtml(anc)}</span>${btn(`data-copy-text="${escapeAttr(anc)}"`, ht('detail.copyCode'), 'ml-btn-ghost ml-btn-sm')}</div>`
          )
          .join('')}</div></div>`
      : '';
  const effectiveTrust =
    m.trustLevel === 'untrusted' || m.trustLevel === 'auto' || m.trustLevel === 'verified'
      ? m.trustLevel
      : m.status === 'inbox'
        ? 'auto'
        : 'verified';
  const verifiedBadgeHtml =
    !inInspector && m.status === 'active'
      ? effectiveTrust === 'verified'
        ? `<span style="margin-left:auto;font-size:11.5px;color:var(--status-ok);font-weight:500;">${ht('memories.verifiedRecall')}</span>`
        : effectiveTrust === 'auto'
          ? `<span style="margin-left:auto;font-size:11.5px;color:var(--status-warn);font-weight:500;">${ht('memories.autoRecall')}</span>`
          : `<span style="margin-left:auto;font-size:11.5px;color:var(--status-danger);font-weight:500;">${ht('memories.untrustedRecall')}</span>`
      : '';

  const innerHtml = `<div class="ml-detail-header"><div class="ml-meta-strip" style="margin-bottom:6px;"><span class="ml-chip">${renderTypeDot(m.type)}${escapeHtml(getTypeLabel(state.lang, m.type))}</span><span class="ml-dot">·</span><span class="ml-chip"><span class="ml-dot" style="background:${escapeAttr(clusterColor)};"></span>${escapeHtml(clusterLabel)}</span><span class="ml-dot">·</span><span>${escapeHtml(m.scope)}</span><span class="ml-dot">·</span><span>${escapeHtml(tr('detail.updatedAt', { time: formatRelativeTime(m.updatedAt, state.lang) }))}</span>${m.status !== 'active' ? `<span class="ml-badge is-warn">${escapeHtml(getStatusLabel(state.lang, m.status))}</span>` : ''}${govPillsHtml}</div><div class="ml-detail-title-row"><div style="display:flex;align-items:center;gap:8px;min-width:0;">${
    inInspector
      ? btn('data-graph-close-inspector="1"', ht('graph.backToGraph'), 'ml-btn-ghost ml-btn-sm ml-back-btn')
      : inHandbook
      ? btn('data-wiki-back-handbook="1"', ht('wiki.handbookBack'), 'ml-btn-ghost ml-btn-sm ml-back-btn')
      : btn('data-back-list="1"', ht('detail.back'), 'ml-btn-ghost ml-btn-sm ml-back-btn')
  }<h2 class="ml-detail-title">${escapeHtml(m.title)}</h2></div><div style="display:flex;align-items:center;gap:4px;flex-shrink:0;">${
    inInspector
      ? btn(`data-graph-close-inspector="1" aria-label="${at('graph.closeInspector')}"`, '×', 'ml-btn-ghost ml-btn-sm')
      : ''
  }</div></div>${
    isSample
      ? `<div class="ml-banner ml-banner-info" style="margin-bottom:0;"><span>${ht('graph.sampleNoteNotice')}</span>${btn(`data-graph-focus="${escapeAttr(m.id)}" data-graph-focus-title="${escapeAttr(m.title)}"`, ht('graph.focusLocal'))}</div>`
      : `<div class="ml-action-bar">${
          state.features.canAttachToChat
            ? btn('data-attach-chat="1"', ht('detail.attachChat'), inInspector || inHandbook ? 'ml-btn-sm' : 'ml-btn-primary ml-btn-sm')
            : ''
        }${btn('data-start-edit="1"', ht('detail.edit'), inHandbook ? 'ml-btn-primary ml-btn-sm' : 'ml-btn-sm')}${
          m.needsReview
            ? btn(`data-clear-review="${escapeAttr(m.id)}"${state.flagReviewBusy ? ' disabled' : ''}`, ht('gov.clearReview'))
            : btn(`data-open-flag-review="1"${state.flagReviewBusy ? ' disabled' : ''}`, ht('gov.flagReview'))
        }${btn('data-open-supersede="1"', ht('memories.recordEvolution'))}${
          inInspector
            ? btn(`data-graph-focus="${escapeAttr(m.id)}" data-graph-focus-title="${escapeAttr(m.title)}"`, ht('graph.focusLocal'), 'ml-btn-primary ml-btn-sm')
            : !inHandbook
            ? btn(`data-locate-graph="${escapeAttr(m.id)}"`, ht('graph.locateInGraph'))
            : ''
        }${btn('data-open-md="1"', ht('detail.openMd'))}<div class="ml-menu-wrap">${btn(`data-toggle-menu="1" aria-label="${at('detail.moreActions')}"`, '⋯', 'ml-btn-sm ml-btn-icon')}${
          state.detailMenuOpen
            ? `<div class="ml-menu" role="menu">${
                state.features.canAskAgent
                  ? `<button type="button" class="ml-menu-item" data-ask-agent="1">${ht('detail.askAgent')}</button>`
                  : ''
              }<button type="button" class="ml-menu-item" data-open-merge="1">${ht('detail.merge')}</button><button type="button" class="ml-menu-item" data-archive-memory="1">${ht('detail.archive')}</button><button type="button" class="ml-menu-item" data-copy-md="1">${ht('detail.copyMd')}</button><button type="button" class="ml-menu-item is-danger" data-prompt-delete="1">${ht('detail.delete')}</button></div>`
            : ''
        }</div><div class="ml-seg" role="group"><button type="button" class="ml-seg-btn ${state.detailRenderMode === 'rendered' ? 'is-active' : ''}" data-render-mode="rendered">${ht('detail.viewRendered')}</button><button type="button" class="ml-seg-btn ${state.detailRenderMode === 'raw' ? 'is-active' : ''}" data-render-mode="raw">${ht('detail.viewRaw')}</button></div>${verifiedBadgeHtml}</div>`
  }</div>${reviewBannerHtml}${flagReviewFormHtml}${
    takeaway
      ? `<div class="ml-takeaway-card"><div class="ml-takeaway-label">${ht('memories.takeawayLabel')}</div><div class="ml-takeaway-text">${escapeHtml(takeaway)}</div></div>`
      : ''
  }${evoCalloutHtml}${
    isConfirmingDelete && !isSample
      ? `<div class="ml-banner ml-banner-danger"><span>${ht('detail.deleteConfirm')}</span><div style="display:flex;gap:6px;">${btn(`data-confirm-delete="${escapeAttr(m.id)}"${state.crudBusy ? ' disabled' : ''}`, ht('detail.deleteConfirmBtn'), 'ml-btn-danger-solid ml-btn-sm')}${btn(`data-cancel-delete="1"${state.crudBusy ? ' disabled' : ''}`, ht('detail.cancel'))}</div></div>`
      : ''
  }${
    state.detailRenderMode === 'rendered'
      ? `<div class="ml-md">${renderMdLocalized(m.content)}</div>`
      : `<pre class="ml-raw-pre">${escapeHtml(m.content)}</pre>`
  }${anchorsBlockHtml}${keywordsBlockHtml}${
    m.tags.length > 0
      ? `<div class="ml-meta-strip" style="margin-top:18px;padding-top:14px;border-top:1px solid var(--b1);">${m.tags
          .map((tag) => `<span class="ml-tag">#${escapeHtml(tag)}</span>`)
          .join('')}</div>`
      : ''
  }${
    !isSample
      ? `<div class="ml-section"><button type="button" class="ml-disclosure-btn" data-toggle-meta="1">${ht('detail.metaToggle')} ${state.detailMetaOpen ? '▴' : '▾'}</button>${
          state.detailMetaOpen
            ? `<div class="ml-kv-grid"><div><div class="ml-kv-label">${ht('detail.metaFile')}</div><div class="ml-kv-val">${escapeHtml(m.filePath)}</div></div><div><div class="ml-kv-label">${ht('detail.metaValidWindow')}</div><div class="ml-kv-val">${escapeHtml((m.validFrom ?? m.createdAt).slice(0, 10))} → ${escapeHtml(m.validTo ? m.validTo.slice(0, 10) : tr('detail.metaPresent'))}</div></div><div><div class="ml-kv-label">${ht('detail.metaRecorded')}</div><div class="ml-kv-val">${escapeHtml((m.recordedAt ?? m.createdAt).slice(0, 19).replace('T', ' '))}</div></div><div><div class="ml-kv-label">${ht('detail.metaRecalls')}</div><div class="ml-kv-val">${ht('detail.metaRecallsVal', { count: m.accessCount, pct: Math.round(m.confidence * 100) })}</div></div>${
                m.source
                  ? `<div><div class="ml-kv-label">${ht('detail.metaSource')}</div><div class="ml-kv-val">${escapeHtml(m.source.connector)}: ${escapeHtml(m.source.ref)}</div></div>`
                  : ''
              }${
                state.detailBreakdown
                  ? `<div><div class="ml-kv-label">${ht('detail.metaScore')}</div><div class="ml-kv-val">BM25 ${state.detailBreakdown.bm25.toFixed(2)} · Vec ${state.detailBreakdown.vector.toFixed(2)} · Rec ${state.detailBreakdown.recency.toFixed(2)} · Scope ${state.detailBreakdown.scopeBoost.toFixed(2)}</div></div>`
                  : ''
              }</div>`
            : ''
        }</div>`
      : ''
  }${
    state.detailLineage.length > 1
      ? `<div class="ml-section"><h3 class="ml-section-title">${ht('detail.timeline')}</h3><div class="ml-timeline">${state.detailLineage
          .map(
            (node) => `<div class="ml-timeline-item ${node.id === m.id ? 'is-current' : ''}"><button type="button" class="ml-btn ml-btn-ghost ml-btn-sm" style="padding-left:0;text-align:left;" ${inInspector ? `data-graph-jump="${escapeAttr(node.id)}"` : `data-select-memory="${escapeAttr(node.id)}"`}><strong>${escapeHtml(node.title)}</strong></button><span class="ml-meta-strip"><span class="ml-badge ${node.status === 'active' ? 'is-success' : ''}">${escapeHtml(getStatusLabel(state.lang, node.status))}</span><span>${escapeHtml((node.validFrom ?? node.createdAt).slice(0, 10))}</span></span></div>`
          )
          .join('')}</div></div>`
      : ''
  }${
    !inInspector && state.detailRelated.length > 0
      ? `<div class="ml-section"><h3 class="ml-section-title">${ht('detail.related')}</h3><div class="ml-related-list">${state.detailRelated
          .map(
            (rel) => `<button type="button" class="ml-related-item" data-select-memory="${escapeAttr(rel.id)}"><span class="ml-conn-item-main">${renderTypeDot(rel.type)}<span class="ml-conn-item-title">${escapeHtml(rel.title)}</span></span><span class="ml-meta-strip" style="flex-shrink:0;"><span class="ml-tag">${escapeHtml(getTypeLabel(state.lang, rel.type))}</span><span>${Math.round(rel.similarity * 100)}%</span></span></button>`
          )
          .join('')}</div></div>`
      : ''
  }`;

  return inInspector ? `<div>${innerHtml}</div>` : `<div class="ml-editorial-wrap">${innerHtml}</div>`;
}

export function renderEmptyVaultState(): string {
  return `<div class="ml-scroll-view"><div class="ml-centered-col"><div class="ml-view-header"><div><h2 class="ml-view-title">${ht('empty.title')}</h2><p class="ml-view-sub">${ht('empty.subtitle')}</p></div><button type="button" class="ml-btn ml-btn-sm" data-nav="graph">${ht('nav.graph')}</button></div>${renderOnboardingBanners()}${renderOnboardingActionCards()}</div></div>`;
}

export function renderMemoryListItems(): string {
  if (state.searching) {
    return `<div class="ml-list-meta"><span>${ht('search.searching')}</span></div>`;
  }
  const lookup = buildMemoryTopicLookup();
  const visible = getVisibleMemories(lookup);
  const dark = isDarkTheme();

  if (visible.length === 0) {
    return `<div class="ml-detail-empty" style="padding:28px 16px;"><div>${ht('search.noMatches')}</div><button type="button" class="ml-btn ml-btn-sm" data-reset-filters="1">${ht('search.clearFilters')}</button></div>`;
  }

  const groups = new Map<string, { label: string; color: string; items: AppMemorySummary[] }>();
  visible.forEach((m) => {
    const resolved = lookup.byMemoryId.get(m.id);
    const cid = m.cluster || resolved?.id || m.scope || 'global';
    const topicMeta = lookup.byTopicId.get(cid);
    const label = m.clusterLabel || resolved?.label || topicMeta?.label || cid;
    const color = getClusterColor(
      cid,
      m.clusterColorIndex ?? resolved?.colorIndex ?? topicMeta?.colorIndex,
      dark
    );
    let grp = groups.get(cid);
    if (!grp) {
      grp = { label, color, items: [] };
      groups.set(cid, grp);
    }
    grp.items.push(m);
  });

  const sectionsHtml = Array.from(groups.entries())
    .map(([_cid, grp]) => {
      const rows = grp.items
        .map((m) => {
          const selected = m.id === state.selectedId;
          const snippetRaw = m.snippet || m.summary || '';
          const snippetHtml =
            m.matchedTerms && m.matchedTerms.length > 0
              ? highlightTerms(snippetRaw, m.matchedTerms)
              : escapeHtml(snippetRaw);
          const titleHtml =
            m.matchedTerms && m.matchedTerms.length > 0
              ? highlightTerms(m.title, m.matchedTerms)
              : escapeHtml(m.title);

          const rowGovHtml = `${m.pinned ? `<span class="ml-gov-pill is-pin">${ht('gov.pinned')}</span>` : ''}${m.needsReview ? `<span class="ml-gov-pill is-review">${ht('gov.needsReview')}</span>` : ''}${isMemoryExpired(m.expiresAt) ? `<span class="ml-gov-pill is-expired">${ht('gov.expired')}</span>` : ''}`;

          return `<button type="button" class="ml-mem-row ${selected ? 'is-selected' : ''}" data-select-memory="${escapeAttr(m.id)}"><div class="ml-mem-row-top"><span class="ml-mem-title-wrap">${renderTypeDot(m.type)}<span class="ml-mem-title">${titleHtml}</span></span><span class="ml-mem-time">${escapeHtml(formatRelativeTime(m.updatedAt, state.lang))}</span></div>${snippetHtml ? `<div class="ml-mem-snippet">${snippetHtml}</div>` : ''}<div class="ml-mem-foot"><span class="ml-tag ml-type-pill">${escapeHtml(getTypeLabel(state.lang, m.type))}</span><span>${escapeHtml(m.scope)}</span>${rowGovHtml}${m.status !== 'active' ? `<span class="ml-badge is-warn">${escapeHtml(getStatusLabel(state.lang, m.status))}</span>` : ''}${typeof m.score === 'number' ? `<span style="margin-left:auto;">${Math.round(m.score * 100)}%</span>` : ''}</div></button>`;
        })
        .join('');

      return `<div><div class="ml-group-sticky-head"><span class="ml-group-sticky-label"><span class="ml-dot" style="background:${escapeAttr(grp.color)};"></span><span>${escapeHtml(grp.label)}</span></span><span class="ml-cat-count">${grp.items.length}</span></div>${rows}</div>`;
    })
    .join('');

  return `${state.asOf ? `<div class="ml-list-meta"><span>${ht('search.asOfPrefix', { date: state.asOf.slice(0, 10) })}</span><button type="button" class="ml-btn ml-btn-ghost ml-btn-sm" data-clear-chip="asOf">×</button></div>` : ''}${sectionsHtml}`;
}

export function renderMemoriesView(): string {
  const hasFilters =
    Boolean(state.searchQuery.trim()) ||
    state.filterType !== 'all' ||
    state.filterGovernance !== 'all' ||
    Boolean(state.filterTopic) ||
    Boolean(state.filterScope) ||
    Boolean(state.asOf) ||
    state.includeSuperseded;

  const isBrandNewVault =
    !state.bootstrapping &&
    !hasFilters &&
    state.memories.length === 0 &&
    (state.stats?.active ?? 0) === 0;

  if (isBrandNewVault) {
    return renderEmptyVaultState();
  }

  const lookup = buildMemoryTopicLookup();
  const visible = getVisibleMemories(lookup);
  const dark = isDarkTheme();
  const catalog = state.allMemories.length > 0 ? state.allMemories : state.memories;

  const typeCounts: Record<string, number> = {};
  for (const m of catalog) {
    if (m.status === 'active') {
      typeCounts[m.type] = (typeCounts[m.type] ?? 0) + 1;
    }
  }
  const hasFullActiveCatalog = state.allMemories.length > 0 && state.allMemories.length >= (state.stats?.active ?? 0);
  const totalCount = state.stats?.active ?? catalog.length;
  const timeActive = Boolean(state.asOf || state.includeSuperseded || state.memoriesFilterPopoverOpen);

  const needsReviewCount = hasFullActiveCatalog
    ? catalog.filter((m) => m.status === 'active' && m.needsReview).length
    : (state.health?.needsReviewCount ??
      catalog.filter((m) => m.status === 'active' && m.needsReview).length);
  const pinnedCount = catalog.filter((m) => m.status === 'active' && m.pinned).length;

  const sidebarHtml = `<aside class="ml-mem-cat-pane ${state.memoriesCatOpen ? 'is-mobile-open' : ''}" aria-label="Memory categories"><div><div class="ml-cat-section-title">${ht('memories.catByType')}</div><div class="ml-cat-list"><button type="button" class="ml-cat-btn ${state.filterType === 'all' && state.filterGovernance === 'all' && !state.filterTopic ? 'is-active' : ''}" data-filter-type="all"><span class="ml-cat-btn-label"><span>${ht('memories.catAllMemories')}</span></span><span class="ml-cat-count">${totalCount}</span></button>${
    needsReviewCount > 0 || state.filterGovernance === 'needsReview'
      ? `<button type="button" class="ml-cat-btn ${state.filterGovernance === 'needsReview' ? 'is-active' : ''}" data-filter-gov="needsReview"><span class="ml-cat-btn-label"><span class="ml-dot" style="background:var(--status-warn);"></span><span>${ht('gov.filterNeedsReview')}</span></span><span class="ml-cat-count">${needsReviewCount}</span></button>`
      : ''
  }${
    pinnedCount > 0 || state.filterGovernance === 'pinned'
      ? `<button type="button" class="ml-cat-btn ${state.filterGovernance === 'pinned' ? 'is-active' : ''}" data-filter-gov="pinned"><span class="ml-cat-btn-label"><span class="ml-dot" style="background:var(--accent);"></span><span>${ht('gov.filterPinned')}</span></span><span class="ml-cat-count">${pinnedCount}</span></button>`
      : ''
  }${EDITABLE_MEMORY_TYPES.map((mt) => {
    const cnt = hasFullActiveCatalog ? (typeCounts[mt] ?? 0) : (state.stats?.byType?.[mt] ?? typeCounts[mt] ?? 0);
    return `<button type="button" class="ml-cat-btn ${state.filterType === mt && !state.filterTopic ? 'is-active' : ''}" data-filter-type="${mt}"><span class="ml-cat-btn-label">${renderTypeDot(mt)}<span>${escapeHtml(getTypeLabel(state.lang, mt))}</span></span><span class="ml-cat-count">${cnt}</span></button>`;
  }).join('')}</div></div><div><div class="ml-cat-section-title" style="display:flex;align-items:center;justify-content:space-between;"><span>${ht('memories.catByTopic')}</span><span class="ml-cat-count">${lookup.topics.length}</span></div><div class="ml-cat-list">${lookup.topics
    .map((tp, idx) => {
      const color = getClusterColor(tp.id, tp.colorIndex ?? idx, dark);
      return `<button type="button" class="ml-cat-btn ${state.filterTopic === tp.id ? 'is-active' : ''}" data-filter-topic="${escapeAttr(tp.id)}"><span class="ml-cat-btn-label"><span class="ml-dot" style="background:${escapeAttr(color)};"></span><span>${escapeHtml(tp.label)}</span></span><span class="ml-cat-count">${tp.count}</span></button>`;
    })
    .join('')}</div></div></aside>`;

  const timePopoverHtml = state.memoriesFilterPopoverOpen
    ? `<div class="ml-filter-popover" id="ml-memories-filter-popover"><div class="ml-field"><label class="ml-popover-title" for="ml-asof-input">${ht('memories.filterTimeLabel')}</label><input type="date" id="ml-asof-input" class="ml-input" value="${escapeAttr(state.asOf.slice(0, 10))}" /><label style="display:inline-flex;align-items:center;gap:6px;font-size:12px;color:var(--t2);margin-top:6px;"><input type="checkbox" id="ml-superseded-check" ${state.includeSuperseded ? 'checked' : ''} />${ht('search.includeSuperseded')}</label></div><div class="ml-filter-popover-foot">${btn('data-reset-filters="1"', ht('memories.filterReset'), 'ml-btn-ghost ml-btn-sm')}${btn('data-close-memories-filter="1"', ht('memories.filterDone'), 'ml-btn-primary ml-btn-sm')}</div></div>`
    : '';

  const compactLockHintHtml = state.dreamLock
    ? `<div class="ml-subbar ml-compact-lock-hint"><span class="ml-compact-lock-text"><span class="ml-spinner" style="width:12px;height:12px;border-width:2px;" aria-hidden="true"></span><span>${escapeHtml(
        tr('dream.lockedBanner', {
          mode: getLockModeLabel(state.dreamLock),
          elapsed: formatLockElapsed(state.dreamLock.acquiredAt),
        })
      )}</span></span>${btn('data-nav="organize"', ht('memories.lockViewOrganize'), 'ml-btn-ghost ml-btn-sm')}</div>`
    : '';

  return `${compactLockHintHtml}<div class="ml-mem-layout ${state.selectedId ? 'has-selection' : ''}">${sidebarHtml}<section class="ml-mem-list-col"><div class="ml-mem-list-bar ml-popover-anchor"><button type="button" class="ml-btn ml-btn-sm ml-mem-cat-mobile-btn ${state.memoriesCatOpen || state.filterTopic || state.filterType !== 'all' ? 'ml-btn-subtle' : ''}" data-toggle-memories-cat="1">${ht('memories.catFilterMobileBtn')}</button><div class="ml-filter-search-wrap" style="flex:1;min-width:110px;"><span class="ml-filter-search-icon" aria-hidden="true">⌕</span><input type="search" id="ml-search-input" class="ml-filter-search-input" style="width:100%;" placeholder="${at('memories.listSearchPlaceholder')}" value="${escapeAttr(state.searchQuery)}" autocomplete="off" /></div><button type="button" class="ml-btn ml-btn-sm ${timeActive ? 'ml-btn-subtle' : ''}" data-toggle-memories-filter="1" title="${at('search.timeTravelTitle')}">${ht('search.timeTravel')}</button><span class="ml-cat-count">${ht('memories.listCountCompact', { count: visible.length })}</span>${timePopoverHtml}</div><div class="ml-mem-list-scroll" id="ml-list-pane">${renderMemoryListItems()}</div></section><article class="ml-mem-reader-col" id="ml-detail-pane">${renderMemoryDetailContent({ inGraphInspector: false })}</article></div>`;
}
