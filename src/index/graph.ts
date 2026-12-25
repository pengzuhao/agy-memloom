import path from 'node:path';
import { extractCleanTakeaway } from '../distiller/heuristic.js';
import {
  GRAPH_EDGE_KINDS,
  type GraphCluster,
  type GraphEdge,
  type GraphEdgeKind,
  type GraphEvolutionChain,
  type GraphHubSummary,
  type GraphNode,
  type GraphStats,
  type KnowledgeGraphOptions,
  type KnowledgeGraphResult,
  type MemoryEntry,
  type MemoryStatus,
  type MemoryType,
} from '../types.js';
import { cosineSimilarity } from './embeddings.js';
import {
  isEntryExpired,
  resolveTrustLevel,
  type SqliteIndexStore,
  type VectorRecord,
} from './sqlite-index.js';

export const DEFAULT_GRAPH_MIN_SIMILARITY = 0.42;
export const DEFAULT_GRAPH_MAX_NODES = 150;
export const DEFAULT_MAX_SEMANTIC_EDGES_PER_NODE = 3;
export const DEFAULT_MAX_TAG_HUBS = 20;
export const DEFAULT_MAX_DIRECT_TAG_EDGES_PER_NODE = 2;

const FENCED_CODE_BLOCK_RE = /```[\s\S]*?```/g;
const MARKDOWN_LINK_RE = /\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;
const BARE_MEMORY_URI_RE = /(?<![a-zA-Z0-9_/:])memory:([a-zA-Z0-9._-]+)/g;
const WIKILINK_RE = /\[\[([^\]|#]+)(?:#[^\]|]*)?(?:\|[^\]]*)?\]\]/g;
const EXTERNAL_SCHEME_RE = /^(?:https?:|mailto:|tel:|javascript:|data:|vbscript:|file:)/i;

function round4(n: number): number {
  return Math.round(n * 10_000) / 10_000;
}

function emptyEdgeCounts(): Record<GraphEdgeKind, number> {
  return {
    supersedes: 0,
    link: 0,
    semantic: 0,
    scope: 0,
    tag: 0,
  };
}

function normalizeSummaryPreview(entry: MemoryEntry): string {
  const raw = (entry.summary && entry.summary.trim()) || entry.content || '';
  const compact = raw
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/[#>*`[\]()]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!compact) return entry.title;
  return compact.length <= 180 ? compact : `${compact.slice(0, 177).trimEnd()}...`;
}

function normalizeTag(tag: string): string {
  return tag.trim().toLowerCase();
}

/* ============================================================================
 * Deterministic Auto-Topic Clustering (eliminates single "global" sesame-ball)
 * ============================================================================ */

export interface ClusterMetadata {
  id: string;
  label: string;
  subtitle: string;
  colorIndex: number;
}

export interface TopicClusterAssignment {
  /** Whether auto-topic partitioning was applied to a dominant scope. */
  autoClustered: boolean;
  /** Map from memory entry ID -> assigned cluster metadata. */
  byEntryId: Map<string, ClusterMetadata>;
  /** Ordered distinct cluster metadata definitions. */
  clusters: Map<string, ClusterMetadata>;
}

export interface DomainBucketRule {
  id: string;
  label: string;
  subtitle: string;
  colorIndex: number;
  strongPatterns: RegExp[];
  softPatterns: RegExp[];
}

export interface DomainBucketConfig {
  id: string;
  label: string;
  subtitle?: string;
  colorIndex?: number;
  /** Optional explicit strong regex/substring patterns. */
  strongPatterns?: Array<string | RegExp>;
  /** Optional explicit soft regex/substring patterns. */
  softPatterns?: Array<string | RegExp>;
  /** Optional simple keyword list (matches `config.graph.domainBuckets` schema). */
  keywords?: string[];
}

export interface TopicClusterOptions {
  /** Optional custom domain buckets overriding default generic software/ops buckets. */
  domainBuckets?: DomainBucketConfig[];
  /** Optional config object carrying `graph.domainBuckets`. */
  config?: {
    graph?: {
      domainBuckets?: DomainBucketConfig[];
    };
  };
}

/**
 * Clean, generic software & operations default domain buckets.
 * Users can override or extend via `options.domainBuckets` or `config.graph.domainBuckets`.
 */
export const DEFAULT_DOMAIN_BUCKETS: readonly DomainBucketRule[] = [
  {
    id: 'topic:memloom',
    label: '知识与检索存储',
    subtitle: '知识图谱、混合检索、向量索引与本地存储',
    colorIndex: 0,
    strongPatterns: [
      /\bsqlite\b|\bfts5\b|\bwal\b/i,
      /\bmemory\.md\b|\bknowledge\s+graph\b|\bhybrid\s+search\b/i,
      /知识库|知识图谱|混合检索|向量检索|记忆库/,
    ],
    softPatterns: [
      /\bembedding|\bvector|\brrf\b|\bindex(?:ing)?\b/i,
      /\bvault\b|\binbox\b|\btriage\b|\bwiki\b|\bsupersede/i,
      /索引|检索|图谱/,
    ],
  },
  {
    id: 'topic:macos',
    label: '桌面与系统开发',
    subtitle: '操作系统权限、桌面客户端、原生框架与终端工具',
    colorIndex: 1,
    strongPatterns: [
      /\bmacos\b|\bosx\b|\bdarwin\b/i,
      /\bswift(?:ui)?\b|\bappkit\b|\bcocoa\b|\bxcode\b/i,
      /\bposix\b|\bpipe\b|\btcc\b|\bapplescript\b/i,
      /\belectron\b|\btauri\b|\bhomebrew\b/i,
      /桌面应用|桌面开发|权限弹窗|程序坞|菜单栏|快捷键/,
    ],
    softPatterns: [
      /\bbrew\b|\bdesktop\b|\bnative\b|\bclipboard\b/i,
      /剪贴板|桌面|系统权限/,
    ],
  },
  {
    id: 'topic:cloud-ops',
    label: '运维与云原生',
    subtitle: 'Kubernetes、容器网络、数据库与线上排障',
    colorIndex: 2,
    strongPatterns: [
      /\bkubernetes\b|\bk8s\b|\bkubectl\b|\bhelm\b|\bargocd\b/i,
      /\bcoredns\b|\bndots\b|\bingress\b|\bnginx\b|\benvoy\b/i,
      /\bopenvpn\b|\bfrp\b|\bnas\b|\bvpc\b|\bcdn\b|\bwaf\b|\bssl\b/i,
      /\bgomemlimit\b|\boomkill(?:ed)?\b|\bcgroup\b|\bpoddisruptionbudget\b/i,
      /\bprometheus\b|\bgrafana\b|\bterraform\b|\bansible\b/i,
      /\bpostgres(?:ql)?\b|\bpgbouncer\b|\bmysql\b|\bredis\b|\bkafka\b/i,
      /线上排障|容器内存|全表扫|熔断超时|连接池|服务网格|防火墙|安全组|内网穿透/,
    ],
    softPatterns: [
      /\bdocker\b|\bcontainer\b|\bpod\b|\b502\b|\b504\b|\bdns\b|\bkeepalive\b/i,
      /\baws\b|\bgcp\b|\bazure\b|\blinux\b|\bsystemd\b|\bdmesg\b/i,
      /排障|集群|运维|监控|告警|超时|限流|数据库/,
    ],
  },
  {
    id: 'topic:ai-workflow',
    label: 'AI 与工作流',
    subtitle: 'Agent 协作、提示词工程、技能插件与自动化',
    colorIndex: 4,
    strongPatterns: [
      /\bsubagent\b|\bswarm\b|\bcursor\b|\bcopilot\b/i,
      /\bclaude\b|\bgemini\b|\bopenai\b|\banthropic\b|\bdeepseek\b|\bollama\b/i,
      /\bprompt\b|\brag\b|\bllm\b|\bagent\b|\bskill\.md\b|\bmcp\b/i,
      /多代理|子代理|提示词|工作流|自动化/,
    ],
    softPatterns: [
      /\bworkflow\b|\bautomation\b|\bhook\b|\bplugin\b/i,
      /模型|会话|协作|代理/,
    ],
  },
  {
    id: 'topic:engineering',
    label: '工程规范与测试',
    subtitle: '代码风格、测试契约、Git 习惯与工程实践',
    colorIndex: 3,
    strongPatterns: [
      /\btypescript\b|\bvitest\b|\bjest\b|\bpytest\b|\beslint\b|\bprettier\b|\bbiome\b/i,
      /\bconventional commit\b|\bcode review\b|\bgithub actions\b|\bci\/cd\b/i,
      /\bpnpm\b|\bflock\b|\bcss\b|\bhtml\b/i,
      /契约测试|原子化|工程规范|幂等|提交习惯|代码风格/,
    ],
    softPatterns: [
      /\bgit\b|\bcommit\b|\bnpm\b|\bvite\b|\breact\b|\bcron\b|\brefactor\b|\bapi\b/i,
      /\bgo\b|\bpython\b|\bnode\.?js\b|\brust\b/i,
      /规范|偏好|测试|前端|设计|文档|重构|提交/,
    ],
  },
  {
    id: 'topic:creative-media',
    label: '音视频与多媒体',
    subtitle: '音视频处理、编解码、语音合成与多媒体管线',
    colorIndex: 5,
    strongPatterns: [
      /\bffmpeg\b|\btts\b|\bwebrtc\b|\bhls\b|\bcodec\b/i,
      /音视频|语音合成|视频处理|音频处理|多媒体/,
    ],
    softPatterns: [
      /\bvideo\b|\baudio\b|\bimage\b|\brender\b|\bframe\b|\bmedia\b/i,
      /声音|音频|视频|剪辑/,
    ],
  },
];

function compilePattern(pattern: string | RegExp): RegExp {
  if (pattern instanceof RegExp) {
    return pattern;
  }
  const trimmed = String(pattern).trim();
  if (!trimmed) {
    return /$^/;
  }
  try {
    return new RegExp(trimmed, 'i');
  } catch {
    const escaped = trimmed.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(escaped, 'i');
  }
}

/** Compile optional user/config `domainBuckets` into validated RegExp rules, falling back to `DEFAULT_DOMAIN_BUCKETS`. */
export function compileDomainBucketRules(
  configs?: DomainBucketConfig[]
): readonly DomainBucketRule[] {
  if (!Array.isArray(configs) || configs.length === 0) {
    return DEFAULT_DOMAIN_BUCKETS;
  }
  const compiled: DomainBucketRule[] = [];
  for (let i = 0; i < configs.length; i++) {
    const raw = configs[i];
    if (!raw || typeof raw.id !== 'string' || !raw.id.trim()) continue;
    const id = raw.id.trim();
    const label =
      typeof raw.label === 'string' && raw.label.trim() ? raw.label.trim() : id;
    const subtitle =
      typeof raw.subtitle === 'string' && raw.subtitle.trim()
        ? raw.subtitle.trim()
        : `${label} 主题记忆`;
    const colorIndex =
      typeof raw.colorIndex === 'number' && Number.isFinite(raw.colorIndex)
        ? Math.abs(Math.floor(raw.colorIndex)) % 8
        : i % 8;
    const strongPatterns = Array.isArray(raw.strongPatterns)
      ? raw.strongPatterns.map(compilePattern)
      : [];
    if (Array.isArray(raw.keywords)) {
      for (const kw of raw.keywords) {
        if (typeof kw !== 'string' || !kw.trim()) continue;
        const trimmed = kw.trim();
        const escaped = trimmed.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const pattern = /^[a-z0-9_-]+$/i.test(trimmed)
          ? new RegExp(`\\b${escaped}\\b`, 'i')
          : new RegExp(escaped, 'i');
        strongPatterns.push(pattern);
      }
    }
    const softPatterns = Array.isArray(raw.softPatterns)
      ? raw.softPatterns.map(compilePattern)
      : [];
    if (strongPatterns.length === 0 && softPatterns.length === 0) continue;
    compiled.push({
      id,
      label,
      subtitle,
      colorIndex,
      strongPatterns,
      softPatterns,
    });
  }
  return compiled.length > 0 ? compiled : DEFAULT_DOMAIN_BUCKETS;
}

function resolveDomainBucketRules(
  options?: TopicClusterOptions | (KnowledgeGraphOptions & TopicClusterOptions)
): readonly DomainBucketRule[] {
  const custom =
    options?.domainBuckets ??
    (options as TopicClusterOptions | undefined)?.config?.graph?.domainBuckets;
  return compileDomainBucketRules(custom);
}

const GENERIC_CLUSTER_TAGS = new Set([
  'global',
  'note',
  'fact',
  'decision',
  'lesson',
  'preference',
  'source',
  'rule',
  'postmortem',
  'working',
  'antigravity',
  'agent-session',
  'agent-jsonl',
  'local-files',
  'markdown-dir',
  'quick-import',
  'web-url',
  'pdf',
  'bookmarks-json',
  'needs-review',
  'auto',
  'verified',
]);

const GENERIC_STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'into', 'have', 'will',
  'should', 'could', 'would', 'when', 'where', 'what', 'which', 'about', 'using',
  'always', 'never', 'prefer', 'avoid', 'note', 'memory', 'decision', 'lesson',
  'preference', 'fact', 'global', 'project', 'system', 'default', 'config',
  'setup', 'guide', 'rule', 'tips', 'best', 'practice', 'summary', 'update',
  '使用', '采用', '需要', '必须', '应该', '通过', '进行', '以及', '关于', '问题',
  '方案', '记录', '经验', '决定', '偏好', '总结', '默认', '配置', '系统',
]);

const TYPE_FALLBACK_CLUSTERS: Record<MemoryType, { id: string; label: string; subtitle: string; colorIndex: number }> = {
  decision: { id: 'topic:type-decision', label: '架构与决策', subtitle: '重要技术选型与最终结论', colorIndex: 0 },
  lesson: { id: 'topic:type-lesson', label: '踩坑与复盘', subtitle: '根因定位与排障教训', colorIndex: 2 },
  preference: { id: 'topic:type-preference', label: '偏好与规范', subtitle: '长期开发习惯与约束规则', colorIndex: 1 },
  fact: { id: 'topic:type-fact', label: '事实与配置', subtitle: '环境参数、端口与关键事实', colorIndex: 3 },
  note: { id: 'topic:type-note', label: '随手笔记', subtitle: '日常思考与草稿记录', colorIndex: 4 },
  source: { id: 'topic:type-source', label: '参考资料', subtitle: '导入的文档、网页与书签', colorIndex: 5 },
  rule: { id: 'topic:type-rule', label: '核心规则', subtitle: '长期约束、必守规范与防错守则', colorIndex: 1 },
  postmortem: { id: 'topic:type-postmortem', label: '事故复盘', subtitle: '线上故障根因与预防改进', colorIndex: 2 },
  working: { id: 'topic:type-working', label: '工作上下文', subtitle: '短期任务状态与临时进展', colorIndex: 6 },
};

/** Turn a raw scope string (`project:memloom`, `global`, etc.) into a concise readable label. */
export function humanizeScope(scope: string): string {
  const trimmed = (scope || 'global').trim();
  if (!trimmed || trimmed.toLowerCase() === 'global') {
    return '通用知识';
  }
  if (trimmed.toLowerCase() === 'personal') {
    return '个人偏好';
  }
  if (trimmed.toLowerCase().startsWith('project:')) {
    const rest = trimmed.slice('project:'.length).trim();
    if (!rest) return trimmed;
    if (rest.toLowerCase() === 'memloom') return 'MemLoom 知识库';
    return rest
      .split(/[-_]+/)
      .filter(Boolean)
      .map((part) => (part.length <= 3 ? part.toUpperCase() : part[0]!.toUpperCase() + part.slice(1)))
      .join(' ');
  }
  return trimmed;
}

function stableColorIndex(id: string): number {
  let hash = 2166136261;
  for (let i = 0; i < id.length; i++) {
    hash ^= id.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return Math.abs(hash) % 8;
}

function scoreDomainBucket(
  entry: Pick<MemoryEntry, 'title' | 'summary' | 'content' | 'tags'>,
  rule: DomainBucketRule
): number {
  const titleText = entry.title || '';
  const tagText = (entry.tags ?? [])
    .filter((t) => !GENERIC_CLUSTER_TAGS.has(normalizeTag(t)))
    .join(' ');
  const summaryText = entry.summary || '';
  const bodyText = (entry.content || '').slice(0, 700);

  let score = 0;
  for (const re of rule.strongPatterns) {
    if (re.test(titleText)) score += 4;
    if (re.test(tagText)) score += 4;
    if (re.test(summaryText)) score += 2.5;
    if (re.test(bodyText)) score += 2;
  }
  for (const re of rule.softPatterns) {
    if (re.test(titleText)) score += 1.5;
    if (re.test(tagText)) score += 1.5;
    if (re.test(summaryText)) score += 1;
    if (re.test(bodyText)) score += 0.75;
  }
  return score;
}

function extractEntryTopicTokens(
  entry: Pick<MemoryEntry, 'title' | 'tags' | 'summary'>
): string[] {
  const tokens = new Set<string>();
  for (const rawTag of entry.tags ?? []) {
    const tag = normalizeTag(rawTag);
    if (tag && tag.length >= 2 && !GENERIC_CLUSTER_TAGS.has(tag)) {
      tokens.add(tag);
    }
  }
  const text = `${entry.title || ''} ${entry.summary || ''}`.toLowerCase();
  for (const m of text.matchAll(/[a-z][a-z0-9_-]{2,20}/g)) {
    const w = m[0];
    if (!GENERIC_STOP_WORDS.has(w) && !GENERIC_CLUSTER_TAGS.has(w)) {
      tokens.add(w);
    }
  }
  const cjkRuns = text.match(/[\u4e00-\u9fff]{2,}/g) ?? [];
  for (const run of cjkRuns) {
    const capped = run.slice(0, 12);
    for (let i = 0; i <= capped.length - 2; i++) {
      const bi = capped.slice(i, i + 2);
      if (!GENERIC_STOP_WORDS.has(bi)) {
        tokens.add(bi);
      }
    }
  }
  return Array.from(tokens);
}

/** Classify a single memory/inbox item into its best readable topic label (used for Inbox badges). */
export function classifySingleEntryTopic(
  entry: Pick<MemoryEntry, 'title' | 'summary' | 'content' | 'tags' | 'scope' | 'type'>,
  options?: TopicClusterOptions
): ClusterMetadata {
  const scope = (entry.scope || 'global').trim();
  if (scope.toLowerCase() !== 'global') {
    return {
      id: scope,
      label: humanizeScope(scope),
      subtitle: `${scope} 作用域下的知识记录`,
      colorIndex: stableColorIndex(scope),
    };
  }

  const domainRules = resolveDomainBucketRules(options);
  let bestRule: DomainBucketRule | null = null;
  let bestScore = 0;
  for (const rule of domainRules) {
    const s = scoreDomainBucket(entry, rule);
    if (s > bestScore) {
      bestScore = s;
      bestRule = rule;
    }
  }

  if (bestRule && bestScore >= 2) {
    return {
      id: bestRule.id,
      label: bestRule.label,
      subtitle: bestRule.subtitle,
      colorIndex: bestRule.colorIndex,
    };
  }

  const primaryTag = (entry.tags ?? [])
    .map(normalizeTag)
    .find((t) => t.length >= 2 && !GENERIC_CLUSTER_TAGS.has(t));
  if (primaryTag) {
    const id = `topic:tag-${primaryTag}`;
    return {
      id,
      label: `#${primaryTag}`,
      subtitle: `围绕 #${primaryTag} 沉淀的主题记录`,
      colorIndex: stableColorIndex(id),
    };
  }

  const fallback = TYPE_FALLBACK_CLUSTERS[entry.type] ?? TYPE_FALLBACK_CLUSTERS.note;
  return {
    id: fallback.id,
    label: fallback.label,
    subtitle: fallback.subtitle,
    colorIndex: fallback.colorIndex,
  };
}

/**
 * Deterministic, fast auto-topic clustering for Knowledge Graph & Wiki Handbook.
 *
 * - If the vault already uses >= 3 distinct scopes (or no scope holds >= 6 memories),
 *   preserves each memory's explicit scope cleanly.
 * - When `global` (or a single dominant scope) holds >= 6 memories and total distinct
 *   scopes <= 2, partitions that dominant scope into 2–6 meaningful topic clusters
 *   using bilingual domain buckets + dynamic recurring tag/keyword discovery for unknown domains.
 */
export function assignTopicClusters(
  entries: MemoryEntry[],
  options?: TopicClusterOptions
): TopicClusterAssignment {
  const domainRules = resolveDomainBucketRules(options);
  const byEntryId = new Map<string, ClusterMetadata>();
  const clusters = new Map<string, ClusterMetadata>();

  if (entries.length === 0) {
    return { autoClustered: false, byEntryId, clusters };
  }

  const byScope = new Map<string, MemoryEntry[]>();
  for (const entry of entries) {
    const s = (entry.scope || 'global').trim() || 'global';
    const list = byScope.get(s) ?? [];
    list.push(entry);
    byScope.set(s, list);
  }

  // Find dominant scope eligible for auto-topic partitioning:
  // 1) Small scope sets (<= 2 scopes) with a dominant scope >= 6 entries, OR
  // 2) Dominant `global` bucket (>= 10 entries AND >= 35% of total entries) even when small `project:*` scopes exist
  const sortedScopes = Array.from(byScope.entries()).sort(
    (a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0])
  );
  const top = sortedScopes[0];
  let dominantScope: string | null = null;
  if (top) {
    const isSmallScopeSet = byScope.size <= 2 && top[1].length >= 6;
    const isDominantGlobal =
      top[0].toLowerCase() === 'global' &&
      top[1].length >= 10 &&
      top[1].length / entries.length >= 0.35;
    if (isSmallScopeSet || isDominantGlobal) {
      dominantScope = top[0];
    }
  }

  if (!dominantScope) {
    // Keep explicit scopes as clusters
    const orderedScopes = Array.from(byScope.entries()).sort(
      (a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0])
    );
    orderedScopes.forEach(([scopeName, members], idx) => {
      const meta: ClusterMetadata = {
        id: scopeName,
        label: humanizeScope(scopeName),
        subtitle:
          scopeName.toLowerCase() === 'global'
            ? '全局通用知识与跨项目规则'
            : `${humanizeScope(scopeName)} 主题记忆`,
        colorIndex: idx % 8,
      };
      clusters.set(meta.id, meta);
      for (const m of members) {
        byEntryId.set(m.id, meta);
      }
    });
    return { autoClustered: false, byEntryId, clusters };
  }

  // Preserve any non-dominant scope entries as their own scope cluster
  for (const [scopeName, members] of byScope.entries()) {
    if (scopeName === dominantScope) continue;
    const meta: ClusterMetadata = {
      id: scopeName,
      label: humanizeScope(scopeName),
      subtitle: `${humanizeScope(scopeName)} 主题记忆`,
      colorIndex: stableColorIndex(scopeName),
    };
    clusters.set(meta.id, meta);
    for (const m of members) {
      byEntryId.set(m.id, meta);
    }
  }

  const dominantEntries = byScope.get(dominantScope)!;
  const bucketMembers = new Map<string, { meta: ClusterMetadata; entries: MemoryEntry[] }>();
  const unmatched: MemoryEntry[] = [];

  // Step 1: Score against resolved domain buckets (custom config or generic defaults)
  for (const entry of dominantEntries) {
    let bestRule: DomainBucketRule | null = null;
    let bestScore = 0;
    for (const rule of domainRules) {
      const s = scoreDomainBucket(entry, rule);
      if (s > bestScore) {
        bestScore = s;
        bestRule = rule;
      }
    }
    if (bestRule && bestScore >= 2) {
      let bucket = bucketMembers.get(bestRule.id);
      if (!bucket) {
        bucket = {
          meta: {
            id: bestRule.id,
            label: bestRule.label,
            subtitle: bestRule.subtitle,
            colorIndex: bestRule.colorIndex,
          },
          entries: [],
        };
        bucketMembers.set(bestRule.id, bucket);
      }
      bucket.entries.push(entry);
    } else {
      unmatched.push(entry);
    }
  }

  // Step 2: Dynamic recurring tag / keyword clustering for unmatched or unknown domains
  const needDynamicSplit =
    unmatched.length >= 4 || (bucketMembers.size < 2 && unmatched.length >= 2);
  const poolForDynamic =
    bucketMembers.size === 0 ? dominantEntries : unmatched;

  if (needDynamicSplit && poolForDynamic.length >= 3) {
    const entryTokens = new Map<string, Set<string>>();
    const tokenDocFreq = new Map<string, number>();

    for (const entry of poolForDynamic) {
      const toks = new Set(extractEntryTopicTokens(entry));
      entryTokens.set(entry.id, toks);
      for (const tok of toks) {
        tokenDocFreq.set(tok, (tokenDocFreq.get(tok) ?? 0) + 1);
      }
    }

    const maxDynamicSeeds = Math.max(2, Math.min(4, 7 - bucketMembers.size));
    const maxDf = Math.max(2, Math.floor(poolForDynamic.length * 0.72));

    // Prefer explicit tags first, then higher-coverage recurring tokens
    const tagSet = new Set<string>();
    for (const e of poolForDynamic) {
      for (const t of e.tags ?? []) {
        const norm = normalizeTag(t);
        if (norm && !GENERIC_CLUSTER_TAGS.has(norm)) tagSet.add(norm);
      }
    }

    const candidateSeeds = Array.from(tokenDocFreq.entries())
      .filter(([, df]) => df >= 2 && df <= maxDf)
      .sort((a, b) => {
        const aIsTag = tagSet.has(a[0]) ? 1 : 0;
        const bIsTag = tagSet.has(b[0]) ? 1 : 0;
        if (bIsTag !== aIsTag) return bIsTag - aIsTag;
        if (b[1] !== a[1]) return b[1] - a[1];
        return a[0].localeCompare(b[0]);
      });

    const chosenSeeds: string[] = [];
    const coveredIds = new Set<string>();

    for (const [seed] of candidateSeeds) {
      if (chosenSeeds.length >= maxDynamicSeeds) break;
      const newHits = poolForDynamic.filter(
        (e) => !coveredIds.has(e.id) && entryTokens.get(e.id)?.has(seed)
      );
      if (newHits.length >= 2) {
        chosenSeeds.push(seed);
        for (const h of newHits) coveredIds.add(h.id);
      }
    }

    const stillUnmatched: MemoryEntry[] = [];
    if (chosenSeeds.length > 0) {
      const seedOrder = new Map(chosenSeeds.map((s, idx) => [s, idx]));
      for (const entry of poolForDynamic) {
        const toks = entryTokens.get(entry.id)!;
        const matchedSeed = chosenSeeds.find((s) => toks.has(s));
        if (matchedSeed) {
          const cid = `topic:dyn-${matchedSeed}`;
          let bucket = bucketMembers.get(cid);
          if (!bucket) {
            const readable = /^[a-z0-9_-]+$/.test(matchedSeed)
              ? matchedSeed.length <= 3
                ? matchedSeed.toUpperCase()
                : matchedSeed[0]!.toUpperCase() + matchedSeed.slice(1)
              : matchedSeed;
            const slotIdx = (5 + (seedOrder.get(matchedSeed) ?? 0)) % 8;
            bucket = {
              meta: {
                id: cid,
                label: readable,
                subtitle: `围绕「${readable}」自动聚类的主题记忆`,
                colorIndex: slotIdx,
              },
              entries: [],
            };
            bucketMembers.set(cid, bucket);
          }
          bucket.entries.push(entry);
        } else {
          stillUnmatched.push(entry);
        }
      }
    } else {
      stillUnmatched.push(...poolForDynamic);
    }

    // Replace unmatched with leftovers
    unmatched.length = 0;
    unmatched.push(...stillUnmatched);
  }

  // Step 3: If we still have < 2 clusters across all dominant entries, try memory-type partitioning
  // (only if there are >= 2 distinct types so homogeneous synthetic datasets remain intact)
  if (bucketMembers.size < 2 && dominantEntries.length >= 6) {
    const distinctTypes = new Set(dominantEntries.map((e) => e.type));
    if (distinctTypes.size >= 2) {
      bucketMembers.clear();
      unmatched.length = 0;
      for (const entry of dominantEntries) {
        const def = TYPE_FALLBACK_CLUSTERS[entry.type] ?? TYPE_FALLBACK_CLUSTERS.note;
        let bucket = bucketMembers.get(def.id);
        if (!bucket) {
          bucket = {
            meta: { ...def },
            entries: [],
          };
          bucketMembers.set(def.id, bucket);
        }
        bucket.entries.push(entry);
      }
    }
  }

  // Step 4: Place any remaining unmatched entries into a clean general topic or closest bucket
  if (unmatched.length > 0) {
    if (bucketMembers.size === 0) {
      // Truly homogeneous scope — keep original scope
      const meta: ClusterMetadata = {
        id: dominantScope,
        label: humanizeScope(dominantScope),
        subtitle: `${humanizeScope(dominantScope)} 主题记忆`,
        colorIndex: 0,
      };
      clusters.set(meta.id, meta);
      for (const m of dominantEntries) {
        byEntryId.set(m.id, meta);
      }
      return { autoClustered: false, byEntryId, clusters };
    }

    const generalMeta: ClusterMetadata = {
      id: 'topic:general',
      label: '其他主题记录',
      subtitle: '跨主题杂项与未归类记录',
      colorIndex: 6,
    };
    const existingGen = bucketMembers.get(generalMeta.id);
    if (existingGen) {
      existingGen.entries.push(...unmatched);
    } else {
      bucketMembers.set(generalMeta.id, { meta: generalMeta, entries: [...unmatched] });
    }
  }

  // Step 5: Cap total dominant-scope clusters to <= 7 (6 domain buckets + optional general)
  // by folding smallest tail buckets into "其他主题记录"
  const sortedBuckets = Array.from(bucketMembers.values()).sort(
    (a, b) => b.entries.length - a.entries.length || a.meta.id.localeCompare(b.meta.id)
  );
  const MAX_CLUSTERS = 7;
  if (sortedBuckets.length > MAX_CLUSTERS) {
    const kept = sortedBuckets.slice(0, MAX_CLUSTERS - 1);
    const overflow = sortedBuckets.slice(MAX_CLUSTERS - 1);
    const mergedEntries = overflow.flatMap((b) => b.entries);
    kept.push({
      meta: {
        id: 'topic:general',
        label: '其他主题记录',
        subtitle: '其余零散主题与综合记录',
        colorIndex: 6,
      },
      entries: mergedEntries,
    });
    sortedBuckets.length = 0;
    sortedBuckets.push(...kept);
  }

  // If partitioning ended up with only 1 bucket, fall back to original scope cleanly
  if (sortedBuckets.length < 2) {
    const meta: ClusterMetadata = {
      id: dominantScope,
      label: humanizeScope(dominantScope),
      subtitle: `${humanizeScope(dominantScope)} 主题记忆`,
      colorIndex: 0,
    };
    clusters.set(meta.id, meta);
    for (const m of dominantEntries) {
      byEntryId.set(m.id, meta);
    }
    return { autoClustered: false, byEntryId, clusters };
  }

  // Assign distinct deterministic color indices (0..7), folding duplicate display labels cleanly
  const usedColors = new Set<number>(Array.from(clusters.values()).map((c) => c.colorIndex));
  const existingByLabel = new Map<string, ClusterMetadata>();
  for (const existing of clusters.values()) {
    existingByLabel.set(existing.label.trim().toLowerCase(), existing);
  }
  for (const bucket of sortedBuckets) {
    const labelKey = bucket.meta.label.trim().toLowerCase();
    const existingSameLabel = existingByLabel.get(labelKey);
    if (existingSameLabel) {
      for (const entry of bucket.entries) {
        byEntryId.set(entry.id, existingSameLabel);
      }
      continue;
    }
    let colorIdx = bucket.meta.colorIndex;
    if (usedColors.has(colorIdx)) {
      for (let c = 0; c < 8; c++) {
        if (!usedColors.has(c)) {
          colorIdx = c;
          break;
        }
      }
    }
    usedColors.add(colorIdx);
    const finalMeta: ClusterMetadata = { ...bucket.meta, colorIndex: colorIdx };
    clusters.set(finalMeta.id, finalMeta);
    existingByLabel.set(labelKey, finalMeta);
    for (const entry of bucket.entries) {
      byEntryId.set(entry.id, finalMeta);
    }
  }

  return { autoClustered: true, byEntryId, clusters };
}

function normalizeLinkPath(raw: string): string {
  let target = raw.trim();
  if (!target) return '';

  // Strip optional angle brackets around markdown URLs
  if (target.startsWith('<') && target.endsWith('>')) {
    target = target.slice(1, -1).trim();
  }

  // Strip fragment and query string
  const hashIdx = target.indexOf('#');
  if (hashIdx >= 0) target = target.slice(0, hashIdx);
  const queryIdx = target.indexOf('?');
  if (queryIdx >= 0) target = target.slice(0, queryIdx);

  target = target.trim();
  if (!target) return '';

  try {
    target = decodeURIComponent(target);
  } catch {
    // Keep raw target if percent-encoding is malformed
  }

  target = target.replace(/\\/g, '/');
  if (target.startsWith('./')) {
    target = target.slice(2);
  } else if (target.startsWith('../')) {
    const rest = target.slice(3);
    if (
      rest.startsWith('memories/') ||
      rest.startsWith('sources/') ||
      rest.startsWith('inbox/')
    ) {
      target = rest;
    }
  }
  return target.trim();
}

/**
 * Extract internal memory link targets from Markdown content:
 * - `[label](memories/foo.md)`, `[label](../sources/bar.md)`, `[label](memory:<id>)`
 * - bare `memory:<id>` references
 * - Obsidian-style wikilinks `[[target]]` and `[[target|alias]]`
 */
export function extractInternalLinkTargets(text: string): string[] {
  if (!text || !text.trim()) return [];
  const cleaned = text.replace(FENCED_CODE_BLOCK_RE, ' ');
  const targets = new Set<string>();

  for (const match of cleaned.matchAll(MARKDOWN_LINK_RE)) {
    const raw = (match[1] ?? '').trim();
    if (!raw || EXTERNAL_SCHEME_RE.test(raw) || raw.startsWith('//')) {
      continue;
    }
    if (raw.toLowerCase().startsWith('memory:')) {
      const id = raw.slice('memory:'.length).trim();
      if (id) targets.add(`memory:${id}`);
      continue;
    }
    const normalized = normalizeLinkPath(raw);
    if (
      normalized &&
      (normalized.startsWith('memories/') ||
        normalized.startsWith('sources/') ||
        normalized.startsWith('inbox/') ||
        normalized.toLowerCase().endsWith('.md'))
    ) {
      targets.add(normalized);
    }
  }

  for (const match of cleaned.matchAll(BARE_MEMORY_URI_RE)) {
    const id = (match[1] ?? '').trim().replace(/[.,;:!?)]+$/, '');
    if (id) {
      targets.add(`memory:${id}`);
    }
  }

  for (const match of cleaned.matchAll(WIKILINK_RE)) {
    const inner = (match[1] ?? '').trim();
    if (inner) {
      targets.add(inner);
    }
  }

  return Array.from(targets);
}

