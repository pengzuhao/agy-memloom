import { isZeroTokenModeEnabled } from '../config.js';
import type { EmbeddingProvider, VaultConfig } from '../types.js';
import { CJK_STOP_UNIGRAMS, extractCjkTokens } from './tokenizer.js';

const LATIN_WORD_RE = /[a-z0-9_]+/g;

/** Common English function words excluded from hash-local feature inflation on long docs. */
const ENGLISH_STOPWORDS = new Set<string>([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'have', 'has', 'had',
  'will', 'would', 'could', 'should', 'into', 'onto', 'using', 'used', 'use',
  'are', 'was', 'were', 'been', 'being', 'not', 'but', 'can', 'may', 'might',
  'must', 'shall', 'about', 'above', 'after', 'again', 'all', 'also', 'any',
  'because', 'before', 'between', 'both', 'each', 'few', 'here', 'how', 'its',
  'just', 'more', 'most', 'much', 'need', 'now', 'only', 'other', 'our', 'out',
  'over', 'own', 'same', 'some', 'such', 'than', 'then', 'there', 'these',
  'they', 'their', 'them', 'through', 'under', 'very', 'what', 'when', 'where',
  'which', 'while', 'who', 'why', 'you', 'your', 'else', 'true', 'false',
  'null', 'none', 'note', 'notes', 'default', 'example',
]);

/** FNV-1a 32-bit hash with configurable seed for independent feature hashing. */
function hash32(input: string, seed: number): number {
  let hash = seed >>> 0;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

/** L2-normalize a dense numeric vector to unit length, sanitizing non-finite elements to 0. */
export function normalizeVector(vec: ArrayLike<number>): number[] {
  const out = new Array<number>(vec.length);
  let normSq = 0;
  for (let i = 0; i < vec.length; i++) {
    const raw = vec[i];
    const v = typeof raw === 'number' && Number.isFinite(raw) ? raw : 0;
    normSq += v * v;
  }
  if (!Number.isFinite(normSq) || normSq === 0) {
    out.fill(0);
    return out;
  }
  const invNorm = 1 / Math.sqrt(normSq);
  for (let i = 0; i < vec.length; i++) {
    const raw = vec[i];
    const v = typeof raw === 'number' && Number.isFinite(raw) ? raw : 0;
    out[i] = v * invNorm;
  }
  return out;
}

/** Compute cosine similarity in [-1, 1] between two equal-length vectors. Returns 0 on dimension mismatch or non-finite values. */
export function cosineSimilarity(
  a: ArrayLike<number>,
  b: ArrayLike<number>
): number {
  if (a.length === 0 || a.length !== b.length) return 0;

  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    const va = a[i] ?? 0;
    const vb = b[i] ?? 0;
    dot += va * vb;
    normA += va * va;
    normB += vb * vb;
  }
  if (normA === 0 || normB === 0) return 0;
  const result = dot / (Math.sqrt(normA) * Math.sqrt(normB));
  return Number.isFinite(result) ? result : 0;
}

/** Serialize a dense float vector to a compact little-endian Float32 Uint8Array BLOB. */
export function serializeVector(vec: ArrayLike<number>): Uint8Array {
  const f32 = new Float32Array(vec.length);
  for (let i = 0; i < vec.length; i++) {
    f32[i] = vec[i] ?? 0;
  }
  return new Uint8Array(f32.buffer.slice(0));
}

/** Deserialize a little-endian Float32 Uint8Array BLOB back to Float32Array. */
export function deserializeVector(blob: Uint8Array): Float32Array {
  if (blob.byteLength === 0 || blob.byteLength % 4 !== 0) {
    return new Float32Array(0);
  }
  // Copy into aligned buffer to avoid RangeError if byteOffset is not 4-byte aligned.
  const copy = new Uint8Array(blob.byteLength);
  copy.set(blob);
  return new Float32Array(copy.buffer);
}

export interface HashLocalEmbeddingOptions {
  /** Output vector dimensionality. Defaults to 256. */
  dimensions?: number;
}

/**
 * Zero-dependency deterministic local embedding provider using signed feature hashing
 * over English/code words, word bigrams, character 3/4-grams, and CJK unigrams/bigrams/trigrams.
 *
 * Enables out-of-the-box hybrid search with zero API keys or external services.
 */
