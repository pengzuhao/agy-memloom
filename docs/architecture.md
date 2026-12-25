# MemLoom Architecture

MemLoom is a **local-first personal knowledge base and AI Agent memory engine**. Its core architectural principle is that **plain Markdown files on disk are the single source of truth**, while the SQLite hybrid search index, compiled `MEMORY.md` / `wiki/` views, and per-session caches are fast, disposable, rebuildable accelerators.

---

## High-Level System Overview (v2)

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="architecture/memloom-architecture.dark.png">
  <source media="(prefers-color-scheme: light)" srcset="architecture/memloom-architecture.light.png">
  <img alt="MemLoom System Architecture" src="architecture/memloom-architecture.light.png" width="100%">
</picture>

> Interactive diagram: [`architecture/memloom-architecture.html`](architecture/memloom-architecture.html) ([Light SVG](architecture/memloom-architecture.light.svg) · [Dark SVG](architecture/memloom-architecture.dark.svg)).

---

## Vault Filesystem Layout

Every MemLoom vault is a self-contained directory that can be synced with Git, Syncthing, or iCloud Drive and edited directly in any text editor or Obsidian.

| Path | Role | Source of Truth? |
| :--- | :--- | :--- |
| `<vault>/memories/*.md` | Curated `active`, `superseded`, and `archived` memories | **Yes** |
| `<vault>/inbox/*.md` | Staged candidates extracted from conversations or connectors awaiting triage | **Yes** |
| `<vault>/sources/*.md` | Imported reference documents (`type: source`, e.g. Markdown folders, bookmarks) | **Yes** |
| `<vault>/MEMORY.md` | Compiled ≤200-line L1 progressive-disclosure catalog for session-start loading | Derived view |
| `<vault>/wiki/<scope>.md` | Karpathy-style compounding topic/scope wiki pages compiled by `memloom dream` | Derived view |
| `<vault>/.memloom/config.json` | Vault settings (default scope, embedding/distiller provider, ranking weights) | **Yes** |
| `<vault>/.memloom/cursors.json` | Per-connector incremental sync watermarks | Operational state |
| `<vault>/.memloom/dream-state.json` | Dream threshold-gating state (`lastDreamAt`, `sessionsSinceLastDream`) | Operational state |
| `<vault>/.memloom/prefetch-sessions.json` | Bounded per-session injected-memory dedup ledger for async prefetch | Operational state |
| `<vault>/.memloom/observations/<id>.json` | Prompt-cache-stable Observer + Reflector state per long session | Operational state |
| `<vault>/.memloom/index.sqlite` | SQLite FTS5 + vector cache; safely deleted and rebuilt via `memloom reindex` | Derived cache |

---

## Core Subsystems & Strict Module Boundaries

