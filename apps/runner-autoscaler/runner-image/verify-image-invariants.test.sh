#!/usr/bin/env bash
# Exercises the build-time image gate (#2033) and the fail-closed layer-1
# skill installer against a fake image filesystem: a healthy image passes, a
# no-op rerun is safe, and each broken invariant fails the build by name.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo_root="$(cd "$here/../../.." && pwd)"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

fail() {
  echo "verify-image-invariants.test.sh: $*" >&2
  exit 1
}

lib="$tmp/lib"
home="$tmp/home"
bin="$tmp/bin"
mkdir -p "$lib/runtime" "$lib/agents/shared" "$home" "$bin" "$tmp/corepack" \
  "$tmp/externals/node24/bin" "$tmp/archive"
ln -sf "$(command -v node)" "$bin/node"
cp "$here/externals-health.sh" "$here/toolchain-health.sh" "$here/verify-image-invariants.sh" "$lib/"
# The dedicated package-bin tests and real image build exercise this checker.
# This gate fixture tests aggregation and failure propagation only.
printf '%s\n' 'process.exit(Number(process.env.IMAGE_TEST_REPO_TOOLS_FAILURE || 0));' > "$lib/repo-tools-bins.mjs"
cp "$here/runtime/install-skills.sh" "$here/runtime/layer1-skills.conf" "$lib/runtime/"
cp -R "$repo_root/agents/shared/skills" "$lib/agents/shared/skills"
# The gate checks only that the review files exist and that the revision is
# immutable. packages/anthropic-code-review/package-review.test.sh covers the
# packager, and the image build packages the real locked dependency.
review_fixture="$lib/agents/shared/skills/agent-protocol/reference/anthropic-code-review"
mkdir -p "$review_fixture"
for review_file in README.md opencode.md upstream.md LICENSE; do
  printf 'fixture %s\n' "$review_file" > "$review_fixture/$review_file"
done
printf '%s\n' 0123456789abcdef0123456789abcdef01234567 > "$review_fixture/revision"

write_exe() {
  printf '%s\n' '#!/bin/sh' "$2" > "$1"
  chmod +x "$1"
}
write_exe "$tmp/externals/node24/bin/node" 'exit 0'
# Corepack shim fixture: resolves a project's pinned version, or the image
# default outside one, only from the versions listed in $tmp/corepack/cached.
write_exe "$bin/pnpm" 'v="$(sed -nE "s/.*\"pnpm@([0-9.]+)[^\"]*\".*/\1/p" package.json 2>/dev/null)"; grep -qx "${v:-11.28.5}" "'"$tmp"'/corepack/cached" && echo "${v:-11.28.5}"'
printf '{"packageManager": "pnpm@11.28.5"}\n' > "$tmp/corepack/package.json"
printf '%s\n' pnpm@11.28.2 pnpm@11.28.5 > "$tmp/corepack/fleet-pnpm-pins"
printf '%s\n' 11.28.2 11.28.5 > "$tmp/corepack/cached"
# shellcheck source=repo-checks.env
source "$here/repo-checks.env"
gitleaks_version="$(bash "$here/install-github-release.sh" --version-of gitleaks/gitleaks)"
shellcheck_version="$(bash "$here/install-github-release.sh" --version-of koalaman/shellcheck)"
write_exe "$bin/gitleaks" "echo ${gitleaks_version#v}"
write_exe "$bin/actionlint" 'echo v1.7.12'
write_exe "$bin/shellcheck" "echo \"version: ${shellcheck_version#v}\""
write_exe "$bin/pyflakes" "echo \"$PYFLAKES_VERSION Python 3.12 on Linux\""
write_exe "$bin/terraform" 'exit 0'
write_exe "$bin/rg" 'echo "ripgrep 14.1.0"'
write_exe "$bin/python" 'echo "Python 3.12.3"'
write_exe "$bin/python314" 'exit 0'
write_exe "$bin/uv" 'command -v python314'
write_exe "$bin/java" "echo 'openjdk version \"25.0.1\" 2025-07-15' >&2"
write_exe "$bin/opencode" '[ "$1 $2" = "run --help" ] && echo "      --auto   auto-approve permissions"; exit 0'
write_exe "$bin/agy" '[ "$1" = "--version" ] && echo "1.5.1"; exit 0'
write_exe "$bin/lcars" 'exit 0'
write_exe "$bin/hindsight-coding-agents" 'exit 0'
mkdir -p "$home/.hindsight/coding-agents/dist" "$home/.config/opencode" \
  "$home/.claude/skills/hindsight-coding-agent" \
  "$home/.agents/skills/hindsight-coding-agent" \
  "$home/.gemini/antigravity-cli/skills/hindsight-coding-agent" \
  "$home/.claude/plugins/marketplaces/egm/skills/egm" \
  "$home/.gemini/config/plugins/egm/skills/egm" \
  "$home/.pi/agent/skills/egm"
