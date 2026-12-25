import { isZeroTokenModeEnabled } from '../config.js';
import {
  EMBEDDING_PRESET_IDS,
  type EmbeddingPresetId,
  type EmbeddingPresetInfo,
  type EmbeddingProvider,
  type EmbeddingTestResult,
  type OllamaProbeResult,
  type VaultConfig,
} from '../types.js';
import {
  AutoLocalEmbeddingProvider,
  HashLocalEmbeddingProvider,
  NoopEmbeddingProvider,
  OpenAICompatibleEmbeddingProvider,
  clearLocalOllamaAutoDetectCache,
  detectLocalOllamaEmbedding,
  type AutoLocalEmbeddingProviderOptions,
  type DetectLocalOllamaEmbeddingOptions,
  type EmbeddingProviderConfigInput,
  type LocalOllamaEmbeddingDetection,
} from './embeddings.js';

export {
  AutoLocalEmbeddingProvider,
  clearLocalOllamaAutoDetectCache,
  detectLocalOllamaEmbedding,
  type AutoLocalEmbeddingProviderOptions,
  type DetectLocalOllamaEmbeddingOptions,
  type EmbeddingProviderConfigInput,
  type LocalOllamaEmbeddingDetection,
};

export const DEFAULT_OLLAMA_ENDPOINT = 'http://127.0.0.1:11434';
export const DEFAULT_OPENAI_ENDPOINT = 'https://api.openai.com/v1';

/**
 * Curated semantic embedding presets for CLI, MCP, and Web UI selection.
 * Never embeds plaintext API keys; remote providers read keys strictly from `apiKeyEnv`.
 */
export const EMBEDDING_PRESETS: readonly EmbeddingPresetInfo[] = [
  {
    id: 'hash-local',
    label: 'Hash Local (Zero-Setup)',
    provider: 'local',
    model: 'hash-local-v1',
    dimensions: 256,
    description:
      'Zero-dependency deterministic CJK + English feature hashing. Instant offline fallback with zero external setup.',
  },
  {
    id: 'ollama-bge-m3',
    label: 'Ollama bge-m3 (Bilingual ZH/EN)',
    provider: 'ollama',
    model: 'bge-m3',
    dimensions: 1024,
    endpoint: DEFAULT_OLLAMA_ENDPOINT,
    description:
      'Local multilingual semantic embedding model via Ollama. Best overall accuracy for Chinese + English notes.',
    installHint: 'ollama pull bge-m3',
    bilingualRecommended: true,
  },
  {
    id: 'ollama-nomic',
    label: 'Ollama nomic-embed-text',
    provider: 'ollama',
    model: 'nomic-embed-text',
    dimensions: 768,
    endpoint: DEFAULT_OLLAMA_ENDPOINT,
    description:
      'Fast, lightweight local Ollama embedding model great for English technical docs and code notes.',
    installHint: 'ollama pull nomic-embed-text',
  },
  {
    id: 'ollama-qwen3',
    label: 'Ollama qwen3-embedding',
    provider: 'ollama',
    model: 'qwen3-embedding',
    dimensions: 1024,
    endpoint: DEFAULT_OLLAMA_ENDPOINT,
    description:
      'Local Qwen3 multilingual semantic embeddings via Ollama with strong Chinese + code retrieval quality.',
    installHint: 'ollama pull qwen3-embedding',
    bilingualRecommended: true,
  },
  {
    id: 'openai-small',
    label: 'OpenAI text-embedding-3-small',
    provider: 'openai',
    model: 'text-embedding-3-small',
    dimensions: 1536,
    endpoint: DEFAULT_OPENAI_ENDPOINT,
    apiKeyEnv: 'OPENAI_API_KEY',
    description:
      'Cloud OpenAI semantic embeddings using OPENAI_API_KEY from your shell environment (never stored in config).',
  },
  {
    id: 'custom',
    label: 'Custom OpenAI-Compatible',
    provider: 'openai',
    model: 'text-embedding-3-small',
    dimensions: 1536,
    endpoint: DEFAULT_OPENAI_ENDPOINT,
    apiKeyEnv: 'OPENAI_API_KEY',
    description:
      'Any OpenAI-compatible or self-hosted /v1/embeddings endpoint configured via environment variable.',
  },
] as const;

const PRESET_MAP = new Map<EmbeddingPresetId, EmbeddingPresetInfo>(
  EMBEDDING_PRESETS.map((p) => [p.id, p])
);

