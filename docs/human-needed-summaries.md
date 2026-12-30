# Human-needed handoff summaries

When an authenticated run completion reports `park` with a nonblank final
message, the completion transaction enqueues an `admit-handoff-summary` outbox
entry. Its drain admits one durable `handoff-summary` Work item for that run,
keyed by the run and the SHA-256 of its stored inline message, so a retried
delivery never mints a second summary. The model receives that same stored
message: for an overflowed handoff it is a head-and-tail preview, so its digest
differs from the full message's, and actions in the omitted middle are not
available to the summary. That Work's result holds 2–3 short actions
(`humanNeededActions`); the parked run's original result is never rewritten.
Commands sort first. A command is kept only when it is copied exactly from code
in the handoff: a whole inline code span, or whole lines of a fenced block.
Console drops anything else the model puts in the command field and keeps the
action's text, so a blank, a link or invented wording never appears as a
command and never costs the summary. The summary is a reading aid, never an
authorization or an executable action.

Readers project the actions onto a finished parked run with
`readHandoffActions` (`apps/console/src/lib/handoff-summary-work.ts`). Its
first lookup is the run's own legacy inline `result.humanNeededActions`: a run
that has them shows them with no summary Work. Otherwise it falls back to the
durable summary Work, and returns its actions only when that Work finished
successfully for the same run and the same message hash.

The native and GitHub Inbox detail panes show the current parked run's
summary, and both task history pages retain the summary beside that round's
full handoff. A new run cannot inherit an older summary. Label-only GitHub
decisions, and older parks that have neither legacy inline actions nor
summary Work, have no stored action summary; those historical run records are
not backfilled. They can still receive the display-time Inbox
descriptions below.

## Summary types and precedence

The current decision description is the primary reading aid in an Inbox detail
pane. A stored action summary is available in a collapsed **Earlier handoff ·
AI summary** disclosure, explicitly identified as historical:

