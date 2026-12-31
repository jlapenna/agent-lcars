# Work questions, Slack threads and Console forms

An agent asks once. The native Work conversation and its parked Inbox decision
show the same question as the Slack thread. The system also works without Slack.
A form has a stable request ID, a prompt, and one to eight labeled fields with
unique IDs. Supported kinds are text, number, date, choice, multiple and boolean.
Choose from explicit options, require a value where indicated and never accept
extra keys, credentials, privileged actions, remote code or agent-supplied markup.
This small declarative catalog maps to native web controls and Block Kit. A
question that needs context beside its controls is an
[interactive screen](#interactive-screens) instead. A draft stays private on
its device.

## Asking for an Inbox decision

When a requester has reserved a choice on native coding Work, use
`lcars work ask` with explicit options. Use `choice` for one selection or
`multiple` for a set. Name the consequences and recommend a path when useful.
Keep routine implementation judgement with the agent. Leave approvals and
credentials to their existing channels.

Check the inbox before parking. An unanswered form accompanies the same
`Human ask:` in the park outcome. Leave out duplicate `Human option:` buttons
when the form is active. The question alone does not park a run. If the form
is unavailable, keep the standard decision block. A continuation receives
the submitted values in the reply and should use them without asking again.

### Explaining a pause in Slack

For a Slack-origin task that parks without an outstanding form, show the
current run’s explicit `Human ask:` and validated choice labels as plain
text in the public thread. Write that first line for channel readers.
Explain what is blocked and the next action. A form already carries the
question. Do not repeat it or publish submitted values. Keep the supporting
handoff, transcript, subscription IDs and diagnostic output in Console.
If the agent declares an event wait, describe the wait without promising
automatic resumption. Without a public request, direct readers to the Work
item for details. Do not infer a request from free-form handoff text.

## Interactive screens

An agent can ask with a screen instead of a plain form: text, a comparison and
code beside the controls, and more than one way to submit. The screen is an
[A2UI 1.0](https://a2ui.org/specification/v1.0-a2ui/) `createSurface` message,
so an agent writes a published format and LCARS adds no UI language of its own.

```json
{
  "requestId": "mongo-upgrade",
  "prompt": "How should NewsBlur's MongoDB get from 7.0 to 9.0?",
  "surface": {
    "version": "1.0",
    "createSurface": {
      "surfaceId": "mongo-upgrade",
      "catalogId": "lcars.jlapenna.net:question/v1",
      "dataModel": { "path": ["Step through 8.0 and keep the data"] },
      "components": [
        {
          "id": "root",
          "component": "Column",
          "children": ["why", "path", "notes", "go", "wait"]
        },
        {
          "id": "why",
          "component": "Text",
          "text": "9.0 will not start on a 7.0 data directory."
        },
        {
          "id": "path",
          "component": "ChoicePicker",
          "label": "Upgrade path",
          "variant": "mutuallyExclusive",
          "options": [
            {
              "label": "Step through 8.0 and keep the data",
              "value": "Step through 8.0 and keep the data"
            },
            {
              "label": "Start fresh and delete the data",
              "value": "Start fresh and delete the data"
            }
          ],
          "value": { "@path": "/path" }
        },
        {
          "id": "notes",
          "component": "TextField",
          "label": "Notes",
          "value": { "@path": "/notes" }
        },
        { "id": "go-label", "component": "Text", "text": "Use this path" },
        {
          "id": "go",
          "component": "Button",
          "variant": "primary",
          "child": "go-label",
          "action": { "event": { "name": "upgrade" } }
        },
        { "id": "wait-label", "component": "Text", "text": "Stay on 7.0" },
        {
          "id": "wait",
          "component": "Button",
          "child": "wait-label",
          "action": { "event": { "name": "stay" } }
        }
      ]
    }
  }
}
```

`lcars work ask --file` takes either shape. `prompt` stays required: it is the
`Human ask:`, the notification text and the accessible name of the screen.

### The question catalog

LCARS renders one catalog, `lcars.jlapenna.net:question/v1`, and refuses a
screen that names another or uses a component outside it.

| Component       | Use                                                                           |
| --------------- | ----------------------------------------------------------------------------- |
| `Column`, `Row` | Layout. A row wraps when it is narrow                                         |
| `Text`          | Markdown text without raw HTML or images, with safe HTTPS links formatted     |
| `Code`          | A copyable block in Console and a code block in Slack. It never runs anything |
| `Comparison`    | Two to eight labeled rows                                                     |
| `Checklist`     | One to eight items, each checked or unchecked                                 |
| `Link`          | An HTTPS link without credentials, showing its host                           |
| `TextField`     | Text (`shortText`, `longText`) or a `number`. `obscured` is refused           |
| `DateTimeInput` | A date, with `enableDate` and without `enableTime`                            |
| `ChoicePicker`  | One (`mutuallyExclusive`) or several (`multipleSelection`) options            |
| `CheckBox`      | Yes or no                                                                     |
| `Button`        | Submits the screen with its event name                                        |

`Code`, `Comparison`, `Checklist` and `Link` are LCARS components; the rest keep the names
and properties of the A2UI basic catalog. An option's `value` equals its
`label`, so the agent receives the words the person chose. The only function
is `required`, in an input's `@checks`. There are no remote catalogs, images, raw HTML, or styles beyond `variant`, and a
label cannot be bound to data. Each input binds one distinct top-level path,
which is its answer key. A screen has one to eight inputs or at least two
buttons, one to four buttons, at most 40 components and 16 KiB. Every
component is reachable from `root` exactly once.

Only the single `createSurface` message is accepted. To change a question, ask
a new one after the first is answered; the one-open-question rule and the
immutable request ID apply unchanged. The renderer is LCARS's own, built from
Console controls, so a screen looks and behaves like the rest of Console.

### One answer path

The server compiles a screen into the same typed fields a form has, plus its
buttons, before storing it. Validation, the first-valid-answer rule, receipts,
resuming the run and `lcars work inbox` therefore have one implementation. The
answer carries `action`, the pressed button's event name, with `values`. The
server rejects an action the screen did not offer. A `required` check applies
to the `primary` button only, so a person can decline without filling in the
rest.

A button is a reply, never an authorization. Privileged approvals keep
`Human approval:` and their existing channel, and a screen that asks for a
credential is refused in review as a form is.

### Where a screen appears

- **Console:** in place in the Inbox detail and the task page, not behind a
  dialog. In the Inbox detail the open question comes before the handoff. When it is answered, the controls give way to who answered and which
  button they pressed.
- **Slack:** the thread shows the prompt, the screen's `Text`, `Comparison`,
  `Checklist`, `Code` and `Link` content in order, its inputs, its own buttons
  and a link to the item. A form shows its inputs and one Send answer button. Pressing a
  button sends the answer, as in Console; there is no second step. Only when a
  required input is empty or a value does not fit does the press open a dialog
  instead. It keeps what was entered, lists the inputs that button uses, and
  its submit button carries the pressed button's label. Slack limits that to 24
  characters, so a longer label is shown in full above a Send answer button. An
  input the person cleared stays cleared. Nothing is sent before
  that. A message posted before inputs were shown in the thread uses the same
  dialog. An input is marked optional only when it has no `required` check.
  Content past 9,000 characters is cut with a note that it continues in LCARS.
- **Inbox API and older clients:** the prompt and compiled fields.

### Runs that work on a GitHub issue or pull request

An implementation run anchored to a GitHub issue or pull request can ask with
a form or a screen exactly as native coding Work can. The question is keyed by
the task: `owner/repo#number` stands where native Work uses its ID. An answer to
a parked run resumes that run through the same reply admission as a
`Human option:` button, so it needs the item open with `status:needs-human`.
The answer is not posted to GitHub. The public park comment still carries the
`Human ask:`, so a reader without Console access can see what is blocked;
`verify-outcome.sh`, `/review-park`, and the runner's `gh` wrapper refuse a
GitHub park or `status:needs-human` handoff that lacks a valid `Human ask:`
header line or passes an unexpanded `@file` path as literal text.
Review and report runs keep their existing handoff.

While the question is open and unanswered, Console shows it in place of the offered choices
and the Answer agent button, and refuses a plain Console or API answer. A new
GitHub comment that would continue the parked run still does. It starts a new
round, and the question closes unanswered. Slack threads belong to native Work,
so these questions do not appear there.

## Protocol

POST JSON to `/api/work/v1/interactions`. Use the Work bearer or same-origin
session for human reads and answers, and the active native run token for agent
commands. The generated Work contract defines the wire shapes. A run can ask,
send a short public update or read input only on its own current coding task.
Operators and Console admins can read interactions by Work ID or
`owner/repo#number` within their repository scope; only an operator for that
repository and pipeline can submit an answer (`work.reader` remains restricted
to the ownership queries in `OPERATIONS.md`). Slack operations are internal to
Console. Only verified Slack deliveries can enter the Slack handler. Resolve a
permitted actor for the enrolled app, team and channel at the server. Recheck
current Work grants, pipeline and repository on every write.

One open question per task. The run ID and request ID identify its immutable
version. The latest public `say` update (Markdown text and any A2UI
presentation surface) stays readable in Console across continuation rounds and
after completion or cancellation — including for read-only Console viewers —
until a later round publishes a newer update, while Slack threads keep each
round's card posted once without repeating earlier rounds' updates. Only the first valid submission wins, recorded with channel and actor.
Replaying its request ID with identical content is safe. Reject stale, changed,
cross-item or unauthorized submissions. Concurrent submissions serialize with
the owning task and run. Explicit submission sends typed values to the agent.
A plain note cannot supply a form answer. A live answer stays available to
the active worker at its next inbox checkpoint. Reading is non-destructive.
Only `inbox --ack <questionId>` marks an answer consumed. If the run parks
without consuming a live answer, its completion report resumes the work with
that answer at once; the maintenance pass only retries what that missed. A
parked answer uses a stable reply key and expected parked run ID. Never start a concurrent round. Canceled
or superseded work rejects new answers. Keep pending inputs and delivery
receipts separate from conversational text and never log their contents.

## Dedicated Slack installation

The dedicated jlapenna app sends Events API and interactive requests to
`POST /api/control-plane/slack/webhook` in Console. Verify the Slack v0
signature over the bounded original body and reject timestamps more than
five minutes in the past before decoding JSON or form data. Answer URL
verification only after authentication. Acknowledge accepted messages
after durable enqueue on the existing webhook queue. Its OIDC-authenticated
`POST /api/control-plane/slack/process` admits messages and publishes the
current public thread view. Open modals and validate submissions inline.
Bind actions to their thread, actor and question. Never copy answer values
into cards. Ignore `note:` replies. Check membership, private channel name
and sharing status before using the bot. Use the Work outbox and pending
interaction notices to request refreshes. No separate worker is required.

Treat the
verified root timestamp as an opaque string. Normalize inbound Slack wire
formatting in root and reply text into Markdown before admission: convert
`<https?://...|label>` to `[label](url)` (or bare `url` when the label merely
repeats the address, and restore the plain filename when Slack auto-linked a
single-dot source file such as `<http://slack-blocks.ts|slack-blocks.ts>`),
`<https?://...>` to `url`, `<mailto:...>` and `<#C...|name>` to readable text,
and unescape `&amp;`, `&lt;` and `&gt;` while preserving inline and fenced code.
Reserve a Work ULID once per app,
team, channel and root. Duplicate root delivery reuses that admission. Replies
resolve the existing binding and never start a second item; a reply in a thread
with no LCARS root binding settles as a no-op once any queued root admission
window (the 24-hour webhook queue retry budget plus Slack's 1-hour delivery
window) has passed, while a bound thread whose task mint is still retrying
continues to defer on `NOT_FOUND`. Ignore bot echoes
and edits. A running reply becomes input. A parked reply resumes its exact
round. A completed item requires deliberate follow-up. Use a thread action to
open the modal and check the actor again at submission. Keep the result in
the thread. Send only public questions, updates and bounded status metadata.
When a `slack-deliveries` reservation stays in `sending` past 30 seconds after
an interrupted delivery worker, reconcile it to `uncertain` so later thread
updates and status edits proceed without replaying an ambiguous post.

### Thread controls

Keep thread controls on the first LCARS reply. Leave the human root intact.
This acknowledgement has one compact section with the current state, any
current run's bound or merged GitHub pull-request link (`owner/repo#number`), an Open
in LCARS link and a Status button. The state says whether the work is queued,
working and since when, waiting on checks and review after a ready pull-request
handoff, waiting for an answer, paused, completed, failed or
canceled. Edit it in place as the state changes, under the same lease as the
root reaction so an older refresh never replaces a newer state. Status opens a
private view of the current Work state without posting a reply. Retries, refreshes and resumes keep the same
acknowledgement. Even if the first delivery already has a question or result,
put the controls first and keep them off that content.

Below it, show progress as the agent's text without a running label. A change
in state alone must not repost that text. When a run hands off a ready pull
request without having posted a public update, announce the formatted pull
request once as waiting on review and checks; when that run finishes `done`
with a merged pull request, include its formatted link (and short merge commit
when known) on the completion update rather than posting a bare status line.
When a `deliverable: report` run settles `done` with verified `report` findings
and has not posted a public update for that round, project its Markdown report
(noting if the report was recovered, bounded to Slack's 9,000-character and
50-block limits, with a link to read the full report in LCARS) on the
completion card. If the update has already appeared and there is no
pull-request merge or unannounced report to publish, send only the final
status. Render agent Markdown — updates, prompts, screen `Text`,
pause explanations and status dialog details — as `verbatim` Slack `mrkdwn`
after escaping `&`, `<` and `>`, so raw HTML and Slack broadcast or user tokens
stay literal text. Format safe HTTPS Markdown links (`[label](https://...)`)
and bare HTTPS URLs as clickable links, append the target host when link text
names another origin, and leave non-HTTPS or credentialed targets unlinked.
Split long text across 3,000-character sections without cutting inside a link
or code fence. Each open question
has one thread message, with its inputs and buttons below its content.
Parking the run, retrying delivery or sending progress must not repeat the
question. Once answered, superseded or closed, edit that message in place to
retire its buttons. An answered question says that the agent has the reply and
will post when it finishes or needs the person. Preserve the public question
and omit submitted values.
Track only the public prompt and delivery metadata needed for the edit.

An authorized click on an obsolete question's button explains privately that
the question is closed and links to the item. Never open a newer question
from an older button. Older Status buttons use the same private view.
Continue to enforce actor, thread, run and question checks at submission.

Slack publishing is opt-in. Keep the legacy Sprinkles webhook completely
separate by checking the immutable origin principal before any delivery.
Never reassign historic threads. Disable the old intake and drain outstanding
Sprinkles work before retiring the old grant and receiver. New traffic must
never fall back to that webhook. Disabling Slack intake leaves Console usable.

### Repository routing

Every participating repository has its own private channel in the jlapenna
workspace. The mapping is one-to-one. Reject duplicate channel IDs and duplicate
repository names ignoring case. Resolve the exact team, app and channel ID
before admission or delivery. No global repository default or message prefix
can override this policy. Persist the binding with its original repository
and refuse drift. The initial pair is #agent-lcars and jlapenna/agent-lcars.

## Operating a thread

Use the human root for a single LCARS lifecycle reaction. Use eyes while
queued, gear while executing, question while waiting for input, a check
for done and a cross for failure. Cancellation clears the reaction. Change
only reactions owned by the bot. Reaction failures must leave message and
question delivery available. Require reactions:write on the installation.

The private Status dialog shows current activity, elapsed round time, any
current run's bound or merged pull-request link, latest
public update, pending question or public wait reason and the Work link.
A failed outcome includes a safe category and next step in the thread and
dialog. Never copy raw run output or diagnostics. Persist an answer receipt
by Work, run and question so the original prompt reads **Answered** even if
the next run has already started. Reserve **Question closed** for unanswered
retirements.

Offer retry for failed work, cancel for live or parked work and a deliberate
follow-up for completed work or a pause without a form. Require explicit
confirmation inside the private dialog and text for a follow-up. Recheck
the submitting user, operator grant, application, channel, thread, repository,
state and exact run before applying an action. Enforce the expected round at
the task mutation. Reject stale decisions, deduplicate repeated deliveries
and never use a follow-up to answer an outstanding form. Use existing Work
admission and audit paths. Keep operational controls off later messages.

## Public update content

An agent presents progress and results with `lcars work say --file` by
returning standard Markdown or an [A2UI 1.0](https://a2ui.org/specification/v1.0-a2ui/)
`createSurface` message — never Slack-specific markup:

- **Markdown:** `{ "requestId": "...", "text": "..." }`, up to 4,000
  characters, using `[label](https://...)` for links alongside lists, emphasis
  and code.
- **A2UI presentation surface:** `{ "requestId": "...", "surface": { ... } }`
  (with optional Markdown `text`), naming catalog
  `lcars.jlapenna.net:present/v1` and using the display components (`Column`,
  `Row`, `Text`, `Code`, `Comparison`, `Checklist` and `Link`), up to 40
  components and 16 KiB, with every component reachable from `root` once and no
  inputs, buttons or `dataModel`. Keep decisions in `lcars work ask`.

```json
{
  "requestId": "result",
  "text": "Formatted Slack links and added A2UI presentation.",
  "surface": {
    "version": "1.0",
    "createSurface": {
      "surfaceId": "result",
      "catalogId": "lcars.jlapenna.net:present/v1",
      "components": [
        {
          "id": "root",
          "component": "Column",
          "children": ["checks", "pr"]
        },
        {
          "id": "checks",
          "component": "Checklist",
          "items": [
            { "text": "Slack link formatting tests", "done": true },
            { "text": "Console A2UI presentation tests", "done": true }
          ]
        },
        {
          "id": "pr",
          "component": "Link",
          "text": "Pull request #4476",
          "url": "https://github.com/jlapenna/agent-lcars/pull/4476"
        }
      ]
    }
  }
}
```

Console renders Markdown updates and `Text` components with `ConsoleMarkdown`
(images hidden and raw HTML escaped) and shows A2UI presentation surfaces in
place on the Work item. Slack renders the same Markdown and A2UI components as
`verbatim` `mrkdwn` sections, code blocks and formatted HTTPS links within the
9,000-character content budget. New `say` updates accept only Markdown `text`
and A2UI presentation surfaces (`blocks` payloads are rejected on write, while
previously stored items with `blocks` remain readable in Console and Slack).
No arbitrary HTML, raw Block Kit, actions or scripts. Require HTTPS links
without credentials.
LCARS never copies an implementation run's raw final response into a thread, so
an implementation agent that finishes native Work a person asked for or
answered publishes the result with `lcars work say` first (whereas a
`deliverable: report` item projects its verified `report` deliverable when no
`say` update was sent for that round). Without a public update, merged pull
request or verified report, the thread ends with only the final status.
Keep private screenshots behind authenticated links. An update ID cannot be
reused with different content within the same run.

## Invitation onboarding

Configured channel IDs keep priority. When discovery is enabled, invite
the installation to a private, unshared channel named for an enrolled
repository under the configured owner. The first valid root from an
authorized operator verifies membership and channel identity and binds the
channel ID and repository one-to-one. Do not infer a route from a reply,
a bot, a shared channel, a name collision or an unknown repository. Reject
renames and revalidate the current policy before delivery or action.
Removing the discovery policy disables discovered routes.