const VALID_PRESET_ID_SET = new Set<string>(EMBEDDING_PRESET_IDS);

/** Return metadata for a named embedding preset, throwing cleanly if unknown. */
export function getEmbeddingPreset(id: EmbeddingPresetId): EmbeddingPresetInfo {
  const preset = PRESET_MAP.get(id);
  if (!preset) {
    throw new Error(
      `Unknown embedding preset "${String(id)}". Supported presets: ${EMBEDDING_PRESET_IDS.join(', ')}`
    );
  }
  return { ...preset };
}

/** Infer the active EmbeddingPresetId from a VaultConfig.embedding section. */
export function resolveEmbeddingPresetId(
  config?: VaultConfig['embedding']
): EmbeddingPresetId {
  if (config?.preset && VALID_PRESET_ID_SET.has(config.preset)) {
    return config.preset;
  }
  const provider = config?.provider ?? 'local';
  const model = config?.model?.trim().toLowerCase() ?? '';
  if (provider === 'local' || provider === 'none') {
    return 'hash-local';
  }
  if (provider === 'ollama') {
    if (model.startsWith('bge-m3')) return 'ollama-bge-m3';
    if (model.startsWith('nomic-embed-text')) return 'ollama-nomic';
    if (model.startsWith('qwen3-embedding')) return 'ollama-qwen3';
    return 'custom';
  }
  if (provider === 'openai') {
    if (
      (!model || model === 'text-embedding-3-small') &&
      (!config?.baseUrl ||
        config.baseUrl.replace(/\/+$/, '') === DEFAULT_OPENAI_ENDPOINT)
    ) {
      return 'openai-small';
    }
    return 'custom';
  }
  return 'hash-local';
}

/**
 * Build a sanitized `VaultConfig['embedding']` object from a preset + optional overrides.
 * Never accepts or stores plaintext API keys — only `apiKeyEnv`.
 */
export function resolveEmbeddingConfigFromPreset(input: {
  preset: EmbeddingPresetId;
  model?: string;
  endpoint?: string;
  apiKeyEnv?: string;
  dimensions?: number;
}): VaultConfig['embedding'] {
  const presetInfo = getEmbeddingPreset(input.preset);
  const resolved: VaultConfig['embedding'] = {
    preset: presetInfo.id,
    provider: presetInfo.provider,
    model: input.model?.trim() || presetInfo.model,
    dimensions:
      input.dimensions && input.dimensions > 0
        ? Math.floor(input.dimensions)
        : presetInfo.dimensions,
  };

  const endpoint = input.endpoint?.trim() || presetInfo.endpoint;
  if (endpoint) {
    resolved.baseUrl = endpoint.replace(/\/+$/, '');
  }

  const apiKeyEnv = input.apiKeyEnv?.trim() || presetInfo.apiKeyEnv;
  if (apiKeyEnv) {
    resolved.apiKeyEnv = apiKeyEnv;
  }

  return resolved;
}

export interface ResilientEmbeddingProviderOptions {
  primary: EmbeddingProvider;
  fallback?: EmbeddingProvider;
  preset: EmbeddingPresetId;
  model: string;
  endpoint?: string;
  apiKeyEnv?: string;
}

/**
 * Embedding provider wrapper that executes against a primary semantic provider
 * (Ollama / OpenAI-compatible) and automatically falls back to `HashLocalEmbeddingProvider`
 * on network/5xx/auth errors, recording `fallbackActive` and `fallbackReason` instead of
 * crashing search or indexing.
 */
export class ResilientEmbeddingProvider implements EmbeddingProvider {
  readonly preset: EmbeddingPresetId;
  readonly model: string;
  readonly endpoint?: string;
  readonly apiKeyEnv?: string;
  private readonly primary: EmbeddingProvider;
  private readonly fallback: EmbeddingProvider;
  private _fallbackActive = false;
  private _fallbackReason?: string;

  constructor(options: ResilientEmbeddingProviderOptions) {
    this.primary = options.primary;
    this.fallback =
      options.fallback ?? new HashLocalEmbeddingProvider({ dimensions: 256 });
    this.preset = options.preset;
    this.model = options.model;
    this.endpoint = options.endpoint;
    this.apiKeyEnv = options.apiKeyEnv;
  }

  get name(): string {
    return this.primary.name;
  }

  get dimensions(): number {
    return this.primary.dimensions;
  }

  get fallbackActive(): boolean {
    return this._fallbackActive;
  }

