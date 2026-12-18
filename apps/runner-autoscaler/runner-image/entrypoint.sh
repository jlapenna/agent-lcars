#!/bin/bash
set -e

# agent-lcars (native-work-items sub-project 4): a container the
# runner-autoscaler launched directly for one claimed queue-executor run,
# not a registered GitHub Actions runner at all.
# Its stdout and stderr pass through a per-line byte cap (#3949) so no single
# printed result line can exceed what the log collector carries. Bash stays
# PID 1 so it keeps reaping orphaned processes (node does not), and forwards
# termination signals to the wrapper, which forwards them to the runner.
if [ "${RUNNER_MODE:-}" = "direct" ]; then
  "${CAP_OUTPUT_NODE:-/usr/bin/node}" \
    "${CAP_OUTPUT_LINES:-/usr/local/lib/agent-lcars/runtime/cap-output-lines.mjs}" \
    "${DIRECT_RUNNER:-/usr/local/lib/agent-lcars/direct-runner.sh}" &
  capped_pid=$!
  for signal in TERM INT HUP; do
    # shellcheck disable=SC2064 # expand the signal name now
    trap "kill -$signal $capped_pid 2>/dev/null || true" "$signal"
  done
  # A trapped signal interrupts wait; keep waiting until the wrapper exits.
  status=0
  while :; do
    status=0
    wait "$capped_pid" || status=$?
    kill -0 "$capped_pid" 2>/dev/null || break
  done
  exit "$status"
fi

# The image-owned toolchain (Actions Node runtimes, Corepack pnpm, Java 21+,
# the trusted OpenCode CLI and its --auto contract, the action-archive cache)
# is proven once by verify-image-invariants.sh while the image is built
# (#2033). Every container starts from that verified, content-addressed
# filesystem and nothing mounts over those paths, so boot no longer re-runs
# the same probes before registering (#468's preflight moved to the build).

# agent-lcars#1330: point the runner at the baked action-archive cache so
# `uses:` tarballs resolve locally instead of from codeload (outage
# resilience).
export ACTIONS_RUNNER_ACTION_ARCHIVE_CACHE=/opt/actions-archive-cache

# Execute the runner's standard run script with passed arguments
exec /home/runner/run.sh "$@"
