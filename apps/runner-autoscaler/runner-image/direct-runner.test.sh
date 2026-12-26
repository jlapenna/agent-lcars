#!/usr/bin/env bash
set -euo pipefail
# Start from the same clean environment in both halves, before installing
# any fake commands or creating the per-process image. Always reap both.
#
#   --list             print every scenario name
#   --only <scenario>  run the shared setup and that scenario's section
#
# A section ends at its "scenario ...: OK" line, so scenarios that share one
# run together, after the shell state the sections before it leave behind. A name
# built in a loop is listed with its variable; any value of it selects the
# section.
case "${1:-}" in
  --list|--only)
    selected="$(python3 - "$0" "$@" <<'SELECT'
import os
import re
import shlex
import sys

path, mode, *wanted = sys.argv[1:]
lines = open(path).read().split("\n")
start = lines.index("if [[ ${1:-} != --delivery ]]; then")
middle = lines.index("if [[ ${1:-} != --providers ]]; then")
end = lines.index("# A runner that ends must take its background loops with it.")
group = {start, middle - 1, middle}
sections, body, names = [], [], []
for index in range(start, end):
    line = lines[index]
    if index in group:
        continue
    body.append(line)
    names += re.findall(r"(?:^|\s)run_scenario \"?([^\" ]+)", line)
    if re.match(r"echo [\"']scenario ", line) or (
        line == "done" and re.match(r"\s+echo [\"']scenario ", lines[index - 1])
    ):
        # Assertions ahead of the first run are about the section before.
        ahead = []
        for text in body:
            if re.search(r"(^|\s)run_scenario |^for ", text):
                break
            ahead.append(text)
        setup_only = all(
            re.match(r"(#|export |unset |  |$|\w+=)", text) for text in ahead
        )
        if sections and not (names and setup_only):
            sections[-1][0].extend(names)
            sections[-1][1].extend(body)
        else:
            sections.append((names, body))
        body, names = [], []


def state(body):
    """Top-level functions, assignments, exports and unsets, in order. One that
    runs a command is left out: its input may come from a scenario."""
    kept, statement = [], ""
    for text in body:
        if statement:
            statement += "\n" + text
        elif re.match(r"\w+\(\) ?[{(]$", text):
            statement = text
        elif re.match(r"(export|unset) |\w+=", text):
            statement = text
        else:
            continue
        if re.match(r"\w+\(\)", statement):
            if text not in ("}", ")"):
                continue
            kept.append(statement)
        else:
            try:
                words = shlex.split(statement)
            except ValueError:
                continue  # A quoted value or a backslash runs on.
            prefix = words[0] not in ("export", "unset") and len(words) > 1
            if not prefix and not re.search(r"\$\(|`", statement):
                kept.append(statement)
        statement = ""
    return ["set +u", *kept, "set -u"] if kept else []


if mode == "--list":
    print("\n".join(dict.fromkeys(name for names, _ in sections for name in names)))
    sys.exit()
if len(wanted) != 1:
    sys.exit("usage: --only <scenario>")


def matches(name):
    parts = re.split(r"\$(?:\{[^}]*\}|\w+)", name)
    return re.fullmatch(".+".join(map(re.escape, parts)), wanted[0])


chosen = [i for i, (names, _) in enumerate(sections) if wanted[0] in names] or [
    i for i, (names, _) in enumerate(sections) if any(map(matches, names))
]
if not chosen:
    sys.exit(f"unknown scenario: {wanted[0]} (see --list)")
here = os.path.dirname(os.path.abspath(path))
setup = [
    f'here="{here}"' if line.startswith('here="$(cd ') else line
    for line in lines[:start]
]
# A listed name can hold a loop's `$variable`; keep it from being expanded.
ending = [f"only_scenario={shlex.quote(wanted[0])}"] + [
    line.replace("${1:-all}", "$only_scenario") for line in lines[end:]
]
chosen_lines = []
for index, (_, body) in enumerate(sections[: chosen[-1] + 1]):
    chosen_lines += body if index in chosen else state(body)
print("\n".join(setup + chosen_lines + ending))
SELECT
)" || exit 2
    if [ "$1" = --list ]; then
      printf '%s\n' "$selected"
      exit 0
    fi
    exec bash /dev/fd/3 3<<<"$selected"
    ;;
  --parallel)
    bash "$0" --providers &
    providers=$!
    bash "$0" --delivery &
    delivery=$!
    status=0
    # Keep the single-scenario path working.
    bash "$0" --only brief-401 || status=$?
    # The footer must preserve the listed template even after the loop sets status=500.
    # shellcheck disable=SC2016
    selector='codex-auth-refused-$status'
    bash "$0" --only "$selector" | grep -Fx "direct-runner.sh $selector: OK" || {
      echo "expected a successful run with literal selector $selector" >&2
      status=1
    }
    wait "$providers" || status=$?
    wait "$delivery" || status=$?
    exit "$status"
    ;;
  ''|--providers|--delivery) ;;
  *) echo "unknown scenario group: $1" >&2; exit 2 ;;
esac

REAL_NODE="$(command -v node)"
export REAL_NODE

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo_root="$(cd "$here/../../.." && pwd)"
dockerfile="$here/Dockerfile"
real_node="$(command -v node)"
# Each scenario prepends its fake git, node and provider binaries to PATH.
real_path="$PATH"

# The image artifact must carry the native helpers that direct-runner uses.
# This is a focused packaging contract: the direct scenarios below exercise
# the copied helper behavior, while these assertions prove the Docker build
# includes it.
grep -Fq '/repo/apps/runner-autoscaler/runner-image/runtime' "$dockerfile" || {
  echo "runner image does not copy the native runtime helpers" >&2
  exit 1
}
grep -Fq '/usr/local/lib/agent-lcars/runtime' "$dockerfile" || {
  echo "runner image does not install the native runtime helpers" >&2
  exit 1
}
# Exported: the fake curl/git/gh/claude binaries below run as separate
# processes (found via PATH, not sourced), so they only see `tmp` if it is
# actually in their environment -- an unexported `tmp` would leave every
# `$tmp/...` reference inside those heredocs resolving to an empty prefix
# once direct-runner.sh execs them for real.
tmp="$(mktemp -d)"
export tmp
# Hook telemetry is unconditional; scenarios that do not exercise it get an
# unreadable writer credential so the hook install fails soft (warn, no live
# telemetry) independent of whatever the host has under /run/secrets.
export HOOK_TELEMETRY_CREDENTIALS_FILE="$tmp/no-hook-telemetry-writer.json"
export HINDSIGHT_TOKEN_FILE="$tmp/no-hindsight-token"
# The runner lists every file here as a credential for finalize to redact;
# keep the host's own mounted secrets out of the scenarios.
export RUNNER_SECRETS_DIR="$tmp/run-secrets"
mkdir -p "$RUNNER_SECRETS_DIR"
unset HINDSIGHT_API_TOKEN HINDSIGHT_DISABLED HINDSIGHT_CONFIG HINDSIGHT_BANK_ID
# direct-runner resolves provider configuration from these before $HOME. Each
# scenario sets a private $HOME, so a caller's value would point the runner's
# hook installs at the caller's real config (#3379 rewrote the operator's
# settings.json that way).
unset CLAUDE_CONFIG_DIR CODEX_HOME ANTIGRAVITY_CONFIG_DIR OPENCODE_CONFIG \
  OPENCODE_CONFIG_DIR OPENCODE_BASE_CONFIG_DIR OPENCODE_CONFIG_CONTENT XDG_CONFIG_HOME
# Processes a scenario started that are still running. Every one inherited a
# path under $tmp; the scan itself must not.
leftover_processes() {
  # shellcheck disable=SC2016 # Expanded by the inner shell.
  env -i PATH="$real_path" FIXTURE_ROOT_PATTERN="${tmp##*/}/" /bin/bash -c '
    pattern="$FIXTURE_ROOT_PATTERN"
    unset FIXTURE_ROOT_PATTERN
    for entry in /proc/[0-9]*; do
      [ "${entry#/proc/}" != "$$" ] || continue
      { tr "\0" "\n" < "$entry/environ"; } 2>/dev/null | env -i /bin/grep -qF "$pattern" &&
        printf "%s\n" "${entry#/proc/}"
    done
    exit 0
  '
}

cleanup() {
  local result=$?
  trap - EXIT
  if [ "$result" -ne 0 ]; then
    if [ -f "${FIXTURE_TIMING_LOG:-}" ]; then
      echo 'direct-runner sanitized timing receipt (last 8KiB):' >&2
      tail -c 8192 "$FIXTURE_TIMING_LOG" >&2
    fi
    echo 'direct-runner fixture failure diagnostics (last 4KiB per log):' >&2
    for log in "${scenario_log:-}" "${NODE_ARGS_LOG:-}"; do
      if [ -f "$log" ]; then
        printf '\n%s\n' "$log" >&2
        tail -c 4096 "$log" >&2
      fi
    done
  fi
  local leftover
  leftover="$(leftover_processes)"
  # shellcheck disable=SC2086 # One pid per word.
  [ -z "$leftover" ] || kill $leftover 2>/dev/null || true
  rm -rf "$tmp"
  exit "$result"
}
trap cleanup EXIT

# --- Fake baked image tree -------------------------------------------------
# Build the native runtime shape produced by the Dockerfile, including its
# trusted protocol dependency. This proves direct execution without a
# source checkout or a GitHub Actions directory.
baked="$tmp/baked"
mkdir -p "$baked/runtime"
cp -R "$repo_root/apps/runner-autoscaler/runner-image/runtime/." "$baked/runtime/"
# Observe the actual production clock implementation and the caller's actual
# deadline in the private baked fixture. No production debug hook or clock
# arithmetic is added: each call still delegates to the copied helper.
sed -i 's/^monotonic_seconds()/fixture_production_monotonic_seconds()/' "$baked/runtime/worker-completion.sh"
cat >> "$baked/runtime/worker-completion.sh" <<'FAKE'
monotonic_seconds() {
  local value deadline scenario provider
  value="$(fixture_production_monotonic_seconds)" || return $?
  deadline="${PROVIDER_DEADLINE:-}"
  scenario="${FIXTURE_SCENARIO:?}"
  provider="${FAKE_PIPELINE:?}"
  # Clock diagnostics must not launch another process inside the deadline
  # path. Validate every interpolated field before using builtin printf;
  # append order, rather than another clock sample, relates these readings
  # to the timeout/workload receipts below.
  [[ "$scenario" =~ ^[a-z0-9-]{1,96}$ ]] || return 1
  case "$provider" in claude|codex|opencode|agy|pi) ;; *) return 1 ;; esac
  [[ "$value" =~ ^[0-9]+$ ]] || return 1
  if [ -z "$deadline" ]; then
    deadline=null
  else
    [[ "$deadline" =~ ^[0-9]+$ ]] || return 1
  fi
  printf '{"scenario":"%s","provider":"%s","event":"clock","clockSeconds":%s,"originalDeadlineSeconds":%s}\n' \
    "$scenario" "$provider" "$value" "$deadline" >> "$FIXTURE_TIMING_LOG" || return $?
  printf '%s\n' "$value"
}
FAKE

# Only allowlisted numeric facts and fixture identities enter this receipt.
# In particular, neither provider argv/prompts nor the requested sleep string
# (which may be invalid) nor environment/credential values are recorded.
export FIXTURE_TIMING_HELPER="$tmp/fixture-timing.py"
cat > "$FIXTURE_TIMING_HELPER" <<'PY'
import json
import os
import re
import signal
import subprocess
import sys
import time


def receipt(event, **facts):
    scenario = os.environ["FIXTURE_SCENARIO"]
    provider = os.environ["FAKE_PIPELINE"]
    if not re.fullmatch(r"[a-z0-9-]{1,96}", scenario):
        raise ValueError("invalid fixture identity")
    if provider not in ("claude", "codex", "opencode", "agy", "pi"):
        raise ValueError("invalid fixture provider")
    row = dict(scenario=scenario, provider=provider, event=event,
               observedMonotonicNs=time.monotonic_ns(), **facts)
    with open(os.environ["FIXTURE_TIMING_LOG"], "a") as log:
        log.write(json.dumps(row, separators=(",", ":")) + "\n")


mode = sys.argv[1]
if mode == "timeout":
    receipt("timeout-" + sys.argv[2], selectedSeconds=int(sys.argv[3]),
            exitStatus=int(sys.argv[4]) if sys.argv[4] else None)
elif mode == "workload":
    started = time.monotonic_ns()
    receipt("workload-start")

    def finished(status):
        receipt("workload-exit", durationMonotonicNs=time.monotonic_ns() - started,
                exitStatus=status)
        return status

    # GNU timeout signals the owned process group. Retain a measured partial
    # duration even when it terminates this fake workload before sleep returns.
    def terminated(signum, _frame):
        sys.exit(finished(128 + signum))

    signal.signal(signal.SIGTERM, terminated)
    duration = sys.argv[2]
    status = subprocess.call(["sleep", duration], stderr=subprocess.DEVNULL) if duration else 0
    sys.exit(finished(status))
else:
    raise ValueError("invalid fixture timing mode")
PY
mkdir -p "$baked/agents/shared/skills"
cp -R "$repo_root/agents/shared/skills/." "$baked/agents/shared/skills/"
# Review dispatch only requires the packaged procedure files to be present.
# packages/anthropic-code-review/package-review.test.sh covers packaging, and
# the image build packages the real locked dependency.
review_package="$baked/agents/shared/skills/agent-protocol/reference/anthropic-code-review"
mkdir -p "$review_package"
for review_file in README.md opencode.md upstream.md LICENSE revision; do
  printf 'fixture %s\n' "$review_file" > "$review_package/$review_file"
done

BAKED_RUNTIME_HELPERS_DIR="$baked/runtime"
BAKED_PREPARE_DISPATCH="$baked/runtime/prepare-dispatch.sh"
BAKED_VERIFY_OUTCOME="$baked/runtime/verify-outcome.sh"
# Sourced helpers do not pass through the fake external bash path mapper.
export DISPATCH_PROMPT_HELPER="$baked/runtime/dispatch-prompts.sh"
export WORKER_COMPLETION_HELPER="$baked/runtime/worker-completion.sh"
export HOOK_TELEMETRY_HELPER="$baked/runtime/hook-telemetry-bootstrap.sh"
export HINDSIGHT_BOOTSTRAP_HELPER="$baked/runtime/hindsight-bootstrap.sh"
# sidecar-lifecycle.sh only needs this baked entrypoint to exist before it
# delegates to the fake `node` below. Keep it separate from the source tree:
# the real runner image contains the compiled bundle, while this shell harness
# deliberately verifies the lifecycle arguments without starting Firestore.
cp "$repo_root/apps/telemetry-watcher/bin/sidecar-lifecycle.sh" "$baked/sidecar-lifecycle.sh"
chmod +x "$baked/sidecar-lifecycle.sh"
BAKED_SIDECAR_LIFECYCLE="$baked/sidecar-lifecycle.sh"
printf '%s\n' '// fake baked telemetry sidecar' > "$baked/sidecar.cjs"

# A distinctive value (not a real secret) asserted absent from every place
# a leaked credential could land -- $workspace/.git/config and the fake
# git's recorded clone argv (fix round 1, review-critical #2).
export FAKE_TOKEN="fake-checkout-token-xyz789"

# A distinctive value (not a real secret) for the claude OAuth token file
# -- asserted present in the fake claude's own recorded env
# (CLAUDE_ENV_TOKEN_LOG) and absent from anywhere a `docker run`-style
# Config.Env leak would show up, mirroring FAKE_TOKEN's own discipline.
export FAKE_CLAUDE_OAUTH_TOKEN="fake-claude-oauth-token-abc123"

# --- Fake binary factory ----------------------------------------------------
# Installs curl/git/gh/provider fakes into "$1/bin". Every curl call in
# direct-runner.sh sends its bearer/url/timeouts via `--config -` (stdin),
# never `-H`/argv (to keep a bearer token out of `ps aux`/cmdline),
# so this fake curl parses url/data-binary out of that stdin config block
# instead of scanning argv for a bare "http*" token. Each scenario exports
# its own COMPLETE_LOG/GIT_CLONE_ARGV_LOG so scenarios never share state.
make_fake_bins() {
  bindir="$1"
  mkdir -p "$bindir"

  cat > "$bindir/curl" <<'FAKE'
#!/bin/bash
url=""
config_stdin=false
prev=""
for arg in "$@"; do
  if [ "$prev" = "--config" ] && [ "$arg" = "-" ]; then
    config_stdin=true
  fi
  case "$arg" in
    http*) url="$arg" ;;
  esac
  prev="$arg"
done

data_binary_file=""
if $config_stdin; then
  # Parse the two quoted fields here instead of starting sed for every call.
  # Keep the original lines for header and write-out checks below.
  config_body=""
  while IFS= read -r line || [[ -n "$line" ]]; do
    config_body+="$line"$'\n'
    if [[ $line =~ ^'url = "'(.*)'"'$ ]]; then
      url="${BASH_REMATCH[1]}"
    elif [[ $line =~ ^'data-binary = "@'(.*)'"'$ ]]; then
      data_binary_file="${BASH_REMATCH[1]}"
    fi
  done
  # Fails closed if a caller ever regresses and puts the raw token back in
  # the URL -- proves this for every call a scenario makes, not just the
  # one a scenario explicitly asserts on afterward.
  case "$url" in
    *"$FAKE_TOKEN"*)
      echo "fake curl: refusing to leak token via URL: $url" >&2
      exit 1
      ;;
  esac
fi

printf '%s\n' "${url##*/}" >> "$API_SEQUENCE_LOG"

case "$url" in
  */brief)
    if [ "${FAKE_BRIEF_FAIL:-}" = "1" ]; then
      echo "fake curl: simulated brief failure (expired/invalid run token)" >&2
      exit 22
    fi
    brief_pipeline=",\"pipeline\":\"${FAKE_PIPELINE:-claude}\""
    if [ "${FAKE_BRIEF_NO_PIPELINE:-}" = "1" ]; then
      brief_pipeline=''
    fi
    if [ -n "${FAKE_DRIVE:-}" ]; then brief_pipeline="$brief_pipeline,\"drive\":\"$FAKE_DRIVE\""; fi
    dependency_capability=''
    if [ "${FAKE_AGENT_DEPENDENCY_WAIT:-}" = 1 ]; then
      dependency_capability=',"agentDependencyWait":true'
    fi
    review_head_field=''
    if [ -n "${FAKE_REVIEW_HEAD:-}" ]; then
      review_head_field=",\"reviewHead\":\"$FAKE_REVIEW_HEAD\""
    fi
    if [ "${FAKE_ANCHOR:-work}" = "github" ]; then
      cat <<JSON
{"anchor":{"type":"github","repo":"octo/example","issue":42,"html_url":"https://github.test/octo/example/issues/42"},"work":{"spec":{"title":"GitHub work","description":"Work-projected body","pipeline":"${FAKE_PIPELINE:-claude}","target":{"repo":"octo/example"}}}$brief_pipeline$dependency_capability,"mode":"${FAKE_MODE:-implement}"$review_head_field,"reply":"${FAKE_REPLY:-}","runbook":"${FAKE_RUNBOOK:-}","context":"${FAKE_CONTEXT:-}","attemptId":"g1:octo/example#42/r1","generation":1,"intentId":"octo/example#42/r1"}
JSON
    elif [ "${FAKE_BRIEF_NO_RESUME:-}" = "1" ]; then
      cat <<JSON
{"id":"01DIRECTRUNNERTESTFIXTURE1","spec":{"title":"t","description":"d","pipeline":"${FAKE_PIPELINE:-claude}","target":{"repo":"octo/example"}${FAKE_SPEC_EXTRA:-}}$brief_pipeline,"mode":"${FAKE_MODE:-implement}","reply":"${FAKE_REPLY:-}","replyChannel":"${FAKE_REPLY_CHANNEL:-}","replyPrincipal":"${FAKE_REPLY_PRINCIPAL:-}","anchor":{"type":"work","id":"01DIRECTRUNNERTESTFIXTURE1","title":"t","body":"d","target_repo":"octo/example","html_url":"https://lcars.test/work/01DIRECTRUNNERTESTFIXTURE1"},"attemptId":"g1:work:01DIRECTRUNNERTESTFIXTURE1/r1","generation":1,"intentId":"work:01DIRECTRUNNERTESTFIXTURE1/r1"}
JSON
    else
      cat <<JSON
{"id":"01DIRECTRUNNERTESTFIXTURE1","spec":{"title":"t","description":"d","pipeline":"${FAKE_PIPELINE:-claude}","target":{"repo":"octo/example"}${FAKE_SPEC_EXTRA:-}}$brief_pipeline,"mode":"${FAKE_MODE:-implement}","reply":"${FAKE_REPLY:-}","replyChannel":"${FAKE_REPLY_CHANNEL:-}","replyPrincipal":"${FAKE_REPLY_PRINCIPAL:-}","anchor":{"type":"work","id":"01DIRECTRUNNERTESTFIXTURE1","title":"t","body":"d","target_repo":"octo/example","html_url":"https://lcars.test/work/01DIRECTRUNNERTESTFIXTURE1"},"attemptId":"g1:work:01DIRECTRUNNERTESTFIXTURE1/r1","generation":1,"intentId":"work:01DIRECTRUNNERTESTFIXTURE1/r1","resume":{"sessionId":"sess_1","transcriptGcsUri":"gs://bucket/runs/x/claude-code/sess_1.jsonl"}}
JSON
    fi
    ;;
  */checkout-token|*/reviewer-checkout-token)
    if [ "${FAKE_CHECKOUT_TOKEN_FAIL:-}" = "1" ]; then
      echo "fake curl: simulated checkout-token failure" >&2
      exit 22
    fi
    if [ -n "${FAKE_CHECKOUT_TOKEN_FAIL_COUNT:-}" ]; then
      failures=0
      [ ! -f "$CHECKOUT_TOKEN_REQUEST_LOG.failures" ] || failures=$(cat "$CHECKOUT_TOKEN_REQUEST_LOG.failures")
      if [ "$failures" -lt "$FAKE_CHECKOUT_TOKEN_FAIL_COUNT" ]; then
        echo $((failures + 1)) > "$CHECKOUT_TOKEN_REQUEST_LOG.failures"
        echo "fake curl: simulated transient checkout-token HTTP 500" >&2
        exit 22
      fi
    fi
    printf '%s\n' "${url##*/}" >> "$CHECKOUT_TOKEN_REQUEST_LOG.routes"
    token_attempt=1
    [ ! -f "$CHECKOUT_TOKEN_REQUEST_LOG" ] || token_attempt=$(( $(cat "$CHECKOUT_TOKEN_REQUEST_LOG") + 1 ))
    echo "$token_attempt" > "$CHECKOUT_TOKEN_REQUEST_LOG"
    checkout_token="$FAKE_TOKEN"
    [ "$token_attempt" -lt 2 ] || checkout_token="${FAKE_REFRESHED_TOKEN:-$FAKE_TOKEN}"
    expires_at="$(date -u -d "+${FAKE_CHECKOUT_TOKEN_TTL_SECONDS:-3600} seconds" +%Y-%m-%dT%H:%M:%SZ)"
    # agent-option:cross-repo (#1993): a scenario opts into the `grants`
    # array by exporting FAKE_CHECKOUT_GRANTS_JSON as a literal JSON array;
    # every other scenario leaves it unset, so `grants` is simply absent
    # from the response, exactly like a run without the label.
    if [[ "$url" = */reviewer-checkout-token ]]; then
      [ "${FAKE_REVIEWER_CHECKOUT:-}" = 1 ] && [ "${FAKE_CHECKOUT_ON_OLD_CONSOLE:-}" != 1 ] || exit 22
      jq -cn --arg token "$checkout_token" --arg expiresAt "$expires_at" '{$token,$expiresAt,reviewerLogin:"agent-lcars-reviewer[bot]"}'
    elif [ -n "${FAKE_CHECKOUT_IDENTITY_JSON:-}" ]; then
      echo "{\"token\":\"$checkout_token\",\"expiresAt\":null,\"refreshAt\":\"$expires_at\",\"identity\":$FAKE_CHECKOUT_IDENTITY_JSON}"
    elif [ -n "${FAKE_CHECKOUT_GRANTS_JSON:-}" ]; then
      echo "{\"token\":\"$checkout_token\",\"expiresAt\":\"$expires_at\",\"grants\":$FAKE_CHECKOUT_GRANTS_JSON}"
    else
      echo "{\"token\":\"$checkout_token\",\"expiresAt\":\"$expires_at\"}"
    fi
    ;;
  */codex-auth)
    if printf '%s\n' "$config_body" | grep -qF 'request = "PUT"'; then
      [ -n "$data_binary_file" ] && cat "$data_binary_file" >> "$CODEX_AUTH_PERSIST_LOG"
      [ "${FAKE_CODEX_PERSIST_FAIL:-0}" != 1 ] || exit 22
      if [ "$(grep -c '"generation"' "$CODEX_AUTH_PERSIST_LOG")" -le "${FAKE_CODEX_PERSIST_REFUSED_COUNT:-0}" ]; then
        printf '{"message":"%s","private":"private-body-must-not-be-logged"}\n409' "$FAKE_CODEX_PERSIST_REFUSAL"
        exit 0
      fi
      if [ -n "${FAKE_CODEX_PERSIST_ELAPSED:-}" ]; then
        read -r uptime _ < "$DIRECT_RUNNER_UPTIME_FILE"
        printf '%s.00 0.00\n' "$(( ${uptime%%.*} + FAKE_CODEX_PERSIST_ELAPSED ))" > "$DIRECT_RUNNER_UPTIME_FILE"
      fi
      printf '{"status":"updated"}\n200'
    else
      attempt=1
      [ ! -f "$CODEX_AUTH_REQUEST_LOG" ] || attempt=$(( $(cat "$CODEX_AUTH_REQUEST_LOG") + 1 ))
      echo "$attempt" > "$CODEX_AUTH_REQUEST_LOG"
      if [ "${FAKE_CODEX_AUTH_TRANSPORT_FAIL:-0}" = 1 ]; then exit 7; fi
      status="${FAKE_CODEX_AUTH_STATUS:-200}"
      if [ "$attempt" -le "${FAKE_CODEX_AUTH_BUSY_COUNT:-0}" ]; then status=409; fi
      if [ "$status" != 200 ]; then
        printf '{"error":"private-body-must-not-be-logged"}\n%s' "$status"
        exit 0
      fi
      auth='{"tokens":{"access":"old"}}'
      auth_b64="$(printf '%s' "$auth" | base64 -w0)"
      auth_sha="$(printf '%s' "$auth" | sha256sum | awk '{print $1}')"
      printf '{"authBase64":"%s","generation":"7","sha256":"%s"}\n200' "$auth_b64" "$auth_sha"
    fi
    ;;
  */heartbeat)
    echo heartbeat >> "$HEARTBEAT_LOG"
    if [[ "$config_body" == *sessionRestore* ]]; then
      printf '%s\n' "$config_body" | sed -n 's/^data = "\(.*\)"$/\1/p' | tr -d '\\' >> "$HEARTBEAT_LOG.restore"
    fi
    if grep -q '^write-out = ' <<<"$config_body"; then
      [ "${FAKE_STARTUP_TRANSPORT_FAIL:-}" != 1 ] || exit 7
      # The existing {runId, expiresAt} response is the compatibility surface;
      # a legacy Console with that acknowledged route remains supported.
      startup_body='{"runId":"work:01DIRECTRUNNERTESTFIXTURE1/r1","expiresAt":"2026-08-27T01:00:00.000Z"}'
      if [ "${FAKE_REVIEWER_CHECKOUT:-}" = 1 ] &&
        grep -qxF 'header = "X-LCARS-Reviewer-Checkout: v2"' <<< "$config_body"; then
        grep -qxF 'header = "X-LCARS-Reviewer-Checkout: v2"' <<< "$config_body" &&
          touch "$RUNNER_TEMP/reviewer-checkout-v2" || true
        startup_body="$(jq -c '. + {reviewerLogin:"agent-lcars-reviewer[bot]"}' <<< "$startup_body")"
      fi
      printf '%s\n%s' "${FAKE_STARTUP_BODY-$startup_body}" "${FAKE_STARTUP_STATUS:-200}"
    else
      [ "${FAKE_HEARTBEAT_FAIL:-}" != 1 ] || exit 22
      if [ "${FAKE_HEARTBEAT_REVIEW_SUPERSEDED:-}" = 1 ]; then
        echo '{"runId":"work:01DIRECTRUNNERTESTFIXTURE1/r1","expiresAt":"2026-08-27T01:00:00.000Z","reviewSuperseded":true}'
        exit 0
      fi
      echo '{"runId":"work:01DIRECTRUNNERTESTFIXTURE1/r1","expiresAt":"2026-08-27T01:00:00.000Z"}'
    fi
    ;;
  */complete)
    {
      echo "URL=$url"
      [ -n "$data_binary_file" ] && cat "$data_binary_file"
    } >> "$COMPLETE_LOG"
    case "$FIXTURE_SCENARIO" in
      completion-delivery-refused)
        printf '{"runId":"%s","state":"ready-delivery-refused","private":"fixture-private-response"}\n200' "$LCARS_RUN_ID"
        ;;
      completion-evidence-unavailable)
        if grep -q '^write-out = ' <<<"$config_body"; then
          printf '\n503'
          exit 22
        fi
        ;;
      *)
        printf '{"runId":"%s","state":"finished"}\n200' "$LCARS_RUN_ID"
        ;;
    esac
    ;;
  *)
    echo "fake curl: unhandled URL $url" >&2
    exit 1
    ;;
esac
FAKE
  chmod +x "$bindir/curl"

  # `clone`/`config` are matched anywhere in argv, not at $1, because
  # direct-runner.sh's clone now runs as `git -c http.extraheader=... clone
  # ...` (fix round 1 #2) -- `$1` would be `-c`, not `clone`, under simpler
  # positional matching.
  cat > "$bindir/git" <<'FAKE'
#!/usr/bin/env bash
is_clone=false
is_config=false
for arg in "$@"; do
  case "$arg" in
    clone) is_clone=true ;;
    config) is_config=true ;;
  esac
done
if $is_clone; then
  printf '%s\n' "$*" >> "$GIT_CLONE_ARGV_LOG"
  target="${@: -1}"
  mkdir -p "$target/.git"
elif $is_config; then
  printf '%s\n' "$*" >> ".git/config"
  if [ "${1:-}" = config ] && [ "${2:-}" = --local ] &&
    [ "${3:-}" = credential.helper ] && [ "$#" -eq 4 ] &&
    [ -z "${4:-}" ]; then
    touch ".git/local-helper-chain-reset"
  fi
elif [[ " $* " == *" fetch "* || " $* " == *" checkout "* ]]; then
  printf '%s\n' "$*" >> "$RUNNER_TEMP/git-review-head.log"
  [ "${FAKE_GIT_FETCH_FAIL:-}" != 1 ] || [[ " $* " != *" fetch "* ]] || exit 1
elif [[ " $* " == *" push "* ]]; then
  if [ -n "${FAKE_GLOBAL_GIT_TOKEN:-}" ] &&
    [ ! -f ".git/local-helper-chain-reset" ]; then
    printf '%s' "$FAKE_GLOBAL_GIT_TOKEN" > "$GIT_PUSH_TOKEN_LOG"
  else
    printf 'protocol=https\nhost=github.com\npath=octo/example.git\n\n' |
      "$RUNNER_TEMP/github-credentials/bin/git-credential-lcars" get |
      sed -n 's/^password=//p' > "$GIT_PUSH_TOKEN_LOG"
  fi
fi
exit 0
FAKE
  chmod +x "$bindir/git"

  cat > "$bindir/gh" <<'FAKE'
#!/usr/bin/env bash
printf '%s' "${GH_TOKEN:-}" > "$GH_INVOCATION_TOKEN_LOG"
if [[ "$*" == *"--slurp"* ]]; then
  if [[ "$*" == *"pulls?state=all"* ]]; then
    [ "${FAKE_GH_LOOKUP_FAIL:-}" != 1 ] || exit 1
    match=1
    if [ -n "${FAKE_GH_MATCH_AFTER_WORKER_RUNS:-}" ]; then
      [ -f "${WORKER_RUN_COUNT_FILE:-/nonexistent}" ] && [ "$(cat "$WORKER_RUN_COUNT_FILE")" -ge "$FAKE_GH_MATCH_AFTER_WORKER_RUNS" ] || match=0
    elif [ -n "${FAKE_GH_MATCH_AFTER_OPENCODE_RUNS:-}" ]; then
      [ -f "${OPENCODE_RUN_COUNT_FILE:-/nonexistent}" ] && [ "$(cat "$OPENCODE_RUN_COUNT_FILE")" -ge "$FAKE_GH_MATCH_AFTER_OPENCODE_RUNS" ] || match=0
    elif [ "${FAKE_GH_NO_MATCH:-}" = 1 ]; then match=0; fi
    if [ "$match" = 1 ]; then
      jq -cn --arg marker "<!-- attempt-claim:${ATTEMPT_ID} -->" '[[{number:12,user:{type:"Bot"},body:$marker}]]'
    else echo '[[]]'; fi
  elif [[ "$*" == *"issues/42/comments"* ]]; then
    if [ "${FAKE_GH_MARKER_COMMENT:-}" = 1 ]; then
      body="<!-- attempt-claim:${ATTEMPT_ID} -->"
      [ "${FAKE_GH_MARKER_PARK:-}" != 1 ] || body="$body <!-- agent-result:v1:park -->"
      [ "${FAKE_GH_MARKER_NO_OP:-}" != 1 ] || body="$body <!-- agent-result:v1:no-op -->"
      jq -cn --arg body "$body" '[[{id:99,user:{type:"Bot"},body:$body,html_url:"https://github.com/octo/example/issues/42#issuecomment-99"}]]'
    else echo '[[]]'; fi
  elif [[ "$*" == *"pulls/42/reviews"* ]]; then
    if [ "${FAKE_GH_MARKER_REVIEW:-}" = 1 ]; then
      review_login="${FAKE_GH_REVIEW_LOGIN:-agent-lcars[bot]}"
      if [ -z "${FAKE_GH_REVIEW_LOGIN:-}" ] && [ "${FAKE_REVIEWER_CHECKOUT:-}" = 1 ]; then
        review_login='agent-lcars-reviewer[bot]'
      fi
      jq -cn --arg marker "<!-- attempt-claim:${ATTEMPT_ID} -->" --arg login "$review_login" \
        '[[{id:100,state:"APPROVED",user:{type:"Bot",login:$login},body:$marker,html_url:"https://github.com/octo/example/pull/42#pullrequestreview-100"}]]'
    else echo '[[]]'; fi
  else exit 1; fi
  exit 0
fi
if [[ "$*" == *"pulls?state=all"* ]]; then
  if [ "${FAKE_GH_LOOKUP_FAIL:-}" = 1 ]; then
    exit 1
  elif [ -n "${FAKE_GH_MATCH_AFTER_WORKER_RUNS:-}" ] &&
    [ -f "${WORKER_RUN_COUNT_FILE:-/nonexistent}" ] &&
    [ "$(cat "$WORKER_RUN_COUNT_FILE")" -ge "$FAKE_GH_MATCH_AFTER_WORKER_RUNS" ]; then
    echo '12'
  elif [ -n "${FAKE_GH_MATCH_AFTER_OPENCODE_RUNS:-}" ] &&
    [ -f "${OPENCODE_RUN_COUNT_FILE:-/nonexistent}" ] &&
    [ "$(cat "$OPENCODE_RUN_COUNT_FILE")" -ge "$FAKE_GH_MATCH_AFTER_OPENCODE_RUNS" ]; then
    echo '12'
  elif [ "${FAKE_GH_NO_MATCH:-}" = "1" ]; then
    echo ""
  else
    echo '12'
  fi
  exit 0
fi
if [[ "$*" == *"issues/42/comments"* ]]; then
  if [ "${FAKE_GH_MARKER_COMMENT:-}" = "1" ]; then
    if [[ "$*" == *"--jq"* ]]; then
      case "$*" in
        *'agent-result:v1:park'*)
          [ "${FAKE_GH_MARKER_PARK:-}" = "1" ] && echo '99'
          ;;
        *'agent-result:v1:no-op'*)
          [ "${FAKE_GH_MARKER_NO_OP:-}" = "1" ] && echo '99'
          ;;
        *) echo '99' ;;
      esac
    else
      printf '[{"user":{"type":"Bot"},"body":"<!-- attempt-claim:%s -->"}]\n' "$ATTEMPT_ID"
    fi
  else
    if [[ "$*" == *"--jq"* ]]; then
      echo ''
    else
      echo '[]'
    fi
  fi
  exit 0
fi
if [[ "$*" == *"pulls/42/reviews"* ]]; then
  if [ "${FAKE_GH_MARKER_REVIEW:-}" = "1" ]; then
    if [[ "$*" == *"--jq"* ]]; then
      echo '100'
    else
      printf '[{"user":{"type":"Bot"},"body":"<!-- attempt-claim:%s -->"}]\n' "$ATTEMPT_ID"
    fi
  else
    if [[ "$*" == *"--jq"* ]]; then
      echo ''
    else
      echo '[]'
    fi
  fi
  exit 0
