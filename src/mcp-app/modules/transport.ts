/**
 * Unified Dual-Transport Bridge for MemLoom (`src/mcp-app/modules/transport.ts`).
 *
 * Auto-detects the runtime environment:
 * - `'mcp-app'`: Embedded inside Antigravity / MCP Apps host (`window.parent !== window`)
 *   and calls `app_*` tools via `@modelcontextprotocol/ext-apps` (`app.callServerTool`).
 * - `'http'`: Standalone local HTTP Web Console (`http://127.0.0.1:<port>/`), routing the
 *   exact same `app_*` tool calls transparently through `POST /api/mcp-tool` with Bearer /
 *   `X-MemLoom-Token` auth while obeying strict CSP + same-origin CSRF protections.
 */

import { App } from '@modelcontextprotocol/ext-apps';
import { ResultSchema } from '@modelcontextprotocol/sdk/types.js';
import {
  deriveHostFeatures,
  unwrapToolResult,
  type HostCapabilitiesLike,
  type HostContextLike,
  type HostFeatureFlags,
} from '../types.js';

export type RuntimeTransportMode = 'mcp-app' | 'http';

export interface MemLoomHttpBootstrap {
  mode?: RuntimeTransportMode;
  authToken?: string;
  endpoint?: string;
  buildHeaders?: () => Record<string, string>;
}

type BootstrapWindow = {
  parent?: unknown;
  __MEMLOOM_BOOTSTRAP__?: MemLoomHttpBootstrap;
};

type ExtAppRequester = {
  request<T>(
    req: { method: string; params?: Record<string, unknown> },
    schema: unknown
  ): Promise<T>;
};

export interface TransportLifecycleHandlers {
  onToolInput?: (args: Record<string, unknown>) => void;
  onToolResult?: (result: {
    isError?: boolean;
    structuredContent?: Record<string, unknown>;
    content?: Array<{ type: string; text?: string }>;
  }) => void;
  onToolCancelled?: () => void;
  onHostContextChanged?: (ctx: HostContextLike | undefined) => void;
}

export interface TransportConnectResult {
  mode: RuntimeTransportMode;
  features: HostFeatureFlags;
  hostContext?: HostContextLike;
}

const DEFAULT_HTTP_ENDPOINT = '/api/mcp-tool';
const ToggleAuxPaneResultSchema = ResultSchema;

const mcpApp = new App({ name: 'MemLoom', version: '0.8.0' }, {});

/** Read optional runtime bootstrap metadata injected by `src/server/ui.ts`. */
export function getRuntimeBootstrap(win?: BootstrapWindow): MemLoomHttpBootstrap | undefined {
  const target =
    win ?? (typeof window !== 'undefined' ? (window as unknown as BootstrapWindow) : undefined);
  return target?.__MEMLOOM_BOOTSTRAP__;
}

/**
 * Auto-detect whether MemLoom is running inside an MCP App host iframe (`mcp-app`)
 * or as a standalone browser HTTP Web Console (`http`).
 */
export function detectTransportMode(win?: BootstrapWindow): RuntimeTransportMode {
  const target =
    win ?? (typeof window !== 'undefined' ? (window as unknown as BootstrapWindow) : undefined);
  const bootstrap = target?.__MEMLOOM_BOOTSTRAP__;
  if (bootstrap?.mode === 'http') return 'http';
  if (bootstrap?.mode === 'mcp-app') return 'mcp-app';
  if (target && target.parent !== undefined && target.parent === target) {
    return 'http';
  }
  return 'mcp-app';
}

/** Build JSON + session auth headers for standalone HTTP `/api/mcp-tool` requests. */
export function buildHttpRequestHeaders(
  bootstrap?: MemLoomHttpBootstrap
): Record<string, string> {
  if (typeof bootstrap?.buildHeaders === 'function') {
    const built = bootstrap.buildHeaders();
    return {
      'Content-Type': 'application/json',
      ...built,
    };
  }
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  const token = bootstrap?.authToken?.trim();
  if (token) {
    headers['Authorization'] = `Bearer ${token}`;
    headers['X-MemLoom-Token'] = token;
  }
  return headers;
}

let activeMode: RuntimeTransportMode | null = null;

/** Return the active runtime transport mode (auto-detected lazily). */
export function getTransportMode(): RuntimeTransportMode {
  if (!activeMode) {
    activeMode = detectTransportMode();
  }
  return activeMode;
}

