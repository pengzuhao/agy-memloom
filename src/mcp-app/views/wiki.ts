/**
 * Wiki Handbook & Raw AI Index (`MEMORY.md` / `wiki/*.md`) View
 * (`src/mcp-app/views/wiki.ts`).
 */

import { getClusterColor } from '../graph.js';
import { getTypeLabel } from '../i18n.js';
import { escapeAttr, escapeHtml } from '../markdown.js';
import type { WikiHandbookPayload } from '../types.js';
import {
  at,
  btn,
  ht,
  isDarkTheme,
  renderMdLocalized,
  renderTypeDot,
  tr,
} from '../modules/dom.js';
import { getEffectiveHandbook } from '../modules/selectors.js';
import { state } from '../modules/state.js';
import { renderMemoryDetailContent } from './memories.js';

export function renderWikiHandbookHtml(handbook: WikiHandbookPayload): string {
  const dark = isDarkTheme();
  if (handbook.chapters.length === 0) {
    return `<div style="padding:28px var(--g);"><div class="ml-empty-state"><h3>${ht('wiki.tab.handbook')}</h3><p>${ht('wiki.emptyHandbook')}</p>${btn('data-open-create="1"', ht('nav.newBtn'), 'ml-btn-primary ml-btn-sm')}</div></div>`;
  }

  const visibleChapters = state.wikiActiveChapterId
    ? handbook.chapters.filter((c) => c.id === state.wikiActiveChapterId)
    : handbook.chapters;
  const hasDetail = Boolean(state.wikiSelectedMemoryId);

  const tocFilterNeedle = state.wikiTocFilter.trim().toLowerCase();
  const showTocFilter = handbook.chapters.length > 10;
  const filteredChapters =
    showTocFilter && tocFilterNeedle
      ? handbook.chapters.filter(
          (ch) =>
            ch.label.toLowerCase().includes(tocFilterNeedle) ||
            ch.id.toLowerCase().includes(tocFilterNeedle)
        )
      : handbook.chapters;

  const mobileSelectHtml = `<select class="ml-input ml-wiki-toc-select" id="ml-wiki-toc-select" aria-label="${at('wiki.tocTitle')}"><option value="" ${!state.wikiActiveChapterId ? 'selected' : ''}>${ht('wiki.tocAllOption', { count: handbook.totalMemories })}</option>${handbook.chapters
    .map(
      (ch) => `<option value="${escapeAttr(ch.id)}" ${state.wikiActiveChapterId === ch.id ? 'selected' : ''}>${escapeHtml(ch.label)} (${ch.items.length})</option>`
    )
    .join('')}</select>`;

  const desktopFilterHtml = showTocFilter
    ? `<input type="search" id="ml-wiki-toc-filter" class="ml-input ml-wiki-toc-filter" value="${escapeAttr(state.wikiTocFilter)}" placeholder="${at('wiki.tocFilterPlaceholder')}" aria-label="${at('wiki.tocFilterPlaceholder')}" />`
    : '';

  return `<div class="ml-wiki-handbook-split ${hasDetail ? 'has-wiki-selection' : 'no-detail'}"><nav class="ml-wiki-toc-pane" aria-label="${at('wiki.tocTitle')}">${mobileSelectHtml}<div class="ml-wiki-toc-desktop"><div class="ml-wiki-toc-title">${ht('wiki.tocTitle')}</div>${desktopFilterHtml}<button type="button" class="ml-wiki-toc-link ${!state.wikiActiveChapterId ? 'is-active' : ''}" data-wiki-chapter=""><span>${ht('graph.allClusters')}</span><span style="font-size:11px;color:var(--t3);">${handbook.totalMemories}</span></button><div class="ml-wiki-toc-list">${filteredChapters
    .map((ch, idx) => {
      const col = getClusterColor(ch.id, ch.colorIndex ?? idx, dark);
      return `<button type="button" class="ml-wiki-toc-link ${state.wikiActiveChapterId === ch.id ? 'is-active' : ''}" data-wiki-chapter="${escapeAttr(ch.id)}" data-wiki-toc-label="${escapeAttr(`${ch.label} ${ch.id}`.toLowerCase())}"><span style="display:inline-flex;align-items:center;gap:7px;min-width:0;overflow:hidden;"><span class="ml-dot" style="background:${escapeAttr(col)};"></span><span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(ch.label)}</span></span><span style="font-size:11px;color:var(--t3);flex-shrink:0;">${ch.items.length}</span></button>`;
    })
    .join('')}</div></div></nav><div class="ml-wiki-entries-pane"><div class="ml-wiki-chapters">${visibleChapters
    .map((ch, idx) => {
      const col = getClusterColor(ch.id, ch.colorIndex ?? idx, dark);
      return `<section class="ml-wiki-chapter" id="wiki-chapter-${escapeAttr(ch.id)}"><div class="ml-wiki-chapter-head"><div class="ml-wiki-chapter-title"><span class="ml-dot" style="background:${escapeAttr(col)};width:8px;height:8px;"></span><span>${escapeHtml(ch.label)}</span></div><span class="ml-wiki-chapter-desc">${ch.subtitle ? escapeHtml(ch.subtitle) : ch.items.length}</span></div><div class="ml-wiki-entry-list">${ch.items
        .map(
          (item) => `<button type="button" class="ml-wiki-entry ${state.wikiSelectedMemoryId === item.id ? 'is-selected' : ''}" data-wiki-select-memory="${escapeAttr(item.id)}"><div class="ml-wiki-entry-main"><span class="ml-wiki-entry-dot">${renderTypeDot(item.type)}</span><div style="min-width:0;"><div class="ml-wiki-entry-title">${escapeHtml(item.title)}</div>${item.takeaway ? `<div class="ml-wiki-entry-summary">${escapeHtml(item.takeaway)}</div>` : ''}</div></div><div class="ml-wiki-entry-meta"><span>${escapeHtml(getTypeLabel(state.lang, item.type))}</span><span>${escapeHtml(item.updatedAt.slice(5, 10))}</span></div></button>`
        )
        .join('')}</div></section>`;
    })
    .join('')}</div></div>${
    hasDetail
      ? `<div class="ml-wiki-detail-pane" id="ml-wiki-detail-pane">${renderMemoryDetailContent({ inWikiHandbook: true })}</div>`
      : ''
  }</div>`;
}

