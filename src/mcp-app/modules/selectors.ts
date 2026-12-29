/**
 * Derived State Selectors (`src/mcp-app/modules/selectors.ts`).
 *
 * Pure read-only projections over `state` shared by views and action handlers.
 */

import {
  createSampleGraphData,
  getNeighborhood,
  type GraphCanvasInput,
} from '../graph.js';
import type {
  AppMemorySummary,
  WikiHandbookChapter,
  WikiHandbookPayload,
} from '../types.js';
import {
  cleanTakeawayFallback,
  countInboxRecommendations,
} from './helpers.js';
import { state } from './state.js';

export function hasActiveGraphFilters(): boolean {
  return (
    Boolean(state.graphScope) ||
    Boolean(state.graphCluster) ||
    state.graphFilterType !== 'all' ||
    Boolean(state.graphFocusId) ||
    state.graphIncludeSuperseded
  );
}

export function isVaultEmptyForGraph(): boolean {
  if (state.bootstrapping && !state.stats) return false;
  if (state.graphSampleMode) return false;
  if (hasActiveGraphFilters()) return false;
  if (state.graphError) return false;
  const activeCount = state.stats?.active ?? 0;
  const nodeCount = state.graphData?.nodes.length ?? 0;
  return activeCount === 0 && nodeCount === 0;
}

export function getEffectiveGraphInput(): GraphCanvasInput {
  if (state.graphSampleMode || isVaultEmptyForGraph()) {
    const sample = createSampleGraphData(state.lang);
    let nodes = sample.nodes;
    let edges = sample.edges;
    if (state.graphSampleMode && state.graphFocusId) {
      const keep = getNeighborhood(state.graphFocusId, edges, state.graphFocusDepth);
      nodes = nodes.filter((n) => keep.has(n.id));
      edges = edges.filter((e) => keep.has(e.source) && keep.has(e.target));
    }
    if (state.graphSampleMode && state.graphFilterType !== 'all') {
      const keep = new Set(nodes.filter((n) => n.type === state.graphFilterType).map((n) => n.id));
      nodes = nodes.filter((n) => keep.has(n.id));
      edges = edges.filter((e) => keep.has(e.source) && keep.has(e.target));
    }
    if (state.graphSampleMode && state.graphScope) {
      const keep = new Set(nodes.filter((n) => n.scope === state.graphScope).map((n) => n.id));
      nodes = nodes.filter((n) => keep.has(n.id));
      edges = edges.filter((e) => keep.has(e.source) && keep.has(e.target));
    }
    return {
      nodes,
      edges,
      clusters: sample.clusters,
      evolutionChains: sample.evolutionChains,
    };
  }

  if (!state.graphData) {
    return { nodes: [], edges: [], clusters: [], evolutionChains: [] };
  }
  return {
    nodes: state.graphData.nodes,
    edges: state.graphData.edges,
    clusters: state.graphData.clusters,
    evolutionChains: state.graphData.evolutionChains,
  };
}

export function getGraphClusters(
  input: GraphCanvasInput
): Array<{ id: string; label: string; count: number; colorIndex?: number }> {
  if (input.clusters && input.clusters.length > 0) {
    return input.clusters;
  }
  const map = new Map<string, { id: string; label: string; count: number }>();
  for (const n of input.nodes) {
    if (n.kind !== 'memory') continue;
    const cid = n.cluster || n.scope || 'global';
    const cur = map.get(cid);
    if (cur) cur.count++;
    else map.set(cid, { id: cid, label: n.clusterLabel || cid, count: 1 });
  }
  return Array.from(map.values()).sort((a, b) => b.count - a.count);
}

export function getEffectiveInboxRecTab(): 'keep' | 'discard' {
  const counts = countInboxRecommendations(state.inboxItems);
  if (state.inboxRecTab === 'discard') {
    return counts.discard > 0 || counts.keep === 0 ? 'discard' : 'keep';
  }
  return counts.keep > 0 || counts.discard === 0 ? 'keep' : 'discard';
}

export interface MemoryTopicMeta {
  id: string;
  label: string;
  colorIndex?: number;
  count: number;
}

export function buildMemoryTopicLookup(): {
  topics: MemoryTopicMeta[];
  byMemoryId: Map<string, { id: string; label: string; colorIndex?: number }>;
  byTopicId: Map<string, MemoryTopicMeta>;
} {
  const byMemoryId = new Map<string, { id: string; label: string; colorIndex?: number }>();
  const topicMap = new Map<string, MemoryTopicMeta>();

  for (const ch of state.wikiHandbook?.chapters ?? []) {
    topicMap.set(ch.id, {
      id: ch.id,
      label: ch.label,
      colorIndex: ch.colorIndex,
      count: ch.items.length,
    });
    for (const it of ch.items) {
      byMemoryId.set(it.id, { id: ch.id, label: ch.label, colorIndex: ch.colorIndex });
    }
  }

  const catalog = state.allMemories.length > 0 ? state.allMemories : state.memories;
  for (const m of catalog) {
    if (byMemoryId.has(m.id)) continue;
    const cid = m.cluster || m.scope || 'global';
    const label = m.clusterLabel || cid;
    byMemoryId.set(m.id, { id: cid, label, colorIndex: m.clusterColorIndex });
    const existing = topicMap.get(cid);
    if (existing) {
      existing.count += 1;
    } else {
      topicMap.set(cid, {
        id: cid,
        label,
        colorIndex: m.clusterColorIndex,
        count: 1,
      });
    }
  }

  const topics = Array.from(topicMap.values()).sort((a, b) => b.count - a.count);
  return { topics, byMemoryId, byTopicId: topicMap };
}

export function getVisibleMemories(
  lookup: ReturnType<typeof buildMemoryTopicLookup>
): AppMemorySummary[] {
  return state.memories.filter((m) => {
    if (state.filterGovernance === 'needsReview' && !(m.status === 'active' && m.needsReview)) {
      return false;
    }
    if (state.filterGovernance === 'pinned' && !(m.status === 'active' && m.pinned)) {
      return false;
    }
    if (state.filterTopic) {
      const resolved = lookup.byMemoryId.get(m.id);
      const cid = m.cluster || resolved?.id || m.scope || 'global';
      if (cid !== state.filterTopic) return false;
    }
    return true;
  });
}

export function getEffectiveHandbook(): WikiHandbookPayload {
  if (state.wikiHandbook) {
    return state.wikiHandbook;
  }
  const byScope = new Map<string, WikiHandbookChapter>();
  for (const m of state.memories) {
    if (m.status !== 'active') continue;
    const cid = m.scope || 'global';
    let ch = byScope.get(cid);
    if (!ch) {
      ch = { id: cid, label: cid, items: [] };
      byScope.set(cid, ch);
    }
    ch.items.push({
      id: m.id,
      title: m.title,
      takeaway: cleanTakeawayFallback(m.summary ?? m.snippet),
      type: m.type,
      scope: m.scope,
      updatedAt: m.updatedAt,
      tags: m.tags,
    });
  }
  const chapters = Array.from(byScope.values()).sort((a, b) => b.items.length - a.items.length);
  return {
    chapters,
    totalMemories: chapters.reduce((acc, c) => acc + c.items.length, 0),
    duplicateCount: state.wikiDuplicateGroups.length,
    duplicateGroups: state.wikiDuplicateGroups,
  };
}