chmod 700 "$home/.hindsight"
(umask 077; printf '{"disabled":true}\n' > "$home/.hindsight/coding-agent.json")
: > "$home/.hindsight/coding-agents/index.js"
: > "$home/.hindsight/coding-agents/dist/index.js"
: > "$home/.claude/skills/hindsight-coding-agent/SKILL.md"
: > "$home/.agents/skills/hindsight-coding-agent/SKILL.md"
: > "$home/.gemini/antigravity-cli/skills/hindsight-coding-agent/SKILL.md"
: > "$home/.claude/plugins/marketplaces/egm/skills/egm/SKILL.md"
: > "$home/.gemini/config/plugins/egm/skills/egm/SKILL.md"
: > "$home/.pi/agent/skills/egm/SKILL.md"
cp -R "$repo_root/agents/opencode/hindsight" "$home/.config/opencode/hindsight"
# Real SQLite/schema behavior is tested by the image's two build layers.
write_exe "$lib/check-opencode-store.sh" 'exit 0'

gate() {
  env HOME="$home" PATH="$bin:/usr/bin:/bin" FORCE_JAVASCRIPT_ACTIONS_TO_NODE24=true \
    AGENT_LCARS_LIB_DIR="$lib" \
    AGENT_LCARS_EXTERNALS_DIR="$tmp/externals" \
    AGENT_LCARS_COREPACK_DIR="$tmp/corepack" \
    AGENT_LCARS_REPO_CHECKS_PINS="$here/repo-checks.env" \
    AGENT_LCARS_RELEASE_HELPER="$here/install-github-release.sh" \
    AGENT_LCARS_ACTIONLINT_PIN="$here/actionlint-version" \
    AGENT_LCARS_JAVA_COMMAND="$bin/java" \
    AGENT_LCARS_OPENCODE="$bin/opencode" \
    AGENT_LCARS_AGY="$bin/agy" \
    AGENT_LCARS_LCARS="$bin/lcars" \
    AGENT_LCARS_HINDSIGHT_CLI="$bin/hindsight-coding-agents" \
    AGENT_LCARS_ARCHIVE_CACHE="$tmp/archive" \
    bash "$lib/verify-image-invariants.sh" >"$tmp/out" 2>&1
}

install_skills() {
  bash "$lib/runtime/install-skills.sh" "$lib/agents/shared/skills" "$home/.claude/skills" >/dev/null 2>"$tmp/install.err" &&
    bash "$lib/runtime/install-skills.sh" "$lib/agents/shared/skills" "$home/.gemini/antigravity-cli/skills" >/dev/null 2>>"$tmp/install.err"
}

# Setup order matters: the gate refuses an image whose skills were never installed.
if gate; then fail "gate accepted an image with no layer-1 skills installed"; fi
grep -q "FAIL: layer-1 skill 'agent-protocol' is installed" "$tmp/out" ||
  fail "missing skill was not named ($(cat "$tmp/out"))"

install_skills || fail "installer rejected the real layer-1 skills ($(cat "$tmp/install.err"))"
gate || fail "healthy image was rejected ($(cat "$tmp/out"))"

review_dir="$lib/agents/shared/skills/agent-protocol/reference/anthropic-code-review"
for review_file in opencode.md upstream.md LICENSE revision; do
  mv "$review_dir/$review_file" "$tmp/review-file"
  if gate; then fail "image without review dependency $review_file was accepted"; fi
  grep -Fq "FAIL: Anthropic review dependency contains $review_file" "$tmp/out" ||
    fail "missing review dependency $review_file was not named"
  mv "$tmp/review-file" "$review_dir/$review_file"
done

# A no-op repeat of setup is safe: reinstalling yields the same content and
# the gate still passes.
digest() { find "$home/.claude/skills" -type f -print0 | sort -z | xargs -0 sha256sum | sha256sum; }
before="$(digest)"
install_skills || fail "repeat install failed ($(cat "$tmp/install.err"))"
[ "$(digest)" = "$before" ] || fail "repeat install changed the installed skills"
gate || fail "gate failed after a no-op setup repeat ($(cat "$tmp/out"))"

