# When an approved pull request is not merging

In an enrolled repository an approved pull request merges without a person,
whoever opened it. Do not tell the maintainer to merge it or call that the
design: a pull request that stays open has a cause below, and the remedy is to
fix that cause.

## How a pull request lands

`agent-automerge.yml` turns on squash auto-merge when a pull request opens, is
reopened or becomes ready. GitHub then merges it once the approval, resolved
threads and required checks are all in. Nothing has to run when an approval
arrives.

It skips drafts, forks, pull requests into a branch other than the default
one, and any labeled `status:needs-human` or `status:blocked`. Renovate and
Dependabot pull requests land through their own automerge. The
[admission contract](https://github.com/jlapenna/agent-lcars/blob/main/docs/published-actions.md#published-reusable-workflows)
has the exact rules.

## Diagnose from live state, in this order

1. **Is it held?**

   ```bash
   gh pr view <N> --repo <owner/repo> --json isDraft,isCrossRepository,baseRefName,labels,reviewDecision,mergeStateStatus,autoMergeRequest
   ```

   - A draft, a fork or a `status:` label above explains it.
   - A base other than the default branch means it is stacked: it waits for its
     parent to merge and GitHub to retarget it. Its next push, green CI run or
     the sweep in step 4 then turns auto-merge on.
   - `merge:workflow-permission-required` means GitHub refused to let the App
     merge a workflow change. The maintainer must approve the App's permission
     request, or merge that reviewed head.
   - A push after the approval can dismiss it. The head then needs a new review.

2. **Is a required check failing?** Compare the failures with
   `gh api repos/<owner/repo>/rules/branches/<base>`. A failing check that the
   ruleset does not require blocks nothing.
3. **Is a review thread open?** List them with `gh api graphql` on
   `pullRequest.reviewThreads { nodes { id isResolved } }`. GitHub withholds
   `APPROVED` while any thread is open, even after an approval of the fixed
   head. Resolve a thread whose concern the current head fixes; leave a real
   blocker for its author.
4. **Is auto-merge off?** If `autoMergeRequest` is empty on an eligible pull
   request, read the latest `agent-automerge.yml` runs: the `automerge` job for
   its own events and the `reconcile-automerge` log. A missing run, or one that
   skipped an eligible pull request, is a defect to report or fix there. To
   repair a dropped event, run
   `gh workflow run agent-automerge.yml --repo <owner/repo>`.

## When it needs a review

`REVIEW_REQUIRED` or a stale change request needs a review of the current head.
A comment that reads like a review, or a finished review run, is not one. The
`review` line of `lcars work owner '<owner/repo>#<n>'` reports what GitHub
holds for this head. If it says `no LCARS review on this head` and the task is
`failed` or `parked`, the `next` line gives the command that requests another.
Run it only when your user's request authorizes a redispatch. If it is refused
as busy, see [manage-work.md](manage-work.md#answer-redispatch-and-cancel).

## When work is blocked

Use `status:blocked` only when an obstacle prevents progress and the agent
cannot resolve it on its own. Record the concrete obstacle and the external
action needed to unblock it. Never add it to request or await review, wait
for CI, address review feedback, or create a general-purpose merge hold.
Branch protection enforces review and required checks. Interactive sessions
waiting on those gates use [event subscriptions](waiting.md).

Do not use `status:needs-human` as a hold either. It asks the maintainer to act and puts
the pull request in their Inbox.
