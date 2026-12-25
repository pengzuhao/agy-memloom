---
name: memloom-triage
description: >-
  Review, deduplicate, approve, merge, supersede, or reject candidate memories
  in the MemLoom inbox, or ingest new local agent conversations and files.
---

# MemLoom Capture & Inbox Triage Workflow

Use this skill when the user asks to review their memory inbox, clean up captured knowledge, sync recent Agent conversations, or resolve conflicting memories.

## Step 1: Optional Ingestion

If the user wants fresh memories extracted from recent sessions or local files first, run `memory_ingest`:

- Antigravity transcripts: `connector: "antigravity"`
- Claude Code / Cursor / generic JSONL chats: `connector: "agent-jsonl"`
- Local Markdown / Obsidian folder: `connector: "markdown-dir"` (with `path`)
- Bookmarks / highlights JSON: `connector: "bookmarks-json"` (with `path`)

## Step 2: Inspect the Inbox

1. Call `memory_stats` to see vault counts (`active`, `inbox`, `superseded`).
2. Call `memory_list_inbox` to fetch pending candidates.
3. If the inbox is empty, report that concisely and stop.

## Step 3: Check for Duplicates or Conflicts

For each candidate (or the subset the user wants to review):

1. Call `memory_search` with the candidate's title or core terms.
2. Classify each candidate into one of four recommended actions:
   - **Approve** (`memory_triage` with `action: "approve"`): High-value, durable, distinct from existing active memories.
   - **Merge** (`memory_merge` into an existing `id`, then `memory_triage` with `action: "reject"` on the duplicate candidate): Adds useful detail to an existing memory.
   - **Supersede** (`memory_supersede` replacing an outdated `oldId`, then reject the inbox duplicate if needed): Contradicts or updates an older decision/fact.
   - **Reject** (`memory_triage` with `action: "reject"`): Ephemeral chatter, low signal, or already covered verbatim.

## Step 4: Present & Execute Safely

- Present a concise Markdown table of inbox items (`id`, `type`, `title`, `scope`, recommended action, conflicting/similar memory `id` if any).
- Ask for confirmation before bulk-approving or bulk-rejecting unless the user explicitly asked for autonomous cleanup.
- Execute the confirmed MCP tool calls and report the updated `memory_stats`.
