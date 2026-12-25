import crypto from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { SsrfBlockedError } from '../connectors/index.js';
import { EMBEDDING_PRESETS } from '../index/index.js';
import { createMemLoomMcpServer } from '../mcp/server.js';
import { parseMessagesFromJsonl } from '../observational/index.js';
import { MemLoomEngine, type ImportFileItem } from '../service.js';
import {
  EMBEDDING_PRESET_IDS,
  FEATURE_SWITCH_NAMES,
  MEMORY_STATUSES,
  MEMORY_TRUST_LEVELS,
  MEMORY_TYPES,
  UI_LANGUAGES,
  type ConversationMessage,
  type EmbeddingPresetId,
  type FeatureSwitchName,
  type MemoryStatus,
  type MemoryTrustLevel,
  type MemoryType,
  type ObservationalConfig,
  type UiLanguage,
} from '../types.js';
import { renderWebUI } from './ui.js';

const MAX_BODY_BYTES = 2 * 1024 * 1024; // 2 MB default
const MAX_IMPORT_BODY_BYTES = 15 * 1024 * 1024; // 15 MB ONLY for POST /api/import (PDF base64)
const VALID_TYPES = new Set<string>(MEMORY_TYPES);
const VALID_STATUSES = new Set<string>(MEMORY_STATUSES);
const VALID_TRUST_LEVELS = new Set<string>(MEMORY_TRUST_LEVELS);
const VALID_PRESETS = new Set<string>(EMBEDDING_PRESET_IDS);
const VALID_UI_LANGUAGES = new Set<string>(UI_LANGUAGES);
const VALID_FEATURE_SWITCHES = new Set<string>(FEATURE_SWITCH_NAMES);
const VALID_ROLES = new Set<string>(['user', 'assistant', 'system', 'tool']);
const MUTATING_METHODS = new Set<string>(['POST', 'PATCH', 'PUT', 'DELETE']);
const LOCAL_HOST_RE = /^(localhost|127\.0\.0\.1|\[::1\])(:\d{1,5})?$/i;
const LOCAL_HOSTNAMES = new Set<string>(['localhost', '127.0.0.1', '::1', '[::1]']);
const OBSERVATION_SESSION_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
const APP_TOOL_NAME_RE = /^app_[a-z0-9_]+$/;

const FAVICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="6" fill="#18181b"/><path d="M8 22V10h3l5 7 5-7h3v12h-3v-7l-4 5.5h-2L11 15v7H8z" fill="#ffffff"/></svg>`;

const BASE_SECURITY_HEADERS: Record<string, string> = {
  'X-Frame-Options': 'DENY',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
};

const HTML_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";

const JSON_CSP = "default-src 'none'; frame-ancestors 'none'";

class HttpError extends Error {
  constructor(
    readonly statusCode: number,
    message: string,
    readonly closeConnection = false
  ) {
    super(message);
  }
}

function sendJson(
  res: http.ServerResponse,
  statusCode: number,
  payload: unknown,
  closeConnection = false
): void {
  const body = JSON.stringify(payload);
  const headers: Record<string, string> = {
    ...BASE_SECURITY_HEADERS,
    'Content-Security-Policy': JSON_CSP,
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  };
  if (closeConnection) {
    headers['Connection'] = 'close';
  }
  res.writeHead(statusCode, headers);
  res.end(body);
}

function sendHtml(res: http.ServerResponse, html: string): void {
  res.writeHead(200, {
    ...BASE_SECURITY_HEADERS,
    'Content-Security-Policy': HTML_CSP,
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(html);
}

function sendFavicon(res: http.ServerResponse): void {
  res.writeHead(200, {
    ...BASE_SECURITY_HEADERS,
    'Content-Type': 'image/svg+xml; charset=utf-8',
    'Cache-Control': 'public, max-age=86400',
  });
  res.end(FAVICON_SVG);
}

function headerValue(
  req: http.IncomingMessage,
  name: string
): string | undefined {
  const raw = req.headers?.[name];
  if (Array.isArray(raw)) return raw[0];
  return typeof raw === 'string' ? raw : undefined;
}

function extractHostPort(hostHeader: string): string | null {
  try {
    const parsed = new URL(`http://${hostHeader}`);
    return parsed.port || '80';
  } catch {
    return null;
  }
}

function isSameLocalPortUrl(
  rawUrl: string,
  expectedPort: string | null
): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return false;
    }
    if (!LOCAL_HOSTNAMES.has(parsed.hostname.toLowerCase())) {
      return false;
    }
    if (expectedPort !== null) {
      const urlPort =
        parsed.port || (parsed.protocol === 'https:' ? '443' : '80');
      if (urlPort !== expectedPort) {
        return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

function tokensEqual(provided: string, expected: string): boolean {
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) {
    crypto.timingSafeEqual(b, b);
    return false;
  }
  return crypto.timingSafeEqual(a, b);
}

function enforceAuthToken(
  req: http.IncomingMessage,
  pathname: string,
  expectedToken?: string
): void {
  if (!expectedToken || !pathname.startsWith('/api/')) {
    return;
  }
  const authHeader = headerValue(req, 'authorization')?.trim();
  let provided = '';
  if (authHeader && /^bearer\s+/i.test(authHeader)) {
    provided = authHeader.replace(/^bearer\s+/i, '').trim();
  }
  if (!provided) {
    provided = headerValue(req, 'x-memloom-token')?.trim() ?? '';
  }
  if (!provided || !tokensEqual(provided, expectedToken)) {
    throw new HttpError(
      401,
      'Unauthorized: valid Authorization Bearer token or X-MemLoom-Token header required'
    );
  }
}

function enforceRequestSecurity(
  req: http.IncomingMessage,
  method: string,
  maxBytes = MAX_BODY_BYTES
): void {
  // 1. Strict Host header check (stops DNS rebinding)
  const host = headerValue(req, 'host')?.trim();
  if (host && !LOCAL_HOST_RE.test(host)) {
    throw new HttpError(403, 'Forbidden host header');
  }

  // 2. CSRF / Cross-origin (including cross-port localhost!) & Content-Type checks on mutating endpoints
  if (!MUTATING_METHODS.has(method)) {
    return;
  }

  const socketPort = (req.socket as { localPort?: number } | undefined)?.localPort;
  const expectedPort = host
    ? extractHostPort(host)
    : socketPort
      ? String(socketPort)
      : null;

  const fetchSite = headerValue(req, 'sec-fetch-site')?.trim().toLowerCase();
  if (fetchSite && fetchSite !== 'same-origin' && fetchSite !== 'none') {
    throw new HttpError(403, 'Cross-site request blocked');
  }

  const origin = headerValue(req, 'origin')?.trim();
  if (origin && !isSameLocalPortUrl(origin, expectedPort)) {
    throw new HttpError(403, 'Cross-origin request blocked');
  }

  const referer = headerValue(req, 'referer')?.trim();
  if (referer && !isSameLocalPortUrl(referer, expectedPort)) {
    throw new HttpError(403, 'Cross-origin referer blocked');
  }

  const contentType = headerValue(req, 'content-type')?.trim().toLowerCase();
  if (contentType && !contentType.startsWith('application/json')) {
    throw new HttpError(415, 'Content-Type must be application/json');
  }

  const contentLengthRaw = headerValue(req, 'content-length');
  if (contentLengthRaw) {
    const contentLength = Number.parseInt(contentLengthRaw, 10);
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
      throw new HttpError(413, 'Request payload too large', true);
    }
    if (Number.isFinite(contentLength) && contentLength > 0 && !contentType) {
      throw new HttpError(415, 'Content-Type must be application/json');
    }
  }
}

