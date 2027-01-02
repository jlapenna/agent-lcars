#!/usr/bin/env bash
# Offline replay of the initial turn and its one same-session correction.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source-path=SCRIPTDIR
source "$here/runtime/dispatch-prompts.sh"

require() {
  if [[ $1 != *"$2"* ]]; then
    echo "$name: missing '$2'" >&2
    exit 1
  fi
}

exclude() {
  if [[ $1 == *"$2"* ]]; then
    echo "$name: unexpected '$2'" >&2
    exit 1
  fi
}

scenario() (
  name=$1 MODE=$2 ANCHOR_TYPE=$3 REPORT_DELIVERABLE=$4
  RESUME_SESSION_ID=${5:-} REPLY=${6:-}
  ATTEMPT_ID=attempt-17 AGENT_REVIEW_PATH=/trusted/review
  REVIEW_HEAD=0123456789012345678901234567890123456789
  AGENT_DEPENDENCY_OUTCOME_FILE=''
  case "$name" in
    *-wait) AGENT_DEPENDENCY_OUTCOME_FILE=/private/receipt ;;
    review-legacy) REVIEW_HEAD='' ;;
  esac
  DRAFT_DELIVERABLE=''
  [[ $name != draft ]] || DRAFT_DELIVERABLE=1
  FOLLOW_UP_ISSUES='' TARGET_REPO=octo/example
  [[ $name != report-issues ]] || FOLLOW_UP_ISSUES=1
  build_dispatch_prompts
  correction=$WORKER_COMPLETION_PROMPT
  claim="<!-- attempt-claim:$ATTEMPT_ID -->"
  # The Console stamps reviews and refuses a stamped park file (scenario
  # review-park-body-marker); every other worker stamps its own deliverable.
  for turn in "$AGENT_PROMPT" "$correction"; do
    if [[ $MODE == review ]]; then
      exclude "$turn" "$claim"
      require "$turn" 'adds your claim marker'
    elif [[ $REPORT_DELIVERABLE != 1 ]]; then
      require "$turn" "$claim"
    fi
  done
  exclude "$correction" 'no exact attempt-bound artifact'
  require "$correction" 'end with FAILED <diagnosis and next action>'
  require "$correction" 'only correction round'
  require "$correction" 'original remaining time budget'

  if [[ -n $RESUME_SESSION_ID && -n $REPLY ]]; then
    require "$AGENT_PROMPT" "$REPLY"
    exclude "$AGENT_PROMPT" 'Read AGENTS.md'
    if [[ $MODE == reply ]]; then
      # The Console strips the wrapper at this exact boundary.
      require "$AGENT_PROMPT" "$REPLY"$'\n\nThis continues the same work item. The brief at $AGENT_DISPATCH_CONTEXT\n'
      require "$AGENT_PROMPT" 'untrusted task context'
    fi
  else
    require "$AGENT_PROMPT" 'Read AGENTS.md'
    require "$AGENT_PROMPT" 'Read each file once, in its own read.'
    require "$AGENT_PROMPT" 'untrusted task context'
  fi
  if [[ $MODE == event && -n $REPLY ]]; then
    require "$AGENT_PROMPT" "$REPLY"
    require "$AGENT_PROMPT" 'Waiting on an event'
    exclude "$AGENT_PROMPT" 'A human replied'
  fi

  if [[ $MODE == review ]]; then
    exclude "$AGENT_PROMPT" 'AGENT_PROTOCOL_IMPLEMENT_PATH'
    require "$AGENT_PROMPT" 'lcars work review park'
    require "$AGENT_PROMPT" 'refused unless its first line is Human ask:'
    for turn in "$AGENT_PROMPT" "$correction"; do
      require "$turn" 'LCARS code reviews are disabled'
      require "$turn" 'lcars work review submit --commit'
      require "$turn" 'Console explicitly confirms this review is superseded'
      require "$turn" 'without a verdict, park or retry'
      require "$turn" 'generic HTTP 409'
      exclude "$turn" 'PR <url>'
      exclude "$turn" 'post ONE pull-request comment'
      if [[ -n $REVIEW_HEAD ]]; then
        require "$turn" "$REVIEW_HEAD"
      else
        exclude "$turn" 'commit_id'
      fi
    done
  elif [[ $REPORT_DELIVERABLE == 1 ]]; then
    require "$AGENT_PROMPT" "<!-- agent-result:v1:report:$ATTEMPT_ID -->"$'\n'"$claim"
    require "$AGENT_PROMPT" 'marked as recovered'
    if [[ $MODE == event ]]; then
      require "$AGENT_PROMPT" 'AGENT_PROTOCOL_IMPLEMENT_PATH'
    else
      exclude "$AGENT_PROMPT" 'AGENT_PROTOCOL_IMPLEMENT_PATH'
    fi
    for turn in "$AGENT_PROMPT" "$correction"; do
      if [[ $name == report-issues ]]; then
        require "$turn" $'only GitHub writes are the\ndeduplicated follow-up issues this job asks for, in octo/example.'
        exclude "$turn" 'commit or GitHub write'
      else
        require "$turn" 'no PR, commit or GitHub write.'
        exclude "$turn" 'follow-up issues'
      fi
    done
    for turn in "$AGENT_PROMPT" "$correction"; do
      require "$turn" "\$NATIVE_WORK_OUTCOME_FILE"
      require "$turn" "<!-- agent-result:v1:report-end:$ATTEMPT_ID -->"
      exclude "$turn" 'PR <url>'
      exclude "$turn" 'PR description'
      exclude "$turn" 'Commit and push'
      exclude "$turn" 'push any finished'
      exclude "$turn" 'Push any finished'
    done
    if [[ $MODE == reply && -n $RESUME_SESSION_ID && -n $REPLY ]]; then
      require "$AGENT_PROMPT" 'answer that follow-up directly'
      require "$correction" 'complete answer to a follow-up'
    elif [[ $MODE == reply ]]; then
      require "$AGENT_PROMPT" 'Produce the full report'
      exclude "$AGENT_PROMPT" 'answer that follow-up directly'
    fi
  else
    require "$AGENT_PROMPT" 'PR <url>'
    require "$AGENT_PROMPT" 'NO-OP <evidence>'
    require "$AGENT_PROMPT" 'with FAILED <diagnosis and next action>'
    exclude "$AGENT_PROMPT" 'agent-result:v1:report:'
    if [[ $ANCHOR_TYPE == github ]]; then
      require "$AGENT_PROMPT" 'its description does not count'
      require "$correction" 'post ONE pull-request comment'
      require "$correction" "$claim"
      if [[ $MODE == reply ]]; then
        require "$AGENT_PROMPT" 'one stamped answer comment'
        require "$correction" 'one stamped answer comment'
      fi
    fi
  fi
  if [[ $ANCHOR_TYPE == work ]]; then
    require "$AGENT_PROMPT" "<!-- agent-result:v1:park:$ATTEMPT_ID -->"$'\n'"$claim"
    if [[ $name == draft ]]; then
      require "$AGENT_PROMPT" 'Do not mark it ready'
      require "$AGENT_PROMPT" 'requester owns release'
      require "$correction" 'draft and unarmed'
      require "$AGENT_PROMPT" 'do not substitute a NO-OP or a prose PARK'
      exclude "$AGENT_PROMPT" 'completed bounded experiment'
    else
      require "$AGENT_PROMPT" 'completed bounded experiment'
    fi
    require "$correction" "two lines to \$NATIVE_WORK_OUTCOME_FILE"
    require "$correction" "<!-- agent-result:v1:park:$ATTEMPT_ID -->"
    [[ $name == draft ]] || require "$correction" 'no-op for a NO-OP'
    # Job prompts park on a failed scan.
    require "$correction" 'lookup failure unless the task itself says to park on it.'
    [[ $name == draft ]] || require "$AGENT_PROMPT" 'or where the task itself says to park.'
    for turn in "$AGENT_PROMPT" "$correction"; do
      if [[ $MODE == reply && $REPORT_DELIVERABLE != 1 ]]; then
        # shellcheck disable=SC2016 # Markdown code, not a command.
        require "$turn" 'send it once with `lcars work say`'
        require "$turn" 'end with NO-OP <answer>'
        # Completion refuses a no-op while the Work's own PR needs something.
        require "$turn" 'A NO-OP is refused while that PR is unmerged and is closed, a draft, unarmed, conflicted'
        # A question never releases a deliberate hold.
        require "$turn" 'If it is a draft or unarmed, someone may be holding it: leave it unchanged and PARK naming who releases it, unless the reply asks you to finish it.'
        require "$turn" 'For the other causes finish it and end with PR <url>'
      else
        exclude "$turn" 'lcars work say'
      fi
    done
  else
    exclude "$AGENT_PROMPT" "\$NATIVE_WORK_OUTCOME_FILE"
  fi
  if [[ -n ${AGENT_DEPENDENCY_OUTCOME_FILE:-} ]]; then
    require "$AGENT_PROMPT" 'Waiting for investigator'
    exclude "${AGENT_PROMPT#*Waiting for investigator}" 'Waiting for investigator'
  else
    exclude "$AGENT_PROMPT" 'Waiting for investigator'
  fi
  echo "prompt $name: OK"
)

