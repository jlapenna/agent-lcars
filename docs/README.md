# Agent LCARS documentation map

Use this index to retrieve the smallest current contract for a task.
[`../AGENTS.md`](../AGENTS.md) routes agent work and
[`../ARCHITECTURE.md`](../ARCHITECTURE.md) maps system ownership.

## System and operations

See [Work questions and Slack threads](work-interactions.md) for the shared agent, Console and Slack interaction contract.

[Work workflows](workflows.md) governs dependent native Work, conditions and cancellation.

| Need                                                                   | Canonical document                                             |
| ---------------------------------------------------------------------- | -------------------------------------------------------------- |
| Human-needed handoff summaries and LLM configuration                   | [`human-needed-summaries.md`](human-needed-summaries.md)       |
| Dispatch ownership and failure routing                                 | [`lifecycle-systems.md`](lifecycle-systems.md)                 |
| Application/deployment/Homelab boundary                                | [`deployment-boundary.md`](deployment-boundary.md)             |
| Event subscription URIs and exact self-exclusion                       | [Event subscriptions](event-subscriptions.md)                  |
| Artifact pass-through interface, plugin contract, and harness hooks    | [`artifacts.md`](artifacts.md)                                 |
| Console views and Inbox HTTP API                                       | [`console-api.md`](console-api.md)                             |
| Work API access and parked-item cleanup                                | [`../OPERATIONS.md`](../OPERATIONS.md)                         |
| Product lifecycle measurement, provider-process event, and SLO handoff | [`product-lifecycle-metrics.md`](product-lifecycle-metrics.md) |
| Published actions and reusable workflows                               | [`published-actions.md`](published-actions.md)                 |
| CI control flags                                                       | [`ci-control-flags.md`](ci-control-flags.md)                   |
| Runner image publication                                               | [`image-publish-routing.md`](image-publish-routing.md)         |
| Nx remote cache                                                        | [`nx-remote-cache.md`](nx-remote-cache.md)                     |
| Native Work production smoke (maintainer-approved runbook)             | [`native-work-smoke-runbook.md`](native-work-smoke-runbook.md) |
| Tracker-source HTTP API for external clients                           | [`api/tracker-sources.md`](api/tracker-sources.md)             |
| Linear issue tracker and operator workflows                            | [`linear.md`](linear.md)                                       |
| Repository-owned jobs                                                  | [`repository-jobs.md`](repository-jobs.md)                     |
| Repository-owned claw agents                                           | [`repository-agents.md`](repository-agents.md)                 |
| Session spend and cost ledger accounting                               | [`cost-ledger.md`](cost-ledger.md)                             |
| Inbox notifications and delivery handoff                               | [`inbox-notifications.md`](inbox-notifications.md)             |

## Identity, credentials, and security

| Need                                | Canonical document                                                                                        |
| ----------------------------------- | --------------------------------------------------------------------------------------------------------- |
| Fleet credentials                   | [`fleet-credentials.md`](fleet-credentials.md)                                                            |
| Runtime secrets and job credentials | [`job-secrets.md`](job-secrets.md)                                                                        |
| IAM contract                        | [`iam-contract.md`](iam-contract.md)                                                                      |
| Bot identity formats                | [`bot-identity-formats.md`](bot-identity-formats.md)                                                      |
| GitHub App webhook events           | [`github-app-webhook-events.md`](github-app-webhook-events.md)                                            |
| GitHub label vocabulary             | [`github-label-contract.md`](github-label-contract.md)                                                    |
| E2E credential boundary             | [`e2e-security-boundary.md`](e2e-security-boundary.md)                                                    |
| Quick-task identity and evidence    | [`quick-task-identity.md`](quick-task-identity.md) and [`quick-task-evidence.md`](quick-task-evidence.md) |

## Development and fleet adoption

Repeatable local procedures live in [`playbooks/`](playbooks/README.md), starting
with the [local console/control-plane SUT](playbooks/local-console-sut.md).