async function readJsonBody(
  req: http.IncomingMessage,
  maxBytes = MAX_BODY_BYTES
): Promise<Record<string, unknown>> {
  const contentType = headerValue(req, 'content-type')?.trim().toLowerCase();

  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      reject(err);
    };

    req.on('data', (chunk: Buffer | string) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
      total += buf.length;
      if (total > maxBytes) {
        // Pause stream and return clean 413 with Connection: close instead of abrupt destroy()
        if (typeof (req as { pause?: () => void }).pause === 'function') {
          (req as { pause: () => void }).pause();
        }
        fail(new HttpError(413, 'Request payload too large', true));
        return;
      }
      chunks.push(buf);
    });

    req.on('end', () => {
      if (settled) return;
      settled = true;
      if (chunks.length === 0) {
        resolve({});
        return;
      }
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) {
        resolve({});
        return;
      }
      if (!contentType || !contentType.startsWith('application/json')) {
        reject(new HttpError(415, 'Content-Type must be application/json'));
        return;
      }
      try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          reject(new HttpError(400, 'JSON body must be an object'));
          return;
        }
        resolve(parsed as Record<string, unknown>);
      } catch {
        reject(new HttpError(400, 'Malformed JSON request body'));
      }
    });

    req.on('error', (err) => fail(err));
  });
}

function safeDecodeURIComponent(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw new HttpError(400, 'Malformed URI encoding');
  }
}

function parseTypesParam(raw: string | null): MemoryType[] | undefined {
  if (!raw) return undefined;
  const items = raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (items.length === 0) return undefined;
  for (const item of items) {
    if (!VALID_TYPES.has(item)) {
      throw new HttpError(400, `Invalid memory type: ${item}`);
    }
  }
  return items as MemoryType[];
}

function parseStatusesParam(
  raw: string | null
): MemoryStatus | MemoryStatus[] | undefined {
  if (!raw) return undefined;
  const items = raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (items.length === 0) return undefined;
  for (const item of items) {
    if (!VALID_STATUSES.has(item)) {
      throw new HttpError(400, `Invalid memory status: ${item}`);
    }
  }
  return items.length === 1 ? (items[0] as MemoryStatus) : (items as MemoryStatus[]);
}

function parseBoolParam(raw: string | null): boolean | undefined {
  if (raw === null) return undefined;
  if (raw === 'true' || raw === '1') return true;
  if (raw === 'false' || raw === '0') return false;
  return undefined;
}

function parseOptionalInt(raw: string | null): number | undefined {
  if (!raw) return undefined;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) ? n : undefined;
}

function validateConversationMessages(rawMessages: unknown[]): ConversationMessage[] {
  const validated: ConversationMessage[] = [];
  for (let i = 0; i < rawMessages.length; i++) {
    const item = rawMessages[i];
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new HttpError(400, `messages[${i}] must be a non-null object`);
    }
    const obj = item as Record<string, unknown>;
    if (typeof obj.role !== 'string' || !VALID_ROLES.has(obj.role)) {
      throw new HttpError(
        400,
        `messages[${i}].role must be one of: user, assistant, system, tool`
      );
    }
    if (typeof obj.content !== 'string') {
      throw new HttpError(400, `messages[${i}].content must be a string`);
    }
    validated.push({
      id: typeof obj.id === 'string' ? obj.id : undefined,
      role: obj.role as ConversationMessage['role'],
      content: obj.content,
      timestamp: typeof obj.timestamp === 'string' ? obj.timestamp : undefined,
      toolName: typeof obj.toolName === 'string' ? obj.toolName : undefined,
      metadata:
        obj.metadata && typeof obj.metadata === 'object' && !Array.isArray(obj.metadata)
          ? (obj.metadata as Record<string, unknown>)
          : undefined,
    });
  }
  return validated;
}

function classifyError(err: unknown): {
  status: number;
  message: string;
  closeConnection: boolean;
} {
  if (err instanceof HttpError) {
    return {
      status: err.statusCode,
      message: err.message,
      closeConnection: err.closeConnection,
    };
  }
  if (err instanceof SsrfBlockedError) {
    return { status: 400, message: err.message, closeConnection: false };
  }
  if (err instanceof SyntaxError) {
    return { status: 400, message: err.message, closeConnection: false };
  }
  const msg = err instanceof Error ? err.message : String(err);
  if (/not found/i.test(msg)) {
    return { status: 404, message: msg, closeConnection: false };
  }
  if (/expectedupdatedat|modified concurrently|optimistic/i.test(msg)) {
    return { status: 409, message: msg, closeConnection: false };
  }
  if (
    /failed to parse pdf|unsupported content type|no readable text|exceeds maxbytes|http \d{3}|fetch failed/i.test(
      msg
    )
  ) {
    return { status: 422, message: msg, closeConnection: false };
  }
  if (
    /invalid|required|expected|traversal|must be|must not|symlink|escapes|ssrf|forbidden|blocked|unknown embedding preset|cannot be empty|cannot supersede|cannot merge|cannot approve|cannot archive|malformed|out of range|finite number/i.test(
      msg
    )
  ) {
    return { status: 400, message: msg, closeConnection: false };
  }
  return { status: 500, message: msg, closeConnection: false };
}

export interface MemLoomHttpOptions {
  /** Optional local API auth token; falls back to `process.env.MEMLOOM_API_TOKEN` when omitted. */
  authToken?: string;
}

