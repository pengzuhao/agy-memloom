# PM Audit Findings & Remediation Log (`agy-memloom`)

Source: Round-1 read-only blind PM audit (`pm-agy-memloom.md`, `HEAD 0fb3e52`, score `2.5/10 FAIL`).

## Summary

| ID | Severity | Area | Root Cause | Fix Status |
| --- | --- | --- | --- | --- |
| `P0-01` | P0 (`V2`) | `记忆库` sidebar `仅待复核 6 → 0 条` | `sqlite-index.ts:2613` counted `active + inbox` `needsReview`, `memories.ts:355` rendered it in active-only sidebar, `selectors.ts:161` filtered active catalog only. | FIXED & VERIFIED |
| `P0-02` | P0 (`V2`) | `整理` view under `MEMLOOM_ZERO_TOKEN_MODE=1` | `AI 全面整理` stayed clickable (`disabled: false`) and autonomy hint still claimed Gemini auto-runs under the 0-Token circuit-breaker banner. | FIXED & VERIFIED |
| `P1-03` | P1 (`V4`) | Mobile `380x760` topbar overflow in 0-Token mode | `0-Token 模式` badge sat inside `.ml-topbar-right` button row (`scrollWidth: 399 > 380`), clipping `+ 新建`. | FIXED & VERIFIED |
| `P1-04` | P1 (`V4`) | Scoreboard EN strings + `MEMORY.md` 98% cap at 46 entries + `memoryMdLines` 13 vs 14 | `src/scoreboard.ts` generated untranslated English hints/deductions; `buildMemoryMd` stayed verbose (~100B/bullet) hitting `4608B` at 46 items; `indexer.ts`/`service.ts` counted trailing `\n` while `wiki-compiler.ts` stripped it. | FIXED & VERIFIED |
| `P1-05` | P1 (`V5`) | Inbox within-batch dup scoring + CLI `add` trust hint + `prefetch` `skippedUntrusted` | `evaluateBatch` only compared candidates against active vault entries (missed intra-batch duplicates); CLI `add` defaulted to `trustLevel: auto` silently; `prefetch` `skippedUntrusted` missed low-score `auto`/inbox hits. | FIXED & VERIFIED |
| `D-01` | Deletion | Dead `inboxViewMode === 'focus'` mode | Complete focus-mode state machine and back button existed with no list-view entry button. User decided to remove it completely. | FIXED & VERIFIED |
| `D-02` | Docs | Tool/resource count drift | Docs/comments claimed `14 tools / 3 resources`, `14 + 21`, `v0.3`, `34 app_*`; actual code registers **54 tools** (`16 memory_*` + `1 open_memloom` + `37 app_*`) and **6 resources**. | FIXED & VERIFIED |
| `D-03` | Hygiene | Duplicate `plugins/antigravity/mcp.json` vs `mcp_config.json` | Both 157B files could silently drift without an automated check. Added Vitest consistency assertion. | FIXED & VERIFIED |
| `D-04` | IA Split | `导入` tab silently opened `待确认` inbox | `topbar.ts` merged `inbox` and `import` into one tab. User decided to split into **`待审`** (with count badge) and **`导入`** (direct import page). | FIXED & VERIFIED |
| `D-05` | Docs/Tests | Stale test titles & SQLite WASM phrasing | `tests/e2e.test.ts` titles still cited `14 tools`/`20 app-only tools`; READMEs omitted `better-sqlite3` priority + `node-sqlite3-wasm` zero-compile fallback. | FIXED & VERIFIED |
