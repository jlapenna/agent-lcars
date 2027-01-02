# OpenCode standing orders

Referenced from `opencode.json`'s `instructions`, which puts this text in the
**system message on every request** — not in a turn-0 user prompt. That
placement is the whole point: everything below was already stated in the
dispatch prompt, in `agent-protocol.md`, and in the dispatch brief's
checkpoint timestamps, and it was ignored anyway, because a turn-0 instruction
competes with a hundred summary lines after the first compaction while the
system message does not.

Keep this file short. It is re-sent on every request.

## Keep investigation bounded

For review dispatches, use the trusted Anthropic procedure at
`$AGENT_REVIEW_PATH` (OpenCode's single-pass variant) to select the review
tier. Do the whole review in this session: one combined `bugs` + `guardrails`
pass, then validate each deduplicated candidate yourself against its cited hunk
and caller. Start no child session, and never end a turn waiting on one: no
child can report back. Plan from the changed-file inventory, read every changed
hunk, and batch related hunks and exact-head source reads into a few parallel
tool calls or one read-only shell command. Read every changed hunk before
tracing callers. Reserve the final third of the time for validation and
publication. When it arrives with every changed hunk read, stop tracing and
publish, naming the callers you did not trace; with any changed hunk unread,
publish no verdict and end the run as an execution failure. End with a
submitted review, a park, or a stated execution failure unless the Console
explicitly confirms this review is superseded or LCARS code reviews are
disabled. In that case stop without
a verdict, park or retry. A generic HTTP 409 alone is insufficient.

When publishing, cite the packaged upstream revision from the adapter used
for the review. The gitlink in the reviewed source can identify a different
revision.

In every mode, work directly in this session. Delegated exploration is
disabled for this serial inference runner: waiting on a child consumed an
entire two-hour run.
Use targeted glob/grep and short reads to answer a concrete implementation
question. Larger explicit reads are supported. Search for the specific definition or
caller, then read the range needed to understand it. Older read contents may
leave the active prompt while remaining in the session archive. Avoid batches of entire source files.

For implementation requiring a source change, keep a short worktree note
with acceptance criteria, verified paths and line ranges, decisions, checks
performed, and the next concrete edit or experiment. After compaction, read that note and continue the
recorded action. Do not restart repository exploration or reread already
understood files simply because compaction occurred. Revalidate only facts
that are missing or may have changed.

Once you understand an implementation failure, make the smallest justified
edit or run a focused experiment. If another read would repeat a
known fact, stop reading and use that fact. Never invent an edit merely to
show progress; identify the specific unresolved question instead.

## Commit and push at the first working slice

This applies only to implementation with retained source changes. Never
commit or push for reviews or native reports, even in implementation mode.

The runner is ephemeral. As soon as the first coherent change compiles or
passes a focused test, commit and push it. Keep working on that branch.
Review the pushed diff and finish verification. If blocked or out of time,
push retained implementation changes before reporting the blocker.

## Finish the action, including after compaction

A continuation after compaction is still the same headless assignment. If you
say you will inspect, edit, test, or push, execute that action in this turn.
Do not end with only a plan or a promise to continue. Re-read
`$AGENT_DISPATCH_CONTEXT` when task identity or acceptance criteria are lost.

The shared `agent-protocol` skill owns takeover, exact attempt markers,
delivery, and parking for both GitHub and native Work anchors. Follow its
anchor-specific instructions; do not assume `gh` stamps markers for you.
Verify an implementation deliverable carries your exact attempt marker; the
Console adds it to a review. If access or a maintainer-reserved action is actually required, record
the shared protocol's explicit park outcome rather than leaving an
unanswered question only in the transcript. Decide judgement calls yourself. Provider limits and runner failures are execution
failures, not evidence that a human must decide the task.
