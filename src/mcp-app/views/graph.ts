/**
 * Knowledge Graph 4-Mode View, Persistent Shell & Inspector Drawer
 * (`src/mcp-app/views/graph.ts`).
 */

import {
  KnowledgeGraphView,
  type GraphCanvasEdgeKind,
  type GraphCanvasNode,
} from '../graph.js';
import {
  renderMindmapView,
  renderTimelineView,
  renderTopicBoardView,
  type GraphViewsOptions,
} from '../graph-views.js';
import { getTypeLabel, type I18nKey } from '../i18n.js';
import { escapeAttr, escapeHtml } from '../markdown.js';
import type { GraphViewMode } from '../types.js';
import {
  focusLocalGraph,
  handleGraphNodeSelect,
  loadGraph,
} from '../modules/actions-data.js';
import {
  at,
  btn,
  ht,
  isDarkTheme,
  renderTypeDot,
  tr,
  trLoose,
} from '../modules/dom.js';
import {
  getEffectiveGraphInput,
  getGraphClusters,
  isVaultEmptyForGraph,
} from '../modules/selectors.js';
import { EDITABLE_MEMORY_TYPES, state, uiRefs } from '../modules/state.js';
import {
  renderMemoryDetailContent,
  renderOnboardingActionCards,
  renderOnboardingBanners,
} from './memories.js';

export function ensureShellMounted(): void {
  if (uiRefs.shellMounted) return;
  const root = document.getElementById('app');
  if (!root) return;

  root.innerHTML = `<div id="ml-topbar-slot"></div><main class="ml-main"><div id="ml-graph-view-slot" class="ml-graph-shell" hidden><div id="ml-graph-chrome-slot"></div><div class="ml-graph-stage-wrap"><div id="ml-graph-canvas-wrap" class="ml-graph-canvas-wrap"><canvas id="ml-graph-canvas" class="ml-graph-canvas"></canvas><div id="ml-graph-tooltip" class="ml-graph-tooltip" hidden></div><div id="ml-graph-canvas-hud-slot"></div><div id="ml-graph-empty-slot"></div></div><div id="ml-graph-alt-stage" class="ml-graph-alt-stage" hidden></div><aside id="ml-graph-inspector-slot" class="ml-inspector-drawer" hidden></aside></div></div><div id="ml-non-graph-slot" class="ml-non-graph-shell"></div></main><div id="ml-modal-slot"></div><div id="ml-toast-wrap" class="ml-toast-wrap"></div>`;
  uiRefs.shellMounted = true;

  const canvas = document.getElementById('ml-graph-canvas') as HTMLCanvasElement | null;
  if (canvas) {
    try {
      uiRefs.graphView = new KnowledgeGraphView(canvas, {
        onSelectNode: (node) => {
          handleGraphNodeSelect(node);
        },
        onDoubleClickNode: (node) => {
          if (node.kind === 'memory') {
            void focusLocalGraph(node.id, node.title, state.graphFocusDepth);
          } else if (node.kind === 'scope') {
            state.graphScope = node.scope;
            void loadGraph(false);
          }
        },
        onHoverNode: ({ node, screenX, screenY }) => {
          updateGraphTooltip(node, screenX, screenY);
        },
      });
    } catch {
      uiRefs.graphView = null;
    }
  }
}

export function updateGraphTooltip(node: GraphCanvasNode | null, _sx: number, _sy: number): void {
  const tip = document.getElementById('ml-graph-tooltip');
  if (!tip) return;
  if (!node || (state.graphInspectorOpen && window.innerWidth < 860)) {
    tip.hidden = true;
    return;
  }

  const typeLabel =
    node.kind === 'scope'
      ? node.scope
      : node.kind === 'tag'
      ? `#${node.title.replace(/^#/, '')}`
      : getTypeLabel(state.lang, node.type ?? 'note');

  const clusterLabel = node.clusterLabel || node.scope;
  const meta =
    node.kind === 'memory'
      ? `${typeLabel} · ${clusterLabel} · ${tr('graph.tooltipConnections', { count: node.degree })}`
      : tr('graph.tooltipConnections', { count: node.memberCount ?? node.degree });
  const summary =
    node.kind === 'memory' && (node.takeaway || node.summary)
      ? `<div class="ml-graph-tooltip-summary">${escapeHtml((node.takeaway || node.summary || '').slice(0, 110))}</div>`
      : '';

  tip.innerHTML = `<div class="ml-graph-tooltip-head"><div class="ml-graph-tooltip-title">${node.kind === 'memory' ? renderTypeDot(node.type) : ''}<span>${escapeHtml(node.title)}</span></div><div class="ml-graph-tooltip-meta">${escapeHtml(meta)}</div></div>${summary}`;
  tip.hidden = false;
  tip.style.transform = '';
}