| Need                             | Canonical document                                                           |
| -------------------------------- | ---------------------------------------------------------------------------- |
| Repository onboarding            | [`onboarding-repo.md`](onboarding-repo.md)                                   |
| Console and telemetry onboarding | [`onboarding-console-and-telemetry.md`](onboarding-console-and-telemetry.md) |
| Fleet `fleet-*` commands         | [`../packages/fleet-tools/README.md`](../packages/fleet-tools/README.md)     |
| Console visual system            | [`../design/DESIGN.md`](../design/DESIGN.md)                                 |
| Console destinations and routes  | [`console-information-architecture.md`](console-information-architecture.md) |
| Console design prototypes        | [`../design/README.md`](../design/README.md)                                 |
| Inbox phone interaction budget   | [`inbox-phone-budget.md`](inbox-phone-budget.md)                             |
| Fleet testing policy             | [`testing-policy.md`](testing-policy.md)                                     |
| E2E reliability and triage       | [`e2e-reliability.md`](e2e-reliability.md)                                   |
| Native code review qualification | [`code-review-qualification.md`](code-review-qualification.md)               |
| OpenCode and Pi model limits     | [`opencode-context-limit.md`](opencode-context-limit.md)                     |
| Hooks-based session telemetry    | [`hooks-telemetry-design.md`](hooks-telemetry-design.md)                     |
| Session plans and EGM proofs     | [`session-plans.md`](session-plans.md)                                       |
| Transcript search                | [`transcript-search.md`](transcript-search.md)                               |

## Component READMEs

| Component                                           | README                                                                                                                  |
| --------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| QueueExecutor and direct-runner image               | [`apps/runner-autoscaler/README.md`](../apps/runner-autoscaler/README.md)                                               |
| Claw runner image                                   | [`apps/runner-autoscaler/claw-image/README.md`](../apps/runner-autoscaler/claw-image/README.md)                         |
| Telemetry watcher and `lcars` CLI                   | [`apps/telemetry-watcher/README.md`](../apps/telemetry-watcher/README.md)                                               |
| GitHub Actions metrics exporter                     | [`apps/github-actions-exporter/README.md`](../apps/github-actions-exporter/README.md)                                   |
| Artifact viewer (`share-viewer`)                    | [`apps/artifact-viewer/README.md`](../apps/artifact-viewer/README.md)                                                   |
| Work API schemas and client                         | [`libs/work/README.md`](../libs/work/README.md)                                                                         |
| Orchestrator state machine                          | [`libs/orchestrator/README.md`](../libs/orchestrator/README.md)                                                         |
| Shared dispatch contracts                           | [`libs/dispatch-contracts/README.md`](../libs/dispatch-contracts/README.md)                                             |
| Console React providers and browser error reporting | [`libs/app-providers/README.md`](../libs/app-providers/README.md)                                                       |
| Environment-variable accessors                      | [`libs/env-vars/README.md`](../libs/env-vars/README.md)                                                                 |
| Session transcript telemetry                        | [`libs/telemetry/README.md`](../libs/telemetry/README.md)                                                               |
| Server environment helpers                          | [`libs/util-server/README.md`](../libs/util-server/README.md)                                                           |
| Repository job catalog                              | [`.lcars/jobs/README.md`](../.lcars/jobs/README.md)                                                                     |
| Runner pnpm store seed                              | [`apps/runner-autoscaler/runner-image/pnpm-seed/README.md`](../apps/runner-autoscaler/runner-image/pnpm-seed/README.md) |
| Repository tools                                    | [`tools/README.md`](../tools/README.md)                                                                                 |
| GitHub Actions event policy                         | [`infra/github-actions-policy/README.md`](../infra/github-actions-policy/README.md)                                     |
| Infrastructure declarations                         | [`infra/terraform/README.md`](../infra/terraform/README.md)                                                             |

## Designs, evidence, and generated contracts

- `superpowers/specs/` records scoped designs. Reconcile them with the
  resulting code and canonical docs before treating them as current behavior.
- [`api/work-v1.openapi.json`](api/work-v1.openapi.json) is generated from the
  Work contract. Regenerate it through the repository command rather than
  editing it by hand.

## Documentation ownership rules

- **Update the owning canonical doc first on feature additions.** Before
  implementing a new feature or changing an external or control-plane contract,
  update the owning document here (or add and index a new one for a new domain)
  as the first step, and keep the doc and code reconciled in the same PR.
- Put current facts beside their semantic owner and link to them elsewhere.
- Keep runbooks focused on the current procedure, authority, failure
  interpretation, and recovery path; issues and PRs preserve chronology.
- Do not record live repository variables, fleet health, or deployed revisions
  as policy. Provide the command or API that reads them.
- Delete retired paths and duplicated doctrine instead of presenting competing
  instructions or adding synchronization machinery.
