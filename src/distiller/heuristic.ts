import fsSync from 'node:fs';
import path from 'node:path';
import type {
  DistillCandidate,
  DistillContext,
  Distiller,
  MemoryType,
  RawDocument,
} from '../types.js';
import { redactSecrets } from '../connectors/redact.js';
import {
  extractBilingualKeywords,
  extractHardAnchors,
} from '../vault/extract.js';

type DistillableType = Extract<
  MemoryType,
  'decision' | 'lesson' | 'preference' | 'fact' | 'rule' | 'postmortem'
>;

export type InboxTriageBucket = 'recommended' | 'duplicate' | 'chatter';

/** Strict minimum similarity required before surfacing a duplicate warning in Inbox. */
export const INBOX_DUPLICATE_THRESHOLD = 0.75;

export interface ChatterDetectionOptions {
  /** User-defined custom noise patterns (regex or literal strings) from vault config `distiller.customNoisePatterns`. */
  customNoisePatterns?: readonly string[];
}

export interface HeuristicDistillerOptions {
  /** User-defined custom noise patterns (regex or literal strings) from vault config `distiller.customNoisePatterns`. */
  customNoisePatterns?: readonly string[];
}

export interface InboxCandidateInput {
  title: string;
  content: string;
  summary?: string;
  confidence?: number;
  /** Optional user-defined custom noise patterns from vault config. */
  customNoisePatterns?: readonly string[];
  similar?: {
    id?: string;
    title?: string;
    similarity: number;
  } | null;
}

export interface InboxClassificationResult {
  bucket: InboxTriageBucket;
  bucketReason?: string;
  takeaway: string;
}

interface SignalRule {
  type: DistillableType;
  pattern: RegExp;
  weight: number;
  label: string;
}

