/**
 * Delegated Click Event Handlers (`src/mcp-app/modules/events-click.ts`).
 *
 * Zero inline event handlers — 100% CSP safe.
 */

import type { EmbeddingPresetId, MemoryType } from '../../types.js';
import {
  validateEnvVarName,
  type AppDeleteMemoryPayload,
  type AppDoctorPayload,
  type AppEmbeddingsStatusPayload,
  type AppEmbeddingsTestPayload,
  type AppEmbeddingsUsePayload,
  type AppListObservationsPayload,
  type AppReindexPayload,
  type AppUpdateMemoryPayload,
  type AppView,
  type DreamAuditChangeKind,
  type FeatureSwitchName,
  type GraphEdgeKind,
  type GraphViewMode,
  type InboxBucket,
  type InboxRecTab,
  type TimelineMilestoneFilter,
} from '../types.js';
import {
  renderGraphAltStageOnly,
  renderGraphCanvasHudHtml,
  renderGraphChromeOnly,
  renderGraphViewSlots,
  syncGraphCanvas,
} from '../views/graph.js';
import {
  applyScoreboardAction,
  askAgentAboutMemory,
  attachMemoryToChat,
  exitLocalGraph,
  focusLocalGraph,
  handleGraphNodeSelect,
  loadBootstrap,
  loadDreamRunDetail,
  loadGraph,
  locateMemoryInGraph,
  openExternalUrl,
  openInternalMemoryTarget,
  openMarkdownInAntigravity,
  openWikiPage,
  restartServer,
  runConnectorIngest,
  runGoldenEval,
  runSearch,
  saveActiveWikiDoc,
  selectMemory,
  selectWikiHandbookMemory,
  toggleLanguage,
} from './actions-data.js';
import { buildScoreboardActionBusyKey, type ScoreboardTab } from '../views/scoreboard.js';
import {
  executePaletteAction,
  executePendingInboxConfirm,
  forceUnlockDream,
  getPaletteActions,
  handleBucketBatchTriage,
  handleTriage,
  mergeInboxIntoActive,
  resetDreamCircuit,
  runDream,
  runHeliumDeepDream,
  runInboxAnalyze,
  setNeedsReviewFlag,
  switchGraphMode,
  switchToView,
  toggleAutoDreamEnabled,
  toggleFeatureSwitch,
  undoDreamChange,
} from './actions-governance.js';
import {
  copyText,
  errMsg,
  renderDetailOrAll,
  showToast,
  toggleDocumentTheme,
  tr,
} from './dom.js';
import {
  buildAuditReportMarkdown,
  filterAndSortInboxByRecTab,
  filterDreamHistoryRuns,
  filterInboxByBucket,
  getFocusTriageQueue,
  getObservationalSampleConversation,
  type OrganizeRunFilter,
} from './helpers.js';
import {
  buildMemoryTopicLookup,
  getEffectiveGraphInput,
  getEffectiveInboxRecTab,
  getGraphClusters,
  getVisibleMemories,
} from './selectors.js';
import {
  state,
  uiHooks,
  uiRefs,
  type InboxViewMode,
  type SettingsTab,
  type WikiViewMode,
} from './state.js';
import { callTool } from './transport.js';

