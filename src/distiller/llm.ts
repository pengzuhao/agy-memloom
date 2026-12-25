import { isZeroTokenModeEnabled } from '../config.js';
import {
  MEMORY_TYPES,
  type DistillCandidate,
  type DistillContext,
  type Distiller,
  type MemoryType,
  type RawDocument,
  type VaultConfig,
} from '../types.js';
import { redactSecrets } from '../connectors/redact.js';
import {
  extractBilingualKeywords,
  extractHardAnchors,
  normalizeAnchors,
  normalizeKeywords,
} from '../vault/extract.js';
import { isValidIsoTimestamp } from '../vault/markdown.js';
import {
  HeuristicDistiller,
  detectChatter,
  inferCandidateScope,
} from './heuristic.js';

export interface LLMDistillerConfig {
  /** OpenAI-compatible base URL (e.g. `https://api.openai.com/v1`, `http://127.0.0.1:11434/v1`). */
  baseUrl?: string;
  /** Model identifier (e.g. `gpt-4o-mini`, `qwen2.5:7b`, `deepseek-chat`). */
  model?: string;
  /** Explicit API key (optional for local Ollama). */
  apiKey?: string;
  /** Environment variable holding the API key (e.g. `OPENAI_API_KEY`). */
  apiKeyEnv?: string;
  /** Request timeout in milliseconds (default 30000). */
  timeoutMs?: number;
  /** Fallback distiller invoked on any error (defaults to `HeuristicDistiller`). */
  fallback?: Distiller;
  /** Custom fetch implementation for testing or proxying. */
  fetchImpl?: typeof fetch;
  /** User-defined custom noise patterns from vault config `distiller.customNoisePatterns`. */
  customNoisePatterns?: readonly string[];
}

const VALID_TYPE_SET = new Set<string>(MEMORY_TYPES);

const SYSTEM_PROMPT = `You are a precision personal-memory distiller for an engineering knowledge base.
Given a conversation transcript or document, extract ONLY durable, reusable atomic memories:
- "rule": strict non-negotiable engineering rules or guardrails
- "postmortem": incident root-cause analyses and verified production fixes
- "decision": architecture/tool choices and their rationale
- "lesson": debugging insights, pitfalls, and workarounds
- "preference": user conventions, style rules, defaults, and explicit do/don't rules
- "fact": durable project paths, ports, endpoints, environment facts
- "working": short-term active context (7-14d TTL)

Scope classification policy:
- Actively judge whether each memory is cross-project reusable or genuinely project-hard-coupled.
- Prefer abstracting reusable problems, troubleshooting patterns, and personal habits into "global" to maximize cross-project reusability.
- Bind genuinely project-hard-coupled specifics (repo-specific code paths, architecture, database schemas, ports, domains, deployment or repo constraints) to "project:<name>".

Skip greetings, filler, transient status updates, and secrets.
Respond with strict JSON ONLY matching:
{
  "candidates": [
    {
      "title": "concise title (<=80 chars)",
      "content": "clear self-contained Markdown body",
      "summary": "one-sentence summary",
      "type": "rule|postmortem|decision|lesson|preference|fact|working",
      "scope": "global (for reusable habits, universal rules, and abstracted cross-project lessons) or project:<name> (for genuinely project-hard-coupled paths, schemas, ports, domains, or repo-specific constraints)",
      "tags": ["tag1", "tag2"],
      "keywords": ["5-8 bilingual Chinese/English trigger terms"],
      "anchors": ["exact error codes, CLI commands, config keys, or version preconditions"],
      "confidence": 0.0
    }
  ]
}`;

/**
 * Optional OpenAI-compatible LLM distiller (works with OpenAI, Ollama, Gemini
 * OpenAI-compat, and DeepSeek) with automatic safe fallback to HeuristicDistiller.
 */
export class LLMDistiller implements Distiller {
  readonly name = 'llm';

  private readonly baseUrl: string;
  private readonly model: string;
  private readonly apiKey?: string;
  private readonly apiKeyEnv?: string;
  private readonly timeoutMs: number;
  private readonly fallback: Distiller;
  private readonly fetchImpl: typeof fetch;
  private readonly customNoisePatterns: string[];

