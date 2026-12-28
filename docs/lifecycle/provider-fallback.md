# Provider fallback

Part of [Agent dispatch](../lifecycle-systems.md). When a run moves to another provider, and what quota evidence allows.

## Explicit provider fallback

Fallback is opt in: Work `spec.fallbackPipelines` names ordered alternatives;
reply and redispatch may override the list for one request (`[]` disables it).
Omission preserves the existing provider and label selection. New work's picker
and `lcars work create/redispatch --fallback-pipelines codex,opencode` expose the
same contract; `--fallback-pipelines none` disables an inherited list. GitHub
pull-request review runs admitted through `pr-review-routing.ts` populate
`spec.fallbackPipelines` automatically under principal `svc:github-pr-review`
([automatic PR remediation](ready-delivery.md#automatic-pr-remediation) does the same under
`svc:github-pr-remediation`). Every PR uses one reviewer order, `claude`,
`codex`, `agy`, `opencode` (`REVIEWER_ORDER` in `pr-review-routing.ts`): an
explicit `review:<pipeline>` request first, then that order without the
authoring model, then a recognized, supported authoring model last. A `codex`
PR gets `claude` with `['agy', 'opencode', 'codex']`; a human PR gets `claude`
with `['codex', 'agy', 'opencode']`. OpenCode is an opposite model for every
hosted author and follows the hosted reviewers as one serialized local lane
(#3701). An operator label admitted during a
[review pause](../code-review-qualification.md#emergency-code-review-stop)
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

A GitHub PR review moves off a full provider after `REVIEW_FULL_PROVIDER_MS`
(5 minutes from admission or the end of a deferral), for example off Codex while a
long coding run holds its only claim. The provider is full when it is at its
claim ceiling or its [code review limit](../code-review-qualification.md#emergency-code-review-stop).
The review moves only to an authorized, unattempted provider that could start
it now: one that is not cooling down, is under both limits and has no other
review waiting. Otherwise it stays, so a busy fleet never uses up its
attempts. This move needs remaining review budget, but not the budget window's
first 30 minutes to pass: the full provider explains the wait. It is recorded
as `queue-stall`, like the move below.

A GitHub PR review left unclaimed on its provider for `REVIEW_QUEUE_STALL_MS`
(30 minutes from admission or the end of a deferral) moves to an authorized,
unattempted provider (`queue-stall`), preferring one that can claim now and
otherwise one that is busy but not cooling down. It never moves to a provider
that is cooling down. When no other authorized provider is out of cooldown,
the review keeps its queue position and remaining wait budget. With a
[review budget](../code-review-qualification.md#review-budgets) configured, a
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
[code-review policy](../code-review-qualification.md#emergency-code-review-stop)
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
it is. The [hourly review budget](../code-review-qualification.md#review-budgets)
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
