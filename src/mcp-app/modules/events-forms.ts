/**
 * Delegated Input, Form Submission, Drag-Drop & Keyboard Listeners
 * (`src/mcp-app/modules/events-forms.ts`).
 */

import type { MemoryType } from '../../types.js';
import {
  isEditableTarget,
  moveFocusIndex,
  parseAnchorInput,
  parseKeywordInput,
  parseTagInput,
  validateEnvVarName,
  type AppImportPayload,
  type AppObserveSessionPayload,
  type AppPrefetchTestPayload,
  type AppSaveAutomationConfigPayload,
  type AppSaveMemoryPayload,
  type AppTriageLlmConfigPayload,
  type AppUpdateMemoryPayload,
  type MemoryEntryWithPath,
  type TriageLlmConfig,
} from '../types.js';
import {
  renderGraphAltStageOnly,
  renderGraphCanvasHudHtml,
  renderGraphChromeOnly,
  renderGraphInspectorOnly,
} from '../views/graph.js';
import { renderPaletteListOnly } from '../views/modals.js';
import {
  handleGraphNodeSelect,
  importDroppedFiles,
  loadBootstrap,
  loadGraph,
  locateMemoryInGraph,
  runConnectorIngest,
  runSearch,
  selectMemory,
} from './actions-data.js';
import {
  executePaletteAction,
  getPaletteActions,
  handleTriage,
  mergeInboxIntoActive,
  setNeedsReviewFlag,
} from './actions-governance.js';
import { errMsg, renderDetailOrAll, showToast, tr } from './dom.js';
import {
  filterAndSortInboxByRecTab,
  hasHighConfidenceSimilar,
} from './helpers.js';
import { getEffectiveGraphInput, getEffectiveInboxRecTab } from './selectors.js';
import { state, uiHooks, uiRefs } from './state.js';
import { callTool } from './transport.js';
import { handleRootClick } from './events-click.js';

function handleRootInput(ev: Event): void {
  const target = ev.target as HTMLInputElement | null;
  if (!target) return;

  if (target.id === 'ml-graph-search') {
    state.graphSearch = target.value;
    if (state.graphMode === 'cluster') {
      uiRefs.graphView?.setSearchHighlight(state.graphSearch);
    } else {
      renderGraphAltStageOnly();
    }
    return;
  }

  if (target.id === 'ml-search-input') {
    state.searchQuery = target.value;
    if (window.innerWidth < 860 && state.selectedId) {
      state.selectedId = null;
      uiHooks.render();
    }
    if (uiRefs.searchDebounceTimer) clearTimeout(uiRefs.searchDebounceTimer);
    uiRefs.searchDebounceTimer = setTimeout(() => {
      void runSearch();
    }, 180);
    return;
  }

  if (target.id === 'ml-emb-model') {
    state.customModel = target.value;
    return;
  }
  if (target.id === 'ml-emb-endpoint') {
    state.customEndpoint = target.value;
    return;
  }
  if (target.id === 'ml-emb-env') {
    state.customApiKeyEnv = target.value;
    return;
  }

  if (target.id === 'ml-om-session') {
    state.omSessionId = target.value;
    return;
  }
  if (target.id === 'ml-om-input') {
    state.omInputText = target.value;
    return;
  }

  if (target.id === 'ml-wiki-doc-editor') {
    state.wikiDocDraft = target.value;
    return;
  }

  if (target.id === 'ml-palette-input') {
    state.paletteQuery = target.value;
    state.paletteIndex = 0;
    renderPaletteListOnly();
  }
}

function handleRootKeydown(ev: KeyboardEvent): void {
  const target = ev.target as HTMLInputElement | null;
  if (target?.id === 'ml-graph-search' && ev.key === 'Enter') {
    const q = state.graphSearch.trim().toLowerCase();
    if (!q) return;
    ev.preventDefault();
    const effective = getEffectiveGraphInput();
    const match = effective.nodes.find((n) =>
      `${n.title} ${n.clusterLabel ?? ''} ${n.scope} ${(n.tags ?? []).join(' ')}`
        .toLowerCase()
        .includes(q)
    );
    if (match) {
      handleGraphNodeSelect(match);
      if (state.graphMode === 'cluster') {
        uiRefs.graphView?.focusNode(match.id, 1.3);
      }
    }
  }
}

