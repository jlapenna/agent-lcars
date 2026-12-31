#!/usr/bin/env bash
# Native QueueExecutor exact-marker outcome verifier.
# Same gate every worker uses (agent-protocol.md #5): an agent can reason to
# a genuine conclusion and stop without ever posting it, so a bare "success"
# job conclusion is never trusted on its own.
#
# EXACT-MARKER ONLY. A run passes ONLY when a BOT-AUTHORED artifact (PR or
# comment; on a review dispatch, a pull request review or park comment) carries THIS
# run's own hidden `<!-- attempt-claim:<attempt-id> -->` marker (see
# libs/dispatch-contracts/src/marker.ts's formatClaimMarker and
# agent-protocol.md #5). The marker names one specific attempt, so a marker
# for a different attempt - or no marker at all - does not satisfy it: a
# missing marker fails closed as a genuine no-deliverable. ATTEMPT_ID is
# required; its absence is a caller configuration error, never a signal to
# weaken the gate.
#
# The legacy time-window/login inference mode (clauses (a)-(e): a
# STARTED_AT-windowed referencing PR, an issue closure, a fresh
# status:needs-human label, an EXPECTED_COMMENT_LOGIN comment or review)
# was DELETED, with no fallback retained. Inference could never tell this
# run's own work from an unrelated bot touch in the same window - a human
# PR whose body merely said "Issue #650" was credited as a run's
# deliverable (#711, #650 generation 9) - and keeping it reachable meant
# any consumer that forgot to pass identity silently got the weaker gate.
# QueueExecutor passes ATTEMPT_ID for every provider run.
#
# The `.user.type == "Bot"` requirement is #1223. The marker was treated as
# unforgeable identity, but it is a plain string: `g<gen>:<repo>#<n>/r<gen>`,
# derivable from public issue state and printed in run logs, issue
# comments, and documentation. A human PR that merely QUOTED a live marker
# while explaining this mechanism satisfied that run's gate and marked it
# success, having produced nothing - the exact shape of the #711 incident.
# Requiring a bot author is strictly narrowing: the marker must still be
# exact, so this does not reintroduce the inference #815 removed. It rules
# out only bystanders, and every lane's real artifacts are bot-authored
# (claude[bot], agent-lcars[bot]).
#
# Deliberately `.user.type` for PRs and comments, while `MODE=review` requires
# `.user.login == $LCARS_REVIEWER_LOGIN`: QueueExecutor may create implementation
# artifacts through either the provider identity or `agent-lcars[bot]`, whereas
# review mode binds the publishing actor negotiated at checkout
# (`agent-lcars-reviewer[bot]` on a compatible Console, `agent-lcars[bot]` on a
# legacy Console) so an implementation identity cannot satisfy a review run's
# verdict. A review run's park comment, like every comment, needs only a bot
# author and this attempt's exact marker; the reviewer binding covers the
# review itself (#3683 kept it to reviews).
# On an agent:*-on-PR takeover of a HUMAN-authored PR, stamping that PR's body
# does not count; a bot-authored comment carrying the marker still does.
#
# Uses the REST list/view endpoints throughout (not `gh pr list`/`gh issue
# view --json ... | GraphQL-backed flags) - see docs/bot-identity-formats.md:
# REST shape is canonical in this repo, and mixing REST- and GraphQL-shaped
# logins without translating is what silently broke #175.
#
# A FAILED lookup is never silently treated as "no deliverable found": each
# lookup's `gh` call is captured without swallowing its exit status, and any
# failure is collected and reported as a distinct, named error instead of
# falling through to the generic "no deliverable" message.
set -uo pipefail

command -v gh >/dev/null || { echo '::error::gh is required' >&2; exit 1; }
: "${AGENT:?AGENT is required}"
: "${REPO:?REPO is required}"
# Empty for a native work-item run: there is no issue or pull request
# number to anchor a comment/review lookup against. The PR-marker lookup
# below is the only one that ever runs in that case (agent-protocol.md
# §5, "Work anchor").
NUM="${NUM:-}"
# MODE stays load-bearing even in exact-only validation: only MODE=review
# additionally checks pull request reviews for the marker - the reviews
# endpoint 404s when #NUM is not a pull request, and review mode is the one
# case this script already knows it is.
: "${MODE:?MODE is required}"

# The private completion file is produced after the provider stops. Never
# accept an agent-written file or parse links from its stdout/final message.
if [ -n "${VERIFIED_OUTCOME_FILE:-}" ]; then
  rm -f -- "$VERIFIED_OUTCOME_FILE" || exit 1
fi

if [ "$MODE" = review ] && [ -z "${LCARS_REVIEWER_LOGIN:-}" ]; then
  echo "::error::LCARS_REVIEWER_LOGIN is required in review mode" >&2
  exit 1