| Subsystem | Directory | Responsibility |
| :--- | :--- | :--- |
| **Shared Contracts** | `src/types.ts`, `src/config.ts` | Canonical TypeScript interfaces (v1 + v2 bi-temporal, L1 catalog, prefetch, dream/wiki, observational memory) and path/config resolution. |
| **Vault Storage** | `src/vault/**` | Markdown + YAML frontmatter parsing/serialization with bi-temporal (`validFrom`, `validTo`, `recordedAt`) and `trustLevel` fields, atomic file writes, path-traversal protection, CRUD, inbox approve/reject, merge, supersede lineage, and access tracking. |
| **Hybrid Search & Prefetch** | `src/index/**` | Zero-native-addon SQLite (`node-sqlite3-wasm`) with FTS5 BM25 (CJK + English/code tokenization), semantic embedding presets (`hash-local`, Ollama `bge-m3`/`nomic`/`qwen3`, OpenAI-compatible) with localhost Ollama probing, resilient fallback, and dimension-mismatch guards, RRF + recency + scope boost, bi-temporal `asOf` time-travel queries, fast L1 `getCatalog()`, duplicate/conflict detection, and MINJA-safe per-session `prefetchMemories()`. |
| **Dream & Wiki Engine** | `src/dream/**` | Threshold-gated 4-phase offline consolidation (`Orient -> Gather Signal -> Consolidate -> Prune & Index`), ZH/EN relative-to-absolute date normalization, duplicate/conflict reporting, strict ≤200-line `MEMORY.md` builder, and `<vault>/wiki/<scope>.md` compiler. |
| **Connectors & Distiller** | `src/connectors/**`, `src/distiller/**` | Incremental cursor store, secret redaction before persistence, Agent transcript connectors (`antigravity`, `agent-jsonl`), local & web importers (`markdown-dir`, `bookmarks-json`, `pdf` via pure-JS `unpdf`, SSRF-safe `web-url` with HTML-to-Markdown), trust-level tagging, zero-API-key `HeuristicDistiller`, and optional `LLMDistiller`. |
| **Observational Memory** | `src/observational/**` | Prompt-cache-friendly long-session middleware: CJK/Latin token counter, `Observer` (compresses older turns + large tool outputs into dated priority-tagged observations), and `Reflector` (condenses observations into a stable reflection prefix). |
| **Engine & Surfaces** | `src/service.ts`, `src/mcp/**`, `src/cli/**`, `src/server/**` | `MemLoomEngine` keeps Markdown vault and SQLite index synchronized on every write; exposes MCP stdio server, `memloom` CLI, local Web UI + REST API, and native Antigravity plugin hooks. |

---

## Memory Lifecycle, Bi-Temporal Lineage & Trust Governance

To prevent stale, contradictory, or poisoned context from degrading AI Agent accuracy, every memory tracks explicit **lifecycle status**, **bi-temporal validity**, and **trust boundary**:

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="architecture/memloom-workflow.dark.png">
  <source media="(prefers-color-scheme: light)" srcset="architecture/memloom-workflow.light.png">
  <img alt="MemLoom Core Workflow" src="architecture/memloom-workflow.light.png" width="100%">
</picture>

> Interactive workflow diagram: [`architecture/memloom-workflow.html`](architecture/memloom-workflow.html) ([Light SVG](architecture/memloom-workflow.light.svg) · [Dark SVG](architecture/memloom-workflow.dark.svg)).

**Lifecycle Transitions:**
- **Stage (`inbox`)**: Connectors redact secrets, attach trust (`auto` or `untrusted`), and stage distilled candidates in `<vault>/inbox/`.
- **Promote (`active`, `verified`)**: Approving an inbox candidate promotes it to `<vault>/memories/` with `trustLevel: 'verified'`; rejecting archives or deletes it.
- **Evolve (`merge` / `supersede`)**: Merging enriches an active entry in place; superseding at `effectiveAt = T2` stamps `validTo = T2` on the old entry (`status: superseded`, `supersededBy`) and `validFrom = T2` on the replacement so default search stays current while `asOf < T2` recovers historical truth.

### Key Storage Invariants
1. **Bi-Temporal Fields**: Every entry records `validFrom` (defaults to `createdAt`), optional `validTo` (automatically stamped when superseded), and `recordedAt` (defaults to `createdAt`). Older v1 Markdown files without these fields parse cleanly with backward-compatible defaults.
2. **Time-Travel Recall (`asOf`)**: Passing `asOf` to `search()` or `getCatalog()` filters by `validFrom <= asOf` and (`validTo IS NULL OR validTo > asOf`), allowing historical queries to recover superseded facts as they stood at that moment.
3. **Trust-Level Boundary (MINJA Anti-Poisoning)**: Direct user saves and approved inbox entries carry `trustLevel: 'verified'`, auto-distilled conversation candidates carry `'auto'`, and external clips carry `'untrusted'`. Async `prefetch` strictly refuses `inbox`, `superseded`, `archived`, and `'untrusted'` memories (and requires `allowAutoTrust: true` to include `'auto'`).
4. **Atomic Persistence & Truthful Timestamps**: Every write uses a same-directory temporary file with `fsync` + `fs.rename`. `recordAccess()` updates `accessCount` and `lastAccessedAt` without altering `updatedAt`.

