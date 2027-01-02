# Create, change and move Work

Every command here except `status`, `list` and `owner` changes shared state or
starts a paid run. Run one only when your user asked for that change.
`lcars work` with no arguments prints the exact flags.

- [Create Work](#create-work)
- [Start work at a later time](#start-work-at-a-later-time)
- [Check back later](#check-back-later)
- [Answer, redispatch and cancel](#answer-redispatch-and-cancel)
- [Draft deliverables and superseded Work](#draft-deliverables-and-superseded-work)
- [Move work between your session and the fleet](#move-work-between-your-session-and-the-fleet)

## Create Work

```bash
lcars work create --repo <owner/name> --pipeline <agent> \
  --title "<text>" --description-file <path>
```

The worker sees only the description and the repository, so include the goal,
the constraints and what counts as done. Add `--deliverable report` when the
result is an answer rather than a pull request, or
`--deliverable draft-pull-request` when the worker should publish an open draft
pull request and park on a draft hold until you release or retire it. To run an
existing GitHub issue, use `lcars work dispatch '<owner/repo>#<n>' --pipeline
<agent> --request-id <key>`. To hand off a local branch, use the
`lcars-handoff` skill.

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

## Check back later

Use this for "check back in a week", a re-measure after a change, or any other
follow-up at a later date. It needs one issue and one job. A session timer, a
background watcher or a promise in a comment is lost when the session closes.

1. **File the issue** in the repository whose data the check reads, or reuse the
   open one. Give it the reason, the "before" figures, the exact commands or
   queries, and a checklist that says when to close it. Run every query first.
2. **Make sure a worker can do it.** It cannot see your session, your files or
   your scripts. It has no SSH, and it can read only its own repository and
   public ones, so split a check that needs two private repositories. It gets
   host facts and metrics through `lcars investigate`, where each question can
   take up to 20 minutes, so record past figures in the issue instead of querying them again.
3. **Create one job** with a fixed start time:

   ```bash
   lcars work create --repo <owner/name> --pipeline <agent> \
     --deliverable report --title "<what to check> (<repo>#<n>)" \
     --description-file <path> --start-at 2027-01-04T09:17:00-08:00
   ```

   A report job cannot write to GitHub, so do not ask it to. In the description,
   name the issue and tell the worker to return its findings in the report, even
   if the check is inconclusive, with the checklist boxes the evidence meets and
   whether the issue can close. If the result is already on the issue, it says
   so and stops.

4. **Put the Work ID and start time on the issue**, then tell your user both.
5. **Update the issue after the report arrives.** You or another operator
   authorized to edit it posts the result, ticks the boxes the evidence meets
   and closes it only when every box is ticked. The job does none of this, so
   say on the issue who will.

If the date is vague, choose one: "in a week" is seven days from now, in working
hours. If the check depends on an event rather than a date, such as a merge, use
`lcars watch` instead. If the first check cannot decide, the report says so. The
worker does not schedule another one.

## Answer, redispatch and cancel

| Goal                                            | Command                                                                                  |
| ----------------------------------------------- | ---------------------------------------------------------------------------------------- |
| Answer a parked item or continue a finished one | `lcars work reply <id> --text "<text>" --request-id <key>`                               |
| Release a held draft pull-request deliverable   | `lcars work release-draft <id> --head <full SHA>`                                        |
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

## Draft deliverables and superseded Work

Native Work created with `--deliverable draft-pull-request` settles its run once
the worker publishes an open draft pull request, and parks on a draft hold owned
by the requesting principal
([contract](https://github.com/jlapenna/agent-lcars/blob/main/docs/lifecycle/ready-delivery.md#ready-deliverable-ownership)).
While held, LCARS starts no delivery monitor, automatic review, or conflict
remediation, and ignores GitHub observations on that pull request (including
readying, conflicts, or closure).

- **Release a held draft to land.** `lcars work release-draft` only observes an
  already ready and armed pull request; it never mutates GitHub. First mark the
  pull request ready and arm squash auto-merge through the repository's normal
  protected workflow, then run `lcars work release-draft <id> --head <full SHA>`
  with the exact 40-character head SHA so LCARS transfers the item to ordinary
  waiting delivery.
- **Retire superseded Work and its pull request.** Holding a prerequisite or
  sibling pull request in draft only prevents a separate merge _before_ an
  integrating pull request lands. Once another pull request cherry-picks,
  collapses, or otherwise merges those changes onto the base branch, LCARS and
  PR auto-heal will neither close the draft pull request nor settle its held or
  failed native Work item. Close the superseded pull request with merge
  provenance (`gh pr close <n> --repo <owner/repo> --comment "Superseded by
#<merged> (<merge-sha>)."`) and cancel its unmerged native Work item
  (`lcars work cancel <id>`). Do not leave a superseded pull request open in
  draft or run `release-draft` on it.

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
