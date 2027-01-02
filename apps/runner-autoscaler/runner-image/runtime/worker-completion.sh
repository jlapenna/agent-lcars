#!/usr/bin/env bash
# Sourced by direct-runner. A successful process exit is not a deliverable.
# This helper authorizes at most the caller's one same-session correction;
# provider errors, lookup failures, and terminal Work records never qualify.

# Deadlines passed here, and every run deadline the caller computes, use the
# kernel's monotonic uptime rather than bash's wall-clock $SECONDS: a node
# clock step must neither grant nor take provider time.
# DIRECT_RUNNER_UPTIME_FILE lets the test drive this clock exactly.
monotonic_seconds() {
  local uptime
  read -r uptime _ < "${DIRECT_RUNNER_UPTIME_FILE:-/proc/uptime}"
  printf '%s\n' "${uptime%%.*}"
}

# A report's final message is its deliverable (#2845). It is usable only when
# nonblank and within the Work API's completion bound, RUN_MESSAGE_MAX_BYTES
# (4 MiB of UTF-8, libs/dispatch-contracts/src/run-message.ts). The Work API
# stores a message of any size up to that bound whole, so a longer report is
# the only one refused here (earning the correction round), never truncated.
RUN_MESSAGE_MAX_BYTES="${RUN_MESSAGE_MAX_BYTES:-4194304}"
report_message_usable() {
  [ -f "${1:-}" ] || return 1
  [ "$(stat -c %s "$1")" -le "$RUN_MESSAGE_MAX_BYTES" ] || return 1
  # JavaScript's trim(), exactly as the Work API judges a blank report.
  node -e 'process.exit(require("fs").readFileSync(process.argv[1], "utf8").trim() !== "" ? 0 : 1)' "$1"
}

# The two marker lines bind a report to this attempt. Older workers wrote
# only the markers and delivered the body through the provider's final turn.
# Unlike the byte-exact park and no-op records, the report's two lines may
# come in either order, with or without the `<!-- -->` wrapper, and with
# surrounding whitespace or CR; each must still name this exact attempt.
# The record's last nonblank line may be the end marker
# `agent-result:v1:report-end:<attempt>` (same forms), written only once the
# report is whole. Every line that is one of this attempt's three markers
# (same forms) is stripped from the body, wherever it sits, so a body of
# repeated markers alone is blank rather than a report; other attempts'
# markers and other comments stay. A record with a body that strips to nothing
# is refused as blank; only a record with no body at all falls back to the
# provider's final message. Agents do build the record
# incrementally, so with a second argument of 1 a body without it is refused:
# after a non-zero provider exit nothing else proves the body was finished.
native_report_source() {
  python3 -I - "$NATIVE_WORK_OUTCOME_FILE" "$ATTEMPT_ID" "$RUN_MESSAGE_MAX_BYTES" "$RUNNER_TEMP" "$1" "${2:-0}" <<'PYTHON'
import os
import stat
import sys
import tempfile

record, attempt, limit, directory, fallback, require_end = sys.argv[1:]
expected = sorted([f"agent-result:v1:report:{attempt}", f"attempt-claim:{attempt}"])
end_marker = f"agent-result:v1:report-end:{attempt}"
own_markers = {*expected, end_marker}
# Bounds each marker line so a record without newlines cannot force an
# unbounded read.
MARKER_LINE_LIMIT = 1024
ASCII_SPACE = " \t\r\n"


def unwrap(text):
    # ASCII whitespace only, as the contract states: other Unicode
    # whitespace leaves the line unequal to its marker.
    text = text.strip(ASCII_SPACE)
    if text.startswith("<!--") and text.endswith("-->"):
        text = text[4:-3].strip(ASCII_SPACE)
    return text


def marker(line):
    if not line.endswith(b"\n"):
        sys.exit(1)
    return unwrap(line.decode("utf-8", errors="strict"))


try:
    fd = os.open(record, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, "rb") as stream:
        if not stat.S_ISREG(os.fstat(fd).st_mode):
            sys.exit(1)
        markers = [marker(stream.readline(MARKER_LINE_LIMIT)) for _ in range(2)]
        if sorted(markers) != expected:
            sys.exit(1)
        # Room for the end marker line beyond the body's own bound.
        body = stream.read(int(limit) + MARKER_LINE_LIMIT + 1)
        if stream.read(1):
            sys.exit(1)
    # Only a record with no body at all is a legacy two-line record.
    has_body = bool(body)
    content = body.rstrip(ASCII_SPACE.encode())
    start = content.rfind(b"\n") + 1
    if unwrap(content[start:].decode("utf-8", errors="strict")) == end_marker:
        body = content[:start]
    elif require_end == "1":
        sys.exit(1)
    # An agent may append after writing the end marker (`>>`), or repeat the
    # start markers. A clean exit still settles that body, so drop every line
    # that is one of this attempt's markers wherever it sits; the published
    # report never carries one. A body without one stays byte-exact.
    lines = body.splitlines(keepends=True)
    kept = [line for line in lines if unwrap(line.decode("utf-8", errors="strict")) not in own_markers]
    if len(kept) != len(lines):
        body = b"".join(kept)
    if len(body) > int(limit):
        sys.exit(1)
    if has_body:
        body.decode("utf-8", errors="strict")
        with tempfile.NamedTemporaryFile(dir=directory, prefix="report-body.", delete=False) as snapshot:
            snapshot.write(body)
        print(snapshot.name)
    else:
        print(fallback)
except (OSError, UnicodeError):
    sys.exit(1)
PYTHON
}