function handleGraphClick(d: DOMStringMap): boolean {
  const graphView = uiRefs.graphView;

  if (d.graphMode) {
    switchGraphMode(d.graphMode as GraphViewMode);
    return true;
  }

  if (d.graphCluster !== undefined) {
    state.graphCluster = d.graphCluster;
    renderGraphChromeOnly();
    if (state.graphMode === 'cluster') {
      graphView?.setTopicFilter(state.graphCluster || null);
      graphView?.fitToView(true);
      const canvasHud = document.getElementById('ml-graph-canvas-hud-slot');
      if (canvasHud) canvasHud.innerHTML = renderGraphCanvasHudHtml();
    } else {
      renderGraphAltStageOnly();
    }
    return true;
  }

  if (d.graphDisplayPopover) {
    state.graphDisplayPopoverOpen = !state.graphDisplayPopoverOpen;
    renderGraphChromeOnly();
    return true;
  }

  if (d.graphToggleLabels) {
    state.graphShowAllLabels = !state.graphShowAllLabels;
    graphView?.setShowAllLabels(state.graphShowAllLabels);
    renderGraphChromeOnly();
    return true;
  }

  if (d.graphEdge) {
    const kind = d.graphEdge;
    if (kind === 'cluster') {
      const on =
        state.graphVisibleEdgeKinds.has('scope') || state.graphVisibleEdgeKinds.has('tag');
      if (on) {
        state.graphVisibleEdgeKinds.delete('scope');
        state.graphVisibleEdgeKinds.delete('tag');
      } else {
        state.graphVisibleEdgeKinds.add('scope');
        state.graphVisibleEdgeKinds.add('tag');
      }
    } else {
      const ek = kind as GraphEdgeKind;
      if (state.graphVisibleEdgeKinds.has(ek)) state.graphVisibleEdgeKinds.delete(ek);
      else state.graphVisibleEdgeKinds.add(ek);
    }
    graphView?.setVisibleEdgeKinds(state.graphVisibleEdgeKinds);
    renderGraphChromeOnly();
    return true;
  }

  if (d.graphToggleHubs) {
    state.graphIncludeHubs = !state.graphIncludeHubs;
    void loadGraph(false);
    return true;
  }

  if (d.graphType) {
    const mt = d.graphType as MemoryType;
    state.graphFilterType = state.graphFilterType === mt ? 'all' : mt;
    void loadGraph(false);
    return true;
  }

  if (d.graphZoom) {
    const action = d.graphZoom;
    state.graphDisplayPopoverOpen = false;
    renderGraphChromeOnly();
    if (action === 'in') graphView?.zoomIn();
    else if (action === 'out') graphView?.zoomOut();
    else if (action === 'fit') graphView?.fitToView(true);
    else if (action === 'reset') graphView?.reheatLayout();
    return true;
  }

  if (d.mmFocusTopic) {
    const cid = d.mmFocusTopic;
    state.graphCollapsedClusters.delete(cid);
    state.graphMindmapFocusedTopic = cid;
    renderGraphAltStageOnly();
    return true;
  }

  if (d.toggleCluster) {
    const cid = d.toggleCluster;
    state.graphMindmapFocusedTopic = cid;
    if (state.graphCollapsedClusters.has(cid)) state.graphCollapsedClusters.delete(cid);
    renderGraphAltStageOnly();
    return true;
  }

  if (d.tlFilter) {
    state.graphTimelineFilter = d.tlFilter as TimelineMilestoneFilter;
    state.graphTimelineChainsOnly = false;
    renderGraphAltStageOnly();
    return true;
  }

  if (d.gotoMemoriesTopic) {
    const cid = d.gotoMemoriesTopic;
    state.view = 'memories';
    state.filterTopic = cid;
    state.filterType = 'all';
    state.filterScope = '';
    state.searchQuery = '';
    state.memoriesCatOpen = false;
    state.graphInspectorOpen = false;
    if (state.allMemories.length > 0) {
      state.memories = state.allMemories;
    }
    const lookup = buildMemoryTopicLookup();
    const firstMatch = getVisibleMemories(lookup)[0];
    if (firstMatch) {
      void selectMemory(firstMatch.id, false);
    } else {
      state.selectedId = null;
      uiHooks.render();
    }
    return true;
  }

  if (d.mindmapExpand) {
    if (d.mindmapExpand === 'all') {
      state.graphCollapsedClusters.clear();
    } else {
      const clusters = getGraphClusters(getEffectiveGraphInput());
      state.graphCollapsedClusters = new Set(clusters.map((c) => c.id));
    }
    renderGraphAltStageOnly();
    return true;
  }

  if (d.timelineChainsOnly) {
    state.graphTimelineChainsOnly = !state.graphTimelineChainsOnly;
    renderGraphAltStageOnly();
    return true;
  }

  if (d.locateCluster) {
    const targetId = d.locateCluster;
    state.graphMode = 'cluster';
    state.graphCluster = '';
    renderGraphViewSlots();
    syncGraphCanvas(false);
    const effective = getEffectiveGraphInput();
    const targetNode = effective.nodes.find((n) => n.id === targetId) ?? null;
    if (targetNode) {
      handleGraphNodeSelect(targetNode);
      graphView?.focusNode(targetNode.id, 1.25);
    }
    return true;
  }

  if (d.graphSelect) {
    const targetId = d.graphSelect;
    const effective = getEffectiveGraphInput();
    const targetNode = effective.nodes.find((n) => n.id === targetId) ?? null;
    if (targetNode) {
      handleGraphNodeSelect(targetNode);
    }
    return true;
  }

  if (d.graphDepth) {
    const depth = Number(d.graphDepth) === 2 ? 2 : 1;
    if (state.graphFocusId) {
      void focusLocalGraph(state.graphFocusId, state.graphFocusTitle, depth);
    }
    return true;
  }

  if (d.graphExitLocal) {
    void exitLocalGraph();
    return true;
  }

  if (d.graphSample) {
    state.graphSampleMode = true;
    state.graphInspectorOpen = false;
    state.graphInspectorNode = null;
    uiRefs.lastCanvasSignature = '';
    renderGraphViewSlots();
    if (state.graphMode === 'cluster') syncGraphCanvas(true);
    return true;
  }

  if (d.graphExitSample) {
    state.graphSampleMode = false;
    state.graphFocusId = null;
    state.graphInspectorOpen = false;
    state.graphInspectorNode = null;
    uiRefs.lastCanvasSignature = '';
    renderGraphViewSlots();
    syncGraphCanvas(true);
    return true;
  }

  if (d.graphCloseInspector) {
    handleGraphNodeSelect(null);
    return true;
  }

  if (d.graphFocus) {
    const fid = d.graphFocus;
    const ftitle = d.graphFocusTitle || fid;
    void focusLocalGraph(fid, ftitle, state.graphFocusDepth);
    return true;
  }

  if (d.graphJump) {
    const targetId = d.graphJump;
    const effective = getEffectiveGraphInput();
    const targetNode = effective.nodes.find((n) => n.id === targetId) ?? null;
    if (targetNode) {
      handleGraphNodeSelect(targetNode);
      if (state.graphMode === 'cluster') {
        graphView?.focusNode(targetNode.id, 1.25);
      }
    }
    return true;
  }

  if (d.graphFilterScope) {
    state.graphScope = d.graphFilterScope;
    void loadGraph(false);
    return true;
  }

  if (d.graphRetry) {
    void loadGraph(false);
    return true;
  }

  if (d.graphResetFilters) {
    state.graphScope = '';
    state.graphCluster = '';
    state.graphFilterType = 'all';
    state.graphFocusId = null;
    state.graphFocusTitle = '';
    state.graphIncludeSuperseded = false;
    state.graphSearch = '';
    void loadGraph(false);
    return true;
  }

  if (d.locateGraph) {
    void locateMemoryInGraph(d.locateGraph);
    return true;
  }

  return false;
}

