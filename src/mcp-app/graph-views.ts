/**
 * Pure HTML / SVG Knowledge Graph View Renderers for MemLoom (`src/mcp-app/graph-views.ts`).
 *
 * Style B (Craft 舒展阅读风) Graph Sub-Views (Modes 2–4 alongside Mode 1 星际关系网):
 * - Mode 2: `renderMindmapView`    — Balanced L1-first bidirectional mindmap (default 1 focused topic expanded, Top 6–8 nodes + "+ 查看其余 M 条 →")
 * - Mode 3: `renderTopicBoardView` — Uniform-height Craft Bento Topic Grid (288px cards, Top 3 curated memories + "查看全部 M 条 →" + "定位星际")
 * - Mode 4: `renderTimelineView`   — Visual Evolution Timeline (2:1 SVG cadence chart + KPI card, Diff Evolution Cards, focused Milestone rail)
 *
 * Security & Architecture guarantees:
 * - Zero inline event handlers (`onclick`, etc.); 100% strict CSP (`default-src 'none'`) compliant
 * - All user/vault text escaped with `escapeHtml` / `escapeAttr`
 * - Interactive hooks exposed purely via semantic `data-*` attributes for client event delegation
 * - 100% bilingual ZH/EN via `tr` callback with safe built-in fallbacks
 */

import type { GraphEvolutionChain, MemoryType, UiLanguage } from '../types.js';
import {
  getClusterColor,
  getNodeTypeColor,
  isDarkTheme,
  truncateLabel,
  type GraphCanvasCluster,
  type GraphCanvasInput,
  type GraphCanvasNode,
} from './graph.js';
import { escapeAttr, escapeHtml } from './markdown.js';
import type { TimelineMilestoneFilter } from './types.js';

export type GraphViewsTranslateFn = (
  key: string,
  vars?: Record<string, string | number>
) => string;

export interface GraphViewsOptions {
  lang: UiLanguage;
  selectedId: string | null;
  searchQuery?: string;
  /** Cluster ID filter; `''` or `'all'` shows all topic clusters. */
  topicFilter?: string;
  /** Single focused topic ID expanded in L1-first Mindmap mode (defaults to first/largest topic). */
  focusedTopicId?: string | null;
  /** Legacy collapsed clusters set (still respected when explicitly provided). */
  collapsedClusters?: Set<string>;
  /** Milestone filter in Timeline mode: 'key' (Decision + Lesson, default) | 'decision' | 'lesson' | 'all'. */
  timelineFilter?: TimelineMilestoneFilter;
  /** When true, Timeline mode displays only nodes participating in evolution chains. */
  timelineChainsOnly?: boolean;
  /** Explicit theme hint; falls back to document `data-theme` detection. */
  isDark?: boolean;
  /** Optional reference clock for deterministic Timeline date grouping in tests. */
  nowMs?: number;
  /** Bilingual i18n translator callback. */
  tr?: GraphViewsTranslateFn;
}

interface ResolvedCluster {
  id: string;
  label: string;
  subtitle?: string;
  color: string;
  colorIndex: number;
  nodes: GraphCanvasNode[];
}

/* ============================================================================
 * Built-in Bilingual Fallback Copy (Used if `tr` is omitted or lacks a key)
 * ============================================================================ */

const FALLBACK_ZH: Record<string, string> = {
  'graph.mindmap.root': '我的知识库',
  'graph.mindmap.rootSubDomains': '{count} 条 · {clusters} 个领域',
  'graph.mindmap.focusStatus': '当前聚焦：{label}',
  'graph.mindmap.expandedHint': '已展开 · 点击切换',
  'graph.mindmap.collapsedHint': '点击展开节点',
  'graph.mindmap.viewMoreTopic': '+ 查看该主题其余 {count} 条 →',
  'graph.board.remaining': '还有 {count} 条记忆',
  'graph.board.allShown': '已展示全部',
  'graph.board.viewAllTopic': '查看全部 {count} 条 →',
  'graph.board.locateStar': '定位星际',
  'graph.board.summaryMeta': '{clusters} 个均衡主题 · {count} 条记忆',
  'graph.board.empty': '当前筛选下无条目',
  'graph.timeline.trendTitle': '近期知识沉淀节奏',
  'graph.timeline.trendSub': '主色柱为高价值「决策 + 教训」，浅色柱为全部新增',
  'graph.timeline.legendKey': '决策/教训',
  'graph.timeline.legendTotal': '全部沉淀',
  'graph.timeline.kpiTitle': '演进概览',
  'graph.timeline.kpiSub': '聚焦有历史变更与架构决策的重点',
  'graph.timeline.kpiChains': '决策替代链',
  'graph.timeline.kpiDecisions': '核心架构决策',
  'graph.timeline.kpiHint': '使用「记录新演进」或 Helium Dream 识别过时决策，会自动生成对比链路。',
  'graph.timeline.diffSectionTitle': '决策演进对比（旧方案 → 新方案）',
  'graph.timeline.oldBadge': '旧方案 · 已替代',
  'graph.timeline.newBadge': '当前生效',
  'graph.timeline.milestonesTitle': '关键里程碑',
  'graph.timeline.filterKey': '决策 + 教训',
  'graph.timeline.filterDecision': '仅决策',
  'graph.timeline.filterLesson': '仅教训',
  'graph.timeline.filterAll': '全部',
  'graph.timeline.chainsOnly': '仅看演进链',
  'graph.timeline.showAll': '显示全部时间线',
  'graph.timeline.empty': '当前筛选条件下没有时间线记录',
  'graph.emptyFilter': '当前筛选条件下没有匹配的记忆',
  'type.rule': '规则',
  'type.decision': '决策',
  'type.postmortem': '复盘',
  'type.lesson': '教训',
  'type.preference': '偏好',
  'type.fact': '事实',
  'type.working': '工作态',
  'type.source': '资料',
  'type.note': '笔记',
};

