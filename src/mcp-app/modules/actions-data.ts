/**
 * Core Data Operations (`src/mcp-app/modules/actions-data.ts`).
 *
 * Bootstrap, search, memory detail, Knowledge Graph loading, Wiki read/save,
 * host link/chat integration, file/connector ingestion, and atomic server reload.
 */

import type { IngestResult, UiLanguage } from '../../types.js';
import type { GraphCanvasNode } from '../graph.js';
import { normalizeUiLanguage } from '../i18n.js';
import { toFileUri } from '../markdown.js';
import {
  buildAttachContextPayload,
  classifyImportFile,
  isIgnoredImportPath,
  type AppBootstrapPayload,
  type AppGetDreamRunDetailPayload,
  type AppGetMemoryPayload,
  type AppGraphPayload,
  type AppImportPayload,
  type AppIngestPayload,
  type AppReadWikiPayload,
  type AppRestartServerPayload,
  type AppRunGoldenEvalPayload,
  type AppRuntimeInfo,
  type AppSaveWikiDocPayload,
  type AppScoreboardActionPayload,
  type AppScoreboardPayload,
  type AppSearchPayload,
  type AppSetUiLanguagePayload,
  type DreamLockLike,
  type MemoryEntryWithPath,
} from '../types.js';
import {
  applyDocumentLanguage,
  copyText,
  errMsg,
  readFileAsBase64,
  readFileAsText,
  showToast,
  tr,
} from './dom.js';
import {
  buildSaveWikiDocArgs,
  countInboxRecommendations,
  filterAndSortInboxByRecTab,
  getDefaultInboxRecTab,
} from './helpers.js';
import { getEffectiveGraphInput, getEffectiveInboxRecTab } from './selectors.js';
import { state, uiHooks, uiRefs } from './state.js';
import {
  callTool,
  openExternalLink,
  openFileInHost,
  sendHostMessage,
  updateHostModelContext,
} from './transport.js';

let searchRequestSeq = 0;

export function setDreamLockState(lock: DreamLockLike | null): void {
  state.dreamLock = lock;
  if (!lock) {
    state.dreamUnlockConfirm = false;
  }
  syncDreamLockPolling();
}

export function syncDreamLockPolling(): void {
  if (!state.dreamLock) {
    if (uiRefs.dreamLockPollTimer !== null) {
      window.clearInterval(uiRefs.dreamLockPollTimer);
      uiRefs.dreamLockPollTimer = null;
    }
    return;
  }
  if (uiRefs.dreamLockPollTimer !== null) {
    return;
  }
  uiRefs.dreamLockPollTimer = window.setInterval(() => {
    void pollDreamLockStatus();
  }, 3500);
}

export async function pollDreamLockStatus(): Promise<void> {
  if (uiRefs.dreamLockPollInFlight || !state.dreamLock) return;
  uiRefs.dreamLockPollInFlight = true;
  try {
    const res = await callTool<{
      dreamLock: DreamLockLike | null;
      dreamState?: typeof state.dreamState;
    }>('app_dream_lock_status', {});
    if (res.dreamState) {
      state.dreamState = res.dreamState;
    }
    const prevLocked = Boolean(state.dreamLock);
    setDreamLockState(res.dreamLock ?? null);
    if (prevLocked && !res.dreamLock) {
      state.graphLoadedOnce = false;
      state.dreamRunDetails = {};
      state.organizeSelectedRunId = null;
      await loadBootstrap(false);
    } else if (
      state.view === 'organize' ||
      (state.view === 'wiki' && !state.wikiDocEditing) ||
      (state.view === 'memories' && !state.editingDetail)
    ) {
      uiHooks.render();
    }
  } catch {
    // Ignore transient poll errors; next tick will retry
  } finally {
    uiRefs.dreamLockPollInFlight = false;
  }
}

export async function loadDreamRunDetail(runId: string, force = false): Promise<void> {
  if (!runId) return;
  if (!force && state.dreamRunDetails[runId]) return;
  state.dreamRunDetailLoadingId = runId;
  state.dreamRunDetailError = null;
  uiHooks.render();
  try {
    const res = await callTool<AppGetDreamRunDetailPayload>('app_get_dream_run_detail', {
      runId,
    });
    state.dreamRunDetails[runId] = {
      detail: res.detail,
      fallback: res.fallback,
    };
    if (state.dreamRunDetailLoadingId === runId) {
      state.dreamRunDetailError = null;
    }
  } catch (err: unknown) {
    if (state.dreamRunDetailLoadingId === runId) {
      state.dreamRunDetailError = errMsg(err);
    }
  } finally {
    if (state.dreamRunDetailLoadingId === runId) {
      state.dreamRunDetailLoadingId = null;
    }
    uiHooks.render();
  }
}

