# Local sessions

Part of [Console information architecture](../console-information-architecture.md). Blocked sessions, messages and handoff.

## Local sessions that need you

A workstation (CLI) session that is blocked on an approval or question dialog
is an Inbox decision, **Session blocked**, listed for a worker's terminal too.
It is listed with the GitHub and native decisions, drawn by `DecisionRow`, and
counted in the Inbox pill and the Bridge's decisions waiting, and requests an
[Inbox notification](../inbox-notifications.md).

A session at its prompt does not need a person. One that finished or failed a
turn, read or unread, is never an Inbox item, is not counted and does not
notify: turns end all day and none of them is a decision. Bridge and Sessions
list active CLI sessions, and the session's page takes a message.

The session's own host reports the state
([session attention](../lifecycle/session-attention.md#session-attention)); the Console
never infers it from telemetry liveness.

| Reason          | Meaning                                                                                                                                                                                                                                                    |
| --------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Session blocked | Its terminal shows an approval or question dialog, or, with no terminal known, its hooks report one that is still open. A Codex question counts while it is unanswered, though Codex goes on working or ends its turn. Listed for a worker's terminal too. |

A session leaves the Inbox when its dialog is answered, it ends or its
terminal closes. Nothing is dismissed from the Console except by Snooze, which
binds to that one dialog: a later one on the same session is listed again. A wait its host has not confirmed for
forty-five minutes is not listed, so a workstation that went offline leaves
nothing behind.

- **Row.** The reason, the session's title, what the session asks, or
  the status line a session set when there is no question to show,
  then the repository (the host for a session outside every repository), the
  harness, the host and how long it has waited. It sorts with human
  decisions.
- **Preview** (`?item=session:<id>`). The session through `SessionRow`'s
  `preview` form, the same component the lists use, then one row of
  buttons: **Open session** for the timeline and **Open live ↗**
  when the host's viewer can show its terminal; a session with no terminal
  known has none.
  Open live opens the terminal the host reported the wait from, in a new
  tab. It is a button here, so the preview leaves out its own inline Open
  live link and the action appears once. There is no Reply: a
  dialog takes a choice, not text, so it is answered in its terminal.
- **Filters.** Reason offers **Session blocked**. Agent matches the session's
  harness. A selected repository hides sessions of other repositories and
  sessions outside every repository. Find matches title, status, repository,
  host and branch.
- **Unavailable.** When the attention read fails the Inbox says so in its
  data warnings and notification accounting pauses; a failed read is never
  shown as no sessions blocked.

## Message a local session

An admin can type a message to a live workstation session without opening
its terminal. `/sessions/<id>` offers **Message session** in the Session
panel, under the session header, for a CLI session with no recorded end. A
Claude Code or Codex session left quiet at its prompt is still offered one;
other agents' sessions are offered one only while shown as live or idle
([why](../lifecycle/operator-messages.md#operator-messages-to-local-sessions)).
The host answers for a session it no longer holds, including one whose
terminal now shows another conversation. The Inbox does not offer it.
Sessions whose telemetry records an end or has gone stale, fleet sessions
and sessions on other sources do not offer it either.

The dialog is the shared reply dialog: one text field and **Send**. It
names the session and says that its host types the message into the
session's terminal as its next turn. It keeps the draft when sending fails
or the dialog is closed. A draft sent again unchanged is stored once, and
after a send the Console could not publish, sending it again publishes it.
An edited draft is a new message. When the earlier send expired or was not
typed, the dialog says so, keeps the draft and sends it as a new message the
next time.

The session page lists the last five messages sent to the session under
**Message session**, newest first, each with its sender, time, text and
outcome
([operator messages](../lifecycle/operator-messages.md#operator-messages-to-local-sessions)).
A message the Console could not confirm it sent says so until its host
answers or it expires. The list follows the page's own refresh as well as
its own sends. It keeps listing them after the session ends.

| Shown                                                                              | When                                                              |
| ---------------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| Sending…                                                                           | No outcome yet. The list refreshes itself until one arrives.      |
| Typed into the session                                                             | `delivered`.                                                      |
| Typed; no turn seen. Open the session to check.                                    | `unconfirmed`.                                                    |
| Not typed: the session was busy until the message expired                          | `busy`.                                                           |
| Not typed: it reached the workstation too late                                     | `expired`.                                                        |
| Not typed: `<reason in words>`                                                     | `undeliverable`.                                                  |
| Messages are off on `<host>`. Turn them on there with: `lcars session messages on` | `refused`.                                                        |
| Delivery failed: `<reason in words>`. Open the session to check.                   | `failed`. The host cannot always tell whether the text was typed. |
| Not sent: nothing left the Console                                                 | The Console could not publish it.                                 |
| No answer from `<host>`: its agent is offline or out of date                       | No outcome a minute after expiry.                                 |

While a message is sending, **Message session** is disabled and says why.

## Local and fleet handoff

A Work item's detail page shows its
[handoff record](../lifecycle/handoff.md#local-and-fleet-handoff) as one line
under the item's summary: **Taken over by** or **Handed to the fleet by**,
the session's title (its id when it has none), its host and when. An admin
gets the title as a link to `/sessions/<id>`. Anyone else sees the title and
host only for a session running in the item's repository. A takeover whose session has
ended says so: the record no longer holds the work. An admitted item no run
is working also shows the takeover command, `lcars work takeover <anchor>`,
with **Copy takeover command**; a running item offers none.

A CLI session's page lists the Work it took over or handed to the fleet
under the session header, newest first, each linked to its item. Nothing
here starts or stops a run, and the Console writes no handoff record: a
handoff is made from the session it speaks for.
