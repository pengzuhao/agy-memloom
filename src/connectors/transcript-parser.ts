import { redactSecretsWithReport, sanitizeRawDump } from './redact.js';

export interface ParsedTurn {
  role: 'user' | 'assistant';
  text: string;
  timestamp?: string;
}

export interface ParsedConversation {
  turns: ParsedTurn[];
  title?: string;
  sessionId?: string;
  cwd?: string;
  malformedLines: number;
  skippedToolItems: number;
  redactedCount: number;
  startedAt?: string;
  endedAt?: string;
}

const IGNORED_ROLES = new Set([
  'tool',
  'tool_result',
  'tool_use',
  'function',
  'system',
  'developer',
]);

const IGNORED_EVENT_TYPES = new Set([
  'generic',
  'tool_use',
  'tool_result',
  'tool_call',
  'tool_calls',
  'tool_response',
  'function_call',
  'function_response',
  'system',
  'progress',
  'file-history-snapshot',
  'queue-operation',
  'heartbeat',
  'metadata',
  'checkpoint',
  'ephemeral',
  'user_settings_change',
]);

function normalizeRole(value: unknown): 'user' | 'assistant' | null {
  if (typeof value !== 'string') return null;
  const lower = value.trim().toLowerCase();
  if (IGNORED_ROLES.has(lower)) return null;
  if (lower === 'user' || lower === 'human') return 'user';
  if (
    lower === 'assistant' ||
    lower === 'model' ||
    lower === 'ai' ||
    lower === 'claude' ||
    lower === 'agent' ||
    lower === 'cursor'
  ) {
    return 'assistant';
  }
  return null;
}

function extractTextFromContent(
  content: unknown,
  counters: { skippedToolItems: number }
): string {
  if (typeof content === 'string') {
    return content;
  }

  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const item of content) {
      if (typeof item === 'string') {
        parts.push(item);
        continue;
      }
      if (!item || typeof item !== 'object') continue;
      const rec = item as Record<string, unknown>;
      const partType =
        typeof rec.type === 'string' ? rec.type.trim().toLowerCase() : '';

      if (
        partType === 'tool_use' ||
        partType === 'tool_result' ||
        partType === 'tool_call' ||
        partType === 'tool_response' ||
        partType === 'image' ||
        partType === 'image_url' ||
        partType === 'file' ||
        partType === 'binary' ||
        rec.functionCall !== undefined ||
        rec.functionResponse !== undefined ||
        rec.inlineData !== undefined
      ) {
        counters.skippedToolItems += 1;
        continue;
      }

      if (partType === 'thinking' || rec.thought === true) {
        continue;
      }

      if (typeof rec.text === 'string' && rec.text.trim()) {
        parts.push(rec.text);
      } else if (typeof rec.content === 'string' && rec.content.trim()) {
        parts.push(rec.content);
      } else if (typeof rec.value === 'string' && rec.value.trim()) {
        parts.push(rec.value);
      }
    }
    return parts.join('\n').trim();
  }

  if (content && typeof content === 'object') {
    const rec = content as Record<string, unknown>;
    if (typeof rec.text === 'string') return rec.text;
    if (rec.parts !== undefined) {
      return extractTextFromContent(rec.parts, counters);
    }
    if (rec.content !== undefined) {
      return extractTextFromContent(rec.content, counters);
    }
  }

  return '';
}

function extractTimestamp(record: Record<string, unknown>): string | undefined {
  for (const key of ['timestamp', 'createdAt', 'created_at', 'time', 'ts']) {
    const val = record[key];
    if (typeof val === 'string' && val.trim()) {
      return val.trim();
    }
    if (typeof val === 'number' && Number.isFinite(val)) {
      const ms = val > 1e12 ? val : val * 1000;
      const d = new Date(ms);
      if (!Number.isNaN(d.getTime())) return d.toISOString();
    }
  }
  return undefined;
}

