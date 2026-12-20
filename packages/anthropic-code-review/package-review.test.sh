#!/usr/bin/env bash
# package-review.sh packages only the dependency revision the lockfile pins,
# and only while its command and license are the reviewed bytes. Fixtures
# stand in for the installed dependency and lockfile in every refusal case.
# The last case packages the dependency this checkout installed, so it needs
# `pnpm install --frozen-lockfile` and no network access.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo_root="$(cd "$here/../.." && pwd)"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

fail() {
  echo "package-review: $1" >&2
  exit 1
}

revision=0123456789abcdef0123456789abcdef01234567
adapter_relpath=agents/shared/skills/agent-protocol/reference/anthropic-code-review/README.md

# A repository tree holding the packager, its manifest, the adapter, a lockfile
# and an installed dependency.
make_fixture() {
  local fixture="$1" spec="$2" locked="$3" package="$1/packages/anthropic-code-review"
  local installed="$package/node_modules/@anthropics/claude-plugins-official/plugins/code-review"
  mkdir -p "$installed/commands" "$(dirname "$fixture/$adapter_relpath")"
  cp "$here/package-review.sh" "$package/"
  cp "$repo_root/$adapter_relpath" "$fixture/$adapter_relpath"
  printf '{"dependencies":{"@anthropics/claude-plugins-official":"%s"}}\n' "$spec" > "$package/package.json"
  printf "    resolution: {gitHosted: true, tarball: https://codeload.github.com/anthropics/claude-plugins-official/tar.gz/%s}\n" "$locked" > "$fixture/pnpm-lock.yaml"
  printf '%s\n' '# fixture code-review command' > "$installed/commands/code-review.md"
  printf '%s\n' 'fixture license' > "$installed/LICENSE"
  (cd "$installed" && sha256sum commands/code-review.md LICENSE) > "$package/reviewed.sha256"
}

expect_refusal() {
  local label="$1" fixture="$2" message="$3"
  if bash "$fixture/packages/anthropic-code-review/package-review.sh" "$tmp/$label-out" > "$tmp/$label.err" 2>&1; then
    fail "$label: packaging was accepted"
  fi
  grep -Fq "$message" "$tmp/$label.err" || fail "$label: expected '$message' ($(cat "$tmp/$label.err"))"
}

locked="$tmp/locked"
make_fixture "$locked" "github:anthropics/claude-plugins-official#$revision" "$revision"
out="$tmp/out"
bash "$locked/packages/anthropic-code-review/package-review.sh" "$out" || fail 'locked dependency was refused'
installed="$locked/packages/anthropic-code-review/node_modules/@anthropics/claude-plugins-official/plugins/code-review"
cmp "$installed/commands/code-review.md" "$out/upstream.md" || fail 'upstream command differs'
cmp "$installed/LICENSE" "$out/LICENSE" || fail 'license differs'
[ "$(cat "$out/revision")" = "$revision" ] || fail 'revision was not recorded'
grep -Fq "$revision" "$out/README.md" || fail 'adapter does not name the revision'
if grep -Fq '@ANTHROPIC_REVIEW_REVISION@' "$out/README.md" "$out/opencode.md"; then fail 'adapter placeholder was left unrendered'; fi
grep -Fq "$revision" "$out/opencode.md" || fail 'OpenCode adapter does not name the revision'
if grep -q '^ *<!-- provider:' "$out/README.md" "$out/opencode.md"; then fail 'provider markers leaked into a rendered adapter'; fi

# Every review reads the adapter, so maintainer-only packaging notes live in
# docs/code-review-qualification.md; the revision line reviewers cite stays.
for adapter in "$out/README.md" "$out/opencode.md"; do
  grep -Fq "Packaged upstream revision: \`$revision\`." "$adapter" || fail "$(basename "$adapter") lost the revision line"
  if grep -Eq '^## (Dependency|Provider variants)$' "$adapter"; then fail "$(basename "$adapter") carries maintainer-only sections"; fi
done

# Hosted providers (Claude, Codex, Antigravity) keep the two independent passes
# and one fresh validator per candidate (#3727); none of OpenCode's single-pass
# text reaches them.
for hosted_text in '**Full 2-pass review (`bugs` + `guardrails`):**' \
  'Run **two** fresh review agents in parallel:' \
  'Spawn one separate fresh validator session per' \
  'Wait for all spawned children before' \
  'Scoped guidance is the coordinator'"'"'s step 2 excerpts in the' \
  'to open `AGENTS.md`, `CLAUDE.md` or repository `SKILL.md` files for' \
  'guidance; it reads one as source only when the diff changes it.' \
  'diff and the coordinator'"'"'s excerpts, with file paths, for any rule the' \
  '`2-pass review:'; do
  grep -Fq "$hosted_text" "$out/README.md" || fail "hosted adapter lost: $hosted_text"
  if grep -Fq "$hosted_text" "$out/opencode.md"; then fail "OpenCode adapter carries hosted text: $hosted_text"; fi
done
for opencode_text in 'Single-pass review' 'One combined pass and coordinator validation' \
  'Never end a turn waiting on a pass, a' '`single-pass' \
  'If any changed hunk is still unread, publish no verdict'; do
  grep -Fq "$opencode_text" "$out/opencode.md" || fail "OpenCode adapter lost: $opencode_text"
  if grep -Fq "$opencode_text" "$out/README.md"; then fail "hosted adapter carries OpenCode text: $opencode_text"; fi
