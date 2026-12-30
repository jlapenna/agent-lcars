# Acknowledgement and maintenance

Part of [Agent dispatch](../lifecycle-systems.md). What the Console acknowledges, retries and reconciles.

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
4. Workflow reconciliation (`reconcileWorkflows`). The tick waits up to five
   seconds or until its overall deadline, whichever comes first.
5. Open-PR remediation sweep (`reconcileOpenPullRequestRemediations`), bounded
   to 25 seconds or the tick's 45-second deadline, whichever comes first, so
   newly enqueued `dispatch-run` entries share the single drain below.
   The job catalog refresh (`refreshRepositoryJobs`) starts just before this
   sweep and runs beside steps 5 to 7. It does not wait for the sweep, because admission
   refuses a job catalog older than ten minutes and a catalog batch starts
   only with 25 seconds left. A batch that would leave a repository with an
   enabled job unrefreshed for lack of time logs a warning.
6. One outbox drain of at most 30 entries. The reply's
   `outboxContinuationNeeded` is a count-based hint: it counts only
   dispatched, reported and failed entries, so a drain that spent claim
   slots on other outcomes (such as a handoff-summary admission) can return
   `false` with entries left. Regardless of the flag, later ticks continue
   draining eligible entries in batches of up to 30; a pending entry whose
   retry time is still in the future is skipped until that time.
7. In parallel: one queued summary Work attempt (inbox and handoff summaries),
   repository maintenance (`maintainRepositoryJobs`: job settlement and
   schedules, which run again once the job catalog refresh finishes, plus the
   claw-agent catalog refresh), the job-credential observation and, outside E2E,
   factory maintenance. Schedules
   stay behind the drain because admission drains the same outbox.

The tick sets one deadline 45 seconds after it starts, before step 1. Summary
Work, repository maintenance and factory maintenance receive that deadline, and both the
repository-agent catalog observation and the queued-run backlog observation
(`projectQueuedBacklog`), started before step 7, are raced against it. The
job-credential observation is awaited without it, so a slow Firestore read can
hold the response past 45 seconds. Separately, the production ticker gives the
whole request a 60-second HTTP timeout. The backlog observation is attached to
the reply as `queueBacklog` when it finishes in time, and the catalog
observation is attached as `repositoryAgents` only when it finishes in time, is
valid on the wire and keeps the reply within its 60 KiB budget; otherwise
either is omitted without failing maintenance. The tick waits for all enabled passes in step 7
to settle and fails if any rejects (`handleReconcile` in `apps/console/src/lib/orchestrator-routes.ts`).

Inbox Web Push delivery runs on the schedule tick instead
(`deliverInboxPush` in `apps/console/src/lib/schedule-router.ts`), after due
schedules are admitted; a delivery failure is logged and does not fail the
tick.

The hermetic Inbox journey keeps a 20-second merge-action allowance, distinct
from #2201's navigation-to-ready phone p95 contract.