function handleMemoryClick(d: DOMStringMap, ev: MouseEvent): boolean {
  if (d.selectMemory) {
    void selectMemory(d.selectMemory, Boolean(d.switchMemories));
    return true;
  }

  if (d.backList) {
    state.selectedId = null;
    state.editingDetail = false;
    state.detailMenuOpen = false;
    uiHooks.render();
    return true;
  }

  if (d.toggleMemoriesFilter) {
    state.memoriesFilterPopoverOpen = !state.memoriesFilterPopoverOpen;
    uiHooks.render();
    return true;
  }

  if (d.closeMemoriesFilter) {
    state.memoriesFilterPopoverOpen = false;
    uiHooks.render();
    return true;
  }

  if (d.clearChip) {
    if (d.clearChip === 'type') state.filterType = 'all';
    else if (d.clearChip === 'scope') state.filterScope = '';
    else if (d.clearChip === 'asOf') state.asOf = '';
    else if (d.clearChip === 'superseded') state.includeSuperseded = false;
    void runSearch();
    return true;
  }

  if (d.toggleMemoriesCat) {
    state.memoriesCatOpen = !state.memoriesCatOpen;
    uiHooks.render();
    return true;
  }

  if (d.filterTopic !== undefined) {
    const hadTypeFilter = state.filterType !== 'all';
    state.filterTopic = d.filterTopic;
    state.filterType = 'all';
    state.filterGovernance = 'all';
    state.memoriesCatOpen = false;
    const needsServerSearch =
      Boolean(state.searchQuery.trim()) ||
      Boolean(state.filterScope) ||
      Boolean(state.asOf) ||
      state.includeSuperseded ||
      (hadTypeFilter && state.allMemories.length === 0);
    if (needsServerSearch) {
      void runSearch();
      return true;
    }
    if (hadTypeFilter && state.allMemories.length > 0) {
      state.memories = state.allMemories.slice();
      state.listMode = 'catalog';
    }
    const lookup = buildMemoryTopicLookup();
    const visibleNow = getVisibleMemories(lookup);
    if (visibleNow.length > 0 && !visibleNow.some((m) => m.id === state.selectedId)) {
      void selectMemory(visibleNow[0]!.id, false);
    } else {
      uiHooks.render();
    }
    return true;
  }

  if (d.toggleImportPaste) {
    state.importPasteOpen = !state.importPasteOpen;
    uiHooks.render();
    return true;
  }

  if (d.filterGov) {
    const nextGov = d.filterGov as 'all' | 'needsReview' | 'pinned';
    state.filterGovernance = state.filterGovernance === nextGov ? 'all' : nextGov;
    state.filterType = 'all';
    state.filterTopic = '';
    state.memoriesCatOpen = false;
    if (state.allMemories.length > 0 && !state.searchQuery.trim()) {
      state.memories = state.allMemories.slice();
    }
    const lookup = buildMemoryTopicLookup();
    const visibleNow = getVisibleMemories(lookup);
    if (visibleNow.length > 0 && !visibleNow.some((m) => m.id === state.selectedId)) {
      void selectMemory(visibleNow[0]!.id, false);
    } else {
      uiHooks.render();
    }
    return true;
  }

  if (d.filterType) {
    state.filterType = d.filterType as MemoryType | 'all';
    state.filterGovernance = 'all';
    state.filterTopic = '';
    state.memoriesCatOpen = false;
    const needsServerSearch =
      Boolean(state.searchQuery.trim()) ||
      Boolean(state.filterScope) ||
      Boolean(state.asOf) ||
      state.includeSuperseded ||
      state.allMemories.length === 0 ||
      state.allMemories.length < (state.stats?.active ?? 0);
    if (!needsServerSearch) {
      state.memories =
        state.filterType === 'all'
          ? state.allMemories.slice()
          : state.allMemories.filter((m) => m.type === state.filterType);
      state.listMode = 'catalog';
      const lookup = buildMemoryTopicLookup();
      const visibleNow = getVisibleMemories(lookup);
      if (visibleNow.length > 0 && !visibleNow.some((m) => m.id === state.selectedId)) {
        void selectMemory(visibleNow[0]!.id, false);
      } else {
        uiHooks.render();
      }
      return true;
    }
    void runSearch();
    return true;
  }

  if (d.clearSearch) {
    state.searchQuery = '';
    void runSearch();
    return true;
  }

  if (d.resetFilters) {
    state.searchQuery = '';
    state.filterType = 'all';
    state.filterGovernance = 'all';
    state.filterTopic = '';
    state.filterScope = '';
    state.asOf = '';
    state.includeSuperseded = false;
    state.memoriesFilterPopoverOpen = false;
    state.memoriesCatOpen = false;
    void runSearch();
    return true;
  }

  if (d.toggleTimetravel) {
    state.timeTravelOpen = !state.timeTravelOpen;
    uiHooks.render();
    return true;
  }

  if (d.clearTimetravel) {
    state.asOf = '';
    state.includeSuperseded = false;
    void runSearch();
    return true;
  }

  if (d.attachChat && state.detailMemory) {
    void attachMemoryToChat(state.detailMemory);
    return true;
  }

  if (d.askAgent && state.detailMemory) {
    state.detailMenuOpen = false;
    renderDetailOrAll();
    void askAgentAboutMemory(state.detailMemory);
    return true;
  }

  if (d.startEdit) {
    state.editingDetail = true;
    state.flagReviewOpen = false;
    state.detailMenuOpen = false;
    renderDetailOrAll();
    return true;
  }

  if (d.openFlagReview) {
    state.flagReviewOpen = !state.flagReviewOpen;
    state.detailMenuOpen = false;
    renderDetailOrAll();
    return true;
  }

  if (d.cancelFlagReview) {
    state.flagReviewOpen = false;
    renderDetailOrAll();
    return true;
  }

  if (d.clearReview) {
    void setNeedsReviewFlag(d.clearReview, false);
    return true;
  }

  if (d.toggleSwitch) {
    void toggleFeatureSwitch(d.toggleSwitch as FeatureSwitchName);
    return true;
  }

  if (d.resetDreamCircuit) {
    void resetDreamCircuit();
    return true;
  }

  if (d.cancelEdit) {
    state.editingDetail = false;
    renderDetailOrAll();
    return true;
  }

  if (d.openSupersede && state.detailMemory) {
    state.modal = { type: 'supersede', memory: state.detailMemory };
    uiHooks.render();
    return true;
  }

  if (d.openMerge && state.detailMemory) {
    state.detailMenuOpen = false;
    state.modal = { type: 'merge', target: state.detailMemory };
    uiHooks.render();
    return true;
  }

  if (d.openMd && state.detailMemory) {
    void openMarkdownInAntigravity(state.detailMemory);
    return true;
  }

  if (d.toggleMenu) {
    state.detailMenuOpen = !state.detailMenuOpen;
    renderDetailOrAll();
    return true;
  }

  if (d.archiveMemory && state.detailMemory) {
    if (state.crudBusy) return true;
    state.detailMenuOpen = false;
    state.crudBusy = true;
    const id = state.detailMemory.id;
    renderDetailOrAll();
    void (async () => {
      try {
        await callTool<AppUpdateMemoryPayload>('app_update_memory', { id, status: 'archived' });
        showToast(tr('toast.archived'));
        state.selectedId = null;
        state.detailMemory = null;
        state.graphInspectorOpen = false;
        state.graphInspectorNode = null;
        state.graphLoadedOnce = false;
        await loadBootstrap(false);
        if (state.view === 'memories') await runSearch();
        else if (state.view === 'graph') await loadGraph(true);
      } catch (err: unknown) {
        showToast(errMsg(err), true);
      } finally {
        state.crudBusy = false;
        uiHooks.render();
      }
    })();
    return true;
  }

  if (d.copyMd && state.detailMemory) {
    state.detailMenuOpen = false;
    renderDetailOrAll();
    void copyText(`# ${state.detailMemory.title}\n\n${state.detailMemory.content}`, tr('toast.mdCopied'));
    return true;
  }

  if (d.promptDelete && state.detailMemory) {
    state.detailMenuOpen = false;
    state.confirmDeleteId = state.detailMemory.id;
    renderDetailOrAll();
    return true;
  }

  if (d.cancelDelete) {
    state.confirmDeleteId = null;
    renderDetailOrAll();
    return true;
  }

  if (d.confirmDelete) {
    if (state.crudBusy) return true;
    state.crudBusy = true;
    const id = d.confirmDelete;
    renderDetailOrAll();
    void (async () => {
      try {
        await callTool<AppDeleteMemoryPayload>('app_delete_memory', { id });
        showToast(tr('toast.deleted'));
        state.selectedId = null;
        state.detailMemory = null;
        state.confirmDeleteId = null;
        state.graphInspectorOpen = false;
        state.graphInspectorNode = null;
        state.graphLoadedOnce = false;
        await loadBootstrap(false);
        if (state.view === 'memories') await runSearch();
        else if (state.view === 'graph') await loadGraph(true);
      } catch (err: unknown) {
        showToast(errMsg(err), true);
      } finally {
        state.crudBusy = false;
        uiHooks.render();
      }
    })();
    return true;
  }

  if (d.renderMode) {
    state.detailRenderMode = d.renderMode as 'rendered' | 'raw';
    renderDetailOrAll();
    return true;
  }

  if (d.toggleMeta) {
    state.detailMetaOpen = !state.detailMetaOpen;
    renderDetailOrAll();
    return true;
  }

  if (d.copyCode !== undefined) {
    void copyText(d.copyCode, tr('toast.codeCopied'));
    return true;
  }

  if (d.copyText !== undefined) {
    void copyText(d.copyText, tr('toast.cmdCopied'));
    return true;
  }

  if (d.internalMemory) {
    ev.preventDefault();
    void openInternalMemoryTarget(d.internalMemory);
    return true;
  }

  if (d.internalWiki) {
    ev.preventDefault();
    void openWikiPage(d.internalWiki);
    return true;
  }

  if (d.externalLink) {
    ev.preventDefault();
    void openExternalUrl(d.externalLink);
    return true;
  }

  if (d.ingest) {
    void runConnectorIngest(d.ingest, { fullSync: d.fullSync === '1' });
    return true;
  }

  return false;
}

