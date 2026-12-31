#!/usr/bin/env bash
# Contract test for hindsight-bootstrap.sh's per-run outcome line (#3269):
# every path reports exactly one `hindsight: ...` stderr line, distinguishes
# intended from unexpected disables, and never prints the token.
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

fail() {
  echo "FAIL: $*" >&2
  exit 1
}

token='fake-hindsight-token-secret123456'
printf '%s\n' "$token" > "$tmp/token"

# Runs the bootstrap in a clean subshell with the given environment and
# asserts its single outcome line and resulting config state.
expect() {
  local name="$1" want_line="$2" want_disabled="$3"
  shift 3
  local home="$tmp/$name"
  mkdir -p "$home"
  (
    unset HINDSIGHT_DISABLED HINDSIGHT_API_TOKEN HINDSIGHT_BANK_ID HINDSIGHT_API_URL HINDSIGHT_CONFIG HINDSIGHT_RETAIN_SESSIONS WORK_FILE TARGET_REPO
    export HOME="$home" HINDSIGHT_TOKEN_FILE="$tmp/missing"
    export "$@"
    # shellcheck source=hindsight-bootstrap.sh
    source "$here/hindsight-bootstrap.sh"
    hindsight_bootstrap
  ) 2> "$home/stderr" || fail "$name: bootstrap returned nonzero"
  local lines
  lines="$(grep -c '^hindsight: ' "$home/stderr" || true)"
  [ "$lines" = 1 ] || fail "$name: expected one outcome line, got $lines: $(cat "$home/stderr")"
  grep -qxF "hindsight: $want_line" "$home/stderr" ||
    fail "$name: expected 'hindsight: $want_line', got: $(cat "$home/stderr")"
  ! grep -qF "$token" "$home/stderr" || fail "$name: token leaked to stderr"
  jq -e --argjson d "$want_disabled" '(.disabled // false) == $d' "$home/.hindsight/coding-agent.json" >/dev/null ||
    fail "$name: coding-agent.json disabled != $want_disabled"
  echo "ok: $name"
}

expect enabled "enabled bank=agent-lcars::example api=https://memory.lan.jlapenna.net" false \
  HINDSIGHT_TOKEN_FILE="$tmp/token" TARGET_REPO=octo/example
expect enabled-env-token "enabled bank=agent-lcars::example api=https://memory.lan.jlapenna.net" false \
  HINDSIGHT_API_TOKEN="$token" TARGET_REPO=octo/example
expect explicit "disabled reason=explicit" true \
  HINDSIGHT_DISABLED=true HINDSIGHT_TOKEN_FILE="$tmp/token" TARGET_REPO=octo/example
expect no-token "disabled reason=no-token" true TARGET_REPO=octo/example
expect no-repo "disabled reason=no-repo" true HINDSIGHT_TOKEN_FILE="$tmp/token" TARGET_REPO=
expect no-repo-slug "disabled reason=no-repo" true HINDSIGHT_TOKEN_FILE="$tmp/token" TARGET_REPO=octo/

# The session hooks never seed (#3832): the runner owns it, below.
jq -e '.retainSessions == true and .autoInject == "recall" and .autoSeed == false and .pageTriggerCron == "H H * * *"' \
  "$tmp/enabled/.hindsight/coding-agent.json" >/dev/null ||
  fail "enabled: expected default retainSessions=true, autoInject=recall, autoSeed=false, daily pageTriggerCron"