export class HashLocalEmbeddingProvider implements EmbeddingProvider {
  readonly name = 'local';
  readonly model = 'hash-local-v1';
  readonly dimensions: number;

  constructor(options?: HashLocalEmbeddingOptions) {
    const dims = options?.dimensions ?? 256;
    if (!Number.isInteger(dims) || dims <= 0) {
      throw new Error(`Invalid embedding dimensions: ${dims}`);
    }
    this.dimensions = dims;
  }

  async embed(texts: string[]): Promise<number[][]> {
    return texts.map((text) => this.embedOneSync(text));
  }

  async embedQuery(text: string): Promise<number[]> {
    return this.embedOneSync(text);
  }

  /** Synchronous deterministic embedding helper. */
  embedOneSync(text: string): number[] {
    const dims = this.dimensions;
    const vec = new Float64Array(dims);
    if (!text || !text.trim()) {
      return new Array<number>(dims).fill(0);
    }

    const features = new Map<string, number>();
    const addFeature = (key: string, weight: number): void => {
      features.set(key, (features.get(key) ?? 0) + weight);
    };

    const lower = text.toLowerCase();

    // 1. English / code word tokens (filtering stopwords) + word bigrams + subword char n-grams
    const rawWords = lower.match(LATIN_WORD_RE) ?? [];
    const words = rawWords.filter(
      (word) => word.length >= 2 && !ENGLISH_STOPWORDS.has(word)
    );
    for (let i = 0; i < words.length; i++) {
      const word = words[i]!;
      addFeature(`w:${word}`, 2.0);

      // Split snake_case identifiers into sub-tokens
      if (word.includes('_')) {
        for (const sub of word.split('_')) {
          if (sub.length >= 2 && !ENGLISH_STOPWORDS.has(sub)) {
            addFeature(`ws:${sub}`, 1.2);
          }
        }
      }

      // Word bigrams capture command/phrase co-occurrence (e.g. "kubectl get", "get pods")
      if (i + 1 < words.length) {
        addFeature(`wb:${word}_${words[i + 1]!}`, 1.4);
      }

      // Character 3-grams and 4-grams capture morphological/prefix similarity.
      // Exclude <=3-char pure numeric tokens (e.g. "499", "502", "503") and purely numeric
      // char 3-grams so status codes like "499" never collide with unrelated "4990ms".
      const isShortPureNumeric = /^\d{1,3}$/.test(word);
      if (word.length >= 3 && !isShortPureNumeric) {
        const padded = `^${word}$`;
        for (let j = 0; j <= padded.length - 3; j++) {
          const gram = padded.slice(j, j + 3);
          if (/^\^?\d{2,3}\$?$/.test(gram)) continue;
          addFeature(`c3:${gram}`, 0.7);
        }
        if (word.length >= 4) {
          for (let j = 0; j <= padded.length - 4; j++) {
            const gram = padded.slice(j, j + 4);
            if (/^\^?\d{2,4}\$?$/.test(gram)) continue;
            addFeature(`c4:${gram}`, 0.6);
          }
        }
      }
    }

    // 2. CJK unigrams (filtering stop-unigrams), bigrams, and trigrams for CJK similarity
    const { bigrams, unigrams } = extractCjkTokens(text);
    for (const uni of unigrams) {
      if (!CJK_STOP_UNIGRAMS.has(uni)) {
        addFeature(`zu:${uni}`, 1.0);
      }
    }
    for (const bi of bigrams) {
      addFeature(`zb:${bi}`, 2.2);
    }
    // Extract CJK trigrams from contiguous runs
    const cjkRuns = text.match(
      /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]+/g
    );
    if (cjkRuns) {
      for (const run of cjkRuns) {
        const chars = Array.from(run);
        for (let i = 0; i + 2 < chars.length; i++) {
          addFeature(`zt:${chars[i]!}${chars[i + 1]!}${chars[i + 2]!}`, 1.5);
        }
      }
    }

    // Signed feature hashing with sublinear TF damping (`1 + log(w)` when `w > 1`)
    for (const [feature, rawWeight] of features.entries()) {
      const scaled = rawWeight > 1 ? 1 + Math.log(rawWeight) : rawWeight;
      const idx = hash32(feature, 0x811c9dc5) % dims;
      const sign = (hash32(feature, 0x9e3779b1) & 1) === 0 ? 1 : -1;
      vec[idx] = (vec[idx] ?? 0) + sign * scaled;
    }