/** Connect the active transport (MCP App ext-apps bridge or standalone HTTP). */
export async function connectTransport(
  handlers: TransportLifecycleHandlers
): Promise<TransportConnectResult> {
  activeMode = detectTransportMode();

  if (activeMode === 'http') {
    return {
      mode: 'http',
      features: {
        canCallTools: true,
        canAttachToChat: false,
        canAskAgent: false,
        canOpenLinks: true,
      },
    };
  }

  mcpApp.ontoolinput = ({ arguments: args }) => {
    handlers.onToolInput?.((args ?? {}) as Record<string, unknown>);
  };
  mcpApp.ontoolresult = (result) => {
    handlers.onToolResult?.(
      result as {
        isError?: boolean;
        structuredContent?: Record<string, unknown>;
        content?: Array<{ type: string; text?: string }>;
      }
    );
  };
  mcpApp.ontoolcancelled = () => {
    handlers.onToolCancelled?.();
  };
  mcpApp.onhostcontextchanged = (ctx) => {
    handlers.onHostContextChanged?.(ctx as HostContextLike | undefined);
  };

  await mcpApp.connect();
  return {
    mode: 'mcp-app',
    features: deriveHostFeatures(
      mcpApp.getHostCapabilities() as HostCapabilitiesLike | undefined
    ),
    hostContext: mcpApp.getHostContext() as HostContextLike | undefined,
  };
}

/**
 * Invoke any MemLoom `app_*` tool transparently over the active transport
 * (MCP App `callServerTool` OR standalone HTTP `POST /api/mcp-tool`).
 */
export async function callTool<T>(
  name: string,
  args: Record<string, unknown> = {}
): Promise<T> {
  const mode = getTransportMode();

  if (mode === 'http') {
    const bootstrap = getRuntimeBootstrap();
    const endpoint = bootstrap?.endpoint || DEFAULT_HTTP_ENDPOINT;
    const response = await fetch(endpoint, {
      method: 'POST',
      credentials: 'same-origin',
      headers: buildHttpRequestHeaders(bootstrap),
      body: JSON.stringify({ name, arguments: args }),
    });

    const rawText = await response.text();
    let parsed: Record<string, unknown> | null = null;
    if (rawText) {
      try {
        parsed = JSON.parse(rawText) as Record<string, unknown>;
      } catch {
        parsed = null;
      }
    }

    if (!response.ok) {
      const serverErr =
        parsed && typeof parsed.error === 'string'
          ? parsed.error
          : `HTTP ${response.status}`;
      throw new Error(serverErr);
    }

    if (!parsed) {
      throw new Error(`Empty response from ${endpoint} for tool "${name}"`);
    }

    return unwrapToolResult<T>(
      parsed as {
        isError?: boolean;
        structuredContent?: Record<string, unknown>;
        content?: Array<{ type: string; text?: string }>;
      }
    );
  }

  const result = await mcpApp.callServerTool({ name, arguments: args });
  return unwrapToolResult<T>(
    result as {
      isError?: boolean;
      structuredContent?: Record<string, unknown>;
      content?: Array<{ type: string; text?: string }>;
    }
  );
}

/** Open a vault Markdown file in Antigravity's aux pane (MCP App mode only). */
export async function openFileInHost(uri: string): Promise<{ isError?: boolean }> {
  if (getTransportMode() === 'http') {
    return { isError: true };
  }
  return (mcpApp as unknown as ExtAppRequester).request<{ isError?: boolean }>(
    {
      method: 'com.google.antigravity/toggle-aux-pane',
      params: { tabType: 'fileView', uri },
    },
    ToggleAuxPaneResultSchema
  );
}

/** Push a memory summary into the host chat model context (MCP App mode only). */
export async function updateHostModelContext(
  payload: Parameters<App['updateModelContext']>[0]
): Promise<void> {
  if (getTransportMode() === 'http') return;
  await mcpApp.updateModelContext(payload);
}

/** Send a user message into the host agent chat (MCP App mode only). */
export async function sendHostMessage(
  params: Parameters<App['sendMessage']>[0]
): Promise<{ isError?: boolean } | undefined> {
  if (getTransportMode() === 'http') {
    return { isError: true };
  }
  return mcpApp.sendMessage(params);
}

/** Open an external HTTP(S) URL via MCP App host or standalone browser window. */
export async function openExternalLink(url: string): Promise<boolean> {
  if (getTransportMode() === 'http') {
    if (typeof window !== 'undefined' && /^https?:\/\//i.test(url)) {
      const opened = window.open(url, '_blank', 'noopener,noreferrer');
      return Boolean(opened);
    }
    return false;
  }
  try {
    const res = await mcpApp.openLink({ url });
    return !res?.isError;
  } catch {
    return false;
  }
}
