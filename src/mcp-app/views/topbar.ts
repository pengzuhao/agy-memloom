/**
 * Primary Topbar & 6-Tab Navigation Renderer (`src/mcp-app/views/topbar.ts`).
 */

import { at, ht, isDarkTheme } from '../modules/dom.js';
import { state } from '../modules/state.js';
import { getTransportMode } from '../modules/transport.js';

export function renderTopbarHtml(): string {
  const inboxCount = state.stats?.inbox ?? state.inboxItems.length;
  const reindexNeeded = Boolean(state.embeddingStatus?.reindexRequired);
  const settingsOpen = state.modal?.type === 'settings' || state.view === 'settings';
  const autoEnabled = state.autoDreamConfig.enabled !== false && !state.zeroTokenMode;
  const orgStatusHtml = state.dreamLock
    ? `<span class="ml-nav-pulse-dot" title="${at('nav.organizeRunning')}" aria-hidden="true"></span>`
    : autoEnabled
      ? `<span class="ml-badge is-auto-on ml-nav-auto-badge">${ht('nav.organizeAutoOn')}</span><span class="ml-dot-ok ml-nav-auto-dot" aria-hidden="true"></span>`
      : '';

  const zeroTokenDesktopHtml = state.zeroTokenMode
    ? `<span class="ml-badge is-info ml-topbar-zero-desktop" title="${at('switches.zeroTokenBanner')}">${ht('switches.zeroTokenBadge')}</span>`
    : '';
  const zeroTokenMobileStripHtml = state.zeroTokenMode
    ? `<div class="ml-topbar-zero-strip" role="status"><span class="ml-badge is-info">${ht('switches.zeroTokenBadge')}</span><span class="ml-topbar-zero-desc">${ht('dream.autonomyHintZeroToken')}</span></div>`
    : '';

  const dark = isDarkTheme();
  const themeBtnHtml =
    getTransportMode() === 'http'
      ? `<button type="button" class="ml-icon-btn" data-toggle-theme="1" title="${dark ? 'Switch to light theme' : 'Switch to dark theme'}" aria-label="${dark ? 'Switch to light theme' : 'Switch to dark theme'}"><span aria-hidden="true">${dark ? '☀' : '☾'}</span></button>`
      : '';

  return `<header class="ml-topbar"><div class="ml-topbar-brand-row"><span class="ml-brand"><span class="ml-brand-mark" aria-hidden="true">M</span><span class="ml-brand-name">MemLoom</span></span><div class="ml-topbar-right">${zeroTokenDesktopHtml}<button type="button" class="ml-cmdk-trigger" data-open-palette="1" title="${at('nav.paletteTitle')}"><span aria-hidden="true">⌕</span><span class="ml-cmdk-label">${ht('nav.globalJump')}</span><span class="ml-kbd">⌘K</span></button>${themeBtnHtml}<button type="button" class="ml-icon-btn ${settingsOpen ? 'is-active' : ''}" data-open-settings="1" title="${at('settings.modalTitle')}" aria-label="${at('settings.modalTitle')}"><span aria-hidden="true">⚙</span>${reindexNeeded ? `<span class="ml-dot-alert" title="${at('nav.reindexTooltip')}"></span>` : ''}</button><button type="button" class="ml-btn ml-btn-primary ml-btn-sm" data-open-create="1">${ht('nav.newBtn')}</button></div></div>${zeroTokenMobileStripHtml}<nav class="ml-nav" aria-label="Primary navigation"><button type="button" class="ml-nav-btn ${state.view === 'memories' ? 'is-active' : ''}" data-nav="memories"><span class="ml-label-full">${ht('nav.memories')}</span><span class="ml-label-short">${ht('nav.memories.short')}</span>${state.stats && state.stats.active > 0 ? `<span class="ml-badge">${state.stats.active}</span>` : ''}</button><button type="button" class="ml-nav-btn ${state.view === 'graph' ? 'is-active' : ''}" data-nav="graph"><span class="ml-label-full">${ht('nav.graph')}</span><span class="ml-label-short">${ht('nav.graph.short')}</span></button><button type="button" class="ml-nav-btn ${state.view === 'wiki' ? 'is-active' : ''}" data-nav="wiki"><span class="ml-label-full">${ht('nav.handbook')}</span><span class="ml-label-short">${ht('nav.handbook.short')}</span></button><button type="button" class="ml-nav-btn ${state.view === 'inbox' ? 'is-active' : ''}" data-nav="inbox"><span class="ml-label-full">${ht('nav.inbox')}</span><span class="ml-label-short">${ht('nav.inbox.short')}</span>${inboxCount > 0 ? `<span class="ml-badge is-warn">${inboxCount}</span>` : ''}</button><button type="button" class="ml-nav-btn ${state.view === 'import' ? 'is-active' : ''}" data-nav="import"><span class="ml-label-full">${ht('nav.import')}</span><span class="ml-label-short">${ht('nav.import')}</span></button><button type="button" class="ml-nav-btn ${state.view === 'organize' ? 'is-active' : ''}" data-nav="organize"><span class="ml-label-full">${ht('nav.organize')}</span><span class="ml-label-short">${ht('nav.organize.short')}</span>${orgStatusHtml}</button></nav></header>`;
}