export function syncGraphCanvas(forceFit = false): void {
  const graphView = uiRefs.graphView;
  if (!graphView) return;
  const isGhost = isVaultEmptyForGraph();
  const data = getEffectiveGraphInput();
  const sig = `${isGhost ? 'ghost' : state.graphSampleMode ? 'sample' : 'real'}|${state.lang}|${state.graphFocusId ?? ''}|${state.graphFocusDepth}|${data.nodes.map((n) => n.id).join(',')}|${data.edges.length}`;

  graphView.resize();
  graphView.setGhostMode(isGhost);
  graphView.setVisibleEdgeKinds(state.graphVisibleEdgeKinds);
  graphView.setSearchHighlight(state.graphSearch);
  graphView.setTopicFilter(state.graphCluster || null);
  graphView.setShowAllLabels(state.graphShowAllLabels);
  graphView.setSelectedNode(state.graphInspectorOpen ? state.graphInspectorNode?.id ?? null : null);
  graphView.setRightInset(
    state.graphInspectorOpen && !isGhost && window.innerWidth >= 860 ? 400 : 0
  );

  if (sig !== uiRefs.lastCanvasSignature || forceFit) {
    const preserve = !forceFit && uiRefs.lastCanvasSignature.startsWith('real|') && sig.startsWith('real|');
    uiRefs.lastCanvasSignature = sig;
    graphView.setData(data, {
      preservePositions: preserve,
      autoFit: true,
    });
  } else {
    graphView.requestFrame();
  }
}