function handleInboxClick(d: DOMStringMap): boolean {
  if (d.inboxRecTab) {
    state.inboxRecTab = d.inboxRecTab as InboxRecTab;
    state.inboxRecTabTouched = true;
    state.inboxPendingConfirm = null;
    state.inboxFocusSnippetOpen = false;
    state.inboxFocusDone = 0;
    const visibleNow = filterAndSortInboxByRecTab(state.inboxItems, state.inboxRecTab);
    state.inboxFocusTotal = visibleNow.length;
    state.inboxFocusIndex = 0;
    state.inboxActiveId = window.innerWidth >= 860 ? (visibleNow[0]?.id ?? null) : null;
    uiHooks.render();
    return true;
  }

  if (d.inboxAnalyze) {
    void runInboxAnalyze();
    return true;
  }

  if (d.inboxBucket) {
    state.inboxBucket = d.inboxBucket as 'all' | InboxBucket;
    state.inboxPendingConfirm = null;
    state.inboxFocusSnippetOpen = false;
    state.inboxFocusDone = 0;
    state.inboxFocusTotal = getFocusTriageQueue(state.inboxItems, state.inboxBucket).length;
    state.inboxFocusIndex = 0;
    const filteredNow = filterInboxByBucket(state.inboxItems, state.inboxBucket);
    state.inboxActiveId = window.innerWidth >= 860 ? (filteredNow[0]?.id ?? null) : null;
    uiHooks.render();
    return true;
  }

  if (d.inboxBack) {
    state.inboxActiveId = null;
    state.inboxEditingId = null;
    uiHooks.render();
    return true;
  }

  if (d.inboxClearSel) {
    state.inboxSelectedIds.clear();
    state.inboxPendingConfirm = null;
    uiHooks.render();
    return true;
  }

  if (d.inboxBatchSel === 'approve' || d.inboxBatchSel === 'reject') {
    const visible = filterAndSortInboxByRecTab(state.inboxItems, getEffectiveInboxRecTab());
    const ids = visible.filter((i) => state.inboxSelectedIds.has(i.id)).map((i) => i.id);
    if (ids.length > 0) {
      state.inboxPendingConfirm = {
        action: d.inboxBatchSel,
        ids,
        isSelection: true,
      };
      uiHooks.render();
    }
    return true;
  }

  if (d.inboxMode) {
    state.inboxViewMode = d.inboxMode as InboxViewMode;
    state.inboxViewTouchedByUser = true;
    state.inboxPendingConfirm = null;
    state.inboxFocusSnippetOpen = false;
    if (state.inboxViewMode === 'focus') {
      state.inboxFocusDone = 0;
      state.inboxFocusTotal = filterAndSortInboxByRecTab(state.inboxItems, state.inboxRecTab).length;
    }
    uiHooks.render();
    return true;
  }

  if (d.inboxBucketAction === 'approve' || d.inboxBucketAction === 'reject') {
    void handleBucketBatchTriage(d.inboxBucketAction);
    return true;
  }

  if (d.inboxAbortCancel) {
    state.inboxPendingConfirm = null;
    state.inboxConfirmCancel = false;
    uiHooks.render();
    return true;
  }

  if (d.inboxConfirmCancel) {
    void executePendingInboxConfirm();
    return true;
  }

  if (d.focusToggleSnippet) {
    state.inboxFocusSnippetOpen = !state.inboxFocusSnippetOpen;
    uiHooks.render();
    return true;
  }

  if (d.inboxAction && d.inboxId) {
    void handleTriage([d.inboxId], d.inboxAction as 'approve' | 'reject' | 'archive');
    return true;
  }

  if (d.inboxEdit) {
    state.inboxEditingId = d.inboxEdit;
    uiHooks.render();
    return true;
  }

  if (d.inboxCancelEdit) {
    state.inboxEditingId = null;
    uiHooks.render();
    return true;
  }

  if (d.inboxMerge) {
    const item = state.inboxItems.find((i) => i.id === d.inboxMerge);
    if (item) void mergeInboxIntoActive(item);
    return true;
  }

  return false;
}