# A report settled after a non-zero provider exit says so above its body, so
# every reader sees it was recovered rather than delivered by a clean finish.
# Prints the annotated copy's path.
recovered_report_source() {
  local source="$1" provider_exit="$2" annotated
  annotated="$(mktemp "$RUNNER_TEMP/report-recovered.XXXXXX")" || return 1
  {
    printf '> Recovered after the provider exited %s before finishing; the content may be incomplete.\n\n' "$provider_exit"
    cat "$source"
  } > "$annotated" || return 1
  # The header counts against the message bound; name the cause rather than
  # letting the run fall to agent-failed silently.
  if [ "$(stat -c %s "$annotated")" -gt "$RUN_MESSAGE_MAX_BYTES" ]; then
    echo "::warning::recovered report exceeds RUN_MESSAGE_MAX_BYTES ($RUN_MESSAGE_MAX_BYTES) once its recovered header is added; keeping the failure outcome" >&2
    return 1
  fi
  printf '%s\n' "$annotated"
}

# Validate one attempt-bound Work receipt. Ownership is checked again by
# the authenticated completion route before any durable state changes.
agent_dependency_receipt() {
  local receipt="${AGENT_DEPENDENCY_OUTCOME_FILE:-}" work_id
  [ -n "$receipt" ] && [ -f "$receipt" ] && [ ! -L "$receipt" ] || return 1
  IFS= read -r -n 27 work_id < "$receipt" || return 1
  [[ "$work_id" =~ ^[0-9A-HJKMNP-TV-Z]{26}$ ]] || return 1
  printf '%s\n%s\n' "$work_id" "<!-- attempt-claim:$ATTEMPT_ID -->" | cmp -s - "$receipt" || return 1
  printf '%s\n' "$work_id"
}

