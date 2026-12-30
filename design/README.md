# LCARS console design prototypes

Browser-renderable design prototypes for the LCARS console. Open the HTML files
directly (they load bundled fonts from `assets/fonts/` with no build step).

`assets/icons/app-icon.svg` is the installed-app icon. Its glyph stays inside
the central 80% maskable safe zone. Re-render `apps/console/public/icon-192.png`,
`icon-512.png`, `apple-touch-icon.png` (180px) and `favicon.ico` (16/32/48px)
from it when it changes. In the [web app manifest](../apps/console/src/app/manifest.ts),
set each PNG’s `?v=` value to the first eight hex digits of its SHA-256 digest
for both regular and maskable icons. [Chrome checks icon URLs](https://developer.chrome.com/blog/improvements-to-web-app-updates)
to detect changes for installed apps. Keep the manifest URL and app ID stable.

[`assets/icons/github-avatar.svg`](assets/icons/github-avatar.svg) is the
transparent GitHub App avatar source: the same glyph geometry and colors as
`app-icon.svg`, with its background rectangle removed and the view box tightened
to leave at least 10% padding on each side (the star fills 80% of the height).
[`assets/icons/github-avatar.png`](assets/icons/github-avatar.png) is its
512×512 PNG export, ready to upload in the GitHub App's **Display information**
settings. Regenerate it from the SVG after changing the source, preserving alpha:

```bash
node -e 'require("sharp")("design/assets/icons/github-avatar.svg").png().toFile("design/assets/icons/github-avatar.png")'
```

[`developer-work.html`](developer-work.html) owns Work Home's content: the
list, the focused task and their controls. Its own frame and side rail are
superseded (maintainer decision, 2026-12-28): Work Home draws the shared header
and rail from `fleet-console.html`, the Work sub-navigation, and a toolbar with
the queues and the repository choice, so navigation does not change between
pages. Its sample tasks and simulated actions illustrate the developer flows.
In the app a row opens its task before any mutation. GitHub controls depend on
the viewer's role and available evidence.

The list has two weights. Needs you is the lead: a gold spine, the question
or failure as the headline, the task title beneath it and the only action
controls on the page. In progress and Results are quiet one-line entries that
start with their state and open the task. Overview shows five of each with a
link to the rest. The [reading order](../docs/console-ia/journeys.md#developer-journeys)
owns the rule.

Lead a focused task with the current decision and its actions. Only the
Needs you queue moves to the next task after a successful resolution.
Keep its position and previous/next controls together. Contextual starts
open the New work dialog with an editable reference. In the Progress section, follow
each pull request through review, checks and merge to dated deployment
evidence. Keep missing verification visible. The [developer journeys](../docs/console-ia/journeys.md#developer-journeys)
define when these controls are available.

Focused tasks fill the workspace beside the navigation rail. At a workspace
width of 72rem or more, the conversation occupies the flexible main column
and current status, actions, contextual starts and Progress occupy a 20–24rem
side panel. The title and return navigation align with the workspace. Prose
stays within 72ch while code, tables and interactive presentations can use
the main column. The conversation stays in one chronological column at every
width, with each human turn above its agent reply. Additional workspace width
is for status, actions and evidence, never parallel message columns.
Keep actions reachable without pinning an entire tall
summary over the thread. Smaller workspaces stack status and actions before
the conversation and use document scrolling. Interactive screens always
retain the main column's width and may expand the exchange across the workspace
before its history. The prototype demonstrates running, decision,
completed and failed tasks with the same responsive structure.

Work pages and queue/repository controls collapse into labeled disclosures
below 48em, keeping the shared header and New work available through the first
action in its three-dot menu. From 48em up, New work remains a visible header
button. Form answers read as a question, action and field values; their stored envelope remains
available in Full details. Long tasks without an outstanding decision enter
at the latest round on a first visit and preserve the reader's per-task
position on return and refresh,
without changing chronological order. Current-update previews expand in
place through Show full update and Show less, and tall expanded panels use
document scrolling. The developer prototype owns these content behaviors;
the shared fleet prototype owns Work's compact navigation treatment.

The form-answer presentation is also shared by Full details, Inbox Recent
messages and Sessions Latest. Full details retains an Original reply
disclosure for the exact stored envelope, and session transcripts retain
their original content. Existing latest-message and opt-in Follow behaviors
remain in place on those other surfaces.

Completed tasks have one **Follow up** action. Its dialog keeps one instruction
draft while choosing **Continue this task** (the default) or **Create a separate
task**, shows the latest agent response, and names the submission **Continue
task** or **Create task**. Continuing keeps the conversation; a separate task
links back to its source. Session choice applies only to continuation.

Use **Retry** consistently in Work and Full details. The **New work** dialog
submits **Start work** or **Start report** according to the chosen outcome.
A pull request with failing checks offers one **Request a fix** contextual
start; omit its generic PR start and avoid repeating the fix in Progress.

`fleet-console.html` owns the remaining console routes: its elbow rail,
header, workspace frame, panels and tables are what the routes are built to,
at three widths — desktop (64em and up), tablet (48–64em: compact elbow,
destination pills, readout strip) and phone (below 48em: destinations in the
⋮ menu, filters folded behind **Filters**, tables reflowed into rows). Its
numbers are sample data, and it shows only what the console renders: a readout
with no honest source is left out of both.

The prototype and the console must say the same thing. Change the design
first: a layout or behaviour change lands in the prototype in the same PR as
the console change (or before it), and a console change that departs from the
prototype updates it there too. A maintainer's decision about the console
outranks an older drawing — record it here rather than let the two disagree.
Decisions the prototype already carries:

- Developer groups Work, Inbox, Sessions and Artifacts. Diagnostics groups Bridge,
  Agents, Shuttlebay and Costs and adds runners and tokens to the frame.
  The rail links to the other workspace and the menu lists its destinations.
  Compact menus show both groups. Settings opens from
  the ⋮ menu. Agents shows the Agent state table (state, runs and sessions
  now, provider queue, last 24 hours, last run) above Active dispatches and
  CLI sessions, whose left edges line up with it.
- Jobs lists all registered jobs, including disabled and invalid sources, with
  search and state filters. One selected detail holds the overview, definition
  review and latest run. Overview previews a scheduled audit graph or a
  single-area repair example. Latest run shares the Work timeline, with the job
  trigger, overlap or fallback, decision waits, report links and recorded
  outcome. Phones return to the list with All jobs. Repository
  installation is a separate explicit action and never implicitly enables jobs.
  Review is bound to the installed definition digest. Production uses the
  allowed-repository selector and existing refresh API; prototype source previews
  and simulated confirmations illustrate state changes, not additional APIs.
- Jobs exposes a Credentials administration view for secret metadata, version
  upload/promotion and credential-set consumers. The prototype uses only
  simulated values; production requires the explicit secrets administration grant.
- Work includes an Issue sources sub-page for GitHub and Linear. Each row
  uses one stable identity/actions grid: source link, title, state, repository
  and related Work at the leading edge; session choice and primary **Run
  source** aligned at the trailing edge. **New work draft** is secondary and
  opens an editable source-linked task. Phones stack these areas deliberately.
  Grants, admission checks and fresh-session/agent choices remain in force.
  Source refresh never dispatches work.
- Jobs is a Work sub-page, not a destination
  ([`docs/console-information-architecture.md`](../docs/console-information-architecture.md)).
  Home, Items, Workflows, Schedules, Jobs, Issue sources and Performance share the Work sub-navigation.
  The prototype starts at `#work`. Use `#work/items`, `#work/workflows` (dependency graph, step plans, proofs and sample outcomes), `#work/schedules`,
  `#work/jobs`, `#work/issues` or `#work/performance` for the other pages.
- Work Home shares the console header. The cross-repository queue and
  repository overview open one task conversation through review and delivery.
  Creation and steering forms open in dialogs. Items owns search and filters.
- Items hides internal work by default: LCARS's built-in maintenance
  (summaries, issue triage and the follow-ups it starts by itself). Scheduled
  jobs and everything a developer started stay listed. Its Activity control
  offers "Hide internal work", "Event-driven work" and "All work", and the
  line under the list counts what is hidden and links to all work. Stopped
  work follows the same rule
  ([internal work](../docs/console-ia/journeys.md#developer-journeys)).

- Work detail folds earlier rounds and technical evidence. Actions and
  deliverables follow the latest exchange, ahead of source and run history.
  After Source, Timeline shows the request, setbacks and recovery, decisions,
  and the agent's outcome. A decision wait includes the question and, after
  a matching reply, the elapsed wait and when work resumed. Follow a generated result to the full answer
  in its conversation round. Deliverables also links each output report to
  that round. Label previews, recovered reports and incomplete recipe coverage
  wherever the report appears. Expand **Event log** for every UTC observation
  and links to the runs.
  **Session history** groups runs under their provider session, latest
  first. Each group shows run times and links, the reason for a fresh
  start or the strongest evidence of reuse, and permitted transcript links.
  Earlier groups fold into compact summaries, including on phones.
  The conversation shows each round as its human turn, the agent's turn and, under
  the agent's turn, a disclosure with two small dim lines of what the run's worker saw the agent
  do: its tool calls by kind, then the harness, stop reason, tokens, context,
  cost and turn time. A round with no record shows neither line. The lines
  wrap anywhere, so a phone never scrolls sideways for them. Every word in
  them comes from a closed list; none is the agent's. The token total is
  left out only when it is exactly input plus output: a harness may count
  cache reads and writes in its total and not in its input, and then the
  total leads the counts. The prototype draws both cases as two rounds in a
  panel below the item groups; production shows them on the Work item's own
  page.
- Work detail shows a handoff under the item's title: **Taken over by** or
  **Handed to the fleet by**, the local session, its host and when. An item
  no run is working offers `lcars work takeover <anchor>` to continue it in
  a local session; the Console itself writes no handoff. The prototype
  draws the record on a failed item and the command on a waiting one.
- A CLI session row offers **Open live ↗** beside **Open session** when the
  session runs in a terminal its host's viewer can show (a herdr-core pane on
  a host with a configured Ovis). It opens that pane in a new tab, straight
  from the browser to the host, so it is one tap from the list on a phone. A
  row without such a terminal keeps the single action. When two sessions name
  one pane, only the one most recently seen in it carries the link.
- Bridge shows what is in flight: active dispatches with the deploy waits
  and blocked items beneath them, and CLI sessions beside, after one row of
  summaries, a count linking to every other destination and LCARS system:
  Bridge is the console's overview. Agents' summary counts agents working,
  waiting for a runner and cooling down; Reviews gives the review budget left
  this hour; Schedules, Jobs and Issue sources each summarise their Work
  sub-page. The Active dispatches footer links to Work, Schedules, run
  outcomes in Sessions and event-driven Work. Work carries its own time
  filter. Work details show admitted source
  revisions and activity.
- The Bridge has no repository select; its panels summarise the whole fleet.
- Every toolbar control applies on change; there is no Apply step.
- On phones the Inbox list and selected detail grow with their content; the
  document owns vertical scrolling. The Back bar stays available while reading
  a long detail. Desktop keeps independently scrolling list and detail panes.
- A local session blocked on a dialog is an Inbox decision: **Session
  blocked** (an approval or question dialog). Its detail offers **Open
  session** and Snooze, and says what clears it. **Open live ↗** is a button in
  the same row when the host's viewer can show the terminal. A session at its
  prompt is never an Inbox item; its own page takes a message.
  The host reports the state from herdr-core's own status, so answering
  the dialog there clears the row here.
- Inbox defaults to pending decisions. Completed reports open through their
  separate count button or the reason filter, with a return to decisions.
  Report permalinks remain readable without changing the list filter.
- The Developer header offers **New work** on every Developer page, including
  Settings and detail pages, for a signed-in login with `work.operator`.
  Below 48em (768px), hide the standalone button and put New work first in the
  existing ⋮ menu. The top row keeps the title/live status, Refresh and one
  menu trigger, giving the recovered width to the title. At 48em and above,
  retain the visible button and omit the menu action. Both open the same
  full-viewport dialog with repository and source context preserved. Close the
  menu before opening its dialog and return focus to the ⋮ trigger on dismissal.
  Diagnostics never offers New work. `fleet-console.html#settings` demonstrates
  the same shared-header behavior on Settings. The header also carries the ⋮ console
  menu (Share, **Settings** linking to `/settings` where users find browser
  preferences and account identity and admins also see **Review policy**, the
  hourly review budget and **Coding agents**, Sign out, the GitHub repository link, plus the
  destinations on phones, where the pills fold away), desktop account identity (the initials avatar alone; the login and grants
  are listed on Settings),
  and the live status, which reads "Snapshot · loaded …" on routes without a
  stream.
- A client navigation keeps the current page on screen until the next one
  is ready; it never swaps in a skeleton or a generic loading frame. The
  control that started it carries the wait: the clicked pill flashes once the
  wait outlasts 120 ms (held lit under reduced motion), and a destination
  chosen from the ⋮ menu spins its trigger. Hard loads still stream page skeletons.
- Sessions' finished runs keep their own window (1h, 24h, 7d, all) in a
  sub-navigation row above Recent completions, whose head counts the listed
  runs; "N merged · 24h" appears there only for a selected repository.
- Inbox speaker links open the corresponding archived turn in context, with
  a visible focus indicator. Show a small window first, **Show more context**
  when available, and **Show full timeline** to resume ordinary paging.
  Distinguish prompts and closing replies. Summarize adjacent completed
  tools in expandable rows and leave failures and pending calls visible.
  Place a collapsed **Session outline** above the timeline. Show numbered
  jumps with short labels for prompts, replies, failures and subagents.
  Open the selection in context with a visible focus indicator. Keep long
  commands and file changes within the panel, mark failures in text and
  color, and let users expand the recorded output.
  Session detail keeps the loaded-event controls
  and offers **Search full archive** and **Export full ATIF** while pages
  remain. Show progress and **Cancel** in place during a full read.
- A session page (`#sessions/run`, `#sessions/failed`, `#sessions/local`)
  reads in the developer's order: **Standing** (the state in a sentence, the
  declared status, where it runs, and the page's only actions: Message
  session, Open live ↗, Open task, Continue locally), **Latest** (the closing
  message open, earlier ones folded), **Results** (pull requests, branch,
  commits, artifacts, handoffs), **Plan**, **Transcript**, then **Session
  details**, a closed disclosure holding identity, usage and environment.
  The [session page](../docs/console-ia/lists-and-pages.md#session-page)
  owns the order and the sentences.
- Sessions renders its newest ~200 sessions (whole issue groups, each
  capped at its 50 newest with the rest counted) and links **Show all** to
  the full window. Group headings always count the issue's real total.
- Costs' by-issue disclosure carries the next 85 issues and ends with
  **Show all**, which reopens it holding every issue. A hidden row still
  ships in the page, so a disclosure is not a free place to put hundreds.
- The data-warnings band appears only when a source is missing, stale or
  partial. With no warnings the frame starts at its toolbar or content.
- Panels the first drawing lacked are drawn in its language: the Bridge's
  CLI sessions, Post-Deploy Actions and Blocked; Shuttlebay's provider
  admission; Work's recent work, Stopped work and Claimed but idle, and its
  Schedules sub-page; Sessions' by-issue groups and recent completions; the
  Costs ledger (spend summary, breakdowns, deliverable attribution, by issue
  and by week).

The [console design rules](DESIGN.md) apply to both prototypes and the console.
[`theme.ts`](../apps/console/src/app/theme.ts) defines the palette and type.
[`global.css`](../apps/console/src/app/global.css) assigns the semantic roles for each color scheme.

| Artifact                                             | Purpose                                                             |
| ---------------------------------------------------- | ------------------------------------------------------------------- |
| [`DESIGN.md`](DESIGN.md)                             | Canonical console design system rules and contrast guidance         |
| [`lcars-core.css`](lcars-core.css)                   | Shared font faces and dark/light tokens for the prototypes          |
| [`fleet-console.html`](fleet-console.html)           | Full console dashboard / overview mockup                            |
| [`artifacts.html`](artifacts.html)                   | Artifacts page and its states; its frame illustrates the shared one |
| [`agent-lcars-ui-kit.html`](agent-lcars-ui-kit.html) | Component and pattern reference sheet                               |
| [`brand-spec.md`](brand-spec.md)                     | Design brief: voice, palette direction, constraints                 |
| `assets/fonts/`                                      | Subset webfonts used by the artifacts (see licenses)                |

`*.html.artifact.json` sidecars are OpenDesign metadata and can be ignored by
readers.

## Provenance

This directory is the OpenDesign project `agent-lcars` (discovered via
`design/.open-design/project.json` under the `agent-lcars-repo` project
location `~/p/agent-lcars` on pike). Generated with OpenDesign from the brief
in `brand-spec.md`. The in-repo snapshot is the source of truth: prototypes may
be edited in OpenDesign or directly, and either way reach this folder only
through a normal PR — nothing here is committed out-of-band, and `main` plus CI
gate every change.

### Worktree-isolated OpenDesign runs

Use the shared `open-design` skill from `repo-tools` to run OpenDesign in a
linked git worktree (`POST /api/import/folder` scratch project +
`POST /api/runs`, visual screenshot verification, and temporary project cleanup)
without mutating the primary checkout's `design/` directory or repointing the
shared `agent-lcars` project.

## Font licenses

The subset fonts (Antonio, IBM Plex Sans/Mono) are redistributed from
[Google Fonts](https://fonts.google.com/) under the SIL Open Font License 1.1.
See [`assets/fonts/FONT-LICENSES.md`](assets/fonts/FONT-LICENSES.md).

### Shared readability contract

The header's sole h1 shows the full meaningful route/detail title in normal
flow. It wraps and grows instead of truncating. Reserve commands as a group;
at narrow widths the full freshness state, time and Pacific zone sit below
the title and commands. Verify 320/390/768/820/1024/1280px and short heights in
both schemes. The one elbow and phone New work menu placement stay shared.

Work's enduring request, status, action and delivery regions use the shared
ground and Work route tokens; only active/hover/selected states use tint.
Conversation prose, including Full details, stays within 72ch while code and
tables can use their own width. The actual wide-content scroller is named,
keyboard-focusable and outlined with shared focus tokens, with a scroll hint
only while needed. Inline prose/metadata links remain underlined.

Below 1024px and on coarse pointers, real controls and choice labels have
44px targets. Jobs Repository sources and Settings notification text wrap
without clipping. Warning text uses scheme-aware ink; numeric columns align
right; operator dates show Pacific with an exact machine-readable instant.
Banner, rail and main landmarks remain coherent. Credentials demonstrates
loading, empty, denied and unavailable reads; generic errors retain Retry and
an identifier without guessing a cause. See DESIGN.md for the owning rules.

`artifacts.html` remains the canonical Artifacts list: new feedback first,
listening only where feedback is new, quiet records grouped by Pacific day,
repository/session provenance, tool/version, updated time and public-copy
state. The shared-frame prototype links to that same screen rather than
maintaining the retired six-column list. No previews, comment counts, search
backend, row menus or Console artifact detail page are implied.