function handleWikiAndDreamClick(d: DOMStringMap): boolean {
  if (d.wikiMode) {
    state.wikiViewMode = d.wikiMode as WikiViewMode;
    state.wikiDocEditing = false;
    uiHooks.render();
    return true;
  }

  if (d.wikiChapter !== undefined) {
    state.wikiActiveChapterId = d.wikiChapter || null;
    uiHooks.render();
    return true;
  }

  if (d.wikiSelectMemory) {
    if (state.view === 'wiki') {
      void selectWikiHandbookMemory(d.wikiSelectMemory);
    } else {
      void selectMemory(d.wikiSelectMemory, true);
    }
    return true;
  }

  if (d.wikiBackHandbook) {
    state.wikiSelectedMemoryId = null;
    state.editingDetail = false;
    state.detailMenuOpen = false;
    uiHooks.render();
    return true;
  }

  if (d.wikiStartEdit) {
    const isMemoryMd = state.activeWikiTab === 'memory-md';
    state.wikiDocDraft = isMemoryMd
      ? state.memoryMd?.content ?? ''
      : state.wikiContentCache[state.activeWikiTab]?.content ?? '';
    state.wikiDocEditing = true;
    uiHooks.render();
    const ta = document.getElementById('ml-wiki-doc-editor') as HTMLTextAreaElement | null;
    ta?.focus();
    return true;
  }

  if (d.wikiCancelEdit) {
    state.wikiDocEditing = false;
    state.wikiDocDraft = '';
    uiHooks.render();
    return true;
  }

  if (d.wikiSaveDoc) {
    const ta = document.getElementById('ml-wiki-doc-editor') as HTMLTextAreaElement | null;
    const content = ta ? ta.value : state.wikiDocDraft;
    void saveActiveWikiDoc(content);
    return true;
  }

  if (d.wikiToggleDupes) {
    state.wikiShowDupDetails = !state.wikiShowDupDetails;
    uiHooks.render();
    return true;
  }

  if (d.wikiMergeDupes) {
    void runDream(true);
    return true;
  }

  if (d.copyMemoryMd) {
    const isMemoryMd = state.activeWikiTab === 'memory-md';
    const content = isMemoryMd
      ? state.memoryMd?.content ?? ''
      : state.wikiContentCache[state.activeWikiTab]?.content ?? '';
    if (content) void copyText(content, tr('toast.mdCopied'));
    return true;
  }

  if (d.openWiki) {
    void openWikiPage(d.openWiki);
    return true;
  }

  if (d.dismissDreamReport) {
    state.dreamReport = null;
    state.dreamHeliumNotice = null;
    uiHooks.render();
    return true;
  }

  if (d.toggleDreamHistory) {
    state.dreamHistoryCollapsed = !state.dreamHistoryCollapsed;
    uiHooks.render();
    return true;
  }

  if (d.toggleAutoDream) {
    void toggleAutoDreamEnabled();
    return true;
  }

  if (d.openAutoSettings) {
    state.settingsTab = 'general';
    state.modal = { type: 'settings' };
    uiHooks.render();
    return true;
  }

  if (d.forceUnlockDream) {
    void forceUnlockDream();
    return true;
  }

  if (d.cancelUnlockDream) {
    state.dreamUnlockConfirm = false;
    uiHooks.render();
    return true;
  }

  if (d.dreamHelium) {
    void runHeliumDeepDream();
    return true;
  }

  if (d.runDream) {
    const mode = d.runDream;
    if (mode === 'dry') void runDream(false, undefined, true);
    else if (mode === 'rule') void runDream(false, false, false, { stage: 'rule', ruleOnly: true });
    else if (mode === 'apply-merge' || mode === 'merge') void runDream(true);
    else void runDream(false, false, false, { stage: 'rule', ruleOnly: true });
    return true;
  }

  if (d.orgRunFilter) {
    const nextFilter = d.orgRunFilter as OrganizeRunFilter;
    state.organizeRunFilter = nextFilter;
    const filtered = filterDreamHistoryRuns(state.dreamHistory, nextFilter);
    if (
      filtered.length > 0 &&
      (!state.organizeSelectedRunId ||
        !filtered.some((r) => r.id === state.organizeSelectedRunId))
    ) {
      state.organizeSelectedRunId = filtered[0]!.id;
      state.organizeDetailFilter = 'all';
      uiHooks.render();
      if (!state.dreamRunDetails[state.organizeSelectedRunId]) {
        void loadDreamRunDetail(state.organizeSelectedRunId);
      }
      return true;
    }
    uiHooks.render();
    return true;
  }

  if (d.orgSelectRun) {
    const runId = d.orgSelectRun;
    state.organizeSelectedRunId = runId;
    state.organizeMobileDetailOpen = true;
    state.organizeDetailFilter = 'all';
    state.dreamRunDetailError = null;
    uiHooks.render();
    if (!state.dreamRunDetails[runId]) {
      void loadDreamRunDetail(runId);
    }
    return true;
  }

  if (d.orgBack) {
    state.organizeMobileDetailOpen = false;
    uiHooks.render();
    return true;
  }

  if (d.orgRetryDetail) {
    void loadDreamRunDetail(d.orgRetryDetail, true);
    return true;
  }

  if (d.orgDetailFilter) {
    state.organizeDetailFilter = d.orgDetailFilter as 'all' | DreamAuditChangeKind;
    uiHooks.render();
    return true;
  }

  if (d.orgCopyReport) {
    const cached = state.dreamRunDetails[d.orgCopyReport];
    if (cached) {
      const md = buildAuditReportMarkdown(cached.detail, state.lang);
      void copyText(md, tr('org.reportCopied'));
    }
    return true;
  }

  if (d.undoDreamChange) {
    const runId = d.undoRunId || state.organizeSelectedRunId || '';
    if (runId) {
      void undoDreamChange(runId, d.undoDreamChange);
    }
    return true;
  }

  if (d.sbTab) {
    const nextTab = d.sbTab;
    if (nextTab === 'deductions' || nextTab === 'waste' || nextTab === 'top') {
      state.scoreboardTab = nextTab as ScoreboardTab;
      uiHooks.render();
    }
    return true;
  }

  if (d.sbScope !== undefined) {
    state.scoreboardScopeFilter = d.sbScope || 'all';
    uiHooks.render();
    return true;
  }

  if (d.sbEval) {
    void runGoldenEval();
    return true;
  }

  if (d.sbAction) {
    const actionKind = d.sbAction;
    const memoryId = d.sbMemoryId?.trim() || undefined;
    const memoryIds = d.sbMemoryIds
      ? d.sbMemoryIds
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
      : undefined;
    const busyKey = buildScoreboardActionBusyKey(actionKind, memoryId, memoryIds);
    void applyScoreboardAction({ actionKind, memoryId, memoryIds, busyKey });
    return true;
  }

  return false;
}

