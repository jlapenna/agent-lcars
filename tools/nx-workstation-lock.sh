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
  group="${group%/}"
  # Up to and including the mounted root: in a private cgroup namespace the
  # limit is there and this shell's own group reads as `/`.
  while :; do
    limit="$(cat "$root$group/memory.max" 2>/dev/null || true)"
    if [[ "$limit" =~ ^[0-9]+$ ]]; then
      # Page cache is reclaimed before anything is killed.
      room="$(awk -v limit="$limit" -v used="$(cat "$root$group/memory.current")" '
        $1 == "inactive_file" || $1 == "active_file" { used -= $2 }
        END { print int((limit - used) / 1048576) }' "$root$group/memory.stat")"
      ((room >= available)) || available="$room"
    fi
    [ -n "$group" ] || break
    group="${group%/*}"
  done
  echo "$available"
}

# Returns 0 holding a slot on descriptor 9, 1 when the caller should run
# without one. While memory is short it holds both slots (the second on 8), so
# it neither joins a command in either slot nor is joined later. A stuck holder
# delays others; it never blocks them for good.
nx_acquire_workstation_slot() {
  local dir="${XDG_CACHE_HOME:-$HOME/.cache}/agent-lcars-nx-slots"
  local limit="${NX_LOCK_WAIT_SECONDS:-900}" started=$SECONDS told=''
  mkdir -p "$dir" || return 1
  while :; do
    exec 9>"$dir/1" 8>"$dir/2" || return 1
    if [ "$(nx_available_mib)" -lt 4096 ]; then
      flock -n 9 && flock -n 8 && return 0
    elif flock -n 9; then
      exec 8>&-
      return 0
    elif flock -n 8; then
      exec 9>&8 8>&-
      return 0
    fi
    exec 9>&- 8>&- # Never wait while holding one of the two.
    if ((SECONDS - started >= limit)); then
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

# About 1 GiB per worker, shared by the test targets Nx runs at once. Vitest
# lets this value replace vitest.config.base.mts's cap of a quarter of the
# CPUs per target, so keep that cap here. A caller's own choice wins.
nx_bound_workers() {
  local total cpus parallel each arg previous=''
  cpus="$(nproc)"
  total=$(($(nx_available_mib) / 1024))
  ((total >= 1)) || total=1
  export NX_PARALLEL="${NX_PARALLEL:-$((total < 3 ? total : 3))}"
  parallel="$NX_PARALLEL"
  for arg in "$@"; do
    case "$previous $arg" in
      *' --parallel='* | *' --maxParallel='*) parallel="${arg#*=}" ;;
      '--parallel '* | '--maxParallel '*) parallel="$arg" ;;
    esac
    previous="$arg"
  done
  [[ "$parallel" =~ ^[1-9][0-9]*$ ]] || parallel=3
  # Every other command names one project's target.
  case "${1:-}" in run-many | affected) ;; *) parallel=1 ;; esac
  each=$((total / parallel))
  ((each <= cpus / 4)) || each=$((cpus / 4 > 2 ? cpus / 4 : 2))
  ((each <= total)) || each="$total"
  ((each >= 1)) || each=1
  export VITEST_MAX_WORKERS="${VITEST_MAX_WORKERS:-$each}"
}