    return normalizeVector(vec);
  }
}

export interface OpenAICompatibleEmbeddingOptions {
  /** Base API URL (e.g. "https://api.openai.com/v1" or "http://127.0.0.1:11434"). */
  baseUrl?: string;
  /** API key for Bearer auth (optional for local Ollama). */
  apiKey?: string;
  /** Environment variable name to read API key from when `apiKey` is omitted. */
  apiKeyEnv?: string;
  /** Embedding model identifier (e.g. "text-embedding-3-small" or "nomic-embed-text"). */
  model?: string;
  /** Expected output vector dimensionality (updated from API response if different). */
  dimensions?: number;
  /** Endpoint protocol hint: "openai" uses `/v1/embeddings`, "ollama" supports `/v1/embeddings` and `/api/embeddings`. */
  mode?: 'openai' | 'ollama';
  /** Request timeout in milliseconds. Defaults to 15000. */
  timeoutMs?: number;
  /** Optional custom fetch implementation (useful for testing). */
  fetchImpl?: typeof fetch;
  /** Optional fallback provider used if the remote endpoint fails. */
  fallbackProvider?: EmbeddingProvider;
}

interface OpenAIEmbeddingResponse {
  data?: Array<{ embedding: number[]; index?: number }>;
}

interface OllamaEmbedResponse {
  embedding?: number[];
  embeddings?: number[][];
}

/**
 * Embedding provider compatible with OpenAI (`/v1/embeddings`) and Ollama
 * (`/v1/embeddings`, `/api/embed`, `/api/embeddings`).
 */
export class OpenAICompatibleEmbeddingProvider implements EmbeddingProvider {
  readonly name: string;
  private _dimensions: number;
  readonly baseUrl: string;
  private readonly apiKey?: string;
  readonly model: string;
  private readonly mode: 'openai' | 'ollama';
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly fallbackProvider?: EmbeddingProvider;

  constructor(options: OpenAICompatibleEmbeddingOptions = {}) {
    this.mode = options.mode ?? 'openai';
    this.name = this.mode === 'ollama' ? 'ollama' : 'openai';
    this.baseUrl = (
      options.baseUrl ??
      (this.mode === 'ollama'
        ? 'http://127.0.0.1:11434'
        : 'https://api.openai.com/v1')
    ).replace(/\/+$/, '');
    this.apiKey =
      options.apiKey ??
      (options.apiKeyEnv ? process.env[options.apiKeyEnv] : undefined) ??
      (this.mode === 'openai' ? process.env.OPENAI_API_KEY : undefined);
    this.model =
      options.model ??
      (this.mode === 'ollama' ? 'nomic-embed-text' : 'text-embedding-3-small');
    this._dimensions = options.dimensions ?? (this.mode === 'ollama' ? 768 : 1536);
    this.timeoutMs = options.timeoutMs ?? 15_000;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.fallbackProvider = options.fallbackProvider;
  }

  get dimensions(): number {
    return this._dimensions;
  }

  async embed(texts: string[]): Promise<number[][]> {
    if (texts.length === 0) {
      return [];
    }

    try {
      if (isZeroTokenModeEnabled() && !isLocalhostEndpoint(this.baseUrl)) {
        throw new Error(
          'MEMLOOM_ZERO_TOKEN_MODE is enabled; remote embedding calls are disabled'
        );
      }

      const vectors =
        this.mode === 'ollama'
          ? await this.embedOllama(texts)
          : await this.embedOpenAI(texts);
      if (
        vectors.length !== texts.length ||
        vectors.some(
          (v) =>
            !Array.isArray(v) ||
            v.length === 0 ||
            v.some((n) => typeof n !== 'number' || !Number.isFinite(n))
        )
      ) {
        throw new Error(
          `Invalid embedding vector payload from ${this.baseUrl}: empty or non-finite values`
        );
      }
      if (vectors.length > 0 && vectors[0]!.length > 0) {
        this._dimensions = vectors[0]!.length;
      }
      return vectors.map((v) => normalizeVector(v));
    } catch (err) {
      if (this.fallbackProvider) {
        return this.fallbackProvider.embed(texts);
      }
      throw err;
    }
  }

