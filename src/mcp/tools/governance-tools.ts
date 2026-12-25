import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { MemLoomEngine } from '../../service.js';
import {
  dreamAuditChangeInputSchema,
  dreamAuditSnapshotPartialSchema,
  errorText,
  jsonText,
} from './shared.js';

/**
 * Register the 5 model-facing governance, inbox triage, connector ingestion,
 * Dream consolidation, and observability stats tools:
 * `memory_list_inbox`, `memory_triage`, `memory_ingest`, `memory_dream`, `memory_stats`.
 */
export function registerGovernanceTools(
  server: McpServer,
  engine: MemLoomEngine
): void {
  // 12. memory_list_inbox
  server.registerTool(
    'memory_list_inbox',
    {
      title: 'List Inbox Candidates',
      description: 'List staged candidate memories in inbox/ awaiting human or agent triage.',
      inputSchema: {
        limit: z.number().int().min(1).max(100).optional().describe('Maximum items to return'),
      },
    },
    async ({ limit }) => {
      try {
        const items = await engine.listInbox(limit);
        return jsonText({
          count: items.length,
          items: items.map((m) => ({
            id: m.id,
            title: m.title,
            type: m.type,
            scope: m.scope,
            trustLevel: m.trustLevel,
            tags: m.tags,
            confidence: m.confidence,
            source: m.source,
            updatedAt: m.updatedAt,
            preview: m.content.slice(0, 300),
          })),
        });
      } catch (err: unknown) {
        return errorText(err instanceof Error ? err.message : String(err));
      }
    }
  );

  // 13. memory_triage
  server.registerTool(
    'memory_triage',
    {
      title: 'Triage Inbox Memory',
      description: 'Approve an inbox memory (promoting it to verified active recall) or reject it.',
      inputSchema: {
        id: z.string().min(1).describe('ID of the inbox memory'),
        action: z.enum(['approve', 'reject']).describe('Triage action'),
        archive: z.boolean().optional().describe('When rejecting, archive instead of deleting'),
        scope: z.string().optional().describe('Optional scope override when approving'),
        tags: z.array(z.string()).optional().describe('Optional tags override when approving'),
      },
    },
    async (args) => {
      try {
        if (args.action === 'approve') {
          const entry = await engine.approve(args.id, {
            ...(args.scope ? { scope: args.scope } : {}),
            ...(args.tags ? { tags: args.tags } : {}),
          });
          return jsonText({ action: 'approved', memory: entry });
        }
        const res = await engine.reject(args.id, { archive: args.archive });
        return jsonText({
          action: 'rejected',
          deleted: res.deleted,
          memory: res.entry,
        });
      } catch (err: unknown) {
        return errorText(err instanceof Error ? err.message : String(err));
      }
    }
  );

  // 14. memory_ingest
  server.registerTool(
    'memory_ingest',
    {
      title: 'Ingest From Connector',
      description:
        'Trigger incremental ingestion from a registered connector (local-files, antigravity, agent-jsonl, markdown-dir, bookmarks-json, web-url, pdf).',
      inputSchema: {
        connector: z.string().min(1).describe('Connector name (e.g. "antigravity", "agent-jsonl", "markdown-dir", "bookmarks-json", "web-url", "pdf")'),
        path: z.string().optional().describe('Optional local file or directory path to ingest from'),
        url: z.string().optional().describe('Optional public HTTP(S) URL to ingest (for web-url connector)'),
        autoApprove: z.boolean().optional().describe('Promote distilled candidates directly to active instead of inbox'),
        scope: z.string().optional().describe('Optional scope applied to ingested memories'),
        fullSync: z.boolean().optional().describe('Ignore saved incremental cursor and rescan all items'),
        dryRun: z.boolean().optional().describe('Preview ingestion without writing to disk'),
      },
    },
    async (args) => {
      try {
        const result = await engine.ingest(args.connector, {
          paths: args.path ? [args.path] : undefined,
          url: args.url,
          options: args.path ? { path: args.path } : undefined,
          autoApprove: args.autoApprove === true ? true : undefined,
          scope: args.scope,
          fullSync: args.fullSync,
          dryRun: args.dryRun,
        });
        const sensitiveErr = result.errors.find((e) =>
          /blocked sensitive credential path/i.test(e.message)
        );
        if (sensitiveErr && result.created === 0 && result.fetched === 0) {
          return errorText(sensitiveErr.message);
        }
        return jsonText({ result });
      } catch (err: unknown) {
        return errorText(err instanceof Error ? err.message : String(err));
      }
    }
  );

  // 15. memory_dream
  server.registerTool(
    'memory_dream',
    {
      title: 'Run Dream Consolidation & Wiki Compiler',
      description:
        'Run 4-phase offline consolidation: normalize relative dates, detect duplicates/conflicts, rebuild <=4.5KB / <=200-line MEMORY.md, compile <vault>/wiki/*.md topic pages, and record Dream history + token usage.',
      inputSchema: {
        dryRun: z.boolean().optional().describe('Preview actions without mutating files or state'),
        force: z.boolean().optional().describe('Bypass time/question/change threshold gating'),
        stage: z
          .enum(['rule', 'agent'])
          .optional()
          .describe('Execution stage: "rule" (Stage 1 0-Token) or "agent" (Stage 2 LLM/semantic)'),
        ruleOnly: z
          .boolean()
          .optional()
          .describe('Force Stage 1 0-Token deterministic consolidation only (0 LLM tokens)'),
        allowedMemoryIds: z
          .array(z.string())
          .optional()
          .describe('Optional allowlist of memory IDs (caps Stage 2 work to Stage 1 semanticQueue)'),
        minCooldownHours: z
          .number()
          .min(0)
          .optional()
          .describe('Hard minimum cooldown hours between runs for the active stage'),
        minSemanticItems: z
          .number()
          .int()
          .min(1)
          .optional()
          .describe('Minimum Stage 1 semanticQueue items required to trigger Stage 2'),
        maxRunsPerWeek: z
          .number()
          .int()
          .min(1)
          .optional()
          .describe('Rolling 7-day weekly cap on automatic Stage 2 runs'),
        maxConsecutiveFailures: z
          .number()
          .int()
          .min(1)
          .optional()
          .describe('Consecutive Stage 2 failures before tripping circuit breaker'),
        resetCircuit: z
          .boolean()
          .optional()
          .describe('Reset tripped Stage 2 Agent Dream circuit breaker & backoff timer'),
        compileWiki: z.boolean().optional().describe('Compile <vault>/wiki/<scope>.md pages (default true)'),
        autoApplyMerges: z.boolean().optional().describe('Automatically merge detected near-duplicates (default false)'),
        maxIndexLines: z.number().int().min(20).max(500).optional().describe('Hard line cap for MEMORY.md (default 200)'),
        maxIndexBytes: z.number().int().min(512).max(65536).optional().describe('Hard byte cap for MEMORY.md (default 4608)'),
        minDaysSinceLast: z.number().min(0).optional().describe('Dual-threshold OR branch 1: min days since last dream (default 7)'),
        minInboxOrDirtyItems: z.number().int().min(1).optional().describe('Dual-threshold OR branch 2: min inbox+dirty items (default 15)'),
        maxBatchSize: z.number().int().min(1).max(500).optional().describe('Hard cap on items processed per incremental batch (default 50)'),
        inboxMaxAgeDays: z.number().int().min(1).optional().describe('Auto-aging threshold in days for inbox items (default 21)'),
        enableGitCommit: z.boolean().optional().describe('Create atomic git commit if vault is a git repo (default true)'),
        rollbackOnValidationError: z.boolean().optional().describe('Roll back pre-dream snapshot if post-dream validation fails (default true)'),
        lockId: z
          .string()
          .optional()
          .describe('Existing Dream lockId lease held by this runner (reused & released on completion)'),
        acquireLease: z
          .boolean()
          .optional()
          .describe('When dryRun=true, atomically acquire a Helium consolidation lease and return leaseLockId'),
        leaseOwner: z
          .string()
          .optional()
          .describe('Optional owner identifier recorded on an acquired lease'),
        leaseTrigger: z
          .enum(['auto', 'manual'])
          .optional()
          .describe('Origin of an acquired lease (auto or manual)'),
        externalReport: z
          .object({
            mode: z.enum(['helium', 'rule', 'llm', 'triage']).optional(),
            model: z.string().optional(),
            trigger: z.enum(['auto', 'manual']).optional(),
            addedCount: z.number().int().min(0).optional(),
            mergedCount: z.number().int().min(0).optional(),
            supersededCount: z.number().int().min(0).optional(),
            archivedCount: z.number().int().min(0).optional(),
            titlesCleanedCount: z.number().int().min(0).optional(),
            estimatedInputTokens: z.number().int().min(0).optional(),
            estimatedOutputTokens: z.number().int().min(0).optional(),
            estimatedTotalTokens: z.number().int().min(0).optional(),
            toolCalls: z.number().int().min(0).optional(),
            summary: z.string().optional(),
            conversationId: z.string().optional(),
            before: dreamAuditSnapshotPartialSchema.optional(),
            after: dreamAuditSnapshotPartialSchema.optional(),
            changes: z.array(dreamAuditChangeInputSchema).optional(),
          })
          .optional()
          .describe('Optional consolidation metrics, structured audit changes, and estimated token usage report from an external model run (e.g. Helium memloom-dreamer)'),
      },
    },
    async (args) => {
      try {
        if (args.resetCircuit) {
          const resetRes = await engine.resetDreamCircuit();
          const hasDreamWork =
            args.force === true ||
            args.dryRun === true ||
            args.stage !== undefined ||
            args.ruleOnly === true ||
            args.externalReport !== undefined;
          if (!hasDreamWork) {
            return jsonText({
              ok: true,
              circuitReset: true,
              dreamCircuit: resetRes.circuit,
            });
          }
        }
        const report = await engine.dream({
          dryRun: args.dryRun,
          force: args.force,
          stage: args.stage,
          ruleOnly: args.ruleOnly,
          allowedMemoryIds: args.allowedMemoryIds,
          minCooldownHours: args.minCooldownHours,
          minSemanticItems: args.minSemanticItems,
          maxRunsPerWeek: args.maxRunsPerWeek,
          maxConsecutiveFailures: args.maxConsecutiveFailures,
          compileWiki: args.compileWiki,
          autoApplyMerges: args.autoApplyMerges,
          maxIndexLines: args.maxIndexLines,
          maxIndexBytes: args.maxIndexBytes,
          minDaysSinceLast: args.minDaysSinceLast,
          minInboxOrDirtyItems: args.minInboxOrDirtyItems,
          maxBatchSize: args.maxBatchSize,
          inboxMaxAgeDays: args.inboxMaxAgeDays,
          enableGitCommit: args.enableGitCommit,
          rollbackOnValidationError: args.rollbackOnValidationError,
          lockId: args.lockId,
          acquireLease: args.acquireLease,
          leaseOwner: args.leaseOwner,
          leaseTrigger: args.leaseTrigger,
          externalReport: args.externalReport,
        });
        return jsonText(report);
      } catch (err: unknown) {
        return errorText(err instanceof Error ? err.message : String(err));
      }
    }
  );

  // 16. memory_stats
  server.registerTool(
    'memory_stats',
    {
      title: 'Vault, Index, Switches & Health Watermark Stats',
      description:
        'Return counts of active, inbox, superseded, archived, and indexed memories plus cold/hot health watermark stats, unified feature switches, zeroTokenMode kill-switch status, and Dream circuit breaker state.',
    },
    async () => {
      try {
        const stats = await engine.stats();
        return jsonText(stats);
      } catch (err: unknown) {
        return errorText(err instanceof Error ? err.message : String(err));
      }
    }
  );
}
