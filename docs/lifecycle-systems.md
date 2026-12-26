# Agent dispatch: operational ownership

Use this document to identify the owning system when an agent dispatch fails.
It describes the current orchestrator; historical dispatch implementations are
available through Git history.

## Ownership

| System          | Owns                                                                          | Source                                                           |
| --------------- | ----------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| Orchestrator    | Per-task admission, leases, dispatch/outcome outbox, and reconciliation.      | `libs/orchestrator/`, `apps/console/src/lib/orchestrator-*.ts`   |
| Runner platform | Direct-runner launch capacity, host readiness preflight, and loss recovery.   | `apps/runner-autoscaler/`; live configuration belongs to Homelab |
| Worker runtime  | Bootstrap, agent invocation, credential separation, and deliverable evidence. | QueueExecutor direct-runner image and native runtime helpers     |

## Hidden journey admission

Proposed [ten-PR trial](testing-policy.md#hidden-console-journey-trial).
Use the existing implementation Task, Work admission and review remediation
paths. Add no executor, queue or service.

1. Before releasing a candidate to the coding worker, Console reserves its
   task and calls a separate writer agent once with the
   admitted issue and supported fixture vocabulary only. Give it no checkout,
   coding conversation or publishing tools. Freeze one to three journeys
   before coding starts. Require the worker to register its branch against
   the Task through authenticated Work before publishing a draft.
   A failed or empty writer response records unavailable,
   never a passing suite. Bound the call to two minutes.
2. Store the reservation, immutable version and attempt counters in a private
   dispatch database collection. In one transaction at browser selection,
   compare the setting revision, validate the task and branch against the PR,
   enforce uniqueness by repository and PR, and increment the trial count
   only below ten. Concurrent losers run ordinary CI. Reconcile duplicate
   events by PR, head and workflow attempt. Enrollment survives subsequent
   scope changes. A missing decision for a reserved branch blocks the
   [browser gate](e2e-reliability.md#hidden-journey-verdicts).
3. Feed a confirmed failure through existing exact-head PR remediation as a
   required-check failure with the [redacted symptom](e2e-security-boundary.md#private-journeys).
   Deduplicate against review feedback. Suppress generic code retries for
   unavailable or disputed results. Use the existing operator Inbox for
   adjudication. Never publish an approval on behalf of a journey.

### Trial switch

Use the [Runner drivers revision model](#rollout) for a separate admin-only
`console-settings/hidden-journeys` Off/On value and atomic revision history.
Read at reservation, enrollment, execution and verdict. Default Off before
first save. Invalid or unreadable state stops new admissions and holds
existing decisions as unavailable. Only a confirmed Off save stops pending
work, fences late results by revision and withdraws outstanding trial gates.
Re-evaluate affected heads through ordinary E2E on a fresh attempt, recording
withdrawal separately from success. Preserve known product findings for
ordinary review. Re-enabling resumes unused capacity only. Neither toggling
nor a deploy resets the count or reopens a withdrawn PR.

## Dispatch contract

1. A webhook request creates a task-scoped run only when no live run exists.
   Duplicate or concurrent requests are refused rather than queued.
2. The orchestrator records the decision atomically and enqueues a
   `dispatch-run` outbox entry. The outbox writes the run to QueueExecutor's
   claimable queue state; it does not dispatch a GitHub Actions workflow.
3. The QueueExecutor claims that identity, runs the direct-runner bootstrap,
   then reports completion through the Work API run-token route.
4. A successful worker run must satisfy the native deliverable verifier: an artifact
   contains its exact `<!-- attempt-claim:<attempt-id> -->` marker.
5. A lease is renewed while the run is live. When a worker terminates
   without reporting, the QueueExecutor reports the exit and the run is
   settled `lost` at once; reconciliation settles expired leases as the
   backstop. A model call Console makes itself has a
   [shorter lease](human-needed-summaries.md) bounded by its call cap. Claims that never deliver a first heartbeat have a separate
   fifteen-minute startup deadline (normally settled within twenty minutes
   by the five-minute maintenance tick), followed by the same bounded retry.
   Normal executor recovery retires the exact settled claim's original Job
   with guarded foreground deletion; admission waits for its owned Pods to
   drain. Expiry alone is not deletion authority. Both perform bounded retry; an exhausted retry budget parks the
   task for manual action.

## Pi coding agent

Select `pi` explicitly for Work, including as an ordered fallback. Pi uses
the native coding run contract and the existing Homelab LiteLLM default
route. Both clients share one live inference slot, even when only one is
granted to an executor. Pi does not change automatic reviewer order or the default pipeline.
The direct runner uses a pinned Pi CLI in print mode, or in RPC mode when
[driven](#provider-drive), a run-local session
directory and a single session for continuation rounds. Only a validated
same-provider archive can seed a resumed round. The normal attempt evidence,
hook drain and finalization rules apply.

## Session reuse on issue follow-ups

Reapplying an agent label to a GitHub issue, retrying it, or sending a
Console or API follow-up starts a new run with the current brief, attempt
identity and comment window. When possible, the run continues the issue's
previous conversation. The same default applies to redispatching parked or
failed Linear work. Explicit session selection and fresh replies keep their
existing semantics.

Choosing **Start a new session** skips the saved conversation for that
run. The issue, current brief and any new instructions still reach the
agent. Later automatic issue follow-ups can resume that new session, but
cannot reach past it even if it produced no archive.

Admission uses the newest restorable top-level agent session from the
issue's own settled coding runs on the same provider. A provider switch,
review, runbook or change in cross-repository access breaks continuity.
Pull-request automation is separate. Missing session telemetry or a missing
archive reference means a fresh start. Admission checks the provider and
latest run again in the transaction before recording both the session ID
and restore URI. A duplicate delivery keeps the original decision. Once
recorded, a restore failure remains visible to the operator.

At admission, record a bounded session decision for follow-ups. Keep the
transaction's final provider, cross-repository access and latest-run checks
authoritative. Distinguish explicit resets, incompatible history, provider
or access changes, intervening work, unavailable telemetry, no matching
top-level session and a missing usable archive. Keep the decision with
the run even when telemetry subsequently changes. Never infer that a
missing read proves there was no session.

A saved session ID and archive URI record intent. The runner reports the
archive restore result through its authenticated heartbeat. Only the first
result for the current claim and a complete resume request counts. Missing
reports, including those from older runners, leave the outcome unconfirmed.
Only matching activity in the requested session on this run after both
restoration and provider startup confirms the agent continued the conversation.
At completion, retain that activity time on the run when available so a
later resume of the same session cannot erase the confirmation. A missing
or unavailable telemetry read leaves continuation unconfirmed and never
blocks settlement.
A restore error stops the run before the provider starts. Starting over
requires an explicit operator choice.

## Authorized label provider handoff

A sole `agent:*` replacement from the Console administrator allowlist uses
`github-work-admission.ts` and the authoritative request transaction. Its signed
source clock must advance past the latest label request. The transaction reads
the active attempt, latest attempt and retained physical claims before deciding.
It cancels only unclaimed queued work and mints one fresh requested-provider
attempt; Work and predecessor provider facts remain unchanged. Claimed/running
owners and unresolved credential operations refuse. A
settled claim whose credential cleanup has finished retains nothing physical,
so a later label may route it; a restore receipt alone never fences. Parked and
terminal tasks may start fresh only with those gates clear. Refused requests are
visible in task history; they never become automatic deferred execution, so the
next label application decides afresh once the gate that refused has cleared.
Ordinary provider claim and capacity fences still apply to the successor.

## Worker startup acknowledgement

The direct-runner installs its best-effort EXIT failure reporter after reading
its authenticated brief, then synchronously sends one ordinary heartbeat before
checkout, credential restoration, telemetry startup or provider execution. It
requires HTTP 200 and one JSON object containing the exact `runId` and a valid
UTC `expiresAt`. Refusal, transport failure or an unknown acknowledgement stops
setup without retrying into provider work. The Console returns this existing
response only after authenticated renewal commits. Its original startup deadline
and exact claim/credential authority remain authoritative; a successful brief
read alone does not establish completion authority.

After acknowledgement the existing periodic heartbeat loop maintains liveness
through setup, credential contention and execution. Bootstrap liveness does not
report OS process spawn: the separate provider-process supervisor owns that
observation, and neither observation proves model activity or useful results.
Provider execution/correction budgets retain their existing monotonic clocks.

| Producer / reader                                                                          | Startup behavior                                                                                                |
| ------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------- |
| Acknowledgement-gated worker / Console returning the existing committed heartbeat response | Setup proceeds only after accepted startup, including placement with less than one periodic interval remaining. |
| Acknowledgement-gated worker / missing route, refused or malformed response                | Stops before checkout, credential restoration or provider work.                                                 |
| Older worker without this gate / startup-fenced Console                                    | No retroactive protection; a periodic first heartbeat arriving after the startup deadline is still refused.     |

This gate does not attest an image before claim. Runner identity alone does not
prove compatibility; exact image/source adoption and a genuine delayed-start
attempt with terminal credential persistence/completion remain separate runtime
qualification gates. A refused EXIT callback cannot prove durable settlement.
Existing authenticated executor exit, deadline recovery, credential cleanup and
positive physical retirement own recovery; published artifacts do not authorize
reviving an expired worker or releasing its claim.

## Explicit provider fallback

Fallback is opt in: Work `spec.fallbackPipelines` names ordered alternatives;
reply and redispatch may override the list for one request (`[]` disables it).
Omission preserves the existing provider and label selection. New work's picker
and `lcars work create/redispatch --fallback-pipelines codex,opencode` expose the
same contract; `--fallback-pipelines none` disables an inherited list. GitHub
pull-request review runs admitted through `pr-review-routing.ts` populate
`spec.fallbackPipelines` automatically under principal `svc:github-pr-review`
([automatic PR remediation](#automatic-pr-remediation) does the same under
`svc:github-pr-remediation`). Every PR uses one reviewer order, `claude`,
`codex`, `agy`, `opencode` (`REVIEWER_ORDER` in `pr-review-routing.ts`): an
explicit `review:<pipeline>` request first, then that order without the
authoring model, then a recognized, supported authoring model last. A `codex`
PR gets `claude` with `['agy', 'opencode', 'codex']`; a human PR gets `claude`
with `['codex', 'agy', 'opencode']`. OpenCode is an opposite model for every
hosted author and follows the hosted reviewers as one serialized local lane
(#3701). An operator label admitted during a
[review pause](code-review-qualification.md#emergency-code-review-stop)
authorizes only the selected provider on that head, with no fallback.
For ordinary reviews, admission records the resulting order on
`run.providerFallback.allowedPipelines`. That orders preference only; it does not
guarantee every opposite model was tried first. Fallback prefers the first
alternative that is available now, so when a `claude` review of an `agy` PR
hits its limit while another run holds Codex's exclusive claim, the successor
can go straight to `agy` although Codex never hit a limit
(`selectFallbackPipeline` in `libs/orchestrator/src/provider-fallback.ts`;
live-claim ceilings in `queue-admission-status.ts`).

Admission intersects the list with the authenticated principal's pipeline
grant. A failed `provider-limit` report can atomically settle its attempt,
retain the limited provider's cooldown and mint a fresh authorized successor.
`direct-runner.sh` classifies `provider-limit` from anchored CLI limit banners
at the start of `$AGENT_MESSAGE` (`You've hit your weekly limit`,
`You've hit your usage limit`, `Credit balance is too low`, `You've hit your monthly spend limit`,
`You've hit your org's monthly spend limit`, `You've hit your channel's monthly spend limit`,
`API Error: 4xx` quota errors such as an organization spend cap) and from structured provider failure events in
`$PROVIDER_FAILURES` (Codex stream errors, Codex's own stderr lines that begin with its
`You’ve hit your usage limit` / `weekly limit` banner, and Antigravity's `AGY_ERROR:` stderr
records: `usage_limit_reached`, `insufficient_quota`,
`exceeded your current quota`, `credit balance is too low`,
`monthly spend limit`, `service_spend_limit_reached`, `org_spend_cap_reached`,
`ResourceExhausted`, `RESOURCE_EXHAUSTED`; a typographic `’` matches as `'`), keeping ordinary `report` prose distinct from provider quota stops.
It prefers an available authorized alternative. When all remaining alternatives
are temporarily occupied or cooling down, the first authorized unattempted
alternative that is only occupied, otherwise the first one cooling down,
remains a fresh queued intent; ordinary claim ceilings and cooldowns hold it
until it can run. Missing opt-in or revoked authority settle without a
successor, as do exhausted alternatives for native Work and non-review runs.

A GitHub PR review that times out (`agent-timeout`) or whose agent exits
non-zero (`agent-failed`, such as a model gateway returning 502) moves to the
next authorized unattempted provider, preferring one free now, then queueing
behind a busy one, and behind a cooling-down one only when no other remains; it settles failed only when every allowed provider
has timed out or failed. Remediation's head-review recovery then starts a new
round only after that. Production review budgets are 20 minutes for hosted providers
and 40 for OpenCode (`direct-runner.sh`).

A GitHub PR review left unclaimed on its provider for `REVIEW_QUEUE_STALL_MS`
(30 minutes from admission or the end of a deferral) moves to an authorized,
unattempted provider (`queue-stall`), preferring one that can claim now and
otherwise one that is busy but not cooling down. It never moves to a provider
that is cooling down. When no other authorized provider is out of cooldown,
the review keeps its queue position and remaining wait budget. With a
[review budget](code-review-qualification.md#review-budgets) configured, a
wait the budget explains is not a stall: an unclaimed review is never moved in
the first `REVIEW_QUEUE_STALL_MS` of a budget window, nor while the budget is
exhausted if its provider has claimed a review in that window, nor while the
allowance cannot be read. Each review
claim records its provider in the window's claim record
(`review-budget/claims`), beside the hourly allowance. Otherwise the stall rule
above applies, including a move to an idle provider while budget remains and
the rescue of a provider that has claimed nothing in the window. A queued
review on a cooling-down provider still waits for an exhausted budget to
refill before the cooldown reroute moves it. The five-minute
maintenance pass handles both stalls and cooldowns. A review that
exhausts its providers enters the same bounded provider backoff as a quota
failure; that new round starts on its admission provider, or on the first
provider of its policy that is not cooling down when that one is. A new round
resets only the attempt history: the full policy order, admission provider
first, carries into every later round, subject to current authority. When the wait budget runs out, the
attempt stays queued for claiming and remains visible as stale backlog.

Neither reroute applies to an automatic review that the
[code-review policy](code-review-qualification.md#emergency-code-review-stop)
makes unclaimable: one queued during a pause, or before the cutoff a resume
establishes. No executor will claim it on any provider, so the maintenance
pass settles it as canceled instead of moving it (#4070). The anchor stays
open for a later admission. While the policy cannot be read, maintenance
neither reroutes nor settles reviews. Operator label requests keep their own
eligibility and are never settled this way.

A GitHub review redispatch takes fallback alternatives from the explicit
request, the stored Work policy, or the latest review's policy, in that order.
The latest review's policy keeps the orchestrator's policy order (admission
provider first, even after a round restarted on another lane), minus the
redispatch's own provider. When none of these exists, for example after a remediation run, it uses the
PR reviewer order without the primary, so a provider's quota hold cannot leave
the review queued until the reset. The current caller's grant still applies.
`--fallback-pipelines none` opts out.

A GitHub PR review (`mode: review`) whose authorized alternatives are all
exhausted by quota or capacity failures backs off instead of failing (#3300),
whether or not a provider reported a reset: the decision mints a
deferred successor on the round's first provider, with
`providerFallback.providerWait` recording the attempt and `retryAt`. The wait
starts at 15 minutes and doubles up to 6 hours, for at most
`MAX_PROVIDER_WAITS` (7) waits, about 20 hours in all; after that the review
settles failed. Each wait starts a fresh fallback round, so a provider tried
before the wait can be selected again. Each wait still requires current authority, the claim fence
still applies the provider's cooldown, and queued-cooldown rerouting can move
the due run to a free alternative. Sources: `waitForProvider` in
`libs/orchestrator/src/provider-fallback.ts` and `MAX_PROVIDER_WAITS` in
`model.ts`; waiting runs are counted by the `provider_wait_runs` lifecycle
gauge.
A `provider-capacity` report is the same availability class with no window to wait on: the direct
runner derives it from the provider's own structured failure events when a round stops before any
final message, so an empty last message cannot degrade it to a generic agent failure. It holds that
provider for exactly one bounded probe and never parses a reset, and it keeps the provider's cause
in the reported message. A cross-provider successor still requires the explicit policy and current
grant above; without them the attempt stays failed and the only change is an honest cause.
OpenCode reports `provider-capacity` when its local model backend is unreachable, as during a
Spark maintenance shutdown. The runner's loopback LiteLLM proxy
(`opencode-litellm-proxy.mjs`) keeps one `LiteLLM model backend unreachable: ...` event for each
inference response that shows the backend did not answer: HTTP 502 or 503, a 5xx other than 504
whose LiteLLM error names a connection failure, or the proxy failing to open a connection to
LiteLLM at all. A gateway, header or request timeout is not counted, because a reachable backend
can still be generating.
A successful inference response clears those events. An OpenCode round that exits non-zero with
events left is reported as `provider-capacity` with the message `Selected model backend is
unreachable. ...`. OpenCode's own output never supplies this classification, because it also
carries the agent's tool results.
Goose repository jobs report `provider-capacity` for the same backend states. Goose has no
proxy: the adapter (`goose-executor.mjs`) keeps only fixed cause words from Goose's stderr, and a
Goose `Server error` with a `502 Bad Gateway`, `503 Service Unavailable` or LiteLLM connection
failure cause (`Connection error`, `APIConnectionError`, `ECONNREFUSED`, `EHOSTUNREACH`,
`ENETUNREACH`) is a capacity stop. A plain 500 stays `agent-failed`, and so does a `504 Gateway
Timeout` whatever its body names.
Claw rounds on OpenClaw report `provider-capacity` for the same backend states. OpenClaw keeps
each failed model call in the session's transcript with LiteLLM's status and error, so after a
turn the Gateway recorded as failed the launcher reads the transcript's tail (`sessions.get`) and
applies the OpenCode proxy's rule to the last model call when it went to the `litellm` provider (`unreachableBackendStatus` in
`claw-image/openclaw-harness.mjs`; a contract test holds it to the proxy's `backendUnreachable`). A plain 500, a 504,
a turn whose last model call answered and OpenClaw failing to reach LiteLLM itself (no HTTP status)
stay `runner-failed`. A claw capacity stop is not replayed: the round settles failed, and the hold
gates the lane until a later round finds the backend answering.
A capacity stop has no reset to parse, so a repeated stop backs off instead: a capacity stop
observed after the provider's previous capacity hold expired, and at most six hours after it,
holds twice as long as that hold, up to six hours (15, 30, 60, 120, 240, then 360 minutes;
`escalateCapacityHold` in `libs/orchestrator/src/provider-cooldown.ts`). A capacity stop inside a
live capacity hold comes from a run claimed before the hold began, so the hold and its step stand
unchanged. The same applies when that capacity hold is kept under a longer probeable quota hold: the
nested hold is the one that escalates, and a stop inside it changes neither record. The first stop after six quiet hours starts again at 15 minutes.
While held, queue-stall rerouting and fallback skip the provider, so a down backend no longer
spends review rounds on claims that cannot run. The provider resumes on its own when the last
hold expires; no operator action clears it. A successful run of the provider removes its expired
capacity hold, so only stops with no success between them escalate. When that expired hold is nested
under a quota hold, the success removes it too and keeps the quota hold only while it is live.
The runner submits the saved report body or, for a legacy two-line record, the provider's final
response. A nonblank saved body settles at exit 0; after a non-zero provider exit, including a
deadline kill, it settles only when its last nonblank line is the end marker
`<!-- agent-result:v1:report-end:$ATTEMPT_ID -->`, which proves the agent finished writing it. Such a
recovered report carries the header line
`> Recovered after the provider exited N before finishing; the content may be incomplete.` and the
run result records `recoveredAfterProviderExit: N`. Only a provider-limit or provider-capacity stop
reclassifies a settled report; a legacy two-line record still requires exit 0. A failure the runner forces itself, a Codex credential fence or a failed `/codex-auth`
persistence, is not a provider exit and keeps its failure outcome. A resumed follow-up saves the complete updated answer and changed findings in that body.
The completion message, including a parked question or PR summary, is stored whole. `POST /runs/{runId}/complete` accepts it whole up to `RUN_MESSAGE_MAX_BYTES`
(4 MiB of UTF-8, `libs/dispatch-contracts/src/run-message.ts`); only a message past that bound is
refused, and the direct runner refuses such a report before sending it so the round keeps its
correction. The run document keeps an inline preview of at most 16,384 characters in `result.message`
(when longer, the head, an omission marker, and the last 4,096 characters so a park's blocker line or
PR summary stays in the preview). A longer message
is written before settlement, content-addressed, to `runs/{runId}/message-chunks/{sha256}.{index}`
(at most 512 KiB per document) and named by `result.messageOverflow`; a refused or duplicate
completion therefore cannot replace a settled message. Single-item reads (`GET /items/{id}` and every
route answering one item, the Console item view, Inbox cards, triage publication) return the whole
message. `GET /items` returns the preview with `messageOverflow`, and the outcome webhook stays small:
it carries the preview with `messageTruncated` and the Console link. Runs settled before this
contract have no `messageOverflow` and are read unchanged.
Claimed Codex terminal transitions reserve exact cleanup authority in the same
transaction as the original result, successor and outbox. Completion handlers
reload that reservation under the authenticated claim fingerprint before
retiring its credential lease; they do not reserve a second cleanup operation
from the pre-settlement snapshot. A result accepted during credential IO keeps
its original acceptance time. Exact operation, fingerprint and mutation-sequence
proof settle it through the same fallback owner with current grants and queue
eligibility, even when recovery occurs after the original execution deadline.
The shared `Orchestrator.transactOnRun` boundary also reserves cleanup for
accepted executor exit, operator cancellation and lease/startup expiry
(including `sweepExpired`). It preserves the terminal decision's outcome,
deterministic retry and outbox, with a cleanup identity captured outside the
retryable callback and a timestamp from the accepted decision. Physical
retirement cannot discard the claim while that operation or its restored
credential authority remains unresolved. The exit HTTP handler consumes that
reservation; physical release attempted between settlement and conditional
lease cleanup must still refuse.

Lifecycle `cancelUnclaimedBefore` bypasses this wrapper but refuses claimed
runs in its store transaction. Queued cooldown rerouting similarly requires
an unclaimed run. Neither owns a restored claimed credential lease.
`closeTask` and `updateTaskWork` refuse a live active run and change task
metadata rather than settling it. These distinctions qualify the applicable
terminal cleanup races; they do not establish deployed executor behavior.

Maintenance can similarly replace an exact unclaimed queued attempt blocked by
another run's cooldown; it does not fabricate an execution failure. Each
decision rechecks current operator scope, repository admission, any signed OIDC
repository restriction, provider cooldowns and serialized provider occupancy.
The ordinary queue claim still enforces the executor's grant and provider
ceilings. Rerouting runs in a bounded maintenance batch outside the executor's
claim deadline; deferred, claimed and unavailable work stays untouched. GitHub
admission and redispatch of a run with provider fallback run the same batch
once right after their drain, so a fresh review or remediation whose provider
is already in a provider-reported cooldown moves to its fallback at once
instead of waiting up to five minutes for the next maintenance tick.

A queued run whose provider is cooling down never sleeps out that cooldown
while an authorized alternative could run it. The reroute takes the first
authorized unattempted alternative in policy order that can claim now. For a
GitHub review or remediation whose round is exhausted, it next restarts the
round on a recovered first provider. Otherwise it queues the run behind the
first authorized unattempted alternative that is busy but not cooling down,
keeping its place in line. It stays on its cooling provider only when every
authorized alternative is cooling down too, and then the provider backoff above
applies (`rerouteQueuedRun` in `libs/orchestrator/src/provider-fallback.ts`).
An empty fallback list (`--fallback-pipelines none`) still keeps the run where
it is. The [hourly review budget](code-review-qualification.md#review-budgets)
is not a provider's wait: it is shared by every provider, so while it is
exhausted no reroute can help and none runs.

A successor that replaces a run no executor claimed, whether a queue-stall
reroute, its deferred new round, or a queued-cooldown reroute, keeps its
predecessor's place in line: it carries `queuedSince` from the predecessor's
queue order, so a review rerouted after waiting is claimed ahead of younger
reviews on its new provider. Its `createdAt` is the reroute time, so the
stall window and lifecycle ages restart. Successors of a claimed run
(provider limit, timeout or agent failure) queue from their creation.

A claim released with a deferral, whatever its pipeline, queues from its
`deferredUntil` (`queuedSince`): an unavailable summary endpoint, or an
implementation run whose issue status could not be read and is retried in five
minutes, goes behind work that was already waiting when it becomes eligible
again, so a run that keeps failing fast cannot hold the head of the queue.

A recorded cooldown can outlive the provider's own reset. Before that
admission-time batch, the Console asks the usage API of each provider that has
one whether quota is available, using the fleet's own login for that provider,
and clears the observed quota cooldown when the answer is yes. At
fallback-enabled admission, Codex probes active holds opened by the generic CLI
usage-limit banner. The response must show quota available in the primary
bucket and every additional bucket it reports. Named model limits, ambiguous quota failures, capacity stops and legacy holds follow
their recorded expiry. Clearing quota preserves any overlapping backoff that
still has time left. A replacement quota hold needs its own successful probe.
A failed or inconclusive probe leaves the cooldown in place and eager fallback
still runs. Codex is asked with the fleet's Codex login (`codex-quota.ts`).
Claude is asked with the Console's own Claude login (`claude-quota.ts`), not
the runners' `claude setup-token` credential, which the usage API refuses:
every hold opened by the Claude CLI's limit message with a reset is checked,
and every window it reports, including model-scoped weekly caps, must be under
its limit. The Console renews that login itself, one instance at a time under a
lease that names the login generation being renewed, because Anthropic
rotates refresh tokens with reuse detection. The lease is released only after
the rotated login is saved, so an interrupted renewal never resends that token
and the login waits for a re-seed. Without a seeded login, or after it ends,
Claude holds follow their recorded expiry.
Antigravity has no usage API in use.

Run provenance records the original intent, predecessor, triggering failure
and attempted providers. Within one fallback round, alternatives are tried
deterministically without cycles, and cross-provider successors drop session/transcript resume artifacts
while retaining the human request and context. Work/task/conversation views
and outcome delivery identify fresh fallback attempts. A real provider-limit
journey has completed in production: the review of Claude-authored
jlapenna/agent-lcars#3292 went Codex, then Antigravity (`provider-limit`), then
Claude, which posted the review on 2026-11-10.

## Console acknowledgement and maintenance

A Console merge, issue close, or needs-human label cleanup acknowledges its
GitHub mutation after the authoritative anchor projection refresh completes.
These writes do not require a fleet lease sweep. Work admission still uses its
transactional dispatch outbox; closing an anchor is fenced by the close webhook
and the QueueExecutor claim-time lifecycle check.

The existing `work.cron`-authorized `/api/work/v1/maintenance/tick` owns unrelated
lease expiry and durable outbox retry. A failed or held maintenance pass cannot
delay a successful merge acknowledgement. Pending entries and expired drain
leases remain eligible for the next five-minute tick; no request-lifetime
background promise carries required work.

One tick (`handleReconcile` in `apps/console/src/lib/orchestrator-routes.ts`)
runs, in order:

1. Codex credential-operation recovery.
2. `sweepExpired`: lost leases and startup deadlines, with bounded retry.
3. `rerouteQueued`: queued runs blocked by another run's provider cooldown.
4. Open-PR remediation sweep (`reconcileOpenPullRequestRemediations`), bounded
   to 25 seconds or the tick's 45-second deadline, whichever comes first, so
   newly enqueued `dispatch-run` entries share the single drain below.
5. One outbox drain of at most 30 entries. The reply's
   `outboxContinuationNeeded` is a count-based hint: it counts only
   dispatched, reported and failed entries, so a drain that spent claim
   slots on other outcomes (such as a handoff-summary admission) can return
   `false` with entries left. Regardless of the flag, later ticks continue
   draining eligible entries in batches of up to 30; a pending entry whose
   retry time is still in the future is skipped until that time.
6. In parallel: one queued summary Work attempt (inbox and handoff summaries),
   repository maintenance (`maintainRepositoryJobs`: job and claw-agent
   catalog refresh plus job schedules), and the job-credential observation.

The tick sets one deadline 45 seconds after it starts, before step 1. Summary
Work and repository maintenance receive that deadline, and both the
repository-agent catalog observation and the queued-run backlog observation
(`projectQueuedBacklog`), started before step 6, are raced against it. The
job-credential observation is awaited without it, so a slow Firestore read can
hold the response past 45 seconds. Separately, the production ticker gives the
whole request a 60-second HTTP timeout. The backlog observation is attached to
the reply as `queueBacklog` when it finishes in time, and the catalog
observation is attached as `repositoryAgents` only when it finishes in time, is
valid on the wire and keeps the reply within its 60 KiB budget; otherwise
either is omitted without failing maintenance. The step-6 passes are
different: all three are awaited to completion, and if any of them (summary
Work, repository maintenance or the job-credential observation) rejects, the
tick fails (`handleReconcile` in `apps/console/src/lib/orchestrator-routes.ts`).

Inbox Web Push delivery runs on the schedule tick instead
(`deliverInboxPush` in `apps/console/src/lib/schedule-router.ts`), after due
schedules are admitted; a delivery failure is logged and does not fail the
tick.

The hermetic Inbox journey keeps a 20-second merge-action allowance, distinct
from #2201's navigation-to-ready phone p95 contract.

## Work state events

When a write changes a native Work item's derived state, the orchestrator
store adds one `agent-event` outbox entry in the same transaction
(`itemStateEventOutbox` in `libs/orchestrator/src/item-state.ts`). Writes that
leave the state unchanged, the write that creates the item, and
GitHub-anchored tasks add none. The drain turns the entry into an
`lcars:work:<workId>` event (`workAgentEvent` in
`libs/work/src/work-agent-events.ts`, which owns the state-to-kind mapping:
`running` is `state`, `parked` is `needs-reply`, and `done`, `failed` and
`canceled` are the terminal `done`) and hands it to `routeAgentEvent`. The
event id is the Work id plus the task revision that made the change, so a
retried entry repeats the same id and the router publishes only the
deliveries that failed. Routing costs one subscription query per state
change. A transition never waits on routing; a routing failure follows the
ordinary outbox backoff and retirement, visible in the `agent-event` series of
the outbox gauges.

## GitHub agent events

GitHub App subscriptions are admitted for configured control-plane repositories.
For other repositories, the existing host delivery agent can opt an interactive
session into a native `gh event listen` PR stream. The console derives that
source from its repository inventory; it exposes `githubStream` on subscription
views so the host restores streams after restart. A successful local registration
requires both stream attachment and an authoritative read after registration.
A default App subscription automatically includes newly produced kinds. Outline
subscription admission requires `AGENT_LCARS_OUTLINE_WEBHOOK_SECRET` and pike
creator verification; see [Outline event delivery](#outline-event-delivery).

The preview source covers `review`, `merged`, `closed`, `reopened`,
`checks-finished`, `conflict`, and `ready-to-merge`. Explicit requests for other kinds (including
standalone comments, threads, pushed, behind, and auto-merge) fail rather than
silently strand the caller. Work run tokens cannot opt into or publish a host
source. `POST /events/github` accepts only the verified host identity and routes
only that host's session subscriptions, never another host or native Work.
The console generates the details link. The host rereads GitHub with its existing
`gh` identity; no external text enters a notice and the App's actor policy also
applies to preview events. Derived checks retain the same base-repo head policy as App events;
mergeability is generated by GitHub for the target PR, including fork heads.

Streams are shared by PR on each host. Each attach/reconnect resnapshots because
GitHub does not replay gaps. GitHub closes a long-lived stream from time to
time and `gh` reattaches it (`Event stream closed, reconnecting.`); that routine
close counts in `lcars_events_agent_github_reconnects_total`, not as an error,
so reconnects and their resnapshots track each other. Reads, stream read
failures (`Event stream failed, reconnecting: ...`), failed attachments and lost
subscriptions retry with bounded backoff; those errors
stay visible in `lcars_events_agent_github_errors_total` and
`github_sources_failed`. `github_restore_ready=0` means unknown or failed
inventory restore. `github_streams_wanted=0` after successful restore is idle;
`github_streams_open < github_streams_wanted` is disconnected. Snapshot timestamps
are historical observations, not a heartbeat: an idle stream needs no repeated
REST reads. The host stops listeners after the last local subscription ends or
its session ends. Account subscriptions can be reused by other hosts/CLI
consumers, so listeners close without deleting shared remote registrations;
GitHub expires those after 24 hours. Its preview quota/access failures are real
source failures; no fallback identity or extra daemon is created. See the
[GitHub event stream contract](https://docs.github.com/en/integrations/how-tos/using-github-event-streams).

GitHub App deliveries for fleet repositories become `github:pr`,
`github:issue` and `github:run` events for subscribed sessions, after
admission and without affecting it. The webhook routes queue a delivery that
stands for an event as its own Cloud Task, and
`/api/control-plane/webhook/events` routes it with one subscription query per
key and, only for a wanted `checks-finished` or `threads-resolved`, its
GitHub reads. See
[`github-app-webhook-events.md`](github-app-webhook-events.md#agent-events-from-webhook-deliveries)
for the path and `apps/console/src/lib/github-agent-events.ts` for the
payload-to-kind mapping and the actor rule per kind.

Base pushes and trusted PR head/base-ref changes also schedule a delayed
mergeability read. Only subscribed PR keys are read, once per PR; a base push
is limited to PRs targeting that branch. Known `conflict`/`behind` outcomes
are routed before unknown or unreadable PRs trigger a durable task retry.
Stable delivery IDs suppress repeats. A bounded `lcars-agent-events` enqueue
failure outcome feeds the repository-owned GCP log alert, because a failed
enqueue never appears in queue backlog telemetry.

### Source scope

- **`gh event` streams stay** for PRs in repositories without the App. They
  carry real waits (upstream and non-fleet PRs) at a low volume, at most a few
  streams per host. The per-account subscription cap is still undocumented;
  reaching it is a source failure in `lcars_events_agent_github_errors_total`
  and `github_sources_failed`, never a silent wait, and no second identity is
  added to work around it.
- **No workflow-and-branch key.** Waits name a run by its ID
  (`github:run:<owner>/<repo>/<run-id>`) or a PR's `checks-finished`; callers
  find the run ID with `gh run list --commit <sha>`. A key such as "the next
  `deploy` run on `main`" is added only when a caller cannot name the run.
- **No Linear or Decision Inbox source.** No agent waits on a Linear issue.
  A Decision Inbox answer is a Work reply: it resumes the parked run and
  changes the Work's state, which `lcars:work:<id>` subscribers already
  receive. Add either source only for a concrete waiting caller.
- **Kinds stay as listed.** `lcars watch` delivers each source's `attention`
  preset by default, so a kind nobody acts on costs a routing match, not a
  notice.

## Host delivery outcomes

The [host events agent](../apps/telemetry-watcher/README.md#event-delivery-agent-lcars-events-agent)
counts each notice it cannot deliver in
`lcars_events_agent_undeliverable_total{reason}` and each session report in
`lcars_events_agent_session_reports_total{kind,outcome}`.
`lcars_events_agent_deliveries_total{outcome,channel}` says how a delivered
notice arrived: `native` (an [attached session](event-subscriptions.md#attached-sessions)),
`codex-steer`, `codex-queue`, `hook` or `terminal`. Other outcomes have
`channel="none"`.
`lcars_events_agent_attached_sessions{runtime}` is how many sessions are
attached now; zero with no such session running is idle, not a failure.
`lcars_events_agent_notices_socket_up` is 1 while sessions can attach. At 0, on
a host with a credential, every notice falls back to another channel.

A notice waits as `native-receipt-pending` while its session holds it without
having taken it in, and `native-refused` means the harness turned it down. Both
are retried.

Some undeliverable notices and reports are expected:

- `foreground-changed`: the terminal's foreground is no longer the process the
  hook recorded. A resumed session re-records its process at its next hook
  event, including an `agy` session resumed without a `start` hook (#3959);
  until then a notice cannot prove it reaches the same session, so it is
  refused rather than typed into another program. The terminal does not name
  its session, so delivery cannot re-record the process itself.
- `not-addressable`, `terminal-gone` and `session-ended`: the session was not
  attached and had no herdr-core terminal or
  [other way in](event-subscriptions.md#sessions-without-a-terminal), its
  terminal closed, or it ended before the notice arrived. These follow from how the operator ran the
  session.
- `ended` reports go only for sessions LCARS can have seen: one with more than
  its end event recorded, or with a delivered hook event. A short-lived
  invocation that records only its end has no session telemetry, so the console
  would refuse it. `idle` reports skip Claude Code subagents, which share their
  parent's terminal. A remaining `rejected` report is a session the console
  does not attribute to this host or no longer shows live; it is not retried.

## Session attention

The host events agent also reports which of its host's sessions are blocked
on a dialog, so the Console can list them as
[Inbox decisions](console-information-architecture.md#local-sessions-that-need-you).
This is a state, not an event: nothing is routed to subscribers, and
`lcars:session` keeps its `idle` and `ended` kinds.

Each tick the agent reads herdr-core's own status for the terminal a session
runs in, after the same identity check a delivery makes (the terminal's
foreground is still the session's recorded process; a Codex thread is the one
its status line names):

| herdr-core status                   | Attention | Reported for              |
| ----------------------------------- | --------- | ------------------------- |
| `blocked` (approval or question UI) | `blocked` | every terminal            |
| anything else, ended, terminal gone | `none`    | a session reported before |

A session at its prompt (`done`, `error` or `idle`) needs nobody, whether or
not anyone has read its last turn. A Claude Code subagent is
never reported, because it shares its parent's terminal.

A session with no herdr-core terminal has no status to read. OpenCode 2 is
usually one, even when its window is in a terminal: its plugins run in a
background server, so the hook cannot tell which terminal shows the session.
For such a session the agent reports the block its hooks recorded, from the time
the prompt opened and without a `terminal`, and clears it when they record
anything else. It does so only for a harness whose
[capability record](hooks-telemetry-design.md#31-harness-capability-record) says
an event reports every closed prompt (`attention.answered`): OpenCode and Pi. A
declined Claude Code or Codex prompt can fire no hook, so a wait taken from
their hooks alone could outlive the prompt. A Codex
[open question](hooks-telemetry-design.md#48-blocked-sessions-and-failed-stops) is reported from its
hooks too, in a terminal or not, because no dialog shows it: while one stands
and the terminal shows no dialog, the session is `blocked` from the time it was
asked, and its `terminal` is named when known. A block taken from hooks stands for
twelve hours from when it opened, since a server that was killed
reports nothing more. A session whose
own last hook event came from a checkout outside the telemetry allowlist
([hooks-telemetry-design.md](hooks-telemetry-design.md#41-client-lcars-hook))
reports `none`, so a wait it already had is cleared, until an admitted event of
its own shows that it came back.

A new `blocked` must hold for ten seconds before it is reported,
with the time it began; `none` is reported at once. The agent keeps what it
last reported in `session-attention.json` in its state directory, so a
restart neither repeats a report nor strands a wait it can no longer see: a
remembered session is looked at on every tick, however old its hook state,
until it reports `none`. While a wait stands the agent confirms it every
fifteen minutes by sending the same report again.

`POST /events/session/attention` (`reportSessionAttention`, `events.deliver`)
takes `{ sessionId, attention, occurredAt, terminal? }`. The host comes from
the caller's verified identity. `terminal` is the herdr-core terminal the
agent just found the session in, sent with `blocked` when there is one; when the
session moves to another terminal while its wait stands, the agent sends the
report again at once. `blocked` is accepted for a CLI session the
telemetry attributes to that host and has not recorded as ended.
`none` clears only a wait that host itself reported, and is accepted when
there is none. Older host agents also send `waiting` for a finished turn. The
Console stores it like `blocked`, so a late report of the dialog before it is
still ignored as older, and never lists it. The Console keeps one `sessionAttention/<sessionId>` document
per waiting session in the dispatch database, with when the wait began, the
terminal and when its host last confirmed it, and deletes it on `none`; a
report older than the stored one is ignored. A wait the Console refuses for
the session itself (403 or 400) is not sent again until the session waits on
something else; any other failure is retried with backoff. One exception: a
wait that was sent before the hook path had delivered any of the session's
telemetry, and refused, is sent once more after the first delivery, also
when that delivery happened while the Console was answering, because the Console
refuses a session it has no telemetry for, and a new session's first
telemetry can arrive after its first wait. Telemetry the
Console cannot read is such a failure (a 5xx), never a refusal: the wait it
holds stands and the report is sent again. A report that got no answer
may have been taken, so the agent then sends the session's current state
whatever it is, and a later status time from herdr-core with the same
attention is reported as a new wait.

A report that got no answer can also reach the Console late, after the
clear that followed it, and would then list a wait that is over. When a
clear follows an unanswered report within five and a half minutes, the
agent therefore sends that clear again, with the time it first carried: one
minute after the clear, and five and a half minutes after the unanswered
report was sent, past the five minutes the Console's platform allows a
request. A repeated
clear cannot remove a newer wait: the Console ignores a clear older than
the wait it holds, and a wait the agent sees after a session needed nobody
is reported as beginning after that moment, whatever time herdr-core gives
its status. These repeats are kept in memory only; a restart drops them,
and the wait then leaves the Inbox when it goes unconfirmed.
`lcars_events_agent_session_attention_reports_total{attention,outcome}`
counts the reports, confirmations included, and
`lcars_events_agent_session_attention_waiting{attention="blocked"}` is how many
of the host's sessions LCARS currently holds as blocked; zero is nobody waiting.

The Inbox reads the waiting documents with each session's own telemetry
document and lists a session only while that document is a CLI session of
the reporting host that has not recorded its end, and only while its host
confirmed the wait within the last forty-five minutes. A host whose agent
stopped therefore drops out of the Inbox instead of leaving waits nobody
can clear. The live view it offers opens the terminal the report named, not
the one telemetry last recorded, which another session may hold by now; a
wait reported without one offers no live view.

## Operator messages to local sessions

An admin can type a message to a live workstation (CLI) session from the
Console
([Message a local session](console-information-architecture.md#message-a-local-session)).
The session's host types it into the session's terminal as a new turn. This
is the operator's own instruction, the opposite of an event notice: a notice
carries no publisher text and never overrides a session's instructions; an
operator message is free text from the person the session works for. The two
share the host's Pub/Sub subscription and nothing else: a message has its own
schema, is never coalesced with notices, never takes the mid-turn hook path
and never begins `[lcars-event]`.

**The host decides.** A host accepts operator messages only while its
operator has turned them on there with `lcars session messages on`
(`~/.config/agent-lcars/session-messages.json`, owner-only, never uploaded).
It is off by default, so the Console cannot type into a workstation's
terminals until someone at that workstation allows it. A host that has them
off answers `refused` and types nothing; turning them off also stops a
message that is waiting for its session's prompt.

**Sending.** The Console action is admin-only: it checks the caller's login
against the current admin list, not only the session's claim, and it is not
part of the Work API, so no service identity can send one. It accepts 1 to
4,000 characters with no control character other than a newline, for a CLI
session the telemetry shows as live or idle. A session takes one message at a
time: a second is refused while the first has no outcome and has not expired.
The Console keeps one `sessionMessages/<sessionId>` document in the dispatch
database with the session's last twenty messages (id, host, author login,
text, created and expiry times, outcome) and publishes
`{ messageId, sessionId, host, author, text, createdAt, expiresAt }` to the
agent events topic with attributes `host`, `source: operator-message` and
`delivery_id: <messageId>`. A message expires five minutes after it was
written. That document is also the record of who sent what to which session.
The document counts every publication the Console starts for a message
and every one the topic rejected outright (invalid, not found, not
permitted or unauthenticated). The message is recorded `unsent` only when
every publication started for it was rejected that way: nothing left the
Console, and the same message sent again replaces that record and is
published under the same id. One rejection proves nothing while another
publication of the same message is under way, was accepted or failed some
other way, so two overlapping sends of one message cannot free the
session's slot while a host may hold it. Any other publication failure is
uncertain, because the message may have left. It then keeps the session's
one slot and stays without an outcome until its host answers or it expires,
and the session page says the Console could not confirm it left unless
another publication of it was accepted. The same message sent again while
it has no outcome and has not expired is counted as one more publication in
the same write that finds it, and is published again under the same id,
which its host types at most once. A send is answered as sent once the
topic accepts its publication, whether or not the Console then manages to
record that or to read the session's messages back; and a send whose
failed publication could not be recorded is answered as uncertain, never as
nothing having left. Sent again after it
expired, or after an outcome that typed nothing, it is not published: the
Console says what became of it and the sender starts a new message. Sent
again after it was typed, it is already done. The same id with other text
is refused.

**Typing.** The host validates the message again (schema, its own host name,
64 KiB, expiry) and reads the session's terminal with the same identity
check a notice delivery makes. It types only at the session's prompt:

```
[lcars-operator] <login> sent this from the LCARS Console:
<text>
```

The first line keeps a leading `/` or `!` in the text from being read as a
harness command. A session that is working or on a dialog is looked at again
until the message expires. The host reads the expiry and its own opt-in
again after every look at the terminal, immediately before it submits text,
so a host that slept past the expiry, or whose operator turned messages off
during the look, types nothing. A message is typed at most once: the host records
it and acknowledges it before typing, so a redelivery or a restart never
types it again (a message a restart cut off is `failed`, reason
`interrupted`), and a message that started no turn is not retyped. The host
keeps the message's id, session and outcome, never its text. Codex sessions are queued
through the Codex app server, as notices are: a message Codex holds in its
queue without a turn seen to start is `unconfirmed`, one Codex refuses to
queue is `failed` with reason `codex-refused`, one whose queueing cannot be
told is `failed` with reason `send-failed`, and one whose queue could not be
read until it expired is `failed` with reason `codex-unavailable`.

**Outcome.** The host reports one outcome per message with
`POST /events/session/message` (`reportSessionMessage`, `events.deliver`),
`{ sessionId, messageId, outcome, reason?, occurredAt }`; the host comes from the
caller's verified identity and must be the message's host. The first outcome
stands. The agent keeps an unreported outcome and sends it again with backoff
for up to a day.

| Outcome         | Meaning                                                                                          |
| --------------- | ------------------------------------------------------------------------------------------------ |
| `delivered`     | Typed, and the session started a turn.                                                           |
| `unconfirmed`   | Typed, but no turn was seen to start within fifteen seconds.                                     |
| `busy`          | The session was working or on a dialog until the message expired. Not typed.                     |
| `expired`       | The message expired before the host could type it, and the session was not seen busy. Not typed. |
| `undeliverable` | The session cannot be typed into; `reason` is a delivery's undeliverable reason.                 |
| `refused`       | The host has operator messages turned off. Not typed.                                            |
| `failed`        | The host could not type it, or cannot tell whether it did; `reason` says which.                  |

The Console shows a message with no outcome as sending until a minute after
its expiry, then as unanswered: the host's agent is offline or older than
this contract (an older agent discards the message as invalid).
`lcars_events_agent_operator_messages_total{outcome}` counts messages by
outcome (and `invalid` for one the host discarded), `lcars_events_agent_operator_message_reports_total{outcome}` counts
outcome reports (`reported`, `retried`, `rejected`), and
`lcars_events_agent_operator_messages_accepted` is 1 while the host has them
turned on.

## Local and fleet handoff

Work moves between a local workstation (CLI) session and the fleet in both
directions. Admission does not change: the fleet takes work through the
existing paths (`lcars work create`, `dispatch`, `redispatch`, `reply`, a
label or a Console action), and a local session works in its own checkout.
What a handoff adds is the one thing those paths cannot say: which side
holds the work now. This is not the
[provider handoff](#authorized-label-provider-handoff), which switches a
task's pipeline, nor the
[ready delivery handoff](#ready-deliverable-ownership).

**The record.** Console keeps at most one handoff record per anchor, a
native Work id or a GitHub issue or pull request, in
`workHandoffs/<anchor>` in the dispatch database:
`{ anchor, to, sessionId, host, agent, branch?, sha?, by, at }`. `to` is
`fleet` (the session gave the work to the fleet) or `session` (the session
took it over). The newest record replaces the one before it. It is Console
state written through the Work API by an operator, never inferred, and it is
the only explicit ownership record: everything else about who works an
anchor stays a projection of runs and session telemetry
([issue-owner query](../libs/work/README.md#issue-owner-query)).

**What it changes.** The record is read where interactive ownership is
already read (`readAnchorSessions`), so `lcars work owner` and
[automatic PR remediation](#automatic-pr-remediation) cannot disagree:

- `to: fleet`: the named session no longer counts as working the anchor,
  although it wrote the pull request or its checkout is on the branch. The
  fleet may remediate the pull request, and the owner verdict no longer
  answers `interactive-session` on that session's account. The record also
  covers the pull requests built on what was handed off: one that holds the
  recorded commit, or one in the anchor's repository whose head is the
  recorded branch. That is how work handed off as an issue stays released
  once the fleet opens its pull request. Other sessions count as before.
- `to: session`: the named session counts as working the anchor while its
  telemetry shows it live or idle, whatever its branch. The verdict is
  `interactive-session` and remediation defers to it. Once the session is
  ended or stale the record no longer stands: it is kept for history and
  ignored.

A live run still wins: an anchor whose task is `running` is `fleet-run`
whatever the record says. A handoff starts no run, stops no run and refuses
no dispatch. A native Work item has no owner verdict of its own: its record
shows on the item, and a `to: fleet` record releases the session from the
pull requests built on the commit it handed off. When the records cannot be
read, ownership is answered without them, all of them: a record that was
read before another failed is not applied either, so the answer lists every
session telemetry found. The owner query says so in
`warnings` and is incomplete, a live author keeps its pull request, and
remediation leaves the pull request alone until they can be read, because
an unread record may name a session that took it over. A stored record
that no longer parses is unreadable, never absent. When a record names a
session that took the anchor over and that session's telemetry cannot be
read, remediation leaves the pull request to it and the owner query says so
in `warnings`.

**Writing it.** `PUT /handoffs` (`recordHandoff`, `work.operator`) takes
`{ anchor, to, sessionId, branch?, sha?, replace? }`. The session must be a
CLI session the telemetry shows as live or idle; its host and agent come
from that telemetry, not from the caller. The anchor must be Work that
Console has admitted: `to: fleet` before admission is refused, because
nothing would hold the work. Three things refuse a well-formed call with
409 and a `reason`:

- `running`: `to: session` while the anchor's task is `running`. A live run
  cannot be taken over until it parks, finishes or is canceled
  ([provider drive](#provider-drive) will add a clean stop). A delivered
  pull request still waiting to merge keeps its item `running`; cancel the
  item to take that over. The task is read again after the record is
  written, and a run admitted in between withdraws the record and puts back
  the one it replaced.
- `held`: the anchor's record is a standing `to: session` record of another
  session, named in `sessionId`. A session that holds work is not displaced
  silently; `replace: true` takes it from that session.
- `changed`: the record changed while the call was being answered. The
  write is conditional on the record the call read, so two sessions
  recording at once cannot both succeed.

`POST /handoffs/release` (`releaseHandoff`) takes `{ anchor, sessionId? }`
and removes the record. With `sessionId` it removes only that session's
record and refuses another session's with 409 (`held`); without it, it
removes the record whoever holds it, which is also how an unreadable record
is cleared. A repository-bound identity (a GitHub Actions token) can neither
record nor release a handoff.

**Reading it.** `GET /anchors/github/owner` and, for a `work.operator`
caller, `GET /items/{id}` carry `handoff`: the record, the session's
liveness now and `standing`, which is
false for a `to: session` record whose session is no longer live or idle.
The session's host, title, branch and commit are left out unless the
session runs in the anchor's repository (for native Work, the repository it
targets), as the owner answer leaves them out of a session listed from
another checkout: they describe work the reader's repository binding does
not cover. The Console's admin pages show them.

**From a workstation.** Three `lcars work` commands, run inside the session
they speak for (the session id comes from the harness's environment):

- `lcars work handoff <owner/repo>#<n> | <work-id>` records `to: fleet`
  with the checkout's branch and commit. It refuses when the commit is not
  what `origin` holds for that branch, because the fleet can only continue
  what was pushed; `--no-branch` hands off work that has no branch. For a
  GitHub anchor it records the branch only when `origin` is the anchor's
  repository, and otherwise the commit alone. Run it after the admission
  that gives the fleet the work.
- `lcars work takeover <owner/repo>#<n> | <work-id>` records `to: session`
  and prints the brief the session continues from: the Work's title and
  state, its last run with its outcome and message, the pull request, branch
  head and base it delivered, and the Console links of the item and of that
  run's worker sessions, whose pages offer the command that restores an
  archived conversation. `--json` prints the record and the Work as data.
- `lcars work release <owner/repo>#<n> | <work-id>` removes this session's
  record, and refuses when the record is another session's; `--force`
  removes it anyway. Outside a session it removes the record whoever holds
  it. A shell whose session variable is set but unusable is not outside a
  session: there `release` refuses without `--force`, because it cannot
  tell whose record it would remove.

`handoff` and `takeover` refuse an anchor another session took over and
still holds, naming that session; `--replace` takes it from that session.

**In the Console.** A Work item and its session pages show the record
([Local and fleet handoff](console-information-architecture.md#local-and-fleet-handoff)).

## Workflow dependencies

[Work workflows](workflows.md) joins multiple native items. The parent advances on child state changes and maintenance, separately from event-resume and single-investigator waits.

## Event-resume for dispatched Work

A dispatched run of native Work that must continue after an outside event
subscribes the Work (`lcars watch` with `LCARS_RUN_ID` and
`LCARS_RUN_TOKEN`, which calls the subscription API with its run token) and
parks with a `Waiting on event:` line (agent-protocol §4). The subscription's
target is `{ type: 'work', workId }`, only ever the run's own Work.

The router does not publish a Work target. It hands the rendered notice to
`Orchestrator.queueEventResume` (`queueEventResume` in
`libs/orchestrator/src/decide.ts`), which records it on the task's
`eventResumes` under the task revision:

- A delivery id the Work already accepted is a duplicate and changes
  nothing; the Work remembers the last 32.
- With no live run, the write adds an `event-resume/<taskKey>/e<seq>` outbox
  entry. While a run holds the Work the event only waits, and that run's
  settlement adds `event-resume/<runId>`. Both are task writes, so an event
  that arrives while the subscribing run is still finishing is neither lost
  nor resumed twice.
- The drain (`admitWorkEventResume`) admits one run for every waiting event
  with `requestSource: 'event'`, request id `event:e<seq>` of the oldest,
  `mode: 'event'` and the notices as `eventNotice`, resuming the newest
  session of the Work's runs when its pipeline can restore one. A run that
  took the Work first makes admission refuse `task-busy`; its own settlement
  hands the events on. The request history makes a repeated admission return
  the first run.
- `MAX_EVENT_RESUMES` (10) resume runs in a row without a human reply
  refuse further events as `event-resume-limit`; a human reply restarts the
  count. With `MAX_PENDING_EVENT_RESUMES` (8) events already waiting on a
  busy Work, one more is refused as `event-resume-full`: the router drops
  that event (`resume-dropped`) and keeps the subscription.
- An operator's cancel of the item (`cancel` with the native Work) drops the
  waiting events and records `eventResumes.canceledAt`; later events are
  refused as `work-canceled` until a caller request (a reply or redispatch)
  reopens the item. Closing a parked item sets `closedAt`, which refuses
  events the same way.
- The router removes a subscription whose Work refuses an event for good:
  unknown, closed, canceled or over its limit.
- Every source resumes Work the same way: Work state and session events
  through `routeAgentEvent`, and GitHub App deliveries through
  `routeGithubAgentEvents`, which drains the outbox after it queues a
  resume. A resume that reopens a done or failed item clears its sessions'
  expiry, as a reply does.

An event-resume is not a reply: it carries no principal, does not reset or
count toward PR remediation rounds, and ignores a waiting delivery the same
way a reply does. The brief gives the notice in its `reply` field with
`mode: event`, and the direct runner frames it as an event, not a human turn.

## Code map

| Need                                                | Source                                                                           |
| --------------------------------------------------- | -------------------------------------------------------------------------------- |
| Task/run schemas and invariants                     | `libs/orchestrator/src/model.ts`                                                 |
| Admission, renewal, reporting, cancellation, expiry | `libs/orchestrator/src/decide.ts`                                                |
| Atomic store integration                            | `libs/orchestrator/src/orchestrator.ts` and `store.ts`                           |
| Webhook interpretation                              | `apps/console/src/lib/orchestrator-ingest.ts`                                    |
| Queue dispatch and outcome comments                 | `apps/console/src/lib/orchestrator-dispatch.ts`                                  |
| Console dependencies and routes                     | `apps/console/src/lib/orchestrator-runtime.ts`, `apps/console/src/app/api/work/` |
| Provider execution                                  | Console QueueExecutor and the direct-runner image                                |
| Bootstrap and deliverable evidence                  | Native runtime helpers and direct-runner                                         |

## Diagnose by symptom

| Symptom                                                   | Owner                  | First check                                                          |
| --------------------------------------------------------- | ---------------------- | -------------------------------------------------------------------- |
| Correct `agent:*` label; no dispatch or admission record  | Orchestrator admission | GitHub App delivery history, then webhook route and Cloud Tasks logs |
| Webhook acknowledgement followed by a queued 4xx/5xx      | Orchestrator admission | App Hosting logs for HMAC, payload interpretation, or store failure  |
| Worker is not claimed                                     | Runner platform        | QueueExecutor health and direct-runner placement                     |
| Failure before the agent step                             | Worker bootstrap       | Direct-runner logs before the provider invocation                    |
| Provider, model, or agent failure                         | Worker runtime         | Agent-step log                                                       |
| Agent exits zero without deliverable evidence             | Worker runtime         | Native verifier log and the expected attempt marker                  |
| Failed worker has no outcome comment                      | Completion path        | Direct-runner completion logs, then Work API logs                    |
| Completion reports success but no outcome comment appears | Outbox drain           | Pending/failed outbox entries from completion or reconcile response  |
| Subscribed session never hears of a Work state change     | Outbox drain           | `agent-event` outbox gauges and drain failure logs for the entry     |
| Subscribed session never hears of a GitHub event          | GitHub agent events    | `GitHub agent events processed` logs for the delivery id             |
| Waiting Work never resumes after its event                | Event-resume           | Router `removed event subscription` warnings, `event-resume` gauges  |
| Task is silent or appears stuck                           | Reconciliation         | QueueExecutor `maintenance tick` logs and the tick response          |
| Console Retry fails                                       | GitHub Work admission  | `github-work-admission.ts` and `backend-actions.ts` mutation         |

## Runner platform boundary

Every GitHub Actions runner lane runs on Actions Runner Controller (k3s,
homelab#1623); `apps/runner-autoscaler`'s own GitHub scale-set runner
management was retired in that issue's Phase 3. What remains:

- `agent-lcars` owns the LCARS QueueExecutor's provider configuration and
  direct-runner image (not a GitHub-registered runner).
- Homelab owns the queue's Kubernetes deployment (`orchestrator.yml`'s
  `kubernetes` stanza: namespace, RBAC, node labels, Secret values, and
  sizing), credentials, and the running queue-executor process, plus the
  separate ARC `AutoscalingRunnerSet` configuration for GitHub Actions runner
  lanes. Kubernetes Jobs are the queue executor's only backend.
- A Homelab configuration change requires a queue-executor restart; an Agent
  LCARS change cannot provision missing capacity.

## Worker runtime boundary

- QueueExecutor direct-runner receives the admitted run identity; it does not
  re-admit the task.
- The agent does not receive `github.token`. It receives its own App token and
  separate telemetry credentials.
- Deliverable evidence is a post-agent gate, not an orchestrator judgement.

See [Deployment boundary](deployment-boundary.md) for credential and
runner-variable ownership.

## Provider drive

Status: the Console side of the [control stream](#control-stream) exists for
events and replies, and the worker has a driver for all five harnesses. Claude
runs use its driver, which has shown everything its proof needs except a live
provider limit. Until a harness is turned on (see
[Rollout](#rollout)) its runs use the one-shot CLI described in the
[runner README](../apps/runner-autoscaler/README.md#queue-executor-direct-mode-runners).

The direct runner starts each provider round through a **driver**, a Node
process that speaks the harness's own programmatic protocol. The driver
replaces only the CLI command inside a round. The QueueExecutor, Job shape,
bootstrap, credentials, Hindsight, prompts, session restore, the single
correction round, the deliverable verifier, provider-limit fallback and
`sidecar-lifecycle.sh finalize` keep their existing owners and order. One
driver serves one round and exits with it; a correction round starts a new
driver on the same session.

### Harness modes

Each mode was exercised on 2026-12-25 with a message sent while a shell tool
was running, and separately with an interrupt during a running tool. "Same
work" means the running tool finished and the answer followed the new message.

| Harness  | Mode                                               | Version probed | Steer during a tool                                                     | Interrupt                                     |
| -------- | -------------------------------------------------- | -------------- | ----------------------------------------------------------------------- | --------------------------------------------- |
| Claude   | `claude --print` with stream-json input and output | 2.1.358        | User message, default priority: same turn                               | `interrupt` request; `error_during_execution` |
| Codex    | `codex app-server` over stdio                      | 0.180.0        | `turn/steer` with `expectedTurnId`: same turn                           | `turn/interrupt`; turn status `interrupted`   |
| OpenCode | `opencode serve` HTTP API on loopback              | 2.6.7          | `POST /api/session/{id}/prompt` with `delivery: steer`: same execution  | `POST /api/session/{id}/interrupt`            |
| agy      | `agy acp` over stdio                               | 1.6.4          | Second `session/prompt`: same work; the first prompt returns `end_turn` | `session/cancel`; stop reason `cancelled`     |
| Pi       | `pi --mode rpc`                                    | 1.11.0         | `steer`: same run, after the current tool calls                         | `abort`, then `agent_settled`                 |

The probes used workstation binaries; the image pins Claude 2.1.355, Codex
0.179.0 and agy 1.6.3. The runner image's build gate must therefore repeat the
steer and interrupt checks against its own pinned binaries, using the local fake
provider where the harness supports one.

Constraints these probes established:

- The Claude driver speaks the CLI's stream-json protocol directly. The Agent
  SDK wraps the same protocol, but would add a dependency and a second bundled
  CLI beside the image's pinned one.
- `codex app-server` accepts `--dangerously-bypass-hook-trust` but ignores it, so
  no hook runs. The driver sets `bypass_hook_trust` in the thread's own
  configuration instead.
- OpenCode's ACP server refuses a second prompt during a turn, so OpenCode
  uses its HTTP API. The server binds loopback with a random per-round
  password and exits when the driver closes its stdin. The driver approves
  permission requests as `run --auto` does, and declines a question with a
  reason: a question cancelled without one ends the turn. A message counts as
  accepted when the session takes it from its inbox. One that arrives as the
  turn ends starts another turn, which belongs to the same round.
- With agy, a prompt response does not mean the work is finished. The round
  ends when every prompt sent has returned, which is after its background
  commands finish. An agy conversation started by the
  CLI resumed over ACP, and its hooks fired there.
- agy reports a refused model call, such as an exhausted quota, as assistant
  text in a turn that ends normally. Usage follows every text the model wrote
  but never this one, so the driver fails the round on error text without
  usage, and an agent that quotes the error does not. The image gate checks a
  refused call.
- `agy acp` has no `--effort`. Each effort is a model of its own, so a review
  selects the low variant of the account's model.
- agy takes no message ID from the caller, and an earlier prompt's return does
  not show whether a message took its turn over or the turn ended by itself.
  Delivery is confirmed when the model's usage arrives after every earlier
  prompt returned, or when the message's own prompt returns.
- Pi answers a `steer` as soon as it is queued, and one sent as the session
  settles stays queued for good. Delivery is confirmed when the message joins
  the conversation, one user message for each steer in order. `abort` alone
  goes on with queued messages, so the driver clears the queue first.
- Pi reports a failed model call as the `error` stop reason of its last message
  and still exits 0, so the driver fails the round on it.
- Records are split on line feeds only. Node's `readline` also splits at U+2028
  and U+2029, which JSON strings may contain; the driver escapes both in what
  it writes.

The per-harness channel (mode, steer, interrupt, whether a caller message ID
is echoed) belongs in the shared harness capability record,
`libs/telemetry/src/lib/harness/`. Workstation notice delivery and the driver
read the same entry; neither keeps its own list.

### Round contract

The driver takes the prompt from a private file, the session to resume and the
round's remaining time. It produces:

- the final assistant message in `LAST_MESSAGE_FILE`;
- the harness's session ID, reported by the protocol rather than discovered by
  comparing directories, for the correction round. The runner chooses Claude's
  before the round starts;
- the harness's structured errors in `PROVIDER_FAILURE_FILE`, which the
  existing provider-limit and capacity classification reads. Assistant text and
  tool output never enter that file. OpenCode's errors are only logged,
  because its proxy's own record classifies a provider stop;
- the exit status the runner already interprets: 0 for a completed turn, 124
  at the deadline, 143 after a cancel, and nonzero for a failed turn.

The driver observes provider start exactly as `provider-process.mjs` does. It
approves tool permissions the way the CLI flags do today. Reviews keep their
effort settings and wait for background children.

### Control stream

`GET /api/work/v1/runs/{runId}/control` is a server-sent event stream
authenticated by the run token. The Console holds a Firestore listener on the
run and its task, and sends:

- `steer`: `{ id, kind: reply | event, text }`, for each message waiting for
  this run;
- `interrupt`: `{ reason }`, when the run is canceled, settled or no longer
  holds its task. A token that matches a run already settled gets this event,
  not an authentication error, so a reconnecting driver still stops.

The server ends each stream before the hosting request timeout and the driver
reconnects; every connection starts from current state, so nothing depends on
having seen an earlier event. There is no polling. Losing the stream leaves the
run working without steering; it never fails or stops a run. An open stream
keeps a Console instance billed, so it is held only while a provider round
runs, and concurrent runs share an instance.

`POST /api/work/v1/runs/{runId}/control/ack` records the IDs the harness
accepted. An acknowledged message leaves the waiting list and is recorded on
the run. Delivery is at least once: a worker lost between acceptance and
acknowledgement can cause a repeat in the next run. When a run is lost, or a
fresh fallback attempt replaces it, the messages it accepted wait on the task
again, because that session is not continued; the successor or the next resume
takes them.

### What can steer a run

| Input                                                | While a driven run is live                                | If the run settles before accepting it                     |
| ---------------------------------------------------- | --------------------------------------------------------- | ---------------------------------------------------------- |
| Event for native Work with a run subscription        | Taken from the existing `eventResumes.pending` list       | Existing [event-resume](#event-resume-for-dispatched-work) |
| Tagged GitHub reply, or Console, API or Linear reply | Queued for the run after the ordinary reply authorization | Admitted as an ordinary reply run                          |
| Cancel, supersede or loss of the task                | `interrupt`                                               | Not applicable                                             |

- A reply that asks for a different provider, or for a fresh session, is not a
  steer; the existing busy handling applies. Neither is one over 16 KiB, because
  a waiting reply is stored on the task.
- Only a message a person wrote to the agent steers. Dispatch requests, form
  answers, Inbox decisions and Slack buttons act on a stopped item, so they are
  refused while a run works.
- A reply is offered only to a run on the provider it was authorized for. If
  another provider takes over, the reply waits for that run to settle.
- The answer to a steering reply names the live run and says `steered`. A
  repeat, by its request ID, comment URL, or the same text from the same person
  to the same run, returns that answer and changes nothing. The target run is
  stored with the reply, so the answer holds after that run settles. Reusing a
  request ID for a different reply is refused, also while the reply waits
  between runs. Once the reply starts a run of its own, the answer names that
  run.
- Each reply that is still waiting when the run settles starts a run of its own,
  oldest first and ahead of waiting events, and the rest may steer that run.
  Its session is chosen then. Events are not admitted while a reply waits; the
  run the reply starts hands them on.
- A reply cannot skip an open form. If the settled run parked with one, the
  reply waits for the answer, and the run that answer starts takes it.
- A waiting reply starts a run only if it is still first in line and no run
  started since the drain read the task, checked in the admission transaction.
- Canceling the run drops the replies waiting on it, so nothing restarts what an operator stopped.
- Review runs and repository-job occurrences accept `interrupt` only. A review
  judges a fixed commit, and an occurrence runs a pinned definition.
- A steer can change what the agent works on. It cannot change the
  deliverable, attempt, deadline or authority of the run.
- At most eight messages, replies and events together, wait for a run when a
  reply arrives; one more is refused as busy.
- A run accepts at most eight messages. Later ones wait for it to settle.
- A run on the one-shot CLI is not steerable, and replies to it are refused as
  busy exactly as today.

### Cancel

On `interrupt`, or on `SIGTERM` to the worker, the driver interrupts the
harness natively, waits ten seconds for the turn to settle, then terminates the
harness's process group. The round is over only when that group is empty, even
if the harness itself exited at once. The harness has a process group of its own, so a signal
to the worker reaches it only through the driver. From the start of a driven
round the runner no longer exits on `SIGTERM`, because the executor can retire
the settled claim while the run is still finalizing. The runner drains hook
events and runs `finalize`, so a
canceled run has its archive and authoritative ended doc. The Console already
settled the run, so its completion callback is refused as before. A worker
terminated for another reason, such as an evicted Pod, finalizes the same way but
reports no outcome unless a deliverable was verified, so its run is still
recovered as lost. Codex still
persists its rotated credential before exit; the Console accepts that one save
from a canceled run ([shared Codex lease](fleet-credentials.md#shared-codex-lease)).
The one-shot Codex CLI does the same: `SIGTERM` stops the CLI, and the runner
then saves the credential and finalizes. The other one-shot CLIs hold no
rotating credential and still exit on `SIGTERM`. The Pod's termination grace period,
240 seconds, covers interrupt, credential persistence and finalize; QueueExecutor
retirement of the settled claim is unchanged and remains the backstop.

### Resource envelope

The driver and any harness server run inside the existing worker container and
count toward its unchanged limits. Peak resident memory of the whole process
tree on a trivial prompt, one-shot against driven: Claude 176 and 245 MiB,
Codex 482 and 553 MiB, agy 505 and 531 MiB,
Pi 123 and 174 MiB. The driven figures include the
probe's own Node process. OpenCode alone peaks at 564 MiB one-shot, because
`run --standalone` starts a private server beside its client, and at 507 MiB
driven. A harness
that does not fit its lane is a blocker to report, not a reason to raise the
limit.

### Rollout

An operator chooses which runs use a driver on Console Settings, under
**Runner drivers**. Each harness has one of three values:

| Value            | Runs that use the driver              |
| ---------------- | ------------------------------------- |
| `off`            | None                                  |
| `except-reviews` | Every run except pull request reviews |
| `all`            | Every run                             |

The setting is `console-settings/runner-drive` in the application dispatch
database, and its `revisions` subcollection holds each edit. The Console reads
it for every run brief, so a save applies to the next run to start, without a
deploy. That is how a misbehaving driver is turned off. A run already started
keeps its path.

- Until the first save, Claude is `all` and every other harness is `off`.
- After a save, a harness missing from the setting is `off`.
- If the setting cannot be read within two seconds, or is invalid, the run uses
  the CLI.
- Each edit compares the displayed revision and writes the new revision, actor,
  time and before and after values atomically, as the
  [review policy](code-review-qualification.md#emergency-code-review-stop) does.

The Console puts the decision in the run brief, so a run never changes path
midway, and an older worker image ignores the field and uses the CLI. The worker reports the
path it used with its provider-start heartbeat, and the Work API's item read
shows it as the run's `queue.drive`.

A harness is proven when real work, chosen under the
[development proof policy](testing-policy.md#development-proof-uses-real-work),
has shown on the deployed image a verified deliverable, a steer that reached
the running session, a cancel with a finalized archive, a same-provider resume,
and correct classification of a provider limit from the harness's recorded
error. Reviews move last: a harness stays at `except-reviews` until its
implementation runs have shown the first four. Then its CLI path and its entry in the setting are deleted together. The driver never
falls back to the CLI within a run.

## Related documentation

| Topic                     | Document                                                        |
| ------------------------- | --------------------------------------------------------------- |
| Orchestrator design       | [`libs/orchestrator/README.md`](../libs/orchestrator/README.md) |
| Agent label vocabulary    | [GitHub label contract](github-label-contract.md)               |
| Fleet-consumable actions  | [Published actions](published-actions.md)                       |
| Variables and credentials | [Deployment boundary](deployment-boundary.md)                   |

## Per-run placement and execution observations

QueueExecutor reports each live Job's placement through
`POST /api/work/v1/runs/{runId}/placement`, using its existing executor
identity, original runner name and exact claim fingerprint. The transaction
rechecks the active task/run, principal, fingerprint and recovery deadline.
It rejects settled/reclaimed attempts and older, future or more than
thirty-second-old samples. These observations do not renew a lease, create a
heartbeat, advance RunState or authorize Job deletion.

The executor samples Jobs and their controller-UID-owned Pods every ten
seconds in a separate five-second-bounded sweep. It publishes only allowlisted
`pending`, `unschedulable`, `scheduled`, `launch-pending` or
`inventory-unavailable` reasons;
raw scheduler messages, node names and credentials are excluded. A suspended
Job remains bootstrapping while awaiting launch; an unsuspended Job with a
missing Pod counts as awaiting placement. An assigned Pod means bootstrapping, including
a Running Pod; only the worker's existing `providerProcessStartedAt` report
proves the provider executable spawned. This milestone does not assert a first
model response. Pod API failure is unavailable; Job API failure leaves the
previous observation to expire after three minutes. Node availability is
never guessed from GitHub or an unavailable inventory. Rotating the sweep
cursor prevents a slow report from starving later claims.

Legacy claims retain the fifteen-minute bound from #2188, including placement
and bootstrap. Display observation traffic cannot extend it. Negotiated
placement-aware claims use the separately fenced startup operation below. The five-minute maintenance cadence normally settles an expired
startup within twenty minutes; it records startup loss, not a model failure.
A normal temporary capacity wait remains placement until that bound, renewed by
each Pending observation for at most one hour from the claim; past that the
sweep records a startup loss and the executor retires the Job that never
placed. A Job the executor reported Pending until that bound is capacity
contention, not an execution attempt (#3392): its successor keeps the
original place in line (`queuedSince`, read through `queueOrderAt`; `createdAt`
stays the run's own creation), it spends neither the task's lost-run budget
nor the revision's attempt count, and only the first wait in a streak
comments on the anchor, saying the run could not start for lack of room.
`MAX_PLACEMENT_WAITS` (6) bounds a streak; the count carries across charged retries and the
loss is recorded as `placement wait budget exhausted`; past it, and for a claim the
executor never reported on, the loss is charged as usual so an unplaceable
run parks instead of holding the head of the queue. Accepted worker heartbeats then use the renewable run lease. Kubernetes' unchanged
execution limit is an independent backstop (a Pod runtime deadline on every
executor Job: 7200 seconds by default, a declared runtime's own
`active_deadline_seconds` (at least 360 and below 7200), and 3000 seconds for
Goose recipes; the executor negotiates placement on every claim), not
permission to run after control-plane settlement. Exact-claim foreground retirement and Pod
drain still precede admission of a successor. The one-Pending gate, provider
serialization, requests, selectors, taints and `max_concurrent` are unchanged.

Bridge, canonical task history and Work show the same execution phase and
source age; an open tab expires stale placement without replacing its source
clock with a refresh time. Legacy claimed runs without observations show
placement unavailable. Admission alone is no longer coarsened to active
provider work. Runtime qualification requires the normally deployed executor
and console; fixture/browser evidence does not claim live placement capacity.

### Queue placement and startup clocks

The executor sends `placementAware: true` on every claim; the Console echoes it
only when the durable claim carries startupPlacement state, and the executor
fails the poll closed if the response does not acknowledge it. Callers that
omit the flag (console-internal pipelines) retain the claim-time 15-minute
first-heartbeat deadline.

A fresh executor-authenticated `/runs/{runId}/startup-placement` report for the exact
claim fingerprint and bound Job UID renews the finite 15-minute observation
window while its single owned live Pod remains unassigned and Pending. The
controller reports only negotiated, unsuspended Jobs; absent/ambiguous Pods,
terminal or deleting objects, and API failures do not renew the claim. Once
assigned, placement starts the 15-minute bootstrap deadline once. Further
placement reports cannot renew bootstrap or an accepted worker heartbeat.
A stopped observer therefore still expires; placement never records worker
heartbeat or provider startup.

Every executor Job carries the two-hour runtime limit on the Pod, whose kubelet
clock starts after assignment, rather than on the Job's scheduling clock. The
runner stops the provider at the brief's 80-minute budget first, so a
timed-out worker finalizes, verifies published artifacts and reports
`agent-timeout` itself instead of being killed by the Pod limit and settled
`lost`.
Resources, bounded Pending admission and exact retirement authority remain
unchanged. Live qualification requires compatible Console and
controller delivery and a real admitted work item; source tests alone do not
prove deployed behavior.

## Ready deliverable ownership

The ready delivery handoff is unconditional: every deployed worker uses it. An
already merged PR completion records its merge commit, while unmerged ready
handoff uses the handoff contract. An authenticated native implementation completion with an open PR
artifact establishes exact attempt-marker identity, ready state, protected
target policy and squash arming. Pending review and CI transfer to the
existing durable monitor; it does not retain the implementation executor or
declare delivery complete. The target's branch protection decides what review
and checks a merge needs, so the merge itself is final logical landing and ends
monitoring; nothing re-verifies or corrects a merged PR itself. Its merge does
wake conflict remediation for the other open PRs on the same base (see
[automatic PR remediation](#automatic-pr-remediation)). Actionable same-head
feedback on an open PR remains a bounded correction. Normal Run
settlement, credential cleanup and positive physical
retirement release implementation resources. Task.delivery retains logical
ownership; Run.delivery exposes waiting or complete separately from physical
Run execution. The durable monitor-delivery outbox is consumed by
the existing drain, not another worker or capacity ledger. The App's
`pull_request`, `pull_request_review`, `pull_request_review_thread` and
`check_run` webhooks wake the bound PR's entry and drain at once; the hourly
fallback read only covers a dropped webhook.

Current exact-head GitHub reads advance the binding under the existing Task+Run
transaction. Revision changes rebind both records conditionally; stale polls
cannot overwrite a newer revision or generation. A genuine required-check
failure or unresolved review requests one deterministic same-provider successor
only while the original intake principal still holds the applicable operator,
repository and provider authority. Accepted label intent, rather than the immutable
initial provider or incidental execution, determines correction authority.
Temporary provider fallback still requires its existing current source grant
and repository policy. Credential debt and physically retained
claims remain owned by the existing queue/capacity barriers.

An auto-merge arm alone is not landing; the merged PR and its merge commit are.

A delivery binding has two states: waiting until the PR merges, then complete.
A PR closed without merging, or merged into a branch other than the bound
target, drops the binding. There is no runtime-receipt state; a WorkSpec's
legacy `deliveryRuntime` field is accepted and ignored.

Native logical completion emits a distinct `delivery-outcome/<runId>` event
through the existing outcome outbox and session-expiry owner. The original
execution result and settled report event remain unchanged. Native webhooks
receive this event ID as their idempotency key, so delivery retries cannot
replay the earlier execution outcome.

Delivery polling requests the declared App's administration/checks read grants
through its dedicated token purpose. Required GitHub Actions failures must
belong to the current workflow run and attempt's exact check IDs; canceled
draft CI and superseded attempts cannot authorize a successor. Private legacy
commit-status contexts remain unknown without an undeclared grant. Independent
current review feedback remains actionable. A PR closed without merging
releases delivery ownership; an open draft or unarmed PR retains it and does not
request correction.

### Automatic PR remediation

`lib/pr-remediation.ts` corrects open same-repository PRs that no delivery
binding owns: merge conflicts, unresolved review threads from trusted
(`OWNER`, `MEMBER`, `COLLABORATOR` or fleet/review bot) authors, and
current-head blocking reviews. It admits an `implement` run on the PR anchor
under `svc:github-pr-remediation`, picking a provider from the authoring
pipeline with cross-provider quota fallback, and requests a cross-model
`review` after a remediation push. `pull_request`, `pull_request_review` and
`pull_request_review_thread` webhooks wake it; a merged PR sweeps the open PRs
on its base. It defers to a live run on the PR anchor or on any linked closing
issue, to a live or idle interactive CLI session working the PR (the session
that wrote it, as `lcars work owner` reports, or one whose checkout is on the
PR's head branch; a fleet push would race the author's commits, #3804,
#3906), to a waiting delivery binding (which keeps its same-provider correction
above), to an agent `PARK`, and to `status:needs-human`, `status:blocked`, and
ready green dependency-bot (e.g. Renovate) PRs; draft or failing-check
dependency-bot PRs enter `qualifyDependencyUpdate` first and then ordinary
remediation. Fork PRs are never remediated. After
`MAX_AUTO_PR_REMEDIATION_ROUNDS` (4) consecutive feedback rounds—or
`MAX_AUTO_PR_REMEDIATION_ROUNDS_TOTAL` (8) total consecutive rounds including
conflict-only rounds—it applies `status:needs-human`; these blockers otherwise
never enter the Decision Inbox. A round that finishes `no-op` at the PR's current head (the agent judged
no change warranted, for example a superseded PR) also applies
`status:needs-human` on the next check, so the PR reaches the Inbox instead
of staying blocked; a new head remediates again. Unresolved threads from
untrusted authors never start a run, but every enrolled ruleset requires
conversation resolution, so a PR blocked only by them is labeled
`status:needs-human` (`reason=untrusted-threads`), including one a delivery
binding owns: the delivery monitor corrects trusted feedback only.

The same check recovers a head's missing LCARS review only when policy
permits automatic reviews. After a resume, recovery requires a caller-requested
review for that head from the current policy epoch. Manual exceptions during
the pause do not qualify. A signed pull request event that requests a review
of a new head retires a still-unclaimed automatic review of an older head
admitted before the event (or one a pause left held by policy) and is admitted
in its place; an operator label review is never retired this way. If the
replacement request is itself refused as a duplicate (a force-push back to a
head whose request key already had a run), nothing is queued until the sweep
below recovers that head. Otherwise a push made while a
run held the PR is refused `task-busy` and dropped: a claimed run, and every
run that is not a review, keeps the PR. So after any run on the PR
settles (other than a park), and on each maintenance sweep of a PR whose
`reviewDecision` is `REVIEW_REQUIRED`, a current head without an LCARS
verdict gets a `review` run bound to it (`params.reviewHead`). This covers any
author class the intake reviews, including `github-actions[bot]`; only a
trusted or fleet-claimed PR is also remediated. The first request shares the
push's key (`pr-rereview:<n>:<first 16 characters of the head SHA>`).
Each review lineage for that head that
settled without a verdict earns a new key (`:retry<k>`), because admission
refuses a key that ever had a run. After `MAX_REVIEW_RECOVERY_ATTEMPTS` (2)
retries the PR is labeled `status:needs-human`
(`reason=review-recovery-exhausted`). A dependency draft whose qualification
round pushed and then failed is labeled too (`reason=qualification-incomplete`).

A queued review can wait long after its head was pushed over, and a provider
fallback or auto-retry successor keeps its predecessor's `params.reviewHead`.
So the QueueExecutor claim compares a claimed review of a GitHub pull request
with the live pull request before any worker starts. When the pull request is
no longer open, or its head is not `reviewHead` and the run was created at
least two minutes before the claim, the Console cancels the run (`Review
superseded before start: head <old> -> <new>`) and answers the claim with no
run. A younger run is left to publication, because GitHub's pull request read
can lag the push that admitted it. That lag belongs to the admitting push, so a
`provider-fallback` or `auto-retry` successor, which inherits a head admitted
before its own creation, is cancelled on a moved head whatever its age. A
refused cancel of a run that already settled also answers with no run, so one
claim never makes a second pull request read. Head-review recovery then reviews the live head:
right after the response, with the next maintenance sweep as the backstop. The
read is bounded at 3.5 seconds, and an error or timeout returns the claim
unchanged: the exact-head check at publication remains the guarantee, and a
GitHub outage must not stall every review. Because no provider started, that
cancellation refunds the review-budget rounds the claim reserved, once, and
only into the still-current window that was charged
([review budgets](code-review-qualification.md#review-budgets)). A review that
was canceled after its provider started keeps its charge.

A closed pull request does not wait for that claim. A confirmed close of the
anchor (`handleIgnoredDelivery` in `apps/console/src/lib/orchestrator-routes.ts`)
cancels its unclaimed active run if the run was created before the close.
This applies to implementation work and to any review that has a full
`reviewHead`, because the claim-time check would cancel that review anyway. It
never takes a provider claim or budget rounds. A review with no `reviewHead`
stays queued and is published or refused as before. A moved head is still
caught at claim time, or for an older-head automatic review by the next push's
admission.

A push can also land while a claimed review is working. When the Console
refuses that run's `submit` (or withdraws its approval) or `park` because the
pull request's head is no longer `reviewHead`, it records the observed head
on the run (`reviewSuperseded: {head, observedAt}`) before answering `409`.
The marker is the Console's own observation, never parsed from agent text,
and is not copied to a successor. While it is set, every heartbeat answers
with `reviewSuperseded: true` and still renews the lease, so the runner skips
its same-session correction round (re-asking for a verdict the Console will
refuse again) and finalizes normally. The review is moot whatever then stops
it, so every `ok=false` completion of a marked run settles `finished` with
summary `review-superseded` (`no-deliverable`, `agent-failed`,
`agent-timeout`, and the rest), except `review-head-mismatch`, which carries
its approval withdrawal, and `provider-limit`/`provider-capacity`, which keep
their summary so the provider cooldown still opens. For any failed marked run
the outcome comment is omitted (no `❌ Run failed`) and no provider fallback,
provider wait or auto-retry successor is minted, so the task is free for the
same post-completion head-review recovery as any other settled run, which
reviews the live head whose `synchronize` was dropped as `task-busy`. A
verdict published before the refusal (`ok=true`) settles as reported.

A superseded settlement counts toward `MAX_REVIEW_RECOVERY_ATTEMPTS` like any
verdictless attempt and earns its head a new `:retry<k>` key. Counts are per
`reviewHead`, so a run superseded by a newer head never touches that head's
count; the count matters only when the superseded run's own head is live
again (a force-push back, or a lagging pull request read at publication),
which recovery cannot tell from a failure, so the limit still hands a head
that keeps being refused to a human.

When GitHub dismisses the dedicated reviewer's approval of the unchanged PR
head because its merge base changed, the Console compares the stored SHA
with the live base tip and merge base. If both differ and the target is
unchanged, it reselects the same base once per head. It checks the base-change
timeline after the edit. When the timeline shows the refresh displaced an
intervening retarget, the Console attempts to restore it and audits the
result. A newer retarget can receive one additional repair before the
Console leaves the PR for inspection with the observed targets in its logs.
Unverified repairs carry
`merge:stale-base-detected`. An operator can check the current head and
target with `gh pr view` and refresh a still-stale target with
`gh pr edit <number> --repo <owner/repo> --base <current-base-ref>`.
A verified refresh lets the existing review path request one incremental
review of the same head. Outcomes are logged under
`lcars-stale-approval-recovery`.

Review runs hold no credential that can approve (#3595). A runner that sends
`X-LCARS-Reviewer-Checkout: v2` is bound to the reviewer App with a read-only
checkout (`REVIEWER_RUN_PERMISSIONS`), and publishes through run-token Console
routes that act as the reviewer App on the run's own pull request:
`POST /runs/{runId}/review` (`lcars work review submit`, bound to
`reviewHead`), `/review-park` (`lcars work review park`, with the park and
attempt markers; refused once the pull request's head is no longer
`reviewHead`, because a push that supersedes a review is routine and the run
must settle without a verdict so head-review recovery reviews the new head
instead of a park handing it to a human) and `/review-threads/resolve` (`lcars work review
resolve-threads`, the reviewer's own threads only, resolved with a
`contents: write` reviewer token minted for that mutation alone because GitHub
refuses it otherwise; a refused mutation logs GitHub's GraphQL error).
`/review` refuses an approval while the reviewer's own threads on the pull
request are unresolved, because GitHub withholds the approved decision, and
with it the auto-merge sweep's arm, until they are. A `v1` runner keeps the
write-scoped reviewer checkout until it is replaced. Fleet implementation
identities still hold `pull_requests: write` to open pull requests, so the
Console withdraws an approval any of them submits as soon as GitHub reports
it: only the reviewer App's approval answers the gate.

The run brief carries `reviewHead`; the runner fetches and checks out that
commit and directs the provider to review it and bind the review's
`commit_id` to it, failing the run when the commit can no longer be fetched.
A review run settles successfully only with a review or a park; a comment,
no-op or pull request is a failure in review mode. At completion the Console
reads the verified review: an approval naming a commit other than
`params.reviewHead` is dismissed and the run settles `review-head-mismatch`,
and the dedicated reviewer's approval dismisses an outstanding change request
from the fleet App, which GitHub counts as a separate reviewer.

The round count comes from run history and resets only on a human `reply` or
a non-remediation caller run. Removing `status:needs-human` alone fires
`pull_request: unlabeled`, so the label is re-applied while the same blockers
remain; reply on the PR to resume automatic remediation. When review threads
or reviews exceed one GraphQL page, remediation stops and parks only a
conflicting PR.

Every check logs one `lcars-pr-remediation` event (`trigger`, `outcome`
`remediated`/`rereviewed`/`approved`/`skipped`/`error`, bounded `reason`, repository and
number). GitHub GraphQL `errors` envelopes report `reason=graphql-error` with
GitHub's error types. Each five-minute maintenance sweep logs one
`lcars-pr-remediation-census` event: blocked PRs (merge conflict or unresolved
review threads), those with a live run or a waiting delivery owner, and
`stalled` PRs with neither and no PR or run activity for two hours, plus
`complete=false` when the census could not read everything. Homelab turns
both into `node_lcars_pr_remediation_*` gauges and alerts.

## Hook event sources

`/api/hooks/<name>` receives signed events from registered services (#3849)
and routes them as `hook:<name>` and, when the event names an object,
`hook:<name>:<object>`. The receiver bounds the body, verifies the raw-body
HMAC against the source's key and answers a missing signature, an unknown
source and a wrong key identically. A verified event passes a per-source rate
limit and a strict schema, then claims its publisher id in
`hookEventDeliveries`. A repeat of a routed event is acknowledged without
routing; a repeat while the first attempt is still routing answers 503, and
so does a routing failure, which gives the id back. A claim nobody completes
expires after two minutes, and only the attempt holding a claim's token can
complete or release it. Both keys are attempted even when one fails. The auth proxy's matcher skips the exact path so
the 4 KiB bound applies before any buffering; the handler answers
maintenance mode itself. Session and Work targets, digests
and `--until` follow the ordinary router.

A hook notice carries no publisher text: it is built from the registered
name, a kind the registration lists, the object token (no `.`, `:` or `/`)
and the registration's link template filled with that token. The assembled
event is checked against `agentEventSchema` before its id is claimed. The
registry is the latest version of the `AGENT_LCARS_HOOK_SOURCES` secret, read
at run time and cached for a minute; until a first read succeeds, and once
the last successful read is five minutes old, the receiver and subscriptions
answer 503 instead of calling a source unknown or trusting a stale key.

Each registration names its audience (hosts, and whether Work may subscribe).
The Console gives one refusal for an unregistered source and a subscriber
outside the audience. Delivery checks the audience again and serves nothing
to a subscription outside it; each registry load then deletes such
subscriptions, except ones made after its read, which a newer registry may
have admitted, and only the generation it read (ids are deterministic). A reread registry is in force before that cleanup runs, so a
failed cleanup never keeps an old key or audience alive.
[OPERATIONS.md](../OPERATIONS.md#hook-event-sources) owns the publisher
contract, registration and signals.

The shipped contract deliberately differs from #3849's first design.
Registration is an operator-owned entry in the registry secret, not a
`lcars hook create` command, and the per-source key signs each request
(HMAC) instead of riding in the URL. The receiver applies no per-source
payload mapping: a publisher sends the LCARS body itself, and the event's
`kind` carries any result, so there is no separate outcome field.
`hook:<name>` already matches every object, so there is no `hook:<name>:*`
form. A service that cannot shape its own body, such as Grafana's
Alertmanager contact point, needs a small adapter that publishes this
contract; none is built until a consumer needs one, since Homelab alerts
already reach agents through on-call.

## Outline event delivery

`/api/control-plane/outline/webhook` verifies Outline's raw-body HMAC and
five-minute signing timestamp before parsing. Only event/delivery, actor,
document and model identifiers and event time reach the structured outcomes
and source queue. Titles, Markdown, comments and supplied links are discarded.
The receiver admits at most two body readers per instance and queues up to
eight more briefly without reading their bodies. It releases a slot after
normalizing identifiers, before source publication.

The signing secret enables the receiver and subscription admission. Terraform
owns its container and narrow App Hosting grants. App Hosting pins the version.
Pike keeps the Outline API credential for administrator and creator checks, text
hashes and ended-session replies.

Signed identifier-only jobs share the existing `agent-event-deliveries`
topic and pike's filtered pull.
Pike's existing agent requires `LCARS_OUTLINE_API_KEY` and the independent
`LCARS_OUTLINE_AGENT_USER_ID`; it refuses a key for another user. It rereads
the creator and the actor's current admin role. Own document updates prime
private hashes with revision metadata only when the authoritative own revision
matches the notification. Own comments and repeated observations cannot advance
an existing baseline. External edits
settle for eight seconds before reading Markdown; an unchanged hash suppresses
comment highlights. Baselines distinguish observed/own text from an accepted
admin edit, so reordered bursts coalesce while a delayed own event cannot hide
an administrator's newer change. Failed reads or reports leave hashes unchanged
and retry from the Pike inbox. The Console logs bounded authorization outcomes.

Registration queues a creator check and returns 503 when it lacks a verified
creator result. An inaccessible or deleted document supplies no creator
evidence, so a later registration can retry the check. Known non-agent
creators receive 403. Only a positive Pike observation admits a document.
The CLI preserves the setup explanation and marks it retryable. Host and
native Work subscriptions use the normal router, identity and resume rules.
Notices contain generated identifiers and canonical links, never Markdown or
comment text. Deliberately excluded kinds do not trigger fallback comments.

Before publishing a session delivery, the Console saves a metadata-only
receipt naming its host and the signed source notice. A durable routing marker
precedes terminal subscription settlement and survives repeated intake, so a
lost report response cannot create a false unsubscribed fallback. Only that verified host
may report it undeliverable. The Console queues pike's fallback, which requires
a fresh creator check. Pike resolves the parent thread through Outline and supplies a deterministic
comment UUID (supported by [Outline's API](https://www.getoutline.com/developers));
a retry checks that ID before writing. Normal health probes never create
comments. Fallback transport failures nack the original delivery instead of
acknowledging lost work. Source/receipt metadata expires after fourteen days,
beyond Pub/Sub's seven-day retention. Document records retain creator and
fallback eligibility metadata. Explicit unsubscribe and successful
`--until` completion suppress fallback for newer notices after the last
subscription ends. Permanent Work refusal and a verified host's
undeliverable receipt still permit fallback.

The existing protected host metrics expose Outline configuration, pending
failed source jobs, successful work, errors and last success. An old last-success
timestamp alone is idle, not failure. Source enqueue failures use the deployed
`lcars-agent-events`/`enqueue`/`failed` alert contract. Complete the owning
Homelab dashboard, loaded rules and Loki verification before activation.

Pike durably admits identifier-only Outline jobs to its local inbox before
acknowledging Pub/Sub. Debounce, API calls and retries run from the inbox with
two workers and one active job per document. This releases the shared receive
slots for terminal notices. The inbox replays pending jobs on restart and
retains up to 4,096 jobs. If it cannot take a job, Pike leaves it in Pub/Sub for
retry. Pending count and oldest publication time cover the local backlog.
Progress alerts distinguish an old backlog that is completing jobs from one
that is stalled.

## Acceptance evidence

Implementation agents derive observable criteria from the original request
and spec before editing and carry them into the PR description. The
independent reviewer reconciles them against the request and applicable
contract, including on re-review. No manual checklist is required. The
reviewer inspects tests and exact-revision results for each behavior and
reports any unverified behavior explicitly. A validated material defect
uses REQUEST_CHANGES and the existing bounded PR remediation path. Missing
evidence alone does not change the review verdict. Post-deployment checks
remain separate Work and never change delivery semantics.

The review body carries a single fenced lcars-acceptance JSON array with
1–12 rows. Each row has criterion (1–240 characters), status (passed,
failed or unknown), evidence (1–500 characters) and optionally check (the
exact check run name, 1–120 characters). The Console rejects malformed
blocks and approval with a failed criterion. Older clients without a block
remain compatible. Read only the LCARS reviewer identity's marked reviews
in watched repositories. GitHub supplies the revision and review identity.
A later push makes older results historical. For named checks use current
GitHub Actions check runs for that head, so a pending result can resolve
without another review. Treat ambiguous, skipped or missing checks as
unknown. Never infer success from approval alone.

### Automatic evidence after merge

On a merged same-repository pull request to the watched default branch,
record one durable receipt per repository, PR and head in the dispatch
database (orchestrator-factory). Admit only new events. Re-read GitHub,
require an exact marked LCARS approval and keep its id and ordered
criteria. Ignore forks, generated follow-up branches and missing or stale
evidence. This is asynchronous post-merge work. It cannot approve, merge,
deploy or change the original review. Keep existing pre-merge remediation.

Wait on named Actions checks directly. Label per-test findings as agent-reported and validate CI check ids and conclusions against the current revision. With outstanding criteria, start
one background Codex report through native Work. Discover the owning tests
from the change and repository instructions. Collect individual results
from that revision's CI or run targeted missing tests in a disposable
checkout with isolated dependencies and synthetic data. No live services,
review credentials, production secrets or external writes. The Console
never evaluates commands from evidence. Accept only a complete successful
report bound to the Work, head, review id and unique criterion positions.
Distinguish CI test evidence from isolated observations and unknowns.
Never override stale or contradictory live checks. One reproducible
application failure may start one protected correction proposal per head.

A prior marked change request with a failed criterion followed by a
different approved merged revision qualifies for automatic regression
capture. Reuse the manual case identity and spec. Check existing coverage,
reproduce before and after, and submit only a minimal redacted test or
skill evaluation for normal review. Reserve factory/ for generated branches
to prevent follow-up chains. No review prose is copied into Work requests.

Use the unique scheduler grant with live pipeline and repository policy.
Maintenance processes bounded batches with deterministic Work and job ids,
a transactional daily limit of 1,000 new automatic Work or retry reservations
across the fleet (UTC), and a 24-hour admission window. Respect existing
holds and cancellation. Missing authority, exhausted allowance, unavailable
proof and failed comparisons cannot count as success. Store evidence and
links separately from original results. No historical paid backfill.
