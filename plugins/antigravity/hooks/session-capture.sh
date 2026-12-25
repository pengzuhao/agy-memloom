#!/usr/bin/env sh
# MemLoom Stop hook wrapper (delegates to detached async session-capture.mjs)
set -eu

SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
PLUGIN_DIR="$(dirname -- "$SCRIPT_DIR")"
RUNTIME_FILE="$PLUGIN_DIR/.memloom-runtime.json"

NODE_BIN="${MEMLOOM_NODE:-}"
if [ -z "$NODE_BIN" ] && [ -f "$RUNTIME_FILE" ]; then
  NODE_BIN="$(sed -n 's/.*"nodePath"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$RUNTIME_FILE" | head -n 1 || true)"
fi
if [ -z "$NODE_BIN" ] || [ ! -x "$NODE_BIN" ]; then
  NODE_BIN="$(command -v node 2>/dev/null || true)"
fi
if [ -z "$NODE_BIN" ] || [ ! -x "$NODE_BIN" ]; then
  for candidate in /opt/homebrew/bin/node /usr/local/bin/node /usr/bin/node; do
    if [ -x "$candidate" ]; then
      NODE_BIN="$candidate"
      break
    fi
  done
fi

if [ -z "$NODE_BIN" ] || [ ! -x "$NODE_BIN" ]; then
  cat >/dev/null || true
  printf '{"decision":"allow"}\n'
  exit 0
fi

export MEMLOOM_PLUGIN_DIR="$PLUGIN_DIR"
exec "$NODE_BIN" "$SCRIPT_DIR/session-capture.mjs"
