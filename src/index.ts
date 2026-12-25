/**
 * MemLoom — Local-first personal knowledge base and AI Agent memory engine.
 * Public library entry point.
 */

export * from './types.js';
export * from './config.js';
export * from './vault/index.js';
export * from './index/index.js';
export * from './connectors/index.js';
export * from './distiller/index.js';
export * from './dream/index.js';
export * from './observational/index.js';
export {
  MemLoomEngine,
  resolveVaultDir,
  type ConnectorStatusItem,
  type DoctorCheck,
  type DoctorReport,
  type EngineStats,
  type EvaluateInboxOptions,
  type EvaluateInboxResult,
  type EvaluatedInboxItem,
  type EvaluatedInboxSimilar,
  type ImportContentInput,
  type ImportContentResult,
  type ImportFileBufferOptions,
  type ImportFileBufferResult,
  type ImportFileItem,
  type MemLoomEngineOptions,
  type MemoryMdDocument,
  type ReindexResult,
  type SaveMemoryResult,
  type SwitchEmbeddingPresetInput,
  type SwitchEmbeddingPresetResult,
  type WikiPageEntry,
} from './service.js';
export {
  MEMLOOM_APP_MIME_TYPE,
  MEMLOOM_APP_RESOURCE_URI,
  createMemLoomMcpServer,
  startMcpStdioServer,
} from './mcp/server.js';
export {
  createMemLoomHttpServer,
  createMemLoomRequestHandler,
  startMemLoomServer,
  type StartedMemLoomServer,
} from './server/http-server.js';
export { renderWebUI } from './server/ui.js';
export { createCliProgram } from './cli/index.js';
