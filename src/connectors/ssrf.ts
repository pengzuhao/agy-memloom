import dns from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';

export class SsrfBlockedError extends Error {
  readonly blockedUrl: string;
  readonly reason: string;

  constructor(blockedUrl: string, reason: string) {
    super(`Blocked unsafe URL "${blockedUrl}": ${reason}`);
    this.name = 'SsrfBlockedError';
    this.blockedUrl = blockedUrl;
    this.reason = reason;
  }
}

export type DnsLookupFn = (
  hostname: string
) => Promise<Array<{ address: string; family?: number }>>;

export interface SsrfValidationOptions {
  /** Custom DNS resolver (primarily for deterministic unit testing). */
  lookup?: DnsLookupFn;
}

export interface SafeFetchOptions extends SsrfValidationOptions {
  /** Request timeout in milliseconds (default 15000). */
  timeoutMs?: number;
  /** Maximum response payload in bytes (default 5MB). */
  maxBytes?: number;
  /** Maximum manual redirect hops (default 5). */
  maxRedirects?: number;
  /** Additional HTTP request headers. */
  headers?: Record<string, string>;
  /** Optional custom `fetch` implementation for testing or proxying. */
  fetchImpl?: typeof fetch;
}

export interface SafeFetchResult {
  url: string;
  finalUrl: string;
  status: number;
  contentType: string;
  bytes: Uint8Array;
  text: string;
  redirectCount: number;
}

export const DEFAULT_FETCH_TIMEOUT_MS = 15_000;
export const DEFAULT_FETCH_MAX_BYTES = 5 * 1024 * 1024;
export const DEFAULT_MAX_REDIRECTS = 5;

const BLOCKED_EXACT_HOSTNAMES = new Set([
  'localhost',
  'localhost.localdomain',
  'ip6-localhost',
  'ip6-loopback',
  'metadata',
  'metadata.google.internal',
  'metadata.goog',
  'instance-data',
]);

const BLOCKED_HOSTNAME_SUFFIXES = [
  '.localhost',
  '.local',
  '.internal',
  '.localdomain',
  '.home.arpa',
];

function isBlockedIpv4Octets(a: number, b: number, c: number, d: number): boolean {
  if (
    a < 0 || a > 255 ||
    b < 0 || b > 255 ||
    c < 0 || c > 255 ||
    d < 0 || d > 255
  ) {
    return true;
  }
  // 0.0.0.0/8 ("this network")
  if (a === 0) return true;
  // 10.0.0.0/8 (RFC1918)
  if (a === 10) return true;
  // 100.64.0.0/10 (CGNAT / Shared Address Space)
  if (a === 100 && b >= 64 && b <= 127) return true;
  // 127.0.0.0/8 (Loopback)
  if (a === 127) return true;
  // 169.254.0.0/16 (Link-local / Cloud metadata 169.254.169.254)
  if (a === 169 && b === 254) return true;
  // 172.16.0.0/12 (RFC1918)
  if (a === 172 && b >= 16 && b <= 31) return true;
  // 192.0.0.0/24 (IETF protocol assignments)
  if (a === 192 && b === 0 && c === 0) return true;
  // 192.0.2.0/24 (TEST-NET-1)
  if (a === 192 && b === 0 && c === 2) return true;
  // 192.168.0.0/16 (RFC1918)
  if (a === 192 && b === 168) return true;
  // 198.18.0.0/15 (Benchmarking)
  if (a === 198 && (b === 18 || b === 19)) return true;
  // 198.51.100.0/24 (TEST-NET-2)
  if (a === 198 && b === 51 && c === 100) return true;
  // 203.0.113.0/24 (TEST-NET-3)
  if (a === 203 && b === 0 && c === 113) return true;
  // 224.0.0.0/4 (Multicast) & 240.0.0.0/4 (Reserved/Broadcast)
  if (a >= 224) return true;

  return false;
}

