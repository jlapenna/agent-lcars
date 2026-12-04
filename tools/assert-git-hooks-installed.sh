#!/usr/bin/env bash
# Ensure Git runs the tracked .githooks directory in this checkout.
set -euo pipefail

hooks_path="$(git config --get core.hooksPath || true)"
if [ "$(git config --local --type=bool --get extensions.worktreeConfig || true)" != "true" ] ||
  [ "$(git config --worktree --get core.hooksPath || true)" != ".githooks" ] ||
  [ "$hooks_path" != ".githooks" ]; then
  echo "ERROR: expected a worktree-local core.hooksPath=.githooks; effective value ${hooks_path:-unset}. Run ./tools/setup-git-hooks.sh." >&2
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
