import crypto from 'node:crypto';
import net from 'node:net';
import type {
  MemoryEntry,
  PrefetchQuery,
  PrefetchResult,
  SearchQuery,
  SearchResult,
} from '../types.js';
import {
  DEFAULT_DAEMON_CLIENT_TIMEOUT_MS,
  MAX_DAEMON_LINE_BYTES,
  readDaemonDiscoverySync,
  type DaemonDiscoveryInfo,
  type DaemonMethod,
  type DaemonPingResult,
  type DaemonRpcRequest,
  type DaemonRpcResponse,
} from './protocol.js';

export interface DaemonClientCallOptions {
  /** Fast connect + response timeout in ms (defaults to `150` for hook latency). */
  timeoutMs?: number;
  /** Optional pre-read discovery info (avoids re-reading `daemon.json`). */
  discovery?: DaemonDiscoveryInfo | null;
}

/**
 * Send a single authenticated JSON-RPC call to a live local MemLoom daemon.
 * Returns `null` cleanly if no daemon is running, the daemon is unreachable,
 * or the call exceeds `timeoutMs` — enabling seamless cold in-process fallback.
 */
export async function callDaemonRpc<T = unknown>(
  vaultPath: string,
  method: DaemonMethod,
  params?: Record<string, unknown>,
  options?: DaemonClientCallOptions
): Promise<T | null> {
  const discovery =
    options?.discovery !== undefined
      ? options.discovery
      : readDaemonDiscoverySync(vaultPath);
  if (!discovery) {
    return null;
  }

  const timeoutMs = Math.max(
    10,
    Math.floor(options?.timeoutMs ?? DEFAULT_DAEMON_CLIENT_TIMEOUT_MS)
  );
  const reqId = crypto.randomBytes(6).toString('hex');
  const request: DaemonRpcRequest = {
    id: reqId,
    token: discovery.token,
    method,
    ...(params ? { params } : {}),
  };

  return new Promise<T | null>((resolve) => {
    let settled = false;
    let buffer = '';
    const finish = (value: T | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        socket.destroy();
      } catch {
        // Ignore
      }
      resolve(value);
    };

    const socket =
      discovery.transport === 'unix'
        ? net.createConnection({ path: discovery.socketPath! })
        : net.createConnection({
            host: discovery.host ?? '127.0.0.1',
            port: discovery.port!,
          });

    const timer = setTimeout(() => {
      finish(null);
    }, timeoutMs);
    timer.unref?.();

    socket.setEncoding('utf8');

    socket.once('connect', () => {
      try {
        socket.write(`${JSON.stringify(request)}\n`);
      } catch {
        finish(null);
      }
    });

    socket.on('data', (chunk: string) => {
      buffer += chunk;
      if (Buffer.byteLength(buffer, 'utf8') > MAX_DAEMON_LINE_BYTES) {
        finish(null);
        return;
      }
      const nlIdx = buffer.indexOf('\n');
      if (nlIdx === -1) return;
      const line = buffer.slice(0, nlIdx).trim();
      if (!line) {
        finish(null);
        return;
      }
      try {
        const res = JSON.parse(line) as DaemonRpcResponse<T>;
        if (res && res.ok === true && res.id === reqId) {
          finish(res.result);
        } else {
          finish(null);
        }
      } catch {
        finish(null);
      }
    });

    socket.once('error', () => {
      finish(null);
    });

    socket.once('close', () => {
      finish(null);
    });
  });
}

/** Fast ping against a live vault daemon (`null` if unavailable). */
export async function tryDaemonPing(
  vaultPath: string,
  timeoutMs = DEFAULT_DAEMON_CLIENT_TIMEOUT_MS
): Promise<DaemonPingResult | null> {
  return callDaemonRpc<DaemonPingResult>(vaultPath, 'ping', undefined, {
    timeoutMs,
  });
}

/** Fast turn-level prefetch via live daemon with 150ms default timeout (`null` -> cold fallback). */
export async function tryDaemonPrefetch(
  vaultPath: string,
  query: PrefetchQuery,
  timeoutMs = DEFAULT_DAEMON_CLIENT_TIMEOUT_MS
): Promise<PrefetchResult | null> {
  return callDaemonRpc<PrefetchResult>(
    vaultPath,
    'prefetch',
    query as unknown as Record<string, unknown>,
    { timeoutMs }
  );
}

/** Fast hybrid search via live daemon (`null` -> cold fallback). */
export async function tryDaemonSearch(
  vaultPath: string,
  query: SearchQuery,
  timeoutMs = 250
): Promise<SearchResult[] | null> {
  return callDaemonRpc<SearchResult[]>(
    vaultPath,
    'search',
    query as unknown as Record<string, unknown>,
    { timeoutMs }
  );
}

/** Fast memory get via live daemon (`null` -> cold fallback). */
export async function tryDaemonGet(
  vaultPath: string,
  id: string,
  options?: { recordAccess?: boolean; timeoutMs?: number }
): Promise<MemoryEntry | null> {
  return callDaemonRpc<MemoryEntry | null>(
    vaultPath,
    'get',
    { id, recordAccess: Boolean(options?.recordAccess) },
    { timeoutMs: options?.timeoutMs ?? DEFAULT_DAEMON_CLIENT_TIMEOUT_MS }
  );
}