interface LinkResolver {
  resolve(target: string): string | null;
}

function buildLinkResolver(entries: MemoryEntry[]): LinkResolver {
  const byId = new Map<string, string>();
  const byFilePath = new Map<string, string>();
  const byBasename = new Map<string, string>();
  const byTitle = new Map<string, string>();

  for (const entry of entries) {
    byId.set(entry.id.toLowerCase(), entry.id);

    const normPath = entry.filePath.replace(/\\/g, '/').replace(/^\.\//, '');
    const lowerPath = normPath.toLowerCase();
    byFilePath.set(lowerPath, entry.id);
    if (lowerPath.endsWith('.md')) {
      byFilePath.set(lowerPath.slice(0, -3), entry.id);
    }

    const base = path.posix.basename(normPath).toLowerCase();
    if (!byBasename.has(base)) {
      byBasename.set(base, entry.id);
    }
    if (base.endsWith('.md')) {
      const stem = base.slice(0, -3);
      if (!byBasename.has(stem)) {
        byBasename.set(stem, entry.id);
      }
    }

    const normTitle = entry.title.trim().toLowerCase();
    if (normTitle && !byTitle.has(normTitle)) {
      byTitle.set(normTitle, entry.id);
    }
  }

  return {
    resolve(rawTarget: string): string | null {
      const trimmed = rawTarget.trim();
      if (!trimmed) return null;

      if (trimmed.toLowerCase().startsWith('memory:')) {
        const idKey = trimmed.slice('memory:'.length).trim().toLowerCase();
        return byId.get(idKey) ?? null;
      }

      const norm = normalizeLinkPath(trimmed);
      const lowerNorm = norm.toLowerCase();
      if (!lowerNorm) return null;

      const direct =
        byFilePath.get(lowerNorm) ??
        byId.get(lowerNorm) ??
        byBasename.get(lowerNorm) ??
        byTitle.get(trimmed.toLowerCase());
      if (direct) return direct;

      if (lowerNorm.endsWith('.md')) {
        const stem = lowerNorm.slice(0, -3);
        return byFilePath.get(stem) ?? byId.get(stem) ?? byBasename.get(stem) ?? null;
      }

      return null;
    },
  };
}

function computeRecencyFactor(updatedAt: string, nowMs: number): number {
  const ms = Date.parse(updatedAt);
  if (!Number.isFinite(ms)) return 0.5;
  const ageDays = Math.max(0, (nowMs - ms) / 86_400_000);
  // Half-life ~30 days for gentle recency tie-breaking
  return Math.exp((-Math.LN2 * ageDays) / 30);
}

interface ExplicitRelations {
  supersedesEdges: Array<{ source: string; target: string }>;
  linkEdges: Array<{
    source: string;
    target: string;
    weight?: number;
    label?: string;
    directed?: boolean;
  }>;
  explicitDegree: Map<string, number>;
}

const PERSISTED_MEMORY_EDGE_RELATIONS = [
  'supersedes',
  'superseded_by',
  'wikilink',
  'shared_anchor',
];

function extractExplicitRelations(
  entries: MemoryEntry[],
  resolver: LinkResolver,
  store?: SqliteIndexStore
): ExplicitRelations {
  const presentIds = new Set(entries.map((e) => e.id));
  const supersedesSeen = new Set<string>();
  const linkSeen = new Set<string>();
  const sharedAnchorSeen = new Set<string>();
  const supersedesEdges: Array<{ source: string; target: string }> = [];
  const linkEdges: Array<{
    source: string;
    target: string;
    weight?: number;
    label?: string;
    directed?: boolean;
  }> = [];
  const explicitDegree = new Map<string, number>();

  const bump = (id: string) => {
    explicitDegree.set(id, (explicitDegree.get(id) ?? 0) + 1);
  };

  for (const entry of entries) {
    if (entry.supersedes && entry.supersedes !== entry.id && presentIds.has(entry.supersedes)) {
      const key = `${entry.id}->${entry.supersedes}`;
      if (!supersedesSeen.has(key)) {
        supersedesSeen.add(key);
        supersedesEdges.push({ source: entry.id, target: entry.supersedes });
        bump(entry.id);
        bump(entry.supersedes);
      }
    }
    if (entry.supersededBy && entry.supersededBy !== entry.id && presentIds.has(entry.supersededBy)) {
      const key = `${entry.supersededBy}->${entry.id}`;
      if (!supersedesSeen.has(key)) {
        supersedesSeen.add(key);
        supersedesEdges.push({ source: entry.supersededBy, target: entry.id });
        bump(entry.supersededBy);
        bump(entry.id);
      }
    }

    const linkSourceText = entry.summary
      ? `${entry.summary}\n${entry.content}`
      : entry.content;
    for (const rawTarget of extractInternalLinkTargets(linkSourceText)) {
      const targetId = resolver.resolve(rawTarget);
      if (!targetId || targetId === entry.id || !presentIds.has(targetId)) {
        continue;
      }
      const key = `${entry.id}->${targetId}`;
      if (!linkSeen.has(key)) {
        linkSeen.add(key);
        linkEdges.push({
          source: entry.id,
          target: targetId,
          weight: 0.9,
          label: 'link',
          directed: true,
        });
        bump(entry.id);
        bump(targetId);
      }
    }

    // Merge persisted Schema v4 `memory_edges` so UI graph and retrieval graph share one source of truth
    if (store && typeof store.getEdgesForMemory === 'function') {
      let persistedEdges: ReturnType<SqliteIndexStore['getEdgesForMemory']> = [];
      try {
        persistedEdges = store.getEdgesForMemory(entry.id, {
          direction: 'out',
          relations: PERSISTED_MEMORY_EDGE_RELATIONS,
          limit: 32,
        });
      } catch {
        persistedEdges = [];
      }

      for (const edge of persistedEdges) {
        if (!edge.targetId || edge.targetId === entry.id || !presentIds.has(edge.targetId)) {
          continue;
        }
        if (edge.relation === 'supersedes') {
          const key = `${entry.id}->${edge.targetId}`;
          if (!supersedesSeen.has(key)) {
            supersedesSeen.add(key);
            supersedesEdges.push({ source: entry.id, target: edge.targetId });
            bump(entry.id);
            bump(edge.targetId);
          }
        } else if (edge.relation === 'superseded_by') {
          const key = `${edge.targetId}->${entry.id}`;
          if (!supersedesSeen.has(key)) {
            supersedesSeen.add(key);
            supersedesEdges.push({ source: edge.targetId, target: entry.id });
            bump(edge.targetId);
            bump(entry.id);
          }
        } else if (edge.relation === 'wikilink') {
          const key = `${entry.id}->${edge.targetId}`;
          if (!linkSeen.has(key)) {
            linkSeen.add(key);
            linkEdges.push({
              source: entry.id,
              target: edge.targetId,
              weight: round4(Math.min(1, Math.max(0.5, edge.weight || 0.9))),
              label: 'wikilink',
              directed: true,
            });
            bump(entry.id);
            bump(edge.targetId);
          }
        } else if (edge.relation === 'shared_anchor') {
          const [a, b] =
            entry.id < edge.targetId
              ? [entry.id, edge.targetId]
              : [edge.targetId, entry.id];
          const undirKey = `${a}<->${b}`;
          if (
            !sharedAnchorSeen.has(undirKey) &&
            !linkSeen.has(`${a}->${b}`) &&
            !linkSeen.has(`${b}->${a}`)
          ) {
            sharedAnchorSeen.add(undirKey);
            linkEdges.push({
              source: a,
              target: b,
              weight: round4(Math.min(0.95, Math.max(0.5, edge.weight || 0.75))),
              label: 'shared_anchor',
              directed: false,
            });
            bump(a);
            bump(b);
          }
        }
      }
    }
  }

  return { supersedesEdges, linkEdges, explicitDegree };
}

function computeSemanticEdges(
  entries: MemoryEntry[],
  vectors: Map<string, VectorRecord>,
  minSimilarity: number,
  maxPerNode: number
): GraphEdge[] {
  if (entries.length < 2 || maxPerNode <= 0) return [];

  const withVec: Array<{ id: string; vec: Float32Array; dims: number }> = [];
  for (const entry of entries) {
    const rec = vectors.get(entry.id);
    if (rec && rec.dimensions > 0 && rec.vector.length === rec.dimensions) {
      withVec.push({ id: entry.id, vec: rec.vector, dims: rec.dimensions });
    }
  }

  if (withVec.length < 2) return [];

  // Keep per-node top-K candidate lists first so candidate set stays O(N * K)
  const perNodeTop = new Map<string, Array<{ other: string; sim: number }>>();
  for (const item of withVec) {
    perNodeTop.set(item.id, []);
  }

  const pushCandidate = (
    list: Array<{ other: string; sim: number }>,
    other: string,
    sim: number
  ) => {
    if (list.length < maxPerNode) {
      list.push({ other, sim });
      list.sort((a, b) => b.sim - a.sim || a.other.localeCompare(b.other));
      return;
    }
    const worst = list[list.length - 1]!;
    if (sim > worst.sim || (sim === worst.sim && other < worst.other)) {
      list[list.length - 1] = { other, sim };
      list.sort((a, b) => b.sim - a.sim || a.other.localeCompare(b.other));
    }
  };

  for (let i = 0; i < withVec.length; i++) {
    const a = withVec[i]!;
    const listA = perNodeTop.get(a.id)!;
    for (let j = i + 1; j < withVec.length; j++) {
      const b = withVec[j]!;
      if (a.dims !== b.dims) continue;
      const sim = cosineSimilarity(a.vec, b.vec);
      if (!Number.isFinite(sim) || sim < minSimilarity) continue;
      pushCandidate(listA, b.id, sim);
      pushCandidate(perNodeTop.get(b.id)!, a.id, sim);
    }
  }

  // Merge undirected candidate pairs and sort strongest-first for strict degree cap
  const candidatePairs = new Map<string, { a: string; b: string; sim: number }>();
  for (const [id, list] of perNodeTop.entries()) {
    for (const item of list) {
      const [a, b] = id < item.other ? [id, item.other] : [item.other, id];
      const key = `${a}<->${b}`;
      const existing = candidatePairs.get(key);
      if (!existing || item.sim > existing.sim) {
        candidatePairs.set(key, { a, b, sim: item.sim });
      }
    }
  }

  const sortedPairs = Array.from(candidatePairs.values()).sort(
    (x, y) => y.sim - x.sim || x.a.localeCompare(y.a) || x.b.localeCompare(y.b)
  );

  const semDegree = new Map<string, number>();
  const edges: GraphEdge[] = [];

  for (const pair of sortedPairs) {
    const degA = semDegree.get(pair.a) ?? 0;
    const degB = semDegree.get(pair.b) ?? 0;
    if (degA >= maxPerNode || degB >= maxPerNode) continue;

    semDegree.set(pair.a, degA + 1);
    semDegree.set(pair.b, degB + 1);

    const weight = round4(Math.min(1, Math.max(0.01, pair.sim)));
    edges.push({
      id: `semantic:${pair.a}<->${pair.b}`,
      source: pair.a,
      target: pair.b,
      kind: 'semantic',
      weight,
      directed: false,
      label: `${Math.round(weight * 100)}%`,
    });
  }

  return edges;
}

function computeDirectSharedTagEdges(
  entries: MemoryEntry[],
  maxPerNode: number
): GraphEdge[] {
  if (entries.length < 2 || maxPerNode <= 0) return [];

  const tagSets = new Map<string, Set<string>>();
  const tagToEntries = new Map<string, string[]>();

  for (const entry of entries) {
    const set = new Set<string>();
    for (const raw of entry.tags ?? []) {
      const tag = normalizeTag(raw);
      if (!tag) continue;
      set.add(tag);
    }
    if (set.size > 0) {
      tagSets.set(entry.id, set);
      for (const tag of set) {
        const bucket = tagToEntries.get(tag) ?? [];
        bucket.push(entry.id);
        tagToEntries.set(tag, bucket);
      }
    }
  }

  const pairShared = new Map<string, { a: string; b: string; shared: string[] }>();
  for (const [tag, ids] of tagToEntries.entries()) {
    // Guard against overly broad single tags creating O(N^2) work
    if (ids.length < 2 || ids.length > 80) continue;
    for (let i = 0; i < ids.length; i++) {
      for (let j = i + 1; j < ids.length; j++) {
        const id1 = ids[i]!;
        const id2 = ids[j]!;
        const [a, b] = id1 < id2 ? [id1, id2] : [id2, id1];
        const key = `${a}<->${b}`;
        let rec = pairShared.get(key);
        if (!rec) {
          rec = { a, b, shared: [] };
          pairShared.set(key, rec);
        }
        rec.shared.push(tag);
      }
    }
  }

  const scored = Array.from(pairShared.values()).map((p) => {
    const setA = tagSets.get(p.a)!;
    const setB = tagSets.get(p.b)!;
    const union = setA.size + setB.size - p.shared.length;
    const jaccard = union > 0 ? p.shared.length / union : 0;
    return {
      ...p,
      jaccard,
      weight: round4(Math.min(0.85, 0.4 + 0.35 * jaccard)),
    };
  });

  scored.sort(
    (x, y) =>
      y.shared.length - x.shared.length ||
      y.jaccard - x.jaccard ||
      x.a.localeCompare(y.a) ||
      x.b.localeCompare(y.b)
  );

  const deg = new Map<string, number>();
  const edges: GraphEdge[] = [];
  for (const item of scored) {
    const degA = deg.get(item.a) ?? 0;
    const degB = deg.get(item.b) ?? 0;
    if (degA >= maxPerNode || degB >= maxPerNode) continue;
    deg.set(item.a, degA + 1);
    deg.set(item.b, degB + 1);
    const label =
      item.shared.length === 1
        ? `#${item.shared[0]}`
        : `#${item.shared[0]} +${item.shared.length - 1}`;
    edges.push({
      id: `tag:${item.a}<->${item.b}`,
      source: item.a,
      target: item.b,
      kind: 'tag',
      weight: item.weight,
      directed: false,
      label,
    });
  }

  return edges;
}

function resolveAllowedStatuses(options?: KnowledgeGraphOptions): MemoryStatus[] {
  if (options?.statuses && options.statuses.length > 0) {
    return Array.from(new Set(options.statuses));
  }
  const statuses: MemoryStatus[] = ['active'];
  if (options?.includeSuperseded) {
    statuses.push('superseded');
  }
  if (options?.includeInbox) {
    statuses.push('inbox');
  }
  return statuses;
}

function emptyGraphResult(
  focus?: { id: string; depth: number; found: boolean }
): KnowledgeGraphResult {
  const result: KnowledgeGraphResult = {
    nodes: [],
    edges: [],
    clusters: [],
    stats: {
      nodeCount: 0,
      memoryNodeCount: 0,
      hubNodeCount: 0,
      totalMemoriesMatching: 0,
      truncated: false,
      edgeCount: 0,
      clusterCount: 0,
      edgeCountsByKind: emptyEdgeCounts(),
      topHubs: [],
      scopes: {},
    },
  };
  if (focus) {
    result.focus = focus;
  }
  return result;
}

/**
 * Build a clean, anti-hairball Knowledge Graph from the SQLite hybrid index.
 *
 * Combines:
 * - Directed `supersedes` evolution lineage
 * - Directed explicit internal markdown/wikilink `link` edges
 * - Degree-capped `semantic` cosine-similarity edges from stored embeddings
 * - Optional constellation hubs (`scope:<name>` and recurring `tag:<name>`) or
 *   capped direct shared-tag links when `includeHubs` is false
 * - Local ego-graph (`focusId` + `depth`) and importance-ranked `maxNodes` scaling
 */
export function buildKnowledgeGraph(
  store: SqliteIndexStore,
  options?: KnowledgeGraphOptions & TopicClusterOptions,
  now?: Date
): KnowledgeGraphResult {
  const candidateNowMs = (now ?? new Date()).getTime();
  const nowMs = Number.isFinite(candidateNowMs) ? candidateNowMs : Date.now();
  const scopeFilter = options?.scope?.trim() || undefined;
  const typeFilter =
    options?.types && options.types.length > 0 ? options.types : undefined;
  const statuses = resolveAllowedStatuses(options);
  const includeHubs = options?.includeHubs ?? true;
  const rawMinSim = options?.minSimilarity;
  const minSimilarity = Math.max(
    0,
    Math.min(
      1,
      typeof rawMinSim === 'number' && Number.isFinite(rawMinSim)
        ? rawMinSim
        : DEFAULT_GRAPH_MIN_SIMILARITY
    )
  );
  const rawMaxSem = options?.maxSemanticEdgesPerNode;
  const maxSemanticPerNode = Math.max(
    1,
    Math.min(
      10,
      Math.floor(
        typeof rawMaxSem === 'number' && Number.isFinite(rawMaxSem)
          ? rawMaxSem
          : DEFAULT_MAX_SEMANTIC_EDGES_PER_NODE
      )
    )
  );
  const rawMaxNodes = options?.maxNodes;
  const maxNodes = Math.max(
    1,
    Math.min(
      500,
      Math.floor(
        typeof rawMaxNodes === 'number' && Number.isFinite(rawMaxNodes)
          ? rawMaxNodes
          : DEFAULT_GRAPH_MAX_NODES
      )
    )
  );
  const allowedEdgeKinds = new Set<GraphEdgeKind>(
    options?.edgeKinds && options.edgeKinds.length > 0
      ? options.edgeKinds
      : GRAPH_EDGE_KINDS
  );
  const focusId = options?.focusId?.trim() || undefined;
  const rawDepth = options?.depth;
  const depth = Math.max(
    1,
    Math.min(
      3,
      Math.floor(
        typeof rawDepth === 'number' && Number.isFinite(rawDepth) ? rawDepth : 1
      )
    )
  );

  let entries = store.listEntries({
    statuses,
    types: typeFilter,
    scope: scopeFilter,
  });

  // Exclude expired TTL entries from default active graph (unless explicitly queried by statuses or focused)
  if (!options?.statuses) {
    entries = entries.filter(
      (e) => e.id === focusId || !isEntryExpired(e, nowMs)
    );
  }

  // If focusing a specific memory ID that exists in the store (e.g. a superseded node),
  // include it even when default status filter would hide it (unless excluded by scope/type).
  if (
    focusId &&
    !focusId.startsWith('scope:') &&
    !focusId.startsWith('tag:') &&
    !entries.some((e) => e.id === focusId)
  ) {
    const focusedEntry = store.getEntry(focusId);
    if (
      focusedEntry &&
      (!scopeFilter || focusedEntry.scope === scopeFilter) &&
      (!typeFilter || typeFilter.includes(focusedEntry.type))
    ) {
      entries = [...entries, focusedEntry];
    }
  }

  const totalMemoriesMatching = entries.length;
  if (entries.length === 0) {
    return emptyGraphResult(
      focusId ? { id: focusId, depth, found: false } : undefined
    );
  }

  // Quick explicit relation pass (combining Markdown links + persisted Schema v4 `memory_edges`)
  const fullResolver = buildLinkResolver(entries);
  const fullExplicit = extractExplicitRelations(entries, fullResolver, store);

  const importanceById = new Map<string, number>();
  for (const entry of entries) {
    const expDeg = fullExplicit.explicitDegree.get(entry.id) ?? 0;
    const score =
      expDeg * 3.0 +
      Math.log1p(Math.max(0, entry.accessCount ?? 0)) * 2.0 +
      Math.max(0, Math.min(1, entry.confidence ?? 1)) * 1.5 +
      computeRecencyFactor(entry.updatedAt, nowMs) * 2.0;
    importanceById.set(entry.id, score);
  }

  const sortEntriesByImportance = (list: MemoryEntry[]): MemoryEntry[] =>
    [...list].sort((a, b) => {
      const diff = (importanceById.get(b.id) ?? 0) - (importanceById.get(a.id) ?? 0);
      if (Math.abs(diff) > 1e-9) return diff;
      const timeCmp = b.updatedAt.localeCompare(a.updatedAt);
      if (timeCmp !== 0) return timeCmp;
      return a.id.localeCompare(b.id);
    });

  let selectedEntries: MemoryEntry[];
  let truncated = false;
  let hopByNodeId: Map<string, number> | null = null;
  let focusInfo: { id: string; depth: number; found: boolean } | undefined;

  if (!focusId) {
    if (entries.length > maxNodes) {
      selectedEntries = sortEntriesByImportance(entries).slice(0, maxNodes);
      truncated = true;
    } else {
      selectedEntries = sortEntriesByImportance(entries);
    }
  } else {
    // Ego-graph mode
    const entryById = new Map(entries.map((e) => [e.id, e]));
    let workingEntries = entries;

    // For very large vaults, keep working set bounded while preserving focus & explicit neighbors
    const MAX_EGO_WORKING_SET = 400;
    if (workingEntries.length > MAX_EGO_WORKING_SET) {
      const keepIds = new Set<string>();
      if (entryById.has(focusId)) keepIds.add(focusId);
      if (focusId.startsWith('scope:')) {
        const s = focusId.slice('scope:'.length);
        for (const e of workingEntries) {
          if (e.scope === s) keepIds.add(e.id);
        }
      } else if (focusId.startsWith('tag:')) {
        const t = normalizeTag(focusId.slice('tag:'.length));
        for (const e of workingEntries) {
          if (e.tags.some((tag) => normalizeTag(tag) === t)) keepIds.add(e.id);
        }
      }
      for (const edge of [...fullExplicit.supersedesEdges, ...fullExplicit.linkEdges]) {
        if (keepIds.has(edge.source)) keepIds.add(edge.target);
        if (keepIds.has(edge.target)) keepIds.add(edge.source);
      }
      const ranked = sortEntriesByImportance(workingEntries);
      const bounded: MemoryEntry[] = [];
      for (const e of ranked) {
        if (keepIds.has(e.id)) bounded.push(e);
      }
      for (const e of ranked) {
        if (bounded.length >= MAX_EGO_WORKING_SET) break;
        if (!keepIds.has(e.id)) bounded.push(e);
      }
      workingEntries = bounded;
    }

    const workingResolver = buildLinkResolver(workingEntries);
    const workingExplicit = extractExplicitRelations(workingEntries, workingResolver, store);
    const workingVectors = allowedEdgeKinds.has('semantic')
      ? store.getVectors(workingEntries.map((e) => e.id))
      : new Map<string, VectorRecord>();
    const workingSemantic = allowedEdgeKinds.has('semantic')
      ? computeSemanticEdges(
          workingEntries,
          workingVectors,
          minSimilarity,
          maxSemanticPerNode
        )
      : [];
    const workingDirectTag = allowedEdgeKinds.has('tag')
      ? computeDirectSharedTagEdges(
          workingEntries,
          DEFAULT_MAX_DIRECT_TAG_EDGES_PER_NODE
        )
      : [];

    // Build memory-to-memory adjacency for meaningful BFS (avoids exploding through scope hubs)
    const adj = new Map<string, Set<string>>();
    const addAdj = (u: string, v: string) => {
      let su = adj.get(u);
      if (!su) {
        su = new Set();
        adj.set(u, su);
      }
      su.add(v);
      let sv = adj.get(v);
      if (!sv) {
        sv = new Set();
        adj.set(v, sv);
      }
      sv.add(u);
    };

    if (allowedEdgeKinds.has('supersedes')) {
      for (const e of workingExplicit.supersedesEdges) addAdj(e.source, e.target);
    }
    if (allowedEdgeKinds.has('link')) {
      for (const e of workingExplicit.linkEdges) addAdj(e.source, e.target);
    }
    for (const e of workingSemantic) addAdj(e.source, e.target);
    for (const e of workingDirectTag) addAdj(e.source, e.target);

    hopByNodeId = new Map<string, number>();
    const queue: Array<{ id: string; hop: number }> = [];

    if (focusId.startsWith('scope:')) {
      const targetScope = focusId.slice('scope:'.length);
      let members = workingEntries.filter((e) => e.scope === targetScope);
      if (members.length === 0) {
        const autoForFocus = assignTopicClusters(workingEntries, options);
        members = workingEntries.filter(
          (e) => autoForFocus.byEntryId.get(e.id)?.id === targetScope
        );
      }
      if (members.length === 0) {
        return emptyGraphResult({ id: focusId, depth, found: false });
      }
      focusInfo = { id: focusId, depth, found: true };
      hopByNodeId.set(focusId, 0);
      for (const m of members) {
        hopByNodeId.set(m.id, 1);
        queue.push({ id: m.id, hop: 1 });
      }
    } else if (focusId.startsWith('tag:')) {
      const targetTag = normalizeTag(focusId.slice('tag:'.length));
      const members = workingEntries.filter((e) =>
        e.tags.some((t) => normalizeTag(t) === targetTag)
      );
      if (members.length === 0) {
        return emptyGraphResult({ id: focusId, depth, found: false });
      }
      focusInfo = { id: focusId, depth, found: true };
      hopByNodeId.set(focusId, 0);
      for (const m of members) {
        hopByNodeId.set(m.id, 1);
        queue.push({ id: m.id, hop: 1 });
      }
    } else {
      const start = workingEntries.find((e) => e.id === focusId);
      if (!start) {
        return emptyGraphResult({ id: focusId, depth, found: false });
      }
      focusInfo = { id: focusId, depth, found: true };
      hopByNodeId.set(start.id, 0);
      queue.push({ id: start.id, hop: 0 });
    }

    let head = 0;
    while (head < queue.length) {
      const cur = queue[head++]!;
      if (cur.hop >= depth) continue;
      const neighbors = adj.get(cur.id);
      if (!neighbors) continue;
      for (const nextId of neighbors) {
        if (!hopByNodeId.has(nextId)) {
          hopByNodeId.set(nextId, cur.hop + 1);
          queue.push({ id: nextId, hop: cur.hop + 1 });
        }
      }
    }

    const reachable = workingEntries.filter((e) => hopByNodeId!.has(e.id));
    reachable.sort((a, b) => {
      const hopDiff = (hopByNodeId!.get(a.id) ?? 99) - (hopByNodeId!.get(b.id) ?? 99);
      if (hopDiff !== 0) return hopDiff;
      const impDiff = (importanceById.get(b.id) ?? 0) - (importanceById.get(a.id) ?? 0);
      if (Math.abs(impDiff) > 1e-9) return impDiff;
      return a.id.localeCompare(b.id);
    });

    if (reachable.length > maxNodes) {
      selectedEntries = reachable.slice(0, maxNodes);
      truncated = true;
    } else {
      selectedEntries = reachable;
    }
  }

  // Build final edges over `selectedEntries`
  const edgeMap = new Map<string, GraphEdge>();
  const addEdge = (edge: GraphEdge) => {
    if (!allowedEdgeKinds.has(edge.kind)) return;
    if (edge.source === edge.target) return;
    if (!edgeMap.has(edge.id)) {
      edgeMap.set(edge.id, edge);
    }
  };

  const selectedResolver = buildLinkResolver(selectedEntries);
  const selectedExplicit = extractExplicitRelations(selectedEntries, selectedResolver, store);

  if (allowedEdgeKinds.has('supersedes')) {
    for (const rel of selectedExplicit.supersedesEdges) {
      addEdge({
        id: `supersedes:${rel.source}->${rel.target}`,
        source: rel.source,
        target: rel.target,
        kind: 'supersedes',
        weight: 1.0,
        directed: true,
        label: 'supersedes',
      });
    }
  }

  if (allowedEdgeKinds.has('link')) {
    for (const rel of selectedExplicit.linkEdges) {
      const directed = rel.directed !== false;
      addEdge({
        id: directed
          ? `link:${rel.source}->${rel.target}`
          : `link:${rel.source}<->${rel.target}`,
        source: rel.source,
        target: rel.target,
        kind: 'link',
        weight: rel.weight ?? 0.9,
        directed,
        label: rel.label ?? 'link',
      });
    }
  }

  if (allowedEdgeKinds.has('semantic')) {
    const vectors = store.getVectors(selectedEntries.map((e) => e.id));
    const semEdges = computeSemanticEdges(
      selectedEntries,
      vectors,
      minSimilarity,
      maxSemanticPerNode
    );
    for (const edge of semEdges) {
      addEdge(edge);
    }
  }

  // Compute deterministic auto-topic clusters (splits dominant global scope into 2-6 readable topics)
  const topicAssignment = assignTopicClusters(selectedEntries, options);
  const getClusterMeta = (entry: MemoryEntry): ClusterMetadata =>
    topicAssignment.byEntryId.get(entry.id) ?? {
      id: entry.scope,
      label: humanizeScope(entry.scope),
      subtitle: `${humanizeScope(entry.scope)} 主题记忆`,
      colorIndex: stableColorIndex(entry.scope),
    };

  // Build memory nodes
  const memoryNodes: GraphNode[] = selectedEntries.map((entry) => {
    const hop = hopByNodeId?.get(entry.id);
    const clusterMeta = getClusterMeta(entry);
    const takeaway = extractCleanTakeaway(
      entry.summary?.trim() ? entry.summary : entry.content,
      entry.title
    );
    return {
      id: entry.id,
      kind: 'memory',
      title: entry.title,
      type: entry.type,
      scope: entry.scope,
      tags: entry.tags ?? [],
      status: entry.status,
      trustLevel: resolveTrustLevel(entry.trustLevel, entry.status),
      summary: normalizeSummaryPreview(entry),
      takeaway,
      accessCount: entry.accessCount ?? 0,
      confidence: entry.confidence ?? 1,
      updatedAt: entry.updatedAt,
      degree: 0,
      cluster: clusterMeta.id,
      clusterLabel: clusterMeta.label,
      filePath: entry.filePath,
      ...(entry.supersedes ? { supersedes: entry.supersedes } : {}),
      ...(entry.supersededBy ? { supersededBy: entry.supersededBy } : {}),
      ...(focusId && entry.id === focusId ? { isFocus: true } : {}),
      ...(hop !== undefined ? { hop } : {}),
    };
  });

  // Build optional scope/topic & recurring tag hubs (or direct shared-tag edges if hubs disabled)
  const hubNodes: GraphNode[] = [];
  const scopeHubIdByCluster = new Map<string, string>();

  if (includeHubs) {
    if (allowedEdgeKinds.has('scope')) {
      const byCluster = new Map<string, { meta: ClusterMetadata; members: MemoryEntry[] }>();
      for (const entry of selectedEntries) {
        const meta = getClusterMeta(entry);
        let group = byCluster.get(meta.id);
        if (!group) {
          group = { meta, members: [] };
          byCluster.set(meta.id, group);
        }
        group.members.push(entry);
      }

      for (const [clusterId, { meta, members }] of byCluster.entries()) {
        const hubId = `scope:${clusterId}`;
        scopeHubIdByCluster.set(clusterId, hubId);
        const latestUpdatedAt = members.reduce(
          (max, e) => (e.updatedAt > max ? e.updatedAt : max),
          members[0]!.updatedAt
        );
        const hubHop = hopByNodeId?.get(hubId);
        const hubTitle = topicAssignment.autoClustered ? meta.label : clusterId;
        hubNodes.push({
          id: hubId,
          kind: 'scope',
          title: hubTitle,
          scope: members[0]!.scope,
          tags: [],
          summary: meta.subtitle || `${members.length} memories in ${meta.label}`,
          takeaway: meta.subtitle || `${members.length} 条记忆`,
          accessCount: 0,
          confidence: 1,
          updatedAt: latestUpdatedAt,
          degree: 0,
          cluster: clusterId,
          clusterLabel: meta.label,
          memberCount: members.length,
          ...(focusId && hubId === focusId ? { isFocus: true } : {}),
          ...(hubHop !== undefined ? { hop: hubHop } : {}),
        });
        for (const member of members) {
          addEdge({
            id: `scope:${hubId}<->${member.id}`,
            source: hubId,
            target: member.id,
            kind: 'scope',
            weight: 0.45,
            directed: false,
            label: meta.label,
          });
        }
      }
    }

    if (allowedEdgeKinds.has('tag')) {
      const byTag = new Map<string, MemoryEntry[]>();
      for (const entry of selectedEntries) {
        const seen = new Set<string>();
        for (const raw of entry.tags ?? []) {
          const tag = normalizeTag(raw);
          if (!tag || seen.has(tag)) continue;
          seen.add(tag);
          const list = byTag.get(tag) ?? [];
          list.push(entry);
          byTag.set(tag, list);
        }
      }

      const focusedTag =
        focusId && focusId.startsWith('tag:')
          ? normalizeTag(focusId.slice('tag:'.length))
          : undefined;

      const recurringTags = Array.from(byTag.entries())
        .filter(([tag, members]) => members.length >= 2 || tag === focusedTag)
        .sort((a, b) => {
          if (focusedTag) {
            if (a[0] === focusedTag && b[0] !== focusedTag) return -1;
            if (b[0] === focusedTag && a[0] !== focusedTag) return 1;
          }
          return b[1].length - a[1].length || a[0].localeCompare(b[0]);
        })
        .slice(0, DEFAULT_MAX_TAG_HUBS);

      for (const [tag, members] of recurringTags) {
        const hubId = `tag:${tag}`;
        // Assign majority cluster so tag hub floats near its primary constellation
        const clusterCounts = new Map<string, { count: number; meta: ClusterMetadata }>();
        for (const m of members) {
          const meta = getClusterMeta(m);
          const prev = clusterCounts.get(meta.id);
          if (prev) {
            prev.count += 1;
          } else {
            clusterCounts.set(meta.id, { count: 1, meta });
          }
        }
        const primaryClusterMeta = Array.from(clusterCounts.values()).sort(
          (a, b) => b.count - a.count || a.meta.id.localeCompare(b.meta.id)
        )[0]!.meta;
        const latestUpdatedAt = members.reduce(
          (max, e) => (e.updatedAt > max ? e.updatedAt : max),
          members[0]!.updatedAt
        );
        const hubHop = hopByNodeId?.get(hubId);

        hubNodes.push({
          id: hubId,
          kind: 'tag',
          title: `#${tag}`,
          scope: members[0]!.scope,
          tags: [tag],
          summary: `${members.length} memories tagged #${tag}`,
          takeaway: `${members.length} 条记忆包含 #${tag}`,
          accessCount: 0,
          confidence: 1,
          updatedAt: latestUpdatedAt,
          degree: 0,
          cluster: primaryClusterMeta.id,
          clusterLabel: primaryClusterMeta.label,
          memberCount: members.length,
          ...(focusId && hubId === focusId ? { isFocus: true } : {}),
          ...(hubHop !== undefined ? { hop: hubHop } : {}),
        });

        for (const member of members) {
          addEdge({
            id: `tag:${hubId}<->${member.id}`,
            source: hubId,
            target: member.id,
            kind: 'tag',
            weight: 0.5,
            directed: false,
            label: `#${tag}`,
          });
        }
      }
    }
  } else if (allowedEdgeKinds.has('tag')) {
    const directTagEdges = computeDirectSharedTagEdges(
      selectedEntries,
      DEFAULT_MAX_DIRECT_TAG_EDGES_PER_NODE
    );
    for (const edge of directTagEdges) {
      addEdge(edge);
    }
  }

  const edges = Array.from(edgeMap.values());

  // Compute exact degrees from final edges
  const degreeById = new Map<string, number>();
  const edgeCountsByKind = emptyEdgeCounts();
  for (const edge of edges) {
    degreeById.set(edge.source, (degreeById.get(edge.source) ?? 0) + 1);
    degreeById.set(edge.target, (degreeById.get(edge.target) ?? 0) + 1);
    edgeCountsByKind[edge.kind] = (edgeCountsByKind[edge.kind] ?? 0) + 1;
  }

  for (const node of memoryNodes) {
    node.degree = degreeById.get(node.id) ?? 0;
  }

  const activeHubNodes: GraphNode[] = [];
  for (const hub of hubNodes) {
    hub.degree = degreeById.get(hub.id) ?? 0;
    if (hub.degree > 0 || (focusId && hub.id === focusId)) {
      activeHubNodes.push(hub);
    }
  }

  // Deterministic ordering: memory nodes (focus first, then highest degree/recency), then hubs
  memoryNodes.sort((a, b) => {
    if (a.isFocus && !b.isFocus) return -1;
    if (!a.isFocus && b.isFocus) return 1;
    if (b.degree !== a.degree) return b.degree - a.degree;
    const tCmp = b.updatedAt.localeCompare(a.updatedAt);
    if (tCmp !== 0) return tCmp;
    return a.id.localeCompare(b.id);
  });

  activeHubNodes.sort((a, b) => {
    if (a.isFocus && !b.isFocus) return -1;
    if (!a.isFocus && b.isFocus) return 1;
    if (a.kind !== b.kind) return a.kind === 'scope' ? -1 : 1;
    if (b.degree !== a.degree) return b.degree - a.degree;
    return a.id.localeCompare(b.id);
  });

  const nodes = [...memoryNodes, ...activeHubNodes];
  const finalHubIds = new Set(activeHubNodes.map((h) => h.id));

  // Build topic/scope clusters & raw scope stats
  const clusterGroups = new Map<
    string,
    { meta: ClusterMetadata; count: number; tagCounts: Map<string, number> }
  >();
  const scopes: Record<string, number> = {};
  for (const mem of memoryNodes) {
    scopes[mem.scope] = (scopes[mem.scope] ?? 0) + 1;
    let group = clusterGroups.get(mem.cluster);
    if (!group) {
      const meta = topicAssignment.clusters.get(mem.cluster) ?? {
        id: mem.cluster,
        label: mem.clusterLabel ?? humanizeScope(mem.cluster),
        subtitle: `${mem.clusterLabel ?? humanizeScope(mem.cluster)} 主题记忆`,
        colorIndex: stableColorIndex(mem.cluster),
      };
      group = { meta, count: 0, tagCounts: new Map() };
      clusterGroups.set(mem.cluster, group);
    }
    group.count += 1;
    for (const raw of mem.tags) {
      const tag = normalizeTag(raw);
      if (!tag) continue;
      group.tagCounts.set(tag, (group.tagCounts.get(tag) ?? 0) + 1);
    }
  }

  const clusters: GraphCluster[] = Array.from(clusterGroups.entries())
    .map(([clusterId, group]) => {
      const hubCandidate = scopeHubIdByCluster.get(clusterId);
      const topTags = Array.from(group.tagCounts.entries())
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .slice(0, 5)
        .map(([tag]) => tag);
      return {
        id: clusterId,
        label: group.meta.label,
        subtitle: group.meta.subtitle,
        colorIndex: group.meta.colorIndex,
        count: group.count,
        ...(hubCandidate && finalHubIds.has(hubCandidate)
          ? { hubNodeId: hubCandidate }
          : {}),
        topTags,
      };
    })
    .sort((a, b) => b.count - a.count || a.id.localeCompare(b.id));

  // Build evolution chains ("old experience -> new decision") from supersedes edges & metadata
  const memNodeById = new Map(memoryNodes.map((n) => [n.id, n]));
  const evolutionSeen = new Set<string>();
  const evolutionChains: GraphEvolutionChain[] = [];

  for (const rel of selectedExplicit.supersedesEdges) {
    const newNode = memNodeById.get(rel.source);
    const oldNode = memNodeById.get(rel.target);
    if (!newNode || !oldNode) continue;
    const key = `${oldNode.id}->${newNode.id}`;
    if (evolutionSeen.has(key)) continue;
    evolutionSeen.add(key);
    evolutionChains.push({
      fromId: oldNode.id,
      fromTitle: oldNode.title,
      toId: newNode.id,
      toTitle: newNode.title,
      cluster: newNode.cluster,
      clusterLabel: newNode.clusterLabel,
      date: (newNode.updatedAt || '').slice(0, 10),
    });
  }

  // Also capture supersedes links whose older predecessor was filtered out (default active-only view)
  const missingPredecessorIds: string[] = [];
  for (const entry of selectedEntries) {
    if (!entry.supersedes || entry.supersedes === entry.id) continue;
    const key = `${entry.supersedes}->${entry.id}`;
    if (evolutionSeen.has(key)) continue;
    missingPredecessorIds.push(entry.supersedes);
  }
  const missingPredecessors =
    missingPredecessorIds.length > 0
      ? store.getEntriesByIds(Array.from(new Set(missingPredecessorIds)))
      : new Map<string, MemoryEntry>();

  for (const entry of selectedEntries) {
    if (!entry.supersedes || entry.supersedes === entry.id) continue;
    const key = `${entry.supersedes}->${entry.id}`;
    if (evolutionSeen.has(key)) continue;
    const oldEntry = missingPredecessors.get(entry.supersedes);
    const newNode = memNodeById.get(entry.id);
    if (!oldEntry || !newNode) continue;
    evolutionSeen.add(key);
    evolutionChains.push({
      fromId: oldEntry.id,
      fromTitle: oldEntry.title,
      toId: newNode.id,
      toTitle: newNode.title,
      cluster: newNode.cluster,
      clusterLabel: newNode.clusterLabel,
      date: (newNode.updatedAt || '').slice(0, 10),
    });
  }

  evolutionChains.sort(
    (a, b) => b.date.localeCompare(a.date) || a.toId.localeCompare(b.toId)
  );

  const topHubs: GraphHubSummary[] = [...nodes]
    .filter((n) => n.degree > 0)
    .sort(
      (a, b) =>
        b.degree - a.degree ||
        b.accessCount - a.accessCount ||
        a.id.localeCompare(b.id)
    )
    .slice(0, 8)
    .map((n) => ({
      id: n.id,
      kind: n.kind,
      title: n.title,
      degree: n.degree,
      scope: n.scope,
      ...(n.type ? { type: n.type } : {}),
    }));

  const stats: GraphStats = {
    nodeCount: nodes.length,
    memoryNodeCount: memoryNodes.length,
    hubNodeCount: activeHubNodes.length,
    totalMemoriesMatching,
    truncated,
    edgeCount: edges.length,
    clusterCount: clusters.length,
    edgeCountsByKind,
    topHubs,
    scopes,
  };

  const result: KnowledgeGraphResult = {
    nodes,
    edges,
    clusters,
    stats,
    evolutionChains,
  };
  if (focusInfo) {
    result.focus = focusInfo;
  }
  return result;
}