const FALLBACK_EN: Record<string, string> = {
  'graph.mindmap.root': 'My Knowledge Vault',
  'graph.mindmap.rootSubDomains': '{count} items · {clusters} topics',
  'graph.mindmap.focusStatus': 'Focused: {label}',
  'graph.mindmap.expandedHint': 'Expanded · Click to switch',
  'graph.mindmap.collapsedHint': 'Click to expand',
  'graph.mindmap.viewMoreTopic': '+ View {count} more in topic →',
  'graph.board.remaining': '{count} more memories',
  'graph.board.allShown': 'All shown',
  'graph.board.viewAllTopic': 'View all {count} →',
  'graph.board.locateStar': 'Locate',
  'graph.board.summaryMeta': '{clusters} balanced topics · {count} memories',
  'graph.board.empty': 'No matching memories',
  'graph.timeline.trendTitle': 'Recent Memory Cadence',
  'graph.timeline.trendSub': 'Accent bars highlight Decisions + Lessons; light bars show total added',
  'graph.timeline.legendKey': 'Decisions/Lessons',
  'graph.timeline.legendTotal': 'All memories',
  'graph.timeline.kpiTitle': 'Evolution Overview',
  'graph.timeline.kpiSub': 'Highlights architectural decisions & supersessions',
  'graph.timeline.kpiChains': 'Evolution Chains',
  'graph.timeline.kpiDecisions': 'Core Decisions',
  'graph.timeline.kpiHint': 'Use "Record Evolution" or Helium Dream to surface superseded decisions.',
  'graph.timeline.diffSectionTitle': 'Decision Evolution Diff (Old → New)',
  'graph.timeline.oldBadge': 'Superseded',
  'graph.timeline.newBadge': 'Active Now',
  'graph.timeline.milestonesTitle': 'Key Milestones',
  'graph.timeline.filterKey': 'Decisions + Lessons',
  'graph.timeline.filterDecision': 'Decisions',
  'graph.timeline.filterLesson': 'Lessons',
  'graph.timeline.filterAll': 'All',
  'graph.timeline.chainsOnly': 'Evolution only',
  'graph.timeline.showAll': 'Show full timeline',
  'graph.timeline.empty': 'No timeline entries match current filters',
  'graph.emptyFilter': 'No memories match the current filter',
  'type.rule': 'Rule',
  'type.decision': 'Decision',
  'type.postmortem': 'Postmortem',
  'type.lesson': 'Lesson',
  'type.preference': 'Preference',
  'type.fact': 'Fact',
  'type.working': 'Working',
  'type.source': 'Source',
  'type.note': 'Note',
};

function resolveText(
  opts: GraphViewsOptions,
  key: string,
  vars?: Record<string, string | number>
): string {
  if (opts.tr) {
    const translated = opts.tr(key, vars);
    if (translated && translated !== key) {
      return translated;
    }
  }
  const dict = opts.lang === 'en' ? FALLBACK_EN : FALLBACK_ZH;
  let tpl = dict[key] ?? FALLBACK_ZH[key] ?? key;
  if (vars) {
    tpl = tpl.replace(/\{([a-zA-Z0-9_]+)\}/g, (_m, k: string) =>
      vars[k] !== undefined ? String(vars[k]) : `{${k}}`
    );
  }
  return tpl;
}

function getLocalizedTypeLabel(opts: GraphViewsOptions, type: MemoryType | undefined): string {
  return resolveText(opts, `type.${type ?? 'note'}`);
}

/* ============================================================================
 * Shared Graph Filtering, Degree & Evolution Helpers
 * ============================================================================ */

function getMemoryNodes(payload: GraphCanvasInput): GraphCanvasNode[] {
  return (payload.nodes ?? []).filter((n) => n.kind === 'memory');
}

function computeDegreeMap(payload: GraphCanvasInput): Map<string, number> {
  const map = new Map<string, number>();
  for (const n of payload.nodes ?? []) {
    map.set(n.id, Math.max(0, n.degree ?? 0));
  }
  const edgeCounts = new Map<string, number>();
  for (const e of payload.edges ?? []) {
    if (e.source === e.target) continue;
    edgeCounts.set(e.source, (edgeCounts.get(e.source) ?? 0) + 1);
    edgeCounts.set(e.target, (edgeCounts.get(e.target) ?? 0) + 1);
  }
  for (const [id, cnt] of edgeCounts) {
    map.set(id, Math.max(map.get(id) ?? 0, cnt));
  }
  return map;
}