export function renderGraphChromeHtml(): string {
  if (isVaultEmptyForGraph()) return '';

  const effective = getEffectiveGraphInput();
  const clusters = getGraphClusters(effective);

  const edgeOn = (k: GraphCanvasEdgeKind) => state.graphVisibleEdgeKinds.has(k);
  const clusterOn = edgeOn('scope') || edgeOn('tag');

  const modeList: Array<{ id: GraphViewMode; labelKey: I18nKey }> = [
    { id: 'cluster', labelKey: 'graph.mode.cluster' },
    { id: 'mindmap', labelKey: 'graph.mode.mindmap' },
    { id: 'board', labelKey: 'graph.mode.board' },
    { id: 'timeline', labelKey: 'graph.mode.timeline' },
  ];

  let statusBannerHtml = '';
  if (state.graphError) {
    statusBannerHtml = `<div class="ml-banner ml-banner-danger" style="margin:0;border-radius:0;border-left:none;border-right:none;" role="alert"><span>${ht('graph.loadFailed', { error: state.graphError })}</span>${btn('data-graph-retry="1"', ht('boot.retry'))}</div>`;
  } else if (state.graphFocusId) {
    statusBannerHtml = `<div class="ml-subbar" style="background:var(--accent-soft);border-bottom-color:var(--accent-border);min-height:38px;"><div class="ml-subbar-group"><strong>${ht('graph.localBanner', { title: state.graphFocusTitle || state.graphFocusId })}</strong><div class="ml-segmented"><button type="button" class="ml-seg-tab ${state.graphFocusDepth === 1 ? 'is-active' : ''}" data-graph-depth="1">${ht('graph.hop1')}</button><button type="button" class="ml-seg-tab ${state.graphFocusDepth === 2 ? 'is-active' : ''}" data-graph-depth="2">${ht('graph.hop2')}</button></div></div>${btn('data-graph-exit-local="1"', `${ht('graph.exitLocal')} ×`, 'ml-btn-ghost ml-btn-sm')}</div>`;
  } else if (state.graphSampleMode) {
    statusBannerHtml = `<div class="ml-subbar" style="min-height:38px;"><span>${ht('graph.sampleBanner')}</span>${btn('data-graph-exit-sample="1"', ht('graph.exitSample'))}</div>`;
  } else if (state.graphLoading) {
    statusBannerHtml = `<div class="ml-subbar" style="min-height:38px;"><div class="ml-subbar-group"><div class="ml-spinner" aria-hidden="true"></div><span>${ht('graph.loading')}</span></div></div>`;
  }

  return `<div class="ml-subbar"><div class="ml-subbar-group"><div class="ml-segmented" role="tablist" aria-label="Graph modes">${modeList
    .map(
      (m) => `<button type="button" role="tab" aria-selected="${state.graphMode === m.id ? 'true' : 'false'}" class="ml-seg-tab ${state.graphMode === m.id ? 'is-active' : ''}" data-graph-mode="${m.id}">${ht(m.labelKey)}</button>`
    )
    .join('')}</div><div class="ml-filter-search-wrap"><span class="ml-filter-search-icon" aria-hidden="true">⌕</span><input type="search" id="ml-graph-search" class="ml-filter-search-input" placeholder="${at('graph.searchPlaceholder')}" value="${escapeAttr(state.graphSearch)}" autocomplete="off" /></div></div><div class="ml-subbar-group ml-popover-anchor"><select id="ml-graph-cluster-select" class="ml-select" aria-label="Topic cluster"><option value="">${ht('graph.allClustersCount', { count: Math.max(1, clusters.length) })}</option>${clusters
    .map(
      (c) => `<option value="${escapeAttr(c.id)}" ${state.graphCluster === c.id ? 'selected' : ''}>${escapeHtml(c.label)} (${c.count})</option>`
    )
    .join('')}</select><button type="button" class="ml-btn ml-btn-sm ${state.graphDisplayPopoverOpen ? 'ml-btn-subtle' : ''}" data-graph-display-popover="1">${ht('graph.displayOpts')}</button>${
    state.graphDisplayPopoverOpen
      ? `<div class="ml-popover" id="ml-graph-display-popover"><div class="ml-popover-section"><div class="ml-popover-title">${ht('graph.displayEdgesTitle')}</div><button type="button" class="ml-toggle-row" data-graph-edge="supersedes"><span>${ht('graph.edge.supersedes')}</span><span class="ml-switch ${edgeOn('supersedes') ? 'is-on' : ''}"></span></button><button type="button" class="ml-toggle-row" data-graph-edge="link"><span>${ht('graph.edge.link')}</span><span class="ml-switch ${edgeOn('link') ? 'is-on' : ''}"></span></button><button type="button" class="ml-toggle-row" data-graph-edge="semantic"><span>${ht('graph.edge.semantic')}</span><span class="ml-switch ${edgeOn('semantic') ? 'is-on' : ''}"></span></button><button type="button" class="ml-toggle-row" data-graph-edge="cluster"><span>${ht('graph.edge.cluster')}</span><span class="ml-switch ${clusterOn ? 'is-on' : ''}"></span></button>${
          !state.graphSampleMode
            ? `<button type="button" class="ml-toggle-row" data-graph-toggle-hubs="1"><span>${ht('graph.toggleHubs')}</span><span class="ml-switch ${state.graphIncludeHubs ? 'is-on' : ''}"></span></button>`
            : ''
        }<button type="button" class="ml-toggle-row" data-graph-toggle-labels="1"><span>${state.lang === 'zh' ? '显示全部标题' : 'Show all labels'}</span><span class="ml-switch ${state.graphShowAllLabels ? 'is-on' : ''}"></span></button></div><div class="ml-popover-section"><div class="ml-popover-title">${ht('graph.displayLegendTitle')}</div><div class="ml-legend-grid">${EDITABLE_MEMORY_TYPES.map((mt) => {
          const active = state.graphFilterType === mt;
          return `<button type="button" class="ml-legend-item ${active ? 'is-active' : ''}" data-graph-type="${mt}">${renderTypeDot(mt)}<span>${escapeHtml(getTypeLabel(state.lang, mt))}</span></button>`;
        }).join('')}</div></div><button type="button" class="ml-btn ml-btn-sm" style="width:100%;" data-graph-zoom="reset">${ht('graph.resetView')}</button></div>`
      : ''
  }</div></div>${statusBannerHtml}`;
}

export function renderGraphCanvasHudHtml(): string {
  if (isVaultEmptyForGraph() || state.graphMode !== 'cluster') return '';
  const effective = getEffectiveGraphInput();
  const memNodes = effective.nodes.filter((n) => n.kind === 'memory');
  const clusters = getGraphClusters(effective);
  const shownCount = state.graphCluster
    ? memNodes.filter((n) => (n.cluster || n.scope) === state.graphCluster).length
    : memNodes.length;

  return `<div class="ml-canvas-stat">${ht('graph.statCluster', {
    clusters: Math.max(1, clusters.length),
    shown: shownCount,
    total: memNodes.length,
  })}</div><div class="ml-canvas-controls" role="group" aria-label="Canvas zoom controls"><button type="button" class="ml-canvas-ctrl-btn" data-graph-zoom="in" title="${at('graph.zoomIn')}">+</button><button type="button" class="ml-canvas-ctrl-btn" data-graph-zoom="out" title="${at('graph.zoomOut')}">−</button><button type="button" class="ml-canvas-ctrl-btn" data-graph-zoom="fit" title="${at('graph.fitView')}">${ht('graph.fitView')}</button><button type="button" class="ml-canvas-ctrl-btn" data-graph-zoom="reset" title="${at('graph.resetLayout')}">↻</button></div>`;
}

