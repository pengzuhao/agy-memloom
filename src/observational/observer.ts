import crypto from 'node:crypto';
import { isZeroTokenModeEnabled } from '../config.js';
import type {
  ConversationMessage,
  ObservationItem,
  ObservationPriority,
  ObservationalConfig,
} from '../types.js';
import { redactSecrets, sanitizeRawDump } from '../connectors/redact.js';

export interface ObserverOptions {
  llm?: ObservationalConfig['llm'];
  /** Maximum characters kept per compressed observation summary (default 220). */
  maxSummaryChars?: number;
  /** Custom fetch implementation for tests or proxying. */
  fetchImpl?: typeof fetch;
  /** Optional deterministic clock for tests. */
  now?: () => Date;
}

const HIGH_PRIORITY_PATTERNS: Array<{ pattern: RegExp; category: ObservationItem['category'] }> = [
  {
    pattern: /(?:决定|选型|最终采用|确定使用|改为使用|\b(?:decided|decision:|adopted|switched to|we will use|going with)\b)/i,
    category: 'decision',
  },
  {
    pattern: /(?:根因|踩坑|修复|教训|报错|异常|\b(?:root cause|fix(?:ed)?:?|workaround|error|exception|failed|oomkilled|econnreset|enoent|timeout|bug)\b)/i,
    category: 'lesson',
  },
  {
    pattern: /(?:以后默认|不要使用|不要再用|别再用|以后别|禁止使用|禁止|偏好|一律使用|一律用|统一用|\b(?:always use|never use|prefer|by default|do not use|don't use)\b)/i,
    category: 'preference',
  },
];

const MEDIUM_PRIORITY_PATTERNS: Array<{ pattern: RegExp; category: ObservationItem['category'] }> = [
  {
    pattern: /(?:配置|路径|端口|部署|环境变量|版本|\b(?:configured|port\s+\d+|endpoint|deployed|installed|created|updated|migrated|passing|passed)\b)/i,
    category: 'fact',
  },
  {
    pattern: /(?:需要|计划|步骤|实现|完成|\b(?:implement(?:ed|ing)?|refactor(?:ed)?|task|next step|todo|verify|verified)\b)/i,
    category: 'task',
  },
];

const PURE_FILLER_RE =
  /^(?:ok|okay|yes|no|sure|thanks|thank you|got it|lgtm|sounds good|好的|没问题|谢谢|收到|明白|可以|嗯)[.!?。！？\s]*$/i;

const TAG_PATTERNS: Array<[RegExp, string]> = [
  [/\bsqlite|fts5\b/i, 'sqlite'],
  [/\bpostgres(?:ql)?\b/i, 'postgresql'],
  [/\bredis\b/i, 'redis'],
  [/\bkubernetes|k8s|kubectl|pod|helm\b/i, 'kubernetes'],
  [/\bdocker|container\b/i, 'docker'],
  [/\btypescript|vitest|tsc\b/i, 'typescript'],
  [/\bmcp\b/i, 'mcp'],
  [/\bgit|github\b/i, 'git'],
  [/\berror|failed|exception|exit code|oom/i, 'error'],
];

const OBSERVER_SYSTEM_PROMPT = `You are a high-signal Observational Memory Observer for an AI coding agent.
Compress older conversation turns and verbose tool outputs into compact, dated, priority-tagged observations.
Drop greetings, filler, and raw log noise. Preserve decisions, root causes, errors, user preferences, file paths, commands, and concrete outcomes.
Respond with strict JSON ONLY:
{
  "observations": [
    {
      "priority": "high|medium|low",
      "category": "decision|lesson|preference|fact|task|tool_result|context",
      "summary": "concise single-sentence observation (<=200 chars)",
      "tags": ["tag1"]
    }
  ]
}`;

/**
 * Watches conversation messages and large tool outputs and compresses older turns
 * into compact, dated, priority-tagged `ObservationItem`s.
 *
 * Defaults to a zero-API-key bilingual heuristic extractor; optionally uses an
 * OpenAI-compatible/Ollama LLM with automatic fallback to heuristic mode.
 */
export class Observer {
  private readonly llm?: ObservationalConfig['llm'];
  private readonly maxSummaryChars: number;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => Date;

  constructor(options: ObserverOptions = {}) {
    this.llm = options.llm;
    const rawMaxChars = options.maxSummaryChars;
    this.maxSummaryChars =
      typeof rawMaxChars === 'number' && Number.isFinite(rawMaxChars)
        ? Math.max(40, Math.floor(rawMaxChars))
        : 220;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.now = options.now ?? (() => new Date());
  }

  async observe(messages: ConversationMessage[]): Promise<ObservationItem[]> {
    if (messages.length === 0) return [];

    if (this.shouldUseLlm()) {
      const llmItems = await this.observeWithLlm(messages);
      if (llmItems && llmItems.length > 0) {
        return llmItems;
      }
    }

    return this.observeHeuristic(messages);
  }

  observeHeuristic(messages: ConversationMessage[]): ObservationItem[] {
    const observations: ObservationItem[] = [];
    const seenSummaries = new Set<string>();

    for (let i = 0; i < messages.length; i += 1) {
      const msg = messages[i];
      const cleaned = redactSecrets(sanitizeRawDump(msg.content ?? '', 1200)).trim();
      if (!cleaned || cleaned.length < 6 || PURE_FILLER_RE.test(cleaned)) {
        continue;
      }

      const timestamp = normalizeTimestamp(msg.timestamp, this.now);
      const sourceIds = msg.id ? [msg.id] : undefined;

      if (msg.role === 'tool') {
        const compressed = summarizeToolOutput(
          cleaned,
          msg.toolName,
          this.maxSummaryChars
        );
        if (!compressed) continue;

        const key = compressed.toLowerCase();
        if (seenSummaries.has(key)) continue;
        seenSummaries.add(key);

        const isError = /\b(error|failed|exception|fatal|exit code [1-9]|oomkilled|enoent|econnreset)\b|报错|失败/i.test(
          compressed
        );
        observations.push({
          id: makeObservationId(timestamp, compressed, i),
          timestamp,
          priority: isError ? 'high' : 'medium',
          category: 'tool_result',
          summary: compressed,
          ...(sourceIds ? { sourceMessageIds: sourceIds } : {}),
          tags: extractObservationTags(compressed, msg.toolName),
        });
        continue;
      }

      // Split multi-paragraph messages so distinct high-signal facts/decisions are preserved cleanly
      const parts = cleaned
        .split(/\n{2,}/)
        .map((p) => p.replace(/\s+/g, ' ').trim())
        .filter((p) => p.length >= 8 && !PURE_FILLER_RE.test(p));

      let emittedForMessage = 0;
      for (const part of parts) {
        if (emittedForMessage >= 3) break;
        const { priority, category } = classifyText(part, msg.role);

        // Skip verbose low-signal assistant chatter unless it's the only segment
        if (priority === 'low' && emittedForMessage > 0) {
          continue;
        }

        const rolePrefix =
          msg.role === 'user'
            ? 'User: '
            : msg.role === 'system'
              ? 'System: '
              : '';
        const summary = truncateSentence(
          `${rolePrefix}${part}`,
          this.maxSummaryChars
        );
        const key = summary.toLowerCase();
        if (seenSummaries.has(key)) continue;
        seenSummaries.add(key);

        observations.push({
          id: makeObservationId(timestamp, summary, observations.length),
          timestamp,
          priority,
          category,
          summary,
          ...(sourceIds ? { sourceMessageIds: sourceIds } : {}),
          tags: extractObservationTags(summary),
        });
        emittedForMessage += 1;
      }
    }

    return observations;
  }

  private shouldUseLlm(): boolean {
    if (isZeroTokenModeEnabled()) {
      return false;
    }
    return Boolean(
      this.llm &&
        this.llm.provider &&
        this.llm.provider !== 'heuristic' &&
        typeof this.fetchImpl === 'function'
    );
  }

  private async observeWithLlm(
    messages: ConversationMessage[]
  ): Promise<ObservationItem[] | null> {
    if (isZeroTokenModeEnabled()) return null;
    const llm = this.llm;
    if (!llm) return null;

    const baseUrl = (
      llm.baseUrl ??
      (llm.provider === 'ollama'
        ? 'http://127.0.0.1:11434/v1'
        : 'https://api.openai.com/v1')
    ).replace(/\/+$/, '');
    const model =
      llm.model ?? (llm.provider === 'ollama' ? 'qwen2.5:7b' : 'gpt-4o-mini');
    const apiKey =
      llm.apiKey ?? (llm.apiKeyEnv ? process.env[llm.apiKeyEnv] : process.env.OPENAI_API_KEY);

    if (!apiKey && !isLocalUrl(baseUrl)) {
      return null;
    }

    const formattedInput = messages
      .map((m, idx) => {
        const label = m.toolName ? `${m.role}(${m.toolName})` : m.role;
        const safe = redactSecrets(sanitizeRawDump(m.content, 1000));
        return `[#${idx + 1} ${label} ${m.timestamp ?? ''}]\n${safe}`;
      })
      .join('\n\n')
      .slice(0, 12_000);

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), llm.timeoutMs ?? 20_000);

    try {
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
      };
      if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

      const res = await this.fetchImpl(`${baseUrl}/chat/completions`, {
        method: 'POST',
        headers,
        signal: controller.signal,
        body: JSON.stringify({
          model,
          temperature: 0.1,
          response_format: { type: 'json_object' },
          messages: [
            { role: 'system', content: OBSERVER_SYSTEM_PROMPT },
            { role: 'user', content: formattedInput },
          ],
        }),
      });

      if (!res.ok) return null;
      const data = (await res.json()) as {
        choices?: Array<{ message?: { content?: string } }>;
      };
      const raw = data?.choices?.[0]?.message?.content;
      if (typeof raw !== 'string') return null;

      const parsed = parseJsonObject(raw);
      const list = parsed?.observations;
      if (!Array.isArray(list)) return null;

      const fallbackTs = normalizeTimestamp(
        messages[messages.length - 1]?.timestamp,
        this.now
      );
      const sourceIds = messages
        .map((m) => m.id)
        .filter((id): id is string => Boolean(id));

      const results: ObservationItem[] = [];
      for (let i = 0; i < list.length; i += 1) {
        const item = list[i];
        if (!item || typeof item !== 'object') continue;
        const rec = item as Record<string, unknown>;
        const summaryRaw =
          typeof rec.summary === 'string' ? rec.summary.trim() : '';
        if (!summaryRaw) continue;

        const summary = truncateSentence(
          redactSecrets(summaryRaw),
          this.maxSummaryChars
        );
        const priority = normalizePriority(rec.priority);
        const category = normalizeCategory(rec.category);
        const tags = Array.isArray(rec.tags)
          ? rec.tags
              .filter((t): t is string => typeof t === 'string' && Boolean(t.trim()))
              .map((t) => t.trim().toLowerCase())
          : extractObservationTags(summary);

        results.push({
          id: makeObservationId(fallbackTs, summary, i),
          timestamp: fallbackTs,
          priority,
          category,
          summary,
          ...(sourceIds.length > 0 ? { sourceMessageIds: sourceIds } : {}),
          tags,
        });
      }

      return results.length > 0 ? results : null;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }
}

