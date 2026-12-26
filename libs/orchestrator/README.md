# @agent-lcars/orchestrator

A durable **per-task mutex with an audit trail** for agent dispatch. See
[`docs/lifecycle-systems.md`](../../docs/lifecycle-systems.md) for how this
fits into the rest of the fleet.

## Purpose

A task is a GitHub issue or PR someone wants worked. A run is one execution
of it. The one invariant the orchestrator owns is that a task never has two
live runs at once — a request while a run is live is refused (or, for a
retried delivery of the same request, returns the existing run). It takes no
view of what a run produced: results are
recorded verbatim and judging them belongs to the task, not the
orchestrator. A task may be worked any number of times, sequentially. See
`src/model.ts`'s own header comment for the full statement of scope.

## Anchors

A task is identified by an anchor: a GitHub issue or pull request
(`{ repo, issue }`, key `owner/name#123`) or a native work item
(`{ workId }`, key `work:<ulid>`). The two are discriminated by which key
is present; nothing persisted changed shape when the second anchor was
added. A native task carries an opaque, bounded `work` payload written by
the request that creates it and never read by the orchestrator, plus an
orchestrator-owned `closedAt` set by `closeTask` — a closed task refuses
further requests (`task-closed`).

## Lifecycle storage

- **`Task`** — the mutex itself. `activeRunId` is set iff a run is live;
  `runCount` mints the next run's ID; `consecutiveLost` drives the
  auto-retry budget (see Leases, below).
- **`Run`** — one execution's full lifecycle: `pending` (decided, dispatch
  not yet confirmed) → `running` (dispatch confirmed or first report
  received) → a terminal state (`finished`, `canceled`, or `lost`). Every
  transition is appended to `events`, so a run's history is fully
  reconstructable from the document itself.
- **`OutboxEntry`** — effects that must survive the transaction that decided
  them (`dispatch-run`, `report-outcome`, `monitor-delivery`,
  `admit-handoff-summary`, `publish-triage`, `publish-issue-start`,
  `agent-event`, `event-resume`, `wait-for-agent`). A decision and its side
  effect are never committed in one step; a separate drain worker
  transactionally leases and delivers pending entries. A unique claim id fences
  completion or release, while an expired lease makes a crashed attempt
  retryable. See `apps/console/src/lib/orchestrator-dispatch.ts` for the real
  drain (QueueExecutor queue admission + issue comments and channel webhooks).

## Run issue snapshots

A run stores display fields and the SHA-256 reference to its admitted tracker
issue. Admission creates the snapshot in the same transaction as the run.
Automatic retries reuse that reference. The task keeps its current tracker
metadata. Dispatch briefs and individual Work details read the admitted body
from the snapshot.

## Backfill the internal-work kind

