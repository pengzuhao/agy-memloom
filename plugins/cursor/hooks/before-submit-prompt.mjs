#!/usr/bin/env node
/**
 * MemLoom beforeSubmitPrompt hook for Cursor (cross-platform Node ESM).
 *
 * NOTE: Per Cursor Hooks specification, `beforeSubmitPrompt` does NOT support
 * injecting `additional_context` (any returned `additional_context` field is
 * silently ignored by Cursor). Session-level pointers are instead emitted via
 * `session-start.mjs` (<= 150 tokens), and on-demand ops troubleshooting is
 * routed via `.cursor/rules/memloom-ops.mdc` -> `memloom://ops-index` ->
 * `memloom://memory/{id}` / `memory_get(id)`.
 *
 * This hook intentionally stays lightweight, never opens local SQLite, and
 * always returns `{ continue: true }`.
 */

import fs from 'node:fs';

try {
  // Drain stdin cleanly so parent hook runner never receives EPIPE
  fs.readFileSync(0, 'utf8');
} catch {
  // Ignore closed/empty stdin
}

process.stdout.write(`${JSON.stringify({ continue: true })}\n`);
