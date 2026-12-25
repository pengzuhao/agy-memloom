# MemLoom Adapter for Cursor

First-class local-first memory integration for **Cursor** with Prompt-Cache-stable `.cursor/rules/memloom.mdc`, MCP server wiring (`.cursor/mcp.json`), and `.cursor/hooks.json` lifecycle hooks.

## Files Included

| File | Purpose |
| :--- | :--- |
| `mcp.json` | MCP server configuration for `.cursor/mcp.json` / `~/.cursor/mcp.json` |
| `hooks.json` | Cursor `.cursor/hooks.json` (`version: 1`) wiring `beforeSubmitPrompt` and `stop` |
| `hooks/before-submit-prompt.mjs` | Append-only per-turn MINJA-safe prefetch (`additional_context`) |
| `hooks/stop-capture.mjs` | Debounced opt-in background capture + `dream --record-session` |
| `rules/memloom.mdc` | Always-applied static-first MDC rule enforcing 3-layer Progressive Disclosure |

## Install

```bash
npm run build
npm run install:ide -- --ide cursor
```

For project-local or dry-run preview:

```bash
npm run install:ide -- --ide cursor --target-dir /path/to/project --dry-run
```