function handleRootChange(ev: Event): void {
  const target = ev.target as HTMLInputElement | HTMLSelectElement | null;
  if (!target) return;

  if (target.id === 'ml-graph-cluster-select') {
    state.graphCluster = target.value;
    renderGraphChromeOnly();
    if (state.graphMode === 'cluster') {
      uiRefs.graphView?.setTopicFilter(state.graphCluster || null);
      uiRefs.graphView?.fitToView(true);
      const canvasHud = document.getElementById('ml-graph-canvas-hud-slot');
      if (canvasHud) canvasHud.innerHTML = renderGraphCanvasHudHtml();
    } else {
      renderGraphAltStageOnly();
    }
    return;
  }

  if (target.id === 'ml-triage-provider') {
    const nextProvider = target.value as TriageLlmConfig['provider'];
    let nextEnv = state.triageLlm.apiKeyEnv;
    if (nextProvider === 'gemini' && (!nextEnv || nextEnv === 'OPENAI_API_KEY')) {
      nextEnv = 'GEMINI_API_KEY';
    } else if (nextProvider === 'openai-compatible' && (!nextEnv || nextEnv === 'GEMINI_API_KEY')) {
      nextEnv = 'OPENAI_API_KEY';
    }
    state.triageLlm = {
      ...state.triageLlm,
      provider: nextProvider,
      ...(nextEnv ? { apiKeyEnv: nextEnv } : {}),
    };
    uiHooks.render();
    return;
  }

  if (target.id === 'ml-inbox-select-all' && target instanceof HTMLInputElement) {
    const visible = filterAndSortInboxByRecTab(state.inboxItems, getEffectiveInboxRecTab());
    if (target.checked) {
      for (const it of visible) state.inboxSelectedIds.add(it.id);
    } else {
      for (const it of visible) state.inboxSelectedIds.delete(it.id);
    }
    state.inboxPendingConfirm = null;
    uiHooks.render();
    return;
  }

  if (target instanceof HTMLInputElement && target.dataset.inboxCheck) {
    const id = target.dataset.inboxCheck;
    if (target.checked) state.inboxSelectedIds.add(id);
    else state.inboxSelectedIds.delete(id);
    state.inboxPendingConfirm = null;
    uiHooks.render();
    return;
  }

  if (target.id === 'ml-scope-select') {
    state.filterScope = target.value;
    void runSearch();
    return;
  }

  if (target.id === 'ml-asof-input') {
    state.asOf = target.value;
    void runSearch();
    return;
  }

  if (target.id === 'ml-superseded-check' && target instanceof HTMLInputElement) {
    state.includeSuperseded = target.checked;
    void runSearch();
    return;
  }

  if (
    (target.id === 'ml-file-input' || target.id === 'ml-folder-input') &&
    target instanceof HTMLInputElement &&
    target.files
  ) {
    void importDroppedFiles(target.files);
    target.value = '';
  }
}

