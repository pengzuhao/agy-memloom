/**
 * MemLoom Unified Frontend Entrypoint (`src/mcp-app/main.ts`).
 *
 * Powers BOTH the native Antigravity MCP App (`ui://memloom/app.html`) and the
 * standalone local HTTP Web Console (`http://127.0.0.1:<port>/`) from a single
 * modular codebase via the dual-transport adapter (`modules/transport.ts`).
 */

import { applyDocumentTheme } from '@modelcontextprotocol/ext-apps';
import { normalizeUiLanguage } from './i18n.js';
import {
  unwrapToolResult,
  type AppView,
  type OpenMemLoomPayload,
} from './types.js';
import { loadBootstrap, runSearch, selectMemory } from './modules/actions-data.js';
import {
  applyDocumentLanguage,
  applyHostContext,
  errMsg,
  ht,
} from './modules/dom.js';
import { attachDomListeners } from './modules/events-forms.js';
import { isVaultEmptyForGraph } from './modules/selectors.js';
import { VALID_VIEWS, state, uiHooks } from './modules/state.js';
import { connectTransport } from './modules/transport.js';
import { renderOrganizeView } from './views/dream.js';
import {
  ensureShellMounted,
  renderGraphAltStageOnly,
  renderGraphChromeOnly,
  renderGraphInspectorOnly,
  renderGraphViewSlots,
  syncGraphCanvas,
} from './views/graph.js';
import { renderImportView } from './views/inbox.js';
import { renderMemoriesView } from './views/memories.js';
import {
  renderListPaneOnly,
  renderModalHtml,
  renderPaletteListOnly,
  renderToastsOnly,
} from './views/modals.js';
import { renderSettingsView } from './views/settings.js';
import { renderTopbarHtml } from './views/topbar.js';
import { renderWikiView } from './views/wiki.js';

export function render(): void {
  ensureShellMounted();

  const activeEl = document.activeElement as HTMLInputElement | null;
  const activeId = activeEl?.id;
  const selStart = activeEl && 'selectionStart' in activeEl ? activeEl.selectionStart : null;
  const selEnd = activeEl && 'selectionEnd' in activeEl ? activeEl.selectionEnd : null;

  const topbarSlot = document.getElementById('ml-topbar-slot');
  const graphSlot = document.getElementById('ml-graph-view-slot');
  const nonGraphSlot = document.getElementById('ml-non-graph-slot');
  const modalSlot = document.getElementById('ml-modal-slot');

  if (topbarSlot) {
    topbarSlot.innerHTML = renderTopbarHtml();
  }

  const showBootError = Boolean(state.bootError && !state.stats);
  const showBooting = Boolean(state.bootstrapping && !state.stats);
  const isGraphActive = !showBootError && !showBooting && state.view === 'graph';

  if (graphSlot && nonGraphSlot) {
    graphSlot.hidden = !isGraphActive;
    nonGraphSlot.hidden = isGraphActive;

    if (isGraphActive) {
      renderGraphViewSlots();
      if (state.graphMode === 'cluster' || isVaultEmptyForGraph()) {
        syncGraphCanvas(false);
      }
    } else if (showBootError) {
      nonGraphSlot.innerHTML = `<div class="ml-scroll-view"><div class="ml-banner ml-banner-danger"><span>${ht('boot.loadFailed', { error: state.bootError ?? '' })}</span><button type="button" class="ml-btn ml-btn-sm" data-retry-boot="1">${ht('boot.retry')}</button></div></div>`;
    } else if (showBooting) {
      nonGraphSlot.innerHTML = `<div class="ml-boot"><div class="ml-spinner" aria-hidden="true"></div><span>${ht('boot.loading')}</span></div>`;
    } else if (state.view === 'memories') {
      nonGraphSlot.innerHTML = renderMemoriesView();
    } else if (state.view === 'inbox' || state.view === 'import') {
      if (state.view === 'inbox') {
        state.view = 'import';
        state.importSubView = 'inbox';
      }
      nonGraphSlot.innerHTML = renderImportView();
    } else if (state.view === 'wiki') {
      nonGraphSlot.innerHTML = renderWikiView();
    } else if (state.view === 'organize') {
      nonGraphSlot.innerHTML = renderOrganizeView();
    } else {
      nonGraphSlot.innerHTML = renderSettingsView();
    }
  }

  if (modalSlot) {
    modalSlot.innerHTML = renderModalHtml();
  }
  renderToastsOnly();

  if (
    activeId === 'ml-search-input' ||
    activeId === 'ml-palette-input' ||
    activeId === 'ml-graph-search'
  ) {
    const restored = document.getElementById(activeId) as HTMLInputElement | null;
    if (restored) {
      restored.focus();
      if (selStart !== null && selEnd !== null) {
        try {
          restored.setSelectionRange(selStart, selEnd);
        } catch {
          // ignore
        }
      }
    }
  } else if (state.modal?.type === 'palette') {
    const input = document.getElementById('ml-palette-input') as HTMLInputElement | null;
    input?.focus();
  } else if (state.modal?.type === 'create') {
    const input = document.getElementById('create-title') as HTMLInputElement | null;
    input?.focus();
  }
}