  get fallbackReason(): string | undefined {
    return this._fallbackReason;
  }

  private isBlockedByZeroTokenMode(): boolean {
    if (!isZeroTokenModeEnabled()) return false;
    if (this.primary.name === 'local' || this.primary.name === 'none') {
      return false;
    }
    if (this.endpoint && isLocalhostUrl(this.endpoint)) {
      return false;
    }
    return true;
  }

  async embed(texts: string[]): Promise<number[][]> {
    if (texts.length === 0) return [];
    if (this.isBlockedByZeroTokenMode()) {
      this._fallbackActive = true;
      this._fallbackReason =
        'MEMLOOM_ZERO_TOKEN_MODE is enabled; remote embedding calls are disabled';
      return this.fallback.embed(texts);
    }
    try {
      const vectors = await this.primary.embed(texts);
      this._fallbackActive = false;
      this._fallbackReason = undefined;
      return vectors;
    } catch (err) {
      this._fallbackActive = true;
      this._fallbackReason =
        err instanceof Error ? err.message : String(err);
      return this.fallback.embed(texts);
    }
  }

  async embedQuery(text: string): Promise<number[]> {
    if (this.isBlockedByZeroTokenMode()) {
      this._fallbackActive = true;
      this._fallbackReason =
        'MEMLOOM_ZERO_TOKEN_MODE is enabled; remote embedding calls are disabled';
      return this.fallback.embedQuery
        ? this.fallback.embedQuery(text)
        : ((await this.fallback.embed([text]))[0] ?? []);
    }
    try {
      const vec = this.primary.embedQuery
        ? await this.primary.embedQuery(text)
        : ((await this.primary.embed([text]))[0] ?? []);
      this._fallbackActive = false;
      this._fallbackReason = undefined;
      return vec;
    } catch (err) {
      this._fallbackActive = true;
      this._fallbackReason =
        err instanceof Error ? err.message : String(err);
      return this.fallback.embedQuery
        ? this.fallback.embedQuery(text)
        : ((await this.fallback.embed([text]))[0] ?? []);
    }
  }
}

/** Internal provider used when a required `apiKeyEnv` variable is missing in `process.env`. */
class MissingApiKeyEmbeddingProvider implements EmbeddingProvider {
  readonly name: string;
  readonly model: string;
  readonly dimensions: number;
  private readonly apiKeyEnv: string;

  constructor(params: {
    name: string;
    model: string;
    dimensions: number;
    apiKeyEnv: string;
  }) {
    this.name = params.name;
    this.model = params.model;
    this.dimensions = params.dimensions;
    this.apiKeyEnv = params.apiKeyEnv;
  }

  async embed(): Promise<number[][]> {
    throw new Error(
      `Missing API key in environment variable "${this.apiKeyEnv}"`
    );
  }

  async embedQuery(): Promise<number[]> {
    throw new Error(
      `Missing API key in environment variable "${this.apiKeyEnv}"`
    );
  }
}

export interface CreateEmbeddingProviderFromConfigOptions {
  /** Custom fetch implementation (useful for unit tests). */
  fetchImpl?: typeof fetch;
  /** Request timeout in milliseconds for remote/Ollama calls. Defaults to 15000. */
  timeoutMs?: number;
  /** Dimensions for the local hash fallback provider. Defaults to 256. */
  fallbackDimensions?: number;
  /** Optional custom environment map for reading `apiKeyEnv` (defaults to `process.env`). */
  env?: Record<string, string | undefined>;
}

/**
 * Create a live `EmbeddingProvider` from `VaultConfig['embedding']` with preset
 * defaults, environment-only API key resolution (`process.env[apiKeyEnv]`), and
 * resilient fallback to `HashLocalEmbeddingProvider` for Ollama/OpenAI providers.
 */
