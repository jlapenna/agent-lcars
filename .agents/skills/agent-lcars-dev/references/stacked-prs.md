# Stacked PRs: Priority Merge Train and Chain Collapse

This repo's "Protect main" ruleset squash-merges onto `main`. Its current
required-status-check rule does **not** require PR branches to remain up to
date (`strict_required_status_checks_policy: false`), so independent
auto-merge-armed PRs do not restart merely because another PR landed first.
A true stack — each PR based on the previous PR's branch — still levies a
squash tax (#534):

- **The squash tax.** Squash-merging a PR replaces all of its commits with
  one new commit on `main`. Every PR stacked on top of it now has its base
  branch deleted out from under it and its own pre-squash commits orphaned
  — a plain "Update branch" click produces a merge commit duplicating
  diffs, not a clean rebase. Each dependent needs a manual
  `git rebase --onto`.

Two recipes below handle the remaining stacked case: a **priority merge
train** while PRs are separate, and a **chain collapse** for the endgame once
several are fully reviewed and green.

## Priority merge train

Use this for a stacked dependency chain. If the ruleset is changed back to
requiring up-to-date branches, also use it for several independent PRs opened
close together; that extra serialization is unnecessary under the current
non-strict rule.

1. **Rank the PRs.** For a stacked chain, order is fixed: the PR whose base
   is `main` lands first, then its immediate dependent, and so on. Under a
   future strict-update rule, rank independent PRs oldest first (the PR that
   starvation would otherwise hit).
2. **Feed exactly one PR at a time — the current head of the train.**
   Only the head gets active attention: confirm its state directly rather
   than guessing —
   ```bash
   gh pr view <N> --json number,mergeStateStatus,statusCheckRollup,reviewDecision,mergeable
   ```
   Resolve any real review-thread feedback on it now (Codex threads catch
   real bugs here — an unresolved thread blocks the merge regardless of
   how green the checks are; see `required_review_thread_resolution` in
   the ruleset). Read every thread, fix issues on their merits, reply, then
   resolve via GraphQL:
   ```bash
   gh api graphql -f query='
     mutation($id: ID!) {
       resolveReviewThread(input: { threadId: $id }) { thread { isResolved } }
     }' -F id=<threadId>
   ```
3. **Park every other PR.** Leave their auto-merge disarmed (or just leave
   them alone) rather than letting all of them try to update against every
   advance of `main`:
   ```bash
   gh pr merge <parked-N> --disable-auto
   ```
   A short comment noting what it's parked behind (`parked behind #<head>`)
   keeps a concurrent session from re-arming it early.
4. **Wait for the head to actually merge.** Run `lcars watch <PR URL>` and end
   your turn. Its default notices include failed checks, change requests and
   conflicts: go back to step 2 for those. On the merge notice, confirm it:
   ```bash
   gh pr view <N> --json state,mergedAt,mergeCommit
   ```
5. **Once it merges, advance the train.** Replaying rewrites a branch that is
   already pushed, so get the maintainer's explicit approval for that force
   push first. Work in the dependent branch's own worktree. Record the
   dependent's remote SHA **before fetching**, and confirm your local branch
   contains it:

   ```bash
   git rev-parse refs/remotes/origin/<dependent-branch>   # <expected-sha>
   git merge-base --is-ancestor <expected-sha> refs/heads/<dependent-branch>
   ```

   If the second command fails, another session pushed commits you do not have:
   stop and reconcile them first. Then replay onto the new `main` and push with
   the recorded SHA as an exact lease. GitHub keeps the merged PR's last commit
   at `refs/pull/<N>/head` after its branch is deleted. Run and quote this as one
   command; never split the push into a later step:

   ```bash
   git fetch origin \
     && git fetch origin refs/pull/<merged-N>/head \
     && OLD_TIP=$(git rev-parse FETCH_HEAD) \
     && git checkout <dependent-branch> \
     && git rebase --onto origin/main "$OLD_TIP" \
     && git push \
       --force-with-lease=refs/heads/<dependent-branch>:<expected-sha> \
       origin refs/heads/<dependent-branch>:refs/heads/<dependent-branch>
   ```

   The `&&` chain and the named source matter: after a failed checkout, a
   separate push of `HEAD` would publish whatever branch is checked out. If the
   rebase stops on a conflict, finish it, then run only the push with the same
   recorded SHA.

   Never use a bare `--force-with-lease`: it trusts the tracking ref the fetch
   just refreshed, so it overwrites another session's push. If the lease is
   refused, stop and reconcile; do not retry with the new SHA.

   `--onto` replays only the commits unique to `<dependent-branch>` (the
   ones not already squashed into `origin/main`) directly on top of the new
   tip.
   If the dependent PR's base pointed at the now-deleted branch rather than
   `main` directly, retarget it explicitly instead of trusting GitHub's
   automatic retarget-on-delete:

   ```bash
   gh pr edit <dependent-N> --base main
   ```

6. **Re-arm auto-merge on the reviewed new head** using the guarded
   `gh pr merge --auto --squash --match-head-commit` sequence in
   [pr.md](pr.md#arming). Go back to step 2 for this dependent — and only it.
   Repeat until the stack is empty.

The train's purpose is ordering and clean squash-tax recovery, not
preventing independent PRs from going `BEHIND`.

## Chain collapse

Once **three or more** PRs in a stack are each individually reviewed,
green, and have zero unresolved review threads, don't run them through the
train one at a time — collapse the whole chain into the bottom PR and pay
the CI cost once instead of once per PR.

Recipe:

1. **Confirm every PR in the chain is actually ready** — reviewed, green,
   no unresolved threads. Collapsing skips redundant CI, never skips
   review; don't collapse a chain that still has an open thread on a
   middle PR.
2. **Fast-forward the bottom branch to the tip.** The branch backing the
   PR whose base is already `main` (the bottom of the stack) is an
   ancestor of the tip branch in a cleanly stacked chain, so this is a pure
   fast-forward, not a merge:
   ```bash
   git fetch origin
   git checkout <bottom-branch>          # backs the PR whose base is main
   git merge --ff-only origin/<tip-branch>
   git push origin <bottom-branch>
   ```
   If `--ff-only` refuses, the chain wasn't actually linear (a middle PR
   picked up commits the others don't have) — fix that first; don't force
   past it.
3. **Retitle and re-summarize the bottom PR.** It now diffs against `main`
   with the union of every PR's changes, so its title/body should describe
   the combined change and credit what each constituent PR reviewed (see
   #494's body for the pattern).
4. **Close every other PR in the chain without merging**, pointing at the
   survivor:
   ```bash
   gh pr close <mid-N> --comment \
     "Superseded by #<bottom-N>, which collapses this chain into one PR to cut CI cycles. Review history stays here for reference."
   ```
5. **Let the survivor run CI once and auto-merge normally** — it now
   carries the whole chain's diff through a single `Verify` run.