// Register render hooks once before any actions execute
uiHooks.render = render;
uiHooks.renderToastsOnly = renderToastsOnly;
uiHooks.renderListPaneOnly = renderListPaneOnly;
uiHooks.renderPaletteListOnly = renderPaletteListOnly;
uiHooks.renderGraphChromeOnly = renderGraphChromeOnly;
uiHooks.renderGraphAltStageOnly = renderGraphAltStageOnly;
uiHooks.renderGraphInspectorOnly = renderGraphInspectorOnly;
uiHooks.renderGraphViewSlots = renderGraphViewSlots;
uiHooks.syncGraphCanvas = syncGraphCanvas;

export async function boot(): Promise<void> {
  applyDocumentLanguage(state.lang);
  if (
    !document.documentElement.getAttribute('data-theme') &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-color-scheme: dark)').matches
  ) {
    applyDocumentTheme('dark');
  }
  attachDomListeners();

  try {
    const connected = await connectTransport({
      onToolInput: (args) => {
        const a = args as { view?: AppView; query?: string; memoryId?: string };
        if (a.view && VALID_VIEWS.includes(a.view)) {
          state.view = a.view;
        } else if (typeof a.query === 'string' && a.query.trim()) {
          state.view = 'memories';
        }
        if (typeof a.query === 'string' && a.query.trim()) {
          state.searchQuery = a.query.trim();
        }
        if (typeof a.memoryId === 'string' && a.memoryId.trim()) {
          state.selectedId = a.memoryId.trim();
        }
        render();
      },
      onToolResult: (result) => {
        try {
          const payload = unwrapToolResult<OpenMemLoomPayload>(result);
          if (!state.langTouchedByUser && payload.uiLanguage) {
            state.lang = normalizeUiLanguage(payload.uiLanguage);
            applyDocumentLanguage(state.lang);
          }
          if (payload.vaultPath) state.vaultPath = payload.vaultPath;
          if (payload.stats) state.stats = payload.stats;
          if (payload.embeddingStatus) {
            state.embeddingStatus = payload.embeddingStatus;
            state.selectedPreset = payload.embeddingStatus.preset;
          }
          if (Array.isArray(payload.recentMemories)) {
            state.memories = payload.recentMemories;
          }
          if (payload.view && VALID_VIEWS.includes(payload.view)) {
            state.view = payload.view;
          }
          if (typeof payload.query === 'string' && payload.query.trim()) {
            state.searchQuery = payload.query.trim();
            if (!payload.view) state.view = 'memories';
            void runSearch();
          }
          if (typeof payload.memoryId === 'string' && payload.memoryId.trim()) {
            void selectMemory(payload.memoryId.trim(), true);
          }
          state.bootstrapping = false;
          render();
        } catch (err: unknown) {
          state.bootError = errMsg(err);
          render();
        }
        void loadBootstrap(true);
      },
      onToolCancelled: () => {
        state.bootstrapping = false;
        render();
      },
      onHostContextChanged: (ctx) => {
        applyHostContext(ctx);
      },
    });

    state.connected = true;
    state.features = connected.features;
    if (connected.hostContext) {
      applyHostContext(connected.hostContext);
    }
    render();
    void loadBootstrap(true);
  } catch (err: unknown) {
    state.bootError = errMsg(err);
    state.bootstrapping = false;
    render();
  }
}

if (typeof document !== 'undefined' && document.getElementById('app')) {
  void boot();
}
