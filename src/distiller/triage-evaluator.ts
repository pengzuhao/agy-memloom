import { promises as fs } from 'node:fs';
import path from 'node:path';
import {
  isZeroTokenModeEnabled,
  loadVaultConfig,
  resolveVaultPaths,
} from '../config.js';
import { sha256 } from '../connectors/fs-utils.js';
import { redactSecrets } from '../connectors/redact.js';
import {
  INBOX_DISCARD_REASON_TAGS,
  INBOX_KEEP_REASON_TAGS,
  type InboxDiscardReasonTag,
  type InboxKeepReasonTag,
  type InboxReasonTag,
  type InboxRecommendation,
  type InboxTriageEvaluation,
  type MemoryReviewKind,
  type MemorySource,
  type MemoryType,
  type TriageLlmConfig,
} from '../types.js';
import { atomicWriteFile } from '../vault/paths.js';
import { detectChatter, extractCleanTakeaway } from './heuristic.js';

export interface InboxTriageInput {
  id: string;
  title: string;
  content: string;
  summary?: string;
  type?: MemoryType;
  scope?: string;
  tags?: string[];
  keywords?: string[];
  anchors?: string[];
  pinned?: boolean;
  expiresAt?: string;
  needsReview?: boolean;
  reviewKind?: MemoryReviewKind;
  reviewReason?: string;
  lintWarnings?: string[];
  confidence?: number;
  createdAt?: string;
  updatedAt?: string;
  source?: MemorySource;
  /** Optional user-defined custom noise patterns from vault config. */
  customNoisePatterns?: readonly string[];
}

export interface InboxTriageSimilarMatch {
  id: string;
  title: string;
  similarity: number;
  reason?: string;
}

export interface InboxTriageBatchItem {
  item: InboxTriageInput;
  similar?: InboxTriageSimilarMatch | null;
}

export interface InboxTriageEvaluatorOptions {
  vaultPath: string;
  triageLlm?: TriageLlmConfig;
  fetchImpl?: typeof fetch;
  /** Optional deterministic clock for tests. */
  now?: () => Date;
  /** Maximum items sent per LLM batch request (default 8). */
  batchSize?: number;
  /** Optional user-defined custom noise patterns (merged with vault config `distiller.customNoisePatterns`). */
  customNoisePatterns?: readonly string[];
}

export interface EvaluateInboxBatchOptions {
  /** Bypass persisted cache and re-evaluate all items. */
  force?: boolean;
  /** Attempt configured/local Ollama LLM analysis (default false for fast bootstrap). */
  useLlm?: boolean;
  /** Optional per-call triage LLM config override. */
  triageLlm?: TriageLlmConfig;
  /** Optional per-call custom noise patterns override/addition. */
  customNoisePatterns?: readonly string[];
}

export interface EvaluateInboxHeuristicOptions {
  /** User-defined custom noise patterns from vault config `distiller.customNoisePatterns`. */
  customNoisePatterns?: readonly string[];
}

export interface InboxTriageSummary {
  total: number;
  keepCount: number;
  discardCount: number;
  analyzedBy: 'llm' | 'heuristic';
  model?: string;
  llmError?: string;
}

export interface InboxTriageBatchResult {
  evaluations: Map<string, InboxTriageEvaluation>;
  effectiveSimilar?: Map<string, InboxTriageSimilarMatch | null>;
  summary: InboxTriageSummary;
}

const KEEP_TAG_SET = new Set<string>(INBOX_KEEP_REASON_TAGS);
const DISCARD_TAG_SET = new Set<string>(INBOX_DISCARD_REASON_TAGS);

const EMBEDDING_ONLY_MODEL_RE =
  /(?:embed|bge-m3|bge-large|bge-small|bge-base|nomic-embed|mxbai-embed|snowflake-arctic-embed|all-minilm|e5-large|e5-small|gte-)/i;

const ARCHITECTURE_DECISION_RE =
  /(?:架构决定|最终决定|决定选型|决定采用|最终采用|统一采用|确定使用|改为使用|方案定为|替代|迁移至|迁移到|权衡|\b(?:architecture decision|we decided|decided to|decision:|trade-?off|we chose|adopted|switched to|migrated to|selected\s+.+\s+instead of|canonical store|schema design)\b)/i;

const INCIDENT_LESSON_RE =
  /(?:根因在于|根因是|根因[：:]|踩坑|踩了个坑|坑在于|教训|复盘|排查发现|修复方案|解决办法|解决方案|排障|线上故障|报错原因|\b(?:root cause|postmortem|lesson learned|gotcha|pitfall|workaround|oomkilled|econnreset|enoent|exit code\s+[1-9]\d*|resolved by|fixed by|caused by|memory leak|deadlock|timeout fix)\b)/i;

