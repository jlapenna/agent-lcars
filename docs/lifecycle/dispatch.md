# Dispatch

Part of [Agent dispatch](../lifecycle-systems.md). How Work is admitted, starts, and is handed between providers.

## Dispatch contract

1. A webhook request creates a task-scoped run only when no live run exists.
   Duplicate or concurrent requests are refused rather than queued.
2. The orchestrator records the decision atomically and enqueues a
   `dispatch-run` outbox entry. The outbox writes the run to QueueExecutor's
   claimable queue state; it does not dispatch a GitHub Actions workflow.
   A run created with a [start time](../../libs/work/README.md#start-time) is
   written with `queue.deferredUntil` set to it, so claims, provider reroutes
   and queue-age alerts leave the run alone until then.
3. The QueueExecutor claims that identity, runs the direct-runner bootstrap,
   then reports completion through the Work API run-token route.
4. A successful worker run must satisfy the native deliverable verifier: an artifact
   contains its exact `<!-- attempt-claim:<attempt-id> -->` marker.
5. A lease is renewed while the run is live. When a worker terminates
   without reporting, the QueueExecutor reports the exit and the run is
   settled `lost` at once; reconciliation settles expired leases as the
   backstop. A model call Console makes itself has a
   [shorter lease](../human-needed-summaries.md) bounded by its call cap. Claims that never deliver a first heartbeat have a separate
   fifteen-minute startup deadline (normally settled within twenty minutes
   by the five-minute maintenance tick), followed by the same bounded retry.
   Normal executor recovery retires the exact settled claim's original Job
   with guarded foreground deletion; admission waits for its owned Pods to
   drain. Expiry alone is not deletion authority. Both perform bounded retry,
   and a claimed worker that reports `runner-failed` before its provider
   process starts (excluding session-restore failures, superseded reviews and
   missing dispatched review heads) shares that same bounded `retry:<runId>`
   budget; an exhausted retry budget leaves the task settled for manual action.

The five default issue agents use the coding pipelines. Custom
[GitHub issue agent profiles](../repository-agents.md#github-issue-agent-profiles)
use native repository-agent admission and report completion. They share the
issue label conflict check with implementation, then use their own Work
identity and the existing revision and queue rules.

## Claim order

A free slot finishes open pull requests before it starts new work. Among the
queued runs a provider can take now, the QueueExecutor's claim picks from the
first group that has one:

1. **Code reviews**, within their
   [limits](../code-review-qualification.md#emergency-code-review-stop): two at
   a time on a provider and four in all.
2. **Work on an open pull request**: remediation, dependency qualification, an
   agent label, a reply from GitHub or the Console, or a retry on the pull
   request. Admission marks these runs `params.pullRequestWork: 'true'`, and
   their automatic retries, fallbacks and dependency resumes keep the mark.
3. **Everything else**: new implementation, recipes, summaries and background
   jobs.

Most reviews take two or three minutes and a coding run can take twenty, so a
review that starts first costs new work little, while one that waits holds a
finished pull request. The order only picks the next run: it never stops a
running one. Reviews can hold at most four of the executor's five slots, so
one is always left for the other groups.

Inside a group the provider with the fewest runs in progress goes first, then
the longest wait. That provider's `urgent`, `normal` and `background` runs
take turns 4:2:1. Urgent new work therefore still waits for reviews and pull
request work.

## Pi coding agent

Select `pi` explicitly for Work, including as an ordered fallback. Pi uses
the native coding run contract and the existing Homelab LiteLLM default
route. Both clients share one live inference slot, even when only one is
granted to an executor. Pi does not change automatic reviewer order or the default pipeline.
The direct runner uses a pinned Pi CLI in print mode, or in RPC mode when
[driven](provider-drive.md#provider-drive), a run-local session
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

A sole default coding label replacement from the Console administrator allowlist uses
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
report OS process spawn: the [provider driver](provider-drive.md#provider-drive) owns that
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

## Workflow dependencies

[Work workflows](../workflows.md) joins multiple native items. The parent advances on child state changes and maintenance, separately from event-resume and single-investigator waits.
