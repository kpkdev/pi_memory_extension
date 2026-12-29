#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"

if ! command -v pi >/dev/null 2>&1; then
  echo "error: pi was not found on PATH" >&2
  exit 1
fi

pi install "$SCRIPT_DIR"

echo "Installed the memory extension from $SCRIPT_DIR."
echo "Runtime memory data is stored only in SQLite."