/** Create an HTTP request listener serving both the MemLoom REST API and zero-build Web UI. */
export function createMemLoomRequestHandler(
  engine: MemLoomEngine,
  options?: MemLoomHttpOptions
): http.RequestListener {
  const effectiveAuthToken =
    options?.authToken !== undefined
      ? options.authToken.trim() || undefined
      : process.env.MEMLOOM_API_TOKEN?.trim() || undefined;

  let mcpBridgePromise: Promise<{
    client: Client;
    allowedTools: Set<string>;
  }> | null = null;

  async function getMcpToolBridge(): Promise<{
    client: Client;
    allowedTools: Set<string>;
  }> {
    if (!mcpBridgePromise) {
      mcpBridgePromise = (async () => {
        const mcpServer = createMemLoomMcpServer(engine);
        const client = new Client(
          { name: 'memloom-http-ui-bridge', version: '0.8.0' },
          { capabilities: {} }
        );
        const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
        await Promise.all([
          mcpServer.connect(serverTransport),
          client.connect(clientTransport),
        ]);
        const { tools } = await client.listTools();
        const allowedTools = new Set<string>();
        for (const tool of tools) {
          const meta = (tool as { _meta?: { ui?: { visibility?: string[] } } })._meta;
          if (
            APP_TOOL_NAME_RE.test(tool.name) &&
            Array.isArray(meta?.ui?.visibility) &&
            meta.ui.visibility.includes('app')
          ) {
            allowedTools.add(tool.name);
          }
        }
        return { client, allowedTools };
      })().catch((err) => {
        mcpBridgePromise = null;
        throw err;
      });
    }
    return mcpBridgePromise;
  }

  return async (req, res) => {
    try {
      const method = (req.method ?? 'GET').toUpperCase();
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const pathname = url.pathname;
      const maxBytes =
        method === 'POST' &&
        (pathname === '/api/import' || pathname === '/api/mcp-tool')
          ? MAX_IMPORT_BODY_BYTES
          : MAX_BODY_BYTES;
      enforceRequestSecurity(req, method, maxBytes);
      enforceAuthToken(req, pathname, effectiveAuthToken);

      // Favicon (eliminates browser 404 console noise)
      if (method === 'GET' && pathname === '/favicon.ico') {
        sendFavicon(res);
        return;
      }

      // Unified Web UI root (serves dist/mcp/app.html with HTTP runtime bootstrap)
      if (method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
        sendHtml(res, renderWebUI(effectiveAuthToken));
        return;
      }

      // Unified Frontend app_* MCP tool bridge (protected by Host/Origin/Referer/Sec-Fetch-Site + Bearer token)
      if (method === 'POST' && pathname === '/api/mcp-tool') {
        const body = await readJsonBody(req, MAX_IMPORT_BODY_BYTES);
        const rawName = typeof body.name === 'string' ? body.name.trim() : '';
        if (!rawName) {
          throw new HttpError(400, '"name" must be a non-empty string');
        }
        if (!APP_TOOL_NAME_RE.test(rawName)) {
          throw new HttpError(
            403,
            `Forbidden tool "${rawName}": /api/mcp-tool only exposes app_* UI tools`
          );
        }
        if (
          rawName !== 'app_import' &&
          Buffer.byteLength(JSON.stringify(body), 'utf8') > MAX_BODY_BYTES
        ) {
          throw new HttpError(413, 'Request payload too large', true);
        }
        let toolArgs: Record<string, unknown> = {};
        if (body.arguments !== undefined) {
          if (
            !body.arguments ||
            typeof body.arguments !== 'object' ||
            Array.isArray(body.arguments)
          ) {
            throw new HttpError(400, '"arguments" must be a plain JSON object');
          }
          toolArgs = body.arguments as Record<string, unknown>;
        }

        const { client, allowedTools } = await getMcpToolBridge();
        if (!allowedTools.has(rawName)) {
          throw new HttpError(404, `Unknown app tool: ${rawName}`);
        }

        const result = await client.callTool({
          name: rawName,
          arguments: toolArgs,
        });
        sendJson(res, 200, result);
        return;
      }

      // Health
      if (method === 'GET' && pathname === '/api/health') {
        sendJson(res, 200, { ok: true, vaultDir: engine.vaultPath });
        return;
      }

      // Stats (includes uiLanguage and cold/hot health watermarks)
      if (method === 'GET' && pathname === '/api/stats') {
        const stats = await engine.stats();
        sendJson(res, 200, stats);
        return;
      }

      // Cold/hot health watermark & observability stats
      if (method === 'GET' && pathname === '/api/health-stats') {
        const health = await engine.getHealthStats();
        sendJson(res, 200, { health });
        return;
      }

      // Incremental mtime + sha256 sync
      if (method === 'POST' && pathname === '/api/sync') {
        const body = await readJsonBody(req);
        const result = await engine.syncIndex({
          forceFull: body.forceFull === true,
        });
        sendJson(res, 200, result);
        return;
      }

      // Unified feature switches & Dream circuit status (GET / POST /api/switches)
      if (method === 'GET' && pathname === '/api/switches') {
        const switches = engine.getFeatureSwitches();
        const dreamCircuit = await engine.getDreamCircuitStatus();
        sendJson(res, 200, {
          switches,
          zeroTokenMode: switches.zeroTokenMode,
          dreamCircuit,
        });
        return;
      }

      if (method === 'POST' && pathname === '/api/switches') {
        const body = await readJsonBody(req);
        let updatedSwitches = engine.getFeatureSwitches();
        if (typeof body.feature === 'string') {
          const feature = body.feature.trim();
          if (!VALID_FEATURE_SWITCHES.has(feature)) {
            throw new HttpError(
              400,
              `Invalid feature switch "${feature}". Supported: ${FEATURE_SWITCH_NAMES.join(', ')}`
            );
          }
          if (typeof body.enabled !== 'boolean') {
            throw new HttpError(400, '"enabled" must be a boolean');
          }
          updatedSwitches = await engine.setFeatureSwitch(
            feature as FeatureSwitchName,
            body.enabled
          );
        } else if (
          body.switches &&
          typeof body.switches === 'object' &&
          !Array.isArray(body.switches)
        ) {
          const entries = Object.entries(body.switches as Record<string, unknown>);
          if (entries.length === 0) {
            throw new HttpError(400, '"switches" must contain at least one feature toggle');
          }
          for (const [k, v] of entries) {
            if (!VALID_FEATURE_SWITCHES.has(k)) {
              throw new HttpError(
                400,
                `Invalid feature switch "${k}". Supported: ${FEATURE_SWITCH_NAMES.join(', ')}`
              );
            }
            if (typeof v !== 'boolean') {
              throw new HttpError(400, `Switch "${k}" value must be a boolean`);
            }
            updatedSwitches = await engine.setFeatureSwitch(
              k as FeatureSwitchName,
              v
            );
          }
        } else {
          throw new HttpError(
            400,
            'Provide either { "feature": "...", "enabled": true|false } or { "switches": { ... } }'
          );
        }
        const dreamCircuit = await engine.getDreamCircuitStatus();
        sendJson(res, 200, {
          ok: true,
          switches: updatedSwitches,
          zeroTokenMode: updatedSwitches.zeroTokenMode,
          dreamCircuit,
        });
        return;
      }

      // Reset Stage 2 Agent Dream circuit breaker & backoff timer
      if (method === 'POST' && pathname === '/api/dream/reset-circuit') {
        const resReset = await engine.resetDreamCircuit();
        sendJson(res, 200, {
          ok: true,
          state: resReset.state,
          dreamCircuit: resReset.circuit,
        });
        return;
      }

      // UI & Triage Preferences (GET / PATCH /api/preferences)
      if (method === 'GET' && pathname === '/api/preferences') {
        sendJson(res, 200, {
          uiLanguage: engine.getUiLanguage(),
          triageLlm: engine.getTriageLlmConfig(),
        });
        return;
      }

      if (method === 'PATCH' && pathname === '/api/preferences') {
        const body = await readJsonBody(req);
        if (
          'apiKey' in body ||
          'api_key' in body ||
          'token' in body ||
          'secret' in body
        ) {
          throw new HttpError(
            400,
            'Plaintext API keys are forbidden. Pass "apiKeyEnv" instead.'
          );
        }
        const hasUiLanguage = body.uiLanguage !== undefined;
        const hasTriageLlm = body.triageLlm !== undefined;
        if (!hasUiLanguage && !hasTriageLlm) {
          throw new HttpError(
            400,
            'Provide at least one preference to update: "uiLanguage" or "triageLlm".'
          );
        }

        let uiLanguage = engine.getUiLanguage();
        if (hasUiLanguage) {
          const rawLang =
            typeof body.uiLanguage === 'string' ? body.uiLanguage.trim() : '';
          if (!rawLang || !VALID_UI_LANGUAGES.has(rawLang)) {
            throw new HttpError(
              400,
              `Invalid or missing "uiLanguage". Supported: ${UI_LANGUAGES.join(', ')}`
            );
          }
          uiLanguage = await engine.setUiLanguage(rawLang as UiLanguage);
        }

        let triageLlm = engine.getTriageLlmConfig();
        if (hasTriageLlm) {
          if (
            !body.triageLlm ||
            typeof body.triageLlm !== 'object' ||
            Array.isArray(body.triageLlm)
          ) {
            throw new HttpError(400, '"triageLlm" must be a JSON object');
          }
          triageLlm = await engine.setTriageLlmConfig(
            body.triageLlm as Record<string, unknown>
          );
        }

        sendJson(res, 200, { uiLanguage, triageLlm });
        return;
      }

      // Progressive Disclosure L1 Catalog
      if (method === 'GET' && pathname === '/api/index') {
        const items = await engine.getIndexCatalog({
          scope: url.searchParams.get('scope')?.trim() || undefined,
          types: parseTypesParam(url.searchParams.get('types')),
          status: parseStatusesParam(url.searchParams.get('status')),
          asOf: url.searchParams.get('asOf')?.trim() || undefined,
          limit: parseOptionalInt(url.searchParams.get('limit')),
        });
        sendJson(res, 200, { count: items.length, items });
        return;
      }

      // Hybrid Search (with Bi-temporal asOf)
      if (method === 'GET' && pathname === '/api/search') {
        const q = (url.searchParams.get('q') ?? url.searchParams.get('query') ?? '').trim();
        const asOf = url.searchParams.get('asOf')?.trim() || undefined;
        if (!q) {
          sendJson(res, 200, { query: '', asOf, results: [] });
          return;
        }
        const allowedScopesRaw = url.searchParams.get('allowedScopes')?.trim();
        const allowedScopes = allowedScopesRaw
          ? allowedScopesRaw.split(',').map((s) => s.trim()).filter(Boolean)
          : undefined;
        const results = await engine.search({
          query: q,
          scope: url.searchParams.get('scope')?.trim() || undefined,
          strictScope: parseBoolParam(url.searchParams.get('strictScope')),
          types: parseTypesParam(url.searchParams.get('types')),
          limit: parseOptionalInt(url.searchParams.get('limit')),
          asOf,
          includeSuperseded: parseBoolParam(url.searchParams.get('includeSuperseded')),
          includeInbox: parseBoolParam(url.searchParams.get('includeInbox')),
          includeExpired: parseBoolParam(url.searchParams.get('includeExpired')),
          allowedScopes,
        });
        sendJson(res, 200, { query: q, asOf, results });
        return;
      }

      // Live similarity check for draft memories (+ New Memory modal)
      if (method === 'POST' && pathname === '/api/similar') {
        const body = await readJsonBody(req);
        const title = typeof body.title === 'string' ? body.title.trim() : '';
        const content = typeof body.content === 'string' ? body.content.trim() : '';
        if (!title && !content) {
          sendJson(res, 200, { similar: [] });
          return;
        }
        const similar = await engine.findSimilar(
          {
            title: title || content.slice(0, 80),
            content: content || title,
            type:
              typeof body.type === 'string' && VALID_TYPES.has(body.type)
                ? (body.type as MemoryType)
                : undefined,
            scope: typeof body.scope === 'string' ? body.scope : undefined,
          },
          typeof body.limit === 'number' ? body.limit : 3
        );
        sendJson(res, 200, { similar });
        return;
      }

      // Quick browser import (paste Markdown/notes, uploaded .md/.pdf/.json files, Web URL, bookmarks JSON)
      if (method === 'POST' && pathname === '/api/import') {
        const body = await readJsonBody(req, MAX_IMPORT_BODY_BYTES);
        const format =
          typeof body.format === 'string'
            ? body.format.trim().toLowerCase()
            : typeof body.mode === 'string'
              ? body.mode.trim().toLowerCase()
              : 'auto';

        if (
          typeof body.type === 'string' &&
          !VALID_TYPES.has(body.type)
        ) {
          throw new HttpError(400, `Invalid type: ${body.type}`);
        }
        if (
          typeof body.status === 'string' &&
          !VALID_STATUSES.has(body.status)
        ) {
          throw new HttpError(400, `Invalid status: ${body.status}`);
        }
        if (
          typeof body.trustLevel === 'string' &&
          !VALID_TRUST_LEVELS.has(body.trustLevel)
        ) {
          throw new HttpError(400, `Invalid trustLevel: ${body.trustLevel}`);
        }
        const scope = typeof body.scope === 'string' ? body.scope : undefined;
        const tags = Array.isArray(body.tags) ? body.tags.map(String) : undefined;
        const status =
          body.status === 'inbox' || body.status === 'active'
            ? body.status
            : 'active';
        const trustLevel =
          typeof body.trustLevel === 'string'
            ? (body.trustLevel as MemoryTrustLevel)
            : undefined;

        if (format === 'url') {
          const targetUrl =
            typeof body.url === 'string' ? body.url.trim() : '';
          if (!targetUrl) {
            throw new HttpError(400, '"url" is required when format is "url"');
          }
          const resUrl = await engine.importWebUrl(targetUrl, {
            scope,
            tags,
            status,
            trustLevel,
          });
          sendJson(res, 201, {
            created: 1,
            memory: resUrl.entry,
            memories: [resUrl.entry],
            errors: [],
          });
          return;
        }

        if (format === 'pdf') {
          const base64 =
            typeof body.base64 === 'string' ? body.base64.trim() : '';
          const filename =
            typeof body.filename === 'string' && body.filename.trim()
              ? body.filename.trim()
              : 'document.pdf';
          if (!base64) {
            throw new HttpError(400, '"base64" is required when format is "pdf"');
          }
          const pdfBuf = Buffer.from(base64, 'base64');
          const resPdf = await engine.importPdfBuffer(pdfBuf, filename, {
            scope,
            tags,
            status,
            trustLevel,
          });
          sendJson(res, 201, {
            created: 1,
            memory: resPdf.entry,
            memories: [resPdf.entry],
            pageCount: resPdf.pageCount,
            redactedCount: resPdf.redactedCount,
            errors: [],
          });
          return;
        }

        const rawFiles = Array.isArray(body.files) ? body.files : undefined;
        let files: ImportFileItem[] | undefined;
        if (rawFiles) {
          files = [];
          for (let i = 0; i < rawFiles.length; i++) {
            const f = rawFiles[i];
            if (!f || typeof f !== 'object' || Array.isArray(f)) {
              throw new HttpError(400, `files[${i}] must be an object`);
            }
            const fo = f as Record<string, unknown>;
            if (typeof fo.filename !== 'string') {
              throw new HttpError(400, `files[${i}] must have string filename`);
            }
            if (typeof fo.base64 === 'string') {
              files.push({ filename: fo.filename, base64: fo.base64 });
            } else if (typeof fo.content === 'string') {
              files.push({ filename: fo.filename, content: fo.content });
            } else {
              throw new HttpError(
                400,
                `files[${i}] must have string content or base64`
              );
            }
          }
        }
        if (
          typeof body.type === 'string' &&
          !VALID_TYPES.has(body.type)
        ) {
          throw new HttpError(400, `Invalid type: ${body.type}`);
        }
        const result = await engine.importContent({
          mode:
            format === 'markdown' ||
            format === 'files' ||
            format === 'bookmarks' ||
            format === 'auto'
              ? format
              : 'auto',
          title: typeof body.title === 'string' ? body.title : undefined,
          content: typeof body.content === 'string' ? body.content : undefined,
          files,
          scope,
          tags,
          type: typeof body.type === 'string' ? (body.type as MemoryType) : undefined,
          status,
          trustLevel,
        });
        sendJson(res, 201, result);
        return;
      }

      // Semantic Embedding Presets & Runtime Status
      if (method === 'GET' && pathname === '/api/embeddings') {
        const probeParam = parseBoolParam(url.searchParams.get('probe'));
        const status = await engine.getEmbeddingStatus({
          probeOllama: probeParam !== false,
        });
        sendJson(res, 200, {
          presets: EMBEDDING_PRESETS,
          status,
        });
        return;
      }

      if (method === 'POST' && pathname === '/api/embeddings/use') {
        const body = await readJsonBody(req);
        // Strictly reject plaintext API keys on the wire
        if (
          'apiKey' in body ||
          'api_key' in body ||
          'token' in body ||
          'secret' in body
        ) {
          throw new HttpError(
            400,
            'Plaintext API keys are forbidden. Set your key in your shell environment and pass "apiKeyEnv" (e.g. "OPENAI_API_KEY") instead.'
          );
        }
        const preset =
          typeof body.preset === 'string' ? body.preset.trim() : '';
        if (!preset || !VALID_PRESETS.has(preset)) {
          throw new HttpError(
            400,
            `Invalid or missing "preset". Supported: ${EMBEDDING_PRESET_IDS.join(', ')}`
          );
        }
        const resUse = await engine.switchEmbeddingPreset(
          {
            preset: preset as EmbeddingPresetId,
            model: typeof body.model === 'string' ? body.model : undefined,
            endpoint:
              typeof body.endpoint === 'string' ? body.endpoint : undefined,
            apiKeyEnv:
              typeof body.apiKeyEnv === 'string' ? body.apiKeyEnv : undefined,
            dimensions:
              typeof body.dimensions === 'number' ? body.dimensions : undefined,
          },
          { reindex: body.reindex === true }
        );
        sendJson(res, 200, resUse);
        return;
      }

      if (method === 'POST' && pathname === '/api/embeddings/test') {
        const body = await readJsonBody(req);
        const sampleText =
          typeof body.query === 'string'
            ? body.query
            : typeof body.sampleText === 'string'
              ? body.sampleText
              : undefined;
        const result = await engine.testEmbedding(sampleText);
        sendJson(res, 200, { result });
        return;
      }

      // Async MINJA-safe Prefetch
      if (method === 'POST' && pathname === '/api/prefetch') {
        const body = await readJsonBody(req);
        const query = typeof body.query === 'string' ? body.query.trim() : '';
        const sessionId =
          typeof body.sessionId === 'string' ? body.sessionId.trim() : '';
        if (!query || !sessionId) {
          throw new HttpError(400, 'Both "query" and "sessionId" are required');
        }
        const result = await engine.prefetch({
          query,
          sessionId,
          scope: typeof body.scope === 'string' && body.scope.trim() ? body.scope.trim() : undefined,
          limit: typeof body.limit === 'number' ? body.limit : undefined,
          maxTokens: typeof body.maxTokens === 'number' ? body.maxTokens : undefined,
          minScore: typeof body.minScore === 'number' ? body.minScore : undefined,
          asOf: typeof body.asOf === 'string' && body.asOf.trim() ? body.asOf.trim() : undefined,
          allowAutoTrust: body.allowAutoTrust === true,
          strictScopeIsolation:
            typeof body.strictScopeIsolation === 'boolean'
              ? body.strictScopeIsolation
              : undefined,
        });
        sendJson(res, 200, { result });
        return;
      }

      // Dream & Wiki Consolidation
      if (method === 'POST' && pathname === '/api/dream') {
        const body = await readJsonBody(req);
        if (
          body.stage !== undefined &&
          body.stage !== 'rule' &&
          body.stage !== 'agent'
        ) {
          throw new HttpError(
            400,
            `Invalid dream stage "${String(body.stage)}". Expected "rule" or "agent".`
          );
        }
        if (body.recordSession === true && body.dryRun !== true) {
          await engine.recordDreamSession(1);
        }
        const report = await engine.dream({
          dryRun: body.dryRun === true,
          force: body.force === true,
          stage:
            body.stage === 'rule' || body.stage === 'agent'
              ? body.stage
              : undefined,
          ruleOnly: body.ruleOnly === true ? true : undefined,
          allowedMemoryIds: Array.isArray(body.allowedMemoryIds)
            ? body.allowedMemoryIds.map(String)
            : undefined,
          minCooldownHours:
            typeof body.minCooldownHours === 'number'
              ? body.minCooldownHours
              : undefined,
          minSemanticItems:
            typeof body.minSemanticItems === 'number'
              ? body.minSemanticItems
              : undefined,
          maxRunsPerWeek:
            typeof body.maxRunsPerWeek === 'number'
              ? body.maxRunsPerWeek
              : undefined,
          maxConsecutiveFailures:
            typeof body.maxConsecutiveFailures === 'number'
              ? body.maxConsecutiveFailures
              : undefined,
          compileWiki: body.compileWiki === false ? false : true,
          autoApplyMerges: body.autoApplyMerges === true,
          maxIndexLines:
            typeof body.maxIndexLines === 'number'
              ? body.maxIndexLines
              : undefined,
          maxIndexBytes:
            typeof body.maxIndexBytes === 'number'
              ? body.maxIndexBytes
              : undefined,
          minDaysSinceLast:
            typeof body.minDaysSinceLast === 'number'
              ? body.minDaysSinceLast
              : undefined,
          minInboxOrDirtyItems:
            typeof body.minInboxOrDirtyItems === 'number'
              ? body.minInboxOrDirtyItems
              : undefined,
          maxBatchSize:
            typeof body.maxBatchSize === 'number'
              ? body.maxBatchSize
              : undefined,
          inboxMaxAgeDays:
            typeof body.inboxMaxAgeDays === 'number'
              ? body.inboxMaxAgeDays
              : undefined,
          enableGitCommit:
            typeof body.enableGitCommit === 'boolean'
              ? body.enableGitCommit
              : undefined,
          rollbackOnValidationError:
            typeof body.rollbackOnValidationError === 'boolean'
              ? body.rollbackOnValidationError
              : undefined,
          minHoursSinceLast:
            typeof body.minHoursSinceLast === 'number'
              ? body.minHoursSinceLast
              : undefined,
          minSessionsSinceLast:
            typeof body.minSessionsSinceLast === 'number'
              ? body.minSessionsSinceLast
              : undefined,
        });
        sendJson(res, 200, { report });
        return;
      }

      // Read / Save <vault>/MEMORY.md
      if (method === 'GET' && pathname === '/api/memory-md') {
        const doc = await engine.readMemoryMd();
        sendJson(res, 200, doc);
        return;
      }

      if (method === 'PUT' && pathname === '/api/memory-md') {
        const body = await readJsonBody(req);
        if (typeof body.content !== 'string') {
          throw new HttpError(400, '"content" must be a string');
        }
        const doc = await engine.saveMemoryMd(body.content);
        sendJson(res, 200, { ok: true, ...doc });
        return;
      }

      // Read / Save compiled <vault>/wiki/*.md pages
      if (method === 'GET' && pathname === '/api/wiki') {
        const pages = await engine.listWikiPages();
        sendJson(res, 200, { count: pages.length, pages });
        return;
      }

      const wikiPutMatch = pathname.match(/^\/api\/wiki\/(.+)$/);
      if (method === 'PUT' && wikiPutMatch) {
        const slug = safeDecodeURIComponent(wikiPutMatch[1]);
        const body = await readJsonBody(req);
        if (typeof body.content !== 'string') {
          throw new HttpError(400, '"content" must be a string');
        }
        const saved = await engine.saveWikiPage(slug, body.content);
        const trimmed = saved.content.replace(/\r?\n$/, '');
        const lines = trimmed ? trimmed.split(/\r?\n/).length : 0;
        sendJson(res, 200, { ok: true, ...saved, lines });
        return;
      }

      // Observational Memory (Observer + Reflector)
      if (method === 'POST' && pathname === '/api/observe') {
        const body = await readJsonBody(req);
        const sessionId =
          typeof body.sessionId === 'string' ? body.sessionId.trim() : '';
        if (
          !sessionId ||
          sessionId.includes('..') ||
          sessionId.includes('/') ||
          sessionId.includes('\\') ||
          !OBSERVATION_SESSION_ID_RE.test(sessionId)
        ) {
          throw new HttpError(
            400,
            'Invalid or missing "sessionId". Must match ^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$'
          );
        }

        let messages: ConversationMessage[] = [];
        if (body.messages !== undefined) {
          if (!Array.isArray(body.messages)) {
            throw new HttpError(400, '"messages" must be an array');
          }
          messages = validateConversationMessages(body.messages);
        } else if (typeof body.jsonl === 'string') {
          messages = parseMessagesFromJsonl(body.jsonl);
        }

        const config =
          body.config && typeof body.config === 'object' && !Array.isArray(body.config)
            ? (body.config as ObservationalConfig)
            : undefined;

        const om = await engine.loadObservationalMemory(sessionId, config);
        if (messages.length > 0) {
          await om.addMessages(messages);
        }
        if (body.flush === true) {
          await om.flush({ forceObserve: true });
        }
        if (body.save !== false) {
          await om.save();
          if (body.flush === true || messages.length > 0) {
            await engine.recordDreamSession(1);
          }
        }
        sendJson(res, 200, {
          state: om.getState(),
          stablePrefix: om.buildStablePrefix(),
          contextPrompt: om.buildContextPrompt(),
        });
        return;
      }

      // Inbox list (enriched with Smart Triage evaluation & optional similar match)
      if (method === 'GET' && pathname === '/api/inbox') {
        const limit = parseOptionalInt(url.searchParams.get('limit'));
        const withSimilar = parseBoolParam(url.searchParams.get('withSimilar')) === true;
        const evaluated = await engine.evaluateInbox({
          limit,
          force: false,
          useLlm: false,
        });
        const items = withSimilar
          ? evaluated.items
          : evaluated.items.map(({ similar: _sim, ...rest }) => rest);
        sendJson(res, 200, {
          count: items.length,
          items,
          summary: evaluated.summary,
        });
        return;
      }

      // Smart Inbox Re-Analyze (runs configured/local Ollama LLM or multi-dimensional scorer)
      if (method === 'POST' && pathname === '/api/inbox/analyze') {
        const body = await readJsonBody(req);
        const limit =
          typeof body.limit === 'number' && Number.isFinite(body.limit)
            ? body.limit
            : undefined;
        const evaluated = await engine.evaluateInbox({
          limit,
          force: body.force !== false,
          useLlm: body.useLlm !== false,
        });
        sendJson(res, 200, {
          count: evaluated.items.length,
          items: evaluated.items,
          summary: evaluated.summary,
        });
        return;
      }

      // List memories
      if (method === 'GET' && pathname === '/api/memories') {
        const statusRaw = url.searchParams.get('status')?.trim();
        if (statusRaw && !VALID_STATUSES.has(statusRaw)) {
          throw new HttpError(400, `Invalid status: ${statusRaw}`);
        }
        const typeRaw = url.searchParams.get('type')?.trim();
        if (typeRaw && !VALID_TYPES.has(typeRaw)) {
          throw new HttpError(400, `Invalid type: ${typeRaw}`);
        }
        const tagsRaw = url.searchParams.get('tags')?.trim();
        const tags = tagsRaw
          ? tagsRaw.split(',').map((s) => s.trim()).filter(Boolean)
          : undefined;

        const memories = await engine.list({
          status: (statusRaw as MemoryStatus | undefined) || undefined,
          type: (typeRaw as MemoryType | undefined) || undefined,
          scope: url.searchParams.get('scope')?.trim() || undefined,
          tags,
          needsReview: parseBoolParam(url.searchParams.get('needsReview')),
          pinned: parseBoolParam(url.searchParams.get('pinned')),
          includeExpired: parseBoolParam(url.searchParams.get('includeExpired')),
          limit: parseOptionalInt(url.searchParams.get('limit')),
          offset: parseOptionalInt(url.searchParams.get('offset')),
        });
        sendJson(res, 200, { count: memories.length, memories });
        return;
      }

      // Create memory
      if (method === 'POST' && pathname === '/api/memories') {
        const body = await readJsonBody(req);
        const title = typeof body.title === 'string' ? body.title.trim() : '';
        const content = typeof body.content === 'string' ? body.content : '';
        if (!title || !content.trim()) {
          throw new HttpError(400, 'Both "title" and "content" are required');
        }
        if (
          typeof body.type === 'string' &&
          !VALID_TYPES.has(body.type)
        ) {
          throw new HttpError(400, `Invalid type: ${body.type}`);
        }
        if (
          typeof body.status === 'string' &&
          !VALID_STATUSES.has(body.status)
        ) {
          throw new HttpError(400, `Invalid status: ${body.status}`);
        }
        if (
          typeof body.trustLevel === 'string' &&
          !VALID_TRUST_LEVELS.has(body.trustLevel)
        ) {
          throw new HttpError(400, `Invalid trustLevel: ${body.trustLevel}`);
        }
        if (
          body.ttlDays !== undefined &&
          (typeof body.ttlDays !== 'number' ||
            !Number.isFinite(body.ttlDays) ||
            body.ttlDays <= 0)
        ) {
          throw new HttpError(400, '"ttlDays" must be a positive finite number');
        }
        const { entry, similar } = await engine.save({
          title,
          content,
          summary: typeof body.summary === 'string' ? body.summary : undefined,
          type: typeof body.type === 'string' ? (body.type as MemoryType) : undefined,
          scope: typeof body.scope === 'string' ? body.scope : undefined,
          tags: Array.isArray(body.tags) ? body.tags.map(String) : undefined,
          keywords: Array.isArray(body.keywords)
            ? body.keywords.map(String)
            : undefined,
          aliases: Array.isArray(body.aliases)
            ? body.aliases.map(String)
            : undefined,
          anchors: Array.isArray(body.anchors)
            ? body.anchors.map(String)
            : undefined,
          pinned: typeof body.pinned === 'boolean' ? body.pinned : undefined,
          expiresAt:
            typeof body.expiresAt === 'string' ? body.expiresAt : undefined,
          ttlDays: typeof body.ttlDays === 'number' ? body.ttlDays : undefined,
          verified:
            typeof body.verified === 'boolean' ? body.verified : undefined,
          needsReview:
            typeof body.needsReview === 'boolean'
              ? body.needsReview
              : undefined,
          reviewReason:
            typeof body.reviewReason === 'string'
              ? body.reviewReason
              : undefined,
          status:
            typeof body.status === 'string'
              ? (body.status as MemoryStatus)
              : undefined,
          confidence:
            typeof body.confidence === 'number' ? body.confidence : undefined,
          validFrom:
            typeof body.validFrom === 'string' ? body.validFrom : undefined,
          validTo: typeof body.validTo === 'string' ? body.validTo : undefined,
          trustLevel:
            typeof body.trustLevel === 'string'
              ? (body.trustLevel as MemoryTrustLevel)
              : undefined,
        });
        sendJson(res, 201, { memory: entry, similar });
        return;
      }

      // Single memory & action routes: /api/memories/:id[/action]
      const memMatch = pathname.match(
        /^\/api\/memories\/([^/]+)(?:\/(approve|reject|merge|supersede|related|lineage|flag-review))?$/
      );
      if (memMatch) {
        const id = safeDecodeURIComponent(memMatch[1]);
        const action = memMatch[2];

        if (!action && method === 'GET') {
          const track = parseBoolParam(url.searchParams.get('track')) ?? false;
          const memory = await engine.get(id, { recordAccess: track });
          if (!memory) {
            throw new HttpError(404, `Memory not found: ${id}`);
          }
          sendJson(res, 200, { memory });
          return;
        }

        if (!action && method === 'PATCH') {
          const body = await readJsonBody(req);
          if (typeof body.type === 'string' && !VALID_TYPES.has(body.type)) {
            throw new HttpError(400, `Invalid type: ${body.type}`);
          }
          if (typeof body.status === 'string' && !VALID_STATUSES.has(body.status)) {
            throw new HttpError(400, `Invalid status: ${body.status}`);
          }
          if (
            typeof body.trustLevel === 'string' &&
            !VALID_TRUST_LEVELS.has(body.trustLevel)
          ) {
            throw new HttpError(400, `Invalid trustLevel: ${body.trustLevel}`);
          }
          if (
            body.ttlDays !== undefined &&
            (typeof body.ttlDays !== 'number' ||
              !Number.isFinite(body.ttlDays) ||
              body.ttlDays <= 0)
          ) {
            throw new HttpError(400, '"ttlDays" must be a positive finite number');
          }
          const memory = await engine.update(id, {
            ...(typeof body.title === 'string' ? { title: body.title } : {}),
            ...(typeof body.content === 'string' ? { content: body.content } : {}),
            ...(typeof body.summary === 'string' ? { summary: body.summary } : {}),
            ...(typeof body.type === 'string' ? { type: body.type as MemoryType } : {}),
            ...(typeof body.scope === 'string' ? { scope: body.scope } : {}),
            ...(Array.isArray(body.tags) ? { tags: body.tags.map(String) } : {}),
            ...(Array.isArray(body.keywords)
              ? { keywords: body.keywords.map(String) }
              : {}),
            ...(Array.isArray(body.aliases)
              ? { aliases: body.aliases.map(String) }
              : {}),
            ...(Array.isArray(body.anchors)
              ? { anchors: body.anchors.map(String) }
              : {}),
            ...(typeof body.pinned === 'boolean' ? { pinned: body.pinned } : {}),
            ...(body.expiresAt === null || typeof body.expiresAt === 'string'
              ? { expiresAt: body.expiresAt }
              : {}),
            ...(typeof body.ttlDays === 'number'
              ? { ttlDays: body.ttlDays }
              : {}),
            ...(typeof body.needsReview === 'boolean'
              ? { needsReview: body.needsReview }
              : {}),
            ...(body.reviewReason === null ||
            typeof body.reviewReason === 'string'
              ? { reviewReason: body.reviewReason }
              : {}),
            ...(typeof body.status === 'string'
              ? { status: body.status as MemoryStatus }
              : {}),
            ...(typeof body.confidence === 'number'
              ? { confidence: body.confidence }
              : {}),
            ...(typeof body.validFrom === 'string'
              ? { validFrom: body.validFrom }
              : {}),
            ...(typeof body.validTo === 'string' ? { validTo: body.validTo } : {}),
            ...(typeof body.trustLevel === 'string'
              ? { trustLevel: body.trustLevel as MemoryTrustLevel }
              : {}),
          });
          sendJson(res, 200, { memory });
          return;
        }

        if (!action && method === 'DELETE') {
          const deleted = await engine.delete(id);
          if (!deleted) {
            throw new HttpError(404, `Memory not found: ${id}`);
          }
          sendJson(res, 200, { ok: true, id });
          return;
        }

        if (action === 'related' && method === 'GET') {
          const limit = parseOptionalInt(url.searchParams.get('limit')) ?? 5;
          const related = await engine.getRelated(id, limit);
          sendJson(res, 200, { count: related.length, related });
          return;
        }

        if (action === 'lineage' && method === 'GET') {
          const lineage = await engine.getLineage(id);
          sendJson(res, 200, { count: lineage.length, lineage });
          return;
        }

        if (action === 'approve' && method === 'POST') {
          const body = await readJsonBody(req);
          const memory = await engine.approve(id, {
            ...(typeof body.title === 'string' ? { title: body.title } : {}),
            ...(typeof body.content === 'string' ? { content: body.content } : {}),
            ...(typeof body.type === 'string' && VALID_TYPES.has(body.type)
              ? { type: body.type as MemoryType }
              : {}),
            ...(typeof body.scope === 'string' ? { scope: body.scope } : {}),
            ...(Array.isArray(body.tags) ? { tags: body.tags.map(String) } : {}),
          });
          sendJson(res, 200, { memory });
          return;
        }

        if (action === 'reject' && method === 'POST') {
          const body = await readJsonBody(req);
          const result = await engine.reject(id, {
            archive: body.archive === true,
          });
          sendJson(res, 200, {
            ok: true,
            id,
            deleted: result.deleted,
            memory: result.entry,
          });
          return;
        }

        if (action === 'flag-review' && method === 'POST') {
          const body = await readJsonBody(req);
          const clear = body.clear === true || body.needsReview === false;
          const memory = clear
            ? await engine.clearNeedsReview(id)
            : await engine.flagNeedsReview(
                id,
                typeof body.reason === 'string'
                  ? body.reason
                  : typeof body.reviewReason === 'string'
                    ? body.reviewReason
                    : undefined
              );
          sendJson(res, 200, { memory });
          return;
        }

        if (action === 'merge' && method === 'POST') {
          const body = await readJsonBody(req);
          if (typeof body.content !== 'string' || !body.content.trim()) {
            throw new HttpError(400, '"content" is required for merge');
          }
          const memory = await engine.merge({
            targetId: id,
            content: body.content,
            title: typeof body.title === 'string' ? body.title : undefined,
            summary: typeof body.summary === 'string' ? body.summary : undefined,
            tags: Array.isArray(body.tags) ? body.tags.map(String) : undefined,
            keywords: Array.isArray(body.keywords)
              ? body.keywords.map(String)
              : undefined,
            anchors: Array.isArray(body.anchors)
              ? body.anchors.map(String)
              : undefined,
            strategy:
              body.strategy === 'replace' || body.strategy === 'append'
                ? body.strategy
                : undefined,
            sourceMemoryId:
              typeof body.sourceMemoryId === 'string'
                ? body.sourceMemoryId
                : undefined,
          });
          sendJson(res, 200, { memory });
          return;
        }

        if (action === 'supersede' && method === 'POST') {
          const body = await readJsonBody(req);
          const newId = typeof body.newId === 'string' ? body.newId.trim() : '';
          const title = typeof body.title === 'string' ? body.title.trim() : '';
          const content = typeof body.content === 'string' ? body.content : '';
          const effectiveAt =
            typeof body.effectiveAt === 'string' ? body.effectiveAt : undefined;
          if (!newId && (!title || !content.trim())) {
            throw new HttpError(
              400,
              'Provide either "newId" or both "title" and "content"'
            );
          }
          if (
            typeof body.type === 'string' &&
            !VALID_TYPES.has(body.type)
          ) {
            throw new HttpError(400, `Invalid type: ${body.type}`);
          }
          const result = await engine.supersede(
            newId
              ? {
                  oldId: id,
                  newId,
                  reason: typeof body.reason === 'string' ? body.reason : undefined,
                  effectiveAt,
                }
              : {
                  oldId: id,
                  reason: typeof body.reason === 'string' ? body.reason : undefined,
                  effectiveAt,
                  replacement: {
                    title,
                    content,
                    type:
                      typeof body.type === 'string'
                        ? (body.type as MemoryType)
                        : undefined,
                    scope:
                      typeof body.scope === 'string' ? body.scope : undefined,
                    tags: Array.isArray(body.tags)
                      ? body.tags.map(String)
                      : undefined,
                    keywords: Array.isArray(body.keywords)
                      ? body.keywords.map(String)
                      : undefined,
                    anchors: Array.isArray(body.anchors)
                      ? body.anchors.map(String)
                      : undefined,
                    pinned:
                      typeof body.pinned === 'boolean'
                        ? body.pinned
                        : undefined,
                  },
                }
          );
          sendJson(res, 200, {
            oldMemory: result.oldEntry,
            newMemory: result.newEntry,
          });
          return;
        }
      }

      // Connectors list
      if (method === 'GET' && pathname === '/api/connectors') {
        const connectors = await engine.listConnectors();
        sendJson(res, 200, { connectors });
        return;
      }

      // Ingest trigger
      if (method === 'POST' && pathname === '/api/ingest') {
        const body = await readJsonBody(req);
        const connector =
          typeof body.connector === 'string' ? body.connector.trim() : '';
        if (!connector) {
          throw new HttpError(400, '"connector" is required');
        }
        const pathArg =
          typeof body.path === 'string' && body.path.trim()
            ? body.path.trim()
            : undefined;
        const urlArg =
          typeof body.url === 'string' && body.url.trim()
            ? body.url.trim()
            : undefined;
        const result = await engine.ingest(connector, {
          paths: pathArg ? [pathArg] : undefined,
          url: urlArg,
          options: pathArg ? { path: pathArg } : undefined,
          autoApprove: body.autoApprove === true ? true : undefined,
          scope: typeof body.scope === 'string' ? body.scope : undefined,
          fullSync: body.fullSync === true,
          dryRun: body.dryRun === true,
        });
        sendJson(res, 200, { result });
        return;
      }

      // Reindex trigger
      if (method === 'POST' && pathname === '/api/reindex') {
        const result = await engine.reindex();
        sendJson(res, 200, result);
        return;
      }

      sendJson(res, 404, { error: `Not found: ${method} ${pathname}` });
    } catch (err: unknown) {
      const { status, message, closeConnection } = classifyError(err);
      sendJson(res, status, { error: message }, closeConnection);
    }
  };
}

