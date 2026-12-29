# MemLoom Plugin for Antigravity, Cursor & Claude Code

This directory packages MemLoom v0.8 as a 100%-spec native **Antigravity Plugin** with a built-in **Sidebar (`global`) & Side Pane (`aux_pane`) MCP App UI Panel**, along with ready-to-use MCP configurations for **Cursor**, **Claude Code**, and **Codex**.

## Contents

| File | Purpose |
| :--- | :--- |
| `plugin.json` | Native Antigravity plugin manifest (`name`, `displayName`, `version`, `logo`, `suggestedPrompts`) |
| `assets/logo.svg` | High-contrast square vector emblem (light & dark theme friendly) |
| `mcp_config.json` | Antigravity MCP server definition (`memloom mcp`) |
| `mcp.json` | Standard MCP config snippet for Cursor / Claude Code |
| `rules/AGENTS.md` | Canonical Antigravity rule: 3-layer Progressive Disclosure (`memory_index` -> `memory_search` -> `memory_get`) & capture protocol |
| `skills/memloom-triage/SKILL.md` | Interactive workflow for triaging MemLoom's inbox & syncing sources |
| `hooks.json` | Lifecycle hooks (`SessionStart` L1 `MEMORY.md` load, `PreInvocation` MINJA-safe prefetch, opt-in `Stop` capture + dream) |
| `hooks/session-start.sh` | GUI-PATH-safe startup hook injecting `<vault>/MEMORY.md` (`<=200` lines) |
| `hooks/turn-prefetch.sh` | GUI-PATH-safe & E2BIG-safe turn-boundary (`invocationNum === 0`) async prefetch |
| `hooks/session-capture.sh` | Opt-in incremental transcript ingestion + `memloom dream --record-session` on session stop |

---

## 1. Antigravity (Recommended One-Command Install)

From the MemLoom repository root, build and run the bundled installer:

```bash
npm run build
npm run install:agy-plugin -- --init-vault
```

What the installer does automatically:

- Copies the plugin bundle into `~/.gemini/config/plugins/memloom/` (override with `--target <dir>`, preview with `--dry-run`).
- Generates `mcp_config.json` pointing directly to your stable `node` binary (preferring `/opt/homebrew/bin/node` over versioned Homebrew Cellar paths) and `dist/cli/index.js mcp` — exposing all 16 `memory_*` agent tools, the native **MemLoom** Sidebar / Side Pane UI Panel (`open_memloom` -> `ui://memloom/app.html`), 37 hidden `app_*` UI tools (54 tools total), and 6 resources.
- Writes `.memloom-runtime.json` alongside the installed plugin so all three shell hooks locate `node` and MemLoom cleanly even when Antigravity Desktop runs without Homebrew/nvm in `$PATH`.
- Installs `rules/AGENTS.md` as the single deduplicated plugin rule and marks `hooks/*.sh` executable.

Optional flags:

```bash
# Point the plugin at a custom vault directory
npm run install:agy-plugin -- --vault /path/to/my-vault --init-vault

# Dry-run preview (writes nothing)
npm run install:agy-plugin -- --dry-run
```

> **Lifecycle Hooks Behavior**:
> - `memloom-session-start` (`enabled: true`): loads `<vault>/MEMORY.md` once at session start.
> - `memloom-turn-prefetch` (`enabled: true`): runs `memloom prefetch --session <conversationId> --query <lastUserInput>` strictly once per user turn (`invocationNum === 0`) and injects only verified, non-duplicated snippets.
> - `memloom-auto-capture` (`enabled: false`): opt-in `Stop` hook that runs incremental `memloom ingest antigravity` followed by `memloom dream --record-session`. Flip `"enabled": true` in `~/.gemini/config/plugins/memloom/hooks.json` to activate.

---

## 2. Cursor

Add MemLoom to `~/.cursor/mcp.json` (global) or `.cursor/mcp.json` (project):

```json
{
  "mcpServers": {
    "memloom": {
      "command": "memloom",
      "args": ["mcp"],
      "env": {
        "MEMLOOM_VAULT": "/path/to/your/.memloom/vault"
      }
    }
  }
}
```

Optionally copy `rules/AGENTS.md` into `.cursor/rules/memloom-recall.mdc` so Cursor follows 3-layer Progressive Disclosure automatically.

---

## 3. Claude Code

Register via the Claude Code CLI:

```bash
claude mcp add memloom -- memloom mcp
```

Or commit a project `.mcp.json` using the JSON in `mcp.json`. You can also copy `rules/AGENTS.md` into `CLAUDE.md` to standardize recall and capture behavior.

---

## 4. Codex / Other MCP Clients

Point any stdio MCP client at:

- **Command**: `memloom` (or `node /absolute/path/to/memloom/dist/cli/index.js`)
- **Args**: `["mcp"]` (optionally `["mcp", "--dir", "/path/to/vault"]`)