const USER_PREFERENCE_RE =
  /(?:以后默认|默认使用|默认用|我的偏好|偏好[：:]|不要使用|不要再用|别再用|以后别|禁止使用|禁止|一律使用|一律用|统一用|优先使用|请总是|请不要|永远不要|切记不要|约定|规范|\b(?:always use|never use|by default|from now on|my preference|i prefer|we prefer|prefer\s+.+\s+over|do not use|don't use|convention|rule of thumb)\b)/i;

const REUSABLE_TECHNICAL_RE =
  /(?:\b(?:kubectl|docker|helm|sqlite|fts5|postgres(?:ql)?|pgbouncer|redis|nginx|envoy|systemd|vitest|typescript|pragma|wal_checkpoint|gomemlimit|coredns|ndots|oauth|jwt|tls|rbac|port\s+\d{2,5}|http(?:s)?:\/\/|mcp)\b|配置|参数|端口|命令|清单|步骤|手册|runbook|playbook|checklist|环境变量)/i;

const SMALL_TALK_RE =
  /^(?:(?:hi|hello|hey|ok|okay|yes|no|sure|thanks|thank you|got it|sounds good|lgtm|nice|great|cool|alright|你好|您好|谢谢|感谢|好的|没问题|收到|明白|了解|可以|行|嗯|哈哈)[,，.。!！?？\s]*)+$/i;

const CONVERSATIONAL_QUESTION_RE =
  /^(?:帮我看看|请问|能不能帮|可以帮我|怎么|为什么|啥|是不是|能否|can you|could you|please check|how do i|why is|what is|is there)\b/i;

const TRANSIENT_LOG_RE =
  /(?:\b(?:re-?running|waiting for (?:completion|result|subagent)|npm test|vitest run|make test|make build|tsc --noemit|build succeeded|compiled successfully|tests? passed|\d+\/\d+\s+(?:tests?\s+)?passed|queued|in progress|checking files|let me check|let's inspect|i will now|next i will)\b|单元测试.*passed|全部测试通过|仅本地提交.*git\s+push|仓库\s*\/\s*分支|正在测试|正在运行|已完成测试|测试通过|打包完成|编译成功|实测完成|进度同步|已提交\s*commit|已推送|待进一步确认|稍后汇总)/i;

const VAGUE_LOW_DENSITY_RE =
  /^(?:fixed it|done|that worked|looks good|updated the file|changed it|see above|step \d+ done|改好了|搞定了|完成了|已修复|如上|见上面|这个可以了)[.!?。！？\s]*$/i;

const LIKELY_STALE_RE =
  /(?:\b(?:wip|work in progress|todo:?|fixme:?|temporary hack|hack for now|temp workaround|draft only|deprecated|obsolete|outdated|superseded|do not rely on)\b|临时方案|临时绕过|暂时先|草稿|已废弃|已过时|待后续重写|先这样)/i;

const TRUNCATED_RE = /(?:<truncated\s+\d+\s+bytes?>|\[\.\.\.\s*truncated)/i;

const RAW_FILE_URI_RE = /\bfile:\/\/\S+/i;

const MARKDOWN_TABLE_RE = /^\s*\|?[\s:-]+\|[\s|:-]*$/m;

const DEFAULT_OLLAMA_ENDPOINT = 'http://127.0.0.1:11434';
const OLLAMA_PROBE_TIMEOUT_MS = 1200;
const LLM_REQUEST_TIMEOUT_MS = 25_000;
const CACHE_VERSION = 1;

interface TriageCacheFile {
  version: number;
  entries: Record<string, InboxTriageEvaluation>;
}

/**
 * Deterministic multi-dimensional Smart Inbox Triage evaluator (0-100 scoring).
 *
 * Computes explicit `keepScore` vs `discardScore` with mutually exclusive
 * `keep` / `discard` recommendations and strictly scoped reason tags.
 */
export function evaluateInboxItemHeuristic(
  item: InboxTriageInput,
  similar?: InboxTriageSimilarMatch | null,
  nowMs: number = Date.now(),
  options?: EvaluateInboxHeuristicOptions
): InboxTriageEvaluation {
  const title = (item.title ?? '').trim();
  const content = (item.content ?? '').trim();
  const summary = (item.summary ?? '').trim();
  const evaluatedAt = new Date(nowMs).toISOString();

  // Strip Review Hints so injected pipeline hints do not bias text scoring
  const contentCore = content
    .replace(/^>\s*\*\*Review Hint\*\*.*$/gim, '')
    .trim();
  const combined = `${title}\n${summary}\n${contentCore}`.trim();
  const cleanTakeaway = extractCleanTakeaway(contentCore || summary, title, 400);
  const meaningfulLen = cleanTakeaway.length;

  const keepTagWeights = new Map<InboxKeepReasonTag, number>();
  const discardTagWeights = new Map<InboxDiscardReasonTag, number>();

  const addKeep = (tag: InboxKeepReasonTag, pts: number) => {
    keepTagWeights.set(tag, (keepTagWeights.get(tag) ?? 0) + pts);
  };
  const addDiscard = (tag: InboxDiscardReasonTag, pts: number) => {
    discardTagWeights.set(tag, (discardTagWeights.get(tag) ?? 0) + pts);
  };

  let keepScore = 16;
  let discardScore = 6;

  // --- KEEP SIGNALS ---
  const hasArchDecision = ARCHITECTURE_DECISION_RE.test(combined);
  if (hasArchDecision) {
    const pts = meaningfulLen >= 45 ? 38 : 28;
    keepScore += pts;
    addKeep('architecture-decision', pts);
  } else if (item.type === 'decision' && meaningfulLen >= 35) {
    keepScore += 18;
    addKeep('architecture-decision', 18);
  }

  const hasIncidentLesson = INCIDENT_LESSON_RE.test(combined);
  if (hasIncidentLesson) {
    const pts = meaningfulLen >= 45 ? 40 : 30;
    keepScore += pts;
    addKeep('incident-lesson', pts);
  } else if (
    (item.type === 'lesson' || item.type === 'postmortem') &&
    meaningfulLen >= 40
  ) {
    keepScore += 16;
    addKeep('incident-lesson', 16);
  }

  const hasUserPref = USER_PREFERENCE_RE.test(combined);
  if (hasUserPref) {
    const pts = meaningfulLen >= 28 ? 38 : 26;
    keepScore += pts;
    addKeep('user-preference', pts);
  } else if (
    (item.type === 'preference' || item.type === 'rule') &&
    meaningfulLen >= 30
  ) {
    keepScore += 16;
    addKeep('user-preference', 16);
  }

  const hasReusableTech = REUSABLE_TECHNICAL_RE.test(combined);
  if (hasReusableTech && meaningfulLen >= 35) {
    const pts = meaningfulLen >= 90 ? 28 : 20;
    keepScore += pts;
    addKeep('reusable-knowledge', pts);
  } else if (meaningfulLen >= 110 && !MARKDOWN_TABLE_RE.test(contentCore)) {
    keepScore += 18;
    addKeep('reusable-knowledge', 18);
  }
  if (Array.isArray(item.anchors) && item.anchors.length > 0 && meaningfulLen >= 24) {
    const pts = Math.min(14, item.anchors.length * 5);
    keepScore += pts;
    addKeep('reusable-knowledge', pts);
  }

  // Novelty boost when clearly distinct from existing vault memories
  const simScore =
    similar && Number.isFinite(similar.similarity) ? similar.similarity : 0;
  if (simScore < 0.45 && meaningfulLen >= 40) {
    keepScore += 14;
    addKeep('high-novelty', 14);
  }
  if (typeof item.confidence === 'number' && item.confidence >= 0.8) {
    keepScore += 5;
  }

  // --- DISCARD SIGNALS ---
  // 1. Near-duplicate detection
  if (simScore >= 0.85) {
    discardScore += 82;
    addDiscard('near-duplicate', 82);
  } else if (simScore >= 0.72) {
    discardScore += 70;
    addDiscard('near-duplicate', 70);
  } else if (simScore >= 0.55) {
    discardScore += 34;
    addDiscard('near-duplicate', 34);
  }

  // 2. Small talk / pure questions without answers
  const isPureQuestion =
    /[?？]\s*$/.test(contentCore || title) &&
    meaningfulLen < 120 &&
    !hasArchDecision &&
    !hasIncidentLesson &&
    !hasUserPref &&
    !/[。!！]/.test((contentCore || title).slice(0, -1));
  if (
    SMALL_TALK_RE.test(cleanTakeaway) ||
    SMALL_TALK_RE.test(contentCore) ||
    isPureQuestion ||
    (CONVERSATIONAL_QUESTION_RE.test(cleanTakeaway) &&
      !hasArchDecision &&
      !hasIncidentLesson &&
      !hasUserPref &&
      meaningfulLen < 90)
  ) {
    discardScore += 72;
    addDiscard('small-talk', 72);
  }

  // 3. Transient chatter / AI progress logs / table dumps / custom noise patterns
  const mergedCustomNoise = [
    ...(item.customNoisePatterns ?? []),
    ...(options?.customNoisePatterns ?? []),
  ];
  const chatter = detectChatter(
    title,
    contentCore,
    summary,
    mergedCustomNoise.length > 0
      ? { customNoisePatterns: mergedCustomNoise }
      : undefined
  );
  if (chatter.isChatter) {
    discardScore += 76;
    addDiscard('transient-chatter', 76);
  } else if (
    TRANSIENT_LOG_RE.test(combined) &&
    !hasArchDecision &&
    !hasIncidentLesson &&
    !hasUserPref
  ) {
    discardScore += 72;
    addDiscard('transient-chatter', 72);
  } else if (MARKDOWN_TABLE_RE.test(contentCore) && meaningfulLen < 120) {
    discardScore += 56;
    addDiscard('transient-chatter', 56);
  }

  // 4. Low density / truncated / raw dead file:// links / vague fragments / hygiene defects
  const isTruncated = TRUNCATED_RE.test(combined);
  const hasRawFileLink = RAW_FILE_URI_RE.test(combined);
  const lintWarnings = Array.isArray(item.lintWarnings)
    ? item.lintWarnings.map((w) => String(w).trim()).filter(Boolean)
    : [];
  const hasHygieneDefect =
    (item.needsReview === true && item.reviewKind === 'hygiene') ||
    lintWarnings.length > 0;
  const hygieneReasonSummary =
    lintWarnings.length > 0
      ? lintWarnings.slice(0, 2).join('；')
      : item.reviewReason?.trim() || '';
  if (meaningfulLen < 18 || VAGUE_LOW_DENSITY_RE.test(cleanTakeaway)) {
    discardScore += 70;
    addDiscard('low-density', 70);
  } else if (meaningfulLen < 35 && !hasUserPref) {
    discardScore += 52;
    addDiscard('low-density', 52);
  }
  if (isTruncated) {
    discardScore += 72;
    addDiscard('low-density', 72);
  }
  if (hasRawFileLink) {
    discardScore += 64;
    addDiscard('low-density', 64);
  }
  if (hasHygieneDefect) {
    discardScore += 68;
    addDiscard('low-density', 68);
  }

  // 5. Likely stale / WIP / deprecated drafts
  if (LIKELY_STALE_RE.test(combined)) {
    discardScore += 50;
    addDiscard('likely-stale', 50);
  } else if (item.createdAt) {
    const createdMs = Date.parse(item.createdAt);
    const ageDays = Number.isFinite(createdMs)
      ? (nowMs - createdMs) / (1000 * 60 * 60 * 24)
      : 0;
    if (ageDays > 90 && (item.confidence ?? 1) < 0.65) {
      discardScore += 28;
      addDiscard('likely-stale', 28);
    }
  }

  const isBatchDup = similar?.reason === BATCH_DUP_REASON_MARKER;
  if (isBatchDup && simScore >= 0.55) {
    discardScore += 18;
    addDiscard('near-duplicate', 18);
  }

  let finalKeep = clampScore(keepScore);
  let finalDiscard = clampScore(discardScore);

  // Hygiene-flagged or lint-warning items must never land in high-score "keep"
  if (hasHygieneDefect) {
    finalKeep = Math.min(finalKeep, 42);
    finalDiscard = clampScore(Math.max(finalDiscard, 72));
  }

  // Hard guard: strong duplicates (>= 0.72), truncated snippets, detected AI chatter,
  // small-talk, hygiene defects, or raw/dead file:// links without strong durable signals must route to discard
  if (
    simScore >= 0.72 ||
    chatter.isChatter ||
    isTruncated ||
    hasHygieneDefect ||
    discardTagWeights.has('small-talk') ||
    (hasRawFileLink && !hasArchDecision && !hasIncidentLesson && !hasUserPref)
  ) {
    finalDiscard = clampScore(Math.max(finalDiscard, finalKeep + 10, 72));
  }

  // Keep retention score clearly separated when discarded as duplicate/defect
  if (isBatchDup && simScore >= 0.72) {
    finalKeep = Math.min(finalKeep, 35);
  }

  const isKeep = finalKeep >= 55 && finalKeep > finalDiscard;
  const recommendation: InboxRecommendation = isKeep ? 'keep' : 'discard';

  if (isKeep) {
    const reasonTags = pickTopTags(keepTagWeights, 3);
    if (reasonTags.length === 0) {
      reasonTags.push('reusable-knowledge');
    }
    return {
      recommendation: 'keep',
      score: finalKeep,
      keepScore: finalKeep,
      discardScore: finalDiscard,
      reasonTags,
      reason: buildHeuristicKeepReason(reasonTags, simScore, similar),
      analyzedBy: 'heuristic',
      evaluatedAt,
    };
  }

  const discardFinalScore = clampScore(Math.max(finalDiscard, 100 - finalKeep));
  const reasonTags = pickTopTags(discardTagWeights, 3);
  if (reasonTags.length === 0) {
    reasonTags.push('low-density');
  }
  const baseDiscardReason = buildHeuristicDiscardReason(
    reasonTags,
    similar,
    chatter.reason
  );
  const reason = hasHygieneDefect
    ? hygieneReasonSummary
      ? `检测到卫生缺陷（${hygieneReasonSummary}）；${baseDiscardReason}`
      : `检测到卫生缺陷，暂不建议高分入库；${baseDiscardReason}`
    : baseDiscardReason;
  return {
    recommendation: 'discard',
    score: discardFinalScore,
    keepScore: finalKeep,
    discardScore: finalDiscard,
    reasonTags,
    reason,
    analyzedBy: 'heuristic',
    evaluatedAt,
  };
}

/**
 * Sort evaluated inbox items descending by `triage.score`
 * (works uniformly for `keep`-only lists, `discard`-only lists, or combined lists).
 */
export function sortEvaluatedInbox<
  T extends { triage: InboxTriageEvaluation; updatedAt?: string; id?: string },
>(items: T[]): T[] {
  return [...items].sort((a, b) => {
    const scoreDiff = (b.triage?.score ?? 0) - (a.triage?.score ?? 0);
    if (scoreDiff !== 0) return scoreDiff;
    if (a.triage?.recommendation !== b.triage?.recommendation) {
      return a.triage?.recommendation === 'keep' ? -1 : 1;
    }
    const timeCmp = (b.updatedAt ?? '').localeCompare(a.updatedAt ?? '');
    if (timeCmp !== 0) return timeCmp;
    return (a.id ?? '').localeCompare(b.id ?? '');
  });
}

/**
 * Model-backed Smart Inbox Triage Evaluator with persistent disk cache
 * (`<vault>/.memloom/triage-cache.json`) and safe heuristic fallback.
 */
export class InboxTriageEvaluator {
  readonly cacheFilePath: string;
  private readonly vaultPath: string;
  private readonly triageLlm: TriageLlmConfig;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => Date;
  private readonly batchSize: number;
  private readonly customNoisePatterns: readonly string[];

  constructor(options: InboxTriageEvaluatorOptions) {
    this.vaultPath = options.vaultPath;
    const paths = resolveVaultPaths(options.vaultPath);
    this.cacheFilePath = path.join(paths.metaDir, 'triage-cache.json');
    this.triageLlm = options.triageLlm ?? { provider: 'auto' };
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.now = options.now ?? (() => new Date());
    this.batchSize = Math.max(1, Math.min(16, options.batchSize ?? 8));
    this.customNoisePatterns = options.customNoisePatterns ?? [];
  }

  async evaluateBatch(
    batchItems: InboxTriageBatchItem[],
    options: EvaluateInboxBatchOptions = {}
  ): Promise<InboxTriageBatchResult> {
    const nowMs = this.now().getTime();
    const force = options.force === true;
    const zeroTokenMode = isZeroTokenModeEnabled();
    const requestedLlm = options.useLlm === true;
    const useLlm = !zeroTokenMode && requestedLlm;
    const activeLlmConfig: TriageLlmConfig = zeroTokenMode
      ? { provider: 'none' }
      : (options.triageLlm ?? this.triageLlm);

    let configNoisePatterns: string[] = [];
    try {
      const vaultConfig = await loadVaultConfig(this.vaultPath);
      configNoisePatterns = vaultConfig.distiller?.customNoisePatterns ?? [];
    } catch {
      // Non-fatal if vault config is absent
    }
    const effectiveNoisePatterns = Array.from(
      new Set([
        ...configNoisePatterns,
        ...this.customNoisePatterns,
        ...(options.customNoisePatterns ?? []),
      ])
    );
    const heuristicOpts: EvaluateInboxHeuristicOptions | undefined =
      effectiveNoisePatterns.length > 0
        ? { customNoisePatterns: effectiveNoisePatterns }
        : undefined;
    const noiseCacheSuffix =
      effectiveNoisePatterns.length > 0
        ? `|np:${sha256(effectiveNoisePatterns.join('\n')).slice(0, 8)}`
        : '';

    const evaluations = new Map<string, InboxTriageEvaluation>();
    if (batchItems.length === 0) {
      return {
        evaluations,
        summary: {
          total: 0,
          keepCount: 0,
          discardCount: 0,
          analyzedBy: 'heuristic',
        },
      };
    }

    const cache = await this.loadCache();
    let cacheDirty = false;
    let llmError: string | undefined =
      zeroTokenMode && requestedLlm
        ? 'MEMLOOM_ZERO_TOKEN_MODE 已开启，已强制使用 0-Token 本地多维评分'
        : undefined;
    let resolvedTarget: ResolvedLlmTarget | null = null;

    if (useLlm) {
      const probe = await resolveLlmTarget(activeLlmConfig, this.fetchImpl);
      if (probe.target) {
        resolvedTarget = probe.target;
      } else if (probe.error) {
        llmError = probe.error;
      }
    }

    // Enrich batch items with within-batch near-duplicate detection so repeated
    // templates in the same inbox batch do not all score 93-100 as "novel".
    const effectiveBatchItems = attachIntraBatchDuplicates(batchItems);

    const uncachedForLlm: InboxTriageBatchItem[] = [];

    for (const entry of effectiveBatchItems) {
      const baseFingerprint = buildItemFingerprint(entry.item, entry.similar);

      if (!force) {
        if (resolvedTarget) {
          const exactKey = `${baseFingerprint}|llm|${resolvedTarget.provider}|${resolvedTarget.model}`;
          const cached = cache[exactKey];
          if (cached) {
            evaluations.set(entry.item.id, cached);
            continue;
          }
        } else if (!useLlm) {
          // Fast path: reuse any cached LLM evaluation for this exact item+similarity first
          // (unless MEMLOOM_ZERO_TOKEN_MODE is active, in which case force heuristic evaluation).
          if (!zeroTokenMode) {
            const cachedLlm = findCachedLlmEvaluation(cache, baseFingerprint);
            if (cachedLlm) {
              evaluations.set(entry.item.id, cachedLlm);
              continue;
            }
          }
          const heurKey = `${baseFingerprint}|heuristic|v1${noiseCacheSuffix}`;
          const cachedHeur = cache[heurKey];
          if (cachedHeur) {
            evaluations.set(entry.item.id, cachedHeur);
            continue;
          }
        }
      }

      if (resolvedTarget) {
        uncachedForLlm.push(entry);
      } else {
        const evalResult = evaluateInboxItemHeuristic(
          entry.item,
          entry.similar,
          nowMs,
          heuristicOpts
        );
        evaluations.set(entry.item.id, evalResult);
        cache[`${baseFingerprint}|heuristic|v1${noiseCacheSuffix}`] = evalResult;
        cacheDirty = true;
      }
    }

    // Run real LLM scoring in chunks of up to `batchSize` (default 8)
    if (resolvedTarget && uncachedForLlm.length > 0) {
      for (let i = 0; i < uncachedForLlm.length; i += this.batchSize) {
        const chunk = uncachedForLlm.slice(i, i + this.batchSize);
        const llmOut = await callTriageLlmBatch(
          resolvedTarget,
          chunk,
          this.fetchImpl,
          nowMs,
          heuristicOpts
        );

        if (llmOut.error && !llmError) {
          llmError = llmOut.error;
        }

        for (const entry of chunk) {
          const baseFingerprint = buildItemFingerprint(entry.item, entry.similar);
          const fromLlm = llmOut.results.get(entry.item.id);
          if (fromLlm) {
            evaluations.set(entry.item.id, fromLlm);
            const exactKey = `${baseFingerprint}|llm|${resolvedTarget.provider}|${resolvedTarget.model}`;
            cache[exactKey] = fromLlm;
            cacheDirty = true;
          } else {
            const fallback = evaluateInboxItemHeuristic(
              entry.item,
              entry.similar,
              nowMs,
              heuristicOpts
            );
            evaluations.set(entry.item.id, fallback);
            cache[`${baseFingerprint}|heuristic|v1${noiseCacheSuffix}`] = fallback;
            cacheDirty = true;
          }
        }
      }
    }

    if (cacheDirty) {
      await this.saveCache(cache);
    }

    let keepCount = 0;
    let discardCount = 0;
    let llmCount = 0;
    let usedModel: string | undefined;

    for (const ev of evaluations.values()) {
      if (ev.recommendation === 'keep') keepCount += 1;
      else discardCount += 1;
      if (ev.analyzedBy === 'llm') {
        llmCount += 1;
        if (!usedModel && ev.model) usedModel = ev.model;
      }
    }

    const effectiveSimilar = new Map<string, InboxTriageSimilarMatch | null>();
    for (const entry of effectiveBatchItems) {
      effectiveSimilar.set(entry.item.id, entry.similar ?? null);
    }

    return {
      evaluations,
      effectiveSimilar,
      summary: {
        total: evaluations.size,
        keepCount,
        discardCount,
        analyzedBy: llmCount > 0 ? 'llm' : 'heuristic',
        ...(usedModel ? { model: usedModel } : {}),
        ...(llmError ? { llmError } : {}),
      },
    };
  }

  private async loadCache(): Promise<Record<string, InboxTriageEvaluation>> {
    try {
      const raw = await fs.readFile(this.cacheFilePath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<TriageCacheFile>;
      if (
        parsed &&
        typeof parsed === 'object' &&
        parsed.entries &&
        typeof parsed.entries === 'object' &&
        !Array.isArray(parsed.entries)
      ) {
        return parsed.entries;
      }
      return {};
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
        return {};
      }
      return {};
    }
  }

  private async saveCache(
    entries: Record<string, InboxTriageEvaluation>
  ): Promise<void> {
    // Keep cache bounded to the 1000 most recent evaluations
    const keys = Object.keys(entries);
    let trimmed = entries;
    if (keys.length > 1000) {
      const sortedKeys = keys.sort((a, b) =>
        (entries[b]?.evaluatedAt ?? '').localeCompare(entries[a]?.evaluatedAt ?? '')
      );
      trimmed = {};
      for (const k of sortedKeys.slice(0, 1000)) {
        trimmed[k] = entries[k]!;
      }
    }
    const envelope: TriageCacheFile = {
      version: CACHE_VERSION,
      entries: trimmed,
    };
    await atomicWriteFile(
      this.cacheFilePath,
      `${JSON.stringify(envelope, null, 2)}\n`
    );
  }
}

/* ============================================================================
 * LLM Resolution, Batch Scoring & Strict Tag Sanitization
 * ============================================================================ */

interface ResolvedLlmTarget {
  provider: 'ollama' | 'openai-compatible';
  endpoint: string;
  model: string;
  apiKey?: string;
}

const TRIAGE_LLM_SYSTEM_PROMPT = `You are a strict personal knowledge-base Inbox Triage Analyst.
For each candidate memory, decide whether it is genuinely worth keeping long-term ("keep") or should be discarded ("discard").
Be selective: discard greetings, pure questions, transient build/test logs, truncated fragments, vague low-density notes, stale WIP drafts, and near-duplicates of existing vault memories.

Return STRICT JSON ONLY as:
{
  "results": [
    {
      "id": "<item id>",
      "recommendation": "keep" | "discard",
      "score": 0-100,
      "reasonTags": ["..."],
      "reason": "one concise Chinese sentence explaining why"
    }
  ]
}

STRICT TAG RULES:
- If recommendation is "keep", reasonTags MUST contain 1-3 values ONLY from:
  ["architecture-decision", "incident-lesson", "user-preference", "reusable-knowledge", "high-novelty"]
- If recommendation is "discard", reasonTags MUST contain 1-3 values ONLY from:
  ["near-duplicate", "small-talk", "transient-chatter", "low-density", "likely-stale"]`;

async function resolveLlmTarget(
  config: TriageLlmConfig,
  fetchImpl: typeof fetch
): Promise<{ target?: ResolvedLlmTarget; error?: string }> {
  if (isZeroTokenModeEnabled()) {
    return {
      error: 'MEMLOOM_ZERO_TOKEN_MODE 已开启，已强制使用 0-Token 本地多维评分',
    };
  }

  if (!config || config.provider === 'none') {
    return { error: 'AI 评估已设为仅本地多维评分（provider=none）' };
  }

  if (typeof fetchImpl !== 'function') {
    return { error: '当前运行环境不支持 fetch，已回退本地多维评分' };
  }

  if (config.provider === 'openai-compatible') {
    const endpoint = (config.endpoint ?? 'https://api.openai.com/v1').replace(
      /\/+$/,
      ''
    );
    const model = config.model?.trim() || 'gpt-4o-mini';
    const envName = config.apiKeyEnv?.trim() || 'OPENAI_API_KEY';
    const apiKey = process.env[envName]?.trim();

    if (!apiKey && !isLocalhostUrl(endpoint)) {
      return {
        error: `未检测到环境变量 ${envName}，已回退本地多维评分`,
      };
    }

    return {
      target: {
        provider: 'openai-compatible',
        endpoint,
        model,
        ...(apiKey ? { apiKey } : {}),
      },
    };
  }

  // 'ollama' or 'auto': strictly localhost-only probe
  const endpoint = (config.endpoint ?? DEFAULT_OLLAMA_ENDPOINT).replace(/\/+$/, '');
  if (!isLocalhostUrl(endpoint)) {
    return {
      error: `出于安全限制，Ollama 探测仅允许 localhost/127.0.0.1（当前: ${endpoint}）`,
    };
  }

  const models = await probeLocalOllamaChatModels(endpoint, fetchImpl);
  if (models === null) {
    return {
      error: `未探测到本机运行中的 Ollama（${endpoint}），已回退本地多维评分`,
    };
  }

  const configuredModel = config.model?.trim();
  if (configuredModel) {
    if (EMBEDDING_ONLY_MODEL_RE.test(configuredModel)) {
      return {
        error: `模型 ${configuredModel} 为向量模型，无法用于对话评估，已回退本地多维评分`,
      };
    }
    return {
      target: {
        provider: 'ollama',
        endpoint,
        model: configuredModel,
      },
    };
  }

  if (models.length === 0) {
    return {
      error: '本机 Ollama 未安装可用对话模型（已跳过纯向量模型），已回退本地多维评分',
    };
  }

  return {
    target: {
      provider: 'ollama',
      endpoint,
      model: models[0]!,
    },
  };
}

async function probeLocalOllamaChatModels(
  endpoint: string,
  fetchImpl: typeof fetch
): Promise<string[] | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), OLLAMA_PROBE_TIMEOUT_MS);
  try {
    const res = await fetchImpl(`${endpoint}/api/tags`, {
      method: 'GET',
      signal: controller.signal,
    });
    if (!res.ok) return null;
    const data = (await res.json()) as {
      models?: Array<{ name?: string; model?: string }>;
    };
    const rawNames = Array.isArray(data?.models)
      ? data.models
          .map((m) => (m?.name ?? m?.model ?? '').trim())
          .filter(Boolean)
      : [];
    return rawNames.filter((name) => !EMBEDDING_ONLY_MODEL_RE.test(name));
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function callTriageLlmBatch(
  target: ResolvedLlmTarget,
  chunk: InboxTriageBatchItem[],
  fetchImpl: typeof fetch,
  nowMs: number,
  heuristicOpts?: EvaluateInboxHeuristicOptions
): Promise<{ results: Map<string, InboxTriageEvaluation>; error?: string }> {
  const results = new Map<string, InboxTriageEvaluation>();
  const evaluatedAt = new Date(nowMs).toISOString();

  const payloadItems = chunk.map(({ item, similar }) => ({
    id: item.id,
    title: redactSecrets(item.title).slice(0, 140),
    type: item.type ?? 'note',
    scope: item.scope ?? 'global',
    content: redactSecrets(item.content).slice(0, 1000),
    topSimilarExisting: similar
      ? {
          title: redactSecrets(similar.title).slice(0, 100),
          similarity: Math.round(similar.similarity * 100) / 100,
        }
      : null,
  }));

  const userPrompt = `Evaluate these ${payloadItems.length} inbox candidates:\n${JSON.stringify(payloadItems, null, 2)}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), LLM_REQUEST_TIMEOUT_MS);

  try {
    let rawText = '';

    if (target.provider === 'ollama') {
      const res = await fetchImpl(`${target.endpoint}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: controller.signal,
        body: JSON.stringify({
          model: target.model,
          stream: false,
          format: 'json',
          options: { temperature: 0.1 },
          messages: [
            { role: 'system', content: TRIAGE_LLM_SYSTEM_PROMPT },
            { role: 'user', content: userPrompt },
          ],
        }),
      });
      if (!res.ok) {
        return {
          results,
          error: `Ollama 模型调用失败（HTTP ${res.status}），已回退本地多维评分`,
        };
      }
      const data = (await res.json()) as {
        message?: { content?: string };
        choices?: Array<{ message?: { content?: string } }>;
      };
      rawText =
        data?.message?.content ?? data?.choices?.[0]?.message?.content ?? '';
    } else {
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
      };
      if (target.apiKey) {
        headers.Authorization = `Bearer ${target.apiKey}`;
      }
      const url = target.endpoint.endsWith('/chat/completions')
        ? target.endpoint
        : `${target.endpoint}/chat/completions`;
      const res = await fetchImpl(url, {
        method: 'POST',
        headers,
        signal: controller.signal,
        body: JSON.stringify({
          model: target.model,
          temperature: 0.1,
          response_format: { type: 'json_object' },
          messages: [
            { role: 'system', content: TRIAGE_LLM_SYSTEM_PROMPT },
            { role: 'user', content: userPrompt },
          ],
        }),
      });
      if (!res.ok) {
        return {
          results,
          error: `LLM 模型调用失败（HTTP ${res.status}），已回退本地多维评分`,
        };
      }
      const data = (await res.json()) as {
        choices?: Array<{ message?: { content?: string } }>;
      };
      rawText = data?.choices?.[0]?.message?.content ?? '';
    }

    const parsedList = extractLlmResultList(rawText);
    if (!parsedList) {
      return {
        results,
        error: 'LLM 返回了非法的 JSON 格式，已回退本地多维评分',
      };
    }

    const chunkById = new Map(chunk.map((c) => [c.item.id, c]));

    for (const rawItem of parsedList) {
      if (!rawItem || typeof rawItem !== 'object') continue;
      const rec = rawItem as Record<string, unknown>;
      const id = typeof rec.id === 'string' ? rec.id.trim() : '';
      const matched = chunkById.get(id);
      if (!matched) continue;

      const heuristicBaseline = evaluateInboxItemHeuristic(
        matched.item,
        matched.similar,
        nowMs,
        heuristicOpts
      );
      const sanitized = sanitizeLlmEvaluation(
        rec,
        heuristicBaseline,
        target.model,
        evaluatedAt
      );
      if (sanitized) {
        results.set(id, sanitized);
      }
    }

    if (results.size === 0) {
      return {
        results,
        error: 'LLM 未返回任何有效条目评分，已回退本地多维评分',
      };
    }

    return { results };
  } catch (err: unknown) {
    const msg =
      (err as Error)?.name === 'AbortError'
        ? 'LLM 请求超时'
        : err instanceof Error
          ? err.message
          : String(err);
    return {
      results,
      error: `LLM 评估失败（${msg}），已回退本地多维评分`,
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Strictly sanitize raw LLM JSON output:
 * - `keep` items ONLY carry `INBOX_KEEP_REASON_TAGS`
 * - `discard` items ONLY carry `INBOX_DISCARD_REASON_TAGS`
 * - `score`, `keepScore`, `discardScore` clamped to integer 0..100
 */
export function sanitizeLlmEvaluation(
  raw: Record<string, unknown>,
  heuristicFallback: InboxTriageEvaluation,
  model: string,
  evaluatedAt: string
): InboxTriageEvaluation | null {
  const recStr =
    typeof raw.recommendation === 'string'
      ? raw.recommendation.trim().toLowerCase()
      : '';
  if (recStr !== 'keep' && recStr !== 'discard') {
    return null;
  }
  const recommendation: InboxRecommendation = recStr;

  const rawScore = Number(raw.score);
  const score = Number.isFinite(rawScore)
    ? clampScore(rawScore)
    : recommendation === heuristicFallback.recommendation
      ? heuristicFallback.score
      : 70;

  const keepScore =
    recommendation === 'keep' ? score : clampScore(100 - score);
  const discardScore =
    recommendation === 'discard' ? score : clampScore(100 - score);

  const allowedSet =
    recommendation === 'keep' ? KEEP_TAG_SET : DISCARD_TAG_SET;
  const rawTags = Array.isArray(raw.reasonTags) ? raw.reasonTags : [];
  const validTags: InboxReasonTag[] = [];
  const seen = new Set<string>();

  for (const t of rawTags) {
    if (typeof t !== 'string') continue;
    const normalized = t.trim().toLowerCase();
    if (allowedSet.has(normalized) && !seen.has(normalized)) {
      seen.add(normalized);
      validTags.push(normalized as InboxReasonTag);
      if (validTags.length >= 3) break;
    }
  }

  if (validTags.length === 0) {
    // Borrow matching tags from heuristic baseline if same bucket, else safe bucket default
    if (heuristicFallback.recommendation === recommendation) {
      validTags.push(...heuristicFallback.reasonTags.slice(0, 3));
    } else {
      validTags.push(
        recommendation === 'keep' ? 'reusable-knowledge' : 'low-density'
      );
    }
  }

  const rawReason =
    typeof raw.reason === 'string' ? redactSecrets(raw.reason.trim()) : '';
  const reason =
    rawReason.slice(0, 180) ||
    (recommendation === 'keep'
      ? buildHeuristicKeepReason(validTags as InboxKeepReasonTag[], 0)
      : buildHeuristicDiscardReason(validTags as InboxDiscardReasonTag[]));

  return {
    recommendation,
    score,
    keepScore,
    discardScore,
    reasonTags: validTags,
    reason,
    analyzedBy: 'llm',
    model,
    evaluatedAt,
  };
}

function extractLlmResultList(rawText: string): unknown[] | null {
  const trimmed = rawText.trim();
  if (!trimmed) return null;
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1]!.trim() : trimmed;
  try {
    const parsed = JSON.parse(candidate) as unknown;
    if (Array.isArray(parsed)) return parsed;
    if (parsed && typeof parsed === 'object') {
      const obj = parsed as Record<string, unknown>;
      const list = obj.results ?? obj.items ?? obj.evaluations;
      if (Array.isArray(list)) return list;
    }
  } catch {
    return null;
  }
  return null;
}

function buildItemFingerprint(
  item: InboxTriageInput,
  similar?: InboxTriageSimilarMatch | null
): string {
  const contentHash = sha256(
    `${item.title}\n${item.content}\n${item.summary ?? ''}`
  ).slice(0, 16);
  const simId = similar?.id ?? '';
  const simBucket = similar
    ? Math.round(similar.similarity * 20) / 20
    : 0;
  return `${item.id}|${contentHash}|${simId}|${simBucket.toFixed(2)}`;
}

function findCachedLlmEvaluation(
  cache: Record<string, InboxTriageEvaluation>,
  baseFingerprint: string
): InboxTriageEvaluation | undefined {
  const prefix = `${baseFingerprint}|llm|`;
  let latest: InboxTriageEvaluation | undefined;
  for (const [key, value] of Object.entries(cache)) {
    if (!key.startsWith(prefix)) continue;
    if (
      !latest ||
      (value.evaluatedAt ?? '').localeCompare(latest.evaluatedAt ?? '') > 0
    ) {
      latest = value;
    }
  }
  return latest;
}

function pickTopTags<T extends string>(
  weights: Map<T, number>,
  maxCount: number
): T[] {
  return Array.from(weights.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, maxCount)
    .map(([tag]) => tag);
}

function buildHeuristicKeepReason(
  tags: InboxKeepReasonTag[],
  simScore: number,
  similar?: InboxTriageSimilarMatch | null
): string {
  const primary = tags[0];
  const noveltySuffix =
    similar?.reason === BATCH_DUP_REASON_MARKER && similar.title
      ? `，与待审批次内「${similar.title}」高度相似`
      : simScore < 0.45
        ? '，与现有记忆库无重复'
        : '，可补充现有知识上下文';
  switch (primary) {
    case 'architecture-decision':
      return `包含明确架构选型或技术决策${noveltySuffix}`;
    case 'incident-lesson':
      return `沉淀了具体根因与修复方案，具备高复用排障价值${noveltySuffix}`;
    case 'user-preference':
      return `记录了明确的长期偏好或工程约束${noveltySuffix}`;
    case 'reusable-knowledge':
      return `包含结构化可复用技术细节与操作依据${noveltySuffix}`;
    case 'high-novelty':
    default:
      return `提供了现有知识库尚未覆盖的新信息增量`;
  }
}

const BATCH_DUP_REASON_MARKER = '批内近重复候选';
const BATCH_DUP_SIMILARITY_THRESHOLD = 0.72;

function extractSimilarityGrams(text: string): Set<string> {
  const normalized = text
    .toLowerCase()
    .replace(/^>\s*\*\*review hint\*\*.*$/gim, '')
    .replace(/[#*_`>|()[\]{}.,;:!?"'\/\\-]/g, ' ')
    .replace(/\b\d+\b/g, (num) => (num.length >= 4 ? num : '#'))
    .replace(/\s+/g, ' ')
    .trim();
  const grams = new Set<string>();
  if (!normalized) return grams;

  const words = normalized.split(' ').filter((w) => w.length >= 2 && w !== '#');
  for (const w of words) {
    grams.add(`w:${w}`);
  }
  const cjk = normalized.replace(/[^\u3400-\u9fff]/g, '');
  for (let i = 0; i < cjk.length - 1; i++) {
    grams.add(`c:${cjk.slice(i, i + 2)}`);
  }
  return grams;
}

function jaccardSimilarity(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let inter = 0;
  const [small, big] = a.size <= b.size ? [a, b] : [b, a];
  for (const g of small) {
    if (big.has(g)) inter += 1;
  }
  const union = a.size + b.size - inter;
  return union === 0 ? 0 : inter / union;
}

/**
 * Compute pairwise similarity inside an inbox batch and attach `similar` pointers
 * to near-duplicate copies while keeping each cluster's primary representative untouched.
 */
function attachIntraBatchDuplicates(
  batchItems: InboxTriageBatchItem[]
): InboxTriageBatchItem[] {
  if (batchItems.length <= 1) return batchItems;

  const gramCache = batchItems.map((entry) => ({
    titleGrams: extractSimilarityGrams(entry.item.title ?? ''),
    bodyGrams: extractSimilarityGrams(
      `${entry.item.title ?? ''}\n${entry.item.summary ?? ''}\n${entry.item.content ?? ''}`
    ),
  }));

  // Keep richer/longer items (or earlier items on tie) as the canonical representative.
  const order = batchItems
    .map((entry, idx) => ({
      idx,
      len: (entry.item.content ?? '').trim().length,
      createdAt: entry.item.createdAt ?? '',
    }))
    .sort((a, b) => {
      if (b.len !== a.len) return b.len - a.len;
      return a.createdAt.localeCompare(b.createdAt);
    })
    .map((x) => x.idx);

  const canonicalIndices: number[] = [];
  const batchDupMatch = new Map<number, InboxTriageSimilarMatch>();

  for (const idx of order) {
    const cur = gramCache[idx]!;
    let bestSim = 0;
    let bestRepIdx = -1;

    for (const repIdx of canonicalIndices) {
      const rep = gramCache[repIdx]!;
      const bodySim = jaccardSimilarity(cur.bodyGrams, rep.bodyGrams);
      const titleSim = jaccardSimilarity(cur.titleGrams, rep.titleGrams);
      const combined = Math.max(bodySim, bodySim * 0.7 + titleSim * 0.3);
      if (combined > bestSim) {
        bestSim = combined;
        bestRepIdx = repIdx;
      }
    }

    if (bestRepIdx >= 0 && bestSim >= BATCH_DUP_SIMILARITY_THRESHOLD) {
      const repItem = batchItems[bestRepIdx]!.item;
      batchDupMatch.set(idx, {
        id: repItem.id,
        title: repItem.title,
        similarity: Number(Math.min(0.99, bestSim).toFixed(4)),
        reason: BATCH_DUP_REASON_MARKER,
      });
    } else {
      canonicalIndices.push(idx);
    }
  }

  return batchItems.map((entry, idx) => {
    const batchMatch = batchDupMatch.get(idx);
    if (!batchMatch) return entry;
    if (entry.similar && entry.similar.similarity >= batchMatch.similarity) {
      return entry;
    }
    return {
      ...entry,
      similar: batchMatch,
    };
  });
}

function buildHeuristicDiscardReason(
  tags: InboxDiscardReasonTag[],
  similar?: InboxTriageSimilarMatch | null,
  chatterReason?: string
): string {
  const primary = tags[0];
  switch (primary) {
    case 'near-duplicate': {
      const pct = similar ? Math.round(similar.similarity * 100) : 80;
      if (similar?.reason === BATCH_DUP_REASON_MARKER && similar.title) {
        return `与本批待审候选「${similar.title}」相似度 ${pct}%（批内近重复），建议仅保留一条`;
      }
      return similar?.title
        ? `与已有记忆「${similar.title}」相似度 ${pct}%，建议取消或合并`
        : `与现有记忆高度重复（${pct}%），建议取消或合并`;
    }
    case 'small-talk':
      return '属于寒暄确认或无答案提问，无需长期入库';
    case 'transient-chatter':
      return chatterReason
        ? `属于过程性记录（${chatterReason}），无长期沉淀价值`
        : '属于临时构建日志或过程状态播报，建议取消';
    case 'likely-stale':
      return '包含临时草稿、待废弃或可能过时标记，建议取消';
    case 'low-density':
    default:
      return '信息密度偏低或为截断上下文片段，缺少可独立复用的结论';
  }
}

function clampScore(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(100, Math.round(value)));
}

function isLocalhostUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return (
      parsed.hostname === 'localhost' ||
      parsed.hostname === '127.0.0.1' ||
      parsed.hostname === '::1' ||
      parsed.hostname === '[::1]'
    );
  } catch {
    return false;
  }
}
