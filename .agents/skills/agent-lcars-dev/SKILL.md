---
name: agent-lcars-dev
description: Developer toolkit and mandatory guardrails for the agent-lcars repo — worktree/checkout safety, creating and verifying pull requests, and repo-wide hard limits (Terraform, deploy, Firestore, cross-repo independence). Load it at the start of every session in this repo, even if the task seems generic, because it defines the mandatory guardrails for git and deployment. Also use it to change or explain how the fleet control plane works inside, including the orchestrator, dispatch, reconciliation, session resume, provider telemetry and auto-merge machinery. Headless CI behavior lives in agent-protocol; operating LCARS, including why one pull request is not merging, lives in lcars-usage.
---

# Agent LCARS Dev Toolkit

Workflows and guardrails for developing on the `agent-lcars` repo (Nx/pnpm
monorepo, Node 26, pnpm 12).

> [!IMPORTANT]
> **Workflow Adherence.** Read [references/pr.md](references/pr.md) before
> opening or updating a pull request, and
> [references/verify.md](references/verify.md) before ending your turn with
> a change you believe is complete.

## Hard Guardrails

These override any default behavior:

- **Execution mode is a hard boundary.** Interactive maintainer sessions follow
  the user's request and use the conversation for progress and decisions.
  Autonomous-only claim, takeover, dispatch-marker, parking, provider-handoff,
  and status-cadence requirements must not be imposed on them, even when
  another skill links to the headless protocol. Only explicitly dispatched
  LCARS workers follow `agent-protocol`. Working in this repository, generic
  CI flags, and piped tool input do not establish a dispatch. Shared checkout
  (apart from the dispatch-clone exception below), secret, verification, and
  task-scope rules below apply in both modes.