function handleRootSubmit(ev: SubmitEvent): void {
  const form = ev.target as HTMLFormElement | null;
  if (!form) return;
  ev.preventDefault();

  const fd = new FormData(form);
  const val = (k: string) => String(fd.get(k) ?? '').trim();

  if (form.id === 'ml-flag-review-form') {
    const memId = form.dataset.memId;
    if (!memId) return;
    void setNeedsReviewFlag(memId, true, val('reason'));
    return;
  }

  if (form.id === 'ml-create-form') {
    if (state.crudBusy) return;
    const title = val('title');
    const content = val('content');
    if (!title || !content) return;
    const keywords = parseKeywordInput(val('keywords'));
    const anchors = parseAnchorInput(val('anchors'));
    const expiresDate = val('expiresAt');
    const pinned = fd.get('pinned') === '1';
    const needsReview = fd.get('needsReview') === '1';
    state.crudBusy = true;
    uiHooks.render();
    void (async () => {
      try {
        const res = await callTool<AppSaveMemoryPayload>('app_save_memory', {
          title,
          content,
          type: (val('type') || 'decision') as MemoryType,
          scope: val('scope') || 'global',
          tags: parseTagInput(val('tags')),
          ...(keywords.length > 0 ? { keywords } : {}),
          ...(anchors.length > 0 ? { anchors } : {}),
          ...(pinned ? { pinned: true } : {}),
          ...(expiresDate ? { expiresAt: `${expiresDate}T23:59:59.999Z` } : {}),
          ...(needsReview ? { needsReview: true } : {}),
          status: 'active',
        });
        state.modal = null;
        state.graphSampleMode = false;
        state.graphLoadedOnce = false;
        showToast(tr('toast.saved', { title: res.memory.title }));
        await loadBootstrap(false);
        if (state.view === 'graph') {
          await locateMemoryInGraph(res.memory.id);
        } else {
          await selectMemory(res.memory.id, true);
        }
      } catch (err: unknown) {
        showToast(errMsg(err), true);
      } finally {
        state.crudBusy = false;
        uiHooks.render();
      }
    })();
    return;
  }

  if (form.id === 'ml-edit-form' && state.detailMemory) {
    if (state.crudBusy) return;
    const id = state.detailMemory.id;
    const keywords = parseKeywordInput(val('keywords'));
    const anchors = parseAnchorInput(val('anchors'));
    const expiresDate = val('expiresAt');
    const pinned = fd.get('pinned') === '1';
    const needsReview = fd.get('needsReview') === '1';
    const reviewReason = val('reviewReason');
    state.crudBusy = true;
    uiHooks.render();
    void (async () => {
      try {
        const res = await callTool<AppUpdateMemoryPayload>('app_update_memory', {
          id,
          title: val('title'),
          content: val('content'),
          type: val('type') as MemoryType,
          scope: val('scope') || 'global',
          tags: parseTagInput(val('tags')),
          keywords,
          anchors,
          pinned,
          expiresAt: expiresDate ? `${expiresDate}T23:59:59.999Z` : null,
          needsReview,
          reviewReason: needsReview ? (reviewReason || null) : null,
        });
        state.detailMemory = res.memory;
        state.editingDetail = false;
        state.flagReviewOpen = false;
        state.graphLoadedOnce = false;
        showToast(tr('toast.changesSaved'));
        await loadBootstrap(false);
        if (state.view === 'graph') {
          await loadGraph(true);
          renderGraphInspectorOnly();
        } else {
          if (state.searchQuery.trim()) await runSearch();
          uiHooks.render();
        }
      } catch (err: unknown) {
        showToast(errMsg(err), true);
      } finally {
        state.crudBusy = false;
        uiHooks.render();
      }
    })();
    return;
  }

  if (form.id === 'ml-supersede-form') {
    if (state.crudBusy) return;
    const oldId = form.dataset.oldId;
    if (!oldId) return;
    state.crudBusy = true;
    uiHooks.render();
    void (async () => {
      try {
        const res = await callTool<{ oldMemory: MemoryEntryWithPath; newMemory: MemoryEntryWithPath }>(
          'app_supersede_memory',
          {
            oldId,
            title: val('title'),
            content: val('content'),
            reason: val('reason') || undefined,
          }
        );
        state.modal = null;
        state.graphLoadedOnce = false;
        showToast(tr('toast.superseded', { title: res.newMemory.title }));
        await loadBootstrap(false);
        if (state.view === 'graph') {
          await locateMemoryInGraph(res.newMemory.id);
        } else {
          await selectMemory(res.newMemory.id, true);
        }
      } catch (err: unknown) {
        showToast(errMsg(err), true);
      } finally {
        state.crudBusy = false;
        uiHooks.render();
      }
    })();
    return;
  }

  if (form.id === 'ml-merge-form') {
    if (state.crudBusy) return;
    const targetId = form.dataset.targetId;
    if (!targetId) return;
    state.crudBusy = true;
    uiHooks.render();
    void (async () => {
      try {
        const res = await callTool<AppUpdateMemoryPayload>('app_merge_memory', {
          targetId,
          content: val('content'),
          tags: parseTagInput(val('tags')),
          strategy: 'append',
        });
        state.modal = null;
        state.detailMemory = res.memory;
        state.graphLoadedOnce = false;
        showToast(tr('toast.merged', { title: res.memory.title }));
        await loadBootstrap(false);
        if (state.view === 'graph') {
          await loadGraph(true);
          renderGraphInspectorOnly();
        } else {
          uiHooks.render();
        }
      } catch (err: unknown) {
        showToast(errMsg(err), true);
      } finally {
        state.crudBusy = false;
        uiHooks.render();
      }
    })();
    return;
  }

  if (form.dataset.inboxEditForm) {
    const id = form.dataset.inboxEditForm;
    void handleTriage([id], 'approve', {
      title: val('title'),
      content: val('content'),
      type: val('type') as MemoryType,
      scope: val('scope') || 'global',
      tags: parseTagInput(val('tags')),
    });
    return;
  }

  if (form.id === 'ml-local-path-form') {
    const localPath = val('path');
    if (!localPath) return;
    void runConnectorIngest('local-files', {
      path: localPath,
      scope: val('scope') || undefined,
      fullSync: fd.get('fullSync') === '1',
      targetBanner: 'import',
    });
    return;
  }

  if (form.id === 'ml-url-import-form') {
    if (state.importBusy) return;
    const url = val('url');
    if (!url) return;
    state.importBusy = true;
    state.importBanner = null;
    uiHooks.render();
    void (async () => {
      try {
        const res = await callTool<AppImportPayload>('app_import', {
          format: 'url',
          url,
          status: 'inbox',
        });
        if (res.errors && res.errors.length > 0 && res.created === 0) {
          state.importBanner = { ok: false, text: res.errors[0]!.message };
          showToast(res.errors[0]!.message, true);
        } else {
          state.importBanner = {
            ok: true,
            text: tr('toast.urlImported', { count: res.created }),
            inboxCreated: res.created,
          };
          showToast(state.importBanner.text);
          await loadBootstrap(false);
          if (res.created > 0) {
            state.view = 'import';
            state.importSubView = 'inbox';
            if (!state.inboxActiveId && state.inboxItems.length > 0 && window.innerWidth >= 860) {
              state.inboxActiveId =
                filterAndSortInboxByRecTab(state.inboxItems, getEffectiveInboxRecTab())[0]?.id ??
                null;
            }
          }
        }
      } catch (err: unknown) {
        const msg = errMsg(err);
        state.importBanner = { ok: false, text: msg };
        showToast(msg, true);
      } finally {
        state.importBusy = false;
        uiHooks.render();
      }
    })();
    return;
  }

  if (form.id === 'ml-md-import-form') {
    if (state.importBusy) return;
    const content = val('content');
    if (!content) return;
    state.importBusy = true;
    state.importBanner = null;
    uiHooks.render();
    void (async () => {
      try {
        const res = await callTool<AppImportPayload>('app_import', {
          format: 'markdown',
          title: val('title') || undefined,
          scope: val('scope') || 'global',
          content,
          status: 'inbox',
        });
        state.importBanner = {
          ok: true,
          text: tr('toast.mdImported', { count: res.created }),
          inboxCreated: res.created,
        };
        showToast(state.importBanner.text);
        await loadBootstrap(false);
        if (res.created > 0) {
          state.view = 'import';
          state.importSubView = 'inbox';
          if (!state.inboxActiveId && state.inboxItems.length > 0 && window.innerWidth >= 860) {
            state.inboxActiveId =
              filterAndSortInboxByRecTab(state.inboxItems, getEffectiveInboxRecTab())[0]?.id ??
              null;
          }
        }
      } catch (err: unknown) {
        const msg = errMsg(err);
        state.importBanner = { ok: false, text: msg };
        showToast(msg, true);
      } finally {
        state.importBusy = false;
        uiHooks.render();
      }
    })();
    return;
  }

  if (form.id === 'ml-automation-config-form') {
    if (state.automationSaving) return;
    const parseBound = (raw: string, fallback: number, min: number, max: number) => {
      const parsed = Number.parseInt(raw, 10);
      if (!Number.isFinite(parsed)) return fallback;
      return Math.min(max, Math.max(min, parsed));
    };
    const ruleMinCooldownHours = parseBound(val('ruleMinCooldownHours'), 12, 0, 720);
    const ruleMinDaysSinceLast = parseBound(val('ruleMinDaysSinceLast'), 3, 0, 365);
    const ruleMinNewOrDirtyItems = parseBound(val('ruleMinNewOrDirtyItems'), 10, 1, 1000);
    const agentMinCooldownHours = parseBound(val('agentMinCooldownHours'), 24, 0, 720);
    const agentMaxRunsPerWeek = parseBound(val('agentMaxRunsPerWeek'), 7, 1, 100);
    const agentMinSemanticItems = parseBound(val('agentMinSemanticItems'), 5, 1, 1000);
    const agentMaxItemsPerRun = parseBound(val('agentMaxItemsPerRun'), 25, 1, 200);

    const existingRule = state.autoDreamConfig.rule ?? {};
    const existingAgent = state.autoDreamConfig.agent ?? {};

    state.automationSaving = true;
    uiHooks.render();
    void (async () => {
      try {
        const res = await callTool<AppSaveAutomationConfigPayload>(
          'app_save_automation_config',
          {
            autoDream: {
              enabled: state.autoDreamConfig.enabled,
              model: state.autoDreamConfig.model || 'gemini-helium-medium',
              rule: {
                ...existingRule,
                minCooldownHours: ruleMinCooldownHours,
                minDaysSinceLast: ruleMinDaysSinceLast,
                minNewOrDirtyItems: ruleMinNewOrDirtyItems,
              },
              agent: {
                ...existingAgent,
                model: existingAgent.model || state.autoDreamConfig.model || 'gemini-helium-medium',
                minCooldownHours: agentMinCooldownHours,
                maxRunsPerWeek: agentMaxRunsPerWeek,
                minSemanticItems: agentMinSemanticItems,
                maxItemsPerRun: agentMaxItemsPerRun,
              },
            },
          }
        );
        if (res.hooksConfig) state.hooksConfig = { ...res.hooksConfig };
        if (res.autoDreamConfig) state.autoDreamConfig = { ...res.autoDreamConfig };
        if (res.dreamState) state.dreamState = res.dreamState;
        if (res.switches) state.switches = res.switches;
        if (typeof res.zeroTokenMode === 'boolean') state.zeroTokenMode = res.zeroTokenMode;
        if (res.dreamCircuit) state.dreamCircuit = res.dreamCircuit;
        showToast(tr('settings.autoSaved'));
      } catch (err: unknown) {
        showToast(errMsg(err), true);
      } finally {
        state.automationSaving = false;
        uiHooks.render();
      }
    })();
    return;
  }

  if (form.id === 'ml-triage-llm-form') {
    if (state.triageLlmBusy) return;
    const provider = (val('provider') || 'auto') as TriageLlmConfig['provider'];
    const model = val('model') || undefined;
    const endpoint = val('endpoint') || undefined;
    const apiKeyEnv = val('apiKeyEnv') || undefined;
    if (apiKeyEnv) {
      const check = validateEnvVarName(apiKeyEnv);
      if (!check.ok) {
        showToast(tr('toast.envInvalid'), true);
        return;
      }
    }
    state.triageLlmBusy = true;
    uiHooks.render();
    void (async () => {
      try {
        const res = await callTool<AppTriageLlmConfigPayload>('app_triage_llm_config', {
          provider,
          ...(model ? { model } : {}),
          ...(endpoint ? { endpoint } : {}),
          ...(apiKeyEnv ? { apiKeyEnv } : {}),
        });
        state.triageLlm = res.triageLlm;
        showToast(tr('settings.triageLlmSaved'));
      } catch (err: unknown) {
        showToast(errMsg(err), true);
      } finally {
        state.triageLlmBusy = false;
        uiHooks.render();
      }
    })();
    return;
  }

  if (form.id === 'ml-observe-form') {
    if (state.omBusy) return;
    const sessionId = val('sessionId') || 'observational-session';
    const jsonlText = val('jsonlText');
    if (!jsonlText) return;
    state.omSessionId = sessionId;
    state.omInputText = jsonlText;
    state.omBusy = true;
    uiHooks.render();
    void (async () => {
      try {
        const res = await callTool<AppObserveSessionPayload>('app_observe_session', {
          sessionId,
          jsonlText,
          flush: true,
          save: true,
        });
        state.omResult = {
          sessionId: res.sessionId,
          rawTokens: res.rawTokens,
          compressedTokens: res.compressedTokens,
          savedPct: res.savedPct,
          observationCount: res.state?.observations?.length ?? 0,
          reflectionPresent: Boolean(
            res.state?.reflectionSummary && res.state.reflectionSummary.trim()
          ),
          stablePrefix: res.stablePrefix || res.contextPrompt || '',
        };
        if (Array.isArray(res.savedSessions)) {
          state.observationalSessions = res.savedSessions;
        }
        showToast(
          tr('om.toastDone', {
            pct: res.savedPct ?? 0,
            count: state.omResult.observationCount,
          })
        );
      } catch (err: unknown) {
        showToast(errMsg(err), true);
      } finally {
        state.omBusy = false;
        uiHooks.render();
      }
    })();
    return;
  }

  if (form.id === 'ml-prefetch-form') {
    if (state.prefetchBusy) return;
    const query = val('query');
    const sessionId = val('sessionId') || 'preview-session';
    if (!query) return;
    state.prefetchBusy = true;
    uiHooks.render();
    void (async () => {
      try {
        const res = await callTool<AppPrefetchTestPayload>('app_prefetch_test', {
          query,
          sessionId,
          scope: val('scope') || undefined,
        });
        state.prefetchResult = res.result;
      } catch (err: unknown) {
        showToast(errMsg(err), true);
      } finally {
        state.prefetchBusy = false;
        uiHooks.render();
      }
    })();
  }
}

