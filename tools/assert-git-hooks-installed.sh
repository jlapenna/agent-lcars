#!/usr/bin/env bash
# Ensure Git runs the tracked .githooks directory in every worktree.
set -euo pipefail

hooks_path="$(git config --get core.hooksPath || true)"
if [ "$hooks_path" != ".githooks" ]; then
  echo "ERROR: expected core.hooksPath=.githooks; found ${hooks_path:-unset}. Run ./tools/setup-git-hooks.sh." >&2
  exit 1
fi

for hook in pre-commit pre-push; do
  if [ ! -x ".githooks/$hook" ]; then
    echo "ERROR: missing executable tracked hook .githooks/$hook." >&2
    exit 1
  fi
done

if ! git lfs version >/dev/null 2>&1; then
  echo "ERROR: Git LFS is required by the repository pre-push hook." >&2
  exit 1
fi

echo "Git hooks are installed."
