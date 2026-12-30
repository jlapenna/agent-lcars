# Placement and execution

Part of [Agent dispatch](../lifecycle-systems.md). Per-run placement records and startup clocks.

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
A waiting `background` Pod does not close the one-Pending gate to `urgent` and
`normal` runs ([executor README](../../apps/runner-autoscaler/README.md)).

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