function handleWindowKeydown(ev: KeyboardEvent): void {
  if ((ev.metaKey || ev.ctrlKey) && ev.key.toLowerCase() === 'k') {
    ev.preventDefault();
    if (state.modal?.type === 'palette') {
      state.modal = null;
    } else {
      state.modal = { type: 'palette' };
      state.paletteQuery = '';
      state.paletteIndex = 0;
    }
    uiHooks.render();
    return;
  }

  if (ev.key === 'Escape') {
    if (state.modal) {
      ev.preventDefault();
      state.modal = null;
      uiHooks.render();
      return;
    }
    if (state.memoriesFilterPopoverOpen) {
      state.memoriesFilterPopoverOpen = false;
      uiHooks.render();
      return;
    }
    if (state.inboxPendingConfirm || state.inboxConfirmCancel) {
      state.inboxPendingConfirm = null;
      state.inboxConfirmCancel = false;
      uiHooks.render();
      return;
    }
    if (state.wikiDocEditing) {
      state.wikiDocEditing = false;
      uiHooks.render();
      return;
    }
    if (state.graphDisplayPopoverOpen) {
      state.graphDisplayPopoverOpen = false;
      renderGraphChromeOnly();
      return;
    }
    if (state.detailMenuOpen) {
      state.detailMenuOpen = false;
      renderDetailOrAll();
      return;
    }
    if (state.editingDetail) {
      state.editingDetail = false;
      renderDetailOrAll();
      return;
    }
    if (state.flagReviewOpen) {
      state.flagReviewOpen = false;
      renderDetailOrAll();
      return;
    }
    if (state.inboxEditingId) {
      state.inboxEditingId = null;
      uiHooks.render();
      return;
    }
    if (state.view === 'graph' && state.graphInspectorOpen) {
      handleGraphNodeSelect(null);
      return;
    }
  }

  if (state.modal?.type === 'palette') {
    const actions = getPaletteActions();
    if (ev.key === 'ArrowDown') {
      ev.preventDefault();
      state.paletteIndex = moveFocusIndex(state.paletteIndex, 1, actions.length);
      renderPaletteListOnly();
      return;
    }
    if (ev.key === 'ArrowUp') {
      ev.preventDefault();
      state.paletteIndex = moveFocusIndex(state.paletteIndex, -1, actions.length);
      renderPaletteListOnly();
      return;
    }
    if (ev.key === 'Enter' && actions.length > 0) {
      ev.preventDefault();
      const chosen = actions[Math.min(state.paletteIndex, actions.length - 1)];
      if (chosen) void executePaletteAction(chosen);
      return;
    }
    return;
  }

  const target = ev.target as HTMLElement | null;
  if (
    state.view === 'import' &&
    state.importSubView === 'inbox' &&
    !state.modal &&
    !state.inboxEditingId &&
    !state.inboxBusy &&
    !isEditableTarget(target?.tagName, target?.isContentEditable) &&
    state.inboxItems.length > 0 &&
    !ev.metaKey &&
    !ev.ctrlKey &&
    !ev.altKey
  ) {
    const key = ev.key.toLowerCase();

    if (state.inboxViewMode === 'focus') {
      const queue = filterAndSortInboxByRecTab(state.inboxItems, state.inboxRecTab);
      const current = queue[0];
      if (!current) return;

      if (ev.key === 'ArrowLeft' || key === 'r') {
        ev.preventDefault();
        void handleTriage([current.id], 'reject');
        return;
      }
      if (ev.key === 'ArrowRight' || key === 'a') {
        ev.preventDefault();
        void handleTriage([current.id], 'approve');
        return;
      }
      if (key === 'm' && hasHighConfidenceSimilar(current)) {
        ev.preventDefault();
        void mergeInboxIntoActive(current);
        return;
      }
      if (ev.key === ' ') {
        ev.preventDefault();
        state.inboxFocusSnippetOpen = !state.inboxFocusSnippetOpen;
        uiHooks.render();
        return;
      }
      if (key === 'e') {
        ev.preventDefault();
        state.inboxEditingId = current.id;
        uiHooks.render();
        return;
      }
    } else {
      const filtered = filterAndSortInboxByRecTab(state.inboxItems, state.inboxRecTab);
      if (filtered.length === 0) return;
      if (key === 'j') {
        ev.preventDefault();
        state.inboxFocusIndex = moveFocusIndex(state.inboxFocusIndex, 1, filtered.length);
        state.inboxActiveId = filtered[state.inboxFocusIndex]?.id ?? state.inboxActiveId;
        uiHooks.render();
      } else if (key === 'k') {
        ev.preventDefault();
        state.inboxFocusIndex = moveFocusIndex(state.inboxFocusIndex, -1, filtered.length);
        state.inboxActiveId = filtered[state.inboxFocusIndex]?.id ?? state.inboxActiveId;
        uiHooks.render();
      } else if (key === 'a') {
        const focused =
          filtered.find((i) => i.id === state.inboxActiveId) ?? filtered[state.inboxFocusIndex];
        if (focused) {
          ev.preventDefault();
          void handleTriage([focused.id], 'approve');
        }
      } else if (key === 'r') {
        const focused =
          filtered.find((i) => i.id === state.inboxActiveId) ?? filtered[state.inboxFocusIndex];
        if (focused) {
          ev.preventDefault();
          void handleTriage([focused.id], 'reject');
        }
      } else if (key === 'e') {
        const focused =
          filtered.find((i) => i.id === state.inboxActiveId) ?? filtered[state.inboxFocusIndex];
        if (focused) {
          ev.preventDefault();
          state.inboxEditingId = focused.id;
          uiHooks.render();
        }
      }
    }
  }
}

