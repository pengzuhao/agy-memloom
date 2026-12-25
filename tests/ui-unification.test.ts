import { EventEmitter } from 'node:events';
import { promises as fs } from 'node:fs';
import type http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  buildHttpRequestHeaders,
  detectTransportMode,
  type MemLoomHttpBootstrap,
} from '../src/mcp-app/modules/transport.js';
import { unwrapToolResult } from '../src/mcp-app/types.js';
import { createMemLoomRequestHandler } from '../src/server/http-server.js';
import { renderWebUI } from '../src/server/ui.js';
import { MemLoomEngine } from '../src/service.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

interface MockResponse {
  status: number;
  headers: Record<string, string | string[]>;
  body: string;
  json: <T = Record<string, unknown>>() => T;
}

async function invokeHandler(
  handler: http.RequestListener,
  opts: {
    method?: string;
    url: string;
    headers?: Record<string, string>;
    body?: string | Record<string, unknown>;
  }
): Promise<MockResponse> {
  const reqEmitter = new EventEmitter() as http.IncomingMessage;
  reqEmitter.method = opts.method ?? 'GET';
  reqEmitter.url = opts.url;
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(opts.headers ?? {})) {
    headers[k.toLowerCase()] = v;
  }
  const rawBody =
    opts.body === undefined
      ? undefined
      : typeof opts.body === 'string'
        ? opts.body
        : JSON.stringify(opts.body);
  if (rawBody !== undefined && !headers['content-type']) {
    headers['content-type'] = 'application/json';
  }
  if (rawBody !== undefined && !headers['content-length']) {
    headers['content-length'] = String(Buffer.byteLength(rawBody, 'utf8'));
  }
  reqEmitter.headers = headers;

  let statusCode = 200;
  let resHeaders: Record<string, string | string[]> = {};
  const chunks: Buffer[] = [];

  return new Promise<MockResponse>((resolve) => {
    const res = {
      writeHead(code: number, hdrs?: Record<string, string | string[]>) {
        statusCode = code;
        resHeaders = { ...(hdrs ?? {}) };
        return res;
      },
      end(chunk?: string | Buffer) {
        if (chunk !== undefined) {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8'));
        }
        const body = Buffer.concat(chunks).toString('utf8');
        resolve({
          status: statusCode,
          headers: resHeaders,
          body,
          json: <T = Record<string, unknown>>() => JSON.parse(body || '{}') as T,
        });
      },
    } as unknown as http.ServerResponse;

    void handler(reqEmitter, res);
    queueMicrotask(() => {
      if (rawBody !== undefined) {
        reqEmitter.emit('data', Buffer.from(rawBody, 'utf8'));
      }
      reqEmitter.emit('end');
    });
  });
}