fi
if [[ "$*" == *"issues/42"* ]]; then
  if [ "${FAKE_GITHUB_PR:-}" = "1" ]; then
    echo '{"number":42,"title":"GitHub anchor","body":"Anchor body","html_url":"https://github.test/octo/example/pull/42","state":"open","labels":[],"assignees":[],"pull_request":{}}'
  else
    echo '{"number":42,"title":"GitHub anchor","body":"Anchor body","html_url":"https://github.test/octo/example/issues/42","state":"open","labels":[],"assignees":[]}'
  fi
  exit 0
fi
echo '[]'
FAKE
  chmod +x "$bindir/gh"

  # Records its argv (including any --resume flag) to $CLAUDE_ARGS_LOG, then
  # ignores every flag, including the real --dangerously-skip-permissions/
  # --allowedTools/--disallowedTools direct-runner.sh passes. Also records
  # its own CLAUDE_CODE_OAUTH_TOKEN env value to $CLAUDE_ENV_TOKEN_LOG --
  # `claude` reads that credential straight from its process environment
  # (no flag carries it), so this is the only way to prove direct-runner.sh
  # actually exported it before invoking `claude`, and to prove it never
  # showed up as a `docker run`-style Config.Env entry the queue-executor
  # side already pins in queue_executor_test.go.
  cat > "$bindir/claude" <<'FAKE'
#!/usr/bin/env bash
echo "$@" >> "$CLAUDE_ARGS_LOG"
run_count=1
if [ -f "$WORKER_RUN_COUNT_FILE" ]; then run_count=$(( $(cat "$WORKER_RUN_COUNT_FILE") + 1 )); fi
echo "$run_count" > "$WORKER_RUN_COUNT_FILE"
python3 "$FIXTURE_TIMING_HELPER" workload "${FAKE_WORKER_SLEEP:-}" || exit $?
if [ -n "${FAKE_WORKER_ELAPSED:-}" ]; then
  read -r uptime _ < "$DIRECT_RUNNER_UPTIME_FILE"
  printf '%s.00 0.00\n' "$(( ${uptime%%.*} + FAKE_WORKER_ELAPSED ))" > "$DIRECT_RUNNER_UPTIME_FILE"
fi
if [ -n "${FAKE_AGENT_DEPENDENCY_WAIT:-}" ]; then
  printf '%s\n<!-- attempt-claim:%s -->\n' '01J5Z3K9QX8F0N2B4V6C8D1E4J' "$ATTEMPT_ID" > "$AGENT_DEPENDENCY_OUTCOME_FILE"
fi
if [ -n "${FAKE_NATIVE_OUTCOME:-}" ]; then
  printf '<!-- agent-result:v1:%s:%s -->\n<!-- attempt-claim:%s -->\n' \
    "$FAKE_NATIVE_OUTCOME" "$ATTEMPT_ID" "$ATTEMPT_ID" > "$NATIVE_WORK_OUTCOME_FILE"
fi
printf '%s' "${CLAUDE_CODE_OAUTH_TOKEN:-}|${GITHUB_TOKEN:-}${GH_TOKEN:-}" > "$CLAUDE_ENV_TOKEN_LOG"
if [ -n "${FAKE_CREDENTIAL_USE_AFTER_SLEEP:-}" ]; then
  python3 "$FIXTURE_TIMING_HELPER" workload "$FAKE_CREDENTIAL_USE_AFTER_SLEEP" || exit $?
  git push
  gh api repos/octo/example
fi
# Opt-in: most scenarios don't care what claude "said", only what it was
# asked and how it exited. Set to exercise direct-runner.sh's final-message
# capture (`--print` piped through `tee`).
# A driven round speaks stream-json: the prompt arrives on stdin.
if [[ "$*" == *"--input-format stream-json"* ]]; then
  read -r prompt
  jq -r .message.content <<<"$prompt" >> "$CLAUDE_ARGS_LOG"
  # Holds from the numbered round on.
  if [ -n "${FAKE_CLAUDE_HOLD:-}" ] && [ "$run_count" -ge "$FAKE_CLAUDE_HOLD" ]; then
    echo 'fake claude is holding its turn' >&2
    read -r request
    jq -e '.request.subtype == "interrupt"' <<<"$request" >/dev/null || exit 9
    echo 'fake claude read the interrupt' >&2
    echo '{"type":"result","subtype":"error_during_execution","is_error":true,"errors":["interrupted"]}'
    exit 1
  fi
  if [ -n "${FAKE_LIMIT_RECORDINGS:-}" ]; then
    cat "$FAKE_LIMIT_RECORDINGS/claude-stream-json.jsonl"
    exit 1
  fi
  jq -nc --arg text "${FAKE_CLAUDE_STDOUT:-}" --argjson failed "${FAKE_CLAUDE_FAILED:-false}" \
    '{type: "result", subtype: "success", is_error: $failed, result: $text}'
  exit "${FAKE_WORKER_EXIT:-0}"
fi
if [ -n "${FAKE_CLAUDE_STDOUT:-}" ]; then
  printf '%s' "$FAKE_CLAUDE_STDOUT"
fi
exit "${FAKE_WORKER_EXIT:-0}"
FAKE
  chmod +x "$bindir/claude"

  # Antigravity: FAKE_AGY_STDERR is written to the CLI's own stderr, exactly
  # where the real CLI prints its `AGY_ERROR: {json}` provider stop record.
  # `agy acp`, over the fake `agy -p` below in the same way as the fake Codex
  # app-server. The real one reports a provider stop as text, not on stderr.
  cat > "$bindir/agy-acp.mjs" <<'FAKE'
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
const send = (record) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...record })}\n`);
const recordings = process.env.FAKE_LIMIT_RECORDINGS;
const fresh = '33333333-3333-4333-8333-333333333333';
let effort = [];
let held;
createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method, params } = JSON.parse(line);
  if (method === 'session/cancel') return send({ id: held, result: { stopReason: 'cancelled' } });
  if (method === 'session/set_model') effort = ['--effort', params.modelId.split('-').at(-1)];
  if (method !== 'session/prompt') return send({ id, result: { sessionId: fresh, models: { currentModelId: 'gemini-test-high' } } });
  if (process.env.FAKE_AGY_HOLD) {
    held = id;
    return console.error('fake agy is holding its turn');
  }
  const { sessionId } = params;
  if (recordings) {
    for (const line of readFileSync(`${recordings}/agy-acp.jsonl`, 'utf8').trim().split('\n')) {
      const record = JSON.parse(line);
      send(record.method ? { ...record, params: { ...record.params, sessionId } } : { ...record, id });
    }
    return;
  }
  const update = (data) => send({ method: 'session/update', params: { sessionId, update: data } });
  const say = (text) => update({ sessionUpdate: 'agent_message_chunk', messageId: 'step-1', content: { type: 'text', text } });
  const child = spawn(process.argv[2], [...effort, '--conversation', sessionId, '-p', params.prompt[0].text], { stdio: ['ignore', 'pipe', 'inherit'] });
  let text = '';
  child.stdout.on('data', (data) => (text += data));
  child.on('close', () => {
    if (text) {
      say(text);
      update({ sessionUpdate: 'usage_update', _meta: { antigravity: { turnUsage: {} } } });
    }
    if (process.env.FAKE_AGY_REFUSED) say(`\n⚠ ${process.env.FAKE_AGY_REFUSED}\n`);
    send({ id, result: { stopReason: 'end_turn' } });
  });
}).on('close', () => process.exit(0));
FAKE
  cat > "$bindir/agy" <<'FAKE'
#!/usr/bin/env bash
if [ "${1:-}" = acp ]; then
  echo "$@" >> "$AGY_ARGS_LOG"
  exec "$REAL_NODE" "${BASH_SOURCE[0]%/*}/agy-acp.mjs" "$0"
fi
echo "$@" >> "$AGY_ARGS_LOG"
run_count=1
if [ -f "$WORKER_RUN_COUNT_FILE" ]; then run_count=$(( $(cat "$WORKER_RUN_COUNT_FILE") + 1 )); fi
echo "$run_count" > "$WORKER_RUN_COUNT_FILE"
python3 "$FIXTURE_TIMING_HELPER" workload "${FAKE_WORKER_SLEEP:-}" || exit $?
if [ -n "${FAKE_WORKER_ELAPSED:-}" ]; then
  read -r uptime _ < "$DIRECT_RUNNER_UPTIME_FILE"
  printf '%s.00 0.00\n' "$(( ${uptime%%.*} + FAKE_WORKER_ELAPSED ))" > "$DIRECT_RUNNER_UPTIME_FILE"
fi
if [ "${FAKE_AGY_REVIEW_CHILDREN:-}" = 1 ] && [ "$run_count" -eq 1 ]; then
  parent=11111111-1111-4111-8111-111111111111
  brain="$HOME/.gemini/antigravity-cli/brain"
  for index in 0 1 2 3 4; do
    id="22222222-2222-4222-8222-22222222222$index"
    [ "$index" -ne 0 ] || id="$parent"
    mkdir -p "$brain/$id/.system_generated/logs"
    if [ "$index" -eq 0 ]; then
      printf '%s\n' '{"source":"USER_EXPLICIT","type":"USER_INPUT","status":"DONE"}' > "$brain/$id/.system_generated/logs/transcript.jsonl"
    else
      printf '%s\n' '{"source":"SYSTEM","type":"SYSTEM_MESSAGE","status":"DONE"}' > "$brain/$id/.system_generated/logs/transcript.jsonl"
    fi
  done
  if [ "${FAKE_AGY_AMBIGUOUS_PARENT:-}" = 1 ]; then
    cp "$brain/$parent/.system_generated/logs/transcript.jsonl" "$brain/22222222-2222-4222-8222-222222222221/.system_generated/logs/transcript.jsonl"
  elif [ "${FAKE_AGY_MALFORMED_PARENT:-}" = 1 ]; then
    printf 'invalid native JSON\n' > "$brain/$parent/.system_generated/logs/transcript.jsonl"
  fi
fi
if [ -n "${FAKE_AGY_STDERR:-}" ]; then
  printf '%s\n' "$FAKE_AGY_STDERR" >&2
fi
if [ -n "${FAKE_AGY_STDOUT:-}" ]; then
  printf '%s' "$FAKE_AGY_STDOUT"
fi
exit "${FAKE_WORKER_EXIT:-0}"
FAKE
  chmod +x "$bindir/agy"
  # `pi --mode rpc`, over the fake `pi --print` below.
  cat > "$bindir/pi-rpc.mjs" <<'FAKE'
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
const send = (record) => process.stdout.write(`${JSON.stringify(record)}\n`);
const recordings = process.env.FAKE_LIMIT_RECORDINGS;
const [pi, ...args] = process.argv.slice(2);
const settle = (stopReason, text = '') => {
  send({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text }], stopReason, errorMessage: 'fake pi failed' } });
  send({ type: 'agent_settled' });
};
createInterface({ input: process.stdin }).on('line', (line) => {
  const { type, message } = JSON.parse(line);
  if (type === 'abort') settle('aborted');
  if (type !== 'prompt') return;
  if (process.env.FAKE_PI_HOLD) return console.error('fake pi is holding its turn');
  const child = spawn(pi, [...args.slice(0, args.indexOf('--mode')), '--print', '--', message], { stdio: ['ignore', 'pipe', 'inherit'] });
  let text = '';
  child.stdout.on('data', (data) => (text += data));
  child.on('close', (code) => {
    if (recordings) process.stdout.write(readFileSync(`${recordings}/pi-rpc.jsonl`, 'utf8'));
    else settle(code === 0 ? 'stop' : 'error', text);
  });
}).on('close', () => process.exit(0));
FAKE
  cat > "$bindir/pi" <<'FAKE'
#!/usr/bin/env bash
set -eu
if [[ "$*" == *" --mode rpc" ]]; then
  echo driven > "$HOME/pi-driven"
  exec "$REAL_NODE" "${BASH_SOURCE[0]%/*}/pi-rpc.mjs" "$0" "$@"
fi
test -s "$PI_CODING_AGENT_DIR/models.json"
test -d "$PI_CODING_AGENT_SESSION_DIR"
[[ "$*" == *"--no-approve --no-mcp --provider homelab --model default --thinking medium "* ]]
[[ "$*" == *"--skill $HOME/.claude/plugins/marketplaces/egm/skills "* ]]
if [[ "$*" == *"--session-id "* ]]; then
  args="$*"
  session_id="${args#*--session-id }"
  session_id="${session_id%% *}"
  [ -n "$session_id" ]
  [ "$FIXTURE_SCENARIO" != pi-mismatch ] || session_id=wrong
  jq -cn --arg id "$session_id" --arg cwd "$PWD" '{type:"session",id:$id,cwd:$cwd}' > "$PI_CODING_AGENT_SESSION_DIR/round.jsonl"
  echo 1 > "$WORKER_RUN_COUNT_FILE"
else
  [[ "$*" == *"--session $PI_CODING_AGENT_SESSION_DIR/round.jsonl --print -- "* ]]
  echo 2 > "$WORKER_RUN_COUNT_FILE"
fi
[[ "$*" != *"fake-opencode-llm-key"* ]]
if [ -n "${FAKE_LIMIT_RECORDINGS:-}" ]; then
  cp "$FAKE_LIMIT_RECORDINGS/litellm-backend-failures" "$RUNNER_TEMP/opencode-proxy/backend-failures"
  cat "$FAKE_LIMIT_RECORDINGS/pi-print.stderr" >&2
  exit 1
fi
printf '%s\n' 'pi final message'
FAKE
  chmod +x "$bindir/pi"

  # `codex app-server`: runs the fake `codex exec` below for its one turn and
  # reports that run's events through the app-server protocol, so a driven
  # scenario uses the same fixtures as a one-shot one.
  cat > "$bindir/codex-app-server.mjs" <<'FAKE'
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { createInterface } from 'node:readline';
const send = (record) => process.stdout.write(`${JSON.stringify(record)}\n`);
const recorded = process.env.FAKE_LIMIT_RECORDINGS
  ? readFileSync(`${process.env.FAKE_LIMIT_RECORDINGS}/codex-app-server.jsonl`, 'utf8').trim().split('\n').map((line) => JSON.parse(line))
  : undefined;
const threadId = recorded?.[0].params.threadId ?? 'thread-codex-fixture';
let resumed = [];
const completed = (status, error = null) =>
  send({ method: 'turn/completed', params: { threadId, turn: { id: 'turn-1', status, error } } });
createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method, params } = JSON.parse(line);
  if (method === 'thread/resume') resumed = ['resume', params.threadId];
  if (id !== undefined) send({ id, result: method.startsWith('thread/') ? { thread: { id: threadId } } : {} });
  if (method === 'turn/interrupt') return completed('interrupted');
  if (method !== 'turn/start') return;
  if (recorded) return recorded.forEach(send);
  send({ method: 'turn/started', params: { threadId, turn: { id: 'turn-1' } } });
  if (process.env.FAKE_CODEX_HOLD) {
    if (process.env.FAKE_CODEX_BURNED) send({ method: 'error', params: { threadId, turnId: 'turn-1', willRetry: false, error: { message: 'refresh token was already used' } } });
    return console.error('fake codex is holding its turn');
  }
  const last = `${process.env.RUNNER_TEMP}/fake-app-server-message`;
  rmSync(last, { force: true });
  const child = spawn(process.argv[2], ['exec', ...resumed, '--output-last-message', last, params.input[0].text], { stdio: ['ignore', 'pipe', 'inherit'] });
  let failed;
  const events = createInterface({ input: child.stdout }).on('line', (event) => {
    const { type, message, error } = JSON.parse(event);
    if (type === 'error') send({ method: 'error', params: { threadId, turnId: 'turn-1', willRetry: false, error: { message } } });
    if (type === 'turn.failed') failed = error;
  });
  let code;
  let ended = 0;
  const finish = () => {
    if (++ended < 2) return;
    if (existsSync(last)) send({ method: 'item/completed', params: { threadId, item: { type: 'agentMessage', text: readFileSync(last, 'utf8') } } });
    completed(code === 0 ? 'completed' : 'failed', failed ?? null);
  };
  child.on('exit', (status) => { code = status; finish(); });
  events.on('close', finish);
}).on('close', () => process.exit(0));
FAKE
  cat > "$bindir/codex" <<'FAKE'
#!/usr/bin/env bash
if [ "${1:-}" = "login" ] && [ "${2:-}" = "status" ]; then
  printf '%s' "${TZ:-}" > "$CODEX_LOGIN_TZ_LOG"
  exit 0
fi
echo "$@" >> "$CODEX_ARGS_LOG"
if [[ " $* " == *" app-server "* ]]; then exec "$REAL_NODE" "${BASH_SOURCE[0]%/*}/codex-app-server.mjs" "$0"; fi
printf '%s' "${TZ:-}" > "$CODEX_TZ_LOG"
run_count=1
if [ -f "$WORKER_RUN_COUNT_FILE" ]; then run_count=$(( $(cat "$WORKER_RUN_COUNT_FILE") + 1 )); fi
echo "$run_count" > "$WORKER_RUN_COUNT_FILE"
python3 "$FIXTURE_TIMING_HELPER" workload "${FAKE_WORKER_SLEEP:-}" || exit $?
if [ -n "${FAKE_WORKER_ELAPSED:-}" ]; then
  read -r uptime _ < "$DIRECT_RUNNER_UPTIME_FILE"
  printf '%s.00 0.00\n' "$(( ${uptime%%.*} + FAKE_WORKER_ELAPSED ))" > "$DIRECT_RUNNER_UPTIME_FILE"
fi
if [ "${FAKE_WORKER_NO_THREAD:-}" != 1 ]; then echo '{"type":"thread.started","thread_id":"thread-codex-fixture"}'; fi
if [ "${FAKE_WORKER_ERROR_EVENT:-}" = 1 ]; then echo '{"type":"error","message":"provider execution failed"}'; fi
printf '%s' "${GITHUB_TOKEN:-}${GH_TOKEN:-}" > "$CODEX_ENV_LOG"
# Real codex writes the final message to the file named by
# --output-last-message, not to stdout -- opt-in, mirroring the fake
# claude's own FAKE_CLAUDE_STDOUT convention.
# FAKE_CODEX_LAST_MESSAGE_FILE supplies a message too long for one
# environment string (the kernel bounds each at 128 KiB).
if [ -n "${FAKE_CODEX_LAST_MESSAGE:-}${FAKE_CODEX_LAST_MESSAGE_FILE:-}" ]; then
  prev=''
  for arg in "$@"; do
    if [ "$prev" = "--output-last-message" ]; then
      if [ -n "${FAKE_CODEX_LAST_MESSAGE_FILE:-}" ]; then
        cp "$FAKE_CODEX_LAST_MESSAGE_FILE" "$arg"
      else
        printf '%s' "$FAKE_CODEX_LAST_MESSAGE" > "$arg"
      fi
      break
    fi
    prev="$arg"
  done
fi
if [ -n "${FAKE_NATIVE_OUTCOME:-}" ]; then
  [ -n "${ATTEMPT_ID:-}" ] || exit 2
  [ -n "${NATIVE_WORK_OUTCOME_FILE:-}" ] || exit 2
  printf '<!-- agent-result:v1:%s:%s -->\n<!-- attempt-claim:%s -->\n' \
    "$FAKE_NATIVE_OUTCOME" "$ATTEMPT_ID" "$ATTEMPT_ID" > "$NATIVE_WORK_OUTCOME_FILE"
  if [ -n "${FAKE_REPORT_BODY:-}" ]; then
    printf '%s' "${FAKE_REPORT_BODY//@ATTEMPT@/$ATTEMPT_ID}" >> "$NATIVE_WORK_OUTCOME_FILE"
  fi
fi
if [ "$FIXTURE_SCENARIO" = codex-native-park ]; then
  # Inspect the live home before the runner removes it during finalization.
  for file in plugins/cache/fixture .tmp/marketplaces/fixture config.toml hooks.json; do
    if [[ -s "$CODEX_HOME/$file" ]]; then
      if [[ "$CODEX_HOME/$file" -ef "$HOME/.codex/$file" ]]; then
        echo "shared $file"
      else
        echo "private $file"
      fi
    fi
  done > "$CODEX_SESSIONS_DIR_LOG.seed"
fi
printf '%s' "$CODEX_HOME/sessions" > "$CODEX_SESSIONS_DIR_LOG"
mkdir -p "$CODEX_HOME/sessions/2026/08/28"
printf '%s\n' '{"type":"session_meta","payload":{"id":"sess-codex-test"}}' > "$CODEX_HOME/sessions/2026/08/28/sess-codex-test.jsonl"
printf '%s' '{"tokens":{"access":"rotated"}}' > "$CODEX_HOME/auth.json"
if [ -n "${FAKE_CODEX_HOLD:-}" ]; then
  echo 'fake codex is holding its turn' >&2
  exec sleep 60
fi
if [ "${FAKE_CODEX_BURNED:-}" = "1" ]; then
  echo '{"type":"turn.failed","error":{"message":"refresh token was already used"}}'
  exit 1
fi
if [ "${FAKE_CODEX_STDERR_BURNED:-}" = "1" ]; then
  echo 'Your access token could not be refreshed' >&2
  echo '{"type":"turn.failed","error":{"message":"authentication failed"}}'
  exit 1
fi
if [ "${FAKE_CODEX_FALSE_POSITIVE:-}" = "1" ]; then
  echo '{"type":"item.completed","item":{"id":"item_1","type":"agent_message","text":"refresh token was already used"}}'
fi
# The exact retained shape from the failed attempt in issue #2537: completed
# work items, then a structured provider stop, with no final message written.
if [ "${FAKE_CODEX_CAPACITY:-}" = "1" ]; then
  echo '{"type":"item.completed","item":{"id":"item_31","type":"agent_message","text":"kept the focused edit scoped"}}'
  echo '{"type":"error","message":"Selected model is at capacity. Please try a different model."}'
  echo '{"type":"turn.failed","error":{"message":"Selected model is at capacity. Please try a different model."}}'
  exit 1
fi
# Verbatim from an exhausted Codex account (agent-lcars#3278/r1): the CLI
# prints its banner on stderr, with a typographic apostrophe, before any
# JSON failure event, then exits 1.
if [ "${FAKE_CODEX_STDERR_USAGE_LIMIT:-}" = "1" ]; then
  echo 'You’ve hit your usage limit. Visit https://chatgpt.com/settings/usage to purchase more credits or try again at Nov 11th, 2026 6:48 AM.' >&2
  echo 'Reading additional input from stdin...' >&2
  exit 1
fi
if [ "${FAKE_CODEX_USAGE_LIMIT_EVENT:-}" = "1" ]; then
  echo '{"type":"error","message":"You’ve hit your usage limit. Visit https://chatgpt.com/settings/usage to purchase more credits or try again at Nov 11th, 2026 6:48 AM."}'
  echo '{"type":"turn.failed","error":{"message":"You’ve hit your usage limit. Visit https://chatgpt.com/settings/usage to purchase more credits or try again at Nov 11th, 2026 6:48 AM."}}'
  exit 1
fi
if [ "${FAKE_CODEX_SAME_DAY_USAGE_LIMIT:-}" = "1" ]; then
  echo '{"type":"error","message":"You’ve hit your usage limit. Upgrade to Plus to continue using Codex (https://chatgpt.com/explore/plus), or try again at 6:48 AM."}'
  echo '{"type":"turn.failed","error":{"message":"You’ve hit your usage limit. Upgrade to Plus to continue using Codex (https://chatgpt.com/explore/plus), or try again at 6:48 AM."}}'
  exit 1
fi
if [ -n "${FAKE_CODEX_USAGE_LIMIT_ON_ROUND:-}" ] && [ "$run_count" -eq "$FAKE_CODEX_USAGE_LIMIT_ON_ROUND" ]; then
  echo '{"type":"error","message":"You’ve hit your usage limit. Visit https://chatgpt.com/settings/usage to purchase more credits or try again at Nov 11th, 2026 6:48 AM."}'
  echo '{"type":"turn.failed","error":{"message":"You’ve hit your usage limit. Visit https://chatgpt.com/settings/usage to purchase more credits or try again at Nov 11th, 2026 6:48 AM."}}'
  exit 1
fi
if [ -n "${FAKE_CODEX_EVENTS_FILE:-}" ]; then
  cat "$FAKE_CODEX_EVENTS_FILE"
  exit 1
fi
if [ "${FAKE_CODEX_STDERR_LIMIT_PROSE:-}" = "1" ]; then
  echo 'warning: a tool said You’ve hit your usage limit' >&2
  exit 1
fi
if [ "${FAKE_CODEX_CAPACITY_IN_TOOL_OUTPUT:-}" = "1" ]; then
  echo '{"type":"item.completed","item":{"id":"item_31","type":"command_output","output":"Selected model is at capacity. Please try a different model."}}'
  exit 1
fi
echo '{"type":"turn.completed"}'
exit "${FAKE_WORKER_EXIT:-0}"
FAKE
  chmod +x "$bindir/codex"

# `opencode serve --stdio`, over the fake `opencode run` below in the same way
# as the fake Codex app-server.
cat > "$bindir/opencode-serve.mjs" <<'FAKE'
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
const sessionID = 'ses_new_1';
let events;
let model;
const send = (type, data) => events.write(`data: ${JSON.stringify({ type, data })}\n\n`);
const run = (session, text) => {
  send('session.execution.started', { sessionID: session });
  if (process.env.FAKE_OPENCODE_HOLD) return console.error('fake opencode is holding its turn');
  const child = spawn(process.argv[2], ['run', '--standalone', '--model', `${model.providerID}/${model.id}`, '--session', session, '--auto', text], { stdio: ['ignore', 'ignore', 'inherit'] });
  child.on('close', (code) => {
    if (process.env.FAKE_OPENCODE_LAST_MESSAGE) send('session.text.ended', { sessionID: session, text: process.env.FAKE_OPENCODE_LAST_MESSAGE });
    if (code === 0) send('session.execution.succeeded', { sessionID: session });
    else send('session.execution.failed', { sessionID: session, error: { type: 'provider', message: `fake opencode exited ${code}` } });
  });
};
const server = createServer((req, res) => {
  let body = '';
  req.on('data', (chunk) => (body += chunk)).on('end', () => {
    const { OPENCODE_SERVER_PASSWORD: password } = process.env;
    if (!password || req.headers.authorization !== `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}`) return res.writeHead(401).end();
    if (req.url === '/api/event') {
      events = res;
      return res.writeHead(200).write(': open\n\n');
    }
    const input = body ? JSON.parse(body) : {};
    const [, session, action] = /^\/api\/session(?:\/([^/]+)\/(\w+))?$/.exec(req.url) ?? [];
    if (input.model) model = input.model;
    res.end(JSON.stringify({ data: { id: session ? 'msg_1' : sessionID } }));
    if (action === 'prompt') run(session, input.text);
    if (action === 'interrupt') send('session.execution.interrupted', { sessionID: session });
  });
});
server.listen(0, '127.0.0.1', () => console.log(JSON.stringify({ url: `http://127.0.0.1:${server.address().port}` })));
process.stdin.resume().on('end', () => process.exit(0));
FAKE
cat > "$bindir/opencode" <<'FAKE'
#!/usr/bin/env bash
if [ "${1:-}" = serve ]; then
  echo serve >> "$OPENCODE_SEQUENCE_LOG"
  exec "$REAL_NODE" "${BASH_SOURCE[0]%/*}/opencode-serve.mjs" "$0"
fi
if [ "${1:-}" = --version ]; then
  echo "opencode v${FAKE_OPENCODE_VERSION:-2.4.4}"
  exit 0
fi
if [ "${1:-}" = run ] && [ "${2:-}" = --help ]; then
  echo '      --auto         auto-approve permissions'
  exit 0
fi
if [ "${1:-}" = session ] && [ "${2:-}" = list ] && [ "${3:-}" = --standalone ]; then
  touch "$tmp/opencode-initialized"
  echo bootstrap >> "${OPENCODE_SEQUENCE_LOG:-/dev/null}"
  if [ "${FAKE_OPENCODE_BOOTSTRAP_FAIL:-}" = 1 ] || [ "${FAKE_OPENCODE_INIT_EXIT:-0}" -ne 0 ]; then exit 1; fi
  if [ "${FAKE_OPENCODE_MALFORMED_SESSIONS:-}" = 1 ]; then echo '{}'; exit 0; fi
  sessions='[]'
  if [ -f "${OPENCODE_FAKE_SESSIONS_FILE:-/nonexistent}" ]; then
    sessions="$(cat "$OPENCODE_FAKE_SESSIONS_FILE")"
  fi
  printf '%s\n' "$sessions"
  exit 0
fi
# Raw session export: the runner reads a report's final message from it
# before the completion check. Its last assistant text is the round's
# FAKE_OPENCODE_EXPORT_TEXT, defaulting to the message finalize captures.
if [ "${1:-}" = session ] && [ "${2:-}" = export ] && [ "${3:-}" = --standalone ]; then
  echo "export ${4:-}" >> "$OPENCODE_SEQUENCE_LOG"
  if [ "${FAKE_OPENCODE_EXPORT_FAIL:-}" = 1 ]; then exit 1; fi
  if [ "${FAKE_OPENCODE_EXPORT_EMPTY:-}" = 1 ]; then exit 0; fi
  # OpenCode 2's export shape: flat typed messages with `content`.
  jq -n --arg id "${4:-}" --arg text "${FAKE_OPENCODE_EXPORT_TEXT-${FAKE_OPENCODE_LAST_MESSAGE:-}}" '{
    info: {id: $id},
    messages: [
      {type: "user", text: "prompt", files: []},
      {type: "assistant", content: [{type: "text", text: $text}, {type: "tool", name: "shell"}]},
      {type: "idle", outcome: "succeeded"}
    ]
  }'
  exit 0
fi
echo "$@" >> "$OPENCODE_ARGS_LOG"
printf '%s' "${OPENCODE_CONFIG_CONTENT:-null}" > "$OPENCODE_ENV_LOG.config"
printf '%s' "${LCARS_REVIEWER_LOGIN:-}" > "$OPENCODE_ENV_LOG.reviewer"
printf '%s\n' "${OPENCODE_LLM_API_KEY:-}|${GITHUB_TOKEN:-}|${GH_TOKEN:-}|${GITHUB_EVENT_NAME:-}|${MODEL:-}" > "$OPENCODE_ENV_LOG"
printf '%s\n' "${LCARS_TELEMETRY_CREDENTIALS_FILE:-}|${LCARS_REPO:-}" > "$OPENCODE_ENV_LOG.hook"
printf '%s|%s' "${REPO_DISPOSABLE_CHECKOUT:-}" "$PWD" > "$OPENCODE_ENV_LOG.disposable"
echo run >> "${OPENCODE_SEQUENCE_LOG:-/dev/null}"
run_count=1
if [ -f "${OPENCODE_RUN_COUNT_FILE:-/nonexistent}" ]; then
  run_count=$(( $(cat "$OPENCODE_RUN_COUNT_FILE") + 1 ))
fi
echo "$run_count" > "$OPENCODE_RUN_COUNT_FILE"
if [ "${FAKE_OPENCODE_STALE_NO_DELIVERABLE:-}" = 1 ] && [ "$run_count" -eq 1 ]; then
  echo 'NO_DELIVERABLE=1' >> "$RUNTIME_ENV"
fi
if [ "${FAKE_OPENCODE_NATIVE_PARK:-}" = 1 ]; then
  printf '%s\n%s\n' \
    "<!-- agent-result:v1:park:${ATTEMPT_ID} -->" \
    "<!-- attempt-claim:${ATTEMPT_ID} -->" > "$NATIVE_WORK_OUTCOME_FILE"
fi
if [ -n "${FAKE_NATIVE_OUTCOME:-}" ]; then
  printf '<!-- agent-result:v1:%s:%s -->\n<!-- attempt-claim:%s -->\n' \
    "$FAKE_NATIVE_OUTCOME" "$ATTEMPT_ID" "$ATTEMPT_ID" > "$NATIVE_WORK_OUTCOME_FILE"
fi
# A literal record whose @ATTEMPT@ placeholders name this attempt.
if [ -n "${FAKE_NATIVE_RECORD:-}" ]; then
  printf '%s' "${FAKE_NATIVE_RECORD//@ATTEMPT@/$ATTEMPT_ID}" > "$NATIVE_WORK_OUTCOME_FILE"
fi
if [ -n "${FAKE_REPORT_BODY:-}" ]; then
  printf '%s' "${FAKE_REPORT_BODY//@ATTEMPT@/$ATTEMPT_ID}" >> "$NATIVE_WORK_OUTCOME_FILE"
fi
if [ "${FAKE_OPENCODE_CREATE_AMBIGUOUS_SESSIONS:-}" = 1 ]; then
  printf '[{"id":"ses_new_1","directory":"%s"},{"id":"ses_new_2","directory":"%s"}]\n' "$PWD" "$PWD" > "$OPENCODE_FAKE_SESSIONS_FILE"
elif [ ! -f "$OPENCODE_FAKE_SESSIONS_FILE" ] || [ "$(cat "$OPENCODE_FAKE_SESSIONS_FILE")" = '[]' ]; then
  printf '[{"id":"ses_new_1","directory":"%s"}]\n' "$PWD" > "$OPENCODE_FAKE_SESSIONS_FILE"
fi
# Stands in for the loopback LiteLLM proxy's backend-unreachable record,
# written before the workload so a deadline kill still leaves it behind.
if [ -n "${FAKE_OPENCODE_BACKEND_FAILURES:-}" ]; then
  printf '%s\n' "$FAKE_OPENCODE_BACKEND_FAILURES" > "$RUNNER_TEMP/opencode-proxy/backend-failures"
fi
python3 "$FIXTURE_TIMING_HELPER" workload "${FAKE_OPENCODE_SLEEP_SECONDS:-}" || exit $?
if [ -n "${FAKE_OPENCODE_ELAPSED:-}" ]; then
  read -r uptime _ < "$DIRECT_RUNNER_UPTIME_FILE"
  printf '%s.00 0.00\n' "$(( ${uptime%%.*} + FAKE_OPENCODE_ELAPSED ))" > "$DIRECT_RUNNER_UPTIME_FILE"
fi
if [ -n "${FAKE_OPENCODE_RESOLVED_MODEL:-}" ]; then
  printf '%s' "$FAKE_OPENCODE_RESOLVED_MODEL" > "$RUNNER_TEMP/opencode-proxy/resolved-model"
fi
# Opt-in: proves direct-runner.sh no longer scrapes OpenCode's own formatted
# stdout for the final message (issue #1784) -- opencode-last-message sets
# this to something distinct from FAKE_OPENCODE_LAST_MESSAGE and asserts the
# completion payload carries the latter, never this text.
if [ -n "${FAKE_OPENCODE_STDOUT:-}" ]; then
  printf '%s' "$FAKE_OPENCODE_STDOUT"
fi
if [ -n "${FAKE_OPENCODE_STDERR:-}" ]; then
  printf '%s' "$FAKE_OPENCODE_STDERR" >&2
fi
exit "${FAKE_OPENCODE_EXIT_CODE:-0}"
FAKE
  chmod +x "$bindir/opencode"

  cat > "$bindir/date" <<'FAKE'
#!/usr/bin/env bash
if [ "${1:-}" = '+%b %-d, %Y' ] && [ -n "${FAKE_CODEX_UTC_DATES:-}" ]; then
  [ "${TZ:-}" = "UTC" ] && [ "${LC_ALL:-}" = "C" ] || exit 2
  idx=0
  [ ! -f "$RUNNER_TEMP/fake-utc-date-idx" ] || idx=$(cat "$RUNNER_TEMP/fake-utc-date-idx")
  IFS='|' read -ra dates <<<"$FAKE_CODEX_UTC_DATES"
  selected="${dates[$idx]:-${dates[${#dates[@]}-1]}}"
  echo $((idx + 1)) > "$RUNNER_TEMP/fake-utc-date-idx"
  printf '%s\n' "$selected"
  exit 0
fi
exec /bin/date "$@"
FAKE
  chmod +x "$bindir/date"

  cat > "$bindir/timeout" <<'FAKE'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "$RUNNER_TEMP/timeout-args.log"
if [ -n "${TIMEOUT_ARGS_LOG:-}" ] && [ "$TIMEOUT_ARGS_LOG" != "$RUNNER_TEMP/timeout-args.log" ]; then
  printf '%s\n' "$*" >> "$TIMEOUT_ARGS_LOG"
fi
# Retain only actual provider-round timeouts. Bootstrap, verifier and sidecar
# timeouts have different semantics and must not be mistaken for a round.
args=("$@")
offset=0
while [[ "${args[$offset]:-}" == --* ]]; do offset=$((offset + 1)); done
seconds="${args[$offset]:-}"
command_offset=$((offset + 1))
case "${args[$((command_offset + 1))]##*/}" in
  provider-process.mjs | provider-drive.mjs) command_offset=$((command_offset + 2)) ;;
esac
command="${args[$command_offset]:-}"
round=0
case "${command##*/}:${args[$((command_offset + 1))]:-}" in
  claude:*|codex:exec|codex:app-server|codex:--enable|codex:-c|opencode:run|opencode:|agy:*|pi:*) round=1 ;;
esac
if [ "$round" -eq 0 ]; then exec /usr/bin/timeout "$@"; fi
[[ "$seconds" =~ ^[0-9]+s$ ]] || exit 2
python3 "$FIXTURE_TIMING_HELPER" timeout start "${seconds%s}" '' || exit $?
# Forward a termination as the real one does; bash alone would die here and
# leave the round running.
/usr/bin/timeout "$@" <&0 &
round_pid=$!
trap 'kill -TERM "$round_pid" 2>/dev/null' TERM
while :; do
  status=0
  wait "$round_pid" || status=$?
  kill -0 "$round_pid" 2>/dev/null || break