export async function toggleLanguage(explicit?: UiLanguage): Promise<void> {
  const next: UiLanguage = explicit ?? (state.lang === 'zh' ? 'en' : 'zh');
  state.lang = next;
  state.langTouchedByUser = true;
  applyDocumentLanguage(next);
  uiRefs.lastCanvasSignature = '';
  uiHooks.render();
  showToast(tr('toast.langSwitched'));
  try {
    await callTool<AppSetUiLanguagePayload>('app_set_ui_language', { language: next });
  } catch {
    // Keep local UI switched even if server is an older version without app_set_ui_language
  }
}

export async function loadBootstrap(probeOllama = true): Promise<void> {
  if (uiRefs.bootstrapPromise) return uiRefs.bootstrapPromise;
  state.bootstrapping = true;
  state.bootError = null;
  uiRefs.bootstrapPromise = (async () => {
    try {
      const data = await callTool<AppBootstrapPayload>('app_bootstrap', {
        probeOllama,
        limit: 200,
      });
      if (!state.langTouchedByUser && data.uiLanguage) {
        state.lang = normalizeUiLanguage(data.uiLanguage);
        applyDocumentLanguage(state.lang);
      }
      if (data.runtime) {
        if (!state.loadedUiHash && data.runtime.uiHash) {
          state.loadedUiHash = data.runtime.uiHash;
        }
        state.runtime = data.runtime;
      }
      state.vaultPath = data.vaultPath ?? state.vaultPath;
      state.stats = data.stats ?? state.stats;
      state.health = data.health ?? data.stats?.health ?? state.health;
      if (data.scoreboard !== undefined) {
        state.scoreboard = data.scoreboard ?? null;
      }
      state.switches = data.switches ?? data.stats?.switches ?? state.switches;
      state.zeroTokenMode = Boolean(
        data.zeroTokenMode ??
          data.switches?.zeroTokenMode ??
          data.stats?.zeroTokenMode ??
          state.zeroTokenMode
      );
      state.dreamCircuit =
        data.dreamCircuit ?? data.stats?.dreamCircuit ?? state.dreamCircuit;
      state.allMemories = data.recentMemories ?? [];
      if (
        !state.searchQuery.trim() &&
        !state.filterScope &&
        !state.asOf &&
        !state.includeSuperseded
      ) {
        state.memories =
          state.filterType === 'all'
            ? (data.recentMemories ?? [])
            : (data.recentMemories ?? []).filter((m) => m.type === state.filterType);
        state.listMode = 'catalog';
      }
      state.inboxItems = data.inboxItems ?? [];
      state.inboxSummary = data.inboxSummary ?? null;
      if (data.triageLlm) {
        state.triageLlm = { ...data.triageLlm };
      }
      state.inboxFocusIndex =
        state.inboxItems.length > 0
          ? Math.min(Math.max(state.inboxFocusIndex, 0), state.inboxItems.length - 1)
          : -1;

      const recCounts = countInboxRecommendations(state.inboxItems);
      if (!state.inboxRecTabTouched) {
        state.inboxRecTab = getDefaultInboxRecTab(state.inboxItems);
      } else if (
        (state.inboxRecTab === 'keep' && recCounts.keep === 0 && recCounts.all > 0) ||
        (state.inboxRecTab === 'discard' && recCounts.discard === 0 && recCounts.all > 0)
      ) {
        state.inboxRecTab = getDefaultInboxRecTab(state.inboxItems);
      }
      if (state.inboxActiveId && !state.inboxItems.some((i) => i.id === state.inboxActiveId)) {
        state.inboxActiveId = null;
      }
      const visibleNow = filterAndSortInboxByRecTab(state.inboxItems, state.inboxRecTab);
      if (!state.inboxActiveId && visibleNow.length > 0 && window.innerWidth >= 860) {
        state.inboxActiveId = visibleNow[0]?.id ?? null;
      }
      if (state.inboxFocusTotal < visibleNow.length + state.inboxFocusDone || visibleNow.length === 0) {
        state.inboxFocusTotal = visibleNow.length;
        state.inboxFocusDone = 0;
      }

      state.connectors = data.connectors ?? [];
      state.embeddingPresets = data.embeddings?.presets ?? [];
      state.embeddingStatus = data.embeddings?.status ?? null;
      if (state.embeddingStatus) {
        state.selectedPreset = state.embeddingStatus.preset;
        state.customModel = state.embeddingStatus.model ?? '';
        state.customEndpoint = state.embeddingStatus.endpoint ?? '';
        state.customApiKeyEnv = state.embeddingStatus.apiKeyEnv ?? '';
      }
      state.memoryMd = data.memoryMd ?? null;
      state.wikiPages = data.wikiPages ?? [];
      state.wikiHandbook = data.wikiHandbook ?? null;
      state.wikiDuplicateGroups =
        data.wikiHandbook?.duplicateGroups ?? data.duplicateGroups ?? [];
      if (data.dreamState) {
        state.dreamState = data.dreamState;
      }
      if (data.hooksConfig) {
        state.hooksConfig = { ...data.hooksConfig };
      }
      if (data.autoDreamConfig) {
        state.autoDreamConfig = { ...data.autoDreamConfig };
      }
      if (Array.isArray(data.dreamHistory)) {
        state.dreamHistory = data.dreamHistory;
        if (
          state.organizeSelectedRunId &&
          !state.dreamHistory.some((r) => r.id === state.organizeSelectedRunId)
        ) {
          state.organizeSelectedRunId = null;
        }
        if (!state.organizeSelectedRunId && state.dreamHistory.length > 0) {
          state.organizeSelectedRunId = state.dreamHistory[0]!.id;
        }
      }
      setDreamLockState(data.dreamLock ?? null);
      if (Array.isArray(data.observationalSessions)) {
        state.observationalSessions = data.observationalSessions;
      }

      if (
        !state.selectedId &&
        state.memories.length > 0 &&
        window.innerWidth >= 860 &&
        state.view === 'memories'
      ) {
        const firstId = state.memories[0]?.id;
        if (firstId) {
          void selectMemory(firstId, false);
        }
      }
    } catch (err: unknown) {
      state.bootError = errMsg(err);
    } finally {
      state.bootstrapping = false;
      uiRefs.bootstrapPromise = null;
      uiHooks.render();
      if (!state.bootError && state.view === 'graph' && !state.graphSampleMode) {
        void loadGraph(false);
      }
      if (
        !state.bootError &&
        state.view === 'organize' &&
        state.organizeSelectedRunId &&
        !state.dreamRunDetails[state.organizeSelectedRunId]
      ) {
        void loadDreamRunDetail(state.organizeSelectedRunId);
      }
    }
  })();
  return uiRefs.bootstrapPromise;
}