export function createEmbeddingProviderFromConfig(
  config?: EmbeddingProviderConfigInput,
  options?: CreateEmbeddingProviderFromConfigOptions
): EmbeddingProvider {
  const providerType = (config?.provider as string | undefined) ?? 'local';
  if (providerType === 'none') {
    return new NoopEmbeddingProvider();
  }

  if (providerType === 'auto') {
    return new AutoLocalEmbeddingProvider({
      endpoint: config?.baseUrl?.trim() || DEFAULT_OLLAMA_ENDPOINT,
      preferredModel: config?.model?.trim() || undefined,
      fallbackDimensions: options?.fallbackDimensions ?? config?.dimensions ?? 256,
      requestTimeoutMs: options?.timeoutMs,
      fetchImpl: options?.fetchImpl,
    });
  }

  const presetId = resolveEmbeddingPresetId(config as VaultConfig['embedding']);
  const presetInfo = getEmbeddingPreset(presetId);

  if (providerType === 'local') {
    return new HashLocalEmbeddingProvider({
      dimensions: config?.dimensions ?? presetInfo.dimensions ?? 256,
    });
  }

  const env = options?.env ?? process.env;
  const model = config?.model?.trim() || presetInfo.model;
  const dimensions = config?.dimensions ?? presetInfo.dimensions;
  const endpoint = (
    config?.baseUrl?.trim() ||
    presetInfo.endpoint ||
    (providerType === 'ollama' ? DEFAULT_OLLAMA_ENDPOINT : DEFAULT_OPENAI_ENDPOINT)
  ).replace(/\/+$/, '');
  const apiKeyEnv = config?.apiKeyEnv?.trim() || presetInfo.apiKeyEnv;
  const resolvedApiKey = apiKeyEnv ? env[apiKeyEnv]?.trim() : undefined;

  const fallback = new HashLocalEmbeddingProvider({
    dimensions: options?.fallbackDimensions ?? 256,
  });

  // For OpenAI cloud endpoints requiring an env key, fail fast cleanly into resilient fallback
  // instead of sending unauthenticated requests if the env variable is unset.
  if (
    providerType === 'openai' &&
    apiKeyEnv &&
    !resolvedApiKey &&
    !isLocalhostUrl(endpoint)
  ) {
    return new ResilientEmbeddingProvider({
      primary: new MissingApiKeyEmbeddingProvider({
        name: 'openai',
        model,
        dimensions,
        apiKeyEnv,
      }),
      fallback,
      preset: presetId,
      model,
      endpoint,
      apiKeyEnv,
    });
  }

  const primary = new OpenAICompatibleEmbeddingProvider({
    mode: providerType === 'ollama' ? 'ollama' : 'openai',
    baseUrl: endpoint,
    apiKey: resolvedApiKey,
    model,
    dimensions,
    timeoutMs: options?.timeoutMs,
    fetchImpl: options?.fetchImpl,
  });

  return new ResilientEmbeddingProvider({
    primary,
    fallback,
    preset: presetId,
    model,
    endpoint,
    apiKeyEnv,
  });
}

/** Check whether a URL targets localhost (`127.0.0.1`, `localhost`, `::1`). */
export function isLocalhostUrl(rawUrl: string): boolean {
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

interface OllamaTagsResponse {
  models?: Array<{ name?: string; model?: string }>;
}

/**
 * Probe a localhost Ollama daemon (`/api/tags`) with strict localhost-only enforcement
 * (preventing SSRF) and a short timeout. Never throws when Ollama is offline.
 */
export async function probeOllamaLocal(
  endpoint = DEFAULT_OLLAMA_ENDPOINT,
  timeoutMs = 1500,
  fetchImpl: typeof fetch = globalThis.fetch
): Promise<OllamaProbeResult> {
  const trimmed = endpoint.trim().replace(/\/+$/, '');
  if (!isLocalhostUrl(trimmed)) {
    return {
      reachable: false,
      endpoint: trimmed,
      models: [],
      error: `Refused to probe non-localhost Ollama endpoint: "${trimmed}"`,
    };
  }

  const tagsUrl = `${trimmed}/api/tags`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(100, timeoutMs));

  try {
    const res = await fetchImpl(tagsUrl, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: controller.signal,
    });

    if (!res.ok) {
      return {
        reachable: false,
        endpoint: trimmed,
        models: [],
        error: `Ollama /api/tags returned HTTP ${res.status}`,
      };
    }

    const payload = (await res.json()) as OllamaTagsResponse;
    const names: string[] = [];
    const seen = new Set<string>();
    if (Array.isArray(payload.models)) {
      for (const m of payload.models) {
        const name = (m?.name ?? m?.model ?? '').trim();
        if (name && !seen.has(name)) {
          seen.add(name);
          names.push(name);
        }
      }
    }

    return {
      reachable: true,
      endpoint: trimmed,
      models: names,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      reachable: false,
      endpoint: trimmed,
      models: [],
      error: msg,
    };
  } finally {
    clearTimeout(timer);
  }
}

