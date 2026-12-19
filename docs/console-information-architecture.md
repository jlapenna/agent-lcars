# Console information architecture

This document owns what each Console destination shows and where a thing can be
opened. [`design/DESIGN.md`](../design/DESIGN.md) owns how it looks.

The rule: **each thing has one list and one detail page. Every other screen
links to it with a count.** A second rendering of a list, or a second page for
the same item, is a bug even when both are correct.

This is the contract the Console is being moved onto. Until the last change
lands, a route that still differs from it is unfinished work, not an exception.

## Destinations

The rail has six destinations. Settings is reached from the console menu.

| Destination | Owns                                                            | Route         |
| ----------- | --------------------------------------------------------------- | ------------- |
| Bridge      | Runs and CLI sessions in flight, deploy waits and blocked items | `/`           |
| Inbox       | Decisions waiting on a person, and finished reports             | `/inbox`      |
| Shuttlebay  | Runner lanes, hosts, admission and capacity                     | `/shuttlebay` |
| Work        | Work items in every state, and what creates them                | `/work`       |
| Sessions    | Finished runs and the session archive                           | `/sessions`   |
| Costs       | Spend and token ledgers                                         | `/costs`      |

Work has four sub-pages, shown as one sub-navigation row on each of them:

| Sub-page      | Shows                                                        | Route             |
| ------------- | ------------------------------------------------------------ | ----------------- |
| Items         | Admitted queue, stopped work, claimed idle work, recent work | `/work`           |
| Schedules     | Recurring native work                                        | `/work/schedules` |
| Jobs          | Repository jobs, their sources and credentials               | `/work/jobs`      |
| Issue sources | Issue sources that admit work                                | `/work/issues`    |

The row shows all four sub-pages to every visitor and marks the current one;
`/work/jobs/credentials` marks Jobs. Each sub-page keeps its own access rule
and says so when a login lacks it: Jobs needs `work.operator` with the `goose`
pipeline, its credentials view `secrets.admin`.

Jobs and Schedules group visible entries alphabetically by full repository
name, preserving list order within each group. Schedules without a readable
target remain actionable in a final “Repository unavailable” group.

`/agents`, `/jobs` and `/jobs/credentials` are retired. They redirect to `/`,
`/work/jobs` and `/work/jobs/credentials`, keeping their query string, so a
saved link still lands on the same content.

## One home per list

| List                        | Home                   |
| --------------------------- | ---------------------- |
| Live runs                   | Bridge                 |
| Active CLI sessions         | Bridge                 |
| Deploy waits, blocked items | Bridge                 |
| Decisions                   | Inbox                  |
| Runner fleet                | Shuttlebay             |
| Admitted work items         | Work                   |
| Stopped work                | Work                   |
| Claimed, idle work          | Work                   |
| Recurring work              | Work › Schedules, Jobs |
| Finished runs and outcomes  | Sessions               |
| Spend                       | Costs                  |

A destination that does not own a list may show its count as a link to the
home, never its rows. Bridge does this through its destination summaries.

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

The item page has, in order: the summary, the source (issue or native
description, with edit where allowed, then any source activity), the item's
actions, then Conversation, Runs, Sessions and Deliverables. A section the
anchor's data cannot supply (a GitHub anchor's edit form, a native item's review
wait) is absent rather than rendered differently.

A selection pane (`?sel=` on Bridge, `?item=` on Inbox) is a preview of the
page, not another page. It renders the item through the same summary component
that heads the page, adds only the actions that belong to its surface (a
decision reply on Inbox, cancel and redispatch for stopped work), and links to
the page through that summary's title. A GitHub item's decision card (Inbox,
and a Bridge post-deploy or blocked item, which never reaches the Inbox) keeps
the controls the page does not carry - retrigger, the reply hand-off and the
local-agent prompt - until the page carries them. A run or session row
previews through the same row component the lists use.

## Figures

Fleet-wide figures are drawn once, by the frame, on every route:

- The rail, and below 1024px the readout strip, carries runners online, queue
  depth, tokens over 24 hours and merges over 24 hours.
- The destination rail carries decisions waiting on Inbox and live runs on
  Bridge.

A route shows figures only for its own subject. Costs shows spend. Shuttlebay
shows capacity. Bridge's subject is the fleet at a glance, so it shows one row
of destination summaries: a count and a link for each other destination. A
figure appears once on a page outside the frame; a summary does not repeat a
count that a panel or toolbar on the same page already shows.

## One scaffold

Every routed page is declared the same way:

- One page helper owns the streaming boundaries, the authentication gate, the
  header and the utility cluster. A page supplies its destination, title,
  subtitle, access rule and body. It does not render the utilities twice for
  desktop and phone, and it does not name its own utility or workspace classes.
- One workspace frame (`ConsoleWorkspace`) with a detail variant. A route does
  not wrap it in a route-named copy.
- One filter toolbar. Repository, agent, window and find use the query
  parameters `repo`, `agent`, `window` and `q` on every route that filters, with
  the same labels and option text. A route omits a control it cannot honor; it
  does not rename one.
- One row component per thing: item, run, session. A list picks columns and
  density, not a different component.
- One table, one panel (`OpsPanel`) and one status mark (`StateMark`).
- Route-named CSS is the exception. A rule in `global.css` names a primitive,
  not a destination.

## Changing this

Adding a destination, a list or a detail route starts here. State the thing it
owns and check the tables above: if the thing already has a home, extend that
home instead.
