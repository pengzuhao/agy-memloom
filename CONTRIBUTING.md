# Contributing to MemLoom

Thank you for considering contributing to **MemLoom**! MemLoom is a local-first, Markdown-backed personal knowledge base and AI Agent memory engine designed to be zero-Docker, transparent, and hackable.

## Development Setup

### Prerequisites

- Node.js 20+ (SQLite FTS5 is bundled via `node-sqlite3-wasm` with zero native build step)
- npm 10+

### Install & Build

```bash
git clone https://github.com/memloom/memloom.git
cd memloom
npm install
npm run typecheck
npm run build
npm test
```

### Local CLI Usage

```bash
# Run without building via tsx
npx tsx src/cli/index.ts doctor

# Or link the built binary globally
npm run build
npm link
memloom --help
```

## Repository Structure

```text
memloom/
├── src/
│   ├── types.ts          # Canonical shared types and contracts
│   ├── config.ts         # Vault path resolution & config persistence
│   ├── vault/            # Markdown + YAML frontmatter storage & lifecycle
│   ├── index/            # SQLite FTS5 + vector hybrid search & similarity
│   ├── connectors/       # Sync cursors, secret redaction, built-in connectors
│   ├── distiller/        # Heuristic & LLM memory distillation pipelines
│   ├── service.ts        # MemLoomEngine facade keeping vault & index in sync
│   ├── mcp/              # Standard MCP stdio server
│   ├── cli/              # Commander-based CLI (`memloom`)
│   ├── server/           # Local HTTP REST API & zero-build minimalist Web UI
│   └── index.ts          # Public library exports
├── plugins/
│   └── antigravity/      # Native Antigravity plugin (MCP, rules, skill, hooks)
├── docs/
│   └── architecture.md   # System design and data flow
└── tests/                # Vitest unit & end-to-end test suites
```

## Writing a Custom Connector

MemLoom's Connector SDK is intentionally minimal so you can integrate external tools (Notion, Readwise, Slack, GitHub Issues, local notes) in under 100 lines:

1. Implement the `Connector` interface from `src/types.ts`:
   - `name`: unique slug (e.g., `readwise`)
   - `description`: human-readable summary
   - `fetch(options?: ConnectorSyncOptions)`: returns `{ documents: RawDocument[], nextCursor?: SyncCursor }` (reading incremental state from `options?.cursor`)
2. Pass sensitive text through `redactSecrets()` before returning content.
3. Return deterministic `externalId` values so incremental re-syncs never duplicate records.
4. Register your connector with `ConnectorRegistry.register(connector)`.
5. Add unit tests using temporary fixture directories (never hit live external APIs in unit tests).

## Code & Documentation Guidelines

- **TypeScript strict mode**: Run `npm run typecheck` and `npm test` before opening a PR.
- **Markdown is the source of truth**: Every state change must persist cleanly to Markdown files; `.memloom/index.sqlite` must always remain 100% rebuildable via `memloom reindex`.
- **Privacy first**: Never commit real tokens, transcripts, or personal vaults. Keep secret redaction active on all ingestion paths.
- **No Mermaid blocks in docs**: Use clean ASCII diagrams and Markdown tables so documentation renders identically in terminals, editors, and Git hosts.
- **Minimal dependencies**: Prefer Node built-ins (`node:fs`, `node:http`, `node:crypto`) and portable WASM (`node-sqlite3-wasm`) over heavy runtime frameworks or native C++ addons.

## Submitting a Pull Request

1. Fork the repository and create a focused feature branch (`feat/notion-connector`, `fix/cjk-snippet`).
2. Add or update tests covering your change.
3. Ensure `npm run typecheck`, `npm run build`, and `npm test` all pass.
4. Open a Pull Request describing the problem, approach, and verification output.