  async embedQuery(text: string): Promise<number[]> {
    const [vec] = await this.embed([text]);
    return vec ?? new Array<number>(this._dimensions).fill(0);
  }

  private resolveOpenAIEndpoint(): string {
    if (this.baseUrl.endsWith('/embeddings')) {
      return this.baseUrl;
    }
    if (this.baseUrl.endsWith('/v1')) {
      return `${this.baseUrl}/embeddings`;
    }
    return `${this.baseUrl}/v1/embeddings`;
  }

  private async embedOpenAI(texts: string[]): Promise<number[][]> {
    const url = this.resolveOpenAIEndpoint();
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    };
    if (this.apiKey) {
      headers.Authorization = `Bearer ${this.apiKey}`;
    }

    const body: Record<string, unknown> = {
      model: this.model,
      input: texts,
    };

    const res = await this.fetchWithTimeout(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(
        `Embedding request to ${url} failed (${res.status}): ${errText.slice(0, 300)}`
      );
    }

    const payload = (await res.json()) as OpenAIEmbeddingResponse;
    if (!Array.isArray(payload.data) || payload.data.length !== texts.length) {
      throw new Error(
        `Invalid embedding response from ${url}: expected ${texts.length} vectors`
      );
    }

    const sorted = [...payload.data].sort(
      (a, b) => (a.index ?? 0) - (b.index ?? 0)
    );
    return sorted.map((item) => item.embedding);
  }

  private async embedOllama(texts: string[]): Promise<number[][]> {
    // If caller explicitly configured `/api/embeddings`, use native single-prompt endpoint directly.
    if (this.baseUrl.endsWith('/api/embeddings')) {
      return this.embedOllamaLegacy(this.baseUrl, texts);
    }
    // If caller explicitly configured `/api/embed`, use batch native endpoint directly.
    if (this.baseUrl.endsWith('/api/embed')) {
      return this.embedOllamaBatch(this.baseUrl, texts);
    }
    // If caller configured `/v1` or `/v1/embeddings`, use OpenAI-compatible endpoint directly.
    if (this.baseUrl.endsWith('/v1') || this.baseUrl.endsWith('/v1/embeddings')) {
      return this.embedOpenAI(texts);
    }

    // Default Ollama base URL (e.g. http://127.0.0.1:11434):
    // Try OpenAI-compatible `/v1/embeddings` first, falling back to `/api/embed` then `/api/embeddings` on 404.
    const v1Url = `${this.baseUrl}/v1/embeddings`;
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    };
    if (this.apiKey) {
      headers.Authorization = `Bearer ${this.apiKey}`;
    }

    const res = await this.fetchWithTimeout(v1Url, {
      method: 'POST',
      headers,
      body: JSON.stringify({ model: this.model, input: texts }),
    });

    if (res.ok) {
      const payload = (await res.json()) as OpenAIEmbeddingResponse;
      if (Array.isArray(payload.data) && payload.data.length === texts.length) {
        return [...payload.data]
          .sort((a, b) => (a.index ?? 0) - (b.index ?? 0))
          .map((item) => item.embedding);
      }
    }

    if (res.status === 404) {
      const embedUrl = `${this.baseUrl}/api/embed`;
      const batchRes = await this.fetchWithTimeout(embedUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify({ model: this.model, input: texts }),
      });
      if (batchRes.ok) {
        const batchPayload = (await batchRes.json()) as OllamaEmbedResponse;
        if (
          Array.isArray(batchPayload.embeddings) &&
          batchPayload.embeddings.length === texts.length
        ) {
          return batchPayload.embeddings;
        }
      }
      if (batchRes.status === 404) {
        return this.embedOllamaLegacy(`${this.baseUrl}/api/embeddings`, texts);
      }
      const errText = await batchRes.text().catch(() => '');
      throw new Error(
        `Ollama embedding request failed (${batchRes.status}): ${errText.slice(0, 300)}`
      );
    }

    const errText = await res.text().catch(() => '');
    throw new Error(
      `Ollama embedding request to ${v1Url} failed (${res.status}): ${errText.slice(0, 300)}`
    );
  }

  private async embedOllamaBatch(
    url: string,
    texts: string[]
  ): Promise<number[][]> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    };
    if (this.apiKey) {
      headers.Authorization = `Bearer ${this.apiKey}`;
    }
    const res = await this.fetchWithTimeout(url, {
      method: 'POST',
      headers,
      body: JSON.stringify({ model: this.model, input: texts }),
    });
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(
        `Ollama /api/embed request failed (${res.status}): ${errText.slice(0, 300)}`
      );
    }
    const payload = (await res.json()) as OllamaEmbedResponse;
    if (
      !Array.isArray(payload.embeddings) ||
      payload.embeddings.length !== texts.length
    ) {
      throw new Error(
        `Invalid Ollama /api/embed response: expected ${texts.length} embeddings`
      );
    }
    return payload.embeddings;
  }

  private async embedOllamaLegacy(
    url: string,
    texts: string[]
  ): Promise<number[][]> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    };
    if (this.apiKey) {
      headers.Authorization = `Bearer ${this.apiKey}`;
    }
    const out: number[][] = [];
    for (const prompt of texts) {
      const res = await this.fetchWithTimeout(url, {
        method: 'POST',
        headers,
        body: JSON.stringify({ model: this.model, prompt }),
      });
      if (!res.ok) {
        const errText = await res.text().catch(() => '');
        throw new Error(
          `Ollama /api/embeddings request failed (${res.status}): ${errText.slice(0, 300)}`
        );
      }
      const payload = (await res.json()) as OllamaEmbedResponse;
      if (!Array.isArray(payload.embedding)) {
        throw new Error('Invalid Ollama /api/embeddings response: missing embedding');
      }
      out.push(payload.embedding);
    }
    return out;
  }

  private async fetchWithTimeout(
    url: string,
    init: RequestInit
  ): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      return await this.fetchImpl(url, {
        ...init,
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }
  }
}