fi
if [ -z "${ATTEMPT_ID:-}" ]; then
  echo "::error::ATTEMPT_ID is required: this gate is exact-marker-only. The run's deliverable must carry its own <!-- attempt-claim:<attempt-id> --> marker; the legacy time-window/login inference mode (STARTED_AT/EXPECTED_COMMENT_LOGIN) was deleted because every fleet consumer now passes ATTEMPT_ID."
  exit 1
fi

found=""
errors=()
claim_marker="<!-- attempt-claim:${ATTEMPT_ID} -->"
pr_hits='[]'
HUMAN_PR_MARKED=""
comment_hits='[]'
review_hits='[]'

# Read each paginated REST collection once, then classify and carry the very
# same verified object. Re-querying for its URL can credit a different artifact
# or lose evidence when a second lookup fails.
lookup_hits() {
  local endpoint="$1" kind="$2" pages hits
  if ! pages=$(gh api "$endpoint" --paginate --slurp 2>&1); then
    errors+=("$kind lookup (gh api $endpoint) failed: $pages")
    return 1
  fi
  if ! hits=$(jq -ce --arg marker "$claim_marker" --arg kind "$kind" --arg reviewer "${LCARS_REVIEWER_LOGIN:-}" '
    [ .[][]
      | select(.user.type == "Bot")
      | select($kind != "review" or .user.login == $reviewer)
      | select((if $kind == "PR" then ((.title // "") + "\n" + (.body // "")) else (.body // "") end) | contains($marker))
    ]' <<< "$pages" 2>&1); then
    errors+=("$kind lookup returned invalid REST data: $hits")
    return 1
  fi
  LOOKUP_HITS="$hits"
  # A human-authored PR whose description carries this marker is not
  # evidence (#1223), but it is the commonest wrong place to stamp it: say so.
  if [ "$kind" = PR ] && [ -n "$NUM" ]; then
    HUMAN_PR_MARKED=$(jq -r --arg marker "$claim_marker" --argjson num "$NUM" '
      [ .[][] | select(.number == $num) | select(.user.type != "Bot")
        | select(((.title // "") + "\n" + (.body // "")) | contains($marker))
        | .number ] | first // empty' <<< "$pages" 2>/dev/null || true)
  fi
}

# A review dispatch ends in a submitted review or a park (#3706): it opens no
# pull request, and a plain or no-op comment carrying its marker is not a
# verdict GitHub counts. Such a comment once settled a review run as a
# successful `comment` while the pull request stayed blocked with no review.
review_mode=""
if [ "$MODE" = review ] && [ -n "$NUM" ]; then
  review_mode=1
fi
if [ -z "$review_mode" ] &&
  lookup_hits "repos/$REPO/pulls?state=all&per_page=100" PR; then
  pr_hits="$LOOKUP_HITS"
fi
# A structured park must be checked even beside a partial PR.
if [ -n "$NUM" ]; then
  if lookup_hits "repos/$REPO/issues/$NUM/comments?per_page=100" comment; then
    comment_hits="$LOOKUP_HITS"
  fi
fi
if [ -n "$review_mode" ]; then
  if lookup_hits "repos/$REPO/pulls/$NUM/reviews?per_page=100" review; then
    review_hits="$LOOKUP_HITS"
  fi
fi

# The review state is the verdict. GitHub's review requirement counts only an
# approval or a change request, so a COMMENT carrying this run's claim is not
# a deliverable. DISMISSED is a verdict a later push already dismissed.
review_without_verdict=""
if [ "$(jq length <<< "$review_hits")" -gt 0 ]; then
  review_hits=$(jq -c '[.[] | select(.state == "APPROVED" or
    .state == "CHANGES_REQUESTED" or .state == "DISMISSED")]' <<< "$review_hits") || exit 1
  if [ "$(jq length <<< "$review_hits")" -eq 0 ]; then
    review_without_verdict=1
  fi
fi

# Preserve the runner's existing priority: park overrides a partial PR;
# otherwise PR, structured no-op, then comment. A review dispatch accepts
# only park, then review. Select the latest matching comment/review ID;
# every candidate already passed BOTH
# bot-author and exact-attempt tests. Multiple matching PRs remain ambiguous.
verified=$(jq -cn --argjson prs "$pr_hits" --argjson comments "$comment_hits" \
  --argjson reviews "$review_hits" --argjson number "${NUM:-0}" \
  --arg review_mode "$review_mode" '
  def reference($kind; $number):
    if $kind == "pull-request" then
      if (.number | type) == "number" then {kind:$kind, number:.number} else null end
    elif (.id | type) == "number" and (.html_url | type) == "string" then
      {kind:$kind, number:$number, id:.id, url:.html_url}
    else null end;
  def has_human_ask:
    ((. // "")
      | split("\n")
      | map(sub("\r$"; ""))
      | map(select((test("^[ \t]*$") or test("^[ \t]*<!--.*-->[ \t]*$")) | not))
      | first // "") as $first
    | ($first | capture("^[ \t]*[Hh]uman ask:[ \t]+(?<ask>.{1,400})$") // null) as $m
    | ($m != null)
      and (($m.ask | sub("^[ \t]+"; "") | sub("[ \t]+$"; "")) as $trimmed
        | ($trimmed | length) > 0
          and ($trimmed | test("^@(/|\\./|\\.\\./|~/)\\S*$") | not));
  ($comments | map(select(((.body // "") | contains("<!-- agent-result:v1:park -->")) and ((.body // "") | has_human_ask))) | sort_by(.id) | last) as $park |
  ($comments | map(select((.body // "") | contains("<!-- agent-result:v1:no-op -->"))) | sort_by(.id) | last) as $noop |
  ($comments | map(select(((.body // "") | contains("<!-- agent-result:v1:park -->")) | not))) as $plain_comments |
  (if ($prs | length) == 1 then ($prs[0] | reference("pull-request"; 0)) else null end) as $pr |
  if $park != null then
    ($park | reference("comment"; $number)) as $comment |
    {outcome:"park", outcomeReference:
      (if $pr != null then $pr + (if $comment != null then {related:[$comment]} else {} end) else $comment end)}
  elif $review_mode != "" then
    if ($reviews | length) > 0 then {outcome:"review", outcomeReference:($reviews | sort_by(.id) | last | reference("review"; $number))}
    else null end
  elif ($prs | length) > 0 then {outcome:"pull-request", outcomeReference:$pr}
  elif $noop != null then {outcome:"no-op", outcomeReference:($noop | reference("comment"; $number))}
  elif ($plain_comments | length) > 0 then {outcome:"comment", outcomeReference:($plain_comments | sort_by(.id) | last | reference("comment"; $number))}
  else null end') || exit 1

if [ "$verified" != null ]; then
  found="$(jq -r .outcome <<< "$verified") carrying this run's attempt-claim marker ($ATTEMPT_ID)"
  if [ -n "${VERIFIED_OUTCOME_FILE:-}" ]; then
    printf '%s\n' "$verified" > "$VERIFIED_OUTCOME_FILE" || exit 1
  fi
  echo "::notice::$AGENT deliverable verified via exact attempt-claim marker"
  echo "Deliverable evidence: $found"
  exit 0
fi

if [ "${#errors[@]}" -gt 0 ]; then
  joined=$(printf '%s | ' "${errors[@]}")
  echo "::error::$AGENT deliverable check could not complete - this is a FAILED lookup, distinct from 'no deliverable found': ${joined%' | '}"
  exit 1
fi

echo "NO_DELIVERABLE=1" >> "${RUNTIME_ENV:-/dev/null}"
checked="No PR"
if [ -n "$NUM" ]; then
  checked="No PR or comment"
  if [ "$MODE" = "review" ]; then
    checked="No park comment or pull request review"
  fi
fi
# "#$NUM" when this run has an issue/PR anchor, "this work item" for a
# native work-item run that has none.
anchor_label="${NUM:+#$NUM}"
anchor_label="${anchor_label:-this work item}"
park_without_ask=$(jq -r '[.[] | select((.body // "") | contains("<!-- agent-result:v1:park -->"))] | length' <<< "$comment_hits")
if [ "${park_without_ask:-0}" -gt 0 ]; then
  echo "::error::$AGENT posted a park comment on $anchor_label without a valid 'Human ask: <1-400 characters>' header line. Start the park comment with 'Human ask: <exact decision, approval, or access needed>' (and pass file bodies via --body-file, never --body @file) per agent-protocol §4."
  exit 1
fi
if [ -n "$review_mode" ] && [ -z "$review_without_verdict" ] &&
  [ "$(jq length <<< "$comment_hits")" -gt 0 ]; then
  echo "::error::$AGENT posted a pull-request comment on $anchor_label instead of submitting a review. A comment is not a verdict and clears no required review: submit a pull-request review (lcars work review submit, or on an older image POST repos/$REPO/pulls/$NUM/reviews) whose event is APPROVE or REQUEST_CHANGES, carrying this run's exact attempt-claim marker ($ATTEMPT_ID)."
  exit 1
fi
if [ -n "$HUMAN_PR_MARKED" ]; then
  echo "::error::$AGENT stamped this run's attempt-claim marker ($ATTEMPT_ID) only on the description of human-authored pull request #$HUMAN_PR_MARKED, which is not bot evidence: post ONE pull-request comment that summarizes the change and contains the marker."
  exit 1
fi
if [ -n "$review_without_verdict" ]; then
  echo "::error::$AGENT submitted a COMMENT review on $anchor_label. A COMMENT is not a verdict: submit a new pull-request review whose event is APPROVE or REQUEST_CHANGES, carrying this run's exact attempt-claim marker ($ATTEMPT_ID)."
  exit 1
fi
echo "::error::$AGENT run completed 'successfully' but produced no deliverable on $anchor_label: $checked carries this run's exact attempt-claim marker ($ATTEMPT_ID). All of its local work may be lost."
exit 1