# Memory is searched with the task title alone, applied the way the client's
# promptQuery applies injectQueryStrip; a prompt without one is searched whole.
cat > "$tmp/query.cjs" <<'JS'
const fs = require('fs');
const strip = JSON.parse(fs.readFileSync(process.argv[2], 'utf8')).injectQueryStrip;
const prompt = fs.readFileSync(0, 'utf8');
let q = prompt;
for (const re of strip) q = q.replace(new RegExp(re, 'gm'), '');
process.stdout.write(q.trim() || prompt.trim());
JS
search_query() { node "$tmp/query.cjs" "$tmp/enabled/.hindsight/coding-agent.json"; }
printf '%s\n' '{"anchor":{"title":" Fix the $HOME (tablet)\n menu "}}' > "$tmp/context.json"
for mode in implement review; do
  query="$(
    # shellcheck source=dispatch-prompts.sh
    source "$here/dispatch-prompts.sh"
    MODE=$mode ANCHOR_TYPE=github REPORT_DELIVERABLE=0 RESUME_SESSION_ID='' REPLY=''
    ATTEMPT_ID=attempt-17 REVIEW_HEAD='' AGENT_REVIEW_PATH=/trusted/review
    # shellcheck disable=SC2034 # read by build_dispatch_prompts
    AGENT_DISPATCH_CONTEXT="$tmp/context.json"
    build_dispatch_prompts
    printf '%s' "$AGENT_PROMPT" | search_query
  )"
  [ "$query" = 'Fix the $HOME (tablet) menu' ] || fail "search query ($mode): got: $query"
done
[ "$(printf 'A human replied\n\nUse the smaller menu.\n' | search_query)" = $'A human replied\n\nUse the smaller menu.' ] ||
  fail "search query: a prompt without a title line must be searched whole"
echo "ok: search query"

expect dream-env "enabled bank=agent-lcars::example api=https://memory.lan.jlapenna.net" false \
  HINDSIGHT_TOKEN_FILE="$tmp/token" TARGET_REPO=octo/example HINDSIGHT_RETAIN_SESSIONS=false
jq -e '.retainSessions == false and .autoInject == "none" and .autoSeed == false' \
  "$tmp/dream-env/.hindsight/coding-agent.json" >/dev/null ||
  fail "dream-env: expected retainSessions=false, autoInject=none, autoSeed=false"

printf '%s\n' '{"id":"work:1","spec":{"title":"hindsight-dream · octo/example","description":"Repository job `hindsight-dream` in `octo/example`"}}' > "$tmp/dream-work.json"
expect dream-work "enabled bank=agent-lcars::example api=https://memory.lan.jlapenna.net" false \
  HINDSIGHT_TOKEN_FILE="$tmp/token" TARGET_REPO=octo/example WORK_FILE="$tmp/dream-work.json"
jq -e '.retainSessions == false and .autoInject == "none" and .autoSeed == false' \
  "$tmp/dream-work/.hindsight/coding-agent.json" >/dev/null ||
  fail "dream-work: expected retainSessions=false, autoInject=none, autoSeed=false"

