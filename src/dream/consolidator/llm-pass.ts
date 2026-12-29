import { isZeroTokenModeEnabled } from '../../config.js';
import type {
  DreamAction,
  DreamLLMConfig,
  MemoryEntry,
  MemoryType,
} from '../../types.js';
import { orderOlderNewer } from './conflict.js';
import { pairKey } from './dedup.js';
import type {
  ConflictCandidate,
  DuplicateCandidate,
  LlmConsolidationResult,
} from './types.js';

function isLocalEndpoint(url: string): boolean {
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

/**
 * Optional deep semantic LLM consolidation pass for Stage 2 Agent Dream.
 * Gracefully degrades to deterministic results on any network/auth/parse error.
 */
export async function runOptionalLlmConsolidationPass(
  activeMemories: MemoryEntry[],
  llmConfig: DreamLLMConfig,
  existingPairKeys: Set<string>,
  fetchImpl: typeof fetch
): Promise<LlmConsolidationResult> {
  const provider = llmConfig.provider ?? 'openai';
  const defaultBaseUrl =
    provider === 'ollama'
      ? 'http://127.0.0.1:11434/v1'
      : provider === 'gemini'
        ? 'https://generativelanguage.googleapis.com/v1beta/openai'
        : 'https://api.openai.com/v1';
  const baseUrl = (llmConfig.baseUrl ?? defaultBaseUrl).replace(/\/+$/, '');
  const model =
    llmConfig.model ??
    (provider === 'ollama'
      ? 'qwen2.5:7b'
      : provider === 'gemini'
        ? 'gemini-4-hydrogen'
        : 'gpt-4o-mini');
  const apiKeyEnv =
    llmConfig.apiKeyEnv ??
    (provider === 'gemini' ? 'GEMINI_API_KEY' : 'OPENAI_API_KEY');
  const resolvedKey =
    llmConfig.apiKey ?? (apiKeyEnv ? process.env[apiKeyEnv] : undefined);

  if (isZeroTokenModeEnabled()) {
    return {
      enhanced: false,
      model,
      error:
        'Blocked: MEMLOOM_ZERO_TOKEN_MODE is active (0-token kill switch disables LLM consolidation pass).',
      duplicates: [],
      conflicts: [],
      suggestions: [],
    };
  }

  if (activeMemories.length === 0) {
    return {
      enhanced: false,
      model,
      duplicates: [],
      conflicts: [],
      suggestions: [],
    };
  }

  if (!resolvedKey && !isLocalEndpoint(baseUrl)) {
    return {
      enhanced: false,
      model,
      error: `Missing API key (${apiKeyEnv})`,
      duplicates: [],
      conflicts: [],
      suggestions: [],
    };
  }
  if (typeof fetchImpl !== 'function') {
    return {
      enhanced: false,
      model,
      error: 'Fetch API unavailable',
      duplicates: [],
      conflicts: [],
      suggestions: [],
    };
  }

  const timeoutMs = llmConfig.timeoutMs ?? 20_000;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    // Send up to 40 most recently updated active memories grouped by scope
    const recentActive = [...activeMemories]
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .slice(0, 40);

    const memoriesByScope: Record<
      string,
      Array<{
        id: string;
        type: MemoryType;
        title: string;
        summary: string;
        updatedAt: string;
      }>
    > = {};

    for (const m of recentActive) {
      const scopeKey = m.scope || 'global';
      const bucket = memoriesByScope[scopeKey] ?? [];
      bucket.push({
        id: m.id,
        type: m.type,
        title: m.title,
        summary: (m.summary?.trim() || m.content.trim()).slice(0, 220),
        updatedAt: m.updatedAt,
      });
      memoriesByScope[scopeKey] = bucket;
    }

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    };
    if (resolvedKey) {
      headers.Authorization = `Bearer ${resolvedKey}`;
    }

    const systemPrompt =
      'You are a deep semantic memory consolidation engine. Inspect active memories grouped by scope and identify:\n' +
      '1. "duplicates": deep semantic duplicates (different phrasing expressing the same fact/preference/decision).\n' +
      '2. "conflicts": deep semantic contradictions or incompatible choices in the same scope even WITHOUT explicit reversal keywords (e.g. "Use Redis for job queue" vs "Use Kafka for job queue").\n' +
      'Return strict JSON ONLY matching:\n' +
      '{"duplicates":[{"targetId":"id1","duplicateId":"id2","reason":"concise reason"}],"conflicts":[{"olderId":"id1","newerId":"id2","reason":"concise reason"}]}\n' +
      'Use ONLY exact memory IDs from the input. Return empty arrays if none found.';
    const userPrompt = JSON.stringify({ memoriesByScope });

    const response = await fetchImpl(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers,
      signal: controller.signal,
      body: JSON.stringify({
        model,
        temperature: 0.1,
        response_format: { type: 'json_object' },
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userPrompt },
        ],
      }),
    });

    if (!response.ok) {
      return {
        enhanced: false,
        model,
        error: `LLM request failed (HTTP ${response.status})`,
        duplicates: [],
        conflicts: [],
        suggestions: [],
      };
    }

    const payload = (await response.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
      usage?: {
        prompt_tokens?: number;
        completion_tokens?: number;
        total_tokens?: number;
      };
    };
    const rawText = payload?.choices?.[0]?.message?.content;
    if (typeof rawText !== 'string' || !rawText.trim()) {
      return {
        enhanced: false,
        model,
        error: 'Empty LLM response',
        duplicates: [],
        conflicts: [],
        suggestions: [],
      };
    }

    const estimatedInputTokens =
      typeof payload.usage?.prompt_tokens === 'number' &&
      Number.isFinite(payload.usage.prompt_tokens) &&
      payload.usage.prompt_tokens >= 0
        ? Math.floor(payload.usage.prompt_tokens)
        : Math.ceil((systemPrompt.length + userPrompt.length) / 3);
    const estimatedOutputTokens =
      typeof payload.usage?.completion_tokens === 'number' &&
      Number.isFinite(payload.usage.completion_tokens) &&
      payload.usage.completion_tokens >= 0
        ? Math.floor(payload.usage.completion_tokens)
        : Math.ceil(rawText.length / 3);

    const fenced = rawText.trim().match(/```(?:json)?\s*([\s\S]*?)```/i);
    const parsedRaw = JSON.parse(
      fenced ? fenced[1].trim() : rawText.trim()
    ) as unknown;

    if (!parsedRaw || typeof parsedRaw !== 'object' || Array.isArray(parsedRaw)) {
      return {
        enhanced: false,
        model,
        error: 'Malformed LLM JSON payload',
        duplicates: [],
        conflicts: [],
        suggestions: [],
      };
    }

    const parsed = parsedRaw as {
      duplicates?: Array<{
        targetId?: unknown;
        duplicateId?: unknown;
        reason?: unknown;
      }>;
      conflicts?: Array<{
        olderId?: unknown;
        newerId?: unknown;
        reason?: unknown;
      }>;
      suggestions?: Array<{ memoryIds?: unknown; description?: unknown }>;
    };

    const activeById = new Map<string, MemoryEntry>(
      activeMemories.map((m) => [m.id, m])
    );
    const seenPairs = new Set<string>(existingPairKeys);

    const llmDuplicates: DuplicateCandidate[] = [];
    if (Array.isArray(parsed.duplicates)) {
      for (const item of parsed.duplicates.slice(0, 15)) {
        if (!item || typeof item !== 'object') continue;
        const targetId =
          typeof item.targetId === 'string' ? item.targetId.trim() : '';
        const duplicateId =
          typeof item.duplicateId === 'string' ? item.duplicateId.trim() : '';
        if (!targetId || !duplicateId || targetId === duplicateId) continue;

        const targetEntry = activeById.get(targetId);
        const duplicateEntry = activeById.get(duplicateId);
        if (!targetEntry || !duplicateEntry) continue;

        const key = pairKey(targetId, duplicateId);
        if (seenPairs.has(key)) continue;
        seenPairs.add(key);

        const reason =
          typeof item.reason === 'string' && item.reason.trim()
            ? item.reason.trim()
            : `Deep semantic duplicate detected by ${model}`;

        llmDuplicates.push({
          target: targetEntry,
          duplicate: duplicateEntry,
          similarity: 0.9,
          reason,
          source: 'llm',
        });
      }
    }

    const llmConflicts: ConflictCandidate[] = [];
    if (Array.isArray(parsed.conflicts)) {
      for (const item of parsed.conflicts.slice(0, 15)) {
        if (!item || typeof item !== 'object') continue;
        const olderId =
          typeof item.olderId === 'string' ? item.olderId.trim() : '';
        const newerId =
          typeof item.newerId === 'string' ? item.newerId.trim() : '';
        if (!olderId || !newerId || olderId === newerId) continue;

        const olderEntry = activeById.get(olderId);
        const newerEntry = activeById.get(newerId);
        if (!olderEntry || !newerEntry) continue;

        const key = pairKey(olderId, newerId);
        if (seenPairs.has(key)) continue;
        seenPairs.add(key);

        const ordered = orderOlderNewer(olderEntry, newerEntry);
        const reason =
          typeof item.reason === 'string' && item.reason.trim()
            ? item.reason.trim()
            : `Deep semantic conflict detected by ${model} between "${ordered.older.title}" and "${ordered.newer.title}"`;

        llmConflicts.push({
          older: ordered.older,
          newer: ordered.newer,
          similarity: 0.85,
          reason,
          source: 'llm',
        });
      }
    }

    const llmSuggestions: DreamAction[] = [];
    if (Array.isArray(parsed.suggestions)) {
      for (const item of parsed.suggestions.slice(0, 10)) {
        if (!item || typeof item !== 'object') continue;
        const desc =
          typeof item.description === 'string' ? item.description.trim() : '';
        if (!desc) continue;
        const rawIds = Array.isArray(item.memoryIds) ? item.memoryIds : [];
        const ids = rawIds.filter(
          (id): id is string => typeof id === 'string' && activeById.has(id)
        );
        if (rawIds.length > 0 && ids.length === 0) continue;
        llmSuggestions.push({
          type: 'llm_consolidate',
          applied: false,
          memoryIds: ids,
          description: desc,
          details: { model, provider },
        });
      }
    }

    return {
      enhanced: true,
      model,
      duplicates: llmDuplicates,
      conflicts: llmConflicts,
      suggestions: llmSuggestions,
      estimatedInputTokens,
      estimatedOutputTokens,
    };
  } catch (err: unknown) {
    // Graceful deterministic fallback on any LLM / network / timeout / parse error
    const msg =
      err instanceof Error
        ? err.name === 'AbortError'
          ? `LLM request timed out after ${timeoutMs}ms`
          : err.message
        : String(err);
    return {
      enhanced: false,
      model,
      error: msg.slice(0, 160),
      duplicates: [],
      conflicts: [],
      suggestions: [],
    };
  } finally {
    clearTimeout(timer);
  }
}