  constructor(config: LLMDistillerConfig = {}) {
    this.baseUrl = (config.baseUrl ?? 'https://api.openai.com/v1').replace(
      /\/+$/,
      ''
    );
    this.model = config.model ?? 'gpt-4o-mini';
    this.apiKey = config.apiKey;
    this.apiKeyEnv = config.apiKeyEnv ?? 'OPENAI_API_KEY';
    this.timeoutMs = config.timeoutMs ?? 30_000;
    this.customNoisePatterns = Array.isArray(config.customNoisePatterns)
      ? config.customNoisePatterns.filter(
          (p): p is string => typeof p === 'string' && p.trim().length > 0
        )
      : [];
    this.fallback =
      config.fallback ??
      new HeuristicDistiller(
        this.customNoisePatterns.length > 0
          ? { customNoisePatterns: this.customNoisePatterns }
          : undefined
      );
    this.fetchImpl = config.fetchImpl ?? globalThis.fetch;
  }

  async distill(
    doc: RawDocument,
    context?: DistillContext & { customNoisePatterns?: readonly string[] }
  ): Promise<DistillCandidate[]> {
    const effectiveNoisePatterns = [
      ...this.customNoisePatterns,
      ...(context?.customNoisePatterns ?? []),
    ];
    const fallbackContext =
      effectiveNoisePatterns.length > 0
        ? { ...context, customNoisePatterns: effectiveNoisePatterns }
        : context;

    // Hard zero-token kill switch: never issue any LLM HTTP call when enabled.
    if (isZeroTokenModeEnabled()) {
      return this.fallback.distill(doc, fallbackContext);
    }

    const resolvedKey =
      this.apiKey ?? (this.apiKeyEnv ? process.env[this.apiKeyEnv] : undefined);
    const isLocalEndpoint = isLocalUrl(this.baseUrl);

    if (!resolvedKey && !isLocalEndpoint) {
      return this.fallback.distill(doc, fallbackContext);
    }

    if (typeof this.fetchImpl !== 'function') {
      return this.fallback.distill(doc, fallbackContext);
    }

    const scope = doc.scope?.trim() || context?.defaultScope?.trim() || 'global';
    const maxCandidates = context?.maxCandidates ?? 8;
    const minConfidence = context?.minConfidence ?? 0.5;
    const safeInput = redactSecrets(doc.content).slice(0, 14_000);

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    try {
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
      };
      if (resolvedKey) {
        headers.Authorization = `Bearer ${resolvedKey}`;
      }

      const response = await this.fetchImpl(
        `${this.baseUrl}/chat/completions`,
        {
          method: 'POST',
          headers,
          signal: controller.signal,
          body: JSON.stringify({
            model: this.model,
            temperature: 0.1,
            response_format: { type: 'json_object' },
            messages: [
              { role: 'system', content: SYSTEM_PROMPT },
              {
                role: 'user',
                content: `Title: ${redactSecrets(doc.title)}\nConnector: ${doc.connector}\nDefault Scope: ${scope}\nMax Candidates: ${maxCandidates}\n\nDocument:\n${safeInput}`,
              },
            ],
          }),
        }
      );

      if (!response.ok) {
        return this.fallback.distill(doc, fallbackContext);
      }

      const json = (await response.json()) as {
        choices?: Array<{ message?: { content?: string } }>;
      };
      const rawContent = json?.choices?.[0]?.message?.content;
      if (typeof rawContent !== 'string' || !rawContent.trim()) {
        return this.fallback.distill(doc, fallbackContext);
      }

      const parsed = parseJsonPayload(rawContent);
      if (!parsed || !Array.isArray(parsed.candidates)) {
        return this.fallback.distill(doc, fallbackContext);
      }

      const ingestedAt = new Date().toISOString();
      const sourceRef = doc.url ?? doc.path ?? doc.externalId;
      const results: DistillCandidate[] = [];

      for (const item of parsed.candidates) {
        if (!item || typeof item !== 'object') continue;
        const rec = item as Record<string, unknown>;
        const rawTitle = typeof rec.title === 'string' ? rec.title.trim() : '';
        const rawBody = typeof rec.content === 'string' ? rec.content.trim() : '';
        if (!rawTitle || !rawBody) continue;

        const rawType = typeof rec.type === 'string' ? rec.type.trim() : 'note';
        const type: MemoryType = VALID_TYPE_SET.has(rawType)
          ? (rawType as MemoryType)
          : 'note';

        const confidenceNum = Number(rec.confidence);
        const confidence = Number.isFinite(confidenceNum)
          ? Math.max(0, Math.min(1, Math.round(confidenceNum * 100) / 100))
          : 0.75;

        if (confidence < minConfidence) continue;

        const tags = Array.isArray(rec.tags)
          ? rec.tags
              .filter((t): t is string => typeof t === 'string' && Boolean(t.trim()))
              .map((t) => t.trim().toLowerCase())
          : [];

        const safeTitle = redactSecrets(rawTitle).slice(0, 96);
        const safeBody = redactSecrets(rawBody);

        if (
          effectiveNoisePatterns.length > 0 &&
          detectChatter(safeTitle, safeBody, undefined, {
            customNoisePatterns: effectiveNoisePatterns,
          }).isChatter
        ) {
          continue;
        }

        const rawScope =
          typeof rec.scope === 'string' ? rec.scope.trim() : '';
        const itemScope = rawScope
          ? rawScope
          : inferCandidateScope(type, `${safeTitle}\n${safeBody}`, doc, scope);

        const summary =
          typeof rec.summary === 'string' && rec.summary.trim()
            ? redactSecrets(rec.summary.trim())
            : undefined;

        const mergedTags = Array.from(new Set([type, doc.connector, ...tags]));

        const rawKeywords = Array.isArray(rec.keywords)
          ? rec.keywords
              .filter((k): k is string => typeof k === 'string' && Boolean(k.trim()))
              .map((k) => redactSecrets(k))
          : [];
        const rawAliases = Array.isArray(rec.aliases)
          ? rec.aliases
              .filter((k): k is string => typeof k === 'string' && Boolean(k.trim()))
              .map((k) => redactSecrets(k))
          : [];
        const parsedKeywords = normalizeKeywords(rawKeywords, rawAliases);
        const keywords =
          parsedKeywords.length > 0
            ? parsedKeywords
            : extractBilingualKeywords(safeTitle, safeBody, mergedTags);

        const rawAnchors = Array.isArray(rec.anchors)
          ? rec.anchors
              .filter((a): a is string => typeof a === 'string' && Boolean(a.trim()))
              .map((a) => redactSecrets(a))
          : [];
        const parsedAnchors = normalizeAnchors(rawAnchors);
        const anchors =
          parsedAnchors.length > 0
            ? parsedAnchors
            : extractHardAnchors(safeTitle, safeBody);

        const pinned = rec.pinned === true ? true : undefined;
        const verified = rec.verified === true ? true : undefined;
        const ttlDays =
          typeof rec.ttlDays === 'number' &&
          Number.isFinite(rec.ttlDays) &&
          rec.ttlDays > 0
            ? rec.ttlDays
            : undefined;
        const expiresAt = isValidIsoTimestamp(rec.expiresAt)
          ? rec.expiresAt.trim()
          : undefined;

        results.push({
          title: safeTitle,
          content: safeBody,
          ...(summary ? { summary } : {}),
          type,
          scope: itemScope,
          tags: mergedTags,
          ...(keywords.length > 0 ? { keywords } : {}),
          ...(anchors.length > 0 ? { anchors } : {}),
          ...(pinned ? { pinned } : {}),
          ...(verified ? { verified } : {}),
          ...(ttlDays !== undefined ? { ttlDays } : {}),
          ...(expiresAt ? { expiresAt } : {}),
          confidence,
          source: {
            connector: doc.connector,
            ref: sourceRef,
            title: doc.title,
            ingestedAt,
          },
          suggestedAction: 'create',
          trustLevel: verified ? 'verified' : 'auto',
        });

        if (results.length >= maxCandidates) {
          break;
        }
      }

      return results;
    } catch {
      return this.fallback.distill(doc, fallbackContext);
    } finally {
      clearTimeout(timer);
    }
  }
}