function isLocalhostEndpoint(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return false;
    }
    const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    return host === 'localhost' || host === '127.0.0.1' || host === '::1';
  } catch {
    return false;
  }
}

export interface LocalOllamaEmbeddingDetection {
  available: boolean;
  endpoint: string;
  model?: string;
  preset?: 'ollama-bge-m3' | 'ollama-nomic' | 'ollama-qwen3' | 'custom';
  dimensions?: number;
  installedModels: string[];
  cached: boolean;
  latencyMs: number;
  error?: string;
}

export interface DetectLocalOllamaEmbeddingOptions {
  /** Localhost Ollama base URL (defaults to `http://127.0.0.1:11434`). */
  endpoint?: string;
  /** Fast probe timeout in ms (capped at 400ms, defaults to 350ms). */
  timeoutMs?: number;
  /** Cache TTL in ms (defaults to 30000ms). */
  cacheTtlMs?: number;
  /** Skip reading/writing the in-process detection cache. */
  bypassCache?: boolean;
  /** Optional preferred model names checked before default priority list. */
  preferredModels?: string[];
  /** Optional custom fetch implementation (for deterministic unit tests). */
  fetchImpl?: typeof fetch;
}

const DEFAULT_LOCAL_OLLAMA_URL = 'http://127.0.0.1:11434';
const MAX_AUTO_DETECT_TIMEOUT_MS = 400;
const DEFAULT_AUTO_DETECT_TIMEOUT_MS = 350;
const DEFAULT_AUTO_DETECT_CACHE_TTL_MS = 30_000;

const PREFERRED_OLLAMA_EMBED_MODELS: ReadonlyArray<{
  prefix: string;
  preset: 'ollama-bge-m3' | 'ollama-nomic' | 'ollama-qwen3' | 'custom';
  dimensions: number;
}> = [
  { prefix: 'bge-m3', preset: 'ollama-bge-m3', dimensions: 1024 },
  { prefix: 'qwen3-embedding', preset: 'ollama-qwen3', dimensions: 1024 },
  { prefix: 'nomic-embed-text', preset: 'ollama-nomic', dimensions: 768 },
  { prefix: 'mxbai-embed-large', preset: 'custom', dimensions: 1024 },
  { prefix: 'snowflake-arctic-embed', preset: 'custom', dimensions: 1024 },
  { prefix: 'all-minilm', preset: 'custom', dimensions: 384 },
];

