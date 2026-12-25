import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { MemLoomEngine } from '../../service.js';
import {
  APP_RESOURCE_META,
  MEMLOOM_APP_MIME_TYPE,
  MEMLOOM_APP_RESOURCE_URI,
  loadMcpAppHtml,
} from './shared.js';

/**
 * Register all 4 MCP resources:
 * - `ui://memloom/app.html` (MCP App UI bundle)
 * - `memloom://stats`
 * - `memloom://inbox`
 * - `memloom://memory-md`
 */
export function registerResources(
  server: McpServer,
  engine: MemLoomEngine
): void {
  // Resource: ui://memloom/app.html (MCP App UI)
  server.registerResource(
    'memloom-app',
    MEMLOOM_APP_RESOURCE_URI,
    {
      title: 'MemLoom UI Panel',
      description: 'Self-contained native Antigravity MCP App UI for MemLoom',
      mimeType: MEMLOOM_APP_MIME_TYPE,
      _meta: APP_RESOURCE_META,
    },
    async () => {
      const html = await loadMcpAppHtml();
      return {
        contents: [
          {
            uri: MEMLOOM_APP_RESOURCE_URI,
            mimeType: MEMLOOM_APP_MIME_TYPE,
            text: html,
            _meta: APP_RESOURCE_META,
          },
        ],
      };
    }
  );

  // Resource: memloom://stats
  server.registerResource(
    'memloom-stats',
    'memloom://stats',
    {
      title: 'MemLoom Vault Stats',
      description: 'Current vault, SQLite index, and semantic embedding health counts',
      mimeType: 'application/json',
    },
    async () => {
      const stats = await engine.stats();
      return {
        contents: [
          {
            uri: 'memloom://stats',
            mimeType: 'application/json',
            text: JSON.stringify(stats, null, 2),
          },
        ],
      };
    }
  );

  // Resource: memloom://inbox
  server.registerResource(
    'memloom-inbox',
    'memloom://inbox',
    {
      title: 'MemLoom Inbox Candidates',
      description: 'Pending candidate memories waiting for approval or rejection',
      mimeType: 'application/json',
    },
    async () => {
      const items = await engine.listInbox();
      return {
        contents: [
          {
            uri: 'memloom://inbox',
            mimeType: 'application/json',
            text: JSON.stringify({ count: items.length, items }, null, 2),
          },
        ],
      };
    }
  );

  // Resource: memloom://memory-md
  server.registerResource(
    'memloom-memory-md',
    'memloom://memory-md',
    {
      title: 'MemLoom L1 Catalog (MEMORY.md)',
      description: 'Compact <=200-line progressive-disclosure L1 catalog compiled at <vault>/MEMORY.md',
      mimeType: 'text/markdown',
    },
    async () => {
      const doc = await engine.readMemoryMd();
      return {
        contents: [
          {
            uri: 'memloom://memory-md',
            mimeType: 'text/markdown',
            text: doc.exists
              ? doc.content
              : '# MemLoom Memory Index\n\nNo MEMORY.md has been compiled yet. Run `memory_dream` or `memloom dream` to generate it.\n',
          },
        ],
      };
    }
  );
}
