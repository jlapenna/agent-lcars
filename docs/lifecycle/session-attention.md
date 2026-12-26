# Session attention

Part of [Agent dispatch](../lifecycle-systems.md). Local sessions blocked on a person.

## Session attention

The host events agent also reports which of its host's sessions are blocked
on a dialog, so the Console can list them as
[Inbox decisions](../console-ia/local-sessions.md#local-sessions-that-need-you).
This is a state, not an event: nothing is routed to subscribers, and
`lcars:session` keeps its `idle` and `ended` kinds.

Each tick the agent reads herdr-core's own status for the terminal a session
runs in, after the same identity check a delivery makes (the terminal's
foreground is still the session's recorded process; a Codex thread is the one
its status line names):

| herdr-core status                   | Attention | Reported for              |
| ----------------------------------- | --------- | ------------------------- |
| `blocked` (approval or question UI) | `blocked` | every terminal            |
| anything else, ended, terminal gone | `none`    | a session reported before |

A session at its prompt (`done`, `error` or `idle`) needs nobody, whether or
not anyone has read its last turn. A Claude Code subagent is
never reported, because it shares its parent's terminal.

A session with no herdr-core terminal has no status to read. OpenCode 2 is
usually one, even when its window is in a terminal: its plugins run in a
background server, so the hook cannot tell which terminal shows the session.
For such a session the agent reports the block its hooks recorded, from the time
the prompt opened and without a `terminal`, and clears it when they record
anything else. It does so only for a harness whose
[capability record](../hooks-telemetry-design.md#31-harness-capability-record) says
an event reports every closed prompt (`attention.answered`): OpenCode and Pi. A
declined Claude Code or Codex prompt can fire no hook, so a wait taken from
their hooks alone could outlive the prompt. A Codex
[open question](../hooks-telemetry-design.md#48-blocked-sessions-and-failed-stops) is reported from its
hooks too, in a terminal or not, because no dialog shows it: while one stands
and the terminal shows no dialog, the session is `blocked` from the time it was
asked, and its `terminal` is named when known. A block taken from hooks stands for
twelve hours from when it opened, since a server that was killed
reports nothing more. A session whose
own last hook event came from a checkout outside the telemetry allowlist
([hooks-telemetry-design.md](../hooks-telemetry-design.md#41-client-lcars-hook))
reports `none`, so a wait it already had is cleared, until an admitted event of
its own shows that it came back.

A new `blocked` must hold for ten seconds before it is reported,
with the time it began; `none` is reported at once. The agent keeps what it
last reported in `session-attention.json` in its state directory, so a
restart neither repeats a report nor strands a wait it can no longer see: a
remembered session is looked at on every tick, however old its hook state,
until it reports `none`. While a wait stands the agent confirms it every
fifteen minutes by sending the same report again.

`POST /events/session/attention` (`reportSessionAttention`, `events.deliver`)
takes `{ sessionId, attention, occurredAt, terminal? }`. The host comes from
the caller's verified identity. `terminal` is the herdr-core terminal the
agent just found the session in, sent with `blocked` when there is one; when the
session moves to another terminal while its wait stands, the agent sends the
report again at once. `blocked` is accepted for a CLI session the
telemetry attributes to that host and has not recorded as ended.
`none` clears only a wait that host itself reported, and is accepted when
there is none. Older host agents also send `waiting` for a finished turn. The
Console stores it like `blocked`, so a late report of the dialog before it is
still ignored as older, and never lists it. The Console keeps one `sessionAttention/<sessionId>` document
per waiting session in the dispatch database, with when the wait began, the
terminal and when its host last confirmed it, and deletes it on `none`; a
report older than the stored one is ignored. A wait the Console refuses for
the session itself (403 or 400) is not sent again until the session waits on
something else; any other failure is retried with backoff. One exception: a
wait that was sent before the hook path had delivered any of the session's
telemetry, and refused, is sent once more after the first delivery, also
when that delivery happened while the Console was answering, because the Console
refuses a session it has no telemetry for, and a new session's first
telemetry can arrive after its first wait. Telemetry the
Console cannot read is such a failure (a 5xx), never a refusal: the wait it
holds stands and the report is sent again. A report that got no answer
may have been taken, so the agent then sends the session's current state
whatever it is, and a later status time from herdr-core with the same
attention is reported as a new wait.

A report that got no answer can also reach the Console late, after the
clear that followed it, and would then list a wait that is over. When a
clear follows an unanswered report within five and a half minutes, the
agent therefore sends that clear again, with the time it first carried: one
minute after the clear, and five and a half minutes after the unanswered
report was sent, past the five minutes the Console's platform allows a
request. A repeated
clear cannot remove a newer wait: the Console ignores a clear older than
the wait it holds, and a wait the agent sees after a session needed nobody
is reported as beginning after that moment, whatever time herdr-core gives
its status. These repeats are kept in memory only; a restart drops them,
and the wait then leaves the Inbox when it goes unconfirmed.
`lcars_events_agent_session_attention_reports_total{attention,outcome}`
counts the reports, confirmations included, and
`lcars_events_agent_session_attention_waiting{attention="blocked"}` is how many
of the host's sessions LCARS currently holds as blocked; zero is nobody waiting.

The Inbox reads the waiting documents with each session's own telemetry
document and lists a session only while that document is a CLI session of
the reporting host that has not recorded its end, and only while its host
confirmed the wait within the last forty-five minutes. A host whose agent
stopped therefore drops out of the Inbox instead of leaving waits nobody
can clear. The live view it offers opens the terminal the report named, not
the one telemetry last recorded, which another session may hold by now; a
wait reported without one offers no live view.
