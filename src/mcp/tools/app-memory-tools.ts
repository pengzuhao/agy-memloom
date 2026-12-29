import path from 'node:path';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { assignTopicClusters, humanizeScope } from '../../index/graph.js';
import { EMBEDDING_PRESETS, resolveTrustLevel } from '../../index/index.js';
import type { MemLoomEngine } from '../../service.js';
import type {
  DreamAuditChange,
  GraphEdgeKind,
  MemoryEntry,
  MemoryStatus,
  MemoryTrustLevel,
  MemoryType,
} from '../../types.js';
import {
  APP_ONLY_META,
  OPEN_MEMLOOM_META,
  appResult,
  buildInboxWithSimilar,
  buildWikiHandbook,
  errorText,
  getRuntimeInfo,
  graphEdgeKindEnum,
  listObservationalSessionSummaries,
  loadDreamStateSummary,
  memoryStatusEnum,
  memoryTrustEnum,
  memoryTypeEnum,
  withAbsPath,
} from './shared.js';

/**
 * Register the MCP App entrypoint (`open_memloom`) plus 15 app-only memory,
 * knowledge graph, inbox triage, and import/ingest tools (`visibility: ["app"]`).
 */
export function registerAppMemoryTools(
  server: McpServer,
  engine: MemLoomEngine
): void {
  /* ==========================================================================
   * MCP App Entrypoint Tool (Antigravity Sidebar `global` + Side Pane `aux_pane`)
   * ========================================================================== */

  server.registerTool(
    'open_memloom',
    {
      title: 'AGY MemLoom',
      description:
        'Open the interactive MemLoom personal knowledge base panel with interactive Knowledge Graph, search, editing, inbox triage, MEMORY.md & Wiki pages, multi-format import, and semantic embeddings.',
      inputSchema: {
        view: z
          .enum(['memories', 'inbox', 'graph', 'wiki', 'import', 'settings'])
          .optional()
          .describe('Optional initial panel tab (defaults to "memories")'),
        query: z.string().optional().describe('Optional initial search query'),
        memoryId: z.string().optional().describe('Optional memory ID to open immediately'),
      },
      _meta: OPEN_MEMLOOM_META,
    },
    async (args) => {
      try {
        const [stats, catalog] = await Promise.all([
          engine.stats(),
          engine.getIndexCatalog({ limit: 30 }),
        ]);

        const recentMemories = catalog.map((item) => withAbsPath(engine, item));
        const view = args.view ?? 'memories';

        const structuredContent = {
          view,
          ...(args.query ? { query: args.query } : {}),
          ...(args.memoryId ? { memoryId: args.memoryId } : {}),
          vaultPath: engine.vaultPath,
          uiLanguage: engine.getUiLanguage(),
          stats: {
            total: stats.total,
            active: stats.active,
            inbox: stats.inbox,
            superseded: stats.superseded,
            archived: stats.archived,
            indexed: stats.indexed,
            scopes: stats.scopes,
            byType: stats.byType,
            health: stats.health,
          },
          embeddingStatus: stats.embedding,
          recentMemories,
        };

        return appResult(
          `Opened MemLoom (${stats.active} active, ${stats.inbox} inbox, vault: ${engine.vaultPath}).`,
          structuredContent
        );
      } catch (err: unknown) {
        return errorText(err instanceof Error ? err.message : String(err));
      }
    }
  );

  /* ==========================================================================
   * App-Only Memory, Graph, Inbox & Import Tools (visibility: ["app"])
   * ========================================================================== */

  // app_bootstrap
  server.registerTool(
    'app_bootstrap',
    {
      title: 'App Bootstrap',
      description: 'Load initial MemLoom UI state (stats, memories, inbox, connectors, embeddings, MEMORY.md, wiki list).',
      inputSchema: {
        probeOllama: z.boolean().optional(),
        limit: z.number().int().min(1).max(200).optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const limit = args.limit ?? 200;
        const [
          stats,
          catalog,
          inboxEval,
          connectors,
          embStatus,
          memoryMd,
          wikiPages,
          wikiHandbook,
          dreamState,
          dreamHistory,
          dreamLock,
          observationalSessions,
          runtime,
          scoreboard,
        ] = await Promise.all([
          engine.stats(),
          engine.getIndexCatalog({ limit }),
          buildInboxWithSimilar(engine, { limit: 500, force: false, useLlm: false }),
          engine.listConnectors(),
          engine.getEmbeddingStatus({ probeOllama: args.probeOllama !== false }),
          engine.readMemoryMd(),
          engine.listWikiPages(),
          buildWikiHandbook(engine),
          loadDreamStateSummary(engine),
          engine.getDreamHistory(30),
          engine.getDreamLock(),
          listObservationalSessionSummaries(engine),
          getRuntimeInfo(),
          engine.getScoreboard(),
        ]);

        const scopeNames = Object.keys(stats.scopes);
        const clusterCount =
          wikiHandbook.chapters.length > 0
            ? wikiHandbook.chapters.length
            : scopeNames.length;
        const clusterByMemoryId = new Map<
          string,
          { cluster: string; clusterLabel: string; clusterColorIndex?: number }
        >();
        for (const chapter of wikiHandbook.chapters) {
          for (const item of chapter.items) {
            clusterByMemoryId.set(item.id, {
              cluster: chapter.id,
              clusterLabel: chapter.label,
              ...(typeof chapter.colorIndex === 'number'
                ? { clusterColorIndex: chapter.colorIndex }
                : {}),
            });
          }
        }
        const payload = {
          vaultPath: engine.vaultPath,
          uiLanguage: engine.getUiLanguage(),
          triageLlm: engine.getTriageLlmConfig(),
          hooksConfig: engine.getHooksConfig(),
          autoDreamConfig: engine.getAutoDreamConfig(),
          switches: stats.switches,
          zeroTokenMode: stats.zeroTokenMode,
          dreamCircuit: stats.dreamCircuit,
          health: stats.health,
          scoreboard,
          runtime,
          stats,
          recentMemories: catalog.map((item) => {
            const clusterMeta = clusterByMemoryId.get(item.id);
            return {
              ...withAbsPath(engine, item),
              cluster: clusterMeta?.cluster ?? item.scope,
              clusterLabel: clusterMeta?.clusterLabel ?? humanizeScope(item.scope),
              ...(typeof clusterMeta?.clusterColorIndex === 'number'
                ? { clusterColorIndex: clusterMeta.clusterColorIndex }
                : {}),
            };
          }),
          inboxItems: inboxEval.items,
          inboxSummary: inboxEval.summary,
          connectors,
          embeddings: {
            presets: EMBEDDING_PRESETS,
            status: embStatus,
          },
          memoryMd,
          wikiPages: wikiPages.map((p) => ({
            slug: p.slug,
            fileName: p.fileName,
            filePath: p.filePath,
          })),
          wikiHandbook,
          dreamState,
          dreamHistory,
          dreamLock,
          observationalSessions,
          duplicateGroups: wikiHandbook.duplicateGroups,
          graphSummary: {
            memoryCount: stats.active,
            clusterCount,
            scopes: scopeNames,
          },
        };
        return appResult(`Bootstrapped MemLoom (${stats.total} memories).`, payload);
      } catch (err: unknown) {
        return errorText(err instanceof Error ? err.message : String(err));
      }
    }
  );

  // app_get_graph
  server.registerTool(
    'app_get_graph',
    {
      title: 'App Get Knowledge Graph',
      description:
        'Build an anti-hairball Knowledge Graph snapshot (memory & hub nodes, supersedes/link/semantic/scope/tag edges, scope clusters, and stats) for the interactive MemLoom Graph View.',
      inputSchema: {
        scope: z.string().optional().describe('Filter memory nodes to a single scope'),
        types: z.array(memoryTypeEnum).optional().describe('Filter memory nodes to specific types'),
        statuses: z
          .array(memoryStatusEnum)
          .optional()
          .describe('Explicit status filter (overrides includeSuperseded/includeInbox)'),
        includeSuperseded: z
          .boolean()
          .optional()
          .describe('Include superseded memories alongside active memories'),
        includeInbox: z
          .boolean()
          .optional()
          .describe('Include inbox memories alongside active memories'),
        includeHubs: z
          .boolean()
          .optional()
          .describe('Include scope and recurring tag hub nodes (default true)'),
        focusId: z
          .string()
          .optional()
          .describe('Center a local ego-graph on this memory or hub node ID'),
        depth: z
          .number()
          .int()
          .min(1)
          .max(3)
          .optional()
          .describe('Hop depth for focusId ego-graph (default 1)'),
        minSimilarity: z
          .number()
          .min(0)
          .max(1)
          .optional()
          .describe('Minimum cosine similarity for semantic edges (default 0.42)'),
        maxSemanticEdgesPerNode: z
          .number()
          .int()
          .min(1)
          .max(10)
          .optional()
          .describe('Maximum semantic edges per memory node (default 3)'),
        maxNodes: z
          .number()
          .int()
          .min(1)
          .max(500)
          .optional()
          .describe('Maximum memory nodes returned (default 150)'),
        edgeKinds: z
          .array(graphEdgeKindEnum)
          .optional()
          .describe('Restrict emitted edge kinds'),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const graph = await engine.getKnowledgeGraph({
          scope: args.scope?.trim() || undefined,
          types: args.types as MemoryType[] | undefined,
          statuses: args.statuses as MemoryStatus[] | undefined,
          includeSuperseded: args.includeSuperseded,
          includeInbox: args.includeInbox,
          includeHubs: args.includeHubs,
          focusId: args.focusId?.trim() || undefined,
          depth: args.depth,
          minSimilarity: args.minSimilarity,
          maxSemanticEdgesPerNode: args.maxSemanticEdgesPerNode,
          maxNodes: args.maxNodes,
          edgeKinds: args.edgeKinds as GraphEdgeKind[] | undefined,
        });

        const payload = {
          ...graph,
          nodes: graph.nodes.map((node) =>
            node.filePath
              ? {
                  ...node,
                  absFilePath: path.resolve(engine.vaultPath, node.filePath),
                }
              : node
          ),
        };

        return appResult(JSON.stringify(payload), payload);
      } catch (err: unknown) {
        return errorText(err instanceof Error ? err.message : String(err));
      }
    }
  );

  // app_search
  server.registerTool(
    'app_search',
    {
      title: 'App Search & Catalog',
      description: 'Hybrid search or L1 catalog listing for MemLoom MCP App.',
      inputSchema: {
        query: z.string().optional(),
        scope: z.string().optional(),
        types: z.array(memoryTypeEnum).optional(),
        status: z.union([memoryStatusEnum, z.array(memoryStatusEnum)]).optional(),
        asOf: z.string().optional(),
        includeSuperseded: z.boolean().optional(),
        includeInbox: z.boolean().optional(),
        limit: z.number().int().min(1).max(200).optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const q = (args.query ?? '').trim();
        const limit = args.limit ?? 200;
        const activeEntries = await engine.list({ status: 'active' });
        const clusterAssignment =
          activeEntries.length > 0 ? assignTopicClusters(activeEntries) : null;
        const getClusterFields = (id: string, scope: string) => {
          const meta = clusterAssignment?.byEntryId.get(id);
          return {
            cluster: meta?.id ?? scope,
            clusterLabel: meta?.label ?? humanizeScope(scope),
            ...(typeof meta?.colorIndex === 'number'
              ? { clusterColorIndex: meta.colorIndex }
              : {}),
          };
        };
        if (!q) {
          const statusFilter =
            args.status ??
            (args.includeSuperseded
              ? (['active', 'superseded'] as MemoryStatus[])
              : undefined);
          const catalog = await engine.getIndexCatalog({
            scope: args.scope?.trim() || undefined,
            types: args.types,
            status: statusFilter,
            asOf: args.asOf?.trim() || undefined,
            limit,
          });
          const results = catalog.map((item) => ({
            ...withAbsPath(engine, item),
            ...getClusterFields(item.id, item.scope),
            snippet: item.summary,
            matchedTerms: [] as string[],
          }));
          return appResult(`Listed ${results.length} catalog memories.`, {
            query: '',
            asOf: args.asOf,
            mode: 'catalog' as const,
            count: results.length,
            results,
          });
        }

        const hits = await engine.search({
          query: q,
          scope: args.scope?.trim() || undefined,
          types: args.types,
          statuses: Array.isArray(args.status)
            ? args.status
            : args.status
              ? [args.status]
              : undefined,
          asOf: args.asOf?.trim() || undefined,
          includeSuperseded: args.includeSuperseded,
          includeInbox: args.includeInbox,
          limit,
        });

        const results = hits.map((r) => ({
          id: r.entry.id,
          title: r.entry.title,
          type: r.entry.type,
          scope: r.entry.scope,
          status: r.entry.status,
          trustLevel: resolveTrustLevel(r.entry.trustLevel, r.entry.status),
          ...getClusterFields(r.entry.id, r.entry.scope),
          summary: r.entry.summary ?? r.breakdown.matchedSnippet,
          snippet: r.breakdown.matchedSnippet || r.entry.summary || r.entry.content.slice(0, 240),
          tags: r.entry.tags,
          ...(r.entry.keywords?.length ? { keywords: r.entry.keywords } : {}),
          ...(r.entry.anchors?.length ? { anchors: r.entry.anchors } : {}),
          ...(r.entry.pinned ? { pinned: true } : {}),
          ...(r.entry.expiresAt ? { expiresAt: r.entry.expiresAt } : {}),
          ...(r.entry.needsReview ? { needsReview: true } : {}),
          ...(r.entry.reviewReason ? { reviewReason: r.entry.reviewReason } : {}),
          validFrom: r.entry.validFrom,
          validTo: r.entry.validTo,
          updatedAt: r.entry.updatedAt,
          filePath: r.entry.filePath,
          absFilePath: path.resolve(engine.vaultPath, r.entry.filePath),
          score: Number(r.score.toFixed(4)),
          matchedTerms: r.breakdown.matchedTerms ?? [],
          breakdown: {
            bm25: Number(r.breakdown.bm25.toFixed(4)),
            vector: Number(r.breakdown.vector.toFixed(4)),
            recency: Number(r.breakdown.recency.toFixed(4)),
            scopeBoost: Number(r.breakdown.scopeBoost.toFixed(4)),
            finalScore: Number(r.breakdown.finalScore.toFixed(4)),
          },
        }));

        return appResult(`Found ${results.length} memories for "${q}".`, {
          query: q,
          asOf: args.asOf,
          mode: 'search' as const,
          count: results.length,
          results,
        });
      } catch (err: unknown) {
        return errorText(err instanceof Error ? err.message : String(err));
      }
    }
  );

  // app_get_memory
  server.registerTool(
    'app_get_memory',
    {
      title: 'App Get Memory Detail',
      description: 'Fetch full memory, related similar memories, and supersede lineage timeline.',
      inputSchema: {
        id: z.string().min(1),
        recordAccess: z.boolean().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async ({ id, recordAccess }) => {
      try {
        const memory = await engine.get(id, { recordAccess: Boolean(recordAccess) });
        if (!memory) {
          return errorText(`Memory not found: ${id}`);
        }
        const [relatedRaw, lineageRaw] = await Promise.all([
          engine.getRelated(id, 5).catch(() => []),
          engine.getLineage(id).catch(() => [memory]),
        ]);
        const payload = {
          memory: withAbsPath(engine, memory),
          related: relatedRaw.map((r) => ({
            id: r.entry.id,
            title: r.entry.title,
            type: r.entry.type,
            scope: r.entry.scope,
            status: r.entry.status,
            similarity: Number(r.similarity.toFixed(4)),
            reason: r.reason,
          })),
          lineage: lineageRaw.map((node) => ({
            id: node.id,
            title: node.title,
            status: node.status,
            validFrom: node.validFrom,
            validTo: node.validTo,
            createdAt: node.createdAt,
            updatedAt: node.updatedAt,
          })),
        };
        return appResult(`Loaded memory ${memory.id}.`, payload);
      } catch (err: unknown) {
        return errorText(err instanceof Error ? err.message : String(err));
      }
    }
  );

  // app_similar
  server.registerTool(
    'app_similar',
    {
      title: 'App Find Similar Memories',
      description: 'Live duplicate/overlap check for draft memory creation.',
      inputSchema: {
        title: z.string().optional(),
        content: z.string().optional(),
        type: memoryTypeEnum.optional(),
        scope: z.string().optional(),
        limit: z.number().int().min(1).max(10).optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const title = (args.title ?? '').trim();
        const content = (args.content ?? '').trim();
        if (!title && !content) {
          return appResult('No draft text.', { similar: [] });
        }
        const matches = await engine.findSimilar(
          {
            title: title || content.slice(0, 80),
            content: content || title,
            type: args.type,
            scope: args.scope,
          },
          args.limit ?? 3
        );
        return appResult(`Found ${matches.length} similar memories.`, {
          similar: matches.map((m) => ({
            id: m.entry.id,
            title: m.entry.title,
            type: m.entry.type,
            scope: m.entry.scope,
            status: m.entry.status,
            similarity: Number(m.similarity.toFixed(4)),
            reason: m.reason,
          })),
        });
      } catch (err: unknown) {
        return errorText(err instanceof Error ? err.message : String(err));
      }
    }
  );

  // app_save_memory
  server.registerTool(
    'app_save_memory',
    {
      title: 'App Save Memory',
      description: 'Create a new memory from the MemLoom UI panel.',
      inputSchema: {
        title: z.string().min(1),
        content: z.string().min(1),
        summary: z.string().optional(),
        type: memoryTypeEnum.optional(),
        scope: z.string().optional(),
        tags: z.array(z.string()).optional(),
        keywords: z.array(z.string()).optional(),
        aliases: z.array(z.string()).optional(),
        anchors: z.array(z.string()).optional(),
        pinned: z.boolean().optional(),
        expiresAt: z.string().optional(),
        ttlDays: z.number().positive().optional(),
        verified: z.boolean().optional(),
        needsReview: z.boolean().optional(),
        reviewReason: z.string().optional(),
        status: z.enum(['active', 'inbox']).optional(),
        confidence: z.number().min(0).max(1).optional(),
        validFrom: z.string().optional(),
        validTo: z.string().optional(),
        trustLevel: memoryTrustEnum.optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const { entry, similar } = await engine.save({
          title: args.title,
          content: args.content,
          summary: args.summary,
          type: args.type,
          scope: args.scope,
          tags: args.tags,
          keywords: args.keywords,
          aliases: args.aliases,
          anchors: args.anchors,
          pinned: args.pinned,
          expiresAt: args.expiresAt,
          ttlDays: args.ttlDays,
          verified: args.verified,
          needsReview: args.needsReview,
          reviewReason: args.reviewReason,
          status: args.status,
          confidence: args.confidence,
          validFrom: args.validFrom,
          validTo: args.validTo,
          trustLevel: args.trustLevel,
        });
        return appResult(`Saved memory ${entry.id}.`, {
          memory: withAbsPath(engine, entry),
          similar: similar.map((s) => ({
            id: s.entry.id,
            title: s.entry.title,
            type: s.entry.type,
            status: s.entry.status,
            similarity: Number(s.similarity.toFixed(4)),
            reason: s.reason,
          })),
        });
      } catch (err: unknown) {
        return errorText(err instanceof Error ? err.message : String(err));
      }
    }
  );

  // app_update_memory
  server.registerTool(
    'app_update_memory',
    {
      title: 'App Update Memory',
      description: 'Update an existing memory from the MemLoom UI panel.',
      inputSchema: {
        id: z.string().min(1),
        title: z.string().optional(),
        content: z.string().optional(),
        summary: z.string().optional(),
        type: memoryTypeEnum.optional(),
        scope: z.string().optional(),
        tags: z.array(z.string()).optional(),
        keywords: z.array(z.string()).optional(),
        aliases: z.array(z.string()).optional(),
        anchors: z.array(z.string()).optional(),
        pinned: z.boolean().optional(),
        expiresAt: z.string().nullable().optional(),
        ttlDays: z.number().positive().optional(),
        needsReview: z.boolean().optional(),
        reviewReason: z.string().nullable().optional(),
        status: memoryStatusEnum.optional(),
        confidence: z.number().min(0).max(1).optional(),
        validFrom: z.string().optional(),
        validTo: z.string().optional(),
        trustLevel: memoryTrustEnum.optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const { id, ...patch } = args;
        const memory = await engine.update(id, patch);
        return appResult(`Updated memory ${memory.id}.`, {
          memory: withAbsPath(engine, memory),
        });
      } catch (err: unknown) {
        return errorText(err instanceof Error ? err.message : String(err));
      }
    }
  );

  // app_delete_memory
  server.registerTool(
    'app_delete_memory',
    {
      title: 'App Delete Memory',
      description: 'Delete a memory permanently from vault and SQLite index.',
      inputSchema: {
        id: z.string().min(1),
      },
      _meta: APP_ONLY_META,
    },
    async ({ id }) => {
      try {
        const deleted = await engine.delete(id);
        if (!deleted) {
          return errorText(`Memory not found: ${id}`);
        }
        return appResult(`Deleted memory ${id}.`, { ok: true, deleted: true, id });
      } catch (err: unknown) {
        return errorText(err instanceof Error ? err.message : String(err));
      }
    }
  );

  // app_merge_memory
  server.registerTool(
    'app_merge_memory',
    {
      title: 'App Merge Memory',
      description: 'Merge new details into an existing memory.',
      inputSchema: {
        targetId: z.string().min(1),
        content: z.string().min(1),
        title: z.string().optional(),
        summary: z.string().optional(),
        tags: z.array(z.string()).optional(),
        keywords: z.array(z.string()).optional(),
        anchors: z.array(z.string()).optional(),
        strategy: z.enum(['append', 'replace']).optional(),
        sourceMemoryId: z.string().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const memory = await engine.merge({
          targetId: args.targetId,
          content: args.content,
          title: args.title,
          summary: args.summary,
          tags: args.tags,
          keywords: args.keywords,
          anchors: args.anchors,
          strategy: args.strategy,
          sourceMemoryId: args.sourceMemoryId,
        });
        return appResult(`Merged into memory ${memory.id}.`, {
          memory: withAbsPath(engine, memory),
        });
      } catch (err: unknown) {
        return errorText(err instanceof Error ? err.message : String(err));
      }
    }
  );

  // app_supersede_memory
  server.registerTool(
    'app_supersede_memory',
    {
      title: 'App Supersede Memory',
      description: 'Supersede an outdated memory with a new or existing entry.',
      inputSchema: {
        oldId: z.string().min(1),
        newId: z.string().optional(),
        title: z.string().optional(),
        content: z.string().optional(),
        summary: z.string().optional(),
        type: memoryTypeEnum.optional(),
        scope: z.string().optional(),
        tags: z.array(z.string()).optional(),
        keywords: z.array(z.string()).optional(),
        anchors: z.array(z.string()).optional(),
        pinned: z.boolean().optional(),
        reason: z.string().optional(),
        effectiveAt: z.string().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        if (!args.newId && (!args.title || !args.content)) {
          return errorText('Provide either "newId" or both "title" and "content".');
        }
        const res = await engine.supersede(
          args.newId
            ? {
                oldId: args.oldId,
                newId: args.newId,
                reason: args.reason,
                effectiveAt: args.effectiveAt,
              }
            : {
                oldId: args.oldId,
                reason: args.reason,
                effectiveAt: args.effectiveAt,
                replacement: {
                  title: args.title!,
                  content: args.content!,
                  summary: args.summary,
                  type: args.type,
                  scope: args.scope,
                  tags: args.tags,
                  keywords: args.keywords,
                  anchors: args.anchors,
                  pinned: args.pinned,
                },
              }
        );
        return appResult(`Superseded ${res.oldEntry.id} -> ${res.newEntry.id}.`, {
          oldMemory: withAbsPath(engine, res.oldEntry),
          newMemory: withAbsPath(engine, res.newEntry),
        });
      } catch (err: unknown) {
        return errorText(err instanceof Error ? err.message : String(err));
      }
    }
  );

  // app_triage_inbox
  server.registerTool(
    'app_triage_inbox',
    {
      title: 'App Triage Inbox',
      description: 'Approve (optionally with inline edits), reject, or archive one or more inbox items.',
      inputSchema: {
        ids: z.array(z.string().min(1)).min(1),
        action: z.enum(['approve', 'reject', 'archive']),
        edits: z
          .object({
            title: z.string().optional(),
            content: z.string().optional(),
            scope: z.string().optional(),
            tags: z.array(z.string()).optional(),
            type: memoryTypeEnum.optional(),
          })
          .optional(),
      },
      _meta: APP_ONLY_META,
    },
    async ({ ids, action, edits }) => {
      try {
        const startedMs = Date.now();
        const beforeSnapshot = await engine.captureDreamAuditSnapshot();
        const auditChanges: Array<Omit<DreamAuditChange, 'id'>> = [];
        const results: Array<{
          id: string;
          ok: boolean;
          memory?: MemoryEntry & { absFilePath: string };
          error?: string;
        }> = [];

        for (const id of ids) {
          try {
            if (action === 'approve') {
              const overrides =
                ids.length === 1 && edits
                  ? {
                      ...(edits.title !== undefined ? { title: edits.title } : {}),
                      ...(edits.content !== undefined ? { content: edits.content } : {}),
                      ...(edits.scope !== undefined ? { scope: edits.scope } : {}),
                      ...(edits.tags !== undefined ? { tags: edits.tags } : {}),
                      ...(edits.type !== undefined ? { type: edits.type } : {}),
                    }
                  : undefined;
              const entry = await engine.approve(id, overrides, {
                batch: ids.length > 1,
              });
              results.push({ id, ok: true, memory: withAbsPath(engine, entry) });
              auditChanges.push({
                kind: 'added',
                scope: entry.scope,
                targetId: entry.id,
                afterTitle: entry.title,
                ...(entry.summary !== undefined
                  ? { afterSummary: entry.summary }
                  : {}),
                reason: 'Approved from inbox',
              });
            } else {
              const res = await engine.reject(id, { archive: action === 'archive' });
              results.push({ id, ok: true, memory: withAbsPath(engine, res.entry) });
              auditChanges.push({
                kind: 'archived',
                scope: res.entry.scope,
                targetId: res.entry.id,
                beforeTitle: res.entry.title,
                ...(res.entry.summary !== undefined
                  ? { beforeSummary: res.entry.summary }
                  : {}),
                reason:
                  action === 'archive'
                    ? 'Archived from inbox'
                    : 'Rejected from inbox',
              });
            }
          } catch (err: unknown) {
            results.push({
              id,
              ok: false,
              error: err instanceof Error ? err.message : String(err),
            });
          }
        }

        const processed = results.filter((r) => r.ok).length;
        let auditRunId: string | undefined;
        let dreamHistory: Awaited<ReturnType<MemLoomEngine['getDreamHistory']>> | undefined;
        if (processed > 0) {
          const audit = await engine.recordTriageAudit({
            action,
            before: beforeSnapshot,
            changes: auditChanges,
            durationMs: Date.now() - startedMs,
          });
          auditRunId = audit.runId;
          dreamHistory = await engine.getDreamHistory(30);
        }

        return appResult(`Triaged ${processed}/${ids.length} inbox item(s) (${action}).`, {
          action,
          processed,
          results,
          ...(auditRunId ? { auditRunId } : {}),
          ...(dreamHistory ? { dreamHistory } : {}),
        });
      } catch (err: unknown) {
        return errorText(err instanceof Error ? err.message : String(err));
      }
    }
  );

  // app_analyze_inbox
  server.registerTool(
    'app_analyze_inbox',
    {
      title: 'App Smart Analyze Inbox',
      description:
        'Evaluate inbox candidates into mutually exclusive keep vs discard recommendations with 0-100 scores, reason tags, and optional local Ollama / OpenAI-compatible LLM scoring.',
      inputSchema: {
        force: z.boolean().optional(),
        useLlm: z.boolean().optional(),
        limit: z.number().int().min(1).max(1000).optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const evaluated = await buildInboxWithSimilar(engine, {
          limit: args.limit ?? 500,
          force: args.force ?? true,
          useLlm: args.useLlm ?? true,
        });
        return appResult(
          `Analyzed ${evaluated.summary.total} inbox item(s) via ${evaluated.summary.analyzedBy}${evaluated.summary.model ? ` (${evaluated.summary.model})` : ''}: ${evaluated.summary.keepCount} keep, ${evaluated.summary.discardCount} discard.`,
          {
            inboxItems: evaluated.items,
            summary: evaluated.summary,
          }
        );
      } catch (err: unknown) {
        return errorText(err instanceof Error ? err.message : String(err));
      }
    }
  );

  // app_triage_llm_config
  server.registerTool(
    'app_triage_llm_config',
    {
      title: 'App Configure Inbox Triage & Dream LLM',
      description:
        'Persist Smart Inbox Triage & Dream LLM preferences (auto / ollama / gemini / openai-compatible / none). Strictly forbids plaintext API keys; pass apiKeyEnv instead.',
      inputSchema: z
        .object({
          provider: z
            .enum(['auto', 'ollama', 'gemini', 'openai-compatible', 'none'])
            .optional(),
          endpoint: z.string().optional(),
          model: z.string().optional(),
          apiKeyEnv: z.string().optional(),
        })
        .passthrough(),
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const raw = args as Record<string, unknown>;
        if (
          'apiKey' in raw ||
          'api_key' in raw ||
          'token' in raw ||
          'secret' in raw
        ) {
          return errorText(
            'Plaintext API keys are forbidden. Set your key in your shell environment and pass "apiKeyEnv" (e.g. "OPENAI_API_KEY") instead.'
          );
        }
        const triageLlm = await engine.setTriageLlmConfig(raw);
        return appResult(`Saved triage LLM config (${triageLlm.provider}).`, {
          triageLlm,
        });
      } catch (err: unknown) {
        return errorText(err instanceof Error ? err.message : String(err));
      }
    }
  );

  // app_import
  server.registerTool(
    'app_import',
    {
      title: 'App Quick Import',
      description:
        'Import pasted Markdown, multi-format local files (.md, .markdown, .txt, .html, .htm, .pdf, .docx, .enex, .note, .json), bookmarks JSON, public Web URL (SSRF-guarded), or base64 PDF.',
      inputSchema: {
        format: z.enum(['markdown', 'files', 'bookmarks', 'url', 'pdf']),
        title: z.string().optional(),
        content: z.string().optional(),
        url: z.string().optional(),
        filename: z.string().optional(),
        base64: z.string().optional(),
        files: z
          .array(
            z.object({
              filename: z.string(),
              content: z.string().optional(),
              base64: z.string().optional(),
            })
          )
          .optional(),
        scope: z.string().optional(),
        tags: z.array(z.string()).optional(),
        type: memoryTypeEnum.optional(),
        status: z.enum(['active', 'inbox']).optional(),
        trustLevel: memoryTrustEnum.optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        if (args.format === 'url') {
          if (!args.url?.trim()) {
            return errorText('"url" is required when format is "url".');
          }
          const res = await engine.importWebUrl(args.url.trim(), {
            scope: args.scope,
            tags: args.tags,
            status: args.status,
            trustLevel: args.trustLevel,
          });
          const mem = withAbsPath(engine, res.entry);
          return appResult(`Imported Web URL: ${mem.title}`, {
            created: 1,
            memories: [mem],
            errors: [],
          });
        }

        if (args.format === 'pdf') {
          if (!args.base64?.trim()) {
            return errorText('"base64" is required when format is "pdf".');
          }
          const buf = Buffer.from(args.base64.trim(), 'base64');
          const res = await engine.importPdfBuffer(
            buf,
            args.filename?.trim() || 'document.pdf',
            {
              scope: args.scope,
              tags: args.tags,
              status: args.status,
              trustLevel: args.trustLevel,
            }
          );
          const mem = withAbsPath(engine, res.entry);
          return appResult(`Imported PDF (${res.pageCount} page(s)): ${mem.title}`, {
            created: 1,
            memories: [mem],
            pageCount: res.pageCount,
            errors: [],
          });
        }

        const res = await engine.importContent({
          mode: args.format,
          title: args.title,
          content: args.content,
          files: args.files,
          scope: args.scope,
          tags: args.tags,
          type: args.type,
          status: args.status,
          trustLevel: args.trustLevel,
        });
        return appResult(`Imported ${res.created} memory item(s).`, {
          created: res.created,
          memories: res.memories.map((m) => withAbsPath(engine, m)),
          errors: res.errors,
        });
      } catch (err: unknown) {
        return errorText(err instanceof Error ? err.message : String(err));
      }
    }
  );

  // app_ingest
  server.registerTool(
    'app_ingest',
    {
      title: 'App Trigger Connector Ingest',
      description:
        'Run incremental ingestion for a registered connector (local-files, antigravity, agent-jsonl, markdown-dir, pdf, bookmarks-json, web-url) from the UI panel.',
      inputSchema: {
        connector: z.string().min(1),
        path: z.string().optional(),
        url: z.string().optional(),
        scope: z.string().optional(),
        autoApprove: z.boolean().optional(),
        fullSync: z.boolean().optional(),
        dryRun: z.boolean().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const result = await engine.ingest(args.connector, {
          paths: args.path ? [args.path] : undefined,
          url: args.url,
          options: args.path ? { path: args.path } : undefined,
          scope: args.scope,
          autoApprove: args.autoApprove === true ? true : undefined,
          fullSync: args.fullSync,
          dryRun: args.dryRun,
        });
        const sensitiveErr = result.errors.find((e) =>
          /blocked sensitive credential path/i.test(e.message)
        );
        if (sensitiveErr && result.created === 0 && result.fetched === 0) {
          return errorText(sensitiveErr.message);
        }
        const inboxCount = result.inboxCreated;
        const activeCount = Math.max(0, result.created - result.inboxCreated);
        return appResult(
          `Synced ${result.connector}: ${result.fetched} fetched, ${result.created} created (${activeCount} active, ${inboxCount} inbox), ${result.skipped} skipped, ${result.errors.length} errors.`,
          {
            result,
            fetched: result.fetched,
            created: result.created,
            inboxCount,
            activeCount,
            skipped: result.skipped,
            errors: result.errors,
          }
        );
      } catch (err: unknown) {
        return errorText(err instanceof Error ? err.message : String(err));
      }
    }
  );
}
