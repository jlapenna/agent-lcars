# @agent-lcars/telemetry

A pure, source-agnostic reducer that turns a Claude Code session transcript
(`~/.claude/projects/<cwd-slug>/<session-uuid>.jsonl`) into a structured
[`SessionSummary`](./src/lib/types.ts) — no message bodies, just identity,
lifecycle, progress counters, an activity digest, and observed deliverables
(branch/PR/commits).

It tolerates the transcript format drifting across Claude Code versions
(unknown line types are ignored, not thrown on), folds subagent ("sidechain")
lines under their parent session, and keys state by the transcript's
`sessionId` — not filename — so a resumed/compacted session spanning more
than one file still reduces to a single summary.

## Usage

```ts
import { reduceTranscript, reduceTranscripts } from '@agent-lcars/telemetry';

// Single file
const [summary] = reduceTranscript(fs.readFileSync(transcriptPath, 'utf8'));

// A resumed session spanning multiple files (pass them in chronological order)
const summaries = reduceTranscripts([part1Content, part2Content]);
```

## Agent identity & the transcript-adapter seam

Every `SessionDoc` carries an explicit `agent` field (`SessionAgent`:
`'claude-code' | 'codex' | 'gemini' | 'antigravity' | 'opencode' | 'pi' | 'openclaw' | 'goose'`) naming
which coding agent produced it. A `SessionSummary` can be incomplete while an
adapter is producing it, but the persisted writer rejects a missing value;
readers never infer one from a stored document.

`reduceTranscript`/`reduceTranscripts` remain Claude-Code-only and always
stamp `agent: 'claude-code'`. `TranscriptAdapter` (`transcript-adapter.ts`)
is the parallel multi-agent seam: an adapter pairs a cheap
content-sniffing `detect()` with a `reduce()` that turns one file's lines
into summaries. `claudeCodeAdapter` wraps the existing reducer; new agents
register their own adapter in `TRANSCRIPT_ADAPTERS`. Consumers resolve an
adapter either by content (`adapterFor`) or by name
(`getTranscriptAdapter`) — see `apps/telemetry-watcher`'s `finalize.ts`
(`finalizeSidecar`) for the name-keyed case.

The Codex adapter takes the latest valid `token_usage_record` for the
session's thread, falling back to the latest valid `token_count` event's
`total_token_usage`. The optional `codexUsage` preserves `input`, `cached_input`,
`output` and `reasoning` with null for missing counts. The shared token
summary subtracts cached input from input and reports it as cache reads.

Having a `TranscriptAdapter` (i.e. being summarizable into stats) is a
_different_ capability from being _renderable_ as a raw timeline on the
console's session detail page — `parseTranscriptTimeline`
(`transcript-timeline.ts`) has explicit parsing paths for Claude Code, Codex,
OpenCode, Antigravity, Pi and OpenClaw. Other agents may still have a summary adapter
without a timeline parser.
Whether a given session's archived transcript can be rendered is captured once by
`buildSessionDoc` as `SessionDoc.renderable` (see `isRenderableTranscriptAgent`)
and read directly — never re-derived — by the console.

The timeline retains provider call IDs and explicit tool failure flags where
present. The Console projects these events into `@assistant-ui/trajectory`
for both local live reads and archive pages. Match results by ID within a
single trajectory. With no ID, pair only an unambiguous result. Keep orphan
outputs and ambiguous subagent activity readable. Session outcomes come
from the source, never from elapsed time. Keep native transcripts and the
summary reducers independent of the display format. A replacement converter
must preserve the existing fixtures, including restricted OpenCode exports.
The required test suite exercises sanitized recordings from each renderable
harness through the session projection and trajectory renderer on dependency
updates. Check message order, paired calls and outputs, execution timestamps
where recorded, errors and terminal states. Keep native fallbacks until
the released converter preserves those behaviors.

The published Antigravity converter pairs native model tools with their
ordered runs. The timeline preserves raw output and legacy records, excludes
reasoning and never infers outcomes from wall-clock time. Adopt other
upstream converters only after the corresponding compatibility fixtures pass,
including ID-less calls and restricted exports.