done
python3 "$FIXTURE_TIMING_HELPER" timeout exit "${seconds%s}" "$status" || exit $?
exit "$status"
FAKE
  chmod +x "$bindir/timeout"

  # Fake node helper for the direct-runner resume test:
  # records its argv (proving direct-runner.sh's `runner resume` call site
  # passes the right session id/transcript uri/cwd) and either prints a
  # fake resumed local path or, when FAKE_RESUME_FAIL is set, fails. A
  # successful command can also return an empty path, which is equally
  # invalid for the requested-resume contract.
cat > "$bindir/node" <<'FAKE'
#!/usr/bin/env bash
# Inline programs (the report message-length check) are real logic, not a
# sidecar to stub: run them on the host's own Node.
if [ "${1:-}" = -e ] || [ "${1:-}" = -p ]; then exec "$REAL_NODE" "$@"; fi
echo "$@" >> "$NODE_ARGS_LOG"
# Stands in for the real sidecar's `runner finalize` subcommand (issue
# #1784): when direct-runner.sh's sidecar-lifecycle.sh threads
# --opencode-last-message-file through, this simulates the sidecar writing
# the extracted final message there -- and, before writing, records whether
# the file already existed. A pre-existing file would mean something else
# (a leftover `tee`) created it first, which the opencode-last-message
# scenario asserts against. $1 is the invoked script path (real `node
# <script> <args>` shape), so the subcommand pair is $2/$3, not $1/$2.
if [ "${2:-}" = runner ] && [ "${3:-}" = finalize ]; then
  printf '%s' "${OPENCODE_RESOLVED_MODEL:-}" > "${OPENCODE_RESOLVED_MODEL_LOG:-/dev/null}"
  printf '%s\n' "${LCARS_REDACT_SECRET_FILES:-}" > "${REDACT_SECRET_FILES_LOG:-/dev/null}"
  if [ -n "${REDACT_SECRET_VALUES_LOG:-}" ]; then
    while IFS= read -r file; do
      [ -z "$file" ] || cat "$file" >> "$REDACT_SECRET_VALUES_LOG"
    done <<<"${LCARS_REDACT_SECRET_FILES:-}"
  fi
  prev=""
  last_message_path=""
  for arg in "$@"; do
    if [ "$prev" = "--opencode-last-message-file" ]; then
      last_message_path="$arg"
    fi
    prev="$arg"
  done
  if [ -n "$last_message_path" ]; then
    if [ -e "$last_message_path" ]; then
      echo present > "${OPENCODE_LAST_MESSAGE_PRECHECK_LOG:-/dev/null}"
    else
      echo absent > "${OPENCODE_LAST_MESSAGE_PRECHECK_LOG:-/dev/null}"
    fi
    if [ -n "${FAKE_OPENCODE_LAST_MESSAGE:-}" ]; then
      printf '%s' "$FAKE_OPENCODE_LAST_MESSAGE" > "$last_message_path"
    fi
  fi
  exit 0
fi
if [ "${FAKE_RESUME_FAIL:-}" = "1" ]; then
  exit 1
fi
if [ "${FAKE_RESUME_EMPTY:-}" = "1" ]; then
  exit 0
fi
if [[ " $* " == *" --agent opencode "* ]]; then
  echo "${FAKE_IMPORT_ID:-sess_1}"
else
  echo '{}' > "$RUNNER_TEMP/resumed.jsonl"
  echo "$RUNNER_TEMP/resumed.jsonl"
fi
FAKE
  chmod +x "$bindir/node"
  cat > "$bindir/provider-node" <<'FAKE'
#!/bin/bash
if [ "${1:-}" = /usr/local/lib/agent-lcars/runtime/provider-process.mjs ]; then
  shift
  exec "$REAL_NODE" "$FAKE_BAKED_RUNTIME_HELPERS_DIR/provider-process.mjs" "$@"
fi
exec "$REAL_NODE" "$@"
FAKE
  chmod +x "$bindir/provider-node"


  # The production runner has no RUNTIME_HELPERS_DIR in its environment. For
  # the one default-path scenario, intercept only the two image-runtime
  # helper entrypoints: assert the direct runner exported its literal image
  # default into this child process, then dispatch to the equivalent fake
  # baked helper. All other bash calls execute normally. This avoids writing
  # to /usr/local while still exercising the production default without
  # pre-exporting RUNTIME_HELPERS_DIR from the fixture.
  cat > "$bindir/bash" <<'FAKE'
#!/bin/bash
runtime_root='/usr/local/lib/agent-lcars/runtime'
if [ "${FAKE_PRODUCTION_RUNTIME_DEFAULT:-}" = 1 ] && {
  [ "${1:-}" = "$runtime_root/prepare-dispatch.sh" ] ||
    [ "${1:-}" = "$runtime_root/verify-outcome.sh" ]
}; then
  [ "${RUNTIME_HELPERS_DIR:-}" = "$runtime_root" ] || {
    echo "fake bash: direct runner did not export production RUNTIME_HELPERS_DIR" >&2
    exit 1
  }
  printf '%s\n' "$1" >> "$RUNTIME_HELPERS_DEFAULT_LOG"
  RUNTIME_HELPERS_DIR="$FAKE_BAKED_RUNTIME_HELPERS_DIR" exec /bin/bash "$FAKE_BAKED_RUNTIME_HELPERS_DIR/${1##*/}"
fi
exec /bin/bash "$@"
FAKE
  chmod +x "$bindir/bash"
}

# The scripts read scenario data from the environment. Write the identical
# here-documents once, then give each scenario its own private copy.
make_fake_bins "$tmp/fake-bin"

run_scenario() {
  name="$1"
  rm -f "$tmp/opencode-initialized"
  export FAKE_PIPELINE="${2:-claude}"
  export FIXTURE_SCENARIO="$name"
  # A QueueExecutor container is not a GitHub Actions worker.  CI itself
  # exports this event context, so clear it explicitly before each fixture to
  # prove the direct adapter neither depends on nor invents an Actions event.
  unset GITHUB_EVENT_NAME GITHUB_EVENT_PATH
  dir="$tmp/$name"
  bindir="$dir/bin"
  mkdir -p "$bindir"
  cp -R "$tmp/fake-bin/." "$bindir/"
  export PATH="$bindir:$real_path"
  export LCARS_RUN_ID="work:01DIRECTRUNNERTESTFIXTURE1/r1"
  export LCARS_RUN_TOKEN="test-token"
  if [ "${FAKE_MISSING_CONSOLE_URL:-}" = "1" ]; then
    unset LCARS_CONSOLE_URL
  else
    export LCARS_CONSOLE_URL="https://lcars.test"
  fi
  if [ "${FAKE_MISSING_RUNNER_TEMP:-}" = "1" ]; then
    # Direct-mode Docker launches do not inherit GitHub Actions' RUNNER_TEMP.
    # Put the script's fallback under this scenario's private directory so
    # this regression test exercises that real container contract without
    # touching a shared /tmp path.
    unset RUNNER_TEMP
    export TMPDIR="$dir/tmp"
    scenario_runner_temp="$TMPDIR/agent-lcars-direct"
  else
    unset TMPDIR
    export RUNNER_TEMP="$dir/runner-temp"
    scenario_runner_temp="$RUNNER_TEMP"
  fi
  export HOME="$dir/home"
  export LCARS_CODEX_VOLATILE_DIR="$dir/codex-volatile"
  mkdir -p "$scenario_runner_temp" "$HOME" "$LCARS_CODEX_VOLATILE_DIR"
  if [ "$name" = codex-native-park ]; then
    mkdir -p "$HOME/.codex/plugins/cache" "$HOME/.codex/.tmp/marketplaces"
    echo '# image config' > "$HOME/.codex/config.toml"
    echo '{}' > "$HOME/.codex/hooks.json"
    echo plugin > "$HOME/.codex/plugins/cache/fixture"
    echo marketplace > "$HOME/.codex/.tmp/marketplaces/fixture"
  fi
  mkdir -p "$HOME/.config/opencode"
  cp -R "$repo_root/agents/opencode/." "$HOME/.config/opencode/"
  export OPENCODE_PROXY_NODE="$real_node"
  export OPENCODE_PROXY_SCRIPT="$here/opencode-litellm-proxy.mjs"

  export COMPLETE_LOG="$dir/complete-calls.log"
  export GIT_CLONE_ARGV_LOG="$dir/git-clone-argv.log"
  export CLAUDE_ARGS_LOG="$dir/claude-args.log"
  export NODE_ARGS_LOG="$dir/node-args.log"
  export CLAUDE_ENV_TOKEN_LOG="$dir/claude-env-token.log"
  export CODEX_ARGS_LOG="$dir/codex-args.log"
  export AGY_ARGS_LOG="$dir/agy-args.log"
  export WORKER_RUN_COUNT_FILE="$dir/worker-run-count"
  export CODEX_ENV_LOG="$dir/codex-env.log"
  export CODEX_TZ_LOG="$dir/codex-tz.log"
  export CODEX_LOGIN_TZ_LOG="$dir/codex-login-tz.log"
  export CODEX_SESSIONS_DIR_LOG="$dir/codex-sessions-dir.log"
  export CODEX_AUTH_PERSIST_LOG="$dir/codex-auth-persist.log"
  export CODEX_AUTH_REQUEST_LOG="$dir/codex-auth-requests.log"
  export CHECKOUT_TOKEN_REQUEST_LOG="$dir/checkout-token-requests.log"
  export GIT_PUSH_TOKEN_LOG="$dir/git-push-token.log"
  export GH_INVOCATION_TOKEN_LOG="$dir/gh-invocation-token.log"
  export HEARTBEAT_LOG="$dir/heartbeats.log"
  export API_SEQUENCE_LOG="$dir/api-sequence.log"
  export OPENCODE_ARGS_LOG="$dir/opencode-args.log"
  export OPENCODE_ENV_LOG="$dir/opencode-env.log"
  export OPENCODE_LAST_MESSAGE_PRECHECK_LOG="$dir/opencode-last-message-precheck.log"
  export OPENCODE_RESOLVED_MODEL_LOG="$dir/opencode-resolved-model.log"
  export OPENCODE_SEQUENCE_LOG="$dir/opencode-sequence.log"
  export OPENCODE_FAKE_SESSIONS_FILE="$dir/opencode-sessions.json"
  export OPENCODE_RUN_COUNT_FILE="$dir/opencode-run-count"
  export PROVIDER_PROCESS_NODE="$bindir/provider-node"
  export REAL_NODE="$real_node"
  export FAKE_BAKED_RUNTIME_HELPERS_DIR="$BAKED_RUNTIME_HELPERS_DIR"
  export TIMEOUT_ARGS_LOG="$dir/timeout-args.log"
  export FIXTURE_TIMING_LOG="$dir/timing.jsonl"
  # A scenario asserting exact deadline arithmetic opts into a frozen
  # monotonic clock that only a fake provider's *_ELAPSED advances; real
  # elapsed time and node clock steps then cannot change the result.
  if [ "${FAKE_CLOCK:-}" = 1 ]; then
    printf '1000.00 0.00\n' > "$dir/uptime"
    export DIRECT_RUNNER_UPTIME_FILE="$dir/uptime"
  else
    unset DIRECT_RUNNER_UPTIME_FILE
  fi
  export RUNTIME_HELPERS_DEFAULT_LOG="$dir/runtime-helpers-default.log"

  # Fixture for CLAUDE_TOKEN_FILE: the same shape launchDirectRunnerOnHost's
  # real bind mount produces -- a plain-text file holding just the token --
  # so this test exercises direct-runner.sh's own read-and-export, not a
  # fake standing in for it. FAKE_MISSING_CLAUDE_TOKEN (scenario 4) instead
  # points CLAUDE_TOKEN_FILE at a path this function never creates, so the
  # missing-file branch is exercised for real too.
  if [ "${FAKE_MISSING_CLAUDE_TOKEN:-}" = "1" ]; then
    export CLAUDE_TOKEN_FILE="$dir/nonexistent-claude-token"
  else
    printf '%s' "$FAKE_CLAUDE_OAUTH_TOKEN" > "$dir/claude-code-oauth-token"
    export CLAUDE_TOKEN_FILE="$dir/claude-code-oauth-token"
  fi

  printf '%s' 'fake-antigravity-oauth-token' > "$dir/antigravity-oauth-token"
  export AGY_TOKEN_FILE="$dir/antigravity-oauth-token"
  export RUNNER_PI_BIN="$dir/bin/pi" RUNNER_PI_MODELS_FILE="$here/pi-models.json"
  export AGY_BIN="$dir/bin/agy"

  printf '%s' 'fake-opencode-llm-key' > "$dir/opencode-llm-api-key"
  export OPENCODE_TOKEN_FILE="$dir/opencode-llm-api-key"
  export OPENCODE_BIN="$dir/bin/opencode"
  export OPENCODE_STORE_CHECK="$here/check-opencode-store.sh"
  export OPENCODE_VERSION_FILE="$dir/opencode-version"
  printf 'v%s\n' "${FIXTURE_OPENCODE_PIN:-2.4.4}" > "$OPENCODE_VERSION_FILE"
  if [ "${FAKE_OPENCODE_BAKED_STORE:-}" = 1 ]; then
    mkdir -p "$HOME/.local/share/opencode"
    printf '%s\n' "${FAKE_OPENCODE_STORE_VERSION:-2.4.4}" > "$HOME/.local/share/opencode/.lcars-baked-version"
    python3 - "$HOME/.local/share/opencode/opencode.db" <<'PYDB'
import os
import sqlite3
import sys
with sqlite3.connect(sys.argv[1]) as db:
    db.execute('CREATE TABLE session_v2 (id TEXT)')
    if os.environ.get('FAKE_OPENCODE_NONEMPTY_STORE') == '1':
        db.execute("INSERT INTO session_v2 VALUES ('old-session')")
PYDB
    touch "$tmp/opencode-initialized"
  fi
  # Exercise the adapter's production default instead of masking it here.
  unset OPENCODE_MODEL

  # Bounds the background heartbeat loop's orphaned-sleep lifetime to
  # ~1 second instead of the production 300s default: fake `claude` returns
  # near-instantly, so direct-runner.sh kills (without waiting on) the loop
  # well before its first tick either way, but a short interval keeps a
  # not-yet-reaped `sleep` process from lingering past this test's own exit.
  export HEARTBEAT_INTERVAL_SECONDS=1

  # Point every helper at the fake baked tree (not the live repo), so this
  # test exercises the same native layout the Dockerfile produces. The
  # production-default case deliberately leaves the runtime helper variables
  # absent and lets the fake `bash` above prove the direct runner exports its
  # literal image default before translating it to this fixture tree.
  if [ "${FAKE_PRODUCTION_RUNTIME_DEFAULT:-}" = 1 ]; then
    unset RUNTIME_HELPERS_DIR PREPARE_DISPATCH VERIFY_OUTCOME
    export FAKE_BAKED_RUNTIME_HELPERS_DIR="$BAKED_RUNTIME_HELPERS_DIR"
  else
    export RUNTIME_HELPERS_DIR="$BAKED_RUNTIME_HELPERS_DIR"
    export PREPARE_DISPATCH="$BAKED_PREPARE_DISPATCH"
    export VERIFY_OUTCOME="$BAKED_VERIFY_OUTCOME"
  fi
  export SIDECAR_LIFECYCLE="$BAKED_SIDECAR_LIFECYCLE"

  set +e
  scenario_log="$dir/direct-runner.log"
  if [ -n "${FAKE_CANCEL_AT:-}" ]; then
    # Docker stops the entrypoint, not every child in its process group.
    # Wait for the named log line before sending one TERM: a
    # whole-group timeout also kills the completion callback's helpers and
    # can interrupt the EXIT trap a second time, losing the cancellation.
    /bin/bash "$here/direct-runner.sh" >"$scenario_log" 2>&1 &
    local runner_pid=$! ready=0
    for _ in $(seq 1 300); do
      if grep -qF "$FAKE_CANCEL_AT" "$scenario_log"; then
        ready=1
        break
      fi
      kill -0 "$runner_pid" 2>/dev/null || break
      sleep 0.1
    done
    if [ "$ready" -ne 1 ]; then
      kill -KILL "$runner_pid" 2>/dev/null || true
      wait "$runner_pid" 2>/dev/null || true
      fail "runner never reached the cancellation boundary: $FAKE_CANCEL_AT"
    fi
    kill -TERM "$runner_pid"
    # Bound cleanup independently of startup; do not turn a stuck EXIT trap
    # into a hung CI job. This watcher is owned and reaped by the test.
    (
      for _ in $(seq 1 100); do
        kill -0 "$runner_pid" 2>/dev/null || exit 0
        sleep 0.1
      done
      kill -KILL "$runner_pid" 2>/dev/null || true
    ) &
    local cancellation_watchdog=$!
    wait "$runner_pid"
    rc=$?
    kill "$cancellation_watchdog" 2>/dev/null || true
    wait "$cancellation_watchdog" 2>/dev/null || true
    set -e
    workspace="$scenario_runner_temp/checkout"
    return 0
  else
    /bin/bash "$here/direct-runner.sh" >"$scenario_log" 2>&1
  fi
  rc=$?
  set -e
  workspace="$scenario_runner_temp/checkout"
}

fail() {
  echo "$1" >&2
  exit 1
}

# Assert observed facts from the real runner calls, not a second deadline
# implementation. These deterministic cases replace the historical 5s/5s
# incident's missing evidence; that original cause remains unrecoverable.
assert_budget_receipt() {
  python3 - "$FIXTURE_TIMING_LOG" <<'PY'
import json
import sys

rows = [json.loads(line) for line in open(sys.argv[1])]
rounds = [row for row in rows if row["event"] == "timeout-start"]
assert [row["selectedSeconds"] for row in rounds] == [5, 4], rounds
clocks = [row for row in rows if row["event"] == "clock" and row["originalDeadlineSeconds"] is not None]
assert clocks and all(row["originalDeadlineSeconds"] == 1005 for row in clocks), clocks
for round_row, expected_clock in zip(rounds, [1000, 1001]):
    before = [row for row in rows[:rows.index(round_row)]
              if row["event"] == "clock" and row["originalDeadlineSeconds"] is not None]
    assert before[-1]["clockSeconds"] == expected_clock, before
workloads = [row for row in rows if row["event"] == "workload-exit"]
assert len(workloads) == 2 and all(row["exitStatus"] == 0 and row["durationMonotonicNs"] >= 0 for row in workloads), workloads
PY
}

if [[ ${1:-} != --delivery ]]; then
FAKE_BRIEF_NO_RESUME=1 run_scenario pi-implement pi
[ "$rc" -eq 0 ] || fail "pi implement: expected delivery, got $rc"
grep -Fxq 'pi final message' "$scenario_runner_temp/last-message.txt" || fail "pi: missing final message"
echo "scenario pi-implement: OK"
FAKE_BRIEF_NO_RESUME=1 FAKE_GH_NO_MATCH=1 FAKE_GH_MATCH_AFTER_WORKER_RUNS=2 run_scenario pi-correction pi
[ "$rc" -eq 0 ] && [ "$(cat "$WORKER_RUN_COUNT_FILE")" = 2 ] || fail "pi: expected a same-session correction"
FAKE_BRIEF_NO_RESUME=1 FAKE_GH_NO_MATCH=1 FAKE_GH_MATCH_AFTER_WORKER_RUNS=2 run_scenario pi-mismatch pi
[ "$rc" -ne 0 ] && [ "$(cat "$WORKER_RUN_COUNT_FILE")" = 1 ] || fail "pi: continued a different session"
echo "scenario pi-correction: OK"

# A placement-delayed worker must acknowledge startup before any expensive
# boundary. These are producer fixtures: the Console deadline tests below the
# HTTP boundary own actual acceptance/expiry, not this fake HTTP server.
for provider in claude codex opencode; do
  run_scenario "$provider-startup-accepted" "$provider"
  [ "$rc" -eq 0 ] || fail "$provider startup: expected accepted legacy acknowledgement"
  [ "$(head -n2 "$API_SEQUENCE_LOG" | tr '\n' ' ')" = 'brief heartbeat ' ] ||
    fail "$provider startup: checkout or credentials preceded acknowledgement"
  jq -e 'select(.event == "workload-start")' "$FIXTURE_TIMING_LOG" >/dev/null ||
    fail "$provider startup: accepted worker never executed"
  [ -s "$COMPLETE_LOG" ] || fail "$provider startup: accepted worker never reported completion"

  for failure in expired unsupported unavailable transport malformed missing-status wrong-run missing-expiry invalid-expiry extra-document; do
    case "$failure" in
      expired) export FAKE_STARTUP_STATUS=401 ;;
      unsupported) export FAKE_STARTUP_STATUS=404 ;;
      unavailable) export FAKE_STARTUP_STATUS=503 ;;
      transport) export FAKE_STARTUP_TRANSPORT_FAIL=1 ;;
      malformed) export FAKE_STARTUP_BODY='private-body-must-not-be-logged' ;;
      missing-status) export FAKE_STARTUP_STATUS=000 ;;
      wrong-run) export FAKE_STARTUP_BODY='{"runId":"foreign-run","expiresAt":"2026-08-27T01:00:00Z"}' ;;
      missing-expiry) export FAKE_STARTUP_BODY='{"runId":"work:01DIRECTRUNNERTESTFIXTURE1/r1"}' ;;
      invalid-expiry) export FAKE_STARTUP_BODY='{"runId":"work:01DIRECTRUNNERTESTFIXTURE1/r1","expiresAt":"unknown"}' ;;
      extra-document) export FAKE_STARTUP_BODY='{} {"runId":"work:01DIRECTRUNNERTESTFIXTURE1/r1","expiresAt":"2026-08-27T01:00:00Z"}' ;;
    esac
    run_scenario "$provider-startup-$failure" "$provider"
    unset FAKE_STARTUP_STATUS FAKE_STARTUP_TRANSPORT_FAIL FAKE_STARTUP_BODY
    [ "$rc" -ne 0 ] || fail "$provider startup: continued after $failure"
    [ ! -s "$CHECKOUT_TOKEN_REQUEST_LOG" ] || fail "$provider startup: checkout after $failure"
    [ ! -s "$GIT_CLONE_ARGV_LOG" ] || fail "$provider startup: clone after $failure"
    [ ! -s "$CODEX_AUTH_REQUEST_LOG" ] || fail "$provider startup: credentials restored after $failure"
    [ ! -s "$CLAUDE_ARGS_LOG" ] && [ ! -s "$CODEX_ARGS_LOG" ] && [ ! -s "$OPENCODE_ARGS_LOG" ] ||
      fail "$provider startup: provider executed after $failure"
    [ "$(wc -l < "$HEARTBEAT_LOG")" -eq 1 ] || fail "$provider startup: retried an unknown acknowledgement"
    jq -e '.outcome == "runner-failed" and (.message | contains("startup heartbeat was not acknowledged"))' \
      < <(tail -n1 "$COMPLETE_LOG") >/dev/null || fail "$provider startup: missing failure callback"
    ! grep -q 'private-body-must-not-be-logged' "$scenario_log" || fail 'startup response body leaked'
  done
  echo "scenario $provider-startup-handshake: OK"
done

# Invalid workload input used to report provider success and permit a second
# round. Exercise the actual fake executables through the production runner,
# including its completion classification and original-clock accounting.
for provider in claude codex opencode; do
  export FAKE_CLOCK=1 FAKE_GH_NO_MATCH=1
  export FAKE_WORKER_SLEEP=fixture-secret-invalid-duration
  export FAKE_OPENCODE_SLEEP_SECONDS=fixture-secret-invalid-duration
  export FAKE_WORKER_ELAPSED=1 FAKE_OPENCODE_ELAPSED=1
  run_scenario "$provider-workload-failed" "$provider"
  unset FAKE_CLOCK FAKE_GH_NO_MATCH FAKE_WORKER_SLEEP FAKE_OPENCODE_SLEEP_SECONDS FAKE_WORKER_ELAPSED FAKE_OPENCODE_ELAPSED
  [ "$rc" -ne 0 ] || fail "$provider accepted a failed fake workload"
  jq -e '.outcome == "agent-failed"' < <(tail -n1 "$COMPLETE_LOG") >/dev/null || fail "$provider workload failure lost its classification"
  [ "$(wc -l < "$FIXTURE_TIMING_LOG")" -lt 30 ] || fail "$provider workload diagnostics unexpectedly unbounded"
  python3 - "$FIXTURE_TIMING_LOG" "$dir/uptime" <<'PY'
import json
import sys

rows = [json.loads(line) for line in open(sys.argv[1])]
workloads = [row for row in rows if row["event"] == "workload-exit"]
rounds = [row for row in rows if row["event"] == "timeout-exit"]
assert len(workloads) == len(rounds) == 1, rows
assert workloads[0]["exitStatus"] != 0 and workloads[0]["durationMonotonicNs"] >= 0, workloads
assert rounds[0]["exitStatus"] == workloads[0]["exitStatus"], rounds
assert open(sys.argv[2]).read() == "1000.00 0.00\n", "failed workload advanced the fake clock"
assert "fixture-secret-invalid-duration" not in open(sys.argv[1]).read(), "receipt leaked workload input"
PY
  # Execute the actual EXIT cleanup in an owned child fixture. The first
  # failure's receipt must survive removal of its private provider log tree.
  retained="$dir/retained-diagnostics.log"
  set +e
  (
    tmp="$(mktemp -d)"
    cp "$FIXTURE_TIMING_LOG" "$tmp/timing.jsonl"
    FIXTURE_TIMING_LOG="$tmp/timing.jsonl"
    baked='' scenario_log='' NODE_ARGS_LOG=''
    trap cleanup EXIT
    exit 1
  ) > "$retained" 2>&1
  retained_status=$?
  set -e
  [ "$retained_status" -eq 1 ] || fail 'failure cleanup lost the original status'
  grep -q '"event":"workload-exit"' "$retained" || fail 'failure cleanup discarded workload timing'
  grep -q '"event":"timeout-exit"' "$retained" || fail 'failure cleanup discarded selected timeout'
  [ "$(wc -c < "$retained")" -le 8500 ] || fail 'retained timing receipt exceeded its bound'
  if grep -q 'fixture-secret-invalid-duration' "$retained"; then fail 'retained receipt exposed invalid workload input'; fi
  echo "scenario $provider-workload-failed: OK"
done

# The same exact published PR can be rejected by Console finalization.
# A durable refusal acknowledgement terminates without the generic EXIT
# callback, and a transient response gets a bounded diagnostic fallback.
run_scenario completion-delivery-refused
[ "$rc" -eq 1 ] || fail "delivery refusal: expected exit 1, got $rc"
[ "$(grep -c '^URL=' "$COMPLETE_LOG")" -eq 1 ] || fail 'delivery refusal posted a second completion'
jq -e '.outcome == "pull-request"' < <(tail -n1 "$COMPLETE_LOG") >/dev/null ||
  fail 'delivery refusal did not exercise the published PR path'
if grep -q 'fixture-private-response' "$scenario_log"; then
  fail 'delivery refusal exposed the response body'
fi

run_scenario completion-evidence-unavailable
[ "$rc" -eq 22 ] || fail "completion unavailable: expected exit 22, got $rc"
[ "$(grep -c '^URL=' "$COMPLETE_LOG")" -eq 3 ] || fail 'completion unavailable missed its retry or diagnostic failure callback'
[ "$(grep -c '"outcome":"pull-request"' "$COMPLETE_LOG")" -eq 2 ] ||
  fail 'completion unavailable did not retry the original outcome'
jq -e '.outcome == "completion-callback-failed"
  and .message == "Completion temporarily unavailable (HTTP 503)."
  and .outcomeReference == null' < <(tail -n1 "$COMPLETE_LOG") >/dev/null ||
  fail 'completion unavailable lost its bounded diagnosis'

# --- Scenario 1: happy path (pull-request outcome) --------------------------
# `TARGET_REPO` in the fake brief is `octo/example`, not `jlapenna/agent-
# lcars`, so prepare.sh's own `assert-consumer-boundaries.sh` call takes its
# "any other repository" branch and returns immediately.
run_scenario happy-path
grep -qxF '{"sessionRestore":"restored"}' "$HEARTBEAT_LOG.restore" || fail "missing archive receipt"

[ "$rc" -eq 0 ] || fail "happy path: expected exit 0, got $rc"
[ -f "$COMPLETE_LOG" ] || fail "happy path: direct-runner.sh never called POST .../complete"
grep -q '"outcome":"pull-request"' "$COMPLETE_LOG" ||
  fail "happy path: complete call did not report outcome: pull-request ($(cat "$COMPLETE_LOG"))"

# Fix round 1, review-critical #2: the raw checkout token must never land
# in the persisted git config or in the clone's own recorded argv (only its
# base64-encoded header form, in .git/config, is expected -- that mirrors
# actions/checkout's own persist-credentials shape and does not contain the
# raw token string as a byte-for-byte substring).
if grep -q "$FAKE_TOKEN" "$workspace/.git/config" 2>/dev/null; then
  fail "happy path: raw checkout token leaked into $workspace/.git/config"
fi
if grep -q "$FAKE_TOKEN" "$GIT_CLONE_ARGV_LOG" 2>/dev/null; then
  fail "happy path: raw checkout token leaked into git clone argv ($(cat "$GIT_CLONE_ARGV_LOG"))"
fi

# Direct mode configures its own commit identity. Assert it landed in the
# checkout's own git config, not just that direct-runner.sh ran the command.
if ! grep -q "user.email" "$workspace/.git/config" 2>/dev/null; then
  fail "happy path: git commit identity (user.email) was not configured in $workspace/.git/config"
fi

# The fake brief's `resume` object must reach `runner resume` (session id,
# transcript uri, and the checkout cwd), and a successful restore must add
# `--resume <sessionId>` to the claude invocation.
if [ ! -f "$NODE_ARGS_LOG" ]; then
  fail "happy path: direct-runner.sh never invoked \`runner resume\` despite a resume brief"
fi
grep -q -- '--session-id sess_1' "$NODE_ARGS_LOG" ||
  fail "happy path: runner resume was not passed the session id ($(cat "$NODE_ARGS_LOG"))"
grep -q -- '--transcript-uri gs://bucket/runs/x/claude-code/sess_1.jsonl' "$NODE_ARGS_LOG" ||
  fail "happy path: runner resume was not passed the transcript uri ($(cat "$NODE_ARGS_LOG"))"
grep -q -- "--cwd $workspace" "$NODE_ARGS_LOG" ||
  fail "happy path: runner resume was not passed the checkout cwd ($(cat "$NODE_ARGS_LOG"))"
grep -q -- '--resume sess_1' "$CLAUDE_ARGS_LOG" 2>/dev/null ||
  fail "happy path: claude was not passed --resume sess_1 ($(cat "$CLAUDE_ARGS_LOG" 2>/dev/null))"

# mode:implement with no reply must keep the generic dispatch prompt: a
# resumed round is not automatically a reply round.
if grep -q 'A human replied on' "$CLAUDE_ARGS_LOG" 2>/dev/null; then
  fail "happy path: reply-round framing leaked into a dispatch with no reply ($(cat "$CLAUDE_ARGS_LOG"))"
fi
# An implementation reads the protocol's implementation companion, once each.
grep -Fq 'the shared protocol at $AGENT_PROTOCOL_PATH, then its' "$CLAUDE_ARGS_LOG" ||
  fail "happy path: implement prompt did not name the shared protocol"
grep -Fq 'implementation reference at $AGENT_PROTOCOL_IMPLEMENT_PATH' "$CLAUDE_ARGS_LOG" ||
  fail "happy path: implement prompt did not name the implementation reference"
grep -Fq 'Read each file once, in its own read.' "$CLAUDE_ARGS_LOG" ||
  fail "happy path: implement prompt did not ask for one read per file"
grep -Fxq "AGENT_PROTOCOL_IMPLEMENT_PATH=$baked/agents/shared/skills/agent-protocol/reference/implement.md" "$scenario_runner_temp/runtime-env" ||
  fail "happy path: implement dispatch did not export the implementation reference"

# Production starts without RUNTIME_HELPERS_DIR in the QueueExecutor
# container. Its default must be exported to prepare/verify helpers; the
# fixture's fake bash records those exact image paths before running the
# equivalent baked helper tree.
FAKE_PRODUCTION_RUNTIME_DEFAULT=1 run_scenario production-runtime-default

[ "$rc" -eq 0 ] || fail "production runtime default: expected exit 0, got $rc"
grep -Fxq '/usr/local/lib/agent-lcars/runtime/prepare-dispatch.sh' "$RUNTIME_HELPERS_DEFAULT_LOG" ||
  fail "production runtime default: prepare helper did not receive exported image default"
grep -Fxq '/usr/local/lib/agent-lcars/runtime/verify-outcome.sh' "$RUNTIME_HELPERS_DEFAULT_LOG" ||
  fail "production runtime default: verify helper did not receive exported image default"

# The credential-delivery fix under test: CLAUDE_TOKEN_FILE's contents must
# reach claude's own process environment as CLAUDE_CODE_OAUTH_TOKEN.
[ -f "$CLAUDE_ENV_TOKEN_LOG" ] || fail "happy path: claude was never invoked with an env to record"
if [ "$(cat "$CLAUDE_ENV_TOKEN_LOG")" != "$FAKE_CLAUDE_OAUTH_TOKEN|" ]; then
  fail "happy path: Claude did not receive its credential or inherited a static GitHub token (got $(cat "$CLAUDE_ENV_TOKEN_LOG"))"
fi

echo "scenario happy-path: OK"

# A provider process cannot observe parent-shell environment mutations. Keep it
# alive across a forced credential rotation, then prove its later git and gh
# subprocesses independently read the refreshed file-backed credential.
export FAKE_REFRESHED_TOKEN='fake-refreshed-checkout-token-uvw456'
export FAKE_CHECKOUT_TOKEN_TTL_SECONDS=6
export CHECKOUT_TOKEN_REFRESH_MARGIN_SECONDS=4
export CHECKOUT_TOKEN_REFRESH_RETRY_SECONDS=1
export FAKE_CREDENTIAL_USE_AFTER_SLEEP=3
export FAKE_GLOBAL_GIT_TOKEN='stale-token-from-global-helper'
run_scenario renewable-checkout-token
unset FAKE_REFRESHED_TOKEN FAKE_CHECKOUT_TOKEN_TTL_SECONDS \
  CHECKOUT_TOKEN_REFRESH_MARGIN_SECONDS CHECKOUT_TOKEN_REFRESH_RETRY_SECONDS \
  FAKE_CREDENTIAL_USE_AFTER_SLEEP FAKE_GLOBAL_GIT_TOKEN
[ "$(cat "$CHECKOUT_TOKEN_REQUEST_LOG")" -ge 2 ] ||
  fail 'renewable checkout token was not refreshed'
[ "$(cat "$GIT_PUSH_TOKEN_LOG")" = 'fake-refreshed-checkout-token-uvw456' ] ||
  fail 'git push did not read the refreshed checkout token'
[ "$(cat "$GH_INVOCATION_TOKEN_LOG")" = 'fake-refreshed-checkout-token-uvw456' ] ||
  fail 'gh did not read the refreshed checkout token'
hostile_credential="$(printf 'protocol=https\nhost=github.com.attacker.example\npath=octo/example.git\n\n' |
  "$RUNNER_TEMP/github-credentials/bin/git-credential-lcars" get)"
[ -z "$hostile_credential" ] || fail 'git credential helper disclosed a token to a non-GitHub host'
wrong_repo_credential="$(printf 'protocol=https\nhost=github.com\npath=octo/other.git\n\n' |
  "$RUNNER_TEMP/github-credentials/bin/git-credential-lcars" get)"
[ -z "$wrong_repo_credential" ] || fail 'git credential helper disclosed a token to another repository'
echo "scenario renewable-checkout-token: OK"

# An explicit user identity serves git/gh across the user's forks and upstreams.
export FAKE_CHECKOUT_IDENTITY_JSON='{"login":"jlapenna","git":{"name":"Joe LaPenna","email":"joe@example.invalid"}}'
run_scenario personal-checkout-identity
unset FAKE_CHECKOUT_IDENTITY_JSON
[ "$rc" -eq 0 ] || fail "personal identity: runner failed"
grep -Fq -- 'config --local user.name Joe LaPenna' "$workspace/.git/config" || fail 'personal Git author not selected'
grep -Fq -- 'config --local user.email joe@example.invalid' "$workspace/.git/config" || fail 'personal Git email not selected'
personal_credential="$(printf 'protocol=https\nhost=github.com\npath=upstream/project.git\n\n' | "$RUNNER_TEMP/github-credentials/bin/git-credential-lcars" get | sed -n 's/^password=//p')"
[ "$personal_credential" = "$FAKE_TOKEN" ] || fail 'personal credential unavailable for upstream'
hostile_credential="$(printf 'protocol=https\nhost=attacker.example\npath=upstream/project.git\n\n' | "$RUNNER_TEMP/github-credentials/bin/git-credential-lcars" get)"
[ -z "$hostile_credential" ] || fail 'personal credential disclosed to another host'
"$RUNNER_TEMP/github-credentials/bin/gh" api user
[ "$(cat "$GH_INVOCATION_TOKEN_LOG")" = "$FAKE_TOKEN" ] || fail 'gh did not use personal identity'
grep -Fq -- 'config --global user.name Joe LaPenna' "$workspace/.git/config" || fail 'personal author unavailable for additional checkouts'
if grep -q "$FAKE_TOKEN" "$workspace/.git/config"; then fail 'personal token leaked into Git config'; fi
echo 'scenario personal-checkout-identity: OK'