export async function loadGraph(preservePositions = false): Promise<void> {
  if (state.graphSampleMode) {
    uiHooks.renderGraphViewSlots();
    if (state.graphMode === 'cluster') uiHooks.syncGraphCanvas(!preservePositions);
    return;
  }
  const seq = ++uiRefs.graphRequestSeq;
  state.graphLoading = true;
  state.graphError = null;
  uiHooks.renderGraphChromeOnly();

  try {
    const args: Record<string, unknown> = {
      includeHubs: state.graphIncludeHubs,
      includeSuperseded: state.graphIncludeSuperseded || state.graphMode === 'timeline',
      maxNodes: 160,
    };
    if (state.graphScope) args.scope = state.graphScope;
    if (state.graphFilterType !== 'all') args.types = [state.graphFilterType];
    if (state.graphFocusId) {
      args.focusId = state.graphFocusId;
      args.depth = state.graphFocusDepth;
    }

    const payload = await callTool<AppGraphPayload>('app_get_graph', args);
    if (seq !== uiRefs.graphRequestSeq) return;
    state.graphData = payload;
    state.graphLoadedOnce = true;
    state.graphError = null;
  } catch (err: unknown) {
    if (seq !== uiRefs.graphRequestSeq) return;
    state.graphError = errMsg(err);
  } finally {
    if (seq === uiRefs.graphRequestSeq) {
      state.graphLoading = false;
      if (state.view === 'graph') {
        uiHooks.renderGraphViewSlots();
        if (state.graphMode === 'cluster') {
          uiHooks.syncGraphCanvas(!preservePositions);
        }
      }
    }
  }
}

export function buildSampleMemoryEntry(node: GraphCanvasNode): MemoryEntryWithPath {
  const now = new Date().toISOString();
  const body =
    state.lang === 'zh'
      ? `${node.takeaway ?? node.summary ?? ''}\n\n- 所属主题：\`${node.clusterLabel ?? node.scope}\`\n- 点击下方关联节点可在知识图谱中跳转。`
      : `${node.takeaway ?? node.summary ?? ''}\n\n- Topic: \`${node.clusterLabel ?? node.scope}\`\n- Click connected nodes below to jump across the graph.`;

  return {
    id: node.id,
    title: node.title,
    content: body,
    summary: node.takeaway ?? node.summary,
    type: node.type ?? 'note',
    scope: node.scope,
    tags: node.tags ?? [],
    status: node.status ?? 'active',
    trustLevel: node.trustLevel ?? 'verified',
    supersedes: node.supersedes,
    supersededBy: node.supersededBy,
    confidence: 0.95,
    accessCount: node.accessCount ?? 3,
    createdAt: node.updatedAt ?? now,
    updatedAt: node.updatedAt ?? now,
    filePath: `memories/${node.id}.md`,
  };
}

