# Provider drive

Part of [Agent dispatch](../lifecycle-systems.md). Driven runs: modes, rounds, control stream, steering and cancel.

## Provider drive

Every run of the five harnesses uses its driver.

The direct runner starts each provider round through a **driver**, a Node
process that speaks the harness's own programmatic protocol. The driver
is only the command inside a round. The QueueExecutor, Job shape,
bootstrap, credentials, Hindsight, prompts, session restore, the single
correction round, the deliverable verifier, provider-limit fallback and
`sidecar-lifecycle.sh finalize` keep their existing owners and order. One
driver serves one round and exits with it; a correction round starts a new
driver on the same session.

### Harness modes

Each mode was exercised on 2026-12-25 with a message sent while a shell tool
was running, and separately with an interrupt during a running tool. "Same
work" means the running tool finished and the answer followed the new message.

| Harness  | Mode                                               | Version probed | Steer during a tool                                                     | Interrupt                                     |
| -------- | -------------------------------------------------- | -------------- | ----------------------------------------------------------------------- | --------------------------------------------- |
| Claude   | `claude --print` with stream-json input and output | 2.1.358        | User message, default priority: same turn                               | `interrupt` request; `error_during_execution` |
| Codex    | `codex app-server` over stdio                      | 0.180.0        | `turn/steer` with `expectedTurnId`: same turn                           | `turn/interrupt`; turn status `interrupted`   |
| OpenCode | `opencode serve` HTTP API on loopback              | 2.6.7          | `POST /api/session/{id}/prompt` with `delivery: steer`: same execution  | `POST /api/session/{id}/interrupt`            |
| agy      | `agy acp` over stdio                               | 1.6.4          | Second `session/prompt`: same work; the first prompt returns `end_turn` | `session/cancel`; stop reason `cancelled`     |
| Pi       | `pi --mode rpc`                                    | 1.11.0         | `steer`: same run, after the current tool calls                         | `abort`, then `agent_settled`                 |

The probes used workstation binaries; the image pins Claude 2.1.355, Codex
0.179.0 and agy 1.6.3. The runner image's build gate must therefore repeat the
steer and interrupt checks against its own pinned binaries, using the local fake
provider where the harness supports one.

Constraints these probes established:

- The Claude driver speaks the CLI's stream-json protocol directly. The Agent
  SDK wraps the same protocol, but would add a dependency and a second bundled
  CLI beside the image's pinned one.
- `codex app-server` accepts `--dangerously-bypass-hook-trust` but ignores it, so
  no hook runs. The driver sets `bypass_hook_trust` in the thread's own
  configuration instead.
- OpenCode's ACP server refuses a second prompt during a turn, so OpenCode
  uses its HTTP API. The server binds loopback with a random per-round
  password and exits when the driver closes its stdin. The driver approves
  permission requests as `run --auto` does, and declines a question with a
  reason: a question cancelled without one ends the turn. A message counts as
  accepted when the session takes it from its inbox. One that arrives as the
  turn ends starts another turn, which belongs to the same round.
- With agy, a prompt response does not mean the work is finished. The round
  ends when every prompt sent has returned, which is after its background
  commands finish. An agy conversation started by the
  CLI resumed over ACP, and its hooks fired there.
- agy reports a refused model call, such as an exhausted quota, as assistant
  text in a turn that ends normally. Usage follows every text the model wrote
  but never this one, so the driver fails the round on error text without
  usage, and an agent that quotes the error does not. The image gate checks a
  refused call. A spent quota can come without the API's `RESOURCE_EXHAUSTED`
  status, as only `Individual quota reached. ... Resets in 67h2m18s.`; the
  driver adds the status, so the provider rests until that reset.
- `agy acp` has no `--effort`. Each effort is a model of its own, so a review
  selects the low variant of the account's model.
- agy takes no message ID from the caller, and an earlier prompt's return does
  not show whether a message took its turn over or the turn ended by itself.
  Delivery is confirmed when the model's usage arrives after every earlier
  prompt returned, or when the message's own prompt returns.