function classifyText(
  text: string,
  role: ConversationMessage['role']
): { priority: ObservationPriority; category: ObservationItem['category'] } {
  for (const rule of HIGH_PRIORITY_PATTERNS) {
    if (rule.pattern.test(text)) {
      return { priority: 'high', category: rule.category };
    }
  }
  for (const rule of MEDIUM_PRIORITY_PATTERNS) {
    if (rule.pattern.test(text)) {
      return { priority: 'medium', category: rule.category };
    }
  }
  if (role === 'user' && text.length >= 20) {
    return { priority: 'medium', category: 'context' };
  }
  return { priority: 'low', category: 'context' };
}

function summarizeToolOutput(
  cleaned: string,
  toolName: string | undefined,
  maxChars: number
): string {
  const lines = cleaned
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length === 0) return '';

  // Prioritize error/warning/result summary lines over raw dump lines
  const salient = lines.filter((l) =>
    /\b(error|failed|fail|passed|success|exit code|exception|warning|created|updated|total|summary|root cause|oomkilled|econnreset)\b|错误|失败|成功|通过|根因/i.test(
      l
    )
  );

  const chosen =
    salient.length > 0
      ? salient.slice(0, 2).join(' | ')
      : lines.length <= 2
        ? lines.join(' | ')
        : `${lines[0]} ... (${lines.length} lines; last: ${lines[lines.length - 1]})`;

  const prefix = toolName ? `Tool[${toolName}]: ` : 'Tool output: ';
  return truncateSentence(`${prefix}${chosen}`, maxChars);
}

