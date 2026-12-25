---
name: memloom
description: >-
  Search, capture, triage, and consolidate durable engineering knowledge in the
  local MemLoom vault via 3-layer Progressive Disclosure and AutoDream.
---

# `/memloom` — Local-First Agent Memory Workflow

Use this skill when the user asks to recall prior decisions/postmortems, save verified lessons, triage inbox candidates, or run offline AutoDream consolidation.

## Core Operations

1. **Recall (3-Layer Progressive Disclosure)**:
   - Start with `memory_search` (pass `scope: "project:<slug>"` and optional `asOf` ISO-8601 timestamp for historical truth) or `memory_index` for L1 catalog browsing.
   - Load full Markdown only via `memory_get` for confirmed hits.
2. **Save / Update / Supersede**:
   - Always search first to avoid duplicates.
   - Use `memory_save` with `type` (`rule`, `preference`, `postmortem`, `decision`, `lesson`, `fact`, `working`), `scope`, 5–8 bilingual `keywords`, and verbatim `anchors`.
   - Use `memory_merge` to enrich an existing entry or `memory_supersede` when replacing an outdated fact/decision (never leave conflicting active truths).
3. **Inbox Triage**:
   - Call `memory_list_inbox`, inspect duplicates/conflicts with `memory_search`, then present a concise action table (`approve` / `merge` / `supersede` / `reject`).
4. **Offline Consolidation (`memory_dream`)**:
   - Run `memory_dream({ dryRun: true, force: true, compileWiki: true })` first to preview date normalization, duplicates, and `MEMORY.md` (`<= 200` lines / `<= 4.5 KB`) health before applying changes.