A CLI session may also carry a short-lived live window under its archive
consent record. Its lease, host, session, provider and object identity are
independent of the immutable archive cursor. Only the publisher that opened
it can renew its lease: the consenting foreground command, or the host's
sharer under the operator's
[standing consent](../../apps/telemetry-watcher/README.md#standing-consent).
A replacement or revocation fences old writes.

The OpenCode timeline reads both 1.x `info`/`parts` messages and 2.x flat
messages in a single session export. Preserve turn order, tool IDs, timing,
explicit tool failures, text outputs and idle outcomes. A pending tool or a
completion without visible output must not acquire a successful result from
a timestamp alone. Keep redacted turns readable. Omit synthetic prompts,
reasoning, attachments, snapshots and arbitrary metadata.

OpenCode runner finalization uses `opencode session list --standalone`
(up to 10,000 sessions) to select exact-workspace sessions. For each session,
capture one bounded `opencode session export --standalone` and validate the
session ID and messages array. Run with a private empty config directory,
`OPENCODE_DISABLE_PROJECT_CONFIG=true`, a credential-free environment and
command time and output limits. Reduce only an allowlisted local JSONL
projection for summary telemetry. Message bodies, tool arguments, output
and arbitrary metadata stay out of the session summary.

Archive the full export once after runner secret redaction. For new successful
captures, both `transcriptGcsUri` and `resumeGcsUri` identify that run's
`.export.json` object. Keep the native conversation, tool IDs, inputs, results
and outcomes available to the authorized timeline and resume reader.
Existing separate transcript and resume objects remain readable.

If full capture fails, try a bounded sanitized export for the summary.
If full capture or upload fails, archive the restricted JSONL projection
when available, without resume capability. Never reuse a previous full
export for a failed capture. Clear stale archive references at finalization.
Personal CLI archive consent and retention are unchanged.

## Transcript archive

`transcriptArchive` on a session entry describes the transcript kept in the
session archive bucket (`<project>-session-archive`). It is separate from
`cliTranscriptArchive`, which describes a seven-day shared copy, so neither
writer can overwrite the other's field.

| Field                     | Meaning                                      |
| ------------------------- | -------------------------------------------- |
| `status`                  | `available` or `deleted`                     |
| `mainFile`                | Address of the main transcript file          |
| `folder`                  | Folder holding the session's other files     |
| `bytes`                   | Total size stored                            |
| `sourceBytes`             | Main file's size before secrets were removed |
| `uploadedAt`, `expiresAt` | Times                                        |

A `deleted` entry carries only its status. Each stored file's custom time is the session's
last activity, or the upload time when the transcript gives no usable time or
one in the future. The bucket deletes a file 90 days after that time, which is
what `expiresAt` states. Entries themselves are permanent.

A runner session normally stores its main file at
`runs/<run>/<agent>/<session>.jsonl`. Claude Code child transcripts use
`runs/<run>/claude-code/subagents/<session>.jsonl`. A successful full OpenCode
export serves as both the main file and the resume object at
`runs/<run>/opencode/<session>.export.json`.
Other files, such as Claude Code's `tool-results`, are under
`runs/<run>/<agent>/<session>/`. A host session keeps everything under
`hosts/<host>/<agent>/<session>/`. A run ID holds slashes, as in
`owner/repo#12/r1`. Runner transcripts captured before this
bucket existed stay in `<project>-session-transcripts` and do not expire;
their entries have no `transcriptArchive`.

A runner transcript that cannot be reduced is still archived. Its session ID
comes from the file name, and the entry gets only the transcript fields if
hooks already created it. Only `transcriptArchive` names the file, so no run
tries to resume from it. The exception is Antigravity, whose database export is
separate: when that worked, the entry gets both addresses and can be resumed.

The Console treats a transcript as `missing-archive` from one day before it
expires, so a resumed run never starts from a file that is about to go.

Antigravity keeps each conversation in its own SQLite database,
`conversations/<id>.db`, and cannot resume from the transcript alone. After
the provider exits, finalization stores a second object beside the
transcript, `<id>.export.json`, that holds the transcript and a copy of that
one database. `resumeGcsUri` names it; `transcriptGcsUri` still names the
JSONL transcript that the timeline reads. The copy is a consistent snapshot
that includes the write-ahead log, has runner secrets removed inside each
stored value, and is refused above 32 MiB. It never contains the login,
another conversation or other Antigravity state. A run without this object
cannot be resumed: the Console starts a new session and records
`missing-archive`. A copy that does not open as the requested conversation
fails the restore before the provider starts.

`runner finalize` accepts only the runner image's root-owned, non-writable
`/usr/local/bin/opencode` and deliberately fails closed if that binary is
absent or untrusted. The workflow's separate post-agent trajectory artifact
remains non-privileged and does not share the telemetry writer credential.

The watch roots a runner-mode finalize pass discovers transcripts under are
defined once in `runner-capture.ts` (`runnerWatchRoots`,
`RUNNER_CAPTURE_AGENTS`, `transcriptObjectPath`) and imported by
`apps/telemetry-watcher`'s `finalize.ts` (`finalizeSidecar`, while `discover.ts`
imports `WatchRootConfig`) rather than hand-copied.

A Goose job is the exception to searching every root: `goose-transcript.mjs` in
the runner image exports its sessions and sets `GOOSE_TRANSCRIPTS_DIR`, and the
pass then reads only that folder. Each file is JSONL: a `goose_session` header
(Goose's session export without its conversation), one `message` line for each
exported message, unchanged, and a last line in the main session: `failure`
when the run failed or its result was incomplete, or `stderr` with Goose's error
output otherwise. The timeline shows only `failure`. Goose
numbers sessions per store, so the archived session ID is
`goose-<run ID>-<Goose's ID>`.

## Codex publication qualification

Repository-qualified PR evidence is separate from legacy display hints. The
Codex adapter accepts a single literal code-mode
`text(await tools.exec_command({cmd: "gh pr create ..."}))` invocation,
including the observed prefix of up to two `git config user.name/email` or
`git var GIT_AUTHOR_IDENT/GIT_COMMITTER_IDENT` reads. It parses JavaScript
with Acorn without executing source. Dynamic arguments, extra orchestration
statements and arbitrary compound shell output remain unqualified.

One JSON exec envelope owns its result, including the observed transport
header and envelope split across separate `input_text` blocks. A running exec's session ID can be continued only by a correlated
literal `text(await tools.write_stdin({session_id: ..., chars: ""}))` poll.
Call IDs are single-use; overlapping polls, reused exec session IDs, failed
results and ambiguous aggregate output cannot qualify a publication. Intervening
stdin or unsupported orchestration invalidates pending publication ownership. The
successful terminal stdout must end in one standalone repository-qualified
PR URL; quoted fixture URLs and edit/view/help/dry-run output remain display
hints. Existing direct shell-call compatibility is preserved.

Unsupported shapes retain token/cost data and historical PR-number hints;
they do not invent qualified attribution. Adapter and retained-session/spend
regressions exercise a sanitized version of #2461's delayed transport shape.
Normal installed-producer adoption and stored real publication evidence are
separate runtime acceptance gates; source tests do not satisfy them.

## Running unit tests

Run `./tools/nx run @agent-lcars/telemetry:test` to execute the unit tests via
[Vitest](https://vitest.dev).
