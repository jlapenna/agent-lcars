# Create, change and move Work

Every command here except `status`, `list` and `owner` changes shared state or
starts a paid run. Run one only when your user asked for that change.
`lcars work` with no arguments prints the exact flags.

- [Create Work](#create-work)
- [Start work at a later time](#start-work-at-a-later-time)
- [Answer, redispatch and cancel](#answer-redispatch-and-cancel)
- [Move work between your session and the fleet](#move-work-between-your-session-and-the-fleet)

## Create Work

```bash
lcars work create --repo <owner/name> --pipeline <agent> \
  --title "<text>" --description-file <path>
```

The worker sees only the description and the repository, so include the goal,
the constraints and what counts as done. Add `--deliverable report` when the
result is an answer rather than a pull request. To run an existing GitHub
issue, use `lcars work dispatch '<owner/repo>#<n>' --pipeline <agent>
--request-id <key>`. To hand off a local branch, use the `lcars-handoff` skill.

## Start work at a later time

For one job at one time, add `--start-at <ISO time with Z or offset>` to
`lcars work create`. A cron schedule repeats, so do not use one for this, and
do not wait in your session.

Pass `--start-at` only when `lcars work` lists it. An older `lcars` ignores the
option and starts the work at once.

Until that time the API reports the item as `running` with a queued run, which
is not a stuck run; the CLI and the Console show it as scheduled. The time is
the earliest start, not a guarantee. To change it or start now, cancel the item
and create another. The
[start time contract](https://github.com/jlapenna/agent-lcars/blob/main/libs/work/README.md#start-time)
owns the rules.

## Answer, redispatch and cancel

| Goal                                            | Command                                                                                  |
| ----------------------------------------------- | ---------------------------------------------------------------------------------------- |
| Answer a parked item or continue a finished one | `lcars work reply <id> --text "<text>" --request-id <key>`                               |
| Run a GitHub issue or pull request again        | `lcars work redispatch '<owner/repo>#<n>' --mode <implement\|review> --request-id <key>` |
| Run a native item again                         | `lcars work redispatch <id>`                                                             |
| Cancel a native item                            | `lcars work cancel <id>`                                                                 |
| Cancel a GitHub run nobody has started          | `lcars work cancel '<owner/repo>#<n>' --run <run id>`                                    |

`--request-id` makes a retry safe. After a lost response, repeat the same
command with the same key; use a new key only for a new request.

A task that stays `running` with its active run `queued` on an agent that will
never claim it, for example one out of quota, refuses a redispatch as busy.
Cancel that run with the run ID from `lcars work owner`, then redispatch. Only
an unclaimed run can be canceled this way: a claimed one is a live
conversation. The issue or pull request stays open. First rule out a start time
that has not come yet.

## Move work between your session and the fleet

Console records which side holds the work
([contract](https://github.com/jlapenna/agent-lcars/blob/main/docs/lifecycle/handoff.md#local-and-fleet-handoff)).
Run these inside the session they speak for.

**To the fleet.** After dispatching work your session started, run
`lcars work handoff '<owner/repo>#<n>'` (or the native Work ID). Until then the
fleet treats the pull request as yours and will not fix it.

**To your session.** To continue a parked, failed or finished run's work, run
`lcars work takeover '<anchor>'` and work from the brief it prints. It refuses
while a run is live, and while another session holds the anchor. That session
is working, so tell your user; pass `--replace` only if they asked you to take
it from that session.

**When you are done.** After a takeover the owner answer names your session, so
hand the work back or run `lcars work release '<anchor>'`.
