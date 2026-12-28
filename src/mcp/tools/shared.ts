import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import {
  INBOX_DUPLICATE_THRESHOLD,
  classifyInboxCandidate,
  extractCleanTakeaway,
} from '../../distiller/heuristic.js';
import {
  DEFAULT_MIN_HOURS_SINCE_LAST,
  DEFAULT_MIN_SESSIONS_SINCE_LAST,
  loadDreamState,
} from '../../dream/index.js';
import { findActiveDuplicatePairs } from '../../dream/consolidator.js';
import {
  assignTopicClusters,
  classifySingleEntryTopic,
  humanizeScope,
} from '../../index/graph.js';
import type {
  AppRuntimeInfo,
  McpRuntimeMode,
  WikiDuplicatePreview,
  WikiHandbookChapter,
  WikiHandbookPayload,
} from '../../mcp-app/types.js';
import {
  ObservationalMemory,
  parseMessagesFromJsonl,
} from '../../observational/index.js';
import type { MemLoomEngine } from '../../service.js';
import { computeMcpAppUiHash } from '../supervisor.js';
import {
  EMBEDDING_PRESET_IDS,
  GRAPH_EDGE_KINDS,
  MEMORY_STATUSES,
  MEMORY_TRUST_LEVELS,
  MEMORY_TYPES,
  UI_LANGUAGES,
  type ConversationMessage,
  type MemoryEntry,
} from '../../types.js';

export const MEMLOOM_APP_RESOURCE_URI = 'ui://memloom/app.html';
export const MEMLOOM_APP_MIME_TYPE = 'text/html;profile=mcp-app';
export const MEMLOOM_SERVER_VERSION = '0.8.0';
const OBSERVATION_SESSION_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;

export const APP_ONLY_META = {
  ui: {
    visibility: ['app'] as const,
  },
};

export const OPEN_MEMLOOM_META = {
  ui: {
    resourceUri: MEMLOOM_APP_RESOURCE_URI,
  },
  'ui/resourceUri': MEMLOOM_APP_RESOURCE_URI,
  'com.google.antigravity/ui': {
    entrypoints: [
      {
        type: 'aux_pane',
        title: 'AGY MemLoom',
        hideFloatingComposer: true,
      },
      {
        type: 'global',
        title: 'AGY MemLoom',
      },
    ],
  },
};

export const APP_RESOURCE_META = {
  ui: {
    prefersBorder: false,
  },
};

export const memoryTypeEnum = z.enum(MEMORY_TYPES);
export const memoryStatusEnum = z.enum(MEMORY_STATUSES);
export const memoryTrustEnum = z.enum(MEMORY_TRUST_LEVELS);
export const embeddingPresetEnum = z.enum(EMBEDDING_PRESET_IDS);
export const uiLanguageEnum = z.enum(UI_LANGUAGES);
export const graphEdgeKindEnum = z.enum(GRAPH_EDGE_KINDS);
export const dreamAuditChangeKindEnum = z.enum([
  'added',
  'merged',
  'superseded',
  'archived',
  'cleaned',
  'wiki',
]);

export const dreamAuditSnapshotPartialSchema = z.object({
  active: z.number().int().min(0).optional(),
  archived: z.number().int().min(0).optional(),
  superseded: z.number().int().min(0).optional(),
  inbox: z.number().int().min(0).optional(),
  wikiPages: z.number().int().min(0).optional(),
  memoryMdLines: z.number().int().min(0).optional(),
  memoryMdBytes: z.number().int().min(0).optional(),
});

export const dreamAuditChangeInputSchema = z.object({
  id: z.string().optional(),
  kind: dreamAuditChangeKindEnum,
  scope: z.string().optional(),
  targetId: z.string().optional(),
  sourceId: z.string().optional(),
  oldId: z.string().optional(),
  newId: z.string().optional(),
  reason: z.string().optional(),
  beforeTitle: z.string().optional(),
  afterTitle: z.string().optional(),
  beforeSummary: z.string().optional(),
  afterSummary: z.string().optional(),
});

export function jsonText(payload: unknown) {
  return {
    content: [
      {
        type: 'text' as const,
        text: JSON.stringify(payload, null, 2),
      },
    ],
  };
}

export function structuredJsonResult<T extends Record<string, unknown>>(
  payload: T
) {
  return {
    content: [
      {
        type: 'text' as const,
        text: JSON.stringify(payload, null, 2),
      },
    ],
    structuredContent: payload,
  };
}

