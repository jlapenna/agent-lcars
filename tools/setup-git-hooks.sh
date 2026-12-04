#!/usr/bin/env bash
# Point Git at the tracked .githooks directory. A relative core.hooksPath
# resolves in each worktree, so every linked worktree runs its own tracked
# hooks with no generated bootstrap or per-worktree install.
set -euo pipefail

# CI runners do not need local commit/push hooks.
if [ -n "${CI:-}" ]; then
  exit 0
fi

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$root"

git config --local core.hooksPath .githooks
./tools/assert-git-hooks-installed.sh