function extractRecordTurn(
  rawRecord: unknown,
  counters: { skippedToolItems: number }
): {
  turn?: ParsedTurn;
  title?: string;
  sessionId?: string;
  cwd?: string;
} {
  if (!rawRecord || typeof rawRecord !== 'object' || Array.isArray(rawRecord)) {
    return {};
  }
  const rec = rawRecord as Record<string, unknown>;
  const eventType =
    typeof rec.type === 'string' ? rec.type.trim().toLowerCase() : '';

  const sessionId =
    typeof rec.sessionId === 'string'
      ? rec.sessionId
      : typeof rec.session_id === 'string'
        ? rec.session_id
        : typeof rec.conversationId === 'string'
          ? rec.conversationId
          : undefined;
  const cwd = typeof rec.cwd === 'string' ? rec.cwd : undefined;

  if (eventType === 'summary' && typeof rec.summary === 'string' && rec.summary.trim()) {
    return { title: rec.summary.trim(), sessionId, cwd };
  }

  if (IGNORED_EVENT_TYPES.has(eventType)) {
    counters.skippedToolItems += 1;
    return { sessionId, cwd };
  }

  const source =
    typeof rec.source === 'string' ? rec.source.trim().toLowerCase() : '';

  // Handle nested message wrapper (Claude Code, Antigravity event logs, etc.)
  const nestedMessage =
    rec.message && typeof rec.message === 'object' && !Array.isArray(rec.message)
      ? (rec.message as Record<string, unknown>)
      : rec.payload && typeof rec.payload === 'object' && !Array.isArray(rec.payload)
        ? (rec.payload as Record<string, unknown>)
        : undefined;

  // Real Antigravity transcript.jsonl uses `type: "USER_INPUT"` / `source: "USER_EXPLICIT"`
  // and `type: "PLANNER_RESPONSE"` (with string `content` for assistant text turns; tool-call
  // lines have `tool_calls` and no `content`).
  let role: 'user' | 'assistant' | null = null;
  const isAntigravityUser =
    eventType === 'user_input' || source === 'user_explicit';
  const isAntigravityAssistant = eventType === 'planner_response';

  if (isAntigravityUser) {
    role = 'user';
  } else if (isAntigravityAssistant) {
    role = 'assistant';
  } else {
    role =
      normalizeRole(rec.role) ??
      normalizeRole(rec.author) ??
      normalizeRole(rec.sender) ??
      normalizeRole(nestedMessage?.role) ??
      normalizeRole(nestedMessage?.author) ??
      normalizeRole(eventType);
  }

  if (!role) {
    return { sessionId, cwd };
  }

  // Tool-calling PLANNER_RESPONSE lines without text content are skipped cleanly
  if (
    isAntigravityAssistant &&
    (typeof rec.content !== 'string' || !rec.content.trim()) &&
    Array.isArray(rec.tool_calls)
  ) {
    counters.skippedToolItems += 1;
    return { sessionId, cwd };
  }

  const rawContent =
    nestedMessage?.content ??
    nestedMessage?.parts ??
    nestedMessage?.text ??
    rec.content ??
    rec.parts ??
    rec.text ??
    rec.message;

  let extracted = extractTextFromContent(rawContent, counters).trim();
  if (!extracted) {
    return { sessionId, cwd };
  }

  // Strip Antigravity XML metadata envelopes (<ADDITIONAL_METADATA>, <USER_SETTINGS_CHANGE>, etc.)
  // and extract the clean inner <USER_REQUEST> text when present.
  if (
    isAntigravityUser ||
    extracted.includes('<USER_REQUEST>') ||
    extracted.includes('<ADDITIONAL_METADATA>') ||
    extracted.includes('<USER_SETTINGS_CHANGE>')
  ) {
    extracted = stripAntigravityUserEnvelope(extracted);
    if (!extracted) {
      return { sessionId, cwd };
    }
  }

  // Skip raw tool dump envelopes that slipped into string content
  if (
    extracted.startsWith('<tool_result') ||
    extracted.startsWith('<function_response')
  ) {
    counters.skippedToolItems += 1;
    return { sessionId, cwd };
  }

  const timestamp =
    extractTimestamp(rec) ??
    (nestedMessage ? extractTimestamp(nestedMessage) : undefined);

  return {
    turn: {
      role,
      text: extracted,
      ...(timestamp ? { timestamp } : {}),
    },
    ...(typeof rec.title === 'string' && rec.title.trim()
      ? { title: rec.title.trim() }
      : {}),
    sessionId,
    cwd,
  };
}

/**
 * Parse a JSONL transcript (Antigravity, Claude Code, or generic `{role, content}` JSONL),
 * skipping malformed lines and raw tool dumps, and redacting secrets immediately.
 */
