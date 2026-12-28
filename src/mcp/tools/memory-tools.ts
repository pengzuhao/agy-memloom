import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { MemLoomEngine } from '../../service.js';
import {
  errorText,
  jsonText,
  memoryStatusEnum,
  memoryTrustEnum,
  memoryTypeEnum,
  structuredJsonResult,
} from './shared.js';

const memoryIndexOutputSchema = z
  .object({
    count: z.number().int().min(0),
    items: z.array(
      z
        .object({
          id: z.string(),
          title: z.string(),
          type: memoryTypeEnum,
          scope: z.string(),
          status: memoryStatusEnum,
          summary: z.string(),
          tags: z.array(z.string()),
          updatedAt: z.string(),
          trustLevel: memoryTrustEnum,
          filePath: z.string(),
        })
        .passthrough()
    ),
  })
  .passthrough();

const memorySearchOutputSchema = z
  .object({
    query: z.string(),
    asOf: z.string().optional(),
    count: z.number().int().min(0),
    results: z.array(
      z
        .object({
          id: z.string(),
          title: z.string(),
          type: memoryTypeEnum,
          scope: z.string(),
          status: memoryStatusEnum,
          score: z.number(),
          snippet: z.string(),
          tags: z.array(z.string()),
          updatedAt: z.string(),
        })
        .passthrough()
    ),
  })
  .passthrough();

const memoryGetOutputSchema = z
  .object({
    memory: z
      .object({
        id: z.string(),
        title: z.string(),
        content: z.string(),
        type: memoryTypeEnum,
        scope: z.string(),
        status: memoryStatusEnum,
        tags: z.array(z.string()),
        updatedAt: z.string(),
        filePath: z.string(),
      })
      .passthrough(),
  })
  .passthrough();

/**
 * Register the 11 core model-facing memory retrieval, timeline, review-flag,
 * and CRUD tools (`memory_index`, `memory_search`, `memory_prefetch`, `memory_get`,
 * `memory_timeline`, `memory_flag_review`, `memory_save`, `memory_update`,
 * `memory_delete`, `memory_supersede`, `memory_merge`).
 */
