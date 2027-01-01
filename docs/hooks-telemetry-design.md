# Hooks-based session telemetry (design)

Status: shipped. Owner: telemetry. Hooks are the only live telemetry path for
Claude Code, Codex, OpenCode, and Antigravity on workstations and
QueueExecutor runners. The polling host watcher daemon (`apps/telemetry-watcher`
host mode, #2540) and the runner's live polling sidecar are retired and their
code is deleted. Workstations receive the CLI from the published
`workstation-cli` release, which homegit installs (see the Workstation CLI row
in [deployment-boundary.md](deployment-boundary.md));
`apps/telemetry-watcher/bin/install-session-title-cli.sh` is the development
installer.

The same release carries the host events agent (`lcars events agent`), which
types routed event notices into the subscribing session's herdr-core terminal
and, for Claude Code and Codex, hands them to the `PostToolUse` `notice`
handler (section 5.1). Hook telemetry supplies what it checks before
delivering: the session's host, its herdr-core terminal and foreground
process, and whether it is live, idle or ended. Routing, sources and delivery
rules are in [lifecycle-systems.md](lifecycle/events.md#github-agent-events)
and [event-subscriptions.md](event-subscriptions.md).

## GitHub actor observation for spend attribution

The Claude CLI hook observes `githubActor` through GitHub's authenticated `/user`
endpoint using its existing `gh` credential, after event throttling. The read
has a two-second deadline and a 4 KiB output bound. It is not derived from the
transcript or git author configuration. Failed identity/branch reads leave
record-based PR attribution unavailable, without blocking telemetry shipping;
runner, Codex and OpenCode hooks do not perform this read. The spool whitelist preserves the
actor and successful correlated `publicationCandidates` through the session
writer. Candidates remain unqualified until the Console checks GitHub's stored
creation/head/author facts. See [cost-ledger.md](cost-ledger.md) for the matching,
offline and rollout contract.

## Pi sessions

`lcars integration install pi` puts a managed extension in
`${PI_CODING_AGENT_DIR:-~/.pi/agent}/extensions/lcars-telemetry.ts`.
Pi reports session start, agent start, completed tool, agent settled and
session shutdown as start, prompt, tool, stop and end. A retry or automatic
continuation does not mark the session idle. The extension sends only event
metadata and a local transcript path to `lcars hook pi`. Hook failures never
block the coding task. The normal workspace and repository admission rules
apply. Pi shell commands can address the current session via `PI_SESSION_ID`.
The extension also attaches the session for
[event notices](event-subscriptions.md#attached-sessions).

The Pi adapter reads the JSONL session header and message entries in file
order, including work on earlier branches. It summarizes the session name,
model, turns, tool calls and separate input, output, cache read and cache
write counts. Workstation telemetry never uploads the transcript. Runner
archives support the Console timeline and same-provider replies.

## Hooks and the session archive

Hooks report a session while it runs. They no longer decide which sessions
exist: the
[session archive](../apps/telemetry-watcher/README.md#session-archive) reads
each agent's own storage on a workstation, and creates an entry for a session
no hook reported. Such an entry has no `observer`. The first hook event for that
session takes the entry over, and the archiver then changes only its
`transcriptArchive`. The repository allowlist limits what hooks report, not what
is archived.

## OpenClaw sessions

OpenClaw has no transcript file. Its LCARS plugin reports lifecycle only
(section 5.6). Its sessions live in one
SQLite database per agent,
`${OPENCLAW_STATE_DIR:-~/.openclaw}/agents/<agent>/agent/openclaw-agent.sqlite`.
An event is stored as JSON, as zstd, or in a cold archive under that agent's
`sessions/cold/`. LCARS reads them on request with
[`lcars session openclaw`](../apps/telemetry-watcher/README.md#openclaw-sessions).
That read is local and read-only. It reports nothing to LCARS and uploads
nothing. The [session archive](../apps/telemetry-watcher/README.md#session-archive)
uses the same reader and adds the runtime trace.

The reader writes JSONL: one `openclaw_session` record naming the agent and
session, then the session's events, byte for byte and in stored order. It
checks each cold archive against the size, SHA-256 and event count OpenClaw
recorded, and fails rather than return part of a session.

The OpenClaw adapter reads that JSONL. The leading record is required: an
OpenClaw event stream otherwise looks like a Pi session. Tools that ran inside
another tool count as tool calls. A message OpenClaw re-appended while
rewriting history (`supersedesEntryId`) counts once, as first recorded.
Messages OpenClaw wrote itself, such as delivery mirrors, do not name the
model. The timeline shows prompts, replies, tool calls and results, and
failed or aborted replies. It omits reasoning and injected runtime context.

## Runners and OpenCode

**Runners:** every QueueExecutor pipeline (Claude, Codex, OpenCode,
Antigravity) reports through hooks unconditionally
(`runtime/hook-telemetry-bootstrap.sh`); the flusher uses the runner's
telemetry-writer credentials file through `LCARS_TELEMETRY_CREDENTIALS_FILE`. The executor ignores the retired
`LCARS_HOOK_TELEMETRY_PROVIDERS` selector if a deployment still sets it. A
failed hook install
(for example, unreadable credentials) prints a `::warning::` and the run
continues without live telemetry; there is no polling fallback.
`sidecar-lifecycle.sh finalize` still writes the authoritative ended doc
after the hook spool is fenced and drained, and `runner resume` is
unchanged.

**OpenCode client:** OpenCode has no command hooks, so
`agents/opencode/lcars-telemetry/index.js` (directory package
`agents/opencode/lcars-telemetry/`) is a plugin. On `session.created`, a new
user message, a completed tool part (throttled to one report per 15 s), and
`session.idle` it reads the session through the SDK client, writes an
export-shaped `{info, messages}` snapshot to a private temp file, and hands it
to a detached `lcars hook opencode` as `transcript_path`, so the same reducer
that reads `opencode session export` output produces the summary. `session.deleted`
fires after OpenCode has removed the session, so its `SessionEnd` is
lifecycle-only: no snapshot and no summary, with `cwd` as section 5.3 says.
The client deletes the snapshot after reading it, which lets the final report
survive `opencode run` exiting on its last idle. OpenCode never awaits plugin
event handlers, so `opencode run` can exit while the idle report is still
snapshotting; the plugin's `dispose` hook, which OpenCode does await at
shutdown, waits up to 5 s for reports in flight. Without it a loaded host lost
the stop in 3 of 7 runs. Reports for one session never
overlap; events arriving mid-report coalesce to the most important one.
Subagent sessions (`parentID` set) are never snapshotted. `lcars integration
install opencode` copies the plugin into
`${XDG_CONFIG_HOME:-~/.config}/opencode/plugins/`; the runner image ships it
in its OpenCode config instead, where it stays inert unless the bootstrap
exported `LCARS_TELEMETRY_CREDENTIALS_FILE`.

The SDK gives a plugin only the messages since the last compaction, so the plugin
keeps the older ones itself. When a compaction starts, it reads the messages
about to be dropped and saves what the reducer needs of them (IDs, times, model,
usage, tool names and to-do lists, no other text) in
`~/.local/state/agent-lcars/opencode-history/<session ID>.json`, mode `0600`.
Each snapshot is that history followed by the current messages, matched by ID, so
tool counts, turns and the plan cover the whole session after a compaction or an
OpenCode restart. `runner resume` writes the same file from the archived export,
because an imported session also starts at its last compaction.
`session.deleted` removes the file. A session compacted while the plugin was not
running keeps only the messages after it.

The other four harnesses append to one transcript across a compaction and a
resume, so their summaries always cover the whole session.

## 1. Problem

Every session LCARS shows today is observed from the outside by a
long-running daemon that polls disk:

| Pain                                 | Where it comes from today                                                                                     |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------- |
| Session discovery is a guess         | `~/.claude/projects/**/*.jsonl` + `~/.codex/sessions/**` glob, filtered by a checkout-root allowlist          |
| Liveness is a heuristic              | transcript mtime + a `/proc/*/cwd` scan + "did we rediscover the file this tick"                              |
| Allowlist drift is silent            | pike reported 0 live sessions for weeks while ~10 ran (homelab#202, README "Deployment")                      |
| Deploy drift is a human step         | publish image, move the `tag@digest` pin, `sync-deploy.sh`, `deploy.sh` on each of 3 hosts                    |
| A daemon per host                    | compose service, root-owned writer key, Prometheus dead-man alert, 10 s tick, `fs.watch` nudges               |
| Runner sidecar lifecycle             | `sidecar-lifecycle.sh start` → `job-daemon.sh` → bounded stop-wait before `finalize`                          |
| Agent → LCARS side channel is a file | `lcars session title/status` writes `~/.local/state/agent-lcars/session-metadata/*.json`, picked up next tick |
| OpenCode CLI sessions are invisible  | no host-mode adapter; only the runner's SQLite export path exists                                             |

Every one of these exists because the daemon does not know _which_ session
is running, _where_, or _whether it is still alive_. The agent runtimes do,
and all three now expose that knowledge through hooks.

## 2. Goal and non-goals

Goal: the agent runtime tells LCARS about its own session through native
hooks, so that the host watcher daemon is no longer needed for Claude Code,
Codex, OpenCode, or Antigravity sessions on workstations or runners. Session
docs keep the exact `SessionDoc` contract (`libs/telemetry/src/lib/types.ts`),
so the console, the Decision Inbox, the Bridge, `/sessions`, and
`displayLiveness` need no schema change beyond the blocked and failed-stop
fields in section 4.8.

Non-goals:

- Shipping message bodies. One exception: a session that waits on a person
  ships what it asks (section 4.8). Otherwise the reducer's summary-only boundary stays
  (counters, deliverables, timeline digests, and bounded structured plan
  metadata per [session-plans.md](session-plans.md)—never raw prose or message
  text). Hook payloads contain `prompt` and `tool_input`; apart from that
  exception they are read and discarded locally.
- Replacing `runner finalize` (GCS transcript upload + authoritative final
  doc, `src/lib/finalize.ts`). That is a one-shot command, not a daemon, and
  it needs the whole transcript file after provider exit.

## 3. Runtime hook surfaces

| Runtime             | Config location                                                                                                       | Events used                                                                                                                                                                  | Notes                                                                                                                                                                                                                                                                                                                              |
| ------------------- | --------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Claude Code 2.1.358 | `~/.claude/settings.json` (user), `--settings <file>` (runner), project settings                                      | `SessionStart`, `UserPromptSubmit`, `PostToolUse`, `Stop`, `SubagentStop`, `SessionEnd`, `PermissionRequest`, `Elicitation`, `ElicitationResult`, `StopFailure`, `Interrupt` | stdin JSON: `session_id`, `transcript_path`, `cwd`, `permission_mode`, `hook_event_name`; `SessionStart` adds `source`, `model`, `session_title`. `async: true` supported. `SessionEnd` budget 1.5 s, raised by per-hook `timeout` up to 60 s.                                                                                     |
| Codex 0.180.0       | `~/.codex/hooks.json`, `<repo>/.codex/hooks.json`; managed: `/etc/codex/hooks.json` or `/etc/codex/requirements.toml` | `SessionStart`, `UserPromptSubmit`, `PostToolUse`, `Stop`, `SubagentStop`, `Interrupt`, `SessionEnd`, `PermissionRequest`                                                    | Same field names plus `model`, `turn_id`; under `codex exec` `transcript_path` was a real rollout file (verified). Command hooks accept `"async": true` (docs; up to eight background hooks per session). Non-managed hooks need trust against their hash; `--dangerously-bypass-hook-trust` for automation. `SessionEnd` max 3 s. |
| OpenCode 2.6.7      | plugin in `~/.config/opencode/plugins/` or `opencode.json` `plugin: [...]`                                            | `session.*`, `permission.*` and `form.*` events from `ctx.event.subscribe` (section 5.3)                                                                                     | In-process JS (`setup(ctx)`). Reads the session through the SDK client, writes an export-shaped `{info, messages}` snapshot to a private temp file, and hands it to `lcars hook opencode` as `transcript_path` for `opencodeAdapter` to reduce.                                                                                    |
| Antigravity         | `~/.gemini/config/hooks.json` (`$ANTIGRAVITY_CONFIG_DIR/hooks.json`)                                                  | `SessionStart`, `PreInvocation`, `PostToolUse`, `Stop`                                                                                                                       | stdin JSON uses `conversationId`, `transcriptPath`, `workspacePaths`, `modelName` and `terminationReason`; `lcars hook agy` normalizes them. `PreInvocation` maps to the prompt event. There is no `SessionEnd`.                                                                                                                   |
| Pi 1.11.0           | extension in `${PI_CODING_AGENT_DIR:-~/.pi/agent}/extensions/lcars-telemetry.ts`                                      | `session_start`, `agent_start`, `tool_execution_end`, `agent_before_settle`, `agent_settled`, `ui_prompt_start`, `ui_prompt_end`, `session_shutdown`                         | In-process TypeScript. Hands each event to `lcars hook pi`; see [Pi sessions](#pi-sessions).                                                                                                                                                                                                                                       |
| OpenClaw 2026.12.11 | plugin in `${OPENCLAW_STATE_DIR:-~/.openclaw}/extensions/lcars-telemetry/`                                            | `model_call_started`, `after_tool_call`, `agent_end`, `session_end`                                                                                                          | In the Gateway's process. Lifecycle only; see section 5.6.                                                                                                                                                                                                                                                                         |

### 3.1 Harness capability record

`libs/telemetry/src/lib/harness/` is the typed source for how the
harnesses (`claude`, `codex`, `opencode`, `agy`, `pi`, and `openclaw` on
workstations) differ. Code that needs
one of these facts reads the record; it does not add another
`runtime === '...'` branch or a second list of harness names.

The record is one table per topic, each in its own file, keyed by
`HostHarness`: every `AgentPipeline` and `openclaw`, whose sessions LCARS hooks
but does not start through these tables. `cli` and `channel.drive`, which
describe starting a harness, cover `AgentPipeline` only. `HARNESS_CAPABILITIES` composes them:

| Facet         | Records                                                                                                                                          |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `attention`   | Which harnesses report a prompt, its answer and a failed turn themselves (section 4.8)                                                           |
| `channel`     | The API that puts a message into a session a person started: transport, steer, wake and message ID                                               |
| `cli`         | Command name, permission-skipping flags, interactive and headless resume arguments                                                               |
| `context`     | How LCARS puts event notices and artifact context in front of the model during a turn                                                            |
| `integration` | Settings hooks, plugin or extension; the installed file and the variable that relocates it                                                       |
| `lifecycle`   | Each native event LCARS uses, the hook name it is reported as, its `SessionEventKind`, whether a host-managed file registers it, and session end |
| `subagents`   | Whether child sessions are collected, and whether a child's tool call keeps its parent live                                                      |
| `terminal`    | How a running session is addressed, and how its screen status is interpreted                                                                     |
| `transcript`  | The `SessionAgent` whose adapter reads it, its format and file, and any lookup by session id                                                     |

Rules:

- A harness that offers no mechanism records `{ gap: '<evidence>' }`, naming
  the version or document checked. An absent, `false` or empty value is not a
  gap. Current gaps are Antigravity session end and subagents, OpenCode and Pi
  subagents, Pi turn context, steering a running Antigravity session that a
  person started, Antigravity prompts, Codex question dialogs and failed turns,
  and a declined Claude or Codex permission prompt.
- `channel` records what a harness offers, not what LCARS already uses.
  `interactive` covers a session LCARS did not start, for workstation notices.
  The runner's [provider drive](lifecycle/provider-drive.md#provider-drive) adds its
  own entry to the same facet.
- A new capability is a new facet file plus one line in
  `HARNESS_CAPABILITIES`. TypeScript rejects a facet that omits a harness, and
  `harness-capabilities.spec.ts` compares every facet with
  `DISPATCH_PIPELINES` or `HOST_HARNESSES`, so a harness added to `AgentPipeline` cannot merge
  with a partial record.
- The record is data with no Node imports, so the Console can read it. Import
  the one facet you need in client code.
- Names, labels, reply commands and bot logins stay in
  `libs/dispatch-contracts/src/pipelines.ts`.

Rejected: Claude Code `type: "http"` hooks posting straight to LCARS. They
would send `prompt`/`tool_input` bodies off-host, cannot compute tokens
without the transcript, and are unsupported on `SessionStart`.

## 4. Architecture

```
Claude Code ──command hook──▶ lcars hook claude   ─┐
Codex       ──command hook──▶ lcars hook codex    ─┼─▶ privacy gate ─▶ reduce transcript ─▶ SessionEventV1 ─▶ ~/.local/state/agent-lcars/spool/
OpenCode    ──plugin event──▶ lcars-telemetry/    ─┘   (repo allowlist)  (@agent-lcars/telemetry)                   │
                                                                                                                     ▼
                                                    detached `lcars hook flush` (host-telemetry)   ─▶ buildSessionDoc ─▶ Firestore sessions/{id}
```

Three pieces:

1. **Client** `lcars hook <runtime>` (the `hook-cli` bundle,
   `apps/telemetry-watcher/src/hook-cli.ts`, packaged as `lcars-hook.cjs`).
   Reads one hook payload on stdin, never prints to stdout, always exits 0.
2. **Flusher** `lcars hook flush` (the `hook-flush-cli` bundle). Writes each
   spooled event as the host's telemetry service account in a Firestore
   transaction, building the doc with the shared `buildSessionDoc` and the
   existing merge + `clearFields` semantics (4.4).
3. **Distribution**: homegit manages the hook installation on workstations; on
   runners, `runtime/hook-telemetry-bootstrap.sh` installs Claude, Codex, and
   Antigravity hooks at run startup via `lcars integration install "$PIPELINE"`,
   while the runner image bakes the OpenCode `lcars-telemetry/` plugin into its
   OpenCode config.

### 4.1 Client: `lcars hook`

Pipeline per invocation, target under 300 ms for the hot path:

1. Parse stdin. Unknown `hook_event_name` → exit 0.
2. **Privacy gate.** Resolve `git -C <cwd> config --get remote.origin.url`
   and match `owner/name` against `~/.config/agent-lcars/config.json`
   `repos: ["jlapenna/*", ...]`. No match → report only that the session
   exists and is alive (below). A cwd
   outside every checkout ships without a repo only when it is at or below a
   configured `workspaces` root; otherwise it counts as no match. A
   session that shipped under a repository and then moved to a workspace
   root ships summary-less liveness events applied on top of its stored doc (a definite herdr pane observation rides on the event as `herdrPane`). One
   that works in an unlisted checkout ships liveness events from its own
   start, prompt, tool, stop and end hooks: they say that it is alive, and
   never name the directory or repository, or carry any text. A failed turn
   there ships as a plain `stop`. Every one of these events but `end` also
   introduces the session, marked `introduces`: its id, agent, host, terminal
   and time, with no directory, repository, model, title, usage or transcript
   content. The flusher uses that only when nothing is stored, so a session
   that starts in such a place gets a record, also when its first events were
   dropped from the spool, and a stored record is never replaced. A host whose
   config lists no repository and no workspace reports nothing. The repository decides what is reported
   about a session, never whether it is still there. A
   session's own blocked and answered events pass the full gate. When an event
   comes from outside it, the session's local state is marked, and the reports that
   name no directory of their own, from its terminal (4.8) and from its
   subagents, are refused until a later admitted event of the session itself clears the mark. This replaces the checkout-root path allowlist with the same
   identity the daemon already resolves per tick (`SessionSummary.repo`).
   Runner mode (`LCARS_RUN_ID` set) bypasses the gate, exactly as
   `runnerWatchRoots` allowlists `['*']` today.
3. **Throttle.** Per-session state file
   `~/.local/state/agent-lcars/hook-sessions/<sessionId>.json` records `seq`,
   `lastShippedAt`, `lastDeliveredAt`, `lastKind`, and `updatedAt`. `PostToolUse`
   ships only if ≥ 15 s since the last ship; otherwise touch the file and exit.
   `SessionStart`, `UserPromptSubmit`, `Stop`, `SessionEnd` and the blocked,
   unblocked and failed-stop events always ship, and so does the first tool
   event after a block. This bounds Firestore writes to roughly what the daemon does
   now (one write per ≤ 10 s tick when changed).
4. **Reduce.** `reduceTranscriptLines` through `claudeCodeAdapter` /
   `codexAdapter` on `transcript_path` (Codex: fall back to
   `$CODEX_HOME/sessions/**/<session_id>*.jsonl` when null). Join the
   declared title/status overlays from `session-metadata/` so
   `lcars session title/status` keep working unchanged. Follow-up: an
   incremental reducer keyed on byte offset once transcripts over a few MB
   show up in the hook log.
5. **Lifecycle.** Map the hook event name to a `SessionEventKind` (see 4.3;
   an unlisted event such as `Notification` is ignored).
   Liveness is derived from `kind` via `livenessForSessionEvent(kind)`.
6. **Ship.** Append the event to `spool/events.ndjson` (cap 5 MB, oldest
   dropped; renamed to `spool/events.pending.ndjson` during drain), then `spawn` a detached `lcars hook flush` that writes it to
   Firestore and exits 0 whatever happens. The hook process itself never
   touches the network, so its wall time is parse + gate + reduce only. This
   matters for Codex, whose hooks are synchronous, and for Claude Code's
   `SessionStart`, which cannot be `async`.
7. **SessionEnd** (Claude 1.5 s, Codex 3 s budgets): same path as step 6;
   the detached flusher survives the parent CLI exiting.

Logging goes to `~/.local/state/agent-lcars/hook.log` (size-rotated, no
titles, no paths beyond the repo slug, matching the CLI's current
"never disclose" rule).

### 4.2 Event contract

```ts
interface SessionEventRuntime {
  name: SessionAgent; // 'claude-code' | 'codex' | 'opencode' | 'antigravity'
  hookEvent?: string; // runtime's own hook event name
  clientVersion?: string; // version of the `lcars` client bundle
}

interface SessionEventV1 {
  version: 1;
  eventId: string; // uuid, dedupe key
  seq: number; // per-session monotonic, from the state file
  occurredAt: string; // ISO
  host: string;
  agent: SessionAgent; // 'claude-code' | 'codex' | 'opencode' | 'antigravity'
  sessionId: string;
  kind:
    | 'start'
    | 'prompt'
    | 'tool'
    | 'stop'
    | 'stop-failed' // the turn ended in an error
    | 'blocked' // waiting on a person inside the turn
    | 'end'
    | 'heartbeat'; // alive; also how a block that was answered is cleared
  blocked?: {
    reason: 'permission' | 'question' | 'auth' | 'unknown';
    ask?: string;
  }; // kind 'blocked' only
  stopFailure?: { reason: SessionStopFailureReason }; // kind 'stop-failed', or an 'end' recorded before it
  runtime: SessionEventRuntime;
  summary?: SessionSummary; // reducer output, summary-only (existing type)
  herdrPane?: { paneId?: string }; // definite terminal observation on summary-less events
  runner?: {
    runId: string;
    intentId?: string;
    issueNumber?: number;
    repo: SessionRepository;
  };
}
```

The wire event carries no `liveness` or `attention` fields; liveness is derived
from `kind` via `livenessForSessionEvent(kind)` (`libs/telemetry/src/lib/session-event.ts`).

`summary` is the existing `SessionSummary`, so `buildSessionDoc` is reused
verbatim. OpenCode's plugin writes an export-shaped `{info, messages}` snapshot
to a private temp file and passes its path as `transcript_path` to
`lcars hook opencode`, where `opencodeAdapter` reduces it into `summary`.

### 4.3 Liveness becomes event-driven

| Event                     | Stored `liveness` | `observedAt` |
| ------------------------- | ----------------- | ------------ |
| `start`, `prompt`, `tool` | `live`            | now          |
| `heartbeat`               | `live`            | now          |
| `blocked`                 | `blocked`         | now          |
| `stop`, `stop-failed`     | `idle`            | now          |
| `end`                     | `ended`           | now          |
| no event for > 10 min     | (unchanged)       | (old)        |

The console already recomputes display state with `displayLiveness(stored,
lastActivityAt, now, observedAt)`: a stored `live`/`idle` whose
`observedAt` is older than 10 min falls through to the age-based
`idle`, and after an hour without activity to `stale`: nobody knows whether it
is still open. Time alone never makes a session `ended`; only a recorded end
does. A `stale` display is not active, so a crashed CLI that never sends `end`
stops holding issue ownership after that hour. It is a display value:
subscribing to events and publishing artifacts ask only whether the stored
session recorded its end (`sessionLiveOnHost`). Messaging a session keeps the
hour ([operator messages](lifecycle/operator-messages.md)). The
`/proc` cwd scan and `heartbeatReceived` → `stale` path were deleted with the
daemon. Liveness is derived from `SessionEventV1.kind` via
`livenessForSessionEvent(kind)`. Section 4.8 covers `blocked` and
`stop-failed`.

### 4.4 Store writes

The flusher writes each spooled event itself: as the `host-telemetry` service
account on an enrolled workstation, and as `telemetry-writer` (the identity
`runner finalize` uses) on a runner. There is no console
ingest route: one was built behind host tokens and removed before it was
enabled, because it would have given the console's App Hosting identity write
access to the telemetry database, which it holds read-only by design. Each
enrolled workstation therefore holds the `host-telemetry` key at
`~/.config/agent-lcars/writer-key.json`, delivered by homegit; runners use
`LCARS_TELEMETRY_CREDENTIALS_FILE` (4.5).

- **Dedupe/order.** Firestore transaction on `sessions/{id}`: it re-reads the
  stored doc and drops an event whose `seq` is not newer than the stored
  hook observer from the same `host`. Out of order `end` after `tool` is
  therefore impossible to regress.
- **Write.** `buildSessionDoc(summary, { observedAt: now, forceSource:
runner ? 'issue-agent' : 'cli', ...runner })`, then override `liveness`
  from the event, then the existing `SessionWrite` upsert (merge +
  `FieldValue.delete()` for cleared fields). `observer: { kind: 'hook',
runtime, clientVersion }` records provenance.
- **Token minutes.** The same transaction knows the stored cost-weighted
  token total, so each write also records how much it grew, credited to the
  event's minute, in `tokenMinutes` (the last 30 minutes;
  `nextTokenMinutes` in `libs/telemetry`). The console's Tokens / min readout
  sums it over sessions active in the window. Only growth above
  `tokenMinutesBase`, the highest total already credited, counts, so a total
  that dips and recovers is not credited twice. A first write credits nothing;
  a writer that does not re-read the doc leaves the field absent, and the
  readout marks that session unmeasured.

### 4.5 Runner mode changes

`direct-runner.sh` today: `sidecar-lifecycle.sh start` (daemon) → provider →
`sidecar-lifecycle.sh finalize`. After this design:

- Claude, Codex, and Antigravity: `runtime/hook-telemetry-bootstrap.sh` runs
  `lcars integration install "$PIPELINE"` at run startup (merging additively
  with any repo-level settings) and appends
  `--enable hooks --dangerously-bypass-hook-trust` for Codex (the image is the
  vetted hook source; the flags are scoped to that invocation).
- OpenCode: the runner image bakes `agents/opencode/lcars-telemetry/` into the
  OpenCode config (`opencode.json` `plugin`), where it stays inert until
  `LCARS_TELEMETRY_CREDENTIALS_FILE` is exported.
- Env for the client: `LCARS_RUN_ID`, `INTENT_ID`, `LCARS_ISSUE_NUMBER` (the
  client also accepts legacy `NUM`), `LCARS_REPO`, and
  `LCARS_TELEMETRY_CREDENTIALS_FILE=/run/secrets/telemetry-writer.json`.
- The `start` mode of `sidecar-lifecycle.sh` and the `telemetry` job-daemon are
  deleted; `finalize` and `resume` stay as they are, with finalize fencing and
  draining the hook spool before writing the final doc.

In-Flight UI latency improves from a 10 s tick to the hook (seconds).

**Decision, 2026-12-26: driven runs keep hook telemetry.** The
[provider drive](lifecycle/provider-drive.md#provider-drive) already receives
every message, tool call and usage record, so it could feed the reducers itself
and save reading the transcript again for each report. It does not, because that
read is cheap. One read and reduction in a fresh process, over transcripts
updated since 2026-12-19, plus about 30 ms for Node to start:

| Harness     | Median run    | Largest run   |
| ----------- | ------------- | ------------- |
| Claude      | 645 KB, 8 ms  | 1.7 MB, 18 ms |
| Codex       | 296 KB, 20 ms | 1.1 MB, 26 ms |
| Antigravity | 64 KB, 3 ms   | 453 KB, 9 ms  |
| Pi          | 423 KB, 5 ms  | 428 KB, 9 ms  |
| OpenCode    | 489 KB, 12 ms | 4.3 MB, 59 ms |

- Tool events read at most once per 15 s per session (section 4.1), so even the
  slowest run spends under 1% of one core on it.
- The hooks would still have to run, for artifacts and native children, so the
  driver would be a second writer to one session doc. Codex, OpenCode and
  Antigravity protocol records would need converting, and every driver would
  need the transcript anyway after a resume.
- Two workstation sessions cost more: a 52 MB Claude transcript (267 ms) and a
  7 MB Codex one (108 ms). A driver feed would not help them, because
  workstation sessions have no driver, and one such read per 15 s is under 2%
  of one core.

Reopen this when a dispatched run's transcript costs more than 100 ms per read.

### 4.6 Workstation distribution (homegit)

- The hook entries in sections 5.1 and 5.2 are written by
  `lcars integration install`, which homegit's
  `run_onchange_after_36-homegit-lcars-integration` runs again whenever the
  installed CLI's `REVISION` changes, so a new entry needs no homegit change.
  homegit does not manage these entries: `dot_claude/modify_settings.json` and
  `dot_codex/modify_hooks.json` keep the installer's groups, drop repeated
  ones, and merge homegit's own tmux and herdr hooks beside them.
- Codex trust. Codex runs a hook from `~/.codex/hooks.json` only once it is
  trusted, normally after a person reviews it. On homegit's hosts, homegit
  trusts the LCARS launcher entries itself after `lcars integration install`
  (the operator's decision of 2026-12-28; see "Codex hook trust" in homegit's
  README). The installer still never writes trust, so a host without homegit
  asks a person. Codex records trust in `~/.codex/config.toml` as
  `[hooks.state."<hooks.json path>:<event_snake_case>:<group>:<hook>"]
trusted_hash = "..."`, so a new entry, a changed entry and an entry whose
  position moved all need review again. An unreviewed hook interrupts people,
  not only LCARS (measured on 0.180.0, 2026-12-25, in throwaway homes):

  | Start                                                                  | With one unreviewed hook                                                   |
  | ---------------------------------------------------------------------- | -------------------------------------------------------------------------- |
  | `codex`, also with `--dangerously-bypass-approvals-and-sandbox`        | Stops on "Hooks need review" before the first prompt until someone answers |
  | `codex exec`                                                           | Runs; the hook is skipped                                                  |
  | A thread and turn through `codex app-server`, over stdio or its daemon | Runs; the hook is skipped                                                  |

  Removing an entry needs no review as long as no other entry of that event
  moves. Codex accepts a group with no hooks and still counts it, so the
  installer leaves one where a later group follows a removed entry. Another
  tool's hook that follows ours inside one group cannot keep its position;
  `install` names that event, because Codex then asks for one review.

  So an entry has exactly one owner, named by the
  [capability record](#31-harness-capability-record):
  - The seven events installed before 2026-12-25 stay in `~/.codex/hooks.json`,
    in place, where hosts have already reviewed them.
  - `PermissionRequest`, and **every entry added from now on, is a managed
    hook** in `/etc/codex/hooks.json` (section 5.2). Codex trusts hooks under
    `/etc/codex` by policy and never asks about them (measured: listed as
    `managed`, ran, no trust record). `lcars integration install` never writes
    a managed entry to `~/.codex/hooks.json` and removes one an earlier CLI
    wrote there. Until it has run, `status` counts that copy as a duplicate and
    reports the integration as not installed. **Install the new CLI on a host
    before its managed file**: in the other order a reviewed copy reports each
    approval twice until the next `install`.

  `/etc/codex/hooks.json` is root-owned host configuration, so Homelab's
  Ansible delivers it ([deployment boundary](deployment-boundary.md)). Its
  content is what `lcars integration managed codex` prints, from the same
  constants as the installed entries. `lcars integration status codex` compares
  the file with that text and reports it as current, missing or different. It
  sets no `allow_managed_hooks_only` and no other requirement, so hooks from
  other sources keep working. Every account on the host loads it; the entry
  does nothing for an account without the launcher stub.
  A host without the file, or a runner, has no `PermissionRequest` hook, and the
  terminal reports Codex approvals instead (section 4.8).

- `~/.config/opencode/plugins/lcars-telemetry/index.js` (directory package
  `agents/opencode/lcars-telemetry/`) installed by homegit.
- `lcars` binary: delivered by homegit, not by a manual
  `bin/install-session-title-cli.sh` run. `packages/fleet-tools`
  (`@agent-lcars/agent-tools`) is dependency-free committed scripts packed
  straight from a sparse clone by homegit's
  `homegit-repo-tools-bootstrap.sh`, so built esbuild bundles do not fit
  there. Instead `.github/workflows/publish-workstation-cli.yml` builds the
  three workstation CLI bundles (`lcars-hook.cjs`, `lcars-hook-flush.cjs`,
  `lcars-session-title.cjs`, packaged by
  `apps/telemetry-watcher/bin/package-workstation-cli.sh`) and their launcher
  from each `main` revision that passes CI and publishes them as one archive on
  the `workstation-cli` release. Homegit unpacks it at
  `~/.local/share/agent-lcars-cli` with a native archive external and links
  `~/.local/bin/lcars` to the launcher inside. The release follows `main`: homegit does not pin
  Joe-owned software, so there is no checksum in the chezmoi source, and the
  archive's own `SHA256SUMS` and `REVISION` are the adoption evidence.
  `install-session-title-cli.sh` stays for development.
- Credentials: `~/.config/agent-lcars/writer-key.json` (mode 0600), the
  `host-telemetry` key delivered by homegit (4.4).
- Config: `~/.config/agent-lcars/config.json` `{ "repos": ["jlapenna/*"] }`
  derived from the same source the retired daemon deploy's
  `AGENT_TELEMETRY_CHECKOUT_ROOTS` came from.

### 4.7 Patterns borrowed from herdr

Herdr already integrates with the same three runtimes through hooks on
this fleet (`~/.claude/hooks/herdr-agent-state.sh`,
`~/.codex/herdr-agent-state.sh`, `herdr integration install <runtime>`).
Its choices were made under the same constraints and this design adopts
them:

- **Self-installing integration.** `lcars integration install claude|codex|opencode|agy|pi|openclaw|all`
  installs the OpenCode or OpenClaw plugin, the Pi extension or the settings-based hooks.
  It registers no MCP server: the CLI is the only way a session uses LCARS.
  For Claude, Codex and Antigravity it writes the launcher script, idempotently, with `# LCARS_INTEGRATION_ID` /
  `# LCARS_INTEGRATION_VERSION` headers so `lcars integration status` can
  report an outdated or hand-edited install, and appends the hook entries,
  on homegit-managed hosts too (section 4.6). homegit's
  `run_onchange_after_35-homegit-lcars-telemetry` writes `writer-key.json` from the
  `AGENT_TELEMETRY_WRITER_KEY_JSON_B64` secret, seeds `config.json` and runs the installer.
  `uninstall` removes exactly what `install` added and nothing else.
- **Constant hook entry, versioned script.** The settings entry invokes the
  versioned stub with the runtime (and event or `notice`):
  `[ -x "$HOME/.claude/hooks/lcars-hook.sh" ] && sh "$HOME/.claude/hooks/lcars-hook.sh" claude || true`
  for Claude (`claude StopFailure` on `StopFailure`, which the stub hands over as
  section 4.8 describes, and `claude notice` on `PostToolUse`),
  `[ -x "$HOME/.codex/lcars-hook.sh" ] && sh "$HOME/.codex/lcars-hook.sh" codex <Event> || true`
  for Codex (`codex` without event on `SessionEnd`, and `codex notice` on
  `PostToolUse`), and
  `[ -x "$HOME/.gemini/config/hooks/lcars-hook.sh" ] && sh "$HOME/.gemini/config/hooks/lcars-hook.sh" agy <Event> || printf '{}\n'`
  for Antigravity. The script execs the `lcars` bundle. Behavior lives in the
  bundle, so a behavior change needs no new Codex review and entries never drift between hosts.
- **Stdin buffering for the detached events.** For Codex `SessionEnd` and Claude
  `StopFailure` hooks, the stub copies stdin to `mktemp` before handing off and
  deletes it on exit; ordinary Claude, Antigravity, and non-`SessionEnd` Codex hooks pass stdin
  directly to `exec "$lcars_bin" hook ...`.
- **Skip what is not a session.** OpenCode payloads and mid-turn Claude
  `PostToolUse` payloads with `agent_id` remain parent-owned. A mid-turn
  Claude subagent `PostToolUse` ships for the parent `session_id` as a
  liveness-only event: no summary, tokens, deliverables or child doc, so the
  flusher applies it on top of the parent's stored doc and an orchestrator
  waiting on subagents stays live instead of aging to ended. It ships at most
  once a minute and only when the parent shipped nothing in that minute, and
  it records `lastLivenessAt` rather than `lastShippedAt`, so it never takes
  the 15-second window the parent's own summary-bearing events ship in. The
  parent's hook state is its admission: the subagent's checkout is not
  resolved, and the event is skipped when the parent has no hook state yet
  (so it never starts a summary-less parent) or has already ended. Claude Code
  `SubagentStop` collects a verified `<parentSessionId>/subagents/agent-<agentId>.jsonl`
  child transcript under `<parentSessionId>--subagent--<agentId>` when every record
  is bound to the parent and child IDs and carries no non-sidechain turns. A Codex child is
  collected only when its first rollout metadata matches `agent_id` and the
  hook's parent `session_id`/fork relationship,
  `agent_transcript_path` or an exact-ID rollout lookup supplies the child
  transcript, and an explicit child-thread boundary excludes inherited history, and matching
  thread usage is present. Its own suffix uses the normal publication guards;
  copied parent counters never become child usage. Unverified children remain
  uncollected, rather than emitting invented usage. The Codex integration also
  registers `SubagentStop` so its documented child transcript can be collected
  when the child stops. The common parent `transcript_path` is never a child
  fallback. See the [Codex hook fields](https://learn.chatgpt.com/docs/hooks). Payloads
  from wrapped runtimes (herdr checks `CURSOR_VERSION`) are ignored the same
  way when a wrapper is detected.
- **Identity from the hook, state derived elsewhere.** Herdr's hook reports
  only `session_id`, `transcript_path`, and `source` on `SessionStart` over a
  local socket with a 0.5 s timeout, and the server derives `idle`,
  `working`, `blocked`, `done` itself. LCARS keeps the hook small for the
  same reason, but derives state on the console from the event stream
  rather than from a per-host server, because a per-host server is the
  daemon this design removes.
- **Title provenance.** The session document stores `titleSource` beside
  `title`: `declared` (`lcars session title`, or the name given with the
  harness's own rename: `/rename` in Claude Code, a session name in Pi),
  `generated` (the harness's own summary) or `inferred` (the first prompt).
  When a session has both kinds of declared title, `lcars session title`
  wins. A write whose title has no
  known source clears the field, so a stored `declared` never outlives the
  title it described. Only a `declared` title may leave the Console, in an
  [Inbox notification](inbox-notifications.md#delivery-contract); the
  other two come from the conversation.
- **Pane identity when present.** On a workstation the client adds
  `herdrPaneId` to the summary: the address herdr-core gives the session's
  own terminal, which is also the pane ID Ovis opens it by. It is an
  identifier observed from the hook's process, never transcript content,
  and a dispatched runner never sets it.

  A herdr-core terminal exports no identity of its own, and `herdr-core get`
  with no target cannot resolve itself from a hook, so the client asks the
  core for its live terminals and matches each one's shell and foreground
  PID against its own ancestors
  (`apps/telemetry-watcher/src/lib/hook/herdr-pane.ts`). It makes one
  `terminal.list` call on the core's own socket and never runs the
  `herdr-core` program: every command of that program but `--version` starts
  a core when none is running, and finding it would depend on a `PATH` a
  hook does not reliably inherit. No socket means no core, which is a
  definite "not in a terminal". An exported `HERDR_PANE_ID` is not trusted:
  every process started under a pane inherits it. The lookup runs before the per-session lock, so a slow
  herdr-core never makes a queued event give up. Its answer is kept in the
  per-session state file and asked for again only when the session starts
  again, or five minutes after herdr-core failed to answer. A write with no
  pane clears the stored one, so a session resumed elsewhere never keeps a
  link to an address herdr-core may hand out again, and a stored value that
  is malformed is dropped on read rather than refused.

  The console links a session to that pane in the Ovis that shows its
  host's terminals while the session displays as live or idle and has not
  recorded its end (`sessionLiveViewUrl` in
  `apps/console/src/lib/deployment.ts`, `AGENT_LCARS_OVIS_URL_BY_HOST`).
  A host that serves Ovis is listed with its address. A host that serves
  none, but whose herdr-core another host's Ovis reaches as a PC (worf and
  laforge in pike's), is listed with that Ovis address and the PC's id as
  `?machine=`: the link then opens the same terminal id on that PC. The
  id is herdr-core's for the machine (`hc machine ls`, shown by Ovis as
  `hc-<id>`), so removing and adding the machine again changes it and the
  setting must follow. The link is a plain new-tab navigation
  from the browser to the host over the LAN or VPN: session content never
  passes through the console, Firestore or GCS, and nothing runs on the host
  until someone opens it. A session that dies without a `SessionEnd` keeps
  its link until it stops displaying as idle. A terminal outlives its
  sessions, so in a session list a pane's link goes only to the session most
  recently active in it (`getCliSessions`); a session page reads one session
  and cannot tell. The host events agent joins herdr's `blocked` recognition,
  as section 4.8 describes.

### 4.8 Blocked sessions and failed stops

A session waiting on a permission prompt or a question is neither working nor
idle: it is stopped inside a turn until a person acts. It is stored and shown
as its own state.

**Stored fields.** `liveness: 'blocked'` comes with
`blocked: { reason, since, ask? }`. A failed turn stores `liveness: 'idle'` with
`stopFailure: { reason, at }`. Both are absent otherwise.

- `blocked.reason` is `permission`, `question`, `auth` or `unknown`.
- `blocked.since` is when the current block began. A second block reported
  before the first one clears keeps it. An open question (below) has the time
  it was asked, and a block shown above one has its own.
- `blocked.ask` is what the session asks, as plain text of at most 1,000
  characters. Absent when the harness gave none. It always belongs to the
  latest block: a new block replaces it, and clearing the block deletes it.
- `stopFailure.reason` is one of `rate_limit`, `authentication_failed`,
  `oauth_org_not_allowed`, `account_on_hold`, `billing_error`,
  `invalid_request`, `model_not_found`, `server_error`, `max_output_tokens`,
  `cloud_credential_error` or `unknown` (Claude Code's own list). Any other
  word is stored as `unknown`.

**What is asked.** A person can only decide from the question itself, so
`ask` leaves the host, for sessions the allowlist admits. A subagent's block
is its parent's, but its `ask` is left out when the subagent itself works
outside the allowlist:

| Source                                          | `ask`                                                                                                 |
| ----------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| Claude Code `AskUserQuestion`                   | Each question, then its choices as `Options: A · B`                                                   |
| Claude Code and Codex, any other tool           | The tool's name and its command, path, URL or pattern (`Bash: git push`); otherwise its input as JSON |
| Codex `request_user_input_async`                | Each question's `title`, then its choices as `Options: A · B`                                         |
| Claude Code `Elicitation`                       | Its `message`                                                                                         |
| OpenCode `permission.asked`                     | Its `message` when it has one, else its action and resources                                          |
| OpenCode `form.created`                         | Each field's description (or title) and choices; the form's title when no field has either            |
| Pi `ui_prompt_start`                            | Its `title`. Pi's event carries no choices                                                            |
| The terminal (Codex dialogs, every Antigravity) | herdr-core's status message                                                                           |

A permission's text is a tool's input and can hold a secret. It is not
redacted: the operator chose to see it (2026-12-25). It is stored in the local
spool until flushed, in the session document while the session is blocked, and
in the Console's saved copy of the session archive until that is next saved.
It is never logged, counted in a metric, kept in hook state or put in
a push payload, and only admins can read it in the Console. A session that
dies while blocked keeps its last `ask` until another event arrives. A Codex
dialog taken for the previous thread's (below) shows its text on that thread
until the block is withdrawn.

Nothing else is shipped: not the user's prompt, a tool's result, the answer or
the error text of a failed turn. A `blocked` event, and the `heartbeat` that clears
one, carry no summary: the flusher applies them on top of the stored doc, and a
session with nothing recorded yet is skipped. When the terminal only adds its
address to a block a hook already reported, the hook's `ask` stands. A `stop-failed` event from a hook
carries the same summary a `stop` does.

**Where each harness reports it.** Verified on 2026-12-25 against the
installed releases, except where noted.

| Harness                                        | Blocked                                                                                                                                                                                                             | Answered                                                                                                                   | Failed stop                                                                            |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| Claude Code 2.1.358                            | `PermissionRequest` (tool `AskUserQuestion` is `question`, any other is `permission`), `Elicitation` (`question`)                                                                                                   | `ElicitationResult`, the tool's `PostToolUse`, `Interrupt`; a declined prompt can fire no hook, so the terminal reports it | `StopFailure` (`error`)                                                                |
| Codex 0.180.0                                  | `PermissionRequest` (`permission`), where the managed hook is installed (section 4.6); otherwise, and for a question dialog, the terminal. A question that does not stop it: `PostToolUse` ("Open questions" below) | the tool's `PostToolUse`, `Interrupt`, `Stop`; otherwise the terminal                                                      | no hook; the terminal's `error`                                                        |
| OpenCode 2.6.7                                 | `permission.asked` (`permission`), `form.created` (`question`, the question tool's form)                                                                                                                            | `permission.replied`, `form.replied`, `form.cancelled`                                                                     | `session.execution.failed` (`unknown`)                                                 |
| Pi 1.11.0 (package source; not installed here) | `ui_prompt_start` (`confirm` is `permission`, any other kind is `question`)                                                                                                                                         | `ui_prompt_end`                                                                                                            | `agent_before_settle` with `outcome: 'error'`, reported at `agent_settled` (`unknown`) |
| Antigravity 1.6.4                              | no hook; the terminal reports it                                                                                                                                                                                    | the terminal, or the next hook                                                                                             | `Stop` with `terminationReason: ERROR` (`unknown`)                                     |

Claude's `Notification` stays unregistered. Its `permission_prompt` repeats
`PermissionRequest` about six seconds later, `idle_prompt` is an ordinary
idle session, and its `message` is a body.

**Capability gaps.** Antigravity has no permission or question hook, and Codex
has none for a question dialog or a failed turn. Those states are known only for a
session in a herdr-core terminal. Outside one, or on a host whose events agent
is not running or has no credential, such a session reads as live and then
idle, as before. A dispatched run is headless and never waits on a prompt, so
runners report failed stops only.

An OpenCode or Pi session outside a terminal still reaches the Inbox, from its
hooks ([session attention](lifecycle/session-attention.md#session-attention)). A Claude
Code or Codex session outside one shows as blocked in session lists only,
except for a Codex open question (below), which reaches the Inbox.

**Open questions.** Codex asks through
`request_user_input_async`, in its default and Plan modes alike (checked on
2026-12-26 with 0.180.0). The call returns at once: Codex goes on working, or
ends its turn, and no dialog opens, so herdr-core reports `working` or `idle`.
The question still waits for a person, so the session is `blocked` with reason
`question` from the moment it is asked:

- The tool's `PostToolUse` names the tool and its questions. That `tool` event
  carries `blocked: { reason, since, ask }` beside its summary. Only the session's own
  question counts, not a subagent's, and only on a workstation: nobody can
  answer a dispatched run.
- The session's later `tool`, `stop` and `start` events carry
  `blocked: { reason, since, standing: true }`, which keeps the stored block and
  its text while their summary is stored. `since` names the question, so the
  text of another block is never taken for its own. The hook state holds only when the
  question was asked (`openQuestionAt`), never its text. Its `lastKind` stays
  the real event, so notices and `lcars:session` treat the session as working
  or idle, which it is.
- The user's next message closes it. Codex sends an answer as one, whether
  given in the question's own picker or typed. So do an interrupt, a failed turn,
  the session's end and its terminal closing. A message sent from outside the
  allowlist closes it too. A second question replaces the first one's text.
- A permission prompt or dialog is shown instead while it is open, because it
  stops the session. Once it is answered the question shows again, without its
  text: the stored text was the prompt's, and LCARS keeps no other copy.
- Codex reports nothing when a question is skipped (`ctrl+]`). It stays open
  until one of the events above, and an answer to one of several questions
  closes them all.

**The terminal join.** Every harness above reports its program status to its
terminal, and herdr-core publishes it. The host events agent already reads that
status for [session attention](lifecycle/session-attention.md#session-attention), which
lists the blocked sessions in the Inbox. In the same look it compares the status
with the session's last recorded event and appends what the hooks missed:

| Terminal status                           | Session's last event                | Recorded as                              | Metric `kind` |
| ----------------------------------------- | ----------------------------------- | ---------------------------------------- | ------------- |
| `blocked` (Codex, Antigravity)            | anything but `blocked` or `end`     | `blocked`, reason from the status `kind` | `blocked`     |
| `working`                                 | `blocked`                           | `heartbeat`                              | `answered`    |
| `idle` or `done`                          | `blocked`                           | `stop`                                   | `stopped`     |
| `error` (Codex)                           | anything but `stop-failed` or `end` | `stop-failed`, `unknown`                 | `failed`      |
| `error` (the others)                      | `blocked`                           | `stop`                                   | `stopped`     |
| terminal gone, or running another program | `blocked`, or an open question      | `end`                                    | `gone`        |

The `attention` facet records which harnesses have a gap in their hooks, and
only those take blocks and failures from the terminal. For the others the
terminal only ends a block, so a status that lags the hook cannot raise a
second one.

The event goes to the same spool under the same per-session lock and `seq`, so
hooks and the terminal can report the same block in either order. A dialog
opened after the recorded one was answered replaces it, and what it asks, even
when no look saw the session work in between: a later status than a block the
terminal reported, and for a block a hook reported, a question or a status more
than ten seconds later. Otherwise the dialog is that same block. The
terminal cannot show whose dialog it holds, so once a subagent worked outside
the allowlist, a mark beside the hook state notes it and the terminal's text is
left out for the rest of the session.
`lcars_events_agent_terminal_observations_total{kind}` counts these events.
A change that could not be recorded (a lock timeout, a full disk) is tried
again on the next look. That includes a blocked session's terminal that is
gone, which is looked at until its `end` is recorded.

A Codex dialog hides the status line that names its thread. The agent therefore
remembers the terminal it last saw a thread in, and keeps using it while that
terminal still runs the same Codex process and shows a dialog. A dialog opened
right after the terminal changed threads can be taken for the previous
thread's; that block is withdrawn once every Codex terminal names its thread
and none names this one.

**Ordering.** Hooks can run concurrently, so a slow `PostToolUse` for an
earlier tool can finish after the next tool's `PermissionRequest`. Each event
carries the time its hook started, the time the plugin saw it, or the terminal's
own status time. While a session is blocked, an event older than the block is
dropped, and so is a tool call that started before it (`duration_ms`, where the
harness reports one): that is a parallel tool finishing, not an answer. A
`blocked` event older than a later prompt, answer, stop or end is dropped. A
subagent's block is its parent's, because the prompt appears in the parent's
terminal. A tool call clears only a block raised by the same agent, or one only
the terminal reported; every other event of the session clears it. An answer
recorded before its own prompt is remembered, so the late prompt is dropped, and
so is a failure older than the user's next message.
OpenCode and Pi give no tool duration, so their plugins report no finished tool
while a prompt is open.

**Clearing.** The next `prompt`, `tool`, `heartbeat`, `stop`, `stop-failed`,
`start` or `end` event clears `blocked`, unless it carries an
open question. The next `start`, `prompt`, `tool`,
`blocked` or `stop` event clears `stopFailure`; `end` keeps it, so an ended
session still shows that its last turn failed. A `stop` within ten seconds of
a `stop-failed` is the same stop reported twice and is dropped. An error
the terminal showed up to ten seconds before a recorded `stop` replaces it; one
older than any other event belongs to an earlier turn and is dropped.

Claude Code does not wait for `StopFailure` hooks: `claude -p` exits and kills
them. The stub therefore hands that payload to a detached client through
`hook-inflight/`, as it does for Codex's `SessionEnd`. The kill can still land
before that handoff, about once in ten runs on 2 CPUs (measured with 2.1.358),
so the hook alone cannot be relied on. Claude does wait for `SessionEnd`, and by
then its transcript holds the error. An `end` whose session has no failure
recorded therefore carries `stopFailure` when the last user or assistant message
in the transcript is an API error (`isApiErrorMessage`), with that message's
`error` as the reason. Its text is not read. The two hooks run at the same time,
so a failure recorded after the session's end is sent as another `end` that
carries `stopFailure`, and the session stays ended.

**Display.** No event arrives while a session waits, so the ten-minute
observation window cannot apply. `displayLiveness` shows a stored `blocked` as
`blocked` for 12 hours after it was observed and as `stale` (state unknown)
after that; it never decays to `idle` or `ended`. A blocked session counts as
active wherever live and idle ones do: ownership, event subscriptions and the
link to its pane.

## 5. Hook configuration

### 5.1 Claude Code (`~/.claude/settings.json`, or `$CLAUDE_CONFIG_DIR/settings.json`)

```json
{
  "hooks": {
    "SessionStart": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "[ -x \"$HOME/.claude/hooks/lcars-hook.sh\" ] && sh \"$HOME/.claude/hooks/lcars-hook.sh\" claude || true",
            "timeout": 10
          }
        ]
      }
    ],
    "UserPromptSubmit": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "[ -x \"$HOME/.claude/hooks/lcars-hook.sh\" ] && sh \"$HOME/.claude/hooks/lcars-hook.sh\" claude || true",
            "async": true
          }
        ]
      }
    ],
    "PostToolUse": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "[ -x \"$HOME/.claude/hooks/lcars-hook.sh\" ] && sh \"$HOME/.claude/hooks/lcars-hook.sh\" claude || true",
            "async": true
          },
          {
            "type": "command",
            "command": "[ -x \"$HOME/.claude/hooks/lcars-hook.sh\" ] && sh \"$HOME/.claude/hooks/lcars-hook.sh\" claude notice || true",
            "timeout": 5
          }
        ]
      }
    ],
    "Stop": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "[ -x \"$HOME/.claude/hooks/lcars-hook.sh\" ] && sh \"$HOME/.claude/hooks/lcars-hook.sh\" claude || true",
            "timeout": 5
          }
        ]
      }
    ],
    "SubagentStop": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "[ -x \"$HOME/.claude/hooks/lcars-hook.sh\" ] && sh \"$HOME/.claude/hooks/lcars-hook.sh\" claude || true",
            "async": true
          }
        ]
      }
    ],
    "SessionEnd": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "[ -x \"$HOME/.claude/hooks/lcars-hook.sh\" ] && sh \"$HOME/.claude/hooks/lcars-hook.sh\" claude || true",
            "timeout": 5
          }
        ]
      }
    ],
    "PermissionRequest": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "[ -x \"$HOME/.claude/hooks/lcars-hook.sh\" ] && sh \"$HOME/.claude/hooks/lcars-hook.sh\" claude || true",
            "async": true
          }
        ]
      }
    ],
    "Elicitation": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "[ -x \"$HOME/.claude/hooks/lcars-hook.sh\" ] && sh \"$HOME/.claude/hooks/lcars-hook.sh\" claude || true",
            "async": true
          }
        ]
      }
    ],
    "ElicitationResult": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "[ -x \"$HOME/.claude/hooks/lcars-hook.sh\" ] && sh \"$HOME/.claude/hooks/lcars-hook.sh\" claude || true",
            "async": true
          }
        ]
      }
    ],
    "StopFailure": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "[ -x \"$HOME/.claude/hooks/lcars-hook.sh\" ] && sh \"$HOME/.claude/hooks/lcars-hook.sh\" claude StopFailure || true",
            "timeout": 5
          }
        ]
      }
    ],
    "Interrupt": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "[ -x \"$HOME/.claude/hooks/lcars-hook.sh\" ] && sh \"$HOME/.claude/hooks/lcars-hook.sh\" claude || true",
            "timeout": 5
          }
        ]
      }
    ]
  }
}
```

`SessionStart` is synchronous because its stdout is injected as context;
the client prints nothing. `PostToolUse` runs asynchronous telemetry alongside a
synchronous `notice` handler (`timeout: 5`) that delivers pending watch notices.
`Stop` is synchronous too: when `claude -p` exits
while an async `Stop` hook is still running, it cancels that hook and skips
`SessionEnd` hooks entirely, which on a 2-CPU runner lost every end event
(found by `apps/runner-autoscaler/runner-image/hook-telemetry.test.sh`). It
costs one hook run (about 0.1-0.3 s) at the end of each turn. `async: true`
everywhere else means the agent never waits on telemetry mid-turn.

`PermissionRequest`, `Elicitation` and `ElicitationResult` are asynchronous and
print nothing, so they never decide a prompt. `StopFailure` replaces `Stop` on a
failed turn and is synchronous for the same reason.

`lcars integration install claude` also writes a Claude Code mod to
`~/.claude/skills/lcars-notices/` (`.claude-plugin/plugin.json`,
`hooks/hooks.json` and `hooks/register.ts`), which Claude Code loads by itself.
It attaches the session for
[event notices](event-subscriptions.md#attached-sessions) from `session.start`,
reports `session.state`, and attaches again under the new session ID after
`/clear`. Its `session.append` hook trims Claude Code's closing paragraph from
the notices it submitted and passes every other row on unread. It was checked on
2.1.358.

### 5.2 Codex (`~/.codex/hooks.json`, and `$CODEX_HOME/hooks.json` on runners)

```json
{
  "hooks": {
    "SessionStart": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "[ -x \"$HOME/.codex/lcars-hook.sh\" ] && sh \"$HOME/.codex/lcars-hook.sh\" codex SessionStart || true",
            "timeout": 10
          }
        ]
      }
    ],
    "UserPromptSubmit": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "[ -x \"$HOME/.codex/lcars-hook.sh\" ] && sh \"$HOME/.codex/lcars-hook.sh\" codex UserPromptSubmit || true",
            "async": true
          }
        ]
      }
    ],
    "PostToolUse": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "[ -x \"$HOME/.codex/lcars-hook.sh\" ] && sh \"$HOME/.codex/lcars-hook.sh\" codex PostToolUse || true",
            "async": true
          },
          {
            "type": "command",
            "command": "[ -x \"$HOME/.codex/lcars-hook.sh\" ] && sh \"$HOME/.codex/lcars-hook.sh\" codex notice || true",
            "timeout": 5
          }
        ]
      }
    ],
    "Stop": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "[ -x \"$HOME/.codex/lcars-hook.sh\" ] && sh \"$HOME/.codex/lcars-hook.sh\" codex Stop || true",
            "timeout": 5
          }
        ]
      }
    ],
    "SubagentStop": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "[ -x \"$HOME/.codex/lcars-hook.sh\" ] && sh \"$HOME/.codex/lcars-hook.sh\" codex SubagentStop || true",
            "async": true
          }
        ]
      }
    ],
    "Interrupt": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "[ -x \"$HOME/.codex/lcars-hook.sh\" ] && sh \"$HOME/.codex/lcars-hook.sh\" codex Interrupt || true",
            "timeout": 1
          }
        ]
      }
    ],
    "SessionEnd": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "[ -x \"$HOME/.codex/lcars-hook.sh\" ] && sh \"$HOME/.codex/lcars-hook.sh\" codex || true",
            "timeout": 3
          }
        ]
      }
    ]
  }
}
```

The managed file, `/etc/codex/hooks.json`, holds the rest (section 4.6):

```json
{
  "hooks": {
    "PermissionRequest": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "[ -x \"${CODEX_HOME:-$HOME/.codex}/lcars-hook.sh\" ] && sh \"${CODEX_HOME:-$HOME/.codex}/lcars-hook.sh\" codex PermissionRequest || true",
            "async": true
          }
        ]
      }
    ]
  }
}
```

One file serves every account, so the command finds each account's own Codex
directory when it runs.

Codex's `async: true` runs a command hook in the background (up to eight
per session). The client still hands the network to the detached flusher
(section 4.1 step 6), so `SessionStart`, `Stop`, `SessionEnd`, and
`Interrupt`, which stay synchronous, cost only the local reduce. `Stop` is
synchronous for the same reason as Claude's: `codex exec` exits on its last
turn, so an async `Stop` never recorded a stop, and while it still held the
session lock the following `SessionEnd` could wait past the 3 s Codex
enforces on `SessionEnd` hooks whatever their `timeout` (measured: a 2.5 s
hook completes, a 3.5 s hook is killed).

Even an uncontended `SessionEnd` cannot rely on finishing inside that cap:
starting node and reducing the rollout took about 3 s per hook in the arm64
image build under QEMU, and the end was lost (#2827). The Codex stub
therefore returns from `SessionEnd` at once. It copies the payload into
`~/.local/state/agent-lcars/hook-inflight/` and starts a detached
`lcars hook codex` in its own session, which deletes the payload once it is
done. A host without `setsid` (stock macOS) keeps the in-place hook rather
than leave the client in the hook's process group. The runner drain
(`hook-telemetry-bootstrap.sh`) waits for that directory to empty, bounded at
30 s, before it fences late events.

The `command` is a constant launcher stub, the shape herdr uses for
`herdr-agent-state.sh`: `~/.codex/lcars-hook.sh` execs the `lcars` bundle
with the runtime name. Codex hashes the hook entry, not the script it
launches, so behavior changes never re-trigger trust (section 4.7). The
Claude entries in 5.1 use the same stub at `~/.claude/hooks/lcars-hook.sh`.

### 5.3 OpenCode (`agents/opencode/lcars-telemetry/index.js`)

OpenCode has no command hooks, so the plugin maps its bus events onto the
same hook names and hands each to a detached `lcars hook opencode`:

| OpenCode event                                                     | Reported as                                      |
| ------------------------------------------------------------------ | ------------------------------------------------ |
| `session.created` (no `parentID`), or the first event of a session | `SessionStart`                                   |
| `session.inbox.delivered`, first sight of an inbox id              | `UserPromptSubmit`                               |
| `session.tool.success`                                             | `PostToolUse`                                    |
| `session.idle`, `session.execution.{succeeded,interrupted}`        | `Stop`                                           |
| `session.execution.failed`                                         | `StopFailure`                                    |
| `permission.asked`, `form.created`                                 | `PermissionRequest`, `Elicitation` (no snapshot) |
| `permission.replied`, `form.replied`, `form.cancelled`             | `ElicitationResult` (no snapshot)                |
| `session.compaction.started`                                       | nothing; saves the messages about to be dropped  |
| `session.deleted` (lifecycle-only, see the top)                    | `SessionEnd`                                     |

OpenCode 2.6.7 sets the plugin up once per directory it has open, in one
process, and sends every copy the events of every session. The first copy
reports and attaches all of them; the others only keep up. When OpenCode
disposes the first copy, the next one takes over with the sessions it knew, so
each event is reported once and each notice arrives once, whatever number of
directories is open. `session.deleted` names no directory, so the plugin
remembers where each session works from its other events, or from looking it up
when it attaches it. For a session it knows neither way, it falls back to the
reporting copy's directory.

A permission or form in a subagent session is reported for its root session,
with the subagent's session ID as `agent_id` and the subagent's own directory,
so `lcars hook` applies the subagent rule in section 4.8 to what it asks. The
directory is read once, when the prompt opens, and kept with it: a session can
be moved while its prompt waits, and a repeated report must not send text that
was withheld. A subagent whose directory cannot be read is reported without
one, which counts as outside the allowlist.
When the prompt reported last is answered while another is open, the plugin
reports the open one again, so the stored `ask` is one still waiting.
The client drops a block for a session it has no state for, so the plugin holds
a session's prompts and answers until the client that took its first report has
exited. Each keeps the time it happened.

After each tool the plugin also runs `lcars hook notice` and hands the context it
prints to the running turn with `ctx.session.synthetic` (`delivery: 'steer'`),
which the model reads before its next request. OpenCode 2.6.7 puts the tool's
name on `session.tool.input.started` and its input on `session.tool.called`, not
on `session.tool.success`, so the plugin keeps both by tool call ID until the
call ends.
The client admits a session by its directory, so the plugin sends the
session's own directory and skips a session whose directory it cannot read.

The plugin attaches each top-level session it sees for
[event notices](event-subscriptions.md#attached-sessions), and detaches it when
the session is deleted or the plugin is disposed.

`setup()` also returns a cleanup function, the only point where a final
report can hold `opencode run` open: event delivery is not awaited. It
waits up to 5 s (`DISPOSE_WAIT_MS`) for running reports. Without that wait
a CPU-starved runner (`--cpus=1` plus busy loops) lost the `Stop` report in
3 of 7 runs; with it, 16 of 16 recorded it.

### 5.4 Antigravity (`~/.gemini/config/hooks.json`)

`lcars integration install agy` writes the stub
`~/.gemini/config/hooks/lcars-hook.sh` and registers `SessionStart`,
`PreInvocation`, `PostToolUse` and `Stop` (10 s each) to run
`lcars hook agy <event>`; `ANTIGRAVITY_CONFIG_DIR` moves both files
(`apps/telemetry-watcher/src/lib/hook/integration.ts`). `parseHookPayload`
accepts Antigravity's field names (`conversationId`, `transcriptPath`,
`workspacePaths[0]`, `modelName`, `terminationReason`) and maps
`PreInvocation` to the `prompt` kind. Antigravity 1.6.4 names
`transcript_full.jsonl` in `transcriptPath`; the client reduces the
`transcript.jsonl` beside it, the file `runner finalize` also reads, because
the adapter rejects the full copy to avoid counting a session twice.
Antigravity sends no `SessionEnd`, so its sessions end through the ordinary
idle and finalize paths.

Antigravity parses hook output strictly: an unknown field discards the whole
output. Its `PostToolUse` accepts no context (`additionalContext` is one such
unknown field), so context for the model goes out as
`{"injectSteps":[{"systemMessage":{"systemMessage":"..."}}]}` from the
`PreInvocation` that precedes the next model request. A pending watch notice is
claimed there. An artifact nudge found at `PostToolUse` waits in
`~/.local/state/agent-lcars/hook-context/` until that `PreInvocation` takes it.
Checked against Antigravity 1.6.4 on 2026-12-25 with a codeword the model could
only learn from each channel.

A `Stop` whose `terminationReason` is `ERROR` is recorded as a failed stop.
Antigravity's permission and question prompts fire no hook (section 4.8).

### 5.5 Pi (`~/.pi/agent/extensions/`)

`lcars integration install pi` writes the extension
(`apps/telemetry-watcher/src/lib/hook/pi-extension-source.ts`). It maps
`session_start`, `agent_start`, `tool_execution_end`, `agent_settled` and
`session_shutdown` to `SessionStart`, `UserPromptSubmit`, `PostToolUse`,
`Stop` and `SessionEnd`; `ui_prompt_start` to `PermissionRequest` or
`Elicitation` and `ui_prompt_end` to `ElicitationResult`; and an
`agent_settled` whose `agent_before_settle` had `outcome: 'error'` to
`StopFailure`. The prompt's title is sent as what is asked, and when the newest
of several open prompts is answered the extension reports one that still waits.

### 5.6 OpenClaw (`~/.openclaw/extensions/lcars-telemetry/`)

`lcars integration install openclaw` writes the plugin
(`apps/telemetry-watcher/src/lib/hook/openclaw-plugin-source.ts`). `install all`
includes it only where OpenClaw's state directory exists. It maps
the first `model_call_started` of a turn, `after_tool_call`, `agent_end` and
`session_end` to `UserPromptSubmit`, `PostToolUse`, `Stop` and `SessionEnd`, and
an `agent_end` with an error to `StopFailure`. A conversation's first turn also
reports `SessionStart`.

One LCARS session is one conversation. Its ID is the OpenClaw session ID at the
conversation's first turn, and stays when a compaction changes that. `/new` and
`/clear` can start a new conversation under the same OpenClaw session ID. The
new one then gets that ID with a random suffix, so a late event never mixes the
two. Such a session has no archived summary of its own, because the archive
knows only the OpenClaw ID.

The plugin reports only the agents that its `agents` setting names, and never a
subagent. It sends no directory, model, text or transcript path, so LCARS
handles each event as one from outside the allowlist: the session is alive, and
nothing else. The [session archive](../apps/telemetry-watcher/README.md#session-archive)
supplies the summary.

`agent_end` carries the conversation, so OpenClaw withholds it unless the
operator sets `plugins.entries.lcars-telemetry.hooks.allowConversationAccess`.
The plugin reads only whether the turn failed. Without that setting a session
never reads as idle, and `--deliver idle` notices wait.

```json
{
  "plugins": {
    "entries": {
      "lcars-telemetry": {
        "enabled": true,
        "hooks": { "allowConversationAccess": true },
        "config": { "agents": ["<agent id>"] }
      }
    }
  }
}
```

After a CLI release changes the plugin, `openclaw plugins reload lcars-telemetry`
or the next Gateway restart loads it.

## 6. Operations

- **Health.** There is no per-host health document or alert. A host that
  stops reporting leaves its sessions to age out through `displayLiveness`
  (4.3).
- **Debugging a missing session.** `hook.log` shows every gate decision.
  `lcars hook flush` drains the spool by hand, `lcars hook <runtime> --inline`
  writes synchronously, and `lcars integration status all` reports an
  outdated or hand-edited install (see the
  [telemetry-watcher README](../apps/telemetry-watcher/README.md#hook-client-lcars-hook)).
- **Credential loss.** Without a readable writer key the flusher leaves events
  in the spool (5 MB cap, oldest first) until one appears. Nothing on the
  agent side fails, and a dropped event only delays a doc update because the
  next event re-sends the full summary.
- **Privacy gate.** Hooks fire for every project on the workstation. The gate
  runs before any read of `transcript_path`, and the test suite includes
  non-allowlisted cwd fixtures asserting that only the session's existence and
  liveness are written from there (4.1 step 2).
- **Missed `SessionEnd`.** Tolerated by `displayLiveness` ageing (4.3); the
  session shows as `idle`, then as `stale`, and never as `ended`. A
  QueueExecutor worker that dies (node reboot, OOM, eviction) never runs
  `runner finalize` either. When the executor's exit report gets `lost` back
  from the Work API, it sets `liveness: ended` on that run's `live`/`idle`
  session docs, each in a transaction that re-reads the doc and skips one
  that is already terminal or now carries another `runId` (a resumed retry).
  A late flush from the dying worker keeps the lost run's `runId`, so it is
  still ended (`apps/runner-autoscaler/lost_run_sessions.go`). Best effort,
  and only when executor status publication is enabled.
- **Terminal join.** `lcars_events_agent_terminal_observations_total{kind}`
  counts the events the terminal added (section 4.8).
- **Version skew.** The runner image build gate
  (`apps/runner-autoscaler/runner-image/hook-telemetry.test.sh`) runs the
  image's five real CLIs against a local fake provider and requires the
  lifecycle events described in section 8.

## 7. Decisions

1. Per-repo opt-in via committed `.claude/settings.json` / `.codex/hooks.json`:
   **rejected.** `--settings` and project settings do merge additively, but
   worktrees outside the repo and Codex trust prompts make it noisier than
   one homegit-managed allowlist.
2. Codex hook trust: **a constant launcher stub, and managed hooks for every
   new entry** (section 4.6), not pre-computed `trusted_hash` entries. The hash
   input is undocumented and did not match any simple serialization. Changed on
   2026-12-25: adding `PermissionRequest` to `~/.codex/hooks.json` stopped every
   interactive Codex start on a host until someone reviewed it. Moving the
   already reviewed entries was rejected, because it shifts other tools' hooks
   in the same events and makes Codex ask about those.
   Changed on 2026-12-28: homegit trusts changed launcher entries through
   Codex's own `hooks/list` and `config/batchWrite`, which report and store the
   hash, so nothing computes one. New entries stay managed.
3. Hook distribution: **`lcars integration install`** owns the user-level hook
   entries and launcher scripts (section 4.7); homegit calls it rather than
   templating hook JSON. Homelab delivers the managed Codex file.

## 8. Live verification on runners

Two checks cover different things:

1. **Which lifecycle events arrive.** The runner image's build gate
   (`apps/runner-autoscaler/runner-image/hook-telemetry.test.sh`) runs the
   real `claude -p`, `codex exec`, `agy -p`, `pi --print` and `opencode run`
   against a local fake provider that asks each harness for one tool call.
   It requires `start`, `prompt`, `tool` and `stop` from all five, and `end`
   from every harness whose capability record says its session ends with the
   process (section 3.1): Claude Code, Codex and Pi. It checks that every
   spooled event describes the dispatched session and that the final `stop`
   summary counts the tool call, which proves the transcript was read.
   `tools/contract-tests/hook-telemetry-runtime-smoke.test.ts` compares the
   required kinds with the record, so a new harness needs a leg here.

   A second Claude Code turn, whose provider returns an error, must record
   its failure with the reason (section 4.8). Prompts for a person are not
   covered: a dispatched run is headless and never shows one.

   Two harnesses report no `end`, and the gate does not ask for one.
   Antigravity has no such event. OpenCode reports one only for
   `session.deleted`, which `opencode run` never causes.

   `PostToolUse` ships at most once per 15 s (section 4.1), and a scripted
   turn is much shorter. The fake provider therefore runs
   `pace-hook-events.sh`. Before it requests the tool, it waits for the
   start and prompt events and ages the session's last ship time. Before its
   final reply, it waits for the tool event, because Claude Code and Codex run
   that hook in the background and a turn that ends first can cut it off. No
   client setting shortens the throttle. Antigravity uses `modelProvider: gemini` with `GOOGLE_GEMINI_BASE_URL`, so
   it needs no account.

2. **That hooks write real runner sessions.** A run on real work, read back
   from the `sessions` collection.

Firestore cannot show which lifecycle events landed. It keeps one doc per
session with no per-event history, and the stored event kind survives only
as `liveness`. Both a hook `end` and `runner finalize` write
`liveness: ended`, and finalize leaves `observer` in place. So
`observer.kind == "hook"` plus `liveness == "ended"` on a finished run
proves that hooks reported during the run; it does not show whether the
hook `SessionEnd` landed, nor that finalize ran. The runner keeps no hook
log after the job, so there is no other live record.

To check a runner on real work:

1. Pick a real issue per
   [the real-work proof policy](testing-policy.md#development-proof-uses-real-work)
   and start a run on it: apply an `agent:*` label (removing and re-adding
   it on a finished task starts a fresh run), or post a tagged reply
   (`@claude`, `/codex`, `/oc`, or `/agy`; triggers are in
   `libs/dispatch-contracts/src/pipelines.ts`), which resumes the previous
   session when one parked or finished.
2. After the run ends, query `sessions` for its `runId`
   (`<owner>/<repo>#<n>/r<k>`) with Firestore `runQuery`, and check
   `observer.kind`, `observer.clientVersion`, and `observer.seq`.