function truncateSentence(text: string, maxChars: number): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  if (flat.length <= maxChars) return flat;
  return `${flat.slice(0, Math.max(20, maxChars - 3)).trimEnd()}...`;
}

function normalizeTimestamp(ts: string | undefined, now: () => Date): string {
  if (ts) {
    const ms = Date.parse(ts);
    if (Number.isFinite(ms)) {
      return new Date(ms).toISOString();
    }
  }
  return now().toISOString();
}

function makeObservationId(
  timestamp: string,
  summary: string,
  index: number
): string {
  const hash = crypto
    .createHash('sha1')
    .update(`${timestamp}:${index}:${summary}`)
    .digest('hex')
    .slice(0, 8);
  return `obs-${hash}`;
}

function extractObservationTags(text: string, toolName?: string): string[] {
  const tags = new Set<string>();
  if (toolName?.trim()) {
    tags.add(toolName.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '-'));
  }
  for (const [re, tag] of TAG_PATTERNS) {
    if (re.test(text)) tags.add(tag);
  }
  return Array.from(tags);
}

function normalizePriority(val: unknown): ObservationPriority {
  if (val === 'high' || val === 'medium' || val === 'low') return val;
  return 'medium';
}

function normalizeCategory(val: unknown): ObservationItem['category'] {
  const allowed = new Set([
    'fact',
    'decision',
    'preference',
    'lesson',
    'note',
    'source',
    'rule',
    'postmortem',
    'working',
    'task',
    'tool_result',
    'context',
  ]);
  return typeof val === 'string' && allowed.has(val)
    ? (val as ObservationItem['category'])
    : 'context';
}

function isLocalUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return (
      parsed.hostname === 'localhost' ||
      parsed.hostname === '127.0.0.1' ||
      parsed.hostname === '::1'
    );
  } catch {
    return false;
  }
}

function parseJsonObject(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : trimmed;
  try {
    const parsed = JSON.parse(candidate);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}
