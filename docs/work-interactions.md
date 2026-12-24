# Work questions, Slack threads and Console forms

An agent asks once. The native Work conversation and its parked Inbox decision
show the same question as the Slack thread. The system also works without Slack.
A form has a stable request ID, a prompt, and one to eight labeled fields with
unique IDs. Supported kinds are text, number, date, choice, multiple and boolean.
Choose from explicit options, require a value where indicated and never accept
extra keys, credentials, privileged actions, remote code or agent-supplied markup.
This small declarative catalog maps to native web controls and Block Kit. No
client needs a general UI interpreter. A modal draft stays private on its device.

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

## Protocol

POST JSON to `/api/work/v1/interactions`. Use the Work bearer or same-origin
session for operators and the active native run token for agent commands.
The generated Work contract defines the wire shapes. A run can ask, send a
short public update or read input only on its own current coding Work. The
operator can read and answer by Work ID. Slack operations are internal to Console. Only verified Slack deliveries
can enter the Slack handler. Resolve a permitted
actor for the enrolled app, team and channel at the server. Recheck current
Work grants, pipeline and repository on every write.

One open question per Work. The run ID and request ID identify its immutable
version. Only the first valid submission wins, recorded with channel and actor.
Replaying its request ID with identical content is safe. Reject stale, changed,
cross-item or unauthorized submissions. Concurrent submissions serialize with
the owning task and run. Explicit submission sends typed values to the agent.
A plain note cannot supply a form answer. A live answer stays available to
the active worker at its next inbox checkpoint. Reading is non-destructive.
Only `inbox --ack <questionId>` marks an answer consumed. A parked answer uses a stable
reply key and expected parked run ID. Never start a concurrent round. Canceled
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
verified root timestamp as an opaque string. Reserve a Work ULID once per app,
team, channel and root. Duplicate root delivery reuses that admission. Replies
resolve the existing binding and never start a second item. Ignore bot echoes
and edits. A running reply becomes input. A parked reply resumes its exact
round. A completed item requires deliberate follow-up. Use a thread action to
open the modal and check the actor again at submission. Keep the result in
the thread. Send only public questions, updates and bounded status metadata.

### Thread controls

Keep thread controls on the first LCARS reply. Leave the human root intact.
This acknowledgement has one compact section with an Open in LCARS link
and a Status button. Status opens a private view of the current Work state
without posting a reply. Retries, refreshes and resumes keep the same
acknowledgement. Even if the first delivery already has a question or result,
put the controls first and keep them off that content.

Show progress as the agent's text without a running label. A change in state
alone must not repost that text. If the update has already appeared, send
only the final status. Keep agent text in plain text blocks. Each open question
has one thread message with a single Answer button attached to the prompt.
Parking the run, retrying delivery or sending progress must not repeat the
question. Once answered, superseded or closed, edit that message in place to
retire the button. Preserve the public question and omit submitted values.
Track only the public prompt and delivery metadata needed for the edit.

An authorized click on an obsolete Answer button explains privately that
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

The private Status dialog shows current activity, elapsed round time, latest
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

A native agent may add an ordered, bounded list of structured blocks to
the text and request ID in `lcars work say`. Use summaries, checklists,
comparisons, screenshots and linked deliverables. The Work page and Slack
render the same validated data, with plain text as the fallback. No arbitrary
HTML, Block Kit, actions or scripts. Require HTTPS links without credentials.
Keep private screenshots behind authenticated links. An update ID cannot be
reused with different content.

## Invitation onboarding

Configured channel IDs keep priority. When discovery is enabled, invite
the installation to a private, unshared channel named for an enrolled
repository under the configured owner. The first valid root from an
authorized operator verifies membership and channel identity and binds the
channel ID and repository one-to-one. Do not infer a route from a reply,
a bot, a shared channel, a name collision or an unknown repository. Reject
renames and revalidate the current policy before delivery or action.
Removing the discovery policy disables discovered routes.
