#!/usr/bin/env bash

# Agents that share a workstation each start whole-workspace builds and test
# runs, and together they have run it out of memory. Let one heavy Nx command
# run at a time, two while memory is plentiful, and size its workers to the
# memory that is free. CI jobs have a runner each and are not affected.

nx_command_is_heavy() {
  local arg
  case "${1:-}" in
    run | run-many | affected | build | bundle | test | typecheck | lint | e2e) ;;
    *) return 1 ;;
  esac
  for arg in "$@"; do
    # Long-lived targets such as serve must not keep others waiting.
    [[ "$arg" =~ ^([^=]*[:,=])?(build|bundle|test|typecheck|lint|check-contracts|e2e)([-:,].*)?$ ]] &&
      return 0
  done
  return 1
}

# The smallest of the host's available memory and the room left under every
# memory limit this shell runs in. A user's agents share one limited cgroup,
# which can be full while the host still has gigabytes free.
nx_available_mib() {
  local root="${NX_LOCK_CGROUP_ROOT:-/sys/fs/cgroup}" group available limit room
  available="$(awk '/^MemAvailable:/ { print int($2 / 1024) }' \
    "${NX_LOCK_MEMINFO:-/proc/meminfo}" 2>/dev/null)"
  available="${available:-0}"
  group="$(sed -n 's/^0:://p' /proc/self/cgroup 2>/dev/null)"
  group="${NX_LOCK_CGROUP:-$group}"
  while [ -n "$group" ] && [ "$group" != / ]; do
    limit="$(cat "$root$group/memory.max" 2>/dev/null || true)"
    if [[ "$limit" =~ ^[0-9]+$ ]]; then
      # Page cache is reclaimed before anything is killed.
      room="$(awk -v limit="$limit" -v used="$(cat "$root$group/memory.current")" '
        $1 == "inactive_file" || $1 == "active_file" { used -= $2 }
        END { print int((limit - used) / 1048576) }' "$root$group/memory.stat")"
      ((room >= available)) || available="$room"
    fi
    group="${group%/*}"
  done
  echo "$available"
}

# Returns 0 holding a slot on descriptor 9, 1 when the caller should run
# without one. A stuck holder delays others; it never blocks them for good.
nx_acquire_workstation_slot() {
  local dir="${XDG_CACHE_HOME:-$HOME/.cache}/agent-lcars-nx-slots"
  local limit="${NX_LOCK_WAIT_SECONDS:-900}" started=$SECONDS told='' slots slot
  mkdir -p "$dir" || return 1
  while :; do
    slots=1
    [ "$(nx_available_mib)" -lt 4096 ] || slots=2
    for ((slot = 1; slot <= slots; slot++)); do
      exec 9>"$dir/$slot" || return 1
      flock -n 9 && return 0
    done
    if ((SECONDS - started >= limit)); then
      exec 9>&-
      echo "tools/nx: still busy after ${limit}s; running without a slot." >&2
      return 1
    fi
    if [ -z "$told" ]; then
      echo "tools/nx: waiting for another heavy Nx command on this host (up to ${limit}s)." >&2
      told=1
    fi
    sleep 1
  done
}

# About 1 GiB per worker, and at most half the CPUs. A caller's own choice wins.
nx_bound_workers() {
  local workers cpus
  cpus="$(nproc)"
  workers=$(($(nx_available_mib) / 1024))
  ((workers <= cpus / 2)) || workers=$((cpus / 2))
  ((workers >= 1)) || workers=1
  export VITEST_MAX_WORKERS="${VITEST_MAX_WORKERS:-$workers}"
  export NX_PARALLEL="${NX_PARALLEL:-$((workers < 3 ? workers : 3))}"
}
