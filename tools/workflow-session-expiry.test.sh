#!/usr/bin/env bash
# The console dispatches the session-expiry workflow by file name
# (SESSION_EXPIRY_WORKFLOW_FILE), so renaming or deleting that file must fail
# here rather than at the first item close.
set -euo pipefail
cd "$(dirname "$0")/.."
file="$(sed -nE "s/^export const SESSION_EXPIRY_WORKFLOW_FILE = '([^']+)';$/\1/p" apps/console/src/lib/github-actions-oidc.ts)"
[ -n "$file" ] || { echo "github-actions-oidc.ts: SESSION_EXPIRY_WORKFLOW_FILE not found"; exit 1; }
[ -f ".github/workflows/$file" ] || { echo ".github/workflows/$file: dispatched by the console but missing"; exit 1; }