const SIGNAL_RULES: SignalRule[] = [
  // Explicit Rules / Hard Policies (ZH + EN)
  {
    type: 'rule',
    pattern: /^(?:hard\s+rule|rule|policy|铁律|硬规则|强制规则|强制规范|规则)\s*[:：]/i,
    weight: 0.44,
    label: 'explicit-rule',
  },

  // Explicit Incident Postmortems (ZH + EN)
  {
    type: 'postmortem',
    pattern: /^(?:incident\s+postmortem|postmortem|事故复盘|故障复盘)\s*[:：]/i,
    weight: 0.44,
    label: 'explicit-postmortem',
  },

  // Decisions (ZH + EN)
  {
    type: 'decision',
    pattern: /(?:架构决定|最终决定|决定选型|决定采用|最终采用|统一采用|确定使用|改为使用|方案定为|决定用|改用|选型)/i,
    weight: 0.32,
    label: 'zh-decision',
  },
  {
    type: 'decision',
    pattern: /\b(?:architecture decision|we decided|decided to|decision:|we chose|we will use|switched to|switching to|adopted|going with|selected\s+.+\s+instead of)\b/i,
    weight: 0.32,
    label: 'en-decision',
  },
  {
    type: 'decision',
    pattern: /(?:决定|选择.+作为|放弃.+改用)/i,
    weight: 0.24,
    label: 'zh-decision-soft',
  },

  // Lessons / Root cause / Pitfalls / Fixes (ZH + EN)
  {
    type: 'lesson',
    pattern: /(?:根因在于|根因是|根因[：:]|踩坑|踩了个坑|坑在于|教训|复盘|排查发现|修复方案|解决办法|解决方案)/i,
    weight: 0.34,
    label: 'zh-lesson',
  },
  {
    type: 'lesson',
    pattern: /\b(?:root cause|lesson learned|postmortem|gotcha|pitfall|workaround|the issue was|caused by|resolved by|fixed by|fix:|takeaway|turned out that)\b/i,
    weight: 0.34,
    label: 'en-lesson',
  },
  {
    type: 'lesson',
    pattern: /(?:修复了|原因是|避免.+问题|注意.+坑|报错是因为|导致了)/i,
    weight: 0.24,
    label: 'zh-lesson-soft',
  },
  {
    type: 'lesson',
    pattern: /\b(?:fixed\b|bug was\b|fails when\b|breaks if\b|avoid\s+\w+ing)\b/i,
    weight: 0.22,
    label: 'en-lesson-soft',
  },

  // Preferences / Rules / Conventions (ZH + EN)
  {
    type: 'preference',
    pattern: /(?:以后默认|默认使用|默认用|我的偏好|偏好[：:]|不要使用|不要再用|别再用|以后别|禁止使用|禁止|一律使用|一律用|统一用|优先使用|请总是|请不要|永远不要|切记不要)/i,
    weight: 0.34,
    label: 'zh-preference',
  },
  {
    type: 'preference',
    pattern: /\b(?:always use|never use|by default|from now on|my preference|i prefer|we prefer|prefer\s+.+\s+over|do not use|don't use|rule of thumb|convention:)\b/i,
    weight: 0.34,
    label: 'en-preference',
  },
  {
    type: 'preference',
    pattern: /(?:偏好|习惯用|尽量用|不要用|记住.+风格)/i,
    weight: 0.24,
    label: 'zh-preference-soft',
  },

  // Concrete Facts / Operational Config (ZH + EN)
  {
    type: 'fact',
    pattern: /(?:配置在|路径是|端口是|监听端口|部署在|环境变量|仓库地址|服务位于|架构是|版本号是)/i,
    weight: 0.28,
    label: 'zh-fact',
  },
  {
    type: 'fact',
    pattern: /\b(?:configured at|hosted on|listens? on port|listening on port|stored in|endpoint is|environment variable|env var|runs on|deployed to)\b/i,
    weight: 0.28,
    label: 'en-fact',
  },
];

const UNCERTAINTY_PATTERN =
  /(?:\b(?:maybe|might|perhaps|not sure|guess|probably|todo)\b|可能|也许|不确定|大概|猜测)/i;

const FILLER_PREFIX_PATTERN =
  /^(?:(?:yes|yeah|yep|right|correct|sure|ok(?:ay)?|got it|understood|great|thanks|thank you|here(?:'s| is)[^:]*:|不对|好的|没问题|明白|收到|谢谢)[,，.。!！?？]*\s*)+/i;

const PURE_FILLER_PATTERN =
  /^(?:ok|okay|yes|no|sure|thanks|thank you|got it|sounds good|lgtm|好的|没问题|谢谢|收到|明白|行|可以|嗯)[.!?。！？\s]*$/i;

/* ============================================================================
 * Noise / Chatter & Subagent Prompt Boilerplate Detection
 * ============================================================================ */

interface ChatterRule {
  pattern: RegExp;
  reason: string;
}

const SUBAGENT_PROMPT_RULES: ChatterRule[] = [
  { pattern: /直到文件末尾/, reason: '子代理系统提示词碎片' },
  { pattern: /禁止遗漏任何会话/, reason: '子代理系统提示词碎片' },
  { pattern: /禁止调用\s*`?[a-z_][a-z0-9_-]{2,}`?/i, reason: '子代理系统提示词碎片' },
  { pattern: /只使用\s*`?[a-z_][a-z0-9_-]{2,}`?/i, reason: '子代理系统提示词碎片' },
  { pattern: /分块读取/, reason: '子代理系统提示词碎片' },
  {
    pattern:
      /(?:^|[\n。；;！!？?\s])(?:你是|请作为|你现在是)\s*[\u4e00-\u9fffA-Za-z0-9_-]{2,20}(?:审计师|助手|专家|评审|顾问)[，,。；;:\s]/,
    reason: '子代理角色设定提示词',
  },
  {
    pattern:
      /\byou are (?:a|an)\s+[a-z0-9 _-]{2,40}(?:auditor|reviewer|assistant|agent)\b[\s\S]{0,80}\b(?:output|format|report|json)\b/i,
    reason: '子代理角色设定提示词',
  },
  { pattern: /严格按\s*json\s*格式输出/i, reason: '子代理输出格式提示词' },
  { pattern: /不要包含(?:任何)?(?:解释文字|markdown\s*代码块)/i, reason: '子代理输出格式提示词' },
  { pattern: /\bfile ownership\s*\(strict\b/i, reason: '子代理任务提示词碎片' },
  { pattern: /\bstrict workspace\s*&\s*file ownership\b/i, reason: '子代理任务提示词碎片' },
  { pattern: /\bdo not touch\b[\s\S]{0,80}\byou own\b/i, reason: '子代理任务提示词碎片' },
  { pattern: /\byou are this swarm['’]s\b/i, reason: '子代理系统提示词碎片' },
  { pattern: /\byou have just started\b[\s\S]{0,80}\b(?:assignment|board|swarm)\b/i, reason: '子代理系统提示词碎片' },
  { pattern: /你是严格的工程复盘分析师/, reason: '子代理角色设定提示词' },
  {
    pattern:
      /(?:^|\n)\s*@?[a-z][a-z0-9_-]{1,28}\s*[：:]\s*(?:改造|审查|按刚才|负责|实现|修复|排查|核查|补充|跟进|验证|重构|同步|清理|检查|继续|接手)/i,
    reason: '多代理任务指派语句',
  },
];

const AI_PROGRESS_CHATTER_RULES: ChatterRule[] = [
  { pattern: /\bwaiting for (?:completion|the result|background|tests? to finish)\b/i, reason: 'AI 过程等待播报' },
  { pattern: /\bre-?r(?:unning|an)\s+(?:make\s+test|pytest|vitest|npm\s+test|go\s+test)\b/i, reason: '临时测试重跑日志' },
  { pattern: /\b(?:executed|ran|running)\s+make\s+[a-z0-9_-]+\s*&&\s*make\s+[a-z0-9_-]+/i, reason: '临时构建命令播报' },
  { pattern: /(?:实测|测试|验证|排查|执行|扫描)完成后(?:我会|再|将)(?:汇总|回报|同步|整理|输出)/, reason: 'AI 进度汇报水话' },
  { pattern: /(?:^|[\s，,。；;])(?:正在测试|已完成测试|等待测试完成|等待执行完成|正在验证|正在跑测试)/, reason: 'AI 测试进度播报' },
  { pattern: /\bchecking git status\b.*\bpreparing\b/i, reason: 'AI 过程状态播报' },
  { pattern: /\bi will now (?:inspect|read|check|run|list|search)\b/i, reason: 'AI 行动旁白水话' },
  { pattern: /\bbuild succeeded with 0 errors\b[\s\S]{0,60}\bproceeding to step\b/i, reason: 'AI 编译状态回报' },
  { pattern: /\bretrying\s+curl\b[\s\S]{0,60}\battempt\s+\d+\/\d+/i, reason: '临时重试日志' },
  { pattern: /\b(?:done|finished)\s+reading\s+\S+\.jsonl\b/i, reason: 'AI 日志读取中间状态' },
  { pattern: /\b(?:running)\s+(?:pytest|vitest|npm\s+test|make\s+test)\b/i, reason: '临时测试执行播报' },
  { pattern: /\backnowledged\s+@\w+/i, reason: '多代理协作应答水话' },
  { pattern: /\blisting files in\s+\S+\s+to locate\b/i, reason: 'AI 目录探索过程播报' },
  { pattern: /\breloading headless (?:browser|chrome)\b/i, reason: 'AI 截图验证过程播报' },
  { pattern: /\btemporary debug print added\b/i, reason: '临时调试日志说明' },
  { pattern: /可以直接复制发给/, reason: 'AI 交接提示语' },
  { pattern: /你可以直接体验/, reason: 'AI 交接提示语' },
  { pattern: /确认后我就/, reason: 'AI 待确认客套语' },
  { pattern: /如果你决定/, reason: 'AI 待确认客套语' },
  { pattern: /等你决定/, reason: 'AI 待确认客套语' },
  { pattern: /(?:随时说|随时告诉我|随时叫我)/, reason: 'AI 收尾客套语' },
  { pattern: /<truncated\s+\d+\s+bytes?>|\[\.\.\.\s*truncated/i, reason: '截断日志碎片，无完整结论' },
  { pattern: /\b\d+\/\d+\s+(?:tests?\s+)?passed\b/i, reason: '一次性测试通过日志' },
  { pattern: /单元测试.*passed/i, reason: '一次性测试通过日志' },
  { pattern: /全部测试通过/, reason: '一次性测试通过日志' },
  { pattern: /仅本地提交.*git\s+push/i, reason: '一次性 Git 提交/推送状态' },
  { pattern: /仓库\s*\/\s*分支/, reason: '一次性 Git 提交/推送状态' },
  { pattern: /^\s*(?:(?:我|这边|这里)?有个问题|请问|是否需要)/, reason: '未标点提问或确认性对话' },
];

const EMPTY_PLATITUDE_RE =
  /^(?:保持良好习惯|注意代码质量|注意细节|做好测试|记得备份|继续优化|按最佳实践执行|多加注意|及时同步|持续改进|记得检查|注意安全|保持整洁|keep up the good work|follow best practices|be careful|test thoroughly|remember to (?:backup|back up|test)|keep things clean|always test your code|stay vigilant|pay attention to detail)[.!?。！？\s]*$/i;

const NON_OPS_BILINGUAL_GROUPS: Array<{ pattern: RegExp; terms: string[] }> = [
  { pattern: /\bui\b|界面|视觉|弹窗|侧边栏|组件|面板/i, terms: ['ui', '界面'] },
  { pattern: /布局|\blayout\b|排版|栅格|居中|对齐|响应式/i, terms: ['layout', '布局'] },
  { pattern: /交互|\binteraction\b|\bux\b|动效|快捷键|拖拽/i, terms: ['interaction', '交互'] },
  { pattern: /规范|治理|约定|规则|标准|\bgovernance\b|\bconvention\b|\bspec\b/i, terms: ['governance', '规范'] },
  { pattern: /工作流|流程|自动化|流水线|\bworkflow\b|\bpipeline\b|\bautomation\b/i, terms: ['workflow', '工作流'] },
  { pattern: /告警|报警|监控|通知|\balert\b|\bmonitoring\b/i, terms: ['alert', '告警'] },
  { pattern: /性能|延迟|吞吐|卡顿|\bperformance\b|\blatency\b/i, terms: ['performance', '性能'] },
  { pattern: /缓存|\bcache\b|\bttl\b|\blru\b/i, terms: ['cache', '缓存'] },
  { pattern: /权限|鉴权|授权|\brbac\b|\bpermission\b|\bauth\b/i, terms: ['permission', '权限'] },
  { pattern: /测试|单测|回归|断言|\btest(?:ing)?\b|\bqa\b/i, terms: ['testing', '测试'] },
  { pattern: /构建|打包|编译|\bbuild\b|\bbundle\b|\bcompile\b/i, terms: ['build', '构建'] },
  { pattern: /发布|上线|灰度|回滚|\brelease\b|\bdeploy\b|\brollout\b/i, terms: ['release', '发布'] },
  { pattern: /配置|参数|环境变量|\bconfig\b|\bsetting\b/i, terms: ['config', '配置'] },
  { pattern: /并发|并行|竞态|线程|\bconcurrency\b|\bparallel\b/i, terms: ['concurrency', '并发'] },
  { pattern: /锁|死锁|互斥|租约|\block\b|\bmutex\b|\blease\b|\bdeadlock\b/i, terms: ['lock', '锁'] },
  { pattern: /重试|退避|幂等|\bretry\b|\bbackoff\b|\bidempotent\b/i, terms: ['retry', '重试'] },
  { pattern: /超时|截止|\btimeout\b|\bdeadline\b/i, terms: ['timeout', '超时'] },
];

/**
 * Enrich extracted keywords with cross-scene bilingual ZH/EN pairs for non-ops
 * Chinese design/workflow/governance/UI/engineering memories (capped at `maxCount`).
 */
export function enrichBilingualKeywords(
  text: string,
  baseKeywords: string[],
  maxCount = 8
): string[] {
  const uniquePairs: string[] = [];
  const pairSeen = new Set<string>();
  for (const group of NON_OPS_BILINGUAL_GROUPS) {
    if (group.pattern.test(text)) {
      for (const term of group.terms) {
        const key = term.toLowerCase();
        if (!pairSeen.has(key)) {
          pairSeen.add(key);
          uniquePairs.push(term);
        }
      }
    }
  }
  if (uniquePairs.length === 0) {
    return baseKeywords.slice(0, maxCount);
  }

  const seen = new Set<string>();
  const merged: string[] = [];
  const add = (raw: string) => {
    const cleaned = raw.trim();
    if (!cleaned) return;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    merged.push(cleaned);
  };

  // Reserve slots so matched cross-scene bilingual ZH/EN pairs always land in the catalog
  const reserve = Math.min(uniquePairs.length, Math.max(0, maxCount - 2));
  const baseLimit = Math.max(0, maxCount - reserve);
  for (const kw of baseKeywords) {
    if (merged.length >= baseLimit && !pairSeen.has(kw.toLowerCase())) continue;
    add(kw);
  }
  for (const kw of uniquePairs) {
    if (merged.length >= maxCount) break;
    add(kw);
  }
  for (const kw of baseKeywords) {
    if (merged.length >= maxCount) break;
    add(kw);
  }
  return merged.slice(0, maxCount);
}

const NESTED_QUANTIFIER_RE = /\((?:[^()\\]|\\.)*[+*](?:[^()\\]|\\.)*\)[+*?]/;

function escapeRegexLiteral(raw: string): string {
  return raw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Safely compile user-provided `distiller.customNoisePatterns` strings into
 * stateless `RegExp` objects. Supports `/pattern/flags` regex literals as well as
 * plain regex or literal substring patterns, falling back to literal escaping on
 * invalid syntax or catastrophic nested quantifiers.
 */
export function compileCustomNoisePatterns(
  patterns?: readonly string[]
): RegExp[] {
  if (!Array.isArray(patterns) || patterns.length === 0) return [];
  const compiled: RegExp[] = [];
  for (const raw of patterns) {
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (!trimmed || trimmed.length > 500) continue;

    let body = trimmed;
    let flags = 'i';
    const slashMatch = trimmed.match(/^\/(.+)\/([a-z]*)$/i);
    if (slashMatch) {
      body = slashMatch[1]!;
      const allowedFlags = slashMatch[2]!
        .split('')
        .filter((f) => f === 'i' || f === 'm' || f === 'u');
      flags = Array.from(new Set(allowedFlags)).join('');
    }

    if (NESTED_QUANTIFIER_RE.test(body)) {
      compiled.push(new RegExp(escapeRegexLiteral(trimmed), 'i'));
      continue;
    }

    try {
      compiled.push(new RegExp(body, flags));
    } catch {
      compiled.push(new RegExp(escapeRegexLiteral(trimmed), 'i'));
    }
  }
  return compiled;
}

const REVIEW_HINT_LINE_RE = /^>\s*\*\*Review Hint\*\*.*$/gim;
const TRUNCATED_MARKER_RE = /(?:<truncated\s+\d+\s+bytes?>|\[\.\.\.\s*truncated[^\]]*\]?)/gi;
const TRUNCATED_SNIPPET_VETO_RE = /<truncated\s+\d+\s+bytes?>|\[\.\.\.\s*truncated/i;
const TABLE_SEPARATOR_LINE_RE = /^\s*\|?(?:\s*:?-{2,}:?\s*\|)+\s*:?-{2,}:?\s*\|?\s*$/;

const TECH_TAG_KEYWORDS: Array<[RegExp, string]> = [
  [/\bsqlite|fts5\b/i, 'sqlite'],
  [/\bpostgres(?:ql)?\b/i, 'postgresql'],
  [/\bredis\b/i, 'redis'],
  [/\bdocker|dockerfile|container\b/i, 'docker'],
  [/\bkubernetes|k8s|kubectl|helm|pod\b/i, 'kubernetes'],
  [/\btypescript|\btsc\b/i, 'typescript'],
  [/\bnode\.?js|nodejs|npm|pnpm|yarn\b/i, 'nodejs'],
  [/\breact|next\.?js|vite\b/i, 'frontend'],
  [/\bpython|pytest|uv\b/i, 'python'],
  [/\bgo(?:lang)?\b|GOMEMLIMIT/i, 'golang'],
  [/\bmcp\b|model context protocol/i, 'mcp'],
  [/\bgit\b|github/i, 'git'],
  [/\bollama|openai|llm|embedding/i, 'llm'],
  [/\bobsidian|markdown\b/i, 'markdown'],
  [/\boauth|jwt|tls|ssl|rbac\b/i, 'security'],
  [/\bnginx|envoy|ingress|dns\b/i, 'networking'],
];

const IGNORED_PATH_SEGMENTS = new Set([
  'users',
  'home',
  'desktop',
  'documents',
  'downloads',
  'tmp',
  'var',
  'private',
  'opt',
  'etc',
  'src',
  'dist',
  'build',
  'tests',
  'test',
  'docs',
  'logs',
  'brain',
  'scratch',
  'memories',
  'inbox',
  'sources',
  'wiki',
  'vault',
  'workspace',
  'workspaces',
  'projects',
  'repos',
  'code',
  'dev',
  'devops',
  'node_modules',
  '.gemini',
  '.memloom',
  '.system_generated',
  '.worktrees',
  // Common repository subdirectories that must never become bogus project:<subdir> scopes
  'app',
  'scripts',
  'daemon',
  'cli',
  'mcp',
  'hooks',
  'plugins',
  'skills',
  'rules',
  'lib',
  'pkg',
  'cmd',
  'internal',
  'api',
  'web',
  'ui',
  'server',
  'client',
  'components',
  'utils',
  'helpers',
  'config',
  'configs',
  'entries',
  'archive',
  'personal',
  'distiller',
  'connectors',
  'dream',
  'index',
  'observational',
  'eval',
  'fixtures',
  'mocks',
  'assets',
  'public',
  'static',
  'bin',
  'tools',
  'packages',
  'services',
  'modules',
]);

interface TextSegment {
  text: string;
  role?: 'user' | 'assistant';
}

/** Strip Review Hints, truncated markers, markdown links, and raw paths into a crisp 1-line human takeaway. */
export function extractCleanTakeaway(
  text: string,
  fallbackTitle?: string,
  maxChars = 120
): string {
  const cleaned = stripNoiseForTakeaway(text || '');
  if (cleaned) {
    return truncateTakeaway(cleaned, maxChars);
  }
  const cleanTitle = stripNoiseForTakeaway(fallbackTitle || '');
  return truncateTakeaway(cleanTitle, maxChars);
}

function stripNoiseForTakeaway(raw: string): string {
  if (!raw || !raw.trim()) return '';

  // Remove Review Hint blockquotes, fenced code blocks, and <truncated N bytes>
  let text = raw
    .replace(/\r\n/g, '\n')
    .replace(REVIEW_HINT_LINE_RE, '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(TRUNCATED_MARKER_RE, ' ');

  // Filter out pure markdown table separator lines and empty lines
  const lines = text
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !TABLE_SEPARATOR_LINE_RE.test(l));

  if (lines.length === 0) return '';

  const cleanedLines: string[] = [];
  for (const line of lines) {
    let s = line
      // Unwrap markdown links [label](target) -> label (unless label itself is a raw path/URI)
      .replace(/!?\[([^\]]*)\]\([^)]*\)/g, (_m, label: string) => {
        const l = (label || '').trim();
        if (
          !l ||
          /^file:\/\//i.test(l) ||
          /^[~/]/.test(l) ||
          /^(?:\.\.?\/)?(?:memories|sources|wiki|inbox)\/|\.md$/i.test(l)
        ) {
          return '';
        }
        return l;
      })
      // Unwrap Obsidian wikilinks [[target|alias]] -> alias or target
      .replace(/\[\[([^\]|]+)\|([^\]]+)\]\]/g, '$2')
      .replace(/\[\[([^\]]+)\]\]/g, '$1')
      // Remove bare file:// URIs, memory:<id>, and absolute OS file paths
      .replace(/\bfile:\/\/\S+/gi, '')
      .replace(/\bmemory:[a-zA-Z0-9._-]+/g, '')
      .replace(/(?:^|\s)(?:\/(?:Users|home|var|tmp|opt|etc|Volumes)\/[^\s,，。;；)）]+)/g, ' ')
      .replace(/(?:^|\s)(?:~\/[^\s,，。;；)）]+)/g, ' ')
      .replace(/(?:^|\s)(?:\.\.?\/)?(?:memories|sources|wiki|inbox)\/[^\s,，。;；)）]+\.md\b/gi, ' ')
      // Strip markdown formatting syntax (loop handles stacked `> - ` prefixes)
      .replace(/^(?:\s*(?:#{1,6}|>|[-*•]|\d+[.)])\s+)+/, '')
      .replace(/^>\s*/, '')
      .replace(/\*\*([^*]+)\*\*/g, '$1')
      .replace(/__([^_]+)__/g, '$1')
      .replace(/`([^`]+)`/g, '$1')
      // Strip markdown table pipes while keeping cell text
      .replace(/^\||\|$/g, '')
      .replace(/\s*\|\s*/g, ' · ')
      .replace(FILLER_PREFIX_PATTERN, '')
      .replace(/\s+/g, ' ')
      .trim();

    // Remove stray empty punctuation left after stripping paths/links
    s = s.replace(/^[·:：\-–—,;，；.\s]+|[·\-–—\s]+$/g, '').trim();
    if (s.length >= 2 && !/^[-|:\s]+$/.test(s)) {
      cleanedLines.push(s);
    }
  }

  if (cleanedLines.length === 0) return '';

  // Prefer the first substantive line; if very short, join with second line
  let primary = cleanedLines[0]!;
  if (primary.length < 36 && cleanedLines.length > 1) {
    primary = `${primary} — ${cleanedLines[1]!}`;
  }
  return primary.replace(/\s+/g, ' ').trim();
}

function truncateTakeaway(text: string, maxChars: number): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  if (!flat) return '';
  if (flat.length <= maxChars) return flat;
  // Try to cut cleanly at a sentence boundary if one falls near the end
  const slice = flat.slice(0, maxChars - 1);
  const lastBreak = Math.max(
    slice.lastIndexOf('。'),
    slice.lastIndexOf('；'),
    slice.lastIndexOf('. '),
    slice.lastIndexOf('; ')
  );
  if (lastBreak >= Math.floor(maxChars * 0.6)) {
    return slice.slice(0, lastBreak + 1).trim();
  }
  return `${slice.trimEnd()}…`;
}

/** Detect whether a candidate text is AI progress chatter, subagent prompt boilerplate, or a noise dump. */
export function detectChatter(
  title: string,
  content: string,
  summary?: string,
  options?: ChatterDetectionOptions
): { isChatter: boolean; reason?: string } {
  const contentWithoutHints = (content || '').replace(REVIEW_HINT_LINE_RE, '').trim();
  const combined = `${title || ''}\n${summary || ''}\n${contentWithoutHints}`.trim();

  if (!combined) {
    return { isChatter: true, reason: '内容为空或无有效信息' };
  }

  for (const rule of SUBAGENT_PROMPT_RULES) {
    if (rule.pattern.test(combined)) {
      return { isChatter: true, reason: rule.reason };
    }
  }

  for (const rule of AI_PROGRESS_CHATTER_RULES) {
    if (
      rule.pattern.test(combined) ||
      (contentWithoutHints && rule.pattern.test(contentWithoutHints)) ||
      (title && rule.pattern.test(title))
    ) {
      return { isChatter: true, reason: rule.reason };
    }
  }

  if (options?.customNoisePatterns && options.customNoisePatterns.length > 0) {
    const customRegexes = compileCustomNoisePatterns(options.customNoisePatterns);
    for (const re of customRegexes) {
      if (
        re.test(combined) ||
        (contentWithoutHints && re.test(contentWithoutHints)) ||
        (title && re.test(title))
      ) {
        return { isChatter: true, reason: '匹配自定义噪声过滤规则' };
      }
    }
  }

  // Pure markdown table blocks or separator fragments (e.g. `| 仓库 | Commit |` / `|---|---|`)
  const nonEmptyLines = contentWithoutHints
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  if (
    nonEmptyLines.length > 0 &&
    nonEmptyLines.every(
      (l) =>
        TABLE_SEPARATOR_LINE_RE.test(l) ||
        MARKDOWN_TABLE_ROW_RE.test(l) ||
        /^\|?[\s\-:|]+\|?$/.test(l)
    )
  ) {
    return { isChatter: true, reason: 'Markdown 汇总表格或分隔符碎片' };
  }

  // Truncated dump veto (non-global regex avoids lastIndex flakiness)
  if (TRUNCATED_SNIPPET_VETO_RE.test(combined)) {
    return { isChatter: true, reason: '截断日志碎片，无完整结论' };
  }

  // Pure filler, empty platitude, or meaningless punctuation/symbols
  const takeaway = stripNoiseForTakeaway(contentWithoutHints || title);
  if (takeaway.length < 8 || PURE_FILLER_PATTERN.test(takeaway)) {
    return { isChatter: true, reason: '无实质内容的简短过程记录' };
  }
  if (EMPTY_PLATITUDE_RE.test(takeaway)) {
    return { isChatter: true, reason: '空泛口号或无具体信息量的套话' };
  }

  return { isChatter: false };
}

/**
 * Classify an Inbox candidate into a smart triage bucket:
 * - `'duplicate'`: ONLY when `similar && similar.similarity >= 0.75`
 * - `'chatter'`: AI progress reports, subagent prompt boilerplate, or truncated/table fragments
 * - `'recommended'`: Clean, high-signal memories ready for quick approval
 */
export function classifyInboxCandidate(
  item: InboxCandidateInput,
  options?: ChatterDetectionOptions
): InboxClassificationResult {
  const takeaway = extractCleanTakeaway(
    item.summary?.trim() ? item.summary : item.content,
    item.title
  );

  if (
    item.similar &&
    Number.isFinite(item.similar.similarity) &&
    item.similar.similarity >= INBOX_DUPLICATE_THRESHOLD
  ) {
    const pct = Math.round(item.similar.similarity * 100);
    const refTitle = item.similar.title?.trim();
    return {
      bucket: 'duplicate',
      bucketReason: refTitle
        ? `与已有记忆「${refTitle}」高度相似（${pct}%）`
        : `与已有记忆高度相似（${pct}%）`,
      takeaway,
    };
  }

  const mergedPatterns = [
    ...(item.customNoisePatterns ?? []),
    ...(options?.customNoisePatterns ?? []),
  ];
  const chatter = detectChatter(
    item.title,
    item.content,
    item.summary,
    mergedPatterns.length > 0 ? { customNoisePatterns: mergedPatterns } : undefined
  );
  if (chatter.isChatter) {
    return {
      bucket: 'chatter',
      bucketReason: chatter.reason ?? 'AI 过程水话',
      takeaway,
    };
  }

  return {
    bucket: 'recommended',
    takeaway,
  };
}

const EXPLICIT_SCOPING_STOPWORDS = new Set([
  'this',
  'that',
  'the',
  'a',
  'an',
  'our',
  'my',
  'your',
  'current',
  'local',
  'prod',
  'production',
  'staging',
  'dev',
  'test',
  'tests',
  'ci',
  'cd',
  'all',
  'any',
  'each',
  'every',
  'some',
  'other',
  'repo',
  'repository',
  'project',
  'codebase',
  'workspace',
]);

const DEICTIC_THIS_REPO_RE =
  /(?:在本仓库|在该项目|仅在本仓库|只在本仓库|仅限本仓库|仅在该项目|只在该项目|仅限该项目|在当前仓库|在当前项目|仅在当前仓库|仅在当前项目|\b(?:only\s+)?(?:in|for)\s+this\s+(?:repo(?:sitory)?|project|codebase|workspace)\b|\bscoped\s+to\s+this\s+(?:repo(?:sitory)?|project|codebase|workspace)\b)/i;

const EXPLICIT_SCOPING_PHRASE_RE =
  /(?:仅在|只在|仅限|在本仓库|在该项目|\bonly\s+(?:in|for)\b|\bscoped\s+to\b|\b(?:in|for)\s+this\s+repo(?:sitory)?\b)/i;

function normalizeProjectScopeName(raw: string): string | null {
  const clean = raw
    .trim()
    .toLowerCase()
    .replace(/\.git$/i, '')
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[._-]+|[._-]+$/g, '');
  if (
    !clean ||
    clean.length < 2 ||
    clean.length > 40 ||
    IGNORED_PATH_SEGMENTS.has(clean) ||
    /^\d+$/.test(clean)
  ) {
    return null;
  }
  return `project:${clean}`;
}

const REPO_RELATIVE_CODE_PATH_RE =
  /(?:^|[\s`'“(（])(?:(?:src|scripts|plugins|tests|dist|cmd|pkg|internal|lib|app|daemon)\/[a-zA-Z0-9._/-]+\.(?:ts|tsx|js|jsx|mjs|cjs|go|py|rs|sh|yaml|yml|json|sql|md)|(?:package\.json|tsconfig\.json|go\.mod|Cargo\.toml|pyproject\.toml|Makefile))\b/;

const GIT_WALK_STOP_DIRS = new Set([
  '/',
  '/Users',
  '/home',
  '/tmp',
  '/var',
  '/private',
  '/private/tmp',
  '/private/var',
]);

/**
 * Walk up from a filesystem path looking for a `.git` root directory or worktree
 * `.git` file so subdirectories like `app/`, `scripts/`, or `daemon/` resolve to
 * the true repository name instead of bogus `project:app`/`project:scripts`/`project:daemon`.
 */
function findGitRootProjectScope(candidatePath: string): string | null {
  const trimmed = candidatePath.trim();
  if (!trimmed.startsWith('/')) return null;

  let cur = trimmed.replace(/\/+$/, '');
  if (!cur) return null;

  // If the leaf looks like a filename with an extension, start from its parent directory
  const leaf = path.posix.basename(cur);
  if (leaf.includes('.') && !leaf.startsWith('.')) {
    cur = path.posix.dirname(cur);
  }

  for (let depth = 0; depth < 12; depth += 1) {
    if (!cur || cur === '.' || GIT_WALK_STOP_DIRS.has(cur)) {
      break;
    }
    try {
      if (fsSync.existsSync(path.join(cur, '.git'))) {
        // If inside `<repo>/.worktrees/<branch>`, resolve `<repo>` instead of worktree folder
        const parentDir = path.dirname(cur);
        const repoDir =
          path.basename(parentDir) === '.worktrees'
            ? path.dirname(parentDir)
            : cur;
        const inferred = normalizeProjectScopeName(path.basename(repoDir));
        if (inferred) return inferred;
      }
    } catch {
      break;
    }
    const next = path.dirname(cur);
    if (next === cur) break;
    cur = next;
  }

  return null;
}

function inferProjectScopeFromContainerPath(rawPath: string): string | null {
  const norm = rawPath.replace(/\\/g, '/');
  // 1. Real filesystem path: prefer walking up to `.git` root
  const gitScope = findGitRootProjectScope(norm);
  if (gitScope) return gitScope;

  // 2. Fallback for non-existent/synthetic paths: match repo container directories
  //    (explicitly excludes `src/` and ignores `app`/`scripts`/`daemon` subdirectories)
  const wsMatch = norm.match(
    /\/(?:workspace|workspaces|projects|repos|devops|code)\/([a-zA-Z0-9._-]{2,40})(?:\/([a-zA-Z0-9._-]{2,40}))?/i
  );
  if (wsMatch) {
    const seg2 =
      wsMatch[2] && !wsMatch[2].includes('.')
        ? normalizeProjectScopeName(wsMatch[2])
        : null;
    if (seg2) return seg2;
    const seg1 =
      wsMatch[1] && !wsMatch[1].includes('.')
        ? normalizeProjectScopeName(wsMatch[1])
        : null;
    if (seg1) return seg1;
  }

  return null;
}

function inferProjectScopeFromTextOnly(text: string): string | null {
  // 1. Explicit `project:<name>` mention in text
  const explicitScopeMatch = text.match(
    /\bproject:([a-zA-Z0-9][a-zA-Z0-9._-]{1,36})\b/i
  );
  if (explicitScopeMatch?.[1]) {
    const inferred = normalizeProjectScopeName(explicitScopeMatch[1]);
    if (inferred) return inferred;
  }

  // 2. GitHub repo URL in text
  const ghMatch = text.match(
    /github\.com\/[a-zA-Z0-9_.-]+\/([a-zA-Z0-9._-]{2,40})/i
  );
  if (ghMatch?.[1]) {
    const inferred = normalizeProjectScopeName(ghMatch[1]);
    if (inferred) return inferred;
  }

  // 3. Concrete absolute filesystem paths in text: walk up to `.git` root first
  const absPathMatches = text.matchAll(/(?:^|[\s`'“(（])(\/(?:[a-zA-Z0-9._-]+\/)+[a-zA-Z0-9._-]+)/g);
  for (const m of absPathMatches) {
    if (!m[1]) continue;
    const gitScope = findGitRootProjectScope(m[1]);
    if (gitScope) return gitScope;
  }

  // 4. Synthetic/remote workspace/repo container paths in text (never matching `/src/`!)
  const pathMatches = text.matchAll(
    /(?:\/(?:workspace|workspaces|projects|repos|devops|code)\/)([a-zA-Z0-9._-]{2,40})(?:\/([a-zA-Z0-9._-]{2,40}))?/gi
  );
  for (const m of pathMatches) {
    const seg2 =
      m[2] && !m[2].includes('.') ? normalizeProjectScopeName(m[2]) : null;
    if (seg2) return seg2;
    const seg1 =
      m[1] && !m[1].includes('.') ? normalizeProjectScopeName(m[1]) : null;
    if (seg1) return seg1;
  }

  return null;
}

/**
 * Infer a `project:<name>` scope when a clear project/repo identifier appears
 * in the document path, metadata, or segment text instead of defaulting to `global`.
 */
export function inferProjectScope(
  text: string,
  doc?: Pick<RawDocument, 'path' | 'url' | 'title' | 'metadata'>
): string | null {
  const fromText = inferProjectScopeFromTextOnly(text);
  if (fromText) return fromText;

  // GitHub repo URL in doc.url
  if (doc?.url) {
    const ghMatch = doc.url.match(
      /github\.com\/[a-zA-Z0-9_.-]+\/([a-zA-Z0-9._-]{2,40})/i
    );
    if (ghMatch?.[1]) {
      const inferred = normalizeProjectScopeName(ghMatch[1]);
      if (inferred) return inferred;
    }
  }

  // Clear workspace/repo path in metadata.cwd or doc.path (walking up to .git root first)
  const candidatePaths: string[] = [];
  if (typeof doc?.metadata?.cwd === 'string') {
    candidatePaths.push(doc.metadata.cwd);
  }
  if (typeof doc?.path === 'string') {
    candidatePaths.push(doc.path);
  }

  for (const p of candidatePaths) {
    const inferred = inferProjectScopeFromContainerPath(p);
    if (inferred) return inferred;
  }

  return null;
}

function resolveExplicitScopedProject(
  text: string,
  doc?: Pick<RawDocument, 'path' | 'url' | 'title' | 'metadata'>
): string | null {
  if (!EXPLICIT_SCOPING_PHRASE_RE.test(text)) {
    return null;
  }

  // Named repo right after scoping phrase (e.g. "仅在 memloom 仓库...", "only in memloom repo", "scoped to vaultctl")
  const zhNamedMatch = text.match(
    /(?:仅在|只在|仅限)\s*`?([a-zA-Z0-9][a-zA-Z0-9._-]{1,39})`?(?:\s*(?:仓库|项目|工程|目录|代码库|repo|project))?/i
  );
  if (zhNamedMatch?.[1]) {
    const candidateName = zhNamedMatch[1].toLowerCase();
    if (!EXPLICIT_SCOPING_STOPWORDS.has(candidateName)) {
      const inferred = normalizeProjectScopeName(candidateName);
      if (inferred) return inferred;
    }
  }

  const enNamedMatch = text.match(
    /(?:\bonly\s+(?:in|for)\b|\bscoped\s+to\b)\s+(?:the\s+)?`?([a-zA-Z0-9][a-zA-Z0-9._-]{1,39})`?(?:\s+(?:repo(?:sitory)?|project|codebase|workspace))?/i
  );
  if (enNamedMatch?.[1]) {
    const candidateName = enNamedMatch[1].toLowerCase();
    if (!EXPLICIT_SCOPING_STOPWORDS.has(candidateName)) {
      const inferred = normalizeProjectScopeName(candidateName);
      if (inferred) return inferred;
    }
  }

  // Deictic reference to current repo ("在本仓库", "in this repo", "在该项目", etc.) -> resolve from doc
  if (DEICTIC_THIS_REPO_RE.test(text)) {
    const fromDoc = inferProjectScope('', doc);
    if (fromDoc) return fromDoc;
  }

  return null;
}

function mentionsAmbientProject(text: string, ambientScope: string): boolean {
  const slug = ambientScope.replace(/^project:/i, '').trim();
  if (!slug || slug.length < 3) return false;
  // Strip hidden config paths like ~/.memloom/... before matching the repo name
  const cleaned = text.replace(/~\/\.[a-zA-Z0-9._/-]+/g, ' ');
  const escaped = escapeRegexLiteral(slug);
  const wordRe = new RegExp(`(?:^|[^a-zA-Z0-9._-])${escaped}(?:$|[^a-zA-Z0-9._-])`, 'i');
  return wordRe.test(cleaned);
}

/**
 * Type-aware scope inference so generic personal habits (`preference`), general `rule`s,
 * and cross-project reusable `lesson`/`postmortem` knowledge stay `global`, while
 * repo-specific lessons, preferences, rules, and postmortems (referencing concrete paths,
 * relative code paths, deictic repo phrases, or the ambient repo name) bind to `project:<slug>`.
 */
export function inferCandidateScope(
  type: MemoryType,
  text: string,
  doc?: Pick<RawDocument, 'path' | 'url' | 'title' | 'metadata'>,
  baseScope = 'global'
): string {
  const normalizedBase = baseScope.trim() || 'global';
  if (normalizedBase !== 'global') {
    return normalizedBase;
  }

  // 1. Preferences, rules, lessons, and postmortems:
  //    Keep genuinely generic habits/rules/cross-project lessons in 'global',
  //    but bind repo-specific items (explicit path, GitHub URL, scoping phrase,
  //    relative repo code path, or explicit ambient repo mention) to `project:<slug>`.
  if (
    type === 'preference' ||
    type === 'rule' ||
    type === 'lesson' ||
    type === 'postmortem'
  ) {
    const fromText = inferProjectScopeFromTextOnly(text);
    if (fromText) return fromText;

    const fromScopedPhrase = resolveExplicitScopedProject(text, doc);
    if (fromScopedPhrase) return fromScopedPhrase;

    const ambientScope = inferProjectScope('', doc);
    if (ambientScope) {
      if (
        REPO_RELATIVE_CODE_PATH_RE.test(text) ||
        mentionsAmbientProject(text, ambientScope)
      ) {
        return ambientScope;
      }
    }

    return 'global';
  }

  // 2. Decisions, facts, working, note, source keep ambient project inference.
  return inferProjectScope(text, doc) ?? normalizedBase;
}

/**
 * Zero-API-key heuristic memory distiller.
 *
 * Extracts structured `decision`, `lesson`, `preference`, and `fact` candidates
 * from bilingual (Chinese + English) AI Agent conversations and notes, trims
 * conversational noise & subagent boilerplate, infers project scope, scores
 * confidence, assigns tags, and links provenance.
 */
export class HeuristicDistiller implements Distiller {
  readonly name = 'heuristic';
  private readonly customNoisePatterns: string[];

  constructor(options?: HeuristicDistillerOptions) {
    this.customNoisePatterns = Array.isArray(options?.customNoisePatterns)
      ? options.customNoisePatterns.filter((p): p is string => typeof p === 'string' && p.trim().length > 0)
      : [];
  }

  /** Construct a HeuristicDistiller hydrated with vault config `distiller.customNoisePatterns`. */
  static fromConfig(config?: {
    distiller?: { customNoisePatterns?: readonly string[] };
  }): HeuristicDistiller {
    return new HeuristicDistiller({
      customNoisePatterns: config?.distiller?.customNoisePatterns,
    });
  }

  async distill(
    doc: RawDocument,
    context?: DistillContext & { customNoisePatterns?: readonly string[] }
  ): Promise<DistillCandidate[]> {
    const minConfidence = context?.minConfidence ?? 0.55;
    const maxCandidates = context?.maxCandidates ?? 10;
    const baseScope = doc.scope?.trim() || context?.defaultScope?.trim() || 'global';
    const ingestedAt = new Date().toISOString();
    const sourceRef = doc.url ?? doc.path ?? doc.externalId;
    const effectiveNoisePatterns = [
      ...this.customNoisePatterns,
      ...(context?.customNoisePatterns ?? []),
    ];

    const segments = splitIntoSegments(doc.content);
    const scored: Array<DistillCandidate & { _fingerprint: Set<string> }> = [];

    for (const segment of segments) {
      const cleaned = cleanSegmentText(segment.text);
      if (cleaned.length < 14 || PURE_FILLER_PATTERN.test(cleaned)) {
        continue;
      }

      // Rule ① source veto: drop truncated snippets immediately at the source
      if (
        TRUNCATED_SNIPPET_VETO_RE.test(segment.text) ||
        TRUNCATED_SNIPPET_VETO_RE.test(cleaned)
      ) {
        continue;
      }

      // Filter out subagent prompt boilerplate, transient AI progress chatter, and custom noise patterns
      if (
        detectChatter(
          '',
          cleaned,
          undefined,
          effectiveNoisePatterns.length > 0
            ? { customNoisePatterns: effectiveNoisePatterns }
            : undefined
        ).isChatter
      ) {
        continue;
      }

      // Skip bare questions unless they explicitly express a preference/decision
      const evaluation = evaluateSegment(cleaned, segment.role);
      if (!evaluation) continue;
      if (evaluation.confidence < minConfidence) continue;

      const safeContent = redactSecrets(cleaned);
      const safeTitle = redactSecrets(
        deriveCandidateTitle(safeContent, evaluation.type, evaluation.matchedPatterns)
      );
      const safeSummary = redactSecrets(deriveSummary(safeContent));
      const tags = extractCandidateTags(
        safeContent,
        evaluation.type,
        doc.tags ?? [],
        doc.connector
      );
      const baseKeywords = extractBilingualKeywords(safeTitle, safeContent, tags);
      const keywords = enrichBilingualKeywords(
        `${safeTitle}\n${safeContent}`,
        baseKeywords
      );
      const anchors = extractHardAnchors(safeTitle, safeContent);
      const inferredScope = inferCandidateScope(
        evaluation.type,
        safeContent,
        doc,
        baseScope
      );
      const fingerprint = buildTokenSet(`${safeTitle} ${safeContent}`);

      // Deduplicate highly overlapping candidates within the same document
      const isDup = scored.some(
        (existing) => jaccardSimilarity(existing._fingerprint, fingerprint) >= 0.72
      );
      if (isDup) continue;

      scored.push({
        title: safeTitle,
        content: safeContent,
        summary: safeSummary,
        type: evaluation.type,
        scope: inferredScope,
        tags,
        ...(keywords.length > 0 ? { keywords } : {}),
        ...(anchors.length > 0 ? { anchors } : {}),
        confidence: evaluation.confidence,
        source: {
          connector: doc.connector,
          ref: sourceRef,
          title: doc.title,
          ingestedAt,
        },
        suggestedAction: 'create',
        reason: `Heuristic matched ${evaluation.matchedLabels.join(', ')}`,
        trustLevel: 'auto',
        _fingerprint: fingerprint,
      });
    }

    scored.sort((a, b) => b.confidence - a.confidence);
    return scored.slice(0, maxCandidates).map(({ _fingerprint: _fp, ...c }) => c);
  }
}

function splitIntoSegments(content: string): TextSegment[] {
  const normalized = content.replace(/\r\n/g, '\n');
  const turnHeaderRe = /^###\s+(User|Assistant)(?:\s+\([^)]*\))?\s*$/i;
  const lines = normalized.split('\n');

  const blocks: TextSegment[] = [];
  let currentRole: 'user' | 'assistant' | undefined;
  let currentLines: string[] = [];

  const pushBlock = () => {
    const joined = currentLines.join('\n').trim();
    if (!joined) {
      currentLines = [];
      return;
    }
    // Strip huge fenced code blocks (> 2000 chars) while preserving SQL/YAML/CLI snippets in lessons
    const withoutLargeCode = joined.replace(
      /```[\s\S]*?```/g,
      (block) => (block.length > 2000 ? '\n' : block)
    );

    const paragraphs = withoutLargeCode
      .split(/\n{2,}/)
      .map((p) => p.trim())
      .filter(Boolean);

    for (const para of paragraphs) {
      // If a paragraph is a multi-item bullet list, split distinct bullet items
      const bulletLines = para.split('\n');
      const isBulletList =
        bulletLines.length > 1 &&
        bulletLines.every(
          (l) => !l.trim() || /^\s*(?:[-*•]|\d+[.)])\s+/.test(l)
        );

      if (isBulletList) {
        for (const bl of bulletLines) {
          const item = bl.replace(/^\s*(?:[-*•]|\d+[.)])\s+/, '').trim();
          if (item) {
            blocks.push({ text: item, role: currentRole });
          }
        }
      } else {
        blocks.push({ text: para, role: currentRole });
      }
    }
    currentLines = [];
  };

  for (const line of lines) {
    const headerMatch = line.match(turnHeaderRe);
    if (headerMatch) {
      pushBlock();
      currentRole =
        headerMatch[1].toLowerCase() === 'user' ? 'user' : 'assistant';
      continue;
    }
    currentLines.push(line);
  }
  pushBlock();

  return blocks;
}

const MARKDOWN_TABLE_ROW_RE = /^\s*\|.+\|\s*$/;
const MARKDOWN_TABLE_SEP_RE = /^\s*\|?[\s:-]+\|[\s|:-]*$/;

/** Remove Markdown table blocks (header + separator + rows) and pipe-wrapped table rows. */
function stripMarkdownTables(text: string): string {
  const lines = text.split('\n');
  const kept: string[] = [];
  let inTable = false;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const trimmed = line.trim();
    if (!trimmed) {
      inTable = false;
      kept.push(line);
      continue;
    }
    if (MARKDOWN_TABLE_SEP_RE.test(line) || MARKDOWN_TABLE_ROW_RE.test(line)) {
      inTable = true;
      continue;
    }
    // Pipe-delimited header row immediately preceding a Markdown table separator
    if (
      line.includes('|') &&
      i + 1 < lines.length &&
      MARKDOWN_TABLE_SEP_RE.test(lines[i + 1]!)
    ) {
      inTable = true;
      continue;
    }
    // Continuation rows of an outer-pipe-less Markdown table
    if (inTable && line.includes('|')) {
      continue;
    }
    inTable = false;
    kept.push(line);
  }

  return kept.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

function cleanSegmentText(text: string): string {
  return stripMarkdownTables(text)
    .replace(/^#{1,6}\s+/gm, '')
    .replace(FILLER_PREFIX_PATTERN, '')
    .replace(/\s+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function evaluateSegment(
  text: string,
  role?: 'user' | 'assistant'
): {
  type: DistillableType;
  confidence: number;
  matchedLabels: string[];
  matchedPatterns: RegExp[];
} | null {
  const scores: Record<DistillableType, number> = {
    rule: 0,
    postmortem: 0,
    decision: 0,
    lesson: 0,
    preference: 0,
    fact: 0,
  };
  const labelsByType: Record<DistillableType, string[]> = {
    rule: [],
    postmortem: [],
    decision: [],
    lesson: [],
    preference: [],
    fact: [],
  };
  const patternsByType: Record<DistillableType, RegExp[]> = {
    rule: [],
    postmortem: [],
    decision: [],
    lesson: [],
    preference: [],
    fact: [],
  };

  for (const rule of SIGNAL_RULES) {
    if (rule.pattern.test(text)) {
      scores[rule.type] += rule.weight;
      labelsByType[rule.type].push(rule.label);
      patternsByType[rule.type].push(rule.pattern);
    }
  }

  // Slight role prior: users often state preferences/rules; assistants often report lessons/decisions
  if (role === 'user' && scores.preference > 0) {
    scores.preference += 0.06;
  }
  if (role === 'user' && scores.rule > 0) {
    scores.rule += 0.06;
  }
  if (role === 'assistant' && scores.lesson > 0) {
    scores.lesson += 0.04;
  }
  if (role === 'assistant' && scores.postmortem > 0) {
    scores.postmortem += 0.04;
  }

  // Pick highest-scoring type (explicit rule/postmortem take priority on tie)
  let bestType: DistillableType | null = null;
  let bestScore = 0;
  for (const type of [
    'rule',
    'postmortem',
    'lesson',
    'decision',
    'preference',
    'fact',
  ] as const) {
    if (scores[type] > bestScore) {
      bestScore = scores[type];
      bestType = type;
    }
  }

  if (!bestType || bestScore === 0) {
    return null;
  }

  // Reject pure interrogative user questions (e.g., "Why did this fail? What is the root cause?")
  const trimmed = text.trim();
  const isPureQuestion =
    /[?？]$/.test(trimmed) &&
    !trimmed.includes('\n') &&
    !/[。!！]/.test(trimmed.slice(0, -1));
  if (isPureQuestion && bestType !== 'preference' && bestType !== 'rule') {
    return null;
  }

  let confidence = 0.48 + bestScore;

  // Boost for explicit structured labels like "Root cause:", "Decision:", "Rule:", "Postmortem:", "根因："
  if (
    /^(?:hard\s+rule|rule|policy|postmortem|incident\s+postmortem|decision|root cause|fix|lesson|preference|note|规则|铁律|硬规则|强制规则|强制规范|事故复盘|故障复盘|结论|决策|选型|根因|修复|教训|偏好)\s*[:：]/i.test(
      trimmed
    )
  ) {
    confidence += 0.08;
  }

  // Boost for reasonable informative length
  if (trimmed.length >= 40 && trimmed.length <= 1200) {
    confidence += 0.05;
  } else if (trimmed.length < 24) {
    confidence -= 0.08;
  }

  // Penalize uncertain language
  if (UNCERTAINTY_PATTERN.test(trimmed)) {
    confidence -= 0.1;
  }

  confidence = Math.max(0, Math.min(0.96, Math.round(confidence * 100) / 100));

  return {
    type: bestType,
    confidence,
    matchedLabels: labelsByType[bestType],
    matchedPatterns: patternsByType[bestType],
  };
}

function sanitizeTextForTitle(raw: string): string {
  return stripMarkdownTables(raw)
    // Strip leading markdown headings, blockquote, bullet/numbered list prefixes
    .replace(/^(?:\s*(?:#{1,6}|>|[-*•]|\d+[.)])\s+)+/, '')
    // Unwrap [label](file:///...) -> label (or empty if label itself is a raw path/URI)
    .replace(/!?\[([^\]]*)\]\(file:\/\/[^)]*\)/gi, (_m, label: string) => {
      const l = (label || '').trim();
      return !l || /^file:\/\//i.test(l) || /^[~/]/.test(l) ? '' : l;
    })
    // Unwrap regular markdown links [label](url) -> label
    .replace(/!?\[([^\]]+)\]\([^)]*\)/g, '$1')
    // Remove bare file:// URIs
    .replace(/\bfile:\/\/\S+/gi, '')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/\s*\|\s*/g, ' ')
    // Strip any stray leading bullet/blockquote prefix exposed after link stripping
    .replace(/^(?:[-*•>]\s+)+/, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function deriveCandidateTitle(
  content: string,
  type: DistillableType,
  matchedPatterns: RegExp[] = []
): string {
  const withoutTables = stripMarkdownTables(content);
  const clauses = withoutTables
    .split(/(?:\n+|[。！？]|(?<=\S)[!?](?:\s+|$)|(?<=\S)\.\s+)/)
    .map((c) => sanitizeTextForTitle(c))
    .filter((c) => c.length >= 6);

  // Prefer the clause that actually contains the matched signal for the chosen type
  const signalClause =
    matchedPatterns.length > 0
      ? clauses.find((c) => matchedPatterns.some((p) => p.test(c)))
      : undefined;

  const chosen = signalClause ?? clauses[0] ?? sanitizeTextForTitle(withoutTables);
  const maxLen = 78;
  const title =
    chosen.length > maxLen
      ? `${chosen.slice(0, maxLen - 3).trimEnd()}...`
      : chosen;

  return title || `Distilled ${type}`;
}

function deriveSummary(content: string): string {
  const clean = extractCleanTakeaway(content, undefined, 160);
  if (clean) return clean;
  const flat = content.replace(/\s+/g, ' ').trim();
  if (flat.length <= 160) return flat;
  return `${flat.slice(0, 157).trimEnd()}...`;
}

function extractCandidateTags(
  content: string,
  type: DistillableType,
  docTags: string[],
  connector: string
): string[] {
  const tags = new Set<string>([type, connector]);
  for (const t of docTags) {
    if (t.trim()) tags.add(t.trim().toLowerCase());
  }
  for (const [re, tag] of TECH_TAG_KEYWORDS) {
    if (re.test(content)) {
      tags.add(tag);
    }
  }
  const inlineTags = content.matchAll(
    /(?:^|\s)#([a-zA-Z0-9\u4e00-\u9fff][a-zA-Z0-9\u4e00-\u9fff_-]{1,30})/g
  );
  for (const m of inlineTags) {
    if (m[1]) tags.add(m[1].toLowerCase());
  }
  return Array.from(tags).slice(0, 12);
}

function buildTokenSet(text: string): Set<string> {
  const tokens = new Set<string>();
  const lower = text.toLowerCase();
  for (const m of lower.matchAll(/[a-z0-9_.-]{2,}/g)) {
    tokens.add(m[0]);
  }
  const cjk = lower.replace(/[^\u4e00-\u9fff]+/g, '');
  for (let i = 0; i < cjk.length - 1; i += 1) {
    tokens.add(cjk.slice(i, i + 2));
  }
  return tokens;
}

function jaccardSimilarity(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let intersection = 0;
  for (const item of a) {
    if (b.has(item)) intersection += 1;
  }
  const union = a.size + b.size - intersection;
  return union === 0 ? 0 : intersection / union;
}
