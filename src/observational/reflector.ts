import { isZeroTokenModeEnabled } from '../config.js';
import type {
  ObservationItem,
  ObservationalConfig,
} from '../types.js';
import { redactSecrets } from '../connectors/redact.js';
import { estimateTokens } from './token-counter.js';

export interface ReflectorOptions {
  llm?: ObservationalConfig['llm'];
  /** Target maximum token budget for the condensed reflection summary (default 600). */
  maxSummaryTokens?: number;
  /** Number of most recent high/medium observations to retain verbatim after reflection (default 2). */
  retainTailCount?: number;
  /** Custom fetch implementation for tests. */
  fetchImpl?: typeof fetch;
}

export interface ReflectionOutput {
  reflectionSummary: string;
  retainedObservations: ObservationItem[];
}

const REFLECTOR_SYSTEM_PROMPT = `You are an Observational Memory Reflector.
Condense the existing reflection summary and chronological observations into a tighter, structured Markdown summary.
Keep critical decisions, user preferences, root causes/fixes, and current state. Merge duplicates and drop stale or low-priority tool noise.
Return strict JSON ONLY:
{
  "reflectionSummary": "concise bulleted Markdown summary"
}`;

/**
 * Condenses accumulated `ObservationItem`s into a tighter `reflectionSummary`
 * once `observationTokens` exceeds `reflectThresholdTokens`.
 *
 * Zero-API-key heuristic condensation by default, with optional OpenAI-compatible
 * or Ollama LLM mode and graceful fallback.
 */
export class Reflector {
  private readonly llm?: ObservationalConfig['llm'];
  private readonly maxSummaryTokens: number;
  private readonly retainTailCount: number;
  private readonly fetchImpl: typeof fetch;

  constructor(options: ReflectorOptions = {}) {
    this.llm = options.llm;
    const rawMaxTokens = options.maxSummaryTokens;
    this.maxSummaryTokens =
      typeof rawMaxTokens === 'number' && Number.isFinite(rawMaxTokens)
        ? Math.max(40, Math.floor(rawMaxTokens))
        : 600;
    const rawRetain = options.retainTailCount;
    this.retainTailCount =
      typeof rawRetain === 'number' && Number.isFinite(rawRetain)
        ? Math.max(0, Math.floor(rawRetain))
        : 2;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
  }

  async reflect(
    existingReflection: string,
    observations: ObservationItem[]
  ): Promise<ReflectionOutput> {
    if (observations.length === 0) {
      return {
        reflectionSummary: existingReflection,
        retainedObservations: [],
      };
    }

    // Keep the most recent non-low tail observations as the start of the post-reflection append log
    const retainCount = Math.min(
      this.retainTailCount,
      Math.max(0, observations.length - 1)
    );
    const toCondense = observations.slice(0, observations.length - retainCount);
    const retainedObservations = observations.slice(
      observations.length - retainCount
    );

    if (this.shouldUseLlm()) {
      const llmSummary = await this.reflectWithLlm(
        existingReflection,
        toCondense
      );
      if (llmSummary) {
        return {
          reflectionSummary: llmSummary,
          retainedObservations,
        };
      }
    }

    const reflectionSummary = this.reflectHeuristic(
      existingReflection,
      toCondense
    );
    return {
      reflectionSummary,
      retainedObservations,
    };
  }

