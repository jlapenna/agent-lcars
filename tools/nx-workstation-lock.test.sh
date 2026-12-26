#!/usr/bin/env bash
# Heavy Nx commands on one host take turns, and never deadlock or leak a slot.
set -euo pipefail

repo="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
root="$(mktemp -d)"
trap 'rm -rf "$root"' EXIT
fail() {
  echo "FAIL: $1" >&2
  exit 1
}

mkdir -p "$root/bin" "$root/workspace/tools" "$root/cgroup/agents/shell"
cp "$repo"/tools/nx "$repo"/tools/nx-native-file-cache.sh "$repo"/tools/nx-workstation-lock.sh \
  "$root/workspace/tools/"
nx="$root/workspace/tools/nx"
export LOG="$root/log" ROOT_DIR="$root"
cat >"$root/bin/pnpm" <<'FAKE'
#!/usr/bin/env bash
echo "start workers=${VITEST_MAX_WORKERS:-unset} parallel=${NX_PARALLEL:-unset}" >>"$LOG"
case "$*" in
  *:test-nested*) "$ROOT_DIR/workspace/tools/nx" run inner:test ;;
  *:test-orphan*) sleep 30 >/dev/null 2>&1 & echo $! >"$ROOT_DIR/orphan" ;;
  *:test-fail*) exit 7 ;;
esac
sleep "${FAKE_SECONDS:-0}"
echo end >>"$LOG"
FAKE
chmod +x "$root/bin/pnpm"
export PATH="$root/bin:$PATH" XDG_CACHE_HOME="$root/cache" NX_NATIVE_FILE_CACHE_DIRECTORY="$root/native"
export NX_LOCK_MEMINFO="$root/meminfo" NX_LOCK_CGROUP_ROOT="$root/cgroup" NX_LOCK_CGROUP=/agents/shell
unset CI AGENT_LCARS_NX_SLOT NX_PARALLEL VITEST_MAX_WORKERS
export NPROC=8
cat >"$root/bin/nproc" <<'FAKE'
#!/usr/bin/env bash
echo "$NPROC"
FAKE
chmod +x "$root/bin/nproc"
workers() { # expected workers, expected parallel, command...
  local want="start workers=$1 parallel=$2"
  shift 2
  : >"$LOG"
  "$nx" "$@"
  [ "$(head -n 1 "$LOG")" = "$want" ] || fail "$*: $(head -n 1 "$LOG"), expected $want"
}
memory() { # host MiB, cgroup room MiB
  echo "MemAvailable: $(($1 * 1024)) kB" >"$NX_LOCK_MEMINFO"
  echo $((8192 * 1048576)) >"$root/cgroup/agents/memory.max"
  echo $(((8192 - $2 + 100) * 1048576)) >"$root/cgroup/agents/memory.current"
  echo "inactive_file $((100 * 1048576))" >"$root/cgroup/agents/memory.stat"
  echo max >"$root/cgroup/agents/shell/memory.max"
}
order() { cut -d' ' -f1 "$LOG" | tr '\n' ' '; }
pair() { # run two commands together
  : >"$LOG"
  FAKE_SECONDS=1 "$nx" "$@" 2>/dev/null &
  FAKE_SECONDS=1 "$nx" "$@" 2>/dev/null &
  wait
}

memory 16000 2048
pair run a:test
[ "$(order)" = 'start end start end ' ] || fail "heavy commands overlapped: $(order)"
grep -Eq 'workers=[12] parallel=[12]$' "$LOG" || fail "workers ignored the cgroup limit: $(cat "$LOG")"
pair run a:serve
[ "$(order)" = 'start start end end ' ] || fail "a serve target waited: $(order)"
CI=true pair run a:test
[ "$(order)" = 'start start end end ' ] || fail "CI waited: $(order)"
memory 16000 7000
pair run-many -t lint typecheck
[ "$(order)" = 'start start end end ' ] || fail "plentiful memory allowed one command: $(order)"

# A command that started beside another must not be joined once memory is short.
mkdir -p "$XDG_CACHE_HOME/agent-lcars-nx-slots"
flock -o "$XDG_CACHE_HOME/agent-lcars-nx-slots/2" sleep 3 &
sleep 0.3
memory 16000 2048
NX_LOCK_WAIT_SECONDS=1 "$nx" run a:test 2>"$root/err"
grep -q 'running without a slot' "$root/err" || fail 'low memory ignored the second slot'
wait

# The share of memory is divided between targets, under the per-target cap.
memory 16000 8000
NPROC=16 workers 2 3 run-many -t test
NPROC=16 workers 1 3 run-many -t test --parallel=6
NPROC=16 workers 3 3 affected -t test --parallel 2
NPROC=16 workers 4 3 run a:test
NPROC=32 workers 7 3 run a:test
VITEST_MAX_WORKERS=5 workers 5 3 run a:test

# In a private cgroup namespace the limit sits on the mounted root.
cp "$root"/cgroup/agents/memory.* "$root/cgroup/"
sed -i 's/.*/max/' "$root/cgroup/agents/memory.max"
memory_root="$(NX_LOCK_CGROUP=/ bash -c '. "$1"; nx_available_mib' _ "$repo/tools/nx-workstation-lock.sh")"
[ "$memory_root" = 8000 ] || fail "the root limit read as $memory_root MiB"
[ "$(bash -c '. "$1"; nx_available_mib' _ "$repo/tools/nx-workstation-lock.sh")" = 8000 ] ||
  fail 'a nested group skipped the root limit'
rm "$root"/cgroup/memory.*

memory 16000 2048
timeout 10 "$nx" run a:test-nested || fail 'a nested command deadlocked'
status=0
"$nx" run a:test-fail || status=$?
[ "$status" -eq 7 ] || fail "exit status became $status"
"$nx" run a:test-orphan
NX_LOCK_WAIT_SECONDS=2 "$nx" run a:test 2>"$root/err"
kill "$(cat "$root/orphan")"
[ ! -s "$root/err" ] || fail "an orphan kept the slot: $(cat "$root/err")"
flock -o "$XDG_CACHE_HOME/agent-lcars-nx-slots/1" sleep 4 &
sleep 0.5
NX_LOCK_WAIT_SECONDS=1 "$nx" run a:test 2>"$root/err" || fail 'a stuck holder blocked the command'
grep -q 'running without a slot' "$root/err" || fail 'the bounded wait was not reported'
wait
echo 'nx-workstation-lock: OK'