- **Checkout safety — worktrees are mandatory, not optional**: the primary
  checkout is shared state and reserved for a clean `main`. Before editing
  files or running a git-mutating command (`branch`, `commit`, `push`,
  `checkout`, `stash`, `reset`, or a merge), create a dedicated feature
  worktree from the current remote base:

  ```bash
  git fetch origin
  git worktree add ../agent-lcars-<task> -b <branch> origin/main
  cd ../agent-lcars-<task>
  ./tools/setup-worktree.sh
  ```

  Apart from fetching, creating a worktree, and the fast-forward-only sync
  of its `main` described below, only read-only inspection is allowed in
  the primary checkout. Never switch the primary checkout to a feature
  branch, and never use `--no-verify` to bypass commit or push hooks — the
  hooks reject commits and pushes from `main` and from the primary checkout
  as a second line of defense.

  An explicitly dispatched LCARS run is the exception: its fresh clone is
  disposable, so it skips the fetch, primary sync and worktree cleanup. Its
  setup script runs only in a linked worktree, so before editing or installing
  create one linked worktree from it
  (`git worktree add ../agent-lcars-<task> -b <branch>`), run
  `./tools/setup-worktree.sh` there and work in it, as
  [agent-protocol §9](../../../agents/shared/skills/agent-protocol/reference/agent-protocol.md#9-headless-synchronous-rule)
  describes.

  After merging, clean up and then sync the primary checkout with
  `repo-sync-primary <primary>`, as the shared
  [worktree-hygiene sync procedure](https://github.com/jlapenna/repo-tools/blob/main/plugins/repo-tools/skills/worktree-hygiene/SKILL.md#syncing-the-primary-checkout-after-a-merge)
  describes; that procedure owns the release check and what each output line
  means. Other sessions and uncommitted edits there do not block the sync.
  Never do its work by hand with `git stash`, `git reset` or `git pull`. The
  files in a primary are not proof of what `main` holds; read the commit
  (`git show origin/main:<path>`) or work in a fresh worktree.

  **Clean up your own task checkout before reporting completion**, including
  when the task ends unmerged, through the
  [PR cleanup procedure](references/pr.md#clean-up-the-checkout). Your own cwd
  is a condition to fix, not a reason to keep the checkout. Preserve foreign
  owners and every real refusal.

- **Push early — the heavy gate runs on CI, not your workstation.** The
  pre-push hook runs the fast layer (`format:check`, affected
  `lint`/`typecheck`). Push once it passes; CI's required `Verify` job runs the
  full test, typecheck and build gate. **No push builds locally**, including an
  `apps/console` one: CI's Console job builds `@agent-lcars/console:bundle` and
  runs `tools/console-standalone-smoke.sh` on it. **Local E2E
  (`tools/e2e-local.sh`) is optional**; CI runs the required E2E check. Run any
  of these yourself only to reproduce a failure or check a risky server/client
  boundary change. See
  [references/verify.md](references/verify.md#ci-delegation).

- **New features go into the spec first.** Before implementing a feature or
  contract change, update its owning canonical document, in an earlier commit of
  the same PR or an earlier PR. Find the owner in
  [`docs/README.md`](../../../docs/README.md); for the Console it is
  [`docs/console-information-architecture.md`](../../../docs/console-information-architecture.md)
  and the [design prototype](../../../design/README.md), and for ownership or
  boundary changes the component `README.md` or
  [`ARCHITECTURE.md`](../../../ARCHITECTURE.md). Add and index a new document
  only for a new domain. State the contract (routes, schemas, flags, metrics,
  credentials or invariants) and make the spec match the final code: a reviewer
  blocks a PR without it. Pure bug fixes, refactors and dependency updates that
  change no documented contract are exempt.

- **Never commit credentials.** Runtime secrets belong in GCP Secret
  Manager and the host writer credential belongs in the encrypted homelab
  secret store. Terraform owns secret _containers_ here, never secret
  _values_. The user's requested task authorizes the Terraform operations
  needed to complete it; do not require a second maintainer approval. Inspect
  the plan, keep its changes within the requested scope, and follow the owning
  executor workflow. Never put a real secret value in a file Terraform touches.

- **Use the owning deployment workflow.** The
  normal deployment path is `.github/workflows/deploy-console.yml` — it fires
  automatically off a green `CI` run on `main`. Complete deployment when the
  user's requested task requires it, using the owning workflow and its target
  and verification requirements. Do not require another maintainer approval
  or deploy unrelated services.

- **Prefer the application's Firestore code paths.** When the requested task
  requires direct data repair, keep writes within that scope and verify the
  result. Do not require another maintainer approval for necessary task work.

- **Keep this repo independent from the `supersprinklesracing` source
  tree.** No cross-repository source imports or shared build contexts.
  Shared telemetry integration goes through the runner image's build-time
  bake-in of `apps/telemetry-watcher`'s bundle
  (`apps/runner-autoscaler/runner-image/Dockerfile`), not a source-level
  dependency.

- **LCARS ownership and execution mode:** use
  [lcars-usage](../lcars-usage/SKILL.md) before implementing or taking over an
  issue in an enrolled repository. It owns the authoritative owner query,
  interactive handoff and explicit-dispatch boundary; the canonical worker
  protocol owns dispatched claims and cadence. A stale assignee or comment is
  not evidence of a live owner or a free issue.
  - **Filing an issue yourself** requires session attribution, because `gh`
    files it under the maintainer's login. Name the session and its resume
    command, when the CLI supports one, in the body.
  - **Re-check a claimed issue before you finish, not only before you start.**
    A claim does not stop anyone else. Before opening the PR, run
    `gh issue view <N> --json state,stateReason` and
    `gh pr list --state all --search "<N>"`. If it closed under you, do not
    rebase through the conflict: diff against whatever merged and ship only
    what survives.
  - Agents only ever **add** assignees; removing one is a human act.

- **LCARS console visibility**: when the user asks for console session title
  or status updates, use
  [lcars-session-updates](../lcars-session-updates/SKILL.md). Interactive
  progress belongs in the conversation; headless status obligations belong in
  the dispatch protocol.

## Workflows

**Prove functionality with useful work.** During development, prefer real
issues or work items over fabricated work units for end-to-end proof. Follow
[the real-work proof guidance](../../../docs/testing-policy.md#development-proof-uses-real-work)
for selecting work and recording evidence; synthetic regression tests remain
appropriate for focused contracts and failure cases.

Read the reference before starting the corresponding task:

| Workflow                                                            | When to use                                                                                          |
| ------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| [pr.md](references/pr.md)                                           | Creating or updating a Pull Request.                                                                 |
| [verify.md](references/verify.md)                                   | Definition of Done — run before declaring any change complete.                                       |
| [stacked-prs.md](references/stacked-prs.md)                         | Multiple auto-merge-armed PRs racing a moving `main`, or a reviewed stacked chain ready to collapse. |
| [frozen-console-tests.md](references/frozen-console-tests.md)       | Re-running Console tests as evidence at an exact reviewed commit.                                    |
| [control-plane.md](references/control-plane.md)                     | Changing or explaining dispatch, reconciliation, telemetry or auto-merge: the summary.               |
| [control-plane-reference.md](references/control-plane-reference.md) | The same machinery in detail: webhooks, modes, leases, outbox, telemetry, session resume.            |

## Related Skills

Load these when the task enters their domain:

- **[lcars-usage](../lcars-usage/SKILL.md)** — Work ownership and operator
  workflows, including the interactive/dispatched boundary.
- **[agent-protocol](../agent-protocol/SKILL.md)** — complete headless CI
  behavior.
- **[verifying-console-session](../verifying-console-session/SKILL.md)** —
  capture and reuse a real authenticated LCARS browser session for approved
  production UI verification when hermetic E2E cannot prove the live auth or
  deployment path.