export function attachDomListeners(): void {
  const root = document.getElementById('app');
  if (!root) return;

  root.addEventListener('click', handleRootClick);
  root.addEventListener('input', handleRootInput);
  root.addEventListener('keydown', handleRootKeydown);
  root.addEventListener('change', handleRootChange);
  root.addEventListener('submit', handleRootSubmit);

  root.addEventListener('dragover', (ev) => {
    if ((ev.target as HTMLElement | null)?.closest('#ml-dropzone')) {
      ev.preventDefault();
      if (!state.dropActive) {
        state.dropActive = true;
        document.getElementById('ml-dropzone')?.classList.add('is-dragover');
      }
    }
  });

  root.addEventListener('dragleave', (ev) => {
    const dz = document.getElementById('ml-dropzone');
    if (dz && ev.target === dz) {
      state.dropActive = false;
      dz.classList.remove('is-dragover');
    }
  });

  root.addEventListener('drop', (ev) => {
    if ((ev.target as HTMLElement | null)?.closest('#ml-dropzone')) {
      ev.preventDefault();
      state.dropActive = false;
      document.getElementById('ml-dropzone')?.classList.remove('is-dragover');
      if (ev.dataTransfer?.files && ev.dataTransfer.files.length > 0) {
        void importDroppedFiles(ev.dataTransfer.files);
      }
    }
  });

  window.addEventListener('keydown', handleWindowKeydown);
}
