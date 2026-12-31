# GitHub label contract

Agent LCARS owns the canonical label manifest for every covered fleet
repository in [`config/github-labels.json`](../config/github-labels.json); its
`repositories` map is the authoritative list, and the
`label-contract-audit.yml` matrix syncs each entry. Labels are GitHub-facing
intent and classification metadata. Agent LCARS Work Tasks/Runs own execution
state; GitHub comments, assignees, and pull-request state remain their
respective artifact facts.

## Shared vocabulary

- `type:*` classifies the work. Prefer one primary type.
- `status:*` records durable workflow state. `status:needs-human` means a
  maintainer must take the next action; `status:blocked` means work cannot
  proceed because of an obstacle the agent cannot resolve on its own. Record
  the concrete obstacle and the external action needed to unblock it.
  Requesting or awaiting review, pending or queued CI (including temporary
  self-hosted runner stalls or capacity waits), and review feedback the agent
  can address are normal delivery work, never reasons to add `status:blocked`
  or `status:needs-human`.
  It is not a general-purpose merge hold. They are not aliases.
  On a pull request either label holds the merge: auto-merge is disarmed
  while the label is present and armed again when the last of them is
  removed. This merge behavior does not authorize adding either label merely
  to prevent a pull request from merging; branch protection enforces review
  and required checks.
  `status:needs-human` also puts the item in the Decision Inbox and in
  Work's Needs you, so use it only when a maintainer must act. Automated
  outcome delivery clears `status:needs-human` only when a later successful
  non-park run resolves the parked lane: a `mode=review` run never clears
  `status:needs-human` (or suppresses a pending park label) while the task has
  an unresolved non-review `park`.
  `status:ledger` marks an anchor kept open on purpose as a durable ledger or
  dashboard (an E2E failure ledger, an observation log); it is never a work
  item, so no surface counts it as pending or stale.
- `merge:*` identifies a pull request blocked by stale GitHub base data or
  a missing workflow permission on the merge App.
- The five fixed default agents are available in every agent-enabled repository.
  Each default `agent:*` label requests a coding executor. On an
  issue it implements the change and opens a PR. On a pull request it
  continues work on the branch. Apply one of `agent:claude`,
  `agent:codex`, `agent:opencode`, `agent:agy`, or `agent:pi`. Label-triggered admission checks the
  complete delivered anchor label set and refuses multiple choices with
  `routing-label-conflict`, the namespace, sorted conflicting labels, and
  explicit maintainer resolution guidance. Immutable Work admission remains
  a second fence; neither gate self-heals intent by rewriting labels.
