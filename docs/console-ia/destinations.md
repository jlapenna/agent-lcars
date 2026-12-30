# Destinations

Part of [Console information architecture](../console-information-architecture.md). Every destination, its workspace and Settings.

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

Below 48em, an authorized Developer page offers **New work** as the first
action in its three-dot menu. The phone header keeps Refresh and that one
menu trigger beside the title, leaving the recovered width for the title.
At 48em and above, New work remains a visible header action. Both entry points
open the same full-viewport dialog with the current repository and source
context; dismissing a phone-menu launch returns focus to the three-dot
trigger. The creation grant still controls availability, and Diagnostics
offers no New work action.

| Destination | Owns                                                                                                                                     | Route         |
| ----------- | ---------------------------------------------------------------------------------------------------------------------------------------- | ------------- |
| Bridge      | The overview: a summary of every other destination and LCARS system, and runs and CLI sessions in flight, deploy waits and blocked items | `/`           |
| Inbox       | Decisions waiting on a person, local sessions blocked on a dialog, and finished reports                                                  | `/inbox`      |
| Shuttlebay  | Runner lanes, hosts, admission and capacity                                                                                              | `/shuttlebay` |
| Agents      | Each coding agent's state now (see [Agents](lists-and-pages.md#agents))                                                                  | `/agents`     |
| Work        | Work items in every state, and what creates them                                                                                         | `/work`       |
| Sessions    | Finished runs and the session archive                                                                                                    | `/sessions`   |
| Artifacts   | Documents and files agents made, with new feedback and who is listening                                                                  | `/artifacts`  |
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

Issue sources keeps each source's reference, title, state, repository and related
Work together in a consistent identity area. Its aligned action area contains
the existing agent/session choices and primary **Run source** action. The
secondary **New work draft** opens an editable task with its source context;
it is distinct from direct admission. On phones these areas stack in that
order. Grants and admission checks remain authoritative, and refresh never
dispatches work.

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

Workflows has one list and one selected parent (`?id=<ULID>`). Show the deadline, concurrency, conditions, per-step state, reason, evidence and links to native items. Creation accepts the [workflow plan](../workflows.md) as JSON. Operator access is required.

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

## Artifacts

Artifacts (`/artifacts`) is in the Developer workspace, after Sessions
([`artifacts.html`](../../design/artifacts.html)). It is a list of pointers: a
row opens the artifact in its own tool, never a Console viewer. A row shows the
artifact, what made it (repository, then the session or Work title), the tool
and version, and when it was updated, in Pacific time.

**New feedback** is its own panel at the top. Only its rows say whether anyone
is listening, and those with nobody listening come first with the page's one
red label. The rest follow newest first, grouped by day, and mark only what is
public: a link to the copy, which says when it was made from an older version.
A quiet row never says that nobody listens or that its tool reports no
feedback, because most rows would.

The toolbar has two toggles, New feedback and Public, with their totals, and
the tool; a phone shows all three. **Show 30 older** extends the list in place.
On a phone a row is the title, then what made it, then tool, version and time.
The meanings are in
[artifacts.md](../artifacts.md#81-the-artifacts-page-new-feedback-and-listening).
The External artifacts sections on other pages say each row's feedback and
listening.

## Settings

Settings (`/settings`) holds preferences for this browser and account, and, for
admins, the controls that change how the fleet behaves. Each control is a
panel with its own Save button. It shows the saved revision, who saved it and
when, and rejects a save made against an older revision.

| Panel         | Controls                                                                                                                                  |
| ------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| Review policy | Automatic reviews, manual review labels and approval while paused ([policy](../code-review-qualification.md#emergency-code-review-stop))  |
| Coding agents | One On or Off select per coding agent; Off stops starting its runs ([details](../lifecycle/provider-drive.md#turning-a-coding-agent-off)) |

When Coding agents cannot be read, the panel says that no new runs start and
offers no controls. The design prototype has no Settings
screen; these panels use the shared `OpsPanel` and form controls.