/** Construct the appropriate Distiller from VaultConfig['distiller']. */
export function createDistillerFromConfig(
  config?: VaultConfig['distiller'] & {
    customNoisePatterns?: readonly string[];
  }
): Distiller {
  const customNoisePatterns = config?.customNoisePatterns;
  if (isZeroTokenModeEnabled() || !config || config.provider === 'heuristic') {
    return new HeuristicDistiller(
      customNoisePatterns?.length ? { customNoisePatterns } : undefined
    );
  }
  const defaultBaseUrl =
    config.provider === 'ollama'
      ? 'http://127.0.0.1:11434/v1'
      : 'https://api.openai.com/v1';
  const defaultModel =
    config.provider === 'ollama' ? 'qwen2.5:7b' : 'gpt-4o-mini';

  return new LLMDistiller({
    baseUrl: config.baseUrl ?? defaultBaseUrl,
    model: config.model ?? defaultModel,
    apiKeyEnv: config.apiKeyEnv ?? 'OPENAI_API_KEY',
    ...(customNoisePatterns?.length ? { customNoisePatterns } : {}),
  });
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

function parseJsonPayload(
  raw: string
): { candidates?: unknown[] } | null {
  const trimmed = raw.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidateJson = fenced ? fenced[1].trim() : trimmed;
  try {
    const parsed = JSON.parse(candidateJson);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as { candidates?: unknown[] };
    }
  } catch {
    return null;
  }
  return null;
}
