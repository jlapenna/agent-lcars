# Agent dispatch: operational ownership

Use this document to identify the owning system when an agent dispatch fails.
It describes the current orchestrator; historical dispatch implementations are
available through Git history.

## Contents

Each part has its own file, so changes to different parts do not collide. Read
only the part you need, and add new material to the part that owns it.

| Part                                                        | Covers                                                               | Sections                                                                                                                                                        |
| ----------------------------------------------------------- | -------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [Dispatch](lifecycle/dispatch.md)                           | How Work is admitted, starts, and is handed between providers        | Dispatch contract, Pi coding agent, Session reuse on issue follow-ups, Authorized label provider handoff, Worker startup acknowledgement, Workflow dependencies |
| [Provider fallback](lifecycle/provider-fallback.md)         | When a run moves to another provider, and what quota evidence allows | Explicit provider fallback                                                                                                                                      |
| [Acknowledgement and maintenance](lifecycle/maintenance.md) | What the Console acknowledges, retries and reconciles                | Console acknowledgement and maintenance                                                                                                                         |
| [Events](lifecycle/events.md)                               | Events agents subscribe to, their sources and delivery               | Work state events, GitHub agent events, Host delivery outcomes, Event-resume for dispatched Work, Hook event sources, Outline event delivery                    |
| [Session attention](lifecycle/session-attention.md)         | Local sessions blocked on a person                                   | Session attention                                                                                                                                               |
| [Operator messages](lifecycle/operator-messages.md)         | Messages from the Console to a local session                         | Operator messages to local sessions                                                                                                                             |
| [Handoff](lifecycle/handoff.md)                             | Moving work between a local session and the fleet                    | Local and fleet handoff                                                                                                                                         |
| [Provider drive](lifecycle/provider-drive.md)               | Driven runs: modes, rounds, control stream, steering and cancel      | Provider drive                                                                                                                                                  |
| [Placement and execution](lifecycle/placement.md)           | Per-run placement records and startup clocks                         | Per-run placement and execution observations                                                                                                                    |
| [Ready delivery](lifecycle/ready-delivery.md)               | Ready pull requests, remediation and merging                         | Ready deliverable ownership                                                                                                                                     |
| [Acceptance evidence](lifecycle/acceptance-evidence.md)     | What proves a Work item done                                         | Acceptance evidence                                                                                                                                             |

## Ownership

| System          | Owns                                                                          | Source                                                           |
| --------------- | ----------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| Orchestrator    | Per-task admission, leases, dispatch/outcome outbox, and reconciliation.      | `libs/orchestrator/`, `apps/console/src/lib/orchestrator-*.ts`   |
| Runner platform | Direct-runner launch capacity, host readiness preflight, and loss recovery.   | `apps/runner-autoscaler/`; live configuration belongs to Homelab |
| Worker runtime  | Bootstrap, agent invocation, credential separation, and deliverable evidence. | QueueExecutor direct-runner image and native runtime helpers     |

## Code map

| Need                                                | Source                                                                           |
| --------------------------------------------------- | -------------------------------------------------------------------------------- |
| Task/run schemas and invariants                     | `libs/orchestrator/src/model.ts`                                                 |
| Admission, renewal, reporting, cancellation, expiry | `libs/orchestrator/src/decide.ts`                                                |
| Atomic store integration                            | `libs/orchestrator/src/orchestrator.ts` and `store.ts`                           |
| Webhook interpretation                              | `apps/console/src/lib/orchestrator-ingest.ts`                                    |
| Queue dispatch and outcome comments                 | `apps/console/src/lib/orchestrator-dispatch.ts`                                  |
| Console dependencies and routes                     | `apps/console/src/lib/orchestrator-runtime.ts`, `apps/console/src/app/api/work/` |
| Provider execution                                  | Console QueueExecutor and the direct-runner image                                |
| Bootstrap and deliverable evidence                  | Native runtime helpers and direct-runner                                         |

## Diagnose by symptom

| Symptom                                                   | Owner                  | First check                                                          |
| --------------------------------------------------------- | ---------------------- | -------------------------------------------------------------------- |
| Correct `agent:*` label; no dispatch or admission record  | Orchestrator admission | GitHub App delivery history, then webhook route and Cloud Tasks logs |
| Webhook acknowledgement followed by a queued 4xx/5xx      | Orchestrator admission | App Hosting logs for HMAC, payload interpretation, or store failure  |
| Worker is not claimed                                     | Runner platform        | QueueExecutor health and direct-runner placement                     |
| Failure before the agent step                             | Worker bootstrap       | Direct-runner logs before the provider invocation                    |
| Provider, model, or agent failure                         | Worker runtime         | Agent-step log                                                       |
| Agent exits zero without deliverable evidence             | Worker runtime         | Native verifier log and the expected attempt marker                  |
| Failed worker has no outcome comment                      | Completion path        | Direct-runner completion logs, then Work API logs                    |
| Completion reports success but no outcome comment appears | Outbox drain           | Pending/failed outbox entries from completion or reconcile response  |
| Subscribed session never hears of a Work state change     | Outbox drain           | `agent-event` outbox gauges and drain failure logs for the entry     |
| Subscribed session never hears of a GitHub event          | GitHub agent events    | `GitHub agent events processed` logs for the delivery id             |
| Waiting Work never resumes after its event                | Event-resume           | Router `removed event subscription` warnings, `event-resume` gauges  |
| Task is silent or appears stuck                           | Reconciliation         | QueueExecutor `maintenance tick` logs and the tick response          |
| Console Retry fails                                       | GitHub Work admission  | `github-work-admission.ts` and `backend-actions.ts` mutation         |

## Runner platform boundary

Every GitHub Actions runner lane runs on Actions Runner Controller (k3s,
homelab#1623); `apps/runner-autoscaler`'s own GitHub scale-set runner
management was retired in that issue's Phase 3. What remains:

- `agent-lcars` owns the LCARS QueueExecutor's provider configuration and
  direct-runner image (not a GitHub-registered runner).
- Homelab owns the queue's Kubernetes deployment (`orchestrator.yml`'s
  `kubernetes` stanza: namespace, RBAC, node labels, Secret values, and
  sizing), credentials, and the running queue-executor process, plus the
  separate ARC `AutoscalingRunnerSet` configuration for GitHub Actions runner
  lanes. Kubernetes Jobs are the queue executor's only backend.
- A Homelab configuration change requires a queue-executor restart; an Agent
  LCARS change cannot provision missing capacity.

## Worker runtime boundary

- QueueExecutor direct-runner receives the admitted run identity; it does not
  re-admit the task.
- The agent does not receive `github.token`. It receives its own App token and
  separate telemetry credentials.
- Deliverable evidence is a post-agent gate, not an orchestrator judgement.

See [Deployment boundary](deployment-boundary.md) for credential and
runner-variable ownership.

## Related documentation

| Topic                     | Document                                                        |
| ------------------------- | --------------------------------------------------------------- |
| Orchestrator design       | [`libs/orchestrator/README.md`](../libs/orchestrator/README.md) |
| Agent label vocabulary    | [GitHub label contract](github-label-contract.md)               |
| Fleet-consumable actions  | [Published actions](published-actions.md)                       |
| Variables and credentials | [Deployment boundary](deployment-boundary.md)                   |
