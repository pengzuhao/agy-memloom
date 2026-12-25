import {
  ResourceTemplate,
  type McpServer,
} from '@modelcontextprotocol/sdk/server/mcp.js';
import type { MemLoomEngine } from '../../service.js';
import type { MemoryEntry } from '../../types.js';
import {
  APP_RESOURCE_META,
  MEMLOOM_APP_MIME_TYPE,
  MEMLOOM_APP_RESOURCE_URI,
  loadMcpAppHtml,
} from './shared.js';

function formatMemoryResourceMarkdown(entry: MemoryEntry): string {
  const metaLines = [
    `# ${entry.title}`,
    '',
    `- **ID**: \`${entry.id}\``,
    `- **Type**: \`${entry.type}\` | **Scope**: \`${entry.scope}\` | **Status**: \`${entry.status}\` | **Trust**: \`${entry.trustLevel ?? 'verified'}\``,
  ];
  if (entry.tags.length > 0) {
    metaLines.push(`- **Tags**: ${entry.tags.map((t) => `\`${t}\``).join(' ')}`);
  }
  if (entry.anchors && entry.anchors.length > 0) {
    metaLines.push(`- **Anchors**: ${entry.anchors.map((a) => `\`${a}\``).join(' ')}`);
  }
  metaLines.push('', entry.content.trim(), '');
  return metaLines.join('\n');
}

/**
 * Register all MCP resources & templates:
 * - `ui://memloom/app.html` (MCP App UI bundle)
 * - `memloom://stats`
 * - `memloom://inbox`
 * - `memloom://memory-md`
 * - `memloom://ops-index` (on-demand <= 40 KB verified postmortem/rule pipe table)
 * - `memloom://memory/{id}` (`ResourceTemplate` with curated list & prefix autocomplete)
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

  // Resource: memloom://ops-index (on-demand <= 40 KB curated ops pipe table)
  server.registerResource(
    'memloom-ops-index',
    'memloom://ops-index',
    {
      title: 'MemLoom Ops Troubleshooting Index',
      description:
        'On-demand <= 40 KB pipe table of active verified postmortem and rule entries (<vault>/wiki/ops-index.md with dynamic fallback).',
      mimeType: 'text/markdown',
    },
    async () => {
      const markdown = await engine.getOpsIndexMarkdown();
      return {
        contents: [
          {
            uri: 'memloom://ops-index',
            mimeType: 'text/markdown',
            text: markdown,
          },
        ],
      };
    }
  );

  // ResourceTemplate: memloom://memory/{id}
  const memoryTemplate = new ResourceTemplate('memloom://memory/{id}', {
    list: async () => {
      const curated = await engine.listCuratedOpsMemories(200);
      return {
        resources: curated.map((entry) => ({
          uri: `memloom://memory/${encodeURIComponent(entry.id)}`,
          name: entry.id,
          title: entry.title,
          description:
            entry.summary?.trim() || `${entry.type} (${entry.scope})`,
          mimeType: 'text/markdown',
        })),
      };
    },
    complete: {
      id: async (value: string) => {
        const needle = (value ?? '').trim().toLowerCase();
        const curated = await engine.listCuratedOpsMemories(200);
        const matches: string[] = [];
        for (const entry of curated) {
          const idLower = entry.id.toLowerCase();
          const titleLower = entry.title.toLowerCase();
          if (
            !needle ||
            idLower.startsWith(needle) ||
            idLower.includes(`-${needle}`) ||
            titleLower.startsWith(needle)
          ) {
            matches.push(entry.id);
            if (matches.length >= 50) break;
          }
        }
        return matches;
      },
    },
  });

  server.registerResource(
    'memloom-memory-entry',
    memoryTemplate,
    {
      title: 'MemLoom Verbatim Memory Entry',
      description:
        'Read a full verbatim MemLoom memory entry by ID (enumerates active verified postmortem/rule entries up to 200).',
      mimeType: 'text/markdown',
    },
    async (uri, variables) => {
      const rawId = Array.isArray(variables.id)
        ? variables.id[0] ?? ''
        : variables.id ?? '';
      let decodedId = rawId;
      try {
        decodedId = decodeURIComponent(rawId);
      } catch {
        // Keep rawId if malformed escape
      }
      const id = decodedId.trim();
      if (!id) {
        throw new Error('Missing memory ID in resource URI.');
      }
      const entry = await engine.get(id, { recordAccess: true });
      if (!entry) {
        throw new Error(`Memory not found: ${id}`);
      }
      return {
        contents: [
          {
            uri: uri.toString(),
            mimeType: 'text/markdown',
            text: formatMemoryResourceMarkdown(entry),
          },
        ],
      };
    }
  );
}