export function parseJsonlConversation(
  rawText: string,
  options?: { maxTurnChars?: number }
): ParsedConversation {
  const maxTurnChars = options?.maxTurnChars ?? 3500;
  const lines = rawText.replace(/\r\n/g, '\n').split('\n');
  const turns: ParsedTurn[] = [];
  const counters = { skippedToolItems: 0 };

  let malformedLines = 0;
  let redactedCount = 0;
  let title: string | undefined;
  let sessionId: string | undefined;
  let cwd: string | undefined;
  let startedAt: string | undefined;
  let endedAt: string | undefined;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      malformedLines += 1;
      continue;
    }

    const extracted = extractRecordTurn(parsed, counters);
    if (!title && extracted.title) {
      const redactedTitle = redactSecretsWithReport(extracted.title);
      title = redactedTitle.text;
      redactedCount += redactedTitle.redactedCount;
    }
    if (!sessionId && extracted.sessionId) {
      sessionId = extracted.sessionId;
    }
    if (!cwd && extracted.cwd) {
      cwd = extracted.cwd;
    }

    if (extracted.turn) {
      const sanitized = sanitizeRawDump(extracted.turn.text, maxTurnChars);
      const redacted = redactSecretsWithReport(sanitized);
      redactedCount += redacted.redactedCount;

      if (redacted.text.trim()) {
        turns.push({
          role: extracted.turn.role,
          text: redacted.text.trim(),
          ...(extracted.turn.timestamp
            ? { timestamp: extracted.turn.timestamp }
            : {}),
        });
        if (extracted.turn.timestamp) {
          if (!startedAt) startedAt = extracted.turn.timestamp;
          endedAt = extracted.turn.timestamp;
        }
      }
    }
  }

  return {
    turns,
    ...(title ? { title } : {}),
    ...(sessionId ? { sessionId } : {}),
    ...(cwd ? { cwd } : {}),
    malformedLines,
    skippedToolItems: counters.skippedToolItems,
    redactedCount,
    ...(startedAt ? { startedAt } : {}),
    ...(endedAt ? { endedAt } : {}),
  };
}

/**
 * Parse a JSON chat export (e.g., Cursor chat JSON array or `{ title, messages }`).
 */
export function parseJsonChatConversation(
  rawText: string,
  options?: { maxTurnChars?: number }
): ParsedConversation {
  const maxTurnChars = options?.maxTurnChars ?? 3500;
  const counters = { skippedToolItems: 0 };
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return {
      turns: [],
      malformedLines: 1,
      skippedToolItems: 0,
      redactedCount: 0,
    };
  }

  let title: string | undefined;
  let items: unknown[] = [];

  if (Array.isArray(parsed)) {
    items = parsed;
  } else if (parsed && typeof parsed === 'object') {
    const rec = parsed as Record<string, unknown>;
    if (typeof rec.title === 'string' && rec.title.trim()) {
      title = rec.title.trim();
    }
    const list = rec.messages ?? rec.turns ?? rec.conversation ?? rec.items;
    if (Array.isArray(list)) {
      items = list;
    }
  }

  const turns: ParsedTurn[] = [];
  let redactedCount = 0;
  let startedAt: string | undefined;
  let endedAt: string | undefined;

  if (title) {
    const r = redactSecretsWithReport(title);
    title = r.text;
    redactedCount += r.redactedCount;
  }

  for (const item of items) {
    const extracted = extractRecordTurn(item, counters);
    if (extracted.turn) {
      const sanitized = sanitizeRawDump(extracted.turn.text, maxTurnChars);
      const redacted = redactSecretsWithReport(sanitized);
      redactedCount += redacted.redactedCount;
      if (redacted.text.trim()) {
        turns.push({
          role: extracted.turn.role,
          text: redacted.text.trim(),
          ...(extracted.turn.timestamp
            ? { timestamp: extracted.turn.timestamp }
            : {}),
        });
        if (extracted.turn.timestamp) {
          if (!startedAt) startedAt = extracted.turn.timestamp;
          endedAt = extracted.turn.timestamp;
        }
      }
    }
  }

  return {
    turns,
    ...(title ? { title } : {}),
    malformedLines: 0,
    skippedToolItems: counters.skippedToolItems,
    redactedCount,
    ...(startedAt ? { startedAt } : {}),
    ...(endedAt ? { endedAt } : {}),
  };
}