function handleSettingsAndObsClick(d: DOMStringMap): boolean {
  if (d.omFillSample) {
    const sample = getObservationalSampleConversation(state.lang);
    state.omSessionId = sample.sessionId;
    state.omInputText = sample.transcript;
    uiHooks.render();
    return true;
  }

  if (d.omLoadSession) {
    const sessionId = d.omLoadSession;
    state.omBusy = true;
    uiHooks.render();
    void (async () => {
      try {
        const res = await callTool<AppListObservationsPayload>('app_list_observations', {
          sessionId,
        });
        if (Array.isArray(res.sessions)) {
          state.observationalSessions = res.sessions;
        }
        if (res.activeSession) {
          const st = res.activeSession.state;
          state.omSessionId = res.activeSession.sessionId;
          state.omResult = {
            sessionId: res.activeSession.sessionId,
            observationCount: st.observations?.length ?? 0,
            reflectionPresent: Boolean(st.reflectionSummary && st.reflectionSummary.trim()),
            stablePrefix: res.activeSession.stablePrefix || '',
          };
        }
      } catch (err: unknown) {
        showToast(errMsg(err), true);
      } finally {
        state.omBusy = false;
        uiHooks.render();
      }
    })();
    return true;
  }

  if (d.settingsTab) {
    state.settingsTab = d.settingsTab as SettingsTab;
    uiHooks.render();
    return true;
  }

  if (d.toggleLocalPath) {
    state.localPathOpen = !state.localPathOpen;
    uiHooks.render();
    return true;
  }

  if (d.browseFolder) {
    const input = document.getElementById('ml-folder-input') as HTMLInputElement | null;
    input?.click();
    return true;
  }

  if (d.browseFiles) {
    const input = document.getElementById('ml-file-input') as HTMLInputElement | null;
    input?.click();
    return true;
  }

  if (d.selectPreset) {
    const presetId = d.selectPreset as EmbeddingPresetId;
    state.selectedPreset = presetId;
    const preset = state.embeddingPresets.find((p) => p.id === presetId);
    if (preset) {
      state.customModel = preset.model;
      state.customEndpoint = preset.endpoint ?? '';
      state.customApiKeyEnv = preset.apiKeyEnv ?? '';
    }
    state.embeddingTestResult = null;
    uiHooks.render();
    return true;
  }

  if (d.refreshEmbeddings) {
    if (state.embeddingBusy) return true;
    state.embeddingBusy = true;
    uiHooks.render();
    void (async () => {
      try {
        const res = await callTool<AppEmbeddingsStatusPayload>('app_embeddings_status', {
          probeOllama: true,
        });
        state.embeddingPresets = res.presets;
        state.embeddingStatus = res.status;
        showToast(
          res.status.ollama?.reachable ? tr('toast.ollamaOnline') : tr('toast.ollamaOffline')
        );
      } catch (err: unknown) {
        showToast(errMsg(err), true);
      } finally {
        state.embeddingBusy = false;
        uiHooks.render();
      }
    })();
    return true;
  }

  if (d.testEmbedding) {
    if (state.embeddingBusy) return true;
    state.embeddingBusy = true;
    state.embeddingTestResult = null;
    uiHooks.render();
    void (async () => {
      try {
        const res = await callTool<AppEmbeddingsTestPayload>('app_embeddings_test', {});
        state.embeddingTestResult = res.result;
      } catch (err: unknown) {
        showToast(errMsg(err), true);
      } finally {
        state.embeddingBusy = false;
        uiHooks.render();
      }
    })();
    return true;
  }

  if (d.saveEmbedding) {
    if (state.embeddingBusy) return true;
    const modelInput = document.getElementById('ml-emb-model') as HTMLInputElement | null;
    const endpointInput = document.getElementById('ml-emb-endpoint') as HTMLInputElement | null;
    const envInput = document.getElementById('ml-emb-env') as HTMLInputElement | null;
    const envName = envInput?.value.trim() ?? '';
    const envCheck = validateEnvVarName(envName);
    if (!envCheck.ok) {
      showToast(tr('toast.envInvalid'), true);
      return true;
    }
    const args: Record<string, unknown> = {
      preset: state.selectedPreset,
      reindex: true,
    };
    if (modelInput?.value.trim()) args.model = modelInput.value.trim();
    if (endpointInput?.value.trim()) args.endpoint = endpointInput.value.trim();
    if (envName) args.apiKeyEnv = envName;

    state.embeddingBusy = true;
    uiHooks.render();
    void (async () => {
      try {
        const res = await callTool<AppEmbeddingsUsePayload>('app_embeddings_use', args);
        state.embeddingStatus = res.status;
        state.graphLoadedOnce = false;
        showToast(
          res.reindexed
            ? tr('toast.embSavedReindexed', {
                preset: state.selectedPreset,
                count: res.reindexed.indexed,
              })
            : tr('toast.embSaved', { preset: state.selectedPreset })
        );
        await loadBootstrap(true);
      } catch (err: unknown) {
        showToast(errMsg(err), true);
      } finally {
        state.embeddingBusy = false;
        uiHooks.render();
      }
    })();
    return true;
  }

  if (d.runReindex) {
    if (state.reindexBusy) return true;
    state.reindexBusy = true;
    uiHooks.render();
    void (async () => {
      try {
        const res = await callTool<AppReindexPayload>('app_reindex', {});
        state.reindexResult = res.result;
        state.graphLoadedOnce = false;
        showToast(tr('toast.reindexed', { count: res.result.indexed }));
        await loadBootstrap(false);
      } catch (err: unknown) {
        showToast(errMsg(err), true);
      } finally {
        state.reindexBusy = false;
        uiHooks.render();
      }
    })();
    return true;
  }

  if (d.runDoctor) {
    if (state.doctorBusy) return true;
    state.doctorBusy = true;
    uiHooks.render();
    void (async () => {
      try {
        const res = await callTool<AppDoctorPayload>('app_doctor', {});
        state.doctorReport = res.report;
      } catch (err: unknown) {
        showToast(errMsg(err), true);
      } finally {
        state.doctorBusy = false;
        uiHooks.render();
      }
    })();
    return true;
  }

  if (d.restartServer) {
    void restartServer();
    return true;
  }

  if (d.paletteRun !== undefined) {
    const idx = Number(d.paletteRun);
    const actions = getPaletteActions();
    const chosen = actions[idx];
    if (chosen) void executePaletteAction(chosen);
    return true;
  }

  return false;
}

