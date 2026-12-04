#!/usr/bin/env bash
# Use tracked hooks in this checkout while older siblings keep their Husky
# bootstrap from the shared config.
set -euo pipefail

# CI runners do not need local commit/push hooks.
if [ -n "${CI:-}" ]; then
  exit 0
fi

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$root"

# Without the extension, --worktree writes to the shared config.
git config --local extensions.worktreeConfig true
git config --worktree core.hooksPath .githooks
./tools/assert-git-hooks-installed.sh
