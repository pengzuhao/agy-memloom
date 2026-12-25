/**
 * Modals, Command Palette & Incremental Slot Renderers
 * (`src/mcp-app/views/modals.ts`).
 */

import { getTypeLabel } from '../i18n.js';
import { escapeAttr, escapeHtml } from '../markdown.js';
import { getPaletteActions } from '../modules/actions-governance.js';
import { at, ht } from '../modules/dom.js';
import { EDITABLE_MEMORY_TYPES, state } from '../modules/state.js';
import { renderMemoryListItems } from './memories.js';
import { renderSettingsPanelHtml } from './settings.js';

export function renderModalHtml(): string {
  const modal = state.modal;
  if (!modal) return '';

  if (modal.type === 'palette') {
    const actions = getPaletteActions();
    const clampedIdx = actions.length > 0 ? Math.min(state.paletteIndex, actions.length - 1) : -1;
    return `<div class="ml-backdrop" data-close-modal="1"><div class="ml-modal ml-palette" role="dialog" aria-label="${at('nav.paletteTitle')}"><input type="text" id="ml-palette-input" class="ml-palette-input" placeholder="${at('palette.placeholder')}" value="${escapeAttr(state.paletteQuery)}" autocomplete="off" /><div class="ml-palette-list" id="ml-palette-list">${
      actions.length === 0
        ? `<div style="padding:16px;text-align:center;color:var(--t3);">${ht('palette.empty')}</div>`
        : actions
            .map(
              (a, idx) => `<button type="button" class="ml-palette-item ${idx === clampedIdx ? 'is-active' : ''}" data-palette-run="${idx}"><span>${escapeHtml(a.label)}</span><span style="font-size:11px;color:var(--t3);">${escapeHtml(a.hint || a.category)}</span></button>`
            )
            .join('')
    }</div></div></div>`;
  }

  if (modal.type === 'create') {
    return `<div class="ml-backdrop" data-close-modal="1"><div class="ml-modal" role="dialog" aria-label="${at('form.createTitle')}"><div class="ml-modal-head"><h3 class="ml-modal-title">${ht('form.createTitle')}</h3><button type="button" class="ml-btn ml-btn-ghost ml-btn-sm" data-close-modal-btn="1">Esc</button></div><form class="ml-form" id="ml-create-form"><div class="ml-field"><label class="ml-label" for="create-title">${ht('form.title')}</label><input class="ml-input" id="create-title" name="title" required placeholder="${at('form.createTitlePlaceholder')}" /></div><div class="ml-form-row"><div class="ml-field"><label class="ml-label" for="create-type">${ht('form.type')}</label><select class="ml-input" id="create-type" name="type">${EDITABLE_MEMORY_TYPES.map(
      (mt) => `<option value="${mt}" ${mt === 'decision' ? 'selected' : ''}>${escapeHtml(getTypeLabel(state.lang, mt))}</option>`
    ).join('')}</select></div><div class="ml-field"><label class="ml-label" for="create-scope">${ht('form.scope')}</label><input class="ml-input" id="create-scope" name="scope" value="${escapeAttr(state.graphScope || state.filterScope || 'global')}" /></div><div class="ml-field"><label class="ml-label" for="create-tags">${ht('form.tagsShort')}</label><input class="ml-input" id="create-tags" name="tags" placeholder="${at('form.tagsPlaceholder')}" /></div></div><div class="ml-gov-form-grid"><div class="ml-field"><label class="ml-label" for="create-keywords">${ht('gov.keywords')}</label><input class="ml-input" id="create-keywords" name="keywords" placeholder="${at('gov.keywordsPlaceholder')}" /></div><div class="ml-field"><label class="ml-label" for="create-expires">${ht('gov.expiresInputLabel')}</label><input class="ml-input" id="create-expires" name="expiresAt" type="date" /></div></div><div class="ml-field"><label class="ml-label" for="create-anchors">${ht('gov.anchors')}</label><textarea class="ml-textarea" id="create-anchors" name="anchors" rows="2" placeholder="${at('gov.anchorsPlaceholder')}"></textarea></div><div class="ml-gov-check-row"><label class="ml-auto-toggle-label"><input type="checkbox" id="create-pinned" name="pinned" value="1" /><span>${ht('gov.pinnedToggle')}</span></label><label class="ml-auto-toggle-label"><input type="checkbox" id="create-needs-review" name="needsReview" value="1" /><span>${ht('gov.needsReviewToggle')}</span></label></div><div class="ml-field"><label class="ml-label" for="create-content">${ht('form.content')}</label><textarea class="ml-textarea" id="create-content" name="content" rows="6" required placeholder="${at('form.createContentPlaceholder')}"></textarea></div><div class="ml-action-bar"><button type="submit" class="ml-btn ml-btn-primary"${state.crudBusy ? ' disabled' : ''}>${ht('form.saveMemory')}</button><button type="button" class="ml-btn" data-close-modal-btn="1"${state.crudBusy ? ' disabled' : ''}>${ht('detail.cancel')}</button></div></form></div></div>`;
  }

  if (modal.type === 'supersede') {
    const oldMem = modal.memory;
    return `<div class="ml-backdrop" data-close-modal="1"><div class="ml-modal" role="dialog" aria-label="${at('form.supersedeTitle', { title: oldMem.title })}"><div class="ml-modal-head"><h3 class="ml-modal-title">${ht('form.supersedeTitle', { title: oldMem.title })}</h3><button type="button" class="ml-btn ml-btn-ghost ml-btn-sm" data-close-modal-btn="1">Esc</button></div><p class="ml-card-desc">${ht('form.supersedeDesc')}</p><form class="ml-form" id="ml-supersede-form" data-old-id="${escapeAttr(oldMem.id)}"><div class="ml-field"><label class="ml-label" for="sup-title">${ht('form.supersedeNewTitle')}</label><input class="ml-input" id="sup-title" name="title" required value="${escapeAttr(oldMem.title)}" /></div><div class="ml-field"><label class="ml-label" for="sup-reason">${ht('form.supersedeReason')}</label><input class="ml-input" id="sup-reason" name="reason" placeholder="${at('form.supersedeReasonPlaceholder')}" /></div><div class="ml-field"><label class="ml-label" for="sup-content">${ht('form.supersedeContent')}</label><textarea class="ml-textarea" id="sup-content" name="content" rows="7" required>${escapeHtml(oldMem.content)}</textarea></div><div class="ml-action-bar"><button type="submit" class="ml-btn ml-btn-primary"${state.crudBusy ? ' disabled' : ''}>${ht('form.supersedeSubmit')}</button><button type="button" class="ml-btn" data-close-modal-btn="1"${state.crudBusy ? ' disabled' : ''}>${ht('detail.cancel')}</button></div></form></div></div>`;
  }

  if (modal.type === 'merge') {
    const target = modal.target;
    return `<div class="ml-backdrop" data-close-modal="1"><div class="ml-modal" role="dialog" aria-label="${at('form.mergeTitle', { title: target.title })}"><div class="ml-modal-head"><h3 class="ml-modal-title">${ht('form.mergeTitle', { title: target.title })}</h3><button type="button" class="ml-btn ml-btn-ghost ml-btn-sm" data-close-modal-btn="1">Esc</button></div><form class="ml-form" id="ml-merge-form" data-target-id="${escapeAttr(target.id)}"><div class="ml-field"><label class="ml-label" for="merge-content">${ht('form.mergeContent')}</label><textarea class="ml-textarea" id="merge-content" name="content" rows="6" required placeholder="${at('form.mergePlaceholder')}"></textarea></div><div class="ml-field"><label class="ml-label" for="merge-tags">${ht('form.mergeTags')}</label><input class="ml-input" id="merge-tags" name="tags" placeholder="${at('form.mergeTagsPlaceholder')}" /></div><div class="ml-action-bar"><button type="submit" class="ml-btn ml-btn-primary"${state.crudBusy ? ' disabled' : ''}>${ht('form.mergeSubmit')}</button><button type="button" class="ml-btn" data-close-modal-btn="1"${state.crudBusy ? ' disabled' : ''}>${ht('detail.cancel')}</button></div></form></div></div>`;
  }

  if (modal.type === 'settings') {
    return `<div class="ml-backdrop" data-close-modal="1"><div class="ml-modal ml-modal-wide" role="dialog" aria-label="${at('settings.modalTitle')}"><div class="ml-modal-head"><h3 class="ml-modal-title">${ht('settings.modalTitle')}</h3><button type="button" class="ml-btn ml-btn-ghost ml-btn-sm" data-close-modal-btn="1">Esc</button></div>${renderSettingsPanelHtml()}</div></div>`;
  }

  return '';
}