export function renderGraphEmptyOverlayHtml(): string {
  if (!isVaultEmptyForGraph()) return '';
  return `<div class="ml-graph-empty-overlay"><div class="ml-empty-hero"><h2 class="ml-empty-hero-title">${ht('empty.title')}</h2><p class="ml-empty-hero-sub">${ht('empty.subtitle')}</p>${renderOnboardingBanners()}${renderOnboardingActionCards()}<div class="ml-empty-hero-foot">${btn('data-graph-sample="1"', ht('graph.previewSample'), 'ml-btn-ghost ml-btn-sm')}</div></div></div>`;
}

export function renderConnectedNodesForInspector(nodeId: string): string {
  const effective = getEffectiveGraphInput();
  const byId = new Map<string, GraphCanvasNode>(effective.nodes.map((n) => [n.id, n]));

  const groups: Record<'supersedes' | 'link' | 'semantic' | 'structural', Array<{ node: GraphCanvasNode; weight: number }>> = {
    supersedes: [],
    link: [],
    semantic: [],
    structural: [],
  };
  const seenPerGroup = new Set<string>();

  for (const edge of effective.edges) {
    let otherId: string | null = null;
    if (edge.source === nodeId) otherId = edge.target;
    else if (edge.target === nodeId) otherId = edge.source;
    if (!otherId) continue;

    const other = byId.get(otherId);
    if (!other) continue;

    const bucket: keyof typeof groups =
      edge.kind === 'supersedes'
        ? 'supersedes'
        : edge.kind === 'link'
        ? 'link'
        : edge.kind === 'semantic'
        ? 'semantic'
        : 'structural';

    const dedupKey = `${bucket}:${other.id}`;
    if (seenPerGroup.has(dedupKey)) continue;
    seenPerGroup.add(dedupKey);
    groups[bucket].push({ node: other, weight: edge.weight });
  }

  const total =
    groups.supersedes.length +
    groups.link.length +
    groups.semantic.length +
    groups.structural.length;

  const groupMeta: Array<{ key: keyof typeof groups; labelKey: I18nKey }> = [
    { key: 'supersedes', labelKey: 'graph.conn.supersedes' },
    { key: 'link', labelKey: 'graph.conn.link' },
    { key: 'semantic', labelKey: 'graph.conn.semantic' },
    { key: 'structural', labelKey: 'graph.conn.structural' },
  ];

  return `<div class="ml-section"><h3 class="ml-section-title">${ht('graph.connections', { count: total })}</h3>${
    total === 0
      ? `<div style="font-size:12px;color:var(--t3);">${ht('graph.noConnections')}</div>`
      : groupMeta
          .filter((g) => groups[g.key].length > 0)
          .map(
            (g) => `<div class="ml-conn-group"><div class="ml-conn-label">${ht(g.labelKey)}</div>${groups[g.key]
              .slice(0, 10)
              .map(
                ({ node, weight }) => `<button type="button" class="ml-conn-item" data-graph-jump="${escapeAttr(node.id)}"><span class="ml-conn-item-main">${node.kind === 'memory' ? renderTypeDot(node.type) : ''}<span class="ml-conn-item-title">${escapeHtml(node.title)}</span></span><span class="ml-meta-strip" style="flex-shrink:0;">${g.key === 'semantic' ? `<span>${Math.round(weight * 100)}%</span>` : ''}${node.kind === 'memory' ? `<span class="ml-tag">${escapeHtml(getTypeLabel(state.lang, node.type ?? 'note'))}</span>` : ''}</span></button>`
              )
              .join('')}</div>`
          )
          .join('')
  }</div>`;
}