export function handleGraphNodeSelect(node: GraphCanvasNode | null): void {
  if (!node) {
    state.graphInspectorOpen = false;
    state.graphInspectorNode = null;
    state.detailMenuOpen = false;
    state.editingDetail = false;
    state.confirmDeleteId = null;
    uiHooks.renderGraphInspectorOnly();
    if (state.graphMode === 'cluster') {
      uiRefs.graphView?.setSelectedNode(null);
      uiRefs.graphView?.setRightInset(0);
    } else {
      uiHooks.renderGraphAltStageOnly();
    }
    return;
  }

  state.graphInspectorOpen = true;
  state.graphInspectorNode = node;
  state.detailMenuOpen = false;
  state.editingDetail = false;
  state.confirmDeleteId = null;

  if (state.graphMode === 'cluster') {
    uiRefs.graphView?.setSelectedNode(node.id);
    uiRefs.graphView?.setRightInset(window.innerWidth >= 860 ? 400 : 0);
  } else {
    uiHooks.renderGraphAltStageOnly();
  }

  if (node.kind === 'memory') {
    if (state.graphSampleMode) {
      state.selectedId = node.id;
      state.detailLoading = false;
      state.detailMemory = buildSampleMemoryEntry(node);
      state.detailRelated = [];
      state.detailLineage = [];
      uiHooks.renderGraphInspectorOnly();
    } else {
      void selectMemory(node.id, false);
    }
  } else {
    uiHooks.renderGraphInspectorOnly();
  }
}

export async function focusLocalGraph(id: string, title: string, depth: 1 | 2): Promise<void> {
  state.graphMode = 'cluster';
  state.graphFocusId = id;
  state.graphFocusTitle = title;
  state.graphFocusDepth = depth;
  state.graphSearch = '';
  uiRefs.graphView?.setSearchHighlight('');
  await loadGraph(false);
}

export async function exitLocalGraph(): Promise<void> {
  state.graphFocusId = null;
  state.graphFocusTitle = '';
  state.graphFocusDepth = 1;
  await loadGraph(false);
}

export async function locateMemoryInGraph(id: string): Promise<void> {
  state.view = 'graph';
  state.graphMode = 'cluster';
  state.graphCluster = '';
  state.graphSampleMode = false;
  uiHooks.render();
  if (!state.graphData || !state.graphData.nodes.some((n) => n.id === id)) {
    await loadGraph(false);
  }
  const effective = getEffectiveGraphInput();
  const node = effective.nodes.find((n) => n.id === id) ?? null;
  if (node) {
    handleGraphNodeSelect(node);
    uiHooks.syncGraphCanvas(false);
    uiRefs.graphView?.focusNode(node.id, 1.25);
  }
}

export async function runSearch(): Promise<void> {
  const seq = ++searchRequestSeq;
  state.searching = true;
  uiHooks.renderListPaneOnly();
  try {
    const args: Record<string, unknown> = { limit: 200 };
    if (state.searchQuery.trim()) args.query = state.searchQuery.trim();
    if (state.filterType !== 'all') args.types = [state.filterType];
    if (state.filterScope) args.scope = state.filterScope;
    if (state.asOf.trim()) {
      args.asOf = state.asOf.includes('T')
        ? state.asOf.trim()
        : `${state.asOf.trim()}T23:59:59.999Z`;
    }
    if (state.includeSuperseded) args.includeSuperseded = true;

    const data = await callTool<AppSearchPayload>('app_search', args);
    if (seq !== searchRequestSeq) return;
    state.memories = data.results ?? [];
    state.listMode = data.mode ?? (state.searchQuery.trim() ? 'search' : 'catalog');
  } catch (err: unknown) {
    if (seq === searchRequestSeq) {
      showToast(errMsg(err), true);
    }
  } finally {
    if (seq === searchRequestSeq) {
      state.searching = false;
      uiHooks.render();
    }
  }
}

export async function selectMemory(id: string, switchView = false): Promise<void> {
  if (switchView) {
    state.view = 'memories';
    state.graphInspectorOpen = false;
  }
  state.selectedId = id;
  state.detailLoading = true;
  state.detailMenuOpen = false;
  state.editingDetail = false;
  state.flagReviewOpen = false;
  state.confirmDeleteId = null;
  const match = state.memories.find((m) => m.id === id);
  state.detailBreakdown = match?.breakdown ?? null;

  if (state.view === 'graph') {
    uiHooks.renderGraphInspectorOnly();
  } else {
    uiHooks.render();
  }

  try {
    const data = await callTool<AppGetMemoryPayload>('app_get_memory', {
      id,
      recordAccess: true,
    });
    if (state.selectedId !== id) return;
    state.detailMemory = data.memory;
    state.detailRelated = data.related ?? [];
    state.detailLineage = data.lineage ?? [];
  } catch (err: unknown) {
    showToast(errMsg(err), true);
  } finally {
    if (state.selectedId === id) {
      state.detailLoading = false;
      if (state.view === 'graph') {
        uiHooks.renderGraphInspectorOnly();
      } else {
        uiHooks.render();
      }
    }
  }
}

