---
name: memloom
description: >-
  Query, capture, triage, and consolidate durable engineering and operations
  memories in the shared local MemLoom vault via MCP tools.
---

# MemLoom Memory Workflow (Codex CLI)

Use this skill when recalling past architectural decisions/postmortems, recording verified lessons, triaging inbox candidates, or consolidating the local vault.

## 1. Progressive Disclosure Recall

- **L1 Catalog**: Call `memory_index` (optionally scoped to `project:<slug>` or `asOf` ISO-8601 timestamp) when browsing what exists.
- **L2 Hybrid Search / Prefetch**: Call `memory_search` or `memory_prefetch` (`verified`-only, hard scope isolation `global + project:<slug>`, `<= 1500` tokens) with concise bilingual ZH/EN terms.
- **L3 Full Read**: Call `memory_get` only on specific IDs selected from L1/L2.

## 2. Disciplined Write & Conflict Resolution

- Always run `memory_search` before `memory_save` to avoid duplicates.
- Store cross-project habits/rules in `scope: "global"` and repo-coupled paths/ports/configs in `scope: "project:<slug>"`.
- Include 5–8 bilingual `keywords` and exact `anchors` (error codes, file paths, commands, config keys).
- Prefer `memory_merge` to enrich existing notes and `memory_supersede` to cleanly retire outdated facts/decisions with bi-temporal `validFrom`/`validTo` lineage.
- Never persist API keys, tokens, secrets, or transient debug logs.

## 3. Triage & Offline Dream Consolidation

- Call `memory_list_inbox` to inspect unreviewed candidates and act via `memory_triage` (`approve` / `reject`), `memory_merge`, or `memory_supersede`.
- Run `memory_dream({ dryRun: true, force: true, compileWiki: true })` to preview deterministic consolidation and `MEMORY.md` (`<= 200` lines / `<= 4.5 KB`) compilation before applying.