export function renderWikiRawIndexHtml(): string {
  const isMemoryMd = state.activeWikiTab === 'memory-md';
  const activeWikiDoc = !isMemoryMd ? state.wikiContentCache[state.activeWikiTab] : null;
  const mdLines = state.memoryMd?.lines ?? 0;
  const currentContent = isMemoryMd
    ? state.memoryMd?.content ?? ''
    : activeWikiDoc?.content ?? '';
  const canEditDoc = isMemoryMd ? Boolean(state.memoryMd) : Boolean(activeWikiDoc);

  const pageControlsHtml =
    state.wikiPages.length > 6
      ? `<select id="ml-wiki-raw-doc-select" class="ml-input ml-wiki-raw-doc-select" aria-label="${at('wiki.rawDocSelectLabel')}"><option value="" ${isMemoryMd ? 'selected' : ''}>${ht('wiki.rawDocSelectPlaceholder', { count: state.wikiPages.length })}</option>${state.wikiPages
          .map(
            (p) => `<option value="${escapeAttr(p.slug)}" ${state.activeWikiTab === p.slug ? 'selected' : ''}>${escapeHtml(p.slug)}</option>`
          )
          .join('')}</select>`
      : state.wikiPages
          .map(
            (p) => `<button type="button" class="ml-filter-pill ${state.activeWikiTab === p.slug ? 'is-active' : ''}" data-open-wiki="${escapeAttr(p.slug)}">${escapeHtml(p.slug)}</button>`
          )
          .join('');

  return `<div style="padding:14px var(--g);flex:1;overflow-y:auto;"><div class="ml-ai-index-box"><div class="ml-wiki-doc-bar"><div class="ml-subbar-group ml-wiki-doc-pills"><button type="button" class="ml-filter-pill ${isMemoryMd ? 'is-active' : ''}" data-open-wiki="memory-md">MEMORY.md (${ht('wiki.linesSuffix', { lines: mdLines })})</button>${pageControlsHtml}</div><div class="ml-action-bar">${
    state.wikiDocEditing
      ? `${btn('data-wiki-cancel-edit="1"', ht('detail.cancel'))}${btn(`data-wiki-save-doc="1"${state.wikiDocSaving ? ' disabled' : ''}`, escapeHtml(state.wikiDocSaving ? tr('wiki.savingDoc') : tr('wiki.saveDocBtn')), 'ml-btn-primary ml-btn-sm')}`
      : `${canEditDoc ? btn('data-wiki-start-edit="1"', ht('wiki.editDocBtn'), 'ml-btn-primary ml-btn-sm') : ''}${
          currentContent ? btn('data-copy-memory-md="1"', ht('wiki.copyIndex')) : ''
        }${btn(`data-run-dream="run"${state.dreamBusy || state.dreamLock ? ' disabled' : ''}`, escapeHtml(state.dreamBusy ? tr('wiki.working') : tr('wiki.recompileIndex')))}`
  }</div></div>${
    state.wikiDocEditing
      ? `<textarea id="ml-wiki-doc-editor" class="ml-wiki-editor-area" spellcheck="false">${escapeHtml(state.wikiDocDraft)}</textarea>`
      : isMemoryMd
      ? state.memoryMd?.exists
        ? `<pre class="ml-ai-index-pre">${escapeHtml(state.memoryMd.content)}</pre>`
        : `<div class="ml-detail-empty"><p>${ht('wiki.notCompiled')}</p>${btn(`data-run-dream="run"${state.dreamBusy || state.dreamLock ? ' disabled' : ''}`, ht('wiki.generateDigest'), 'ml-btn-primary ml-btn-sm')}</div>`
      : state.wikiLoading
      ? `<div class="ml-detail-empty"><div class="ml-spinner"></div><span>${ht('wiki.loadingPage')}</span></div>`
      : activeWikiDoc
      ? `<div style="padding:18px 20px;" class="ml-md">${renderMdLocalized(activeWikiDoc.content)}</div>`
      : `<div class="ml-detail-empty"><span>${ht('wiki.selectPage')}</span></div>`
  }</div></div>`;
}