# --- Scenario 1a2: agent-option:cross-repo per-owner grants (#1993) --------
# The checkout-token response MAY additionally carry a `grants` array, one
# entry per GitHub owner the fleet's App installations reach, only for a run
# carrying the label. Prove: a granted owner/repo resolves through both the
# git credential helper and the gh wrapper (by -R, by GH_REPO, and by a
# `gh api repos/<owner>/...` path); a non-granted repo under a granted owner,
# a non-granted owner entirely, and the other-host case all still refuse;
# and an owner with no grant falls back to the anchor token exactly as an
# unrecognized repo does today.
grants_expiry="$(date -u -d '+3600 seconds' +%Y-%m-%dT%H:%M:%SZ)"
# The third and fourth grants carry owner names that are valid character-wise
# but are path components (`..`, `.`): a grant dir named `..` would land the
# grant's files on top of the anchor token. Both must be skipped, and the
# anchor token must be exactly what the checkout-token response said.
export FAKE_CHECKOUT_GRANTS_JSON="[{\"owner\":\"jlapenna\",\"repositories\":[\"agent-lcars\",\"homelab\"],\"token\":\"fake-jlapenna-grant-token-def111\",\"expiresAt\":\"$grants_expiry\"},{\"owner\":\"supersprinklesracing\",\"repositories\":[\"sprinkles\",\"www\",\"girosf\"],\"token\":\"fake-ssr-grant-token-ghi222\",\"expiresAt\":\"$grants_expiry\"},{\"owner\":\"..\",\"repositories\":[\"x\"],\"token\":\"fake-traversal-token\",\"expiresAt\":\"$grants_expiry\"},{\"owner\":\".\",\"repositories\":[\"x\"],\"token\":\"fake-dot-token\",\"expiresAt\":\"$grants_expiry\"}]"
run_scenario cross-repo-grants
unset FAKE_CHECKOUT_GRANTS_JSON
[ "$rc" -eq 0 ] || fail "cross-repo-grants: expected exit 0, got $rc ($(cat "$scenario_log"))"

credential_bin="$RUNNER_TEMP/github-credentials/bin"

[ "$(cat "$RUNNER_TEMP/github-credentials/token")" = "$FAKE_TOKEN" ] ||
  fail "cross-repo-grants: a grant with a path-component owner name overwrote the anchor token"
[ ! -e "$RUNNER_TEMP/github-credentials/owners/../repositories" ] ||
  fail 'cross-repo-grants: a grant named `..` wrote files outside the owners directory'
[ ! -e "$RUNNER_TEMP/github-credentials/owners/./token" ] ||
  fail 'cross-repo-grants: a grant named `.` wrote files into the owners directory root'
grep -q 'unsafe owner name' "$scenario_log" ||
  fail 'cross-repo-grants: path-component owner names were not reported as unsafe'

granted_credential="$(printf 'protocol=https\nhost=github.com\npath=jlapenna/agent-lcars\n\n' |
  "$credential_bin/git-credential-lcars" get | sed -n 's/^password=//p')"
[ "$granted_credential" = 'fake-jlapenna-grant-token-def111' ] ||
  fail "cross-repo-grants: git credential helper did not answer for a granted owner/repo (got '$granted_credential')"

granted_credential_dotgit="$(printf 'protocol=https\nhost=github.com\npath=jlapenna/homelab.git\n\n' |
  "$credential_bin/git-credential-lcars" get | sed -n 's/^password=//p')"
[ "$granted_credential_dotgit" = 'fake-jlapenna-grant-token-def111' ] ||
  fail "cross-repo-grants: git credential helper did not answer for a granted owner/repo.git (got '$granted_credential_dotgit')"

non_granted_repo_credential="$(printf 'protocol=https\nhost=github.com\npath=jlapenna/not-granted\n\n' |
  "$credential_bin/git-credential-lcars" get)"
[ -z "$non_granted_repo_credential" ] ||
  fail 'cross-repo-grants: git credential helper disclosed a token for a non-granted repo under a granted owner'

non_granted_owner_credential="$(printf 'protocol=https\nhost=github.com\npath=someone-else/agent-lcars\n\n' |
  "$credential_bin/git-credential-lcars" get)"
[ -z "$non_granted_owner_credential" ] ||
  fail 'cross-repo-grants: git credential helper disclosed a token for a non-granted owner'

cross_repo_hostile_credential="$(printf 'protocol=https\nhost=github.com.attacker.example\npath=jlapenna/agent-lcars\n\n' |
  "$credential_bin/git-credential-lcars" get)"
[ -z "$cross_repo_hostile_credential" ] ||
  fail 'cross-repo-grants: git credential helper disclosed a granted token to a non-GitHub host'

"$credential_bin/gh" -R jlapenna/agent-lcars api some/path >/dev/null
[ "$(cat "$GH_INVOCATION_TOKEN_LOG")" = 'fake-jlapenna-grant-token-def111' ] ||
  fail "gh wrapper: -R jlapenna/agent-lcars did not select the jlapenna grant (got $(cat "$GH_INVOCATION_TOKEN_LOG"))"

GH_REPO=supersprinklesracing/sprinkles "$credential_bin/gh" pr list >/dev/null
[ "$(cat "$GH_INVOCATION_TOKEN_LOG")" = 'fake-ssr-grant-token-ghi222' ] ||
  fail "gh wrapper: GH_REPO=supersprinklesracing/sprinkles did not select the supersprinklesracing grant (got $(cat "$GH_INVOCATION_TOKEN_LOG"))"

"$credential_bin/gh" api repos/jlapenna/homelab/issues >/dev/null
[ "$(cat "$GH_INVOCATION_TOKEN_LOG")" = 'fake-jlapenna-grant-token-def111' ] ||
  fail "gh wrapper: gh api repos/jlapenna/homelab/... did not select the jlapenna grant (got $(cat "$GH_INVOCATION_TOKEN_LOG"))"

"$credential_bin/gh" pr list >/dev/null
[ "$(cat "$GH_INVOCATION_TOKEN_LOG")" = "$FAKE_TOKEN" ] ||
  fail "gh wrapper: a call with no repo indicator did not fall back to the anchor token (got $(cat "$GH_INVOCATION_TOKEN_LOG"))"

"$credential_bin/gh" -R someone-else/repo api some/path >/dev/null
[ "$(cat "$GH_INVOCATION_TOKEN_LOG")" = "$FAKE_TOKEN" ] ||
  fail "gh wrapper: an owner with no grant did not fall back to the anchor token (got $(cat "$GH_INVOCATION_TOKEN_LOG"))"

echo "scenario cross-repo-grants: OK"

# --- Scenario 1a: Codex provider dispatch, resume, and the auth broker ------
# Codex must run without the Claude host-token mount, restore only through
# the run-token broker, and persist the changed auth.json with the exact
# restored generation/hash. The default brief's resume object (session
# sess_1) must now resume the same Codex thread: runner resume gets
# --agent codex and --codex-home, and codex itself gets `exec resume
# sess_1`, keeping --json and the bypass flag exactly as before.
export FAKE_MISSING_CLAUDE_TOKEN=1
export REDACT_SECRET_VALUES_LOG="$tmp/codex-redact-secret-values.log"
run_scenario codex-happy codex
unset FAKE_MISSING_CLAUDE_TOKEN REDACT_SECRET_VALUES_LOG

[ "$rc" -eq 0 ] || fail "codex happy path: expected exit 0, got $rc"
[ -s "$CODEX_ARGS_LOG" ] || fail "codex happy path: codex was not invoked"
[ ! -s "$CODEX_ENV_LOG" ] ||
  fail "codex happy path: Codex inherited a static GitHub token ($(cat "$CODEX_ENV_LOG"))"
grep -q -- 'exec resume sess_1 --json --dangerously-bypass-approvals-and-sandbox' "$CODEX_ARGS_LOG" ||
  fail "codex happy path: wrong invocation ($(cat "$CODEX_ARGS_LOG"))"
if grep -Fq 'model_reasoning_effort=' "$CODEX_ARGS_LOG"; then
  fail "codex implementation received a reasoning effort override"
fi
if grep -q -- '--ephemeral' "$CODEX_ARGS_LOG"; then
  fail "codex happy path: ephemeral execution suppresses telemetry sessions"
fi
[ ! -f "$CLAUDE_ARGS_LOG" ] || fail "codex happy path: claude was invoked"
[ -s "$CODEX_SESSIONS_DIR_LOG" ] || fail "codex happy path: fake Codex did not receive its session root"
codex_sessions_dir="$(cat "$CODEX_SESSIONS_DIR_LOG")"
[ -f "$NODE_ARGS_LOG" ] || fail "codex happy path: telemetry never invoked node"
grep -q -- 'runner resume' "$NODE_ARGS_LOG" ||
  fail "codex happy path: runner resume was not invoked despite a resume brief ($(cat "$NODE_ARGS_LOG"))"
grep -q -- '--agent codex' "$NODE_ARGS_LOG" ||
  fail "codex happy path: runner resume was not passed --agent codex ($(cat "$NODE_ARGS_LOG"))"
grep -q -- "--codex-home $LCARS_CODEX_VOLATILE_DIR" "$NODE_ARGS_LOG" ||
  fail "codex happy path: runner resume was not passed --codex-home ($(cat "$NODE_ARGS_LOG"))"
grep -q -- '--session-id sess_1' "$NODE_ARGS_LOG" ||
  fail "codex happy path: runner resume was not passed the session id ($(cat "$NODE_ARGS_LOG"))"
grep -q -- '--transcript-uri gs://bucket/runs/x/claude-code/sess_1.jsonl' "$NODE_ARGS_LOG" ||
  fail "codex happy path: runner resume was not passed the transcript uri ($(cat "$NODE_ARGS_LOG"))"
# Fixture argv paths contain no whitespace. Check exact values per lifecycle
# phase so a descendant path or duplicate phase cannot satisfy the receipt.
for phase in finalize; do
  sidecar_session_valid="$(awk -v expected="$codex_sessions_dir" -v phase="$phase" '
    $2 == "runner" && $3 == phase {
      calls++
      for (i = 1; i <= NF; i++) {
        if ($i == "--codex-sessions-dir") {
          flags++
          if (i < NF && $(i + 1) == expected) correct++
        }
      }
    }
    END { print (calls == 1 && flags == 1 && correct == 1) ? 1 : 0 }
  ' "$NODE_ARGS_LOG")"
  [ "$sidecar_session_valid" -eq 1 ] ||
    fail "codex happy path: runner $phase did not receive exactly one correct Codex sessions root ($(cat "$NODE_ARGS_LOG"))"
done
[ -s "$CODEX_AUTH_PERSIST_LOG" ] || fail "codex happy path: auth.json was not persisted"
jq -e '.generation == "7" and (.restoredSha256 | test("^[0-9a-f]{64}$")) and (.authBase64 | length > 0) and (has("authFailure") | not)' \
  "$CODEX_AUTH_PERSIST_LOG" >/dev/null ||
  fail "codex happy path: persistence payload lost its CAS binding ($(cat "$CODEX_AUTH_PERSIST_LOG"))"
grep -q '"outcome":"pull-request"' "$COMPLETE_LOG" ||
  fail "codex happy path: completion was not a pull request ($(cat "$COMPLETE_LOG"))"
if find "$LCARS_CODEX_VOLATILE_DIR" -mindepth 1 -print -quit | grep -q .; then
  fail "codex happy path: volatile auth/payload files survived exit"
fi

# Fake Codex rotates auth.json from "old" to "rotated"; a token printed before
# the rotation must still be redacted (jlapenna/homelab#4683).
grep -Fq '"access":"old"' "$tmp/codex-redact-secret-values.log" ||
  fail "codex happy path: finalize was not given the restored Codex auth to redact"
grep -Fq '"access":"rotated"' "$tmp/codex-redact-secret-values.log" ||
  fail "codex happy path: finalize was not given the current Codex auth to redact"

echo "scenario codex-happy: OK"

# Hook telemetry (docs/hooks-telemetry-design.md, phase 3): every pipeline
# installs its provider hooks after its own config exists, with no selector,
# drains the flusher before finalize, and still finalizes. The credentials
# file is named for the hook client only, never exported as the agent's
# ambient Google credentials.
export HOOK_TELEMETRY_CREDENTIALS_FILE="$tmp/hook-telemetry-writer.json"
printf '%s\n' '{"type":"fixture"}' > "$HOOK_TELEMETRY_CREDENTIALS_FILE"
export HOOK_TELEMETRY_CLI=/fake/lcars-session-title.cjs
export HOOK_TELEMETRY_FLUSHER=/fake/lcars-hook-flush.cjs
for hook_pipeline in claude codex opencode; do
  run_scenario "hook-telemetry-$hook_pipeline" "$hook_pipeline"
  [ "$rc" -eq 0 ] || fail "hook telemetry $hook_pipeline: expected exit 0, got $rc"
  grep -q '"outcome":"pull-request"' "$COMPLETE_LOG" ||
    fail "hook telemetry $hook_pipeline: run did not complete with its deliverable"
  if [ "$hook_pipeline" = opencode ]; then
    # The plugin ships in the image's OpenCode config; activation is the
    # exported writer-credentials path, never an installer run.
    if grep -q 'integration install' "$NODE_ARGS_LOG"; then
      fail "hook telemetry opencode: ran the settings installer for a plugin runtime"
    fi
    grep -qx "$HOOK_TELEMETRY_CREDENTIALS_FILE|[^|][^|]*/[^|][^|]*" "$OPENCODE_ENV_LOG.hook" ||
      fail "hook telemetry opencode: opencode did not see the hook client context ($(cat "$OPENCODE_ENV_LOG.hook"))"
  else
    grep -qx "/fake/lcars-session-title.cjs integration install $hook_pipeline" "$NODE_ARGS_LOG" ||
      fail "hook telemetry $hook_pipeline: hook entries were not installed ($(cat "$NODE_ARGS_LOG"))"
  fi
  drain_line="$(grep -nx '/fake/lcars-hook-flush.cjs' "$NODE_ARGS_LOG" | head -1 | cut -d: -f1)"
  finalize_line="$(grep -n -- 'runner finalize' "$NODE_ARGS_LOG" | head -1 | cut -d: -f1)"
  [ -n "$drain_line" ] && [ -n "$finalize_line" ] && [ "$drain_line" -lt "$finalize_line" ] ||
    fail "hook telemetry $hook_pipeline: the flusher did not drain before finalize ($(cat "$NODE_ARGS_LOG"))"
  [ -e "$HOME/.local/state/agent-lcars/hook-fence" ] ||
    fail "hook telemetry $hook_pipeline: the drain did not fence late hook events before finalize"
  if [ "$hook_pipeline" = codex ]; then
    grep -q -- '--dangerously-bypass-hook-trust' "$CODEX_ARGS_LOG" ||
      fail "hook telemetry codex: codex exec did not enable the installed hooks ($(cat "$CODEX_ARGS_LOG"))"
  fi
  echo "scenario hook-telemetry-$hook_pipeline: OK"
done

# A missing credentials file costs only live telemetry: the run warns,
# installs no hooks, still finalizes, and completes.
export HOOK_TELEMETRY_CREDENTIALS_FILE="$tmp/missing-hook-telemetry-writer.json"
run_scenario hook-telemetry-unavailable claude
[ "$rc" -eq 0 ] || fail "hook telemetry unavailable: expected exit 0, got $rc"
grep -q '^::warning::hook telemetry install failed; this run has no live telemetry' "$scenario_log" ||
  fail "hook telemetry unavailable: no warning annotation ($(cat "$scenario_log"))"
if grep -q 'integration install' "$NODE_ARGS_LOG"; then
  fail "hook telemetry unavailable: installed hooks without a readable credentials file"
fi
if grep -qx '/fake/lcars-hook-flush.cjs' "$NODE_ARGS_LOG"; then
  fail "hook telemetry unavailable: drained a hook spool that was never enabled"
fi
grep -q -- 'runner finalize' "$NODE_ARGS_LOG" ||
  fail "hook telemetry unavailable: finalize did not run ($(cat "$NODE_ARGS_LOG"))"
grep -q '"outcome":"pull-request"' "$COMPLETE_LOG" ||
  fail "hook telemetry unavailable: run did not complete with its deliverable"
echo "scenario hook-telemetry-unavailable: OK"
export HOOK_TELEMETRY_CREDENTIALS_FILE="$tmp/no-hook-telemetry-writer.json"
export HINDSIGHT_TOKEN_FILE="$tmp/no-hindsight-token"
unset HINDSIGHT_API_TOKEN HINDSIGHT_DISABLED HINDSIGHT_CONFIG HINDSIGHT_BANK_ID
unset HOOK_TELEMETRY_CLI HOOK_TELEMETRY_FLUSHER

# --- Scenario 1a-i: no resume in the brief keeps the fresh codex path -------
# Regression pin: a brief with no `resume` field must leave Codex's dispatch
# byte-identical to today -- no `runner resume` invocation, and codex gets
# plain `exec`, never `resume`.
export FAKE_BRIEF_NO_RESUME=1
run_scenario codex-no-resume codex
unset FAKE_BRIEF_NO_RESUME

[ "$rc" -eq 0 ] || fail "codex no-resume: expected exit 0, got $rc"
if grep -q -- 'runner resume' "$NODE_ARGS_LOG" 2>/dev/null; then
  fail "codex no-resume: runner resume was invoked despite no resume field in the brief ($(cat "$NODE_ARGS_LOG"))"
fi
grep -q -- 'exec --json --dangerously-bypass-approvals-and-sandbox' "$CODEX_ARGS_LOG" ||
  fail "codex no-resume: codex was not invoked with a fresh exec ($(cat "$CODEX_ARGS_LOG"))"
if grep -q -- 'exec resume' "$CODEX_ARGS_LOG"; then
  fail "codex no-resume: codex received a resume subcommand despite no resume field in the brief ($(cat "$CODEX_ARGS_LOG"))"
fi

[ ! -e "$HEARTBEAT_LOG.restore" ] || fail "fresh thread reported a session restore"
echo "scenario codex-no-resume: OK"

# --- Scenario 1a-ii: a requested Codex restore that fails is fatal ----------
# A resume request that cannot be restored must never silently become a
# fresh Codex thread -- same fail-closed contract as Claude's resume-failed
# scenario above.
export FAKE_RESUME_FAIL=1
run_scenario codex-resume-failed codex
unset FAKE_RESUME_FAIL

[ "$rc" -ne 0 ] || fail "codex resume-failed: expected a restore failure"
[ -f "$COMPLETE_LOG" ] || fail "codex resume-failed: direct-runner.sh never called POST .../complete"
grep -q '"outcome":"runner-failed"' "$COMPLETE_LOG" ||
  fail "codex resume-failed: complete call did not report runner-failed ($(cat "$COMPLETE_LOG"))"
[ ! -f "$CODEX_ARGS_LOG" ] ||
  fail "codex resume-failed: codex started after a failed restore ($(cat "$CODEX_ARGS_LOG"))"

echo "scenario codex-resume-failed: OK"

# --- Scenario 1a-iii: the agent's final message reaches /complete -----------
# Real codex writes its last message to the file named by
# --output-last-message, not to stdout; direct-runner.sh must read that file
# into the same `message` field Claude's stdout capture already produces.
export FAKE_CODEX_LAST_MESSAGE='PARK waiting on the maintainer'
run_scenario codex-last-message codex
unset FAKE_CODEX_LAST_MESSAGE

[ "$rc" -eq 0 ] || fail "codex last-message: expected exit 0, got $rc"
grep -q -- '--output-last-message' "$CODEX_ARGS_LOG" ||
  fail "codex last-message: codex was not invoked with --output-last-message ($(cat "$CODEX_ARGS_LOG"))"
jq -e '.message | contains("PARK waiting on the maintainer")' < <(tail -n1 "$COMPLETE_LOG") >/dev/null ||
  fail "codex last-message: complete payload did not carry the captured message ($(cat "$COMPLETE_LOG"))"

echo "scenario codex-last-message: OK"

# A positive #1192 refresh-failure signature must reach the broker as the
# narrow enum that makes persistence an authoritative no-write. The agent run
# itself still fails and reports no-deliverable.
export FAKE_CODEX_BURNED=1 FAKE_GH_NO_MATCH=1
run_scenario codex-burned codex
unset FAKE_CODEX_BURNED FAKE_GH_NO_MATCH

[ "$rc" -ne 0 ] || fail "codex burned auth: expected a non-zero exit"
jq -e '.authFailure == "refresh-token-reused"' "$CODEX_AUTH_PERSIST_LOG" >/dev/null ||
  fail "codex burned auth: broker payload did not carry the exact failure enum ($(cat "$CODEX_AUTH_PERSIST_LOG"))"
grep -q '"outcome":"agent-failed"' "$COMPLETE_LOG" ||
  fail "codex burned auth: completion did not report agent-failed ($(cat "$COMPLETE_LOG"))"
tail -n1 "$COMPLETE_LOG" | jq -e '.message | contains("refresh token was already used")' >/dev/null ||
  fail "codex burned auth: failure diagnosis lost Codex's structured failure ($(tail -n1 "$COMPLETE_LOG"))"

echo "scenario codex-burned: OK"

# Agent/task text is untrusted even inside valid JSONL. A signature in an
# agent_message item must not suppress persistence or force failure because
# only top-level `error.message`, `turn.failed.error.message`, and the CLI's
# own stderr are origin diagnostics.
export FAKE_CODEX_FALSE_POSITIVE=1
run_scenario codex-signature-in-agent-text codex
unset FAKE_CODEX_FALSE_POSITIVE

[ "$rc" -eq 0 ] || fail "codex false positive: untrusted agent text forced failure"
jq -e 'has("authFailure") | not' "$CODEX_AUTH_PERSIST_LOG" >/dev/null ||
  fail "codex false positive: untrusted agent text suppressed persistence ($(cat "$CODEX_AUTH_PERSIST_LOG"))"

echo "scenario codex-signature-in-agent-text: OK"

# Codex also emits origin diagnostics on stderr. Capture that stream
# separately from JSONL and classify the known signature there.
export FAKE_CODEX_STDERR_BURNED=1 FAKE_GH_NO_MATCH=1
run_scenario codex-burned-stderr codex
unset FAKE_CODEX_STDERR_BURNED FAKE_GH_NO_MATCH

[ "$rc" -ne 0 ] || fail "codex stderr burned auth: expected a non-zero exit"
jq -e '.authFailure == "access-token-refresh-failed"' "$CODEX_AUTH_PERSIST_LOG" >/dev/null ||
  fail "codex stderr burned auth: origin diagnostic was not classified ($(cat "$CODEX_AUTH_PERSIST_LOG"))"
if find "$LCARS_CODEX_VOLATILE_DIR" -mindepth 1 -print -quit | grep -q .; then
  fail "codex stderr burned auth: volatile auth/payload files survived failure exit"
fi

echo "scenario codex-burned-stderr: OK"

# OpenCode follows the same queue bootstrap and completion path. Its provider
# key is read only from the adapter's file mount by OpenCode's baked config;
# it must never enter the CLI environment, where agent tool shells inherit it.
# Deliberately seed the direct runner's inherited environment so this proves
# the adapter actively scrubs it rather than merely starting from a clean
# fixture.  The value is a test sentinel, never a credential.
#
# The default brief's resume object (session sess_1) must now resume the
# same OpenCode session (resumable-conversations plan 4): runner resume
# gets --agent opencode, and opencode itself gets --session sess_1, keeping
# --model and --auto exactly as before.
export OPENCODE_LLM_API_KEY='ambient-opencode-key-must-not-reach-agent'
export FAKE_OPENCODE_RESOLVED_MODEL='qwen3.8-flash-next'
run_scenario opencode-happy opencode
unset OPENCODE_LLM_API_KEY FAKE_OPENCODE_RESOLVED_MODEL
[ "$rc" -eq 0 ] || fail "opencode happy path: expected exit 0, got $rc ($(cat "$scenario_log"))"
[ -s "$OPENCODE_ARGS_LOG" ] || fail "opencode happy path: OpenCode was not invoked"
grep -q -- 'run --standalone --model homelab/default --session sess_1 --auto' "$OPENCODE_ARGS_LOG" ||
  fail "opencode happy path: wrong invocation ($(cat "$OPENCODE_ARGS_LOG"))"
[ "$(cat "$OPENCODE_ENV_LOG")" = "||||" ] ||
  fail "opencode happy path: OpenCode inherited the LiteLLM key in its environment ($(cat "$OPENCODE_ENV_LOG"))"
# repo-require-worktree exempts only the runner's own throwaway clone, named
# through the runtime-neutral REPO_DISPOSABLE_CHECKOUT contract.
[ "$(cat "$OPENCODE_ENV_LOG.disposable")" = "$workspace|$workspace" ] ||
  fail "opencode happy path: REPO_DISPOSABLE_CHECKOUT does not name the dispatch checkout ($(cat "$OPENCODE_ENV_LOG.disposable"))"
[ ! -f "$CLAUDE_ARGS_LOG" ] || fail "opencode happy path: claude was invoked"
[ ! -f "$CODEX_ARGS_LOG" ] || fail "opencode happy path: codex was invoked"
grep -q '"outcome":"pull-request"' "$COMPLETE_LOG" ||
  fail "opencode happy path: completion was not a pull request ($(cat "$COMPLETE_LOG"))"
[ -f "$NODE_ARGS_LOG" ] || fail "opencode happy path: telemetry never invoked node"
grep -q -- 'runner resume' "$NODE_ARGS_LOG" ||
  fail "opencode happy path: runner resume was not invoked despite a resume brief ($(cat "$NODE_ARGS_LOG"))"
grep -q -- '--agent opencode' "$NODE_ARGS_LOG" ||
  fail "opencode happy path: runner resume was not passed --agent opencode ($(cat "$NODE_ARGS_LOG"))"
grep -q -- '--session-id sess_1' "$NODE_ARGS_LOG" ||
  fail "opencode happy path: runner resume was not passed the session id ($(cat "$NODE_ARGS_LOG"))"
grep -q -- '--transcript-uri gs://bucket/runs/x/claude-code/sess_1.jsonl' "$NODE_ARGS_LOG" ||
  fail "opencode happy path: runner resume was not passed the transcript uri ($(cat "$NODE_ARGS_LOG"))"
[ "$(cat "$OPENCODE_RESOLVED_MODEL_LOG")" = 'qwen3.8-flash-next' ] ||
  fail "opencode happy path: finalizer did not receive the resolved physical model ($(cat "$OPENCODE_RESOLVED_MODEL_LOG"))"

echo "scenario opencode-happy: OK"

first_opencode_step="$(head -n1 "$OPENCODE_SEQUENCE_LOG")"
[ "$first_opencode_step" = bootstrap ] ||
  fail "opencode bootstrap: provider touched the store before synchronous initialization ($(cat "$OPENCODE_SEQUENCE_LOG"))"
[ "$(cat "$OPENCODE_RUN_COUNT_FILE")" -eq 1 ] ||
  fail "opencode verified deliverable: provider was continued despite exact verifier success"

echo "scenario opencode-bootstrap-order: OK"

# A baked empty schema avoids the migration CLI before the provider run.
# Drift and resumes must still initialize synchronously before the provider.
export FAKE_OPENCODE_BAKED_STORE=1 FAKE_BRIEF_NO_RESUME=1
run_scenario opencode-baked-empty opencode
[ "$rc" -eq 0 ] || fail "baked OpenCode store: run failed"
[ "$(head -n1 "$OPENCODE_SEQUENCE_LOG")" = run ] ||
  fail "baked OpenCode store: initialization CLI was not skipped"
for drift in version marker nonempty resume; do
  case "$drift" in
    version) export FAKE_OPENCODE_VERSION=2.4.5 ;;
    marker) export FAKE_OPENCODE_STORE_VERSION=2.4.3 ;;
    nonempty) export FAKE_OPENCODE_NONEMPTY_STORE=1 ;;
    resume) unset FAKE_BRIEF_NO_RESUME ;;
  esac
  run_scenario "opencode-baked-$drift" opencode
  [ "$rc" -eq 0 ] || fail "baked OpenCode $drift: fallback failed"
  [ "$(head -n1 "$OPENCODE_SEQUENCE_LOG")" = bootstrap ] ||
    fail "baked OpenCode $drift: synchronous bootstrap was skipped"
  unset FAKE_OPENCODE_VERSION FAKE_OPENCODE_STORE_VERSION FAKE_OPENCODE_NONEMPTY_STORE
done
unset FAKE_OPENCODE_BAKED_STORE FAKE_BRIEF_NO_RESUME
echo "scenario opencode-baked-store: OK"

# An exit-zero fresh run with completed verifier lookups but no artifact gets
# exactly one continuation in the one newly-created workspace session. The
# fake verifier begins succeeding only after that second provider invocation.
export FAKE_BRIEF_NO_RESUME=1
export FAKE_GH_NO_MATCH=1
export FAKE_GH_MATCH_AFTER_OPENCODE_RUNS=2
export FAKE_CLOCK=1 FAKE_OPENCODE_ELAPSED=1
export OPENCODE_TIMEOUT_SECONDS=5
export FAKE_OPENCODE_BAKED_STORE=1
run_scenario opencode-premature-stop opencode
unset FAKE_OPENCODE_BAKED_STORE
unset FAKE_BRIEF_NO_RESUME FAKE_GH_NO_MATCH FAKE_GH_MATCH_AFTER_OPENCODE_RUNS
unset FAKE_CLOCK FAKE_OPENCODE_ELAPSED OPENCODE_TIMEOUT_SECONDS

[ "$rc" -eq 0 ] || fail "opencode premature stop: continuation did not produce verified completion"
[ "$(cat "$OPENCODE_RUN_COUNT_FILE")" -eq 2 ] ||
  fail "opencode premature stop: expected exactly two total provider rounds"
grep -q -- 'run --standalone --model homelab/default --session ses_new_1 --auto Continue the same authorized task' "$OPENCODE_ARGS_LOG" ||
  fail "opencode premature stop: second round did not preserve the discovered session ($(cat "$OPENCODE_ARGS_LOG"))"
mapfile -t opencode_run_timeouts < <(grep 'opencode.* run ' "$TIMEOUT_ARGS_LOG" | sed -nE 's/.* ([0-9]+)s .*opencode.*/\1/p')
[ "${#opencode_run_timeouts[@]}" -eq 2 ] ||
  fail "opencode premature stop: did not record two bounded provider rounds ($(cat "$TIMEOUT_ARGS_LOG"))"
[ "${opencode_run_timeouts[*]}" = "5 4" ] ||
  fail "opencode premature stop: continuation reset the provider time budget (recorded seconds: ${opencode_run_timeouts[*]})"
assert_budget_receipt || fail 'OpenCode correction timing receipt did not preserve the original deadline'

echo "scenario opencode-premature-stop: OK"

# Clean provider exit after consuming the entire allowance must not receive
# another round, even when the verifier would otherwise request correction.
export FAKE_CLOCK=1 FAKE_OPENCODE_ELAPSED=5 OPENCODE_TIMEOUT_SECONDS=5 FAKE_GH_NO_MATCH=1
run_scenario opencode-exhausted-budget opencode
unset FAKE_CLOCK FAKE_OPENCODE_ELAPSED OPENCODE_TIMEOUT_SECONDS FAKE_GH_NO_MATCH
[ "$rc" -ne 0 ] || fail 'OpenCode exhausted budget reported success without a deliverable'
[ "$(cat "$OPENCODE_RUN_COUNT_FILE")" -eq 1 ] || fail 'OpenCode exhausted budget granted a correction round'
jq -e '.outcome == "no-deliverable"' < <(tail -n1 "$COMPLETE_LOG") >/dev/null || fail 'OpenCode exhausted budget lost its classification'
echo 'scenario opencode-exhausted-budget: OK'

# A continuation is a new grant of execution. If the run was cancelled or
# lost its lease while the first round was active, its authenticated heartbeat
# is refused and the provider must not receive the second round.
export FAKE_BRIEF_NO_RESUME=1 FAKE_GH_NO_MATCH=1 FAKE_GH_MATCH_AFTER_OPENCODE_RUNS=2
export FAKE_HEARTBEAT_FAIL=1
run_scenario opencode-continuation-heartbeat-refused opencode
unset FAKE_BRIEF_NO_RESUME FAKE_GH_NO_MATCH FAKE_GH_MATCH_AFTER_OPENCODE_RUNS
unset FAKE_HEARTBEAT_FAIL
[ "$rc" -eq 1 ] || fail "opencode heartbeat refused: expected terminal no-deliverable"
[ "$(cat "$OPENCODE_RUN_COUNT_FILE")" -eq 1 ] ||
  fail "opencode heartbeat refused: provider continued after authorization was rejected"

echo "scenario opencode-continuation-heartbeat-refused: OK"

# A resumed run already has the authoritative session id; continuation reuses
# it instead of selecting a different session from the store.
export FAKE_GH_NO_MATCH=1 FAKE_GH_MATCH_AFTER_OPENCODE_RUNS=2
run_scenario opencode-resumed-premature-stop opencode
unset FAKE_GH_NO_MATCH FAKE_GH_MATCH_AFTER_OPENCODE_RUNS
[ "$rc" -eq 0 ] || fail "opencode resumed premature stop: continuation failed"
[ "$(grep -c -- 'run --standalone --model.*--session sess_1' "$OPENCODE_ARGS_LOG")" -eq 2 ] ||
  fail "opencode resumed premature stop: both rounds did not preserve sess_1 ($(cat "$OPENCODE_ARGS_LOG"))"

echo "scenario opencode-resumed-premature-stop: OK"

# Multiple new workspace sessions make ownership ambiguous. Do not guess which
# conversation to continue.
export FAKE_BRIEF_NO_RESUME=1 FAKE_GH_NO_MATCH=1 FAKE_OPENCODE_CREATE_AMBIGUOUS_SESSIONS=1
run_scenario opencode-ambiguous-session opencode
unset FAKE_BRIEF_NO_RESUME FAKE_GH_NO_MATCH FAKE_OPENCODE_CREATE_AMBIGUOUS_SESSIONS
[ "$rc" -eq 1 ] || fail "opencode ambiguous session: expected terminal no-deliverable"
[ "$(cat "$OPENCODE_RUN_COUNT_FILE")" -eq 1 ] ||
  fail "opencode ambiguous session: provider continued without one unambiguous session"

echo "scenario opencode-ambiguous-session: OK"

# A verifier lookup failure is distinct from a completed no-deliverable check
# and must not cause another provider invocation.
export FAKE_BRIEF_NO_RESUME=1 FAKE_GH_LOOKUP_FAIL=1
run_scenario opencode-verifier-lookup-failure opencode
unset FAKE_BRIEF_NO_RESUME FAKE_GH_LOOKUP_FAIL
[ "$rc" -eq 1 ] || fail "opencode verifier lookup failure: expected terminal no-deliverable"
[ "$(cat "$OPENCODE_RUN_COUNT_FILE")" -eq 1 ] ||
  fail "opencode verifier lookup failure: provider retried after an inconclusive verifier"

echo "scenario opencode-verifier-lookup-failure: OK"

# A stale marker in the shared prepare environment may have come from an
# agent-invoked verifier. A current lookup failure must remain inconclusive;
# only the dedicated, freshly-empty probe environment can authorize recovery.
export FAKE_BRIEF_NO_RESUME=1 FAKE_GH_LOOKUP_FAIL=1
export FAKE_OPENCODE_STALE_NO_DELIVERABLE=1
run_scenario opencode-stale-marker-lookup-failure opencode
unset FAKE_BRIEF_NO_RESUME FAKE_GH_LOOKUP_FAIL
unset FAKE_OPENCODE_STALE_NO_DELIVERABLE
[ "$rc" -eq 1 ] || fail "opencode stale marker: expected terminal no-deliverable"
[ "$(cat "$OPENCODE_RUN_COUNT_FILE")" -eq 1 ] ||
  fail "opencode stale marker: old shared verifier result authorized continuation"

echo "scenario opencode-stale-marker-lookup-failure: OK"

# Native structured park evidence is already a terminal handoff. It suppresses
# continuation even though the GitHub verifier has no native comment to find.
export FAKE_BRIEF_NO_RESUME=1 FAKE_GH_NO_MATCH=1 FAKE_OPENCODE_NATIVE_PARK=1
run_scenario opencode-native-park-no-continuation opencode
unset FAKE_BRIEF_NO_RESUME FAKE_GH_NO_MATCH FAKE_OPENCODE_NATIVE_PARK
[ "$rc" -eq 0 ] || fail "opencode native park: expected structured terminal success"
[ "$(cat "$OPENCODE_RUN_COUNT_FILE")" -eq 1 ] ||
  fail "opencode native park: provider continued after structured park"
grep -q '"outcome":"park"' "$COMPLETE_LOG" ||
  fail "opencode native park: completion was not park ($(cat "$COMPLETE_LOG"))"

echo "scenario opencode-native-park-no-continuation: OK"

# A completed negative experiment settles native Work without a source change.
# Exercise the delivered prompt and finalizer together: no artificial PR and no
# recovery round after the attempt-bound no-op artifact.
export FAKE_BRIEF_NO_RESUME=1 FAKE_GH_NO_MATCH=1 FAKE_NATIVE_OUTCOME=no-op
export FAKE_OPENCODE_LAST_MESSAGE='NO-OP candidate slower than baseline; original state restored'
run_scenario opencode-native-negative-experiment opencode
unset FAKE_BRIEF_NO_RESUME FAKE_GH_NO_MATCH FAKE_NATIVE_OUTCOME FAKE_OPENCODE_LAST_MESSAGE
[ "$rc" -eq 0 ] || fail "native negative experiment: expected completed no-op"
[ "$(cat "$OPENCODE_RUN_COUNT_FILE")" -eq 1 ] ||
  fail "native negative experiment: provider continued after completed experiment"