export function renderToastsOnly(): void {
  const existing = document.getElementById('ml-toast-wrap');
  if (existing) {
    existing.innerHTML = state.toasts
      .map((item) => `<div class="ml-toast ${item.isError ? 'is-error' : ''}">${escapeHtml(item.message)}</div>`)
      .join('');
  }
}

export function renderListPaneOnly(): void {
  const pane = document.getElementById('ml-list-pane');
  if (pane) {
    pane.innerHTML = renderMemoryListItems();
  }
}

export function renderPaletteListOnly(): void {
  const list = document.getElementById('ml-palette-list');
  if (!list) return;
  const actions = getPaletteActions();
  const clampedIdx = actions.length > 0 ? Math.min(state.paletteIndex, actions.length - 1) : -1;
  list.innerHTML =
    actions.length === 0
      ? `<div style="padding:16px;text-align:center;color:var(--t3);">${ht('palette.empty')}</div>`
      : actions
          .map(
            (a, idx) => `<button type="button" class="ml-palette-item ${idx === clampedIdx ? 'is-active' : ''}" data-palette-run="${idx}"><span>${escapeHtml(a.label)}</span><span style="font-size:11px;color:var(--t3);">${escapeHtml(a.hint || a.category)}</span></button>`
          )
          .join('');
}
