#!/usr/bin/env bash
# Create or update this repository's GitHub Actions event policy from
# policy.json, or with --check report whether the live policy matches it.
# Needs a GitHub token with administration rights on the repository.
set -euo pipefail

repo=${GITHUB_REPOSITORY:-jlapenna/agent-lcars}
declared="$(dirname "$0")/policy.json"
mode=${1:-apply}
case "$mode" in apply | --check) ;; *)
  echo "usage: $0 [--check]" >&2
  exit 2
  ;;
esac

name=$(jq -r .name "$declared")
normalize='{enforcement, conditions, rules}'
# The list omits each policy's conditions and rules; read the policy itself.
id=$(gh api "repos/$repo/actions/policies" --jq ".policies[] | select(.name == \"$name\") | .id")
if [ -n "$id" ]; then
  live=$(gh api "repos/$repo/actions/policies/$id")
  if [ "$(jq -S "$normalize" <<<"$live")" = "$(jq -S "$normalize" "$declared")" ]; then
    echo "Actions policy $id matches policy.json."
    exit 0
  fi
fi
if [ "$mode" = --check ]; then
  if [ -n "$id" ]; then state="policy $id differs from"; else state="is missing; declared in"; fi
  echo "Actions policy \"$name\": $state policy.json. Run $0 to apply it." >&2
  exit 1
fi
if [ -z "$id" ]; then
  gh api -X POST "repos/$repo/actions/policies" --input "$declared" --jq '"Created Actions policy \(.id)."'
else
  gh api -X PUT "repos/$repo/actions/policies/$id" --input "$declared" --jq '"Updated Actions policy \(.id)."'
fi
