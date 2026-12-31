# Operator messages

Part of [Agent dispatch](../lifecycle-systems.md). Messages from the Console to a local session.

## Operator messages to local sessions

An admin can type a message to a live workstation (CLI) session from the
Console
([Message a local session](../console-ia/local-sessions.md#message-a-local-session)).
The session's host types it into the session's terminal as a new turn. This
is the operator's own instruction, the opposite of an event notice: a notice
carries no publisher text and never overrides a session's instructions; an
operator message is free text from the person the session works for. The two
share the host's Pub/Sub subscription and nothing else: a message has its own
schema, is never coalesced with notices, never takes the mid-turn hook path
and never begins `[lcars-event]`.

**The host decides.** A host accepts operator messages only while its
operator has turned them on there with `lcars session messages on`
(`~/.config/agent-lcars/session-messages.json`, owner-only, never uploaded).
It is off by default, so the Console cannot type into a workstation's
terminals until someone at that workstation allows it. A host that has them
off answers `refused` and types nothing; turning them off also stops a
message that is waiting for its session's prompt.

**Sending.** The Console action is admin-only: it checks the caller's login
against the current admin list, not only the session's claim, and it is not
part of the Work API, so no service identity can send one. It accepts 1 to
4,000 characters with no control character other than a newline, for a CLI
session with no recorded end (`ended`, or a stored `stale`). The host is the
final authority and reports `undeliverable` for a session it can no longer
type into.

One process can serve several conversations from one terminal, so a matching
terminal is not yet the session. The host types only for the newest reporter
from that pane and process, and answers `undeliverable`
(`conversation-switched`) when another conversation reported later.
Messaging resumes when the session itself reports next. An agent run started
by a session's own shell tool has no terminal of its own, so it neither
receives typed messages nor counts as a switch.

That check sees only a switch that is reported. Claude Code and Codex report
opening a conversation, so a session left quiet at its prompt is still
messaged after the display has stopped showing it live. OpenCode,
Antigravity and Pi are not known to, so theirs can be messaged only while
the display shows them live or idle, within an hour of their last activity.
**Within that hour a message can still reach another conversation** that was
opened in the same terminal and has not reported yet.

A session takes one message at a
time: a second is refused while the first has no outcome and has not expired.
The Console keeps one `sessionMessages/<sessionId>` document in the dispatch
database with the session's last twenty messages (id, host, author login,
text, created and expiry times, outcome) and publishes
`{ messageId, sessionId, host, author, text, createdAt, expiresAt }` to the
agent events topic with attributes `host`, `source: operator-message` and
`delivery_id: <messageId>`. A message expires five minutes after it was
written. That document is also the record of who sent what to which session.
The document counts every publication the Console starts for a message
and every one the topic rejected outright (invalid, not found, not
permitted or unauthenticated). The message is recorded `unsent` only when
every publication started for it was rejected that way: nothing left the
Console, and the same message sent again replaces that record and is
published under the same id. One rejection proves nothing while another
publication of the same message is under way, was accepted or failed some
other way, so two overlapping sends of one message cannot free the
session's slot while a host may hold it. Any other publication failure is
uncertain, because the message may have left. It then keeps the session's
one slot and stays without an outcome until its host answers or it expires,
and the session page says the Console could not confirm it left unless
another publication of it was accepted. The same message sent again while
it has no outcome and has not expired is counted as one more publication in
the same write that finds it, and is published again under the same id,
which its host types at most once. A send is answered as sent once the
topic accepts its publication, whether or not the Console then manages to
record that or to read the session's messages back; and a send whose
failed publication could not be recorded is answered as uncertain, never as
nothing having left. Sent again after it
expired, or after an outcome that typed nothing, it is not published: the
Console says what became of it and the sender starts a new message. Sent
again after it was typed, it is already done. The same id with other text
is refused.

**Typing.** The host validates the message again (schema, its own host name,
64 KiB, expiry) and reads the session's terminal with the same identity
check a notice delivery makes. It types only at the session's prompt:

```
[lcars-operator] <login> sent this from the LCARS Console:
<text>
```

The first line keeps a leading `/` or `!` in the text from being read as a
harness command. A session that is working or on a dialog is looked at again
until the message expires. The host reads the expiry and its own opt-in
again after every look at the terminal, immediately before it submits text,
so a host that slept past the expiry, or whose operator turned messages off
during the look, types nothing. A message is typed at most once: the host records
it and acknowledges it before typing, so a redelivery or a restart never
types it again (a message a restart cut off is `failed`, reason
`interrupted`), and a message that started no turn is not retyped. The host
keeps the message's id, session and outcome, never its text. Codex sessions are queued
through the Codex app server, as notices are: a message Codex holds in its
queue without a turn seen to start is `unconfirmed`, one Codex refuses to
queue is `failed` with reason `codex-refused`, one whose queueing cannot be
told is `failed` with reason `send-failed`, and one whose queue could not be
read until it expired is `failed` with reason `codex-unavailable`.

**Outcome.** The host reports one outcome per message with
`POST /events/session/message` (`reportSessionMessage`, `events.deliver`),
`{ sessionId, messageId, outcome, reason?, occurredAt }`; the host comes from the
caller's verified identity and must be the message's host. The first outcome
stands. The agent keeps an unreported outcome and sends it again with backoff
for up to a day.

| Outcome         | Meaning                                                                                          |
| --------------- | ------------------------------------------------------------------------------------------------ |
| `delivered`     | Typed, and the session started a turn.                                                           |
| `unconfirmed`   | Typed, but no turn was seen to start within fifteen seconds.                                     |
| `busy`          | The session was working or on a dialog until the message expired. Not typed.                     |
| `expired`       | The message expired before the host could type it, and the session was not seen busy. Not typed. |
| `undeliverable` | The session cannot be typed into; `reason` is a delivery's undeliverable reason.                 |
| `refused`       | The host has operator messages turned off. Not typed.                                            |
| `failed`        | The host could not type it, or cannot tell whether it did; `reason` says which.                  |

The Console shows a message with no outcome as sending until a minute after
its expiry, then as unanswered: the host's agent is offline or older than
this contract (an older agent discards the message as invalid).
`lcars_events_agent_operator_messages_total{outcome}` counts messages by
outcome (and `invalid` for one the host discarded), `lcars_events_agent_operator_message_reports_total{outcome}` counts
outcome reports (`reported`, `retried`, `rejected`), and
`lcars_events_agent_operator_messages_accepted` is 1 while the host has them
turned on.
