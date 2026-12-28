# Agent LCARS control-plane notes

Situational facts for developers changing `jlapenna/agent-lcars` dispatch,
reconciliation, telemetry, or auto-merge machinery. This is not a dispatched
worker protocol and must not be passed as a reusable lane's `protocol-note`.
Fleet worker behavior, identity, provider handoffs, and dispatch-mode
deliverables live once in the shared `agent-protocol` skill.

## Console dependency on protocol vocabulary

`apps/console` consumes the exact `status:needs-human` and attempt-marker
vocabulary emitted by workers. Session recovery
is native/archive-only operator recovery from session records; it does not
consume worker takeover commands. Change those values only in the shared
protocol and corresponding console contract tests, never in repository-local
doctrine copy.

## Dispatch and reconciliation

The hosted orchestrator is the admission authority. It uses a per-task mutex,
lease-based loss recovery, and a bounded number of automatic retries before
parking. There is no ledger comment or shared state a worker should repair.
The exact webhook, mode, lease, outbox, and provider telemetry behavior is in
[control-plane-reference.md](control-plane-reference.md).

## Auto-merge

`.github/workflows/agent-automerge.yml` is a thin caller of the published fleet
workflow. Bot identities come from the repository's `AGENT_BOT_LOGINS` variable;
add a new pipeline's login there rather than forking the workflow logic.
Workers arm squash auto-merge directly as part of the headless handoff. The
workflow also arms every non-draft, unparked, same-repository PR into the
default branch, other than a dependency bot's, when it opens or becomes ready, whoever opened it; the
ruleset's approval, thread resolution and required checks gate the merge. It
repeats that arm on PR check success, push to main and a daily backstop, so a
missed or unavailable Actions event cannot strand a PR. Fleet callers must explicitly
enable App mode and supply its credential; false or omitted mode fails before
mutation. Repository-scoped Agent LCARS App tokens preserve the normal
main-branch push chain, linked-issue closure and repository branch deletion.
The App private key crosses only a `pull_request_target` trusted-base workflow;
that workflow must never check out or execute PR-head content.
Adding a park label (`status:needs-human` or `status:blocked`) disarms a PR,
whoever armed it. The sweep repeats that only
for PRs it would otherwise arm, so it skips drafts, other base branches, forks
and dependency bots' PRs.

## Repository development boundaries

Worktree, verification, deployment, Terraform, Firestore, credential, and
cross-repository source-independence rules live in
[agent-lcars-dev](../SKILL.md). They are development policy,
not a second headless-agent behavior contract.
