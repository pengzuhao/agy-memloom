# MemLoom

**Local-first personal knowledge base and AI Agent memory engine.**

Plain Markdown files as your permanent source of truth. Zero-Docker SQLite FTS5 + vector hybrid search with bi-temporal time-travel (`asOf`), 3-layer Progressive Disclosure, MINJA-safe async prefetch, offline Dream consolidation + Karpathy Wiki compilation, and Observational Memory middleware.

English | [简体中文](./README.zh-CN.md)

[![Node.js 20+](https://img.shields.io/badge/Node.js-20%2B-339933.svg?style=flat-square&logo=node.js&logoColor=white)](package.json)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.8-3178C6.svg?style=flat-square&logo=typescript&logoColor=white)](tsconfig.json)
[![MCP Compatible](https://img.shields.io/badge/MCP-Stdio%20%2B%20App-0EA5E9.svg?style=flat-square)](docs/architecture.md)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg?style=flat-square)](LICENSE)

[Architecture](./docs/architecture.md) · [Governance Constitution](./docs/governance-constitution.md) · [Antigravity / Cursor / Claude Code Setup](./plugins/antigravity/README.md) · [Contributing](./CONTRIBUTING.md) · [Security](./SECURITY.md)

---

## Why MemLoom?

AI coding agents (Antigravity, Cursor, Claude Code, Codex) and daily engineering work generate huge amounts of high-value knowledge — architecture trade-offs, production incident root causes, recurring commands, personal preferences — that vanish across sessions or get trapped inside proprietary SaaS memory clouds.

MemLoom v2 solves this with six core capabilities:

1. **Markdown Is the Source of Truth**: Every memory is a readable `.md` file with YAML frontmatter in your own vault (`memories/`, `inbox/`, `sources/`, `MEMORY.md`, `wiki/`). Back it up with Git, edit it in Obsidian or Vim, own it forever.
2. **Zero-Docker Hybrid + Bi-Temporal Search**: Combines SQLite FTS5 (CJK + English/code-friendly tokenization) and dense vectors via Reciprocal Rank Fusion (RRF), recency decay, project-scope boosting, and point-in-time `asOf` time-travel queries (`validFrom`, `validTo`, `recordedAt`). Rebuild `.memloom/index.sqlite` at any time with `memloom reindex`.
3. **3-Layer Progressive Disclosure & MINJA-Safe Async Prefetch**: Agents inspect compact L1 metadata (`memory_index` / `MEMORY.md`) -> run L2 hybrid search (`memory_search`) -> load L3 full bodies (`memory_get`) only when needed. Sidecar `memloom prefetch` attaches only `verified` active memories per turn, deduplicates per `sessionId`, enforces a token budget, and blocks `inbox`/`untrusted`/`superseded` injection.
4. **Offline Dream Consolidation & Karpathy Wiki (`memloom dream`)**: 4-phase consolidation (Orient -> Gather Signal -> Consolidate -> Prune/Index + Wiki) normalizes Chinese/English relative dates idempotently, flags near-duplicates and conflicts, rebuilds a strict `<=200`-line `MEMORY.md`, and compiles `<vault>/wiki/<scope>.md` topic pages.
5. **Observational Memory Middleware (`memloom observe`)**: Mastra-inspired `Observer` + `Reflector` compresses long conversations and oversized tool outputs into append-only, prompt-cache-stable observations while preserving the newest turns verbatim.
6. **Privacy & Extensibility First**: Runs 100% locally with built-in secret redaction (`sk-...`, `ghp_...`, `AKIA...`, Bearer tokens, private keys) before storage, plus a tiny Connector SDK to ingest new tools in under 100 lines.

---

## System Architecture

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/architecture/memloom-architecture.dark.png">
  <source media="(prefers-color-scheme: light)" srcset="docs/architecture/memloom-architecture.light.png">
  <img alt="MemLoom System Architecture" src="docs/architecture/memloom-architecture.light.png" width="100%">
</picture>

> Explore the interactive diagram in [`docs/architecture/memloom-architecture.html`](docs/architecture/memloom-architecture.html) (vector exports: [Light SVG](docs/architecture/memloom-architecture.light.svg) · [Dark SVG](docs/architecture/memloom-architecture.dark.svg)). Full architectural deep-dive in [`docs/architecture.md`](docs/architecture.md).

**At a Glance:**
- **Three Unified Surfaces**: CLI (`memloom`), MCP stdio server + MCP App UI (`54` tools: `16 memory_*` + `1 open_memloom` + `37 app_*`, `6` resources), and localhost Web UI (`127.0.0.1:4317`) all call one `MemLoomEngine` facade (`src/service.ts`).
- **Four Local Subsystems**: Ingestion & Secret Redaction, Hybrid Search & MINJA-Safe Prefetch, Offline Dream & Wiki Compiler, and Observational Memory (`Observer` + `Reflector`).
- **Plain Markdown First**: `<vault>/memories/`, `inbox/`, and `MEMORY.md` are the permanent source of truth; `.memloom/index.sqlite` (`better-sqlite3` when available, with `node-sqlite3-wasm` zero-compile fallback) is a disposable accelerator rebuildable anytime via `memloom reindex`.

---

## Core Workflow

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/architecture/memloom-workflow.dark.png">
  <source media="(prefers-color-scheme: light)" srcset="docs/architecture/memloom-workflow.light.png">
  <img alt="MemLoom Core Workflow" src="docs/architecture/memloom-workflow.light.png" width="100%">
</picture>

> Interactive workflow diagram: [`docs/architecture/memloom-workflow.html`](docs/architecture/memloom-workflow.html) ([Light SVG](docs/architecture/memloom-workflow.light.svg) · [Dark SVG](docs/architecture/memloom-workflow.dark.svg)).

1. **Ingest & Redact**: Connectors pull local files, Agent transcripts, PDFs, or SSRF-checked URLs, stripping secrets and tagging trust (`verified`, `auto`, or `untrusted`).
2. **Triage or Save**: Auto-distilled items stage in `inbox/` for human review; approved or direct saves write atomically into `<vault>/memories/*.md` with bi-temporal fields (`validFrom`, `validTo`).
3. **Hybrid Index Sync**: Every write immediately syncs the local SQLite FTS5 + vector index (`better-sqlite3` preferred, `node-sqlite3-wasm` zero-compile fallback).
4. **3-Layer Recall & MINJA Gate**: Agents browse L1 catalogs, run L2 hybrid `asOf` searches, or prefetch per-turn snippets strictly filtered to `verified` active memories.
5. **Offline Dream & Wiki**: `memloom dream` normalizes relative dates, flags duplicates/conflicts, rebuilds `<=200`-line `MEMORY.md`, and compiles `<vault>/wiki/<scope>.md`.

---

## Quickstart

### Requirements

- Node.js 20+ (no Docker, no Python, no native C++ compiler required)

### Install & Build

```bash
git clone https://github.com/memloom/memloom.git
cd memloom
npm install
npm run build
npm link
```

### Initialize, Recall, Dream & Serve

```bash
# Initializes ~/.memloom/vault (or pass --dir /path/to/vault, or set MEMLOOM_VAULT)
memloom init

# Save a durable decision or troubleshooting lesson
memloom add "Use node-sqlite3-wasm for zero-toolchain FTS5" \
  --type decision \
  --scope project:memloom \
  --tags sqlite,fts5,packaging \
  --content "Chose node-sqlite3-wasm so MemLoom runs across Node versions without node-gyp."

# Layer 1 catalog -> Layer 2 hybrid search (with optional bi-temporal --as-of)
memloom index --scope project:memloom
memloom search "sqlite fts5" --scope project:memloom

# MINJA-safe async prefetch with per-session dedup
memloom prefetch "how does sqlite indexing work?" --session demo-1 --max-tokens 600

# Offline 4-phase Dream consolidation + <=200-line MEMORY.md + wiki/ compilation
memloom dream --dry-run
memloom dream --force

# Launch the minimalist local Web UI
memloom serve --port 4317
```

---

## CLI Reference

| Command | Description |
| :--- | :--- |
| `memloom init [--dir <path>]` | Initialize vault directories and `.memloom/config.json` |
| `memloom add <title> --content <text> [--type ...] [--scope ...] [--tags ...] [--valid-from ...] [--trust ...] [--inbox]` | Save a memory (prints similarity/conflict hints if detected) |
| `memloom get <id> [--track] [--json]` | Fetch full Markdown content and metadata of a memory |
| `memloom update <id> [--title ...] [--content ...] [--scope ...] [--tags ...] [--status ...] [--json]` | Update an existing memory in place and sync the SQLite index |
| `memloom flag-review <id> [--reason <text>] [--clear]` | Mark or clear `needsReview` status on a memory |
| `memloom delete <id> [--json]` | Permanently delete a memory from vault and SQLite index |
| `memloom index [--scope ...] [--types ...] [--status ...] [--as-of <iso>] [--limit 50] [--json]` | Progressive Disclosure L1 compact catalog |
| `memloom search <query> [--scope ...] [--as-of <iso>] [--types ...] [--limit 10] [--include-superseded] [--json]` | Hybrid search with score breakdown & optional bi-temporal time travel |
| `memloom prefetch <query> --session <id> [--scope ...] [--max-tokens 600] [--min-score ...] [--as-of <iso>] [--allow-auto-trust] [--json]` | Session-deduplicated, MINJA-safe turn-level memory prefetch |
| `memloom dream [--dry-run] [--force] [--record-session] [--no-wiki] [--auto-merge] [--max-lines 200] [--json]` | 4-phase offline consolidation, date normalization, `MEMORY.md` & `wiki/` build |
| `memloom observe <jsonl-file> [--session <id>] [--observe-threshold <n>] [--reflect-threshold <n>] [--json]` | Run Observational Memory (`Observer` + `Reflector`) on a conversation JSONL |
| `memloom install-ide [--target <ide>]` | Install or update MemLoom plugin/rules/hooks configuration for supported IDEs |
| `memloom inbox` / `approve <id>` / `reject <id>` | Review, promote (`trustLevel: verified`), or reject `inbox/` candidates |
| `memloom supersede <oldId> --title <t> --content <c> [--effective-at <iso>]` | Mark `oldId` superseded with automatic `validTo`/`validFrom` & lineage |
| `memloom ingest <connector> [--path <dir>] [--url <url>] [--auto-approve]` | Sync from `local-files`, `antigravity`, `agent-jsonl`, `markdown-dir`, `bookmarks-json`, `web-url`, or `pdf` |
| `memloom embeddings status [--no-probe] [--json]` | Inspect active embedding preset, index dimensions, and local Ollama availability |
| `memloom embeddings use <preset> [--model ...] [--endpoint ...] [--api-key-env ...] [--reindex]` | Switch semantic embedding preset (`hash-local`, `ollama-bge-m3`, `ollama-nomic`, `ollama-qwen3`, `openai-small`, `custom`) |
| `memloom embeddings test [query] [--json]` | Run a live smoke test against the active embedding provider |
| `memloom switches [--json]` | Inspect the 6 feature switches and `MEMLOOM_ZERO_TOKEN_MODE` status |
| `memloom toggle <feature> <on\|off>` | Toggle a single feature switch in `.memloom/config.json` |
| `memloom sync [--json]` | Reconcile Markdown vault changes incrementally with the SQLite index |
| `memloom stats\|health [--json]` | Print vault statistics, cold/hot watermarks, and Dream circuit status |
| `memloom reindex` | Rebuild `.memloom/index.sqlite` completely from Markdown files |
| `memloom doctor` | Verify vault health, index sync, Node/SQLite runtime, and embedding config |
| `memloom mcp [--dir <path>]` | Start the standard MCP stdio server |
| `memloom serve [--port 4317] [--dir <path>]` | Start the local HTTP REST API and built-in Web UI |

---

## MCP Server (Antigravity, Cursor, Claude Code, Codex)

MemLoom ships a standard `@modelcontextprotocol/sdk` stdio server (`memloom mcp`).

### Exposed MCP Tools (54)

MemLoom registers **54** MCP tools in total: **16** model-visible `memory_*` tools, **1** UI entrypoint (`open_memloom`), and **37** hidden `app_*` UI panel tools.

| Tool | Purpose |
| :--- | :--- |
| `memory_index` | **Layer 1**: compact metadata catalog (`scope`, `types`, `status`, `asOf`, `limit`) |
| `memory_search` | **Layer 2**: hybrid search (`query`, `scope`, `types`, `limit`, `asOf`, `includeSuperseded`) |
| `memory_get` | **Layer 3**: fetch full Markdown content of a memory and record recall access |
| `memory_prefetch` | Session-aware, MINJA-safe async turn injection with `maxTokens` & `minScore` cap |
| `memory_timeline` | Inspect supersede lineage and bi-temporal history for a memory |
| `memory_flag_review` | Flag or clear `needsReview` review markers on a memory |
| `memory_save` | Create an `active` or `inbox` memory with automatic similarity/conflict hints |
| `memory_update` | Update fields or Markdown content of an existing memory in place |
| `memory_delete` | Permanently delete a memory from Markdown vault and SQLite index |
| `memory_supersede` | Replace an outdated memory while preserving bidirectional lineage & `validTo`/`validFrom` |
| `memory_merge` | Enrich an existing memory with additional context and provenance |
| `memory_list_inbox` | List pending candidate memories in `inbox/` |
| `memory_triage` | `approve` (promotes to `verified`) or `reject` an inbox candidate |
| `memory_ingest` | Trigger incremental ingestion for a registered connector |
| `memory_dream` | Run 4-phase offline Dream consolidation, `MEMORY.md` rebuild & Wiki compilation |
| `memory_stats` | Return vault & index counts by status and type |

### Exposed MCP Resources (6)

- `ui://memloom/app.html` — Bundled native MCP App UI panel (`text/html`)
- `memloom://memory-md` — Compact `<=200`-line `<vault>/MEMORY.md` L1 catalog (`text/markdown`)
- `memloom://ops-index` — Compiled verified postmortems & rules index (`text/markdown`)
- `memloom://stats` — JSON summary of vault and index health (`application/json`)
- `memloom://inbox` — JSON list of pending inbox items awaiting triage (`application/json`)
- `memloom://memory/{id}` — Resource template returning a single full Markdown memory entry (`text/markdown`)

### Native Antigravity Plugin & Built-In UI Panel (MCP App)

Install the bundled plugin (including the native Antigravity **Left Sidebar** full-page workspace and **Right Side Pane** panel powered by `ui://memloom/app.html`) in one command:

```bash
npm run build
npm run install:agy-plugin -- --init-vault
```

It bundles `plugin.json`, `assets/logo.svg`, `mcp_config.json` (with `open_memloom` Sidebar/Side Pane entrypoints + 16 `memory_*` tools + 37 hidden `app_*` UI tools = 54 tools, 6 resources, bilingual Chinese/English UI), 3-layer Progressive Disclosure rules (`rules/AGENTS.md`), `skills/memloom-triage/SKILL.md`, and GUI-PATH-safe lifecycle hooks (`hooks.json`). See [`plugins/antigravity/README.md`](./plugins/antigravity/README.md) for Cursor, Claude Code, and Codex configuration snippets.

---

## Built-In Web UI

Run `memloom serve` and open `http://127.0.0.1:4317`.

- **Zero build step & localhost-hardened**: Served directly from Node's `http` module with strict localhost `Host`/CSRF/`Content-Type` validation, CSP/XFO headers, and zero external CDN dependencies.
- **Minimalist engineering aesthetic**: Full-width fluid layout, crisp light/dark theme support, global `⌘K` / `Ctrl+K` Command Palette, safe Markdown rendering (`Rendered | Raw` toggle), and `<mark>` search highlights.
- **Six focused views**:
  - **Search**: Live debounced search, date picker time-travel (`asOf` with `Now`/`7d`/`30d` presets), expandable score math, clickable scope/tag filters, and 3-step empty-vault onboarding.
  - **Inbox Triage**: Similar-active duplicate banners with one-click `Merge into existing`, inline `Edit & Approve`, batch selection, and `j`/`k`/`a`/`r`/`e` keyboard triage.
  - **Memories & Detail Drawer**: Full inline `Edit`, `Merge`, `Supersede`, `Archive`, `Delete`, `Copy MD`, Related Memories cards, and a vertical Supersede Timeline.
  - **Dream & Wiki**: Run Dry-Run or full Dream consolidation with clickable duplicate/conflict resolve actions, rendered `MEMORY.md`, and navigable `wiki/` topic pages.
  - **Sources & Import**: Local directory/file path scanner (`local-files`) + drag-and-drop multi-format Quick Import (`.md`, `.docx`, `.pdf`, `.html`, `.txt`, Youdao `.note`, Evernote `.enex`, `.json`) plus local incremental connector sync.
  - **Auto-Recall Lab**: Simulate multi-turn AI session injection, deduplication, token budget, and trust filtering.

---

## Built-In Connectors & Custom Connector SDK

| Connector | Source | Default Trust | Behavior |
| :--- | :--- | :--- | :--- |
| `local-files` | Any local file or folder (`--path`): `.md`, `.txt`, `.html`, `.pdf`, Word `.docx`, Youdao `.note`, Evernote `.enex`, `.json` | `verified` | Recursive scan with symlink confinement, incremental mtime/hash cursor, secret redaction |
| `antigravity` | `~/.gemini/antigravity/brain/*/.system_generated/logs/transcript.jsonl` (or `--path`) | `auto` -> `verified` on approve | Incremental cursor, parses real Antigravity `USER_INPUT`/`PLANNER_RESPONSE`, redacts secrets, distills to `inbox/` |
| `agent-jsonl` | Claude Code (`~/.claude/projects/**/*.jsonl`), Cursor chats, generic JSONL/Markdown | `auto` -> `verified` on approve | Incremental cursor, redacts secrets, distills to `inbox/` |
| `markdown-dir` | Local Markdown folder or Obsidian vault (`--path`) | `verified` | Preserves frontmatter tags/titles, tracks mtime/hash, skips `.obsidian`/`.git` |
| `pdf` | Local `.pdf` file or folder of PDFs (`--path`) | `verified` | Pure-JS `unpdf` extraction, page-separated Markdown, symlink confinement, secret redaction |
| `web-url` | Public `http(s)://` URL (`--url`) or URLs file (`--path`) | `untrusted` | OWASP SSRF guard (blocks private IPs/DNS/redirects), HTML-to-Markdown, secret redaction |
| `bookmarks-json` | Structured JSON bookmarks / Readwise-style highlights (`--path`) | `untrusted` | Reference third-party importer (`[{title, url, content, tags}]`) |

---

## Local Semantic Embedding Presets

Out of the box, MemLoom runs with zero setup using `hash-local` (256d). To upgrade to true multilingual semantic recall with local Ollama (zero API keys, 100% private) or an OpenAI-compatible endpoint:

```bash
# Check local Ollama availability & current index vector dimensions
memloom embeddings status

# Recommended for Chinese + English personal knowledge bases
ollama pull bge-m3
memloom embeddings use ollama-bge-m3 --reindex

# Or use OpenAI-compatible endpoints (reads key strictly from env var, never stored in config)
export OPENAI_API_KEY="sk-..."
memloom embeddings use openai-small --api-key-env OPENAI_API_KEY --reindex

# Verify live embedding latency & dimensions
memloom embeddings test "线上排障与架构决策"
```

If Ollama is offline, `ResilientEmbeddingProvider` automatically falls back to `hash-local` without crashing search, and dimension-mismatch guards prevent `NaN` scores until you run `memloom reindex`.

### Writing a Custom Connector

```ts
import type { Connector, ConnectorSyncOptions, RawDocument, SyncCursor } from 'memloom';

export class ReadwiseConnector implements Connector {
  readonly name = 'readwise';
  readonly description = 'Import highlights from Readwise exports';

  async fetch(options?: ConnectorSyncOptions): Promise<{
    documents: RawDocument[];
    nextCursor?: SyncCursor;
  }> {
    const documents: RawDocument[] = [];
    // Fetch new items since options?.cursor?.lastSyncedAt
    return {
      documents,
      nextCursor: {
        connector: this.name,
        lastSyncedAt: new Date().toISOString(),
        itemCount: documents.length,
      },
    };
  }
}
```

Register it on `engine.connectors.register(new ReadwiseConnector())` and run `engine.ingest('readwise')`.

---

## Documentation, Contributing & Security

- Architecture & data invariants: [`docs/architecture.md`](./docs/architecture.md)
- 8-Rule Autonomous Governance Constitution (ZH): [`docs/governance-constitution.md`](./docs/governance-constitution.md)
- Contributing guidelines & test commands: [`CONTRIBUTING.md`](./CONTRIBUTING.md)
- Privacy threat model & vulnerability reporting: [`SECURITY.md`](./SECURITY.md)
- Licensed under the [MIT License](./LICENSE).