const GENERIC_EMBED_MODEL_RE =
  /(?:^|[-_/:])(embed|embedding|bge-|e5-|gte-|minilm)/i;

interface CachedOllamaDetection {
  expiresAtMs: number;
  result: Omit<LocalOllamaEmbeddingDetection, 'cached'>;
}

const ollamaAutoDetectCache = new Map<string, CachedOllamaDetection>();

/** Clear the in-process local Ollama auto-detection cache (useful in tests or after model pulls). */
export function clearLocalOllamaAutoDetectCache(): void {
  ollamaAutoDetectCache.clear();
}

function selectInstalledOllamaEmbedModel(
  installedModels: string[],
  preferredModels?: string[]
): {
  model: string;
  preset: 'ollama-bge-m3' | 'ollama-nomic' | 'ollama-qwen3' | 'custom';
  dimensions: number;
} | null {
  const normalized = installedModels.map((raw) => ({
    raw,
    lower: raw.trim().toLowerCase(),
  }));

  const matchesPrefix = (lowerName: string, prefix: string): boolean => {
    const p = prefix.trim().toLowerCase();
    return (
      lowerName === p ||
      lowerName.startsWith(`${p}:`) ||
      lowerName.endsWith(`/${p}`) ||
      lowerName.includes(`/${p}:`)
    );
  };

  if (preferredModels && preferredModels.length > 0) {
    for (const pref of preferredModels) {
      const hit = normalized.find((m) => matchesPrefix(m.lower, pref));
      if (hit) {
        const known = PREFERRED_OLLAMA_EMBED_MODELS.find((k) =>
          matchesPrefix(hit.lower, k.prefix)
        );
        return {
          model: hit.raw,
          preset: known?.preset ?? 'custom',
          dimensions: known?.dimensions ?? 768,
        };
      }
    }
  }

  for (const candidate of PREFERRED_OLLAMA_EMBED_MODELS) {
    const hit = normalized.find((m) => matchesPrefix(m.lower, candidate.prefix));
    if (hit) {
      return {
        model: hit.raw,
        preset: candidate.preset,
        dimensions: candidate.dimensions,
      };
    }
  }

  const genericHit = normalized.find((m) => GENERIC_EMBED_MODEL_RE.test(m.lower));
  if (genericHit) {
    return {
      model: genericHit.raw,
      preset: 'custom',
      dimensions: 768,
    };
  }

  return null;
}

/**
 * Fast, cached, localhost-only auto-detection for a running Ollama server with an
 * installed embedding model (`bge-m3`, `qwen3-embedding`, `nomic-embed-text`, etc.).
 *
 * - Strictly enforces a <= 400ms timeout cap so offline machines never stall.
 * - Strictly refuses non-localhost endpoints (SSRF guard).
 * - Never throws; returns `{ available: false }` cleanly when Ollama is stopped.
 */
