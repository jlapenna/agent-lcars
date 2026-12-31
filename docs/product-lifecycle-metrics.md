# Product lifecycle observations

This is the measurement contract and operator handoff for issue
#2200. It does not install monitoring or declare proposed SLOs achieved.
Homelab owns collection, Prometheus/Alertmanager configuration and paging.

## Read boundary

`GET /api/work/v1/metrics/lifecycle` requires an existing `work.operator`
or `work.cron` principal for the full export. The read-only observer scope
is described under Codex PR review token usage.
It returns `observedAt`, `windowSeconds: 3600`, `complete`, and Prometheus
text in `prometheus`. `work metrics` prints that text; `work metrics --json`
prints the complete response. Both are read-only and never drain, sweep,
claim, renew, dispatch, or repair a run.

For the full export, the router reads provider cooldowns separately to
calculate queue age and provider waits. The store pages through three feeds:
runs updated during the last hour, all live runs, and outstanding pending/leased/failed outbox entries. Each is read to
exhaustion in cursor pages of 1,000 documents using automatic single-field
indexes, so every metric is computed from every matching record. A store that
cannot read a feed completely reports `complete=false`; then the core run and
outbox gauges are withheld and only completeness, observation time and
read-size diagnostics are emitted for them (the independently read session-cost
and Codex review-usage series below are still appended), and the
CLI exits nonzero while its stdout still contains the incomplete-observation
signal. Errors return generic 500, not partial healthy metrics. No migration,
backfill, new index, or data write is required.

These are independently read durable feeds, not one atomic Firestore
snapshot. Records with the same run ID are deduplicated, choosing the newest
observed revision. A transition racing the queries can appear in the next
observation. Repeated HTTP exports, duplicate webhooks and idempotency
replays do not increment counts; automatic retries are distinct generations.

## Events, clocks and denominators

All exported values are **gauges**, including cumulative latency buckets.
The inclusive rolling hour is `[observedAt-3600s, observedAt]`; old live
runs and dead letters remain in stock measures. Never use `rate()` or
`increase()` on these rolling counts, sum overlapping windows, or sum
collector replicas. Choose one logical collector per fleet; retain its
job/instance labels. Only the six pipeline labels `claude`, `codex`,
`opencode`, `agy`, `pi`, `unknown` are possible. No repo, task/run/request ID, principal,
error prose, token, URL, or monetary estimate becomes a metric label.

Every metric has HELP metadata and gauge TYPE metadata. Latency uses
`latency_window_samples{upper_bound_seconds="60"}` (and 120/300/900/3600/+Inf),
`latency_window_observations`, and `latency_window_duration_seconds` instead
of reserved histogram `_bucket`/`le`/`_count`/`_sum` names. These are rolling
distributions, not Prometheus histograms; do not apply `histogram_quantile()`
directly. The admission warning compares the bounded samples with the
observation denominator. Check a live export with `promtool check metrics`.

### Issue session reuse

The full export and the shared executor use the same rolling hour of
settled GitHub and Linear issue follow-ups, grouped by the admitted pipeline.
Use the terminal event clock. Count each recorded reply, redispatch or
event admission once, including returns from a dependent agent. Manually
selected sessions contribute resume outcomes but are outside automatic
eligibility. Exclude first dispatches, standalone Work, PRs,
internal retries and fallbacks, and legacy runs without a recorded decision.

- `lcars_product_session_eligible_window{pipeline}` counts automatic
  follow-ups with compatible history, provider and access. A missing session,
  missing archive or failed telemetry read can still prevent reuse.
- `lcars_product_session_reuse_window{pipeline,outcome}` partitions resume
  requests into `confirmed` (matching activity persisted after restore and
  startup), `failed` (explicit restore failure), and `unconfirmed` (including
  a restored file alone). Fresh runs count after recorded provider startup
  as `explicit_fresh` or `automatic_fresh`. The latter also includes changes
  of provider or access, so it is not a subset of eligible follow-ups.

The maintenance tick reads at most 1,001 recent runs in the hour. Omit the
observation if more than 1,000 match, the read fails or the reply budget
would be exceeded. A complete idle observation reports zeroes. Homelab
gates dashboard queries on a fresh observation. The review-only scope is
unchanged.

