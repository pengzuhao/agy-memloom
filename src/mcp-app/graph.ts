/**
 * Interactive Force-Directed Knowledge Graph Engine for MemLoom (`src/mcp-app/graph.ts`).
 *
 * Pure Canvas2D + vanilla TypeScript with zero external dependencies, strict CSP safety,
 * HiDPI (`devicePixelRatio`) awareness, light/dark host theming, airy spatial topic
 * constellations with pinned pill headers, deterministic cluster-seeded force layout
 * with collision avoidance, greedy screen-space zero-overlap label placement, and
 * direct manipulation (pan, cursor-centered zoom, drag nodes, 1-hop neighborhood
 * highlighting, and smooth camera fly-to transitions).
 */

import type {
  GraphEvolutionChain,
  MemoryStatus,
  MemoryTrustLevel,
  MemoryType,
  UiLanguage,
} from '../types.js';

export type GraphCanvasNodeKind = 'memory' | 'scope' | 'tag';
export type GraphCanvasEdgeKind = 'supersedes' | 'link' | 'semantic' | 'tag' | 'scope';

export interface GraphCanvasNode {
  id: string;
  kind: GraphCanvasNodeKind;
  title: string;
  type?: MemoryType;
  scope: string;
  tags?: string[];
  status?: MemoryStatus;
  trustLevel?: MemoryTrustLevel;
  summary?: string;
  takeaway?: string;
  accessCount?: number;
  confidence?: number;
  updatedAt?: string;
  degree: number;
  cluster: string;
  clusterLabel?: string;
  memberCount?: number;
  memoryCount?: number;
  filePath?: string;
  absFilePath?: string;
  isFocus?: boolean;
  hop?: number;
  supersedes?: string;
  supersededBy?: string;
}

export interface GraphCanvasEdge {
  id?: string;
  source: string;
  target: string;
  kind: GraphCanvasEdgeKind;
  weight: number;
  directed?: boolean;
  label?: string;
}

export interface GraphCanvasCluster {
  id: string;
  label: string;
  subtitle?: string;
  colorIndex?: number;
  count: number;
  hubNodeId?: string;
  topTags?: string[];
}

export interface GraphCanvasInput {
  nodes: GraphCanvasNode[];
  edges: GraphCanvasEdge[];
  clusters?: GraphCanvasCluster[];
  evolutionChains?: GraphEvolutionChain[];
}

export interface SimNode extends GraphCanvasNode {
  x: number;
  y: number;
  vx: number;
  vy: number;
  fx: number | null;
  fy: number | null;
  radius: number;
  anchorX?: number;
  anchorY?: number;
}

export interface SimEdge extends GraphCanvasEdge {
  sourceNode: SimNode;
  targetNode: SimNode;
}

export interface GraphCamera {
  x: number; // world-space offset X in screen pixels
  y: number; // world-space offset Y in screen pixels
  scale: number;
}

export interface CircleObstacle {
  id: string;
  x: number;
  y: number;
  r: number;
}

export interface RectObstacle {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface LabelBox {
  id: string;
  x: number;
  y: number;
  altY?: number;
  width: number;
  height: number;
  priority: number;
  forceShow?: boolean;
}

export interface GraphHoverEvent {
  node: GraphCanvasNode | null;
  screenX: number;
  screenY: number;
}

export interface GraphRendererOptions {
  onSelectNode?: (node: GraphCanvasNode | null) => void;
  onDoubleClickNode?: (node: GraphCanvasNode) => void;
  onHoverNode?: (ev: GraphHoverEvent) => void;
  onZoomChange?: (scale: number) => void;
  interactive?: boolean;
  ghostMode?: boolean;
}

export interface LayoutOptions {
  iterations?: number;
  repulsion?: number;
  centerGravity?: number;
  clusterGravity?: number;
  collisionPadding?: number;
}

export const MIN_ZOOM = 0.22;
export const MAX_ZOOM = 3.4;

const GRAPH_FONT =
  '-apple-system,BlinkMacSystemFont,"SF Pro Text","PingFang SC","Hiragino Sans GB","Inter",system-ui,sans-serif';

/* ============================================================================
 * Calm, Tasteful Light & Dark Color Palettes (Matching Approved Prototype)
 * ============================================================================ */

export const CLUSTER_PALETTE_DARK = [
  '#6e8efb', // Indigo blue
  '#52b788', // Calm emerald
  '#e0826d', // Warm terracotta
  '#d4a054', // Muted ochre
  '#b98df0', // Soft lavender
  '#38bdf8', // Clear sky
  '#e27ca8', // Dusty rose
  '#5fb3b3', // Quiet teal
] as const;

export const CLUSTER_PALETTE_LIGHT = [
  '#4c6ce6',
  '#2f9668',
  '#cc624b',
  '#b58030',
  '#8f5ed4',
  '#0284c7',
  '#c44d84',
  '#2c8a8a',
] as const;

/** Convert a `#rrggbb` hex color into an `rgba(r, g, b, a)` string. */
export function hexToRgba(hex: string, alpha: number): string {
  const clean = hex.replace('#', '').trim();
  if (clean.length !== 6) return hex;
  const r = parseInt(clean.slice(0, 2), 16);
  const g = parseInt(clean.slice(2, 4), 16);
  const b = parseInt(clean.slice(4, 6), 16);
  if (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b)) return hex;
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

export function isDarkTheme(): boolean {
  if (typeof document === 'undefined') return true;
  const attr = document.documentElement.getAttribute('data-theme');
  if (attr === 'dark') return true;
  if (attr === 'light') return false;
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-color-scheme: dark)').matches
  );
}

/** Deterministic calm color for a topic cluster. */
export function getClusterColor(
  clusterId: string,
  colorIndex?: number,
  dark = isDarkTheme()
): string {
  const palette = dark ? CLUSTER_PALETTE_DARK : CLUSTER_PALETTE_LIGHT;
  const slot =
    typeof colorIndex === 'number' && Number.isFinite(colorIndex)
      ? Math.abs(Math.floor(colorIndex)) % palette.length
      : hashString(clusterId || 'default') % palette.length;
  return palette[slot] ?? palette[0];
}

export function getNodeTypeColor(type: MemoryType | undefined, dark = isDarkTheme()): string {
  const darkMap: Record<MemoryType, string> = {
    decision: '#6e8efb',
    lesson: '#e0826d',
    preference: '#52b788',
    fact: '#38bdf8',
    source: '#d4a054',
    note: '#b98df0',
    rule: '#f472b6',
    postmortem: '#fb7185',
    working: '#94a3b8',
  };
  const lightMap: Record<MemoryType, string> = {
    decision: '#4c6ce6',
    lesson: '#cc624b',
    preference: '#2f9668',
    fact: '#0284c7',
    source: '#b58030',
    note: '#8f5ed4',
    rule: '#db2777',
    postmortem: '#e11d48',
    working: '#64748b',
  };
  const map = dark ? darkMap : lightMap;
  return map[type ?? 'note'] ?? map.note;
}

interface GraphPalette {
  dark: boolean;
  bg: string;
  dotGrid: string;
  nodeColors: Record<MemoryType, string>;
  hubFill: string;
  hubStroke: string;
  nodeRing: string;
  selectRing: string;
  labelText: string;
  labelFocusText: string;
  labelDimText: string;
  labelPillBg: string;
  labelPillBorder: string;
  labelFocusBg: string;
  labelFocusBorder: string;
  clusterPillBg: string;
  clusterPillText: string;
  edgeLink: string;
  edgeHighlight: string;
  edgeCross: string;
  edgeDim: string;
  edgeSupersedes: string;
  edgeSemantic: string;
  edgeStructural: string;
}

function getGraphPalette(): GraphPalette {
  const dark = isDarkTheme();
  const cs =
    typeof document !== 'undefined' && typeof getComputedStyle === 'function'
      ? getComputedStyle(document.documentElement)
      : null;

  const readVar = (name: string, fallback: string) =>
    cs?.getPropertyValue(name).trim() || fallback;

  if (dark) {
    return {
      dark: true,
      bg: readVar('--bg1', '#141416'),
      dotGrid: 'rgba(255, 255, 255, 0.038)',
      nodeColors: {
        decision: '#6e8efb',
        lesson: '#e0826d',
        preference: '#52b788',
        fact: '#38bdf8',
        source: '#d4a054',
        note: '#b98df0',
        rule: '#f472b6',
        postmortem: '#fb7185',
        working: '#94a3b8',
      },
      hubFill: 'rgba(255, 255, 255, 0.055)',
      hubStroke: 'rgba(156, 156, 168, 0.42)',
      nodeRing: '#141416',
      selectRing: '#ffffff',
      labelText: '#d7d7df',
      labelFocusText: '#ffffff',
      labelDimText: 'rgba(156, 156, 168, 0.5)',
      labelPillBg: 'rgba(22, 22, 26, 0.9)',
      labelPillBorder: 'rgba(255, 255, 255, 0.09)',
      labelFocusBg: '#282c3d',
      labelFocusBorder: 'rgba(110, 142, 251, 0.72)',
      clusterPillBg: '#1b1b1e',
      clusterPillText: '#ececef',
      edgeLink: 'rgba(255, 255, 255, 0.17)',
      edgeHighlight: 'rgba(130, 158, 255, 0.82)',
      edgeCross: 'rgba(255, 255, 255, 0.11)',
      edgeDim: 'rgba(255, 255, 255, 0.045)',
      edgeSupersedes: 'rgba(217, 155, 67, 0.84)',
      edgeSemantic: 'rgba(110, 142, 251, 0.28)',
      edgeStructural: 'rgba(113, 113, 122, 0.2)',
    };
  }

  return {
    dark: false,
    bg: readVar('--bg1', '#ffffff'),
    dotGrid: 'rgba(24, 24, 27, 0.048)',
    nodeColors: {
      decision: '#4c6ce6',
      lesson: '#cc624b',
      preference: '#2f9668',
      fact: '#0284c7',
      source: '#b58030',
      note: '#8f5ed4',
      rule: '#db2777',
      postmortem: '#e11d48',
      working: '#64748b',
    },
    hubFill: 'rgba(24, 24, 27, 0.04)',
    hubStroke: 'rgba(113, 113, 122, 0.44)',
    nodeRing: '#ffffff',
    selectRing: '#18181b',
    labelText: '#2d2d35',
    labelFocusText: '#1d2d6b',
    labelDimText: 'rgba(88, 88, 102, 0.56)',
    labelPillBg: 'rgba(255, 255, 255, 0.93)',
    labelPillBorder: 'rgba(24, 24, 27, 0.1)',
    labelFocusBg: '#eef2ff',
    labelFocusBorder: 'rgba(76, 108, 230, 0.62)',
    clusterPillBg: '#f7f7f8',
    clusterPillText: '#18181b',
    edgeLink: 'rgba(24, 24, 27, 0.18)',
    edgeHighlight: 'rgba(76, 108, 230, 0.78)',
    edgeCross: 'rgba(24, 24, 27, 0.12)',
    edgeDim: 'rgba(24, 24, 27, 0.05)',
    edgeSupersedes: 'rgba(195, 128, 35, 0.84)',
    edgeSemantic: 'rgba(76, 108, 230, 0.28)',
    edgeStructural: 'rgba(148, 163, 184, 0.3)',
  };
}

/* ============================================================================
 * Pure Math, Geometry, Graph & Constellation Layout Helpers (Unit-Testable)
 * ============================================================================ */