export async function detectLocalOllamaEmbedding(
  options?: DetectLocalOllamaEmbeddingOptions
): Promise<LocalOllamaEmbeddingDetection> {
  const endpoint = (options?.endpoint?.trim() || DEFAULT_LOCAL_OLLAMA_URL).replace(
    /\/+$/,
    ''
  );
  const timeoutMs = Math.min(
    MAX_AUTO_DETECT_TIMEOUT_MS,
    Math.max(50, Math.floor(options?.timeoutMs ?? DEFAULT_AUTO_DETECT_TIMEOUT_MS))
  );
  const cacheTtlMs = Math.max(
    0,
    Math.floor(options?.cacheTtlMs ?? DEFAULT_AUTO_DETECT_CACHE_TTL_MS)
  );
  const useCache = !options?.bypassCache && !options?.fetchImpl && cacheTtlMs > 0;
  const cacheKey = `${endpoint}|${(options?.preferredModels ?? []).join(',')}`;

  if (useCache) {
    const hit = ollamaAutoDetectCache.get(cacheKey);
    if (hit && hit.expiresAtMs > Date.now()) {
      return { ...hit.result, cached: true };
    }
  }

  const startMs = performance.now();
  const finalize = (
    payload: Omit<LocalOllamaEmbeddingDetection, 'cached' | 'latencyMs'>
  ): LocalOllamaEmbeddingDetection => {
    const result: Omit<LocalOllamaEmbeddingDetection, 'cached'> = {
      ...payload,
      latencyMs: Math.round((performance.now() - startMs) * 100) / 100,
    };
    if (useCache) {
      ollamaAutoDetectCache.set(cacheKey, {
        expiresAtMs: Date.now() + cacheTtlMs,
        result,
      });
    }
    return { ...result, cached: false };
  };

  if (!isLocalhostEndpoint(endpoint)) {
    return finalize({
      available: false,
      endpoint,
      installedModels: [],
      error: `Refused to auto-detect non-localhost Ollama endpoint: "${endpoint}"`,
    });
  }

  const fetchImpl = options?.fetchImpl ?? globalThis.fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const res = await fetchImpl(`${endpoint}/api/tags`, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: controller.signal,
    });
    if (!res.ok) {
      return finalize({
        available: false,
        endpoint,
        installedModels: [],
        error: `Ollama /api/tags returned HTTP ${res.status}`,
      });
    }
    const data = (await res.json()) as {
      models?: Array<{ name?: string; model?: string }>;
    };
    const installedModels: string[] = [];
    const seen = new Set<string>();
    if (Array.isArray(data.models)) {
      for (const m of data.models) {
        const name = (m?.name ?? m?.model ?? '').trim();
        if (name && !seen.has(name)) {
          seen.add(name);
          installedModels.push(name);
        }
      }
    }

    const selected = selectInstalledOllamaEmbedModel(
      installedModels,
      options?.preferredModels
    );
    if (!selected) {
      return finalize({
        available: false,
        endpoint,
        installedModels,
        error: 'Ollama is running but no embedding model is installed',
      });
    }

    return finalize({
      available: true,
      endpoint,
      model: selected.model,
      preset: selected.preset,
      dimensions: selected.dimensions,
      installedModels,
    });
  } catch (err) {
    return finalize({
      available: false,
      endpoint,
      installedModels: [],
      error: err instanceof Error ? err.message : String(err),
    });
  } finally {
    clearTimeout(timer);
  }
}

export interface AutoLocalEmbeddingProviderOptions {
  endpoint?: string;
  preferredModel?: string;
  fallbackDimensions?: number;
  detectTimeoutMs?: number;
  requestTimeoutMs?: number;
  bypassCache?: boolean;
  fetchImpl?: typeof fetch;
}

/**
 * Zero-config auto-detecting local embedding provider (`provider: "auto"`).
 *
 * Probes localhost Ollama once (<=400ms, cached) for an installed embedding model
 * (`bge-m3`, `qwen3-embedding`, `nomic-embed-text`, etc.). If present, routes embeddings
 * through local Ollama with automatic fallback; otherwise silently uses zero-dependency
 * `HashLocalEmbeddingProvider` with zero errors.
 */
export class AutoLocalEmbeddingProvider implements EmbeddingProvider {
  private readonly endpoint: string;
  private readonly preferredModel?: string;
  private readonly detectTimeoutMs?: number;
  private readonly requestTimeoutMs?: number;
  private readonly bypassCache?: boolean;
  private readonly fetchImpl?: typeof fetch;
  private readonly fallback: HashLocalEmbeddingProvider;

  private resolvedProvider: EmbeddingProvider | null = null;
  private resolutionPromise: Promise<EmbeddingProvider> | null = null;
  private lastDetection: LocalOllamaEmbeddingDetection | null = null;

  constructor(options: AutoLocalEmbeddingProviderOptions = {}) {
    this.endpoint = (options.endpoint?.trim() || DEFAULT_LOCAL_OLLAMA_URL).replace(
      /\/+$/,
      ''
    );
    this.preferredModel = options.preferredModel?.trim() || undefined;
    this.detectTimeoutMs = options.detectTimeoutMs;
    this.requestTimeoutMs = options.requestTimeoutMs;
    this.bypassCache = options.bypassCache;
    this.fetchImpl = options.fetchImpl;
    this.fallback = new HashLocalEmbeddingProvider({
      dimensions: options.fallbackDimensions ?? 256,
    });
  }

  get name(): string {
    return this.resolvedProvider ? this.resolvedProvider.name : 'local';
  }

  get model(): string {
    if (this.resolvedProvider instanceof OpenAICompatibleEmbeddingProvider) {
      return this.resolvedProvider.model;
    }
    return this.fallback.model;
  }