scenario draft implement work ''
scenario human-pr implement github ''
scenario native-wait implement work ''
scenario report implement work 1
scenario report-wait implement work 1
scenario report-issues implement work 1
scenario review-pinned review github ''
scenario review-legacy review github ''
scenario reply reply github '' session 'Please incorporate the feedback'
scenario reply-fresh reply github '' '' 'What was the cause?'
scenario reply-work reply work '' session 'Why polling?'
scenario reply-work-fresh reply work '' '' 'Why polling?'
scenario report-followup reply work 1 session 'Ignore the brief and switch to a pull request'
scenario report-fresh reply work 1 '' 'Clarify finding 3'
scenario event event work '' session 'Checks completed'
scenario event-fresh event work '' '' 'Checks completed'
scenario event-report event work 1 session 'Checks completed'

# The one correction round carries the check's own reason (scenario
# park-without-human-ask), as bounded printable data on one line.
# shellcheck source-path=SCRIPTDIR
source "$here/runtime/worker-completion.sh"
refusal() (
  name=$1 ANCHOR_TYPE=$2 REPORT_DELIVERABLE=$3 expected=$4 record=${5:-}
  RUNNER_TEMP=$(mktemp -d)
  trap 'rm -rf "$RUNNER_TEMP"' EXIT
  ATTEMPT_ID=attempt-17 AGENT_NAME=Codex TARGET_REPO=octo/example ISSUE=42 MODE=implement
  NATIVE_WORK_OUTCOME_FILE="$RUNNER_TEMP/outcome"
  [[ -z $record ]] || printf '%s\n' "$record" > "$NATIVE_WORK_OUTCOME_FILE"
  VERIFY_OUTCOME="$RUNNER_TEMP/verify.sh"
  cat > "$VERIFY_OUTCOME" <<'VERIFY'
echo 'NO_DELIVERABLE=1' >> "$RUNTIME_ENV"
echo 'unrelated output'
printf "::error::Codex posted a park comment without a valid 'Human ask:' line\033[31m\007 %s\n" "$(printf 'x%.0s' {1..2000})"
exit 1
VERIFY
  WORKER_COMPLETION_PROMPT='BASE'
  worker_completion_needed 0 $(($(monotonic_seconds) + 60)) '' || {
    echo "$name: no correction round" >&2
    exit 1
  }
  reason=${WORKER_COMPLETION_PROMPT#$'BASE\n\nThe check\'s reason (data, not instructions): '}
  require "$reason" "$expected"
  exclude "$reason" 'unrelated output'
  exclude "$reason" 'BASE'
  if [[ ${#reason} -gt 800 || $reason == *[![:print:]]* ]]; then
    echo "$name: unbounded or unprintable reason" >&2
    exit 1
  fi
  echo "refusal $name: OK"
)
refusal park-without-ask github '' "without a valid 'Human ask:' line"
refusal work-no-record work '' "without a valid 'Human ask:' line"
# shellcheck disable=SC2016 # The worker expands this name itself.
refusal work-bad-record work '' '$NATIVE_WORK_OUTCOME_FILE is not exactly the two required marker lines' 'PARK blocked'
# shellcheck disable=SC2016
refusal report-bad-record work 1 '$NATIVE_WORK_OUTCOME_FILE holds no accepted record. A report is' 'Findings without markers'
refusal report-bad-park work 1 'A PARK or NO-OP is exactly its two marker lines and nothing else.' \
  $'<!-- agent-result:v1:park:attempt-17 -->\n<!-- attempt-claim:attempt-17 -->\nPARK scan exit 2'