- Pi answers a `steer` as soon as it is queued, and one sent as the session
  settles stays queued for good. Delivery is confirmed when the message joins
  the conversation, one user message for each steer in order. `abort` alone
  goes on with queued messages, so the driver clears the queue first.
- Pi reports a failed model call as the `error` stop reason of its last message
  and still exits 0, so the driver fails the round on it.
- Records are split on line feeds only. Node's `readline` also splits at U+2028
  and U+2029, which JSON strings may contain; the driver escapes both in what
  it writes.

The per-harness channel (mode, steer, interrupt, whether a caller message ID
is echoed) belongs in the shared harness capability record,
`libs/telemetry/src/lib/harness/`. Workstation notice delivery and the driver
read the same entry; neither keeps its own list.

### Round contract

The driver takes the prompt from a private file, the session to resume and the
round's remaining time. It produces:

- the final assistant message in `LAST_MESSAGE_FILE`;
- the harness's session ID, reported by the protocol rather than discovered by
  comparing directories, for the correction round. The runner chooses Claude's
  before the round starts;
- the harness's structured errors in `PROVIDER_FAILURE_FILE`, which the
  existing provider-limit and capacity classification reads. Assistant text and
  tool output never enter that file. OpenCode's errors are only logged,
  because its proxy's own record classifies a provider stop;
- the exit status the runner already interprets: 0 for a completed turn, 124
  at the deadline, 143 after a cancel, and nonzero for a failed turn.

