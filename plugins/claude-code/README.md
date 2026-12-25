# MemLoom Adapter for Claude Code

First-class local-first memory integration for **Claude Code** with Prompt-Cache prefix stability, MINJA-safe per-turn prefetch, pre-compaction silent memory flush, and debounced background capture.

## Files Included

| File | Purpose |
| :--- | :--- |
| `mcp.json` | MCP server snippet for `.mcp.json` / `~/.claude.json` (`mcpServers.memloom`) |
| `settings.hooks.json` | Claude Code hook wiring for `UserPromptSubmit`, `PreCompact`, and `Stop` |
| `hooks/user-prompt-submit.mjs` | Append-only per-turn MINJA-safe prefetch (`additionalContext`) |
| `hooks/pre-compact.mjs` | Silent observational flush + incremental ingest before context compaction |
| `hooks/stop-capture.mjs` | Debounced background transcript capture + `dream --record-session` |
| `CLAUDE.md` | Static-first, prompt-cache-stable recall & capture rules |
| `skills/memloom/SKILL.md` | `/memloom` interactive recall, triage, and AutoDream workflow |

## Install

```bash
npm run build
npm run install:ide -- --ide claude-code
```

For isolated project-local or dry-run installation:

```bash
npm run install:ide -- --ide claude-code --target-dir /path/to/project --dry-run
```

## Prompt-Cache Prefix Stability

- **Static Prefix**: `CLAUDE.md` and `MEMORY.md` (`<= 200` lines / `<= 4.5 KB`) remain frozen across turns with zero volatile timestamps or counters.
- **Append-Only Tail**: `UserPromptSubmit` attaches `<memloom_prefetch>` exclusively via `hookSpecificOutput.additionalContext` on the active turn, preserving KV-cache hits across the system prompt and prior conversation.
