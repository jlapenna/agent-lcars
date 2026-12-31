# Lists and pages

Part of [Console information architecture](../console-information-architecture.md). The one list and one detail page of each thing.

## Agents

`/agents` (admin only) shows each coding agent's state now, one row per
dispatch pipeline (`AgentStateRow`, `agents/agent-state-row.tsx`, derived by
`deriveAgentStates` in `agents/agent-state.ts`):

| Column         | Shows                                                                                              |
| -------------- | -------------------------------------------------------------------------------------------------- |
| State          | `cooling down` (provider cooldown, with when it clears), `working`, `waiting for a runner`, `idle` |
| Now            | Dispatched runs running and queued, and the agent's live or idle CLI sessions                      |
| Provider queue | The durable admission queue: queued, deferred and claimed                                          |
| Last 24h       | Runs finished and failed in the last 24 hours                                                      |
| Last run       | The day's latest finished run: its conclusion and age                                              |

A cooldown outranks work in hand: the agent takes no new work until it clears.
A failed read shows `—` for its figures, never 0. Running and queued count the
broker's live runs per pipeline before their tasks are read
(`liveByPipeline`), so a run whose task cannot be read still counts. Idle needs
both the live-run and the session reads; with either missing and nothing visibly busy, the state
is unavailable. A session read that stopped at its limit still counts the
sessions it returned towards an agent's state, but its session total shows
`—`.

Last 24h and Last run come from their own read (`getAgentRunDay` in
`lib/agent-activity.ts`), not from Bridge's eight-run outcome feed, which one
busy agent can fill. It pages the run feed back past the start of the day and
totals each pipeline's finished and failed runs by the pipeline that ran them,
reading no tasks. A day of more than 600 runs, or a failed read, shows `—` for
both columns rather than undercount; it reads one page past the start of the
day, so a day of exactly 600 is complete. An agent that finished nothing today
shows "no run in 24h".

Below the table, Agents draws Bridge's Active dispatches and CLI sessions
panels, narrowed by the toolbar's agent and find. Its reads are Bridge's
activity, CLI session and runner-session reads, Shuttlebay's provider
admission read and the day read, concurrently; it refreshes live.

## One home per list

| List                         | Home                   |
| ---------------------------- | ---------------------- |
| Live runs                    | Bridge                 |
| Active CLI sessions          | Bridge                 |
| Deploy waits, blocked items  | Bridge                 |
| Decisions                    | Inbox                  |
| Local sessions that need you | Inbox                  |
| Runner fleet                 | Shuttlebay             |
| Admitted work items          | Work                   |
| Stopped work                 | Work                   |
| Claimed, idle work           | Work                   |
| Recurring work               | Work › Schedules, Jobs |
| Finished runs and outcomes   | Sessions               |
| Spend                        | Costs                  |

A destination that does not own a list may show its count as a link to the
home, never its rows. Bridge does this through its destination summaries.

Bridge is the console's overview of every LCARS system. Its row of
summaries has one, a count and a link, for every other destination and for
each system a destination holds: Shuttlebay, Agents, Reviews (the review
budget, on Settings), Inbox, Sessions, Work, Schedules, Jobs, Issue sources
and Costs. A new destination or system gets a Bridge summary in the same
change that adds it.

