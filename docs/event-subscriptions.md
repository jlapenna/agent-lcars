# Event subscription addresses and agent-authored actions

An agent can watch an object without waking itself up for a comment it just posted. If two sessions and a person use the same GitHub or Outline account, each session should still hear from the other two writers.

## Register a watch

The CLI, workstation socket and Work API accept `lcars://<source>/<object>/<id>`, or `lcars://hook/<name>[/<object>]` (no object-type segment) for registered webhook sources. The source registry owns each object's ID format, event kinds, outcomes and terminal events. Percent-encode a literal `#` as `%23`. A quoted URI can carry `kinds`, `until`, `exclude-self`, `exclude-actors` and `deliver`. Each option may appear once across the URI and structured options. List options take comma-separated values.

```sh
lcars watch 'lcars://github/pr/example/widget%2371?kinds=comment,merged&exclude-self=true'
```

Equivalent legacy keys, GitHub URLs and URI registrations share a subscription ID. An explicit account exclusion applies to everyone using that account. Exact self-exclusion compares a session ID and host, or a native Work ID across runs. An eligible event that ends the watch always reaches the subscriber.

## Repeating a watch

The same request returns the same public subscription ID. After a watch ends or
is removed, a new registration can reuse that ID with a different `createdAt`.
Settlement and deletion apply only to the registration that the Console read.
A host cleaning up a failed preview attachment or ended session supplies
`expectedCreatedAt` on DELETE. A mismatch or replacement between authorization
and deletion returns HTTP 409. The caller must read the current watches before
retrying.
New session registrations retain their receipt format for their lifetime.
Their deliveries carry `subscriptionCreatedAt` and a successful session
DELETE returns the same `createdAt`. These fields are optional for rolling upgrades.
The host scopes cancellations, terminal notices, coalescing and delivery receipts
to the registration. Late messages and retries for an old registration must
neither silence a new watch nor revive the old one. Existing watches keep their original format, delivery IDs
and suppression records across upgrades. A refused or unavailable
DELETE must not cancel the local watch.

If a scoped session DELETE succeeds but the response is lost, the owning host
can repeat the request and recover the same cancellation. The Console keeps
the last 128 explicit deletions per host for replay for up to one hour. A new
registration clears that ID's receipt. A natural end does not create one.
An absent watch without a matching receipt still returns HTTP 404.

During a rolling upgrade an older Console can refuse a guarded preview cleanup.
The host retries that cleanup with the original registration timestamp while
the agent is running. It never retries without the guard or resends a successful
session-end report to clean up listeners.

## Refused session watches

Only a host's events agent reports that a session is idle or has ended, and it reports only that host's own CLI sessions. A session that LCARS started as a run never produces those events, so the Console refuses a watch on one with HTTP 403. Watch the run's pull request, issue or Actions run instead. A session with no telemetry yet is accepted.

## Refused pull request watches

A pull request outside the App's repositories is watched by the host's events agent through its GitHub CLI. The agent confirms a watch only after the event stream is attached and the pull request's current state is read and accepted. It decides within 90 seconds, before the command gives up, so a watch that failed is never confirmed later. Otherwise `lcars watch` fails, removes the new registration and names the cause: `watch not confirmed (<reason>): <what it means>`. The agent's log carries the same `reason`.

| Reason               | Cause                                                            |
| -------------------- | ---------------------------------------------------------------- |
| `host-limit`         | The service has no process or memory room for another listener   |
| `gh-missing`         | The GitHub CLI is not installed for the service                  |
| `gh-signed-out`      | Its login is missing or expired                                  |
| `not-enabled`        | The account has no access to GitHub event subscriptions          |
| `subscription-limit` | The account holds GitHub's maximum number of event subscriptions |
| `rate-limited`       | The account is over its API rate limit                           |
| `not-found`          | The account cannot see the pull request                          |
| `timed-out`          | GitHub did not answer in time                                    |
| `gh-failed`          | The GitHub CLI failed in another way                             |
| `read-failed`        | The pull request's state was not readable                        |
| `report-failed`      | LCARS did not accept that state                                  |
| `reconnecting`       | The stream dropped while the watch was being confirmed           |

Reasons come from this fixed list. GitHub's and the CLI's own output is neither logged nor shown.