/** Create a Node HTTP server serving both the MemLoom REST API and zero-build Web UI. */
export function createMemLoomHttpServer(
  engine: MemLoomEngine,
  options?: MemLoomHttpOptions
): http.Server {
  return http.createServer(createMemLoomRequestHandler(engine, options));
}

export interface StartedMemLoomServer {
  server: http.Server;
  engine: MemLoomEngine;
  host: string;
  port: number;
  url: string;
  close: () => Promise<void>;
}

/** Start the local MemLoom HTTP API and Web UI server. Supports port `0` for ephemeral ports. */
export async function startMemLoomServer(options?: {
  vaultPath?: string;
  host?: string;
  port?: number;
  engine?: MemLoomEngine;
  authToken?: string;
}): Promise<StartedMemLoomServer> {
  const ownsEngine = !options?.engine;
  const engine =
    options?.engine ?? new MemLoomEngine({ vaultPath: options?.vaultPath });
  await engine.open();

  const host = options?.host ?? engine.config.server?.host ?? '127.0.0.1';
  const port = options?.port ?? engine.config.server?.port ?? 4317;
  const server = createMemLoomHttpServer(engine, {
    authToken: options?.authToken,
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      resolve();
    });
  });

  const addr = server.address() as AddressInfo;
  const boundPort = addr.port;
  const url = `http://${host}:${boundPort}`;

  const close = async (): Promise<void> => {
    await new Promise<void>((resolve, reject) => {
      server.close((err) => {
        if (err) reject(err);
        else resolve();
      });
    });
    if (ownsEngine) {
      engine.close();
    }
  };

  return { server, engine, host, port: boundPort, url, close };
}