function cleanTakeaway(node: GraphCanvasNode): string {
  const raw = (node.takeaway ?? node.summary ?? '').trim();
  if (!raw) return '';
  return raw
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizeTopicFilter(raw: string | undefined): string | null {
  const clean = (raw ?? '').trim();
  if (!clean || clean === 'all') return null;
  return clean;
}

function matchesSearchQuery(
  node: GraphCanvasNode,
  searchQuery: string | undefined,
  clusterLabel: string
): boolean {
  const q = (searchQuery ?? '').trim().toLowerCase();
  if (!q) return true;
  const hay =
    `${node.title} ${node.takeaway ?? ''} ${node.summary ?? ''} ${clusterLabel} ${node.scope} ${node.type ?? ''} ${(node.tags ?? []).join(' ')}`.toLowerCase();
  return hay.includes(q);
}

function resolveClusters(
  payload: GraphCanvasInput,
  dark: boolean,
  topicFilter: string | null
): ResolvedCluster[] {
  const memNodes = getMemoryNodes(payload);
  const byCluster = new Map<string, GraphCanvasNode[]>();

  for (const n of memNodes) {
    const cid = n.cluster || n.scope || 'global';
    const arr = byCluster.get(cid) ?? [];
    arr.push(n);
    byCluster.set(cid, arr);
  }

  const metaById = new Map<string, GraphCanvasCluster>();
  const orderedIds: string[] = [];

  for (const c of payload.clusters ?? []) {
    metaById.set(c.id, c);
    if (byCluster.has(c.id)) {
      orderedIds.push(c.id);
    }
  }
  for (const cid of byCluster.keys()) {
    if (!orderedIds.includes(cid)) {
      orderedIds.push(cid);
    }
  }

  const out: ResolvedCluster[] = [];
  orderedIds.forEach((cid, idx) => {
    if (topicFilter && cid !== topicFilter) return;
    const nodes = byCluster.get(cid) ?? [];
    if (nodes.length === 0) return;
    const meta = metaById.get(cid);
    const colorIndex = meta?.colorIndex ?? idx;
    const label = meta?.label || nodes[0]?.clusterLabel || cid;
    out.push({
      id: cid,
      label,
      subtitle: meta?.subtitle,
      color: getClusterColor(cid, colorIndex, dark),
      colorIndex,
      nodes,
    });
  });

  // Sort larger balanced topics first so the default focused branch is always meaningful
  out.sort((a, b) => b.nodes.length - a.nodes.length);
  return out;
}

function formatShortDate(iso: string | undefined): string {
  if (!iso) return '';
  const m = iso.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!m) return iso.slice(0, 10);
  return `${m[2]}-${m[3]}`;
}

function formatFullDate(iso: string | undefined): string {
  if (!iso) return '';
  const m = iso.match(/^(\d{4}-\d{2}-\d{2})/);
  return m ? m[1]! : iso.slice(0, 10);
}

/**
 * Extract normalized evolution chains (`fromId` = old superseded experience → `toId` = newer decision).
 * Prefers server-computed `payload.evolutionChains`, falling back to `supersedes` edges and node pointers.
 */
export function extractEvolutionChains(payload: GraphCanvasInput): GraphEvolutionChain[] {
  if (payload.evolutionChains && payload.evolutionChains.length > 0) {
    return payload.evolutionChains;
  }

  const memNodes = getMemoryNodes(payload);
  const byId = new Map<string, GraphCanvasNode>(memNodes.map((n) => [n.id, n]));
  const clusterLabelMap = new Map<string, string>(
    (payload.clusters ?? []).map((c) => [c.id, c.label])
  );
  const seen = new Set<string>();
  const chains: GraphEvolutionChain[] = [];

  const addPair = (newer: GraphCanvasNode | undefined, older: GraphCanvasNode | undefined) => {
    if (!newer || !older || newer.id === older.id) return;
    const key = `${older.id}->${newer.id}`;
    if (seen.has(key)) return;
    seen.add(key);
    const cid = newer.cluster || newer.scope || 'global';
    chains.push({
      fromId: older.id,
      fromTitle: older.title,
      toId: newer.id,
      toTitle: newer.title,
      cluster: cid,
      clusterLabel: newer.clusterLabel || clusterLabelMap.get(cid) || cid,
      date: formatFullDate(newer.updatedAt),
    });
  };

  for (const e of payload.edges ?? []) {
    if (e.kind === 'supersedes') {
      addPair(byId.get(e.source), byId.get(e.target));
    }
  }
  for (const n of memNodes) {
    if (n.supersedes) addPair(n, byId.get(n.supersedes));
    if (n.supersededBy) addPair(byId.get(n.supersededBy), n);
  }

  chains.sort((a, b) => (b.date || '').localeCompare(a.date || ''));
  return chains;
}

/* ============================================================================
 * Mode 2: Balanced L1-First Bidirectional Mindmap (`renderMindmapView`)
 * ============================================================================ */