All names below have prefix `lcars_product_`.

| Measurement                                                    | Exact event/clock and interpretation                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| -------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `admitted_window`, `auto_retries_window`                       | One Run identity with `createdAt` in the hour; retries additionally require durable `requestSource=auto-retry`. This is admitted generations, not received webhooks, unique tasks or launched agents.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `claims_window`                                                | Retained `queue.claimedAt` in the hour. Releasing/reclaiming a reservation erases/replaces that field; this is not an all-time claim-attempt counter.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `latency_window_*`, stage `admission_to_queue`                 | Run `createdAt` to the first durable `by=dispatch` event; included when that dispatch event is in the hour. This queue-confirmation observation excludes webhook transport delay and does not prove worker launch.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `latency_window_*`, stage `queue_to_claim`                     | First durable dispatch event to retained `claimedAt`; included when claim is in the hour. Includes cooldown, deferral and capacity waits. The record does not retain a capacity-eligible clock, so this cannot prove the proposed capacity-conditional claim SLO. A run created with a start time counts from that time when it is later.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `latency_window_*`, stage `admission_to_completed_pr_delivery` | Run `createdAt` to its trusted final complete `delivery.observedAt`, using the same finished-hour cohort and qualification as `completed_pr_delivery_window`. This is admission-to-observed-completion of a PR-delivery attempt, not GitHub merge time, artifact creation time, or universal usefulness. Every unqualified finished cohort member contributes one unknown, not a zero-duration sample. A run created with a start time counts from that time.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Latency count/sum/buckets/unknown                              | Known finite nonnegative durations contribute one sample to count/sum and cumulative buckets 60/120/300/900/3600/+Inf seconds. Missing or reversed clocks contribute to unknown, never zero latency. Quantiles are estimates over known durations only.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `settled_window`                                               | Finished/canceled/lost runs whose last event into their current terminal state is in the hour; no heartbeat `updatedAt` substitution. `terminal_clock_unknown_window` counts recently updated terminal records missing that clock.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `reported_outcome_window`                                      | Finished-window denominator, split by reported summary: pull-request, merged-deliverable, comment, review, park, no-op, report, provider-limit, provider-capacity, runner-failed, setup-failed, agent-failed, agent-timeout, no-deliverable, review-superseded, verification-failed, other/missing. `ok=true` is never called useful work; park/no-op stay separate. These are worker reports, not independent artifact verification.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `completed_pr_delivery_window`                                 | Subset of the same finished-hour Run cohort with trusted completed protected PR delivery. Each binding must identify this exact Run, contain valid head/merge identity and an admission-or-later server observation no later than the Run revision or snapshot. This counts completed PR-delivery attempts, not distinct PRs, all useful artifact kinds, or delivery observations in the hour.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `live_runs`, `oldest_queued_seconds`                           | All observed live records split into queued/claimed/unclassified; oldest queued age covers `urgent` and `normal` runs, since Run admission (`createdAt`), including pre-queue time, and excludes provider waits (including the review-budget waits counted in `provider_wait_runs`) and automatic reviews the code-review policy makes unclaimable (maintenance settles those; #4070). A run that leaves a provider wait ages from the end of the wait (its deferred retry time, the provider cooldown's recorded `expiresAt`, or the time an operator turned its agent on again), so a provider that stays unclaimed after its reset still alerts. Running state alone does not mean claimed or executing. A run created with a start time (`Run.startAt`) is a queued live run but has no queue age until that time, and ages from it.                                                                                                                                                                                                                                         |
| `oldest_queued_review_seconds`                                 | `oldest_queued_seconds` for queued reviews (`mode=review`) only, by the same age rules, so a review waiting behind coding work shows apart from the coding work itself (#4533). Zero when no review is waiting.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `oldest_queued_background_seconds`                             | The same age for `background` runs only. Homelab places their Pods with ordinary CI and the executor admits one waiting Pod at a time ([placement](lifecycle/placement.md)), so hours of waiting on a busy night are expected and are not a stuck queue.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `live_review_runs`                                             | Live runs with `mode=review` by pipeline and stage. `queued` and `unclassified` reflect queue state. Claimed runs split into `claimed` (no recorded provider start) and `provider-start-recorded` (a start was recorded, which does not prove the process is still running).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `provider_wait_runs`                                           | Queued runs in deliberate provider sleep that claims skip: reviews deferred (`queue.deferredUntil` in the future, `providerFallback.providerWait` set) because every authorized provider stopped on quota or capacity (#3300), `inbox-summary` and `handoff-summary` runs deferred because their model endpoint was unavailable ([human-needed summaries](human-needed-summaries.md)), and any queued run on a pipeline whose recorded provider cooldown (`orchestrator-provider-cooldowns`) has not yet expired (#3822). With a review budget configured, a queued review that `review_turn_wait_runs` does not count is counted here too in the first 30 minutes of a budget window, and while the budget cannot fund a claim if its provider has claimed a review in that window, or at any time while the allowance cannot be read (#4069): the waits the stall reroute leaves alone. Queued runs of a [coding agent an operator turned off](lifecycle/provider-drive.md#turning-a-coding-agent-off) count here as well. A deliberate sleep, not a stuck queue or a failure. |
| `review_turn_wait_runs`                                        | Queued reviews waiting for an active one to finish: their provider already runs two [code reviews](code-review-qualification.md), or all providers together run four. A review held only by its provider's one-task-at-a-time ceiling is not counted. Neither is one held by a deferral, a cooldown, the code-review policy, a coding agent turned off, or a spent review budget (#4443). A policy, setting or budget that cannot be read stops claims but is not known here, so those reviews can still be counted. Counted at any time in the hour, and never also in `provider_wait_runs`. `oldest_queued_seconds` treats these reviews as before: it leaves them out for the first 30 minutes of a budget window and ages them after that.                                                                                                                                                                                                                                                                                                                                   |
| `silent_loss_runs`                                             | Live, non-queued runs with lease expiry more than the five-minute maintenance interval before observation. Queued capacity waits are excluded because their execution leases do not expire. This is an overdue-recovery signal, not proof a provider is silently dead.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `outbox_entries`, `outbox_oldest_seconds`                      | Outstanding entries split by bounded kind (`dispatch-run`, `report-outcome`, `monitor-delivery`, `agent-event`, `event-resume`, `wait-for-agent`; `admit-handoff-summary`, `publish-triage`, and `publish-issue-start` are omitted from per-kind outbox gauges) and state, including old failed dead letters. Age is since entry creation over `pending`/`leased` entries only: a `failed` dead letter has no further transition and never ages the gauge; done entries are excluded.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `outbox_recorded_delivery_failures`                            | Sum of persisted `deliveryFailures` on outstanding entries, not outbox `attempts`. Claims and expired drain-lease recoveries alone contribute zero. Settlement/removal can decrease this stock gauge.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |

Completed PR delivery is read from `Run.delivery`, authored by the server's
exact-attempt handoff verifier and the delivery state machine. The worker's
`ok`, summary or PR-shaped reference cannot establish this fact. A successful
finished Run with a valid complete binding earns one sample; waiting bindings,
mismatched Run identity, missing merge identity and malformed/future/reversed
clocks remain unknown. Inconsistent park/no-op/review reports receive no credit.

The cohort clock remains the last durable finished event. A delivery completed
after its Run's settlement leaves the rolling hour does not enter this metric
through its recent `updatedAt`. It is not a complete journal of delivery events.
The admission-to-completed-PR-delivery latency uses this same cohort. Its end
clock is the retained final authorized binding observation, not a worker report,
PR timestamp or exporter read time. It includes review/check/runtime waits up to
that observation; delayed verification can therefore exceed actual merge time.
The bucket/count/sum distribution describes qualified attempts only, while its
unknown count includes all other finished cohort members. It is diagnostic:
no new SLO target or success claim follows from adding this duration.

The Work item and summary projections expose this terminal event as optional
`settledAt`, independently of the later `updatedAt` and delivery observation.
It is execution settlement, not physical retirement. Missing legacy event
clocks stay absent. Analysts must use the exact Run identity rather than
counting its provider child sessions as additional attempts.

Protected landing can already be established before execution settlement, so
the observation need not follow the finished event. Duplicate feeds/exports
credit one Run using its newest observed revision; retries remain separate Run
identities, even if they concern the same PR. No task-level success ratio or
cost-per-distinct-merge denominator is derived from this subset.

`operational_interventions_window{kind="work-api-cancel"}` counts a narrow,
positive operational-intervention fact in the same settled-hour Run cohort.
Only the authenticated `work.operator` Work API live-cancel handler stamps
`RunEvent.intervention` with this kind and its verified principal, atomically
with cancellation. The terminal event must be `by=operator`, and admission,
settlement, Run revision and snapshot clocks must be valid and ordered.
Duplicate feeds and repeated reads count one newest Run identity; retry
generations remain distinct. No caller body, worker parameter, note, username
or authentication method supplies this fact. Automated anchor closure and
provider replacement call the same cancellation primitive without this stamp
and receive no credit. Closing an already parked task settles no Run and is
outside this subset. No historical record is backfilled.

`measurement_unknown_window{measurement="operational_intervention"}` is the
settled-hour cohort minus these qualified members. Absence of a stamp is
unknown, never proof of no intervention. Invalid/missing terminal clocks retain
the separate `terminal_clock_unknown_window` diagnostic. Principal values stay
in the durable record and never become metric labels. An authorized API caller
can itself be automation: this observation does not reduce `human_touch`
unknowns, establish a human identity, deduplicate unique tasks or correlate
interventions with eventual merge. It provides one trusted producer for that
future task-level join; no human-touch rate or target is claimed.

`reply_interventions_window` counts admitted-hour Run identities whose first
pending/request event contains the typed `work-api-reply` action. Only the
authenticated `work.operator` reply handler supplies its verified principal to
the admission transaction. The event clock must exactly equal admission;
revision and snapshot clocks must be valid and ordered, and request source must
be `caller`. Raw reply params, channel, supplied principal text and initial
admission cannot manufacture the stamp. Other reply ingresses, legacy records
and automatic retries remain unknown. Replayed request keys return the original
Run without another admission; separate accepted replies count separate Run
generations, even for the same task. Provider selection inside this API reply
is included once with its newly admitted generation, not also credited as a
cancellation of the replaced generation.

`measurement_unknown_window{measurement="reply_intervention"}` is the
admitted-hour cohort minus qualified API replies. This cohort differs from the
settled-hour cancellation cohort; neither family changes `human_touch`
unknowns. No human identity, unique-task rate, successful outcome or eventual
merge follows from an authorized reply. Principal values never become labels.

`admitted_tasks_window` counts distinct canonical task identities with at least
one Run `createdAt` in the inclusive rolling-hour window. This is an admitted
attempt cohort: it includes retries and replies for older tasks, not just
first-ever task creation. One task counts once across automatic retries,
provider generations and duplicate feeds, using the newest observed revision of
each Run. It is global rather than split by pipeline, so provider switching
does not duplicate the denominator. No task identity is exported as a label.

`redispatch_interventions_window` counts admitted-hour Run identities created by
the authenticated native Work item's redispatch route. That handler stamps
`work-api-redispatch` with its verified principal on the first request/pending
event, atomically with admission. The same clock and provenance checks as reply
admissions apply. Initial creation, automatic retries, GitHub-anchor redispatch
and caller-supplied params receive no credit. A repeat while the generation is
live is refused and adds no admission; a later accepted redispatch after another
park/failure is a separate generation. The corresponding
`measurement_unknown_window{measurement="redispatch_intervention"}` is the
admitted-hour Run cohort minus qualified native redispatches. Authorized callers
can be automation, so this does not establish human identity or useful work.

`intervened_tasks_window{kind="work-api-reply"|"work-api-cancel"|"work-api-redispatch"}` counts those
cohort tasks with the corresponding qualified durable action on an admitted
Run, using the same exact event/provenance/clock checks as the Run families
above. `kind="any"` is the distinct union, not a sum: a task with multiple actions
counts once. Cancellation of a Run admitted before the hour is excluded from
this cohort even when cancellation occurs in the hour; the existing settled-hour
Run cancellation family still includes it. Actions on generations admitted before this window do not supply credit to
a newly admitted retry of the same task.

`task_intervention_unknown_window` is the admitted task denominator minus that
qualified union. A missing or invalid stamp supplies unknown history, never an
untouched or human-free classification. The positive union plus unknown equals
the distinct cohort size. This is observed API-intervention incidence, not a
human-touch rate: verified principals can be automation, other action producers
and earlier history remain incomplete, and no eventual merge join is supplied.
An incomplete bounded snapshot exports none of these task gauges. Repeated
scrapes cannot add tasks; do not apply `rate`/`increase` to these rolling gauges.

The fuller intervention join remains a product goal. These existing owners
provide the next action boundaries; none alone proves a biological human:

| Action boundary                                         | Existing durable fact and remaining join                                                                                                                                                                                                                           |
| ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Live Work API cancel (`work-router.ts`, `cancelRun`)    | This typed cancellation event now proves authorized API intervention; parked-item close only has `Task.closedAt` and still needs a typed action fact.                                                                                                              |
| Reply / provider selection (`work-reply.ts`, `request`) | Work API replies now stamp the first admission event with typed action provenance; other channels retain only opaque params. Admitted-task incidence is now deduplicated; full-history/eventual-merge joins remain absent, and automatic retries receive no stamp. |
| Explicit redispatch (`work-router.ts`, `request`)       | Native Work API redispatch now stamps typed provenance and joins the admitted task cohort. GitHub-anchor redispatch and other ingresses remain unknown; `requestSource=caller` alone cannot prove intervention.                                                    |
| GitHub label/provider/manual action owners              | Signed webhook actor/clock and provider-routing acceptance exist; accepted action provenance must survive in the task cohort without interpreting a login as human.                                                                                                |
| Runtime evidence (`work-router.ts`, `advanceDelivery`)  | Exact Run/head/merge binding retains authorized attestation principal and clock; it must join to the same task cohort, while independent content verification remains a separate fact.                                                                             |

A complete task-level rate still needs a unique admitted-task cohort across
retry/provider generations, explicit typed action coverage, eventual trusted
merge identity, and unresolved/censored outcomes. Missing action history or
unknown human identity cannot become a zero-touch task. This producer step
supplies no task-level rate, broad artifact classification, monitoring install
or SLO-attainment claim. These explicit unknowns are part of #2200's measurement
contract; the broader product goals do not become measured facts by inference.

`measurement_unknown_window` deliberately retains unavailable facts:

- `provider_start`: observations without a valid retained server spawn clock.
  Candidates are spawn clocks in the hour, plus retained claims in the hour
  whose spawn is unobserved or invalid. Missing/reversed claim clocks, invalid
  admission clocks, and spawn clocks before admission or after observation stay
  unknown. Neither a claim, Kubernetes Job, heartbeat nor
  `running` supplies a start. `provider_starts_window` counts valid retained
  `Run.queue.providerProcessStartedAt` observations in the hour, including
  starts whose claim predates that window; `claim_to_provider_start` measures
  their claim-to-observed-spawn delay. These are authenticated, identity-bound
  server observations of successful OS spawn, not authentication, model
  execution or independently verified usefulness. Release/reclaim can replace
  the retained claim; these gauges are not a complete historical event journal.

### Provider-process start report

The direct runner reports `Run.queue.providerProcessStartedAt` inside the
existing workload timeout, after bootstrap and credential restore, from
the [provider driver](lifecycle/provider-drive.md#provider-drive) of each round (never session listing, import, credential waits,
or telemetry setup). The Goose job (`runtime/goose-job.mjs`) and the Claw job
(`claw-image/claw-job.mjs`) send the same `providerProcessStarted: true`
heartbeat; their runs are counted under `pipeline="unknown"`, because the label
set is `DISPATCH_PIPELINES` plus `unknown`. After Node's OS `spawn` event succeeds for the provider
executable, the driver posts `providerProcessStarted: true` to
`POST /api/work/v1/runs/{runId}/heartbeat` using its bearer token over `curl`
stdin (no credential in `argv` or output), bounded to 5 seconds with a 6-second
kill backstop. Failed OS `exec` emits nothing, and an unfinished callback is
canceled if the workload exits first so workload lifetime and exit status stay
unchanged. On the server, the atomic `Task`+`Run` transition enforces current
claim fingerprint, active ownership, and recovery deadlines; the first accepted
timestamp wins across correction rounds and duplicate callbacks, and retries get
a fresh `Run` identity with no inherited observation.

Other `measurement_unknown_window` series:

- `verified_evidence`: denominator finished runs in the hour. The ledger has
  a reported outcome but not the artifact verifier result/version/exact
  attempt marker and its durable verification time. Parks and no-ops require
  their own verified classifications, not useful-deliverable credit.
- `useful_outcome`: finished-hour denominator minus qualified completed PR
  delivery members of that same cohort. Other artifact kinds remain unknown;
  no negative usefulness conclusion follows from a missing binding. This
  narrow completed-delivery observation does not establish semantic quality
  for every artifact. A PR-shaped ref or an agent's `merged-deliverable`
  summary is not a GitHub merge fact.
- `human_touch`: denominator terminal runs, explicitly **not** a unique-task
  rate. A real task-level rate must deduplicate task identity over an
  admission cohort, correlate immutable verified park/manual-action events
  to eventual merge, and retain unresolved/censored tasks as unknown. A
  reported park alone is only a reported handoff, not all human activity.
- `cost`: denominator finished runs. This series retains unknown Work-attempt
  billing because exact attempt-to-session invoice joins are absent. The
  separate canonical session-cost proxy below supplies reported/estimated
  session cost per known distinct merge, with explicit cohort and coverage;
  it does not claim an invoice join. Missing subscription/local-inference
  prices and unmatched sessions remain unknown, not zero-dollar claims.

Webhook-receipt admission latency, console time-to-decision, degradation
rate, phone decision reach and end-to-end traceability also remain unknown:
they need their own durable receipt/decision/render/identity joins. This PR
does not turn process-local executor launch counters into those facts.

## Session cost proxy

The same authenticated export appends `lcars_product_session_cost_*` gauges
from the canonical Costs `SessionSpend` owner. It selects sessions with recorded
activity in the rolling hour ending at `observedAt`, retains every one of them
(the session reader streams the window exhaustively), and uses existing stored
GitHub PR projections for every referenced PR (eight concurrent reads, a
five-second shared projection deadline; PRs unread by the deadline stay unknown
and make coverage partial). This is a
read-only, nontransactional snapshot. Future/invalid activity clocks are excluded
and make coverage partial.

Per pipeline the export emits `session_cost_sessions`,
`session_cost_reported_usd`, `session_cost_estimated_usd`,
`session_cost_unpriced_sessions`, `session_cost_merged_prs`,
`session_cost_unknown_prs`, `session_cost_unqualified_pr_references` and
`session_cost_per_merged_pr_proxy_usd`, plus the global
`session_cost_read_available` and `session_cost_read_complete`
(`apps/console/src/lib/lifecycle-cost-metrics.ts`).

`session_cost_reported_usd` and `session_cost_estimated_usd` remain separate.
Both are **whole cumulative session costs**, not charges incurred during that
hour or actual invoice amounts. All selected sessions contribute, including
retries, failed attempts and sessions without PRs. The denominator is distinct
repository-qualified, known-merged PRs referenced by that same selected cohort,
regardless of merge date. The canonical stored-evidence attribution rules apply;
worker claims and unqualified PR numbers never establish a merge. A PR shared
by multiple selected sessions counts once within each pipeline; pipeline PR
counts must not be summed to obtain a globally unique denominator.

Only `claude`, `codex`, `opencode`, `agy`, `pi` and `unknown` pipeline labels are
exported.
Other adapters fold into `unknown` before canonical PR deduplication. No session,
model, repository, principal, URL or error labels are exported. The existing
Costs page retains its adapter-specific grouping.

`session_cost_read_available=0` suppresses money/cohort samples when the feed
fails or aggregates are nonfinite. `session_cost_read_complete=0` marks a
degraded archive/projection read. Those gauges are independent of the
existing three-durable-feed `snapshot_complete`; cost uncertainty does not hide
live-run or dead-letter health. Unpriced sessions, unknown PR statuses and
unqualified reference counts remain explicit. The cost-per-merged-PR proxy is
omitted if no price or known merge exists; otherwise `coverage=partial` marks
any missing price, attribution or read coverage. Reported zero is distinct from
unknown pricing. Do not sum successive rolling-window gauges or treat this
proxy as actual task/run billing.

The source cost proxy retains unknown prices and attribution explicitly, as
required by #2200's measurement contract. Universal artifact verification,
human identity and exact invoice joins remain broader product goals. The
operator recording-rule/alert handoff is a source deliverable; installation
and elapsed SLO qualification remain separate Homelab operational work.

## Codex PR review token usage

The protected lifecycle export joins terminal Codex `params.mode=review`
runs in its rolling hour to ended Codex session documents by run ID. Each
physical attempt counts once. The `outcome` label distinguishes a reported
review from other terminal attempts, including retries and no-deliverable.
The join uses a bounded session read and publishes
`lcars_product_codex_review_usage_read_complete` to distinguish an incomplete
read from an empty cohort. If more than 300 attempts qualify, the exporter
skips the entire session join and sets this gauge to zero.

`lcars_product_codex_review_attempts_window` counts attempts.
`lcars_product_codex_review_usage_samples_window`,
`lcars_product_codex_review_tokens_window`, and
`lcars_product_codex_review_max_tokens_window` show the measured denominator,
sum and largest per-attempt sample by token kind. The attempt's model and
effort describe its root session, using fixed label vocabularies with
`unknown`, `other`, and `mixed` fallbacks. Child usage is included by exact
session ownership. A missing field in any joined session makes that kind
unmeasured for the attempt. Explicit provider zero counts as a measurement.
Older session documents without structured usage remain unmeasured. Session
capture failures can leave children absent from the join.

Input includes cached input, and output includes reasoning. These overlapping
categories must be plotted separately. They measure provider-reported
transcript usage and are not a subscription quota calculation. Do not apply
`rate()` to these rolling gauges.

Read the current protected signal with
`lcars work metrics | rg '^lcars_product_codex_review_'`. Compare the
attempt and sample counts before interpreting the sum or maximum. An empty
cohort with a complete read is idle. A complete read with fewer samples than
attempts shows missing telemetry or a review attempt that used no provider.

The existing Homelab observer uses its Google identity grant with
`review-metrics.reader` to read the same lifecycle endpoint. For that
read-only scope the response carries the observation time, window,
completeness, and only the bounded Codex review series. It grants no Work or
cost access. Homelab owns periodic collection, dashboards, and alerts.

The observer reads only the newest 1,001 run records and marks the window
incomplete if the returned records cannot prove it fits within the bound.

## Execution trajectories and executor exit observations

Work → Performance and its existing protected Console API include a separate
fourteen-day admission cohort. Read `listRecentRuns` to exhaustion in cursor
pages bounded below by admission-window start, then select `createdAt` in
`(from, until]`; retries are distinct Run IDs. Deduplicate newest Run revisions.
Read tasks by their exact stored IDs and join runner sessions by recorded Run
ID, retaining parent-session IDs. A child is not another attempt. Missing task,
session or parent evidence stays explicitly unknown. A failed run-page read
makes this cohort unavailable; failed telemetry leaves run totals visible with
session coverage incomplete. Page/list limits never change the denominators.
The queries are independent observations, not an atomic snapshot or an invoice.
Session telemetry is a latest-record observation, not a historical snapshot:
a document with activity newer than the Run-cohort request clock still carries
its earlier work and spend. Do not discard that document to impose the Run
admission cutoff on session activity. Preserve the existing synchronized archive
read. When the archive is unavailable, omit aggregate and per-Run session counts
and show unavailable; partial reads with warnings may retain observed counts
with explicit incompleteness.

Roles use immutable admission metadata: review mode, internal regression,
correction or summary origin, explicit report intent, or implementation mode.
Other roles stay unknown. Outcomes keep live, reported success/failure, lost,
cancellation with known spawn, cancellation with unknown start, superseded and planned draft
hold distinct. Missing spawn evidence means start unknown, not proof of a
pre-start cancellation; claim release can erase retained startup fields. Requested pipeline/model and observed session model and
resolved backend remain separate. Do not infer PR ownership from titles,
messages, transcript references, branch names or session PR links.

Join PR heads only through recorded review admission head, a Run-owned delivery
binding, or the Factory receipt's deterministic regression Work ID. Native
correction predecessor Run IDs are explicit lineage only, not proof of a PR.
A per-head Factory receipt is labelled as that head's receipt, never proof that
every joined Run published its approval. Missing exact-head or finding evidence
stays unknown. Preserve stable acceptance/finding IDs in their owning linked
receipts. Display unjoined runner-session and unpriced session counts with the
complete observed-session denominator. Session costs remain the existing cost
ledger's cumulative estimates; do not charge reused-session totals to an attempt.

`Run.executorExitObservedAt` is the first server observation of an authenticated
claiming executor's worker-exit report. It is independent of terminal settlement,
GitHub merge and delivery update clocks, and duplicate reports retain it.
Never infer or backfill it from `updatedAt`, telemetry liveness, claim retirement,
expiry or provider result. Wrong subject/runner/generation and unresolved live
credential operations retain existing refusals. A valid exit observation on a
settled Codex run records only this fact, retaining its credential-cleanup claim.
It grants no new callback, cleanup, retry or delivery authority. An executor can
also report a worker that never launched; without positive worker/provider-start
evidence the observation cannot prove an execution interval. All older records
remain unknown. Item/summary projections expose this optional observation beside
`settledAt`.

The protected lifecycle export adds `executor_exit_observed_window{pipeline}`:
within the existing terminal-hour cohort, count runs with valid ordered claim,
positive provider-start and executor-exit observations no later than export time.
This is observation coverage, not a CPU duration or precise process termination
clock. Its complement is
`measurement_unknown_window{measurement="executor_exit",pipeline}`. These are
rolling gauges; retain completeness gating and the existing fixed pipeline
vocabulary. Homelab owns actual dashboard queries and loaded alert rules; source
changes alone do not prove deployment or signal completeness.

### Executor observation collection

The existing five-minute executor maintenance reply may include `executionExits`:
`{observedAt,windowSeconds:3600,providers:[{pipeline,terminal,observed,unknown}]}`.
Use the same bounded recent-Run read as session reuse (at most 1,001 records,
with an observation only when at most 1,000 match). Read failures, truncation,
shared deadline expiry or a full 60 KiB reply budget omit the observation,
without adding queries, starting providers or failing maintenance. Deduplicate
Run IDs and use the same known terminal-hour cohort and ordered start/exit
predicate as the full lifecycle export. Each of the six existing pipeline
labels appears once; `observed + unknown = terminal` and the total terminal
cohort is at most 1,000. Unknown observations are measurement gaps, not failures.

The native executor validates the optional field independently: a malformed
observation never fails the maintenance reply or invents an idle zero. It
atomically replaces one in-memory observation and clears it on read failure;
no persistent store, new schedule or credential is added. Expose protected
`lcars_executor_exit_read_available` and
`lcars_executor_exit_observed_timestamp_seconds`, plus
`lcars_product_executor_exit_candidates_window{pipeline}`,
`lcars_product_executor_exit_observed_window{pipeline}` and
`lcars_product_measurement_unknown_window{pipeline,measurement="executor_exit"}`.
The full lifecycle export includes the same candidates denominator. These are
rolling gauges, never counters or invoice/CPU measurements. Collector timestamp
freshness is independent of exit-receipt completeness; complete idle is zero,
while unavailable or stale reads cannot establish zero attempts or exits.

Homelab consumes this existing executor scrape in Runner fleet (ARC), gates
panels on a valid observation less than fifteen minutes old, and alerts only
on missing/stale collection after the producer series has appeared. It must
not alert on unknown legacy exit measurements or an empty terminal cohort.
Verify deployed queries, loaded rules and actual passive samples after the
owning Console and executor publication paths complete.
