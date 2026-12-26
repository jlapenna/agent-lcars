# Console information architecture

This document owns what each Console destination shows and where a thing can be
opened. [`design/DESIGN.md`](../design/DESIGN.md) owns how it looks, and
[`console-api.md`](console-api.md) owns the HTTP interface to each view. A new
destination ships with its API path.

The rule: **each thing has one list and one detail page. Every other screen
links to it with a count.** A second rendering of a list, or a second page for
the same item, is a bug even when both are correct. A destination that shows
another's list draws it with the same component, never a copy (Agents shows
Bridge's live runs and CLI sessions this way).

No destination, page, list or figure is removed without the maintainer's
explicit approval of that removal. Unifying the Console means one
implementation behind every page that shows a thing, never fewer pages.

This is the contract the Console is being moved onto. Until the last change
lands, a route that still differs from it is unfinished work, not an exception.

Pi appears as `pi` in the Work agent picker, Agents, session filters and
session details. Selecting Pi leaves the other agents and their defaults
unchanged. Pi session timelines show user and assistant text and tool
calls and results, omitting internal reasoning and system prompts.

## Destinations

The route selects one of two workspaces. Every destination and detail keeps
its URL, access rule and single implementation. A bookmark or Back restores
the workspace without a stored mode.

- **Developer** opens on Work. Use Work to start and unblock items, Inbox to
  answer decisions and read reports, and Sessions to follow outcomes and open
  transcripts. Sign-in and the installed app start at `/work`.
- **Diagnostics** opens on Bridge (`/`, including existing filtered and
  selection links). Follow live dispatches there, inspect agent cooldowns in
  Agents, runner capacity in Shuttlebay and spend in Costs. Refresh and
  investigation links stay available. New work belongs to Developer.

The rail shows the current workspace's destinations in the order above and
a separate link to the other workspace's home. The brand opens the current
home. The menu links directly to the other workspace's pages, including the
scoped Sessions ↔ Costs links. Compact menus show both groups, current first.
Filter destinations by permission before drawing groups or switches. A Work-only
login sees Work alone. Settings stays in the menu and uses Developer navigation.

| Destination | Owns                                                                                                                                     | Route         |
| ----------- | ---------------------------------------------------------------------------------------------------------------------------------------- | ------------- |
| Bridge      | The overview: a summary of every other destination and LCARS system, and runs and CLI sessions in flight, deploy waits and blocked items | `/`           |
| Inbox       | Decisions waiting on a person, local sessions blocked on a dialog, and finished reports                                                  | `/inbox`      |
| Shuttlebay  | Runner lanes, hosts, admission and capacity                                                                                              | `/shuttlebay` |
| Agents      | Each coding agent's state now (see "Agents" below)                                                                                       | `/agents`     |
| Work        | Work items in every state, and what creates them                                                                                         | `/work`       |
| Sessions    | Finished runs and the session archive                                                                                                    | `/sessions`   |
| Costs       | Spend and token ledgers                                                                                                                  | `/costs`      |

Work has seven sub-pages, shown as one sub-navigation row on each of them:

| Sub-page      | Shows                                                                         | Route               |
| ------------- | ----------------------------------------------------------------------------- | ------------------- |
| Home          | Start a task and act on recent work                                           | `/work`             |
| Items         | Search, filter and page through the full list, stopped work and idle claims   | `/work?view=items`  |
| Workflows     | Start a plan, inspect step dependencies and child Work, and cancel the parent | `/work/workflows`   |
| Schedules     | Recurring native work                                                         | `/work/schedules`   |
| Jobs          | Repository jobs, their sources and credentials                                | `/work/jobs`        |
| Issue sources | Issue sources that admit work                                                 | `/work/issues`      |
| Performance   | Factory Performance and automated follow-ups (admin)                          | `/work/performance` |

The row shows all seven sub-pages to every visitor and marks the current one;
`/work/jobs/credentials` marks Jobs. Each sub-page keeps its own access rule
and says so when a login lacks it: Jobs needs `work.operator` with the `goose`
pipeline, its credentials view `secrets.admin`.

Jobs and Schedules group visible entries alphabetically by full repository
name, preserving list order within each group. Schedules without a readable
target remain actionable in a final “Repository unavailable” group.

Jobs › Overview offers a read-only **Scheduled workflow** preview when a
scheduled job declares an audit or supports frontend repairs. Expand the
audit's configured checks into the dependency graph. For repairs, show a
clearly labeled single-area example because the scan determines the actual
branches. Explain that manual runs do not launch follow-ups. Keep previews
separate from execution status and hide stale previews on source errors.

Jobs › Latest run links a scheduled scan or inventory to its follow-up workflow when created, or shows why follow-up was withheld. Workflows includes scheduled repairs for eligible operators.

Jobs › Latest run shows the same milestone timeline and expandable Event
log as the associated Work item. Include the manual or scheduled trigger,
any fallback profile and the recorded job outcome. Keep the job outcome
separate from an attempt finishing. A skipped occurrence explains the
overlap without linking to Work. Run and output links open the matching
round in Work. Refresh run reloads the history. If Work history is
unavailable, retain the recorded job facts and artifacts and say so.

`/jobs` and `/jobs/credentials` are retired; they redirect to `/work/jobs`
and `/work/jobs/credentials`, keeping their query string. A
Bridge link to stopped work (`/?stoppedCursor=` with no other selection, or
`/?sel=parked:<id>`) opens `/work` at the same stopped-work page and preview,
keeping `repo`, `agent` and `q`. Each saved link lands on the page that now
owns the state it names, with that state; the exceptions below say where a
link lands on less than it showed.

Workflows has one list and one selected parent (`?id=<ULID>`). Show the deadline, concurrency, conditions, per-step state, reason, evidence and links to native items. Creation accepts the [workflow plan](workflows.md) as JSON. Operator access is required.

Show template choices and an editable preview in New workflow. The recent list
summarizes progress and failures. Above the selected graph show elapsed time,
findings, PR and verification evidence, measured improvements, and session cost
with coverage. Link to child evidence and keep missing data distinct from zero.

Draw the dependency graph from the validated plan on the selected workflow and
in the creation dialog as the author edits. Dependencies flow down, with peers
on the same row and arrows into joins. Rows describe dependency depth, not
execution order or guaranteed concurrency. Selecting a step by touch, pointer
or keyboard highlights its connections and shows its condition, prerequisites
and direct dependents. Show recorded states in text, including any reason,
child Work link and merge evidence. Keep a full text list available. Confine
large graphs to a scrollable area on narrow screens. An invalid draft replaces
the preview with validation feedback and disables submission. The list offers
a labeled, read-only example so a new operator can inspect a split and join
without creating Work. Show illustrative outcomes above that example graph
and label them as sample data even when the list is empty.

### Workflow inspection