export function renderWikiView(): string {
  const handbook = getEffectiveHandbook();
  const duplicateGroups = handbook.duplicateGroups ?? state.wikiDuplicateGroups ?? [];
  const duplicateCount = handbook.duplicateCount ?? duplicateGroups.length;
  const notCompiled = !state.memoryMd?.exists;

  const organizeHintBtnHtml =
    duplicateCount > 0
      ? `<div class="ml-subbar-group"><button type="button" class="ml-btn ml-btn-sm ml-btn-undo" data-nav="organize">${ht('wiki.goOrganizeDupes', { count: duplicateCount })}</button></div>`
      : notCompiled || state.dreamLock
        ? `<div class="ml-subbar-group"><button type="button" class="ml-btn ml-btn-ghost ml-btn-sm" data-nav="organize">${ht('wiki.goOrganize')}</button></div>`
        : '';

  return `<div class="ml-subbar"><div class="ml-subbar-group"><div class="ml-segmented" role="tablist" aria-label="Wiki mode"><button type="button" role="tab" aria-selected="${state.wikiViewMode === 'handbook' ? 'true' : 'false'}" class="ml-seg-tab ${state.wikiViewMode === 'handbook' ? 'is-active' : ''}" data-wiki-mode="handbook">${ht('wiki.tab.handbook')}</button><button type="button" role="tab" aria-selected="${state.wikiViewMode === 'raw' ? 'true' : 'false'}" class="ml-seg-tab ${state.wikiViewMode === 'raw' ? 'is-active' : ''}" data-wiki-mode="raw">${ht('wiki.rawIndexShort')}</button></div><span style="font-size:12px;color:var(--t3);">${ht('wiki.statsCompact', { count: handbook.totalMemories, chapters: handbook.chapters.length })}</span></div>${organizeHintBtnHtml}</div>${
    state.wikiViewMode === 'handbook'
      ? renderWikiHandbookHtml(handbook)
      : renderWikiRawIndexHtml()
  }`;
}