# Git-history seeding (#3832). The runner starts the client's engine once, and
# only from a checkout at the default branch tip, against a snapshot whose HEAD
# cannot move. Other checkouts only provision Knowledge Pages.
git_t() { git -c user.name=test -c user.email=test@example.invalid -c commit.gpgsign=false "$@"; }
git init -q -b main "$tmp/origin"
git_t -C "$tmp/origin" commit -q --allow-empty -m one
git_t -C "$tmp/origin" commit -q --allow-empty -m two
default_tip="$(git -C "$tmp/origin" rev-parse HEAD)"
cat > "$tmp/engine.js" <<'JS'
const { execFileSync } = require('node:child_process');
const { writeFileSync } = require('node:fs');
const argv = process.argv.slice(2);
const repo = argv[argv.indexOf('--repo') + 1];
const head = execFileSync('git', ['-C', repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
writeFileSync(process.env.SEED_PROBE, JSON.stringify({ argv, head }));
JS

# Runs the bootstrap from the given directory and asserts its one seed line.
seed_case() {
  local name="$1" want_line="$2" cwd="$3"
  shift 3
  local home="$tmp/$name"
  mkdir -p "$home"
  (
    unset HINDSIGHT_DISABLED HINDSIGHT_API_TOKEN HINDSIGHT_BANK_ID HINDSIGHT_API_URL HINDSIGHT_CONFIG HINDSIGHT_RETAIN_SESSIONS WORK_FILE
    export HOME="$home" HINDSIGHT_TOKEN_FILE="$tmp/token" TARGET_REPO=octo/example
    export RUNNER_TEMP="$home/runner-temp" SEED_PROBE="$home/probe.json" HINDSIGHT_SEED_ENGINE="$tmp/engine.js"
    [ "$#" -eq 0 ] || export "$@"
    cd "$cwd"
    # shellcheck source=hindsight-bootstrap.sh
    source "$here/hindsight-bootstrap.sh"
    hindsight_bootstrap
  ) 2> "$home/stderr" || fail "$name: bootstrap returned nonzero"
  [ "$(grep -c '^hindsight: ' "$home/stderr" || true)" = 1 ] ||
    fail "$name: expected one outcome line: $(cat "$home/stderr")"
  [ "$(grep -c '^hindsight-seed: ' "$home/stderr" || true)" = 1 ] ||
    fail "$name: expected one seed line: $(cat "$home/stderr")"
  grep -qxF "hindsight-seed: $want_line" "$home/stderr" ||
    fail "$name: expected 'hindsight-seed: $want_line', got: $(cat "$home/stderr")"
  ! grep -qF "$token" "$home/stderr" || fail "$name: token leaked to stderr"
  echo "ok: $name"
}
# The engine is detached, so a skipped case can only show it never ran by
# giving it the time a started one needs.
seed_never_started() {
  sleep 1
  [ ! -e "$tmp/$1/probe.json" ] || fail "$1: the engine ran: $(cat "$tmp/$1/probe.json")"
  [ ! -e "$tmp/$1/runner-temp/hindsight-seed" ] || fail "$1: a snapshot was left behind"
}

wait_for_engine() {
  local probe="$tmp/$1/probe.json"
  for _ in $(seq 50); do
    [ -s "$probe" ] && return 0
    sleep 0.1
  done
  fail "$1: engine did not run"
}

assert_configure_only() {
  local name="$1" repo="$2"
  wait_for_engine "$name"
  jq -e --arg repo "$repo" --arg config "$tmp/$name/.hindsight/coding-agent.json" '
    .argv == ["--repo", $repo, "--config", $config, "--page-project", "example", "--configure-only"]
  ' "$tmp/$name/probe.json" >/dev/null || fail "$name: expected page provisioning only"
  [ ! -e "$tmp/$name/runner-temp/hindsight-seed" ] || fail "$name: unexpected seed snapshot"
}

git clone -q "$tmp/origin" "$tmp/implement/checkout"
snapshot="$tmp/seed-default-tip/runner-temp/hindsight-seed/checkout"
seed_case seed-default-tip "started head=$default_tip repo=$snapshot" "$tmp/implement/checkout"
wait_for_engine seed-default-tip
jq -e --arg repo "$snapshot" --arg head "$default_tip" \
  --arg config "$tmp/seed-default-tip/.hindsight/coding-agent.json" '
  .head == $head and
  .argv == ["--repo", $repo, "--config", $config, "--page-project", "example", "--git-ingest", "message"]
' "$tmp/seed-default-tip/probe.json" >/dev/null ||
  fail "seed-default-tip: engine ran with $(cat "$tmp/seed-default-tip/probe.json" 2>/dev/null || echo nothing)"
# The agent commits on its own branch while the engine is still running.
git_t -C "$tmp/implement/checkout" checkout -q -b work
git_t -C "$tmp/implement/checkout" commit -q --allow-empty -m "agent work"
[ "$(git -C "$snapshot" rev-parse HEAD)" = "$default_tip" ] ||
  fail "seed-default-tip: the snapshot followed the agent's commit"
[ "$(git -C "$snapshot" log --format=%s | wc -l)" = 2 ] ||
  fail "seed-default-tip: the snapshot does not hold the default branch history"

# The same checkout reused after the agent committed. direct-runner.sh clones
# fresh, so this is the guard for a checkout that outlived its run.
seed_case seed-own-branch "configure-only reason=off-default-branch" "$tmp/implement/checkout"
assert_configure_only seed-own-branch "$tmp/implement/checkout"

# A review run: direct-runner.sh detaches at the pull request head.
git clone -q "$tmp/origin" "$tmp/review/checkout"
git_t -C "$tmp/review/checkout" checkout -q --detach
git_t -C "$tmp/review/checkout" commit -q --allow-empty -m "pull request head"
seed_case seed-review-head "configure-only reason=off-default-branch" "$tmp/review/checkout"
assert_configure_only seed-review-head "$tmp/review/checkout"

# A bank named by HINDSIGHT_BANK_ID is not the repository's own, so the engine
# gets no project name and keeps the shared-bank page wording.
git clone -q "$tmp/origin" "$tmp/shared/checkout"
git_t -C "$tmp/shared/checkout" checkout -q --detach
git_t -C "$tmp/shared/checkout" commit -q --allow-empty -m "pull request head"
seed_case seed-shared-bank "configure-only reason=off-default-branch" "$tmp/shared/checkout" \
  HINDSIGHT_BANK_ID=shared-bank
wait_for_engine seed-shared-bank
jq -e --arg repo "$tmp/shared/checkout" --arg config "$tmp/seed-shared-bank/.hindsight/coding-agent.json" '
  .argv == ["--repo", $repo, "--config", $config, "--configure-only"]
' "$tmp/seed-shared-bank/probe.json" >/dev/null ||
  fail "seed-shared-bank: expected no project name, got $(cat "$tmp/seed-shared-bank/probe.json")"

git clone -q "$tmp/origin" "$tmp/dream/checkout"
seed_case seed-dream "skipped reason=not-retaining" "$tmp/dream/checkout" HINDSIGHT_RETAIN_SESSIONS=false
seed_never_started seed-dream

mkdir -p "$tmp/no-git"
seed_case seed-no-checkout "skipped reason=no-checkout" "$tmp/no-git"
git init -q -b main "$tmp/no-remote"
git_t -C "$tmp/no-remote" commit -q --allow-empty -m one
seed_case seed-no-default-branch "configure-only reason=no-default-branch" "$tmp/no-remote"
assert_configure_only seed-no-default-branch "$tmp/no-remote"
git clone -q "$tmp/origin" "$tmp/no-engine/checkout"
seed_case seed-engine-missing "skipped reason=engine-missing" "$tmp/no-engine/checkout" \
  HINDSIGHT_SEED_ENGINE="$tmp/absent.js"

# A config directory (including an unsearchable mode-000 parent) must still
# return 0 under errexit and report exactly one config-error outcome line.
mkdir -p "$tmp/readonly-cfg" "$tmp/unsearchable-cfg"
chmod 500 "$tmp/readonly-cfg"
chmod 000 "$tmp/unsearchable-cfg"
trap 'chmod 700 "$tmp/readonly-cfg" "$tmp/unsearchable-cfg" 2>/dev/null || true; rm -rf "$tmp"' EXIT
if [ "$(id -u)" != 0 ]; then
  expect_config_error() {
    local case_name="$1" cfg_target="$2"
    local home="$tmp/$case_name"
    mkdir -p "$home"
    (
      set -euo pipefail
      unset HINDSIGHT_DISABLED HINDSIGHT_API_TOKEN
      export HOME="$home" HINDSIGHT_TOKEN_FILE="$tmp/token" TARGET_REPO=octo/example
      export HINDSIGHT_CONFIG="$cfg_target"
      # shellcheck source=hindsight-bootstrap.sh
      source "$here/hindsight-bootstrap.sh"
      hindsight_bootstrap
    ) 2> "$home/stderr" || fail "$case_name: bootstrap returned nonzero under errexit"
    local lines
    lines="$(grep -c '^hindsight: ' "$home/stderr" || true)"
    [ "$lines" = 1 ] || fail "$case_name: expected one outcome line, got $lines: $(cat "$home/stderr")"
    grep -qxF "hindsight: disabled reason=config-error" "$home/stderr" ||
      fail "$case_name: expected config-error line, got: $(cat "$home/stderr")"
    ! grep -qF "$token" "$home/stderr" || fail "$case_name: token leaked to stderr"
    echo "ok: $case_name"
  }
  expect_config_error config-error-readonly "$tmp/readonly-cfg/coding-agent.json"
  expect_config_error config-error-unsearchable "$tmp/unsearchable-cfg/sub/coding-agent.json"
fi
echo "hindsight-bootstrap.test.sh: all cases passed"