On a workflow detail page, admins see agent plan progress and proof status
beside the dependency graph. Selecting a node keeps the graph in place.
Overview explains dependencies and the latest Work outcome. Plan shows the
session plan, Evidence shows reported proof gates, and Session identifies the
run and related sessions. Links can select a step, attempt, session and view.
Live refresh preserves the selection. The Split release example uses fictional
data without session links. Job previews remain definition-only.

## Developer journeys

Work Home is the developer workspace. The LCARS elbow frames a persistent
rail with developer destinations and repositories. Keep automation and
diagnostics separate. At narrow widths keep New work
and repository choice within reach and fold secondary navigation. Use the
shared login, role gates and account menu. Keep forms in dialogs.

**One task from request to delivery.** Both lists open the same full-page
conversation at `?focus=<id>`. A GitHub task uses its qualified repository
and number. Keep the original scope in the URL and the task open across
live updates, retries, admissions and completion, even after it leaves the
list. Provide a way back to that scope. New work opens the admitted task.
Show the original request and each subsequent reply and outcome in order.
Keep the action and links to the original request and latest turn within
reach on long threads. When there are outputs, label both the jump link and
the section heading **Progress**.
Name the return destination when coming from a specific queue.
Collect outputs across rounds. For admins, show stored GitHub review,
check and merge evidence for linked pull requests when available. Never
infer merge or deployment from a completed run. Preserve access to full
details for investigating run evidence.

