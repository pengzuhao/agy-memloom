export {
  DAEMON_PROTOCOL_VERSION,
  DEFAULT_DAEMON_CLIENT_TIMEOUT_MS,
  MAX_DAEMON_LINE_BYTES,
  generateDaemonToken,
  isPidAlive,
  parseDaemonDiscovery,
  readDaemonDiscoverySync,
  resolveDaemonDiscoveryPath,
  resolveDefaultSocketPath,
  verifyTokenTimingSafe,
  writeDaemonDiscoveryAtomic,
  type DaemonDiscoveryInfo,
  type DaemonMethod,
  type DaemonPingResult,
  type DaemonRpcError,
  type DaemonRpcRequest,
  type DaemonRpcResponse,
  type DaemonTransportKind,
} from './protocol.js';

export {
  MemLoomDaemonServer,
  type MemLoomDaemonServerOptions,
} from './server.js';

export {
  callDaemonRpc,
  tryDaemonGet,
  tryDaemonPing,
  tryDaemonPrefetch,
  tryDaemonSearch,
  type DaemonClientCallOptions,
} from './client.js';