export function registerMemoryTools(
  server: McpServer,
  engine: MemLoomEngine,
  onResourcesChanged?: (uris: string[]) => void
): void {
  // 1. memory_index (Progressive Disclosure L1)
  server.registerTool(
    'memory_index',
    {
      title: 'Browse Memory Catalog (L1)',
      description:
        'Progressive Disclosure Layer 1: list compact memory metadata (id, title, type, scope, summary, tags, validity window, trustLevel) without loading full Markdown bodies.',
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      inputSchema: {
        scope: z.string().optional().describe('Filter by scope (e.g. "project:memloom" or "global")'),
        types: z.array(memoryTypeEnum).optional().describe('Filter by memory types'),
        status: z
          .union([memoryStatusEnum, z.array(memoryStatusEnum)])
          .optional()
          .describe('Filter by status (defaults to active)'),
        asOf: z
          .string()
          .optional()
          .describe('Optional ISO-8601 point-in-time bi-temporal filter'),
        limit: z.number().int().min(1).max(200).optional().describe('Max catalog items (default 50)'),
      },
      outputSchema: memoryIndexOutputSchema,
    },
    async (args) => {
      try {
        const items = await engine.getIndexCatalog({
          scope: args.scope,
          types: args.types,
          status: args.status,
          asOf: args.asOf,
          limit: args.limit,
        });
        return structuredJsonResult({
          count: items.length,
          items,
        });
      } catch (err: unknown) {
        return errorText(err instanceof Error ? err.message : String(err));
      }
    }
  );

  // 2. memory_search (Progressive Disclosure L2 + Bi-temporal asOf)
  server.registerTool(
    'memory_search',
    {
      title: 'Search Personal Memories (L2)',
      description:
        'Hybrid search across the local MemLoom knowledge base (SQLite FTS5 BM25 + vector + 1-hop graph RRF + MMR + recency + scope boost). Supports bi-temporal asOf time-travel queries and excludes superseded memories by default.',
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      inputSchema: {
        query: z.string().min(1).describe('Search query (Chinese, English, commands, or error codes)'),
        scope: z.string().optional().describe('Preferred scope (e.g. "project:memloom" or "global")'),
        strictScope: z.boolean().optional().describe('If true, only return memories matching scope exactly'),
        types: z.array(memoryTypeEnum).optional().describe('Filter by memory types'),
        limit: z.number().int().min(1).max(50).optional().describe('Maximum number of results (default 10)'),
        asOf: z
          .string()
          .optional()
          .describe('Optional ISO-8601 point-in-time filter to recall memories valid at that moment'),
        includeSuperseded: z.boolean().optional().describe('Include superseded memories in search results'),
        includeInbox: z.boolean().optional().describe('Include unreviewed inbox candidates in search results'),
        includeExpired: z.boolean().optional().describe('Include TTL-expired memories in search results (default false)'),
        allowedScopes: z
          .array(z.string())
          .optional()
          .describe('Hard scope allowlist (e.g. ["global", "project:memloom"])'),
      },
      outputSchema: memorySearchOutputSchema,
    },
    async (args) => {
      try {
        const results = await engine.search({
          query: args.query,
          scope: args.scope,
          strictScope: args.strictScope,
          types: args.types,
          limit: args.limit,
          asOf: args.asOf,
          includeSuperseded: args.includeSuperseded,
          includeInbox: args.includeInbox,
          includeExpired: args.includeExpired,
          allowedScopes: args.allowedScopes,
        });
        return structuredJsonResult({
          query: args.query,
          ...(args.asOf !== undefined ? { asOf: args.asOf } : {}),
          count: results.length,
          results: results.map((r) => ({
            id: r.entry.id,
            title: r.entry.title,
            type: r.entry.type,
            scope: r.entry.scope,
            status: r.entry.status,
            trustLevel: r.entry.trustLevel,
            validFrom: r.entry.validFrom,
            validTo: r.entry.validTo,
            tags: r.entry.tags,
            ...(r.entry.keywords?.length ? { keywords: r.entry.keywords } : {}),
            ...(r.entry.anchors?.length ? { anchors: r.entry.anchors } : {}),
            ...(r.entry.pinned ? { pinned: true } : {}),
            ...(r.entry.expiresAt ? { expiresAt: r.entry.expiresAt } : {}),
            ...(r.entry.needsReview ? { needsReview: true } : {}),
            ...(r.entry.reviewReason ? { reviewReason: r.entry.reviewReason } : {}),
            confidence: r.entry.confidence,
            updatedAt: r.entry.updatedAt,
            score: Number(r.score.toFixed(4)),
            snippet: r.breakdown.matchedSnippet,
            matchedTerms: r.breakdown.matchedTerms ?? [],
            breakdown: {
              bm25: Number(r.breakdown.bm25.toFixed(4)),
              vector: Number(r.breakdown.vector.toFixed(4)),
              recency: Number(r.breakdown.recency.toFixed(4)),
              scopeBoost: Number(r.breakdown.scopeBoost.toFixed(4)),
              ...(r.breakdown.hitBoost !== undefined
                ? { hitBoost: Number(r.breakdown.hitBoost.toFixed(4)) }
                : {}),
              ...(r.breakdown.decayExempt !== undefined
                ? { decayExempt: r.breakdown.decayExempt }
                : {}),
              ...(r.breakdown.timeDecay !== undefined
                ? { timeDecay: Number(r.breakdown.timeDecay.toFixed(4)) }
                : {}),
              finalScore: Number(r.breakdown.finalScore.toFixed(4)),
              matchedTerms: r.breakdown.matchedTerms ?? [],
            },
          })),
        });
      } catch (err: unknown) {
        return errorText(err instanceof Error ? err.message : String(err));
      }
    }
  );

  // 3. memory_prefetch (Async turn injection with MINJA safety & session dedup)
  server.registerTool(
    'memory_prefetch',
    {
      title: 'Prefetch Turn Memories',
      description:
        'Session-aware, MINJA-safe async memory prefetch. Injects only verified active memories (unless allowAutoTrust is true), skips IDs already injected in sessionId, and enforces a token budget & dual-threshold relevance gate.',
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
      inputSchema: {
        query: z.string().min(1).describe('Current user turn prompt or query'),
        sessionId: z.string().min(1).describe('Conversation/session identifier for per-session deduplication'),
        scope: z.string().optional().describe('Preferred project scope'),
        limit: z.number().int().min(1).max(20).optional().describe('Maximum items to inject'),
        maxTokens: z.number().int().min(32).max(8000).optional().describe('Maximum token budget for formatted context (clamped to <=1500 hard cap)'),
        minScore: z.number().min(0).max(1).optional().describe('Minimum relevance score threshold'),
        asOf: z.string().optional().describe('Optional ISO-8601 point-in-time filter'),
        excludeIds: z
          .array(z.string())
          .optional()
          .describe('Optional memory IDs to skip (e.g. already shown in SessionStart MEMORY.md)'),
        allowAutoTrust: z
          .boolean()
          .optional()
          .describe('Allow injecting trustLevel="auto" memories in addition to "verified" (default false)'),
        strictScopeIsolation: z
          .boolean()
          .optional()
          .describe('Enforce hard scope isolation (global + current scope only; default true)'),
      },
    },
    async (args) => {
      try {
        const result = await engine.prefetch({
          query: args.query,
          sessionId: args.sessionId,
          scope: args.scope,
          limit: args.limit,
          maxTokens: args.maxTokens,
          minScore: args.minScore,
          asOf: args.asOf,
          excludeIds: args.excludeIds,
          allowAutoTrust: args.allowAutoTrust,
          strictScopeIsolation: args.strictScopeIsolation,
        });
        return jsonText(result);
      } catch (err: unknown) {
        return errorText(err instanceof Error ? err.message : String(err));
      }
    }
  );

  // 4. memory_get (Progressive Disclosure L3)
  server.registerTool(
    'memory_get',
    {
      title: 'Get Memory Detail (L3)',
      description: 'Fetch the full Markdown content and metadata of a memory by ID, and record a recall access.',
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      inputSchema: {
        id: z.string().min(1).describe('Unique memory ID'),
      },
      outputSchema: memoryGetOutputSchema,
    },
    async ({ id }) => {
      try {
        const entry = await engine.get(id, { recordAccess: true });
        if (!entry) {
          return errorText(`Memory not found: ${id}`);
        }
        return structuredJsonResult({ memory: entry });
      } catch (err: unknown) {
        return errorText(err instanceof Error ? err.message : String(err));
      }
    }
  );

  // 5. memory_timeline (Progressive Disclosure Chronological Neighborhood)
  server.registerTool(
    'memory_timeline',
    {
      title: 'Get Chronological Memory Timeline',
      description:
        'Fetch chronologically adjacent memories (before and after) around a hit memory ID in the same scope/project without loading full Markdown bodies. Ideal for drilling into incident or decision history after memory_search.',
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      inputSchema: {
        id: z.string().min(1).describe('Anchor memory ID to inspect chronologically'),
        before: z
          .number()
          .int()
          .min(0)
          .max(50)
          .optional()
          .describe('Number of earlier memories to return (default 5)'),
        after: z
          .number()
          .int()
          .min(0)
          .max(50)
          .optional()
          .describe('Number of later memories to return (default 5)'),
        scope: z
          .string()
          .optional()
          .describe('Optional explicit scope override (defaults to the anchor memory scope)'),
        sameScope: z
          .boolean()
          .optional()
          .describe('Restrict timeline to the anchor memory scope when scope is omitted (default true)'),
        statuses: z
          .array(memoryStatusEnum)
          .optional()
          .describe('Allowed statuses (defaults to ["active", "superseded"])'),
        includeTarget: z
          .boolean()
          .optional()
          .describe('Include the anchor memory itself in the timeline array (default true)'),
      },
    },
    async (args) => {
      try {
        const result = await engine.getTimeline(args.id, {
          before: args.before,
          after: args.after,
          scope: args.scope,
          sameScope: args.sameScope,
          statuses: args.statuses,
          includeTarget: args.includeTarget,
        });
        if (!result.target) {
          return errorText(`Memory not found: ${args.id}`);
        }
        return jsonText(result);
      } catch (err: unknown) {
        return errorText(err instanceof Error ? err.message : String(err));
      }
    }
  );

  // 6. memory_flag_review (Non-destructive review flagging for offline Dream repair)
  server.registerTool(
    'memory_flag_review',
    {
      title: 'Flag Memory for Dream Review',
      description:
        'Non-destructively flag a recalled memory as stale, inaccurate, or contradicted (`needsReview: true`) with an optional reason so offline Dream consolidation prioritizes reviewing or superseding it.',
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      inputSchema: {
        id: z.string().min(1).describe('ID of the memory to flag for review'),
        reason: z
          .string()
          .min(1)
          .max(500)
          .optional()
          .describe('Concise explanation of why the memory appears stale, incorrect, or contradicted'),
      },
    },
    async ({ id, reason }) => {
      try {
        const memory = await engine.flagNeedsReview(id, reason);
        onResourcesChanged?.([
          'memloom://stats',
          `memloom://memory/${encodeURIComponent(memory.id)}`,
        ]);
        return jsonText({
          ok: true,
          flagged: true,
          memory,
        });
      } catch (err: unknown) {
        return errorText(err instanceof Error ? err.message : String(err));
      }
    }
  );

  // 7. memory_save
  server.registerTool(
    'memory_save',
    {
      title: 'Save Memory',
      description:
        'Save a new durable memory to the Markdown vault (active or inbox) with pre-write duplicate protection (`onDuplicate`: warn/skip/merge) and return any similar/potentially conflicting existing memories.',
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
      inputSchema: {
        title: z.string().min(1).describe('Concise memory title'),
        content: z.string().min(1).describe('Markdown body content'),
        summary: z.string().optional().describe('Optional short summary'),
        type: memoryTypeEnum.optional().describe('Memory category (fact, decision, preference, lesson, note, source, rule, postmortem, working)'),
        scope: z.string().optional().describe('Scope namespace (default "global", e.g. "project:myapp")'),
        tags: z.array(z.string()).optional().describe('Normalized tags'),
        keywords: z.array(z.string()).optional().describe('Bilingual trigger keywords (5-8 ZH/EN terms)'),
        aliases: z.array(z.string()).optional().describe('Alias for keywords (merged into keywords)'),
        anchors: z.array(z.string()).optional().describe('Verbatim technical anchors (errors, commands, config keys, versions)'),
        pinned: z.boolean().optional().describe('Pin memory to make it immune to decay and automatic TTL expiration'),
        expiresAt: z.string().optional().describe('Optional ISO-8601 expiration timestamp'),
        ttlDays: z.number().positive().optional().describe('Optional relative TTL in days from now'),
        verified: z.boolean().optional().describe('Fast-path verified intake directly to active (or false to stage in inbox)'),
        needsReview: z.boolean().optional().describe('Flag memory for prioritized review in next Dream run'),
        reviewKind: z.enum(['conflict', 'hygiene', 'scope', 'general']).optional().describe('Review category ("conflict" is the sole human escalation)'),
        reviewReason: z.string().optional().describe('Concise reason why this memory needs review'),
        resolvedConflictWith: z.array(z.string()).optional().describe('Memory IDs adjudicated as safely coexisting with this entry'),
        status: z.enum(['active', 'inbox']).optional().describe('Save directly as "active" or stage in "inbox"'),
        confidence: z.number().min(0).max(1).optional().describe('Confidence score between 0 and 1'),
        validFrom: z.string().optional().describe('Optional ISO-8601 start of validity window'),
        validTo: z.string().optional().describe('Optional ISO-8601 end of validity window'),
        trustLevel: memoryTrustEnum.optional().describe('Trust level (verified, auto, untrusted)'),
        onDuplicate: z
          .enum(['warn', 'skip', 'merge'])
          .optional()
          .describe('Pre-write duplicate handling when exact body hash or >=0.90 content match exists (default "warn")'),
        force: z
          .boolean()
          .optional()
          .describe('Bypass duplicate skip/merge guard when true'),
      },
    },
    async (args) => {
      try {
        const result = await engine.save({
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
          reviewKind: args.reviewKind,
          reviewReason: args.reviewReason,
          resolvedConflictWith: args.resolvedConflictWith,
          status: args.status,
          confidence: args.confidence,
          validFrom: args.validFrom,
          validTo: args.validTo,
          trustLevel: args.trustLevel,
          onDuplicate: args.onDuplicate,
          force: args.force,
        });
        if (!result.skippedDuplicate) {
          onResourcesChanged?.([
            'memloom://stats',
            'memloom://ops-index',
            `memloom://memory/${encodeURIComponent(result.entry.id)}`,
          ]);
        }
        return jsonText({
          memory: result.entry,
          ...(result.skippedDuplicate ? { skippedDuplicate: true } : {}),
          ...(result.mergedIntoId ? { mergedIntoId: result.mergedIntoId } : {}),
          ...(result.duplicateWarning ? { duplicateWarning: result.duplicateWarning } : {}),
          similarHints: result.similar.map((s) => ({
            id: s.entry.id,
            title: s.entry.title,
            type: s.entry.type,
            status: s.entry.status,
            similarity: Number(s.similarity.toFixed(3)),
            reason: s.reason,
          })),
        });
      } catch (err: unknown) {
        return errorText(err instanceof Error ? err.message : String(err));
      }
    }
  );

  // 8. memory_update
  server.registerTool(
    'memory_update',
    {
      title: 'Update Existing Memory',
      description: 'Update metadata or Markdown content of an existing memory in place and re-index automatically.',
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      inputSchema: {
        id: z.string().min(1).describe('ID of the memory to update'),
        title: z.string().optional().describe('Updated title'),
        content: z.string().optional().describe('Updated Markdown body'),
        summary: z.string().optional().describe('Updated short summary'),
        type: memoryTypeEnum.optional().describe('Updated memory type'),
        scope: z.string().optional().describe('Updated scope'),
        tags: z.array(z.string()).optional().describe('Replacement tags array'),
        keywords: z.array(z.string()).optional().describe('Replacement bilingual trigger keywords'),
        aliases: z.array(z.string()).optional().describe('Alias for keywords (merged into keywords)'),
        anchors: z.array(z.string()).optional().describe('Replacement verbatim technical anchors'),
        pinned: z.boolean().optional().describe('Toggle decay/TTL immunity pin'),
        expiresAt: z.string().nullable().optional().describe('Updated ISO-8601 expiresAt (or null to clear)'),
        ttlDays: z.number().positive().optional().describe('Relative TTL in days from now'),
        needsReview: z.boolean().optional().describe('Flag/unflag memory for prioritized review in next Dream run (e.g. when corrected by user)'),
        reviewKind: z.enum(['conflict', 'hygiene', 'scope', 'general']).nullable().optional().describe('Review category ("conflict" is the sole human escalation; null to clear)'),
        reviewReason: z.string().nullable().optional().describe('Reason for flagging review (or null to clear)'),
        resolvedConflictWith: z.array(z.string()).optional().describe('Memory IDs adjudicated as safely coexisting with this entry (empty array clears)'),
        status: memoryStatusEnum.optional().describe('Updated status (active, inbox, superseded, archived)'),
        confidence: z.number().min(0).max(1).optional().describe('Updated confidence score'),
        validFrom: z.string().optional().describe('Updated ISO-8601 validFrom'),
        validTo: z.string().optional().describe('Updated ISO-8601 validTo'),
        trustLevel: memoryTrustEnum.optional().describe('Updated trustLevel'),
      },
    },
    async (args) => {
      try {
        const { id, ...patch } = args;
        const memory = await engine.update(id, patch);
        onResourcesChanged?.([
          'memloom://stats',
          'memloom://ops-index',
          `memloom://memory/${encodeURIComponent(memory.id)}`,
        ]);
        return jsonText({ memory });
      } catch (err: unknown) {
        return errorText(err instanceof Error ? err.message : String(err));
      }
    }
  );

  // 9. memory_delete
  server.registerTool(
    'memory_delete',
    {
      title: 'Delete Memory',
      description: 'Permanently delete a memory from both the Markdown vault and SQLite index.',
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
      inputSchema: {
        id: z.string().min(1).describe('ID of the memory to delete'),
      },
    },
    async ({ id }) => {
      try {
        const deleted = await engine.delete(id);
        if (!deleted) {
          return errorText(`Memory not found: ${id}`);
        }
        onResourcesChanged?.([
          'memloom://stats',
          'memloom://ops-index',
          `memloom://memory/${encodeURIComponent(id)}`,
        ]);
        return jsonText({ ok: true, deleted: true, id });
      } catch (err: unknown) {
        return errorText(err instanceof Error ? err.message : String(err));
      }
    }
  );

  // 10. memory_supersede
  server.registerTool(
    'memory_supersede',
    {
      title: 'Supersede Outdated Memory',
      description:
        'Mark an outdated memory as superseded by either creating a replacement memory or linking an existing memory ID, preserving bidirectional lineage and bi-temporal validTo/validFrom.',
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
      inputSchema: {
        oldId: z.string().min(1).describe('ID of the outdated memory to supersede'),
        newId: z.string().optional().describe('Optional existing memory ID that replaces oldId'),
        title: z.string().optional().describe('Replacement memory title (required when newId is omitted)'),
        content: z.string().optional().describe('Replacement Markdown content (required when newId is omitted)'),
        summary: z.string().optional().describe('Optional summary for replacement memory'),
        type: memoryTypeEnum.optional().describe('Optional type override for replacement memory'),
        scope: z.string().optional().describe('Optional scope override for replacement memory'),
        tags: z.array(z.string()).optional().describe('Optional tags for replacement memory'),
        keywords: z.array(z.string()).optional().describe('Optional bilingual trigger keywords for replacement memory'),
        anchors: z.array(z.string()).optional().describe('Optional verbatim technical anchors for replacement memory'),
        pinned: z.boolean().optional().describe('Optional decay/TTL immunity pin for replacement memory'),
        reason: z.string().optional().describe('Short explanation for why the old memory was superseded'),
        effectiveAt: z.string().optional().describe('Optional ISO-8601 transition timestamp for validTo/validFrom'),
      },
    },
    async (args) => {
      try {
        if (!args.newId && (!args.title || !args.content)) {
          return errorText('Provide either "newId" or both "title" and "content" for the replacement memory.');
        }
        const result = await engine.supersede(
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
        onResourcesChanged?.([
          'memloom://stats',
          'memloom://ops-index',
          `memloom://memory/${encodeURIComponent(result.oldEntry.id)}`,
          `memloom://memory/${encodeURIComponent(result.newEntry.id)}`,
        ]);
        return jsonText({
          oldMemory: result.oldEntry,
          newMemory: result.newEntry,
        });
      } catch (err: unknown) {
        return errorText(err instanceof Error ? err.message : String(err));
      }
    }
  );

  // 11. memory_merge
  server.registerTool(
    'memory_merge',
    {
      title: 'Merge Into Existing Memory',
      description: 'Enrich or update an existing memory with additional Markdown content, tags, or provenance.',
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
      inputSchema: {
        targetId: z.string().min(1).describe('ID of the existing memory to enrich'),
        content: z.string().min(1).describe('Markdown content to append or replace'),
        title: z.string().optional().describe('Optional replacement title'),
        summary: z.string().optional().describe('Optional replacement summary'),
        tags: z.array(z.string()).optional().describe('Additional tags to merge'),
        keywords: z.array(z.string()).optional().describe('Additional bilingual trigger keywords to union'),
        anchors: z.array(z.string()).optional().describe('Additional hard technical anchors to preserve verbatim'),
        strategy: z.enum(['append', 'replace']).optional().describe('Merge strategy (default "append")'),
        sourceMemoryId: z.string().optional().describe('Optional inbox/source memory ID folded into target (will be archived)'),
      },
    },
    async (args) => {
      try {
        const merged = await engine.merge({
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
        onResourcesChanged?.([
          'memloom://stats',
          'memloom://ops-index',
          `memloom://memory/${encodeURIComponent(merged.id)}`,
        ]);
        return jsonText({ memory: merged });
      } catch (err: unknown) {
        return errorText(err instanceof Error ? err.message : String(err));
      }
    }
  );
}
