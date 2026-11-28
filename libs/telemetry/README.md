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
`'claude-code' | 'codex' | 'gemini' | 'antigravity' | 'opencode'`) naming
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
(`getTranscriptAdapter`) — see `apps/telemetry-watcher`'s multi-root
`watchRoots` config for the name-keyed case.

Having a `TranscriptAdapter` (i.e. being summarizable into stats) is a
_different_ capability from being _renderable_ as a raw timeline on the
console's session detail page — `parseTranscriptTimeline`
(`transcript-timeline.ts`) has explicit Claude Code and Codex parsing paths;
other agents may still have a summary adapter without a timeline parser.
Whether a given session's archived transcript can be rendered is captured once by
`buildSessionDoc` as `SessionDoc.renderable` (see `isRenderableTranscriptAgent`)
and read directly — never re-derived — by the console.

OpenCode's native store is one SQLite database, so the watcher first uses the
supported `opencode session list`/sanitized `opencode export` CLI surface to
materialize at most 20 exact-workspace sessions as compact metadata-only JSONL.
The CLI runs in pure mode with a credential-free environment, and a strict
allowlist drops message bodies, tool input/output, nested path-like fields,
permissions, sharing, and arbitrary metadata before archive upload. Command
time and output sizes are hard-bounded; failures are fail-soft. The adapter
then reduces those exports through the same path as the agents that already
write JSONL.

The privileged sidecar accepts only a root-owned, non-writable
`/usr/local/bin/opencode`. The current GitHub action installs OpenCode under
the runner user's home directory, so live/GCS capture deliberately fails
closed until the shared runner image supplies that trusted binary. The
workflow's separate post-agent trajectory artifact remains non-privileged and
does not share the telemetry writer credential.

The watch roots a runner-mode telemetry pass actually discovers transcripts
under (as opposed to the host daemon's own `watchRoots` config) are defined
once in `runner-capture.ts` (`runnerWatchRoots`, `RUNNER_CAPTURE_AGENTS`,
`transcriptObjectPath`) and imported by both of `apps/telemetry-watcher`'s
runner-mode entry points (`runner.ts`'s `startSidecar` and `finalize.ts`'s
`finalizeSidecar`) rather than hand-copied.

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

## Session spend backfill

Every session write materializes `spend: { tokens, costUsd }` (see
`src/lib/session-spend.ts`) so the Sessions pages can sum it with an indexed
aggregation instead of reading sessions. Documents written before that change —
or by a runner image that predates it — carry none, so `backfillSessionSpend`
re-derives it from each doc's own pricing inputs through the same function the
writers use. It walks `sessions` in document-id order (no composite index), is
resumable and idempotent, and writes nothing unless `--apply`:

```sh
pnpm exec tsx tools/backfill-session-spend.mts --project <project-id> --database <database-id>
pnpm exec tsx tools/backfill-session-spend.mts --project <project-id> --database <database-id> --apply
```

`--project` and `--database` are the deployed store's coordinates: the project the
console is hosted in, and the database id its `AGENT_TELEMETRY_DATABASE_ID` names,
which is `(default)` because the session store shares the app's database (see
`src/server/firestore-client.ts`). A database the project does not provision —
`agent-telemetry` is the name the code's history suggests but nothing creates —
fails the first page with `NOT_FOUND`.

`--active-since <iso>` leaves sessions older than a page's read window untouched;
it is compared as an instant, so any zone or precision is accepted. The bounded
reader widens its Firestore string range to the cutoff's second and then filters
by parsed instant, so it selects exactly the documents the backfill checks — a
whole-second `…T10:00:00Z` stored before a `.500Z` cutoff is not silently added
to a total the backfill left untouched.

`--start-after <cursor>` resumes an interrupted pass and reports only its own
suffix. A resumed dry run is **always** suffix-only, even when both counters are
zero: the skipped prefix may still be stale or unpriced. The gate below needs a
run that started without a cursor, or the suffix counts added to the earlier
ones; the CLI prints `resumed: true` and a suffix-only verdict so a clean suffix
cannot be mistaken for coverage.

Readiness for the totals cutover is a full dry run of the window the reader will
query reporting **both `stale: 0` and `unusable: 0`**, taken once every runner
image carries the writer: a session an older writer is still updating is stale
again the moment it is written, so one `--apply` is progress, not coverage.
`unusable` counts in-window docs with no readable `tokens` map — a writer that
never recorded usage, not a backfill to retry. Those sessions are not wrong in an
indexed total, they are absent from it, and `stale: 0` says nothing about them
because they are counted before `stale` is reached. So the gate is zero in both
counters: either nothing in the window is unpriced, or the operator reconciles
their contribution against the ledger by hand before switching the reader.

## Running unit tests

Run `./tools/nx run @agent-lcars/telemetry:test` to execute the unit tests via
[Vitest](https://vitest.dev).