| Reading aid                                  | Source and lifetime                                                                                                                                                                                    | Display                                                                                  |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------- |
| Decision description                         | Current bounded issue/comment or native handoff context and decision state; durable `inbox-summary` Work, admitted under the conditions in [Decision Inbox descriptions](#decision-inbox-descriptions) | Inbox row and detail, including older parks, label-only decisions, and completed reports |
| Stored action summary (`humanNeededActions`) | The final handoff of one authenticated parked run; legacy inline actions on the run, else its `handoff-summary` Work (same run and message hash)                                                       | Current parked-run detail and that round's task history                                  |

The description explains the current decision (or summarizes a completed
report). Stored actions preserve what the agent asked at the time it parked;
a later comment can change the current decision without rewriting that run's
historical actions. A new run does not inherit them. The historical disclosure
keeps old actions from competing with the current description, including when
the description is unavailable. It does not compare or merge generated text.
Neither summary is authoritative. If they overlap or disagree, use the latest
original issue/comment/handoff and its explicit constraints, not whichever
generated wording is more convenient. Full source context and controls remain
available when either summary fails.

## Server configuration

Configure these three settings together on the Console runtime:

| Setting                               | Value                                                                         |
| ------------------------------------- | ----------------------------------------------------------------------------- |
| `AGENT_LCARS_HANDOFF_SUMMARY_URL`     | Full HTTPS URL of a trusted OpenAI-compatible `/v1/chat/completions` endpoint |
| `AGENT_LCARS_HANDOFF_SUMMARY_MODEL`   | An endpoint-supported small model with JSON schema response support           |
| `AGENT_LCARS_HANDOFF_SUMMARY_API_KEY` | Dedicated server credential from Secret Manager                               |

This deployment uses the existing local-only LiteLLM `default` route at
`https://llm.jlapenna.net/v1/chat/completions`. A dedicated virtual key restricted
to that route (without a paid fallback) is stored as `AGENT_LCARS_HANDOFF_SUMMARY_API_KEY` in Secret Manager;
Terraform owns its container, the Console runtime's access and metadata grants,
and the App Hosting service agent's version-management grant. Provision
the value before deploying the App Hosting binding. The route must return valid
summary JSON within the 120-second budget; qualify provider changes with
the application prompt before updating this binding. Local inference has zero
provider charges. LiteLLM owns the dedicated key’s native $5 weekly cap and
$4 soft threshold; historical paid calls remain in its spend ledger.

There is no implicit provider, endpoint, or reuse of worker subscription
credentials. With all three absent, Console keeps the existing full-handoff
behavior. Partial or insecure configuration fails startup. The owning
deployment/credential workflow must provision and bind the dedicated secret;
source publication alone does not enable this feature in production. Never
put secret values in application configuration or Terraform.

The request sends only the bounded final handoff message preview (up to 16,384 characters, `RUN_MESSAGE_PREVIEW_MAX`),
requests JSON in the action schema's shape (`response_format: json_schema`)
with a 1,200-token output cap, permits no tools or redirects,
disables model reasoning for this short extraction task,
and allows at most 120 seconds per attempt. Before calling the model, the
attempt rechecks that the source run is still parked with the same message
hash. Inside a maintenance tick the timeout is shortened to leave five seconds
before the tick's deadline for settlement; with five seconds or less
remaining, the attempt is not started or its claim is released. The streamed response
is capped at 64 KiB before decoding or JSON parsing, and must contain exactly
one choice. Unread response data is canceled on failure. Non-park outcomes make
no LLM call. Invalid output, timeout and upstream failure
report the summary attempt as `summary-unavailable` and leave the parked run and
its complete original message untouched. The failed attempt's `result.message`
carries exactly one bounded reason (`SummaryFailureReason` in
`apps/console/src/lib/human-needed-summary.ts`), never source text, model
output or an upstream body. `fetch` does not distinguish a transient network
error from a configuration fault such as an unresolvable host or a rejected
redirect, so both are `upstream-unavailable`:

| Reason                 | Cause                                                                       |
| ---------------------- | --------------------------------------------------------------------------- |
| `timeout`              | The attempt's budget ran out before or while the endpoint answered          |
| `upstream-unavailable` | Any non-timeout error `fetch` throws, HTTP 5xx or HTTP 429                  |
| `upstream-refused`     | Any other non-2xx status, such as 401, 403 or 404                           |
| `invalid-response`     | Missing, oversized, undecodable or non-JSON body, or not exactly one choice |
| `invalid-summary`      | The choice's content is not JSON matching the summary schema                |
| `source-changed`       | The handoff source run is no longer parked with the same message hash       |
| `internal`             | Any other Console failure                                                   |

Both summary kinds log the same reason in parentheses, for example
`agent-lcars: inbox decision summary unavailable (timeout); preserving source context`,
and never the contents or upstream error body.
Page refreshes never regenerate a summary.

## Verification boundary

Required `Verify` covers the mocked HTTP boundary, authenticated completion,
durable result/public Work read schema, current-run selection and inert UI
rendering. Required `E2E` consumes deterministic stored summaries for native
and GitHub history and the native Inbox. Those fixtures do not prove model
quality or live provider access. After configuration and deployment, use a real
parked work item to verify that the saved 2–3 actions preserve prerequisites,
commands and the resume trigger, and that the full handoff remains available.

## Decision Inbox descriptions

When the summary settings are configured, the Inbox also generates a one- or
two-sentence description for each displayed GitHub and native item, including
older parks and label-only GitHub decisions. While an item is selected, only
that item gets a description. The description leads with the decision, approval, missing
information or intervention needed. Finished reports get a reading description,
without inventing a decision. Rows and detail panes show this description;
the original issue, comment or handoff stays available below it.

This uses the same three server settings and bounded JSON transport above.
Native Work and GitHub titles keep the first 500 characters. Excerpts of
the original request, latest comment, handoff and diagnosis retain both ends
within their individual limits. GitHub context also includes queue reasons
and CI and review state.
No tools or actions are offered to the model. The result is plain text, capped
at 600 characters, and is advisory rather than authorization.

Displaying an item admits one durable `inbox-summary` Work item per source
(`admitInboxSummary` in `apps/console/src/lib/inbox-summary-work.ts`). With an
item selected, the desktop queue still lists other rows, but only the selected
item's Work is admitted. Without the summary settings, the summary reader
(`getInboxDecisionSummary` in `apps/console/src/lib/inbox-decision-summary.ts`)
returns before admitting Work. The Work's
revision key hashes the bounded context and the decision's observation times,
so an unchanged source is a duplicate request. Displaying an item whose context
already is the desired revision writes nothing: a later observation of the same
context is not recorded. Changed comments, handoffs or
decision state become the desired revision only when at least one source
observation advances and none is older than the recorded one. A display that
read the source before such an unrecorded observation can therefore still
replace the desired revision; the next display of the current context restores
it. Only the latest finished revision whose
context matches is shown. When work is pending, the request's `after` callback
drains the outbox and runs summary attempts once the response is sent;
the maintenance tick recovers any that callback did not finish.

Summary Work uses the same durable claims, token fencing and completion
transactions as coding work. Console itself claims it (`console-model-call`),
at most four attempts per background pass and one per maintenance tick. Each
instance runs one background pass at a time: every pending card of a render
joins it, because separate passes would only contend for the same claims. The
queue's live-claim ceilings are 3 for `inbox-summary` and 1 for
`handoff-summary` (`QUEUE_PIPELINE_MAX_LIVE_CLAIMS`).

A `console-model-call` claim leases its run for the 120-second call cap plus
60 seconds to settle (`MODEL_CALL_LEASE_MS`), not the ordinary two hours. A
Console instance that stops mid-call therefore holds its slot for at most
three minutes before the claim expires; the existing maintenance tick then
settles it `lost` with the usual bounded retry. A call that uses its whole cap
still holds a live lease, so no other pass can claim it.

An `upstream-unavailable` failure (network error, HTTP 5xx or 429) does not
settle the attempt. Console releases its claim with a 10-minute queue
deferral (`queue.deferredUntil`), the attempt does not count toward the
revision's automatic retries, and the current pass ends without claiming
more summary Work. While the endpoint stays down, each deferred run is retried
at most once per deferral, and the item keeps showing "Generating summary…"
until the route recovers. The deferral has a ceiling: an attempt admitted more
than 24 hours earlier settles an `upstream-unavailable` failure like any other
reason and spends one automatic retry, whose successor gets its own 24 hours.
An endpoint that fails one input with 5xx every time, or a host that stops
resolving, therefore finishes the revision after about three days instead of
staying pending. A newer source revision admitted while the attempt waits in
the queue cancels the deferred attempt, whose input is obsolete, and is
claimable at once. A revision admitted while the attempt is claimed is
recorded as desired; releasing the claim checks that in the same transaction
(`releaseQueuedRunClaim`), cancels the obsolete attempt and admits the desired
revision without a deferral, as settlement would. Every other
failure reason settles as `summary-unavailable` and spends one of the
revision's automatic retries, so a permanent misconfiguration
(`upstream-refused`) still finishes instead of waiting indefinitely. Queue age
metrics treat the deferral as a provider wait (`provider_wait_runs` in
[product lifecycle metrics](product-lifecycle-metrics.md)).

A deferral also moves the run's queue position to its `deferredUntil`
(`queuedSince`), so the summary queue is ordered by when each run is next
eligible: an input that has never been probed, or whose deferral expired
earlier, is claimed before a retry that became eligible after it queued.
Without Inbox visits, the 5-minute maintenance tick
(`apps/runner-autoscaler/schedule_ticker.go`) is the only pass and probes one
run, so during an outage each of N deferred runs is retried about every
N × 5 minutes, and a run waits about N × 5 − 10 minutes between its deferral
expiring and its next claim. That wait counts toward `oldest_queued_seconds`,
so beyond about eight deferred runs an outage lasting longer than that wait
ages the queue past the queue-backlog alert's 30 minutes; at the observed
outage volume (about 20) it does, which reports an endpoint that has stayed
down. Inbox visits add passes and shorten the wait.

Descriptions render behind Suspense, so the queue and reply controls do not
wait. A pending description shows "Generating summary…" beside the fallback
text. When configuration is absent or generation fails, native rows retain
their original question or report; GitHub rows direct the reader to the
original context. The result is a reading aid, not a change to the underlying
work. The stored action summaries above behave independently.
