---
description: Recall personal and project memories via 3-layer Progressive Disclosure (memory_index -> memory_search -> memory_get), use bi-temporal asOf when checking history, and capture verified knowledge cleanly.
---

# MemLoom Memory Recall & Capture Protocol (v2)

You have access to the user's local-first personal knowledge base through the `memloom` MCP server.

## 1. 3-Layer Progressive Disclosure (Save Context Tokens)

Follow this strict 3-layer workflow instead of dumping full memory files unnecessarily:

1. **Layer 1 — L1 Index (`memory_index` / `memloom://memory-md`)**:
   - At the start of a task or when exploring a project scope, inspect the compact L1 catalog (`memory_index` with `scope`, or `memloom://memory-md`) to see what exists without loading full bodies.
2. **Layer 2 — Hybrid Search (`memory_search` / `memory_prefetch`)**:
   - Call `memory_search` with a focused query (and `scope`, e.g. `project:<repo-name>`) to retrieve ranked snippets with score breakdowns.
   - When answering historical questions ("what was our policy in March?"), pass `asOf` (ISO-8601 date/timestamp) for bi-temporal time-travel recall.
   - For turn-level automatic recall without repeating memories already injected in this conversation, `memory_prefetch` handles session deduplication, hard scope isolation, strict MINJA trust filtering (`verified` only by default), and a token budget of `800` default / `<= 1500` cap.
3. **Layer 3 — Full Detail (`memory_get`)**:
   - Only call `memory_get` on the specific `id`(s) whose Layer 1/2 metadata or snippets confirm relevance. Reads are pure CQRS (metrics update SQLite `memory_metrics` only and never rewrite `.md` files).

Prefer `active` and `verified` memories. Do not rely on `superseded` or `untrusted` entries unless explicitly auditing history or triaging inbox candidates.

## 2. Capture Verified Knowledge (Low Noise & Anti-Bloat)

Save memories only when the knowledge is **durable and verified**:

- Explicit workflow rules and invariants (`type: "rule"`, decay-exempt)
- Explicit user preferences (`type: "preference"`, decay-exempt)
- Verified ops/bug postmortems (`type: "postmortem"`, decay-exempt)
- Architectural decisions and trade-offs (`type: "decision"`)
- Verified root causes and fixes (`type: "lesson"`)
- Reusable environment facts or conventions (`type: "fact"`)
- Short-lived task context (`type: "working"`, auto-expires after `14d` default TTL unless `pinned: true`)

Include 5–8 bilingual `keywords` (ZH/EN synonyms) and exact `anchors` (error strings, commands, config keys, version preconditions) so consolidation never waters down technical facts. Do **not** save raw logs, temporary debugging chatter, unverified guesses, or secrets/API keys.

### Conflict Governance & Two-Stage Incremental AutoDream Consolidation

- Check `memory_search` (or inspect `similarHints` returned by `memory_save`) before creating a duplicate entry.
- Use `memory_merge` to enrich an existing memory (preserves `anchors` and `keywords`).
- Use `memory_supersede` when a newer decision replaces an older one (automatically stamps bi-temporal `validTo`/`validFrom` and preserves lineage).
- Flag a recalled memory with `needsReview: true` if the user corrects it so the next Dream run prioritizes it.
- Use `status: "inbox"` for uncertain or auto-distilled takeaways (auto-ages and archives after `21d` default TTL if uncorroborated).
- **Stage 1 AutoDream (0-Token deterministic rule consolidation, enabled by default)**: enforces a `>= 12h` hard cooldown floor, then triggers incrementally when `>= 3 days` elapsed since last Rule Dream OR `>= 10` new inbox/dirty items accumulate (processes at most `<= 50` items/run), validates frontmatter + `MEMORY.md` (`<= 200 lines` / `<= 4.5KB`) + zero dangling `supersedes`, and rolls back cleanly on validation failure.
- **Stage 2 AutoDream (opt-in Agent/LLM semantic consolidation, disabled by default & hard-blocked by `MEMLOOM_ZERO_TOKEN_MODE=1`)**: triggers only when `>= 168h` (7d) cooldown passed, `< 1` run in the rolling 7-day window, circuit breaker closed (`< 3` consecutive failures), and `>= 5` unresolved semantic items exist in Stage 1's queue (capped at `<= 25` items/run and `<= 30,000` estimated tokens).
