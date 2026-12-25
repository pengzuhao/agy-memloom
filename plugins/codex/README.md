# MemLoom Adapter for Codex CLI

First-class local-first memory integration for **OpenAI Codex CLI** combining stdio MCP server configuration (`config.toml` + `mcp.json`), static-first `AGENTS.md` pointer rules, and the Agent Skills standard `.agents/skills/memloom/SKILL.md`.

## Files Included

| File | Purpose |
| :--- | :--- |
| `mcp.json` | Standard JSON MCP config snippet (`mcpServers.memloom`) |
| `config.toml.snippet` | Native Codex CLI `~/.codex/config.toml` `[mcp_servers.memloom]` block |
| `AGENTS.md` | Static-first, prompt-cache-stable recall & capture protocol pointer |
| `.agents/skills/memloom/SKILL.md` | Agent Skill for searching, saving, triaging, and running AutoDream |

## Install

```bash
npm run build
npm run install:ide -- --ide codex
```

For isolated target directory or dry-run preview:

```bash
npm run install:ide -- --ide codex --target-dir /path/to/project --dry-run
```