export function renderGraphInspectorHtml(): string {
  const node = state.graphInspectorNode;
  if (!state.graphInspectorOpen || !node) return '';

  if (node.kind === 'scope' || node.kind === 'tag') {
    const title =
      node.kind === 'scope'
        ? tr('graph.hubScopeTitle', { scope: node.scope })
        : tr('graph.hubTagTitle', { tag: node.title.replace(/^#/, '') });
    return `<div class="ml-inspector-scroll"><div class="ml-detail-header"><div class="ml-detail-title-row"><h2 class="ml-detail-title">${escapeHtml(title)}</h2><button type="button" class="ml-btn ml-btn-ghost ml-btn-sm" data-graph-close-inspector="1" aria-label="${at('graph.closeInspector')}">×</button></div><p class="ml-view-sub">${ht('graph.hubDesc', { count: node.memberCount ?? node.degree })}</p><div class="ml-action-bar">${
      node.kind === 'scope'
        ? `<button type="button" class="ml-btn ml-btn-primary ml-btn-sm" data-graph-filter-scope="${escapeAttr(node.scope)}">${ht('graph.filterThisScope')}</button>`
        : ''
    }<button type="button" class="ml-btn ml-btn-sm" data-graph-focus="${escapeAttr(node.id)}" data-graph-focus-title="${escapeAttr(node.title)}">${ht('graph.focusLocal')}</button></div></div>${renderConnectedNodesForInspector(node.id)}</div>`;
  }

  return `<div class="ml-inspector-scroll">${renderMemoryDetailContent({ inGraphInspector: true, graphNode: node })}${renderConnectedNodesForInspector(node.id)}</div><div class="ml-inspector-foot"><button type="button" class="ml-btn ml-btn-sm" data-locate-cluster="${escapeAttr(node.id)}">${ht('graph.locateInCluster')}</button>${
    !state.graphSampleMode
      ? `<button type="button" class="ml-btn ml-btn-ghost ml-btn-sm" data-select-memory="${escapeAttr(node.id)}" data-switch-memories="1">${ht('graph.readInMemories')}</button>`
      : ''
  }</div>`;
}

export function renderGraphChromeOnly(): void {
  const chrome = document.getElementById('ml-graph-chrome-slot');
  if (!chrome) return;

  const activeEl = document.activeElement as HTMLInputElement | null;
  const keepSearchFocus = activeEl?.id === 'ml-graph-search';
  const selStart = keepSearchFocus ? activeEl.selectionStart : null;
  const selEnd = keepSearchFocus ? activeEl.selectionEnd : null;

  chrome.innerHTML = renderGraphChromeHtml();

  if (keepSearchFocus) {
    const restored = document.getElementById('ml-graph-search') as HTMLInputElement | null;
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
  }
}

export function renderGraphAltStageOnly(): void {
  const altStage = document.getElementById('ml-graph-alt-stage');
  const canvasWrap = document.getElementById('ml-graph-canvas-wrap');
  const canvasHud = document.getElementById('ml-graph-canvas-hud-slot');
  if (!altStage || !canvasWrap) return;

  const emptyVault = isVaultEmptyForGraph();
  const showCluster = state.graphMode === 'cluster' || emptyVault;

  canvasWrap.hidden = !showCluster;
  altStage.hidden = showCluster;

  if (canvasHud) {
    canvasHud.innerHTML = showCluster ? renderGraphCanvasHudHtml() : '';
  }

  if (showCluster) {
    altStage.innerHTML = '';
    return;
  }

  const effective = getEffectiveGraphInput();
  const opts: GraphViewsOptions = {
    lang: state.lang,
    selectedId: state.graphInspectorOpen ? state.graphInspectorNode?.id ?? null : null,
    searchQuery: state.graphSearch,
    topicFilter: state.graphCluster || 'all',
    focusedTopicId: state.graphMindmapFocusedTopic,
    collapsedClusters: state.graphCollapsedClusters,
    timelineFilter: state.graphTimelineFilter,
    timelineChainsOnly: state.graphTimelineChainsOnly,
    isDark: isDarkTheme(),
    tr: trLoose,
  };

  if (state.graphMode === 'mindmap') {
    altStage.innerHTML = renderMindmapView(effective, opts);
  } else if (state.graphMode === 'board') {
    altStage.innerHTML = renderTopicBoardView(effective, opts);
  } else {
    altStage.innerHTML = renderTimelineView(effective, opts);
  }
}

export function renderGraphInspectorOnly(): void {
  const shell = document.getElementById('ml-graph-view-slot');
  const drawer = document.getElementById('ml-graph-inspector-slot');
  if (!drawer || !shell) return;

  const open = state.graphInspectorOpen && Boolean(state.graphInspectorNode) && !isVaultEmptyForGraph();
  shell.classList.toggle('has-inspector', open);
  drawer.hidden = !open;
  drawer.innerHTML = open ? renderGraphInspectorHtml() : '';
}

export function renderGraphViewSlots(): void {
  renderGraphChromeOnly();
  const emptySlot = document.getElementById('ml-graph-empty-slot');
  if (emptySlot) {
    emptySlot.innerHTML = renderGraphEmptyOverlayHtml();
  }
  renderGraphAltStageOnly();
  renderGraphInspectorOnly();
}