`origin.internal` names the kind of internal work
([Work origin](../work/README.md#work-origin)). Items admitted while the
marker was a plain `true` still store `true`. The backfill replaces it with
the kind, which it reads from what identified the item then: a summary
pipeline, the triage principal, or the follow-up's title.

After the kind-aware Console is deployed, run the tool with Application
Default Credentials for the target project. The first command scans without
writing. The second rewrites `origin.internal` on each candidate in its own
transaction and advances the task's revision.

```bash
pnpm exec tsx tools/backfill-internal-work.mts --project <project-id> --database <database-id>
pnpm exec tsx tools/backfill-internal-work.mts --project <project-id> --database <database-id> --apply
```

The tool prints JSON progress after every page, with the candidates counted
by kind on a scan. `unclassified` counts items that store `true` and match no kind; it
must be zero before anything is applied. On interruption, repeat the command
or use `--start-after '<nextCursor>'` with the last printed cursor. A scan
from the beginning with zero candidates verifies that the backfill is
complete. Then stop accepting `true`, and remove this tool and this section.
Do not run it before the deployment: an older Console rejects a kind when it
reads a stored item.

## The decision layer

### Priority within provider-fair claims

`Run.priority` is `urgent`, `normal`, or `background`. Missing historical
values decode as `normal`; new runs validate and persist the selected value.
The per-task mutex, provider cooldowns, and server-owned Codex/OpenCode live
claim ceilings apply to every priority.

Claim selection first chooses the provider with the least live claimed
occupancy, then its oldest eligible queue head (regardless of priority) to
break occupancy ties.
Inside that provider, successful atomic claim reservations follow the durable
cycle `urgent, urgent, normal, urgent, urgent, normal, background`. Empty
classes are skipped, and each class remains FIFO by creation time and run ID.
With all classes continuously eligible this gives 4:2:1 service. With only
normal work it preserves historical FIFO.

A continuously eligible background **head** receives service within seven
successful reservations for its provider, even under sustained urgent demand.
An item with `k` older eligible background items has a bound of `7 × (k + 1)`
provider reservations. This is not a wall-clock launch deadline: capacity,
provider cooldowns, deferred lifecycle checks, and previously claimed work
can delay service. A reservation later released by a lifecycle check still
consumes its turn; the bound measures reservations, not worker launches.

Every claim shares the provider's durable turn. Firestore commits the selected
Run claim and the `<prefix>priority-positions` cursor together. Queue waits do
not consume another turn. Missing cursor documents start
at the first turn; malformed cursors fail closed. Empty or cooling polls
do not advance it. The cursor survives process restart and does not reset
when work completes. No index, historical backfill, or operator data write is
required. Coordinate the server rollout: older strict Run/WorkSpec decoders
reject records carrying the new field, and older claim selection ignores the
cursor. New decoders accept historical records; this is not forward
compatibility with older decoders or a safe mixed-version/rollback guarantee.

Work creation and schedules accept priority through the same authorized
intake. Replies inherit the newest run's priority (falling back to the stored
spec, then normal); redispatch uses the immutable stored spec; automatic
loss retries copy the lost run's priority. Priority is not a new capability
grant and cannot be used to override provider/repository authorization.
Fresh provider-fallback successors also retain the previous run's priority,
including reroutes caused by another task's provider cooldown.

`src/decide.ts` is pure: given current state and one input (for example
`requestRun`, `requestRevisionRun`, `confirmDispatch`, `observeStartupPlacement`,
`observePlacement`, `renewLease`, `reportResult`, `cancelRun`, `expireLease`,
`executorExited`, `closeTask`, `updateTaskWork`, `queueEventResume` and
`admitEventResume`; the exports of `decide.ts` are the complete list),
it produces the next state and any outbox effects — no I/O, no clock reads,
no randomness. Every function returns either a `Decision` or a `Refusal`; a
refusal is a normal outcome, not an error — "this task is already being
worked" is the orchestrator doing its one job. `src/orchestrator.ts`'s
`Orchestrator` class is the only place I/O and time meet that pure layer:
read → decide → apply, with one retry on a lost compare-and-set.

## Leases, loss, and bounded auto-retry

A QueueExecutor claim records `queue.startDeadlineAt`, fifteen minutes after
`claimedAt`, separately from the two-hour execution lease. A placement-aware
executor's observations move that deadline: `observeStartupPlacement` renews it
while the Job waits for placement, capped at claim + `RUN_PLACEMENT_WAIT_MAX_MS`
(one hour), and restarts a fresh fifteen-minute bootstrap clock once the Job is
placed. A capacity wait requeues the run without charging the lost-run budget,
bounded by `MAX_PLACEMENT_WAITS` (6) per streak. Callers that do not send
placement observations keep the claim-time fifteen-minute window, which must
cover placement, image pull, bootstrap and the first heartbeat.
[`docs/lifecycle-systems.md`](../../docs/lifecycle-systems.md#queue-placement-and-startup-clocks)
owns the full placement contract. The first accepted heartbeat records
`queue.firstHeartbeatAt`; later heartbeats renew the ordinary execution lease
without moving the startup deadline. A short worker may complete before its
first heartbeat, provided it reports before the startup deadline.

A follow-up can record an optional `sessionDecision` with its scope (issue,
pull request or standalone work) and the bounded reason for resuming or starting fresh.
It is admission evidence, independent of the worker parameters and restore
result. Use the issue decisions for [reuse metrics](../../docs/product-lifecycle-metrics.md#issue-session-reuse).

A run with both resume parameters can record one `queue.sessionRestore`
observation on a token-authenticated heartbeat. Keep its status and server
time with the claim, independently of the provider process start time.
A completion may preserve the matching session activity time as
`queue.sessionRestore.resumedAt` after restoration and provider startup.
Releasing the claim clears its observations.

A claimed run with no heartbeat becomes eligible for loss settlement at that
deadline, and the five-minute maintenance tick settles it with the existing
atomic deterministic retry. A maintenance outage delays settlement, but token
routes and decisions reject late first heartbeats and completions immediately
at the deadline, even before the sweep. The executor's startup recovery checks
that same token fence before unsuspending a Job. Queued capacity/cooldown or
lifecycle-read waits never consume this window: release removes claim
bookkeeping and reclaim grants a new window. Older persisted claims without
`startDeadlineAt` retain lease-only recovery; no data migration is required.

Run-token heartbeat and completion routes pass the authenticated
`queue.tokenHash` fingerprint into `Orchestrator.renew`/`report`. Their pure
decisions compare that fingerprint and deadline against the current Run
inside the existing Task+Run transaction. Same-run release/reclaim therefore
invalidates an earlier callback, even with the same runner and timestamp.
Internal server operations omit this optional fingerprint and retain their
existing authority. Refused stale callbacks do not drain outbox effects or
release a newer Codex credential lease; a matching claim already proved
terminal in that transaction may release its own lease without draining again.

A live run must renew its lease (2 hours, or `MODEL_CALL_LEASE_MS` when
`console-model-call` holds the claim) or be presumed `lost` —
`expireLease` is the only judgement the orchestrator makes about execution,
and its only meaning is that the task's lock is released so it isn't wedged
forever. `Orchestrator.sweepExpired()` (driven by a scheduled reconcile call,
not by this library) settles every expired run, then immediately requests a
fresh run for each task that hasn't gone `lost` more than `maxAutoRetries(run)`
times in a row since its last `finished`/`canceled` settlement (ordinary runs
get `MAX_AUTO_RETRIES` (2); effectful pipelines and `retry: terminal` source
revisions get 0; a repository job's `params.maxAttempts` of 1 or 2 means 0 or 1
retries), using a
deterministic `retry:<lostRunId>` request ID. Loss settlement, retry creation,
and both outbox entries commit atomically; a crash commits all or none, and a
repeated or concurrent sweep cannot create a duplicate. Past that budget the
task is left parked for a manual request. Lost records written by older builds
without a successor remain parked and require a manual request; no migration
can safely infer whether their missing retry already launched externally.

A source-revision round's failed attempt (`finished` with `ok: false`) is
replayed the same way, in the transaction that settles it, as
`retry:<runId>`, up to `MAX_AUTO_RETRIES` replays. Effectful runs are never
replayed, and neither is an attempt whose summary is in
`TERMINAL_FAILURE_SUMMARIES` (`setup-failed`): the runtime reports it only for
a failure its pinned input decides, so the round settles failed at once. The
rule is fleet-wide; any runtime that reports `setup-failed` is settled once.
A claw round's `provider-capacity` attempt is not replayed either
(`isClawCapacityStop`): its model backend did not answer, and the capacity hold
it opened gates the lane until a later round finds the backend answering.

## The store contract

`src/store.ts`'s `OrchestratorStore` interface is the durability boundary:
one method per question the decision layer asks, one `apply` to commit a
decision atomically, keyed on the task's revision so two racing writers
cannot both take the lock (`StoreConflict`). `src/store-contract.ts` defines
one behavioral test suite against that interface; `src/store-contract.spec.ts`
runs it against both implementations:

- **`MemoryStore`** (`src/memory-store.ts`) — the reference implementation
  and the default test double. In-process, no I/O.
- **`FirestoreStore`** (`src/firestore-store.ts`) — the real backend.
  Collections default to
  `orchestrator-{tasks,runs,issue-snapshots,outbox,work-sources,request-bindings,github-anchors,issue-sources,provider-cooldowns,provider-credential-windows,priority-positions,review-budget}`
  (configurable prefix, used by tests to avoid collisions in a shared
  emulator). Tasks store `paused-approvals` (each with a `refused-labels`
  subcollection) and `source-revisions` subcollections; runs store overflow `message-chunks` and
  `evidence` subcollections. `FirestoreScheduleStore`
  (`src/firestore-schedule-store.ts`) uses `orchestrator-schedules`.

Accepted GitHub anchor projection writes also retain a Firestore commit
watermark, `streamChangedAt`, including when the projection is removed. The
console's bounded change feed orders by this field rather than GitHub's source
update time, so a late delivery or removal of an old anchor still invalidates an
open dashboard. It is datastore notification metadata, outside the domain
projection schema; existing documents need no backfill because each newly
accepted write enters the feed. Stream health and refresh/cache authorization
belong to `apps/console/src/lib/dashboard-stream.ts` and the console route/action.

Explicit quota (`provider-limit`) and capacity (`provider-capacity`) failures
also record a provider admission hold in `orchestrator-provider-cooldowns`,
atomically with the failed run. Claims read that hold inside their selection
transaction. Only runs classified as `provider-limit` or `provider-capacity`
open a cooldown (unclassified failures never do). For `provider-limit`, a
recognized Claude UTC reset, a runner-captured Codex CLI `(UTC)` reset, or an
Antigravity (`agy`) relative `Resets in ...` duration within seven days
supplies the deadline; otherwise (including `provider-capacity`, when only the
assistant's final message mentions a Codex limit, or when reset text is
zone-less or unparseable) the provider is eligible for another probe after 15
minutes. A `provider-capacity` stop observed after the provider's previous
capacity hold expired (and within six hours of it) doubles that hold, up to six
hours (`escalateCapacityHold`), so an unreachable model backend is re-probed
by fewer and fewer runs until it answers again. A successful run of that
provider deletes its expired capacity hold in the same transaction
(`endCapacityStreak`), including one nested under a probeable quota hold, whose
quota hold is kept only while it is live, so the next capacity stop starts
again at 15 minutes.
Each record identifies its source run and observation/deadline timestamps.
Queued tasks retain their requested provider and do not consume execution
leases or lost-run retries while held. Other granted providers remain eligible.
This does not reroute work, rewrite historical outcomes, or count held work as
successful. Holds are created by new reports and expire automatically.

The `FirestoreStore` half of the contract suite only runs when
`FIRESTORE_EMULATOR_HOST` is set; otherwise it's skipped so the suite still
passes hermetically. Against the repo's Firestore emulator
(`firebase.json`, port 4002):

```sh
FIRESTORE_EMULATOR_HOST=localhost:4002 npx vitest run --project '@agent-lcars/orchestrator'
```

## What this deliberately does not do

- **Adjudicate results.** `RunResult` (`ok`, `summary`, `ref`) is recorded
  verbatim from whatever the caller reports. Explicit quota failures affect
  provider admission as described above; they do not change the recorded
  outcome or establish a human handoff.
- **Queue requests.** A request against a busy task is refused; callers
  explicitly retry once the live run settles.
- **Guarantee exactly-once dispatch or delivery.** The invariant is mutual
  exclusion — at most one live run per task and at most one drain owning an
  outbox delivery lease — not exactly-once execution. A lost run's work may
  have partially landed; likewise, a process can still crash after GitHub
  accepted a request but before the outbox entry was confirmed. Lease recovery
  retries that ambiguous delivery, which can mean an outcome comment or webhook
  delivery is attempted more than once across crashed attempts.
- **Provide multi-tenant or cross-repository authority.** One task is keyed
  by `(repo, issue)`; there is no tenant concept above that. The consumer
  repos' formerly separate dispatch loops have since migrated onto this
  orchestrator (#1198, #1200).