jq -e '.outcome == "no-op" and (.message | contains("original state restored"))' < <(tail -n1 "$COMPLETE_LOG") >/dev/null ||
  fail "native negative experiment: lost outcome or evidence"
grep -q 'completed bounded experiment' "$OPENCODE_ARGS_LOG" ||
  fail "native negative experiment: provider prompt omitted no-change completion"
if grep -q 'Commit and push before you end your turn.' "$OPENCODE_ARGS_LOG"; then
  fail "native negative experiment: provider prompt still requires a commit unconditionally"
fi

echo "scenario opencode-native-negative-experiment: OK"

# A GitHub structured no-op is an exact-marker deliverable and suppresses the
# recovery round just like a park.
export FAKE_ANCHOR=github FAKE_BRIEF_NO_RESUME=1 FAKE_GH_NO_MATCH=1
export FAKE_GH_MARKER_COMMENT=1 FAKE_GH_MARKER_NO_OP=1
run_scenario opencode-github-no-op-no-continuation opencode
unset FAKE_ANCHOR FAKE_BRIEF_NO_RESUME FAKE_GH_NO_MATCH
unset FAKE_GH_MARKER_COMMENT FAKE_GH_MARKER_NO_OP
[ "$rc" -eq 0 ] || fail "opencode GitHub no-op: expected structured terminal success"
[ "$(cat "$OPENCODE_RUN_COUNT_FILE")" -eq 1 ] ||
  fail "opencode GitHub no-op: provider continued after structured no-op"
grep -q '"outcome":"no-op"' "$COMPLETE_LOG" ||
  fail "opencode GitHub no-op: completion was not no-op ($(cat "$COMPLETE_LOG"))"

echo "scenario opencode-github-no-op-no-continuation: OK"

# A failed bounded initialization reports immediately and never starts an
# inference-bearing provider round.
export FAKE_OPENCODE_BOOTSTRAP_FAIL=1
run_scenario opencode-bootstrap-failed opencode
unset FAKE_OPENCODE_BOOTSTRAP_FAIL
[ "$rc" -ne 0 ] || fail "opencode bootstrap failed: expected non-zero exit"
[ -f "$COMPLETE_LOG" ] || fail "opencode bootstrap failed: missing completion report"
[ ! -f "$OPENCODE_RUN_COUNT_FILE" ] ||
  fail "opencode bootstrap failed: provider run started after initialization failure"

echo "scenario opencode-bootstrap-failed: OK"

# QueueExecutor does not manufacture a GitHub Actions event.  Its OpenCode
# adapter must therefore use the ordinary headless CLI, not `github run`,
# whose action-only event parser rejects an unset GITHUB_EVENT_NAME.
if grep -q -- 'github run' "$OPENCODE_ARGS_LOG"; then
  fail "opencode happy path: invoked the GitHub Actions-only entrypoint ($(cat "$OPENCODE_ARGS_LOG"))"
fi

# --- Scenario: the final message comes from the sidecar's structured export,
# not scraped terminal output (issue #1784) ---------------------------------
# `opencode run`'s own stdout is formatted progress, not a final message;
# the sidecar's `finalize` pass now extracts the real closing turn from its
# own structured export and writes it to the well-known file
# direct-runner.sh points LAST_MESSAGE_FILE at. FAKE_OPENCODE_STDOUT and
# FAKE_OPENCODE_LAST_MESSAGE are deliberately different strings so the
# completion payload's message can only match one of them.
#
# The precheck log also proves the `tee` is actually gone: if it were still
# piping opencode's stdout into that file, the file would already exist by
# the time finalize's fake `node` writes to it.
export FAKE_OPENCODE_STDOUT='some formatted progress line, not a final message'
export FAKE_OPENCODE_LAST_MESSAGE='the real closing turn from the sidecar export'
run_scenario opencode-last-message opencode
unset FAKE_OPENCODE_STDOUT FAKE_OPENCODE_LAST_MESSAGE

[ "$rc" -eq 0 ] || fail "opencode last-message: expected exit 0, got $rc"
[ "$(cat "$OPENCODE_LAST_MESSAGE_PRECHECK_LOG" 2>/dev/null)" = "absent" ] ||
  fail "opencode last-message: the well-known message file already existed before finalize wrote it (tee not removed?)"
jq -e '.message == "the real closing turn from the sidecar export"' < <(tail -n1 "$COMPLETE_LOG") >/dev/null ||
  fail "opencode last-message: complete payload did not carry the sidecar-extracted message ($(cat "$COMPLETE_LOG"))"

echo "scenario opencode-last-message: OK"

# --- Scenario: exit code correctness once the pipe is gone (issue #1784) ---
# `opencode run` no longer runs inside a pipe (`| tee ...`), so its exit
# code must come straight from `$?`, not `${PIPESTATUS[0]}`. A distinctive
# non-zero exit here must still classify the run as no-deliverable -- if a
# stray pipe stage were reintroduced downstream of a naive `$?` switch, its
# own (successful) exit status would silently mask this failure instead.
# The round dies before its final message, so its own output is the only
# diagnosis left once the Pod is deleted (#2956): report it, redacted.
export FAKE_OPENCODE_EXIT_CODE=5 FAKE_GH_NO_MATCH=1
export FAKE_OPENCODE_STDOUT=$'> build \xc2\xb7 default\n'
export FAKE_OPENCODE_STDERR="Error: stream closed (run token test-token, checkout $FAKE_TOKEN, ghs_abcdefghijklmnopqrstuvwx)"
run_scenario opencode-exit-nonzero opencode
unset FAKE_OPENCODE_EXIT_CODE FAKE_GH_NO_MATCH FAKE_OPENCODE_STDOUT FAKE_OPENCODE_STDERR

[ "$rc" -eq 1 ] || fail "opencode exit-nonzero: expected exit 1, got $rc"
grep -q '"outcome":"agent-failed"' "$COMPLETE_LOG" ||
  fail "opencode exit-nonzero: complete call did not report agent-failed ($(cat "$COMPLETE_LOG"))"
[ "$(cat "$OPENCODE_RUN_COUNT_FILE")" -eq 1 ] ||
  fail "opencode exit-nonzero: provider retried a non-zero deterministic failure"
exit_message="$(tail -n1 "$COMPLETE_LOG" | jq -r '.message // ""')"
[[ "$exit_message" == 'OpenCode exited 5 before its final message.'* ]] ||
  fail "opencode exit-nonzero: failure carried no provider diagnosis ($exit_message)"
[[ "$exit_message" == *'build · default'* && "$exit_message" == *'Error: stream closed'* ]] ||
  fail "opencode exit-nonzero: diagnosis lost the provider's stdout or stderr ($exit_message)"
if [[ "$exit_message" == *test-token* || "$exit_message" == *"$FAKE_TOKEN"* || "$exit_message" == *ghs_abcdef* ]]; then
  fail "opencode exit-nonzero: diagnosis exposed a credential ($exit_message)"
fi

echo "scenario opencode-exit-nonzero: OK"

# An unreachable model backend behind LiteLLM (the Spark pair shut down) is a
# provider-capacity stop, so the control plane holds the lane instead of
# re-claiming it. Only the proxy's record counts: the same LiteLLM text in
# OpenCode's own output stays an ordinary agent failure.
spark_down="litellm.InternalServerError: InternalServerError: OpenAIException - Connection error."
export FAKE_OPENCODE_EXIT_CODE=1 FAKE_GH_NO_MATCH=1
export FAKE_OPENCODE_STDERR="Error: $spark_down"
export FAKE_OPENCODE_BACKEND_FAILURES="LiteLLM model backend unreachable: HTTP 500: $spark_down"
run_scenario opencode-backend-unreachable opencode
unset FAKE_OPENCODE_BACKEND_FAILURES
[ "$rc" -ne 0 ] || fail "opencode backend unreachable: expected failure"
jq -e --arg event "LiteLLM model backend unreachable: HTTP 500: $spark_down" '.outcome == "provider-capacity" and (.message | startswith("Selected model backend is unreachable.")) and (.message | contains($event))' < <(tail -n1 "$COMPLETE_LOG") >/dev/null ||
  fail "opencode backend unreachable: wrong classification ($(tail -n1 "$COMPLETE_LOG" | head -c 600))"
run_scenario opencode-backend-text-in-output opencode
unset FAKE_OPENCODE_EXIT_CODE FAKE_GH_NO_MATCH FAKE_OPENCODE_STDERR
jq -e '.outcome == "agent-failed"' < <(tail -n1 "$COMPLETE_LOG") >/dev/null ||
  fail "opencode backend text in output: provider output forged a backend stop ($(tail -n1 "$COMPLETE_LOG" | head -c 600))"
echo "scenario opencode-backend-unreachable: OK"

# Regression pin: a brief with no `resume` field must leave OpenCode's
# dispatch byte-identical to today -- no `runner resume` invocation, and
# opencode gets no --session flag.
export FAKE_BRIEF_NO_RESUME=1
run_scenario opencode-no-resume opencode
unset FAKE_BRIEF_NO_RESUME

[ "$rc" -eq 0 ] || fail "opencode no-resume: expected exit 0, got $rc"
if grep -q -- 'runner resume' "$NODE_ARGS_LOG" 2>/dev/null; then
  fail "opencode no-resume: runner resume was invoked despite no resume field in the brief ($(cat "$NODE_ARGS_LOG"))"
fi
grep -q -- 'run --standalone --model homelab/default --auto' "$OPENCODE_ARGS_LOG" ||
  fail "opencode no-resume: opencode was not invoked with a fresh run ($(cat "$OPENCODE_ARGS_LOG"))"
if grep -q -- '--session' "$OPENCODE_ARGS_LOG"; then
  fail "opencode no-resume: opencode received --session despite no resume field in the brief ($(cat "$OPENCODE_ARGS_LOG"))"
fi

echo "scenario opencode-no-resume: OK"

# A requested OpenCode restore that fails is fatal -- same fail-closed
# contract as Claude's and Codex's own resume-failed scenarios.
export FAKE_RESUME_FAIL=1
run_scenario opencode-resume-failed opencode
unset FAKE_RESUME_FAIL

[ "$rc" -ne 0 ] || fail "opencode resume-failed: expected a restore failure"
[ -f "$COMPLETE_LOG" ] || fail "opencode resume-failed: direct-runner.sh never called POST .../complete"
grep -q '"outcome":"runner-failed"' "$COMPLETE_LOG" ||
  fail "opencode resume-failed: complete call did not report runner-failed ($(cat "$COMPLETE_LOG"))"
if grep -q -- 'run --standalone --model' "$OPENCODE_ARGS_LOG"; then
  fail "opencode resume-failed: provider run started after a failed restore ($(cat "$OPENCODE_ARGS_LOG"))"
fi

grep -qxF '{"sessionRestore":"failed"}' "$HEARTBEAT_LOG.restore" || fail "missing OpenCode restore failure"
echo "scenario opencode-resume-failed: OK"

# The real sidecar exits zero with empty stdout for a failed import.
for bad_import in empty mismatch; do
  if [ "$bad_import" = empty ]; then
    FAKE_RESUME_EMPTY=1 run_scenario "opencode-import-$bad_import" opencode
  else
    FAKE_IMPORT_ID=wrong run_scenario "opencode-import-$bad_import" opencode
  fi
  [ "$rc" -ne 0 ] || fail "OpenCode accepted $bad_import receipt"
  grep -qxF '{"sessionRestore":"failed"}' "$HEARTBEAT_LOG.restore" || fail "missing $bad_import restore failure"
  grep -q 'Session restore failed' "$COMPLETE_LOG" || fail "missing actionable failure"
  if grep -q -- 'run --standalone --model' "$OPENCODE_ARGS_LOG"; then
    fail "OpenCode launched after $bad_import receipt"
  fi
done

# Native Work outcomes have no GitHub issue thread.  The direct runner must
# export the exact attempt and the common private outcome-file path to every
# provider so a provider can emit a marker-bound PARK instead of failing the
# ordinary PR-only deliverable lookup.  Codex is used here solely as a
# second provider; the environment and completion behavior are shared.
export FAKE_GH_NO_MATCH=1
export FAKE_NATIVE_OUTCOME=park
run_scenario codex-native-park codex
unset FAKE_GH_NO_MATCH FAKE_NATIVE_OUTCOME

[ "$rc" -eq 0 ] || fail "codex native park: expected exit 0, got $rc"
grep -Fq 'NATIVE_WORK_OUTCOME_FILE' "$CODEX_ARGS_LOG" ||
  fail "codex native park: prompt did not tell the agent about the native outcome file ($(cat "$CODEX_ARGS_LOG"))"
jq -e '.outcome == "park" and .outcomeReference == null' < <(tail -n1 "$COMPLETE_LOG") >/dev/null ||
  fail "codex native park: marker-bound native outcome was not completed ($(cat "$COMPLETE_LOG"))"
native_outcome_file="$scenario_runner_temp/native-work-terminal-outcome.txt"
printf '<!-- agent-result:v1:park:g1:work:01DIRECTRUNNERTESTFIXTURE1/r1 -->\n<!-- attempt-claim:g1:work:01DIRECTRUNNERTESTFIXTURE1/r1 -->\n' | cmp -s - "$native_outcome_file" ||
  fail "codex native park: provider did not receive the shared native outcome contract ($(cat "$native_outcome_file" 2>/dev/null))"

diff -u - "$CODEX_SESSIONS_DIR_LOG.seed" <<'EXPECTED' || fail "codex native park: unexpected plugin or config copy"
shared plugins/cache/fixture
shared .tmp/marketplaces/fixture
private config.toml
private hooks.json
EXPECTED
echo "scenario codex-native-park: OK"

# A non-report message within the completion bound is sent byte-for-byte,
# including at exactly the bound; only one past it keeps a shortened tail and
# warns. The bound is lowered so the fixtures stay small.
export FAKE_GH_NO_MATCH=1 FAKE_NATIVE_OUTCOME=park RUN_MESSAGE_MAX_BYTES=1000
for size in 999 1000 1001; do
  park_message="$tmp/park-message-$size.txt"
  python3 -c 'import sys; n = int(sys.argv[1]); sys.stdout.write("H" + "x" * (n - 2) + "T")' "$size" > "$park_message"
  export FAKE_CODEX_LAST_MESSAGE_FILE="$park_message"
  run_scenario "codex-native-park-bound-$size" codex
  if [ "$size" -le 1000 ]; then
    jq -e --rawfile want "$park_message" '.outcome == "park" and .message == $want' < <(tail -n1 "$COMPLETE_LOG") >/dev/null ||
      fail "codex native park bound $size: a message within the bound was not sent whole ($(tail -n1 "$COMPLETE_LOG" | jq -c '{outcome, n: (.message | length)}'))"
    if grep -Fq 'Final message exceeds' "$scenario_log"; then
      fail "codex native park bound $size: a message within the bound warned as oversized"
    fi
  else
    jq -e '.outcome == "park" and (.message | length) == 984 and (.message | endswith("T")) and (.message | startswith("H") | not)' < <(tail -n1 "$COMPLETE_LOG") >/dev/null ||
      fail "codex native park bound $size: an oversized message did not keep its bounded tail ($(tail -n1 "$COMPLETE_LOG" | jq -c '{outcome, n: (.message | length)}'))"
    grep -Fq 'Final message exceeds 1000 bytes' "$scenario_log" ||
      fail "codex native park bound $size: no oversize warning"
  fi
done
unset FAKE_GH_NO_MATCH FAKE_NATIVE_OUTCOME RUN_MESSAGE_MAX_BYTES FAKE_CODEX_LAST_MESSAGE_FILE
echo "scenario codex-native-park-bound: OK"

# Temporary #2845 bridge to #2810's `intent: report`: only a native item
# whose stored spec opts into `deliverable: report` may settle a report, and
# its nonblank final message is the deliverable, with no GitHub reference.
export FAKE_GH_NO_MATCH=1 FAKE_NATIVE_OUTCOME=report
export FAKE_SPEC_EXTRA=',"deliverable":"report"'
export FAKE_CODEX_LAST_MESSAGE='# Audit findings'
run_scenario codex-native-report codex
[ "$rc" -eq 0 ] || fail "codex native report: expected exit 0, got $rc"
grep -Fq 'deliverable: report' "$CODEX_ARGS_LOG" ||
  fail "codex native report: prompt did not describe the report deliverable ($(cat "$CODEX_ARGS_LOG"))"
if grep -Fq 'answer that follow-up directly' "$CODEX_ARGS_LOG"; then
  fail "codex native report: a first round was told to answer a follow-up"
fi
jq -e '.outcome == "report" and .outcomeReference == null and (.message | contains("# Audit findings"))' < <(tail -n1 "$COMPLETE_LOG") >/dev/null ||
  fail "codex native report: report was not completed with its message ($(cat "$COMPLETE_LOG"))"
jq -e '.requested_results == ["report", "park", "no-op"]' "$scenario_runner_temp/agent-dispatch/context.json" >/dev/null ||
  fail "codex native report: brief still offered a PR result ($(cat "$scenario_runner_temp/agent-dispatch/context.json"))"
echo "scenario codex-native-report: OK"

# A provider stop after the record is a provider failure, not the report.
# When LAST_MESSAGE_FILE is the only evidence (Codex exited 0 with no CLI
# failure event), it is never stamped with `(UTC)` or wrapped in the
# retained-failure envelope, so it cannot supply an extended Codex reset.
export FAKE_CODEX_LAST_MESSAGE="You've hit your usage limit. Try again at Nov 25th, 2026 2:00 PM."
run_scenario codex-native-report-limit codex
jq -e '.outcome == "provider-limit" and ((.message | contains("(UTC)")) | not) and ((.message | contains("retained provider failure events:")) | not)' < <(tail -n1 "$COMPLETE_LOG") >/dev/null ||
  fail "codex native report limit: assistant message was stamped or wrapped as CLI evidence ($(cat "$COMPLETE_LOG"))"
export FAKE_CODEX_LAST_MESSAGE="You've hit your usage limit. Try again at Nov 25th, 2026 2:00 PM (UTC)."
run_scenario codex-native-report-limit-quoted-utc codex
jq -e '.outcome == "provider-limit" and ((.message | startswith("Provider quota or usage limit reached.")) | not)' < <(tail -n1 "$COMPLETE_LOG") >/dev/null ||
  fail "codex native report limit quoted UTC: assistant message forged the CLI failure envelope ($(cat "$COMPLETE_LOG"))"
echo "scenario codex-native-report-limit: OK"

# Ordinary report prose discussing quota errors must still settle as a report.
export FAKE_CODEX_LAST_MESSAGE="# Quota Audit Findings
Investigated RESOURCE_EXHAUSTED, insufficient_quota, and monthly spend limit errors."
run_scenario codex-native-report-quota-prose codex
jq -e '.outcome == "report" and (.message | contains("RESOURCE_EXHAUSTED"))' < <(tail -n1 "$COMPLETE_LOG") >/dev/null ||
  fail "codex native report quota prose: report discussing quota errors was reclassified ($(cat "$COMPLETE_LOG"))"
echo "scenario codex-native-report-quota-prose: OK"

# After a non-zero exit only a body ending in the report-end marker settles,
# published under the recovered header with the exit in the result.
recovered_header='> Recovered after the provider exited 1 before finishing; the content may be incomplete.'
export FAKE_REPORT_BODY=$'# Codex saved findings\n<!-- agent-result:v1:report-end:@ATTEMPT@ -->\n' FAKE_WORKER_EXIT=1 FAKE_CODEX_LAST_MESSAGE=''
run_scenario codex-native-report-nonzero-exit codex
[ "$rc" -eq 0 ] || fail "codex native report nonzero exit: expected exit 0, got $rc"
jq -e --arg header "$recovered_header" '.outcome == "report" and .message == ($header + "\n\n# Codex saved findings\n") and .recoveredAfterProviderExit == 1' < <(tail -n1 "$COMPLETE_LOG") >/dev/null ||
  fail "codex native report nonzero exit: the saved body did not settle as recovered ($(tail -n1 "$COMPLETE_LOG" | head -c 600))"
# A body without the end marker may be a draft, so it keeps the failure.
export FAKE_REPORT_BODY=$'# Codex saved findings\n'
run_scenario codex-native-report-nonzero-exit-unfinished codex
unset FAKE_REPORT_BODY FAKE_WORKER_EXIT
[ "$rc" -ne 0 ] || fail "codex native report nonzero exit unfinished: an unfinished body reported success"
jq -e '.outcome == "agent-failed" and (has("recoveredAfterProviderExit") | not)' < <(tail -n1 "$COMPLETE_LOG") >/dev/null ||
  fail "codex native report nonzero exit unfinished: wrong outcome ($(tail -n1 "$COMPLETE_LOG" | head -c 600))"
echo "scenario codex-native-report-nonzero-exit: OK"

# A runner-forced failure is not a provider exit: when Codex saves a body and
# exits 0 but the rotated credential cannot be persisted, the saved body must
# not turn that into a successful report. The body is finished (it ends in the
# report-end marker), so only the runner-forced guard keeps it unsettled.
export FAKE_REPORT_BODY=$'# Codex saved findings\n<!-- agent-result:v1:report-end:@ATTEMPT@ -->\n' FAKE_CODEX_LAST_MESSAGE='' FAKE_CODEX_PERSIST_FAIL=1
run_scenario codex-native-report-persist-failed codex
unset FAKE_REPORT_BODY FAKE_CODEX_PERSIST_FAIL
[ "$rc" -ne 0 ] || fail "codex native report persist failed: a failed credential persist reported success"
grep -Fq 'FATAL: Codex authentication persistence failed; refusing a successful outcome' "$scenario_log" ||
  fail "codex native report persist failed: the persistence failure was not logged"
if grep -q '^Submitted report' "$scenario_log"; then
  fail "codex native report persist failed: the saved body was submitted"
fi
jq -e '.outcome != "report"' < <(tail -n1 "$COMPLETE_LOG") >/dev/null ||
  fail "codex native report persist failed: wrong outcome ($(tail -n1 "$COMPLETE_LOG" | head -c 600))"
echo "scenario codex-native-report-persist-failed: OK"

# A credential fence is likewise runner-forced, even with a saved body.
export FAKE_REPORT_BODY=$'# Codex saved findings\n<!-- agent-result:v1:report-end:@ATTEMPT@ -->\n' FAKE_CODEX_LAST_MESSAGE='' FAKE_CODEX_BURNED=1
run_scenario codex-native-report-burned codex
unset FAKE_REPORT_BODY FAKE_CODEX_BURNED
[ "$rc" -ne 0 ] || fail "codex native report burned auth: a credential fence reported success"
jq -e '.outcome == "agent-failed"' < <(tail -n1 "$COMPLETE_LOG") >/dev/null ||
  fail "codex native report burned auth: wrong outcome ($(tail -n1 "$COMPLETE_LOG" | head -c 600))"
echo "scenario codex-native-report-burned: OK"

# A long report settles whole: 200 KB of multi-byte text, far past the former
# 16,384-unit cap and past the kernel's 128 KiB per-argument limit that the
# completion payload must not pass through argv.
long_report="$tmp/long-report.md"
write_long_report() {
  python3 -c 'import sys; sys.stdout.write("# Long findings\n" + "監視 finding line 😀 detail\n" * 8000 + "end of report")' > "$long_report"
  [ "$(stat -c %s "$long_report")" -gt 200000 ] || fail "codex native report long: fixture is not 200 KB"
}
write_long_report
export FAKE_CODEX_LAST_MESSAGE_FILE="$long_report"
run_scenario codex-native-report-long codex
jq -e --rawfile want "$long_report" '.outcome == "report" and .message == $want' < <(tail -n1 "$COMPLETE_LOG") >/dev/null ||
  fail "codex native report long: a 200 KB report was refused or cut ($(tail -n1 "$COMPLETE_LOG" | jq -c '{outcome, n: (.message | length)}'))"
echo "scenario codex-native-report-long: OK"

# Only a report past the completion bound is refused (never cut); the bound is
# lowered here so the fixture stays small.
write_long_report
export RUN_MESSAGE_MAX_BYTES=100000
run_scenario codex-native-report-oversized codex
unset RUN_MESSAGE_MAX_BYTES FAKE_CODEX_LAST_MESSAGE_FILE
jq -e '.outcome != "report"' < <(tail -n1 "$COMPLETE_LOG") >/dev/null ||
  fail "codex native report oversized: a report past the bound settled ($(tail -n1 "$COMPLETE_LOG" | jq -c '{outcome}'))"
echo "scenario codex-native-report-oversized: OK"
unset FAKE_CODEX_LAST_MESSAGE

export FAKE_OPENCODE_LAST_MESSAGE='# OpenCode findings'
run_scenario opencode-native-report opencode
jq -e '.outcome == "report" and (.message | contains("# OpenCode findings"))' < <(tail -n1 "$COMPLETE_LOG") >/dev/null ||
  fail "opencode native report: report was not completed ($(cat "$COMPLETE_LOG"))"
grep -Fxq 'export sess_1' "$OPENCODE_SEQUENCE_LOG" ||
  fail "opencode native report: the round's message was not read before the completion check ($(cat "$OPENCODE_SEQUENCE_LOG"))"
[ "$(cat "$OPENCODE_RUN_COUNT_FILE")" -eq 1 ] ||
  fail "opencode native report: a usable report earned a correction round"
[ "$(cat "$OPENCODE_LAST_MESSAGE_PRECHECK_LOG")" = absent ] ||
  fail "opencode native report: the pre-check wrote finalize's message file"
echo "scenario opencode-native-report: OK"

# A synthetic post-compaction turn acknowledges a report already delivered.
export FAKE_REPORT_BODY=$'# Daily digest\nAll five findings\n\n' FAKE_OPENCODE_LAST_MESSAGE='Already delivered'
run_scenario opencode-native-report-after-compaction opencode
jq -e --arg body "$FAKE_REPORT_BODY" '.outcome == "report" and .message == $body' < <(tail -n1 "$COMPLETE_LOG") >/dev/null ||
  fail "opencode native report: continuation replaced the submitted report"
export FAKE_OPENCODE_LAST_MESSAGE="You've hit your weekly limit"
run_scenario opencode-native-report-quota opencode
jq -e '.outcome == "provider-limit"' < <(tail -n1 "$COMPLETE_LOG") >/dev/null ||
  fail "opencode native report: the submitted report masked a provider limit"
# The end marker is optional at exit 0 and stripped from the settled body.
finished_body="$FAKE_REPORT_BODY"
export FAKE_REPORT_BODY="$finished_body"$'<!-- agent-result:v1:report-end:@ATTEMPT@ -->\n' FAKE_OPENCODE_LAST_MESSAGE='Already delivered'
run_scenario opencode-native-report-end-marker opencode
jq -e --arg body "$finished_body" '.outcome == "report" and .message == $body and (has("recoveredAfterProviderExit") | not)' < <(tail -n1 "$COMPLETE_LOG") >/dev/null ||
  fail "opencode native report end marker: exit 0 did not settle the stripped body ($(tail -n1 "$COMPLETE_LOG" | head -c 600))"
# Content appended after the end marker still settles at exit 0, and the
# marker line is dropped wherever it sits rather than published.
export FAKE_REPORT_BODY="$finished_body"$'<!-- agent-result:v1:report-end:@ATTEMPT@ -->\n## Appended later\n'
run_scenario opencode-native-report-end-marker-appended opencode
jq -e --arg body "$finished_body"$'## Appended later\n' '.outcome == "report" and .message == $body' < <(tail -n1 "$COMPLETE_LOG") >/dev/null ||
  fail "opencode native report end marker appended: exit 0 published the marker or lost the appended content ($(tail -n1 "$COMPLETE_LOG" | head -c 600))"
# A repeated start-marker line is this attempt's marker too, so it is dropped
# like the end marker; another attempt's marker and other comments stay, and
# the content is otherwise byte-identical.
export FAKE_REPORT_BODY=$'agent-result:v1:report:@ATTEMPT@\n'"$finished_body"$'  <!-- attempt-claim:@ATTEMPT@ -->\r\n<!-- attempt-claim:g1:work:01DIRECTRUNNERTESTFIXTURE1/r2 -->\n<!-- note -->\n<!-- agent-result:v1:report-end:@ATTEMPT@ -->\n'
run_scenario opencode-native-report-repeated-start-marker opencode
jq -e --arg body "$finished_body"$'<!-- attempt-claim:g1:work:01DIRECTRUNNERTESTFIXTURE1/r2 -->\n<!-- note -->\n' \
  '.outcome == "report" and .message == $body' < <(tail -n1 "$COMPLETE_LOG") >/dev/null ||
  fail "opencode native report repeated start marker: exit 0 published this attempt's marker or changed the content ($(tail -n1 "$COMPLETE_LOG" | head -c 600))"
# A body of this attempt's markers alone is blank, not a report, and not a
# legacy two-line record either: the provider's final message never stands
# in for it.
export FAKE_REPORT_BODY=$'<!-- agent-result:v1:report:@ATTEMPT@ -->\nattempt-claim:@ATTEMPT@\n<!-- agent-result:v1:report-end:@ATTEMPT@ -->\n'
run_scenario opencode-native-report-markers-only opencode
jq -e '.outcome == "no-deliverable"' < <(tail -n1 "$COMPLETE_LOG") >/dev/null ||
  fail "opencode native report markers only: exit 0 settled a marker-only body ($(tail -n1 "$COMPLETE_LOG" | head -c 600))"
if grep -q '^Submitted report' "$scenario_log"; then
  fail "opencode native report markers only: the marker-only body was submitted"
fi
export FAKE_REPORT_BODY="$finished_body"$'<!-- agent-result:v1:report-end:@ATTEMPT@ -->\n'
# A saved body ending in the report-end marker is the deliverable, so it
# settles even when the provider then exits non-zero or is killed at its
# deadline: published under the recovered header, with the exit recorded in
# the result and the run log.
export FAKE_OPENCODE_LAST_MESSAGE='' FAKE_OPENCODE_EXIT_CODE=1
run_scenario opencode-native-report-nonzero-exit opencode
[ "$rc" -eq 0 ] || fail "opencode native report nonzero exit: expected exit 0, got $rc"
jq -e --arg body "> Recovered after the provider exited 1 before finishing; the content may be incomplete."$'\n\n'"$finished_body" \
  '.outcome == "report" and .message == $body and .recoveredAfterProviderExit == 1' < <(tail -n1 "$COMPLETE_LOG") >/dev/null ||
  fail "opencode native report nonzero exit: the saved body did not settle as recovered ($(tail -n1 "$COMPLETE_LOG" | head -c 600))"
grep -Eq '^Submitted report attempt=.* sha256=[0-9a-f]{64} after provider exit 1$' "$scenario_log" ||
  fail "opencode native report nonzero exit: the run log did not record the provider exit"
# A body that fits the bound only without the recovered header keeps the
# failure outcome, and the log names why.
export RUN_MESSAGE_MAX_BYTES=60
run_scenario opencode-native-report-nonzero-exit-header-oversized opencode
unset RUN_MESSAGE_MAX_BYTES
[ "$rc" -ne 0 ] || fail "opencode native report header oversized: an oversized recovered report reported success"
jq -e '.outcome == "agent-failed"' < <(tail -n1 "$COMPLETE_LOG") >/dev/null ||
  fail "opencode native report header oversized: wrong outcome ($(tail -n1 "$COMPLETE_LOG" | head -c 600))"
grep -Fq 'recovered report exceeds RUN_MESSAGE_MAX_BYTES (60) once its recovered header is added' "$scenario_log" ||
  fail "opencode native report header oversized: the cause was not logged"
# Agents build the record incrementally: a body without the end marker, or
# with content appended after it, may be a draft and keeps the failure. A
# blank body is judged before the recovered header is added, so the header
# never supplies the only nonblank text.
for unfinished in no-end-marker appended-after-end-marker whitespace-body end-marker-only markers-only; do
  case "$unfinished" in
    no-end-marker) export FAKE_REPORT_BODY="$finished_body" ;;
    appended-after-end-marker) export FAKE_REPORT_BODY="$finished_body"$'<!-- agent-result:v1:report-end:@ATTEMPT@ -->\n## Appended later\n' ;;
    whitespace-body) export FAKE_REPORT_BODY=$'\n  \t\n\n<!-- agent-result:v1:report-end:@ATTEMPT@ -->\n' ;;
    end-marker-only) export FAKE_REPORT_BODY=$'<!-- agent-result:v1:report-end:@ATTEMPT@ -->\n' ;;
    markers-only) export FAKE_REPORT_BODY=$'<!-- agent-result:v1:report:@ATTEMPT@ -->\nattempt-claim:@ATTEMPT@\n<!-- agent-result:v1:report-end:@ATTEMPT@ -->\n' ;;
  esac
  run_scenario "opencode-native-report-nonzero-exit-$unfinished" opencode
  [ "$rc" -ne 0 ] || fail "opencode native report nonzero exit unfinished: an unfinished body reported success"
  jq -e '.outcome == "agent-failed"' < <(tail -n1 "$COMPLETE_LOG") >/dev/null ||
    fail "opencode native report nonzero exit unfinished: wrong outcome ($(tail -n1 "$COMPLETE_LOG" | head -c 600))"
  if grep -q '^Submitted report' "$scenario_log"; then
    fail "opencode native report nonzero exit unfinished: the unfinished body was submitted"
  fi
done
export FAKE_REPORT_BODY="$finished_body"$'<!-- agent-result:v1:report-end:@ATTEMPT@ -->\n'
# The same body with a structured backend-unreachable stop is still a
# provider-capacity failure, so the lane is held.
export FAKE_OPENCODE_BACKEND_FAILURES='LiteLLM model backend unreachable: HTTP 500: Connection error.'
run_scenario opencode-native-report-backend-unreachable opencode
unset FAKE_OPENCODE_BACKEND_FAILURES FAKE_OPENCODE_EXIT_CODE
jq -e '.outcome == "provider-capacity"' < <(tail -n1 "$COMPLETE_LOG") >/dev/null ||
  fail "opencode native report backend unreachable: the saved body masked a capacity stop ($(tail -n1 "$COMPLETE_LOG" | head -c 600))"
export FAKE_OPENCODE_SLEEP_SECONDS=2 OPENCODE_TIMEOUT_SECONDS=1 FAKE_CLOCK=1
run_scenario opencode-native-report-deadline opencode
unset FAKE_OPENCODE_SLEEP_SECONDS OPENCODE_TIMEOUT_SECONDS FAKE_CLOCK
jq -e --arg body "> Recovered after the provider exited 124 before finishing; the content may be incomplete."$'\n\n'"$finished_body" \
  '.outcome == "report" and .message == $body and .recoveredAfterProviderExit == 124' < <(tail -n1 "$COMPLETE_LOG") >/dev/null ||
  fail "opencode native report deadline: the saved body did not settle as recovered ($(tail -n1 "$COMPLETE_LOG" | head -c 600))"
grep -Eq '^Submitted report attempt=.* after provider exit 124$' "$scenario_log" ||
  fail "opencode native report deadline: the run log did not record the deadline exit"
# A deadline kill is no exemption: a structured provider stop recorded before
# it still classifies the round, so the lane is held rather than reported.
export FAKE_OPENCODE_SLEEP_SECONDS=2 OPENCODE_TIMEOUT_SECONDS=1 FAKE_CLOCK=1
export FAKE_OPENCODE_BACKEND_FAILURES='LiteLLM model backend unreachable: HTTP 500: Connection error.'
run_scenario opencode-native-report-deadline-backend-unreachable opencode
unset FAKE_OPENCODE_SLEEP_SECONDS OPENCODE_TIMEOUT_SECONDS FAKE_CLOCK FAKE_OPENCODE_BACKEND_FAILURES
jq -e '.outcome == "provider-capacity"' < <(tail -n1 "$COMPLETE_LOG") >/dev/null ||
  fail "opencode native report deadline backend unreachable: wrong outcome ($(tail -n1 "$COMPLETE_LOG" | head -c 600))"
unset FAKE_REPORT_BODY
# A legacy two-line record has no saved body: its report is the final
# message, so a failed exit keeps its failure outcome, never no-deliverable.
export FAKE_OPENCODE_LAST_MESSAGE='# Partial findings' FAKE_OPENCODE_EXIT_CODE=1
run_scenario opencode-native-report-legacy-nonzero-exit opencode
unset FAKE_OPENCODE_EXIT_CODE
[ "$rc" -ne 0 ] || fail "opencode native report legacy nonzero exit: a failed legacy record reported success"
jq -e '.outcome == "agent-failed"' < <(tail -n1 "$COMPLETE_LOG") >/dev/null ||
  fail "opencode native report legacy nonzero exit: wrong outcome ($(tail -n1 "$COMPLETE_LOG" | head -c 600))"
echo "scenario opencode-native-report-any-exit: OK"
export FAKE_OPENCODE_LAST_MESSAGE='# OpenCode findings'

