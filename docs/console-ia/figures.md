# Figures

Part of [Console information architecture](../console-information-architecture.md). Where each count and figure is computed and shown.

## Figures

Maintainers see queue depth and merges in both workspaces. Diagnostics adds
runner availability and tokens. The table gives the full Diagnostics order.
Each workspace shows its own destination counts. They are fleet-wide: no page filter narrows them. They
refresh every 30 seconds, and a figure that could not be read shows `—`,
never 0. The frame never shows a figure it can no longer vouch for:

- Every frame figure, the destination counts included, shows `—` once it
  is older than one refresh period plus the 10 seconds a due refresh gets to
  answer, so refreshes that keep failing (a lapsed session, a network
  failure) or hang never leave a frozen number. The next refresh that
  answers restores them. The signed-in identity is not a figure and stays.
- CI runners online also shows `—` past its runner producers' own deadline,
  which the readouts carry, even while refreshes succeed; a figure without a
  deadline shows `—`.

| Figure                       | Definition                                                                                                                              | Frame location                   |
| ---------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------- |
| CI runners online / capacity | ARC runner pods online over every ARC runner pod (the lanes' registered runners and configured maximum before the inventory lists pods) | Rail block 1, strip "CI runners" |
| Queue depth                  | Admitted runs not yet running: queued + claimed, from the authoritative live-run read                                                   | Rail block 2, strip "queue"      |
| Tokens · 24h sessions        | Lifetime tokens of sessions active in the last 24 hours; `+` when the archive hit its session cap                                       | Rail block 3, strip "tokens 24h" |
| Merged · 24h                 | Pull requests merged in the last 24 hours across the watched repositories                                                               | Rail block 4, strip "merged 24h" |
| Live runs                    | Every live run, queued or running                                                                                                       | Bridge destination pill          |
| Decisions waiting            | Decisions in the Inbox notification snapshot; `—` while that snapshot is degraded                                                       | Inbox destination pill           |

A page body does not redraw one of these with the same definition and scope.
Each body figure that resembles one is listed here with what was done:

| Body figure                                                     | Decision                                                                                                                                                                       |
| --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Bridge Shuttlebay summary, runners online / capacity            | Removed: the rail's runner figure, same source, scope and `—`. The summary now counts **ARC runners running a job** (below).                                                   |
| Costs readout "Runners online"                                  | Removed: the rail's runner figure. Its 30-minute history moved to Shuttlebay's Runner fleet panel.                                                                             |
| Costs readout "Busy"                                            | Moved to Shuttlebay's Runner fleet panel (Shuttlebay owns capacity), with its utilisation, idle count and 30-minute history.                                                   |
| Costs readout "Queue depth"                                     | Moved to Bridge's Active dispatches panel: its figure followed Costs' repository, which the frame cannot.                                                                      |
| Costs readout "Agents running"                                  | Moved to Bridge's Active dispatches panel: live runs and CLI sessions are Bridge's list, and the figure counts CLI sessions, which the frame does not.                         |
| Sessions' Recent completions "N merged · 24h"                   | Drawn only when Sessions is narrowed to a repository. Without one it is the rail's Merged · 24h (same read, scope and `—`), and the panel head counts its listed runs instead. |
| Bridge Inbox summary, decisions waiting                         | Kept: it follows Bridge's repository, agent and find, and links the Inbox with them.                                                                                           |
| Bridge Active dispatches count                                  | Kept: the list's own count, in Bridge's repository, agent and find.                                                                                                            |
| Bridge lifecycle line, fleet queue "queued · claimed · running" | Kept: it breaks the queue into stages and adds running; the frame shows only queued + claimed.                                                                                 |
| Shuttlebay Runner fleet and Runners panel counts                | Kept: the lists' own counts, narrowed by Shuttlebay's filters and updated live by the runner stream.                                                                           |
| Shuttlebay tokens / min                                         | Kept: a 30-minute rate in Shuttlebay's scope, not the frame's 24-hour total.                                                                                                   |
| Costs readout "Spend today"                                     | Kept: spend is Costs' subject and the frame carries none.                                                                                                                      |

These figures are defined here because they moved:

- **Tasks in flight** (Bridge's Active dispatches lifecycle line) counts the
  logical tasks the shown live runs work: a duplicate attempt is a second run,
  never a second task. It counts live runs only. Beside it the same line shows
  the fleet-wide queue by stage (queued · claimed · running). The task count
  follows the panel's repository, agent and find.
- **Queue depth** and **Agents running** (Bridge's Active dispatches panel,
  under the lifecycle line) count the shown live runs that are queued
  (claimed included), and the shown running runs plus the active CLI sessions
  the CLI sessions panel lists. Both follow Bridge's repository, agent and
  find. Queue depth's detail gives the claimed runs and the oldest wait;
  Agents running's gives the running runs, the CLI sessions and a count per
  agent. Each has a 30-minute history, kept per repository only, so it is
  unavailable under an agent or find filter, and drawn only once the browser
  has a clock. Both are unavailable when the live-run read fails. When only
  the CLI-session read fails, Agents running shows `—` and its detail still
  counts the running runs, saying the CLI sessions are unavailable.
- **Runs finished · 24h** (Bridge's Sessions summary) counts the runs that
  finished in the last 24 hours in the Bridge's repository and agent scope.
  It links `/sessions` with `window=24h`, so the list it opens holds the runs
  it counts.
- **Agents working** (Bridge's Agents summary) counts the agents whose state
  on Agents is `working`, across all dispatch pipelines fleet-wide; its detail counts
  those waiting for a runner and those cooling down. It derives the states
  with Agents' `deriveAgentStates` from the live-run and CLI session reads
  Bridge already holds, plus the provider cooldown records alone (one
  document per pipeline, not Agents' admission queue read), so a
  cooling-down agent counts as cooling down here as on Agents. When the
  cooldown read fails the detail says cooldowns are unavailable. It shows
  `—` when any agent's state is unavailable. It links `/agents`.
- **Review rounds left** (Bridge's Reviews summary) is the review execution
  budget left this UTC hour over its hourly limit, from the same read
  Settings makes (two documents). Its detail says when the budget cannot fund
  another review claim until the next UTC hour, or, as Settings does, when
  the limit itself is below one claim, so no reset helps. It shows `—` when the budget
  cannot be read or no limit is configured. It links `/settings`, where the
  budget is shown.
- **Enabled schedules** (Bridge's Schedules summary) counts the enabled
  schedules among those Schedules lists (one list read, at most 200; `+`
  at that limit), with the total and the earliest next due time (UTC). It
  shows `—` for a login without the Work grant or when the read fails. It
  links `/work/schedules`.
- **Registered jobs** (Bridge's Jobs summary) counts the jobs Jobs lists,
  with the enabled ones and the sources with an issue, from the registry
  read Bridge already makes. It shows `—` without the Goose operator grant
  or when the read fails. It links `/work/jobs`.
- **Issue sources** (Bridge's Issue sources summary) counts the watched
  GitHub repositories and configured Linear teams, from configuration, with
  no read. It links `/work/issues`.
- **ARC runners running a job** (Bridge's Shuttlebay summary) counts the ARC
  lanes' runners running a job over their registered runners, fleet-wide. It
  expires in the browser at its producers' deadline, and the Bridge's chip
  beside it gives the direct executor's state. The runners online figure it
  replaced is the rail's; Shuttlebay's Runner fleet panel counts the same
  runners online in its filters, and its Runners panel also lists
  direct-executor runners, so that count can be higher.
- **Runners busy** and **Runners registered** (Shuttlebay's Runner fleet
  panel) are the same lanes' running and registered runners in Shuttlebay's
  filters, with utilisation, idle runners and 30-minute histories, updated
  live by the runner stream. A missing or stale lane shows `—`. The
  histories, and the token rate's expiry, wait for the browser's clock, so
  the server render and hydration agree.

A route shows figures only for its own subject. Costs shows spend. Shuttlebay
shows capacity. Bridge's subject is the fleet at a glance, so it shows one row
of destination summaries: a count and a link for every other destination. A
figure appears once on a page outside the frame; a summary does not repeat a
count that a panel or toolbar on the same page already shows.

## Moving a list or a figure

Moving a list or a figure to its home keeps everything it did where it was:
every filter, paging, the preview, live refresh and data age, error and
unavailable states (a failed read shows the unavailable mark, never 0), the
repository scope, and the saved-URL behaviour. A move that drops any of these
records the exception below; an unrecorded loss is a bug.

Finished runs on `/sessions` keep their own window (`window`: 1h, 24h, 7d,
or all by default), not the archive's `days`, and offer an older page only
while runs behind it can fall inside that window. Stopped and claimed-idle
work on `/work` refresh live and show their data age for admins; like the
finished runs on `/sessions`, each live refresh re-runs that page's reads.
Both honour
the Work toolbar's repository (a watched repository only), agent, find and
window (by the item's last update). Stopped work honours the state filter: it
is hidden when the filter names a state other than parked or failed.
Claimed-idle work is open and unfinished, so it is hidden when the filter
names any state other than running. Both are hidden under Work's
`activity=events` and `principal` filters, which they cannot be matched
against. Finished runs on `/sessions` narrow by
`issue` and are hidden under `source=cli`, which lists interactive sessions
only. The rail and the phone menu keep `repo` on Bridge, Inbox, Work,
Sessions and Costs ("The page helper"). Bridge's
Shuttlebay summary links Shuttlebay in the Bridge's repository and agent
scope. Bridge's Jobs summary and its data warning about an unreadable job
registry share one job-registry list read per render, made only for a
`work.operator` login with the `goose` pipeline.

Recorded exceptions:

- Jobs is one click deeper, a Work sub-page.
- `/work` shows its sub-navigation to a login without the Work grant; Jobs
  refuses such a login with its own message.
- Tasks in flight counts live runs only; the retired "logical tasks" figure
  also counted open needs-human items.
- Shuttlebay's CI wait, capacity and lanes narrow to the lanes serving a
  selected repository.
- Inbox SLA figures appear on the Inbox only.
- A finished run's reference and title open its session page, or a preview
  when it has no session, rather than its item page as on the old Agents
  page; the row keeps an "item" link to the item page.
- The item page puts Actions immediately after Conversation.
- A preview's meta line shows the effective provider.
- The autoscaler and token-rate read warnings appear on Shuttlebay only.
- The Work rail pill no longer shows queue depth; the frame's readout strip
  does.
- Costs no longer shows Queue depth or Agents running in its repository; the
  rail's Bridge link from Costs, and the phone navigation's, keeps that
  repository, and Bridge shows both in it. On Bridge they also follow agent and find, and Agents running counts
  the CLI sessions Bridge lists, active in the last 24 hours, where Costs read
  the 72-hour owner window.
- Costs' runner figures were fleet-wide whatever its repository; Shuttlebay's
  narrow with its own filters. Shuttlebay's rail link opens them fleet-wide.
- Bridge's Work summary reads "Admitted queue · N stopped": it counts stopped
  work beside the queue rather than listing it.
- A saved link to the earlier Agents page's finished-run history
  (`outcomes`, `window`) or run preview (`sel`) opens the current Agents page,
  which ignores those parameters; finished runs are on `/sessions`.

## Factory Performance

Work → Performance is an admin-only read of recent automation receipts.
Compare this and the preceding seven-day interval from the complete receipt
feed, read in cursor pages through exhaustion. Bound the read by the requested
14-day interval and observation time. A failed or incomplete page read makes
the period unavailable, never a partial total or a zero for the preceding week.
The independent pages are not an atomic cross-page snapshot.
Keep the displayed recent receipt list at 500; its limit never limits metrics.
Both the page and Console API disclose the requested start/end, completeness,
total receipt count and displayed count. A recent-list limit is labelled as
such, not as an incomplete metric sample.
On phones, place each metric above two equally wide columns. Label both
periods in every row and wrap the supporting figures without sideways scrolling.
Show links to source PRs, regression Work, diagnoses and retry progress.
Reading never starts Work.

- Verified deliveries have all criteria passed. Divide attributed session
  spend for priced verified PRs by those PRs, with price coverage and
  estimated shares disclosed. Use the existing cost ledger.
- First-review verified deliveries count fully verified PRs with one marked
  review over deliveries with acceptance criteria. Show that numerator and
  denominator; it is not a source-defect rate. Coverage counts passed criteria
  over all criteria.
- Formal human change requests per delivery count only human-authored GitHub
  change requests. The label and detail must not imply that operator messages,
  replies, approvals or other interventions were counted.
- Recurrence counts diagnosed failure signatures seen on a previous day
  in the sample. Recovery counts fully recovered groups over observed groups.
- Empty denominators and missing data stay unavailable. List incomplete,
  stopped and pending automation separately from successful outcomes.

### Regression coverage before provider admission

For a corrected merged head already eligible under the
[acceptance contract](../lifecycle/acceptance-evidence.md#automatic-evidence-after-merge),
Factory can record verified existing coverage
instead of starting regression Work. The final trusted marked reviewer approval
must attest to the inspected assertions in one fenced `lcars-coverage` object:
`{"head":"<full SHA>","cases":[{"findingId":"finding:1","requirementId":"requirement-1","test":"path and test name","assertion":"the inspected behavior it proves","check":"exact Actions check name","checkId":123}]}`.
The body is ordinary review evidence; authors cannot supply a trusted manifest.
There are 1–64 cases, text limits are 240 for test, 500 for assertion and 120
for check name, and all IDs must match their owning receipts.

Only skip when complete trusted prior change-request history identifies every
corrected finding, the current finding receipt explicitly resolves every one,
and every corrected ID has assertion coverage in the manifest. The manifest
must bind to this exact reviewed/merged head and the final approval. Its
requirement IDs must exist and pass in the current identified acceptance
receipt; deployment requirements cannot be proven by this source/test shortcut.
Every case must reference one unambiguous, completed, successful GitHub Actions
check at that same head by exact name and numeric ID. The reviewer must independently
verify that this named check executes the cited test/assertion at that head;
an unrelated successful job cannot establish execution proof. A CI-scoped requirement
must name that same check. A generic green check, filename match, author prose,
or missing/legacy/stale/ambiguous evidence cannot establish semantic coverage.

Persist the verified head, approval ID, finding/check IDs, assertion count and
observation time on the existing delivery receipt before admission. Replays
reuse it only after re-reading and revalidating current evidence; invalidate a
stale receipt before deciding. This receipt starts no Work, reserves no paid
budget and cancels no existing Work. Show `Regression covered` with the finding
count and a link to the trusted review. It is separate from delivery acceptance.
Log a bounded preflight outcome/reason through the owning application's logs.
Pending, missing, stale, ambiguous or incomplete coverage follows ordinary
regression admission and its existing per-head idempotency. Preserve the
worker's early coverage check for those cases and investigate uncovered cases;
never skip by inferring assertion coverage from check success alone.

Unknown finding history only refuses the skip. It never establishes correction
eligibility or starts Work for a clean head, including a dismissed legacy
approval. Coverage evaluation preserves the existing different-head failed
criterion admission rule.

### Admitted execution trajectories

Performance also shows a separate fourteen-day Run admission cohort, with the
window, total attempts, role/outcome counts, observed session/child coverage,
unjoined and unpriced sessions, exact-head attribution and missing executor
exit observations. Counts use complete paginated reads; only the recent detail
list is capped at 100. Failed reads show unavailable, never zero. Session read
failure preserves known run counts with an explicit incomplete join. A provider
child never increments attempts. Link recent entries to the owning task and
exact-head PR receipt where available, retaining settlement and executor-exit
observation as separate clocks. Holds and unknown starts are explicit states.
Requested and observed model identities remain separate in API detail. Preserve
the existing Costs page for cumulative monetary figures; this view assigns no
session cost from incidental PR mentions. See the
[measurement contract](../product-lifecycle-metrics.md#execution-trajectories-and-executor-exit-observations).
