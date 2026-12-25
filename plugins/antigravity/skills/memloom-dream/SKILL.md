---
name: memloom-dream
description: >-
  Run deep semantic AutoDream consolidation on the local MemLoom vault using
  Antigravity's native Gemini Helium model via the memloom-dreamer subagent
  (zero extra API keys required), reporting consolidation results and estimated
  token usage into MemLoom Dream history.
---

# `/memloom-dream` — Native Antigravity Gemini Helium Deep Dream

Use this skill when the user invokes `/memloom-dream` or asks to deeply consolidate, deduplicate, resolve subtle contradictions, clean up titles, and rebuild `MEMORY.md` & `wiki/*.md` in their MemLoom vault.

## Execution Instructions

1. **Invoke the `memloom-dreamer` Subagent**:
   - Delegate the consolidation run to the **`memloom-dreamer`** subagent (`invoke_subagent` with agent/role `memloom-dreamer`).
   - **Model Selection (Native Antigravity Quota — Zero Extra API Key)**:
     - Default: run `memloom-dreamer` with **`Model: "Gemini Helium (Medium)"`**.
     - Thorough / deep mode (when the user explicitly requests `deep`, `thorough`, `high`, or `深度彻底整理`): run `memloom-dreamer` with **`Model: "Gemini Helium (High)"`**.
2. **Pass User Scope, Mode, Batch Cap, Lock ID & Anti-Bloat Requirements**:
   - Forward any user-specified `--dry-run` / `试运行` / `preview` flag, `--lock-id <id>` (if passed by the UI button or AutoDream gate), or target `scope` (e.g. `project:memloom`) directly in the subagent task prompt.
   - Enforce anti-bloat & anti-token-burn guardrails: two-stage 0-Token (`rule`) -> capped Agent (`stage: "agent"`, `<= 25` `allowedMemoryIds` from Stage 1 `semanticQueue`, `<= 30,000` estimated tokens, independent switches `ruleDream`/`agentDream`, `MEMLOOM_ZERO_TOKEN_MODE=1` kill switch, exponential backoff + `maxRunsPerWeek` circuit breaker), Agent-driven **Scope semantic judgment (`scope_review`)** (abstract reusable habits/lessons to `global` while keeping/binding repo-hard-coupled specifics to `project:<slug>`), verbatim `anchors` preservation across merges & `wiki/*.md`, and post-dream schema/budget validation (`MEMORY.md <= 200 lines / <= 4.5 KB`, zero dangling `supersedes`, automatic snapshot rollback on failure, git commit summary when vault is a git repo).
   - Require `memloom-dreamer` in apply mode to hold the cross-process lock lease (either using the forwarded `lockId` or acquiring one via `memory_dream({ dryRun: true, force: true, compileWiki: true, acquireLease: true })` in Step 1, aborting immediately if locked) and pass `lockId` + `externalReport` (including `mode: "helium"`, `model`, `trigger: "manual"`, `addedCount`, `mergedCount`, `supersededCount`, `archivedCount`, `titlesCleanedCount`, `estimatedInputTokens`, `estimatedOutputTokens`, `estimatedTotalTokens`, `toolCalls`, `summary`, AND a structured `changes` array recording every `added`/`merged`/`superseded`/`archived`/`cleaned` item with `scope`, memory IDs `targetId`/`sourceId`/`oldId`/`newId`, `beforeTitle`/`afterTitle`, and `reason`) into the final `memory_dream({ force: true, compileWiki: true, maxBatchSize: 50, lockId, externalReport })` call so `dream-history.json`, `dream-runs/<runId>.json`, and the MemLoom UI panel record every run with full auditability and one-click undo while releasing the lock atomically!
3. **Present the Final Summary**:
   - Relay `memloom-dreamer`'s concise bilingual report directly to the user, ensuring it explicitly includes both **整理结果** (duplicates merged, semantic conflicts resolved or flagged, titles cleaned, `MEMORY.md` size & `wiki/` pages) AND **估算 Token 消耗** (input / output / total tokens + tool call count).
   - Never use Mermaid diagrams in the summary.
