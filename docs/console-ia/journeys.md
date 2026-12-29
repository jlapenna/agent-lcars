# Developer journeys

Part of [Console information architecture](../console-information-architecture.md). The paths a developer follows across pages.

## Developer journeys

Work Home is the developer workspace. It uses the shared header and destination
rail, then the Work sub-navigation, then a toolbar with the queues (Overview,
Needs you, In progress, Results) and the repository choice. Keep automation and
diagnostics separate. Use the shared login, role gates and account menu. Keep
forms in dialogs; a quick task started on Work Home opens there.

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
[message limits](../lifecycle/provider-drive.md#what-can-steer-a-run) does not. The agent reads the
reply during its current run; if that run finishes first, the reply starts the
next one. Say so in the confirmation, stay on the task, and offer no new
session, since the message joins the one at work. Other running work cannot
receive a follow-up until it stops.

**Canceling native work.** In Work, Full details, stopped cards and their
preview, **Cancel** opens **Cancel work?**. Name the item and explain that
stopping it keeps its conversation in Results. Opening, closing, pressing
Escape or choosing **Keep working** makes no change. **Cancel work** sends
one request for the displayed item and round. Disable repeat submission while
pending, allow retry after an error and reject stale confirmations.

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

**Reply on GitHub.** In Full details, Work and Inbox, label the action
“Reply on GitHub” and the field “GitHub comment”. Before submission show
`owner/repo#number` and explain that everyone who can read the issue or pull
request can see the comment under the operator's GitHub identity. Use
“Post comment” for a comment alone and “Post and hand off to [agent]” for
an assigned or selected agent. Update the label as the selection changes.
Posting precedes the handoff request. Keep “Answer agent” and native replies
separate from this action.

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
a production rollout. Show “Workflow failed” for a completed console workflow
failure, including on a fresh lookup. This does not establish an outage.
A green workflow without a successful serving check remains unverified.
A fresh lookup takes precedence in the stage while history retains the exact
recorded attempt link. These observations never change the item's state.
See [deploy observations](../github-app-webhook-events.md#deploy-observations).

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
  the only rows with an action control. The whole row opens the task, so
  its control names what opening it is for (Answer, Review) and never an
  operation it does not perform: a failed run's row says Review, not Retry.
  When nothing is waiting, say so in one line.
- **In progress** and **Results** rows are compact: the state first, then
  the title. A pull request names its own state (Agent working, Blocked,
  Checks failed, Draft, Checks running, Open); native work says Queued or
  Running, then Completed, Report or Canceled. Blocked is a pull request
  with `status:blocked`: an obstacle the agent cannot resolve on its own
  prevents progress. Review and CI waits do not qualify, and the label alone
  never puts it in Needs you. They have no action control: the row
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

**Focused task layout.** Use the space beside the Work navigation rail rather
than centering a narrow task inside another constrained column. In a wide
workspace, the conversation and a compact current-status panel sit side by
side beneath the task heading. The panel owns the current update, decision,
actions, contextual starts and delivery evidence; the main column owns the
conversation and any interactive screen or presentation. An interactive
exchange may expand across the workspace before its history. Constrain prose
line length independently of code and tables. Keep the conversation in one
chronological column at every width, with human and agent turns stacked.
Additional workspace width never creates parallel message columns.
In smaller workspaces, status
and actions precede the conversation in document order. Every action and
piece of evidence remains reachable at short heights and browser zoom;
neither layout pins a tall summary over the thread.

**Readable replies and reading position.** Work conversations, Full details,
Inbox Recent messages and Sessions Latest use the same form-answer projection.
Render a stored form answer as
its question, optional selected action and labeled values, with readable
boolean and multiple-choice values. Recognize only the published
`question`/`action`/`values` envelope; ordinary text, unrelated JSON and
malformed payloads retain their original text. This is a display projection:
stored replies and original session transcripts do not change. Full details
keeps a recognized envelope available in an **Original reply** disclosure;
ordinary replies remain directly readable without an extra disclosure.
On a first visit to a task with multiple rounds, enter at the latest round;
an outstanding decision stays at its current question and actions.
Keep earlier rounds above it in the same chronological column. An explicit
fragment takes precedence. Remember each task's reading position within the
browser tab and restore it on return, reload and live refresh. New rounds
must not pull a reader away from an earlier message. Missing or unavailable
browser storage must not prevent opening or reading a task.

**Phone navigation.** Below 48em, collapse Work's secondary pages behind
**Work pages**, labeled with the current page, and collapse the queue and
repository controls behind a scope control that names both current values.
Opening either reveals the existing links and selectors with keyboard access.
Keep the shared header and **New work** control, task heading, return link
and task action accessible. Wider screens show the same controls directly.

**Complete status updates.** A current-update summary may start at three
lines, but must have an explicit **Show full update** control. Expand the
same text in place, including any verification limits, and offer **Show
less**. Expansion must remain keyboard operable and must let a panel that
outgrows the viewport return to ordinary document scrolling.

**Repository overview.** Choosing a repository (`?repo=owner/name`)
brings its questions, open pull requests, active work and recent results
together, in that order. Pull requests linked from its tasks' results are
reference: collapse them behind their count below Results. Preserve
repository scope in New work, group links and the return path from a
conversation.

**Actions.** Open creation, edits, replies and follow-ups in dialogs.
Use **Retry** for the same native retry action in Work, stopped-work rows and
Full details, with **Retry requested** as its acceptance feedback. Keep the
existing admission and session choices. Never offer a Retry the server is
known to refuse. The item read names why in `retryBlocked`: `job` for a
repository job's run, which also takes no reply, so the page says to start a
new run from Work → Jobs; `delivery` for an item whose pull request is still
being delivered, which takes a reply instead, so the page says so. A refused
request is explained in a sentence, never as the refusal code the API
returns (`task-busy`). The creation dialog is **New work** and takes the full
view at every width, unlike the centered reply, follow-up and edit dialogs.
Its submission says **Start work** for a change or **Start report** for a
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
[`libs/work/README.md`](../../libs/work/README.md#work-origin)), and every list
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
   The screenshot picker is always shown with the description, never inside a
   disclosure. From 48em up, show every option expanded: agent, priority, start
   time, fallback routing and issue filing. On narrower screens fallback routing
   stays behind a disclosure, and a dialog opened into the workspace also
   folds the options under a summary naming the agent and priority.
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