# Each broken invariant fails the build and is reported by name, while the
# gate keeps going so one build shows every regression.
expect_failure() {
  local label="$1" message="$2"
  if gate; then fail "$label: gate accepted a broken image"; fi
  grep -Fq "FAIL: $message" "$tmp/out" || fail "$label: expected 'FAIL: $message' ($(cat "$tmp/out"))"
}

write_exe "$bin/pyflakes" 'echo "2.0.0 Python 3.12 on Linux"'
expect_failure "scanner mismatch" "pinned repository scanners run as runner"
write_exe "$bin/pyflakes" "echo \"$PYFLAKES_VERSION Python 3.12 on Linux\""

export IMAGE_TEST_REPO_TOOLS_FAILURE=1
expect_failure "repo-tools" "repo-tools commands are installed and the worktree guard executes"
unset IMAGE_TEST_REPO_TOOLS_FAILURE

write_exe "$tmp/externals/node24/bin/node" 'exit 1'
write_exe "$bin/opencode" 'exit 0'
expect_failure "two regressions" "Actions Node 24 migration and runtime run"
grep -Fq "FAIL: trusted OpenCode CLI supports QueueExecutor's --auto mode" "$tmp/out" ||
  fail "gate stopped at the first failure instead of reporting all of them"
grep -Fq "2 image invariant(s) failed" "$tmp/out" || fail "failure count was wrong ($(cat "$tmp/out"))"
write_exe "$tmp/externals/node24/bin/node" 'exit 0'
write_exe "$bin/opencode" '[ "$1 $2" = "run --help" ] && echo "      --auto   auto-approve permissions"; exit 0'

write_exe "$bin/java" "echo 'openjdk version \"17.0.16\" 2025-07-15' >&2"
expect_failure "java 17" "Java 25+ runs"
write_exe "$bin/java" "echo 'openjdk version \"25.0.1\" 2025-07-15' >&2"

mkdir -p "$home/.codex" && : > "$home/.codex/auth.json"
expect_failure "baked codex auth" "image carries no Codex authentication"
rm -f "$home/.codex/auth.json"

printf '{"apiToken":"secret","disabled":false}\n' > "$home/.hindsight/coding-agent.json"
expect_failure "baked hindsight token" "image carries disabled Hindsight config with no baked token"
printf '{"disabled":true}\n' > "$home/.hindsight/coding-agent.json"
chmod 600 "$home/.hindsight/coding-agent.json"

rmdir "$tmp/archive"
expect_failure "archive cache" "action-archive cache is baked"
mkdir "$tmp/archive"

printf '%s\n' 11.28.5 > "$tmp/corepack/cached"
expect_failure "uncached fleet pnpm" "every fleet-pinned pnpm and the default resolve offline"
printf '%s\n' 11.28.2 11.28.5 > "$tmp/corepack/cached"

# A broken stub shadows any host copy on the gate's PATH.
write_exe "$bin/rg" 'exit 127'
expect_failure "ripgrep" "ripgrep (rg) runs as runner"
write_exe "$bin/rg" 'echo "ripgrep 14.1.0"'

write_exe "$bin/python" 'exit 127'
expect_failure "python alias" "bare python runs as runner"
write_exe "$bin/python" 'echo "Python 3.12.3"'

rm "$bin/lcars"
expect_failure "lcars" "lcars CLI is executable"
write_exe "$bin/lcars" 'exit 0'

gate || fail "restored image was rejected ($(cat "$tmp/out"))"

# The installer fails closed: a listed skill the image does not carry is a
# build failure, not a per-dispatch warning.
mv "$lib/agents/shared/skills/lcars-session-updates" "$tmp/moved-skill"
if install_skills; then fail "installer accepted a missing layer-1 skill"; fi
grep -q "lcars-session-updates" "$tmp/install.err" || fail "installer did not name the missing skill"
mv "$tmp/moved-skill" "$lib/agents/shared/skills/lcars-session-updates"

printf '# nothing\n' > "$lib/runtime/layer1-skills.conf"
if install_skills; then fail "installer accepted an empty layer-1 list"; fi

rm "$lib/runtime/layer1-skills.conf"
if install_skills; then fail "installer accepted a missing layer-1 list"; fi

echo "verify-image-invariants.test.sh: all cases passed"