const MINDMAP_MAX_LEAVES_PER_BRANCH = 6;

export function renderMindmapView(
  payload: GraphCanvasInput,
  opts: GraphViewsOptions
): string {
  const dark = opts.isDark ?? isDarkTheme();
  const topicFilter = normalizeTopicFilter(opts.topicFilter);
  const clusters = resolveClusters(payload, dark, topicFilter);
  const memNodes = getMemoryNodes(payload);
  const degreeMap = computeDegreeMap(payload);
  const collapsed = opts.collapsedClusters;

  if (clusters.length === 0 || memNodes.length === 0) {
    return `<div class="ml-mm-stage"><div class="ml-graph-view-empty">${escapeHtml(
      resolveText(opts, 'graph.emptyFilter')
    )}</div></div>`;
  }

  // Pick single active L1 topic to expand (never dump 74 leaves into a left wall!)
  let focusedTopicId: string | null = null;
  if (opts.focusedTopicId && clusters.some((c) => c.id === opts.focusedTopicId)) {
    focusedTopicId = opts.focusedTopicId;
  } else if (opts.searchQuery?.trim()) {
    const matchCluster = clusters.find((cl) =>
      cl.nodes.some((n) => matchesSearchQuery(n, opts.searchQuery, cl.label))
    );
    focusedTopicId = matchCluster?.id ?? clusters[0]!.id;
  } else {
    const firstOpen = clusters.find((c) => !collapsed?.has(c.id));
    focusedTopicId = firstOpen ? firstOpen.id : null;
  }
  if (focusedTopicId && collapsed?.has(focusedTopicId)) {
    focusedTopicId = null;
  }

  // Split L1 topic cards evenly left vs right around centered root card
  const leftTopics: ResolvedCluster[] = [];
  const rightTopics: ResolvedCluster[] = [];
  if (clusters.length === 1) {
    rightTopics.push(clusters[0]!);
  } else {
    const half = Math.ceil(clusters.length / 2);
    for (let i = 0; i < clusters.length; i++) {
      if (i < half) leftTopics.push(clusters[i]!);
      else rightTopics.push(clusters[i]!);
    }
  }

  const totalVisibleNodes = clusters.reduce((acc, c) => acc + c.nodes.length, 0);
  const focusedCluster = clusters.find((c) => c.id === focusedTopicId) ?? null;

  const renderBranch = (cl: ResolvedCluster, side: 'left' | 'right'): string => {
    const isOpen = focusedTopicId === cl.id;
    const sorted = [...cl.nodes].sort((a, b) => {
      const degDiff = (degreeMap.get(b.id) ?? 0) - (degreeMap.get(a.id) ?? 0);
      if (degDiff !== 0) return degDiff;
      return (b.updatedAt ?? '').localeCompare(a.updatedAt ?? '');
    });
    const matched = opts.searchQuery?.trim()
      ? sorted.filter((n) => matchesSearchQuery(n, opts.searchQuery, cl.label))
      : sorted;
    const leaves = isOpen ? (matched.length > 0 ? matched : sorted).slice(0, MINDMAP_MAX_LEAVES_PER_BRANCH) : [];
    const remaining = Math.max(0, cl.nodes.length - leaves.length);

    const topicBtn = `<button type="button" class="ml-mm-topic-card${isOpen ? ' is-open' : ''}" data-mm-focus-topic="${escapeAttr(
      cl.id
    )}" data-toggle-cluster="${escapeAttr(cl.id)}" aria-expanded="${isOpen ? 'true' : 'false'}"><div class="ml-mm-topic-top"><span class="ml-mm-topic-title"><span class="ml-dot" style="background:${escapeAttr(
      cl.color
    )};"></span><span>${escapeHtml(truncateLabel(cl.label, 18))}</span></span><span class="ml-mm-topic-count">${
      cl.nodes.length
    }</span></div><div class="ml-mm-topic-sub">${escapeHtml(
      resolveText(opts, isOpen ? 'graph.mindmap.expandedHint' : 'graph.mindmap.collapsedHint')
    )}</div></button>`;

    const leavesHtml = isOpen
      ? `<span class="ml-mm-stem is-active" aria-hidden="true"></span><div class="ml-mm-leaves">${leaves
          .map((node) => {
            const isSel = opts.selectedId === node.id;
            const isDim =
              Boolean(opts.searchQuery?.trim()) &&
              !matchesSearchQuery(node, opts.searchQuery, cl.label);
            const typeColor = getNodeTypeColor(node.type, dark);
            return `<button type="button" class="ml-mm-leaf-btn${isSel ? ' is-selected' : ''}${
              isDim ? ' is-dimmed' : ''
            }" data-graph-select="${escapeAttr(node.id)}" title="${escapeAttr(
              node.title
            )}"><span class="ml-dot" style="background:${escapeAttr(
              typeColor
            )};"></span><span class="ml-mm-leaf-title">${escapeHtml(
              truncateLabel(node.title, 28)
            )}</span></button>`;
          })
          .join('')}${
          remaining > 0
            ? `<button type="button" class="ml-mm-more-btn" data-goto-memories-topic="${escapeAttr(
                cl.id
              )}">${escapeHtml(
                resolveText(opts, 'graph.mindmap.viewMoreTopic', { count: remaining })
              )}</button>`
            : ''
        }</div>`
      : '';

    return `<div class="ml-mm-branch is-${side}">${topicBtn}${leavesHtml}</div>`;
  };

  const rootTitle = resolveText(opts, 'graph.mindmap.root');
  const rootMeta = resolveText(opts, 'graph.mindmap.rootSubDomains', {
    count: totalVisibleNodes,
    clusters: clusters.length,
  });

  return `<div class="ml-mm-stage"><div class="ml-mm-meta-strip"><span>${escapeHtml(
    focusedCluster
      ? resolveText(opts, 'graph.mindmap.focusStatus', { label: focusedCluster.label })
      : rootMeta
  )}</span><span class="ml-tag">${escapeHtml(rootMeta)}</span></div><div class="ml-mm-scroll"><div class="ml-mm-canvas">${
    leftTopics.length > 0
      ? `<div class="ml-mm-col ml-mm-col-left">${leftTopics
          .map((cl) => renderBranch(cl, 'left'))
          .join('')}</div><span class="ml-mm-root-link" aria-hidden="true"></span>`
      : ''
  }<div class="ml-mm-root-card"><div class="ml-mm-root-title">${escapeHtml(
    rootTitle
  )}</div><div class="ml-mm-root-meta">${escapeHtml(rootMeta)}</div></div>${
    rightTopics.length > 0
      ? `<span class="ml-mm-root-link" aria-hidden="true"></span><div class="ml-mm-col ml-mm-col-right">${rightTopics
          .map((cl) => renderBranch(cl, 'right'))
          .join('')}</div>`
      : ''
  }</div></div></div>`;
}