export function appResult<T extends Record<string, unknown>>(
  summaryText: string,
  structuredContent: T
) {
  return {
    content: [
      {
        type: 'text' as const,
        text: summaryText,
      },
    ],
    structuredContent,
  };
}

export function errorText(message: string) {
  return {
    isError: true,
    content: [
      {
        type: 'text' as const,
        text: message,
      },
    ],
  };
}

export function withAbsPath<T extends { filePath: string }>(
  engine: MemLoomEngine,
  entry: T
): T & { absFilePath: string } {
  return {
    ...entry,
    absFilePath: path.resolve(engine.vaultPath, entry.filePath),
  };
}

export async function getRuntimeInfo(): Promise<AppRuntimeInfo> {
  const uiHash = await computeMcpAppUiHash();
  const mode: McpRuntimeMode =
    process.env.MEMLOOM_MCP_SUPERVISED === '1' ? 'supervisor' : 'direct';
  return {
    pid: process.pid,
    mode,
    uiHash,
    version: MEMLOOM_SERVER_VERSION,
  };
}

export async function loadMcpAppHtml(): Promise<string> {
  const candidates: string[] = [];
  const envHtmlPath = process.env.MEMLOOM_APP_HTML?.trim();
  if (envHtmlPath) {
    candidates.push(path.resolve(envHtmlPath));
  }

  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  // Built layout: dist/mcp/tools/shared.js -> dist/mcp/app.html
  candidates.push(path.resolve(currentDir, '../app.html'));
  // Dev / tsx / Vitest layout: src/mcp/tools/shared.ts -> dist/mcp/app.html
  candidates.push(path.resolve(currentDir, '../../../dist/mcp/app.html'));

  for (const filePath of candidates) {
    try {
      const html = await fs.readFile(filePath, 'utf8');
      if (html.trim().length > 0) {
        return html;
      }
    } catch {
      // Try next candidate
    }
  }

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <title>MemLoom</title>
  <style>body{font-family:system-ui,sans-serif;padding:24px;color:var(--color-text-primary,#1f2937);background:var(--color-background-primary,#fff);}</style>
</head>
<body>
  <h2>MemLoom MCP App bundle not built yet</h2>
  <p>Run <code>npm run build</code> in the MemLoom workspace to compile <code>dist/mcp/app.html</code>.</p>
</body>
</html>`;
}

export function formatAnalyzedByBadge(
  analyzedBy: 'llm' | 'heuristic',
  model?: string
): string {
  return analyzedBy === 'llm'
    ? model
      ? `LLM (${model})`
      : 'LLM'
    : 'Heuristic (0-Token)';
}

export async function buildInboxWithSimilar(
  engine: MemLoomEngine,
  options?: { limit?: number; force?: boolean; useLlm?: boolean }
) {
  const customNoisePatterns =
    typeof engine.getDistillerCustomNoisePatterns === 'function'
      ? engine.getDistillerCustomNoisePatterns()
      : [];

  const evaluated = await engine.evaluateInbox({
    limit: options?.limit ?? 500,
    force: options?.force ?? false,
    useLlm: options?.useLlm ?? false,
  });

  let customNoiseDiscardBoost = 0;

  const items = evaluated.items.map((item) => {
    const similar =
      item.similar && item.similar.similarity >= INBOX_DUPLICATE_THRESHOLD
        ? item.similar
        : null;

    const legacyTriage = classifyInboxCandidate({
      title: item.title,
      content: item.content,
      summary: item.summary,
      confidence: item.confidence,
      customNoisePatterns,
      similar,
    });

    const customNoiseMatched =
      customNoisePatterns.length > 0 &&
      legacyTriage.bucket === 'chatter' &&
      typeof legacyTriage.bucketReason === 'string' &&
      /自定义|custom/i.test(legacyTriage.bucketReason);

    let effectiveTriage = item.triage;
    if (customNoiseMatched && item.triage.recommendation !== 'discard') {
      customNoiseDiscardBoost++;
      effectiveTriage = {
        ...item.triage,
        recommendation: 'discard',
        score: Math.min(item.triage.score, 15),
        discardScore: Math.max(item.triage.discardScore, 85),
        reasonTags: Array.from(
          new Set([...item.triage.reasonTags, 'transient-chatter' as const])
        ),
        reason: `${legacyTriage.bucketReason} — ${item.triage.reason}`,
      };
    }

    const topic = classifySingleEntryTopic(item);
    const analyzedBy = effectiveTriage.analyzedBy;

    return {
      ...withAbsPath(engine, item),
      similar,
      triage: effectiveTriage,
      analyzedBy,
      analyzedByBadge: formatAnalyzedByBadge(
        analyzedBy,
        effectiveTriage.model ?? evaluated.summary.model
      ),
      ...(customNoiseMatched ? { customNoiseMatched: true } : {}),
      bucket: legacyTriage.bucket,
      ...(legacyTriage.bucketReason
        ? { bucketReason: legacyTriage.bucketReason }
        : {}),
      takeaway: legacyTriage.takeaway,
      cluster: topic.id,
      clusterLabel: topic.label,
    };
  });

  const summary = {
    ...evaluated.summary,
    keepCount: Math.max(0, evaluated.summary.keepCount - customNoiseDiscardBoost),
    discardCount: evaluated.summary.discardCount + customNoiseDiscardBoost,
    analyzedByBadge: formatAnalyzedByBadge(
      evaluated.summary.analyzedBy,
      evaluated.summary.model
    ),
    ...(customNoisePatterns.length > 0
      ? { customNoisePatternsCount: customNoisePatterns.length }
      : {}),
  };

  return {
    items,
    summary,
  };
}

export async function buildWikiHandbook(
  engine: MemLoomEngine
): Promise<WikiHandbookPayload> {
  const [activeEntries, supersededEntries] = await Promise.all([
    engine.list({ status: 'active', sortBy: 'updatedAt', sortOrder: 'desc' }),
    engine.list({ status: 'superseded' }),
  ]);

  if (activeEntries.length === 0) {
    return {
      chapters: [],
      totalMemories: 0,
      duplicateCount: 0,
      duplicateGroups: [],
    };
  }

  const supersededCountByTarget = new Map<string, number>();
  for (const oldEntry of supersededEntries) {
    if (oldEntry.supersededBy) {
      supersededCountByTarget.set(
        oldEntry.supersededBy,
        (supersededCountByTarget.get(oldEntry.supersededBy) ?? 0) + 1
      );
    }
  }
  for (const active of activeEntries) {
    if (active.supersedes && !supersededCountByTarget.has(active.id)) {
      supersededCountByTarget.set(active.id, 1);
    }
  }

  const assignment = assignTopicClusters(activeEntries);
  const byCluster = new Map<string, MemoryEntry[]>();
  const clusterLabelByEntryId = new Map<string, string>();

  for (const entry of activeEntries) {
    const meta = assignment.byEntryId.get(entry.id);
    const cid = meta?.id ?? entry.scope;
    const label = meta?.label ?? humanizeScope(entry.scope);
    clusterLabelByEntryId.set(entry.id, label);
    const list = byCluster.get(cid);
    if (list) {
      list.push(entry);
    } else {
      byCluster.set(cid, [entry]);
    }
  }

  const chapters: WikiHandbookChapter[] = Array.from(byCluster.entries())
    .map(([cid, members]) => {
      const meta = assignment.clusters.get(cid);
      return {
        id: cid,
        label: meta?.label ?? humanizeScope(cid),
        subtitle: meta?.subtitle,
        colorIndex: meta?.colorIndex,
        items: members.map((m) => {
          const supCount = supersededCountByTarget.get(m.id);
          return {
            id: m.id,
            title: m.title,
            takeaway: extractCleanTakeaway(
              m.summary?.trim() ? m.summary : m.content,
              m.title
            ),
            type: m.type,
            scope: m.scope,
            updatedAt: m.updatedAt,
            tags: m.tags,
            ...(supCount ? { supersededCount: supCount } : {}),
          };
        }),
      };
    })
    .sort((a, b) => b.items.length - a.items.length || a.id.localeCompare(b.id));

  const dupResult = findActiveDuplicatePairs(activeEntries, {
    minSimilarity: 0.85,
    maxPairs: 10,
  });

  const duplicateGroups: WikiDuplicatePreview[] = dupResult.pairs.map((p, idx) => ({
    id: `dup-${idx + 1}-${p.target.id}`,
    targetId: p.target.id,
    sourceId: p.duplicate.id,
    targetTitle: p.target.title,
    sourceTitle: p.duplicate.title,
    clusterLabel:
      clusterLabelByEntryId.get(p.target.id) ?? humanizeScope(p.target.scope),
    similarity: Number(p.similarity.toFixed(4)),
  }));

  return {
    chapters,
    totalMemories: activeEntries.length,
    duplicateCount: dupResult.totalCount,
    duplicateGroups,
  };
}

export async function loadDreamStateSummary(engine: MemLoomEngine) {
  const st = await loadDreamState(engine.vaultPath);
  const autoDream = engine.getAutoDreamConfig();
  const questionsSinceLastDream =
    st.questionsSinceLastDream ?? st.sessionsSinceLastDream ?? 0;
  const memoryChangesSinceLastDream = st.memoryChangesSinceLastDream ?? 0;
  return {
    lastDreamAt: st.lastDreamAt ?? null,
    sessionsSinceLastDream: st.sessionsSinceLastDream ?? questionsSinceLastDream,
    questionsSinceLastDream,
    memoryChangesSinceLastDream,
    totalRuns: st.totalRuns ?? 0,
    minHoursSinceLast: autoDream.minHoursSinceLast ?? DEFAULT_MIN_HOURS_SINCE_LAST,
    minMemoryChanges: autoDream.minMemoryChanges ?? 20,
    minQuestionsSinceLast: autoDream.minQuestionsSinceLast ?? 100,
    minSessionsSinceLast:
      autoDream.minQuestionsSinceLast ?? DEFAULT_MIN_SESSIONS_SINCE_LAST,
    ...(st.lastModel ? { lastModel: st.lastModel } : {}),
    ...(st.lastEstimatedTokens !== undefined
      ? { lastEstimatedTokens: st.lastEstimatedTokens }
      : {}),
    ...(st.lastReportSummary ? { lastReportSummary: st.lastReportSummary } : {}),
  };
}

export function assertValidObservationSessionId(raw: string): string {
  const trimmed = raw.trim();
  if (
    !trimmed ||
    trimmed.includes('..') ||
    trimmed.includes('/') ||
    trimmed.includes('\\') ||
    !OBSERVATION_SESSION_ID_RE.test(trimmed)
  ) {
    throw new Error(
      `Invalid sessionId "${trimmed}". Must match ^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$ without "..", "/", or "\\".`
    );
  }
  return trimmed;
}

export function parseObserveInputText(rawText: string): ConversationMessage[] {
  const trimmed = rawText.trim();
  if (!trimmed) return [];

  const fromJsonl = parseMessagesFromJsonl(trimmed);
  if (fromJsonl.length > 0) {
    return fromJsonl;
  }

  const lines = trimmed.replace(/\r\n/g, '\n').split('\n');
  const speakerRe =
    /^(user|human|assistant|ai|model|tool|system|用户|助手|工具|系统)\s*[:：]\s*(.*)$/i;
  const messages: ConversationMessage[] = [];
  let current: ConversationMessage | null = null;

  for (const line of lines) {
    const match = line.match(speakerRe);
    if (match) {
      if (current && current.content.trim()) {
        messages.push({ ...current, content: current.content.trim() });
      }
      const rawRole = match[1].toLowerCase();
      let role: ConversationMessage['role'] = 'user';
      if (
        rawRole === 'assistant' ||
        rawRole === 'ai' ||
        rawRole === 'model' ||
        rawRole === '助手'
      ) {
        role = 'assistant';
      } else if (rawRole === 'tool' || rawRole === '工具') {
        role = 'tool';
      } else if (rawRole === 'system' || rawRole === '系统') {
        role = 'system';
      }
      current = { role, content: match[2] ?? '' };
    } else if (current) {
      current.content = current.content ? `${current.content}\n${line}` : line;
    } else if (line.trim()) {
      current = { role: 'user', content: line };
    }
  }
  if (current && current.content.trim()) {
    messages.push({ ...current, content: current.content.trim() });
  }
  return messages;
}

export async function listObservationalSessionSummaries(engine: MemLoomEngine) {
  const sessionIds = await ObservationalMemory.listSessions(engine.vaultPath);
  const summaries = await Promise.all(
    sessionIds.map(async (sessionId) => {
      try {
        const om = await engine.loadObservationalMemory(sessionId);
        const st = om.getState();
        return {
          sessionId,
          observationCount: st.observations.length,
          reflectionPresent: Boolean(st.reflectionSummary?.trim()),
          updatedAt: st.updatedAt,
          totalObservedMessages: st.totalObservedMessages,
          observationTokens: st.observationTokens,
        };
      } catch {
        return null;
      }
    })
  );
  return summaries
    .filter((item): item is NonNullable<typeof item> => item !== null)
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}