/** Deterministic string hash (FNV-1a 32-bit) for repeatable spatial seeding. */
export function hashString(input: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/** Scale node radius to calm Obsidian proportions by kind, degree, and recall count. */
export function computeNodeRadius(
  degree: number,
  accessCount = 0,
  kind: GraphCanvasNodeKind = 'memory'
): number {
  const safeDeg = Math.max(0, Number.isFinite(degree) ? degree : 0);
  const safeAccess = Math.max(0, Number.isFinite(accessCount) ? accessCount : 0);
  if (kind === 'scope') {
    return Math.min(13, Math.max(8, 8 + Math.sqrt(safeDeg) * 1.1));
  }
  if (kind === 'tag') {
    return Math.min(9.5, Math.max(5.8, 5.8 + Math.sqrt(safeDeg) * 0.9));
  }
  const r = 5.2 + Math.sqrt(safeDeg) * 1.45 + Math.log1p(safeAccess) * 0.55;
  return Math.min(11.5, Math.max(5.2, r));
}

/** Convert screen-space pixel coordinates into world-space coordinates. */
export function screenToWorld(
  screenX: number,
  screenY: number,
  camera: GraphCamera
): { x: number; y: number } {
  const s = camera.scale || 1;
  return {
    x: (screenX - camera.x) / s,
    y: (screenY - camera.y) / s,
  };
}

/** Convert world-space coordinates into screen-space pixel coordinates. */
export function worldToScreen(
  worldX: number,
  worldY: number,
  camera: GraphCamera
): { x: number; y: number } {
  return {
    x: worldX * camera.scale + camera.x,
    y: worldY * camera.scale + camera.y,
  };
}

/**
 * Compute a smooth, bounded wheel zoom factor from a WheelEvent's deltaY/deltaMode/ctrlKey.
 * Returns `1` (no-op) when `deltaY` is 0 or non-finite so horizontal trackpad swipes never zoom.
 */
export function computeWheelZoomFactor(
  deltaY: number,
  deltaMode = 0,
  ctrlKey = false
): number {
  if (!Number.isFinite(deltaY) || Math.abs(deltaY) < 0.01) {
    return 1;
  }
  const normalized =
    deltaMode === 1 ? deltaY * 24 : deltaMode === 2 ? deltaY * 240 : deltaY;
  const clamped = Math.max(-140, Math.min(140, -normalized));
  const sensitivity = ctrlKey ? 0.0065 : 0.0022;
  const factor = Math.exp(clamped * sensitivity);
  return Math.max(0.75, Math.min(1.35, factor));
}

/** Zoom camera smoothly while preserving the world point beneath `(screenX, screenY)`. */
export function zoomCameraAt(
  camera: GraphCamera,
  screenX: number,
  screenY: number,
  factor: number,
  minScale = MIN_ZOOM,
  maxScale = MAX_ZOOM
): GraphCamera {
  const nextScale = Math.min(maxScale, Math.max(minScale, camera.scale * factor));
  const worldBefore = screenToWorld(screenX, screenY, camera);
  return {
    scale: nextScale,
    x: screenX - worldBefore.x * nextScale,
    y: screenY - worldBefore.y * nextScale,
  };
}

/** Compute a centered camera framing all nodes comfortably inside `(width, height)`. */
export function computeFitCamera(
  nodes: Array<{ x: number; y: number; radius?: number }>,
  width: number,
  height: number,
  padding = 56,
  rightInset = 0
): GraphCamera {
  const safeW = Math.max(120, width);
  const safeH = Math.max(120, height);
  const usableW = Math.max(120, safeW - rightInset);
  const centerX = usableW / 2;
  const centerY = safeH / 2;

  if (nodes.length === 0) {
    return { x: centerX, y: centerY, scale: 1 };
  }

  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;

  for (const n of nodes) {
    const r = (n.radius ?? 10) + 34;
    if (n.x - r < minX) minX = n.x - r;
    if (n.x + r > maxX) maxX = n.x + r;
    if (n.y - r < minY) minY = n.y - r;
    if (n.y + r > maxY) maxY = n.y + r;
  }

  // Extra top room for pinned cluster pill headers
  minY -= 26;

  const spanX = Math.max(160, maxX - minX);
  const spanY = Math.max(140, maxY - minY);
  const availW = Math.max(80, usableW - padding * 2);
  const availH = Math.max(80, safeH - padding * 2);

  const scale = Math.min(1.65, Math.max(MIN_ZOOM, Math.min(availW / spanX, availH / spanY)));
  const midX = (minX + maxX) / 2;
  const midY = (minY + maxY) / 2;

  return {
    scale,
    x: centerX - midX * scale,
    y: centerY - midY * scale + 6,
  };
}

/** Find topmost node intersecting `(worldX, worldY)` with forgiving hit padding. */
export function findNodeAtPoint<T extends { x: number; y: number; radius: number }>(
  nodes: T[],
  worldX: number,
  worldY: number,
  hitPadding = 7
): T | null {
  let best: T | null = null;
  let bestDistSq = Infinity;
  for (let i = nodes.length - 1; i >= 0; i--) {
    const n = nodes[i]!;
    const dx = worldX - n.x;
    const dy = worldY - n.y;
    const distSq = dx * dx + dy * dy;
    const hitR = n.radius + hitPadding;
    if (distSq <= hitR * hitR && distSq < bestDistSq) {
      best = n;
      bestDistSq = distSq;
    }
  }
  return best;
}

/** Build undirected adjacency map from edge list. */
export function buildAdjacencyMap(
  edges: Array<{ source: string; target: string }>
): Map<string, Set<string>> {
  const adj = new Map<string, Set<string>>();
  for (const e of edges) {
    if (e.source === e.target) continue;
    let s = adj.get(e.source);
    if (!s) {
      s = new Set();
      adj.set(e.source, s);
    }
    s.add(e.target);

    let t = adj.get(e.target);
    if (!t) {
      t = new Set();
      adj.set(e.target, t);
    }
    t.add(e.source);
  }
  return adj;
}

/** Return the set of node IDs within `depth` hops of `centerId` (inclusive). */
export function getNeighborhood(
  centerId: string,
  edges: Array<{ source: string; target: string }>,
  depth = 1
): Set<string> {
  const visited = new Set<string>([centerId]);
  if (depth <= 0) return visited;
  const adj = buildAdjacencyMap(edges);
  let frontier: string[] = [centerId];
  for (let d = 0; d < depth && frontier.length > 0; d++) {
    const nextFrontier: string[] = [];
    for (const id of frontier) {
      const neighbors = adj.get(id);
      if (!neighbors) continue;
      for (const nb of neighbors) {
        if (!visited.has(nb)) {
          visited.add(nb);
          nextFrontier.push(nb);
        }
      }
    }
    frontier = nextFrontier;
  }
  return visited;
}

/** CJK-aware label truncation so wide Chinese glyphs don't overflow label bounds. */
export function truncateLabel(text: string, maxUnits = 20): string {
  const clean = text.trim().replace(/\s+/g, ' ');
  if (!clean) return '';
  let units = 0;
  let out = '';
  for (const ch of clean) {
    const cp = ch.codePointAt(0) ?? 0;
    const isWide =
      (cp >= 0x2e80 && cp <= 0x9fff) ||
      (cp >= 0xf900 && cp <= 0xfaff) ||
      (cp >= 0xff00 && cp <= 0xffef);
    const w = isWide ? 1.8 : 1;
    if (units + w > maxUnits) {
      return `${out.trimEnd()}…`;
    }
    out += ch;
    units += w;
  }
  return out;
}

function boxHitsCircle(
  x: number,
  y: number,
  w: number,
  h: number,
  cx: number,
  cy: number,
  cr: number
): boolean {
  const nearestX = Math.max(x, Math.min(cx, x + w));
  const nearestY = Math.max(y, Math.min(cy, y + h));
  const dx = cx - nearestX;
  const dy = cy - nearestY;
  return dx * dx + dy * dy < cr * cr;
}

function rectsOverlap(a: RectObstacle, b: RectObstacle, gap = 0): boolean {
  return (
    a.x - gap < b.x + b.w &&
    a.x + a.w + gap > b.x &&
    a.y - gap < b.y + b.h &&
    a.y + a.h + gap > b.y
  );
}

/**
 * Greedy screen-space collision culling (label-vs-label AND label-vs-node circles).
 * Mutates `box.y` to `box.altY` when flipping above the node resolves a collision.
 */
export function cullOverlappingLabels(
  candidates: LabelBox[],
  gap = 4,
  obstacles: CircleObstacle[] = []
): Set<string> {
  const sorted = [...candidates].sort((a, b) => b.priority - a.priority);
  const placed: LabelBox[] = [];
  const accepted = new Set<string>();

  const collidesAt = (box: LabelBox, testY: number): boolean => {
    for (const other of placed) {
      if (
        box.x - gap < other.x + other.width &&
        box.x + box.width + gap > other.x &&
        testY - gap < other.y + other.height &&
        testY + box.height + gap > other.y
      ) {
        return true;
      }
    }
    for (const ob of obstacles) {
      if (ob.id === box.id) continue;
      if (boxHitsCircle(box.x, testY, box.width, box.height, ob.x, ob.y, ob.r + 4)) {
        return true;
      }
    }
    return false;
  };

  for (const box of sorted) {
    if (!collidesAt(box, box.y)) {
      placed.push(box);
      accepted.add(box.id);
    } else if (box.altY !== undefined && !collidesAt(box, box.altY)) {
      box.y = box.altY;
      placed.push(box);
      accepted.add(box.id);
    } else if (box.forceShow) {
      placed.push(box);
      accepted.add(box.id);
    }
  }
  return accepted;
}

/**
 * Arrange topic clusters into a clean, airy spatial constellation:
 * - 1 cluster: centered `(0, 0)`
 * - 2 clusters: balanced horizontal pair
 * - 3 clusters: balanced triangle
 * - 4 clusters: crisp 2×2 constellation grid (matching the approved prototype)
 * - 5–6 clusters: airy 3×2 grid
 * - 7+ clusters: responsive balanced multi-row grid scaled by cluster size
 */
export function computeClusterAnchors(
  clusterIds: string[],
  maxClusterSize = 8
): Map<string, { cx: number; cy: number }> {
  const map = new Map<string, { cx: number; cy: number }>();
  const count = clusterIds.length;
  if (count === 0) return map;

  const sizeBoost = Math.max(0, Math.sqrt(Math.max(1, maxClusterSize)) - 2.3);
  const cellW = Math.round(520 + sizeBoost * 74);
  const cellH = Math.round(390 + sizeBoost * 58);

  if (count === 1) {
    map.set(clusterIds[0]!, { cx: 0, cy: 0 });
    return map;
  }

  if (count === 2) {
    map.set(clusterIds[0]!, { cx: -cellW * 0.54, cy: 0 });
    map.set(clusterIds[1]!, { cx: cellW * 0.54, cy: 0 });
    return map;
  }

  if (count === 3) {
    map.set(clusterIds[0]!, { cx: 0, cy: -cellH * 0.52 });
    map.set(clusterIds[1]!, { cx: -cellW * 0.56, cy: cellH * 0.44 });
    map.set(clusterIds[2]!, { cx: cellW * 0.56, cy: cellH * 0.44 });
    return map;
  }

  if (count === 4) {
    // Signature 2x2 airy constellation grid
    const dx = cellW * 0.55;
    const dy = cellH * 0.54;
    map.set(clusterIds[0]!, { cx: -dx, cy: -dy });
    map.set(clusterIds[1]!, { cx: dx, cy: -dy });
    map.set(clusterIds[2]!, { cx: -dx, cy: dy });
    map.set(clusterIds[3]!, { cx: dx, cy: dy });
    return map;
  }

  // 5+ clusters: balanced rows (e.g. 3+2 for 5, 3+3 for 6, etc.)
  const cols = count <= 6 ? 3 : Math.ceil(Math.sqrt(count * 1.35));
  const rows = Math.ceil(count / cols);

  clusterIds.forEach((id, idx) => {
    const row = Math.floor(idx / cols);
    const col = idx % cols;
    const itemsInRow = row === rows - 1 ? count - row * cols : cols;
    const rowWidth = (itemsInRow - 1) * cellW;
    const totalHeight = (rows - 1) * cellH;
    map.set(id, {
      cx: col * cellW - rowWidth / 2,
      cy: row * cellH - totalHeight / 2,
    });
  });

  return map;
}

/**
 * Deterministic constellation-seeded initialization so clusters start cleanly separated
 * and relax rapidly without hairball tangling.
 */
export function initializeSimNodes(
  nodes: GraphCanvasNode[],
  edges: GraphCanvasEdge[]
): { simNodes: SimNode[]; simEdges: SimEdge[] } {
  const degreeMap = new Map<string, number>();
  for (const e of edges) {
    degreeMap.set(e.source, (degreeMap.get(e.source) ?? 0) + 1);
    degreeMap.set(e.target, (degreeMap.get(e.target) ?? 0) + 1);
  }

  // Group nodes deterministically by cluster, sorted stably by cluster ID
  // so adding/removing a memory in one cluster never swaps two clusters' constellation slots!
  const byCluster = new Map<string, GraphCanvasNode[]>();
  for (const n of nodes) {
    const key = n.cluster || n.scope || 'global';
    const arr = byCluster.get(key) ?? [];
    arr.push(n);
    byCluster.set(key, arr);
  }

  const clusterIds = Array.from(byCluster.keys()).sort((a, b) => a.localeCompare(b));

  let maxClusterSize = 1;
  for (const arr of byCluster.values()) {
    if (arr.length > maxClusterSize) maxClusterSize = arr.length;
  }

  const anchors = computeClusterAnchors(clusterIds, maxClusterSize);
  const simNodes: SimNode[] = [];

  for (const cid of clusterIds) {
    const members = [...(byCluster.get(cid) ?? [])];
    const anchor = anchors.get(cid) ?? { cx: 0, cy: 0 };

    // Put scope hub or highest-degree memory node near center of its constellation
    members.sort((a, b) => {
      if (a.kind === 'scope' && b.kind !== 'scope') return -1;
      if (b.kind === 'scope' && a.kind !== 'scope') return 1;
      const degA = Math.max(a.degree ?? 0, degreeMap.get(a.id) ?? 0);
      const degB = Math.max(b.degree ?? 0, degreeMap.get(b.id) ?? 0);
      if (degB !== degA) return degB - degA;
      return a.id.localeCompare(b.id);
    });

    const phaseOffset = (hashString(cid) % 360) * (Math.PI / 180);
    const ringCount = Math.max(1, members.length - 1);

    members.forEach((n, idx) => {
      const deg = Math.max(n.degree ?? 0, degreeMap.get(n.id) ?? 0);
      const radius = computeNodeRadius(deg, n.accessCount ?? 0, n.kind);

      let x = anchor.cx;
      let y = anchor.cy;

      if (idx === 0) {
        x = anchor.cx - 10;
        y = anchor.cy - 4;
      } else {
        // Multi-ring elliptical constellation when a cluster has many nodes (>10)
        const layer = Math.floor((idx - 1) / 9);
        const slotInLayer = (idx - 1) % 9;
        const countInLayer =
          layer === 0 ? Math.min(9, ringCount) : Math.min(9, ringCount - layer * 9);
        const angle =
          (slotInLayer / Math.max(1, countInLayer)) * Math.PI * 2 -
          Math.PI / 2 +
          phaseOffset * 0.25 +
          layer * 0.42;
        const jitter = ((hashString(n.id) % 100) / 100 - 0.5) * 14;
        const rx = 108 + layer * 78 + (idx % 2) * 24 + jitter;
        const ry = 74 + layer * 56 + ((idx + 1) % 2) * 20 + jitter * 0.7;
        x = anchor.cx + Math.cos(angle) * rx;
        y = anchor.cy + Math.sin(angle) * ry;
      }

      simNodes.push({
        ...n,
        degree: deg,
        cluster: cid,
        x,
        y,
        vx: 0,
        vy: 0,
        fx: null,
        fy: null,
        radius,
        anchorX: anchor.cx,
        anchorY: anchor.cy,
      });
    });
  }

  // Preserve original input order for deterministic indexing in callers/tests
  const indexById = new Map<string, number>(nodes.map((n, i) => [n.id, i]));
  simNodes.sort((a, b) => (indexById.get(a.id) ?? 0) - (indexById.get(b.id) ?? 0));

  const byId = new Map<string, SimNode>(simNodes.map((n) => [n.id, n]));
  const simEdges: SimEdge[] = [];
  for (const e of edges) {
    const s = byId.get(e.source);
    const t = byId.get(e.target);
    if (!s || !t || s.id === t.id) continue;
    simEdges.push({ ...e, sourceNode: s, targetNode: t });
  }

  return { simNodes, simEdges };
}

/** Perform one damped constellation-preserving force-directed layout step. */
export function stepForceLayout(
  nodes: SimNode[],
  edges: SimEdge[],
  alpha: number,
  options?: LayoutOptions
): void {
  const n = nodes.length;
  if (n === 0 || alpha <= 0.0001) return;

  const repulsion = options?.repulsion ?? 2900;
  const centerGravity = options?.centerGravity ?? 0.004;
  const clusterGravity = options?.clusterGravity ?? 0.036;
  const collisionPadding = options?.collisionPadding ?? 38;

  // 1. Dynamic cluster centroids (fallback when explicit anchors aren't set)
  const clusterSums = new Map<string, { sx: number; sy: number; count: number }>();
  for (const node of nodes) {
    const entry = clusterSums.get(node.cluster) ?? { sx: 0, sy: 0, count: 0 };
    entry.sx += node.x;
    entry.sy += node.y;
    entry.count += 1;
    clusterSums.set(node.cluster, entry);
  }

  // 2. Pairwise repulsion + crisp collision separation
  for (let i = 0; i < n; i++) {
    const a = nodes[i]!;
    for (let j = i + 1; j < n; j++) {
      const b = nodes[j]!;
      let dx = b.x - a.x;
      let dy = b.y - a.y;
      let distSq = dx * dx + dy * dy;
      if (distSq < 1) {
        const angle = ((hashString(a.id) ^ hashString(b.id)) % 360) * (Math.PI / 180);
        dx = Math.cos(angle);
        dy = Math.sin(angle);
        distSq = 1;
      }

      const dist = Math.sqrt(distSq);
      const sameCluster = a.cluster === b.cluster;

      if (dist < 460) {
        const repScale = sameCluster ? repulsion * 0.78 : repulsion * 1.65;
        const force = (repScale * alpha) / (distSq + 220);
        const fx = (dx / dist) * force;
        const fy = (dy / dist) * force;
        a.vx -= fx;
        a.vy -= fy;
        b.vx += fx;
        b.vy += fy;
      }

      const minDist = sameCluster
        ? a.radius + b.radius + collisionPadding
        : a.radius + b.radius + collisionPadding * 2.15;
      if (dist < minDist) {
        const push = ((minDist - dist) / dist) * 0.42;
        const px = dx * push;
        const py = dy * push;
        if (a.fx === null) {
          a.vx -= px;
          a.vy -= py;
        }
        if (b.fx === null) {
          b.vx += px;
          b.vy += py;
        }
      }
    }
  }

  // 3. Spring forces along typed edges (strong intra-cluster, gentle cross-cluster)
  for (const e of edges) {
    const a = e.sourceNode;
    const b = e.targetNode;
    const sameCluster = a.cluster === b.cluster;
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const dist = Math.sqrt(dx * dx + dy * dy) || 1;

    let targetDist = sameCluster ? 102 : 340;
    let strength = sameCluster ? 0.06 : 0.008;

    if (e.kind === 'supersedes') {
      targetDist = sameCluster ? 88 : 260;
      strength = sameCluster ? 0.16 : 0.015;
    } else if (e.kind === 'link') {
      targetDist = sameCluster ? 104 : 320;
      strength = sameCluster ? 0.11 : 0.012;
    } else if (e.kind === 'scope') {
      targetDist = 112;
      strength = sameCluster ? 0.08 : 0.01;
    } else if (e.kind === 'semantic') {
      targetDist = sameCluster ? 124 : 360;
      strength =
        (sameCluster ? 0.042 : 0.006) * Math.max(0.4, Math.min(1.2, e.weight || 0.7));
    } else if (e.kind === 'tag') {
      targetDist = sameCluster ? 118 : 360;
      strength = sameCluster ? 0.032 : 0.005;
    }

    const delta = (dist - targetDist) * strength * alpha;
    const fx = (dx / dist) * delta;
    const fy = (dy / dist) * delta;
    a.vx += fx;
    a.vy += fy;
    b.vx -= fx;
    b.vy -= fy;
  }

  // 4. Constellation anchor pull + gentle damping + velocity integration
  const damping = 0.78;
  const maxStep = 20;

  for (const node of nodes) {
    if (node.fx !== null && node.fy !== null) {
      node.x = node.fx;
      node.y = node.fy;
      node.vx = 0;
      node.vy = 0;
      continue;
    }

    if (node.anchorX !== undefined && node.anchorY !== undefined) {
      // Elliptical anchor pull keeps constellations airy horizontally and compact vertically
      node.vx += (node.anchorX - node.x) * clusterGravity * 0.85 * alpha;
      node.vy += (node.anchorY - node.y) * clusterGravity * 1.05 * alpha;
    } else {
      const cl = clusterSums.get(node.cluster);
      if (cl && cl.count > 1) {
        const cx = cl.sx / cl.count;
        const cy = cl.sy / cl.count;
        node.vx += (cx - node.x) * clusterGravity * alpha;
        node.vy += (cy - node.y) * clusterGravity * alpha;
      }
      node.vx += -node.x * centerGravity * alpha;
      node.vy += -node.y * centerGravity * alpha;
    }

    node.vx *= damping;
    node.vy *= damping;

    const speed = Math.sqrt(node.vx * node.vx + node.vy * node.vy);
    if (speed > maxStep) {
      node.vx = (node.vx / speed) * maxStep;
      node.vy = (node.vy / speed) * maxStep;
    }

    node.x += node.vx;
    node.y += node.vy;
  }
}

/** Pure synchronous force-directed layout helper (great for warmup and unit tests). */
export function layoutGraph(
  nodes: GraphCanvasNode[],
  edges: GraphCanvasEdge[],
  options?: LayoutOptions
): { simNodes: SimNode[]; simEdges: SimEdge[] } {
  const { simNodes, simEdges } = initializeSimNodes(nodes, edges);
  const iterations = options?.iterations ?? 75;
  let alpha = 1.0;
  const decay = Math.pow(0.03, 1 / Math.max(1, iterations));

  for (let i = 0; i < iterations; i++) {
    stepForceLayout(simNodes, simEdges, alpha, options);
    alpha *= decay;
  }
  return { simNodes, simEdges };
}

/* ============================================================================
 * Rich 4-Cluster Sample Constellation for Empty Vault / Interactive Preview
 * ============================================================================ */

export function createSampleGraphData(lang: UiLanguage): GraphCanvasInput {
  const zh = lang === 'zh';

  const clusters: GraphCanvasCluster[] = [
    {
      id: 'topic:memloom',
      label: zh ? 'MemLoom 知识库' : 'MemLoom Vault',
      subtitle: zh ? '图谱交互、热重启、降噪与混合检索' : 'Graph UX, atomic restart & hybrid search',
      colorIndex: 0,
      count: 4,
      topTags: ['mcp', 'sqlite', 'graph'],
    },
    {
      id: 'topic:macos',
      label: zh ? 'macOS 工具与音频' : 'macOS & Audio',
      subtitle: zh ? 'CoreAudio、虚拟声卡与本地转写' : 'CoreAudio, virtual audio & Whisper',
      colorIndex: 1,
      count: 4,
      topTags: ['macos', 'audio', 'whisper'],
    },
    {
      id: 'topic:k8s',
      label: zh ? 'K8s 与线上排障' : 'K8s & Ops',
      subtitle: zh ? '容器内存、CoreDNS 与网关 502 排障' : 'Containers, CoreDNS & Ingress 502',
      colorIndex: 2,
      count: 4,
      topTags: ['k8s', 'nginx', 'dns'],
    },
    {
      id: 'topic:eng',
      label: zh ? '个人工程规范' : 'Engineering Craft',
      subtitle: zh ? '设计克制感、契约测试与幂等脚本' : 'Calm design, contract tests & locking',
      colorIndex: 3,
      count: 4,
      topTags: ['ux', 'testing', 'git'],
    },
  ];

  const cLabel = (idx: number) => clusters[idx]!.label;
  const cId = (idx: number) => clusters[idx]!.id;

  const nodes: GraphCanvasNode[] = [
    // Cluster 0: MemLoom
    {
      id: 'demo-m01',
      kind: 'memory',
      title: zh ? 'MCP 热重启采用原子切换与健康回滚' : 'Atomic MCP Restart with Health Rollback',
      type: 'decision',
      scope: 'project:memloom',
      tags: ['mcp', 'restart'],
      status: 'active',
      trustLevel: 'verified',
      takeaway: zh
        ? '新子进程探活通过再接管句柄，失败自动回滚旧实例避免断连。'
        : 'Probe new worker before swapping handles; auto-rollback on failure.',
      summary: zh
        ? '新子进程探活通过再接管句柄，失败自动回滚旧实例避免断连。'
        : 'Probe new worker before swapping handles; auto-rollback on failure.',
      accessCount: 9,
      degree: 3,
      cluster: cId(0),
      clusterLabel: cLabel(0),
      updatedAt: '2026-12-22T10:00:00Z',
      supersedes: 'demo-m02',
    },
    {
      id: 'demo-m02',
      kind: 'memory',
      title: zh ? '早期 kill -9 重启 MCP 导致会话断连' : 'Legacy: kill -9 MCP Restart Dropped Sessions',
      type: 'lesson',
      scope: 'project:memloom',
      tags: ['mcp'],
      status: 'superseded',
      trustLevel: 'verified',
      takeaway: zh
        ? '强杀进程会导致进行中的工具调用直接报错，已被原子切换替代。'
        : 'Force-killing dropped active tool calls; superseded by atomic swap.',
      summary: zh
        ? '强杀进程会导致进行中的工具调用直接报错，已被原子切换替代。'
        : 'Force-killing dropped active tool calls; superseded by atomic swap.',
      accessCount: 3,
      degree: 1,
      cluster: cId(0),
      clusterLabel: cLabel(0),
      updatedAt: '2026-12-08T09:00:00Z',
      supersededBy: 'demo-m01',
    },
    {
      id: 'demo-m03',
      kind: 'memory',
      title: zh ? 'SQLite FTS5 + 向量混合检索权重 0.4/0.6' : 'Hybrid FTS5 + Vector Weights 0.4 / 0.6',
      type: 'fact',
      scope: 'project:memloom',
      tags: ['sqlite', 'search'],
      status: 'active',
      trustLevel: 'verified',
      takeaway: zh
        ? '精确报错码靠 FTS5 命中，中英语义概念靠本地向量召回。'
        : 'Exact identifiers via FTS5 combined with bilingual semantic recall.',
      summary: zh
        ? '精确报错码靠 FTS5 命中，中英语义概念靠本地向量召回。'
        : 'Exact identifiers via FTS5 combined with bilingual semantic recall.',
      accessCount: 7,
      degree: 3,
      cluster: cId(0),
      clusterLabel: cLabel(0),
      updatedAt: '2026-12-19T14:20:00Z',
    },
    {
      id: 'demo-m04',
      kind: 'memory',
      title: zh ? '图谱按主题星团聚类并配四种视角' : 'Topic Constellation Graph with 4 View Modes',
      type: 'decision',
      scope: 'project:memloom',
      tags: ['graph', 'ux'],
      status: 'active',
      trustLevel: 'verified',
      takeaway: zh
        ? '自动主题星团消除全局大球拥挤，配合脑图、看板与时间轴。'
        : 'Auto topic constellations + mindmap, topic board, and timeline.',
      summary: zh
        ? '自动主题星团消除全局大球拥挤，配合脑图、看板与时间轴。'
        : 'Auto topic constellations + mindmap, topic board, and timeline.',
      accessCount: 8,
      degree: 3,
      cluster: cId(0),
      clusterLabel: cLabel(0),
      updatedAt: '2026-12-23T08:30:00Z',
    },

    // Cluster 1: macOS & Audio
    {
      id: 'demo-m05',
      kind: 'memory',
      title: zh ? 'Whisper 本地转写改用 Metal large-v3-turbo' : 'Whisper Local Metal large-v3-turbo',
      type: 'decision',
      scope: 'macos',
      tags: ['whisper', 'macos'],
      status: 'active',
      trustLevel: 'verified',
      takeaway: zh
        ? 'M 系列芯片速度提升 3 倍，中英混读技术术语准确率显著提高。'
        : '3x faster on Apple Silicon with high ZH/EN technical term accuracy.',
      summary: zh
        ? 'M 系列芯片速度提升 3 倍，中英混读技术术语准确率显著提高。'
        : '3x faster on Apple Silicon with high ZH/EN technical term accuracy.',
      accessCount: 6,
      degree: 3,
      cluster: cId(1),
      clusterLabel: cLabel(1),
      updatedAt: '2026-12-21T16:15:00Z',
      supersedes: 'demo-m06',
    },
    {
      id: 'demo-m06',
      kind: 'memory',
      title: zh ? '早期 Whisper medium 中英混读误差偏高' : 'Legacy: Whisper medium Mixed-Language Errors',
      type: 'lesson',
      scope: 'macos',
      tags: ['whisper'],
      status: 'superseded',
      trustLevel: 'verified',
      takeaway: zh
        ? '英文运维词常被误译为谐音汉字，现已升级 large-v3-turbo。'
        : 'Misheard English ops terms; superseded by large-v3-turbo.',
      summary: zh
        ? '英文运维词常被误译为谐音汉字，现已升级 large-v3-turbo。'
        : 'Misheard English ops terms; superseded by large-v3-turbo.',
      accessCount: 2,
      degree: 1,
      cluster: cId(1),
      clusterLabel: cLabel(1),
      updatedAt: '2026-12-03T11:00:00Z',
      supersededBy: 'demo-m05',
    },
    {
      id: 'demo-m07',
      kind: 'memory',
      title: zh ? 'CoreAudio 聚合设备采样率统一锁定 48kHz' : 'Lock CoreAudio Aggregate Device Sample Rate to 48kHz',
      type: 'lesson',
      scope: 'macos',
      tags: ['audio', 'macos'],
      status: 'active',
      trustLevel: 'verified',
      takeaway: zh
        ? '统一主从设备采样率并仅在从设备开漂移校正，消除爆音。'
        : 'Match sample rates across devices and enable drift correction on sub-devices.',
      summary: zh
        ? '统一主从设备采样率并仅在从设备开漂移校正，消除爆音。'
        : 'Match sample rates across devices and enable drift correction on sub-devices.',
      accessCount: 5,
      degree: 2,
      cluster: cId(1),
      clusterLabel: cLabel(1),
      updatedAt: '2026-12-20T12:00:00Z',
    },
    {
      id: 'demo-m08',
      kind: 'memory',
      title: zh ? 'Raycast 剪贴板历史屏蔽密码管理器' : 'Exclude Password Managers from Raycast History',
      type: 'preference',
      scope: 'macos',
      tags: ['macos', 'security'],
      status: 'active',
      trustLevel: 'verified',
      takeaway: zh
        ? '防止复制的 API Token 与一次性密码进入本地剪贴板历史。'
        : 'Prevent copied API tokens and OTPs from lingering in clipboard history.',
      summary: zh
        ? '防止复制的 API Token 与一次性密码进入本地剪贴板历史。'
        : 'Prevent copied API tokens and OTPs from lingering in clipboard history.',
      accessCount: 4,
      degree: 2,
      cluster: cId(1),
      clusterLabel: cLabel(1),
      updatedAt: '2026-12-14T18:30:00Z',
    },

    // Cluster 2: K8s & Ops
    {
      id: 'demo-m09',
      kind: 'memory',
      title: zh ? 'Ingress keepalive_requests 调至 1000 消除 502' : 'Tune Ingress keepalive_requests=1000 to Fix 502',
      type: 'decision',
      scope: 'ops',
      tags: ['k8s', 'nginx'],
      status: 'active',
      trustLevel: 'verified',
      takeaway: zh
        ? '对齐上游 IdleTimeout 大于网关超时，根治并发连接复用 502。'
        : 'Keep upstream IdleTimeout higher than Nginx keepalive to eliminate 502s.',
      summary: zh
        ? '对齐上游 IdleTimeout 大于网关超时，根治并发连接复用 502。'
        : 'Keep upstream IdleTimeout higher than Nginx keepalive to eliminate 502s.',
      accessCount: 8,
      degree: 3,
      cluster: cId(2),
      clusterLabel: cLabel(2),
      updatedAt: '2026-12-21T09:40:00Z',
      supersedes: 'demo-m10',
    },
    {
      id: 'demo-m10',
      kind: 'memory',
      title: zh ? '早期调大 proxy_read_timeout 未根治偶发 502' : 'Legacy: Raising proxy_read_timeout Did Not Fix 502',
      type: 'lesson',
      scope: 'ops',
      tags: ['nginx'],
      status: 'superseded',
      trustLevel: 'verified',
      takeaway: zh
        ? '502 来自连接复用竞态而非慢响应，已被 keepalive 对齐方案替代。'
        : '502 came from idle-FIN race, not slow responses; superseded by keepalive tuning.',
      summary: zh
        ? '502 来自连接复用竞态而非慢响应，已被 keepalive 对齐方案替代。'
        : '502 came from idle-FIN race, not slow responses; superseded by keepalive tuning.',
      accessCount: 2,
      degree: 1,
      cluster: cId(2),
      clusterLabel: cLabel(2),
      updatedAt: '2026-12-05T15:00:00Z',
      supersededBy: 'demo-m09',
    },
    {
      id: 'demo-m11',
      kind: 'memory',
      title: zh ? 'CoreDNS ndots:5 高并发外网域名显式加尾点' : 'Add Trailing Dot for External FQDNs under ndots:5',
      type: 'lesson',
      scope: 'ops',
      tags: ['k8s', 'dns'],
      status: 'active',
      trustLevel: 'verified',
      takeaway: zh
        ? '跳过 4 次无效集群搜索域查询，显著降低 DNS P99 延迟。'
        : 'Skip 4 redundant search-domain lookups to cut DNS P99 latency.',
      summary: zh
        ? '跳过 4 次无效集群搜索域查询，显著降低 DNS P99 延迟。'
        : 'Skip 4 redundant search-domain lookups to cut DNS P99 latency.',
      accessCount: 7,
      degree: 2,
      cluster: cId(2),
      clusterLabel: cLabel(2),
      updatedAt: '2026-12-18T11:10:00Z',
    },
    {
      id: 'demo-m12',
      kind: 'memory',
      title: zh ? 'Go 容器设置 GOMEMLIMIT 为 cgroup 限额 85%' : 'Set Go GOMEMLIMIT to 85% of Container Limit',
      type: 'source',
      scope: 'ops',
      tags: ['k8s', 'go'],
      status: 'active',
      trustLevel: 'verified',
      takeaway: zh
        ? '让 GC 感知硬上限提前回收，避免流量尖峰触发 OOMKilled。'
        : 'Let Go GC react before hitting cgroup hard limits and OOMKilled.',
      summary: zh
        ? '让 GC 感知硬上限提前回收，避免流量尖峰触发 OOMKilled。'
        : 'Let Go GC react before hitting cgroup hard limits and OOMKilled.',
      accessCount: 6,
      degree: 2,
      cluster: cId(2),
      clusterLabel: cLabel(2),
      updatedAt: '2026-12-16T08:50:00Z',
    },

    // Cluster 3: Engineering Craft
    {
      id: 'demo-m13',
      kind: 'memory',
      title: zh ? '长耗时脚本默认加 flock 文件锁与原子写盘' : 'Guard Cron Scripts with flock & Atomic Rename',
      type: 'decision',
      scope: 'global',
      tags: ['ops', 'reliability'],
      status: 'active',
      trustLevel: 'verified',
      takeaway: zh
        ? '先抢非阻塞互斥锁并临时文件原子 mv，防止并发写坏状态。'
        : 'Use non-blocking flock plus temp-file rename to avoid corrupted state.',
      summary: zh
        ? '先抢非阻塞互斥锁并临时文件原子 mv，防止并发写坏状态。'
        : 'Use non-blocking flock plus temp-file rename to avoid corrupted state.',
      accessCount: 5,
      degree: 3,
      cluster: cId(3),
      clusterLabel: cLabel(3),
      updatedAt: '2026-12-20T17:45:00Z',
      supersedes: 'demo-m14',
    },
    {
      id: 'demo-m14',
      kind: 'memory',
      title: zh ? '早期无锁 cron 脚本并发写坏索引 JSON' : 'Legacy: Lockless Cron Corrupted Index JSON',
      type: 'lesson',
      scope: 'global',
      tags: ['reliability'],
      status: 'superseded',
      trustLevel: 'verified',
      takeaway: zh
        ? '前一次同步超时与下一次重叠导致截断，现已改为 flock + 原子写。'
        : 'Overlapping cron runs truncated state JSON; superseded by flock.',
      summary: zh
        ? '前一次同步超时与下一次重叠导致截断，现已改为 flock + 原子写。'
        : 'Overlapping cron runs truncated state JSON; superseded by flock.',
      accessCount: 2,
      degree: 1,
      cluster: cId(3),
      clusterLabel: cLabel(3),
      updatedAt: '2026-12-01T10:20:00Z',
      supersededBy: 'demo-m13',
    },
    {
      id: 'demo-m15',
      kind: 'memory',
      title: zh ? '大型 UI 改版先出可点击原型再动业务代码' : 'Prototype Clickable UI Before Refactoring App',
      type: 'preference',
      scope: 'global',
      tags: ['ux', 'process'],
      status: 'active',
      trustLevel: 'verified',
      takeaway: zh
        ? '先在真实数据密度下验证交互与留白，确认方向再落工程代码。'
        : 'Validate density and flow with realistic data before coding.',
      summary: zh
        ? '先在真实数据密度下验证交互与留白，确认方向再落工程代码。'
        : 'Validate density and flow with realistic data before coding.',
      accessCount: 7,
      degree: 3,
      cluster: cId(3),
      clusterLabel: cLabel(3),
      updatedAt: '2026-12-23T07:15:00Z',
    },
    {
      id: 'demo-m16',
      kind: 'memory',
      title: zh ? '工具页保持克制极简，禁用重度渐变与光晕' : 'Calm Minimal Tool UI: No Heavy Gradients or Glow',
      type: 'note',
      scope: 'global',
      tags: ['ux', 'style'],
      status: 'active',
      trustLevel: 'verified',
      takeaway: zh
        ? '中性底色、1px 细边框与充足留白，适合长时间安静阅读。'
        : 'Neutral canvas, hairline borders, and generous whitespace for focus.',
      summary: zh
        ? '中性底色、1px 细边框与充足留白，适合长时间安静阅读。'
        : 'Neutral canvas, hairline borders, and generous whitespace for focus.',
      accessCount: 6,
      degree: 2,
      cluster: cId(3),
      clusterLabel: cLabel(3),
      updatedAt: '2026-12-17T13:00:00Z',
    },
  ];

  const edges: GraphCanvasEdge[] = [
    // Evolution chains (supersedes: newer -> older)
    { source: 'demo-m01', target: 'demo-m02', kind: 'supersedes', weight: 1, directed: true },
    { source: 'demo-m05', target: 'demo-m06', kind: 'supersedes', weight: 1, directed: true },
    { source: 'demo-m09', target: 'demo-m10', kind: 'supersedes', weight: 1, directed: true },
    { source: 'demo-m13', target: 'demo-m14', kind: 'supersedes', weight: 1, directed: true },

    // Intra-cluster links
    { source: 'demo-m01', target: 'demo-m03', kind: 'link', weight: 0.88 },
    { source: 'demo-m03', target: 'demo-m04', kind: 'link', weight: 0.9 },
    { source: 'demo-m05', target: 'demo-m07', kind: 'link', weight: 0.86 },
    { source: 'demo-m07', target: 'demo-m08', kind: 'semantic', weight: 0.68 },
    { source: 'demo-m09', target: 'demo-m11', kind: 'link', weight: 0.85 },
    { source: 'demo-m11', target: 'demo-m12', kind: 'link', weight: 0.84 },
    { source: 'demo-m13', target: 'demo-m15', kind: 'link', weight: 0.82 },
    { source: 'demo-m15', target: 'demo-m16', kind: 'link', weight: 0.92 },

    // Sparse meaningful cross-cluster bridges
    { source: 'demo-m15', target: 'demo-m04', kind: 'semantic', weight: 0.78 },
    { source: 'demo-m16', target: 'demo-m04', kind: 'semantic', weight: 0.74 },
    { source: 'demo-m01', target: 'demo-m13', kind: 'semantic', weight: 0.71 },
    { source: 'demo-m03', target: 'demo-m12', kind: 'semantic', weight: 0.62 },
  ];

  const evolutionChains: GraphEvolutionChain[] = [
    {
      fromId: 'demo-m02',
      fromTitle: nodes[1]!.title,
      toId: 'demo-m01',
      toTitle: nodes[0]!.title,
      cluster: cId(0),
      clusterLabel: cLabel(0),
      date: '2026-12-22',
    },
    {
      fromId: 'demo-m06',
      fromTitle: nodes[5]!.title,
      toId: 'demo-m05',
      toTitle: nodes[4]!.title,
      cluster: cId(1),
      clusterLabel: cLabel(1),
      date: '2026-12-21',
    },
    {
      fromId: 'demo-m10',
      fromTitle: nodes[9]!.title,
      toId: 'demo-m09',
      toTitle: nodes[8]!.title,
      cluster: cId(2),
      clusterLabel: cLabel(2),
      date: '2026-12-21',
    },
    {
      fromId: 'demo-m14',
      fromTitle: nodes[13]!.title,
      toId: 'demo-m13',
      toTitle: nodes[12]!.title,
      cluster: cId(3),
      clusterLabel: cLabel(3),
      date: '2026-12-20',
    },
  ];

  return { nodes, edges, clusters, evolutionChains };
}

/* ============================================================================
 * Interactive Canvas2D Knowledge Graph Controller (Mode 1 — 星团关系网)
 * ============================================================================ */

export class KnowledgeGraphView {
  private canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D;
  private options: GraphRendererOptions;

  private simNodes: SimNode[] = [];
  private simEdges: SimEdge[] = [];
  private clustersMeta = new Map<string, GraphCanvasCluster>();
  private clusterOrder: string[] = [];
  private prevClusterAnchors = new Map<string, { cx: number; cy: number }>();
  private adjacency = new Map<string, Set<string>>();

  private camera: GraphCamera = { x: 0, y: 0, scale: 1 };
  private targetCamera: GraphCamera | null = null;
  private width = 600;
  private height = 400;
  private dpr = 1;
  private rightInset = 0;

  private alpha = 0;
  private rafId: number | null = null;
  private destroyed = false;

  // Interactive & display state
  private hoveredNode: SimNode | null = null;
  private selectedId: string | null = null;
  private searchQuery = '';
  private topicFilter: string | null = null;
  private visibleEdgeKinds = new Set<GraphCanvasEdgeKind>([
    'supersedes',
    'link',
    'semantic',
    'scope',
    'tag',
  ]);
  private showEdges = true;
  private showCrossEdges = true;
  private showLabels = true;
  private showAllLabels = false;

  // Pointer drag state
  private pointerDown = false;
  private draggingNode: SimNode | null = null;
  private panning = false;
  private lastScreenX = 0;
  private lastScreenY = 0;
  private movedDistance = 0;
  private lastClickTime = 0;
  private lastClickNodeId: string | null = null;

  private resizeObserver: ResizeObserver | null = null;

  constructor(canvas: HTMLCanvasElement, options: GraphRendererOptions = {}) {
    this.canvas = canvas;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      throw new Error('Could not acquire 2D canvas context');
    }
    this.ctx = ctx;
    this.options = options;

    this.resize();
    if (typeof ResizeObserver !== 'undefined' && canvas.parentElement) {
      this.resizeObserver = new ResizeObserver(() => {
        this.resize();
        this.requestFrame();
      });
      this.resizeObserver.observe(canvas.parentElement);
    }

    if (options.interactive !== false) {
      this.attachPointerListeners();
    }
  }

  public setData(
    input: GraphCanvasInput,
    opts?: { preservePositions?: boolean; autoFit?: boolean }
  ): void {
    const prevPositions = new Map<string, { x: number; y: number; cluster: string }>();
    if (opts?.preservePositions) {
      for (const n of this.simNodes) {
        prevPositions.set(n.id, { x: n.x, y: n.y, cluster: n.cluster });
      }
    }

    // Index cluster metadata (preserving backend order and colorIndex slots)
    this.clustersMeta.clear();
    this.clusterOrder = [];
    if (input.clusters) {
      input.clusters.forEach((c, idx) => {
        this.clustersMeta.set(c.id, {
          ...c,
          colorIndex: c.colorIndex ?? idx,
        });
        this.clusterOrder.push(c.id);
      });
    }
    for (const n of input.nodes) {
      const cid = n.cluster || n.scope || 'global';
      if (!this.clustersMeta.has(cid)) {
        this.clustersMeta.set(cid, {
          id: cid,
          label: n.clusterLabel || cid,
          colorIndex: this.clusterOrder.length,
          count: 0,
        });
        this.clusterOrder.push(cid);
      }
    }

    const { simNodes, simEdges } = initializeSimNodes(input.nodes, input.edges);

    // Build current cluster -> anchor map to detect whether constellation topology shifted
    const nextClusterAnchors = new Map<string, { cx: number; cy: number }>();
    for (const n of simNodes) {
      if (
        !nextClusterAnchors.has(n.cluster) &&
        n.anchorX !== undefined &&
        n.anchorY !== undefined
      ) {
        nextClusterAnchors.set(n.cluster, { cx: n.anchorX, cy: n.anchorY });
      }
    }

    let topologyShifted = nextClusterAnchors.size !== this.prevClusterAnchors.size;
    if (!topologyShifted) {
      for (const [cid, anchor] of nextClusterAnchors) {
        const prevAnchor = this.prevClusterAnchors.get(cid);
        if (
          !prevAnchor ||
          Math.hypot(anchor.cx - prevAnchor.cx, anchor.cy - prevAnchor.cy) > 24
        ) {
          topologyShifted = true;
          break;
        }
      }
    }

    const canPreserve = Boolean(opts?.preservePositions) && prevPositions.size > 0 && !topologyShifted;
    if (canPreserve) {
      for (const n of simNodes) {
        const prev = prevPositions.get(n.id);
        if (prev && prev.cluster === n.cluster) {
          n.x = prev.x;
          n.y = prev.y;
        }
      }
    }

    this.prevClusterAnchors = nextClusterAnchors;
    this.simNodes = simNodes;
    this.simEdges = simEdges;
    this.adjacency = buildAdjacencyMap(input.edges);

    // Pre-warm layout synchronously so first paint (and updates) are crisp and settled
    const warmupTicks = canPreserve ? 40 : 80;
    let a = canPreserve ? 0.52 : 1.0;
    const decay = Math.pow(0.035, 1 / Math.max(1, warmupTicks));
    for (let i = 0; i < warmupTicks; i++) {
      stepForceLayout(this.simNodes, this.simEdges, a);
      a *= decay;
    }

    this.alpha = this.options.ghostMode ? 0.03 : 0.08;
    this.hoveredNode = null;

    if (opts?.autoFit !== false || topologyShifted) {
      const pool = this.getFilteredNodes();
      this.camera = computeFitCamera(
        pool.length > 0 ? pool : this.simNodes,
        this.width,
        this.height,
        this.options.ghostMode ? 52 : 76,
        this.rightInset
      );
      this.targetCamera = null;
      this.options.onZoomChange?.(this.camera.scale);
    }

    this.requestFrame();
  }

  public setSelectedNode(id: string | null): void {
    this.selectedId = id;
    this.requestFrame();
  }

  public setRightInset(px: number): void {
    if (this.rightInset === px) return;
    this.rightInset = px;
    this.requestFrame();
  }

  public setSearchHighlight(query: string): void {
    this.searchQuery = query.trim().toLowerCase();
    this.requestFrame();
  }

  public setTopicFilter(clusterId: string | null, autoFit = false): void {
    const normalized = !clusterId || clusterId === 'all' ? null : clusterId;
    if (this.topicFilter === normalized && !autoFit) return;
    this.topicFilter = normalized;
    if (autoFit) {
      this.fitToView(true);
    } else {
      this.requestFrame();
    }
  }

  public setVisibleEdgeKinds(kinds: Set<GraphCanvasEdgeKind>): void {
    this.visibleEdgeKinds = new Set(kinds);
    this.requestFrame();
  }

  public setShowEdges(show: boolean): void {
    this.showEdges = show;
    this.requestFrame();
  }

  public setShowCrossEdges(show: boolean): void {
    this.showCrossEdges = show;
    this.requestFrame();
  }

  public setShowLabels(show: boolean): void {
    this.showLabels = show;
    this.requestFrame();
  }

  public setShowAllLabels(show: boolean): void {
    this.showAllLabels = show;
    this.requestFrame();
  }

  public setGhostMode(ghost: boolean): void {
    this.options.ghostMode = ghost;
    this.options.interactive = !ghost;
    this.canvas.style.pointerEvents = ghost ? 'none' : 'auto';
    this.requestFrame();
  }

  public reheatLayout(): void {
    for (const n of this.simNodes) {
      n.fx = null;
      n.fy = null;
    }
    this.alpha = 0.68;
    this.fitToView(true);
    this.requestFrame();
  }

  public getNodes(): SimNode[] {
    return this.simNodes;
  }

  public getEdges(): SimEdge[] {
    return this.simEdges;
  }

  public zoomIn(): void {
    this.zoomCentered(1.22);
  }

  public zoomOut(): void {
    this.zoomCentered(0.82);
  }

  public fitToView(animate = true): void {
    const pool = this.getFilteredNodes();
    const next = computeFitCamera(
      pool.length > 0 ? pool : this.simNodes,
      this.width,
      this.height,
      76,
      this.rightInset
    );
    if (animate) {
      this.targetCamera = next;
    } else {
      this.camera = next;
      this.targetCamera = null;
      this.options.onZoomChange?.(this.camera.scale);
    }
    this.requestFrame();
  }

  /** Smoothly fly the camera to center on a node (respecting inspector drawer inset). */
  public focusNode(id: string, targetScale?: number): boolean {
    const node = this.simNodes.find((n) => n.id === id);
    if (!node) return false;
    const scale = targetScale
      ? Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, targetScale))
      : Math.max(this.camera.scale, 1.08);
    const usableW = Math.max(140, this.width - this.rightInset);
    this.selectedId = id;
    this.targetCamera = {
      scale,
      x: usableW / 2 - node.x * scale,
      y: this.height / 2 - node.y * scale,
    };
    this.requestFrame();
    return true;
  }

  public centerOnNode(id: string, targetScale?: number): boolean {
    return this.focusNode(id, targetScale);
  }

  public getScale(): number {
    return this.camera.scale;
  }

  public resize(): void {
    const parent = this.canvas.parentElement;
    const rect = parent ? parent.getBoundingClientRect() : this.canvas.getBoundingClientRect();
    const w = Math.max(200, Math.floor(rect.width || 600));
    const h = Math.max(200, Math.floor(rect.height || 400));
    this.dpr = Math.min(2, window.devicePixelRatio || 1);

    const prevW = this.width;
    const prevH = this.height;
    this.width = w;
    this.height = h;

    this.canvas.width = Math.floor(w * this.dpr);
    this.canvas.height = Math.floor(h * this.dpr);
    this.canvas.style.width = `${w}px`;
    this.canvas.style.height = `${h}px`;

    if (prevW > 0 && prevH > 0 && (prevW !== w || prevH !== h)) {
      this.camera.x += (w - prevW) / 2;
      this.camera.y += (h - prevH) / 2;
    }
  }

  public destroy(): void {
    this.destroyed = true;
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    this.detachPointerListeners();
  }

  /* ------------------------------------------------------------------------
   * Pointer / Wheel Interactions
   * ------------------------------------------------------------------------ */

  private onPointerDown = (ev: PointerEvent): void => {
    if (ev.button !== 0) return;
    const rect = this.canvas.getBoundingClientRect();
    const sx = ev.clientX - rect.left;
    const sy = ev.clientY - rect.top;
    const world = screenToWorld(sx, sy, this.camera);
    const hit = findNodeAtPoint(
      this.getVisibleInteractiveNodes(),
      world.x,
      world.y,
      8 / Math.max(0.5, this.camera.scale)
    );

    this.pointerDown = true;
    this.targetCamera = null;
    this.lastScreenX = sx;
    this.lastScreenY = sy;
    this.movedDistance = 0;

    if (hit) {
      this.draggingNode = hit;
      hit.fx = hit.x;
      hit.fy = hit.y;
      this.panning = false;
      this.canvas.style.cursor = 'grabbing';
    } else {
      this.draggingNode = null;
      this.panning = true;
      this.canvas.style.cursor = 'grabbing';
    }
    try {
      this.canvas.setPointerCapture(ev.pointerId);
    } catch {
      // ignore synthetic events
    }
  };

  private onPointerMove = (ev: PointerEvent): void => {
    const rect = this.canvas.getBoundingClientRect();
    const sx = ev.clientX - rect.left;
    const sy = ev.clientY - rect.top;

    if (this.pointerDown) {
      const dx = sx - this.lastScreenX;
      const dy = sy - this.lastScreenY;
      this.movedDistance += Math.hypot(dx, dy);
      this.lastScreenX = sx;
      this.lastScreenY = sy;

      if (this.draggingNode) {
        const world = screenToWorld(sx, sy, this.camera);
        this.draggingNode.fx = world.x;
        this.draggingNode.fy = world.y;
        this.draggingNode.x = world.x;
        this.draggingNode.y = world.y;
        if (this.movedDistance > 3) {
          this.alpha = Math.max(this.alpha, 0.16);
        }
        this.requestFrame();
      } else if (this.panning) {
        this.camera.x += dx;
        this.camera.y += dy;
        this.requestFrame();
      }
      return;
    }

    const world = screenToWorld(sx, sy, this.camera);
    const hit = findNodeAtPoint(
      this.getVisibleInteractiveNodes(),
      world.x,
      world.y,
      8 / Math.max(0.5, this.camera.scale)
    );
    if (hit !== this.hoveredNode) {
      this.hoveredNode = hit;
      this.canvas.style.cursor = hit ? 'pointer' : 'grab';
      this.options.onHoverNode?.({ node: hit, screenX: sx, screenY: sy });
      this.requestFrame();
    } else if (hit) {
      this.options.onHoverNode?.({ node: hit, screenX: sx, screenY: sy });
    }
  };

  private onPointerUp = (ev: PointerEvent): void => {
    if (!this.pointerDown) return;
    const wasClick = this.movedDistance < 5;
    const clickedNode = this.draggingNode;

    if (this.draggingNode) {
      this.draggingNode.fx = null;
      this.draggingNode.fy = null;
      this.draggingNode = null;
    }
    this.pointerDown = false;
    this.panning = false;
    this.canvas.style.cursor = this.hoveredNode ? 'pointer' : 'grab';

    try {
      this.canvas.releasePointerCapture(ev.pointerId);
    } catch {
      // ignore
    }

    if (wasClick) {
      const now = Date.now();
      if (clickedNode) {
        const isDbl =
          this.lastClickNodeId === clickedNode.id && now - this.lastClickTime < 340;
        this.lastClickNodeId = clickedNode.id;
        this.lastClickTime = now;
        if (isDbl) {
          this.options.onDoubleClickNode?.(clickedNode);
        } else {
          this.selectedId = clickedNode.id;
          this.options.onSelectNode?.(clickedNode);
          this.requestFrame();
        }
      } else {
        this.selectedId = null;
        this.options.onSelectNode?.(null);
        this.requestFrame();
      }
    }
  };

  private onPointerLeave = (): void => {
    if (!this.pointerDown && this.hoveredNode) {
      this.hoveredNode = null;
      this.options.onHoverNode?.({ node: null, screenX: 0, screenY: 0 });
      this.requestFrame();
    }
  };

  private onWheel = (ev: WheelEvent): void => {
    const factor = computeWheelZoomFactor(ev.deltaY, ev.deltaMode, ev.ctrlKey);
    if (factor === 1) return;
    ev.preventDefault();
    const rect = this.canvas.getBoundingClientRect();
    const sx = ev.clientX - rect.left;
    const sy = ev.clientY - rect.top;
    this.targetCamera = null;
    this.camera = zoomCameraAt(this.camera, sx, sy, factor);
    this.options.onZoomChange?.(this.camera.scale);
    this.requestFrame();
  };

  private attachPointerListeners(): void {
    this.canvas.style.cursor = 'grab';
    this.canvas.addEventListener('pointerdown', this.onPointerDown);
    this.canvas.addEventListener('pointermove', this.onPointerMove);
    this.canvas.addEventListener('pointerup', this.onPointerUp);
    this.canvas.addEventListener('pointercancel', this.onPointerUp);
    this.canvas.addEventListener('pointerleave', this.onPointerLeave);
    this.canvas.addEventListener('wheel', this.onWheel, { passive: false });
  }

  private detachPointerListeners(): void {
    this.canvas.removeEventListener('pointerdown', this.onPointerDown);
    this.canvas.removeEventListener('pointermove', this.onPointerMove);
    this.canvas.removeEventListener('pointerup', this.onPointerUp);
    this.canvas.removeEventListener('pointercancel', this.onPointerUp);
    this.canvas.removeEventListener('pointerleave', this.onPointerLeave);
    this.canvas.removeEventListener('wheel', this.onWheel);
  }

  private zoomCentered(factor: number): void {
    const usableW = Math.max(120, this.width - this.rightInset);
    const next = zoomCameraAt(this.camera, usableW / 2, this.height / 2, factor);
    this.targetCamera = next;
    this.requestFrame();
  }

  /* ------------------------------------------------------------------------
   * Animation & Rendering Loop (0% Idle CPU When Settled)
   * ------------------------------------------------------------------------ */

  public requestFrame(): void {
    if (this.destroyed || this.rafId !== null) return;
    this.rafId = requestAnimationFrame(this.tick);
  }

  private tick = (): void => {
    this.rafId = null;
    if (this.destroyed) return;

    let keepGoing = false;

    if (this.alpha > 0.008) {
      stepForceLayout(this.simNodes, this.simEdges, this.alpha);
      this.alpha *= 0.93;
      keepGoing = true;
    } else if (this.draggingNode) {
      keepGoing = true;
    }

    if (this.targetCamera) {
      const ease = 0.22;
      this.camera.x += (this.targetCamera.x - this.camera.x) * ease;
      this.camera.y += (this.targetCamera.y - this.camera.y) * ease;
      this.camera.scale += (this.targetCamera.scale - this.camera.scale) * ease;
      this.options.onZoomChange?.(this.camera.scale);

      const done =
        Math.abs(this.targetCamera.x - this.camera.x) < 0.4 &&
        Math.abs(this.targetCamera.y - this.camera.y) < 0.4 &&
        Math.abs(this.targetCamera.scale - this.camera.scale) < 0.002;
      if (done) {
        this.camera = { ...this.targetCamera };
        this.targetCamera = null;
        this.options.onZoomChange?.(this.camera.scale);
      } else {
        keepGoing = true;
      }
    }

    this.draw();

    if (keepGoing) {
      this.requestFrame();
    }
  };

  private matchesTopic(node: SimNode): boolean {
    if (!this.topicFilter) return true;
    return node.cluster === this.topicFilter;
  }

  private matchesSearch(node: SimNode): boolean {
    if (!this.searchQuery) return true;
    const hay =
      `${node.title} ${node.takeaway ?? ''} ${node.summary ?? ''} ${node.clusterLabel ?? ''} ${node.scope} ${node.type ?? ''} ${(node.tags ?? []).join(' ')}`.toLowerCase();
    return hay.includes(this.searchQuery);
  }

  private matchesFilter(node: SimNode): boolean {
    return this.matchesTopic(node) && this.matchesSearch(node);
  }

  private getFilteredNodes(): SimNode[] {
    return this.simNodes.filter((n) => this.matchesFilter(n));
  }

  private getVisibleInteractiveNodes(): SimNode[] {
    if (!this.topicFilter) return this.simNodes;
    return this.simNodes.filter((n) => n.cluster === this.topicFilter);
  }

  private draw(): void {
    const ctx = this.ctx;
    const pal = getGraphPalette();
    const w = this.width;
    const h = this.height;
    const ghost = Boolean(this.options.ghostMode);

    ctx.save();
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);

    // 1. Calm canvas background + subtle architectural dot grid
    ctx.fillStyle = pal.bg;
    ctx.fillRect(0, 0, w, h);
    this.drawDotGrid(ctx, pal.dotGrid, w, h);

    if (this.simNodes.length === 0) {
      ctx.restore();
      return;
    }

    if (ghost) {
      ctx.globalAlpha = 0.42;
    }

    // Active 1-hop neighborhood highlight (hovered > selected)
    const focusId = this.hoveredNode?.id ?? this.selectedId;
    const focusSet = new Set<string>();
    if (focusId) {
      focusSet.add(focusId);
      const nbs = this.adjacency.get(focusId);
      if (nbs) {
        for (const nb of nbs) focusSet.add(nb);
      }
    }
    const hasSearch = this.searchQuery.length > 0;

    const filteredIds = new Set<string>();
    for (const n of this.simNodes) {
      if (this.matchesFilter(n)) filteredIds.add(n.id);
    }

    // 2. Soft translucent topic cluster halos (collect header specs to draw cleanly above edges/nodes)
    const clusterHeaders = ghost ? [] : this.drawClusterHalos(ctx, pal, filteredIds);

    // 3. Typed edges (intra-cluster straight, cross-cluster graceful curved dashed arcs)
    if (this.showEdges) {
      this.drawEdges(ctx, pal, w, h, ghost, focusId, hasSearch, filteredIds);
    }

    // 4. Nodes + collect circle obstacles
    const occupiedRects: RectObstacle[] = [];
    const nodeObstacles: CircleObstacle[] = [];
    const radiusScale = Math.pow(this.camera.scale, 0.65);

    for (const node of this.simNodes) {
      if (!this.matchesTopic(node)) continue;

      const pos = worldToScreen(node.x, node.y, this.camera);
      const r = Math.max(4.2, node.radius * Math.min(1.22, Math.max(0.82, radiusScale)));

      if (pos.x < -48 || pos.x > w + 48 || pos.y < -48 || pos.y > h + 48) {
        continue;
      }

      nodeObstacles.push({ id: node.id, x: pos.x, y: pos.y, r });
      occupiedRects.push({
        x: pos.x - r - 3,
        y: pos.y - r - 3,
        w: (r + 3) * 2,
        h: (r + 3) * 2,
      });

      const isSelected = node.id === this.selectedId;
      const isHovered = this.hoveredNode?.id === node.id;
      const inFocusNeighborhood = focusId === null || focusSet.has(node.id);
      const inFilter = filteredIds.has(node.id);
      const isSuperseded = node.status === 'superseded';
      const isInbox = node.status === 'inbox';

      let nodeAlpha = isSuperseded ? 0.64 : 1;
      if (!inFilter) {
        nodeAlpha = 0.16;
      } else if (focusId && !inFocusNeighborhood) {
        nodeAlpha = 0.16;
      }

      ctx.save();
      ctx.globalAlpha = (ghost ? 0.45 : 1) * nodeAlpha;

      if (node.kind === 'scope' || node.kind === 'tag') {
        ctx.beginPath();
        ctx.arc(pos.x, pos.y, r, 0, Math.PI * 2);
        ctx.fillStyle = pal.hubFill;
        ctx.fill();
        ctx.lineWidth = isHovered || isSelected ? 2 : 1.25;
        ctx.strokeStyle = isHovered || isSelected ? pal.selectRing : pal.hubStroke;
        ctx.setLineDash(node.kind === 'tag' ? [3, 2] : []);
        ctx.stroke();
        ctx.setLineDash([]);
      } else {
        const fillColor = pal.nodeColors[node.type ?? 'note'] ?? pal.nodeColors.note;

        // Calm ring highlight on hover/select/search-match (no neon glow)
        if (isSelected || isHovered || (hasSearch && inFilter)) {
          ctx.beginPath();
          ctx.arc(pos.x, pos.y, r + 5, 0, Math.PI * 2);
          ctx.fillStyle = hexToRgba(fillColor, 0.22);
          ctx.fill();
        }

        ctx.beginPath();
        ctx.arc(pos.x, pos.y, r, 0, Math.PI * 2);
        ctx.fillStyle = fillColor;
        ctx.fill();

        ctx.lineWidth = isSelected ? 2.1 : 1.3;
        ctx.strokeStyle = isSelected ? pal.selectRing : pal.nodeRing;
        if (isInbox) {
          ctx.setLineDash([2.5, 2]);
        }
        ctx.stroke();
        ctx.setLineDash([]);
      }

      ctx.restore();
    }

    // 5. Pinned Cluster Pill Headers (above halos, reserved in occupiedRects so node labels NEVER collide!)
    if (!ghost && clusterHeaders.length > 0) {
      ctx.save();
      ctx.font = `600 12px ${GRAPH_FONT}`;
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';

      // Keep cluster pills strictly non-overlapping even if two halos are dragged close
      const placedPillRects: RectObstacle[] = [];
      for (const ch of clusterHeaders) {
        const displayLabel = `${truncateLabel(ch.label, 20)} · ${ch.visibleCount}`;
        const tw = ctx.measureText(displayLabel).width;
        const pw = Math.round(tw + 28);
        const ph = 26;
        const px = Math.round(Math.max(10, Math.min(w - pw - 10, ch.cx - pw / 2)));
        let py = Math.round(Math.max(12, Math.min(h - ph - 12, ch.topY - ph / 2 - 2)));

        let pillRect: RectObstacle = { x: px, y: py, w: pw, h: ph };
        for (let tries = 0; tries < 6; tries++) {
          const hit = placedPillRects.find((o) => rectsOverlap(pillRect, o, 6));
          if (!hit) break;
          const nextUp = hit.y - ph - 8;
          const nextDown = hit.y + hit.h + 8;
          py = nextUp >= 10 ? nextUp : Math.min(h - ph - 10, nextDown);
          pillRect = { x: px, y: py, w: pw, h: ph };
        }
        placedPillRects.push(pillRect);

        this.traceRoundedRect(ctx, px, py, pw, ph, 10);
        ctx.fillStyle = pal.clusterPillBg;
        ctx.fill();
        ctx.strokeStyle = hexToRgba(ch.color, pal.dark ? 0.36 : 0.38);
        ctx.lineWidth = 1;
        ctx.stroke();

        // Colored topic dot inside pill
        ctx.beginPath();
        ctx.arc(px + 12, py + ph / 2, 3.6, 0, Math.PI * 2);
        ctx.fillStyle = ch.color;
        ctx.fill();

        ctx.fillStyle = pal.clusterPillText;
        ctx.fillText(displayLabel, px + 20, py + ph / 2 + 0.5);

        // Reserve generous padding so no node label ever touches a cluster pill
        occupiedRects.push({ x: px - 6, y: py - 6, w: pw + 12, h: ph + 12 });
      }
      ctx.restore();
    }

    // 6. Smart Zero-Overlap Node Labels (4-slot greedy placement avoiding nodes, pills & other labels)
    if (!ghost && this.showLabels) {
      this.drawZeroOverlapNodeLabels(
        ctx,
        pal,
        w,
        h,
        focusId,
        focusSet,
        hasSearch,
        filteredIds,
        occupiedRects,
        nodeObstacles,
        radiusScale
      );
    }

    ctx.restore();
  }

  private drawEdges(
    ctx: CanvasRenderingContext2D,
    pal: GraphPalette,
    w: number,
    h: number,
    ghost: boolean,
    focusId: string | null,
    hasSearch: boolean,
    filteredIds: Set<string>
  ): void {
    for (const edge of this.simEdges) {
      if (!this.visibleEdgeKinds.has(edge.kind)) continue;
      const a = edge.sourceNode;
      const b = edge.targetNode;
      if (!this.matchesTopic(a) || !this.matchesTopic(b)) continue;

      const cross = a.cluster !== b.cluster;
      if (cross && !this.showCrossEdges) continue;
      if (hasSearch && !filteredIds.has(a.id) && !filteredIds.has(b.id)) continue;

      const sa = worldToScreen(a.x, a.y, this.camera);
      const sb = worldToScreen(b.x, b.y, this.camera);

      if (
        Math.max(sa.x, sb.x) < -48 ||
        Math.min(sa.x, sb.x) > w + 48 ||
        Math.max(sa.y, sb.y) < -48 ||
        Math.min(sa.y, sb.y) > h + 48
      ) {
        continue;
      }

      const isIncident =
        focusId !== null && (edge.source === focusId || edge.target === focusId);
      const isDim = focusId !== null && !isIncident;

      // Calm idle edge hierarchy (zero spiderweb tangle!):
      // When unfocused, show only supersedes, explicit links, and high-weight intra-cluster semantic arcs.
      if (focusId === null && !hasSearch) {
        if (edge.kind === 'scope' || edge.kind === 'tag') continue;
        if (edge.kind === 'semantic' && (cross || (edge.weight ?? 0) < 0.58)) continue;
      }

      ctx.save();
      if (ghost) ctx.globalAlpha = 0.42;
      else if (isDim) ctx.globalAlpha = 0.14;
      else if (focusId === null && edge.kind === 'semantic') ctx.globalAlpha = 0.58;
      else if (focusId === null && edge.kind === 'link') ctx.globalAlpha = 0.72;

      if (edge.kind === 'supersedes') {
        ctx.strokeStyle = isDim ? pal.edgeDim : pal.edgeSupersedes;
        ctx.lineWidth = isIncident ? 2.0 : 1.5;
        ctx.setLineDash([4, 3]);
        ctx.beginPath();
        ctx.moveTo(sa.x, sa.y);
        ctx.lineTo(sb.x, sb.y);
        ctx.stroke();
        ctx.setLineDash([]);

        // Directed arrowhead toward superseded/target node
        const dx = sb.x - sa.x;
        const dy = sb.y - sa.y;
        const len = Math.hypot(dx, dy);
        if (len > 16 && !isDim) {
          const targetR =
            Math.max(4.2, b.radius * Math.pow(this.camera.scale, 0.65)) + 4;
          const tipX = sb.x - (dx / len) * targetR;
          const tipY = sb.y - (dy / len) * targetR;
          const angle = Math.atan2(dy, dx);
          const headLen = Math.min(8.5, Math.max(5.5, 6.8 * this.camera.scale));
          ctx.fillStyle = pal.edgeSupersedes;
          ctx.beginPath();
          ctx.moveTo(tipX, tipY);
          ctx.lineTo(
            tipX - headLen * Math.cos(angle - Math.PI / 6),
            tipY - headLen * Math.sin(angle - Math.PI / 6)
          );
          ctx.lineTo(
            tipX - headLen * Math.cos(angle + Math.PI / 6),
            tipY - headLen * Math.sin(angle + Math.PI / 6)
          );
          ctx.closePath();
          ctx.fill();
        }
      } else if (cross || edge.kind === 'semantic') {
        // Gentle curved dashed arc for cross-cluster bridges and semantic similarity
        const mx = (sa.x + sb.x) / 2;
        const my = (sa.y + sb.y) / 2;
        const dx = sb.x - sa.x;
        const dy = sb.y - sa.y;
        const len = Math.hypot(dx, dy) || 1;
        const curve = Math.min(28, len * 0.12);
        const cx = mx - (dy / len) * curve;
        const cy = my + (dx / len) * curve;

        ctx.strokeStyle = isIncident
          ? pal.edgeHighlight
          : isDim
          ? pal.edgeDim
          : cross
          ? pal.edgeCross
          : pal.edgeSemantic;
        ctx.lineWidth = isIncident ? 1.65 : 1.05;
        ctx.setLineDash([3, 4]);
        ctx.beginPath();
        ctx.moveTo(sa.x, sa.y);
        ctx.quadraticCurveTo(cx, cy, sb.x, sb.y);
        ctx.stroke();
      } else if (edge.kind === 'link') {
        ctx.strokeStyle = isIncident
          ? pal.edgeHighlight
          : isDim
          ? pal.edgeDim
          : pal.edgeLink;
        ctx.lineWidth = isIncident ? 1.75 : 1.15;
        ctx.setLineDash([]);
        ctx.beginPath();
        ctx.moveTo(sa.x, sa.y);
        ctx.lineTo(sb.x, sb.y);
        ctx.stroke();
      } else {
        // scope / tag structural edges
        ctx.strokeStyle = isIncident
          ? pal.edgeHighlight
          : isDim
          ? pal.edgeDim
          : pal.edgeStructural;
        ctx.lineWidth = isIncident ? 1.3 : 0.85;
        ctx.setLineDash(edge.kind === 'tag' ? [2, 3] : []);
        ctx.beginPath();
        ctx.moveTo(sa.x, sa.y);
        ctx.lineTo(sb.x, sb.y);
        ctx.stroke();
      }

      ctx.restore();
    }
  }

  private drawClusterHalos(
    ctx: CanvasRenderingContext2D,
    pal: GraphPalette,
    filteredIds: Set<string>
  ): Array<{
    id: string;
    label: string;
    color: string;
    cx: number;
    topY: number;
    visibleCount: number;
  }> {
    const groups = new Map<string, SimNode[]>();
    const memoryCounts = new Map<string, number>();
    for (const node of this.simNodes) {
      if (!this.matchesTopic(node)) continue;
      if (node.kind === 'tag') continue;
      const arr = groups.get(node.cluster) ?? [];
      arr.push(node);
      groups.set(node.cluster, arr);
      if (node.kind === 'memory' && filteredIds.has(node.id)) {
        memoryCounts.set(node.cluster, (memoryCounts.get(node.cluster) ?? 0) + 1);
      }
    }

    const headers: Array<{
      id: string;
      label: string;
      color: string;
      cx: number;
      topY: number;
      visibleCount: number;
    }> = [];

    const orderedIds =
      this.clusterOrder.length > 0
        ? this.clusterOrder.filter((cid) => groups.has(cid))
        : Array.from(groups.keys());
    for (const cid of groups.keys()) {
      if (!orderedIds.includes(cid)) orderedIds.push(cid);
    }

    orderedIds.forEach((cid, idx) => {
      const members = groups.get(cid);
      if (!members || members.length === 0) return;

      const meta = this.clustersMeta.get(cid);
      const color = getClusterColor(cid, meta?.colorIndex ?? idx, pal.dark);
      const label = meta?.label || members[0]?.clusterLabel || cid;

      let minX = Infinity;
      let maxX = -Infinity;
      let minY = Infinity;
      let maxY = -Infinity;
      let cx = 0;
      let cy = 0;

      for (const m of members) {
        const sp = worldToScreen(m.x, m.y, this.camera);
        cx += sp.x;
        cy += sp.y;
        if (sp.x < minX) minX = sp.x;
        if (sp.x > maxX) maxX = sp.x;
        if (sp.y < minY) minY = sp.y;
        if (sp.y > maxY) maxY = sp.y;
      }

      cx /= members.length;
      cy /= members.length;
      const visibleCount = memoryCounts.get(cid) ?? 0;

      const k = this.camera.scale;
      const rx = Math.max(88 * k, (maxX - minX) / 2 + 44 * k);
      const ry = Math.max(66 * k, (maxY - minY) / 2 + 36 * k);

      // Gentler Craft nebula halo (0.06 radial fill + subtle 0.18 ring)
      ctx.save();
      const grad = ctx.createRadialGradient(cx, cy, Math.min(rx, ry) * 0.12, cx, cy, Math.max(rx, ry));
      grad.addColorStop(0, hexToRgba(color, pal.dark ? 0.068 : 0.062));
      grad.addColorStop(1, hexToRgba(color, pal.dark ? 0.014 : 0.012));
      ctx.beginPath();
      ctx.ellipse(cx, cy, rx, ry, 0, 0, Math.PI * 2);
      ctx.fillStyle = grad;
      ctx.fill();
      ctx.strokeStyle = hexToRgba(color, pal.dark ? 0.18 : 0.20);
      ctx.lineWidth = 1;
      ctx.stroke();
      ctx.restore();

      headers.push({
        id: cid,
        label,
        color,
        cx,
        topY: cy - ry,
        visibleCount,
      });
    });

    return headers;
  }

  private drawZeroOverlapNodeLabels(
    ctx: CanvasRenderingContext2D,
    pal: GraphPalette,
    w: number,
    h: number,
    focusId: string | null,
    focusSet: Set<string>,
    hasSearch: boolean,
    filteredIds: Set<string>,
    occupiedRects: RectObstacle[],
    nodeObstacles: CircleObstacle[],
    radiusScale: number
  ): void {
    const candidates = this.simNodes
      .filter((n) => this.matchesTopic(n) && filteredIds.has(n.id))
      .sort((a, b) => {
        const pa = this.labelPriority(a, focusId, focusSet, hasSearch);
        const pb = this.labelPriority(b, focusId, focusSet, hasSearch);
        return pb - pa;
      });

    const labelH = 21;
    const k = this.camera.scale;
    const placedRects = [...occupiedRects];

    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';

    for (const node of candidates) {
      const isSelected = node.id === this.selectedId;
      const isHovered = node.id === this.hoveredNode?.id;
      const isFocus = isSelected || isHovered;
      const isNeighbor = focusId !== null && focusSet.has(node.id);

      // Avoid duplicating the cluster pill header on unfocused scope hub nodes
      if (node.kind === 'scope' && !isFocus) continue;

      // Never draw an inline canvas pill over neighboring dots on hover:
      // the docked bottom-center Hover Bar shows full title/summary with zero occlusion.
      if (isHovered && !isSelected) continue;

      // Zoom-out LOD: below 0.55 scale, show clean cluster headers + glowing stars only
      if (k < 0.55 && !isSelected && !isNeighbor && !hasSearch) continue;

      // When focused on a node, show crisp labels for selected + collision-free 1-hop neighbors only
      if (focusId !== null && !isNeighbor) continue;

      // When unfocused and showAllLabels is off, prioritize connected or zoomed-in nodes
      if (
        !this.showAllLabels &&
        !isFocus &&
        !isNeighbor &&
        !hasSearch &&
        node.kind === 'memory' &&
        node.degree < 1 &&
        k < 0.95
      ) {
        continue;
      }

      const pos = worldToScreen(node.x, node.y, this.camera);
      const r = Math.max(4.2, node.radius * Math.min(1.22, Math.max(0.82, radiusScale)));
      if (pos.x < -30 || pos.x > w + 30 || pos.y < -30 || pos.y > h + 30) continue;

      const text = truncateLabel(node.title, isFocus ? 28 : 19);
      const fontSize = isFocus ? 12 : 11.5;
      ctx.font = `${isFocus ? '600' : '500'} ${fontSize}px ${GRAPH_FONT}`;
      const tw = ctx.measureText(text).width;
      const bw = Math.round(tw + 12);

      // 4 candidate anchor slots: below, above, right, left
      const slots: Array<{ x: number; y: number }> = [
        { x: pos.x - bw / 2, y: pos.y + r + 5 },
        { x: pos.x - bw / 2, y: pos.y - r - labelH - 5 },
        { x: pos.x + r + 7, y: pos.y - labelH / 2 },
        { x: pos.x - r - bw - 7, y: pos.y - labelH / 2 },
      ];

      let placed: { x: number; y: number } | null = null;
      for (const s of slots) {
        if (s.x < 8 || s.y < 8 || s.x + bw > w - 8 || s.y + labelH > h - 8) continue;
        const rect: RectObstacle = { x: s.x, y: s.y, w: bw, h: labelH };
        let blocked = false;
        for (const o of placedRects) {
          if (rectsOverlap(rect, o, 3)) {
            blocked = true;
            break;
          }
        }
        if (!blocked) {
          for (const ob of nodeObstacles) {
            if (ob.id === node.id) continue;
            if (boxHitsCircle(rect.x, rect.y, rect.w, rect.h, ob.x, ob.y, ob.r + 3)) {
              blocked = true;
              break;
            }
          }
        }
        if (!blocked) {
          placed = s;
          placedRects.push(rect);
          break;
        }
      }

      if (!placed) continue;

      ctx.save();
      this.traceRoundedRect(ctx, placed.x, placed.y, bw, labelH, 8);
      ctx.fillStyle = isFocus ? pal.labelFocusBg : pal.labelPillBg;
      ctx.fill();
      ctx.strokeStyle = isFocus ? pal.labelFocusBorder : pal.labelPillBorder;
      ctx.lineWidth = 1;
      ctx.stroke();

      ctx.fillStyle = isFocus ? pal.labelFocusText : pal.labelText;
      ctx.fillText(text, placed.x + 7, placed.y + labelH / 2 + 0.5);
      ctx.restore();
    }
  }

  private labelPriority(
    node: SimNode,
    focusId: string | null,
    focusSet: Set<string>,
    hasSearch: boolean
  ): number {
    return (
      (node.id === this.hoveredNode?.id ? 1000 : 0) +
      (node.id === this.selectedId ? 900 : 0) +
      (hasSearch ? 450 : 0) +
      (focusId && focusSet.has(node.id) ? 300 : 0) +
      (node.kind === 'scope' ? 180 : 0) +
      node.degree * 12 +
      (node.accessCount ?? 0)
    );
  }

  private drawDotGrid(
    ctx: CanvasRenderingContext2D,
    color: string,
    w: number,
    h: number
  ): void {
    const baseStep = 30;
    let step = baseStep * this.camera.scale;
    while (step < 16) step *= 2;
    while (step > 64) step /= 2;

    const offsetX = ((this.camera.x % step) + step) % step;
    const offsetY = ((this.camera.y % step) + step) % step;

    ctx.fillStyle = color;
    for (let x = offsetX; x < w; x += step) {
      for (let y = offsetY; y < h; y += step) {
        ctx.fillRect(x, y, 1.2, 1.2);
      }
    }
  }

  private traceRoundedRect(
    ctx: CanvasRenderingContext2D,
    x: number,
    y: number,
    w: number,
    h: number,
    r: number
  ): void {
    const rr = Math.min(r, w / 2, h / 2);
    ctx.beginPath();
    ctx.moveTo(x + rr, y);
    ctx.arcTo(x + w, y, x + w, y + h, rr);
    ctx.arcTo(x + w, y + h, x, y + h, rr);
    ctx.arcTo(x, y + h, x, y, rr);
    ctx.arcTo(x, y, x + w, y, rr);
    ctx.closePath();
  }
}

/* ============================================================================
 * Backward-Compatible Aliases
 * ============================================================================ */

export const computeZoomAtPoint = zoomCameraAt;
export const runForceLayout = layoutGraph;
export const hitTestNode = findNodeAtPoint;
export const buildSampleGraphPayload = createSampleGraphData;
export const GraphCanvasController = KnowledgeGraphView;