GitHub streams one pull request per request, so each watched pull request holds one `gh event listen` process, shared by the host's sessions. Every `gh` the agent starts runs with `GOMAXPROCS=1`: a listener then holds about 3 tasks and 15 MB, where Go's default took up to 16 tasks. State reads run at most four at a time, so a restart that restores every watch does not exceed the memory limit. The service's task and memory limits still bound how many pull requests a host can follow.

## Delivery channels

The host submits a notice through the harness's own input API when it can.
Typing into a herdr-core terminal is the fallback. The
[`channel` facet](hooks-telemetry-design.md#31-harness-capability-record)
records what each harness offers.

| Harness     | Native delivery                                                           | Receipt                                                       | Without it                        |
| ----------- | ------------------------------------------------------------------------- | ------------------------------------------------------------- | --------------------------------- |
| Claude Code | Attached mod: `$.prompt.submit`, working or idle                          | The call resolves when the prompt enters                      | `PostToolUse` hook, then terminal |
| OpenCode    | Attached plugin: `ctx.session.synthetic`, working or idle                 | `session.inbox.delivered` with the same ID                    | Terminal at a prompt              |
| Pi          | Attached extension: `pi.sendMessage`, working or idle                     | `message_start` carrying the notice ID                        | Terminal at a prompt              |
| Codex       | App-server daemon: `turn/steer` while working. App-server queue when idle | Client message ID in thread history                           | `PostToolUse` hook while working  |
| Antigravity | `PreInvocation` hook while working                                        | The hook confirms after it writes                             | Terminal at a prompt              |
| OpenClaw    | Attached plugin: `enqueueSessionEvent`, working or idle                   | `accepted` resolves when the session's queue takes the notice | Waits for the plugin to attach    |

### Sessions without a terminal

LCARS records when it finds a session in no herdr-core terminal. An attached
session does not need one. For the others, the session's own hooks say whether a
turn is running, and a turn with no hook event for an hour no longer counts as
running. While the turn is `blocked` on a prompt, its notices wait.

| Harness                 | Turn running              | Idle                                           |
| ----------------------- | ------------------------- | ---------------------------------------------- |
| Codex                   | Steer, then the hook      | App-server queue, which Codex drains when idle |
| Antigravity             | `PreInvocation` hook      | Not delivered: `not-addressable`               |
| Claude Code, unattached | `PostToolUse` hook        | Not delivered: `not-addressable`               |
| OpenCode, unattached    | Plugin, after a tool call | Not delivered: `not-addressable`               |

**Open gap:** nothing LCARS may use wakes an idle Antigravity session outside a
terminal. `agentapi send-message` can, but only with a token that Antigravity
gives its own tool commands. LCARS does not copy that token into a service.
`agy acp` is not a way in either. On agy 1.6.4 it loaded a conversation that an
interactive session had open and ran a turn there, but in its own process: the
open session never showed the turn and, asked afterwards, did not know of it.

### Attached sessions

Claude Code, OpenCode, Pi and OpenClaw load LCARS code in the session's own process. That
code attaches to the host's events agent, so delivery needs no terminal. It
runs no helper process.

The agent serves HTTP on `notices.sock`, beside `events.sock` in the same
owner-only directory. Every request is a `POST` with a JSON
body. `client` is a random ID that a session process picks once and sends each
time:

| Path      | Body                                                              | Answer                                            |
| --------- | ----------------------------------------------------------------- | ------------------------------------------------- |
| `/attach` | `{ sessionId, client, runtime, state, delivered, submitted }`     | A stream of `{ ids, text }` lines, one per notice |
| `/state`  | `{ sessionId, client, state }`, `state` being `idle` or `working` | `204`                                             |
| `/ack`    | `{ sessionId, client, ids, ok }`                                  | `204`                                             |
| `/detach` | `{ sessionId, client }`                                           | `204`; the stream ends                            |

- **Reconnecting.** The agent ends each stream after nine minutes, because
  Claude Code allows a request ten, and the session attaches again at once. When
  the agent is not there, the session retries with backoff for about a minute
  and then waits for its next turn to start or end. Each time it attaches, the
  next outage gets a full minute of retries again. Nothing polls.
- **Receipts.** `ids` are the receipt IDs of the notices in `text`. The session
  sends `ok: true` once the text has entered the conversation, never when it is
  only queued. `ok: false` means the harness refused it, and the notice is
  released for another attempt.
- **No repeats.** A session remembers its last 256 IDs and sends them on
  `/attach` as `delivered` or `submitted`. The agent counts a `delivered` ID as
  received, and waits for a `submitted` one instead of sending it again. Delivery
  is still at least once: a session process that dies between submitting and
  acknowledging forgets both, and the notice can be repeated when it resumes.
- **Idle only.** `--deliver idle` notices wait until the session reports `idle`.
- **Falling back.** After a stream closes or the agent starts, the agent waits
  ten seconds for the session to attach before it uses another channel.
- **Claude Code's frame.** Claude Code puts "The lcars-notices plugin sent a
  message" above a submitted notice and a paragraph about how it surfaces plugin
  prompts below it. The mod removes that closing paragraph from its own notices
  and keeps the first line, so a notice never reads as the person's own words.
  For the same reason it does not submit with `asUser`. If a Claude Code release
  rewords the paragraph, the notice arrives with it.
- **Scope.** A session whose hook state records its end gets nothing. Subagent
  sessions and dispatched runs (`LCARS_RUN_ID`) never attach. A second process
  attaching the same session replaces the first, which does not reconnect until
  its next turn. The agent ignores `/state`, `/ack` and `/detach` from any
  `client` but the attached one, so the first can exit without disconnecting
  the second.
- **Trust.** The directory's permissions are the access check, as for
  `events.sock`: any process of the same user can attach for a session.

### OpenClaw sessions

An OpenClaw Gateway holds many conversations in one process and none of them has
a terminal. The LCARS plugin attaches the sessions of the agents that its
`agents` setting names. With no agents named it does nothing.

- **Identity.** The plugin gives each Gateway `exec` command
  `OPENCLAW_SESSION_ID`, so `lcars watch` finds the session without being told.
  Another agent's own variable is preferred, so a Codex or Claude Code worker
  that an OpenClaw agent starts still watches for itself.
- **First command.** A session's hooks report it in the background, so its first
  command can run before LCARS knows the session. `lcars watch` retries that
  refusal for about ten seconds, for every harness.
- **Delivery.** A notice starts an ordinary turn in the same conversation, or
  waits in its queue behind a running one. A reply goes where that
  conversation's replies go, such as its Slack thread.
- **Gateway restarts.** The plugin remembers its sessions for 30 days after
  their last turn and attaches them again when the Gateway starts. Until then a
  notice is retried, never reported as undeliverable.
- **End.** A reset, cleared or deleted conversation ends its watches. A Gateway
  shutdown or a compaction does not. The plugin remembers which generation of
  the conversation a session belongs to (`captureSessionGeneration`) and checks
  it when it attaches the session again and before each notice. A reset that it
  did not see, such as one while it was turned off, therefore ends the watches
  too. The conversation that replaces it always has another LCARS session ID,
  even where `/new` or `/clear` keeps the OpenClaw one, so a notice already on
  its way cannot reach it.
- **Not attached.** Subagent sessions, and commands that run in a sandbox or on
  a node.

### Steering a Codex turn

On a host that runs Codex's app-server daemon, the terminal client's thread
lives in the daemon, so another client can add a message to its running turn.
The agent connects to the daemon's control socket,
`$CODEX_HOME/app-server-control/app-server-control.sock`, only when it has a
notice for a working Codex session:

1. `thread/read` must report the thread `active`. The daemon reports a thread it
   does not hold as `notLoaded`.
2. The agent looks for the notice's client message ID in the thread's `full`
   history. The `summary` view omits steered messages.
3. `turn/steer` names the turn that is running, so Codex refuses the notice if
   that turn has ended. The agent reads the thread's status again just before,
   and does not steer a turn that waits on an approval or an answer.
4. The client message ID in history is the receipt. Without one, the next
   attempt follows [Codex queue retries](#codex-queue-retries).

The agent never starts the daemon, never resumes a thread and never answers a
request that Codex addresses to its clients. With no daemon, a thread the daemon
does not hold, or a refusal, the notice goes through the `PostToolUse` hook.

### When an update reaches running sessions

A workstation CLI release replaces the adapters on disk. No release restarts a
harness:

- **OpenCode** watches its plugin directory and reloads the plugin in the
  running server. The new copy attaches the sessions that the old one had
  attached, so an idle session keeps its channel.
- **Codex** reads its hook entries and their trust records again for each new
  thread, in the app-server daemon too. An open thread keeps the entries it
  started with. They call a script that runs the installed CLI.
- **Claude Code and Pi** load the adapter into each session's own process. An
  open session keeps its copy until it restarts, or until Pi's `/reload`.

## Codex queue retries

A queued Codex notice can disappear from the native queue before its turn is
visible in history. Keep checking for its receipt on redelivery, but wait five
minutes from the last submission attempt before adding that delivery again.
When a receipt is still missing, the host delays release back to Pub/Sub for
up to 30 seconds, capped by the remaining wait. This delay holds only that
delivery. Other notices for the same session can proceed.
The timestamp survives agent restarts. Seeing a receipt confirms delivery
immediately. A timestamp alone never confirms delivery or extends the wait on
retry. Once the wait expires, a still-missing notice can be submitted again.
This bounds the delay after an interrupted send. History that takes longer
than five minutes to appear can still allow a duplicate.

## Pull request `ready-to-merge`

`github:pr` includes a coalesced `ready-to-merge` kind in both the `attention` preset and the host GitHub preview stream. A source adapter emits `ready-to-merge` at most once per head commit (`github.ready-to-merge.<sha>` for webhooks, stable per-head preview event ID for preview streams) when an open, non-draft pull request has `mergeable_state === 'clean'` and `auto_merge` is unset. When auto-merge is already armed, GitHub merges the pull request itself and emits `merged`, so `ready-to-merge` stays quiet. When auto-merge is not armed (for example Renovate PRs, external PRs, drafts or parked PRs), `attention` wakes the watching session once the last review, check, thread or mergeability gate clears.

## Attribute a comment

`lcars comment <key-or-uri> --body-file <path>` posts a new conversation comment on a GitHub PR or issue, or a comment on an Outline document. For a threaded Outline reply, add `--parent-comment-id <uuid>` using the root comment ID of the thread. The receipt identifies the new reply. The writer uses its own GitHub CLI login or Outline Agents API credential. The body goes directly to the provider. LCARS receives identifiers only.

1. Before sending the write, the CLI generates an operation UUID and registers it against the caller's active exact-self watches on the canonical key. The Console authenticates the caller through its live host session or native run token. Each reservation belongs to that subscriber alone.
2. GitHub assigns a comment ID. Outline accepts a writer-generated UUID and confirms it in the create response. The CLI confirms the exact provider ID against the same operation. It issues the external create once. An ambiguous response or a failed receipt confirmation must tell the operator whether the comment may already exist.
3. A trusted source adapter supplies the immutable ID from a comment-creation event. The router compares it to receipts for that key and subscriber. A confirmed match skips that subscriber. A different subscriber, a different comment, or an edit to the same comment remains eligible. A comment received during a pending write can retry for the affected subscriber. Other subscribers proceed immediately. For a pull request outside the App, the host's preview stream sends the ID with its report and reports again after a few seconds while a write is pending. This handles webhook-before-response ordering without inferring authorship from text, timestamps, account or branch.
4. Pending writes expire after one minute. Missing or expired evidence leaves the event eligible. GitHub also delivers an unconfirmed event on its final queue attempt. Each subscription retains the latest 64 operations, preserving active reservations. Removing the subscription removes its receipts. A later subscription starts with an empty history.

Outline's existing agent-created document and administrator checks continue to govern admission. Exact-self watches additionally accept comment creations from the verified shared Agents account. These shared-account notices never generate fallback comments, including when a target dies after publication. Existing watches retain their original admission behavior.

Other writers may use the same begin/confirm Work API contract around a successful create. Raw provider writes without a receipt remain unattributed. New event sources should supply an authenticated origin directly when available, or an immutable per-action receipt with the same scope and event kind as their writer. Reads, document edits, review submissions and pushes do not establish comment creation.

## Acceptance

Exercise two exact-self subscribers on the same key, including a native Work target. The writer skips its own confirmed comment, the peer receives it, and a human comment under the same account reaches both. Cover early and repeated webhooks, concurrent writes, forged target fields, lost responses, expiry, watch-ending selectors and legacy registrations. Verify both providers without posting test comments to a real user's PR or document.
