# Agent LCARS Telemetry Watcher

Session telemetry tooling for the session store's Firestore database — the id
`AGENT_TELEMETRY_DATABASE_ID` names, which is the project's `(default)` in the
deployed project, the same one the [Agent LCARS](../console) console reads from.
Live session telemetry comes from each coding agent's own hooks through the
`lcars hook` client
([Hook client](#hook-client-lcars-hook) below,
[docs/hooks-telemetry-design.md](../../docs/hooks-telemetry-design.md)).
This app ships:

- the `lcars` operator CLI bundle (`session-title-cli` target,
  `lcars-session-title.cjs`): session titles/status, Work, watches,
  integrations, investigation commands and the
  [event delivery agent](#event-delivery-agent-lcars-events-agent), installed on
  workstations and baked into the runner image;
- the hook client (`hook-cli` target, `lcars-hook.cjs`), installed on
  workstations and baked into the runner image;
- the hook spool flusher (`hook-flush-cli` target);
- the runner bundle (`bundle` target, `sidecar.cjs`): QueueExecutor's
  `runner finalize` and `runner resume` passes.

The polling host watcher daemon (issue #2540) and the runner's live polling
sidecar are retired (hooks telemetry phase 3) and their code is deleted:
any `node sidecar.cjs` invocation other than `runner <finalize|resume>`,
including the retired `runner sidecar`, is a usage error.

## `lcars` commands

Both installed launchers (the workstation one from `bin/lcars-launcher.sh` and the runner
image's `lcars.sh`) send `lcars hook ...` to a separate bundle built from
`src/hook-cli.ts`, and every other command to the operator CLI dispatched by
`src/session-title-cli.ts`. That bundle holds the Pub/Sub client and React for
one command each, so both are imported only when that command runs, and the
bundle is minified: Node parses the whole file on every start.
The launchers also turn on Node's compile cache
(`~/.cache/agent-lcars/node-compile`). Agents wait for the hook bundle on
every tool call, so `bin/verify-workstation-cli.sh` caps its size. Measured on
laforge on 2026-12-28 (medians, bare Node 31 ms): a `PostToolUse` hook 57 ms, an
operator command 156 ms. The hook bundle prints usage to stderr for a
missing or unknown hook subcommand and always exits 0, even then; its other
decisions go to `hook.log`. Other commands report errors their own way: for
example, a bare `lcars investigate` reports `invalid-input`, and its usage is
printed only for `--help`.

- `lcars session title "<text>"` / `--clear` and `lcars session status
"<text>"` / `--clear`: the declared title and the current-activity line
  ([Session titles](#session-titles-issue-1212)).
- `lcars session archive --consent <path>` / `--revoke`: consented transcript
  snapshot ([Archived CLI transcripts](#archived-cli-transcripts)).
- `lcars session share on [<owner>/<name> ...]` / `off` / `status`: standing
  consent to share this host's session transcripts
  ([Standing consent](#standing-consent)).
- `lcars session exclude [<owner>/<name> | <directory>]` / `include` and
  `lcars session coverage`: keep a repository or directory out
  of the session archive, and see what this host has and has not archived
  ([Session archive](#session-archive)).
- `lcars session messages on|off|status`: whether this host types messages
  an admin sends from the Console into its sessions' terminals
  ([operator messages](../../docs/lifecycle/operator-messages.md#operator-messages-to-local-sessions)).
  Off by default. The switch is the owner-only file
  `~/.config/agent-lcars/session-messages.json`, which is never uploaded.
- `lcars session openclaw list [--agent <id>]` and
  `lcars session openclaw read <session-id> [--agent <id>]`: read OpenClaw
  sessions stored on this host ([OpenClaw sessions](#openclaw-sessions)).
- `lcars watch` / `lcars watches` / `lcars unwatch`: subscribe the current
  session (or dispatched Work) to event notices, list active watches, or
  remove one (`src/lib/session-events-command.ts`). The retired
  `lcars session <watch|subscribe|subscriptions|unsubscribe>` forms (#4081)
  exit 2 with a usage error naming their replacement.
- `lcars comment <key-or-uri> --body-file <path> [--parent-comment-id <uuid>]`:
  post a GitHub PR, issue, or Outline document comment and register its
  receipt with active `--exclude-self` watches (`src/lib/comment-command.ts`).
- `lcars hook <claude|codex|opencode|pi> [--inline]`,
  `lcars hook agy [<event>] [--inline]`, `lcars hook notice`, and
  `lcars hook flush`: the hook client ([Hook client](#hook-client-lcars-hook)).
  `lcars hook notice` returns pending `PostToolUse` context for the current
  session. For `agy`, the event argument names the hook event when the payload
  has no `hook_event_name`; without either the event is silently dropped. The
  installed integration always passes it.
- `lcars events agent`: the workstation event delivery agent
  ([Event delivery agent](#event-delivery-agent-lcars-events-agent)).
- `lcars events ensure`: start this host's events agent service if it is
  installed, enabled and stopped ([Starting it](#starting-the-events-agent)).
- `lcars integration <install|uninstall|status> <claude|codex|opencode|agy|pi|all>`:
  installs or removes the runtime hook entries ([Host setup](#host-setup)).
- `lcars work ...`: the Work API client (`create`, `status`, `list`,
  `cancel`, `redispatch`, `reply`, `job`, `secrets`, `metrics`, `outbox`,
  `owner`, `issue`, `issues`, `dispatch`, `ask`, `say`, `inbox`, `source`, `review`). `WORK_CLI_USAGE`
  in `src/lib/work-command.ts` is the full grammar; `work secrets` is
  `src/lib/job-secrets-command.ts`.
- `lcars investigate --request-id <key> (--question <text> | --question-file
<path>) ...`: see `INVESTIGATE_CLI_USAGE` in `src/lib/investigate-command.ts`.

### In a dispatched run

A dispatched run holds its run token, plus whatever job secrets its recipe
grants. It has no events agent and no operator credential, so some commands
work only when their condition holds. Operator `work` commands send the run
token, which the Work API accepts only from an
[administrative job](../../docs/repository-jobs.md#administrative-jobs):

| Command                                                                   | Works in a run when                                           |
| ------------------------------------------------------------------------- | ------------------------------------------------------------- |
| `session title`, `session status`                                         | Always                                                        |
| `artifact register`, `artifact list`                                      | Always                                                        |
| `watch`, `watches`, `unwatch`                                             | The run belongs to native Work, in a mode an event can resume |
| `artifact publish outline`, `artifact feedback`                           | The run was granted `OUTLINE_AGENT_API_KEY`                   |
| `artifact publish garage`                                                 | The run was granted the `garage-rclone` file                  |
| `artifact publish public`, `artifact unpublish`, `artifact list --public` | Never: jobs are not given the public files credential         |
| `work ask`, `work say`, `work inbox`                                      | From a coding run with its run token                          |
| `work owner` and the other operator `work` commands                       | The run is an administrative job                              |

The help of `watch`, `artifact` and `work` states these limits, and
`src/lib/run-commands.spec.ts` runs each command with only a run's credentials.

## QueueExecutor issue-agent telemetry paths

CI issue-agent (`source: 'issue-agent'`) telemetry is provided by provider
hooks plus the standalone runner bundle (this app's `bundle` Nx target,
esbuild-bundled with every dependency inlined including
`@google-cloud/firestore`), baked into the self-hosted runner image at
`/usr/local/lib/agent-lcars/sidecar.cjs`
(this repo's own `apps/runner-autoscaler/runner-image/Dockerfile` builds
it from this repo's own `main` at image-build time — see issue #30; that
Dockerfile is the single source, and the former hand-synced duplicate in
`jlapenna/homelab` was removed along with the local-build fallback it
served). No download, no version pin to keep in
sync: the image build is the only "release" step, replacing a
publish-then-pin scheme whose pin silently went stale for months (#29).

1. **Mid-run, live (provider hooks — hooks telemetry phase 3):**
   `direct-runner.sh` installs the provider's hook entries for every
   pipeline (Claude Code, Codex, and Antigravity through `lcars integration install`;
   OpenCode through the `lcars-telemetry/` plugin already in the image's
   OpenCode config) and exports the run context the hook client stamps on
   each event. There is no selector and no polling fallback: if the hook
   install fails (for example, unreadable writer credentials) the run prints
   a `::warning::` and continues without live telemetry. This lights up
   Agent LCARS's In-Flight UI (#3092) with live turns and tokens while the
   job is running.

2. **Finalize, authoritative (`runner finalize` — issue #24):**
   `direct-runner.sh` finalizes once the provider exits: it first fences and
   drains the hook spool (so no late hook event can reopen an ended
   session), then runs `sidecar-lifecycle.sh finalize`, which does one last
   reduce pass with liveness hardcoded to `'ended'`, uploads the raw
   transcript and Claude Code's `tool-results` to
   `AGENT_TELEMETRY_ARCHIVE_BUCKET`, where they expire 90 days after the
   session's last activity, and upserts the
   authoritative final doc. Finalization runs even without live hooks.
   Successful uploads supply `transcriptGcsUri`. If the upload fails,
   `src/lib/finalize.ts` can still write the ended session without a browsable transcript.
   Every transcript, OpenCode resume export and Antigravity conversation copy
   passes through `redactSecrets` first: the Pod's own credentials (the files
   `direct-runner.sh`'s `runner_secret_files` lists in
   `LCARS_REDACT_SECRET_FILES`, including the Codex auth restored at run
   start as well as the one Codex may have refreshed since, a Goose job's
   credentials exactly as delivered (`LCARS_REDACT_VALUES_FILE`), the secret
   environment variables, and GitHub token shapes) become `[REDACTED]` (same-length filler inside an
   Antigravity database) in the archive and the session doc
   (jlapenna/homelab#4683). This keeps the runner's own bearers out of the
   archive; it is not a boundary against a credential the agent fetched
   from elsewhere.

3. **Resume, pre-run (`runner resume` — native work items sub-project 6):**
   `direct-runner.sh` runs it before the provider when the dispatched work
   carries a resume request —
   `node sidecar.cjs runner resume --session-id <id> --transcript-uri
<gcsUri> --cwd <dir>` — to download a prior session's archived
   transcript into the provider's local session store. See `src/main.ts`'s
   `_runRunnerResumeForTesting`. Success prints the path of the restored
   transcript or, after validating the export's `info.id` and successfully
   importing it, the requested OpenCode session ID. On failure the helper
   prints nothing and exits zero. The direct runner checks this output and
   stops a requested resume if the restore failed.

## Archived CLI transcripts

`lcars session archive --consent /absolute/path/to/transcript.jsonl` creates
one snapshot of the current Claude Code, Codex, or Antigravity session. It uses
the existing session-id environment resolution, host identity, repository
allowlist and host-telemetry credential. Consent is specific to this
invocation: it does not enable background uploads, discover other sessions or
change hook privacy. The session must already exist in telemetry on this host.
Validation streams line by line into a private immutable staging snapshot before
uploading to GCS (resumable above 5 MiB). Runner sessions, unsupported formats,
mixed-session files, symlinks, records exceeding 32 MiB (`MAX_TRANSCRIPT_LINE_BYTES`),
and files exceeding the 512 MiB safety ceiling (`CLI_TRANSCRIPT_SAFETY_MAX_BYTES`)
are refused.

`lcars session archive --revoke` immediately invalidates the current session's
archive pointer and attempts deletion of its current snapshot. A capture token
fences an upload racing revocation or another snapshot. Hook writes preserve
this archive state, and task history/session details retain their existing
reader behavior. Commands return nonzero on failure and redact provider errors.

For a running Claude Code, Codex or Antigravity CLI session,
`lcars session archive --consent /absolute/path/to/transcript.jsonl --follow`
shares a rolling window in the foreground. The operator consents to this
file and its appends for this invocation only. Existing one-shot consent
never starts a stream. Use the same identity, validation, allowlist, bucket
and lifecycle checks as a snapshot. Pin the open file, process only complete
JSONL records, coalesce updates and limit the visible tail to 512 KiB.
Do not replace an existing archive. Stop with Ctrl-C. Revocation also
invalidates any active publisher. A lost publisher's lease expires within
two minutes. Remove superseded objects on a best-effort basis. The same
seven-day storage lifecycle applies to residual objects. Hooks still send
metadata only.

The existing flusher bundle owns Firestore and Storage access, keeping the
interactive hook bundle free of those clients. The writer checks the deployed
bucket metadata for the reviewed seven-day Delete rule covering all versions
under `cli-consented-v1/` before uploading. Terraform owns that narrow lifecycle
rule and the writer's bucket-metadata read grant; apply them through the owning
operator workflow before installing the updated CLI/flusher pair. No old
`AGENT_TELEMETRY_CLI_ARCHIVE_POLICY` setting restores the retired daemon.

Console access expires seven days after capture. Object deletion is asynchronous;
noncurrent versions and any bucket soft-delete retention can outlive console
access. Revocation does not promise immediate physical erasure. See
[Cloud Storage lifecycle behavior](https://docs.cloud.google.com/storage/docs/lifecycle).
Existing runner archives and historical CLI object prefixes retain their policies.

Rollout acceptance requires the deployed lifecycle/IAM receipt, the installed
CLI/flusher bundle identities, one explicitly consented real session rendered
in Console, and revocation verified through the same reader. Source tests do
not establish those production outcomes.

### Standing consent

An operator can consent once for a host instead of once per session:

- `lcars session share on` shares every session in a repository on the
  telemetry allowlist. `lcars session share on <owner>/<name> ...` shares
  only the named repositories; each must be on the allowlist.
- `lcars session share off` withdraws it. Every live window this host
  publishes under it is removed within about ten seconds. Snapshots already
  archived keep their seven-day access; `lcars session archive --revoke`
  removes one.
- `lcars session share status` prints the scope and when it was granted.

The consent is the owner-only file
`~/.config/agent-lcars/transcript-sharing.json`
(`{ "version": 1, "repos": ["*"] | ["<owner>/<name>", ...], "grantedAt" }`).
Only this command writes it. It is read on this host and never uploaded. A
missing, unreadable or malformed file is no consent.

A transcript holds everything the session printed, tool output included, and
it is not redacted. Consent is by where a session works, as its hooks see
it: a session can still read or print any file on the host. Name
repositories instead of sharing all of them when that matters.

While the file grants consent, the [events agent](#event-delivery-agent-lcars-events-agent)
runs one sharer process from the flusher bundle
(`lcars-hook-flush.cjs share`), so the agent itself still loads no Firestore
or Storage client. Every ten seconds the sharer looks at the sessions whose
hooks reported in the last 24 hours. It follows one when all of these hold:

- the harness is Claude Code, Codex or Antigravity, and the session is not a
  subagent;
- its hook recorded a transcript path;
- it has not recorded its end;
- it exists in telemetry as a CLI session of this host, in a repository the
  consent covers and the allowlist lists. A session without a repository is
  never shared;
- this host recorded where it worked from its beginning, and the consent
  and the allowlist cover every repository on that record. The record
  starts only at a `SessionStart` the harness reports as `startup` or
  `clear`, or, when it names no source, one whose transcript is still
  empty. It counts every directory an event names, a subagent's against
  its parent.
  A session is never shared again once a hook event places it in a checkout
  the allowlist does not list, outside every checkout, or in more than
  eight repositories. Neither is one that resumed, forked or compacted
  from earlier history without a record, one first seen part-way through,
  or one with no record at all;
- the operator has not revoked it. `lcars session archive --revoke` keeps
  that session unshared until the operator runs `lcars session archive
--consent` for it again;
- the operator is not following it with `--consent <path> --follow`. The
  sharer leaves that window alone and takes over once it has lapsed. A
  snapshot the sharer was already uploading when that follow starts still
  publishes, and the follow then stops at its next renewal: start it again.

The hook keeps the transcript path in the session's local state file, and
where it saw the session in two files beside it that only ever grow:
`<session>.scope`, one repository a line, and the empty mark
`<session>.left-scope`. It writes them first, for every hook event, before
it decides whether to ignore, skip or send the event, and none of it is
sent. The record appears whole or not at all, and one found empty or cut
off mid-line, as a hook killed while writing would leave it, counts as
outside the consent. When the hook cannot write the mark it spoils or
removes the record instead, so the session is still never shared. The consent and the
allowlist are read again on every look and before every upload and
publication, so narrowing either one stops sharing within about ten
seconds, without a snapshot.

Following is the same publisher as `--consent <path> --follow`, with the
same validation, pinning, 512 KiB window, two-minute lease and fencing. It
uploads at most once every thirty seconds, where the foreground command
uploads at most once every five. When a followed session records its end,
or its hook state has not changed for 24 hours, the sharer removes the live
window and archives one snapshot, exactly as `--consent <path>` does. A new
hook event starts following again. Withdrawing consent or stopping the
agent removes live windows and archives nothing. The sharer checks again
before it claims a capture, before it uploads and before it publishes: a
transcript is not uploaded once consent is withdrawn, an upload already under
way is removed instead of published, and the abandoned capture is recorded as
failed so the session is not left pending. A snapshot never overwrites a
revocation made after the command read the session, for the per-session
command as well.

A session that cannot be followed is tried again with a delay that doubles
from thirty seconds to ten minutes; a change to the consent or the allowlist
looks at every session afresh. The sharer never scans for transcript files,
and it shares nothing for a session whose hook did not name one.

The agent restarts a sharer that exits while consent stands, with the same
doubling delay, and stops it when consent is withdrawn. The delay starts
over once a sharer has run for ten minutes. It reports:

- `lcars_events_agent_transcript_sharing{state}`: 1 for the current state,
  one of `off` (no consent), `running` and `failed` (the sharer exited and
  is waiting to be restarted).
- `lcars_events_agent_transcript_sharing_sessions{state}`: sessions the
  sharer is `following`, and sessions it is `retrying` after a failure.
  A session the consent or allowlist excludes is in neither.
- `lcars_events_agent_transcript_sharing_snapshots_total{outcome}`:
  snapshots `archived` and `failed`.

## Session archive

The [events agent](#event-delivery-agent-lcars-events-agent) runs an archiver
that keeps a full copy of every agent session on this host in the private
session archive bucket for 90 days after its last activity
([the stored fields](../../libs/telemetry/README.md#transcript-archive)). It is
part of installing LCARS: nothing has to be turned on, and
[exclusions](#exclusions) keep sessions out.

Sessions that started before the date in `src/lib/archive/archive-start.ts` are
never uploaded.

Every hour the archiver looks at each agent's own storage. It
does not depend on hooks.

| Agent       | Read from                                                            | Uploaded                                                     |
| ----------- | -------------------------------------------------------------------- | ------------------------------------------------------------ |
| Claude Code | `$CLAUDE_CONFIG_DIR` (default `~/.claude`) `/projects`               | Transcript, `subagents/` and `tool-results/`                 |
| Codex       | `$CODEX_HOME` (default `~/.codex`) `/sessions`, `/archived_sessions` | Session file, uncompressed                                   |
| Pi          | `~/.pi/agent/sessions`                                               | Session file                                                 |
| OpenCode    | `$XDG_DATA_HOME` (default `~/.local/share`) `/opencode/opencode.db`  | `opencode session export`, complete                          |
| Antigravity | `~/.gemini/antigravity-cli` `/brain`, `/conversations`               | Full transcript when present, and `conversation.db`          |
| OpenClaw    | `$OPENCLAW_STATE_DIR` (default `~/.openclaw`) `/agents`              | [The reader's output](#openclaw-sessions), and `trace.jsonl` |

The last three keep sessions in databases, so each session is first written out
to private scratch space, which is deleted afterwards:

- **OpenCode:** sessions and their directories are listed from its database,
  read-only. So are those of an OpenCode 1 that has not been upgraded yet. Each is exported with this account's own `opencode`, up to 128 MiB
  and 60 seconds. An export over 32 MiB is archived with less detail in its
  entry. The runners' restricted export is never used here.
- **Antigravity:** `conversation.db` is a snapshot in which secrets are
  overwritten in place, so it still opens. It is up to 128 MiB. A conversation
  without a transcript is archived as its database alone.
- **OpenClaw:** the transcript and the runtime trace (prompts as sent, model
  results) are each up to 128 MiB.

A session is uploaded when it changed since its last upload and has been quiet
for ten minutes. One already uploaded waits two minutes for each MB of its last
upload, if that is longer. No change waits more than four hours. The archiver
looks every hour, or ten minutes after a failed pass, so add up to an hour. All
its files are uploaded again together, so they expire together.

Opening a session on the Console, or `lcars session show`, asks for it at once.
The Console publishes `{ sessionId, host, expiresAt }` to the agent events topic
with source `archive-request`, and the events agent passes it to the archiver.
Only the wait is skipped: the start date, the enabled agents, exclusions, secret
removal, deletion and size checks still apply. A session whose files
move while they are read is tried again until the request expires, five minutes
after it was made. A copy's `uploadedAt` is when reading it began, so activity
written during the reading can still be asked for. A runner cannot be asked.

One session is handled at a time:

1. Its files are copied to `~/.local/state/agent-lcars/archive-staging/` with
   known secrets removed. The copy is deleted afterwards.
2. The exclusions are read again and checked against every working directory
   the session recorded, in its subagents too.
3. The copy is uploaded to `hosts/<host>/<agent>/<session>/`.
4. The session's entry gets the transcript's address, in a transaction that
   refuses if the transcript was deleted meanwhile. The upload is then removed.
   A session hooks never reported gets an entry, which later uploads refresh.
   An entry made by hooks or a runner keeps its own facts. A subagent whose own
   transcript was deleted is left out.

Secrets removed are GitHub token shapes, the private keys in the LCARS key
files, the values in the sign-in files of Claude Code, Codex, OpenCode,
Antigravity, Pi, OpenClaw and the GitHub CLI, and the secrets written into the
settings of OpenCode, Antigravity, Pi and OpenClaw, including one-word files that
OpenCode's settings name with `{file:…}` and the environment files OpenClaw's
services load. This is best effort: a secret that
settings only name by its environment variable is not known. If one of those
files exists but cannot be read, nothing is uploaded.

A session that is not uploaded is a gap, with one of these reasons:

- `excluded`: a working directory or repository is excluded.
- `held_back`: something is excluded, and the session's directories or
  repository cannot be worked out, for example because its worktree is gone.
- `too_large`: over a limit above, a line over 32 MiB, or a file that is not
  JSON lines over 32 MiB.
- `shrunk`: the main file is smaller than the one already archived, so the
  archived copy is kept. Files that are written out again each time may shrink
  to half.
- `duplicate_id`: two OpenClaw agents hold a session with this ID, so their
  copies would overwrite each other.
- `unreadable`: a file could not be read, or a session could not be written out.

A gap is looked at again when the session or the exclusions change, and once a
day.

The archiver uploads with the host's events key, which can create and delete
files under its own folder and read nothing, and writes entries with the
telemetry key. `LCARS_ARCHIVE_CREDENTIALS_FILE` and `LCARS_ARCHIVE_HOST` replace
the events key and the folder name, and `AGENT_TELEMETRY_ARCHIVE_BUCKET` the
bucket. `~/.local/state/agent-lcars/transcript-archive.json` remembers what was
uploaded. If it is lost, sessions active in the last 90 days are uploaded again.

### Exclusions

`lcars session exclude <owner>/<name>` excludes a repository, with `*` allowed
for either part. `lcars session exclude <directory>` excludes a directory and
everything under it; a relative one must start with `.`. Excluding the home
directory excludes the whole host, sessions that ran outside it included. `lcars session include` with the same
argument reverses it, and `lcars session exclude` alone lists them.

They live in `~/.config/agent-lcars/archive-exclusions.json` and apply to this
host only. No file means nothing is excluded. A file that cannot be read means
nothing is uploaded. Copies already archived stay until they expire.

### Coverage

`lcars session coverage` lists this host's sessions that are waiting or are
gaps. The events agent publishes, all prefixed `lcars_events_agent_archive_`:

- `state{state}`: 1 for the current state: `off` (a key is missing),
  `running`, or `failed` (the exclusions, a sign-in file or an agent's session
  list cannot be read, no upload worked in the last pass, or the archiver
  exited). An agent whose list cannot be read does not hold up the others.
- `oldest_waiting_seconds{agent}`: age of the oldest change due for upload, 0
  if none.
- `last_success_timestamp_seconds`: the last completed pass.
- `sessions_total{agent,outcome}`: sessions `uploaded` and `failed`.
- `gaps{agent,reason}`: sessions not uploaded, by the reasons above.

Logs and metrics never contain transcript text, titles or file contents.

### Reading and deleting

These commands read through the Console and need a Console admin's sign-in, the
one `lcars work` uses.

`lcars session list` lists sessions, newest first: ID, last activity, agent, host
or `runner`, repository, transcript status and title. `--days <1-90>` (default
14), `--host` (a host's name or `runner`), `--agent` and `--repo <owner/name>` narrow it. `--limit` sets the
page size, up to 500, and `--cursor` continues from the value printed at the end.
`--json` prints the Console's answer instead.

`lcars session search` is [below](#searching).

`lcars session show <id>` prints the archived transcript. If the session has newer
activity, it asks the session's host for it and waits up to a minute.
`--output <directory>` saves all of the session's files in that new directory
instead, once every one is complete. Treat them as private.

`lcars session delete <id>` deletes a session's archived transcript for good,
with its Claude Code subagents'. Sessions it started that have their own IDs, as
Codex's do, are kept, and the command lists them. It needs a host with the telemetry key and a sign-in with
`work.operator`. It first marks the session's entry as deleted, then asks the
Console to delete every file stored under that ID. If the second part fails, run
it again. The archiver and runners never upload a session marked as deleted, and
a finished run leaves its entry alone. If the session is still running or is
resumed, hooks keep reporting its live status, which holds no transcript.

The entry stays, with its title, status, working directory and to-do list. So do
the agent's own files on its host. A runner transcript from before the session
archive cannot be deleted this way. The command says so when a copy shared with
`lcars session share` is still there for its seven days.

### Searching

`lcars session search <words>` searches every archived session's messages,
commands and output ([how it works](../../docs/transcript-search.md)). It prints
the best sessions first, each with its best passages. `--days`, `--host`,
`--agent` and `--repo` work as in `lcars session list`; `--days` is 30 by default.
`--kind <user|assistant|call|output|error|injected>` and `--tool <name>` narrow
the passages, `--limit <1-50>` sets how many sessions, and `--json` prints the
Console's answer. Put an exact phrase in double quotes inside the argument:
`lcars session search '"Unbound finish identity"'`.

For "where did we decide this?", try several wordings, then read the best
session with `lcars session show <id>`.

## OpenClaw sessions

`lcars session openclaw list` prints one JSON record per stored session,
newest first: `sessionId`, `agentId`, `sessionKey`, and when recorded
`title`, `status`, `channel`, `startedAt`, `endedAt` and `spawnedBy` (the
session key that started it). `--agent` limits it to one OpenClaw agent.

`lcars session openclaw read <session-id>` prints that session as JSONL: the
same record with `type: "openclaw_session"` and `version: 1`, then every event
as OpenClaw stored it. It is complete and unredacted, so treat the output as
private.

Both read `$OPENCLAW_STATE_DIR` (default `~/.openclaw`), open databases
read-only and work while the Gateway runs. Neither reports nor uploads
anything. Sessions deleted in OpenClaw are not listed. Exit status is 0, 1 when
a session or database cannot be read, or 2 for a usage error. See
[the format contract](../../docs/hooks-telemetry-design.md#openclaw-sessions).

## Session titles (issue #1212)

Every tracked session gets a title, chosen by rank: `declared` >
`generated` > `inferred`. `inferred` (a fragment of the first user message)
is the reducer's own fallback and needs nothing from an agent. `generated`
and a harness rename also come from the transcript. A title set with
`lcars session title` is overlay data, layered on top of the reducer's
pristine summary —
see `libs/telemetry/src/lib/session-title-annotation.ts` for the envelope
and `libs/telemetry/src/lib/session-title-selection.ts` for the rank.

- **`declared`** — a deliberate statement of intent. Set one from inside a
  Claude Code or Codex session with:

  ```bash
  lcars session title "fix the flaky retry test"
  ```

  (`lcars session title --clear` removes it.) The CLI resolves the session
  id itself, in order: `LCARS_SESSION_ID` → `CLAUDE_CODE_SESSION_ID` →
  `CODEX_THREAD_ID` → `ANTIGRAVITY_CONVERSATION_ID` → `OPENCODE_SESSION_ID` → `PI_SESSION_ID` →
  `OPENCLAW_SESSION_ID`.
  Each runtime exports its native variable to the commands it runs. The first
  one present _and_ passing `isSafeIdentifier`
  wins — a present-but-unsafe value is a hard failure, not a fall-through to
  the next candidate, so a malformed id can never silently retarget another
  runtime's session. The CLI writes
  `~/.local/state/agent-lcars/session-metadata/<sessionId>.json` directly
  (crash-safe rename-into-place, mode 0700). Nothing installs the `lcars` binary automatically on a
  workstation — see [Installing the `lcars` CLI](#installing-the-lcars-cli).

For Codex, the reducer derives its inferred title from the first real user
input in the rollout JSONL. Claude's `aiTitle` remains a transcript-derived
generated title. A `/rename` in Claude Code (`custom-title` in the transcript)
is a declared title: the latest one replaces `aiTitle`, and
`lcars session title` still overrides it.

## Hook client (`lcars hook`)

The hook client is the live telemetry path for workstations and dispatched
workers, described in
[docs/hooks-telemetry-design.md](../../docs/hooks-telemetry-design.md):
each coding agent's own hooks run `lcars hook <runtime>` (Claude Code, Codex
and Antigravity; OpenCode reports through its `lcars-telemetry/` plugin), which reads one hook payload on stdin, reduces the session's
transcript with the same summary-only reducer, and appends a
`SessionEventV1` to a local spool. A detached `lcars hook flush` then writes
each event to the `sessions` collection as the `host-telemetry` service
account (`telemetry-writer` on a runner), in one Firestore transaction
that refuses an event older than what is stored.

The telemetry hook process never touches the network, never prints to stdout, and
always exits 0. Every decision is one line in
`~/.local/state/agent-lcars/hook.log`.

### Host setup

1. `~/.config/agent-lcars/config.json` names the repositories whose
   sessions may be reported; anything else is skipped before the transcript
   is read. This limits what hooks report, not the
   [session archive](#session-archive), which has its own exclusions:

   ```json
   { "repos": ["jlapenna/*", "supersprinklesracing/*"] }
   ```

   Matching ignores case, and the session is not stored under the `origin`
   remote's spelling: a matching literal `owner/name` entry supplies its own
   spelling, and a match through a `*` pattern stores the full lowercase
   `owner/name`, so Console's repo lookups find a checkout cloned as
   `JLapenna/Agent-LCARS`. List a repository whose canonical name has
   capitals as a literal `Owner/Name` entry.

   A session started outside every git checkout (in `~/p`, say) has no
   repository to match. Listing a root in `workspaces` admits such a session
   without a repo; Console shows it as a host-scoped session. The boundary
   is the cwd: a session started inside a checkout still needs a `repos`
   match, even under a workspace root, and a relative root is ignored. Its
   title, tokens and tool counts ship; of its PR and commit evidence, only
   PRs in a `repos`-matching repository are kept. A session that already
   shipped under a repository and then moves to a workspace root sends only
   liveness: its events carry no summary, so Console keeps the repository
   evidence it stored and still sees the session as live, which event
   subscriptions require. `LCARS_TELEMETRY_WORKSPACES` (comma-separated)
   overrides the file:

   ```json
   { "repos": ["jlapenna/*"], "workspaces": ["~"] }
   ```

2. `~/.config/agent-lcars/writer-key.json` (mode 0600) holds the
   `host-telemetry` key. `AGENT_TELEMETRY_WRITER_KEY_JSON` in the environment
   overrides the file; on a runner,
   `LCARS_TELEMETRY_CREDENTIALS_FILE` is preferred (falling back to
   `GOOGLE_APPLICATION_CREDENTIALS` when unset). Without credentials events stay
   in the spool (capped at 5 MB) until one appears.

3. Install the hook entries and their launcher stubs:

   ```bash
   lcars integration install all      # or: claude | codex | opencode | agy | pi | openclaw
   lcars integration status all
   ```

   This writes `~/.claude/hooks/lcars-hook.sh`, `~/.codex/lcars-hook.sh` and
   `~/.gemini/config/hooks/lcars-hook.sh` and registers the managed handlers in
   `~/.claude/settings.json`, `~/.codex/hooks.json` and
   `~/.gemini/config/hooks.json` (Antigravity: `SessionStart`,
   `PreInvocation`, `PostToolUse` and `Stop`; `ANTIGRAVITY_CONFIG_DIR` moves
   it), and installs the OpenCode plugin and Pi extension, and the
   [OpenClaw plugin](../../docs/hooks-telemetry-design.md#56-openclaw-openclawextensionslcars-telemetry)
   where OpenClaw's state directory exists. Reinstalling refreshes those handlers, removes
   duplicate copies and preserves other hooks. For Claude Code and Codex,
   `PostToolUse` runs asynchronous telemetry alongside a synchronous notice
   hook. Review new or changed Codex handlers with `/hooks`. Until the
   notice hook is trusted, a watch waits for the prompt.

   Codex's `PermissionRequest` handler is not installed here, because Codex
   would stop every interactive start until someone reviewed it. Homelab
   installs it in `/etc/codex/hooks.json` from the output of
   `lcars integration managed codex`, and `lcars integration status codex`
   says whether that file is current
   ([why](../../docs/hooks-telemetry-design.md#46-workstation-distribution-homegit)).

`lcars hook flush` drains the spool by hand (`~/.local/state/agent-lcars/spool/`),
and `lcars hook <runtime> --inline` posts synchronously for debugging.

## Configuration

All via environment variables (see `src/lib/config.ts` and, for the hook
client, `src/lib/hook/hook-config.ts`):

| Variable                                | Default                                                               | Purpose                                                                                                                                                                                                                                 |
| --------------------------------------- | --------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `AGENT_TELEMETRY_CLAUDE_PROJECTS_DIR`   | `~/.claude/projects`                                                  | Runner finalize/resume default.                                                                                                                                                                                                         |
| `AGENT_TELEMETRY_CODEX_SESSIONS_DIR`    | `~/.codex/sessions`                                                   | Runner transcript discovery. Codex restore requires `--codex-home` and writes under `sessions/1970/01/01` there.                                                                                                                        |
| `AGENT_TELEMETRY_ANTIGRAVITY_BRAIN_DIR` | `~/.gemini/antigravity-cli/brain`                                     | Runner finalize/resume default for Antigravity.                                                                                                                                                                                         |
| `LCARS_TELEMETRY_REPOS`                 | —                                                                     | Comma-separated repository patterns; with at least one nonblank pattern, overrides `repos` in `~/.config/agent-lcars/config.json` for the hook client. An empty, whitespace-only or comma-only value falls back to that file's `repos`. |
| `LCARS_TELEMETRY_WORKSPACES`            | —                                                                     | Comma-separated workspace roots; overrides `workspaces` in the same file.                                                                                                                                                               |
| `AGENT_TELEMETRY_HOST`                  | `os.hostname()`                                                       | Host label the hook client records on each session doc.                                                                                                                                                                                 |
| `AGENT_TELEMETRY_PROJECT_ID`            | —                                                                     | Firestore project id for the real store.                                                                                                                                                                                                |
| `AGENT_TELEMETRY_DATABASE_ID`           | `(default)`                                                           | Firestore database id within that project (`src/lib/store.ts`).                                                                                                                                                                         |
| `AGENT_TELEMETRY_WRITER_KEY_JSON`       | —                                                                     | Service-account key JSON for the real store's writer credentials.                                                                                                                                                                       |
| `LCARS_TELEMETRY_CREDENTIALS_FILE`      | —                                                                     | Runner-only path to the telemetry-writer credentials file (preferred over `GOOGLE_APPLICATION_CREDENTIALS` so it never becomes ambient credentials for the agent).                                                                      |
| `AGENT_TELEMETRY_ARCHIVE_BUCKET`        | `${AGENT_TELEMETRY_PROJECT_ID}-session-archive` (when project ID set) | GCS bucket where `runner finalize` archives redacted transcripts.                                                                                                                                                                       |
| `AGENT_TELEMETRY_TRANSCRIPTS_BUCKET`    | `${AGENT_TELEMETRY_PROJECT_ID}-session-transcripts`                   | GCS bucket for seven-day shared copies.                                                                                                                                                                                                 |
| `FIRESTORE_EMULATOR_HOST`               | —                                                                     | If set, writes to the emulator instead (takes precedence over the above).                                                                                                                                                               |

`runner finalize` picks its store in this order: the emulator when
`FIRESTORE_EMULATOR_HOST` is set; the writer key JSON when both
`AGENT_TELEMETRY_PROJECT_ID` and `AGENT_TELEMETRY_WRITER_KEY_JSON` are set;
when only `AGENT_TELEMETRY_PROJECT_ID` is set, ambient Application Default Credentials (`GOOGLE_APPLICATION_CREDENTIALS`,
set by the QueueExecutor direct runner to the agent-telemetry-writer SA's
short-lived credentials file). With none of those it falls back to a
log-only store, which is what lets the standalone bundle smoke test run
`runner finalize` end to end without GCP access — see
`src/lib/create-store.ts`.

## Bundle (runner finalize/resume)

The `bundle` Nx target produces the single self-contained file the
runner image bakes in and `direct-runner.sh` runs — esbuild with
`thirdParty: true` and no `external` list, so every
dependency (including `@google-cloud/firestore`, which is pure JS — no
native bindings in its transitive tree) is inlined into one `.cjs` file with
zero runtime `node_modules` dependency:

```bash
./tools/nx run @agent-lcars/telemetry-watcher:bundle
# -> dist/apps/telemetry-watcher/sidecar.cjs

# Verify it actually runs standalone (the script copies it out of the
# checkout so ambient node_modules resolution cannot hide a runtime failure,
# then runs a credential-free `runner finalize` over a one-session fixture):
./tools/telemetry-watcher-standalone-smoke.sh
```

Deliberately **not** in the default `build` target's dependency chain (a
separate `bundle` target, not depended on by anything on its own). CI runs the
same standalone check before any canonical image publish can be promoted:
esbuild inlines every dependency, so a transitive dep that cannot be inlined
can break only at runtime. QueueExecutor direct runners consume the bundle
only from the runner image; there is no separately published or downloaded
telemetry-tool runtime path.

## Installing the `lcars` CLI

The `lcars session title "..."` and `lcars hook` commands depend on a
`lcars` launcher existing on the workstation. Homegit installs it on the
hosts it enrolls for telemetry: `.github/workflows/publish-workstation-cli.yml`
packs the three bundles and the launcher from each `main` revision that
passes CI (`bin/package-workstation-cli.sh`, checked by
`bin/verify-workstation-cli.sh`) and publishes them as
`lcars-workstation-cli.tar.gz` on the `workstation-cli` release. Homegit
unpacks that archive at `~/.local/share/agent-lcars-cli`, links
`~/.local/bin/lcars` to the launcher inside, and refreshes both on apply, so a merged change
reaches workstations without a manual step. To see what a host runs:

```bash
cat ~/.local/share/agent-lcars-cli/REVISION
(cd ~/.local/share/agent-lcars-cli && sha256sum -c SHA256SUMS)
```

The launcher resolves `node` itself, covering this fleet's fnm-managed
installs, where the CLI shim isn't reliably on PATH for every caller. Add
`~/.local/bin` to the account's PATH for interactive use, then follow
[Host setup](#host-setup) to install the hook entries.

To try a checkout's own build, use the development installer. It builds the
Nx targets and copies the bundles out of the checkout (see the script's
header for why `dist/` is never referenced directly). It refuses to write
over the copy homegit manages, so on an enrolled host install beside it:

```bash
AGENT_LCARS_SESSION_TITLE_CLI_LIB_DIR=~/.local/lib/agent-lcars-dev \
AGENT_LCARS_SESSION_TITLE_CLI_BIN_DIR=~/.local/lib/agent-lcars-dev/bin \
  apps/telemetry-watcher/bin/install-session-title-cli.sh
```

The runner image bakes its own copy (`apps/runner-autoscaler/runner-image/lcars.sh`).

## Deployment

There is no host deployment. The former per-host daemon image
(`apps/telemetry-watcher/Dockerfile`), its `docker-build` target and the
`deploy/` Compose bundle were removed with hooks telemetry phase 3; Homelab
retires its deploy play, image publish, scrape and alerts separately
(jlapenna/homelab#2405). The runner image builds this app's bundles from
source in its own `telemetry-watcher-build` stage.

## Event delivery agent (`lcars events agent`)

A long-running user service on each workstation (#3538, #3568) that
delivers event notices to the sessions that subscribed to them. It is a command
of the operator CLI bundle (`src/lib/events/run-events-agent.ts`), run as its
own process; no other command evaluates the Pub/Sub client. The service must
restart when homegit replaces `lcars-session-title.cjs`, and the agent does that
itself: on its 30-second check it compares the bundle's size and modification
time with those at start, and once a change has held for one more check it stops
normally and exits 0, so the service's `Restart=always` runs the new version.
Pub/Sub holds deliveries meanwhile.

- **Scope:** besides delivering Pub/Sub notices, the agent runs `gh event`
  PR streams, runs Outline API jobs on pike (`LCARS_OUTLINE_API_KEY`,
  `LCARS_OUTLINE_AGENT_USER_ID`), reports this host's sessions going idle or
  ending as `lcars:session` events, reports which of them are blocked on
  a dialog ([session attention](../../docs/lifecycle/session-attention.md#session-attention)),
  runs the transcript sharer while the operator's
  [standing consent](#standing-consent) is in force, types messages an admin
  sends from the Console when the host has turned them on
  ([operator messages](../../docs/lifecycle/operator-messages.md#operator-messages-to-local-sessions)),
  and serves `lcars watch|watches|unwatch` on the socket at
  `LCARS_EVENTS_SOCKET`. `lcars events agent --help`
  (`EVENTS_AGENT_USAGE`) lists every environment variable;
  [`docs/lifecycle-systems.md`](../../docs/lifecycle-systems.md) owns the
  event contract.
- **Input:** a streaming pull of the host's `agent-events-<host>` subscription
  (`infra/terraform/agent_events.tf`), authenticated with the host's
  `agent-events-<host>` key at `LCARS_EVENTS_CREDENTIALS_FILE` (default
  `~/.config/agent-lcars/events-key.json`). Without a key the agent idles and
  reports `lcars_events_agent_configured 0`.
- **Validation:** each delivery's event is re-validated and its notice
  rendered locally with `renderAgentEventNotice`; the router's text is never
  typed. A finished delivery id is recorded under
  `~/.local/state/agent-lcars/events-agent/delivered.json`, so a repeat is
  dropped.
- **Attached sessions:** a Claude Code, OpenCode, Pi or OpenClaw session that attached
  over `notices.sock` gets its notices through the harness's own input API,
  working or idle, in a terminal or not
  ([contract](../../docs/event-subscriptions.md#attached-sessions)). The target
  check and delivery below apply to every other session.
- **Target check:** for Codex, the host reads the full thread UUID from the live Codex TUI status line. Include `thread-id` in `tui.status_line`. The status line must sit immediately above a recognized footer hint, including `tab to queue message`.
  Exactly one complete local screen must identify the requested thread with a known status.
  A failed read or hidden identity on another terminal cannot veto that match.
  Duplicate or ambiguous matches stay pending. With no match, an incomplete scan
  remains retryable even for an old session. Only a complete scan can establish
  absence for the stale-session timeout. Retry logs distinguish incomplete scans
  from absence without recording terminal text. For other harnesses the hook records the herdr-core terminal a session runs
  in and that terminal's foreground process (the session's own process, by
  PID, boot id and start time). Delivery requires that the terminal's
  foreground is still exactly that process, the session has not recorded its
  end, and herdr-core reports a prompt (`idle`, `done` or `error`) or a
  working Claude Code or Codex session. `lcars watch --deliver idle` and
  other harnesses wait for a prompt. A blocked dialog always defers delivery.
  The agent holds a busy receipt for up to ten minutes before releasing it
  back to Pub/Sub.
- **Delivery:** a running Codex turn is
  [steered](../../docs/event-subscriptions.md#steering-a-codex-turn) through
  Codex's app-server daemon when that daemon holds the thread. Otherwise a
  running Claude Code or Codex turn receives a notice as informational context
  from its synchronous LCARS `PostToolUse` hook, and a running Antigravity turn
  from its `PreInvocation` hook. The
  hook claims the notice for its session (and, for Claude, its terminal) over the private local
  socket and confirms after it writes the JSON response. It retries a failed
  confirmation with the same receipt. If the host loses all confirmations,
  Pub/Sub can redeliver the notice. A second concurrent
  hook cannot claim the same offer. A missing hook leaves the notice pending
  for the prompt. At an idle Codex prompt the host checks the target again after looking up
  receipts and before queueing a message for the exact thread UUID. A changed
  terminal, turn or readiness defers submission. It records delivery only when that thread’s history contains the matching user-message client ID. Redelivery checks both the native queue and history for each member of a digest. Other harnesses use terminal input. At their prompt
  the agent confirms a turn started
  within 15 seconds, repeating the submission once if necessary. A terminal
  that disappears or fails both attempts goes to the source fallback.
  The host also uses `--if idle` for a literal idle status. Herdr-core
  0.1.17 supports exact predicates only for idle and working. For done and
  error prompts the existing send checks for blocked dialogs at submission,
  with a window for the operator to start a turn after the prompt check.
- **Digest:** eligible notices for a session share one submission in
  chronological order, up to 64 KiB. While working, idle-only entries and previously submitted Codex notices stay
  on the prompt path. Their wait cannot block newer hook-eligible notices. Each entry keeps its subscription line and settles
  with the digest. A refused submission returns its entries to the queue.
- **Observability:** Prometheus metrics on `127.0.0.1:9478/metrics`
  (`LCARS_EVENTS_METRICS_PORT`), `/healthz`, and JSON log lines on stdout that
  never carry notice text. A delivery's `channel`, in its log line and in
  `lcars_events_agent_deliveries_total`, says how it arrived
  ([values](../../docs/lifecycle/events.md#host-delivery-outcomes)).

### Starting the events agent

When nothing answers on the agent's socket, `lcars watch`, `watches`, `unwatch`
and `lcars events ensure` ask systemd for the user service
`lcars-events-agent.service`:

| Service                | Result                                                       |
| ---------------------- | ------------------------------------------------------------ |
| Installed and enabled  | Started; the command waits up to 10 seconds, then carries on |
| Installed but disabled | Error naming the command that turns it on                    |
| Masked                 | Error naming the command that turns it on                    |
| Missing, or no systemd | Error: the agent is not running on this host                 |

`lcars events ensure` exits 0 only when the agent answers. Nothing is started for
a socket named by `LCARS_EVENTS_SOCKET` or inside a dispatched run. Hooks and
other commands never start it.