  reflectHeuristic(
    existingReflection: string,
    observations: ObservationItem[]
  ): string {
    const highItems: string[] = [];
    const mediumItems: string[] = [];
    const seen = new Set<string>();

    const addUnique = (target: string[], rawLine: string) => {
      const safe = redactSecrets(rawLine).replace(/\s+/g, ' ').trim();
      if (!safe) return;
      const fp = normalizeKey(safe);
      if (seen.has(fp)) return;
      seen.add(fp);
      target.push(safe);
    };

    // Preserve previous reflection bullets in their original priority bucket (never promote medium -> high)
    let activeSection: 'high' | 'medium' = 'high';
    for (const rawLine of existingReflection.split('\n')) {
      const trimmed = rawLine.trim();
      if (!trimmed) continue;
      if (trimmed.startsWith('###')) {
        if (/session context|outcomes|context/i.test(trimmed)) {
          activeSection = 'medium';
        } else {
          activeSection = 'high';
        }
        continue;
      }
      const bullet = trimmed.replace(/^[-*]\s+/, '').trim();
      if (!bullet) continue;
      addUnique(activeSection === 'high' ? highItems : mediumItems, bullet);
    }

    // Fold high and medium priority observations; drop low-priority noise unless nothing else exists
    for (const obs of observations) {
      const dateTag = obs.timestamp.slice(0, 10);
      const line = `[${dateTag}] ${obs.summary}`;
      if (obs.priority === 'high') {
        addUnique(highItems, line);
      } else if (obs.priority === 'medium') {
        addUnique(mediumItems, line);
      }
    }

    if (highItems.length === 0 && mediumItems.length === 0) {
      for (const obs of observations.slice(-3)) {
        addUnique(mediumItems, `[${obs.timestamp.slice(0, 10)}] ${obs.summary}`);
      }
    }

    // Assemble compact Markdown within maxSummaryTokens budget (prioritizing high items)
    const sections: string[] = [];
    let budgetRemaining = this.maxSummaryTokens;

    const pushSection = (heading: string, items: string[]) => {
      if (items.length === 0 || budgetRemaining <= 12) return;
      const chosen: string[] = [];
      budgetRemaining -= estimateTokens(heading) + 2;
      for (const item of items) {
        const bullet = `- ${item}`;
        const cost = estimateTokens(bullet) + 1;
        if (cost <= budgetRemaining || chosen.length === 0) {
          chosen.push(bullet);
          budgetRemaining -= cost;
        }
        if (budgetRemaining <= 8) break;
      }
      if (chosen.length > 0) {
        sections.push(`${heading}\n${chosen.join('\n')}`);
      }
    };

    pushSection('### Key Decisions, Rules & Lessons', highItems);
    pushSection('### Session Context & Outcomes', mediumItems);

    return sections.join('\n\n').trim();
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

  private async reflectWithLlm(
    existingReflection: string,
    observations: ObservationItem[]
  ): Promise<string | null> {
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

    const obsText = observations
      .map(
        (o) =>
          `- [${o.timestamp.slice(0, 16)}] [${o.priority.toUpperCase()}] ${redactSecrets(o.summary)}`
      )
      .join('\n')
      .slice(0, 12_000);
    const boundedExisting = redactSecrets(existingReflection || '(none)').slice(
      0,
      4_000
    );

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
            { role: 'system', content: REFLECTOR_SYSTEM_PROMPT },
            {
              role: 'user',
              content: `Existing Reflection:\n${boundedExisting}\n\nNew Observations:\n${obsText}`,
            },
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
      const summary =
        typeof parsed?.reflectionSummary === 'string'
          ? trimSummaryToTokenBudget(
              redactSecrets(parsed.reflectionSummary.trim()),
              this.maxSummaryTokens
            )
          : '';
      return summary || null;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }
}

function trimSummaryToTokenBudget(text: string, maxTokens: number): string {
  if (!text || estimateTokens(text) <= maxTokens) {
    return text;
  }
  const lines = text.split('\n');
  const kept: string[] = [];
  let used = 0;
  for (const line of lines) {
    const cost = estimateTokens(line) + 1;
    if (used + cost <= maxTokens || kept.length === 0) {
      kept.push(line);
      used += cost;
    } else {
      break;
    }
  }
  const joined = kept.join('\n').trim();
  if (estimateTokens(joined) <= maxTokens) {
    return joined;
  }
  let lo = 1;
  let hi = joined.length;
  let best = joined.slice(0, 1);
  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2);
    const candidate = `${joined.slice(0, mid).trimEnd()}...`;
    if (estimateTokens(candidate) <= maxTokens) {
      best = candidate;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return best;
}

function normalizeKey(text: string): string {
  return text
    .replace(/^\[\d{4}-\d{2}-\d{2}\]\s*/, '')
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff]+/g, ' ')
    .trim()
    .slice(0, 96);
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