const MD_TURN_HEADER_REGEX =
  /^(?:#{1,4}\s+|\*\*)?(User|Human|Assistant|Claude|Cursor|Model|AI)(?:\*\*)?\s*:?\s*(.*)$/i;

/**
 * Parse a Markdown exported agent chat (e.g., Cursor / ChatGPT / Claude Markdown export).
 */
export function parseMarkdownConversation(
  rawText: string,
  options?: { maxTurnChars?: number }
): ParsedConversation {
  const maxTurnChars = options?.maxTurnChars ?? 3500;
  const lines = rawText.replace(/\r\n/g, '\n').split('\n');

  let title: string | undefined;
  let currentRole: 'user' | 'assistant' | null = null;
  let buffer: string[] = [];
  const rawTurns: ParsedTurn[] = [];

  const flush = () => {
    if (!currentRole) return;
    const text = buffer.join('\n').trim();
    if (text) {
      rawTurns.push({ role: currentRole, text });
    }
    buffer = [];
  };

  for (const line of lines) {
    const h1 = !title ? line.match(/^#\s+(.+)$/) : null;
    if (h1 && !MD_TURN_HEADER_REGEX.test(line)) {
      title = h1[1].trim();
      continue;
    }

    const turnMatch = line.match(MD_TURN_HEADER_REGEX);
    if (turnMatch) {
      const role = normalizeRole(turnMatch[1]);
      if (role) {
        flush();
        currentRole = role;
        const inlineText = turnMatch[2]?.trim();
        if (inlineText) {
          buffer.push(inlineText);
        }
        continue;
      }
    }

    if (currentRole) {
      buffer.push(line);
    }
  }
  flush();

  let redactedCount = 0;
  const turns: ParsedTurn[] = [];

  if (title) {
    const r = redactSecretsWithReport(title);
    title = r.text;
    redactedCount += r.redactedCount;
  }

  if (rawTurns.length > 0) {
    for (const turn of rawTurns) {
      const sanitized = sanitizeRawDump(turn.text, maxTurnChars);
      const redacted = redactSecretsWithReport(sanitized);
      redactedCount += redacted.redactedCount;
      if (redacted.text.trim()) {
        turns.push({ role: turn.role, text: redacted.text.trim() });
      }
    }
  } else {
    // Fallback: treat entire markdown transcript as a single assistant/user note
    const sanitized = sanitizeRawDump(rawText, maxTurnChars * 2);
    const redacted = redactSecretsWithReport(sanitized);
    redactedCount += redacted.redactedCount;
    if (redacted.text.trim()) {
      turns.push({ role: 'user', text: redacted.text.trim() });
    }
  }

  return {
    turns,
    ...(title ? { title } : {}),
    malformedLines: 0,
    skippedToolItems: 0,
    redactedCount,
  };
}

/** Format parsed turns into clean Markdown transcript text suitable for distillation. */
export function formatTurnsAsTranscript(turns: ParsedTurn[]): string {
  return turns
    .map((t) => {
      const label = t.role === 'user' ? 'User' : 'Assistant';
      const tsSuffix = t.timestamp ? ` (${t.timestamp})` : '';
      return `### ${label}${tsSuffix}\n${t.text}`;
    })
    .join('\n\n');
}

/** Derive a concise title from a conversation if no explicit title was found. */
export function deriveConversationTitle(
  parsed: ParsedConversation,
  fallbackLabel: string
): string {
  if (parsed.title?.trim()) {
    return parsed.title.trim().slice(0, 96);
  }
  const firstUser = parsed.turns.find((t) => t.role === 'user')?.text;
  const candidate = (firstUser ?? parsed.turns[0]?.text ?? '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/[#>*`]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (!candidate) {
    return fallbackLabel;
  }
  const firstSentence = candidate.split(/[\n。！？!?]/)[0]?.trim() || candidate;
  return firstSentence.length > 80
    ? `${firstSentence.slice(0, 77).trimEnd()}...`
    : firstSentence;
}

/**
 * Extract clean user prompt text from Antigravity `USER_INPUT` envelopes,
 * preferring `<USER_REQUEST>...</USER_REQUEST>` and dropping `<ADDITIONAL_METADATA>`,
 * `<USER_SETTINGS_CHANGE>`, `<SYSTEM_MESSAGE>`, and `<EPHEMERAL_MESSAGE>` blocks.
 */
export function stripAntigravityUserEnvelope(raw: string): string {
  const userRequestMatches = Array.from(
    raw.matchAll(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/gi)
  )
    .map((m) => m[1]?.trim() ?? '')
    .filter(Boolean);

  if (userRequestMatches.length > 0) {
    return userRequestMatches.join('\n\n').trim();
  }

  return raw
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, '')
    .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/gi, '')
    .replace(/<EPHEMERAL_MESSAGE>[\s\S]*?<\/EPHEMERAL_MESSAGE>/gi, '')
    .replace(/<SYSTEM_MESSAGE>[\s\S]*?<\/SYSTEM_MESSAGE>/gi, '')
    .replace(/<\/?USER_REQUEST>/gi, '')
    .trim();
}