/** Extract provider metadata (`model`, `preset`, `fallbackActive`, `fallbackReason`) from any EmbeddingProvider. */
export function inspectEmbeddingProvider(provider: EmbeddingProvider): {
  provider: 'local' | 'ollama' | 'openai' | 'none';
  preset?: EmbeddingPresetId;
  model: string;
  dimensions: number;
  endpoint?: string;
  apiKeyEnv?: string;
  fallbackActive: boolean;
  fallbackReason?: string;
} {
  if (provider instanceof ResilientEmbeddingProvider) {
    const provName = normalizeProviderType(provider.name);
    return {
      provider: provName,
      preset: provider.preset,
      model: provider.model,
      dimensions: provider.dimensions,
      endpoint: provider.endpoint,
      apiKeyEnv: provider.apiKeyEnv,
      fallbackActive: provider.fallbackActive,
      fallbackReason: provider.fallbackReason,
    };
  }
  if (provider instanceof AutoLocalEmbeddingProvider) {
    const provName = normalizeProviderType(provider.name);
    const det = provider.detection;
    return {
      provider: provName,
      preset: det?.available && det.preset ? det.preset : 'hash-local',
      model: provider.model,
      dimensions: provider.dimensions,
      ...(det?.available ? { endpoint: det.endpoint } : {}),
      fallbackActive: false,
    };
  }
  if (provider instanceof HashLocalEmbeddingProvider) {
    return {
      provider: 'local',
      preset: 'hash-local',
      model: provider.model,
      dimensions: provider.dimensions,
      fallbackActive: false,
    };
  }
  if (provider instanceof OpenAICompatibleEmbeddingProvider) {
    const provName = normalizeProviderType(provider.name);
    return {
      provider: provName,
      model: provider.model,
      dimensions: provider.dimensions,
      endpoint: provider.baseUrl,
      fallbackActive: false,
    };
  }
  if (provider instanceof NoopEmbeddingProvider) {
    return {
      provider: 'none',
      preset: 'hash-local',
      model: provider.model,
      dimensions: 0,
      fallbackActive: false,
    };
  }
  return {
    provider: normalizeProviderType(provider.name),
    model: provider.name,
    dimensions: provider.dimensions,
    fallbackActive: false,
  };
}

function normalizeProviderType(
  name: string
): 'local' | 'ollama' | 'openai' | 'none' {
  if (name === 'ollama' || name === 'openai' || name === 'none') {
    return name;
  }
  return 'local';
}

/**
 * Execute a live embedding smoke test against the active provider and return
 * latency, actual vector dimensions, fallback state, and error details.
 */
export async function testEmbeddingProvider(
  provider: EmbeddingProvider,
  sampleText = 'MemLoom semantic embedding health check / 本地语义检索测试'
): Promise<EmbeddingTestResult> {
  const start = performance.now();
  const initialInfo = inspectEmbeddingProvider(provider);

  if (provider.dimensions <= 0 && provider.name === 'none') {
    return {
      ok: true,
      provider: provider.name,
      model: initialInfo.model,
      dimensions: 0,
      latencyMs: roundMs(performance.now() - start),
      fallbackActive: false,
    };
  }

  try {
    const vectors = await provider.embed([sampleText]);
    const latencyMs = roundMs(performance.now() - start);
    const afterInfo = inspectEmbeddingProvider(provider);
    const vec = vectors[0] ?? [];

    if (afterInfo.fallbackActive) {
      return {
        ok: false,
        provider: afterInfo.provider,
        model: afterInfo.model,
        dimensions: vec.length,
        latencyMs,
        fallbackActive: true,
        error: afterInfo.fallbackReason ?? 'Primary embedding provider unavailable; using hash-local fallback',
      };
    }

    if (vec.length === 0 || vec.some((v) => !Number.isFinite(v))) {
      return {
        ok: false,
        provider: afterInfo.provider,
        model: afterInfo.model,
        dimensions: vec.length,
        latencyMs,
        fallbackActive: false,
        error: 'Embedding provider returned an empty or non-finite vector',
      };
    }

    return {
      ok: true,
      provider: afterInfo.provider,
      model: afterInfo.model,
      dimensions: vec.length,
      latencyMs,
      fallbackActive: false,
    };
  } catch (err) {
    return {
      ok: false,
      provider: initialInfo.provider,
      model: initialInfo.model,
      dimensions: 0,
      latencyMs: roundMs(performance.now() - start),
      fallbackActive: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

function roundMs(ms: number): number {
  return Math.round(ms * 100) / 100;
}