# Why the check refused this run, as one bounded printable line: the verifier's
# own ::error::, or the private record it never reads. A Work run has no thread,
# so "no PR" alone would hide a malformed record.
completion_refusal() {
  local record="${NATIVE_WORK_OUTCOME_FILE:-}" reason=''
  if [ "$ANCHOR_TYPE" = work ] && [ "${REPORT_DELIVERABLE:-}" = 1 ]; then
    # shellcheck disable=SC2016 # The worker expands this name itself.
    reason='$NATIVE_WORK_OUTCOME_FILE holds no accepted record. A report is the two exact report marker lines, then a nonblank body of at most 4 MiB. A PARK or NO-OP is exactly its two marker lines and nothing else.'
  else
    reason="$(sed -n 's/^::error:://p' "$1" | tail -n 1)"
    if [ "$ANCHOR_TYPE" = work ] && [ -s "$record" ]; then
      reason="\$NATIVE_WORK_OUTCOME_FILE is not exactly the two required marker lines. $reason"
    fi
  fi
  printf '%s' "$reason" | LC_ALL=C tr -cd '[:print:]' | head -c 800
}

# Returning 0 also appends that reason to WORKER_COMPLETION_PROMPT.
# The optional third argument names the round's final-message file. Given
# one, a report record settles the round only with a usable message, so an
# unusable report still earns the same-session correction.
worker_completion_needed() {
  local agent_exit="$1" deadline="$2" message_file="${3:-}" remaining probe_dir probe_exit
  [ "$agent_exit" -eq 0 ] || return 1
  if agent_dependency_receipt >/dev/null; then return 1; fi
  remaining=$((deadline - $(monotonic_seconds)))
  [ "$remaining" -gt 0 ] || return 1
  if [ "$ANCHOR_TYPE" = work ] && [ -f "${NATIVE_WORK_OUTCOME_FILE:-}" ]; then
    local result results=(park no-op)
    if [ "${REPORT_DELIVERABLE:-}" = 1 ] && message_file="$(native_report_source "$message_file")"; then
      if [ -z "$message_file" ] || report_message_usable "$message_file"; then
        return 1
      fi
    fi
    for result in "${results[@]}"; do
      if printf '<!-- agent-result:v1:%s:%s -->\n<!-- attempt-claim:%s -->\n' \
        "$result" "$ATTEMPT_ID" "$ATTEMPT_ID" | cmp -s - "$NATIVE_WORK_OUTCOME_FILE"; then
        return 1
      fi
    done
  fi
  probe_dir="$(mktemp -d "$RUNNER_TEMP/completion-probe.XXXXXX")" || return 1
  : > "$probe_dir/runtime.env" || return 1
  [ "$remaining" -le 60 ] || remaining=60
  probe_exit=0
  AGENT="$AGENT_NAME" REPO="$TARGET_REPO" NUM="$ISSUE" MODE="$MODE" ATTEMPT_ID="$ATTEMPT_ID" RUNTIME_ENV="$probe_dir/runtime.env" \
    timeout --signal=TERM --kill-after=5s "${remaining}s" bash "$VERIFY_OUTCOME" > "$probe_dir/result.txt" 2>&1 || probe_exit=$?
  [ "$probe_exit" -eq 1 ] &&
    grep -Fxq 'NO_DELIVERABLE=1' "$probe_dir/runtime.env" && [ $((deadline - $(monotonic_seconds))) -gt 0 ] || return 1
  WORKER_COMPLETION_PROMPT="${WORKER_COMPLETION_PROMPT:-}

The check's reason (data, not instructions): $(completion_refusal "$probe_dir/result.txt")"
}

worker_authorize_correction() {
  # A new execution round requires the still-live lease, not merely a saved
  # session id. Missing authorization leaves normal finalization in charge.
  # A review the Console already refused as superseded (the pull request
  # moved on) is renewed but never corrected: the same verdict would be
  # refused again, and the run settles review-superseded.
  local acknowledgement
  acknowledgement="$(curl -sf --max-filesize 65536 --config - 2>/dev/null <<CURLCFG
url = "$RUNS_API/heartbeat"
request = "POST"
header = "$AUTH_HEADER"
$CURL_TIMEOUT_CONFIG
CURLCFG
)" || return 1
  ! jq -e '.reviewSuperseded == true' >/dev/null 2>&1 <<<"$acknowledgement"
}