# A report record whose round ended without a usable message earns the same
# correction as Claude and Codex; the corrected round's report settles.
export FAKE_BRIEF_NO_RESUME=1 FAKE_OPENCODE_EXPORT_TEXT=$' \n '
export FAKE_CLOCK=1 FAKE_OPENCODE_ELAPSED=1 OPENCODE_TIMEOUT_SECONDS=5
run_scenario opencode-native-report-blank-correction opencode
unset FAKE_OPENCODE_EXPORT_TEXT FAKE_CLOCK FAKE_OPENCODE_ELAPSED OPENCODE_TIMEOUT_SECONDS
[ "$(cat "$OPENCODE_RUN_COUNT_FILE")" -eq 2 ] ||
  fail "opencode native report blank: an unusable report skipped its correction round"
grep -q -- 'run --standalone --model homelab/default --session ses_new_1 --auto Continue the same authorized task.*repeated as your final response' "$OPENCODE_ARGS_LOG" ||
  fail "opencode native report blank: correction did not continue the round's session asking for the report ($(cat "$OPENCODE_ARGS_LOG"))"
jq -e '.outcome == "report" and (.message | contains("# OpenCode findings"))' < <(tail -n1 "$COMPLETE_LOG") >/dev/null ||
  fail "opencode native report blank: the corrected report did not settle ($(cat "$COMPLETE_LOG"))"
echo "scenario opencode-native-report-blank-correction: OK"

# An unreadable export -- a failed command or an empty one -- cannot judge
# the message; the record decides as before and finalize's capture remains
# authoritative.
for export_fault in FAIL EMPTY; do
  export "FAKE_OPENCODE_EXPORT_$export_fault=1"
  run_scenario "opencode-native-report-export-${export_fault,,}" opencode
  unset "FAKE_OPENCODE_EXPORT_$export_fault"
  grep -Fxq 'export ses_new_1' "$OPENCODE_SEQUENCE_LOG" ||
    fail "opencode native report export $export_fault: the pre-check never read the round ($(cat "$OPENCODE_SEQUENCE_LOG"))"
  [ "$(cat "$OPENCODE_RUN_COUNT_FILE")" -eq 1 ] ||
    fail "opencode native report export $export_fault: an unjudged report earned a correction round"
  jq -e '.outcome == "report"' < <(tail -n1 "$COMPLETE_LOG") >/dev/null ||
    fail "opencode native report export $export_fault: finalize's report did not settle ($(cat "$COMPLETE_LOG"))"
done
unset FAKE_BRIEF_NO_RESUME FAKE_OPENCODE_LAST_MESSAGE
echo "scenario opencode-native-report-export-failure: OK"

# The former 16,384-unit message cap is gone: a longer report settles whole
# on every provider path.
export FAKE_OPENCODE_LAST_MESSAGE="# Title$(printf '%*s' 40000 '' | tr ' ' x)"
run_scenario opencode-native-report-long opencode
unset FAKE_OPENCODE_LAST_MESSAGE
jq -e '.outcome == "report" and (.message | length) == 40007 and (.message | startswith("# Title"))' < <(tail -n1 "$COMPLETE_LOG") >/dev/null ||
  fail "opencode native report long: a 40,007-character report was refused or cut ($(tail -n1 "$COMPLETE_LOG" | jq -c '{outcome, n: (.message | length)}'))"
echo "scenario opencode-native-report-long: OK"

# The report record's two marker lines are accepted in either order, bare or
# wrapped, with surrounding whitespace and CR; each must name this attempt.
export FAKE_REPORT_BODY=$'# Daily digest\nAll five findings\n\n' FAKE_OPENCODE_LAST_MESSAGE='Report saved.'
for shape in reversed bare crlf; do
  case "$shape" in
    reversed) export FAKE_NATIVE_RECORD=$'<!-- attempt-claim:@ATTEMPT@ -->\n<!-- agent-result:v1:report:@ATTEMPT@ -->\n' ;;
    bare) export FAKE_NATIVE_RECORD=$'agent-result:v1:report:@ATTEMPT@\nattempt-claim:@ATTEMPT@\n' ;;
    crlf) export FAKE_NATIVE_RECORD=$'  <!-- agent-result:v1:report:@ATTEMPT@ -->  \r\n<!--attempt-claim:@ATTEMPT@-->\t\r\n' ;;
  esac
  run_scenario "opencode-native-report-marker-$shape" opencode
  [ "$rc" -eq 0 ] || fail "opencode native report marker $shape: expected exit 0, got $rc"
  jq -e --arg body "$FAKE_REPORT_BODY" '.outcome == "report" and .message == $body' < <(tail -n1 "$COMPLETE_LOG") >/dev/null ||
    fail "opencode native report marker $shape: the saved body did not settle ($(tail -n1 "$COMPLETE_LOG" | head -c 600))"
  [ "$(cat "$OPENCODE_RUN_COUNT_FILE")" -eq 1 ] ||
    fail "opencode native report marker $shape: a reformatted record spent the correction round"
done
# A claim without the attempt's generation prefix, naming another attempt, or
# padded with non-ASCII whitespace (NBSP) is not this attempt's record: it
# never settles and, at exit 0, still earns the correction round.
export FAKE_BRIEF_NO_RESUME=1 FAKE_CLOCK=1 FAKE_OPENCODE_ELAPSED=1 OPENCODE_TIMEOUT_SECONDS=5
for shape in unprefixed other-attempt nbsp; do
  case "$shape" in
    nbsp) export FAKE_NATIVE_RECORD=$'<!-- agent-result:v1:report:@ATTEMPT@ -->\xc2\xa0\n<!-- attempt-claim:@ATTEMPT@ -->\n' ;;
    unprefixed) export FAKE_NATIVE_RECORD=$'<!-- agent-result:v1:report:@ATTEMPT@ -->\n<!-- attempt-claim:work:01DIRECTRUNNERTESTFIXTURE1/r1 -->\n' ;;
    other-attempt) export FAKE_NATIVE_RECORD=$'<!-- agent-result:v1:report:@ATTEMPT@ -->\n<!-- attempt-claim:g1:work:01DIRECTRUNNERTESTFIXTURE1/r2 -->\n' ;;
  esac
  run_scenario "opencode-native-report-marker-$shape" opencode
  jq -e '.outcome != "report"' < <(tail -n1 "$COMPLETE_LOG") >/dev/null ||
    fail "opencode native report marker $shape: a record for another attempt settled ($(tail -n1 "$COMPLETE_LOG" | head -c 600))"
  [ "$(cat "$OPENCODE_RUN_COUNT_FILE")" -eq 2 ] ||
    fail "opencode native report marker $shape: a misbound record did not earn the correction round"
done
unset FAKE_BRIEF_NO_RESUME FAKE_CLOCK FAKE_OPENCODE_ELAPSED OPENCODE_TIMEOUT_SECONDS
# Park and no-op records stay byte-exact: their pair followed by a body is
# not a report, and a bare park pair is not a park.
for shape in park no-op; do
  export FAKE_NATIVE_RECORD="<!-- agent-result:v1:$shape:@ATTEMPT@ -->"$'\n<!-- attempt-claim:@ATTEMPT@ -->\n'
  run_scenario "opencode-native-report-marker-$shape-body" opencode
  jq -e '.outcome != "report" and .outcome != "park" and .outcome != "no-op"' < <(tail -n1 "$COMPLETE_LOG") >/dev/null ||
    fail "opencode native report marker $shape with a body settled ($(tail -n1 "$COMPLETE_LOG" | head -c 600))"
done
unset FAKE_REPORT_BODY FAKE_OPENCODE_LAST_MESSAGE
export FAKE_NATIVE_RECORD=$'agent-result:v1:park:@ATTEMPT@\nattempt-claim:@ATTEMPT@\n'
run_scenario opencode-native-report-marker-bare-park opencode
unset FAKE_NATIVE_RECORD
jq -e '.outcome != "park"' < <(tail -n1 "$COMPLETE_LOG") >/dev/null ||
  fail "opencode native report marker bare park: a bare park pair settled ($(tail -n1 "$COMPLETE_LOG" | head -c 600))"
echo "scenario opencode-native-report-marker-forms: OK"

export FAKE_CODEX_LAST_MESSAGE=$' \n '
run_scenario codex-native-report-blank codex
jq -e '.outcome != "report"' < <(tail -n1 "$COMPLETE_LOG") >/dev/null ||
  fail "codex native report blank: a blank message settled a report ($(cat "$COMPLETE_LOG"))"
echo "scenario codex-native-report-blank: OK"

cjk="# 報告$(python3 -c 'print("監" * 5997, end="")')"
export FAKE_CODEX_LAST_MESSAGE="$cjk"
run_scenario codex-native-report-cjk codex
jq -e --arg cjk "$cjk" '.outcome == "report" and .message == $cjk' < <(tail -n1 "$COMPLETE_LOG") >/dev/null ||
  fail "codex native report cjk: a 6000-character, 18000-byte report was refused or cut"
echo "scenario codex-native-report-cjk: OK"

export FAKE_CODEX_LAST_MESSAGE="$(python3 -c 'print("😀" * 8192 + "x", end="")')"
run_scenario codex-native-report-surrogate codex
jq -e '.outcome == "report" and (.message | length) == 8193' < <(tail -n1 "$COMPLETE_LOG") >/dev/null ||
  fail "codex native report surrogate: 16385 UTF-16 units were refused or cut"
echo "scenario codex-native-report-surrogate: OK"

unset FAKE_SPEC_EXTRA
export FAKE_CODEX_LAST_MESSAGE='# Audit findings'
run_scenario codex-native-report-unopted codex
unset FAKE_GH_NO_MATCH FAKE_NATIVE_OUTCOME FAKE_CODEX_LAST_MESSAGE
if grep -Fq 'deliverable: report' "$CODEX_ARGS_LOG"; then
  fail "codex native report unopted: prompt offered a report without the opt-in"
fi
jq -e '.outcome != "report"' < <(tail -n1 "$COMPLETE_LOG") >/dev/null ||
  fail "codex native report unopted: an unopted item settled a report ($(cat "$COMPLETE_LOG"))"
echo "scenario codex-native-report-unopted: OK"

# A reply on a delivered report asks for a scoped, self-contained answer
# rather than a whole new report; the answer is still the report record's
# final message.
export FAKE_GH_NO_MATCH=1 FAKE_NATIVE_OUTCOME=report FAKE_MODE=reply
export FAKE_SPEC_EXTRA=',"deliverable":"report"'
export FAKE_REPLY='Explain finding 3 in more detail'
export FAKE_CODEX_LAST_MESSAGE='Finding 3 means the retry path skips the lease check.'
run_scenario codex-native-report-followup codex
unset FAKE_GH_NO_MATCH FAKE_NATIVE_OUTCOME FAKE_MODE FAKE_SPEC_EXTRA FAKE_REPLY FAKE_CODEX_LAST_MESSAGE
for expected in 'Explain finding 3 in more detail' 'answer that follow-up directly' \
  'make it self-contained' 'finish the full' 'or your complete answer to a follow-up'; do
  grep -Fq "$expected" "$CODEX_ARGS_LOG" ||
    fail "codex native report follow-up: prompt lacks '$expected' ($(cat "$CODEX_ARGS_LOG"))"
done
jq -e '.outcome == "report" and (.message | contains("Finding 3 means"))' < <(tail -n1 "$COMPLETE_LOG") >/dev/null ||
  fail "codex native report follow-up: the answer did not settle as the report ($(cat "$COMPLETE_LOG"))"
echo "scenario codex-native-report-followup: OK"

# Without the earlier conversation the agent cannot see the report it would
# be answering about, so a fresh reply round rebuilds the full report.
export FAKE_GH_NO_MATCH=1 FAKE_NATIVE_OUTCOME=report FAKE_MODE=reply FAKE_BRIEF_NO_RESUME=1
export FAKE_SPEC_EXTRA=',"deliverable":"report"'
export FAKE_REPLY='Explain finding 3 in more detail'
export FAKE_CODEX_LAST_MESSAGE='# Full report addressing finding 3'
run_scenario codex-native-report-followup-fresh codex
unset FAKE_GH_NO_MATCH FAKE_NATIVE_OUTCOME FAKE_MODE FAKE_BRIEF_NO_RESUME FAKE_SPEC_EXTRA FAKE_REPLY FAKE_CODEX_LAST_MESSAGE
if grep -Fq 'answer that follow-up directly' "$CODEX_ARGS_LOG"; then
  fail "codex native report fresh follow-up: a session without the report was told to answer alone"
fi
grep -Fq 'Produce the full report and address the reply within it' "$CODEX_ARGS_LOG" ||
  fail "codex native report fresh follow-up: prompt did not ask for the full report ($(cat "$CODEX_ARGS_LOG"))"
# A reply round without the earlier conversation reads the protocol afresh,
# implementation reference included.
grep -Fq 'implementation reference at $AGENT_PROTOCOL_IMPLEMENT_PATH' "$CODEX_ARGS_LOG" ||
  fail "codex native report fresh follow-up: fresh reply prompt did not name the implementation reference"
echo "scenario codex-native-report-followup-fresh: OK"

fi
if [[ ${1:-} != --providers ]]; then
# The QueueExecutor adapter must enforce the OpenCode budget bound
# locally. A short override makes this regression deterministic without
# waiting 80 minutes: timeout sends TERM to the trusted CLI, then the runner
# finalizes and reports the failed/no-deliverable run instead of wedging a
# queue slot indefinitely.
export FAKE_OPENCODE_SLEEP_SECONDS=2
export OPENCODE_TIMEOUT_SECONDS=1 FAKE_GH_NO_MATCH=1 FAKE_CLOCK=1
run_scenario opencode-timeout opencode
unset FAKE_OPENCODE_SLEEP_SECONDS OPENCODE_TIMEOUT_SECONDS FAKE_GH_NO_MATCH FAKE_CLOCK

[ "$rc" -ne 0 ] || fail "opencode timeout: expected a non-zero exit, got 0"
[ -f "$COMPLETE_LOG" ] || fail "opencode timeout: direct-runner.sh never called POST .../complete"
grep -q '"outcome":"agent-timeout"' "$COMPLETE_LOG" ||
  fail "opencode timeout: complete call did not report agent-timeout ($(cat "$COMPLETE_LOG"))"

echo "scenario opencode-timeout: OK"


export FAKE_OPENCODE_INIT_EXIT=1
run_scenario opencode-init-failure opencode
unset FAKE_OPENCODE_INIT_EXIT
[ "$rc" -ne 0 ] || fail "OpenCode initialization failure was ignored"
[ ! -s "$OPENCODE_ARGS_LOG" ] || fail "agent ran after database initialization failure"
grep -q '"outcome":"runner-failed"' "$COMPLETE_LOG" || fail "initialization failure misclassified"

# A GitHub reply keeps its anchor, mode, reply/runbook/context, and exact
# marker lookup when it travels through the same direct runner. The marker is
# deliberately a comment rather than a PR here, proving the native verifier
# receives NUM and MODE rather than the native-work defaults.
export FAKE_ANCHOR=github
export FAKE_MODE=reply
export FAKE_REPLY='/opencode report the current status'
export FAKE_RUNBOOK='status-runbook'
export FAKE_CONTEXT='from a GitHub comment'
export FAKE_GH_NO_MATCH=1
export FAKE_GH_MARKER_COMMENT=1
run_scenario github-reply opencode
unset FAKE_ANCHOR FAKE_MODE FAKE_REPLY FAKE_RUNBOOK FAKE_CONTEXT FAKE_GH_NO_MATCH FAKE_GH_MARKER_COMMENT

[ "$rc" -eq 0 ] || fail "github reply: expected exit 0, got $rc"
context_path="$scenario_runner_temp/agent-dispatch/context.json"
jq -e '.anchor.type == "issue" and .anchor.number == 42 and .mode == "reply" and .reply == "/opencode report the current status" and .runbook == "status-runbook" and .context == "from a GitHub comment"' \
  "$context_path" >/dev/null ||
  fail "github reply: prepare context lost the anchor or dispatch parameters ($(cat "$context_path"))"
jq -e '.outcome == "comment" and .outcomeReference == {kind:"comment",number:42,id:99,url:"https://github.com/octo/example/issues/42#issuecomment-99"}' < <(tail -n1 "$COMPLETE_LOG") >/dev/null ||
  fail "github reply: marker-bound comment was misclassified ($(cat "$COMPLETE_LOG"))"

echo "scenario github-reply: OK"

# Structured reply terminal outcomes retain their dedicated semantics rather
# than being flattened to a generic comment. Both are valid successful
# executions, so the runner must also preserve its zero exit status.
export FAKE_ANCHOR=github
export FAKE_MODE=reply
export FAKE_GH_NO_MATCH=1
export FAKE_GH_MARKER_COMMENT=1
export FAKE_GH_MARKER_NO_OP=1
run_scenario github-reply-no-op opencode
unset FAKE_ANCHOR FAKE_MODE FAKE_GH_NO_MATCH FAKE_GH_MARKER_COMMENT FAKE_GH_MARKER_NO_OP

[ "$rc" -eq 0 ] || fail "github reply no-op: expected exit 0, got $rc"
jq -e '.outcome == "no-op" and .outcomeReference == {kind:"comment",number:42,id:99,url:"https://github.com/octo/example/issues/42#issuecomment-99"}' < <(tail -n1 "$COMPLETE_LOG") >/dev/null ||
  fail "github reply no-op: marker-bound no-op was misclassified ($(cat "$COMPLETE_LOG"))"

echo "scenario github-reply-no-op: OK"

export FAKE_ANCHOR=github
export FAKE_MODE=reply
export FAKE_GH_NO_MATCH=1
export FAKE_GH_MARKER_COMMENT=1
export FAKE_GH_MARKER_PARK=1
run_scenario github-reply-park opencode
unset FAKE_ANCHOR FAKE_MODE FAKE_GH_NO_MATCH FAKE_GH_MARKER_COMMENT FAKE_GH_MARKER_PARK

[ "$rc" -eq 0 ] || fail "github reply park: expected exit 0, got $rc"
jq -e '.outcome == "park" and .outcomeReference == {kind:"comment",number:42,id:99,url:"https://github.com/octo/example/issues/42#issuecomment-99"}' < <(tail -n1 "$COMPLETE_LOG") >/dev/null ||
  fail "github reply park: marker-bound park was misclassified ($(cat "$COMPLETE_LOG"))"

echo "scenario github-reply-park: OK"

# A structured park overrides a same-attempt PR, but preserves that PR as
# the reference for the control plane's human-facing blocker record.
export FAKE_ANCHOR=github
export FAKE_MODE=implement
export FAKE_GH_MARKER_COMMENT=1
export FAKE_GH_MARKER_PARK=1
run_scenario github-pr-park opencode
unset FAKE_ANCHOR FAKE_MODE FAKE_GH_MARKER_COMMENT FAKE_GH_MARKER_PARK

[ "$rc" -eq 0 ] || fail "github PR park: expected exit 0, got $rc"
jq -e '.outcome == "park" and .outcomeReference == {kind:"pull-request",number:12,related:[{kind:"comment",number:42,id:99,url:"https://github.com/octo/example/issues/42#issuecomment-99"}]}' < <(tail -n1 "$COMPLETE_LOG") >/dev/null ||
  fail "github PR park: park did not override the PR while retaining its reference ($(cat "$COMPLETE_LOG"))"
# #3706: a human-authored PR's description is not evidence; the prompt says
# which deliverable counts there.
grep -Fq 'its description does not count as your deliverable' "$OPENCODE_ARGS_LOG" ||
  fail "github PR park: implement prompt did not name the human-authored PR deliverable"

echo "scenario github-pr-park: OK"

# Review mode must preserve the pull-request anchor and query its review
# evidence; a review dispatch is settled only by a review or a park.
export FAKE_ANCHOR=github
export FAKE_MODE=review
export FAKE_GITHUB_PR=1
export FAKE_GH_NO_MATCH=1
export FAKE_GH_MARKER_REVIEW=1
run_scenario github-review-old-console opencode
[ "$rc" -eq 0 ] || fail "github review on old Console: expected exit 0, got $rc"
[ "$(cat "$OPENCODE_ENV_LOG.reviewer")" = 'agent-lcars[bot]' ] ||
  fail "github review on old Console: publishing actor was not the fleet App"

FAKE_REVIEWER_CHECKOUT=1 FAKE_CHECKOUT_ON_OLD_CONSOLE=1 run_scenario github-review-mixed-console opencode
[ "$rc" -ne 0 ] || fail "dedicated checkout unexpectedly succeeded against old Console"
[ ! -e "$OPENCODE_ENV_LOG.reviewer" ] || fail "provider launched after dedicated checkout was refused"
[ -s "$CHECKOUT_TOKEN_REQUEST_LOG.routes" ] &&
  ! grep -vxF reviewer-checkout-token "$CHECKOUT_TOKEN_REQUEST_LOG.routes" ||
  fail "dedicated review attempted a fleet checkout"

# Production pins OpenCode 2 (runner-image/opencode-version), whose review
# overlay is review-overlay-v2.json; exercise that one.
FIXTURE_OPENCODE_PIN=2.4.2 FAKE_OPENCODE_VERSION=2.4.2 \
  FAKE_REVIEWER_CHECKOUT=1 run_scenario github-review opencode
unset FAKE_ANCHOR FAKE_MODE FAKE_GITHUB_PR FAKE_GH_NO_MATCH FAKE_GH_MARKER_REVIEW
[ "$(cat "$OPENCODE_ENV_LOG.reviewer")" = 'agent-lcars-reviewer[bot]' ] ||
  fail "github review on compatible Console: publishing actor was not the reviewer App"
[ -f "$scenario_runner_temp/reviewer-checkout-v2" ] ||
  fail "github review: runner did not negotiate the brokered (v2) review checkout"
grep -Fq 'lcars work review submit --commit' "$OPENCODE_ARGS_LOG" ||
  fail "github review: prompt did not direct publication through the Console"

[ "$rc" -eq 0 ] || fail "github review: expected exit 0, got $rc"
context_path="$scenario_runner_temp/agent-dispatch/context.json"
jq -e '.anchor.type == "pull-request" and .anchor.number == 42 and .mode == "review"' \
  "$context_path" >/dev/null ||
  fail "github review: prepare context lost the PR anchor or review mode ($(cat "$context_path"))"
jq -e '.requested_results == ["review", "park"]' "$context_path" >/dev/null ||
  fail "github review: brief offered an outcome that cannot settle a review"
grep -Fq 'Submit a GitHub pull-request' "$OPENCODE_ARGS_LOG" ||
  fail "github review: review prompt did not require a pull-request review ($(cat "$OPENCODE_ARGS_LOG"))"
if grep -Fq 'its description does not count as your deliverable' "$OPENCODE_ARGS_LOG"; then
  fail "github review: review prompt carried the implement-only PR comment instruction"
fi
grep -Fq 'Do not use the NO-OP comment path' "$OPENCODE_ARGS_LOG" ||
  fail "github review: review prompt did not forbid the NO-OP comment path ($(cat "$OPENCODE_ARGS_LOG"))"
grep -Fq 'the pull-request review body must contain this exact literal' "$OPENCODE_ARGS_LOG" ||
  fail "github review: review prompt did not require the marker on the review body ($(cat "$OPENCODE_ARGS_LOG"))"
grep -Fq 'the Anthropic review procedure at $AGENT_REVIEW_PATH' "$OPENCODE_ARGS_LOG" ||
  fail "github review: provider was not directed to the trusted review procedure"
# A review reads the core protocol and the review procedure, never the
# implementation companion (agent-protocol §0).
grep -Fq 'the shared protocol at $AGENT_PROTOCOL_PATH' "$OPENCODE_ARGS_LOG" ||
  fail "github review: review prompt did not name the shared protocol"
grep -Fq 'Read each file once, in its own read.' "$OPENCODE_ARGS_LOG" ||
  fail "github review: review prompt did not ask for one read per file"
if grep -Fq 'AGENT_PROTOCOL_IMPLEMENT_PATH' "$OPENCODE_ARGS_LOG" "$scenario_runner_temp/runtime-env"; then
  fail "github review: a review dispatch was given the implementation reference"
fi
expected_revision=$(cat "$baked/agents/shared/skills/agent-protocol/reference/anthropic-code-review/revision")
grep -Fq "cite the packaged upstream revision $expected_revision." "$OPENCODE_ARGS_LOG" ||
  fail "github review: missing packaged revision in the coordinator prompt"