done
# Both providers size a re-review by the PR's own delta, so a merge or rebase
# of the base never forces the full tier, and both scope what a Round 2+
# review may block on and report the classification in the receipt.
for shared_text in 'git diff --name-only "$(git merge-base origin/<baseRefName> <prev_reviewed_sha>)" <prev_reviewed_sha>' \
  'git diff --name-only "$(git merge-base origin/<baseRefName> HEAD)" HEAD' \
  '[ "${#pr_files[@]}" -gt 0 ] && git diff --numstat <prev_reviewed_sha> HEAD -- "${pr_files[@]}"' \
  'skip both `git diff --numstat` and the merge-resolution read below' \
  'Merging or rebasing the base into the branch is not a base change' \
  'differs from the previous review'"'"'s (a retarget)' \
  '**Re-review scope (`Round 2+`).**' \
  'the coordinator classifies each validated' \
  'finding by cause, not by the line it is anchored on' \
  'reviews; child reviewers and validators keep the inputs step 3 gives' \
  '`prior-unfixed`: an earlier blocking LCARS finding' \
  'one: it keeps its non-blocking status and is classified by its cause' \
  'including breakage that surfaces in unchanged callers,' \
  '`previously reviewed`: a defect fully present at `prev_reviewed_sha`,' \
  'the re-review classification counts (`prior-unfixed`, `delta-introduced`,'; do
  for adapter in "$out/README.md" "$out/opencode.md"; do
    grep -Fq "$shared_text" "$adapter" || fail "$(basename "$adapter") lost: $shared_text"
  done
done
# The raw commit range counts every base commit merged into the branch, and
# "the base branch changed" reads as covering a merge of the base.
for retired_text in 'reachable in git (`git diff <prev_reviewed_sha>..HEAD`)' 'the base branch changed' \
  'base branch' 'an incremental delta exceeds'; do
  if grep -Fq "$retired_text" "$out/README.md" "$out/opencode.md"; then fail "adapter still sizes re-review by: $retired_text"; fi
done
# OpenCode's review runs with delegation disabled, so a turn that waits on a
# child never resumes (homelab#4198, homelab#4284). Its adapter must never
# tell it to start, yield to or wait for a child session.
if grep -Eiq 'wait (for|on) (all|the|each|every|spawned)|yield the coordinator|spawn (one|a|two|the|each)|native delegation tools|fresh review agents|fresh validator' "$out/opencode.md"; then
  fail "OpenCode adapter instructs delegating to or waiting on a child: $(grep -Ein 'wait (for|on) (all|the|each|every|spawned)|yield the coordinator|spawn (one|a|two|the|each)|native delegation tools|fresh review agents|fresh validator' "$out/opencode.md")"
fi

# Unbalanced provider blocks never package.
malformed="$tmp/malformed"
make_fixture "$malformed" "github:anthropics/claude-plugins-official#$revision" "$revision"
printf '<!-- provider:opencode -->\nunclosed\n' >> "$malformed/$adapter_relpath"
expect_refusal malformed "$malformed" 'Malformed provider blocks'

# The manifest must pin a full commit, never a branch, tag or short hash.
for spec in 'github:anthropics/claude-plugins-official#main' \
  'github:anthropics/claude-plugins-official#0123456' \
  'github:someone/claude-plugins-official#0123456789abcdef0123456789abcdef01234567'; do
  unpinned="$tmp/unpinned-${#spec}"
  make_fixture "$unpinned" "$spec" "$revision"
  expect_refusal "unpinned-${#spec}" "$unpinned" 'to a full upstream commit'
done

# A manifest the lockfile has not caught up with must never package.
stale="$tmp/stale"
make_fixture "$stale" "github:anthropics/claude-plugins-official#$revision" 1111111111111111111111111111111111111111
expect_refusal stale "$stale" 'not at its locked revision'

# An uninstalled dependency must never package.
missing="$tmp/missing"
make_fixture "$missing" "github:anthropics/claude-plugins-official#$revision" "$revision"
rm "$missing/packages/anthropic-code-review/node_modules/@anthropics/claude-plugins-official/plugins/code-review/LICENSE"
expect_refusal missing "$missing" 'missing LICENSE'

# Upstream bytes nobody has reviewed must never package, whichever of the two
# files changed and however the recorded hashes went missing.
for changed in commands/code-review.md LICENSE; do
  label="unreviewed-$(basename "$changed")"
  unreviewed="$tmp/$label"
  make_fixture "$unreviewed" "github:anthropics/claude-plugins-official#$revision" "$revision"
  printf '%s\n' 'an upstream edit' >> "$unreviewed/packages/anthropic-code-review/node_modules/@anthropics/claude-plugins-official/plugins/code-review/$changed"
  expect_refusal "$label" "$unreviewed" "changes $changed from the reviewed bytes"
done
unrecorded="$tmp/unrecorded"
make_fixture "$unrecorded" "github:anthropics/claude-plugins-official#$revision" "$revision"
sed -i '/LICENSE$/d' "$unrecorded/packages/anthropic-code-review/reviewed.sha256"
expect_refusal unrecorded "$unrecorded" 'changes LICENSE from the reviewed bytes'

# The dependency this checkout installed is the reviewed one. This is the
# check that decides whether a pin update lands unattended: green means the
# update leaves the packaged procedure byte-identical.
bash "$here/package-review.sh" "$tmp/installed-out" ||
  fail 'the installed dependency is not the reviewed review procedure'

echo 'package-review.test.sh: all cases passed'
