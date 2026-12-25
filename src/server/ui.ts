/**
 * Thin Unified Web UI Loader (`src/server/ui.ts`).
 *
 * Serves the exact same single-file frontend bundle compiled for the native
 * Antigravity MCP App (`dist/mcp/app.html`), injecting only a tiny CSP-safe
 * runtime bootstrap snippet (`mode: "http"` + session auth token) so the
 * frontend transparently switches its transport to `POST /api/mcp-tool`.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

interface CachedBundle {
  filePath: string;
  mtimeMs: number;
  html: string;
}

let cachedBundle: CachedBundle | null = null;

function resolveUnifiedAppHtmlPath(): string | null {
  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    // Compiled layout: dist/server/ui.js -> dist/mcp/app.html
    path.resolve(currentDir, '../mcp/app.html'),
    // Source / dev / Vitest layout: src/server/ui.ts -> dist/mcp/app.html
    path.resolve(currentDir, '../../dist/mcp/app.html'),
    // Fallback relative to workspace cwd
    path.resolve(process.cwd(), 'dist/mcp/app.html'),
  ];

  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate)) {
        return candidate;
      }
    } catch {
      // Try next candidate
    }
  }
  return null;
}

function loadUnifiedAppBundle(): string | null {
  const filePath = resolveUnifiedAppHtmlPath();
  if (!filePath) return null;

  try {
    const stat = fs.statSync(filePath);
    if (
      cachedBundle &&
      cachedBundle.filePath === filePath &&
      cachedBundle.mtimeMs === stat.mtimeMs
    ) {
      return cachedBundle.html;
    }
    const html = fs.readFileSync(filePath, 'utf8');
    cachedBundle = { filePath, mtimeMs: stat.mtimeMs, html };
    return html;
  } catch {
    return null;
  }
}

function buildHttpBootstrapScript(authToken?: string): string {
  const serializedAuthToken = JSON.stringify(authToken ?? '').replace(
    /</g,
    '\\u003c'
  );
  return `<script>const AUTH_TOKEN = ${serializedAuthToken};window.__MEMLOOM_BOOTSTRAP__={mode:"http",authToken:AUTH_TOKEN,endpoint:"/api/mcp-tool",buildHeaders:function(){const headers={"Content-Type":"application/json"};if(AUTH_TOKEN){headers["Authorization"]="Bearer "+AUTH_TOKEN;headers['X-MemLoom-Token'] = AUTH_TOKEN;}return headers;}};</script>`;
}

function renderMissingBundleFallback(bootstrapScript: string): string {
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>MemLoom — Web Console</title>
  <link rel="icon" href="/favicon.ico" type="image/svg+xml" />
  <style>html,body{margin:0;width:100%;min-height:100vh;font-family:-apple-system,BlinkMacSystemFont,"Inter",sans-serif;display:flex;align-items:center;justify-content:center;background:#141416;color:#ececef}.box{max-width:480px;padding:24px;border:1px solid #2e2e36;border-radius:10px;background:#1b1b1e}code{background:#232327;padding:2px 6px;border-radius:4px}</style>
  ${bootstrapScript}
</head>
<body>
  <div class="box">
    <h2>MemLoom Unified UI Bundle Not Built</h2>
    <p>Run <code>npm run build:app</code> to compile <code>dist/mcp/app.html</code>, then refresh this page.</p>
  </div>
</body>
</html>`;
}

/**
 * Render the unified MemLoom Web UI HTML for standalone HTTP serving.
 * Injects the HTTP transport bootstrap config and optional session Bearer token
 * safely without violating strict CSP or leaking unescaped script tags.
 */
export function renderWebUI(authToken?: string): string {
  const bootstrapScript = buildHttpBootstrapScript(authToken);
  const rawBundle = loadUnifiedAppBundle();
  if (!rawBundle) {
    return renderMissingBundleFallback(bootstrapScript);
  }

  let html = rawBundle.replace(/^<!doctype html>/i, '<!DOCTYPE html>');

  const headAdditions = `${
    html.includes('/favicon.ico')
      ? ''
      : '<link rel="icon" href="/favicon.ico" type="image/svg+xml" />\n    '
  }${bootstrapScript}`;

  if (html.includes('</head>')) {
    html = html.replace('</head>', () => `    ${headAdditions}\n  </head>`);
  } else {
    html = `${bootstrapScript}\n${html}`;
  }

  return html;
}