# OpenCode reviews in one session (the adapter's single-pass variant): its
# coordinator may start no child, and nothing in its brief may tell it to wait
# on one -- such a turn never resumes and publishes no verdict
# (homelab#4198, homelab#4284).
jq -e '.default_agent == "lcars-review-coordinator" and (.agents | keys) == ["lcars-review-coordinator"] and
  ((.experimental.subagent_depth // 0) == 0) and
  (.agents[.default_agent].permissions | any(.action == "subagent" and .resource == "*" and .effect == "deny")) and
  (.agents[.default_agent].permissions | all(.effect == "deny"))' "$OPENCODE_ENV_LOG.config" >/dev/null ||
  fail "github review: OpenCode review coordinator can still delegate to a child ($(cat "$OPENCODE_ENV_LOG.config"))"
grep -Fxq "AGENT_REVIEW_PATH=$review_package/opencode.md" "$scenario_runner_temp/runtime-env" ||
  fail "github review: OpenCode did not receive its single-pass review procedure"
grep -Fq 'start no child session and' "$OPENCODE_ARGS_LOG" ||
  fail "github review: OpenCode prompt did not keep the review in one session"
if grep -Eiq 'wait (for|on) (all|the|each|every|spawned)|yield the coordinator|subagent' "$OPENCODE_ARGS_LOG" "$repo_root/agents/opencode/instructions.md"; then
  fail "github review: OpenCode brief instructs waiting on or delegating to a child"
fi
jq -e '.provider.homelab.models.default.options.reasoningEffort == "medium"' "$scenario_runner_temp/opencode-proxy/config/opencode.json" >/dev/null ||
  fail "github review: OpenCode review reasoning budget was not configured"
jq -e '.outcome == "review" and .outcomeReference == {kind:"review",number:42,id:100,url:"https://github.com/octo/example/pull/42#pullrequestreview-100"}' < <(tail -n1 "$COMPLETE_LOG") >/dev/null ||
  fail "github review: marker-bound review was misclassified ($(cat "$COMPLETE_LOG"))"

# A review stamped with the attempt marker by a different bot identity must not
# settle a run whose negotiated reviewer actor is agent-lcars-reviewer[bot].
FAKE_ANCHOR=github FAKE_MODE=review FAKE_GITHUB_PR=1 FAKE_GH_NO_MATCH=1 \
  FAKE_GH_MARKER_REVIEW=1 FAKE_REVIEWER_CHECKOUT=1 \
  FAKE_GH_REVIEW_LOGIN='agent-lcars[bot]' \
  FAKE_CLOCK=1 FAKE_WORKER_ELAPSED=1200 \
  run_scenario github-review-wrong-actor opencode
[ "$rc" -ne 0 ] || fail "github review wrong actor: accepted review from implementation bot"
jq -e '.outcome == "no-deliverable"' < <(tail -n1 "$COMPLETE_LOG") >/dev/null ||
  fail "github review wrong actor: expected no-deliverable ($(tail -n1 "$COMPLETE_LOG"))"

# #3706: a review delivered as a marker-stamped PR comment is no review. It
# must not settle as a successful `comment` while the PR stays blocked.
FAKE_ANCHOR=github FAKE_MODE=review FAKE_GITHUB_PR=1 \
  FAKE_GH_MARKER_COMMENT=1 FAKE_REVIEWER_CHECKOUT=1 \
  FAKE_CLOCK=1 FAKE_WORKER_ELAPSED=1200 \
  run_scenario github-review-as-comment opencode
[ "$rc" -ne 0 ] || fail "github review as comment: accepted a PR comment as the review"
jq -e '.outcome == "no-deliverable"' < <(tail -n1 "$COMPLETE_LOG") >/dev/null ||
  fail "github review as comment: expected no-deliverable ($(tail -n1 "$COMPLETE_LOG"))"

echo "scenario github-review: OK"

# A review run checks out and reviews the exact commit it was dispatched for.
review_head=$(printf 'a%.0s' {1..40})
FAKE_ANCHOR=github FAKE_MODE=review FAKE_GITHUB_PR=1 FAKE_GH_MARKER_REVIEW=1 \
  FAKE_REVIEWER_CHECKOUT=1 FAKE_REVIEW_HEAD="$review_head" \
  FAKE_CLOCK=1 FAKE_WORKER_ELAPSED=1 \
  run_scenario github-review-head claude
grep -q -- "fetch --quiet --filter=blob:none origin $review_head" "$scenario_runner_temp/git-review-head.log" ||
  fail "review head: the dispatched commit was not fetched"
grep -q -- "checkout --quiet --detach $review_head" "$scenario_runner_temp/git-review-head.log" ||
  fail "review head: the dispatched commit was not checked out"
grep -Fq "Review exactly commit $review_head" "$CLAUDE_ARGS_LOG" ||
  fail "review head: the prompt did not name the dispatched commit"
grep -Fq "commit_id to $review_head" "$CLAUDE_ARGS_LOG" ||
  fail "review head: the prompt did not bind commit_id"

# A head that cannot be fetched (force-pushed away) fails the run before any
# provider starts, so recovery reviews the current head instead.
FAKE_ANCHOR=github FAKE_MODE=review FAKE_GITHUB_PR=1 FAKE_GH_NO_MATCH=1 \
  FAKE_REVIEWER_CHECKOUT=1 FAKE_REVIEW_HEAD="$review_head" FAKE_GIT_FETCH_FAIL=1 \
  run_scenario github-review-head-gone claude
[ "$rc" -ne 0 ] || fail "review head gone: the run did not fail"
grep -q "could not check out the review head" "$scenario_log" ||
  fail "review head gone: the failure was not named"
grep -Fq "Could not fetch the review head $review_head" "$COMPLETE_LOG" ||
  fail "review head gone: completion did not carry the named failure ($(cat "$COMPLETE_LOG"))"
echo "scenario github-review-head: OK"

export FIXTURE_OPENCODE_PIN=2.4.2 FAKE_OPENCODE_VERSION=2.4.2
export OPENCODE_CONFIG_CONTENT='{"automations":true}'
run_scenario implement-delegation-policy opencode
unset FIXTURE_OPENCODE_PIN FAKE_OPENCODE_VERSION OPENCODE_CONFIG_CONTENT
jq -e '.automations == false' "$OPENCODE_ENV_LOG.config" >/dev/null ||
  fail "implement delegation policy: OpenCode inline config must force automations off"
[ "$rc" -eq 0 ] || fail "implement delegation policy: expected exit 0, got $rc"
jq -e '.agents["lcars-review-coordinator"] == null and .default_agent == null' "$OPENCODE_ENV_LOG.config" >/dev/null ||
  fail "implement delegation policy: review-only inline agent settings leaked into implementation"
jq -e '.permission.task == "deny" and .permission.subagent == "deny" and .permission.execute == "deny"' "$scenario_runner_temp/opencode-proxy/config/opencode.json" >/dev/null ||
  fail "implement delegation policy: review-only task permission leaked into implementation"
jq -e '(.provider.homelab.models.default.options.reasoningEffort // null) == null' "$scenario_runner_temp/opencode-proxy/config/opencode.json" >/dev/null ||
  fail "implement delegation policy: review reasoning budget leaked into implementation"

# --- Scenario 1b: GitHub-Actions temp environment absent -------------------
# A direct-mode container is started by Docker rather than GitHub Actions, so
# it has no inherited RUNNER_TEMP. Its own fallback must be exported before
# prepare-dispatch runs; otherwise it fails after clone with
# "RUNNER_TEMP is required" and leaves the claimed work item to time out.
export FAKE_MISSING_RUNNER_TEMP=1
run_scenario missing-runner-temp
unset FAKE_MISSING_RUNNER_TEMP

[ "$rc" -eq 0 ] || fail "missing-runner-temp: expected exit 0, got $rc"
[ -f "$scenario_runner_temp/agent-dispatch/context.json" ] ||
  fail "missing-runner-temp: prepare-dispatch did not create its context"
[ -f "$COMPLETE_LOG" ] ||
  fail "missing-runner-temp: direct-runner.sh never called POST .../complete"
grep -q '"outcome":"pull-request"' "$COMPLETE_LOG" ||
  fail "missing-runner-temp: complete call did not report outcome: pull-request ($(cat "$COMPLETE_LOG"))"

echo "scenario missing-runner-temp: OK"

# --- Scenario 1c: console endpoint is mandatory -----------------------------
# Runner images carry no production console default. The launcher provides the
# endpoint explicitly, and an incomplete launch must fail before any API call.
export FAKE_MISSING_CONSOLE_URL=1
run_scenario missing-console-url
unset FAKE_MISSING_CONSOLE_URL

[ "$rc" -ne 0 ] || fail "missing-console-url: expected missing URL failure"
[ ! -f "$COMPLETE_LOG" ] ||
  fail "missing-console-url: runner contacted the API without a console URL"

echo "scenario missing-console-url: OK"

# --- Scenario 1c: no resume in the brief -------------------------------------
# A brief with no `resume` field must leave direct-runner.sh byte-identical
# to today: no `runner resume` invocation, and claude receives no --resume
# flag at all.
export FAKE_BRIEF_NO_RESUME=1
run_scenario no-resume
unset FAKE_BRIEF_NO_RESUME

[ "$rc" -eq 0 ] || fail "no-resume: expected exit 0, got $rc"
if grep -q -- 'runner resume' "$NODE_ARGS_LOG" 2>/dev/null; then
  fail "no-resume: runner resume was invoked despite no resume field in the brief ($(cat "$NODE_ARGS_LOG"))"
fi
if grep -q -- '--resume' "$CLAUDE_ARGS_LOG" 2>/dev/null; then
  fail "no-resume: claude was passed --resume despite no resume field in the brief ($(cat "$CLAUDE_ARGS_LOG"))"
fi

echo "scenario no-resume: OK"

# --- Scenario 1d: requested resume must fail closed --------------------------
# A restore error must settle this attempt as no-deliverable instead of
# silently replacing it with a fresh Claude dispatch.
export FAKE_RESUME_FAIL=1
run_scenario resume-failed
unset FAKE_RESUME_FAIL

[ "$rc" -ne 0 ] || fail "resume-failed: expected a restore failure"
[ -f "$COMPLETE_LOG" ] || fail "resume-failed: direct-runner.sh never called POST .../complete"
grep -q '"outcome":"runner-failed"' "$COMPLETE_LOG" ||
  fail "resume-failed: complete call did not report runner-failed ($(cat "$COMPLETE_LOG"))"
[ ! -f "$CLAUDE_ARGS_LOG" ] ||
  fail "resume-failed: claude started after a failed restore ($(cat "$CLAUDE_ARGS_LOG"))"

echo "scenario resume-failed: OK"

# A sidecar bug that exits successfully but produces no local transcript path
# is also not permission to start a fresh session.
export FAKE_RESUME_EMPTY=1
run_scenario resume-empty
unset FAKE_RESUME_EMPTY

[ "$rc" -ne 0 ] || fail "resume-empty: expected an empty restore failure"
[ -f "$COMPLETE_LOG" ] || fail "resume-empty: direct-runner.sh never called POST .../complete"
grep -q '"outcome":"runner-failed"' "$COMPLETE_LOG" ||
  fail "resume-empty: complete call did not report runner-failed ($(cat "$COMPLETE_LOG"))"
[ ! -f "$CLAUDE_ARGS_LOG" ] ||
  fail "resume-empty: claude started after an empty restore ($(cat "$CLAUDE_ARGS_LOG"))"

echo "scenario resume-empty: OK"

# --- Scenario 1e: a resumed reply round gets the human's turn as its prompt,
# and the agent's final message is captured onto the completion payload ----
# A native reply round (mode:reply, a non-empty reply, and a resume request
# the brief carries) must get the reply prompt, not the generic "work the
# routed anchor" one -- and whatever claude prints to stdout must reach
# /complete as `message`.
export FAKE_MODE=reply
export FAKE_REPLY='Use Firestore.'
export FAKE_REPLY_CHANNEL='console'
export FAKE_REPLY_PRINCIPAL='user:jlapenna'
export FAKE_CLAUDE_STDOUT="Which database should I use?
PARK waiting on the maintainer"
run_scenario reply-prompt
unset FAKE_MODE FAKE_REPLY FAKE_REPLY_CHANNEL FAKE_REPLY_PRINCIPAL FAKE_CLAUDE_STDOUT

[ "$rc" -eq 0 ] || fail "reply-prompt: expected exit 0, got $rc"
grep -q -- '--resume sess_1' "$CLAUDE_ARGS_LOG" 2>/dev/null ||
  fail "reply-prompt: claude was not passed --resume sess_1 ($(cat "$CLAUDE_ARGS_LOG" 2>/dev/null))"
grep -q 'A human replied on console (user:jlapenna):' "$CLAUDE_ARGS_LOG" 2>/dev/null ||
  fail "reply-prompt: prompt did not carry the reply-round framing ($(cat "$CLAUDE_ARGS_LOG" 2>/dev/null))"
grep -q 'Use Firestore.' "$CLAUDE_ARGS_LOG" 2>/dev/null ||
  fail "reply-prompt: prompt did not carry the human's reply text ($(cat "$CLAUDE_ARGS_LOG" 2>/dev/null))"
jq -e '.message | contains("Which database should I use?")' < <(tail -n1 "$COMPLETE_LOG") >/dev/null ||
  fail "reply-prompt: complete payload did not capture the agent's final message ($(cat "$COMPLETE_LOG"))"

echo "scenario reply-prompt: OK"

# --- Scenario 1f: an event-resume round (#3570) gets the event notice as
# its prompt, resuming the session that subscribed -------------------------
export FAKE_MODE=event
export FAKE_REPLY='[lcars-event] github:run:octo/example/42 completed'
run_scenario event-prompt
unset FAKE_MODE FAKE_REPLY

[ "$rc" -eq 0 ] || fail "event-prompt: expected exit 0, got $rc"
grep -q -- '--resume sess_1' "$CLAUDE_ARGS_LOG" 2>/dev/null ||
  fail "event-prompt: claude was not passed --resume sess_1 ($(cat "$CLAUDE_ARGS_LOG" 2>/dev/null))"
grep -q 'An event you subscribed to before ending your last turn arrived:' "$CLAUDE_ARGS_LOG" 2>/dev/null ||
  fail "event-prompt: prompt did not carry the event-round framing ($(cat "$CLAUDE_ARGS_LOG" 2>/dev/null))"
grep -q 'github:run:octo/example/42 completed' "$CLAUDE_ARGS_LOG" 2>/dev/null ||
  fail "event-prompt: prompt did not carry the notice ($(cat "$CLAUDE_ARGS_LOG" 2>/dev/null))"
if grep -q 'A human replied on' "$CLAUDE_ARGS_LOG" 2>/dev/null; then
  fail "event-prompt: an event round was framed as a human reply ($(cat "$CLAUDE_ARGS_LOG"))"
fi

echo "scenario event-prompt: OK"

# --- Scenario 1g: a driven run (docs/lifecycle-systems.md, "Provider drive")
# keeps the session, prompt, final message and failure classification of the
# one-shot CLI -------------------------------------------------------------
export FAKE_DRIVE=driver
export FAKE_CLAUDE_STDOUT='Driven final message.'
run_scenario claude-driven
[ "$rc" -eq 0 ] || fail "claude-driven: expected exit 0, got $rc ($(tail -n 20 "$scenario_log"))"
grep -q -- '--resume sess_1 .*--input-format stream-json' "$CLAUDE_ARGS_LOG" ||
  fail "claude-driven: wrong session or mode ($(cat "$CLAUDE_ARGS_LOG"))"
jq -e '.message == "Driven final message."' < <(tail -n1 "$COMPLETE_LOG") >/dev/null ||
  fail "claude-driven: final message was not reported ($(cat "$COMPLETE_LOG"))"
grep -q 'runner finalize' "$NODE_ARGS_LOG" || fail 'claude-driven: finalize did not run'
echo "scenario claude-driven: OK"

# The correction round is a second driver on the same session.
export FAKE_GH_MATCH_AFTER_WORKER_RUNS=2
run_scenario claude-driven-correction
unset FAKE_GH_MATCH_AFTER_WORKER_RUNS
[ "$rc" -eq 0 ] || fail "claude-driven-correction: expected exit 0, got $rc"
[ "$(grep -c -- '--resume sess_1 .*--input-format stream-json' "$CLAUDE_ARGS_LOG")" = 2 ] ||
  fail "claude-driven-correction: expected two driven rounds on one session ($(cat "$CLAUDE_ARGS_LOG"))"
echo "scenario claude-driven-correction: OK"

export FAKE_GH_NO_MATCH=1 FAKE_CLAUDE_FAILED=true FAKE_WORKER_EXIT=1
export FAKE_CLAUDE_STDOUT="You've hit your weekly limit · resets 5pm"
run_scenario claude-driven-limit
jq -e '.outcome == "provider-limit" and (.message | contains("weekly limit"))' < <(tail -n1 "$COMPLETE_LOG") >/dev/null ||
  fail "claude-driven-limit: limit was not classified ($(cat "$COMPLETE_LOG"))"
unset FAKE_CLAUDE_FAILED FAKE_WORKER_EXIT FAKE_CLAUDE_STDOUT
echo "scenario claude-driven-limit: OK"

# SIGTERM interrupts the turn through the protocol. The run is still finalized,
# and reports no outcome: a canceled run already has one, and a live run lost
# its worker rather than failed.
assert_driven_termination() {
  [ "$rc" -eq 143 ] || fail "$name: expected exit 143, got $rc ($(tail -n 20 "$scenario_log"))"
  [ ! -f "$COMPLETE_LOG" ] || fail "$name: a terminated run reported an outcome ($(cat "$COMPLETE_LOG"))"
  grep -q 'runner finalize' "$NODE_ARGS_LOG" || fail "$name: finalize did not run"
  echo "scenario $name: OK"
}
export FAKE_CLAUDE_HOLD=1 FAKE_CANCEL_AT='fake claude is holding its turn'
run_scenario claude-driven-cancel
assert_driven_termination
grep -q 'fake claude read the interrupt' "$scenario_log" || fail 'claude-driven-cancel: the harness never got the interrupt'
# A signal that lands between the first round and its correction still counts:
# a correction round that missed it would hold its turn until it is killed.
export FAKE_CLAUDE_HOLD=2 FAKE_CLAUDE_STDOUT='First round is over.' FAKE_CANCEL_AT='First round is over.'
run_scenario claude-driven-cancel-between-rounds
assert_driven_termination
unset FAKE_CLAUDE_HOLD FAKE_CANCEL_AT FAKE_GH_NO_MATCH FAKE_CLAUDE_STDOUT

# The same contract for Codex through `codex app-server`, plus its own: the
# rotated credential, the UTC reset clock and the refresh-failure fence.
export FAKE_CODEX_LAST_MESSAGE='Driven Codex message.'
run_scenario codex-driven codex
[ "$rc" -eq 0 ] || fail "codex-driven: expected exit 0, got $rc ($(tail -n 20 "$scenario_log"))"
grep -q 'app-server --listen stdio://' "$CODEX_ARGS_LOG" || fail "codex-driven: not driven ($(cat "$CODEX_ARGS_LOG"))"
grep -q '^exec resume sess_1 ' "$CODEX_ARGS_LOG" || fail "codex-driven: did not resume its session ($(cat "$CODEX_ARGS_LOG"))"
jq -e '.message == "Driven Codex message."' < <(tail -n1 "$COMPLETE_LOG") >/dev/null ||
  fail "codex-driven: final message was not reported ($(cat "$COMPLETE_LOG"))"
[ "$(cat "$CODEX_TZ_LOG")" = UTC ] || fail 'codex-driven: reset clock is not UTC'
[ -s "$CODEX_AUTH_PERSIST_LOG" ] || fail 'codex-driven: rotated credential was not persisted'
export FAKE_GH_MATCH_AFTER_WORKER_RUNS=2
run_scenario codex-driven-correction codex
unset FAKE_GH_MATCH_AFTER_WORKER_RUNS
[ "$rc" -eq 0 ] || fail "codex-driven-correction: expected exit 0, got $rc"
[ "$(grep -c 'app-server --listen' "$CODEX_ARGS_LOG")" = 2 ] && grep -q '^exec resume thread-codex-fixture ' "$CODEX_ARGS_LOG" ||
  fail "codex-driven-correction: no second round on the same thread ($(cat "$CODEX_ARGS_LOG"))"
unset FAKE_CODEX_LAST_MESSAGE
export FAKE_GH_NO_MATCH=1
for case in CAPACITY:provider-capacity USAGE_LIMIT_EVENT:provider-limit BURNED:agent-failed; do
  export "FAKE_CODEX_${case%%:*}=1"
  run_scenario "codex-driven-${case#*:}" codex
  unset "FAKE_CODEX_${case%%:*}"
  jq -e --arg outcome "${case#*:}" '.outcome == $outcome' < <(tail -n1 "$COMPLETE_LOG") >/dev/null ||
    fail "$name: expected ${case#*:} ($(cat "$COMPLETE_LOG"))"
done
# A recorded limit (fixtures/provider-limits) gives the same outcome and the
# same provider hold through the driver as through the one-shot CLI.
export FAKE_LIMIT_RECORDINGS="$repo_root/apps/runner-autoscaler/runner-image/fixtures/provider-limits"
# Arguments: pipeline, when the recorded run settled, the hold it causes.
assert_recorded_limit() {
  local pipeline="$1" settled="$2" expected="$3" path hold
  for path in cli driver; do
    export FAKE_DRIVE="$path"
    run_scenario "$pipeline-recorded-limit-$path" "$pipeline"
    [ "$rc" -ne 0 ] || fail "$name: expected failure"
    # shellcheck disable=SC2016 # JavaScript, not shell
    hold="$(tail -n1 "$COMPLETE_LOG" | "$real_node" --input-type=module -e '
      const [cooldowns, pipeline, updatedAt] = process.argv.slice(1);
      const { providerCooldownForRun } = await import(cooldowns);
      const { outcome, message } = JSON.parse((await import("node:fs")).readFileSync(0, "utf8"));
      const { cause, expiresAt, probeQuota } = providerCooldownForRun({
        runId: "recorded/r1", state: "finished", pipeline, updatedAt,
        result: { ok: false, summary: outcome, message },
      }) ?? {};
      console.log([cause, expiresAt, probeQuota && "probed"].filter(Boolean).join(" "));
    ' "$repo_root/libs/orchestrator/src/provider-cooldown.ts" "$pipeline" "$settled")"
    [ "$hold" = "$expected" ] ||
      fail "$name: wrong provider hold: $hold ($(cat "$COMPLETE_LOG"))"
    echo "scenario $name: OK"
  done
}
export FAKE_CODEX_EVENTS_FILE="$FAKE_LIMIT_RECORDINGS/codex-exec.jsonl"
assert_recorded_limit codex 2026-12-04T19:09:00.000Z 'provider-limit 2026-12-10T07:27:00.000Z probed'
FAKE_CLAUDE_STDOUT="$(cat "$FAKE_LIMIT_RECORDINGS/claude-print.stdout")"
export FAKE_CLAUDE_STDOUT FAKE_WORKER_EXIT=1
assert_recorded_limit claude 2026-12-19T06:00:23.452Z 'provider-limit 2026-12-20T00:00:00.000Z probed'
unset FAKE_CODEX_EVENTS_FILE FAKE_CLAUDE_STDOUT
FAKE_AGY_STDERR="$(cat "$FAKE_LIMIT_RECORDINGS/agy-print.stderr")"
export FAKE_AGY_STDERR FAKE_WORKER_EXIT=3
assert_recorded_limit agy 2026-12-11T03:01:46.767Z 'provider-limit 2026-12-13T18:49:58.767Z'
unset FAKE_AGY_STDERR FAKE_WORKER_EXIT
# OpenCode and Pi use the homelab model, whose recorded stop is an outage.
FAKE_OPENCODE_BACKEND_FAILURES="$(cat "$FAKE_LIMIT_RECORDINGS/litellm-backend-failures")"
FAKE_OPENCODE_STDERR="$(cat "$FAKE_LIMIT_RECORDINGS/opencode-run.stderr")"
export FAKE_OPENCODE_BACKEND_FAILURES FAKE_OPENCODE_STDERR FAKE_OPENCODE_EXIT_CODE=1
assert_recorded_limit opencode 2026-12-20T18:15:57.592Z 'provider-capacity 2026-12-20T18:30:57.592Z'
unset FAKE_OPENCODE_BACKEND_FAILURES FAKE_OPENCODE_STDERR FAKE_OPENCODE_EXIT_CODE
export FAKE_BRIEF_NO_RESUME=1
assert_recorded_limit pi 2026-12-20T18:15:57.592Z 'provider-capacity 2026-12-20T18:30:57.592Z'
unset FAKE_LIMIT_RECORDINGS FAKE_BRIEF_NO_RESUME
export FAKE_DRIVE=driver
export FAKE_CODEX_HOLD=1 FAKE_CANCEL_AT='fake codex is holding its turn'
run_scenario codex-driven-cancel codex
assert_driven_termination
[ -s "$CODEX_AUTH_PERSIST_LOG" ] || fail 'codex-driven-cancel: credential was not persisted'
# A refresh failure before the interrupt still stops the burned credential
# from being saved.
export FAKE_CODEX_BURNED=1
run_scenario codex-driven-cancel-burned codex
unset FAKE_CODEX_BURNED
assert_driven_termination
jq -e '.authFailure == "refresh-token-reused"' "$CODEX_AUTH_PERSIST_LOG" >/dev/null ||
  fail "codex-driven-cancel-burned: the refresh failure was lost ($(cat "$CODEX_AUTH_PERSIST_LOG"))"
# The one-shot CLI must save its login too: a refreshed one exists nowhere else.
unset FAKE_DRIVE
run_scenario codex-one-shot-cancel codex
assert_driven_termination
jq -r .authBase64 "$CODEX_AUTH_PERSIST_LOG" | base64 --decode | grep -q rotated ||
  fail "codex-one-shot-cancel: the refreshed login was not saved ($(cat "$CODEX_AUTH_PERSIST_LOG"))"
[ -z "$(find "$LCARS_CODEX_VOLATILE_DIR" -mindepth 1 -print -quit)" ] ||
  fail 'codex-one-shot-cancel: the login was left on disk'
export FAKE_DRIVE=driver
unset FAKE_CODEX_HOLD FAKE_CANCEL_AT FAKE_GH_NO_MATCH
echo "scenario codex-driven: OK"

# OpenCode through `opencode serve`: the session comes from the protocol, and
# only the proxy's record can report an unreachable backend.
export OPENCODE_LLM_API_KEY='ambient-opencode-key-must-not-reach-agent'
run_scenario opencode-driven opencode
unset OPENCODE_LLM_API_KEY
[ "$rc" -eq 0 ] || fail "opencode-driven: expected exit 0, got $rc ($(tail -n 20 "$scenario_log"))"
grep -Fxq serve "$OPENCODE_SEQUENCE_LOG" || fail 'opencode-driven: not driven'
grep -q -- '--model homelab/default --session sess_1 --auto' "$OPENCODE_ARGS_LOG" ||
  fail "opencode-driven: did not resume its session ($(cat "$OPENCODE_ARGS_LOG"))"
[ "$(cut -d'|' -f1-3 "$OPENCODE_ENV_LOG")" = '||' ] || fail 'opencode-driven: the harness inherited a credential'
export FAKE_BRIEF_NO_RESUME=1 FAKE_GH_NO_MATCH=1 FAKE_GH_MATCH_AFTER_OPENCODE_RUNS=2
run_scenario opencode-driven-correction opencode
unset FAKE_BRIEF_NO_RESUME FAKE_GH_MATCH_AFTER_OPENCODE_RUNS
[ "$rc" -eq 0 ] || fail "opencode-driven-correction: expected exit 0, got $rc"
[ "$(grep -Fxc serve "$OPENCODE_SEQUENCE_LOG")" = 2 ] && [ "$(grep -c -- '--session ses_new_1 --auto' "$OPENCODE_ARGS_LOG")" = 2 ] ||
  fail "opencode-driven-correction: no second round on the same session ($(cat "$OPENCODE_ARGS_LOG"))"
export FAKE_OPENCODE_EXIT_CODE=1
run_scenario opencode-driven-failed opencode
jq -e '.outcome == "agent-failed" and (.message | contains("fake opencode exited 1"))' < <(tail -n1 "$COMPLETE_LOG") >/dev/null ||
  fail "opencode-driven-failed: wrong outcome or lost diagnosis ($(cat "$COMPLETE_LOG"))"
export FAKE_OPENCODE_BACKEND_FAILURES="LiteLLM model backend unreachable: HTTP 500: Connection error."
run_scenario opencode-driven-unreachable opencode
unset FAKE_OPENCODE_EXIT_CODE FAKE_OPENCODE_BACKEND_FAILURES
jq -e '.outcome == "provider-capacity"' < <(tail -n1 "$COMPLETE_LOG") >/dev/null ||
  fail "opencode-driven-unreachable: expected provider-capacity ($(cat "$COMPLETE_LOG"))"
export FAKE_OPENCODE_HOLD=1 FAKE_CANCEL_AT='fake opencode is holding its turn'
run_scenario opencode-driven-cancel opencode
assert_driven_termination
unset FAKE_OPENCODE_HOLD FAKE_CANCEL_AT FAKE_GH_NO_MATCH
echo "scenario opencode-driven: OK"

# agy through `agy acp`: the session and the quota stop come from the protocol.
export FAKE_AGY_STDOUT='Driven agy message.'
run_scenario agy-driven agy
[ "$rc" -eq 0 ] || fail "agy-driven: expected exit 0, got $rc ($(tail -n 20 "$scenario_log"))"
grep -Fxq 'acp --dangerously-skip-permissions' "$AGY_ARGS_LOG" || fail "agy-driven: not driven ($(cat "$AGY_ARGS_LOG"))"
grep -q '^--conversation sess_1 -p' "$AGY_ARGS_LOG" || fail "agy-driven: did not resume its session ($(cat "$AGY_ARGS_LOG"))"
jq -e '.message == "Driven agy message."' < <(tail -n1 "$COMPLETE_LOG") >/dev/null ||
  fail "agy-driven: final message was not reported ($(cat "$COMPLETE_LOG"))"
export FAKE_BRIEF_NO_RESUME=1 FAKE_GH_MATCH_AFTER_WORKER_RUNS=2
run_scenario agy-driven-correction agy
unset FAKE_BRIEF_NO_RESUME FAKE_GH_MATCH_AFTER_WORKER_RUNS
[ "$rc" -eq 0 ] || fail "agy-driven-correction: expected exit 0, got $rc"
[ "$(grep -c -- '^--conversation 33333333-3333-4333-8333-333333333333 -p' "$AGY_ARGS_LOG")" = 2 ] ||
  fail "agy-driven-correction: no second round in the same session ($(cat "$AGY_ARGS_LOG"))"
export FAKE_GH_NO_MATCH=1 FAKE_AGY_REFUSED='RESOURCE_EXHAUSTED (code 429): Individual quota reached. Resets in 115h52m50s.'
run_scenario agy-driven-limit agy
unset FAKE_AGY_REFUSED FAKE_AGY_STDOUT
jq -e '.outcome == "provider-limit" and (.message | endswith("provider failure events: RESOURCE_EXHAUSTED: RESOURCE_EXHAUSTED (code 429): Individual quota reached. Resets in 115h52m50s."))' < <(tail -n1 "$COMPLETE_LOG") >/dev/null ||
  fail "agy-driven-limit: lost the quota stop or its reset ($(cat "$COMPLETE_LOG"))"
export FAKE_AGY_HOLD=1 FAKE_CANCEL_AT='fake agy is holding its turn'
run_scenario agy-driven-cancel agy
assert_driven_termination
unset FAKE_AGY_HOLD FAKE_CANCEL_AT FAKE_GH_NO_MATCH
echo "scenario agy-driven: OK"

# Pi through `pi --mode rpc`, with its session arguments unchanged.
export FAKE_BRIEF_NO_RESUME=1 FAKE_GH_MATCH_AFTER_WORKER_RUNS=2
run_scenario pi-driven-correction pi
unset FAKE_GH_MATCH_AFTER_WORKER_RUNS
[ "$rc" -eq 0 ] || fail "pi-driven-correction: expected exit 0, got $rc ($(tail -n 20 "$scenario_log"))"
[ -f "$dir/home/pi-driven" ] || fail "pi-driven-correction: not driven"
[ "$(cat "$WORKER_RUN_COUNT_FILE")" = 2 ] || fail "pi-driven-correction: no second round in the same session"
jq -e '.message == "pi final message"' < <(tail -n1 "$COMPLETE_LOG") >/dev/null ||
  fail "pi-driven-correction: final message was not reported ($(cat "$COMPLETE_LOG"))"
export FAKE_GH_NO_MATCH=1 FAKE_PI_HOLD=1 FAKE_CANCEL_AT='fake pi is holding its turn'
run_scenario pi-driven-cancel pi
assert_driven_termination
unset FAKE_PI_HOLD FAKE_CANCEL_AT FAKE_DRIVE FAKE_GH_NO_MATCH FAKE_BRIEF_NO_RESUME
echo "scenario pi-driven: OK"

# Without a resumable session the event round is a fresh briefing: it names
# both protocol files, and the wait instructions point at the implementation
# reference that holds them.
export FAKE_MODE=event FAKE_BRIEF_NO_RESUME=1
export FAKE_REPLY='[lcars-event] github:run:octo/example/42 completed'
run_scenario event-prompt-fresh
unset FAKE_MODE FAKE_REPLY FAKE_BRIEF_NO_RESUME

[ "$rc" -eq 0 ] || fail "event-prompt-fresh: expected exit 0, got $rc"
grep -q 'The event arrived:' "$CLAUDE_ARGS_LOG" 2>/dev/null ||
  fail "event-prompt-fresh: prompt did not carry the fresh event framing ($(cat "$CLAUDE_ARGS_LOG" 2>/dev/null))"
grep -Fq 'the shared protocol at $AGENT_PROTOCOL_PATH, then its' "$CLAUDE_ARGS_LOG" ||
  fail "event-prompt-fresh: prompt did not name the shared protocol"
[ "$(grep -Fo 'implementation reference at $AGENT_PROTOCOL_IMPLEMENT_PATH' "$CLAUDE_ARGS_LOG" | wc -l)" -eq 2 ] ||
  fail "event-prompt-fresh: prompt did not name the implementation reference for reading and waiting"
grep -Fxq "AGENT_PROTOCOL_IMPLEMENT_PATH=$baked/agents/shared/skills/agent-protocol/reference/implement.md" "$scenario_runner_temp/runtime-env" ||
  fail "event-prompt-fresh: event dispatch did not export the implementation reference"

echo "scenario event-prompt-fresh: OK"

# --- Scenario 2: no-deliverable ---------------------------------------------
# The PR-marker lookup gh api call finds nothing, so the native verifier's
# own gate fails closed. direct-runner.sh must still POST /complete (with
# the failure outcome, never silently drop it) and, by this script's own
# exit-code design (a non-pull-request outcome exits non-zero so container-
# level supervision can tell success and failure apart without re-parsing
# stdout), exit non-zero itself.
export FAKE_GH_NO_MATCH=1
run_scenario no-deliverable
unset FAKE_GH_NO_MATCH

[ "$rc" -ne 0 ] || fail "no-deliverable: expected a non-zero exit, got 0"
[ -f "$COMPLETE_LOG" ] || fail "no-deliverable: direct-runner.sh never called POST .../complete"
grep -q '"outcome":"no-deliverable"' "$COMPLETE_LOG" ||
  fail "no-deliverable: complete call did not report outcome: no-deliverable ($(cat "$COMPLETE_LOG"))"

echo "scenario no-deliverable: OK"

# A wait receipt on a GitHub issue yields after one provider round. It is
# submitted through authenticated completion without a GitHub park marker.
export FAKE_ANCHOR=github FAKE_AGENT_DEPENDENCY_WAIT=1 FAKE_GH_NO_MATCH=1
run_scenario github-agent-dependency
unset FAKE_ANCHOR FAKE_AGENT_DEPENDENCY_WAIT FAKE_GH_NO_MATCH

[ "$rc" -eq 0 ] || fail "agent dependency: expected successful handoff"
[ "$(cat "$WORKER_RUN_COUNT_FILE")" -eq 1 ] || fail "agent dependency: launched a correction round"
jq -e '.outcome == "wait-for-agent" and .outcomeReference == "01J5Z3K9QX8F0N2B4V6C8D1E4J"' \
  < <(tail -n1 "$COMPLETE_LOG") >/dev/null || fail "agent dependency: missing validated receipt"

echo "scenario github-agent-dependency: OK"

# --- Scenario 3: brief 401 (expired/invalid run token) ----------------------
# The very first call (GET .../brief) fails closed. direct-runner.sh must
# abort immediately under `set -e` -- no clone, no claude invocation, and
# critically no completion callback at all (there is no run-token-
# authenticated way to report one: `complete` itself needs the same token
# that just failed brief).
export FAKE_BRIEF_FAIL=1
run_scenario brief-401
unset FAKE_BRIEF_FAIL

[ "$rc" -ne 0 ] || fail "brief-401: expected a non-zero exit, got 0"
[ ! -f "$COMPLETE_LOG" ] || fail "brief-401: direct-runner.sh called POST .../complete after a failed brief fetch"

echo "scenario brief-401: OK"

# A current QueueExecutor brief always carries the selected Run pipeline.
# A Work spec alone is not an execution fallback: accepting it would revive
# the retired pre-cutover brief shape.
export FAKE_BRIEF_NO_PIPELINE=1
run_scenario missing-run-pipeline
unset FAKE_BRIEF_NO_PIPELINE

[ "$rc" -ne 0 ] || fail "missing-run-pipeline: expected a non-zero exit, got $rc"
[ ! -f "$CLAUDE_ARGS_LOG" ] || fail "missing-run-pipeline: claude ran from Work.spec.pipeline fallback"
[ -f "$COMPLETE_LOG" ] || fail "missing-run-pipeline: claimed run did not report its malformed brief"
grep -q 'FATAL: direct runner does not support pipeline' "$scenario_log" ||
  fail "missing-run-pipeline: did not fail explicitly ($(cat "$scenario_log"))"

echo "scenario missing-run-pipeline: OK"

# A claimed run must carry one of the three modes the direct runner knows.
# Unknown persisted values are corruption, not an implement-mode default.
export FAKE_MODE=legacy
run_scenario invalid-run-mode
unset FAKE_MODE

[ "$rc" -ne 0 ] || fail "invalid-run-mode: expected a non-zero exit, got $rc"
[ ! -f "$CLAUDE_ARGS_LOG" ] || fail "invalid-run-mode: claude ran with an unsupported mode"
[ -f "$COMPLETE_LOG" ] || fail "invalid-run-mode: claimed run did not report its malformed brief"
grep -q "FATAL: direct runner received unsupported mode 'legacy'" "$scenario_log" ||
  fail "invalid-run-mode: did not fail explicitly ($(cat "$scenario_log"))"

echo "scenario invalid-run-mode: OK"

# --- Scenario 4: missing claude token file -----------------------------------
# A missing/unreadable CLAUDE_TOKEN_FILE must fail the run loudly rather
# than silently invoking claude with no credential (which would instead
# fail deep inside the claude CLI with a less legible auth error). Review
# fix (PR #1568): by this point the run is claimed and LCARS_RUN_TOKEN is
# confirmed valid (the earlier /brief call proved it), so this must NOT be
# treated like brief-401 -- report_early_failure's trap means the run still
# gets a completion callback (outcome: no-deliverable) instead of sitting
# claimed and silently stuck for its whole 2h lease.
export FAKE_MISSING_CLAUDE_TOKEN=1
run_scenario missing-claude-token
unset FAKE_MISSING_CLAUDE_TOKEN

[ "$rc" -ne 0 ] || fail "missing-claude-token: expected a non-zero exit, got 0"
[ ! -f "$CLAUDE_ARGS_LOG" ] || fail "missing-claude-token: claude was invoked despite a missing token file"
[ -f "$COMPLETE_LOG" ] || fail "missing-claude-token: direct-runner.sh never called POST .../complete despite a claimed, token-valid run"
grep -q '"outcome":"runner-failed"' "$COMPLETE_LOG" ||
  fail "missing-claude-token: complete call did not report outcome: runner-failed ($(cat "$COMPLETE_LOG"))"

echo "scenario missing-claude-token: OK"

# --- Scenario 5: checkout-token call fails ------------------------------------
# The same early-failure trap must cover every abort in the claimed-and-
# token-valid window, not just the claude-token check above -- this is the
# earliest such point (immediately after /brief succeeds). No checkout ever
# happens, so no GIT_CLONE_ARGV_LOG is written either.
export FAKE_CHECKOUT_TOKEN_FAIL=1 CHECKOUT_TOKEN_BOOTSTRAP_RETRY_SECONDS=0
run_scenario checkout-token-401
unset FAKE_CHECKOUT_TOKEN_FAIL CHECKOUT_TOKEN_BOOTSTRAP_RETRY_SECONDS

[ "$rc" -ne 0 ] || fail "checkout-token-401: expected a non-zero exit, got 0"
[ ! -f "$GIT_CLONE_ARGV_LOG" ] || fail "checkout-token-401: git clone ran despite a failed checkout-token call"
[ -f "$COMPLETE_LOG" ] || fail "checkout-token-401: direct-runner.sh never called POST .../complete despite a claimed, token-valid run"
grep -q '"outcome":"runner-failed"' "$COMPLETE_LOG" ||
  fail "checkout-token-401: complete call did not report outcome: runner-failed ($(cat "$COMPLETE_LOG"))"

[ "$(grep -c 'GitHub checkout credential request failed (attempt' "$scenario_log")" = 3 ] ||
  fail "checkout-token-401: persistent failure was not retried exactly three times ($(cat "$scenario_log"))"

echo "scenario checkout-token-401: OK"

# --- Scenario 5b: transient checkout-token failure ---------------------------
# jlapenna/homelab#1366/r1 was lost to one console HTTP 500 on this request.
# Two transient failures must be absorbed and the run must proceed normally.
export FAKE_CHECKOUT_TOKEN_FAIL_COUNT=2 CHECKOUT_TOKEN_BOOTSTRAP_RETRY_SECONDS=0
run_scenario checkout-token-transient
unset FAKE_CHECKOUT_TOKEN_FAIL_COUNT CHECKOUT_TOKEN_BOOTSTRAP_RETRY_SECONDS

[ "$rc" = 0 ] || fail "checkout-token-transient: expected success after retries, got $rc ($(cat "$scenario_log"))"
[ -f "$GIT_CLONE_ARGV_LOG" ] || fail "checkout-token-transient: checkout never ran after the credential retries"
[ "$(cat "$CHECKOUT_TOKEN_REQUEST_LOG.failures")" = 2 ] ||
  fail "checkout-token-transient: expected exactly two simulated failures"
grep -q 'GitHub checkout credential request failed (attempt 2 of 4)' "$scenario_log" ||
  fail "checkout-token-transient: retry was not logged ($(cat "$scenario_log"))"

echo "scenario checkout-token-transient: OK"

# A heartbeat's reservation refuses the save without changing anything, so the
# same login is sent again. Any other conflict is final.
export FAKE_BRIEF_NO_RESUME=1 FAKE_CODEX_PERSIST_REFUSED_COUNT=1
export FAKE_CODEX_PERSIST_REFUSAL='Credential operation pending recovery'
run_scenario codex-login-save-busy codex
[ "$rc" = 0 ] || fail "codex-login-save-busy: exit $rc ($(cat "$scenario_log"))"
jq -se 'length == 2 and .[0] == .[1]' "$CODEX_AUTH_PERSIST_LOG" >/dev/null ||
  fail 'codex-login-save-busy: the same login was not sent exactly twice'
! grep -q 'private-body-must-not-be-logged' "$scenario_log" || fail 'login save response body leaked'
echo 'scenario codex-login-save-busy: OK'

export FAKE_CODEX_PERSIST_REFUSAL='Conflict'
run_scenario codex-login-save-refused codex
# The run's pull request was verified, and that outcome stands; the lost login
# must still be logged.
jq -se 'length == 1' "$CODEX_AUTH_PERSIST_LOG" >/dev/null || fail 'codex-login-save-refused: a final refusal was retried'
grep -Fq 'treat the new login as lost (restored generation 7)' "$scenario_log" || fail 'codex-login-save-refused: the lost login was not logged'
grep -Fq 'Codex login save refused (HTTP 409)' "$scenario_log" || fail 'codex-login-save-refused: the status was not logged'
! grep -q 'private-body-must-not-be-logged' "$scenario_log" || fail 'login save response body leaked'
echo 'scenario codex-login-save-refused: OK'
unset FAKE_CODEX_PERSIST_REFUSED_COUNT FAKE_CODEX_PERSIST_REFUSAL

# Credential contention is capacity: wait with a live heartbeat, then start
# exactly once after release. The credential payload must never reach logs.
export FAKE_BRIEF_NO_RESUME=1 FAKE_CODEX_AUTH_BUSY_COUNT=1 CODEX_AUTH_WAIT_SECONDS=10
run_scenario codex-auth-busy-then-success codex
[ "$rc" = 0 ] || fail "codex-auth-busy-then-success: exit $rc ($(cat "$scenario_log"))"
[ "$(cat "$CODEX_AUTH_REQUEST_LOG")" = 2 ] || fail 'busy credential was not retried once'
[ -s "$CODEX_ARGS_LOG" ] || fail 'Codex never started after credential release'
python3 - "$API_SEQUENCE_LOG" <<'PYWAIT'
import sys
calls = open(sys.argv[1]).read().splitlines()
restores = [i for i, call in enumerate(calls) if call == "codex-auth"]
assert len(restores) >= 2 and "heartbeat" in calls[restores[0] + 1:restores[1]], calls
PYWAIT
! grep -q 'private-body-must-not-be-logged' "$scenario_log" || fail 'broker error body leaked'
echo 'scenario codex-auth-busy-then-success: OK'

export FAKE_CODEX_AUTH_BUSY_COUNT=100 CODEX_AUTH_WAIT_SECONDS=1
run_scenario codex-auth-wait-exhausted codex
[ "$rc" = 75 ] || fail "codex-auth-wait-exhausted: exit $rc"
[ ! -f "$CODEX_ARGS_LOG" ] || fail 'Codex started without the credential'
grep -q 'credential wait exhausted' "$COMPLETE_LOG" || fail 'completion omitted capacity diagnostic'
[ ! -s "$CODEX_AUTH_PERSIST_LOG" ] || fail 'unowned credential was persisted/released'
[ -z "$(find "$LCARS_CODEX_VOLATILE_DIR" -mindepth 1 -print -quit)" ] || fail 'volatile credential state remained'
echo 'scenario codex-auth-wait-exhausted: OK'
unset FAKE_CODEX_AUTH_BUSY_COUNT

for status in 401 403 500; do
  export FAKE_CODEX_AUTH_STATUS="$status"
  run_scenario "codex-auth-refused-$status" codex
  [ "$rc" != 0 ] || fail 'nonretryable credential error succeeded'
  [ "$(cat "$CODEX_AUTH_REQUEST_LOG")" = 1 ] || fail 'nonretryable credential error retried'
  [ ! -f "$CODEX_ARGS_LOG" ] || fail 'Codex started on a refused credential'
  grep -q "HTTP $status" "$COMPLETE_LOG" || fail 'safe HTTP diagnostic missing'
  ! grep -q 'private-body-must-not-be-logged' "$scenario_log" || fail 'broker error body leaked'
  echo "scenario codex-auth-refused-$status: OK"
done
unset FAKE_CODEX_AUTH_STATUS

export FAKE_CODEX_AUTH_TRANSPORT_FAIL=1
run_scenario codex-auth-transport-failure codex
[ "$rc" != 0 ] || fail 'transport failure succeeded'
[ "$(cat "$CODEX_AUTH_REQUEST_LOG")" = 1 ] || fail 'transport error retried indiscriminately'
grep -q 'failed in transport' "$COMPLETE_LOG" || fail 'transport failure diagnostic missing'
unset FAKE_CODEX_AUTH_TRANSPORT_FAIL
echo 'scenario codex-auth-transport-failure: OK'

export FAKE_CODEX_AUTH_BUSY_COUNT=100 CODEX_AUTH_WAIT_SECONDS=30 FAKE_CANCEL_AT='Codex credential lease busy'
run_scenario codex-auth-cancelled codex
[ "$rc" != 0 ] || fail 'cancelled credential wait succeeded'
grep -q 'lease busy' "$scenario_log" || fail 'cancellation did not exercise credential waiting'
grep -q 'credential wait cancelled' "$COMPLETE_LOG" || fail 'cancellation not reported'
[ ! -f "$CODEX_ARGS_LOG" ] || fail 'Codex started after cancellation'
[ -z "$(find "$LCARS_CODEX_VOLATILE_DIR" -mindepth 1 -print -quit)" ] || fail 'cancelled wait left volatile state'
echo 'scenario codex-auth-cancelled: OK'
unset FAKE_PIPELINE FAKE_BRIEF_NO_RESUME FAKE_CODEX_AUTH_BUSY_COUNT CODEX_AUTH_WAIT_SECONDS FAKE_CANCEL_AT


# Published, exact-marker deliverables survive a provider's nonzero exit.
export FAKE_OPENCODE_EXIT_CODE=124
run_scenario opencode-timeout-with-pr opencode
unset FAKE_OPENCODE_EXIT_CODE
[ "$rc" -eq 0 ] || fail "timeout with PR: lost a published deliverable"
jq -e '.outcome == "pull-request" and .outcomeReference.number == 12' < <(tail -n1 "$COMPLETE_LOG") >/dev/null || fail "timeout with PR: wrong outcome"

export FAKE_GH_NO_MATCH=1
export FAKE_CLAUDE_STDOUT="You've hit your weekly limit · resets Sep 13, 12am (UTC)"
run_scenario provider-quota
unset FAKE_GH_NO_MATCH FAKE_CLAUDE_STDOUT
[ "$rc" -ne 0 ] || fail "quota: expected failure"
jq -e '.outcome == "provider-limit"' < <(tail -n1 "$COMPLETE_LOG") >/dev/null || fail "quota: wrong failure classification"

export FAKE_GH_NO_MATCH=1
export FAKE_CLAUDE_STDOUT="API Error: 429 {\"error\":{\"type\":\"insufficient_quota\",\"message\":\"You have exceeded your current quota, please check your plan and billing details.\"}}"
run_scenario provider-insufficient-quota
unset FAKE_GH_NO_MATCH FAKE_CLAUDE_STDOUT
[ "$rc" -ne 0 ] || fail "insufficient-quota: expected failure"
jq -e '.outcome == "provider-limit"' < <(tail -n1 "$COMPLETE_LOG") >/dev/null || fail "insufficient-quota: wrong failure classification"

# Claude Code's own spend-cap line, and an organization spend cap refused as
# an API 400 rather than a 429, are both provider stops.
export FAKE_GH_NO_MATCH=1 FAKE_WORKER_EXIT=1
export FAKE_CLAUDE_STDOUT="You've hit your monthly spend limit."
run_scenario claude-monthly-spend-limit
[ "$rc" -ne 0 ] || fail "claude spend limit: expected failure"
jq -e '.outcome == "provider-limit"' < <(tail -n1 "$COMPLETE_LOG") >/dev/null || fail "claude spend limit: wrong failure classification"
export FAKE_CLAUDE_STDOUT="You've hit your org's monthly spend limit · ask your admin to raise it at https://claude.ai/admin-settings/usage"
FAKE_ANCHOR=github FAKE_GITHUB_PR=1 FAKE_MODE=review run_scenario claude-review-org-spend-limit
[ "$rc" -ne 0 ] || fail "claude review org spend limit: expected failure"
jq -e '.outcome == "provider-limit"' < <(tail -n1 "$COMPLETE_LOG") >/dev/null || fail "claude review org spend limit: wrong failure classification"
export FAKE_CLAUDE_STDOUT='API Error: 400 {"type":"error","error":{"type":"invalid_request_error","message":"This organization has reached its monthly spend limit."}}'
run_scenario claude-org-spend-limit-400
[ "$rc" -ne 0 ] || fail "claude org spend 400: expected failure"
jq -e '.outcome == "provider-limit"' < <(tail -n1 "$COMPLETE_LOG") >/dev/null || fail "claude org spend 400: wrong failure classification"
# An ordinary 400 is not a quota stop.
export FAKE_CLAUDE_STDOUT='API Error: 400 duplicate tool_use ID in conversation history.'
run_scenario claude-ordinary-400
[ "$rc" -ne 0 ] || fail "claude ordinary 400: expected failure"
jq -e '.outcome == "agent-failed"' < <(tail -n1 "$COMPLETE_LOG") >/dev/null || fail "claude ordinary 400: misclassified as a provider stop"
unset FAKE_GH_NO_MATCH FAKE_WORKER_EXIT FAKE_CLAUDE_STDOUT

# Antigravity's structured stop record, verbatim from agy under an exhausted
# quota (exit 3, nothing on stdout), is a provider limit.
export FAKE_GH_NO_MATCH=1 FAKE_WORKER_EXIT=3 FAKE_BRIEF_NO_RESUME=1
export FAKE_AGY_STDERR='error: Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 115h52m50s.
AGY_ERROR: {"short_error":"RESOURCE_EXHAUSTED (code 429): Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 115h52m50s.","status":"RESOURCE_EXHAUSTED","error_code":429,"code_kind":"http","retryable":true,"error_id":"a0e2f4a0-4579-44cd-930a-0c67998ef049-2"}'
run_scenario agy-resource-exhausted agy
[ "$rc" -ne 0 ] || fail "agy quota: expected failure"
jq -e '.outcome == "provider-limit"' < <(tail -n1 "$COMPLETE_LOG") >/dev/null || fail "agy quota: wrong failure classification ($(tail -n1 "$COMPLETE_LOG" 2>&1 | head -c 600))"
jq -e '.message | contains("Individual quota reached")' < <(tail -n1 "$COMPLETE_LOG") >/dev/null || fail "agy quota: provider cause not retained"
# provider-cooldown.ts's agyReset reads the reset from exactly this envelope.
jq -e '.message == "Provider quota or usage limit reached. The provider stopped this round before its final message; retained provider failure events: RESOURCE_EXHAUSTED: RESOURCE_EXHAUSTED (code 429): Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 115h52m50s."' < <(tail -n1 "$COMPLETE_LOG") >/dev/null || fail "agy quota: reset envelope changed ($(tail -n1 "$COMPLETE_LOG" | jq -r .message | head -c 600))"
# The same phrase as free stderr text is not a structured provider stop.
export FAKE_AGY_STDERR='tool output: RESOURCE_EXHAUSTED (code 429): Individual quota reached.'
run_scenario agy-quota-prose-stderr agy
[ "$rc" -ne 0 ] || fail "agy quota prose: expected failure"
jq -e '.outcome == "agent-failed"' < <(tail -n1 "$COMPLETE_LOG") >/dev/null || fail "agy quota prose: free stderr text forged a provider stop"
unset FAKE_GH_NO_MATCH FAKE_WORKER_EXIT FAKE_AGY_STDERR FAKE_BRIEF_NO_RESUME
# A delivered Antigravity implementation round keeps the provider's default
# effort: only review rounds pass --effort low.
run_scenario agy-implement agy
[ "$rc" -eq 0 ] || fail "agy implement: expected exit 0, got $rc"
grep -Fq -- '--dangerously-skip-permissions' "$AGY_ARGS_LOG" || fail "agy implement: Antigravity was not invoked"
if grep -Fq -- '--effort' "$AGY_ARGS_LOG"; then
  fail "Antigravity implementation received an effort override ($(cat "$AGY_ARGS_LOG"))"
fi
echo "scenario agy-implement: OK"

# Codex out of credits: the stderr banner (no JSON event) and the same banner
# as a structured event are both provider limits, despite the typographic
# apostrophe, and pin Codex to IANA TZ=UTC so its reset carries `(UTC)` without
# breaking Intl/ZoneInfo in child tools. Same-day date-less resets expand only
# when the round stays on one UTC calendar date. A stderr line that only
# mentions the phrase is not a provider stop.
export FAKE_GH_NO_MATCH=1 FAKE_CODEX_STDERR_USAGE_LIMIT=1 TZ=America/Los_Angeles
run_scenario codex-stderr-usage-limit codex
unset FAKE_CODEX_STDERR_USAGE_LIMIT TZ
[ "$rc" -ne 0 ] || fail "codex stderr usage limit: expected failure"
[ "$(cat "$CODEX_LOGIN_TZ_LOG")" = "UTC" ] || fail "codex login status did not run under TZ=UTC ($(cat "$CODEX_LOGIN_TZ_LOG"))"
[ "$(cat "$CODEX_TZ_LOG")" = "UTC" ] || fail "codex exec did not run under TZ=UTC ($(cat "$CODEX_TZ_LOG"))"
TZ="$(cat "$CODEX_TZ_LOG")" "$real_node" -e 'process.exit(new Intl.DateTimeFormat().resolvedOptions().timeZone === "UTC" ? 0 : 1)' ||
  fail "codex TZ value broke Node Intl.DateTimeFormat timeZone resolution"
jq -e '.outcome == "provider-limit"' < <(tail -n1 "$COMPLETE_LOG") >/dev/null || fail "codex stderr usage limit: wrong failure classification ($(tail -n1 "$COMPLETE_LOG" 2>&1 | head -c 600))"
jq -e '.message | contains("try again at Nov 11th, 2026 6:48 AM (UTC).")' < <(tail -n1 "$COMPLETE_LOG") >/dev/null || fail "codex stderr usage limit: UTC reset not retained ($(tail -n1 "$COMPLETE_LOG"))"
export FAKE_CODEX_USAGE_LIMIT_EVENT=1 TZ=America/Los_Angeles
run_scenario codex-usage-limit-event codex
unset FAKE_CODEX_USAGE_LIMIT_EVENT TZ
[ "$rc" -ne 0 ] || fail "codex usage limit event: expected failure"
[ "$(cat "$CODEX_TZ_LOG")" = "UTC" ] || fail "codex usage limit event: codex exec did not run under TZ=UTC"
jq -e '.outcome == "provider-limit"' < <(tail -n1 "$COMPLETE_LOG") >/dev/null || fail "codex usage limit event: wrong failure classification ($(tail -n1 "$COMPLETE_LOG" 2>&1 | head -c 600))"
jq -e '.message | contains("try again at Nov 11th, 2026 6:48 AM (UTC).")' < <(tail -n1 "$COMPLETE_LOG") >/dev/null || fail "codex usage limit event: UTC reset not retained ($(tail -n1 "$COMPLETE_LOG"))"
export FAKE_CODEX_SAME_DAY_USAGE_LIMIT=1 FAKE_CODEX_UTC_DATES='Nov 9, 2026' TZ=America/Los_Angeles
run_scenario codex-same-day-usage-limit codex
unset FAKE_CODEX_SAME_DAY_USAGE_LIMIT FAKE_CODEX_UTC_DATES TZ
[ "$rc" -ne 0 ] || fail "codex same-day usage limit: expected failure"
jq -e '.outcome == "provider-limit" and (.message | contains("try again at Nov 9, 2026 6:48 AM (UTC)."))' < <(tail -n1 "$COMPLETE_LOG") >/dev/null || fail "codex same-day usage limit: UTC date was not expanded ($(tail -n1 "$COMPLETE_LOG"))"
export FAKE_CODEX_SAME_DAY_USAGE_LIMIT=1 FAKE_CODEX_UTC_DATES='Nov 9, 2026|Nov 10, 2026'
run_scenario codex-midnight-same-day-usage-limit codex
unset FAKE_CODEX_SAME_DAY_USAGE_LIMIT FAKE_CODEX_UTC_DATES
[ "$rc" -ne 0 ] || fail "codex midnight same-day usage limit: expected failure"
jq -e '.outcome == "provider-limit" and (.message | contains("try again at 6:48 AM.")) and ((.message | contains("(UTC)")) | not)' < <(tail -n1 "$COMPLETE_LOG") >/dev/null || fail "codex midnight same-day usage limit: guessed a UTC day across midnight ($(tail -n1 "$COMPLETE_LOG"))"
export FAKE_BRIEF_NO_RESUME=1 FAKE_CLOCK=1 FAKE_WORKER_ELAPSED=1 CODEX_TIMEOUT_SECONDS=5
export FAKE_CODEX_LAST_MESSAGE='Inspected the repository; opening PR next.' FAKE_CODEX_USAGE_LIMIT_ON_ROUND=2
run_scenario codex-correction-round-usage-limit codex
unset FAKE_BRIEF_NO_RESUME FAKE_CLOCK FAKE_WORKER_ELAPSED CODEX_TIMEOUT_SECONDS FAKE_CODEX_LAST_MESSAGE FAKE_CODEX_USAGE_LIMIT_ON_ROUND
[ "$rc" -ne 0 ] || fail "codex correction usage limit: expected failure"
[ "$(cat "$WORKER_RUN_COUNT_FILE")" -eq 2 ] || fail "codex correction usage limit: expected two rounds"
jq -e '.outcome == "provider-limit" and (.message | contains("try again at Nov 11th, 2026 6:48 AM (UTC)."))' < <(tail -n1 "$COMPLETE_LOG") >/dev/null || fail "codex correction usage limit: round-1 message hid round-2 limit reset ($(tail -n1 "$COMPLETE_LOG"))"
# Even when LAST_MESSAGE_FILE itself begins with a quoted quota banner, a real
# structured CLI failure event takes precedence over the assistant message.
export FAKE_CODEX_LAST_MESSAGE="You've hit your usage limit. Try again at Nov 25th, 2026 2:00 PM (UTC)."
export FAKE_CODEX_USAGE_LIMIT_EVENT=1
run_scenario codex-cli-failure-precedence codex
unset FAKE_CODEX_LAST_MESSAGE FAKE_CODEX_USAGE_LIMIT_EVENT
[ "$rc" -ne 0 ] || fail "codex cli failure precedence: expected failure"
jq -e '.outcome == "provider-limit" and (.message | startswith("Provider quota or usage limit reached.")) and (.message | contains("try again at Nov 11th, 2026 6:48 AM (UTC).")) and ((.message | contains("Nov 25th")) | not)' < <(tail -n1 "$COMPLETE_LOG") >/dev/null ||
  fail "codex cli failure precedence: assistant message overrode real CLI failure event ($(tail -n1 "$COMPLETE_LOG"))"
# A complete quota failure record landing right at the 16,000-byte display-trim
# line boundary (and one followed by >16 KB of non-quota error lines) must both
# classify as provider-limit and retain the stamped `(UTC)` reset.
boundary_events="$tmp/codex-boundary-events.jsonl"
python3 - "$boundary_events" <<'PYEVENTS'
import json
import sys

quota_raw = "You\u2019ve hit your usage limit. Visit https://chatgpt.com/settings/usage to purchase more credits or try again at Nov 11th, 2026 6:48 AM."
quota_annotated_bytes = len((quota_raw[:-1] + " (UTC).").encode("utf-8"))
# Extracted stream omits the trailing newline via bash $(...), so make
# `quota_annotated + "\n" + filler` equal exactly 16,000 bytes, preceded by
# a leading non-quota line + "\n".
filler_len = 16000 - quota_annotated_bytes - 1
lines = [
    json.dumps({"type": "error", "message": "transient upstream retry 1"}),
    json.dumps({"type": "error", "message": quota_raw}),
    json.dumps({"type": "error", "message": "x" * filler_len}),
]
open(sys.argv[1], "w", encoding="utf-8").write("\n".join(lines) + "\n")
PYEVENTS
export FAKE_CODEX_EVENTS_FILE="$boundary_events"
run_scenario codex-usage-limit-tail-boundary codex
unset FAKE_CODEX_EVENTS_FILE
[ "$rc" -ne 0 ] || fail "codex usage limit tail boundary: expected failure"
jq -e '.outcome == "provider-limit" and (.message | startswith("Provider quota or usage limit reached.")) and (.message | contains("try again at Nov 11th, 2026 6:48 AM (UTC)."))' < <(tail -n1 "$COMPLETE_LOG") >/dev/null ||
  fail "codex usage limit tail boundary: boundary quota line or UTC reset was dropped ($(tail -n1 "$COMPLETE_LOG" | head -c 400))"

trailing_noise_events="$tmp/codex-trailing-noise-events.jsonl"
python3 - "$trailing_noise_events" <<'PYNOISE'
import json
import sys

quota_raw = "You\u2019ve hit your usage limit. Visit https://chatgpt.com/settings/usage to purchase more credits or try again at Nov 11th, 2026 6:48 AM."
lines = [json.dumps({"type": "error", "message": quota_raw})]
for i in range(220):
    lines.append(json.dumps({"type": "error", "message": f"follow-on teardown diagnostic {i:03d}: " + ("z" * 60)}))
open(sys.argv[1], "w", encoding="utf-8").write("\n".join(lines) + "\n")
PYNOISE
export FAKE_CODEX_EVENTS_FILE="$trailing_noise_events"
run_scenario codex-usage-limit-trailing-noise codex
unset FAKE_CODEX_EVENTS_FILE
[ "$rc" -ne 0 ] || fail "codex usage limit trailing noise: expected failure"
jq -e '.outcome == "provider-limit" and (.message | startswith("Provider quota or usage limit reached.")) and (.message | contains("try again at Nov 11th, 2026 6:48 AM (UTC).")) and ((.message | length) <= 16384)' < <(tail -n1 "$COMPLETE_LOG") >/dev/null ||
  fail "codex usage limit trailing noise: quota classification or UTC reset lost behind trailing errors ($(tail -n1 "$COMPLETE_LOG" | head -c 400))"
# Codex reports each retry as a top-level `error` event. A dated retry hint in
# a reconnect notice (even one whose error text spans lines) is not the
# terminal quota event's reset: a reset-less `usage_limit_reached` keeps the
# bounded probe, so nothing is stamped `(UTC)`.
reconnect_events="$tmp/codex-reconnect-events.jsonl"
python3 - "$reconnect_events" <<'PYRECONNECT'
import json
import sys

hint = "You\u2019ve hit your usage limit. Visit https://chatgpt.com/settings/usage to purchase more credits or try again at Nov 24th, 2026 6:48 AM."
lines = [
    json.dumps({"type": "error", "message": f"Reconnecting... 2/5 (stream error: {hint})"}),
    json.dumps({"type": "error", "message": f"Reconnecting... 3/5 (stream error:\n{hint})"}),
    json.dumps({"type": "turn.failed", "error": {"message": "You\u2019ve hit your usage limit (usage_limit_reached). Upgrade to Pro or try again later."}}),
]
open(sys.argv[1], "w", encoding="utf-8").write("\n".join(lines) + "\n")
PYRECONNECT
export FAKE_CODEX_EVENTS_FILE="$reconnect_events"
run_scenario codex-usage-limit-reconnect-hint codex
unset FAKE_CODEX_EVENTS_FILE
[ "$rc" -ne 0 ] || fail "codex reconnect hint: expected failure"
jq -e '.outcome == "provider-limit" and (.message | contains("usage_limit_reached")) and (.message | contains("Reconnecting... 3/5 (stream error: You")) and ((.message | contains("(UTC)")) | not)' < <(tail -n1 "$COMPLETE_LOG") >/dev/null ||
  fail "codex reconnect hint: a retry notice supplied the quota reset ($(tail -n1 "$COMPLETE_LOG" | head -c 600))"
export FAKE_CODEX_STDERR_LIMIT_PROSE=1
run_scenario codex-stderr-limit-prose codex
unset FAKE_CODEX_STDERR_LIMIT_PROSE FAKE_GH_NO_MATCH
[ "$rc" -ne 0 ] || fail "codex stderr limit prose: expected failure"
jq -e '.outcome == "agent-failed"' < <(tail -n1 "$COMPLETE_LOG") >/dev/null || fail "codex stderr limit prose: unanchored stderr text forged a provider stop"
echo "scenario codex-usage-limit: OK"

# #2537: a provider that stops on structured stream events leaves no final
# message, so an empty LAST_MESSAGE_FILE must not degrade the report to a
# generic agent failure, and it must stay distinct from the weekly quota.
export FAKE_GH_NO_MATCH=1 FAKE_CODEX_CAPACITY=1
run_scenario codex-model-capacity codex
unset FAKE_GH_NO_MATCH FAKE_CODEX_CAPACITY
[ "$rc" -ne 0 ] || fail "model capacity: a provider stop reported success"
jq -e '.outcome == "provider-capacity"' < <(tail -n1 "$COMPLETE_LOG") >/dev/null || fail "model capacity: wrong failure classification"
jq -e '.message | contains("Selected model is at capacity")' < <(tail -n1 "$COMPLETE_LOG") >/dev/null || fail "model capacity: provider cause not retained"

# The same phrase in tool output is transcript text, not a provider stop.
export FAKE_GH_NO_MATCH=1 FAKE_CODEX_CAPACITY_IN_TOOL_OUTPUT=1
run_scenario codex-capacity-in-tool-output codex
unset FAKE_GH_NO_MATCH FAKE_CODEX_CAPACITY_IN_TOOL_OUTPUT
[ "$rc" -ne 0 ] || fail "capacity in tool output: a provider stop reported success"
jq -e '.outcome == "agent-failed"' < <(tail -n1 "$COMPLETE_LOG") >/dev/null || fail "capacity in tool output: transcript text forged a provider stop"

# All default provider invocations are stopped at the brief's 80-minute
# budget (BUDGET_MINUTES * 60), inside the Pod's 7200 s backstop.
for provider in claude codex opencode; do
  FAKE_CLOCK=1 run_scenario "budget-$provider" "$provider"
  [ "$rc" -eq 0 ] || fail "$provider default runtime: run failed"
  grep -q -- '--signal=TERM --kill-after=30s 4800s' "$scenario_runner_temp/timeout-args.log" || fail "$provider default runtime is not the 80-minute budget"
done

# A stalled GitHub review settles through the worker timeout, allowing
# Console to fall back before the Kubernetes deadline. SIGKILL after the
# deadline and a premature process death have different outcomes.
for elapsed in 1200 1; do
  FAKE_ANCHOR=github FAKE_GITHUB_PR=1 FAKE_MODE=review FAKE_CLOCK=1 \
    FAKE_GH_NO_MATCH=1 FAKE_WORKER_ELAPSED="$elapsed" FAKE_WORKER_EXIT=137 \
    run_scenario "review-budget-$elapsed" agy
  [ "$rc" -ne 0 ] || fail "review budget: expected the review to fail"
  jq -e '.runtime.budget_minutes == 20' "$scenario_runner_temp/agent-dispatch/context.json" >/dev/null ||
    fail "review budget: dispatch did not advertise the provider budget"
  grep -q -- '--signal=TERM --kill-after=30s 1200s' "$TIMEOUT_ARGS_LOG" ||
    fail "review budget: provider did not receive the 20-minute timeout"
  expected_outcome=agent-failed
  if [ "$elapsed" -eq 1200 ]; then
    expected_outcome=agent-timeout
  fi
  jq -e --arg expected "$expected_outcome" '.outcome == $expected' < <(tail -n1 "$COMPLETE_LOG") >/dev/null ||
    fail "review budget: elapsed $elapsed did not report $expected_outcome"
done

# OpenCode reviews sequentially on the local model and is the last
# cross-model reviewer, so its review budget is twice the hosted one.
FAKE_ANCHOR=github FAKE_GITHUB_PR=1 FAKE_MODE=review FAKE_CLOCK=1 \
  FAKE_GH_NO_MATCH=1 FAKE_WORKER_ELAPSED=2400 FAKE_WORKER_EXIT=137 \
  run_scenario review-budget-opencode opencode
[ "$rc" -ne 0 ] || fail "opencode review budget: expected the review to fail"
jq -e '.runtime.budget_minutes == 40' "$scenario_runner_temp/agent-dispatch/context.json" >/dev/null ||
  fail "opencode review budget: dispatch did not advertise the 40-minute budget"
grep -q -- '--signal=TERM --kill-after=30s 2400s' "$TIMEOUT_ARGS_LOG" ||
  fail "opencode review budget: provider did not receive the 40-minute timeout"

# Credential persistence can cross the deadline after an early SIGKILL.
FAKE_ANCHOR=github FAKE_GITHUB_PR=1 FAKE_MODE=review FAKE_CLOCK=1 \
  FAKE_GH_NO_MATCH=1 FAKE_WORKER_ELAPSED=1 FAKE_WORKER_EXIT=137 \
  FAKE_CODEX_PERSIST_ELAPSED=1200 run_scenario codex-review-early-kill codex
[ "$rc" -ne 0 ] || fail "Codex review: expected the review to fail"
[ -s "$CODEX_AUTH_PERSIST_LOG" ] || fail "Codex review: credential persistence was not exercised"
grep -Fq -- '-c model_reasoning_effort="low" exec ' "$CODEX_ARGS_LOG" ||
  fail "Codex review: low reasoning effort was not passed to the CLI"
jq -e '.outcome == "agent-failed"' < <(tail -n1 "$COMPLETE_LOG") >/dev/null ||
  fail "Codex review: credential persistence changed an early exit 137 into a timeout"

# A report record whose message is unusable still earns the correction.
export FAKE_BRIEF_NO_RESUME=1 FAKE_GH_NO_MATCH=1 FAKE_NATIVE_OUTCOME=report
export FAKE_SPEC_EXTRA=',"deliverable":"report"'
export FAKE_CLOCK=1 FAKE_WORKER_ELAPSED=1 CLAUDE_TIMEOUT_SECONDS=5
run_scenario claude-native-report-blank-correction claude
unset FAKE_BRIEF_NO_RESUME FAKE_GH_NO_MATCH FAKE_NATIVE_OUTCOME FAKE_SPEC_EXTRA
unset FAKE_CLOCK FAKE_WORKER_ELAPSED CLAUDE_TIMEOUT_SECONDS
[ "$(cat "$WORKER_RUN_COUNT_FILE")" -eq 2 ] ||
  fail "claude native report blank: an unusable report skipped its correction round"
grep -Fq 'repeat' "$CLAUDE_ARGS_LOG" ||
  fail "claude native report blank: correction did not ask to repeat the report"
jq -e '.outcome == "no-deliverable"' < <(tail -n1 "$COMPLETE_LOG") >/dev/null ||
  fail "claude native report blank: a blank report settled ($(cat "$COMPLETE_LOG"))"
echo "scenario claude-native-report-blank-correction: OK"

export FAKE_GH_LOOKUP_FAIL=1
run_scenario lookup-failure
unset FAKE_GH_LOOKUP_FAIL
[ "$rc" -ne 0 ] || fail "failed lookup succeeded"
jq -e '.outcome == "verification-failed"' < <(tail -n1 "$COMPLETE_LOG") >/dev/null || fail "failed lookup lost its diagnosis"

for provider in claude codex; do
  export FAKE_BRIEF_NO_RESUME=1 FAKE_GH_NO_MATCH=1 FAKE_GH_MATCH_AFTER_WORKER_RUNS=2
  export FAKE_CLOCK=1 FAKE_WORKER_ELAPSED=1 CLAUDE_TIMEOUT_SECONDS=5 CODEX_TIMEOUT_SECONDS=5
  run_scenario "$provider-completion-correction" "$provider"
  unset FAKE_BRIEF_NO_RESUME FAKE_GH_NO_MATCH FAKE_GH_MATCH_AFTER_WORKER_RUNS FAKE_CLOCK FAKE_WORKER_ELAPSED
  unset CLAUDE_TIMEOUT_SECONDS CODEX_TIMEOUT_SECONDS
  [ "$rc" -eq 0 ] || fail "$provider correction did not deliver"
  [ "$(cat "$WORKER_RUN_COUNT_FILE")" -eq 2 ] || fail "$provider correction must run exactly twice"
  if [ "$provider" = claude ]; then
    session="$(sed -nE 's/.*--session-id ([^ ]+).*/\1/p' "$CLAUDE_ARGS_LOG" | head -1)"
    [ -n "$session" ] && grep -Fq -- "--resume $session" "$CLAUDE_ARGS_LOG" || fail "Claude correction changed session"
  else
    grep -Fq -- 'exec resume thread-codex-fixture' "$CODEX_ARGS_LOG" || fail "Codex correction changed thread"
  fi
  mapfile -t round_timeouts < <(grep -E "[0-9]+s .*provider-process.mjs $provider " "$TIMEOUT_ARGS_LOG" | sed -nE "s/.* ([0-9]+)s .*provider-process.mjs $provider .*/\\1/p")
  if [ "${round_timeouts[*]}" != "5 4" ]; then
    fail "$provider correction reset its deadline (recorded seconds: ${round_timeouts[*]})"
  fi
  assert_budget_receipt || fail "$provider correction timing receipt did not preserve the original deadline"

  for refusal in heartbeat superseded lookup native exit deadline budget; do
    export FAKE_GH_NO_MATCH=1
    case "$refusal" in
      heartbeat) export FAKE_HEARTBEAT_FAIL=1 ;;
      # The Console refused this review as superseded: the lease renews, but
      # re-asking for the verdict would only be refused again.
      superseded) export FAKE_HEARTBEAT_REVIEW_SUPERSEDED=1 ;;
      lookup) export FAKE_GH_LOOKUP_FAIL=1 ;;
      native) export FAKE_NATIVE_OUTCOME=no-op ;;
      exit) export FAKE_WORKER_EXIT=1 ;;
      # Freeze only admission accounting. GNU timeout still sends a real
      # signal to the real two-second sleep; setup cannot consume the entire
      # one-second allowance before that workload starts.
      deadline) export FAKE_CLOCK=1 FAKE_WORKER_SLEEP=2 CLAUDE_TIMEOUT_SECONDS=1 CODEX_TIMEOUT_SECONDS=1 ;;
      # A round that exits cleanly having used its whole budget leaves no
      # time for a correction; only the shared helper's deadline can say so.
      budget) export FAKE_CLOCK=1 FAKE_WORKER_ELAPSED=5 CLAUDE_TIMEOUT_SECONDS=5 CODEX_TIMEOUT_SECONDS=5 ;;
    esac
    run_scenario "$provider-correction-refused-$refusal" "$provider"
    unset FAKE_GH_NO_MATCH FAKE_HEARTBEAT_FAIL FAKE_HEARTBEAT_REVIEW_SUPERSEDED FAKE_GH_LOOKUP_FAIL FAKE_NATIVE_OUTCOME FAKE_WORKER_EXIT FAKE_WORKER_SLEEP CLAUDE_TIMEOUT_SECONDS CODEX_TIMEOUT_SECONDS FAKE_CLOCK FAKE_WORKER_ELAPSED
    [ "$(cat "$WORKER_RUN_COUNT_FILE")" -eq 1 ] || fail "$provider incorrectly corrected after $refusal"
    if [ "$refusal" = budget ] || [ "$refusal" = superseded ]; then
      jq -e '.outcome == "no-deliverable"' < <(tail -n1 "$COMPLETE_LOG") >/dev/null ||
        fail "$provider misreported $refusal ($(tail -n1 "$COMPLETE_LOG"))"
    fi
    if [ "$refusal" = native ]; then
      [ "$rc" -eq 0 ] || fail "$provider lost the native terminal outcome"
    else
      [ "$rc" -ne 0 ] || fail "$provider reported success after $refusal without a deliverable"
    fi
  done
  echo "scenario $provider-bounded-completion: OK"
