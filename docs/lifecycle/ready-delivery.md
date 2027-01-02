# Ready delivery

Part of [Agent dispatch](../lifecycle-systems.md). Ready pull requests, remediation and merging.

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
Without that authority the monitor corrects nothing and only watches for the
merge; [automatic PR remediation](#automatic-pr-remediation) then corrects the
PR like one no binding owns, and the push advances the binding. Scheduled
regression Work and issues the App itself requested are delivered this way.
Follow-up runs editing a bot-authored PR body append their
`<!-- attempt-claim:... -->` marker without removing existing markers. Once
initial handoff binds a PR, the delivery monitor recognizes the bound PR by its
original `claimRunId` marker, a same-or-newer generation marker from the bound
owning task, or an attempt-claim marker from a run on the bound PR's own anchor
(`<repo>#<number>/r<k>`), so remediation or correction body edits still advance
`task.delivery.head` instead of stalling delivery monitoring. Foreign or missing
markers still fail the identity check.
A correction starts a new provider session. It keeps the corrected run's
harness, model, target and other parameters, but not a reply's text or the
session that reply resumed: that archive predates the work being corrected.
Temporary provider fallback still requires its existing current source grant
and repository policy. Credential debt and physically retained
claims remain owned by the existing queue/capacity barriers.

A correction that finds nothing left to fix reports `no-op`. The PR often
merges, or another run fixes it, while the correction waits in the queue. The
server reads the bound PR again before it accepts that answer. If the PR merged,
the delivery completes with its merge commit. If it is open and needs no
correction, the correction run takes over the binding and the monitor keeps
watching. Either way the run is recorded as a pull request, not a `no-op`, so a
later withdrawal cannot release workflow steps that wait for the merge.
`claimRunId` keeps naming the run whose attempt marker the PR carries.
If the PR still needs a correction, was closed without merging, or is a draft or
not armed to land (its feedback is then unread), the `no-op` is refused.
A reply to Work whose delivery is still waiting follows the same rule, even if
it only answered a question: accepting its `no-op` could report the Work as
done without a landed PR. It finishes the PR or parks, which keeps the binding.
A draft or unarmed PR may be a deliberate hold, so a question never releases
it: the reply leaves that PR unchanged and parks, naming who releases it,
unless the person asks to finish it.

A merge into the repository's default branch needs no protection read: GitHub
already applied whatever protection the branch has. An open PR whose target has
no ruleset requiring both a pull request and status checks (classic branch
protection counts as none) settles as a delivered PR without a binding, because
the monitor cannot tell which checks it needs. An unreadable policy is still
refused.

Native Work may explicitly request `WorkSpec.deliverable: draft-pull-request`
at admission. Its release owner is the immutable requesting principal in
`Work.origin.principal`; return and display that owner with the hold. A draft
is a successful execution handoff, never a landed change. Before accepting
it, read GitHub and require this run's exact attempt marker, requested target
repository, same-repository head, an open draft, no merge/arm, and a full head
SHA. Retain the existing delivery binding with `state: waiting` and a typed
`hold: {kind: draft, releasePrincipal}`. The run reports its PR once and releases
its execution resources; the Work remains parked and visibly held/unlanded.
No final-message wording supplies draft intent or release ownership.

A genuine structured `park` takes precedence over that draft handoff: retain
the exact verified draft binding and PR link, but preserve the park outcome,
blocker message and ordinary resume trigger. The native runner recognizes only
the private, byte-exact PARK record for this attempt; prose, a foreign attempt
or a no-op record cannot turn a published draft into a park. Successful draft
handoffs without that record retain their ordinary `pull-request` outcome.
Completion must not rewrite an explicit park to a successful draft handoff.

A held binding starts no delivery monitor, coding correction, automatic
review, or missing-review recovery. A wake or changed PR leaves the hold in
place, including if someone marks the PR ready. Explicit replies may request
more authoring, but an unchanged hold creates no provider run. Preserve
physical claim retirement and credential cleanup. Duplicate completion for
the same claim and PR retains its original binding and execution outcome;
the normal terminal-token refusal prevents a second handoff.

The release owner, or a Console administrator with the ordinary Work and
repository grants, may explicitly release the hold using
`lcars work release-draft <id> --head <full SHA>`. This observes an artifact
already readied/armed through the normal protected PR publication workflow;
it never changes GitHub draft state or arms delivery, and executes no provider
inline.
Re-read the exact PR and require the supplied head, original attempt claim,
same repository and target, and every existing ready-delivery policy and
protection gate. A still-draft, unarmed, mismatched or unreadable artifact
cannot release. Recheck owner, binding and stopped Work in the transaction.
The first authorized release also records `Task.draftRelease` with the run,
released head, actor and server observation time. This durable fact survives
a later withdrawal that clears the PR binding. Initial runs and replies while
held retain draft behavior; after release, replies and redispatches follow
ordinary delivery even when the released PR closed without merging. Repeated
release callbacks retain the original record and never rewrite run outcomes.

Transfer to ordinary waiting delivery, or record its verified merge, with
idempotent repeated release at the same head. Later delivery updates do not
rewrite the original execution result or settlement clock. Only actual
protected merge completes logical delivery. A canceled Work cannot release.

After release, the existing five-minute open-PR sweep recovers a missing
independent review of the released head under normal review policy, grants,
head and retry fences. A ready event suppressed while held need not be
redelivered. The durable release observation supplies post-resumption work
evidence for that exact head when it occurred after review policy resumed.
Active native corrections still hold recovery, and an effective current-head
verdict prevents a duplicate review. Held drafts remain excluded.

The Work API, CLI, Quick Task outcome choice and Work detail all expose this
same contract. The detail names the release owner and links the PR, keeps
review/CI/merge progress separate, and offers release only as an explicit
operator action. Existing protected reads, Work outcomes, timeline and
metrics/probes observe the hold without paid work or publishing a health test.

Without that typed request, a draft PR is refused as `draft-hold`. When
the worker's final message ends with a `PARK` line, the draft is deliberate
(for example, the task said to leave it for the maintainer) and the run settles
as a park that links the PR.

An auto-merge arm alone is not landing; the merged PR and its merge commit are.

A delivery binding has two states: waiting until the PR merges, then complete.
A PR closed without merging, or merged into a branch other than the bound
target, drops the binding. Once the binding is `complete` with its verified
`mergeCommit`, item state is `done`—and workflow and deployment projections
observe that PR and merge commit—whether the latest run is the handoff run or
the `delivery-correction` lineage (`correctionRunId` or matching
`params.deliveryPredecessor`) dispatched to land it, even if that correction
attempt failed or ran out of retries before the merge was observed. Later
`reply` and `event` runs keep their own outcomes; if the bound PR merged while
such a run held `activeRunId` (leaving stored `Task.delivery` in `waiting`), a
`comment` completion also advances the binding to `complete` once GitHub proves
the merge, while an unmerged PR still refuses `comment`. While any live run
holds `Task.activeRunId`, a woken `monitor-delivery` entry skips GitHub reads
and retries on the one-minute handoff clock, and settling a subsequent run
without replacing a waiting unheld binding wakes that monitor immediately.
There is no runtime-receipt state; a WorkSpec's legacy `deliveryRuntime` field
is accepted and ignored.

Native logical completion emits a distinct `delivery-outcome/<runId>` event
through the existing outcome outbox. The original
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
monitor may correct: merge conflicts, unresolved review threads from trusted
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
#3906), to a waiting delivery binding whose monitor may correct the PR (its
same-provider correction above) or whose task has a live run, to an unresolved agent `PARK`, and to `status:needs-human`, `status:blocked`, and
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
run held the PR is refused `task-busy` and dropped. A claimed run keeps the
PR until it settles; an automatic current-head review can be interrupted as
described below, while other intent keeps running. So after any run on the PR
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
([review budgets](../code-review-qualification.md#review-budgets)). A review that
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

Automatic PR-event review admissions and automatic missing-head recovery record
`params.reviewIntent=automatic-current-head`; fallback/retry retains it. Manual
label/comment/API requests and legacy runs without this explicit intent never
receive an early supersession marker. A signed `synchronize` delivery can mark
an active claimed review before publication only when a bounded live GitHub
read confirms an open, same-repository PR at the event's exact new head. Both
SHAs must be complete and different. The event's source timestamp must be
valid, no later than observation, and no earlier than run creation. Recheck
active ownership, claimed/live state, automatic intent and event order in the
marking transaction. A delayed event, unknown read, manual/historical review,
native Work, queued review, or lost owner leaves the run unchanged. Existing
queued-review cancellation and exact-head publication checks still apply.

The marker drives an immediate `superseded` interrupt on the existing control
stream. The next successful periodic heartbeat also sees `reviewSuperseded`
and signals the runner's existing termination path, covering a disconnected
stream. The provider driver interrupts the coordinator and drains its whole
process group, including child reviewers, before finalization. The runner
retains its lease while finalizing and starts no correction round. Settlement
and latest-head recovery remain the same bounded, idempotent path; no second
review starts while the obsolete claim owns the task. Keep existing provider
limit/capacity classifications and the already-charged review budget. If the
worker disappears after a supersession marker, retain its real `lost` state
and physical-exit/credential-cleanup fences, but mint no retry of that obsolete
head. The open-PR sweep treats the latest superseded loss as a missing-review
trigger even when an older change request remains outstanding. Existing
current-head verdict, policy, grant and retry bounds still apply; repeated
sweeps admit one eligible review. No
push debounce is introduced without replay evidence.

The existing timeline records the marker's `observedAt`, and existing lifecycle
outcome metrics record `review-superseded`. Log the early observation with
bounded outcome/reason fields. Compare marker-to-provider-stop time and new
head-to-review-start latency using those durable events and provider start
records; an unobserved stop remains unknown. Health verification must not
start model work or publish a review.

A push can also land while a claimed review is working. When the Console
refuses that run's `submit` (or withdraws its approval) or `park` because the
pull request's head is no longer `reviewHead`, it records the observed head
on the run (`reviewSuperseded: {head, observedAt}`) before answering `409`.
The marker is the Console's own observation, never parsed from agent text,
and is not copied to a successor. A refused publication also interrupts manual
and legacy reviews whose fixed head is already moot; newer-head events never
mark those intents early. While the marker is set, every heartbeat answers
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
instead of a park handing it to a human, and refused when `body` does not start
with a valid `Human ask: <1-400 characters>` header line). Both routes drop the
run's own claim marker from `body`, append it once, and refuse another run's.
The third route is `/review-threads/resolve` (`lcars work review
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
`pull_request: unlabeled`, so a cap or `no-op` escalation re-applies the label
while the same blockers remain; reply on the PR to resume automatic
remediation after hitting those limits. By contrast, when the newest non-review
run settled as an agent `PARK` (for example an external prerequisite or outage
hold that needs no code reply) and `status:needs-human` is later cleared by an
authorized hand-back (via `POST /inbox/resolve`, the Console action, or
removing the label on GitHub), the observed `UnlabeledEvent` at or after that
run's settlement releases its `park` fence so automatic conflict/feedback
remediation and missing-review recovery resume on the unheld PR; if the parked
run was itself an automatic remediation or dependency-qualification round whose
head and blockers are unchanged, the releasing hand-back mints a distinct
`:unpark:` request key so repair restarts instead of deduplicating to the
parked round (while still counting toward the round cap). A completed
`mode=review` run never removes `status:needs-human` (or suppresses a pending
park label) while the task has an unresolved non-review `park`, so automated
post-review outcome delivery cannot release an agent `PARK` without a
hand-back. Before an authorized label removal is observed, the `park` outcome
itself still holds remediation while the outbox applies `status:needs-human`. When review threads
or reviews exceed one GraphQL page, remediation stops and parks only a
conflicting PR.

Every check logs one `lcars-pr-remediation` event (`trigger`, `outcome`
`remediated`/`rereviewed`/`approved`/`skipped`/`error`, bounded `reason`, repository and
number). GitHub GraphQL `errors` envelopes report `reason=graphql-error` with
GitHub's error types. Each five-minute maintenance sweep logs one
`lcars-pr-remediation-census` event: blocked PRs (merge conflict or unresolved
review threads), those with a live run or a delivery monitor that may correct
them, and
`stalled` PRs with neither and no PR or run activity for two hours, plus
`complete=false` when the census could not read everything. Homelab turns
both into `node_lcars_pr_remediation_*` gauges and alerts.