/* ============================================================================
 * Mode 3: Uniform-Height Craft Bento Topic Grid (`renderTopicBoardView`)
 * ============================================================================ */

const BENTO_TOP_MEMORIES = 3;

export function renderTopicBoardView(
  payload: GraphCanvasInput,
  opts: GraphViewsOptions
): string {
  const dark = opts.isDark ?? isDarkTheme();
  const topicFilter = normalizeTopicFilter(opts.topicFilter);
  const clusters = resolveClusters(payload, dark, topicFilter);
  const degreeMap = computeDegreeMap(payload);

  if (clusters.length === 0) {
    return `<div class="ml-bento-stage"><div class="ml-graph-view-empty">${escapeHtml(
      resolveText(opts, 'graph.emptyFilter')
    )}</div></div>`;
  }

  const totalCount = clusters.reduce((acc, c) => acc + c.nodes.length, 0);
  const locateLabel = resolveText(opts, 'graph.board.locateStar');
  const emptyText = resolveText(opts, 'graph.board.empty');

  const cardsHtml = clusters
    .map((cl) => {
      const matched = cl.nodes
        .filter((n) => matchesSearchQuery(n, opts.searchQuery, cl.label))
        .sort((a, b) => {
          const dateDiff = (b.updatedAt ?? '').localeCompare(a.updatedAt ?? '');
          if (dateDiff !== 0) return dateDiff;
          return (degreeMap.get(b.id) ?? 0) - (degreeMap.get(a.id) ?? 0);
        });

      const topItems = matched.slice(0, BENTO_TOP_MEMORIES);
      const remaining = Math.max(0, matched.length - topItems.length);
      const anchorNodeId = topItems[0]?.id ?? cl.nodes[0]?.id ?? '';

      const itemsHtml =
        topItems.length > 0
          ? topItems
              .map((node) => {
                const isSel = opts.selectedId === node.id;
                const takeaway = cleanTakeaway(node);
                const typeColor = getNodeTypeColor(node.type, dark);
                return `<button type="button" class="ml-bento-item${
                  isSel ? ' is-selected' : ''
                }" data-graph-select="${escapeAttr(node.id)}"><div class="ml-bento-item-head"><span class="ml-dot" style="background:${escapeAttr(
                  typeColor
                )};"></span><span class="ml-bento-item-title">${escapeHtml(
                  node.title
                )}</span></div>${
                  takeaway
                    ? `<div class="ml-bento-item-summary">${escapeHtml(takeaway)}</div>`
                    : ''
                }</button>`;
              })
              .join('')
          : `<div class="ml-bento-empty">${escapeHtml(emptyText)}</div>`;

      const footMeta =
        remaining > 0
          ? resolveText(opts, 'graph.board.remaining', { count: remaining })
          : resolveText(opts, 'graph.board.allShown');

      return `<section class="ml-bento-card"><header class="ml-bento-card-head"><div class="ml-bento-head-main"><div class="ml-bento-title-row"><span class="ml-dot" style="background:${escapeAttr(
        cl.color
      )};"></span><h3 class="ml-bento-title">${escapeHtml(cl.label)}</h3></div>${
        cl.subtitle
          ? `<p class="ml-bento-sub">${escapeHtml(cl.subtitle)}</p>`
          : ''
      }</div><span class="ml-bento-count">${matched.length}</span></header><div class="ml-bento-body">${itemsHtml}</div><footer class="ml-bento-foot"><span class="ml-bento-remain">${escapeHtml(
        footMeta
      )}</span><div class="ml-bento-foot-actions">${
        anchorNodeId
          ? `<button type="button" class="ml-bento-locate-btn" data-locate-cluster="${escapeAttr(
              anchorNodeId
            )}">${escapeHtml(locateLabel)}</button>`
          : ''
      }<button type="button" class="ml-bento-viewall-btn" data-goto-memories-topic="${escapeAttr(
        cl.id
      )}">${escapeHtml(
        resolveText(opts, 'graph.board.viewAllTopic', { count: matched.length })
      )}</button></div></footer></section>`;
    })
    .join('');

  return `<div class="ml-bento-stage"><div class="ml-bento-meta-strip"><span>${escapeHtml(
    resolveText(opts, 'graph.board.summaryMeta', {
      clusters: clusters.length,
      count: totalCount,
    })
  )}</span></div><div class="ml-bento-scroll"><div class="ml-bento-grid">${cardsHtml}</div></div></div>`;
}

/* ============================================================================
 * Mode 4: Visual Evolution Timeline (`renderTimelineView`)
 * ============================================================================ */

interface TrendBucket {
  day: string;
  label: string;
  total: number;
  keyCount: number;
}

function buildRecentTrendBuckets(nodes: GraphCanvasNode[], maxDays = 7): TrendBucket[] {
  const byDay = new Map<string, { total: number; keyCount: number }>();
  for (const n of nodes) {
    const day = formatFullDate(n.updatedAt);
    if (!day) continue;
    const entry = byDay.get(day) ?? { total: 0, keyCount: 0 };
    entry.total += 1;
    if (
      n.type === 'decision' ||
      n.type === 'lesson' ||
      n.type === 'rule' ||
      n.type === 'postmortem'
    ) {
      entry.keyCount += 1;
    }
    byDay.set(day, entry);
  }

  const days = Array.from(byDay.keys()).sort((a, b) => a.localeCompare(b));
  const recent = days.slice(-maxDays);
  return recent.map((day) => {
    const d = byDay.get(day)!;
    return {
      day,
      label: formatShortDate(day),
      total: d.total,
      keyCount: d.keyCount,
    };
  });
}

function renderTrendSvgChart(buckets: TrendBucket[], dark: boolean): string {
  const chartW = 640;
  const chartH = 124;
  const padL = 20;
  const padR = 20;
  const padT = 20;
  const padB = 22;

  if (buckets.length === 0) {
    return `<svg class="ml-tl-trend-svg" viewBox="0 0 ${chartW} ${chartH}" role="img" aria-label="Trend chart"></svg>`;
  }

  const maxVal = Math.max(1, ...buckets.map((b) => b.total));
  const usableW = chartW - padL - padR;
  const stepX = usableW / buckets.length;
  const barW = Math.min(44, Math.max(18, Math.round(stepX * 0.52)));
  const maxBarH = chartH - padT - padB;
  const barTotalFill = dark ? '#2a2a32' : '#e5e7ef';
  const barKeyFill = dark ? '#6e8efb' : '#4c6ce6';
  const labelFill = dark ? '#9c9ca8' : '#585866';

  const barsSvg = buckets
    .map((b, idx) => {
      const x = Math.round((padL + idx * stepX + (stepX - barW) / 2) * 10) / 10;
      const hTotal = Math.max(6, Math.round((b.total / maxVal) * maxBarH));
      const hKey = b.keyCount > 0 ? Math.max(4, Math.round((b.keyCount / maxVal) * maxBarH)) : 0;
      const yTotal = chartH - padB - hTotal;
      const yKey = chartH - padB - hKey;
      const cx = Math.round((x + barW / 2) * 10) / 10;
      return `<g><rect x="${x}" y="${yTotal}" width="${barW}" height="${hTotal}" rx="5" fill="${barTotalFill}" />${
        hKey > 0
          ? `<rect x="${x}" y="${yKey}" width="${barW}" height="${hKey}" rx="5" fill="${barKeyFill}" opacity="0.88" />`
          : ''
      }<text x="${cx}" y="${yTotal - 5}" text-anchor="middle" fill="${labelFill}" font-size="11">${
        b.total
      }</text><text x="${cx}" y="${chartH - 5}" text-anchor="middle" fill="${labelFill}" font-size="11">${escapeHtml(
        b.label
      )}</text></g>`;
    })
    .join('');

  return `<svg class="ml-tl-trend-svg" viewBox="0 0 ${chartW} ${chartH}" role="img" aria-label="Memory cadence chart">${barsSvg}</svg>`;
}

export function renderTimelineView(
  payload: GraphCanvasInput,
  opts: GraphViewsOptions
): string {
  const dark = opts.isDark ?? isDarkTheme();
  const topicFilter = normalizeTopicFilter(opts.topicFilter);
  const memNodes = getMemoryNodes(payload);
  const nodeById = new Map<string, GraphCanvasNode>(memNodes.map((n) => [n.id, n]));

  const clusterMeta = new Map<string, { label: string; color: string }>();
  (payload.clusters ?? []).forEach((c, idx) => {
    clusterMeta.set(c.id, {
      label: c.label,
      color: getClusterColor(c.id, c.colorIndex ?? idx, dark),
    });
  });
  for (const n of memNodes) {
    const cid = n.cluster || n.scope || 'global';
    if (!clusterMeta.has(cid)) {
      clusterMeta.set(cid, {
        label: n.clusterLabel || cid,
        color: getClusterColor(cid, clusterMeta.size, dark),
      });
    }
  }
  const getClusterInfo = (cid: string) =>
    clusterMeta.get(cid) ?? { label: cid, color: getClusterColor(cid, undefined, dark) };

  const nodeMatches = (n: GraphCanvasNode): boolean => {
    const cid = n.cluster || n.scope || 'global';
    if (topicFilter && cid !== topicFilter) return false;
    return matchesSearchQuery(n, opts.searchQuery, getClusterInfo(cid).label);
  };

  const matchedNodes = memNodes.filter(nodeMatches);
  const allChains = extractEvolutionChains(payload);
  const visibleChains = allChains.filter((c) => {
    const fromNode = nodeById.get(c.fromId);
    const toNode = nodeById.get(c.toId);
    if (topicFilter && c.cluster !== topicFilter) {
      const matchFrom = fromNode && (fromNode.cluster || fromNode.scope) === topicFilter;
      const matchTo = toNode && (toNode.cluster || toNode.scope) === topicFilter;
      if (!matchFrom && !matchTo) return false;
    }
    if (!opts.searchQuery?.trim()) return true;
    return Boolean(
      (fromNode && nodeMatches(fromNode)) ||
        (toNode && nodeMatches(toNode)) ||
        `${c.fromTitle} ${c.toTitle}`.toLowerCase().includes(opts.searchQuery.trim().toLowerCase())
    );
  });

  const chainNodeIds = new Set<string>();
  for (const c of visibleChains) {
    chainNodeIds.add(c.fromId);
    chainNodeIds.add(c.toId);
  }

  const trendBuckets = buildRecentTrendBuckets(matchedNodes, 7);
  const decisionCount = matchedNodes.filter((n) => n.type === 'decision').length;

  const activeFilter: TimelineMilestoneFilter = opts.timelineFilter ?? 'key';
  const chainsOnly = Boolean(opts.timelineChainsOnly) && visibleChains.length > 0;

  let milestones = matchedNodes.filter((n) => {
    if (chainsOnly) return chainNodeIds.has(n.id);
    if (activeFilter === 'decision') return n.type === 'decision';
    if (activeFilter === 'lesson') return n.type === 'lesson' || n.type === 'postmortem';
    if (activeFilter === 'key') {
      return (
        n.type === 'decision' ||
        n.type === 'lesson' ||
        n.type === 'rule' ||
        n.type === 'postmortem'
      );
    }
    return true;
  });
  milestones.sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? ''));

  const dashboardHtml = `<div class="ml-tl-dash-grid"><section class="ml-tl-trend-card"><div class="ml-tl-trend-head"><div><h3 class="ml-tl-card-title">${escapeHtml(
    resolveText(opts, 'graph.timeline.trendTitle')
  )}</h3><p class="ml-tl-card-sub">${escapeHtml(
    resolveText(opts, 'graph.timeline.trendSub')
  )}</p></div><div class="ml-tl-legend"><span><i class="ml-tl-swatch is-key"></i>${escapeHtml(
    resolveText(opts, 'graph.timeline.legendKey')
  )}</span><span><i class="ml-tl-swatch is-total"></i>${escapeHtml(
    resolveText(opts, 'graph.timeline.legendTotal')
  )}</span></div></div>${renderTrendSvgChart(
    trendBuckets,
    dark
  )}</section><section class="ml-tl-kpi-card"><div><h3 class="ml-tl-card-title">${escapeHtml(
    resolveText(opts, 'graph.timeline.kpiTitle')
  )}</h3><p class="ml-tl-card-sub">${escapeHtml(
    resolveText(opts, 'graph.timeline.kpiSub')
  )}</p></div><div class="ml-tl-kpi-grid"><div class="ml-tl-kpi-box"><div class="ml-tl-kpi-num is-accent">${
    visibleChains.length
  }</div><div class="ml-tl-kpi-label">${escapeHtml(
    resolveText(opts, 'graph.timeline.kpiChains')
  )}</div></div><div class="ml-tl-kpi-box"><div class="ml-tl-kpi-num">${decisionCount}</div><div class="ml-tl-kpi-label">${escapeHtml(
    resolveText(opts, 'graph.timeline.kpiDecisions')
  )}</div></div></div><div class="ml-tl-kpi-hint">${escapeHtml(
    resolveText(opts, 'graph.timeline.kpiHint')
  )}</div></section></div>`;

  const diffSectionHtml =
    visibleChains.length > 0
      ? `<section class="ml-tl-section"><div class="ml-tl-section-head"><h3 class="ml-tl-section-title">${escapeHtml(
          resolveText(opts, 'graph.timeline.diffSectionTitle')
        )}</h3><button type="button" class="ml-btn ml-btn-sm ${
          chainsOnly ? 'ml-btn-primary' : 'ml-btn-subtle'
        }" data-timeline-chains-only="1">${escapeHtml(
          resolveText(opts, chainsOnly ? 'graph.timeline.showAll' : 'graph.timeline.chainsOnly')
        )}</button></div><div class="ml-tl-diff-list">${visibleChains
          .map((c) => {
            const fromNode = nodeById.get(c.fromId);
            const toNode = nodeById.get(c.toId);
            const clInfo = getClusterInfo(c.cluster);
            const fromDate = formatFullDate(fromNode?.updatedAt);
            const toDate = c.date || formatFullDate(toNode?.updatedAt);
            return `<article class="ml-tl-diff-card"><div class="ml-tl-diff-meta"><span class="ml-tl-diff-topic"><span class="ml-dot" style="background:${escapeAttr(
              clInfo.color
            )};"></span>${escapeHtml(c.clusterLabel || clInfo.label)}</span>${
              toDate ? `<span class="ml-tl-date">${escapeHtml(toDate)}</span>` : ''
            }</div><div class="ml-tl-diff-grid"><button type="button" class="ml-tl-diff-box is-old" data-graph-select="${escapeAttr(
              c.fromId
            )}"><div class="ml-tl-diff-badge">${escapeHtml(
              resolveText(opts, 'graph.timeline.oldBadge')
            )}</div><div class="ml-tl-diff-title is-struck">${escapeHtml(c.fromTitle)}</div>${
              fromDate ? `<div class="ml-tl-diff-sub">${escapeHtml(fromDate)}</div>` : ''
            }</button><div class="ml-tl-diff-arrow" aria-hidden="true">→</div><button type="button" class="ml-tl-diff-box is-new" data-graph-select="${escapeAttr(
              c.toId
            )}"><div class="ml-tl-diff-badge is-accent">${escapeHtml(
              resolveText(opts, 'graph.timeline.newBadge')
            )}</div><div class="ml-tl-diff-title">${escapeHtml(c.toTitle)}</div>${
              toNode && cleanTakeaway(toNode)
                ? `<div class="ml-tl-diff-sub">${escapeHtml(truncateLabel(cleanTakeaway(toNode), 58))}</div>`
                : toDate
                  ? `<div class="ml-tl-diff-sub">${escapeHtml(toDate)}</div>`
                  : ''
            }</button></div></article>`;
          })
          .join('')}</div></section>`
      : '';

  const filterButtons: Array<{ id: TimelineMilestoneFilter; key: string }> = [
    { id: 'key', key: 'graph.timeline.filterKey' },
    { id: 'decision', key: 'graph.timeline.filterDecision' },
    { id: 'lesson', key: 'graph.timeline.filterLesson' },
    { id: 'all', key: 'graph.timeline.filterAll' },
  ];

  const milestonesHtml =
    milestones.length > 0
      ? `<div class="ml-tl-rail">${milestones
          .map((node) => {
            const isSel = opts.selectedId === node.id;
            const typeColor = getNodeTypeColor(node.type, dark);
            const typeLabel = getLocalizedTypeLabel(opts, node.type);
            const dateStr = formatFullDate(node.updatedAt);
            const takeaway = cleanTakeaway(node);
            return `<button type="button" class="ml-tl-milestone${
              isSel ? ' is-selected' : ''
            }" data-graph-select="${escapeAttr(node.id)}"><span class="ml-tl-milestone-dot" style="background:${escapeAttr(
              typeColor
            )};"></span><div class="ml-tl-milestone-head"><span class="ml-tl-milestone-title">${escapeHtml(
              node.title
            )}</span><span class="ml-tl-milestone-meta">${
              dateStr ? `${escapeHtml(dateStr)} · ` : ''
            }${escapeHtml(typeLabel)}</span></div>${
              takeaway
                ? `<p class="ml-tl-milestone-summary">${escapeHtml(takeaway)}</p>`
                : ''
            }</button>`;
          })
          .join('')}</div>`
      : `<div class="ml-graph-view-empty" style="padding:28px 0;">${escapeHtml(
          resolveText(opts, 'graph.timeline.empty')
        )}</div>`;

  return `<div class="ml-tl-stage"><div class="ml-tl-container">${dashboardHtml}${diffSectionHtml}<section class="ml-tl-section"><div class="ml-tl-section-head"><h3 class="ml-tl-section-title">${escapeHtml(
    resolveText(opts, 'graph.timeline.milestonesTitle')
  )}</h3><div class="ml-segmented" role="tablist" aria-label="Milestone filter">${filterButtons
    .map(
      (f) => `<button type="button" role="tab" aria-selected="${
        !chainsOnly && activeFilter === f.id ? 'true' : 'false'
      }" class="ml-seg-tab ${!chainsOnly && activeFilter === f.id ? 'is-active' : ''}" data-tl-filter="${
        f.id
      }">${escapeHtml(resolveText(opts, f.key))}</button>`
    )
    .join('')}</div></div>${milestonesHtml}</section></div></div>`;
}
