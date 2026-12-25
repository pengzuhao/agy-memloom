export {
  CJK_STOP_UNIGRAMS,
  buildFtsQueries,
  buildFtsTrigramQuery,
  buildMatchedSnippet,
  computeQueryMatchInfo,
  extractCjkTokens,
  extractLexicalTokens,
  quoteFtsTerm,
  tokenizeForFts,
  type ParsedFtsQueries,
  type QueryMatchInfo,
} from './tokenizer.js';

export {
  HashLocalEmbeddingProvider,
  NoopEmbeddingProvider,
  OpenAICompatibleEmbeddingProvider,
  cosineSimilarity,
  createEmbeddingProvider,
  deserializeVector,
  normalizeVector,
  serializeVector,
  type HashLocalEmbeddingOptions,
  type OpenAICompatibleEmbeddingOptions,
} from './embeddings.js';

export {
  DEFAULT_OLLAMA_ENDPOINT,
  DEFAULT_OPENAI_ENDPOINT,
  EMBEDDING_PRESETS,
  ResilientEmbeddingProvider,
  createEmbeddingProviderFromConfig,
  getEmbeddingPreset,
  inspectEmbeddingProvider,
  isLocalhostUrl,
  probeOllamaLocal,
  resolveEmbeddingConfigFromPreset,
  resolveEmbeddingPresetId,
  testEmbeddingProvider,
  type CreateEmbeddingProviderFromConfigOptions,
  type ResilientEmbeddingProviderOptions,
} from './embedding-presets.js';

export {
  SqliteIndexStore,
  isEntryExpired,
  isEntryValidAsOf,
  matchesAllowedScopes,
  parseAsOfTimestamp,
  resolveTrustLevel,
  type ApplySyncTransactionInput,
  type FileSyncRecord,
  type FtsMatchRow,
  type IndexEmbeddingMeta,
  type UpsertIndexRowInput,
  type VectorRecord,
} from './sqlite-index.js';

export {
  DEFAULT_HYBRID_SEARCH_CONFIG,
  computeConfidenceFactor,
  computeHitBoost,
  computeRecencyScore,
  computeScopeBoost,
  executeHybridSearch,
  resolveAllowedStatuses,
  type ExecuteHybridSearchOptions,
  type HybridSearchConfig,
} from './search.js';

export {
  SessionPrefetchTracker,
  estimatePrefetchTokens,
  formatPrefetchContext,
  prefetchMemories,
  type PrefetchMemoriesOptions,
  type SessionPrefetchTrackerOptions,
} from './prefetch.js';

export {
  findSimilarMemories,
  type FindSimilarInput,
} from './similarity.js';

export {
  DEFAULT_GRAPH_MAX_NODES,
  DEFAULT_GRAPH_MIN_SIMILARITY,
  DEFAULT_MAX_DIRECT_TAG_EDGES_PER_NODE,
  DEFAULT_MAX_SEMANTIC_EDGES_PER_NODE,
  DEFAULT_MAX_TAG_HUBS,
  buildKnowledgeGraph,
  extractInternalLinkTargets,
} from './graph.js';

export {
  MemoryIndexer,
  SqliteHybridIndex,
  buildEmbeddingText,
  getCatalog,
  getStats,
  prefetchMemoriesForIndex,
  reindexAll,
  removeMemory,
  upsertMemory,
  type GetEmbeddingStatusOptions,
  type SqliteHybridIndexOptions,
} from './indexer.js';