function expandIpv6ToGroups(ip: string): number[] | null {
  let clean = ip.trim().toLowerCase();
  const zoneIdx = clean.indexOf('%');
  if (zoneIdx !== -1) {
    clean = clean.slice(0, zoneIdx);
  }
  if (clean.startsWith('[') && clean.endsWith(']')) {
    clean = clean.slice(1, -1);
  }

  // Handle embedded IPv4 tail (e.g. ::ffff:127.0.0.1)
  const lastColon = clean.lastIndexOf(':');
  if (lastColon !== -1 && clean.slice(lastColon + 1).includes('.')) {
    const v4Part = clean.slice(lastColon + 1);
    const octets = v4Part.split('.').map((part) => Number(part));
    if (
      octets.length !== 4 ||
      octets.some((o) => !Number.isInteger(o) || o < 0 || o > 255)
    ) {
      return null;
    }
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    clean = `${clean.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const doubleColonParts = clean.split('::');
  if (doubleColonParts.length > 2) {
    return null;
  }

  const left = doubleColonParts[0]
    ? doubleColonParts[0].split(':').filter((s) => s.length > 0)
    : [];
  const right =
    doubleColonParts.length === 2 && doubleColonParts[1]
      ? doubleColonParts[1].split(':').filter((s) => s.length > 0)
      : [];

  let groupsStr: string[];
  if (doubleColonParts.length === 2) {
    const missing = 8 - (left.length + right.length);
    if (missing < 1) return null;
    groupsStr = [...left, ...Array(missing).fill('0'), ...right];
  } else {
    if (left.length !== 8) return null;
    groupsStr = left;
  }

  const groups: number[] = [];
  for (const hex of groupsStr) {
    if (!/^[0-9a-f]{1,4}$/.test(hex)) return null;
    groups.push(parseInt(hex, 16));
  }
  return groups;
}

/**
 * Return `true` if `ip` is private, loopback, link-local, metadata, CGNAT,
 * multicast, unspecified, IPv4-mapped private IPv6, or not a valid IP literal.
 */
export function isPrivateOrBlockedIp(ip: string): boolean {
  let clean = ip.trim();
  if (clean.startsWith('[') && clean.endsWith(']')) {
    clean = clean.slice(1, -1);
  }
  const zoneIdx = clean.indexOf('%');
  if (zoneIdx !== -1) {
    clean = clean.slice(0, zoneIdx);
  }

  const family = net.isIP(clean);
  if (family === 4) {
    const octets = clean.split('.').map((p) => Number(p));
    if (octets.length !== 4) return true;
    return isBlockedIpv4Octets(octets[0], octets[1], octets[2], octets[3]);
  }

  if (family === 6) {
    const groups = expandIpv6ToGroups(clean);
    if (!groups || groups.length !== 8) return true;

    const allZero = groups.every((g) => g === 0);
    // :: (unspecified)
    if (allZero) return true;
    // ::1 (loopback)
    if (groups.slice(0, 7).every((g) => g === 0) && groups[7] === 1) {
      return true;
    }
    // ::ffff:0:0/96 (IPv4-mapped IPv6)
    if (
      groups[0] === 0 &&
      groups[1] === 0 &&
      groups[2] === 0 &&
      groups[3] === 0 &&
      groups[4] === 0 &&
      groups[5] === 0xffff
    ) {
      return isBlockedIpv4Octets(
        groups[6] >> 8,
        groups[6] & 0xff,
        groups[7] >> 8,
        groups[7] & 0xff
      );
    }
    // ::/96 deprecated IPv4-compatible
    if (groups.slice(0, 6).every((g) => g === 0)) {
      return isBlockedIpv4Octets(
        groups[6] >> 8,
        groups[6] & 0xff,
        groups[7] >> 8,
        groups[7] & 0xff
      );
    }
    // 64:ff9b::/96 (NAT64 well-known prefix)
    if (
      groups[0] === 0x0064 &&
      groups[1] === 0xff9b &&
      groups[2] === 0 &&
      groups[3] === 0 &&
      groups[4] === 0 &&
      groups[5] === 0
    ) {
      return isBlockedIpv4Octets(
        groups[6] >> 8,
        groups[6] & 0xff,
        groups[7] >> 8,
        groups[7] & 0xff
      );
    }
    // 64:ff9b:1::/48 (RFC 8215 local-use NAT64 prefix)
    if (groups[0] === 0x0064 && groups[1] === 0xff9b && groups[2] === 0x0001) {
      return true;
    }
    // ::ffff:0:0:0/96 (RFC 2765 IPv4-translated)
    if (
      groups[0] === 0 &&
      groups[1] === 0 &&
      groups[2] === 0 &&
      groups[3] === 0 &&
      groups[4] === 0xffff &&
      groups[5] === 0
    ) {
      return isBlockedIpv4Octets(
        groups[6] >> 8,
        groups[6] & 0xff,
        groups[7] >> 8,
        groups[7] & 0xff
      );
    }
    // 100::/64 (RFC 6666 discard-only)
    if (
      groups[0] === 0x0100 &&
      groups[1] === 0 &&
      groups[2] === 0 &&
      groups[3] === 0
    ) {
      return true;
    }
    // 2001::/32 (Teredo tunneling — can encapsulate private IPv4)
    if (groups[0] === 0x2001 && groups[1] === 0x0000) {
      return true;
    }
    // 2001:10::/28 & 2001:20::/28 (ORCHID / ORCHIDv2)
    if (
      groups[0] === 0x2001 &&
      ((groups[1] & 0xfff0) === 0x0010 || (groups[1] & 0xfff0) === 0x0020)
    ) {
      return true;
    }
    // 2002::/16 (6to4 embedding IPv4)
    if (groups[0] === 0x2002) {
      if (
        isBlockedIpv4Octets(
          groups[1] >> 8,
          groups[1] & 0xff,
          groups[2] >> 8,
          groups[2] & 0xff
        )
      ) {
        return true;
      }
    }
    // fc00::/7 (Unique Local Address)
    if ((groups[0] & 0xfe00) === 0xfc00) return true;
    // fe80::/10 (Link-local)
    if ((groups[0] & 0xffc0) === 0xfe80) return true;
    // fec0::/10 (Deprecated site-local)
    if ((groups[0] & 0xffc0) === 0xfec0) return true;
    // ff00::/8 (Multicast)
    if ((groups[0] & 0xff00) === 0xff00) return true;
    // 2001:db8::/32 (Documentation)
    if (groups[0] === 0x2001 && groups[1] === 0x0db8) return true;

    return false;
  }

  return true;
}

const defaultLookup: DnsLookupFn = async (hostname) => {
  const entries = await dns.lookup(hostname, { all: true, verbatim: true });
  return entries.map((e) => ({ address: e.address, family: e.family }));
};

/**
 * Create a Node `net.LookupFunction` pinned strictly to a pre-validated IP
 * address so native `http.request`/`https.request` NEVER performs a second DNS
 * lookup (eliminating TTL=0 DNS-rebinding TOCTOU).
 */
export function createPinnedDnsLookup(
  pinnedAddress: string
): (
  hostname: string,
  options: unknown,
  callback?: (...args: unknown[]) => void
) => void {
  const cleanAddr = pinnedAddress.trim().replace(/^\[|\]$/g, '');
  const family = net.isIP(cleanAddr);
  if (family !== 4 && family !== 6) {
    throw new Error(`Invalid pinned IP address: "${pinnedAddress}"`);
  }

  return (
    _hostname: string,
    lookupOptions: unknown,
    callback?: (...args: unknown[]) => void
  ): void => {
    const cb =
      typeof lookupOptions === 'function'
        ? (lookupOptions as (...args: unknown[]) => void)
        : callback;
    const opts =
      typeof lookupOptions === 'object' && lookupOptions !== null
        ? (lookupOptions as { all?: boolean })
        : {};
    if (!cb) return;
    if (opts.all) {
      cb(null, [{ address: cleanAddr, family }]);
    } else {
      cb(null, cleanAddr, family);
    }
  };
}

/**
 * Validate that `rawUrl` uses `http:` or `https:`, has no blocked local/internal
 * hostname, and resolves exclusively to public IP addresses.
 */
export async function assertSafePublicUrl(
  rawUrl: string,
  options?: SsrfValidationOptions
): Promise<{ parsedUrl: URL; resolvedAddresses: string[] }> {
  if (!rawUrl || typeof rawUrl !== 'string' || !rawUrl.trim()) {
    throw new SsrfBlockedError(String(rawUrl), 'URL must be a non-empty string');
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(rawUrl.trim());
  } catch {
    throw new SsrfBlockedError(rawUrl, 'Invalid URL syntax');
  }

  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
    throw new SsrfBlockedError(
      rawUrl,
      `Protocol "${parsedUrl.protocol}" is not allowed (only http: and https: are permitted)`
    );
  }

  if (parsedUrl.username || parsedUrl.password) {
    throw new SsrfBlockedError(
      rawUrl,
      'URLs with embedded credentials are not allowed'
    );
  }

  let hostname = parsedUrl.hostname.trim().toLowerCase();
  if (hostname.startsWith('[') && hostname.endsWith(']')) {
    hostname = hostname.slice(1, -1);
  }
  hostname = hostname.replace(/\.+$/, '');

  if (!hostname) {
    throw new SsrfBlockedError(rawUrl, 'URL hostname is empty');
  }

  if (
    BLOCKED_EXACT_HOSTNAMES.has(hostname) ||
    BLOCKED_HOSTNAME_SUFFIXES.some((suffix) => hostname.endsWith(suffix))
  ) {
    throw new SsrfBlockedError(
      rawUrl,
      `Hostname "${hostname}" is local or internal`
    );
  }

  // Direct IP literal check
  if (net.isIP(hostname) !== 0) {
    if (isPrivateOrBlockedIp(hostname)) {
      throw new SsrfBlockedError(
        rawUrl,
        `IP address "${hostname}" is private, loopback, link-local, or reserved`
      );
    }
    return { parsedUrl, resolvedAddresses: [hostname] };
  }

  // Resolve DNS and inspect ALL returned A/AAAA records
  const lookup = options?.lookup ?? defaultLookup;
  let records: Array<{ address: string; family?: number }>;
  try {
    records = await lookup(hostname);
  } catch (err: unknown) {
    throw new SsrfBlockedError(
      rawUrl,
      `DNS lookup failed for "${hostname}": ${
        err instanceof Error ? err.message : String(err)
      }`
    );
  }

  if (!Array.isArray(records) || records.length === 0) {
    throw new SsrfBlockedError(
      rawUrl,
      `DNS lookup returned no addresses for "${hostname}"`
    );
  }

  const resolvedAddresses: string[] = [];
  for (const rec of records) {
    const addr = rec?.address?.trim();
    if (!addr || isPrivateOrBlockedIp(addr)) {
      throw new SsrfBlockedError(
        rawUrl,
        `Hostname "${hostname}" resolved to private or blocked IP "${addr ?? '(empty)'}"`
      );
    }
    resolvedAddresses.push(addr);
  }

  return { parsedUrl, resolvedAddresses };
}

/**
 * Perform an SSRF-safe HTTP(S) GET fetch with:
 * - Pre-request public-IP validation via `assertSafePublicUrl`
 * - Pinned-IP native `node:http` / `node:https` connection (when `fetchImpl` is
 *   not overridden) to eliminate DNS-rebinding TOCTOU while preserving `Host`
 *   and TLS SNI `servername`
 * - Manual redirect handling (re-validating EVERY redirect hop, max 5 hops)
 * - Timeout via `AbortSignal` (default 15s)
 * - Streaming response body byte cap (default 5MB)
 */
export async function safeFetchPublicUrl(
  rawUrl: string,
  options: SafeFetchOptions = {}
): Promise<SafeFetchResult> {
  const timeoutMs = Math.max(100, options.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS);
  const maxBytes = Math.max(1024, options.maxBytes ?? DEFAULT_FETCH_MAX_BYTES);
  const maxRedirects = Math.max(0, options.maxRedirects ?? DEFAULT_MAX_REDIRECTS);
  const customFetchImpl = options.fetchImpl;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  let currentUrl = rawUrl.trim();
  let redirectCount = 0;

  let activeHeaders: Record<string, string> = {
    'User-Agent': 'MemLoom/2.2 (+https://github.com/memloom)',
    Accept:
      'text/html, text/markdown, text/plain;q=0.9, application/xhtml+xml;q=0.8, */*;q=0.1',
    ...(options.headers ?? {}),
  };

  const resolveRedirectUrl = (location: string, base: URL): URL => {
    try {
      return new URL(location, base);
    } catch {
      throw new SsrfBlockedError(
        location,
        `Malformed redirect Location header from "${base.toString()}"`
      );
    }
  };

  try {
    while (true) {
      const { parsedUrl, resolvedAddresses } = await assertSafePublicUrl(
        currentUrl,
        { lookup: options.lookup }
      );

      // Default production path: native http/https pinned strictly to pre-validated IP
      if (!customFetchImpl) {
        const hop = await executePinnedHttpGet({
          parsedUrl,
          pinnedAddress: resolvedAddresses[0]!,
          headers: activeHeaders,
          signal: controller.signal,
          maxBytes,
        });

        if (isRedirectStatus(hop.status)) {
          if (!hop.location) {
            throw new Error(
              `HTTP ${hop.status} redirect without Location header from "${currentUrl}"`
            );
          }
          redirectCount += 1;
          if (redirectCount > maxRedirects) {
            throw new SsrfBlockedError(
              currentUrl,
              `Exceeded maximum redirect hops (${maxRedirects})`
            );
          }
          const nextUrl = resolveRedirectUrl(hop.location, parsedUrl);
          if (nextUrl.origin !== parsedUrl.origin) {
            activeHeaders = stripSensitiveRedirectHeaders(activeHeaders);
          }
          currentUrl = nextUrl.toString();
          continue;
        }

        if (hop.status < 200 || hop.status >= 300) {
          throw new Error(
            `Failed to fetch "${parsedUrl.toString()}": HTTP ${hop.status} ${hop.statusMessage}`.trim()
          );
        }

        const text = new TextDecoder('utf-8', { fatal: false }).decode(hop.bytes);
        return {
          url: rawUrl.trim(),
          finalUrl: parsedUrl.toString(),
          status: hop.status,
          contentType: hop.contentType,
          bytes: hop.bytes,
          text,
          redirectCount,
        };
      }

      // Custom `fetchImpl` path (preserved for unit test mocks / proxies)
      const response = await customFetchImpl(parsedUrl.toString(), {
        method: 'GET',
        redirect: 'manual',
        signal: controller.signal,
        headers: activeHeaders,
      });

      if (isRedirectStatus(response.status)) {
        const location = response.headers.get('location');
        await response.body?.cancel?.().catch(() => undefined);
        if (!location) {
          throw new Error(
            `HTTP ${response.status} redirect without Location header from "${currentUrl}"`
          );
        }
        redirectCount += 1;
        if (redirectCount > maxRedirects) {
          throw new SsrfBlockedError(
            currentUrl,
            `Exceeded maximum redirect hops (${maxRedirects})`
          );
        }
        const nextUrl = resolveRedirectUrl(location, parsedUrl);
        if (nextUrl.origin !== parsedUrl.origin) {
          activeHeaders = stripSensitiveRedirectHeaders(activeHeaders);
        }
        currentUrl = nextUrl.toString();
        continue;
      }

      if (!response.ok) {
        await response.body?.cancel?.().catch(() => undefined);
        throw new Error(
          `Failed to fetch "${parsedUrl.toString()}": HTTP ${response.status} ${response.statusText}`.trim()
        );
      }

      const contentLengthHeader = response.headers.get('content-length');
      if (contentLengthHeader) {
        const declared = Number(contentLengthHeader);
        if (Number.isFinite(declared) && declared > maxBytes) {
          await response.body?.cancel?.().catch(() => undefined);
          throw new Error(
            `Response from "${parsedUrl.toString()}" exceeds maxBytes limit (${declared} > ${maxBytes} bytes)`
          );
        }
      }

      const bytes = await readResponseBytesWithCap(
        response,
        maxBytes,
        parsedUrl.toString()
      );
      const contentType = (
        response.headers.get('content-type') ?? 'application/octet-stream'
      )
        .split(';')[0]
        .trim()
        .toLowerCase();
      const text = new TextDecoder('utf-8', { fatal: false }).decode(bytes);

      return {
        url: rawUrl.trim(),
        finalUrl: parsedUrl.toString(),
        status: response.status,
        contentType,
        bytes,
        text,
        redirectCount,
      };
    }
  } catch (err: unknown) {
    if (err instanceof SsrfBlockedError) {
      throw err;
    }
    if ((err as Error)?.name === 'AbortError') {
      throw new Error(
        `Request timed out after ${timeoutMs}ms fetching "${currentUrl}"`
      );
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

function stripSensitiveRedirectHeaders(
  headers: Record<string, string>
): Record<string, string> {
  const cleaned: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    const lower = k.toLowerCase();
    if (
      lower === 'authorization' ||
      lower === 'cookie' ||
      lower === 'proxy-authorization'
    ) {
      continue;
    }
    cleaned[k] = v;
  }
  return cleaned;
}

function isRedirectStatus(status: number): boolean {
  return (
    status === 301 ||
    status === 302 ||
    status === 303 ||
    status === 307 ||
    status === 308
  );
}

interface PinnedHttpHopResult {
  status: number;
  statusMessage: string;
  contentType: string;
  location?: string;
  bytes: Uint8Array;
}

/**
 * Execute a single HTTP/HTTPS GET pinned to `pinnedAddress` via `node:http` /
 * `node:https` custom `lookup`, preserving the original `Host` header and TLS SNI.
 */
export function executePinnedHttpGet(params: {
  parsedUrl: URL;
  pinnedAddress: string;
  headers: Record<string, string>;
  signal: AbortSignal;
  maxBytes: number;
}): Promise<PinnedHttpHopResult> {
  const { parsedUrl, pinnedAddress, headers, signal, maxBytes } = params;
  const isHttps = parsedUrl.protocol === 'https:';
  const bareHostname = parsedUrl.hostname.replace(/^\[|\]$/g, '');
  const defaultPort = isHttps ? 443 : 80;
  const port = parsedUrl.port ? Number(parsedUrl.port) : defaultPort;
  const requestPath = `${parsedUrl.pathname || '/'}${parsedUrl.search || ''}`;
  const pinnedLookup = createPinnedDnsLookup(pinnedAddress);

  return new Promise<PinnedHttpHopResult>((resolve, reject) => {
    if (signal.aborted) {
      const abortErr = new Error('The operation was aborted');
      abortErr.name = 'AbortError';
      reject(abortErr);
      return;
    }

    let settled = false;
    const finishResolve = (res: PinnedHttpHopResult) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      resolve(res);
    };
    const finishReject = (err: Error) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      reject(err);
    };

    const reqOptions: https.RequestOptions = {
      protocol: parsedUrl.protocol,
      hostname: bareHostname,
      port,
      path: requestPath,
      method: 'GET',
      headers: {
        ...headers,
        Host: parsedUrl.host,
      },
      lookup: pinnedLookup as unknown as http.RequestOptions['lookup'],
      ...(isHttps && net.isIP(bareHostname) === 0
        ? { servername: bareHostname }
        : {}),
    };

    const transport = isHttps ? https : http;
    const req = transport.request(reqOptions, (res) => {
      const status = res.statusCode ?? 0;
      const statusMessage = res.statusMessage ?? '';
      const rawLocation = res.headers.location;
      const location = Array.isArray(rawLocation) ? rawLocation[0] : rawLocation;
      const rawCt = res.headers['content-type'];
      const contentType = (
        (Array.isArray(rawCt) ? rawCt[0] : rawCt) ?? 'application/octet-stream'
      )
        .split(';')[0]
        .trim()
        .toLowerCase();

      if (isRedirectStatus(status)) {
        res.resume();
        finishResolve({
          status,
          statusMessage,
          contentType,
          location,
          bytes: new Uint8Array(0),
        });
        return;
      }

      const rawCl = res.headers['content-length'];
      const clStr = Array.isArray(rawCl) ? rawCl[0] : rawCl;
      if (clStr) {
        const declared = Number(clStr);
        if (Number.isFinite(declared) && declared > maxBytes) {
          res.destroy();
          finishReject(
            new Error(
              `Response from "${parsedUrl.toString()}" exceeds maxBytes limit (${declared} > ${maxBytes} bytes)`
            )
          );
          return;
        }
      }

      const chunks: Buffer[] = [];
      let total = 0;

      res.on('data', (chunk: Buffer | string) => {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        total += buf.byteLength;
        if (total > maxBytes) {
          res.destroy();
          finishReject(
            new Error(
              `Response from "${parsedUrl.toString()}" exceeds maxBytes limit (> ${maxBytes} bytes)`
            )
          );
          return;
        }
        chunks.push(buf);
      });

      res.on('end', () => {
        const merged = Buffer.concat(chunks, total);
        finishResolve({
          status,
          statusMessage,
          contentType,
          bytes: new Uint8Array(merged.buffer, merged.byteOffset, merged.byteLength),
        });
      });

      res.on('error', (err) => {
        finishReject(err instanceof Error ? err : new Error(String(err)));
      });
    });

    req.on('error', (err) => {
      finishReject(err instanceof Error ? err : new Error(String(err)));
    });

    const onAbort = () => {
      const abortErr = new Error('The operation was aborted');
      abortErr.name = 'AbortError';
      req.destroy(abortErr);
      finishReject(abortErr);
    };
    signal.addEventListener('abort', onAbort, { once: true });

    req.end();
  });
}

async function readResponseBytesWithCap(
  response: Response,
  maxBytes: number,
  url: string
): Promise<Uint8Array> {
  if (!response.body) {
    const ab = await response.arrayBuffer();
    if (ab.byteLength > maxBytes) {
      throw new Error(
        `Response from "${url}" exceeds maxBytes limit (${ab.byteLength} > ${maxBytes} bytes)`
      );
    }
    return new Uint8Array(ab);
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new Error(
          `Response from "${url}" exceeds maxBytes limit (> ${maxBytes} bytes)`
        );
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}