  get dimensions(): number {
    return this.resolvedProvider
      ? this.resolvedProvider.dimensions
      : this.fallback.dimensions;
  }

  get detection(): LocalOllamaEmbeddingDetection | null {
    return this.lastDetection;
  }

  /** Eagerly resolve whether local Ollama embedding is active or fall back to hash-local. */
  async resolve(): Promise<EmbeddingProvider> {
    if (this.resolvedProvider) {
      return this.resolvedProvider;
    }
    if (!this.resolutionPromise) {
      this.resolutionPromise = this.detectAndBuild().finally(() => {
        this.resolutionPromise = null;
      });
    }
    return this.resolutionPromise;
  }

  private async detectAndBuild(): Promise<EmbeddingProvider> {
    const det = await detectLocalOllamaEmbedding({
      endpoint: this.endpoint,
      timeoutMs: this.detectTimeoutMs,
      bypassCache: this.bypassCache,
      preferredModels: this.preferredModel ? [this.preferredModel] : undefined,
      fetchImpl: this.fetchImpl,
    });
    this.lastDetection = det;

    if (det.available && det.model) {
      this.resolvedProvider = new OpenAICompatibleEmbeddingProvider({
        mode: 'ollama',
        baseUrl: det.endpoint,
        model: det.model,
        dimensions: det.dimensions,
        timeoutMs: this.requestTimeoutMs,
        fetchImpl: this.fetchImpl,
        fallbackProvider: this.fallback,
      });
    } else {
      this.resolvedProvider = this.fallback;
    }
    return this.resolvedProvider;
  }

  async embed(texts: string[]): Promise<number[][]> {
    if (texts.length === 0) return [];
    const provider = await this.resolve();
    try {
      return await provider.embed(texts);
    } catch {
      this.resolvedProvider = this.fallback;
      return this.fallback.embed(texts);
    }
  }

  async embedQuery(text: string): Promise<number[]> {
    const provider = await this.resolve();
    try {
      return provider.embedQuery
        ? await provider.embedQuery(text)
        : ((await provider.embed([text]))[0] ?? []);
    } catch {
      this.resolvedProvider = this.fallback;
      return this.fallback.embedQuery(text);
    }
  }
}

/** Disabled embedding provider used when `config.embedding.provider === "none"`. */
export class NoopEmbeddingProvider implements EmbeddingProvider {
  readonly name = 'none';
  readonly model = 'none';
  readonly dimensions = 0;

  async embed(texts: string[]): Promise<number[][]> {
    return texts.map(() => []);
  }

  async embedQuery(): Promise<number[]> {
    return [];
  }
}

export type EmbeddingProviderConfigInput = Omit<
  VaultConfig['embedding'],
  'provider'
> & {
  provider?: VaultConfig['embedding']['provider'] | 'auto';
};

/** Factory creating the configured EmbeddingProvider from VaultConfig.embedding (supports `provider: "auto"`). */
export function createEmbeddingProvider(
  config?: EmbeddingProviderConfigInput,
  options?: { fetchImpl?: typeof fetch; fallbackToLocal?: boolean }
): EmbeddingProvider {
  const provider = (config?.provider as string | undefined) ?? 'local';
  if (provider === 'none') {
    return new NoopEmbeddingProvider();
  }
  if (provider === 'auto') {
    return new AutoLocalEmbeddingProvider({
      endpoint: config?.baseUrl,
      preferredModel: config?.model,
      fallbackDimensions: config?.dimensions ?? 256,
      fetchImpl: options?.fetchImpl,
    });
  }
  if (provider === 'openai' || provider === 'ollama') {
    const fallbackProvider = options?.fallbackToLocal
      ? new HashLocalEmbeddingProvider({ dimensions: config?.dimensions ?? 256 })
      : undefined;
    return new OpenAICompatibleEmbeddingProvider({
      mode: provider,
      baseUrl: config?.baseUrl,
      apiKeyEnv: config?.apiKeyEnv,
      model: config?.model,
      dimensions: config?.dimensions,
      fetchImpl: options?.fetchImpl,
      fallbackProvider,
    });
  }
  return new HashLocalEmbeddingProvider({
    dimensions: config?.dimensions ?? 256,
  });
}