**Next action.** Lead with the outstanding question, failure, progress or
outcome and the action available now. Keep actions tied to the relevant
task or pull request. Offer inspection of a failed check and an editable
request for a fix. Use existing reply, retry and cancellation capabilities.
Running work offers **Reply** beside **Cancel** while its agent can take a
message, which the item read reports as `takesReplies`; a run at its
[message limits](lifecycle-systems.md#what-can-steer-a-run) does not. The agent reads the
reply during its current run; if that run finishes first, the reply starts the
next one. Say so in the confirmation, stay on the task, and offer no new
session, since the message joins the one at work. Other running work cannot
receive a follow-up until it stops.

**Paused GitHub work.** When an open issue or pull request needs a human
and its latest run is parked, lead with the agent's full question and any
stated options, including on phones. A closing summary can precede the
question. Treat embedded prompts as reading aids only. Keep the original
message in the conversation. Show a newer console comment by the signed-in
operator separately and make clear that the agent is still paused.

Offer Work operators an editable dialog to send instructions directly to
the waiting agent, including the option to reuse their comment. Only explicit
submission requests a continuation. Use the current parked run's identity
and the existing Work permission and admission checks. Never post another
GitHub comment through this action. Keep the GitHub reply dialog separate
and make comment-only behavior clear before submission. Preserve drafts on
dismissal and refusal. Advance the review queue only on admission. Keep
delivery evidence below the decision and retire the prompt on a new run
even if GitHub's label still says it needs a human.

**Progress.** For each observed pull request show implementation,
review, checks, merge and deployment together. Unknown or partial evidence
stays explicit. After merge, an admin can request a fresh deployment lookup
for the exact merge commit in a watched repository. Distinguish an explicit
production deployment report from a verified LCARS console rollout. Include
the evidence link and time. Neither proves the version is still live today.
Never infer success from a comment, a skipped verification or a green build.
Keep live GitHub requests out of rendering and automatic refreshes.

**Deploy status.** For admins, Work Home and Items rows summarize recorded
deploy workflows for the latest run's completed delivery. In the Progress section and
the item page's Deliverables, show each matched workflow, status, source
revision and link to the Actions run for the ten most recently referenced
distinct pull requests. Retain older links. Match the exact repository and merge
commit from a completed delivery or a merged PR's stored projection. Keep
missing observations distinct from unavailable data. Omit deploy information
for work without merge evidence. A workflow result alone does not confirm
a production rollout. These observations never change the item's state.
See [deploy observations](github-app-webhook-events.md#deploy-observations).

**Cross-repository queue.** Open on a scannable list with no automatic
selection. Needs you, In progress and Results can each be focused with
`?queue=review|active|finished`. Include genuine human handbacks and
retryable failures, recent developer tasks, and, for admins, GitHub
decisions and active work. Distinguish event waits from questions. Keep
scheduled automation, internal summaries and job invocations out of recent
developer work. Use bounded recent reads with an escape to all Items.
Show missing data explicitly. Never use a GitHub key for native mutations.

**Reading order.** A Work Home list answers three questions in this order,
each with less visual weight than the one before: what needs you, what is
moving without you, and what finished. Reference material comes last: linked
pull requests, automation failure groups and the link to Items.

- **Needs you** leads every list that includes it, the repository overview
  included. A row leads with the agent's question or the name of the check
  that failed and gives the task's title as context. A failed run leads
  with its task, because its last message is rarely a reason. These are
  the only rows with an action control, named for the action (Answer,
  Retry, Review). When nothing is waiting, say so in one line.
- **In progress** and **Results** rows are compact: the state first, then
  the title. A pull request names its own state (Agent working, Blocked,
  Checks failed, Draft, Checks running, Open); native work says Queued or
  Running, then Completed, Report or Canceled. Blocked is a pull request
  whose merge is held by `status:blocked`: it waits on something other than
  you, so the hold alone never puts it in Needs you. They have no action control: the row
  opens the task. A task with an agent running sorts above idle pull requests.
- **Previews are the agent's words or nothing.** Preview a question, a
  failure or a completed outcome as plain text on one line. Never preview a
  slash command, a bare link, a raw GitHub comment on work that is only in
  progress, or a report's opening heading.
- **Overview is a summary.** Overview and the repository overview show the
  five most recent In progress entries and the five most recent Results, each
  followed by a link to its full queue with the total. Needs you is never
  shortened. A focused queue lists everything.

**Working through Needs you.** In the explicit review queue, show the
position, previous and next task, and support J/K navigation outside
dialogs and text input. Preserve repository scope and place on return.
Advance after an accepted resolution of the focused task, returning to
the scoped list when clear. Stay on refusals, partial submissions, manual
refreshes and actions elsewhere. Overview and repository conversations
stay focused even after a successful reply.

**Repository overview.** Choosing a repository (`?repo=owner/name`)
brings its questions, open pull requests, active work and recent results
together, in that order. Pull requests linked from its tasks' results are
reference: collapse them behind their count below Results. Preserve
repository scope in New work, group links and the return path from a
conversation.

**Actions.** Open creation, edits, replies and follow-ups in dialogs.
Use **Retry** for the same native retry action in Work, stopped-work rows and
Full details, with **Retry requested** as its acceptance feedback. Keep the
existing admission and session choices. The creation dialog is **New work**;
its submission says **Start work** for a change or **Start report** for a
read-only report. Follow-up submission retains **Continue task** and
**Create task**, which distinguish its two outcomes.
For each open pull request with failing checks, offer one **Request a fix**
contextual start and omit the competing **Start from PR** control. If that
request is featured above Progress, do not repeat it in the same pull
request's Progress section. Passing and closed pull requests keep their
ordinary contextual start. Keep source references, drafts and permissions.
Let the developer start a separate task from a previous task, issue, pull
request or failing check. Prefill the repository and source reference in
an editable New work draft. Only submission starts work.
For a completed native task, offer one **Follow up** action in its workspace
and full detail page. Its common dialog shows the latest agent response and
asks **What should happen next?** Keep **Continue this task** selected by
default: it submits a reply through the existing admission path and retains
the task's conversation and history. **Create a separate task** uses the
existing New work admission with the repository preselected and a source
reference linking the original task. Show it only when creation is available.
Keep one instruction draft when switching outcomes or dismissing the dialog;
label submission **Continue task** or **Create task** to name its outcome.
If another round arrives while drafting, dismiss the stale dialog and retain
the instruction text for the next reply or follow-up. Screenshots belong to
separate-task creation; require removing an attached screenshot before
continuing, with a visible explanation rather than silently dropping it.
Use an absolute Console link when including the original task in a new
request, so copies filed on GitHub keep a working source reference.
Session choice applies only to continuing the existing task. Source-managed,
recipe and canceled tasks retain their existing continuation restrictions;
when they only support separate work, explain that outcome in the dialog.
Include the latest message when replying. Keep dismissed drafts on the same
page and the dialog open on refusal. Keep session choice in the reply or
issue retry dialog. Use existing action permissions for decisions, retries,
cancellation, GitHub replies and review. Keep technical investigation in
Full details, Sessions and Diagnostics.

Items keeps the full toolbar, paging and the stopped and idle sections.
Existing filter and preview URLs still open Items. A repository alone
scopes Home. Both views use the same Work permissions, reads and mutations.

**Internal work.** Internal work is the built-in maintenance LCARS admits
for its own operation:

- inbox and handoff summaries;
- issue triage;
- the follow-ups it starts by itself: capturing a regression case and
  investigating a scheduled failure.

Work a developer defined or started is never internal: scheduled jobs and
schedules, job invocations, quick tasks, and Slack, GitHub and agent work.

Internal work is a stored fact, not an inference. LCARS records the kind of
internal work on each such item when it admits it (`origin.internal`, see
[`libs/work/README.md`](../libs/work/README.md#work-origin)), and every list
treats an item with a kind as internal. Nothing decides it from a title, a
pipeline or a principal, so a new kind of built-in maintenance is hidden as
soon as its admitter records it, with no change to the lists.

Items hides internal work until the reader asks for it. The Activity control
reads "Hide internal work" (the default), "Event-driven work"
(`activity=events`) and "All work" (`activity=all`). Event-driven work
includes the internal items that match it. Under the default, the line below
the list counts the internal items it left out and links to the same view
with all work. The hidden items still count toward the tasks that line says
it examined, and the list reads on past pages they empty. The item pages,
Inbox decisions and every link to an internal item are unaffected: only the
lists omit them. The Inbox makes one exception: it leaves out the finished
report of a merged pull request's verification when the report names no failed
test. It still lists a report that names one, a report LCARS cannot read, and
a verification that stops for a person. The reports left out stay readable
from All work. The stopped section follows the same rule: it leaves out
internal work under the default and lists it under "All work", and Bridge's
stopped count leaves it out too, so the number matches what its link opens.
The idle section is drawn under "All work" as it is under the default.

1. **Start work**. New work offers Make a change or Read-only report with a prompt for each.
   The developer chooses a repository and can request a read-only report.
   A watched repository in scope takes precedence over a remembered default.
   Keep agent and priority visible, with fallback routing behind a disclosure.
   Show the target and a link to the created item until dismissed. Schedules,
   Jobs and Issue sources remain available through Work pages.
2. **Continue work**. Answer decisions opens the repository's Inbox for an
   admin. In Items, In progress, Parked, Failed and Completed focus the list
   on one state. All states clears that focus. Keep other Work filters,
   restart paging and clear any stopped preview. Avoid empty queue panels
   when a state excludes them. State shortcuts use the same Work access
   as the list. A stopped item is not necessarily a human decision.
   In Items, lead with **Review next** (parked and failed), followed by
   **In progress** (including queued work) and **Finished** (completed or
   canceled). Omit empty groups. Show a short preview of the latest agent
   message on inactive items so developers can choose what to open. Keep
   provider ceilings out of Work. Show read warnings only for actual problems.
3. **Act on an item**. Read the latest exchange, answer a question, retry
   after a failure, or follow up on a result without starting another item.
   Running native work can be canceled. Replies require a stopped or
   completed round. The source, recipe and GitHub admission rules still
   decide which actions are available. Keep evidence and run records
   available for investigation without interleaving them with the reply.
   Offer **Start a new session** beside Work and Inbox agent replies,
   GitHub issue Retrigger and Run, and issue-backed Retry. It starts
   unchecked and applies only to that submission. Keep the choice with
   the draft through sign-in or a dispatch retry. Omit it for comment-only
   replies, pull requests and actions that always start fresh.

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
things, not a duplicate.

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
wait) is absent rather than rendered differently.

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
([hooks-telemetry-design.md](hooks-telemetry-design.md#48-blocked-sessions-and-failed-stops)).
The Inbox lists the ones its host reports, as
[Local sessions that need you](#local-sessions-that-need-you) describes.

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
| Plan            | The structured [session plan](session-plans.md)                                                                                                     |
| Transcript      | The recording (see "Session transcript")                                                                                                            |
| Session details | Identity, model, usage, cost, times, host and paths, the run and issue on GitHub, and the archive's location                                        |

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

On `/sessions/<id>`, a structured [session plan](session-plans.md)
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

## One scaffold

Every routed page is declared the same way:

- One page helper owns the streaming boundaries, the authentication gate, the
  header and the utility cluster. A page supplies its destination, title,
  subtitle, access rule and body. It does not render the utilities twice for
  desktop and phone, and it does not name its own utility or workspace classes.
- One workspace frame (`ConsoleWorkspace`). A page names one of its variants;
  it does not wrap the frame in a route-named copy or give it a class.
- One filter toolbar. Repository, agent, window and find use the query
  parameters `repo`, `agent`, `window` and `q` on every route that filters, with
  the same labels and option text. A route omits a control it cannot honor; it
  does not rename one.
- One row component per thing: work item, run, item run, session,
  decision, runner, schedule, spend. A list picks columns, density and
  form, not a different component.
- One table (`DataTable`), one panel (`OpsPanel`) and one status mark
  (`StateMark`).
- No route-named CSS. A rule in `global.css` names a primitive, a role or a
  thing, never a destination.

### The workspace frame

`ConsoleWorkspace` (`apps/console/src/app/console-workspace.tsx`) owns the
ground, the edge, the warning band and the toolbar band. A page passes its
region name, warnings, toolbar and one variant:

| Variant   | Arrangement                                                                                                                                                                                                                                                                                          | Pages                                                                            |
| --------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| `list`    | The body sits in `__content`. Panels placed straight in it sit in an `.ops-columns` or `.ops-stack`, which takes the frame's 20px inset (12px on a phone), so a full-width panel lines up with the columns below it. On a phone the frame meets the screen's edges and its buttons are 44px targets. | Shuttlebay, Agents, Work, Work › Schedules, Jobs, Issue sources, Sessions, Costs |
| `detail`  | The body sits in `__content`, inset 20px (12px on a phone).                                                                                                                                                                                                                                          | Work item (both addresses), session, Settings, Work › Jobs › Credentials         |
| `split`   | A list beside the preview of its selection (`.preview-split`); the frame clips without scrolling so the preview sticks.                                                                                                                                                                              | Bridge                                                                           |
| `fixed`   | A viewport-high list and preview that each scroll; on a phone the frame meets the screen's edges.                                                                                                                                                                                                    | Inbox                                                                            |
| `message` | A message state in a panel spine, with no warning band.                                                                                                                                                                                                                                              | Loading, not found, the error boundary, Jobs and its credentials when refused    |

The frame's toolbar band wraps rather than overflowing on every page.
`SessionsWorkspace`, `CostsWorkspace`, `ShuttlebayWorkspace`, `WorkWorkspace`
and `DetailWorkspace` are retired; Work's warnings band is
`WorkReadWarnings` (`work/work-read-warnings.tsx`).

### Rows, tables, panels and status marks

Each thing has one row component, used by every list and preview of it. A
list chooses the row's form with props, never with a second component:

- `form`: `table` (a row of a `DataTable`), `card` (the same fields laid out
  as a block, for a phone and for lists drawn without a table) or `preview`
  (the selection pane's heading row).
- `density`: follows the Settings density (default or compact) through the
  table and the row padding tokens; a row does not restate it.

In every form a row keeps every field, link, action, menu, badge, selection
and preview behaviour, unavailable state, accessible name and 44px phone
target it has in any other; the gaps a folded row still has are recorded
below. Folding a row into its one component dropped nothing a list had, test
ids included. A folded row's forms share its status mark and its badges (and a
run's title link), so a fix to one reaches every list. A `DataTable` with
`stack` lays a `table` row out as a card on a phone, so a list that uses it
needs no `card` form there.

| Thing        | Row component                                      | Forms                                   | Lists and previews (form; the view each holds where a thing has several)                                                                                                                   |
| ------------ | -------------------------------------------------- | --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Live run     | `DispatchRow` (`run-rows.tsx`)                     | `table` (stacked on a phone), `preview` | Bridge and Agents Active dispatches (`table`); Bridge preview (`preview`)                                                                                                                  |
| Finished run | `FinishedRunRow` (`run-rows.tsx`)                  | `table` (stacked on a phone), `preview` | Sessions Recent completions (`table`); Bridge and Sessions preview (`preview`)                                                                                                             |
| Session      | `SessionRow` (`session-row.tsx`)                   | `table`, `card`, `preview`              | Sessions archive (`table`, `card` on a phone); Bridge and Agents CLI sessions (`card`); Bridge preview (`preview`); item page Sessions (`card`)                                            |
| Work item    | `ItemRow` (`item-row.tsx`)                         | `table`, `card`                         | Work admitted and recent (`item`: `table`, `card` on a phone); Work stopped (`stopped`: `card`); Work claimed-idle (`claimed`: `card`); Bridge post-deploy and blocked (`waiting`: `card`) |
| Item run     | `RunRow` (`task/runs-section.tsx`)                 | `table`, `card`                         | Item page Runs (`itemRun`: `table`); a GitHub anchor's run timeline and its Runs without native history (`run`: `card`)                                                                    |
| Decision     | `DecisionRow` (`decision-row.tsx`, client)         | `card`                                  | Inbox (a GitHub item's `BoardCard`, a native `NativeDecisionCard` or a local session's `SessionAttentionCard`)                                                                             |
| Runner       | `RunnerRow` (`runner-rows.tsx`)                    | `card`                                  | Shuttlebay Runners                                                                                                                                                                         |
| Schedule     | `ScheduleRow` (`work/schedules/schedule-list.tsx`) | `table`, `card`                         | Work › Schedules (`table`, `card` on a phone)                                                                                                                                              |
| Job          | The Jobs list entry (`work/jobs/jobs-panel.tsx`)   | `card`                                  | Work › Jobs                                                                                                                                                                                |
| Agent state  | `AgentStateRow` (`agents/agent-state-row.tsx`)     | `table` (stacked on a phone)            | Agents                                                                                                                                                                                     |
| Spend        | `LedgerRow` (`costs/ledger-tables.tsx`)            | `table`, `card`                         | Costs By issue (`issue`), By week (`week`), By pipeline and by model (`breakdown`), Spend by repository (`repository`); each `table`, `card` on a phone                                    |

One table, one panel and one status mark serve them:

- **Table.** `DataTable` (`data-table.tsx`) draws every table, and no
  component renders a `<table>` itself (rendered Markdown keeps its own
  tables). It is one treatment, `.data-table`: a display-face column head
  in dim ink over the structural hairline, rows on the subtle hairline with
  the shared hover tint, 10px either side of each cell (a 20px gap between
  columns, the first column on the panel's edge), a row head in the body
  (`<th scope="row">`) drawn as a cell, `.data-table__num` for right-aligned
  figures, and the compact density from Settings on every cell. Its props
  are the only variation: `minWidth` scrolls the table below that width,
  `visibleFrom` hides it below a breakpoint (where a list draws its `card`
  rows instead), and `stack` lays each row out as a card on a phone, with
  44px targets for its links (the operations panels'). A list keeps its own
  order, grouping and paging; the table only draws them.
- **Panel.** `OpsPanel` (`ops-primitives.tsx`) is every panel: the spine,
  then an optional head with an `h2` title, a count, trailing meta and
  trailing actions (the Sessions archive's view toggle). A panel without a
  title is a spine around its body (the Bridge previews, the message
  states). No component builds a panel from a Mantine `Card`.
- **Status mark.** `StateMark` (`ops-primitives.tsx`, `.ops-state`) draws
  every state: a run's outcome, state, result and execution phase, a work
  item's state, a session's liveness, a runner's state. Its tones are `ok`,
  `fail`, `warn`, `busy`, `idle` and `neutral`, and every state-to-tone map
  lives beside it. A Badge's colour is a literal or an identity map
  (pipeline, agent, source, decision kind), never a state (a GitHub issue's
  own open or closed tag stays a Badge). Each tone is 55% of the hue's
  `-6` step mixed into the scheme's ink (`--lcars-warning`, which is
  `yellow-6`, for `warn`), `busy` is the ink and `idle` and `neutral` are the
  dim ink. It is the mix the Work and Sessions tables' `.outcome-mark` drew,
  because it is the one that passes AA for text on every surface a mark sits
  on (WCAG 2 contrast ratio, computed from `theme.ts`; the tint is the 4%
  hover tint, the strong tint the 8% one):

| Tone (mix)                     | Dark: ground / tint / strong tint | Light: ground / tint / strong tint |
| ------------------------------ | --------------------------------- | ---------------------------------- |
| `ok`, green-6 55% (chosen)     | 9.64 / 9.09 / 8.37                | 7.79 / 7.15 / 6.55                 |
| `fail`, red-6 55% (chosen)     | 7.33 / 6.91 / 6.36                | 10.61 / 9.75 / 8.93                |
| `warn`, yellow-6 55% (chosen)  | 10.54 / 9.94 / 9.15               | 6.86 / 6.30 / 5.77                 |
| `busy`, ink                    | 17.53 / 16.52 / 15.21             | 18.35 / 16.85 / 15.43              |
| `idle`, `neutral`, dim ink     | 8.96 / 8.45 / 7.78                | 6.64 / 6.10 / 5.59                 |
| `ok`, green-5 60% (retired)    | 10.64 / 10.03 / 9.24              | 5.65 / 5.19 / 4.75                 |
| `fail`, red-5 60% (retired)    | 7.69 / 7.25 / 6.68                | 8.23 / 7.56 / 6.93                 |
| `warn`, yellow-6 70% (retired) | 9.08 / 8.56 / 7.88                | 4.95 / 4.55 / **4.17**             |

The retired `StateMark` mix put `warn` under 4.5:1 on the strong tint in
light mode; the chosen mix clears 5.7:1 everywhere.

A thing's state maps to one tone wherever it is drawn:

| Thing             | State → tone                                                                                                                                                                                                                                                                      |
| ----------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Finished run      | succeeded `ok`; failed `fail`; timeout and silent error `warn`; cancelled and running `neutral`                                                                                                                                                                                   |
| Work item         | running `busy`; parked `warn`; failed `fail`; done `ok`; canceled `idle`                                                                                                                                                                                                          |
| Logical work      | dispatching and active `busy`; human-needed `warn`; completed `ok`; anomaly `fail`; unavailable and unknown `idle`                                                                                                                                                                |
| Session           | live `busy`; blocked `warn` (named for what it needs); idle `warn` (waiting on its user); last turn failed `fail`, beside the liveness; stale `fail` (no watcher heartbeat, as an offline runner); ended `neutral` (a frozen watcher also reads ended, so it never reads healthy) |
| Item run          | pending `neutral`; running `busy`; finished `ok`, or `fail` as "failed" when its result is not ok; canceled `warn`; lost `fail`; result ok `ok`, not ok `fail`                                                                                                                    |
| Execution phase   | provider execution `busy`; every other phase `neutral`                                                                                                                                                                                                                            |
| Claimed-idle work | locked by an active run `busy`; reason finished `ok`; observing `busy`; every other reason `neutral`                                                                                                                                                                              |
| Runner            | online `ok`; busy `busy`; idle `idle`; starting `neutral`; draining `warn`; offline `fail`                                                                                                                                                                                        |
| Agent             | cooling down `warn`; working `busy`; waiting for a runner `neutral`; idle `idle`                                                                                                                                                                                                  |

What folding the rows changed on screen: nothing visible. Each list and preview draws the fields, links, marks, test ids
and classes it drew before. Two attributes were added: `data-status` on the
live-run and finished-run previews, as their table rows carry, and the test
id `item-session-<id>` on each of the item page's sessions. Every session link
encodes its id (`/sessions/<encoded id>`), as the item page's already did, and
so do a work item's title, claimed-idle work's session link and a schedule's
last item.

### CSS names

A class in `global.css` names a primitive (`console-workspace`,
`console-toolbar`, `ops-panel`, `ops-state`, `data-table`,
`segment-toggle`), a role (`preview-split`, `preview-pane`, `decision-queue`,
`show-all-link`) or a thing (`item-`, `session-`, `decision-`, `runner-`,
`schedule-`, `ledger-`, `spend-`). It never starts with a destination or route
name (`bridge`, `deck`, `inbox`, `queue`, `shuttlebay`, `work`, `sessions`,
`costs`, `settings`, `jobs`, `schedules`, `task`, `agents`, `detail`), and no
class but the frame's ends in `-workspace`. `design-system-contract.test.ts`
fails on either, and on any class a component writes that `global.css`, a
CSS module or its short list of unstyled hooks does not define, so a rename
cannot leave an element unstyled. Browser tests select panes by test id
(`decision-list`, `decision-detail`, `decision-rows`, `preview-list`,
`preview-detail`, `item-summary-identity`) or by region name, not by a class.

Recorded deviations:

- Live runs, finished runs, sessions, work items, decisions, item runs,
  schedules, spend and runners each draw their rows with their one
  component. `design-system-contract.test.ts` fails when another file
  draws one of their rows (by its row test ids and classes). A list keeps
  its own head, grouping, paging and disclosure; `RunsTable` and the
  ledgers' tables are lists that draw `RunRow` and `LedgerRow`.
- Not under the guard, each drawn once by one list:
  - A job's entry is an inline list item in `work/jobs/jobs-panel.tsx`
    with no test id or class of its own to guard; it becomes a row
    component when a second list draws jobs.
  - Deliverable attribution (`DeliverableRows` in
    `costs/spend-breakdowns.tsx`) lists publication references, not a
    spend group: one form, one list, no table to keep in step with.
  - The Codex token breakdown (`costs/codex-token-breakdown.tsx`) is a
    matrix of token fields by work type, one table with no card form.
- `SessionRow` takes one of three views of a session: the archive's row
  (`session`), a CLI session in flight (`cliSession`) or a session linked to
  a work item (`itemSession`, which carries only its title and status, and
  whether the item is still open). A form can show only what its view
  carries.
- Folded rows whose forms still differ in fields, each kept as it was before
  folding:
  - Sessions archive: the `table` row has no repository badge, model, turns
    or last-active time; the phone `card` has no run or host reference,
    tokens or start time, and shows only the latest PR with "+N earlier"
    where the table shows the latest three and any the find matched.
  - Bridge CLI sessions: the `card` shows identity, status, liveness, agent
    and repository with Open session and Open live, and leaves host, branch,
    PR, last-active time and artifacts to the `preview` (#3012); the
    `preview` links its title to the session page instead of Open session.
  - Live run: the `table` row has no repository badge; the `preview` has no
    reference link, phase blocks, runner, tokens or "session unavailable"
    note, and shows the session's reported cost where the table prices it.
  - Finished run: the `table` row has no repository badge; the `preview`
    has no reference link, cost or item link.
  - A run preview's log link keeps its dimmed Mantine look and has no
    `run-log-link` test id; the table's `ops-subtle-link` would change it.
- `ItemRow` takes four views of a work item (above); a view shows only
  what it carries, and each keeps the fields it drew before folding:
  - `item`: priority, repository and principal, the source issue, the
    event-driven operation, the title (linking `/work/<encoded id>`),
    pipeline (with a provider fallback), state mark (`done · report` for a
    report), execution status and waiting or updated age; the `card` has
    every field the `table` row has.
  - `stopped`: title (previewing through `?sel=`, opening the item page on
    a phone), repository, last result (`lost` without one), state and age,
    and cancel and redispatch naming the item, or the GitHub redispatch
    hint for a GitHub anchor; nothing for source-managed work. It has no
    priority, pipeline, state mark or execution status.
  - `claimed`: kind and repository badges, `#N title` (opening the item
    page), updated age, author, labels, GitHub link, the orchestrator's
    lock and claimed-idle reason marks, the latest session link, Close
    issue when the reason is finished, and the item menu.
  - `waiting`: kind and repository badges, `#N title` and `Open issue` /
    `Open PR` (both previewing through `?sel=`, opening GitHub on a phone).
    It has no age, author, labels or menu.
  - The kind badge is filled on `claimed` and outlined, a size smaller, on
    `waiting`, as each was.
- `DecisionRow`'s two views keep their fields: a GitHub decision has the
  author, the CI-running signal, the hidden-label count, a loader while its
  detail loads and the item menu (with its snooze); a native one has its
  pipeline, a report's settle time, `Read` for a report and a Snooze or
  Dismiss button. Neither gained the other's.
- `RunRow`'s two views keep their fields: the `itemRun` table row shows its
  state as text, with execution status, triage publication, input revision,
  executor, claimant, result mark, summary and references; the `run` card
  has a state mark, pipeline and generation badges, admission and lease
  times, parameters, execution status, provider fallback, events and the
  result with its references. The table has no events, lease or
  parameters; the card has no executor, claimant, triage publication or
  input revision.
- `ScheduleRow`: the `table` row shows enabled as `yes` / `no` text and
  the pipeline as text, and heads its repository group; the `card` shows a
  state mark and a pipeline badge, under its group's heading.
- `LedgerRow`: the `issue` and `week` cards drop Turns, as before; the
  `repository` card drops the seven-day meter and figures when they are
  unavailable and says so; the `breakdown` card has every field of its
  table row.
- Bridge and the Inbox keep different list-and-preview layouts (`split` scrolls
  with the page, `fixed` scrolls each pane), as before.
- The Inbox's decision list (`queue-workspace.tsx`, `.decision-queue__list`)
  is not an `OpsPanel`. Its head carries the signal bar's underline, the
  report toggle and the keyboard hint, and it sits in the `fixed` variant's
  own scrolling pane with the signal bar down the list; it borrows only the
  panel head's title, count and meta classes, which is all the contract test
  allows it.

What this changed on screen:

- On a phone, Shuttlebay, Work and its sub-pages, and Jobs meet the screen's
  edges and give every button a 44px target, as Sessions and Costs did.
- At 40em and below, the Work tabs above the workspace share four columns.
  Jobs lines up with Home, Issue sources spans the two middle columns and
  Performance lines up with Schedules. Work Home keeps its Work tools menu.
- Work's tables follow the compact density setting, as Sessions' and Costs'
  did.
- Costs' "no spend" note sits in the shared 14px inset (it was 18px).
- The Sessions archive's panel title no longer shrinks (`flex: 0 0 auto`, as
  Work's did).
- Panel-head counts never wrap (`white-space: nowrap`, as Spend by
  repository's did).
- Work's and Spend by repository's panel heads wrap on a phone, and Spend by
  repository's title no longer shrinks, as the Sessions archive's head did.
- Work's table hover tint is `!important`, as Sessions' was, so on a touch
  tablet at 48em or wider a tapped row keeps the tint until another is
  tapped.

What folding to one table, one panel and one status mark changed on screen:

- Every table draws the operations panels' column head: dim ink, 0.08em
  tracking, weight 600. The Work, Sessions and Costs ledger tables' heads
  were full ink at 0.04em. Every table's first column starts on the panel's
  edge (the data tables had 10px before it), and the operations tables'
  columns are 20px apart, as the data tables' were (they were 10px). Schedules, Spend by repository, the Codex token
  breakdown, the item page's Runs and the job credentials tables, which
  were plain Mantine tables, take the whole treatment, including the hover
  tint on every row (Schedules' stripes were already transparent).
- Text in an operations table that sets no size of its own is 14px, the
  data tables' size, not the page's 16px.
- `StateMark` draws the `.outcome-mark` mix (above). In dark mode `ok` and
  `fail` are a shade darker and `warn` a shade lighter on Bridge, Shuttlebay,
  Jobs and Schedules; in light mode all three are darker.
- States that were Badges are marks: a finished run's outcome
  (`FinishedRunRow`), a session's liveness (`SessionRow`,
  the session page header), and a work item's state and logical state (the
  item summary and the item page), and an item run's state and result, a
  run's execution phase and claimed-idle work's lock and reason (the item
  page's Runs, Work's claimed-idle list, every execution status). Their
  tones follow the table above.
- A session's liveness keeps the meaning its Badge had: idle `warn`, stale
  `fail`, ended `neutral`. The Sessions archive table drew idle `idle`,
  stale `warn` and ended `ok`; an ended session reading healthy was a wrong
  signal, since a frozen watcher also reads ended.
- Work's admitted queue and recent work, the Sessions archive, Spend by
  repository and the Bridge previews are `OpsPanel`s: the spine is a grid
  column rather than an inset bar, the head keeps its hairline without the
  12px gap under it, and the head's meta wraps instead of truncating.
- On a phone, Work's two groups are panels like the Sessions archive: the
  panel's spine runs down the group and its cards no longer draw their own.

### The page helper

`consolePage` (`apps/console/src/app/console-page.tsx`) is the only way a
routed page builds its frame. A page declares:

- its destination (`current`, the rail position it highlights; a drill-down
  names its parent), its title, and how many skeleton rows its first load
  shows;
- its access rule: `admin` (a login without the admin grant goes to
  `/login`), `signed-in` (no session goes to `/login`) or `login` (a session
  without a GitHub login goes to `/`). Bridge adds one rule of its own: a
  login whose landing page is `/work` goes there;
- optionally, saved-link redirects that run before the gate, for links that
  move whoever follows them (Bridge's stopped-work links);
- a render step, given the session and the route's parameters, that returns
  the subtitle, a title that replaces the declared one once data names the
  page (a session or issue title), the data age when the page shows cached
  data, its scope (the repository, and on Sessions and Costs the archive
  query), the utility options (quick task offered or not, its initial
  repository and source identities, whether refresh re-reads the
  authoritative queue) and the body.

The helper owns everything else: the first-load streaming boundary and its
fallback, which is the real header with the declared title and destination
over a skeleton of the declared rows; the gate; the rail, header and readout
strip; the utility cluster at both breakpoints, with the phone's destination
menu; and one function, `consoleNavigationHrefs`, that gives the rail and the
phone menu the same scoped targets. Those links keep the page's repository on Bridge,
Inbox, Work, Sessions and Costs, and the archive query (window `days`,
`source`, `issue`, `agent`, `q`) on Sessions and Costs. Shuttlebay's link is
always fleet-wide. Error, not-found and login pages use the frame without the
helper: they have no access rule or data, and login draws no header (#1809).

### The filter toolbar

`FilterToolbar` (`apps/console/src/app/filter-toolbar.tsx`) is the only filter
form. It is a GET form, so a choice works before hydration and lives in the
URL; selects and the window apply on change, find applies when committed,
and browsers without JavaScript get an Apply button. Its four shared
controls always read:

| Control    | Parameter | Label      | Options                                                                  |
| ---------- | --------- | ---------- | ------------------------------------------------------------------------ |
| Repository | `repo`    | Repository | "All repositories (N)", then each watched repository as `owner/name`     |
| Agent      | `agent`   | Agent      | "All agents", then the agent names the page can match                    |
| Window     | `window`  | Window     | The page's windows by their short labels (`1h`, `24h`, `7d`, `all`, ...) |
| Find       | `q`       | Find       | Free text; the page supplies the placeholder naming what it matches      |

A page declares which of the four it honours and their values, then its own
extras: inline controls, controls behind "More filters", its primary action
and trailing content (data age, Clear repository). It declares the URL state a
filter change keeps (`preserve`). The repository list is always the watched
repositories. The agent list is the dispatch pipelines on pages that list
runs or work items (Bridge, Shuttlebay, Work) and the session agents on pages
that list sessions (Sessions, Costs).

| Page                 | Shared controls                 | Extras                                                                                      | Keeps on a filter change         |
| -------------------- | ------------------------------- | ------------------------------------------------------------------------------------------- | -------------------------------- |
| Bridge               | agent, find                     | Clear repository, data age; Inbox summary as primary                                        | `repo`, `sel`                    |
| Shuttlebay           | repository, agent, window, find | window fixed to 30m, longer ones drawn disabled with a note                                 | —                                |
| Work                 | repository, agent, window, find | activity (hide internal, event-driven, all); More: state, principal; creation above filters | `sel`                            |
| Work › Issue sources | repository                      | tracker; Refresh as primary                                                                 | —                                |
| Sessions             | repository, agent, window, find | More: source                                                                                | `view`, `issue`, `window`, `sel` |
| Costs                | repository, agent, window, find | source; Export ledger as primary                                                            | `issue`                          |

No page renamed a parameter in this change, so every saved URL keeps its
filters.

Recorded deviations:

- Sessions and Costs submit their window as `days`, the session archive's
  window. On Sessions `window` already names the finished runs' own window
  ("Moving a list or a figure"), and Costs reads the same archive query, so a
  link between the two keeps one window.
- Bridge has no repository control (its scope arrives from navigation and
  "Clear repository" leaves it, #2533) and no window (it lists only what is
  live now).
- The Inbox filters the queue it already loaded in the browser, so its
  controls narrow instantly and keep `j`/`k` and `/` working; a GET form would
  reload the page on every keystroke. It keeps the same parameters (`repo`,
  `agent`, `window`, `q`), the same repository control and option text, and
  windows `1h`, `24h`, `7d` and `all`. Its agent list is the agents of the
  decisions loaded, and its find is labelled "Search the Inbox".

What moving onto the one helper and toolbar changed on screen:

- Sessions' find is labelled "Find", not "Search".
- Work's agent options read `x`, not `agent:x`; their values are unchanged.
- Issue sources' repository list starts "All repositories (N)", Repository
  comes before Tracker, the phone Filters count includes the repository, and
  browsers without JavaScript get an Apply button.
- Costs' toolbar reads repository, agent, source, window, find.
- Session detail and `/task` desktop rails keep the item's repository, as
  their phone menus did.
- Sessions' phone menu carries `q`, and its Costs link carries `repo`, as the
  rail does.
- Work's "More filters · N" counts only state and principal, the filters
  behind it; it used to add activity too.
- Work gains an Apply button for browsers without JavaScript, after its
  hidden implicit-submit button.

## Settings

Settings (`/settings`) holds preferences for this browser and account, and, for
admins, the controls that change how the fleet behaves. Each control is a
panel with its own Save button. It shows the saved revision, who saved it and
when, and rejects a save made against an older revision.

| Panel          | Controls                                                                                                                              |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| Review policy  | Automatic reviews, manual review labels and approval while paused ([policy](code-review-qualification.md#emergency-code-review-stop)) |
| Runner drivers | One select per coding agent: Off, All except reviews or All runs ([rollout](lifecycle-systems.md#rollout))                            |

The proposed **Hidden journeys** admin panel follows Runner drivers with
an Off/On select, Save and the enrolled count out of ten. Explain that Off
withdraws pending trial gates without a deploy. Show an unavailable state
without controls on read failure. Show no journey content. See the
[trial switch](lifecycle-systems.md#trial-switch).

When Runner drivers cannot be read, the panel says that new runs use the
one-shot CLI and offers no controls. The design prototype has no Settings
screen; these panels use the shared `OpsPanel` and form controls.

## Changing this

Every Console feature starts here, before any code: a new destination,
list, detail route, figure or Bridge summary is specified in this document
(and drawn in the design prototype, `design/README.md`) first, then built to
match. State the thing it owns and check the tables above: if the thing
already has a home, extend that home instead.

## Local sessions that need you

A workstation (CLI) session that is blocked on an approval or question dialog
is an Inbox decision, **Session blocked**, listed for a worker's terminal too.
It is listed with the GitHub and native decisions, drawn by `DecisionRow`, and
counted in the Inbox pill and the Bridge's decisions waiting, and requests an
[Inbox notification](inbox-notifications.md).

A session at its prompt does not need a person. One that finished or failed a
turn, read or unread, is never an Inbox item, is not counted and does not
notify: turns end all day and none of them is a decision. Bridge and Sessions
list active CLI sessions, and the session's page takes a message.

The session's own host reports the state
([session attention](lifecycle-systems.md#session-attention)); the Console
never infers it from telemetry liveness.

| Reason          | Meaning                                                                                                                                                                                                                                                    |
| --------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Session blocked | Its terminal shows an approval or question dialog, or, with no terminal known, its hooks report one that is still open. A Codex question counts while it is unanswered, though Codex goes on working or ends its turn. Listed for a worker's terminal too. |

A session leaves the Inbox when its dialog is answered, it ends or its
terminal closes. Nothing is dismissed from the Console except by Snooze, which
binds to that one dialog: a later one on the same session is listed again. A wait its host has not confirmed for
forty-five minutes is not listed, so a workstation that went offline leaves
nothing behind.

- **Row.** The reason, the session's title, what the session asks, or
  the status line a session set when there is no question to show,
  then the repository (the host for a session outside every repository), the
  harness, the host and how long it has waited. It sorts with human
  decisions.
- **Preview** (`?item=session:<id>`). The session through `SessionRow`'s
  `preview` form, the same component the lists use, then one row of
  buttons: **Open session** for the timeline and **Open live ↗**
  when the host's viewer can show its terminal; a session with no terminal
  known has none.
  Open live opens the terminal the host reported the wait from, in a new
  tab. It is a button here, so the preview leaves out its own inline Open
  live link and the action appears once. There is no Reply: a
  dialog takes a choice, not text, so it is answered in its terminal.
- **Filters.** Reason offers **Session blocked**. Agent matches the session's
  harness. A selected repository hides sessions of other repositories and
  sessions outside every repository. Find matches title, status, repository,
  host and branch.
- **Unavailable.** When the attention read fails the Inbox says so in its
  data warnings and notification accounting pauses; a failed read is never
  shown as no sessions blocked.

## Message a local session

An admin can type a message to a live workstation session without opening
its terminal. `/sessions/<id>` offers **Message session** in the Session
panel, under the session header, for a CLI session the telemetry shows as
live or idle. The Inbox does not offer it. Ended sessions, fleet sessions and
sessions on other sources do not offer it either.

The dialog is the shared reply dialog: one text field and **Send**. It
names the session and says that its host types the message into the
session's terminal as its next turn. It keeps the draft when sending fails
or the dialog is closed. A draft sent again unchanged is stored once, and
after a send the Console could not publish, sending it again publishes it.
An edited draft is a new message. When the earlier send expired or was not
typed, the dialog says so, keeps the draft and sends it as a new message the
next time.

The session page lists the last five messages sent to the session under
**Message session**, newest first, each with its sender, time, text and
outcome
([operator messages](lifecycle-systems.md#operator-messages-to-local-sessions)).
A message the Console could not confirm it sent says so until its host
answers or it expires. The list follows the page's own refresh as well as
its own sends. It keeps listing them after the session ends.

| Shown                                                                              | When                                                              |
| ---------------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| Sending…                                                                           | No outcome yet. The list refreshes itself until one arrives.      |
| Typed into the session                                                             | `delivered`.                                                      |
| Typed; no turn seen. Open the session to check.                                    | `unconfirmed`.                                                    |
| Not typed: the session was busy until the message expired                          | `busy`.                                                           |
| Not typed: it reached the workstation too late                                     | `expired`.                                                        |
| Not typed: `<reason in words>`                                                     | `undeliverable`.                                                  |
| Messages are off on `<host>`. Turn them on there with: `lcars session messages on` | `refused`.                                                        |
| Delivery failed: `<reason in words>`. Open the session to check.                   | `failed`. The host cannot always tell whether the text was typed. |
| Not sent: nothing left the Console                                                 | The Console could not publish it.                                 |
| No answer from `<host>`: its agent is offline or out of date                       | No outcome a minute after expiry.                                 |

While a message is sending, **Message session** is disabled and says why.

## Local and fleet handoff

A Work item's detail page shows its
[handoff record](lifecycle-systems.md#local-and-fleet-handoff) as one line
under the item's summary: **Taken over by** or **Handed to the fleet by**,
the session's title (its id when it has none), its host and when. An admin
gets the title as a link to `/sessions/<id>`. Anyone else sees the title and
host only for a session running in the item's repository. A takeover whose session has
ended says so: the record no longer holds the work. An admitted item no run
is working also shows the takeover command, `lcars work takeover <anchor>`,
with **Copy takeover command**; a running item offers none.

A CLI session's page lists the Work it took over or handed to the fleet
under the session header, newest first, each linked to its item. Nothing
here starts or stops a run, and the Console writes no handoff record: a
handoff is made from the session it speaks for.

## Shared Work questions

A native Work item shows the current [agent form](work-interactions.md) in
Work Home and item detail. A parked human decision offers the same controls
in Inbox. Keep field labels visible, retain drafts on invalid input and show
the accepted reply on resolution. A competing Slack answer closes the form.

## Failure groups and acceptance in Work

In Overview and Needs you, put recurring scheduled failures in a separate
Automation section below the developer lists. Keep developer task counts,
actions and filters independent. Inspect up to 200 recent permitted items
in scope with at most five store pages. Disclose the sample size and
any truncation. Group at least two failed scheduled repository jobs by UTC
creation day, job family (including numbered shards), executing pipeline,
result category and whitespace-normalized error. Keep other items separate.
Show the number of items and repositories, time range, shared error, links
to each item and available previous-day-of-execution outcomes for those jobs.
Grouping is evidence
of similarity only. Never infer a cause or retry from similarity alone. See Factory Performance for diagnosis and verified recovery.

Work detail shows acceptance for a delivered pull request and GitHub PR
detail shows its own. Include the same check in the Progress section of the admin task conversation. Link from workflow steps by captured merge commit. Load live GitHub evidence on demand through Check evidence. Show the reviewed revision,
review link, criteria, evidence, stale and unknown states separately from
merge status. Retain prior reviews as history. A missing review, failed
lookup or check without a result cannot establish success.

Save as regression case previews the repository and source revision. Manual capture requires
confirmation by an operator with Codex access. Automatic capture shares its identity after a corrected failed criterion. Both start normal Work to propose a fixture through a
protected PR. Use one deterministic Work id per repository, PR, head and merge time. Carry identifiers only across this boundary. For skill errors,
use the repository's existing eval suite and format. For product defects,
use the owning test suite. Keep raw sessions, private inputs, infrastructure
failures and credentials out of fixtures. Verify the failure and correction
where possible and report unavailable comparisons explicitly.

## Factory Performance

Work → Performance is an admin-only read of recent automation receipts.
Compare this and the preceding seven-day interval, disclosing sample limits.
On phones, place each metric above two equally wide columns. Label both
periods in every row and wrap the supporting figures without sideways scrolling.
Show links to source PRs, regression Work, diagnoses and retry progress.
Reading never starts Work.

- Verified deliveries have all criteria passed. Divide attributed session
  spend for priced verified PRs by those PRs, with price coverage and
  estimated shares disclosed. Use the existing cost ledger.
- First-attempt success means a verified PR whose first marked review
  approved that revision. Coverage counts passed criteria over all criteria.
- Human interventions count formal human change requests per delivery.
- Recurrence counts diagnosed failure signatures seen on a previous day
  in the sample. Recovery counts fully recovered groups over observed groups.
- Empty denominators and missing data stay unavailable. List incomplete,
  stopped and pending automation separately from successful outcomes.