done
# Observed Antigravity review topology: one explicit coordinator plus four
# system-started reviewer conversations. Recovery must resume that parent,
# preserve its original deadline and refuse an ambiguous/corrupt native store.
for shape in children ambiguous malformed; do
  export FAKE_BRIEF_NO_RESUME=1 FAKE_GH_NO_MATCH=1 FAKE_GH_MATCH_AFTER_WORKER_RUNS=2
  export FAKE_CLOCK=1 FAKE_WORKER_ELAPSED=1 AGY_TIMEOUT_SECONDS=5 FAKE_MODE=review
  export FAKE_AGY_REVIEW_CHILDREN=1
  [ "$shape" != ambiguous ] || export FAKE_AGY_AMBIGUOUS_PARENT=1
  [ "$shape" != malformed ] || export FAKE_AGY_MALFORMED_PARENT=1
  run_scenario "agy-review-recovery-$shape" agy
  if [ "$shape" = children ]; then
    [ "$rc" -eq 0 ] || fail "Antigravity review recovery did not deliver"
    [ "$(cat "$WORKER_RUN_COUNT_FILE")" -eq 2 ] || fail "Antigravity review recovery must run exactly twice"
    grep -Fq -- '--conversation 11111111-1111-4111-8111-111111111111' "$AGY_ARGS_LOG" || fail "Antigravity recovery did not resume the coordinator"
    # Both the first round and the correction on the same conversation run
    # at low effort.
    [ "$(grep -Fc -- '--dangerously-skip-permissions --effort low ' "$AGY_ARGS_LOG")" -eq 2 ] ||
      fail "Antigravity review rounds did not both pass --effort low ($(cat "$AGY_ARGS_LOG"))"
    mapfile -t round_timeouts < <(grep -E '[0-9]+s .*provider-process.mjs .*agy ' "$TIMEOUT_ARGS_LOG" | sed -nE 's/.* ([0-9]+)s .*provider-process.mjs .*agy .*/\1/p')
    [ "${round_timeouts[*]}" = '5 4' ] || fail "Antigravity recovery reset its deadline (${round_timeouts[*]})"
    assert_budget_receipt || fail "Antigravity recovery lost its original deadline"
  else
    [ "$rc" -ne 0 ] || fail "Antigravity recovered an $shape parent"
    [ "$(cat "$WORKER_RUN_COUNT_FILE")" -eq 1 ] || fail "Antigravity guessed an $shape parent"
  fi
  unset FAKE_BRIEF_NO_RESUME FAKE_GH_NO_MATCH FAKE_GH_MATCH_AFTER_WORKER_RUNS FAKE_CLOCK FAKE_WORKER_ELAPSED AGY_TIMEOUT_SECONDS FAKE_MODE
  unset FAKE_AGY_REVIEW_CHILDREN FAKE_AGY_AMBIGUOUS_PARENT FAKE_AGY_MALFORMED_PARENT
done
export FAKE_WORKER_NO_THREAD=1 FAKE_GH_NO_MATCH=1
run_scenario codex-no-thread-no-correction codex
unset FAKE_WORKER_NO_THREAD FAKE_GH_NO_MATCH
[ "$(cat "$WORKER_RUN_COUNT_FILE")" -eq 1 ] || fail "Codex continued without a native thread identity"
export FAKE_WORKER_ERROR_EVENT=1 FAKE_GH_NO_MATCH=1
run_scenario codex-error-event-no-correction codex
unset FAKE_WORKER_ERROR_EVENT FAKE_GH_NO_MATCH
[ "$(cat "$WORKER_RUN_COUNT_FILE")" -eq 1 ] || fail "Codex retried a provider error as missing work"

# Hindsight per-repo memory bootstrap contract: disabled without a token,
# enabled with mode-0600 agent-lcars::<repo> config when HINDSIGHT_TOKEN_FILE is mounted.
run_scenario hindsight-disabled-by-default claude
[ "$rc" -eq 0 ] || fail "hindsight-disabled-by-default scenario failed"
jq -e '.disabled == true and (.apiToken // null) == null' "$HOME/.hindsight/coding-agent.json" >/dev/null ||
  fail "expected disabled coding-agent.json when HINDSIGHT_TOKEN_FILE is absent"
grep -Fq 'Bash,Edit,Write,MultiEdit,mcp__hindsight__*' "$CLAUDE_ARGS_LOG" ||
  fail "claude --allowedTools did not include mcp__hindsight__*"

printf 'fake-hindsight-token-secret987654\n' > "$tmp/hindsight-api-token"
export HINDSIGHT_TOKEN_FILE="$tmp/hindsight-api-token"
printf 'fake-provider-key-secret\n' > "$RUNNER_SECRETS_DIR/opencode-llm-api-key"
export REDACT_SECRET_FILES_LOG="$tmp/redact-secret-files.log"
run_scenario hindsight-enabled-per-repo claude
export HINDSIGHT_TOKEN_FILE="$tmp/no-hindsight-token"
rm -f "$RUNNER_SECRETS_DIR/opencode-llm-api-key"
unset REDACT_SECRET_FILES_LOG
[ "$rc" -eq 0 ] || fail "hindsight-enabled-per-repo scenario failed"
# finalize redacts the Pod's own credentials from what it archives
# (jlapenna/homelab#4683): it must be told every mounted credential file.
grep -Fxq "$tmp/hindsight-api-token" "$tmp/redact-secret-files.log" ||
  fail "finalize was not given the Hindsight token file to redact ($(cat "$tmp/redact-secret-files.log"))"
grep -Fxq "$RUNNER_SECRETS_DIR/opencode-llm-api-key" "$tmp/redact-secret-files.log" ||
  fail "finalize was not given the mounted secrets to redact ($(cat "$tmp/redact-secret-files.log"))"
! grep -q 'fake-hindsight-token-secret987654' "$tmp/redact-secret-files.log" ||
  fail "finalize received a secret value instead of its file path"
[ "$(stat -c '%a' "$HOME/.hindsight/coding-agent.json")" = "600" ] ||
  fail "coding-agent.json must be mode 0600"
jq -e '
  .serverMode == "self-hosted" and
  .apiUrl == "https://memory.lan.jlapenna.net" and
  .apiToken == "fake-hindsight-token-secret987654" and
  .bankId == "agent-lcars::example" and
  .autoInject == "recall" and
  .manageBankConfig == true and
  (.retainTags | index("repo:octo/example") != null) and
  (.retainTags | index("lcars:dispatched") != null)
' "$HOME/.hindsight/coding-agent.json" >/dev/null ||
  fail "coding-agent.json did not match expected per-repo agent-lcars::<repo> contract"
echo "scenario hindsight-per-repo-bootstrap: OK"

# Exact-reference verification is part of this required runner contract gate.
PATH="$real_path" bash "$here/dispatch-prompts.test.sh"
bash "$(dirname "$0")/runtime/verify-outcome.test.sh"
# Its seeding cases build real repositories and start a real engine process.
PATH="$real_path" bash "$(dirname "$0")/runtime/hindsight-bootstrap.test.sh"

"$real_node" --test "$repo_root/apps/runner-autoscaler/runner-image/runtime/provider-process.test.mjs"
"$real_node" --test "$repo_root/apps/runner-autoscaler/runner-image/runtime/provider-drive.test.mjs"
"$real_node" --test "$repo_root/apps/runner-autoscaler/runner-image/runtime/drive/agy.test.mjs"
"$real_node" --test "$repo_root/apps/runner-autoscaler/runner-image/runtime/drive/pi.test.mjs"
"$real_node" --test "$repo_root/apps/runner-autoscaler/runner-image/runtime/drive/opencode.test.mjs"
"$real_node" --test "$repo_root/apps/runner-autoscaler/runner-image/runtime/cap-output-lines.test.mjs"
"$real_node" --test "$repo_root/apps/runner-autoscaler/runner-image/runtime/goose-executor.test.mjs"
"$real_node" --test "$repo_root/apps/runner-autoscaler/runner-image/runtime/codex-job-auth.test.mjs"
"$real_node" --test "$repo_root/apps/runner-autoscaler/runner-image/runtime/claude-job-auth.test.mjs"
"$real_node" --test "$repo_root/apps/runner-autoscaler/runner-image/runtime/agy-job-auth.test.mjs"
"$real_node" --test "$repo_root/apps/runner-autoscaler/runner-image/runtime/goose-environment.test.mjs"
"$real_node" --test "$repo_root/apps/runner-autoscaler/runner-image/runtime/job-secret-environment.test.mjs"
fi

# A runner that ends must take its background loops with it.
for _ in 1 2 3 4 5; do
  leftover="$(leftover_processes)"
  [ -n "$leftover" ] || break
  sleep 1
done
if [ -n "$leftover" ]; then
  # shellcheck disable=SC2086 # One pid per word.
  ps -o pid=,args= -p $leftover >&2 || true
  fail "scenarios left processes running"
fi
echo "direct-runner.sh ${1:-all}: OK"
