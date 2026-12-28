import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { EMBEDDING_PRESETS } from '../../index/index.js';
import type { AppRestartServerPayload } from '../../mcp-app/types.js';
import {
  estimateMessagesTokens,
  estimateTokens,
} from '../../observational/index.js';
import type { MemLoomEngine } from '../../service.js';
import { computeMcpAppUiHash } from '../supervisor.js';
import {
  FEATURE_SWITCH_NAMES,
  type ConversationMessage,
  type EmbeddingPresetId,
  type FeatureSwitchName,
  type UiLanguage,
} from '../../types.js';
import {
  APP_ONLY_META,
  appResult,
  assertValidObservationSessionId,
  buildWikiHandbook,
  embeddingPresetEnum,
  errorText,
  listObservationalSessionSummaries,
  loadDreamStateSummary,
  parseObserveInputText,
  uiLanguageEnum,
} from './shared.js';

/**
 * Register the 19 app-only Dream, Wiki, Embeddings, Prefetch Simulator,
 * Observational Memory, Automation Config, Diagnostics & Server Ops tools
 * (`visibility: ["app"]`).
 */
export function registerAppOpsTools(
  server: McpServer,
  engine: MemLoomEngine
): void {
  // app_dream
  server.registerTool(
    'app_dream',
    {
      title: 'App Run Dream & Wiki',
      description: 'Run AutoDream consolidation and return report + updated MEMORY.md, wiki handbook, duplicate preview & stats.',
      inputSchema: {
        dryRun: z.boolean().optional(),
        force: z.boolean().optional(),
        stage: z.enum(['rule', 'agent']).optional(),
        ruleOnly: z.boolean().optional(),
        resetCircuit: z.boolean().optional(),
        autoApplyMerges: z.boolean().optional(),
        mergeDuplicates: z.boolean().optional(),
        compileWiki: z.boolean().optional(),
        useLlm: z.boolean().optional(),
        maxIndexLines: z.number().int().min(20).max(500).optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        if (args.resetCircuit) {
          const resetRes = await engine.resetDreamCircuit();
          const hasRunIntent =
            args.force === true ||
            args.dryRun === true ||
            args.ruleOnly === true ||
            args.stage !== undefined ||
            args.mergeDuplicates === true ||
            args.autoApplyMerges === true;
          if (!hasRunIntent) {
            const [stats, dreamState, scoreboard] = await Promise.all([
              engine.stats(),
              loadDreamStateSummary(engine),
              engine.getScoreboard(),
            ]);
            return appResult('Reset Stage 2 Agent Dream circuit breaker.', {
              ok: true,
              circuitReset: true,
              dreamCircuit: resetRes.circuit,
              dreamState,
              stats,
              switches: stats.switches,
              zeroTokenMode: stats.zeroTokenMode,
              health: stats.health,
              scoreboard,
            });
          }
        }
        const shouldMerge = Boolean(args.autoApplyMerges || args.mergeDuplicates);
        const shouldForce =
          args.force !== undefined
            ? args.force
            : shouldMerge && !args.dryRun
              ? true
              : undefined;
        const report = await engine.dream({
          dryRun: args.dryRun,
          force: shouldForce,
          stage: args.stage,
          ruleOnly: args.ruleOnly,
          autoApplyMerges: shouldMerge,
          compileWiki: args.compileWiki,
          useLlm: args.useLlm,
          maxIndexLines: args.maxIndexLines,
        });
        const [memoryMd, wikiPages, stats, wikiHandbook, dreamState, dreamHistory, dreamLock, scoreboard] =
          await Promise.all([
            engine.readMemoryMd(),
            engine.listWikiPages(),
            engine.stats(),
            buildWikiHandbook(engine),
            loadDreamStateSummary(engine),
            engine.getDreamHistory(30),
            engine.getDreamLock(),
            engine.getScoreboard(),
          ]);
        const scopeNames = Object.keys(stats.scopes);
        const clusterCount =
          wikiHandbook.chapters.length > 0
            ? wikiHandbook.chapters.length
            : scopeNames.length;
        return appResult(report.summary || 'Dream run finished.', {
          report,
          dreamState,
          dreamHistory,
          dreamLock,
          dreamCircuit: stats.dreamCircuit,
          switches: stats.switches,
          zeroTokenMode: stats.zeroTokenMode,
          health: stats.health,
          scoreboard,
          hooksConfig: engine.getHooksConfig(),
          autoDreamConfig: engine.getAutoDreamConfig(),
          memoryMd,
          wikiPages: wikiPages.map((p) => ({
            slug: p.slug,
            fileName: p.fileName,
            filePath: p.filePath,
          })),
          stats,
          wikiHandbook,
          duplicateGroups: wikiHandbook.duplicateGroups,
          graphSummary: {
            memoryCount: stats.active,
            clusterCount,
            scopes: scopeNames,
          },
        });
      } catch (err: unknown) {
        return errorText(err instanceof Error ? err.message : String(err));
      }
    }
  );

  // app_get_dream_run_detail
  server.registerTool(
    'app_get_dream_run_detail',
    {
      title: 'App Get Dream Run Audit Detail',
      description:
        'Fetch structured before/after audit snapshots and per-memory change items for a Dream or inbox triage run, falling back cleanly for legacy dream-history records.',
      inputSchema: {
        runId: z.string().min(1).describe('Dream or triage run ID'),
      },
      _meta: APP_ONLY_META,
    },
    async ({ runId }) => {
      try {
        const result = await engine.getDreamRunDetail(runId);
        if (!result) {
          return errorText(`Dream run not found: ${runId}`);
        }
        return appResult(
          result.fallback
            ? `Loaded fallback audit summary for run ${result.detail.runId}.`
            : `Loaded audit detail for run ${result.detail.runId} (${result.detail.changes.length} change(s)).`,
          {
            detail: result.detail,
            ...(result.fallback ? { fallback: true } : {}),
          }
        );
      } catch (err: unknown) {
        return errorText(err instanceof Error ? err.message : String(err));
      }
    }
  );

  // app_undo_dream_change
  server.registerTool(
    'app_undo_dream_change',
    {
      title: 'App Undo Dream Audit Change',
      description:
        'Restore an archived memory back to active (or reapply archive) or roll back a cleaned title/summary from a Dream/triage audit change, syncing vault, index, and persisted audit detail.',
      inputSchema: {
        runId: z.string().min(1).describe('Dream or triage run ID'),
        changeId: z.string().min(1).describe('Audit change ID (e.g. chg-1)'),
        action: z
          .enum(['restore', 'reapply'])
          .optional()
          .describe('Optional explicit undo direction (defaults to toggling restored state)'),
      },
      _meta: APP_ONLY_META,
    },
    async ({ runId, changeId, action }) => {
      try {
        const res = await engine.undoDreamChange({ runId, changeId, action });
        return appResult(
          res.restored
            ? `Restored change ${changeId} in run ${runId}.`
            : `Reapplied change ${changeId} in run ${runId}.`,
          {
            ok: res.ok,
            restored: res.restored,
            detail: res.detail,
            stats: res.stats,
          }
        );
      } catch (err: unknown) {
        return errorText(err instanceof Error ? err.message : String(err));
      }
    }
  );

  // app_dream_lock_status
  server.registerTool(
    'app_dream_lock_status',
    {
      title: 'App Dream Lock Status',
      description: 'Inspect current cross-process Dream consolidation lock lease without scanning the vault.',
      _meta: APP_ONLY_META,
    },
    async () => {
      try {
        const [dreamLock, dreamState] = await Promise.all([
          engine.getDreamLock(),
          loadDreamStateSummary(engine),
        ]);
        return appResult(
          dreamLock
            ? `Dream locked by ${dreamLock.mode} (${dreamLock.lockId}).`
            : 'Dream lock is free.',
          {
            locked: Boolean(dreamLock),
            dreamLock,
            dreamState,
          }
        );
      } catch (err: unknown) {
        return errorText(err instanceof Error ? err.message : String(err));
      }
    }
  );

  // app_acquire_dream_lock
  server.registerTool(
    'app_acquire_dream_lock',
    {
      title: 'App Acquire Dream Lock',
      description: 'Atomically acquire a cross-process Dream lock lease (e.g. before launching Helium Deep Dream).',
      inputSchema: {
        mode: z.enum(['rule', 'agent', 'helium']).optional(),
        trigger: z.enum(['auto', 'manual']).optional(),
        owner: z.string().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const res = await engine.acquireDreamLock({
          mode: args.mode ?? 'helium',
          trigger: args.trigger ?? 'manual',
          owner: args.owner ?? 'mcp-app-ui',
        });
        return appResult(
          res.acquired
            ? `Acquired ${res.lock?.mode} Dream lock (${res.lock?.lockId}).`
            : `Dream lock busy (${res.holder?.mode ?? 'active'}).`,
          {
            acquired: res.acquired,
            lock: res.lock ?? null,
            holder: res.holder ?? null,
            dreamLock: res.lock ?? res.holder ?? null,
          }
        );
      } catch (err: unknown) {
        return errorText(err instanceof Error ? err.message : String(err));
      }
    }
  );

  // app_release_dream_lock
  server.registerTool(
    'app_release_dream_lock',
    {
      title: 'App Release Dream Lock',
      description: 'Release a Dream lock by lockId or force-clear a stuck consolidation lock.',
      inputSchema: {
        lockId: z.string().optional(),
        force: z.boolean().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const res = await engine.releaseDreamLock({
          lockId: args.lockId,
          force: args.force,
        });
        const dreamLock = await engine.getDreamLock();
        return appResult(
          res.released ? 'Dream lock released.' : `Dream lock not released (${res.reason ?? 'unknown'}).`,
          {
            released: res.released,
            reason: res.reason ?? null,
            dreamLock,
          }
        );
      } catch (err: unknown) {
        return errorText(err instanceof Error ? err.message : String(err));
      }
    }
  );

  // app_read_wiki
  server.registerTool(
    'app_read_wiki',
    {
      title: 'App Read Wiki Page',
      description: 'Read a compiled topic/scope Wiki Markdown page by slug.',
      inputSchema: {
        slug: z.string().min(1),
      },
      _meta: APP_ONLY_META,
    },
    async ({ slug }) => {
      try {
        const pages = await engine.listWikiPages();
        const found = pages.find((p) => p.slug === slug);
        if (!found) {
          return errorText(`Wiki page not found: ${slug}`);
        }
        return appResult(`Loaded wiki page ${found.slug}.`, {
          slug: found.slug,
          fileName: found.fileName,
          filePath: found.filePath,
          content: found.content,
        });
      } catch (err: unknown) {
        return errorText(err instanceof Error ? err.message : String(err));
      }
    }
  );

  // app_save_wiki_doc
  server.registerTool(
    'app_save_wiki_doc',
    {
      title: 'App Save Wiki or MEMORY.md Document',
      description:
        'Atomically save direct user edits to MEMORY.md or a wiki/<slug>.md page with strict slug and vault symlink confinement.',
      inputSchema: {
        target: z.enum(['memory-md', 'wiki']),
        slug: z.string().optional(),
        content: z.string(),
      },
      _meta: APP_ONLY_META,
    },
    async ({ target, slug, content }) => {
      try {
        if (target === 'memory-md') {
          const doc = await engine.saveMemoryMd(content);
          return appResult(`Saved MEMORY.md (${doc.lines} lines).`, {
            ok: true,
            target: 'memory-md' as const,
            filePath: doc.path,
            lines: doc.lines,
            content: doc.content,
          });
        }
        const rawSlug = typeof slug === 'string' ? slug.trim() : '';
        if (!rawSlug) {
          return errorText('"slug" is required when target is "wiki".');
        }
        const saved = await engine.saveWikiPage(rawSlug, content);
        const trimmed = saved.content.replace(/\r?\n$/, '');
        const lines = trimmed ? trimmed.split(/\r?\n/).length : 0;
        return appResult(`Saved wiki/${saved.fileName} (${lines} lines).`, {
          ok: true,
          target: 'wiki' as const,
          slug: saved.slug,
          fileName: saved.fileName,
          filePath: saved.filePath,
          lines,
          content: saved.content,
        });
      } catch (err: unknown) {
        return errorText(err instanceof Error ? err.message : String(err));
      }
    }
  );

  // app_embeddings_status
  server.registerTool(
    'app_embeddings_status',
    {
      title: 'App Embeddings Status',
      description: 'List embedding presets, active model status, and optional localhost Ollama probe.',
      inputSchema: {
        probeOllama: z.boolean().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const status = await engine.getEmbeddingStatus({
          probeOllama: args.probeOllama !== false,
        });
        return appResult(`Active embedding preset: ${status.preset}.`, {
          presets: EMBEDDING_PRESETS,
          status,
        });
      } catch (err: unknown) {
        return errorText(err instanceof Error ? err.message : String(err));
      }
    }
  );

  // app_embeddings_use (strictly rejects plaintext API keys!)
  server.registerTool(
    'app_embeddings_use',
    {
      title: 'App Switch Embedding Preset',
      description: 'Switch semantic embedding preset (strictly forbids plaintext apiKey; pass apiKeyEnv instead).',
      inputSchema: z
        .object({
          preset: embeddingPresetEnum,
          model: z.string().optional(),
          endpoint: z.string().optional(),
          apiKeyEnv: z.string().optional(),
          dimensions: z.number().int().positive().optional(),
          reindex: z.boolean().optional(),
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
        const res = await engine.switchEmbeddingPreset(
          {
            preset: args.preset as EmbeddingPresetId,
            model: args.model,
            endpoint: args.endpoint,
            apiKeyEnv: args.apiKeyEnv,
            dimensions: args.dimensions,
          },
          { reindex: Boolean(args.reindex) }
        );
        return appResult(`Switched embedding preset to ${res.status.preset}.`, {
          config: res.config,
          status: res.status,
          reindexed: res.reindexed,
        });
      } catch (err: unknown) {
        return errorText(err instanceof Error ? err.message : String(err));
      }
    }
  );

  // app_embeddings_test
  server.registerTool(
    'app_embeddings_test',
    {
      title: 'App Test Embedding',
      description: 'Run a live smoke test against the active embedding provider.',
      inputSchema: {
        query: z.string().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const result = await engine.testEmbedding(args.query);
        return appResult(
          `Embedding test ${result.ok ? 'PASS' : 'FAIL'} (${result.provider}/${result.model}, ${result.latencyMs}ms).`,
          { result }
        );
      } catch (err: unknown) {
        return errorText(err instanceof Error ? err.message : String(err));
      }
    }
  );

  // app_prefetch_test
  server.registerTool(
    'app_prefetch_test',
    {
      title: 'App Auto-Recall Prefetch Simulator',
      description: 'Simulate session-aware MINJA-safe turn prefetch.',
      inputSchema: {
        query: z.string().min(1),
        sessionId: z.string().min(1),
        scope: z.string().optional(),
        limit: z.number().int().min(1).max(20).optional(),
        maxTokens: z.number().int().min(32).max(8000).optional(),
        minScore: z.number().min(0).max(1).optional(),
        asOf: z.string().optional(),
        allowAutoTrust: z.boolean().optional(),
      },
      _meta: APP_ONLY_META,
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
          allowAutoTrust: args.allowAutoTrust,
        });
        return appResult(
          `Prefetch simulated: ${result.injected.length} injected, ${result.skippedAlreadyInjected} deduped.`,
          { result }
        );
      } catch (err: unknown) {
        return errorText(err instanceof Error ? err.message : String(err));
      }
    }
  );

  // app_observe_session
  server.registerTool(
    'app_observe_session',
    {
      title: 'App Observe & Compress Session',
      description:
        'Run Observational Memory (Observer + Reflector) over JSONL or plain User/Assistant conversation transcripts to produce a prompt-cache-stable compressed observation prefix.',
      inputSchema: {
        sessionId: z.string().optional(),
        jsonlText: z.string().optional(),
        messages: z
          .array(
            z.object({
              role: z.enum(['user', 'assistant', 'tool', 'system']),
              content: z.string(),
              timestamp: z.string().optional(),
              toolName: z.string().optional(),
            })
          )
          .optional(),
        observeThresholdTokens: z.number().int().min(64).max(100000).optional(),
        reflectThresholdTokens: z.number().int().min(64).max(100000).optional(),
        flush: z.boolean().optional(),
        save: z.boolean().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const sessionId = assertValidObservationSessionId(
          args.sessionId?.trim() || `session-${Date.now()}`
        );

        let messages: ConversationMessage[] = [];
        if (Array.isArray(args.messages) && args.messages.length > 0) {
          messages = args.messages.map((m) => ({
            role: m.role,
            content: m.content,
            timestamp: m.timestamp,
            toolName: m.toolName,
          }));
        } else if (typeof args.jsonlText === 'string' && args.jsonlText.trim()) {
          messages = parseObserveInputText(args.jsonlText);
        }

        const om = await engine.loadObservationalMemory(sessionId, {
          ...(args.observeThresholdTokens !== undefined
            ? { observeThresholdTokens: args.observeThresholdTokens }
            : {}),
          ...(args.reflectThresholdTokens !== undefined
            ? { reflectThresholdTokens: args.reflectThresholdTokens }
            : {}),
        });

        const beforeState = om.getState();
        const priorTokens =
          beforeState.observationTokens + beforeState.recentMessageTokens;
        const incomingTokens = estimateMessagesTokens(messages);

        if (messages.length > 0) {
          await om.addMessages(messages);
        }
        if (args.flush === true || (args.flush !== false && messages.length > 0)) {
          await om.flush({ forceObserve: true });
        }
        if (args.save !== false) {
          await om.save();
          if (messages.length > 0 || args.flush === true) {
            await engine.recordDreamSession(1);
          }
        }

        const state = om.getState();
        const stablePrefix = om.buildStablePrefix();
        const contextPrompt = om.buildContextPrompt();
        const compressedTokens = stablePrefix
          ? estimateTokens(stablePrefix)
          : state.observationTokens;
        const rawTokens = Math.max(
          priorTokens + incomingTokens,
          compressedTokens
        );
        const savedPct =
          rawTokens > 0
            ? Math.max(
                0,
                Math.min(
                  100,
                  Math.round(((rawTokens - compressedTokens) / rawTokens) * 100)
                )
              )
            : 0;
        const savedSessions = await listObservationalSessionSummaries(engine);

        return appResult(
          `Observed session ${sessionId}: ${rawTokens} -> ${compressedTokens} tokens (${savedPct}% saved, ${state.observations.length} observations).`,
          {
            sessionId,
            state,
            stablePrefix,
            contextPrompt,
            rawTokens,
            compressedTokens,
            savedPct,
            savedSessions,
          }
        );
      } catch (err: unknown) {
        return errorText(err instanceof Error ? err.message : String(err));
      }
    }
  );

  // app_list_observations
  server.registerTool(
    'app_list_observations',
    {
      title: 'App List Observational Sessions',
      description:
        'List saved Observational Memory sessions in the vault and optionally load a specific session state and stable observation prefix.',
      inputSchema: {
        sessionId: z.string().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const sessions = await listObservationalSessionSummaries(engine);
        if (!args.sessionId?.trim()) {
          return appResult(`Found ${sessions.length} observational session(s).`, {
            sessions,
          });
        }
        const safeId = assertValidObservationSessionId(args.sessionId);
        const exists = sessions.some((s) => s.sessionId === safeId);
        if (!exists) {
          return errorText(`Observation session not found: ${safeId}`);
        }
        const om = await engine.loadObservationalMemory(safeId);
        const state = om.getState();
        const stablePrefix = om.buildStablePrefix();
        const contextPrompt = om.buildContextPrompt();
        return appResult(
          `Loaded observational session ${safeId} (${state.observations.length} observations).`,
          {
            sessions,
            activeSession: {
              sessionId: safeId,
              state,
              stablePrefix,
              contextPrompt,
            },
          }
        );
      } catch (err: unknown) {
        return errorText(err instanceof Error ? err.message : String(err));
      }
    }
  );

  // app_save_automation_config
  server.registerTool(
    'app_save_automation_config',
    {
      title: 'App Save Recall & AutoDream Automation Config',
      description:
        'Persist SessionStart L1 injection toggle and AutoDream schedule/threshold preferences to .memloom/config.json.',
      inputSchema: {
        sessionStartInject: z.boolean().optional(),
        turnPrefetch: z.boolean().optional(),
        autoCapture: z.boolean().optional(),
        switches: z
          .object({
            sessionStartInject: z.boolean().optional(),
            turnPrefetch: z.boolean().optional(),
            autoCapture: z.boolean().optional(),
            ruleDream: z.boolean().optional(),
            agentDream: z.boolean().optional(),
            triageLlm: z.boolean().optional(),
          })
          .optional(),
        autoDream: z
          .object({
            enabled: z.boolean().optional(),
            minHoursSinceLast: z.number().min(0).max(720).optional(),
            minMemoryChanges: z.number().int().min(0).max(10000).optional(),
            minQuestionsSinceLast: z.number().int().min(0).max(100000).optional(),
            model: z.string().optional(),
            rule: z
              .object({
                enabled: z.boolean().optional(),
                minCooldownHours: z.number().min(0).optional(),
                minDaysSinceLast: z.number().min(0).optional(),
                minNewOrDirtyItems: z.number().int().min(1).optional(),
                maxBatchSize: z.number().int().min(1).optional(),
              })
              .optional(),
            agent: z
              .object({
                enabled: z.boolean().optional(),
                minCooldownHours: z.number().min(0).optional(),
                minDaysSinceLast: z.number().min(0).optional(),
                minSemanticItems: z.number().int().min(1).optional(),
                maxItemsPerRun: z.number().int().min(1).optional(),
                maxRunsPerWeek: z.number().int().min(1).optional(),
                maxEstimatedTokensPerRun: z.number().int().min(1000).optional(),
                maxConsecutiveFailures: z.number().int().min(1).optional(),
                model: z.string().optional(),
              })
              .optional(),
          })
          .optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const hookPatch: Record<string, boolean> = {};
        if (args.sessionStartInject !== undefined) {
          hookPatch.sessionStartInject = args.sessionStartInject;
        }
        if (args.turnPrefetch !== undefined) {
          hookPatch.turnPrefetch = args.turnPrefetch;
        }
        if (args.autoCapture !== undefined) {
          hookPatch.autoCapture = args.autoCapture;
        }
        if (Object.keys(hookPatch).length > 0) {
          await engine.setHooksConfig(hookPatch);
        }
        if (args.autoDream !== undefined) {
          const curAuto = engine.getAutoDreamConfig();
          const { rule: rulePatch, agent: agentPatch, ...restAuto } = args.autoDream;
          await engine.setAutoDreamConfig({
            ...restAuto,
            ...(rulePatch && curAuto.rule
              ? { rule: { ...curAuto.rule, ...rulePatch } }
              : {}),
            ...(agentPatch && curAuto.agent
              ? { agent: { ...curAuto.agent, ...agentPatch } }
              : {}),
          });
        }
        if (args.switches) {
          for (const key of FEATURE_SWITCH_NAMES) {
            const val = args.switches[key as FeatureSwitchName];
            if (typeof val === 'boolean') {
              await engine.setFeatureSwitch(key, val);
            }
          }
        }
        const hooksConfig = engine.getHooksConfig();
        const autoDreamConfig = engine.getAutoDreamConfig();
        const switches = engine.getFeatureSwitches();
        const [dreamState, dreamCircuit] = await Promise.all([
          loadDreamStateSummary(engine),
          engine.getDreamCircuitStatus(),
        ]);
        return appResult('Saved automation configuration.', {
          hooksConfig,
          autoDreamConfig,
          dreamState,
          switches,
          zeroTokenMode: switches.zeroTokenMode,
          dreamCircuit,
          triageLlm: engine.getTriageLlmConfig(),
        });
      } catch (err: unknown) {
        return errorText(err instanceof Error ? err.message : String(err));
      }
    }
  );

  // app_doctor
  server.registerTool(
    'app_doctor',
    {
      title: 'App Vault Health Check',
      description: 'Run diagnostic checks across vault, SQLite index, and embedding configuration.',
      inputSchema: {},
      _meta: APP_ONLY_META,
    },
    async () => {
      try {
        const report = await engine.doctor();
        return appResult(`Vault health: ${report.ok ? 'OK' : 'ISSUES FOUND'}.`, {
          report,
        });
      } catch (err: unknown) {
        return errorText(err instanceof Error ? err.message : String(err));
      }
    }
  );

  // app_reindex
  server.registerTool(
    'app_reindex',
    {
      title: 'App Rebuild Index',
      description: 'Rebuild .memloom/index.sqlite completely from Markdown vault files.',
      inputSchema: {},
      _meta: APP_ONLY_META,
    },
    async () => {
      try {
        const result = await engine.reindex();
        return appResult(
          `Reindexed ${result.indexed} memories in ${result.durationMs}ms.`,
          { result }
        );
      } catch (err: unknown) {
        return errorText(err instanceof Error ? err.message : String(err));
      }
    }
  );

  // app_set_ui_language
  server.registerTool(
    'app_set_ui_language',
    {
      title: 'App Set UI Language',
      description: 'Persist the MemLoom UI language preference ("zh" or "en") into .memloom/config.json.',
      inputSchema: {
        language: uiLanguageEnum,
      },
      _meta: APP_ONLY_META,
    },
    async ({ language }) => {
      try {
        const uiLanguage = await engine.setUiLanguage(language as UiLanguage);
        return appResult(`UI language set to ${uiLanguage}.`, {
          uiLanguage,
        });
      } catch (err: unknown) {
        return errorText(err instanceof Error ? err.message : String(err));
      }
    }
  );

  // app_restart_server
  server.registerTool(
    'app_restart_server',
    {
      title: 'App Restart Server',
      description:
        'Atomically restart the MemLoom MCP backend (in supervised mode with rollback guard) or hot-reload vault config & SQLite index (in direct mode).',
      inputSchema: {
        clientUiHash: z
          .string()
          .optional()
          .describe('Currently loaded UI bundle SHA-256 hash prefix for update detection'),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const started = Date.now();
      const previousPid = process.pid;
      const clientUiHash = args.clientUiHash?.trim() || '';
      try {
        await engine.reload();
        const uiHash = await computeMcpAppUiHash();
        const uiChanged = Boolean(clientUiHash && uiHash && clientUiHash !== uiHash);
        const registeredTools = (
          server as unknown as { _registeredTools?: Record<string, unknown> }
        )._registeredTools;
        const toolsCount = registeredTools ? Object.keys(registeredTools).length : 54;
        const durationMs = Math.max(0, Date.now() - started);
        const restartedAt = new Date().toISOString();
        const payload: AppRestartServerPayload = {
          ok: true,
          mode: 'direct',
          rolledBack: false,
          pid: process.pid,
          previousPid,
          durationMs,
          toolsCount,
          uiHash,
          uiChanged,
          restartedAt,
        };
        return appResult(
          JSON.stringify(payload),
          payload as unknown as Record<string, unknown>
        );
      } catch (err: unknown) {
        const durationMs = Math.max(0, Date.now() - started);
        const restartedAt = new Date().toISOString();
        const payload: AppRestartServerPayload = {
          ok: false,
          mode: 'direct',
          rolledBack: false,
          pid: process.pid,
          previousPid,
          durationMs,
          error: err instanceof Error ? err.message : String(err),
          restartedAt,
        };
        return appResult(
          JSON.stringify(payload),
          payload as unknown as Record<string, unknown>
        );
      }
    }
  );

  // app_get_scoreboard
  server.registerTool(
    'app_get_scoreboard',
    {
      title: 'App Get Vault Scoreboard',
      description:
        'Compute the live 4-dimension engineering audit scoreboard (cleanliness, trust, activity, efficiency), real 30-day prefetch telemetry, latest Golden Set eval, and actionable deductions/waste/ace lists.',
      inputSchema: {},
      _meta: APP_ONLY_META,
    },
    async () => {
      try {
        const scoreboard = await engine.getScoreboard();
        return appResult(
          `Scoreboard: ${scoreboard.totalScore}/100 (adoption ${scoreboard.prefetch.adoptionRate}%, abstain ${scoreboard.prefetch.abstainRate}%).`,
          { scoreboard }
        );
      } catch (err: unknown) {
        return errorText(err instanceof Error ? err.message : String(err));
      }
    }
  );

  // app_run_golden_eval
  server.registerTool(
    'app_run_golden_eval',
    {
      title: 'App Run Golden Set Evaluation',
      description:
        'Execute scripts/run-eval.mjs --json to refresh offline Recall@3, MRR, anchor hit, and cross-scope zero-leak benchmarks, saving .memloom/eval-latest.json.',
      inputSchema: {},
      _meta: APP_ONLY_META,
    },
    async () => {
      try {
        const goldenEval = await engine.runGoldenEval();
        const scoreboard = await engine.getScoreboard();
        return appResult(
          goldenEval.available
            ? `Golden eval complete: Recall@3 ${goldenEval.recallAt3 ?? 0}%, MRR ${goldenEval.mrr ?? 0}.`
            : 'Golden eval completed without benchmark metrics.',
          {
            ok: goldenEval.available,
            goldenEval,
            scoreboard,
          }
        );
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        try {
          const scoreboard = await engine.getScoreboard();
          return appResult(`Golden eval failed: ${message}`, {
            ok: false,
            error: message,
            goldenEval: scoreboard.goldenEval,
            scoreboard,
          });
        } catch {
          return errorText(message);
        }
      }
    }
  );

  // app_apply_scoreboard_action
  server.registerTool(
    'app_apply_scoreboard_action',
    {
      title: 'App Apply Scoreboard Remediation Action',
      description:
        'Execute a 1-click scoreboard remediation action (compress_memory_md, flag_stale_90d, bound_waste, enrich_keywords, review_conflicts, reset_circuit, pin, unpin, archive, or bound_single) and return the refreshed scoreboard.',
      inputSchema: {
        actionKind: z.enum([
          'compress_memory_md',
          'flag_stale_90d',
          'bound_waste',
          'enrich_keywords',
          'review_conflicts',
          'reset_circuit',
          'pin',
          'unpin',
          'archive',
          'bound_single',
        ]),
        memoryId: z.string().min(1).optional(),
        memoryIds: z.array(z.string().min(1)).optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const res = await engine.applyScoreboardAction({
          actionKind: args.actionKind,
          memoryId: args.memoryId,
          memoryIds: args.memoryIds,
        });
        return appResult(res.message, {
          ok: res.ok,
          message: res.message,
          scoreboard: res.scoreboard,
        });
      } catch (err: unknown) {
        return errorText(err instanceof Error ? err.message : String(err));
      }
    }
  );
}