- A custom `agent:<name>` label requests a [repository agent report](repository-agents.md#github-issue-agent-profiles)
  on an open issue. The watched repository's `issueProfiles` map
  binds the label to one of its own `.lcars/agents/` definitions. Only
  `jlapenna/agent-lcars` declares `agent:planner` initially.
  Repositories can add names but cannot replace a default. An issue with
  multiple `agent:*` labels blocks dispatch for every choice. A custom
  agent cannot use `agent-option:cross-repo`.
  While a custom agent label is present, automatic GitHub bug triage must
  neither start nor publish a pending result that could request coding.
  Custom agent labels have no effect on pull requests or tagged replies.
- `review:*` and `review` / `/review` (pull requests only; declared fleet-wide
  since #1312 -- #567 introduced it on Agent LCARS alone, while the native
  verifier's `MODE=review` support was already fleet-wide) ask an agent to
  leave a review on the diff instead of taking it over -- no commits pushed.
  Same one-choice-within-its-own-namespace contract as `agent:*`, evaluated
  independently: a PR may carry an `agent:*` label, a `review:*` (or `review`)
  label, both, or neither, and each drives its own dispatch mode when applied.
  During a [review pause](code-review-qualification.md#emergency-code-review-stop),
  only an eligible operator label can request a review when manual labels
  are enabled. The `/review` comment command cannot use that exception.
  With automatic reviews enabled, ready pull requests (`opened` or `reopened` with `draft: false`,
  `ready_for_review`, and every `synchronize` push), the unified `review`
  label, the `/review` PR comment command, and `review:*` labels all route
  through unified cross-model review selection (`pr-review-routing.ts`). Each
  author's PR is reviewed by the other hosted models first, then OpenCode (the
  local model), and by its own model only as the last quota fallback: Codex
  PRs by Claude, `agy`, OpenCode, then Codex; Claude PRs by Codex, `agy`,
  OpenCode, then Claude; Antigravity PRs by Claude, Codex, OpenCode, then
  `agy`; OpenCode PRs by Claude, Codex, `agy`, then OpenCode; and PRs with
  no identifiable model by Claude, Codex, `agy`, then OpenCode. A same-model
  `review:<pipeline>` label on an agent-authored PR is redirected to the
  opposite model so an agent never reviews its own PR first.
- `agent-option:*` modifies an agent run without selecting the executor.
  `agent-option:cross-repo` (#1993) grants the run one GitHub token per
  fleet owner (every owner among the watched-repositories configuration),
  instead of only a token scoped to the anchor's own repository, so a run
  can read any other watched repository through `git` or `gh` -- a single
  GitHub App installation token can never span two owners, so this is one
  token per owner, not one token for the whole fleet. The label must be on
  the anchor at dispatch time: add it before (or together with) the
  triggering `agent:*`/`review:*` label, or redispatch after adding it --
  it is read once, at admission, never retroactively.
- `intake:*` and `bot:*` record provenance, not execution state.
- `automation:*` and `ci:*` are explicit workflow controls, and the one
  namespace an agent does not self-serve. They exist to make a run broader,
  more expensive, or more privileged than the repository's default -- a
  full-fleet E2E lane, a job permitted to commit generated files -- so an
  agent applies one only when a maintainer asks for it by name, never as its
  own verification choice. Sprinkles measured the cost of the other reading
  (supersprinklesracing/sprinkles#5244): one `ci:run-e2e` applied at
  `gh pr create` time bypassed affected-project selection, saturated the
  shared self-hosted runner fleet, and left that PR and unrelated ones
  blocked for six hours. A repository that declares a `ci:*` label inherits
  this rule; it does not need to rediscover it. The sole standing exception is
  `ci:run-functional-e2e` in a repository whose profile declares it and whose
  trusted instructions explicitly authorize it while the ordinary functional
  lane is paused. Sprinkles is the current consumer: its `e2e.yml` keeps
  affected-project selection and runs the functional lane only. The broader
  `ci:run-e2e` control still requires a maintainer's explicit per-use approval.
- `app:*` scopes work to a product or deployable application.
- `planning` marks an issue or pull request containing substantial planning,
  design, or proposal material. It has no workflow behavior, so the same
  marker can be used by future Agent LCARS integrations.

## Repository profiles

Each manifest entry follows one of four profiles:

- **Standard** (Homelab, Repo Tools and most member repositories): the shared families
  below and no `automation:*`, `ci:*`, or `app:*` labels. Repo Tools also retains
  its existing GitHub issue labels.
- **Agent LCARS**: Standard plus its own `app:*` labels and `agent:planner`.
- **Sprinkles**: Standard plus its automation/CI controls and `app:*` labels.
- **Empty**: an entry with no declared labels and empty
  `migrations`/`remove` lists (currently `dev` and `fleet-runtime`), so the sync changes nothing there.

| Family            | Standard                                                          | Agent LCARS                           | Sprinkles                                                         |
| ----------------- | ----------------------------------------------------------------- | ------------------------------------- | ----------------------------------------------------------------- |
| `type:*`          | All canonical types                                               | All canonical types                   | All canonical types                                               |
| `status:*`        | Ready, blocked, needs-human, post-deploy, ledger                  | Same as Standard                      | Same as Standard                                                  |
| `merge:*`         | `merge:stale-base-detected`, `merge:workflow-permission-required` | Same as Standard                      | Same as Standard                                                  |
| `agent:*`         | Claude, Codex, OpenCode, Antigravity, Pi                          | Standard plus Planner                 | Same as Standard                                                  |
| `review:*`        | `review`; Claude, Codex, OpenCode, Antigravity, Pi                | Same as Standard                      | Same as Standard                                                  |
| `agent-option:*`  | Cross-repo                                                        | Cross-repo                            | Cross-repo                                                        |
| Intake/provenance | Quick task, Renovate                                              | Quick task, Renovate                  | Quick task, Renovate                                              |
| Automation/CI     | None                                                              | None                                  | Heal, unstick PRs, visual refresh, functional/full E2E, snapshots |
| Apps              | None                                                              | Console, telemetry, runner autoscaler | Sprinkles, OneCake, Primes                                        |
| Planning          | `planning`                                                        | `planning`                            | `planning`                                                        |

Repository profiles deliberately share names without requiring every
repository to install every label. Every watched repository uses the same
canonical Claude, Codex, OpenCode, Antigravity, and Pi integrations unless it explicitly opts
out with `agents: false`. The admitted Work pipeline remains historical intent. An authorized sole
built-in `agent:*` replacement requests a fresh execution-provider handoff through the
controller; the console does not rewrite historical provider facts.

## State boundaries

### Resolving ambiguous routing intent

Only an authorized maintainer resolves routing choices: inspect existing Work
and live ownership, explicitly remove the extra labels in the affected
namespace, then reapply the retained choice if another request is intended.
The other namespace is independent: one `agent:*` plus one `review:*` is not
a label conflict, although both still share the anchor's busy and immutable
Work gates. A conflict in the other namespace does not block an otherwise
unambiguous trigger.

Once Work exists, its admitted specification stays immutable. Its title and
description are copies of the anchor's GitHub text, so a later webhook delivery
or unstick-runbook dispatch whose only difference is an edited title or body is
still admitted: the stored
Work keeps its original text, and the run's issue snapshot carries the edit.
Any other change, such as pipeline, priority or target, is refused with
`work-spec-mismatch`. An administrator
(from the existing Console administrator allowlist) may replace the sole
built-in `agent:*` label to request a different execution provider. The signed delivery
must carry a source timestamp newer than the last admitted/refused label
request; equal or older source clocks fail closed. Missing source evidence
cannot authorize a handoff. Review-label requests retain immutable admission.
Future replies and retries use the last accepted label generation’s pipeline.
Historical or fallback executions do not change that routing intent.

Only an unclaimed queued attempt can be atomically canceled and replaced. Its
provider and history remain intact; the successor uses the requested provider.
Claimed/running attempts refuse handoff until settlement. Terminal claimed
attempts retain the fence while an unresolved credential authority/operation
exists; that requires credential cleanup. A settled attempt without it may
start a successor despite its historical `queue.state == 'claimed'`.
Claimed-Run inventory is bounded and overflow refuses admission.
Parked/terminal tasks with no retained owner may start a fresh provider attempt.
A delayed label cannot replace a newer reply, retry or other non-label generation;
it records `run-newer-than-label` and requires a new label application.
Refused requests are recorded, never silently deferred: reapply the intended
label after the gates pass. Task history shows requested/effective providers
and refusal. No outcome removes unrelated labels or monotonic bot assignment.

The gate uses the complete snapshot in the signed GitHub delivery, not a
later GitHub API read. Missing snapshots (`routing-labels-unavailable`) and
snapshots without the applied choice (`routing-label-snapshot-mismatch`) also
fail closed. These permanent refusals return HTTP 200 from webhook processing
so Cloud Tasks does not retry unresolved human intent. Projection refresh
failures still retry. Delivery replay cannot create work from an ambiguous
snapshot; overlapping earlier single-choice snapshots remain fenced by the
transactional source-order, immutable Work and queue-claim fences. Explicit console/API and tagged
reply requests retain their own authorization and immutable Work gates;
they are not label-triggered admission.

### Ownership and execution

- Assignees express ownership.
- `status:needs-human` is cleared by the authorized hand-back path, not inferred
  from the newest comment author or from passing CI. Clearing it on a pull
  request whose last non-review run parked releases that run's park hold so
  auto-merge re-arming, conflict/feedback remediation, and missing-review
  recovery resume.
- Every `status:*` label admits its anchor to the console, and each one has a
  home there: `status:needs-human` and `status:ready-for-agent` are Decision
  Inbox reasons; `status:post-deploy-action` and `status:blocked` are waits,
  listed in the Bridge's Post-Deploy Actions and Blocked sections and never in
  the Inbox on their own (a blocked item that also needs a human is still a
  decision, and reads as one with a Blocked badge).
- The fleet's assignee (`agent-lcars-bot`) is a monotonic marker: dispatch adds
  it and only a human removes it, so it outlives every hand-back. Work's
  Claimed, idle section therefore reports a claim as stale only when the
  fleet is the _sole_ idle owner: no human assignee, no `status:needs-human` (that is the
  hand-back itself, and the Inbox's), no `status:blocked`, no `status:ledger`,
  and not the Renovate-maintained Dependency Dashboard (`bot:renovate`). A
  human never has to unassign the bot to make the console read correctly.
- A `<!-- agent-lcars:observe-until <ISO-8601 UTC instant> -->` marker (e.g.
  `<!-- agent-lcars:observe-until YYYY-MM-DDTHH:MM:SSZ -->`) in an anchor's
  body or a comment says the anchor is legitimately idle while it waits on a
  scheduled event - a systemd timer, a future check-in - rather than
  because nobody has looked at it. While that instant is still in the
  future, Work's Claimed, idle section reports the claim as "Observing until
  `<date>`" instead of a stale reason. A `status:needs-human` item with a future marker
  also stays out of the decision inbox, its count, and notifications until
  that instant. Keep the item open and its human-needed label in place so it
  returns automatically. Invalid or elapsed dates never defer a decision;
  independent failures and review requests still surface immediately. A due
  hand-back starts its decision wait at the scheduled instant or a newer
  recorded attention start, so deferral does not create an overdue decision.
- Agent LCARS Work Tasks/Runs express queued/running/completed execution
  state. GitHub Actions may report repository automation, but is not an agent
  lifecycle authority.
- GitHub's mergeability is authoritative. Sprinkles does not mirror conflicts
  into a durable `conflicting` label.
- Sprinkles auto-heal attempt counts live in one workflow-owned ledger comment,
  not in `heal:1` or `heal:2` labels.
- Sprinkles post-deploy work is correlated by a structured PR marker and a
  native child issue, not title or free-prose parsing.

## Tagged replies resume a parked session

An explicit `@claude`/`@agent`/`/codex`/`/oc`/`/opencode`/`/agy`/`/antigravity`/`/pi`
trigger is required for any GitHub comment to dispatch anything -- an ordinary
comment with no trigger word does nothing, on any repository, on any anchor,
parked or not (#1788).

Session continuity did not go away with that gate: when a **tagged**
comment lands on an issue or pull request whose latest run **parked** (or
finished normally), it resumes that agent's session with the comment as
its next turn instead of starting fresh -- see
`apps/console/src/lib/tagged-reply-resume.ts`. The outcome comment on a
parked run carries the agent's own question when the runner reported one,
so the thread shows what to answer before the maintainer replies. A tagged
comment while a run is still live reaches that run when it is driven and can
take a message (see [Provider drive](lifecycle/provider-drive.md#provider-drive));
otherwise it is refused as busy, like any other trigger. A tagged comment on an anchor with no task yet still starts
work normally -- that is how work is started by comment in the first
place, and this resume path never gets in front of it.

The author gate is unchanged: only an `OWNER` or `MEMBER` comment
triggers anything, never a `Bot` comment -- load-bearing here specifically,
since the agent's own park comment is posted by a bot, so it can never
answer itself.

## Synchronization

Run the audit from Agent LCARS:

```bash
pnpm check:labels
```

Reconciliation is intentionally staged:

```bash
node tools/sync-github-labels.mjs --apply
node tools/sync-github-labels.mjs --migrate
node tools/sync-github-labels.mjs --prune
pnpm check:labels
```

`--apply` only creates labels and fixes metadata. `--migrate` relabels open
issues and pull requests according to the manifest. `--prune` deletes only
labels on a repository's `migrations`/`remove` lists — a live label that is
simply undeclared is left alone.

The daily `label-contract-audit.yml` job runs the full
`--apply --migrate --prune` sync per repository: bot-minted legacy labels
(Renovate re-creates defaults like `dependencies`, `javascript`, and `go` on
its own pull requests) self-heal instead of flapping the job red every day.
Because of that, every live label in a covered repository must either be
declared in the manifest or consciously listed for removal — an undeclared
label is invisible to the sync in both directions.
