#!/usr/bin/env bash
# Package the locked Anthropic code-review command for the runner image; never
# resolve or download a new version. `pnpm install --frozen-lockfile` installs
# the dependency this package declares, verified against the lockfile's
# integrity hash; this script copies the command, its license, the pinned
# upstream commit and the rendered LCARS adapter into one directory.
#
# reviewed.sha256 names the upstream bytes an agent last read and accepted
# (docs/code-review-qualification.md). A pin whose command and license still
# hash to it changes nothing LCARS runs, so it lands unattended. A pin that
# changes either file is refused here until those bytes have been read:
# they become instructions every LCARS reviewer follows.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo_root="$(cd "$here/../.." && pwd)"
destination="${1:?usage: package-review.sh <output-directory>}"
dependency='@anthropics/claude-plugins-official'

revision="$(node -e '
  const spec = require(process.argv[1]).dependencies?.[process.argv[2]] ?? "";
  const match = /^github:anthropics\/claude-plugins-official#([0-9a-f]{40})$/.exec(spec);
  if (!match) process.exit(1);
  console.log(match[1]);
' "$here/package.json" "$dependency")" || {
  echo "Anthropic review dependency must pin $dependency to a full upstream commit" >&2
  exit 1
}
if ! grep -Fq "codeload.github.com/anthropics/claude-plugins-official/tar.gz/$revision" "$repo_root/pnpm-lock.yaml"; then
  echo 'Anthropic review dependency is not at its locked revision; run pnpm install' >&2
  exit 1
fi
source_dir="$here/node_modules/$dependency/plugins/code-review"
for source_file in commands/code-review.md LICENSE; do
  if [ ! -s "$source_dir/$source_file" ]; then
    echo "Anthropic review dependency is missing $source_file; run pnpm install --frozen-lockfile" >&2
    exit 1
  fi
  reviewed=''
  while read -r hash name; do
    if [ "$name" = "$source_file" ]; then reviewed="$hash"; fi
  done < "$here/reviewed.sha256"
  actual="$(sha256sum "$source_dir/$source_file" | cut -d' ' -f1)"
  if [ "$reviewed" != "$actual" ]; then
    echo "Anthropic review dependency at $revision changes $source_file from the reviewed bytes; read the upstream change as untrusted data (docs/code-review-qualification.md), then record the new hash in packages/anthropic-code-review/reviewed.sha256" >&2
    exit 1
  fi
done

mkdir -p "$destination"
cp "$source_dir/commands/code-review.md" "$destination/upstream.md"
cp "$source_dir/LICENSE" "$destination/LICENSE"
printf '%s\n' "$revision" > "$destination/revision"
adapter="$repo_root/agents/shared/skills/agent-protocol/reference/anthropic-code-review/README.md"
# Render one adapter per provider variant: README.md for the hosted providers
# and opencode.md for OpenCode. A `<!-- provider:<variant> -->` line (indented to
# sit inside a list item if need be) opens a
# block kept only in that variant's copy; `<!-- provider:end -->` closes it.
render_adapter() {
  local variant="$1" output="$2"
  awk -v variant="$variant" '
    /^ *<!-- provider:(hosted|opencode) -->$/ {
      if (block != "") { print "nested provider block at line " NR > "/dev/stderr"; exit 1 }
      block = $0; sub(/^ *<!-- provider:/, "", block); sub(/ -->$/, "", block); next
    }
    /^ *<!-- provider:end -->$/ {
      if (block == "") { print "unopened provider block at line " NR > "/dev/stderr"; exit 1 }
      block = ""; next
    }
    /^ *<!-- provider:/ { print "unknown provider marker at line " NR > "/dev/stderr"; exit 1 }
    block == "" || block == variant { print }
    END { if (block != "") { print "unclosed provider block" > "/dev/stderr"; exit 1 } }
  ' "$adapter" > "$output.tmp" || {
    rm -f "$output.tmp"
    echo "Malformed provider blocks in $adapter" >&2
    exit 1
  }
  # Prettier pads each marker with blank lines; squeeze the runs that leaves.
  sed "s/@ANTHROPIC_REVIEW_REVISION@/$revision/g" "$output.tmp" | cat -s > "$output"
  rm -f "$output.tmp"
}
render_adapter hosted "$destination/README.md"
render_adapter opencode "$destination/opencode.md"