describe('Phase 3 Frontend Unification & Modularization', () => {
  describe('Modular architecture & duplicate UI elimination', () => {
    it('replaces the 5.3k LOC src/server/ui.ts monolith with a thin unified loader and modularizes src/mcp-app/', async () => {
      const uiSource = await fs.readFile(path.join(ROOT_DIR, 'src', 'server', 'ui.ts'), 'utf8');
      const clientSource = await fs.readFile(
        path.join(ROOT_DIR, 'src', 'mcp-app', 'client.ts'),
        'utf8'
      );

      expect(uiSource.split('\n').length).toBeLessThan(200);
      expect(clientSource.split('\n').length).toBeLessThan(100);

      const expectedModules = [
        'src/mcp-app/main.ts',
        'src/mcp-app/modules/transport.ts',
        'src/mcp-app/modules/state.ts',
        'src/mcp-app/modules/dom.ts',
        'src/mcp-app/modules/helpers.ts',
        'src/mcp-app/modules/selectors.ts',
        'src/mcp-app/modules/actions-data.ts',
        'src/mcp-app/modules/actions-governance.ts',
        'src/mcp-app/modules/events-click.ts',
        'src/mcp-app/modules/events-forms.ts',
        'src/mcp-app/views/topbar.ts',
        'src/mcp-app/views/graph.ts',
        'src/mcp-app/views/memories.ts',
        'src/mcp-app/views/inbox.ts',
        'src/mcp-app/views/wiki.ts',
        'src/mcp-app/views/dream.ts',
        'src/mcp-app/views/observational.ts',
        'src/mcp-app/views/settings.ts',
        'src/mcp-app/views/modals.ts',
      ];
      for (const relPath of expectedModules) {
        const stat = await fs.stat(path.join(ROOT_DIR, relPath));
        expect(stat.isFile()).toBe(true);
      }
    });

    it('serves the built unified bundle from renderWebUI() with safe HTTP bootstrap injection and valid JS', async () => {
      const bundlePath = path.join(ROOT_DIR, 'dist', 'mcp', 'app.html');
      const bundleHtml = await fs.readFile(bundlePath, 'utf8');
      expect(Buffer.byteLength(bundleHtml, 'utf8')).toBeLessThan(750 * 1024);

      const token = 'unified-token-2026';
      const webHtml = renderWebUI(token);
      expect(webHtml).toContain('<!DOCTYPE html>');
      expect(webHtml).toContain('window.__MEMLOOM_BOOTSTRAP__=');
      expect(webHtml).toContain('mode:"http"');
      expect(webHtml).toContain('endpoint:"/api/mcp-tool"');
      expect(webHtml).toContain(`const AUTH_TOKEN = ${JSON.stringify(token)};`);
      expect(webHtml).toContain('data-nav="memories"');
      expect(webHtml).toContain('data-nav="graph"');
      expect(webHtml).toContain('data-nav="wiki"');
      expect(webHtml).toContain('data-nav="import"');
      expect(webHtml).toContain('data-nav="organize"');
      expect(webHtml).toContain('data-toggle-theme');
      expect(webHtml).toContain('[data-theme=dark]');

      // Strict CSP hygiene: no external scripts/stylesheets or forbidden browser storage APIs
      expect(webHtml).not.toMatch(/<script\s[^>]*src=/i);
      expect(webHtml).not.toMatch(/<link[^>]+rel=["']stylesheet["']/i);
      expect(webHtml).not.toContain('localStorage');
      expect(webHtml).not.toContain('indexedDB');
      expect(webHtml).not.toContain('document.cookie');

      // Every inline <script> parses cleanly as valid JS
      const scripts = [...webHtml.matchAll(/<script>([\s\S]*?)<\/script>/g)];
      expect(scripts.length).toBeGreaterThanOrEqual(2);
      for (const match of scripts) {
        expect(() => new Function(match[1]!)).not.toThrow();
      }

      // Escapes '<' inside token to prevent </script> breakout
      const escaped = renderWebUI('evil</script><script>alert(1)</script>');
      expect(escaped).not.toContain('evil</script>');
      expect(escaped).toContain('\\u003c/script>');
    });
  });

  describe('Dual-Transport Adapter (transport.ts)', () => {
    it('auto-detects http vs mcp-app runtime mode accurately', () => {
      const standaloneWin: { parent?: unknown; __MEMLOOM_BOOTSTRAP__?: MemLoomHttpBootstrap } = {};
      standaloneWin.parent = standaloneWin;
      expect(detectTransportMode(standaloneWin)).toBe('http');

      const iframeWin = { parent: {} };
      expect(detectTransportMode(iframeWin)).toBe('mcp-app');

      // Explicit bootstrap override always wins
      expect(
        detectTransportMode({
          parent: {},
          __MEMLOOM_BOOTSTRAP__: { mode: 'http' },
        })
      ).toBe('http');
      expect(
        detectTransportMode({
          parent: standaloneWin,
          __MEMLOOM_BOOTSTRAP__: { mode: 'mcp-app' },
        })
      ).toBe('mcp-app');
    });

    it('builds auth headers for both Bearer and X-MemLoom-Token cleanly', () => {
      expect(buildHttpRequestHeaders()).toEqual({
        'Content-Type': 'application/json',
      });
      expect(buildHttpRequestHeaders({ authToken: 'secret-123' })).toEqual({
        'Content-Type': 'application/json',
        Authorization: 'Bearer secret-123',
        'X-MemLoom-Token': 'secret-123',
      });
      expect(
        buildHttpRequestHeaders({
          buildHeaders: () => ({ 'X-Custom': '1', Authorization: 'Bearer abc' }),
        })
      ).toEqual({
        'Content-Type': 'application/json',
        'X-Custom': '1',
        Authorization: 'Bearer abc',
      });
    });
  });

  describe('HTTP /api/mcp-tool bridge security & functional parity', () => {
    let tmpDir: string;
    let vaultDir: string;
    let engine: MemLoomEngine;
    const TOKEN = 'memloom-unified-bearer-2026';

    beforeEach(async () => {
      tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'memloom-ui-unify-'));
      vaultDir = path.join(tmpDir, 'vault');
      engine = new MemLoomEngine({ vaultPath: vaultDir });
      await engine.init();
    });

    afterEach(async () => {
      engine.close();
      await fs.rm(tmpDir, { recursive: true, force: true });
    });

    it('enforces Bearer/X-MemLoom-Token auth, Origin/Referer/Host/Sec-Fetch-Site CSRF guards, and strict app_* allowlist', async () => {
      const handler = createMemLoomRequestHandler(engine, { authToken: TOKEN });

      // 1. Missing auth token -> 401
      const noAuth = await invokeHandler(handler, {
        method: 'POST',
        url: '/api/mcp-tool',
        headers: { host: '127.0.0.1:4317' },
        body: { name: 'app_bootstrap', arguments: { probeOllama: false } },
      });
      expect(noAuth.status).toBe(401);

      // 2. Cross-port Origin -> 403
      const crossPort = await invokeHandler(handler, {
        method: 'POST',
        url: '/api/mcp-tool',
        headers: {
          host: '127.0.0.1:4317',
          origin: 'http://localhost:9999',
          authorization: `Bearer ${TOKEN}`,
        },
        body: { name: 'app_bootstrap', arguments: { probeOllama: false } },
      });
      expect(crossPort.status).toBe(403);

      // 3. Cross-site Sec-Fetch-Site -> 403
      const crossSite = await invokeHandler(handler, {
        method: 'POST',
        url: '/api/mcp-tool',
        headers: {
          host: '127.0.0.1:4317',
          'sec-fetch-site': 'cross-site',
          authorization: `Bearer ${TOKEN}`,
        },
        body: { name: 'app_bootstrap', arguments: { probeOllama: false } },
      });
      expect(crossSite.status).toBe(403);

      // 4. Non-app_* tools (model-facing or entrypoint) are strictly forbidden (403)
      for (const forbidden of ['memory_search', 'memory_save', 'open_memloom', '../evil']) {
        const res = await invokeHandler(handler, {
          method: 'POST',
          url: '/api/mcp-tool',
          headers: {
            host: '127.0.0.1:4317',
            origin: 'http://127.0.0.1:4317',
            authorization: `Bearer ${TOKEN}`,
          },
          body: { name: forbidden, arguments: {} },
        });
        expect(res.status).toBe(403);
      }

      // 5. Unknown app_* tool -> 404
      const unknown = await invokeHandler(handler, {
        method: 'POST',
        url: '/api/mcp-tool',
        headers: {
          host: '127.0.0.1:4317',
          origin: 'http://127.0.0.1:4317',
          authorization: `Bearer ${TOKEN}`,
        },
        body: { name: 'app_nonexistent_tool', arguments: {} },
      });
      expect(unknown.status).toBe(404);

      // 6. Invalid arguments type -> 400
      const badArgs = await invokeHandler(handler, {
        method: 'POST',
        url: '/api/mcp-tool',
        headers: {
          host: '127.0.0.1:4317',
          origin: 'http://127.0.0.1:4317',
          authorization: `Bearer ${TOKEN}`,
        },
        body: { name: 'app_bootstrap', arguments: ['not', 'an', 'object'] as unknown as Record<string, unknown> },
      });
      expect(badArgs.status).toBe(400);
    });

    it('executes full unified UI lifecycle over HTTP /api/mcp-tool (bootstrap, save, search, get, graph, language, delete) and rejects plaintext API keys', async () => {
      const handler = createMemLoomRequestHandler(engine, { authToken: TOKEN });
      const callHttpTool = async <T>(name: string, args: Record<string, unknown> = {}) => {
        const res = await invokeHandler(handler, {
          method: 'POST',
          url: '/api/mcp-tool',
          headers: {
            host: '127.0.0.1:4317',
            origin: 'http://127.0.0.1:4317',
            authorization: `Bearer ${TOKEN}`,
          },
          body: { name, arguments: args },
        });
        expect(res.status).toBe(200);
        return unwrapToolResult<T>(
          res.json<{
            isError?: boolean;
            structuredContent?: Record<string, unknown>;
            content?: Array<{ type: string; text?: string }>;
          }>()
        );
      };

      // 1. Bootstrap
      const boot = await callHttpTool<{
        vaultPath: string;
        uiLanguage: string;
        stats: { active: number };
      }>('app_bootstrap', { probeOllama: false });
      expect(boot.vaultPath).toBe(vaultDir);
      expect(boot.uiLanguage).toBe('zh');
      expect(boot.stats.active).toBe(0);

      // 2. Save memory
      const saved = await callHttpTool<{ memory: { id: string; title: string } }>(
        'app_save_memory',
        {
          title: 'Unified HTTP Console Decision',
          content: 'Both MCP App and standalone HTTP UI share dist/mcp/app.html via /api/mcp-tool.',
          type: 'decision',
          scope: 'project:memloom',
          tags: ['ui', 'unification'],
        }
      );
      expect(saved.memory.id).toBeTruthy();

      // 3. Search memory
      const search = await callHttpTool<{ results: Array<{ id: string }> }>('app_search', {
        query: 'Unified HTTP Console',
      });
      expect(search.results.some((r) => r.id === saved.memory.id)).toBe(true);

      // 4. Get memory detail
      const detail = await callHttpTool<{ memory: { id: string; title: string } }>(
        'app_get_memory',
        { id: saved.memory.id }
      );
      expect(detail.memory.title).toBe('Unified HTTP Console Decision');

      // 5. Knowledge Graph snapshot
      const graph = await callHttpTool<{ nodes: Array<{ id: string }> }>('app_get_graph', {
        includeHubs: true,
      });
      expect(graph.nodes.some((n) => n.id === saved.memory.id)).toBe(true);

      // 6. Toggle language
      const langRes = await callHttpTool<{ uiLanguage: string }>('app_set_ui_language', {
        language: 'en',
      });
      expect(langRes.uiLanguage).toBe('en');
      expect(engine.getUiLanguage()).toBe('en');

      // 7. Plaintext API key strictly rejected via app_embeddings_use
      const rawKeyRes = await invokeHandler(handler, {
        method: 'POST',
        url: '/api/mcp-tool',
        headers: {
          host: '127.0.0.1:4317',
          origin: 'http://127.0.0.1:4317',
          'x-memloom-token': TOKEN,
        },
        body: {
          name: 'app_embeddings_use',
          arguments: { preset: 'openai-small', apiKey: 'sk-plaintext-forbidden' },
        },
      });
      expect(rawKeyRes.status).toBe(200);
      expect(rawKeyRes.json().isError).toBe(true);

      // 8. Delete memory
      const deleted = await callHttpTool<{ ok: boolean; deleted: boolean }>('app_delete_memory', {
        id: saved.memory.id,
      });
      expect(deleted.ok).toBe(true);
      expect(deleted.deleted).toBe(true);

      // 9. Existing REST API routes still work identically alongside /api/mcp-tool
      const statsRes = await invokeHandler(handler, {
        method: 'GET',
        url: '/api/stats',
        headers: {
          host: '127.0.0.1:4317',
          authorization: `Bearer ${TOKEN}`,
        },
      });
      expect(statsRes.status).toBe(200);
      expect(statsRes.json().uiLanguage).toBe('en');
    });
  });
});
