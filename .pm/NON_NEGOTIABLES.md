# Non-Negotiable Product Contracts (`agy-memloom`)

Locked baseline contracts derived from code, governance constitution, and Round-1 PM audit (`NN-01`–`NN-10`). Any change that violates one of these contracts is a P0 regression.

| ID | Contract | Verification Anchor |
| --- | --- | --- |
| `NN-01` | Markdown is the single source of truth; deleting `.memloom/index.sqlite` and running `memloom reindex` rebuilds the full index losslessly. | `README.md`, `src/service.ts` |
| `NN-02` | Secret redaction runs before persistence (`sk-...`, `ghp_...`, `AKIA...`, Bearer tokens, private keys); plaintext API keys are never written to `.memloom/config.json`. | `src/vault/quality.ts`, `src/service.ts` |
| `NN-03` | MINJA anti-poisoning gate: `prefetch` never injects `inbox`, `untrusted`, `superseded`, or (unless opted in) `auto` memories by default, and accurately reports `skippedUntrusted` for blocked relevant candidates. | `src/index/prefetch.ts` |
| `NN-04` | `MEMLOOM_ZERO_TOKEN_MODE=1` is a global hard circuit breaker across both backend and UI: blocks all background LLM / Agent / remote Embedding calls, disables `AI 全面整理` buttons, and updates autonomy hints unambiguously. | `src/config.ts`, `src/dream/state.ts`, `src/distiller/triage-evaluator.ts`, `src/mcp-app/views/dream.ts` |
| `NN-05` | Unified single frontend build artifact: `dist/mcp/app.html` drives both the native Antigravity MCP App and the standalone `memloom serve` local Web UI. | `src/server/ui.ts`, `scripts/build-mcp-app.mjs` |
| `NN-06` | Local HTTP server binds strictly to localhost with Host/CSRF/Content-Type/CSP hardening and zero external CDN dependencies. | `src/server/http-server.ts`, `src/server/ui.ts` |
| `NN-07` | Quality-over-quantity and archive-never-hard-delete: non-compliant entries (e.g. `postmortem` missing root cause) are routed to `inbox/` with `reviewKind: hygiene` and `lintWarnings`; active-only sidebar counts never mix inbox items into active filters. | `docs/governance-constitution.md`, `src/index/sqlite-index.ts`, `src/mcp-app/views/memories.ts` |
| `NN-08` | `MEMORY.md` strictly respects the lightweight L1 budget (`<= 200 lines`, `<= 4608B` default cap) using adaptive density so ~46 short memories stay healthy without premature capacity penalty or silent truncation, and `memoryMdLines` uses one unified line-counting rule across `dream`, `stats`, `indexer`, and `scoreboard`. | `src/dream/wiki-compiler.ts`, `src/index/indexer.ts`, `src/service.ts`, `src/scoreboard.ts` |
| `NN-09` | Zero-Key local default: works out-of-the-box with `hash-local` 256d embeddings and `heuristic` distiller; offline Ollama gracefully falls back without breaking search. | `src/index/embedding-presets.ts`, `src/index/embeddings.ts` |
| `NN-10` | SSRF, path traversal, and symlink confinement protections hold on `web-url`, `local-files`, and `pdf` connectors. | `src/connectors/ssrf.ts`, `src/connectors/fs-utils.ts` |
