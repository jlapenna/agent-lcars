# Work workflows

A workflow is a durable parent for a bounded directed acyclic graph of native
Work. A skill or operator supplies the plan. LCARS evaluates the declared
conditions without a coordinator process or model call. Each admitted child
uses ordinary Work, provider capacity, leases, protected delivery and evidence.
A workflow neither grants access nor overrides branch protection.

## Choosing a workflow

Claude Code has its own feature called workflows. The two nest: a step here can
be one agent run, and a [Claude Code workflow
job](repository-jobs.md#claude-code-workflow-jobs) splits one run into
subagents.

| Need                                                         | Use                                                                   |
| ------------------------------------------------------------ | --------------------------------------------------------------------- |
| Several pull requests, a merge gate, or more than 80 minutes | LCARS workflow                                                        |
| Different harnesses or repositories, or provider fallback    | LCARS workflow                                                        |
| A step a person may answer, or that must survive a lost pod  | LCARS workflow                                                        |
| Many quick checks combined into one report                   | Claude Code workflow job                                              |
| One line of work                                             | An ordinary [prompt job](repository-jobs.md) or native Work, no graph |

In this document and the Console, "workflow" alone means the LCARS kind.

## Authoring

Use the signed-in Work › Workflows page or
`lcars work workflow create <ULID> plan.json`. Keep the same id on retries.
Use `lcars work workflow list`, `lcars work workflow get <ULID>` and
`lcars work workflow cancel <ULID>` to inspect or stop it.

```json
{
  "title": "Check a split release",
  "parallelism": 2,
  "timeoutMinutes": 240,
  "steps": [
    { "key": "api", "workId": "01JC0000000000000000000001" },
    { "key": "ui", "workId": "01JC0000000000000000000002" },
    {
      "key": "verify",
      "needs": ["api", "ui"],
      "when": "merged",
      "spec": {
        "title": "Check integration",
        "description": "Compare both landed changes against the release criteria and report gaps.",
        "target": { "repo": "jlapenna/agent-lcars" },
        "pipeline": "codex",
        "deliverable": "report"
      }
    }
  ]
}
```

Each step either creates work from a native Work spec or observes an existing
native coding item owned by the creator. Observations are roots. Never take
ownership of linked items or implicitly cancel them. Step keys are unique,
lowercase, start with a letter and contain at most 48 letters, digits or hyphens.
Order is a scheduling tie-breaker. Reject missing, repeated and cyclic dependencies,
duplicate linked ids, unknown fields and invalid combinations. A plan has 1–24
steps, at most 128 KiB serialized, parallelism 1–8 (default 2), and a 1–10080
minute deadline (default 1440). Limits bound transaction size and work per pass.
The immutable parent id identifies one plan. Replanning uses a new id and can
link existing results.

## Named agent steps

A step may instead name an agent and provide its prompt. This creates a
report step with the same dependency and cancellation rules.

```json
{
  "key": "plan",
  "agent": "planner",
  "prompt": {
    "repo": "jlapenna/agent-lcars",
    "title": "Plan the migration",
    "description": "Propose milestones and acceptance checks."
  }
}
```

Use exactly one of a native spec, a linked id or the agent/prompt pair.
The five fixed agents use their own coding pipelines. Custom agents follow
[named execution targets](repository-agents.md#named-execution-targets).
An unavailable target blocks release. The existing report size, safety and
same-repository restrictions apply to agent steps too.

## Reviewing a proposal

In Work → Workflows, consult the available agents and GitHub labels, then
review a planner report. The version 1 proposal contains a title, assumptions,
questions and 1–24 tasks. Each task supplies a key, title, description,
acceptance checks, `needs` and a suggested agent. Unknown fields, missing or
cyclic dependencies and oversized plans cannot start. The controller reviews
assumptions and questions, edits tasks, removes steps or changes assignments
and checks the graph. Each task starts as a report. Implementation requires
an explicit choice of coding work. The controller selects the repository.
Custom agents can still use their configured tools. Check their displayed
credential profile and runtime before approving. Only explicit approval
submits the reviewed plan through ordinary workflow
creation. Viewing, editing and importing have no execution effects.

### Saving and approving a proposal

**Save draft** keeps the target repository, task edits, assignments and
dependencies for the signed-in Work operator. Find saved drafts under
**Agents and proposals** or reopen the same planner report. Each controller
has one draft per planner run or normalized pasted report. A new planner
round is independent. Reopening clears implementation permissions. Saving
does not create Work. Stale edits cannot overwrite a newer revision.

**Approve and start** saves the reviewed version, checks current permissions
and the graph again, and atomically records the winning workflow with its
initial steps. Repeating approval returns that workflow. Concurrent edits
and conflicting approvals cannot start a second copy. Approved drafts are
read-only. Workflow details link to the original planner Work and, for a
signed GitHub issue request, its issue. Derive these links from stored Work
and the report run. Never accept issue links or approval from proposal JSON.
A pasted report has no verified origin. Drafts are private Console state and
do not extend the public workflow creation API.

## Reading the graph

Choose **Work → Workflows** to explore the example or open an existing plan.
Select a step to trace arrows to its immediate neighbors. Read from top to
bottom. Steps side by side can proceed independently once their own conditions
are satisfied, subject to the concurrency limit. A merge gate can still wait
after the agent exits. Open the linked Work item to inspect its run.

**New workflow** previews valid JSON before submission. Editing or selecting
a step in the preview never starts work. The split release example shows
sample outcomes and has no live Work or billing records.

In **Work → Jobs → Overview**, expand **Scheduled workflow** to inspect the
steps and gates before a scheduled audit runs. The graph uses the catalog
definition. The scheduler binds it to the actual inventory and revision at run
time. Frontend scans show a one-area example since validated findings determine
which repairs run. A clean scan can produce no workflow. **Run now** runs only
the source job. Use **Latest run** for actual follow-up evidence.

## Inspecting agent progress

Workflow delivery and acceptance are independent of agent plan progress.
For admins, summarize the latest root session per distinct current run, without
counting retries or delegated sessions twice. Indicate missing telemetry.
Use the selected node to explore the latest three attempts of native Work,
including delegated sessions recorded against the same exact run. Compare
adjacent recorded root plans when available. The inspector is read-only and
never changes scheduling, dependencies, acceptance or the delivery verdict.

## Outcomes and execution

- `needs` defaults to empty. All predecessors must succeed for `when: success`
  (default). `merged` additionally requires a complete protected delivery with
  merge commit bound to each exact run. A report or an open PR never qualifies.
  `settled` waits for all results including failures, skips and cancellations.
  `failure` waits for all and requires at least one failed, canceled
  or blocked prerequisite.
  Ineligible steps are skipped. A parked child waits for input and stays visible.
  A failed branch fails the parent even when its diagnostic follow-up succeeds.
  A missing required merge blocks that branch and fails the parent.
- Each released step carries dependency ids, states, run references and available
  merge commits in its brief. Keep result text out of cross-repository handoffs.
  Observe native Work, including provider fallback and correction, through its
  current run until settled. Freeze the observed result for the plan. A later
  redispatch is separate work. `maxAttempts` (1–3, default 3) bounds native
  attempts per created step across worker loss and claimed pre-provider
  `runner-failed` reports (excluding session-restore failures and closed tasks).
  A post-provider failed task is never blindly replayed.
- Store parents in the orchestrator database beside tasks. Create the child,
  dispatch outbox entry and parent link atomically. Re-evaluate on native state
  events and at maintenance for recovery and deadlines. Concurrent or repeated
  wakes cannot release the same step twice. Count running and parked owned items
  against parallelism. No runner is held by the parent.
- Cancellation and timeout stop new admissions and cancel unfinished owned work
  through native cancellation semantics. Pending credential operations defer
  cancellation until safe. They never undo a merge or external side effect.
  Current creator grants and repository admission are checked on release. On lost
  authority freeze new starts and surface the reason. Use normal child outcome,
  outbox and queue metrics and log reconciliation errors through the Console.

## Scheduled frontend repairs

A [scheduled frontend scan](repository-jobs.md#scheduled-frontend-follow-up)
can create a scheduler-owned parent. Maintenance releases background Codex
fixes in the scanned repository, with two concurrent steps and a six-day
deadline. Each fix has a separate read-only remeasurement gated on its
verified merge. A final report waits for every fix and check to settle,
including skipped and failed branches, and links their Work and merge evidence.
Do not infer deployment or a performance gain from a merge or completed report.
The scheduler's live cron and pipeline grants govern step releases. Its
credential has no general workflow API access. Unbound Work operators with
Goose and Codex can see and cancel these scheduled parents.

## API and operator access

The Work API exposes PUT and GET `/workflows/{id}`, GET `/workflows` and
POST `/workflows/{id}/cancel`. PUT accepts `{ "plan": ... }`. Authenticated
unbound work operators control their own authored workflows. Use the same identity
for creation and inspection. For example, an impersonated CLI service account
and a GitHub browser session can have different workflow lists. Run tokens, repository
OIDC grants and plan data cannot confer this permission. Repeating a PUT with
different normalized input conflicts. The list shows recent parents, and the
individual read includes the plan, per-step status, evidence and child links.
Source of truth for wire fields is the [Work contract](api/work-v1.openapi.json).

## Reusable templates

The CLI's existing create command and New workflow accept a regular plan or a
versioned template. Expansion is deterministic, previewable and local. Submit
the validated plan to the usual PUT endpoint. The stored plan is immutable
even when a later template changes. Templates have the same admission,
idempotency, DAG, size and deadline limits as hand-written plans.

```json
{
  "template": "audit-v1",
  "repo": "jlapenna/agent-lcars",
  "title": "Check canonical docs",
  "checks": [
    {
      "key": "work",
      "description": "Compare the Work README against its API."
    },
    {
      "key": "console",
      "description": "Check routes against the console guide."
    }
  ],
  "consolidate": "Confirm each discrepancy. Open one docs-only PR or return a no-op.",
  "verify": "Check the merged docs or independently confirm the no-op.",
  "report": "List findings, verified changes and gaps."
}
```

- `audit-v1` runs independent read-only checks, then one implementation
  step with all their reports. Verify only after a protected merge or explicit
  successful no-op (`when: delivered`). Verification receives the original
  scope and evidence. With `includeReports`, direct read-only report inputs
  must succeed and provide evidence while the delivery condition applies
  to the remaining prerequisites. Require at least one delivery prerequisite.
  A final report waits for all outcomes.
- `repairs-v1` takes the same input without `consolidate`. Each check describes
  an independent fix with a separate merge-gated verification. Both templates
  create background Codex work, at most two concurrent steps for six days.
  Use 1–10 unique check keys of at most 32 characters. Domain guidance stays
  in the calling skill or job definition.
- `includeReports: true` requests bounded untrusted evidence from direct
  report predecessors. Require created steps in the same repository.
  Never forward linked work, failed output, secrets or cross-repository text.
  Freeze successful inline reports up to 4000 characters. An unavailable
  or oversized required check report blocks consolidation. Withhold recognizable credentials. The settled summary
  can still run with explicit gaps. Full output remains on the child.
- On a selected workflow, distinguish completion, protected PRs, explicit
  no-ops, failed or blocked steps and reported verification evidence. Display
  reported findings and improvements only with explicit evidence, never by
  inferring an improvement from a completed run. Show elapsed time and
  the cost of observed step runs when available. Deduplicate sessions,
  separate reported and estimated amounts and flag missing coverage.
  Session totals can include earlier activity. Exclude the originating job.