export async function openInternalMemoryTarget(target: string): Promise<void> {
  let decodedTarget = target;
  try {
    decodedTarget = decodeURIComponent(target);
  } catch {
    decodedTarget = target;
  }
  const normalized = decodedTarget.replace(/^(?:\.\.\/|\.\/)/, '');
  const stem = normalized
    .replace(/^(?:memories|inbox|sources)\//i, '')
    .replace(/\.md$/i, '');

  if (state.view === 'graph' && state.graphData) {
    const graphNode = state.graphData.nodes.find(
      (n) =>
        n.id === normalized ||
        n.id === stem ||
        n.filePath === normalized ||
        (n.filePath && n.filePath.endsWith(`/${normalized}`))
    );
    if (graphNode) {
      handleGraphNodeSelect(graphNode);
      if (state.graphMode === 'cluster') {
        uiRefs.graphView?.focusNode(graphNode.id, 1.25);
      }
      return;
    }
  }

  const found = state.memories.find(
    (m) =>
      m.id === normalized ||
      m.id === stem ||
      m.filePath === normalized ||
      m.filePath.endsWith(`/${normalized}`)
  );
  if (found) {
    await selectMemory(found.id, true);
    return;
  }

  const candidateId = normalized.endsWith('.md') ? stem : normalized;
  if (candidateId && !candidateId.includes('/')) {
    try {
      const data = await callTool<AppGetMemoryPayload>('app_get_memory', {
        id: candidateId,
        recordAccess: true,
      });
      if (data?.memory) {
        state.view = 'memories';
        state.selectedId = data.memory.id;
        state.detailMemory = data.memory;
        state.detailRelated = data.related ?? [];
        state.detailLineage = data.lineage ?? [];
        state.detailLoading = false;
        uiHooks.render();
        return;
      }
    } catch {
      // fall through to search
    }
  }

  const queryStem = stem.replace(/[-_]+/g, ' ');
  try {
    const res = await callTool<AppSearchPayload>('app_search', {
      query: queryStem,
      includeSuperseded: true,
      includeInbox: true,
      limit: 15,
    });
    const exact =
      res.results.find(
        (m) => m.filePath === normalized || m.id === stem || m.filePath.endsWith(normalized)
      ) ?? res.results[0];
    if (exact) {
      await selectMemory(exact.id, true);
      return;
    }
  } catch {
    // handled below
  }
  showToast(tr('toast.linkNotFound', { target }), true);
}

export async function openWikiPage(slug: string): Promise<void> {
  state.view = 'wiki';
  state.wikiViewMode = 'raw';
  state.activeWikiTab = slug;
  state.wikiDocEditing = false;
  state.wikiDocDraft = '';
  if (slug === 'memory-md') {
    uiHooks.render();
    return;
  }
  if (state.wikiContentCache[slug]) {
    uiHooks.render();
    return;
  }
  state.wikiLoading = true;
  uiHooks.render();
  try {
    const page = await callTool<AppReadWikiPayload>('app_read_wiki', { slug });
    state.wikiContentCache[slug] = page;
  } catch (err: unknown) {
    showToast(errMsg(err), true);
  } finally {
    state.wikiLoading = false;
    uiHooks.render();
  }
}

export async function selectWikiHandbookMemory(id: string): Promise<void> {
  state.wikiSelectedMemoryId = id;
  state.selectedId = id;
  state.detailLoading = true;
  state.detailMenuOpen = false;
  state.editingDetail = false;
  state.flagReviewOpen = false;
  state.confirmDeleteId = null;
  uiHooks.render();
  try {
    const data = await callTool<AppGetMemoryPayload>('app_get_memory', {
      id,
      recordAccess: true,
    });
    if (state.wikiSelectedMemoryId !== id) return;
    state.detailMemory = data.memory;
    state.detailRelated = data.related ?? [];
    state.detailLineage = data.lineage ?? [];
  } catch (err: unknown) {
    showToast(errMsg(err), true);
  } finally {
    if (state.wikiSelectedMemoryId === id) {
      state.detailLoading = false;
      uiHooks.render();
    }
  }
}

export async function saveActiveWikiDoc(content: string): Promise<void> {
  if (state.wikiDocSaving) return;
  state.wikiDocSaving = true;
  uiHooks.render();
  try {
    const args = buildSaveWikiDocArgs(state.activeWikiTab, content);
    const res = await callTool<AppSaveWikiDocPayload>('app_save_wiki_doc', args);
    if (args.target === 'memory-md') {
      state.memoryMd = {
        exists: true,
        path: res.filePath || state.memoryMd?.path || 'MEMORY.md',
        lines: res.lines ?? res.content.split('\n').length,
        content: res.content,
      };
    } else if (args.slug) {
      const prev = state.wikiContentCache[args.slug];
      state.wikiContentCache[args.slug] = {
        slug: args.slug,
        fileName: prev?.fileName || `${args.slug}.md`,
        filePath: res.filePath || prev?.filePath || `wiki/${args.slug}.md`,
        content: res.content,
      };
    }
    state.wikiDocEditing = false;
    state.wikiDocDraft = '';
    showToast(tr('wiki.docSaved'));
  } catch (err: unknown) {
    showToast(errMsg(err), true);
  } finally {
    state.wikiDocSaving = false;
    uiHooks.render();
  }
}

export async function openMarkdownInAntigravity(memory: MemoryEntryWithPath): Promise<void> {
  const uri = toFileUri(state.vaultPath, memory.absFilePath || memory.filePath);
  try {
    const res = await openFileInHost(uri);
    if (res?.isError) {
      await copyText(
        memory.absFilePath || memory.filePath,
        tr('toast.pathCopied', { path: memory.filePath })
      );
      return;
    }
    showToast(tr('toast.openedFile', { path: memory.filePath }));
  } catch {
    await copyText(
      memory.absFilePath || memory.filePath,
      tr('toast.pathCopied', { path: memory.filePath })
    );
  }
}

export async function attachMemoryToChat(memory: MemoryEntryWithPath): Promise<void> {
  if (!state.features.canAttachToChat) return;
  try {
    await updateHostModelContext(buildAttachContextPayload(memory));
    showToast(tr('toast.attached', { title: memory.title }));
  } catch (err: unknown) {
    showToast(err instanceof Error ? err.message : tr('toast.attachFailed'), true);
  }
}

export async function askAgentAboutMemory(memory: MemoryEntryWithPath): Promise<void> {
  if (!state.features.canAskAgent) return;
  try {
    if (state.features.canAttachToChat) {
      await updateHostModelContext(buildAttachContextPayload(memory));
    }
    const res = await sendHostMessage({
      role: 'user',
      content: [
        {
          type: 'text',
          text: tr('askAgent.prompt', { title: memory.title, filePath: memory.filePath }),
        },
      ],
    });
    if (res?.isError) {
      showToast(tr('toast.sendDeclined'), true);
      return;
    }
    showToast(tr('toast.sentToChat'));
  } catch (err: unknown) {
    showToast(err instanceof Error ? err.message : tr('toast.sendFailed'), true);
  }
}

export async function openExternalUrl(url: string): Promise<void> {
  if (state.features.canOpenLinks) {
    const opened = await openExternalLink(url);
    if (opened) return;
  }
  await copyText(url, tr('toast.urlCopied', { url }));
}

export async function runConnectorIngest(
  connector: string,
  options?: {
    path?: string;
    fullSync?: boolean;
    scope?: string;
    targetBanner?: 'ingest' | 'import';
  }
): Promise<void> {
  if (state.ingestBusy) return;
  state.ingestBusy = connector;
  const target = options?.targetBanner ?? 'ingest';
  if (target === 'import') {
    state.importBanner = null;
  } else {
    state.ingestBanner = null;
  }
  uiHooks.render();
  try {
    const args: Record<string, unknown> = { connector };
    if (options?.path?.trim()) args.path = options.path.trim();
    if (options?.fullSync) args.fullSync = true;
    if (options?.scope?.trim()) args.scope = options.scope.trim();

    const data = await callTool<AppIngestPayload>('app_ingest', args);
    const r: IngestResult = data.result;
    const baseSummary = tr('toast.ingestSummary', {
      connector,
      fetched: r.fetched,
      inbox: r.inboxCreated,
      created: r.created,
      skipped: r.skipped,
    });
    const extraParts: string[] = [];
    if (r.errors.length > 0) {
      const errDetail = r.errors
        .slice(0, 3)
        .map((e) => `${e.ref}: ${e.message}`)
        .join(' · ');
      extraParts.push(tr('toast.ingestErrors', { errors: errDetail }));
    } else if (r.fetched === 0 && !options?.fullSync) {
      extraParts.push(tr('toast.ingestNoNew'));
    }
    const fullText = extraParts.length > 0 ? `${baseSummary} ${extraParts.join(' ')}` : baseSummary;

    if (target === 'import') {
      state.importBanner = {
        ok: r.errors.length === 0,
        text: fullText,
        inboxCreated: r.inboxCreated + r.created,
      };
    } else {
      state.ingestBanner = {
        ok: r.errors.length === 0,
        text: fullText,
        inboxCreated: r.inboxCreated,
        canFullRescan: r.fetched === 0 && !options?.fullSync && connector === 'antigravity',
      };
    }
    showToast(baseSummary, r.errors.length > 0 && r.fetched === 0);
    await loadBootstrap(false);
    if (r.inboxCreated > 0) {
      state.view = 'import';
      state.importSubView = 'inbox';
      if (!state.inboxActiveId && state.inboxItems.length > 0 && window.innerWidth >= 860) {
        state.inboxActiveId =
          filterAndSortInboxByRecTab(state.inboxItems, getEffectiveInboxRecTab())[0]?.id ?? null;
      }
      uiHooks.render();
    }
  } catch (err: unknown) {
    const msg = errMsg(err);
    if (target === 'import') {
      state.importBanner = { ok: false, text: msg };
    } else {
      state.ingestBanner = { ok: false, text: msg };
    }
    showToast(msg, true);
  } finally {
    state.ingestBusy = null;
    uiHooks.render();
  }
}

export async function importDroppedFiles(fileList: FileList | File[]): Promise<void> {
  const rawFiles = Array.from(fileList);
  if (rawFiles.length === 0 || state.importBusy) return;
  state.importBusy = true;
  state.importBanner = null;
  uiHooks.render();

  try {
    let totalCreated = 0;
    let skippedUnsupported = 0;
    const errors: string[] = [];

    const payloadItems: Array<{ filename: string; content?: string; base64?: string; approxBytes: number }> = [];

    for (const file of rawFiles) {
      const relPath =
        (file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name;
      if (isIgnoredImportPath(relPath)) continue;
      const kind = classifyImportFile(file.name);
      if (kind === 'unsupported') {
        skippedUnsupported++;
        continue;
      }
      if (kind === 'binary') {
        const base64 = await readFileAsBase64(file);
        payloadItems.push({ filename: relPath, base64, approxBytes: base64.length });
      } else {
        const content = await readFileAsText(file);
        payloadItems.push({ filename: relPath, content, approxBytes: content.length });
      }
    }

    if (payloadItems.length === 0) {
      state.importBanner = { ok: false, text: tr('toast.importNoSupported') };
      showToast(state.importBanner.text, true);
      return;
    }

    const MAX_CHUNK_FILES = 8;
    const MAX_CHUNK_BYTES = 6 * 1024 * 1024;
    let chunk: Array<{ filename: string; content?: string; base64?: string }> = [];
    let chunkBytes = 0;

    const flushChunk = async () => {
      if (chunk.length === 0) return;
      const res = await callTool<AppImportPayload>('app_import', {
        format: 'files',
        files: chunk,
        status: 'inbox',
      });
      totalCreated += res.created ?? 0;
      for (const e of res.errors ?? []) {
        errors.push(`${e.ref}: ${e.message}`);
      }
      chunk = [];
      chunkBytes = 0;
    };

    for (const item of payloadItems) {
      if (
        chunk.length >= MAX_CHUNK_FILES ||
        (chunk.length > 0 && chunkBytes + item.approxBytes > MAX_CHUNK_BYTES)
      ) {
        await flushChunk();
      }
      chunk.push({
        filename: item.filename,
        ...(item.base64 !== undefined ? { base64: item.base64 } : { content: item.content }),
      });
      chunkBytes += item.approxBytes;
    }
    await flushChunk();

    const suffix =
      skippedUnsupported > 0
        ? ` ${tr('toast.importSkippedUnsupported', { skipped: skippedUnsupported })}`
        : '';

    if (errors.length > 0) {
      state.importBanner = {
        ok: false,
        text: `${tr('toast.importPartial', { count: totalCreated, errors: errors.slice(0, 3).join('; ') })}${suffix}`,
        inboxCreated: totalCreated,
      };
    } else {
      state.importBanner = {
        ok: true,
        text: `${tr('toast.importSuccess', { count: totalCreated })}${suffix}`,
        inboxCreated: totalCreated,
      };
    }
    showToast(state.importBanner.text, !state.importBanner.ok);
    await loadBootstrap(false);
    if (totalCreated > 0) {
      state.view = 'import';
      state.importSubView = 'inbox';
      if (!state.inboxActiveId && state.inboxItems.length > 0 && window.innerWidth >= 860) {
        state.inboxActiveId =
          filterAndSortInboxByRecTab(state.inboxItems, getEffectiveInboxRecTab())[0]?.id ?? null;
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
}

export async function restartServer(): Promise<void> {
  if (state.restartBusy) return;
  state.restartBusy = true;
  state.restartBanner = null;
  uiHooks.render();
  try {
    const res = await callTool<AppRestartServerPayload>('app_restart_server', {
      clientUiHash: state.loadedUiHash,
    });
    if (res.ok) {
      const prev = res.previousPid ?? state.runtime?.pid ?? res.pid;
      const mode = res.mode ?? state.runtime?.mode ?? 'supervisor';
      const ms = res.durationMs ?? 0;
      const nextRuntime: AppRuntimeInfo = {
        pid: res.pid,
        mode,
        uiHash: res.uiHash ?? state.runtime?.uiHash ?? '',
        version: state.runtime?.version ?? '0.8.0',
      };
      state.runtime = nextRuntime;
      const text = res.uiChanged
        ? tr('settings.restartUiChanged', { prev, pid: res.pid, ms })
        : mode === 'direct'
        ? tr('settings.restartDirect', { pid: res.pid, ms })
        : tr('settings.restartOk', { prev, pid: res.pid, ms });
      state.restartBanner = {
        ok: true,
        rolledBack: false,
        uiChanged: Boolean(res.uiChanged),
        text,
      };
      showToast(text);
      await loadBootstrap(true);
      if (res.pid && res.pid !== prev && state.runtime?.pid === prev) {
        state.runtime = { ...state.runtime, ...nextRuntime };
      }
      if (state.graphLoadedOnce) {
        await loadGraph(true);
      }
    } else {
      const pid = res.pid || state.runtime?.pid || 0;
      if (!state.runtime && pid) {
        state.runtime = {
          pid,
          mode: res.mode ?? 'supervisor',
          uiHash: res.uiHash ?? '',
          version: '0.8.0',
        };
      }
      const err = res.error || 'Unknown error';
      const text = res.rolledBack
        ? tr('settings.restartRolledBack', { pid, error: err })
        : tr('settings.restartFailed', { error: err });
      state.restartBanner = {
        ok: false,
        rolledBack: Boolean(res.rolledBack),
        text,
      };
      showToast(text, true);
    }
  } catch (err: unknown) {
    const text = tr('settings.restartFailed', { error: errMsg(err) });
    state.restartBanner = { ok: false, rolledBack: false, text };
    showToast(text, true);
  } finally {
    state.restartBusy = false;
    uiHooks.render();
  }
}

export async function refreshScoreboard(): Promise<void> {
  try {
    const res = await callTool<AppScoreboardPayload>('app_get_scoreboard', {});
    if (res?.scoreboard) {
      state.scoreboard = res.scoreboard;
      if (
        state.scoreboardScopeFilter !== 'all' &&
        !res.scoreboard.scopes.includes(state.scoreboardScopeFilter)
      ) {
        state.scoreboardScopeFilter = 'all';
      }
      uiHooks.render();
    }
  } catch {
    // Non-fatal fallback; keep existing scoreboard snapshot if available
  }
}

export async function runGoldenEval(): Promise<void> {
  if (state.scoreboardEvalBusy) return;
  state.scoreboardEvalBusy = true;
  uiHooks.render();
  try {
    const res = await callTool<AppRunGoldenEvalPayload>('app_run_golden_eval', {});
    if (res?.scoreboard) {
      state.scoreboard = res.scoreboard;
    }
    if (res?.ok) {
      const ev = res.goldenEval ?? res.scoreboard?.goldenEval;
      showToast(
        tr('sb.evalDoneToast', {
          recall: typeof ev?.recallAt3 === 'number' ? ev.recallAt3.toFixed(1) : '—',
          mrr: typeof ev?.mrr === 'number' ? ev.mrr.toFixed(2) : '—',
        })
      );
    } else {
      showToast(tr('sb.evalFailToast', { error: res?.error || 'unknown error' }), true);
    }
  } catch (err: unknown) {
    showToast(tr('sb.evalFailToast', { error: errMsg(err) }), true);
  } finally {
    state.scoreboardEvalBusy = false;
    uiHooks.render();
  }
}

export async function applyScoreboardAction(params: {
  actionKind: string;
  memoryId?: string;
  memoryIds?: string[];
  busyKey: string;
}): Promise<void> {
  if (!params.actionKind || state.scoreboardActionBusyKey) return;
  state.scoreboardActionBusyKey = params.busyKey;
  uiHooks.render();
  try {
    const args: Record<string, unknown> = { actionKind: params.actionKind };
    if (params.memoryId) args.memoryId = params.memoryId;
    if (params.memoryIds && params.memoryIds.length > 0) args.memoryIds = params.memoryIds;
    const res = await callTool<AppScoreboardActionPayload>('app_apply_scoreboard_action', args);
    if (res?.scoreboard) {
      state.scoreboard = res.scoreboard;
      if (
        state.scoreboardScopeFilter !== 'all' &&
        !res.scoreboard.scopes.includes(state.scoreboardScopeFilter)
      ) {
        state.scoreboardScopeFilter = 'all';
      }
    }
    showToast(res?.message || tr('sb.actionDoneToast'), res?.ok === false);
  } catch (err: unknown) {
    showToast(errMsg(err), true);
  } finally {
    if (state.scoreboardActionBusyKey === params.busyKey) {
      state.scoreboardActionBusyKey = null;
    }
    uiHooks.render();
  }
}
