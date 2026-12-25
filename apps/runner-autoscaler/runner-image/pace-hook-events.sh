#!/usr/bin/env bash
# Keeps a scripted turn in step with the hooks it triggers. The fake providers
# run it before they reply.
# Usage: pace-hook-events.sh <home> prompt|tool   Exits 1 after 20 s.
#   prompt  Waits for the start and prompt events, which can ship in either
#           order, then moves the session's last ship time a minute back:
#           `lcars hook` ships PostToolUse at most once per 15 s after any
#           other event.
#   tool    Waits for the tool event. Claude Code and Codex run PostToolUse in
#           the background, and a turn that ends first can cut it off.
set -u
state_dir="$1/.local/state/agent-lcars"
spooled() {
  cat "$state_dir"/spool/events*.ndjson 2> /dev/null |
    jq -se --arg kind "$1" 'any(.[]; .kind == $kind)' > /dev/null 2>&1
}
open_tool_window() {
  local state aged
  for state in "$state_dir"/hook-sessions/*.json; do
    # The hook client holds <id>.lock while it ships and saves the state.
    [ -f "$state" ] && [ ! -e "${state%.json}.lock" ] || continue
    aged="$(jq -ce '.lastShippedAt = (now - 60 | todate)' "$state" 2> /dev/null)" || continue
    printf '%s\n' "$aged" > "$state"
    return 0
  done
  return 1
}
paced() {
  case "$1" in
    prompt) spooled start && spooled prompt && open_tool_window ;;
    tool) spooled tool ;;
  esac
}
deadline=$((SECONDS + 20))
until paced "$2"; do
  [ "$SECONDS" -lt "$deadline" ] || exit 1
  sleep 0.1
done