Work lists items and Bridge lists runs. A running item appears in both: once as
an item with its state, once as the run working it. That is two different
things, not a duplicate. An item with a [start time](../../libs/work/README.md#start-time)
is in Work alone, as **Scheduled** with that time, until the time comes: its
run is not in flight, so no live-run list, queue count or stall warning has it.

## One detail page per thing

| Thing     | Page                                                                             |
| --------- | -------------------------------------------------------------------------------- |
| Work item | `/work/<id>` for native work, `/task/<owner>/<repo>/<issue>` for a GitHub anchor |
| Session   | `/sessions/<id>`                                                                 |
| Job       | selected within `/work/jobs`                                                     |

The two work item routes are two addresses for one page: the same component,
the same sections in the same order, and the Work destination highlighted. The
address follows the item's anchor, which is either a native work id or a GitHub
issue, never both. One helper turns an anchor into its address; call sites do
not choose between the two routes.

The item page leads with the summary and Conversation. Both here and in
Work Home, the conversation renders requests, replies and agent reports as
GitHub Flavored Markdown through the console's shared renderer. Wide tables
and code blocks scroll within the message. Editors retain the original text.
On the item page, earlier rounds fold above the latest. Each round's
execution evidence opens on demand.
Actions follow the exchange, then Deliverables, Source (including edit and
source activity), Timeline, Runs, Session history and External artifacts. A section the
anchor's data cannot supply (a GitHub anchor's edit form, a native item's review
wait) is absent rather than rendered differently. External artifacts, here and
on session and job pages, lists every artifact the item, session or occurrence
used, including one another has since taken over
([artifacts.md](../artifacts.md#32-owner-identity-and-owneridentitykey)).

On a stopped native item, Escape, Close and outside clicks dismiss **Edit work
item** locally. Reopening on the same page restores that item's unsaved fields.
**Cancel edit** discards them. Save clears them only on success. Clean fields
follow refreshed data. If a field changes both locally and remotely, show the
saved value alongside the draft and require a choice before saving. Save checks
the displayed prose against current storage and refuses stale writes.

Timeline tells the story of the work, oldest first on a connected time axis
by UTC day. Lead with the request, what interrupted it, how it resumed and
what the agent reported or still needs. Use the item's title and concise,
attributed result excerpts. Distinguish a successful attempt from a merged
deliverable. Combine repeated failures and their automatic retries when the
record supports it. Surface waits of at least a minute between dispatch and
runner claim. Keep routine startup, heartbeat and session evidence out of
the main story. Do not infer a cause or outcome from missing evidence.

Show what decision the agent paused for. Mark the current parked round as
waiting. When a reply starts the next round of this item, show how long
the agent waited for a decision and when the reply resumed work. Quote
a short excerpt of that reply if it is available in Conversation. Measure
from the recorded pause to the reply, excluding subsequent queue time.
Keep ordinary follow-ups and dependency waits distinct. An unmatched pause
does not establish that anyone answered.

When a successful attempt returns an answer, report or summary, show what
it generated at the recorded completion time. Link the milestone to that
attempt's output in Conversation, including inside folded earlier rounds.
Keep a separate link for an external deliverable. A success without output,
a request for a reply or a failed attempt cannot establish generation.
Show no in-page link without a matching conversation target.

List output reports in Deliverables by round, with the same link as the
timeline. This includes native reports and validated repository recipe
reports. Read the report as formatted Markdown in Conversation. Mark
recovered reports as possibly incomplete and truncated messages as previews.
A recipe can return a validated report with incomplete coverage. Link that
report at the failed attempt and label the gap without claiming success.
Ordinary failure messages are never reports.

For follow-ups, show the strongest session evidence for each attempt.
A run on a `claw-` runtime says that its sessions are not recorded, rather than
that its history is unknown.

Distinguish a requested resume, a restored archive, activity confirming a
resumed conversation, and a failed restore. Show a fresh start after
provider startup, distinguishing the operator's explicit choice from a run
with no compatible session selected. Explain automatic fresh starts from
the decision saved at admission, including unavailable telemetry and
missing archives. Use a generic explanation for older runs without one. Link the previous session only for
people with session access. On a current restore failure with available
controls, link to Actions and explain how to retry in a new session.
Opening the link never dispatches work.

Session history on both item routes groups consecutive runs by provider
session, newest group first. Show run links, timestamps, session titles and
the recorded reason for each fresh start. Share the timeline's strongest
evidence. Only confirmed reuse joins a run to the preceding session. Keep
failed, unconfirmed and unknown attempts distinct. Preserve additional
sessions captured for a run. Fold prior groups on phones. Limit session
links and direct links to archived transcripts to viewers with session
access. Opening history or a transcript never starts work.

An in-place Event log retains every observation, exact UTC time, details and
links to run records. It interleaves
the runs' recorded transitions (including repeated states, retries, replies,
interventions and results) with source observations, queue and provider
milestones, session starts and last activity, delivery observations and item
closure where recorded. Equal times keep run generation and recording order.
An executor claim or a dispatch alone never means a provider started. An
operator transition alone never identifies a human. Missing history stays
missing, including on a GitHub anchor without a Task. The timeline carries
neither session transcripts nor prompts. Conversation and Runs retain the
full details.

A selection pane (`?sel=` on Bridge, `?item=` on Inbox) is a preview of the
page, not another page. It renders the item through the same summary component
that heads the page, adds only the actions that belong to its surface (a
decision reply on Inbox, cancel and redispatch for stopped work), and links to
the page through that summary's title. A GitHub item's decision card (Inbox,
and a Bridge post-deploy or blocked item, which never reaches the Inbox) keeps
the controls the page does not carry - retrigger, the reply hand-off and the
local-agent prompt - until the page carries them. A run or session row
previews through the same row component the lists use.

Below 64em Bridge has no second column, so a selection replaces the
destination summaries and the lists. A shared link then opens with the preview
near the top of the screen, and **All activity** brings the rest back.

The Inbox preview keeps the question and its response controls together.
Show recent session messages as a compact conversation with speaker labels,
formatted Markdown and a link to the full session. Each previewed message
links to its original position in that archive, including clipped messages
and replies displayed elsewhere on the card. Bind links to the snapshot
and distinguish identical turns by their position from the end. Keep text
and storage paths out of URLs. Show the selected event in context, or a
clear unavailable notice if it cannot be verified. Fold earlier messages
above the latest and avoid repeating the answer already on the card. For
runner-wrapped replies, show the human response, including readable form
values. Keep the original transcript available in Sessions. A selected
native item that has resumed follows its latest run. An old question and
its snooze action must not appear as a current decision.

### Blocked sessions in session lists

A session waiting on a permission prompt or a question is `blocked`
([hooks-telemetry-design.md](../hooks-telemetry-design.md#48-blocked-sessions-and-failed-stops)).
The Inbox lists the ones its host reports, as
[Local sessions that need you](local-sessions.md#local-sessions-that-need-you) describes.

Session lists, Bridge's CLI sessions and the session page show the state
as "needs approval", "needs answer", "needs sign-in" or "blocked". Bridge lists
blocked sessions first. A session whose last turn failed also shows "turn
failed" with the reason, until its next turn.

Beside the state they show what the session asks, with its choices, when its
harness reported it: in full on the session page, under the standing sentence,
and in previews; at most three lines in a list row. An approval shows the
command, path or other input that waits for it. The text is plain, never
rendered as Markdown. Answering still happens in the session's terminal.

### Session page

`/sessions/<id>` is read by a developer steering or finishing work, so it
answers their questions in order: where the session stands and what can be
done about it, what it said last, what it produced, then how it got there.
Usage, environment and archive figures come last. Six sections, in this
order; one with nothing to show is omitted:

| Section         | Shows                                                                                                                                               |
| --------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| Standing        | The state in a sentence, the agent's declared status with its age, the agent, repository, branch and task, the actions, and messages sent from here |
| Latest          | The last messages of the conversation, the closing one open and earlier ones folded, each linking to its place in the transcript                    |
| Results         | Pull requests, branch, commits, artifacts and Work handoffs                                                                                         |
| Plan            | The structured [session plan](../session-plans.md)                                                                                                  |
| Transcript      | The recording (see "Session transcript")                                                                                                            |
| Session details | Identity, model, usage, cost, times, host and paths, the run and issue on GitHub, the archive's location and how long it keeps the transcript       |

The page subtitle names the kind of session, its agent and repository
("Local session · claude-code · jlapenna/agent-lcars"). The session id is in
Session details.

Standing leads with one sentence built from the session's displayed liveness
and recorded result. The liveness mark beside it keeps the word the lists use,
and a last turn that failed is marked beside that.

| Session                            | Sentence                                                                      |
| ---------------------------------- | ----------------------------------------------------------------------------- |
| blocked                            | Waiting for approval · since \<age\>, or "an answer", "sign-in" or "a person" |
| live                               | Working · active \<age\>                                                      |
| idle                               | Idle · last active \<age\>                                                    |
| stale                              | Stale · last active \<age\>                                                   |
| ended, result recorded as success  | Finished \<age\> after \<duration\>                                           |
| ended, result recorded as an error | Failed \<age\> after \<duration\>, with the reason                            |
| ended, no result recorded          | Ended \<age\> after \<duration\>                                              |

A turn-limit result reads "stopped at the turn limit" and an execution error
"failed during execution"; any other error subtype is shown as recorded.
Idle never claims the session waits on a person: liveness decays with age and
cannot tell a finished turn from a long tool call.

Standing holds the page's only action controls, each shown only when it
applies:

- **Message session**, for a local session live on its workstation.
- **Open live ↗**, for a session in a terminal its host's viewer can show.
- **Open task**, the session's Work item: a fleet run's issue or native
  item, through the one item address helper. Replies, retries and review
  happen there, and the note that a reply continues the conversation points
  at it.
- **Continue locally**, the resume-from-archive command for a root Claude
  fleet run, folded until asked for.

Latest reads the same bounded tail as the Inbox preview and draws it with the
Inbox's conversation component. It is omitted when no readable archive
exists, and a failed read never takes the page down. An OpenCode export is
read once: its last messages come from the transcript's own parse. A shared
live window supplies Latest for a session being followed, and Latest
disappears with that window, at expiry by the tab's own clock.

Session details is a disclosure, closed on arrival. It carries every figure
the page showed before this order existed, unchanged: none is removed.

### Session transcript

A local session's transcript comes from its shared copy when there is one, and
otherwise from the [session archive](../../apps/telemetry-watcher/README.md#session-archive).
When the archive's copy expired or was deleted, the panel says which. Session
details shows the date it is kept until. There is no delete control here:
`lcars session delete` does that.

Opening a local session's page asks its host for the latest transcript when the
session has activity newer than the archived copy. Only opening asks: an
automatic refresh does not. The panel shows the copy it has under "Asked
\<host\> for the latest transcript.", which goes when the new copy arrives.
After a minute without one it reads "\<host\> has not sent a newer transcript.
This copy may be out of date." With no copy to be out of date, it says nothing.

On `/sessions/<id>`, a structured [session plan](../session-plans.md)
(EGM, OpenSpec, Claude, Codex, Antigravity, OpenCode, Superpowers, or Markdown
checklist) draws a `Plan` panel between `Results` and the
`Transcript` panel, showing the plan format, progress counter and bar,
proof/review gates, and bounded step list. `SessionRow` shows only a compact
progress indicator (`format · completed/total`) when a plan is present, leaving
the full step list to `/sessions/<id>`.

On `/sessions/<id>`, the timeline pairs actions with their outputs and shows
nested work under the initiating call when the association is unambiguous.
Distinguish human prompts and the closing agent reply of each turn. Fold
consecutive successful tools into a disclosure with a count and tool names.
Keep failures, pending calls and nested work visible outside these groups.
Original events remain available for exact inputs, outputs and ordering.
Keep archive paging, expiry, redaction, warnings and terminal results visible.
A partial page cannot establish whether a call or session finished.

Follow a session automatically through admin-only, session-scoped change
notifications. Notifications carry no transcript content. Re-read the session
through the authorized detail reader on changes, reconnect and live expiry.
Show the source host's explicitly shared live window separately from the
archive. Sessions without live sharing receive metadata updates and any
authorized archive upon publication. A revoked, superseded or expired window
must disappear. No browser action may turn on source-host uploads.

Provide a compact outline of the loaded recording, including collapsed
events. List user prompts, closing replies, failures and the start of each
subagent group. Jump by position to the selected event with nearby context.
Duplicate text must remain distinguishable. Show earlier entries on demand.
The outline must never request more history or start following a session.
Keep commands and file changes readable, distinguish failed output and
offer exact recorded input and output on demand. Limit the initial number
of search results rendered while keeping the full match count.

Search loaded events, including collapsed and nested content, filter by tool,
and jump between failures. Follow latest scrolls to new activity until paused.
State the window or paging limit where it applies. Download the unfiltered
loaded events as ATIF v2 JSONL in the browser. Include explicit results, mark
partial windows and retain unmatched events without guessing associations.
For paginated archives, offer explicit whole-archive search and ATIF export.
For Inbox links, resolve the selected text and its neighbors from the same
bounded tail as the preview (or the bounded OpenCode export). A paged
session uses one authorized context request bound to the snapshot. Verify
the original message before focusing it. Never scan intervening pages or
substitute a different match. Label this limited view and let the reader
request additional context or return to normal paging. Reserve full reads
for explicit actions.
Read remaining pages in order through the same authorized snapshot cursors,
with progress and cancellation. Keep manual paging and partial export.
A cancelled, expired, changed or failed read must not download a file as
complete. Keep parse warnings and partial status when records were skipped.
Live windows never trigger archive paging or content uploads.

Archived OpenCode sessions accept both 1.x and 2.x exports.
Show tool errors and explicit turn outcomes separately, so a failed tool
can be followed by a successful turn. The session page reads only the
session's archive and a shared live window: it has no way to open a file
from the viewer's machine.

### Requested draft handoff

Quick Task offers Draft pull request alongside Make a change and Read-only
report. It says the requester owns release and that the result remains held.
The Work detail's Delivery section shows Draft held, the PR/head and release
principal. It cannot label a held draft landed or verified from execution
success. An explicit Release draft action supplies the full operator-reviewed
head of an already ready/armed PR; failures leave the hold and entered head
visible. Ordinary protected delivery follows release.

### Acceptance requirement history

The Work/PR Acceptance panel identifies new receipt rows by stable requirement
ID and labels their evidence scope (source, CI or deployment). Legacy rows
show unspecified scope. Renames preserve identity; split/merge relationships
remain visible without hiding the original requirement. Requirements omitted
by a later review remain visible as unreconciled and unknown. Deployment rows
cannot become verified from a review verdict or a CI result. The verified
count includes these gaps in its denominator. Historical review evidence stays
stale after a push. See [Acceptance evidence](../lifecycle/acceptance-evidence.md)
for the receipt and compatibility contract.