---

## 3-Layer Progressive Disclosure & Async Prefetch

MemLoom minimizes context token waste and preserves LLM prompt-cache hit rates via three retrieval layers:

| Layer | Mechanism | Token Cost | Purpose |
| :--- | :--- | :--- | :--- |
| **L0 — Session Start** | `<vault>/MEMORY.md` (strictly ≤200 lines) | Very low | Compact global rules + scope directory loaded once at session start. |
| **L1 — Catalog & Prefetch** | `memory_index` / `memory_prefetch` | Low (budgeted) | Metadata-only catalog lookup or per-turn verified snippet attachment with per-session dedup (`prefetch-sessions.json`) so system prompt prefix stays cache-hot. |
| **L2 — Hybrid Search** | `memory_search` (BM25 + Vector RRF + `asOf`) | Medium | Targeted ranked snippets with explainable `SearchScoreBreakdown`. |
| **L3 — Full Read** | `memory_get` (records access) | Full entry | Loads complete Markdown body only when needed. |

---

## Offline Dream Consolidation & Observational Memory

- **Dream (`memloom dream`)**: Runs 4 phases (`Orient -> Gather Signal -> Consolidate -> Prune & Index`) gated by elapsed hours and session count in `.memloom/dream-state.json` (bypassable via `--force`, previewable via `--dry-run`). Normalizes Chinese & English relative dates (`昨天`, `last week`, etc.) into anchored `YYYY-MM-DD` dates idempotently, flags near-duplicates and conflicting decisions, rebuilds `MEMORY.md` within the line cap, and compiles `<vault>/wiki/<scope>.md`.
- **Observational Memory (`src/observational/`)**: For long-running Agent sessions, `Observer` watches `recentMessages` and compresses older turns/tool outputs into dated `ObservationItem`s once `observeThresholdTokens` is crossed, while `Reflector` condenses accumulated observations into a compact `reflectionSummary` once `reflectThresholdTokens` is crossed—keeping the prompt prefix append-only and cache-friendly while preserving recent turns verbatim.

---

## Security & Portability Decisions

- **Zero Native Addons**: Uses `node-sqlite3-wasm` (SQLite3 compiled to WebAssembly with FTS5 enabled), eliminating `node-gyp` build failures and Node ABI mismatches across Node 20–26 on macOS, Linux, and Windows.
- **Path-Traversal & Symlink Defense**: Memory IDs match `^[\p{L}\p{N}][\p{L}\p{N}._-]{0,127}$` (UTF-8 bounded, blocking `/`, `\`, `..`, and null bytes); all direct read/write/update/delete/access paths verify `fs.realpath` stays strictly within `vaultRoot` (`assertSafeVaultTarget`), and vault scans ignore symlinks escaping the vault boundary.
- **Secret Redaction & Zero Plaintext Config Keys**: Conversation, PDF, and Web URL connectors scrub high-risk credentials (API keys, GitHub tokens, AWS keys, Bearer tokens, webhooks, PEM blocks) before candidates hit disk. Embedding and distiller configs store only `apiKeyEnv` (environment variable names)—never plaintext API keys.
- **SSRF-Safe Web URL Ingestion**: The `web-url` connector permits only `http:`/`https:`, resolves DNS to verify all A/AAAA targets are public IPs (blocking loopback, RFC1918, link-local/cloud metadata, CGNAT, IPv6 ULA, and IPv4-mapped IPv6), re-validates every redirect hop manually, and enforces timeout and streaming byte caps. Imported web pages default to `trustLevel: 'untrusted'` until verified.
- **Local-Only Default Binding & Ollama Probing**: The optional HTTP/Web UI server binds to `127.0.0.1` with strict `Host`/`Origin`/`Content-Type` checks; local Ollama auto-detection probes only localhost (`127.0.0.1`, `localhost`, `[::1]`).
