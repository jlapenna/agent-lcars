# Handoff

Part of [Agent dispatch](../lifecycle-systems.md). Moving work between a local session and the fleet.

## Local and fleet handoff

Work moves between a local workstation (CLI) session and the fleet in both
directions. Admission does not change: the fleet takes work through the
existing paths (`lcars work create`, `dispatch`, `redispatch`, `reply`, a
label or a Console action), and a local session works in its own checkout.
What a handoff adds is the one thing those paths cannot say: which side
holds the work now. This is not the
[provider handoff](dispatch.md#authorized-label-provider-handoff), which switches a
task's pipeline, nor the
[ready delivery handoff](ready-delivery.md#ready-deliverable-ownership).

**The record.** Console keeps at most one handoff record per anchor, a
native Work id or a GitHub issue or pull request, in
`workHandoffs/<anchor>` in the dispatch database:
`{ anchor, to, sessionId, host, agent, branch?, sha?, by, at }`. `to` is
`fleet` (the session gave the work to the fleet) or `session` (the session
took it over). The newest record replaces the one before it. It is Console
state written through the Work API by an operator, never inferred, and it is
the only explicit ownership record: everything else about who works an
anchor stays a projection of runs and session telemetry
([issue-owner query](../../libs/work/README.md#issue-owner-query)).

**What it changes.** The record is read where interactive ownership is
already read (`readAnchorSessions`), so `lcars work owner` and
[automatic PR remediation](ready-delivery.md#automatic-pr-remediation) cannot disagree:

- `to: fleet`: the named session no longer counts as working the anchor,
  although it wrote the pull request or its checkout is on the branch. The
  fleet may remediate the pull request, and the owner verdict no longer
  answers `interactive-session` on that session's account. The record also
  covers the pull requests built on what was handed off: one that holds the
  recorded commit, or one in the anchor's repository whose head is the
  recorded branch. That is how work handed off as an issue stays released
  once the fleet opens its pull request. Other sessions count as before.
- `to: session`: the named session counts as working the anchor while its
  telemetry shows it live or idle, whatever its branch. The verdict is
  `interactive-session` and remediation defers to it. Once the session is
  ended or stale the record no longer stands: it is kept for history and
  ignored.

A live run still wins: an anchor whose task is `running` is `fleet-run`
whatever the record says. A handoff starts no run, stops no run and refuses
no dispatch. A native Work item has no owner verdict of its own: its record
shows on the item, and a `to: fleet` record releases the session from the
pull requests built on the commit it handed off. When the records cannot be
read, ownership is answered without them, all of them: a record that was
read before another failed is not applied either, so the answer lists every
session telemetry found. The owner query says so in
`warnings` and is incomplete, a live author keeps its pull request, and
remediation leaves the pull request alone until they can be read, because
an unread record may name a session that took it over. A stored record
that no longer parses is unreadable, never absent. When a record names a
session that took the anchor over and that session's telemetry cannot be
read, remediation leaves the pull request to it and the owner query says so
in `warnings`.

**Writing it.** `PUT /handoffs` (`recordHandoff`, `work.operator`) takes
`{ anchor, to, sessionId, branch?, sha?, replace? }`. The session must be a
CLI session the telemetry shows as live or idle; its host and agent come
from that telemetry, not from the caller. The anchor must be Work that
Console has admitted: `to: fleet` before admission is refused, because
nothing would hold the work. Three things refuse a well-formed call with
409 and a `reason`:

- `running`: `to: session` while the anchor's task is `running`. A live run
  cannot be taken over until it parks, finishes or is canceled
  ([provider drive](provider-drive.md#provider-drive) will add a clean stop). A delivered
  pull request still waiting to merge keeps its item `running`; cancel the
  item to take that over. The task is read again after the record is
  written, and a run admitted in between withdraws the record and puts back
  the one it replaced.
- `held`: the anchor's record is a standing `to: session` record of another
  session, named in `sessionId`. A session that holds work is not displaced
  silently; `replace: true` takes it from that session.
- `changed`: the record changed while the call was being answered. The
  write is conditional on the record the call read, so two sessions
  recording at once cannot both succeed.

`POST /handoffs/release` (`releaseHandoff`) takes `{ anchor, sessionId? }`
and removes the record. With `sessionId` it removes only that session's
record and refuses another session's with 409 (`held`); without it, it
removes the record whoever holds it, which is also how an unreadable record
is cleared. A repository-bound identity (a GitHub Actions token) can neither
record nor release a handoff.

**Reading it.** `GET /anchors/github/owner` and, for a `work.operator`
caller, `GET /items/{id}` carry `handoff`: the record, the session's
liveness now and `standing`, which is
false for a `to: session` record whose session is no longer live or idle.
The session's host, title, branch and commit are left out unless the
session runs in the anchor's repository (for native Work, the repository it
targets), as the owner answer leaves them out of a session listed from
another checkout: they describe work the reader's repository binding does
not cover. The Console's admin pages show them.

**From a workstation.** Three `lcars work` commands, run inside the session
they speak for (the session id comes from the harness's environment):

- `lcars work handoff <owner/repo>#<n> | <work-id>` records `to: fleet`
  with the checkout's branch and commit. It refuses when the commit is not
  what `origin` holds for that branch, because the fleet can only continue
  what was pushed; `--no-branch` hands off work that has no branch. For a
  GitHub anchor it records the branch only when `origin` is the anchor's
  repository, and otherwise the commit alone. Run it after the admission
  that gives the fleet the work.
- `lcars work takeover <owner/repo>#<n> | <work-id>` records `to: session`
  and prints the brief the session continues from: the Work's title and
  state, its last run with its outcome and message, the pull request, branch
  head and base it delivered, and the Console links of the item and of that
  run's worker sessions, whose pages offer the command that restores an
  archived conversation. `--json` prints the record and the Work as data.
- `lcars work release <owner/repo>#<n> | <work-id>` removes this session's
  record, and refuses when the record is another session's; `--force`
  removes it anyway. Outside a session it removes the record whoever holds
  it. A shell whose session variable is set but unusable is not outside a
  session: there `release` refuses without `--force`, because it cannot
  tell whose record it would remove.

`handoff` and `takeover` refuse an anchor another session took over and
still holds, naming that session; `--replace` takes it from that session.

**In the Console.** A Work item and its session pages show the record
([Local and fleet handoff](../console-ia/local-sessions.md#local-and-fleet-handoff)).
