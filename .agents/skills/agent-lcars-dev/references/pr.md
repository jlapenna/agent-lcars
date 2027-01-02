# Pull Request Workflow

## Normal sequence

Dispatched workers follow the shared
[agent protocol](../../agent-protocol/SKILL.md) instead: they arm squash
auto-merge after opening a ready PR and request no human review.

1. Work in a feature worktree, as the
   [checkout-safety guardrail](../SKILL.md#hard-guardrails) requires, with the
   owning spec updated first for a feature or contract change. Run
   [verify.md](verify.md).
2. **Get a local independent review first** when the change touches a live
   system's contract: a runner image, a deploy playbook, a k3s/ARC manifest,
   the autoscaler's config schema, a migration, or anything a green `Verify`
   cannot exercise. Launch a fresh reviewer agent
   (`pr-review-toolkit:code-reviewer`, or a sonnet subagent with the same
   brief) with a list of failure scenarios to check, and fix what it finds.
   Silence from a quota-limited reviewer is not approval.
3. Open a draft with `gh pr create --draft`, naming no maintainer reviewer
   unless the user asked for a human review.
4. Run the [closing-scope check](#closing-scope-check) chained to
   `gh pr ready`. Do this once the check and any local review from step 2
   pass. Do not wait for a GitHub review first: LCARS never reviews a draft.
5. Confirm the PR is [armed](#arming). Marking it ready starts the LCARS
   review and arms auto-merge.
6. Fix review findings and [resolve every thread](#resolve-every-review-thread).
7. After the merge, [check the rule suite](#after-the-merge) and
   [clean up](#clean-up-the-checkout).

The LCARS reviewer App supplies the approval GitHub requires on the current
head, for every author, and LCARS recovers a review that failed or was missed
(see the
[shared protocol](../../../../agents/shared/skills/agent-protocol/reference/implement.md#6-push-early--never-hold-finished-work-locally)).
Honor approvals reserved for a human; `jlapenna` is the maintainer for those,
for parking and for claim escalations. Once a review run exists, re-applying a
`review:*` label or posting `/review` cannot move it to another provider. A
push gets a fresh admission, which does honor the label.

## Closing-scope check

Declare exactly which issues this revision fully completes, after reading their
acceptance criteria and latest comments. An unfinished runtime or deployment
gate excludes an issue: use `Tracks #N` for it. Avoid negated closing phrases;
GitHub reads "does not close #2209" as closing #2209.

Run the check against the exact reviewed and pushed head immediately before
marking ready or arming. Chain every dependent mutation to it with `&&`, never
`;` or a separate statement, so a rejection stops the mutation:

```bash
node agents/shared/skills/agent-protocol/scripts/check-pr-closing-references.mjs \
  jlapenna/agent-lcars "$pr_number" "$reviewed_head" none \
  && gh pr ready "$pr_number" -R jlapenna/agent-lcars
# For fully accepted intentional closure, replace none with e.g.
# jlapenna/agent-lcars#1234 (comma-separated for multiple completed issues).
```

The check reads GitHub's `closingIssuesReferences` and requires exact agreement
with the declared scope. A mismatch, an unreadable or incomplete response, or a
changed head blocks readying and arming. Correct the body or other closing
metadata and run it again; edited prose alone does not prove GitHub removed the
link. Repeat it after any change to the head, body, closing metadata or
acceptance, and keep its JSON output for the handoff. If an armed PR has an
unintended reference, disarm it while you correct it. For partial work, confirm
the tracking issue is still open after the merge.

## Arming

`.github/workflows/agent-automerge.yml` arms squash auto-merge on every
same-repository PR into the default branch when it opens non-draft, is reopened
or is marked ready, whoever opened it. It skips PRs carrying
`status:needs-human` or `status:blocked` and dependency bots' PRs.
[control-plane.md](control-plane.md) describes the mechanism.

If a ready PR shows no `autoMergeRequest` (a dropped event), arm it yourself
before watching CI or handing off. Require an open, ready PR at
`reviewed_head`, then chain arming to the closing-scope check:

```bash
pr_number="<PR_NUMBER>"
reviewed_head="<EXACT_REVIEWED_AND_PUSHED_SHA>"
gh pr view "$pr_number" -R jlapenna/agent-lcars \
  --json id,state,isDraft,headRefOid
node agents/shared/skills/agent-protocol/scripts/check-pr-closing-references.mjs \
  jlapenna/agent-lcars "$pr_number" "$reviewed_head" <declared-scope> \
  && gh pr merge "$pr_number" -R jlapenna/agent-lcars \
  --auto --squash --match-head-commit "$reviewed_head" \
  && gh api graphql -F number="$pr_number" -f query='
    query($number: Int!) {
      repository(owner: "jlapenna", name: "agent-lcars") {
        pullRequest(number: $number) {
          state isDraft headRefOid mergedAt mergeCommit { oid }
          autoMergeRequest { enabledAt mergeMethod }
        }
      }
    }'
```

Afterward, confirm a non-null SQUASH `autoMergeRequest` at that head, or an
actual merge of it. `--auto` merges at once when GitHub reports the PR as
`CLEAN`, `HAS_HOOKS` or `UNSTABLE`, and an administrator's merge then bypasses
a required check that is still missing. So while a required context is pending,
arm with the
[shared protocol's `enablePullRequestAutoMerge` recipe](../../../../agents/shared/skills/agent-protocol/reference/implement.md#6-push-early--never-hold-finished-work-locally)
instead, chained to the same check: it can only queue. Use the command above
when every required context has passed on the head.

**Arm once, then leave it.** An armed PR that has not merged is waiting on a
requirement, not stuck. Do not run `gh pr merge` on it again. To see what it is
waiting for:

```bash
gh api repos/jlapenna/agent-lcars/rules/branches/main \
  --jq '.[] | select(.type == "required_status_checks")
        | .parameters.required_status_checks[].context'
gh api "repos/jlapenna/agent-lcars/commits/$reviewed_head/check-runs" --paginate \
  --jq '.check_runs[] | [.name, .status, .conclusion] | @tsv'
gh api "repos/jlapenna/agent-lcars/commits/$reviewed_head/status" \
  --jq '.statuses[] | [.context, .state] | @tsv'
```

Find why a missing context has not passed or its publisher has not run. Never
merge around it, add `--admin`, relax or fabricate checks, or introduce a
credential to arm. The `Protect main` ruleset is the only protection on `main`;
classic branch protection stays retired. Homelab declares the ruleset
([hand-over record](../../../../infra/terraform/README.md#github-ruleset-protect-main)).
Its admin bypass is an escape hatch, not delivery authority.

- **Behind `main`:** the up-to-date policy is non-strict, so a `BEHIND` armed
  PR still merges. Every push restarts CI and dismisses the approval, so merge
  `main` in only for a conflict GitHub reports, or when a change on `main`
  clashes with this one in a way the checks have to prove. Fold it into the
  round's next push when there is one.
- **Draft checks:** drafts run the full gates, and readying does not rerun
  them. Reuse that head's passing runs; canceled or incomplete runs are not
  evidence.
- **Infrastructure-only check failure on an armed PR:** keep the queue and
  retry the check, as
  [delivery-recovery.md](delivery-recovery.md#keep-the-queue-when-only-infrastructure-failed)
  describes. Read that file too for API errors, lost responses and stalled
  pushes.

## Resolve every review thread

The ruleset requires resolution, and a reply does not resolve a thread. An
unresolved one holds a queued auto-merge with no error. Once a thread's fix is
pushed, resolve it through GraphQL:

```bash
# --paginate walks every page; a plain `first: 50` drops later threads.
gh api graphql --paginate -f query='
query($endCursor: String) {
  repository(owner: "jlapenna", name: "agent-lcars") {
    pullRequest(number: <N>) {
      reviewThreads(first: 50, after: $endCursor) {
        nodes { id isResolved comments(first: 1) { nodes { body } } }
        pageInfo { hasNextPage endCursor }
      }
    }
  }
}'

gh api graphql -f query='
mutation {
  resolveReviewThread(input: {threadId: "<PRRT_...>"}) {
    thread { id isResolved }
  }
}'
```

## After the merge

Find the rule suite whose `after_sha` is the merge commit
(`GET /repos/jlapenna/agent-lcars/rulesets/rule-suites`, then
`GET .../rule-suites/<id>`). Require `result: pass` before calling the merge
protected. A `bypass` is a delivery incident: record the failed evaluations and
root cause, watch `main`'s verification, and keep runtime acceptance open. It
authorizes no rollback, deployment or policy edit.

## Clean up the checkout

Before reporting completion, follow the shared
[worktree-hygiene workflow](https://github.com/jlapenna/repo-tools/blob/main/plugins/repo-tools/skills/worktree-hygiene/SKILL.md)
for your own checkout:

1. Record its absolute path, owning primary and branch. Stop your own watchers
   and servers.
2. Use the managed `repo-prune-merged-worktrees`, by its absolute path, in
   every call. Never use a `node_modules` copy: this repository's pin can lag,
   and the task checkout's copy is about to be removed. If no current managed
   installation exists, use its owning installation workflow first.
3. Set an outside working directory, such as `/tmp`, on **every** exec call; an
   earlier shell's `cd` does not persist. Audit with
   `<verified-cli-path> --repo <absolute-primary-path> --base origin/main <absolute-worktree-path>`,
   then add `--delete` for that audited checkout only.
4. Verify that the directory and its `git worktree list --porcelain`
   registration are gone. Report every refusal with its path and reason; never
   force it.
5. Sync the primary as [SKILL.md](../SKILL.md#hard-guardrails) specifies.

If the task ends unmerged, use the shared parking procedure. Do not call the
work merged or discard its state.