export function handleRootClick(ev: MouseEvent): void {
  const target = ev.target as HTMLElement | null;
  if (!target) return;

  if (state.detailMenuOpen && !target.closest('.ml-menu-wrap')) {
    state.detailMenuOpen = false;
    renderDetailOrAll();
    return;
  }

  if (state.graphDisplayPopoverOpen && !target.closest('.ml-popover-anchor')) {
    state.graphDisplayPopoverOpen = false;
    renderGraphChromeOnly();
  }

  if (state.memoriesFilterPopoverOpen && !target.closest('.ml-popover-anchor')) {
    state.memoriesFilterPopoverOpen = false;
    uiHooks.render();
  }

  if (target.dataset.closeModal === '1') {
    state.modal = null;
    const modalSlot = document.getElementById('ml-modal-slot');
    if (modalSlot) modalSlot.innerHTML = '';
    uiHooks.render();
    return;
  }

  // Inbox Master-Detail row click (ignore clicks on inner checkboxes/buttons)
  const inboxRow = target.closest<HTMLElement>('[data-inbox-select]');
  if (inboxRow && !target.closest('button, input, a, textarea, select')) {
    state.inboxActiveId = inboxRow.dataset.inboxSelect || null;
    state.inboxEditingId = null;
    uiHooks.render();
    return;
  }

  // Support SVG elements (<g data-graph-select="...">, <g data-toggle-cluster="...">) as well as HTML buttons/cards
  const el = target.closest<Element>(
    'button, a, [data-graph-select], [data-toggle-cluster], [data-locate-cluster], [data-internal-memory], [data-internal-wiki], [data-external-link]'
  );
  if (!el) return;
  const d = (el as HTMLElement).dataset ?? {};

  if (d.toggleTheme) {
    toggleDocumentTheme();
    return;
  }

  if (d.toggleLang) {
    const explicit = d.toggleLang === 'zh' || d.toggleLang === 'en' ? d.toggleLang : undefined;
    void toggleLanguage(explicit);
    return;
  }

  if (d.openSettings) {
    state.graphDisplayPopoverOpen = false;
    state.memoriesFilterPopoverOpen = false;
    state.modal = state.modal?.type === 'settings' ? null : { type: 'settings' };
    uiHooks.render();
    return;
  }

  if (d.nav) {
    switchToView(d.nav as AppView);
    return;
  }

  if (d.importSub) {
    const sub = d.importSub === 'inbox' ? 'inbox' : 'add';
    switchToView('import', sub);
    return;
  }

  if (d.openPalette) {
    state.modal = { type: 'palette' };
    state.paletteQuery = '';
    state.paletteIndex = 0;
    uiHooks.render();
    return;
  }

  if (d.openCreate) {
    state.modal = { type: 'create' };
    uiHooks.render();
    return;
  }

  if (d.closeModalBtn) {
    state.modal = null;
    uiHooks.render();
    return;
  }

  if (d.retryBoot) {
    void loadBootstrap(true);
    return;
  }

  if (d.dismissHint) {
    state.dismissedHints[d.dismissHint] = true;
    if (state.view === 'graph') renderGraphChromeOnly();
    else uiHooks.render();
    return;
  }

  if (handleGraphClick(d)) return;
  if (handleMemoryClick(d, ev)) return;
  if (handleInboxClick(d)) return;
  if (handleWikiAndDreamClick(d)) return;
  handleSettingsAndObsClick(d);
}
