# LCARS Protocol — Situational Reference

Background for [`lcars-protocol.md`](lcars-protocol.md): how dispatch,
reconciliation, and the session-resume story actually work. None of it is
something a dispatched agent acts on directly, which is why it is not in the
file every dispatch reads before it can do anything (agent-lcars#1210). Read
it when you are changing this machinery, or when the summary genuinely is not
enough.

## Dispatch: how a run gets started

- **Dispatch (current, #1015):** a webhook delivery is interpreted by
  `apps/console/src/lib/orchestrator-ingest.ts`'s `interpretDelivery`, pure
  and stateless: an `issues`/`pull_request` `labeled` event whose label is
  an `agent:*` pipeline label requests mode `implement`
  (issue or PR); a non-draft `pull_request` `opened` / `ready_for_review` /
  `synchronize` / `reopened` event (except from a fork or an excluded
  dependency bot), a `review` or `review:*` label on a PR, or a `/review` PR comment by an
  `OWNER` or `MEMBER` requests mode `review`, routed by
  `apps/console/src/lib/pr-review-routing.ts` to an opposite model with quota
  `fallbackPipelines` (the authoring model last) under principal
  `svc:github-pr-review`. Automatic conflict and review-feedback remediation
  (`apps/console/src/lib/pr-remediation.ts`) admits `implement` runs with the
  same quota fallback under `svc:github-pr-remediation`. Label routing validates the full
  delivered anchor label snapshot against the canonical pipeline registry;
  multiple choices within the triggering namespace produce an actionable
  `routing-label-conflict` refusal before admission. Missing/inconsistent
  snapshots fail closed. Implement and review namespaces are independent;
  one label in each is not ambiguous. Maintainers resolve intent explicitly
  under [the label contract](../../../../docs/github-label-contract.md#resolving-ambiguous-routing-intent);
  the console never rewrites routing labels or removes bot assignment.
  What actually prevents two runs is `libs/orchestrator`'s per-task mutex:
  a request while a run is already live is refused (`task-busy`); a retried
  delivery (same GitHub delivery ID) maps back to the run it already
  created instead of starting a second one (`duplicate-request`). Your
  attempt identity, `$ATTEMPT_ID`, is `g<generation>:<intentId>`, where
  `intentId` is the immutable orchestrator run ID
  (`<repo>#<issue>/r<generation>` for a GitHub anchor). The outbox drain
  puts the run into QueueExecutor's claimable queue; it does not dispatch a
  provider GitHub Actions workflow. QueueExecutor claims the run and starts
  the direct-runner bootstrap with its authenticated dispatch brief. The Work
  API validates the worker's `LCARS_RUN_TOKEN` and claim identity separately
  from the public attempt identity; an attempt ID or artifact marker is not
  authentication. Completion uses the Work API run-token route and the native
  deliverable verifier requires the exact
  `<!-- attempt-claim:<attempt-id> -->` marker on the artifact.
- **Native work items:** an item with no GitHub issue or PR anchor enters
  through `PUT /api/work/v1/items/{id}` and is minted as a
  `work:<ulid>/r<n>` run. It uses the same QueueExecutor queue/claim,
  authenticated brief, and run-token completion path. The brief identifies a
  Work anchor rather than a GitHub issue; a PR references it as
  `Work: work:<id>`. A PARK or NO-OP has no issue thread: the worker writes
  exactly two lines to `NATIVE_WORK_OUTCOME_FILE`, the matching
  `<!-- agent-result:v1:park:<attempt-id> -->` (or `no-op`) result marker
  followed by `<!-- attempt-claim:<attempt-id> -->`. The native verifier
  binds that outcome to the exact attempt, rather than inferring completion
  from an issue number or worker exit alone.

## `agent:*` vs `review:*` — which label means which mode

> What to actually do in each mode is in
> the shared agent protocol's "Dispatch mode" table. This
> section is only how a label becomes a mode.

Tagging an **issue** with an `agent:*` pipeline label dispatches `mode: implement`. Tagging a **pull request** with the same
`agent:*` label dispatches `mode: implement` too (#567). A pull request
opened as non-draft, marked `ready_for_review`, pushed to or reopened (the same
in every repository), commented with `/review` by an
`OWNER` or `MEMBER`, or tagged with `review` or `review:*` dispatches
`mode: review` (#565/#568, revised by #567 and unified under cross-model
routing in `pr-review-routing.ts`, which selects an opposite model and wires
quota `fallbackPipelines`). The two label families are independent: a PR
may carry `agent:*`, `review:*`, both, or neither, and each drives its own
dispatch mode when applied (`libs/dispatch-contracts/src/pipelines.ts`'s
`AGENT_LABELS`/`REVIEW_LABELS`). `review` and `review:*` are not recognized on
a plain issue — there is no diff to review.

#815 is why the gate no longer accepts a bare review, or a bare push to the
anchor PR, from your bot login on its own: both were inference clauses that
could not tell your run's work from an unrelated bot touch in the same
window.

`tools/configure-github-app-webhook.mjs` lists the events the GitHub App needs.
`orchestrator-ingest.ts` acts on `labeled` for both label families (#565), on
the non-draft `pull_request` events above for automatic cross-model review, and on `issue_comment`'s `created` action for reply and
`/review` commands. An
`issues` or `pull_request` `closed` action also retires a queued, unclaimed
`mode: implement` run for that anchor, or a review of a recorded head (#1937).
The transition is transactional with queue claiming and fenced by the anchor's
current GitHub update time, so claimed workers and a newer post-reopen
generation survive a racing or delayed close delivery. Tagged replies remain
usable on closed anchors; labels and PR events there are ignored. `unlabeled`,
an issue's `reopened`, and other actions are otherwise received but ignored
(`ignore('unhandled-action')` / `ignore('unhandled-event')`). The native
outcome verifier keeps the deliverable contract aligned for every mode
regardless of how the run was requested.

A close webhook that is dropped needs no sweep. The QueueExecutor claim route
checks GitHub's current lifecycle state after reserving a queued
implementation run but before returning its token, so a closed anchor's work
is canceled at the one moment it could start a worker. The lifecycle read has
one four-second deadline covering token minting and HTTP. If it cannot prove
the anchor's state, claim atomically returns the run to `queued` under the
exact claimant and token identity; uncertain data neither launches nor
discards implementation work.

## Reconciliation and lease recovery

There is no ledger to reconcile today. The runner autoscaler's five-minute
maintenance ticker calls `/api/work/v1/maintenance/tick` using its existing
`work.cron` service identity; it is the only maintenance clock. Its
passes, including the open-PR remediation sweep that reads GitHub, are in
`handleReconcile` (`apps/console/src/lib/orchestrator-routes.ts`). For runs:

- **Capacity waits stay queued.** The singleton QueueExecutor reserves local
  host capacity before requesting a claim. A full fleet produces the bounded
  `capacity_wait` poll outcome without claiming work. Queued runs do not expire
  or consume execution retries; claiming atomically starts a fresh two-hour
  execution lease. While the claimed Job waits for a node, its startup deadline
  renews for up to an hour. Otherwise a failed launch after claiming uses a fifteen-minute
  first-heartbeat deadline, because the launch may have had side effects.
  The first accepted heartbeat switches recovery to the ordinary renewable
  execution lease. Process-local reservations do not coordinate separately
  running executor generations.
- **Executor-reported exit, then lease expiry.** A worker that fails on
  its own reports `runner-failed` through its run token. One that dies
  without reporting (OOM, eviction, node loss, the Job deadline) is seen by
  the QueueExecutor: its Job inventory read hands every terminated queue Job
  to `POST /runs/{runId}/exit`, and a run still live at that point is
  settled `lost` immediately (`decide.ts`'s `executorExited`, event
  `by: executor`). Only the principal that claimed the run, reporting the
  runner name and original SHA-256 claim fingerprint recorded on the Job,
  may do this. The existing Task+Run transaction checks that exact claim;
  a same-principal/same-runner replacement claim still rejects the old Job
  with403 before settlement or lease cleanup. Missing-fingerprint legacy
  reports can only observe terminal runs; live claims retain deadline recovery.
  Runs that already reported are left unchanged, so the executor reports
  every exit, deduplicated by run and original fingerprint. The 2-hour lease (`decide.ts`'s
  `RUN_LEASE_MS`), extended by dispatch, claim, or renewal, remains the
  backstop for what the executor cannot see after a first heartbeat.
  Claimed runs without a heartbeat instead expire at their startup deadline;
  the five-minute maintenance tick settles them. Token routes fence late bootstrap and
  callbacks at that deadline even before settlement. When either deadline
  is past due, maintenance marks the run `lost` and releases its task's mutex.
  There is nothing for you to hand-repair here; you do not need to
  reconstruct or edit any state.
- **Bounded, automatic retry.** Immediately after marking a run `lost`,
  either path requests a fresh run for the same task with the same
  pipeline/params until the budget from `maxAutoRetries`
  (`libs/orchestrator/src/decide.ts`) is spent: two for ordinary runs, none for
  effectful ones, or `maxAttempts - 1` for a repository job. A run that never
  got a node is requeued without spending that budget for the first
  `MAX_PLACEMENT_WAITS` waits; later ones spend it like any loss. An effectful
  run with no budget is never replayed. Once it is spent, the task is left parked
  (`status:needs-human`, via the outcome comment the outbox drain posts).
  A manual reply/label request still works on a parked task at any time —
  it is not blocked by the exhausted auto-retry budget, only unattempted by
  the sweep itself.
- **The outbox drain also retries stuck deliveries.** A `dispatch-run` or
  `report-outcome` entry is transactionally leased to one drain at a time.
  An explicit GitHub-call failure (rate limit, transient 5xx) releases it to
  `pending`; a crashed drain's lease expires after five minutes. Either path
  makes the entry eligible for the next drain — dispatch or completion, or
  this scheduled sweep, whichever runs next. This is why an outcome comment
  can appear on the issue noticeably after your run actually finished.

None of this involves a ledger comment, a `generation` counter, or a
Firestore authority lease on a shared document that a headless agent could
inspect or contend with directly — `libs/orchestrator/README.md` is the
whole contract if you need more than this summary.

## Operator-side session archive recovery

This section describes the one supported operator-side recovery mechanism:
recover a completed run from its durable archive.

`fleet-claude-agent-session` (packages/fleet-tools) is Claude-specific,
archive-only recovery. Use:

```sh
fleet-claude-agent-session resume-archive <gs://.../<session-id>.jsonl|run-id>
```

The tool accepts either an exact archived transcript URI or one QueueExecutor
run ID (for example, `work:<ulid>/r1` or `octo/example#42/r1`). It resolves a
single archive, downloads it into the current checkout's
`~/.claude/projects/` directory, and prints the matching local
`claude --resume` command. It never discovers a live runner, uses runner OAuth
credentials, or reaches into an ephemeral container; the archive is the only
supported session-recovery boundary.

Do not post the retired `fleet-claude-agent-session resume <id>` command or
describe a live JIT resume path.

For other pipelines, state the actual archive behavior without inventing a
workstation resume command:

- **Codex:** its completed run transcript is archived raw to GCS and is
  resumable across work-item rounds via reply, but no workstation
  archive-resume CLI exists today.
- **OpenCode:** the full runner export serves both the Console timeline
  (`transcriptGcsUri`) and work-item replies (`resumeGcsUri`). Older sessions
  can have separate objects. A metadata-only fallback has no resume capability.
  No workstation archive-resume CLI exists today.
- **Antigravity (`agy`):** its completed trajectory (`transcript.jsonl`) is
  archived to GCS (`runs/<run-id>/antigravity/<session-id>.jsonl`) and
  rendered in the Console timeline; no workstation archive-resume CLI exists
  today.
