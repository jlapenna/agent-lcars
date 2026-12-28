# Pull Request Workflow

1. Do the work in a dedicated feature worktree (see
   [SKILL.md](../SKILL.md#hard-guardrails)'s checkout-safety guardrail) —
   never on `main`, never in the primary checkout.
2. **Confirm spec alignment for feature additions and contract changes:**
   verify that the owning canonical document (indexed in
   [`docs/README.md`](../../../../docs/README.md), or the component `README.md`
   / [`ARCHITECTURE.md`](../../../../ARCHITECTURE.md)) was updated first and
   matches the final code in the PR.
3. Run [verify.md](verify.md) before opening or updating the PR.
4. **Get an independent review before arming auto-merge** when the change
   touches a live system's contract — a runner image, a deploy playbook, a
   k3s/ARC manifest, the autoscaler's config schema, a migration, or
   anything a green `Verify` cannot exercise. Codex review is quota-limited
   and often posts nothing; do not treat its silence as approval. Launch a
   fresh reviewer agent (`pr-review-toolkit:code-reviewer`, or a sonnet
   subagent with the same brief) against the branch with a focused list of
   failure scenarios to check, and fix what it finds before arming. On
   2026-09-30/10-01 that step caught, in one day, an image whose `runner`
   uid was 1002 not 1001 (every e2e pod would have crash-looped), a k3s
   data-dir move that k3s cannot start from (absolute paths in its stored
   kubeconfigs), and a rescue path that would have rolled a healthy cluster
   back onto hour-old state — none of which CI could see.
5. For an interactive, human-driven change, open the PR as a draft:

   ```bash
   gh pr create --draft
   ```

   Let LCARS route routine PRs for independent review — but a draft is never
   routed: review dispatch needs a non-draft `opened`, `ready_for_review`,
   `synchronize` or `reopened` event, a `review`/`review:*` label, or a `/review`
   comment (see [the control-plane reference](control-plane-reference.md)). So publish the draft,
   run the closing-scope check below, then mark it ready to request the review and
   wait at that head: a draft waits for a review that never arrives (#3700 lost
   2h45m that way). Omit a maintainer reviewer on draft creation, recovery and
   readying, including bot-authored PRs. Honor explicit human review requests and
   approvals reserved for a human. GitHub requires an independent approval on
   the current head; the LCARS reviewer App supplies it for every author, and
   LCARS recovers a review that failed or was missed (see the
   [shared agent protocol](../../../../agents/shared/skills/agent-protocol/reference/implement.md#6-push-early--never-hold-finished-work-locally)). Once a review
   run exists, a `review:*` label cannot move it to another provider: fallback
   routing reads only that run's own `allowedPipelines` minus what it already
   attempted, so an exhausted chain has no candidate and maintenance refuses rather
   than reroutes. Re-applying the label or posting `/review` then does nothing. A
   push is the trigger that gets a fresh admission, and a fresh review admission
   does honor the `review:*` label.

   **Reconcile GitHub's actual closing scope before ready/arming**, in both
   interactive and dispatched publication. Declare exactly which issues this
   revision fully completes after reviewing their required acceptance and latest
   comments; an unfinished runtime/deployment gate excludes that issue. Use
   `Tracks #N` for source-only or diagnostic work. Avoid negated closing phrases:
   PR #2447's “intentionally does not close #2209” still selected #2209 in
   GitHub's interpreted `closingIssuesReferences`.

   Publish new PRs as drafts, so the returned references can be checked before
   a ready-PR auto-merge backstop can arm delivery. Once the check and required
   review pass, mark the draft ready and arm through the existing path below.
   After publishing the body, run the shared read-only check against the exact
   reviewed/pushed head, immediately before marking ready or arming, and chain
   every dependent mutation to it with `&&` so a rejection makes the mutation
   structurally unrunnable. Never retype the guard and a mutation as separate
   statements or join them with `;`: on #2324 publication a semicolon-joined
   sequence without `errexit` ran `gh pr ready` after the check had already
   exited 1; the operator explicitly returned the PR to draft before
   delivery (issue #2534). That manual correction was not a GitHub scope gate.

   ```bash
   node agents/shared/skills/agent-protocol/scripts/check-pr-closing-references.mjs \
     jlapenna/agent-lcars "$pr_number" "$reviewed_head" none \
     && gh pr ready "$pr_number" -R jlapenna/agent-lcars
   # For fully accepted intentional closure, replace none with e.g.
   # jlapenna/agent-lcars#1234 (comma-separated for multiple completed issues).
   ```

   The check paginates actual returned references and requires exact agreement
   with the declared completion scope. A mismatch, unreadable/incomplete response,
   or changed head blocks ready/arming. Correct the body or other closing metadata
   and re-read; changing English prose alone is not proof that GitHub removed the
   link. Preserve legitimate closing references only after full scoped acceptance.
   If an already-armed PR has an unintended reference, disarm it while correcting
   the metadata; refresh feedback and this check before re-arming. Re-run after
   any head/body/closing-metadata or acceptance change. Retain the JSON readback
   in the handoff. This is closure-scope evidence, separate from review, required
   checks and protected merge evidence. For partial work, verify the tracking issue
   remains open after source landing; close it only when remaining acceptance is
   proven. The readback cannot lock concurrent body edits: re-read any observed
   metadata change before proceeding.

   Headless dispatched workers instead follow the shared
   [agent protocol](../../agent-protocol/SKILL.md): they do not request human
   review and arm squash auto-merge after opening a ready PR.

   `jlapenna` is this repo's maintainer for every purpose a PR review, a
   parking assignee (agent-protocol §4), or a fleet-claim escalation might
   need — the same login across interactive and headless sessions.

6. `.github/workflows/agent-automerge.yml` arms squash auto-merge as the
   Agent LCARS App on every same-repository PR into the default branch when it
   opens non-draft, is reopened or is marked ready, unless it carries
   `status:needs-human` or `status:blocked` or is a dependency bot's. It arms
   whoever opened it — agent bot identities
   (`gh variable get AGENT_BOT_LOGINS`) and the maintainer's own login alike.
   The ruleset's approval, review-thread resolution and required checks gate
   the merge. See [control-plane.md](control-plane.md) for the mechanism
   and how to register a new pipeline's bot login. Because marking ready arms
   delivery, run the closing-scope check above before `gh pr ready`.

   That arm replaces the manual one. If the ready PR still shows no
   `autoMergeRequest` (a dropped event), arm it yourself before watching CI
   or handing off. Use `gh pr merge --auto`
   with `--squash` and `--match-head-commit` to bind delivery to the reviewed,
   pushed revision. `--auto` does not imply `--admin`: it requests automatic
   merging once requirements are met; `--admin` separately requests an
   administrative bypass. See the [GitHub CLI manual](https://cli.github.com/manual/gh_pr_merge).
   An immediate merge alone is not evidence of bypass. Diagnose any suspected
   bypass from the actual rules evaluation, not from the use of `--auto`.

   Read back the PR state, draft flag and head. Match its head to the exact
   reviewed and pushed revision, then chain arming to the closing-scope guard:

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

   Require an open, ready PR at `reviewed_head` before arming. Afterward,
   confirm either a non-null SQUASH `autoMergeRequest` at that same head or
   an actual merge of that head.

   **Arm once, then leave it.** An armed PR that has not merged is waiting
   on a required check, not stuck. Do not run `gh pr merge` on it again:
   `gh pr merge --auto` merges at once, instead of queueing, when GitHub
   reports the PR as `CLEAN`, `HAS_HOOKS` or `UNSTABLE`, and an
   administrator's merge bypasses a required check that is still missing.
   To see what an armed PR is waiting for, read the requirement and the
   head's checks:

   ```bash
   gh api repos/jlapenna/agent-lcars/rules/branches/main \
     --jq '.[] | select(.type == "required_status_checks")
           | .parameters.required_status_checks[].context'
   gh api "repos/jlapenna/agent-lcars/commits/$reviewed_head/check-runs" --paginate \
     --jq '.check_runs[] | [.name, .status, .conclusion] | @tsv'
   gh api "repos/jlapenna/agent-lcars/commits/$reviewed_head/status" \
     --jq '.statuses[] | [.context, .state] | @tsv'
   ```

   A required context that is not successful there is the wait. Find why it
   has not passed or why its publisher has not run; never merge around it.
   While a required context is still pending, arm with the shared protocol's
   recipe in
   [`implement.md` §6](../../../../agents/shared/skills/agent-protocol/reference/implement.md#6-push-early--never-hold-finished-work-locally),
   chained to the same guard: its `enablePullRequestAutoMerge` call can only
   queue. GitHub refuses that call for a PR that could merge now; when every
   required context is already successful on the head, the guarded CLI
   sequence above is the one that merges it.

   Read the rule suite after a merge, as below: a `bypass` there means the
   merge did not satisfy the ruleset.

   Execute the closing-scope guard and whichever arming call you use
   only as an `&&`-chained sequence: a rejected, incomplete or
   changed-scope read must stop the chain. Arming does not declare checks
   passed; an already-eligible PR can merge immediately. If arming fails,
   re-read the exact PR/head and diagnose the error. Never add `--admin`,
   relax checks or treat an unarmed PR as delivered. Verify actual merge
   evidence and rules evaluation before reporting protected delivery.

   For API errors, lost responses or Git publication stalls, follow
   [delivery-recovery.md](delivery-recovery.md) before retrying. It owns bounded
   sanitized diagnostics and exact-ref/state recovery; this workflow owns
   the reviewed-head and protection requirements.

   **Preserve a valid queue across unchanged-head infrastructure retries.**
   When an already-armed PR at its independently reviewed `reviewed_head` fails
   only because the runner infrastructure behind a required check was preempted,
   cancelled or otherwise never evaluated — and source, closing scope,
   review/approval state and intended delivery are all unchanged — leave the
   existing `autoMergeRequest` in place. Retry that failed check at the same
   revision and let the required checks stay the merge gate; GitHub delivers the
   queued squash when that exact head goes green. Withdrawing a valid queue
   request to "start clean" is the sequencing mistake: it strands an
   already-green PR, and re-arming the unchanged head then refuses with
   `UNPROCESSABLE` (`Pull request ... is in clean status`) while the PR still
   reads OPEN/ready with all required checks green. Record that refusal as a
   state change, not transport loss: it repeats
   identically, so re-issuing it is a blind retry. Re-read the head, closing
   scope, reviews and required checks. Only when every context the ruleset
   requires is successful on that head (the reads under "Arm once, then
   leave it" above; `UNSTABLE` or "all of `gh pr checks` green" is not
   that), use the guarded CLI sequence above, which then merges the
   eligible head normally. Do not manufacture
   a new revision merely to make the queue-only API accept the request.
   Never add `--admin`, relax or fabricate checks/statuses, change policy,
   or introduce a wrapper or credential merely to arm.
   Disarm only when the source, closing scope, review/approval state or
   intended delivery actually changes; recorded case
   [#2558](https://github.com/jlapenna/agent-lcars/issues/2558) on PR #2551
   after the infrastructure preemption in
   [Homelab #2369](https://github.com/jlapenna/homelab/issues/2369).

   Draft PRs run the full verification and browser gates with no draft
   short-circuit, and neither `ci.yml` nor `console-browser-ci.yml` retriggers
   on `ready_for_review`. After a draft becomes ready at an unchanged head,
   reuse that head's passing full-gate runs rather than expecting a duplicate
   readiness run; never treat canceled or incomplete verification as full-gate
   evidence.

   Whoever armed it, required checks, the approval and review-thread
   resolution gate the merge, and the App or maintainer merge fires the
   push-triggered `main` workflows naturally with no recovery dispatch. No
   ruleset requires an up-to-date branch, so a `BEHIND` armed PR still
   merges; do not rebase it only to chase `main`.
   Do not merge `main` into it for that reason either: every push restarts CI
   and dismisses the approval. Merge `main` only for a conflict GitHub reports,
   or when a change on `main` clashes with this one in a way the checks have to
   prove. Fold that merge into the round's next push when there is one.

   **The `Protect main` ruleset is the only thing protecting `main`.** The
   classic branch protection that used to sit alongside it was retired on
   2026-08-10; `GET /repos/:owner/:repo/branches/main/protection` now
   returns 404 by design, and `GET /repos/:owner/:repo/rules/branches/main`
   is the authoritative view. Do not re-add classic protection: the two
   systems enforce the same branch independently and drifted apart in
   practice, and a violation names the rule without saying which system
   raised it, so the failure reads like a broken flag rather than policy.

   The ruleset itself is declared and applied by Homelab
   ([`terraform/github_rulesets.tf`](https://github.com/jlapenna/homelab/blob/main/terraform/github_rulesets.tf)).
   Change branch protection through a reviewed pull request there, not the
   GitHub UI or API. See
   [`infra/terraform/README.md`](../../../../infra/terraform/README.md#github-ruleset-protect-main)
   for the hand-over record.

   The ruleset enforces required `E2E` and `Verify`, one
   approving review of the current head (the LCARS review supplies it),
   `required_review_thread_resolution`, linear history, and no deletion or
   force-push. The up-to-date-branch policy is **non-strict** (harmonized
   with the sprinkles repo, 2026-08-11): an armed PR merges on green even
   if `main` moved after its checks ran — post-merge `Verify` on `main` is
   the safety net for stale-base breakage (this repo's own PR CI checks
   out the event revision as-is; the `merge-live-base` action published
   here is consumed by sprinkles' E2E, not by this repo's workflows).
   Admins (`RepositoryRole:5`) hold `bypass_mode: always` as a deliberate
   escape hatch. It is not routine delivery authority. Keep interactive
   delivery on the protected path above; if checks or arming refuse an
   operation, diagnose and let the required checks run.

   After merging, identify the rules suite whose `after_sha` is the exact
   main merge commit (`GET /repos/jlapenna/agent-lcars/rulesets/rule-suites`,
   then `GET .../rule-suites/<id>`). Require `result: pass` and inspect the
   required-check evaluation before calling the merge protected. A `bypass`
   result is an actual delivery incident: record its failed evaluations and
   root cause, monitor current-main verification, and keep runtime acceptance
   open. It does not authorize rollback, deployment or a live policy edit.

7. **Resolve every review thread — replying is not enough.** The
   `Protect main` ruleset sets `required_review_thread_resolution: true`
   on its `pull_request` rule: a PR with any unresolved review thread
   (Codex or human) cannot merge, full stop, no matter how green its
   checks are or how long `gh pr merge --auto` sits queued. Posting a
   reply comment does not resolve the thread — GitHub tracks resolution
   as a separate boolean the REST API doesn't expose, so after replying,
   explicitly resolve it via GraphQL:

   ```bash
   # --paginate walks every page (a plain `first: 50` with no cursor
   # silently drops any thread past the 50th on a busier PR, resolved or
   # not — Codex review on #569).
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

   Do this for every actionable thread once its fix is pushed, before
   assuming `--auto` will ever land the merge — a queued auto-merge gives
   no error and no signal that it's stuck on this.

8. Before reporting task completion, follow the shared
   [worktree-hygiene workflow](https://github.com/jlapenna/repo-tools/blob/main/plugins/repo-tools/skills/worktree-hygiene/SKILL.md)
   for your own checkout. Record its absolute path, owning primary and branch,
   and stop your own watchers and servers.

   A worktree set up before the Anthropic review dependency moved to
   `packages/anthropic-code-review` may still have the retired
   `third_party/anthropic-plugins` Git submodule initialized. Before guarded
   removal or parking such a checkout, inspect the submodule's status, HEAD
   against the branch's gitlink, and local refs for private history. Its setup
   registered the dependency in per-worktree Git configuration. For a clean checkout at the
   locked upstream revision with no private history, first check
   `git config --local --get-regexp '^submodule[.]third_party/anthropic-plugins[.]'`:
   status 1 (no entry) is required. A shared entry or another error retains the
   checkout until legacy registrations are migrated; never unregister a shared
   entry while another worktree depends on it. Then run
   `git submodule deinit -- third_party/anthropic-plugins` and
   `git config --worktree --remove-section submodule.third_party/anthropic-plugins`
   from the task worktree, then continue the shared guard below. Never force deinitialization.
   Preserve a modified, moved or privately committed dependency through the
   shared recovery workflow; retain and name that path if preservation cannot
   be verified. This prerequisite prevents the remover from mistaking an
   initialized dependency for an unrelated nested checkout.

   Invoke the already-installed current
   managed shared CLI from a stable location outside that checkout. Resolve
   `repo-prune-merged-worktrees` and its real package location, and verify its
   helper bytes against the reviewed managed installation implementing the
   current shared workflow. `PATH` precedence or the package's internal `0.0.0`
   version alone is not release evidence. This repository's dependency pin can
   lag that workflow: neither an installed primary `node_modules` CLI nor its
   matching lockfile alone proves it is current. Never select the soon-to-be-removed
   checkout's own `node_modules` CLI. If no current managed installation is ready,
   use its owning installation workflow before cleanup; do not bootstrap during
   removal. Local CLI installation does not require k3s CI resource admission.

   Record the verified executable's absolute path and invoke that exact path in
   every audit and apply call; do not resolve `PATH` again during removal. Use
   the recorded absolute primary and target checkout paths too.

   Set an outside working directory on **every** exec call, for example `/tmp`;
   a preceding shell's `cd` does not persist. From there, audit with
   `<verified-cli-path> --repo <absolute-primary-path> --base origin/main <absolute-worktree-path>`;
   add `--delete` only for that audited task. Verify both the directory and its
   `git worktree list --porcelain` registration are gone. Your own cwd is a
   condition to fix, not a cleanup blocker. The shared command owns merge, PR,
   cleanliness, lock and process checks and local branch deletion. Keep foreign
   sessions and every genuine refusal with their exact
   paths and reasons; never force them away. If your task ends unmerged, follow
   the shared authorized parking procedure, preserving private working files,
   index/staged objects and committed history; do not call it merged or discard
   its state. Synchronize the primary as specified in this skill.