The driver reports [provider start](../product-lifecycle-metrics.md#provider-process-start-report)
once the harness has spawned. It approves every tool permission request. Reviews
keep their effort settings and wait for background children.

### Control stream

`GET /api/work/v1/runs/{runId}/control` is a server-sent event stream
authenticated by the run token. The Console holds a Firestore listener on the
run and its task, and sends:

- `steer`: `{ id, kind: reply | event, text }`, for each message waiting for
  this run;
- `interrupt`: `{ reason }`, when the run is canceled, settled or no longer
  holds its task. A token that matches a run already settled gets this event,
  not an authentication error, so a reconnecting driver still stops.

The server ends each stream before the hosting request timeout and the driver
reconnects; every connection starts from current state, so nothing depends on
having seen an earlier event. There is no polling. Losing the stream leaves the
run working without steering; it never fails or stops a run. An open stream
keeps a Console instance billed, so it is held only while a provider round
runs, and concurrent runs share an instance.

`POST /api/work/v1/runs/{runId}/control/ack` records the IDs the harness
accepted. An acknowledged message leaves the waiting list and is recorded on
the run. Delivery is at least once: a worker lost between acceptance and
acknowledgement can cause a repeat in the next run. When a run is lost, or a
fresh fallback attempt replaces it, the messages it accepted wait on the task
again, because that session is not continued; the successor or the next resume
takes them.

### What can steer a run

| Input                                                | While a driven run is live                                | If the run settles before accepting it                              |
| ---------------------------------------------------- | --------------------------------------------------------- | ------------------------------------------------------------------- |
| Event for native Work with a run subscription        | Taken from the existing `eventResumes.pending` list       | Existing [event-resume](events.md#event-resume-for-dispatched-work) |
| Tagged GitHub reply, or Console, API or Linear reply | Queued for the run after the ordinary reply authorization | Admitted as an ordinary reply run                                   |
| Cancel, supersede or loss of the task                | `interrupt`                                               | Not applicable                                                      |

- A reply that asks for a different provider, or for a fresh session, is not a
  steer; the existing busy handling applies. Neither is one over 16 KiB, because
  a waiting reply is stored on the task.
- Only a message a person wrote to the agent steers. Dispatch requests, form
  answers, Inbox decisions and Slack buttons act on a stopped item, so they are
  refused while a run works.
- A reply is offered only to a run on the provider it was authorized for. If
  another provider takes over, the reply waits for that run to settle.
- The answer to a steering reply names the live run and says `steered`. A
  repeat, by its request ID, comment URL, or the same text from the same person
  to the same run, returns that answer and changes nothing. The target run is
  stored with the reply, so the answer holds after that run settles. Reusing a
  request ID for a different reply is refused, also while the reply waits
  between runs. Once the reply starts a run of its own, the answer names that
  run.
- Each reply that is still waiting when the run settles starts a run of its own,
  oldest first and ahead of waiting events, and the rest may steer that run.
  Its session is chosen then. Events are not admitted while a reply waits; the
  run the reply starts hands them on.
- A reply cannot skip an open form. If the settled run parked with one, the
  reply waits for the answer, and the run that answer starts takes it.
- A waiting reply starts a run only if it is still first in line and no run
  started since the drain read the task, checked in the admission transaction.
- Canceling the run drops the replies waiting on it, so nothing restarts what an operator stopped.
- Review runs and repository-job occurrences accept `interrupt` only. A review
  judges a fixed commit, and an occurrence runs a pinned definition.
- A steer can change what the agent works on. It cannot change the
  deliverable, attempt, deadline or authority of the run.
- At most eight messages, replies and events together, wait for a run when a
  reply arrives; one more is refused as busy.
- A run accepts at most eight messages. Later ones wait for it to settle.

### Cancel

A confirmed newer head on an explicitly automatic current-head review sends
`interrupt: superseded` through this same control stream. Its heartbeat marker
also signals the runner termination path if the stream is disconnected.

On `interrupt`, or on `SIGTERM` to the worker, the driver interrupts the
harness natively, waits ten seconds for the turn to settle, then terminates the
harness's process group. The round is over only when that group is empty, even
if the harness itself exited at once. The harness has a process group of its own, so a signal
to the worker reaches it only through the driver. From the start of a driven
round the runner no longer exits on `SIGTERM`, because the executor can retire
the settled claim while the run is still finalizing. The runner drains hook
events and runs `finalize`, so a
canceled run has its archive and authoritative ended doc. The Console already
settled the run, so its completion callback is refused as before. A worker
terminated for another reason, such as an evicted Pod, finalizes the same way but
reports no outcome unless a deliverable was verified, so its run is still
recovered as lost. Codex still
persists its rotated credential before exit; the Console accepts that one save
from a canceled run ([shared Codex lease](../fleet-credentials.md#shared-codex-lease)).
The Pod's termination grace period,
240 seconds, covers interrupt, credential persistence and finalize; QueueExecutor
retirement of the settled claim is unchanged and remains the backstop.

### Resource envelope

The driver and any harness server run inside the existing worker container and
count toward its unchanged limits. Peak resident memory of the whole process
tree on a trivial prompt: Claude 245 MiB, Codex 553 MiB, OpenCode 507 MiB, agy
531 MiB and Pi 174 MiB. A harness
that does not fit its lane is a blocker to report, not a reason to raise the
limit.

### Turning a coding agent off

An operator can stop starting runs of a coding agent on Console Settings, under
**Coding agents**. An agent that is off is left out of every claim:

- Its queued and new runs wait, and start when it is turned on again. They are
  not failed, canceled or moved to another agent, including by the stalled-review
  and provider-cooldown reroutes. An operator can still cancel or redispatch
  them.
- Work that falls back from another agent goes to an agent that is off only when
  every other one it may use is cooling down, and then waits there.
- A run already started goes on. Cancel it if it has to stop.
- Waiting runs count as deliberate provider waits in the queue metrics, so they
  raise no stalled-queue alert. Their queue age and the 30-minute stall window
  start when the agent is turned on again.

The setting is `console-settings/agent-dispatch` in the application dispatch
database, and its `revisions` subcollection holds each edit. Every claim reads
it, so a save applies to the next claim, without a deploy.

- Until the first save every agent is on.
- If the setting cannot be read within two seconds, or is invalid, that claim
  starts nothing and the executor asks again on its next poll. No waiting run is
  moved to another agent either.
- Each edit compares the displayed revision and writes the new revision, actor,
  time and before and after values atomically, as the
  [review policy](../code-review-qualification.md#emergency-code-review-stop) does.

The worker reports that it used a driver with its provider-start heartbeat, and
the Work API's item read shows it as the run's `queue.drive`. The Console sends
messages only to a run that reported one: Goose and claw jobs start a provider
without a driver. Runs from before 2026-12-27 can show `cli`.
