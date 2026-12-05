# Agent LCARS product spec, part 2: fleet management and orchestration

- **Status:** Product specification of record for the agent fleet control
  plane. Originally written from `main` at `608500a`; requirement statuses,
  state model, runtime, worker contract, published interfaces, and roadmap
  were reviewed against `8798e640` (2026-11-18). Part 1 is
  [the console](console-product-spec.md).
- **Authority:** Code, configuration, and generated contracts define current
  behavior. When this spec and the code disagree, the code wins and this spec
  should be corrected. Following the repository's
  [harness design](../../ARCHITECTURE.md#harness-design), each domain fact has
  one semantic owner:
  - [`libs/orchestrator`](../../libs/orchestrator/README.md) and
    [`libs/work`](../../libs/work/README.md): state machine and Work API schemas.
  - [`lifecycle-systems.md`](../lifecycle-systems.md): dispatch, startup
    placement, provider fallback, and ready deliverable ownership.
  - [`repository-jobs.md`](../repository-jobs.md): repository-owned Goose jobs.
  - [`repository-agents.md`](../repository-agents.md): repository-owned claw
    agents.
  - [`job-secrets.md`](../job-secrets.md): per-job credential sets and GCP
    Secret Manager bindings.
  - [`linear.md`](../linear.md) and
    [`tracker-sources.md`](../api/tracker-sources.md): Linear intake, workflow
    state mapping, and tracker projections.
  - [agent protocol](../../agents/shared/skills/agent-protocol/reference/agent-protocol.md):
    worker behavior.
  - [`deployment-boundary.md`](../deployment-boundary.md): the Homelab
    handoff.
- **How to read it:** each requirement has an ID (`FL-…`) and is marked
  **[Shipped]**, **[Implemented]**, **[Partial]**, or **[Proposed]**. Shipped
  and partial items describe what exists today. Proposed items are the
  recommended backlog in [§12](#12-gaps-and-roadmap).

---

## 1. Product summary

Agent LCARS turns requests (GitHub and Linear labels and replies, Work API
calls, schedules, repository-owned Goose jobs, and Slack) into **accountable,
single-flight agent runs** on a self-hosted runner fleet. It then drives each
run's deliverable through review and protected merge, advances tracker state,
and parks the run for a human when the agent cannot proceed.

The core promises:

1. **One live run per task.** A durable per-task mutex with an audit trail.
   A duplicate request is refused, never queued twice.
2. **Every run ends in evidence.** A successful coding run must produce an
   artifact (a PR, comment, or review) stamped with its attempt marker, or an
   explicit park or no-op; a Goose job or internal summary run must satisfy its
   typed result contract. "Exited zero" is not success.
3. **Nothing is silently lost.** Leases, executor exit reports, and a
   reconciliation tick settle every run. Bounded auto-retry follows, then a
   park for a human.
4. **Provider-agnostic.** Claude Code, Codex, OpenCode, and Antigravity are
   interchangeable coding _pipelines_ behind the same admission, queue,
   protocol, and evidence contracts, while Goose executes declarative
   repository recipes on the same runner pool.
5. **A fleet, not a repo.** Member repositories consume published actions,
   reusable workflows, the shared worker protocol, `.lcars/jobs/` recipes, and
   the runner image. They never import LCARS source.

## 2. Actors

| Actor                 | Identity                                                                                                            | Interacts via                                                                                                                                                      |
| --------------------- | ------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Maintainers           | Console allowlist (`jlapenna`, `lizsprinkles`); Work principal `user:jlapenna`                                      | GitHub/Linear labels and replies, the console, the `lcars` CLI                                                                                                     |
| GitHub App (fleet)    | `agent-lcars[bot]`; claim assignee `agent-lcars-bot`                                                                | Webhooks into the console; claim, react, comment, and monitor ready PR delivery                                                                                    |
| Linear integration    | `svc:linear` (HMAC webhook + Linear API key)                                                                        | Linear webhooks into the console; updates Linear workflow state and posts outcome comments                                                                         |
| Claude App            | `claude[bot]`                                                                                                       | Authors Claude pipeline deliverables                                                                                                                               |
| QueueExecutor         | Grant with `work.executor` (`svc:telemetry-writer`)                                                                 | Claims runs, launches Kubernetes Jobs, reports placements and exits                                                                                                |
| Job scheduler         | Grant with `work.cron` (`svc:job-scheduler`, `goose` + coding harnesses; never runner-mounted)                      | Ticks schedules/maintenance; the repository-job automation principal                                                                                               |
| Dispatched worker     | Per-run token plus its own App token (and optional job-secret grant)                                                | Brief/recipe, checkout token, job secrets, heartbeat, introspect, complete                                                                                         |
| Internal work drivers | `svc:fleet-triage`, `svc:inbox-summary`, `svc:handoff-summary`, `svc:github-pr-review`, `svc:github-pr-remediation` | Event-driven issue triage, model-generated Inbox/handoff summaries, cross-model GitHub PR review with quota fallback, and automatic PR conflict/review remediation |
| Member automation     | `workflow:member-automation` (GitHub Actions OIDC, 7 repositories)                                                  | `POST /dispatches/github` from member repositories                                                                                                                 |
| Work-create workflow  | `workflow:work-create` (`codex-agent` service account)                                                              | `work-create.yml`: create, get, cancel, and redispatch items; create and disable schedules                                                                         |
| Slack bot             | Sprinkles App Hosting service account, channel `slack`                                                              | Creates items; receives outcomes over webhook                                                                                                                      |
| Production verifier   | `svc:production-verifier`                                                                                           | Authenticated live verification with `work.operator`                                                                                                               |
| Claw admission        | `svc:claw-operator` (`work.claw.admit`), `user:jlapenna`, or a run as `run:<runId>`                                 | Admits repository-owned claw agent rounds (FL-RA-2)                                                                                                                |
| Claw zone executor    | `svc:claw-homelab-ops` (`work.executor` for the zone's `claw-*` runtimes only)                                      | A runtimes-only QueueExecutor that claims and runs claw Jobs (FL-EX-1, FL-RA-3)                                                                                    |
| Session reaper        | `session:expiry` (GitHub OIDC from `work-session-expiry.yml`)                                                       | Read-only item access (`work.reaper`) to expire sessions of closed items                                                                                           |
| Homelab               | Platform operator                                                                                                   | Runs k3s, ARC, QueueExecutor and the claw zone; holds host and execution bootstrap credentials                                                                     |

## 3. Goals and non-goals

**Goals**

- G1. Admission is atomic, idempotent, and audited for every request source.
- G2. Fair, capacity-aware execution across providers with different limits.
- G3. A deterministic, verifiable completion contract that does not depend on
  trusting the agent's own claims.
- G4. A human is pulled in only for real decisions: parks, failures past the
  retry budget, and reviews.
- G5. Clear authority boundaries. Each credential grants only its declared
  capability.
- G6. Repositories can be onboarded without code changes to LCARS beyond
  configuration and grants.

**Non-goals**

- Judging deliverable quality. Review is done by humans, review bots, and CI.
  The orchestrator records `RunResult` verbatim and never judges it.
- Queuing a second run behind a live one on the same task.
- Provisioning capacity. Homelab owns hosts, ARC, and Kubernetes sizing.
- Applying deployments, Terraform, or IAM changes from an agent run.

## 4. Intake

### 4.1 Request sources

| Source                                    | Trigger                                                                                                                                                                | Mode                 | Request identity                                |
| ----------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------- | ----------------------------------------------- |
| GitHub label                              | `agent:{claude,codex,opencode,agy}` labeled on an open issue or PR                                                                                                     | `implement`          | Webhook delivery GUID                           |
| GitHub PR review                          | Non-draft `pull_request` `opened` / `ready_for_review`, `review` or `review:{claude,codex,opencode,agy}` label on a PR, or `/review` comment by an `OWNER` or `MEMBER` | `review`             | Delivery GUID, principal `svc:github-pr-review` |
| GitHub reply                              | `@claude`/`@agent`, `/codex`, `/oc`/`/opencode`, or `/agy`/`/antigravity` in a comment by an `OWNER` or `MEMBER` (never a Bot)                                         | `reply`              | Delivery GUID                                   |
| Tagged reply on a parked or finished task | Same commands                                                                                                                                                          | `reply` with resume  | Principal `svc:github-tagged-reply`             |
| Linear webhook                            | `agent:{claude,codex,opencode,agy}` label or `@claude`/`/codex`/`/oc`/`/agy` comment on a mapped Linear team issue                                                     | native + issue ref   | `svc:linear`, `channel=linear`                  |
| Tracker issue dispatch                    | `POST /issues/dispatch` (`lcars work dispatch` or `/work/issues`)                                                                                                      | native + issue ref   | Caller-supplied `requestId`                     |
| Event-driven issue triage                 | Unassigned open `bug` / `type:bug` issue in a watched GitHub or Linear tracker                                                                                         | `fleet-triage`       | `svc:fleet-triage`, source revision             |
| Work API                                  | `PUT /items/{ulid}`                                                                                                                                                    | native               | Client ULID (idempotent)                        |
| Repository Goose job                      | Scheduled slot on `/maintenance/tick` or manual `POST /jobs/invoke` (`/jobs/{jobId}/invoke`)                                                                           | `goose` recipe       | Slot ID or caller `requestId`                   |
| Member CI                                 | `POST /dispatches/github[/redispatch]` with GitHub OIDC                                                                                                                | `implement`/`review` | Caller-supplied                                 |
| Console                                   | New work, Retrigger, Reply & dispatch, Redispatch                                                                                                                      | native or GitHub     | `console-retry:<uuid>`, ULID                    |
| Schedule                                  | A cron slot, evaluated on `/schedules/tick`                                                                                                                            | native               | Deterministic per-slot ID                       |
| Slack                                     | `/lcars` in the Sprinkles bot                                                                                                                                          | native               | ULID, `origin.channel=slack`                    |

- **FL-IN-1 [Shipped]** The GitHub App webhook (`/api/control-plane/webhook`)
  verifies the HMAC. It accepts `issues`, `issue_comment`, `pull_request`,
  `pull_request_review`, `check_run`, and `pull_request_review_thread`, and
  returns 202. Deliveries go to the Cloud Tasks queue `dispatch-webhooks`
  (10 concurrent, 100 attempts, 24h, 300s deadline), which calls `/process`.
- **FL-IN-2 [Shipped]** Interpretation (`orchestrator-ingest.ts`) is a pure
  function. It returns a run request, an actionable label conflict, or an ignore reason: `wrong-repo`,
  `malformed-payload`, `unhandled-action`, `anchor-closed`,
  `no-trigger-label`, `no-reply-command`, `untrusted-author`, or
  `unhandled-event`.
- **FL-IN-3 [Shipped]** The label `agent-option:cross-repo` adds
  `params.crossRepo=true`, which grants a cross-repository token. A label
  redispatch carries a `github-comments-since` context, so the agent reads
  only the new discussion.
- **FL-IN-4 [Shipped]** Closing an issue or PR retires any queued, unclaimed
  implement run on it.
- **FL-IN-5 [Shipped]** All GitHub-anchored admission goes through one
  boundary, `github-work-admission.ts`. It returns `accepted`, `busy`,
  `duplicate`, `conflict`, `invalid`, `forbidden`, or `not-found`.
- **FL-IN-6 [Shipped]** Label-triggered admission checks the complete delivered
  anchor label snapshot against the canonical pipeline registry. Multiple
  choices within the trigger's namespace return `routing-label-conflict`
  with the namespace, labels, and explicit maintainer resolution guidance;
  absent/inconsistent snapshots fail closed. `agent:*` and `review:*` are
  independent, so one of each is valid intent (not a promise of simultaneous
  runs or different immutable Work pipelines). Replay and concurrent
  deliveries preserve immutable Work and ownership. The console never
  rewrites routing labels or removes bot assignment after outcomes. Authorized
  resolution follows [the label contract](../github-label-contract.md#resolving-ambiguous-routing-intent).
- **FL-IN-8 [Shipped] Linear issue intake and tracker projection.**
  `/api/control-plane/linear/webhook` verifies `Linear-Signature` (HMAC-SHA256)
  and rejects payloads older than 1 minute (`webhookTimestamp`), then enqueues
  to Cloud Tasks for `/api/control-plane/linear/process`. Mapped Linear teams
  (`AGENT_LCARS_LINEAR`) admit native Work items carrying
  `issue: { source: 'linear', id: '<uuid>', identifier: '<KEY-N>', url }` with
  principal `svc:linear` and `origin.channel = 'linear'`. Linear workflow states
  advance through configured `teams[].states` (`started`, `parked`, `failed`,
  `canceled`, and `completed` only after protected GitHub PR merge). Canonical
  owners: [`linear.md`](../linear.md) and
  [`tracker-sources.md`](../api/tracker-sources.md).
- **FL-IN-9 [Shipped] Event-driven fleet issue triage.** Eligible open bug
  issues in watched GitHub and Linear trackers admit read-only
  `fleet-triage` Work (`lib/fleet-triage-work.ts`, principal
  `svc:fleet-triage`, a `report` deliverable on the `opencode` pipeline unless
  the source names another, `sourceRevision` fingerprinted by issue content).
  Eligibility (`triageEligible` in `lib/fleet-triage-source.ts`) requires
  triage enabled for the source, no assignee, no label named `agent:*` or
  `review:*`, no live Console ownership or parked task, and a description
  small enough to fingerprint. The tracker decides what counts as a bug, as
  routed, and as an open fixing PR:
  - GitHub (`lib/fleet-triage-source.ts`): a `bug` or `type:bug` label, and
    no open PR whose closing references name the issue. The check is
    conservative: an open cross-referenced PR whose closing-reference list
    has another page also suppresses triage, even when the first page holds
    no match.
  - Linear (`lib/linear-triage-source.ts`): one of the team's configured bug
    label IDs; none of the team's configured provider dispatch label IDs
    (`config.routes`; a repository-selection label only resolves the target
    and can make a shared-team issue eligible); and no open
    PR in the target repository attached to the issue. Any attached open PR
    in the target repository suppresses triage, with or without a closing
    reference; an attached PR in another repository is ignored.

  The
  worker returns a strict `fleetTriageReportSchema` JSON report (`ready`,
  `needs-evidence`, `needs-owner`, `duplicate`, or `not-a-bug`). An idempotent
  publication outbox (`lib/fleet-triage-publish.ts`) re-verifies live ownership
  before posting or updating a single `<!-- agent-lcars:fleet-triage ... -->`
  comment and applying approved metadata/routing labels (`ready` authorizes
  configured dispatch; `needs-owner` applies `status:needs-human`).

- **FL-IN-10 [Shipped] Unified cross-model pull-request review with quota fallback.**
  Non-draft `pull_request` `opened` and `ready_for_review` webhooks (excluding
  `renovate[bot]`, `dependabot[bot]`, `github-actions[bot]`,
  `status:needs-human`, `bot:renovate`, and PRs already carrying a `review` or
  `review:*` label), the unified `review` label, `/review` PR comments by an
  `OWNER` or `MEMBER`, and `review:{claude,codex,opencode,agy}` labels admit
  `mode: 'review'` runs through `lib/pr-review-routing.ts` with principal
  `svc:github-pr-review`. Authoring pipeline detection resolves the stored
  `Run.pipeline` from the PR's `<!-- attempt-claim:g<n>:<runId> -->` marker (or
  the latest prior `implement` run on the task) before falling back to static PR
  signals (`agent:*` label, `claude[bot]` login, `Claude-Session:` /
  `Co-Authored-By:` trailers, the Claude Code PR-description footer
  (`Generated with [Claude Code]` or a standalone
  `https://claude.ai/code/session_…` line), branch prefix, or
  `agent-lcars[bot]` login), so
  `codex`, `agy`, and `opencode` PRs that share `agent-lcars[bot]` are
  distinguished accurately. Every PR uses one reviewer order, `claude`,
  `codex`, `agy`, `opencode`: an explicit `review:<pipeline>` request first,
  then that order without the authoring model, then the authoring model
  (`codex` PR -> `claude` with fallback `['agy', 'opencode', 'codex']`; human
  PR -> `claude` with `['codex', 'agy', 'opencode']`). OpenCode runs the local
  model, so it is an opposite model for every hosted author; it follows the
  hosted reviewers because it is one serialized lane (#3701). The authoring model is always the last fallback: fallback only advances on a provider limit or cooldown, so a
  PR is reviewed by its own model only when every opposite model is out of
  quota, because a same-model review beats no review. Same-model
  `review:<pipeline>` labels on agent-authored PRs override to the opposite
  model (`crossModelOverride: true`) so `updateTaskWork` replaces any prior task
  `WorkSpec.pipeline` before minting the review run.

### 4.2 Pipelines

The coding pipeline registry is `PIPELINE_CONTRACTS` in
`libs/dispatch-contracts/src/pipelines.ts`. Internal stored work pipelines are
declared in `STORED_PIPELINES` (`libs/work/src/spec.ts`), and any pipeline
matching `CLAW_RUNTIME_PIPELINE` (`^claw-[a-z0-9-]+$`) is a repository-agent
runtime (FL-RA-3). Server-owned live-claim ceilings are
`QUEUE_PIPELINE_MAX_LIVE_CLAIMS` in
`libs/orchestrator/src/queue-admission-status.ts`: `codex` 1, `opencode` 1,
`inbox-summary` 3, `handoff-summary` 1. Since #3398 the Codex ceiling is lifted
for a claim when the shared login's next refresh is more than
`CODEX_SHARED_HORIZON_MS` (3.5 hours) away (`codexRunSharesLogin`,
`pipelineLiveClaimCeiling`); see FL-EX-6.

| Pipeline          | Implement label  | Review label      | Reply command          | Deliverable author | Concurrency rule                             |
| ----------------- | ---------------- | ----------------- | ---------------------- | ------------------ | -------------------------------------------- |
| `claude`          | `agent:claude`   | `review:claude`   | `@claude`, `@agent`    | `claude[bot]`      | Bounded by executor `max_concurrent`         |
| `codex`           | `agent:codex`    | `review:codex`    | `/codex`               | `agent-lcars[bot]` | One live claim unless the login is shared    |
| `opencode`        | `agent:opencode` | `review:opencode` | `/oc`, `/opencode`     | `agent-lcars[bot]` | Serialized (one shared inference backend)    |
| `agy`             | `agent:agy`      | `review:agy`      | `/agy`, `/antigravity` | `agent-lcars[bot]` | Bounded by executor `max_concurrent`         |
| `goose`           | — (repo job)     | —                 | —                      | `agent-lcars[bot]` | Bounded by executor `max_concurrent`         |
| `inbox-summary`   | — (internal)     | —                 | —                      | console model call | At most 3 live claims; maintenance-tick pass |
| `handoff-summary` | — (internal)     | —                 | —                      | console model call | At most 1 live claim; maintenance-tick pass  |
| `claw-*`          | — (repo agent)   | —                 | —                      | final report only  | Bounded by the executor runtime that runs it |

- **FL-PL-1 [Shipped]** A Work grant lists the pipelines its principal may
  request. Not every caller may trigger every provider.
- **FL-PL-2 [Shipped]** OpenCode routes through LiteLLM (`homelab/default`
  virtual key). A loopback proxy records the resolved physical model so that
  sessions report the requested route and the resolved backend separately.

## 5. Domain model and state machines

### Authorized label provider handoff

**FL-IN-7 [Shipped]** Replacing the sole
canonical `agent:*` label by a Console administrator requests a source-ordered
handoff through the controller. Delivered full-set validation and immutable
non-provider Work comparison remain mandatory. Original Work and every Run's
provider attribution remain historical facts. The exact unclaimed queued
predecessor is canceled atomically with one fresh successor. Transactional
claim/label races admit at most one useful executor.

Claimed/running attempts refuse handoff; settled/parked attempts also refuse
while any physical claim or credential operation is retained. With those gates
clear, terminal and parked work may start fresh on the requested provider.
Refusal is visible with requested/effective provider, actor and source clock;
it is never an automatically deferred execution request. Reapply after gates
clear. Stale/equal-clock deliveries and unauthorized changes cannot reroute.
Same-provider requests keep ordinary redispatch behavior. Live-qualified on
`https://lcars.jlapenna.net/task/jlapenna/homelab/3200`.

### 5.1 Entities

These are stored in the `dispatch-controller` Firestore database.

| Entity                                                    | Key                                                            | Purpose                                                                                                                                                                               |
| --------------------------------------------------------- | -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Task** (`orchestrator-tasks`)                           | Anchor: `owner/name#N` (GitHub) or `work:<ulid>` (native)      | The mutex (`activeRunId`), `runCount`, `consecutiveLost`, opaque `work` (≤256 KiB), `delivery` (`waiting` \| `complete`), `desiredRevision`, `closedAt`, `revision` for CAS           |
| **Run** (`orchestrator-runs`)                             | `<taskKey>/r<n>`                                               | `state`, `pipeline`, `requestId`, `requestSource` (`caller`, `auto-retry`, `provider-fallback`), `params`, `queue`, `placement`, `startupPlacement`, `delivery`, `result`, `events[]` |
| **Outbox** (`orchestrator-outbox`)                        | entry ID                                                       | Side effects: `dispatch-run`, `report-outcome`, and `monitor-delivery`                                                                                                                |
| **Schedule**                                              | ULID                                                           | `cron` (UTC), `spec`, `enabled`, `lastSlotAt`, `lastItemId`, `disabledReason`                                                                                                         |
| **Repository job** (`orchestrator-repository-jobs`)       | `owner/name:job`                                               | Catalog projection of `.lcars/jobs/<name>/{job,recipe}.yaml`, schedule state, sticky `operatorDisabledAt` veto, `activeWorkId`, and `lastSucceededHeadSha`                            |
| **Job secrets / sets / grants**                           | secret ID, `setId@rev`, `owner/name:job:profile`               | Metadata and bindings in Firestore; secret versions in `agent-lcars-job-secrets` GCP Secret Manager (`libs/work/src/job-secrets.ts`)                                                  |
| **Provider cooldown**                                     | pipeline                                                       | Written atomically with a `provider-limit` or `provider-capacity` failure; claims skip that pipeline until it expires                                                                 |
| **Source work binding**                                   | `<operation>:<sourceKey>` (e.g. `linear:<uuid>`, `triage:...`) | Maps external tracker anchors and internal summary/triage sources to their canonical `workId`                                                                                         |
| **GitHub / Linear projections**                           | `owner/name#N` or `linear:<uuid>`                              | Bounded projections of GitHub and Linear issue/anchor state                                                                                                                           |
| **Priority position** (`orchestrator-priority-positions`) | pipeline                                                       | The durable weighted-priority cursor (FL-CL-5)                                                                                                                                        |

A **WorkSpec** for native items is `{title ≤256, description, pipeline,
target:{repo}, priority, fallbackPipelines?, deliverable?, operation?,
sourceKey?, recipe?, issue?}`; `priority` defaults to `normal`. A description
has no character cap; its serialized size is bounded by
`WORK_DESCRIPTION_MAX_BYTES` (the 262,144-byte Work payload budget less
8 KiB, `libs/dispatch-contracts/src/work-budgets.ts`). GitHub-anchor dispatch
accepts a body of up to 65,536 characters (`GITHUB_DISPATCH_DESCRIPTION_MAX`,
`libs/work/src/contract.ts`, #3387), GitHub's own limit. An
`issueReferenceSchema` is `{source: 'github', repo, number, url?}` or
`{source: 'linear', id, identifier?, url?}`. A **WorkOrigin** is `{principal,
channel: api|cron|console|github|slack|linear, thread?}`.

### 5.2 Run lifecycle

```text
            requestRun (mutex free)
                   |
                   v
   +-----------> pending --confirmDispatch--> running --reportResult--> finished
   |               |                            |  \
   |               |  cancelRun                 |   \-- executorExited / expireLease --> lost
   |               v                            v                                         |
   |           canceled  <------cancelRun-------+                                          |
   |                                                                                       |
   +-------------- auto-retry (requestId retry:<lostRunId>) while consecutiveLost ≤ 2 ------+
```

- **FL-SM-1 [Shipped]** `RunState` is one of `pending`, `running`, `finished`,
  `canceled`, or `lost`. The live states are `pending` and `running`, and a
  task has `activeRunId` if and only if one of its runs is live.
- **FL-SM-2 [Shipped]** Every transition is a pure decision in `decide.ts`:
  `requestRun`, `confirmDispatch`, `renewLease`, `reportResult`, `cancelRun`,
  `expireLease`, `executorExited`, the `…AndRetry` variants, `closeTask`,
  `updateTaskWork`, `observePlacement`, and `observeStartupPlacement`. The decision and its outbox entry commit in one store
  transaction.
- **FL-SM-3 [Shipped]** A refused decision returns a typed reason:
  `task-busy`, `duplicate-request`, `stale-lease`, `run-not-live`,
  `not-claimant`, `task-closed`, `work-spec-mismatch`, and others.
- **FL-SM-4 [Shipped]** Each run event records who caused it: `request`,
  `dispatch`, `report`, `operator`, `expiry`, `executor`, or
  `provider-fallback`.

### 5.3 Derived item state

Item state is never stored (`libs/work/src/derive.ts`). The first matching
rule wins:

1. `canceled`: the task has `closedAt`, or the latest run was canceled.
2. `running`: there is no run yet, the latest run is live, or the latest run
   was lost and is still within the retry budget.
3. `parked`: the latest run finished with `summary === 'park'`.
4. `done`: the latest run finished with `ok`.
5. `failed`: the latest run finished without `ok`, or was lost after the
   budget was exhausted.

### 5.4 Run outcomes

- **Success** (`OK_OUTCOMES` in `apps/console/src/lib/run-result.ts`):
  `pull-request`, `merged-deliverable`, `comment`, `review`, `no-op`, `park`,
  `report` (for an opted-in native report item), `goose-recipe` (for a
  repository-owned Goose job), `inbox-summary`, and `handoff-summary`.
- **Failure** (emitted by
  `apps/runner-autoscaler/runner-image/direct-runner.sh` or internal summary
  executors): `no-deliverable`, `agent-timeout`, `agent-failed`,
  `verification-failed`, `provider-limit`, `provider-capacity` (the selected
  model reported it is at capacity), `worker-control-failed`, `runner-failed`,
  and `summary-unavailable`.

`RunResult = {ok, summary ≤4 KiB, ref?, relatedRefs?, message ≤16 KiB preview, messageOverflow?}`;
the whole final message (≤4 MiB) is stored out of line beside the run when it
exceeds the preview (`libs/dispatch-contracts/src/run-message.ts`).
The runner carries the exact bot-authored, attempt-marker-verified PR,
comment or review permalink through completion into `ref`. Structured
GitHub park/no-op comments retain their own permalink; a parked partial PR
retains its PR `ref` and blocker comment in `relatedRefs` (at most one).
Console outcome, history, deliverable and Conversation links all use
`safeHttpUrl`. Historical results, missing references, native park/no-op
files and failed verification have no invented link. Agent final-message
URLs are never promoted to verified references. `message` is the agent's
final turn, shown in the console Conversation. When an `agent-failed` or
`agent-timeout` round ends without one, the runner reports the redacted last
12 KiB of the provider's own output instead, because the worker Pod and its log
are deleted at settlement. The GitHub outcome comment never shows a failure's
`message`.

### 5.5 Claims and ownership

"Claim" means three different things in this system. Console decides which
executor is working an issue; a human assignee owns it regardless.

| Term              | What it is                                                                                                         | Recorded where                                                                                                      | Defined in        |
| ----------------- | ------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------- | ----------------- |
| **Anchor claim**  | The fleet has taken an issue or PR.                                                                                | The orchestrator task for the anchor, projected to GitHub as the `agent-lcars-bot` assignee and an `eyes` reaction. | FL-AD-2           |
| **Run claim**     | An executor's lease on one queued run. It schedules execution; it does not tell other executors who owns an issue. | The run's lease and claimant.                                                                                       | §6.2              |
| **Session match** | An interactive or cloud CLI session working the anchor.                                                            | Console's CLI-session telemetry, matched by repository plus branch or recorded PR.                                  | FE-AG-3, FE-CLI-1 |

- **FL-OWN-1 [Shipped]** Console is the single source of truth for which
  executor (a fleet run or a CLI session) is working an anchor. That answer is
  derived only from state Console already holds: the anchor's orchestrator
  task and its live run, and live or idle CLI sessions matched to the anchor.
  A human assignee owns the issue regardless of Console's verdict; Console
  does not report human assignment, so executors check the issue's assignees
  as well.
- **FL-OWN-2 [Shipped]** `lcars work owner (<owner/repo>#<n> | linear:<id>)`
  (FE-CLI-1) is the one query for that answer across GitHub and Linear. Its
  verdict is `fleet-run`, `interactive-session`, or `none`. An incomplete
  answer (exit 1) means `none` is unproven, not that the anchor is free.
- **FL-OWN-3 [Partial]** Every executor asks Console, and checks the issue's
  human assignees, before starting work on an anchor. Dispatched fleet runs are single-flight per task, so admission
  refuses a second run (FL-AD-1). Interactive and cloud sessions run
  `lcars work owner` as the interactive `work-reader` identity and do not start
  when the verdict names someone else. The repository-scoped Firestore CLI
  session query (`sessions_source_repo_last_activity`, #2502 / #2575 / #2576)
  is shipped and returns `complete: true` in production. Partial: interactive
  and cloud session preflight remains repository guidance rather than a
  server-enforced pre-edit gate.
- **FL-OWN-4 [Shipped]** Nothing outside Console establishes, refreshes, or
  expires ownership: takeover or "implementing this now" comments, occupied
  local worktrees, draft pull requests, and elapsed time since assignment are
  not claims. An executor never overrides a live claim on its own judgment.
  Executor ownership ends only when the state Console reads ends: the run
  settles (finished, parked, failed, or canceled) or the matching CLI session
  ends or falls outside the 72-hour window. Removing the GitHub assignment
  does not change the verdict, and redispatch starts a new run rather than
  releasing ownership.

## 6. Admission, queueing, and execution

### 6.1 Admission and outbox

- **FL-AD-1 [Shipped]** A request against a busy task is refused (`busy`).
  Admission never refuses because the fleet is full. Runs wait in the queue
  instead; the old global live-run cap is retired.
- **FL-AD-2 [Shipped]** The `dispatch-run` outbox delivery marks the run
  `queue.state=queued` and confirms dispatch (the run becomes `running`). For
  GitHub anchors it then _claims_ the anchor: it adds an `eyes` reaction,
  assigns `agent-lcars-bot`, and reads the anchor back to verify both.
- **FL-AD-3 [Shipped]** Outbox delivery properties:
  - Claims use a 5-minute lease and are ordered for fairness (fewest attempts
    first, then oldest).
  - Failed deliveries back off exponentially, from 1 minute up to 30 minutes.
  - Entries become `failed` dead letters after 72h. Reports older than 24h
    re-check that the anchor is still open before posting.

### 6.2 Claiming

- **FL-CL-1 [Shipped]** The QueueExecutor polls `POST /runs/claim` every 15s
  while it has capacity. The server decides which pipelines the caller may
  claim from its grant.
- **FL-CL-2 [Shipped] Provider-fair selection.** The server picks the provider
  with the fewest live claimed runs, then the oldest head of queue. Within a
  provider, order is FIFO within each priority class. Server-owned ceilings
  (§4.2) hold OpenCode and `handoff-summary` to one live claim and
  `inbox-summary` to three. Codex is held to one live claim unless the claim
  would be a shared reader of the subscription login (FL-EX-6), in which case
  no ceiling applies. Pipelines in cooldown are skipped.
- **FL-CL-3 [Shipped]** Before issuing a run token for an implement run, the
  server reads the anchor's GitHub state, with a 4s deadline:
  - If the anchor is closed, the run is canceled.
  - If the state cannot be read, the run is released back to the queue with
    `deferredUntil`.
- **FL-CL-4 [Shipped]** A claim refreshes the 2h lease (`RUN_LEASE_MS`) and
  sets a 15-minute first-heartbeat start deadline (`RUN_START_TIMEOUT_MS`).
  Queued runs never expire. The run token is stored only as a SHA-256 hash,
  and the claimant is recorded both as its self-reported runner name and as
  its authenticated subject.
- **FL-CL-5 [Shipped]** Request/run contracts support `urgent`, `normal`
  (including historical defaults), and `background`. Within the selected
  provider a durable 4:2:1 weighted cycle prevents background starvation;
  [the orchestrator policy](../../libs/orchestrator/README.md#priority-within-provider-fair-claims)
  defines the seven-reservation background-head bound, propagation, and
  mixed-version rollout limitation. API, CLI, New work, and schedule
  creation expose priority. #2189 closed after production Console rollout and
  real mixed-priority work.

### 6.3 Executor and runtime

- **FL-EX-1 [Shipped]** The QueueExecutor (`apps/runner-autoscaler`, Go) runs
  as one shared executor for the coding and Goose pipelines, plus optional
  runtimes-only zone executors that claim only their declared `claw-*`
  runtimes, `claw-default` included, under their own grant (the homelab-ops zone runs as
  `svc:claw-homelab-ops`, #3351). Each instance is a singleton for its grant.
  Before each claim it reserves capacity by counting unfinished Jobs and
  checking node readiness, taints, and free resources.
- **FL-EX-2 [Shipped]** Each run gets one deterministic Kubernetes Job:
  - The Job is created suspended. A per-run token Secret is created, then the
    Job is resumed.
  - `restartPolicy: Never`, `backoffLimit: 0`, a 2h deadline, and a 1-day TTL.
  - Normal recovery ticks retire original Jobs only after the existing
    executor identity confirms that exact claim has settled. Foreground
    deletion uses UID/resourceVersion preconditions and admission waits for
    owned Pods to drain. A token refusal or expired live claim is insufficient.
  - A sweep every 15 minutes prunes finished Jobs, keeping at most five per
    `max_concurrent` slot within the last 24h. Legacy Secret-less, never-started
    shells without claim proof retain the guarded two-hour backstop.
- **FL-EX-3 [Shipped]** Operator controls: `SIGUSR1` toggles drain (stop or
  resume claiming), and `SIGHUP` only revalidates the config. Configuration
  lives in `orchestrator.yml` and is owned by Homelab:
  - `server`.
  - `kubernetes`: `namespace`, `kubeconfig`, `credentials_secret`,
    `service_account`, `max_concurrent`, `node_selector`, `requests`,
    `limits`, `tolerations`, plus:
    - `review_resources`: an optional smaller shape for provider `review`
      runs (`cpu`, `memory`, `ephemeral-storage`; requests equal limits,
      each within `requests`). The claim response carries the run's `mode`,
      and the executor launches reviews with this shape so they place as soon
      as a node frees that much room. Implement, reply and recipe runs keep
      `requests`/`limits`.
    - `runtimes`: per-pipeline execution runtimes keyed by `claw-*` pipeline
      name, each with a digest-pinned `image`, `requests` equal to `limits`
      within 2 CPU / 6 GiB / 40 GiB, an `active_deadline_seconds` below the
      two-hour lease, the `secret_name` and `items` it mounts at
      `/run/claw-secrets`, and optional `env` (`queue_runtimes.go`). A claimed
      pipeline with an entry runs from that entry alone.
    - `runtimes_only`: makes a zone executor that serves only its declared
      runtimes. It takes no `credentials_secret`, `requests`, `limits`, runner
      image, or provider keys, and refuses any pipeline without a runtime.
  - `arc_lanes`.

  Changes require a restart. The retired keys of the Docker backend and the
  scale-set manager (`fleet`, `github`, `registrations`, `scale_sets`,
  `server.state_path`) are rejected by name at startup.

- **FL-EX-4 [Shipped]** The executor publishes status documents to Firestore
  for the console's Shuttlebay: `kind: queue-executor` and one
  `kind: arc-lane` document per configured ARC lane. It also exposes
  Prometheus metrics under the `github_runner_autoscaler_` prefix:
  - `queue_executor_ready`, `queue_executor_state`,
    `queue_executor_polls_total`, `queue_executor_claims_total`, and
    `queue_executor_launches_total`.
  - `schedule_ticks_total`, `maintenance_ticks_total`, and
    `maintenance_last_success_timestamp_seconds`.

- **FL-EX-5 [Shipped]** The direct runner (`runner-image/direct-runner.sh`)
  runs these steps in order:
  1. Fetch the brief (`/runs/{id}/brief`, or `/runs/{id}/recipe` for `goose`
     jobs).
  2. Get a checkout token (or resolve a granted per-job credential set via
     `/runs/{id}/job-secrets`).
  3. Install the shared skills, plus the worker-policy hooks when
     `LCARS_WORKER_POLICY_PROVIDERS` names the pipeline (otherwise this step
     is a no-op).
  4. Launch the provider (`claude`, `codex`, `opencode`, `agy`, or `goose`
     with Playwright/Chromium in the standard runner image), with a 7200s
     timeout per provider. The runner heartbeats and reports the observed
     provider process start.
  5. Verify the outcome (and for `goose` jobs with `resultFile`, validate and
     extract the structured result from `/tmp/...`).
  6. Call `/complete`.

  Every coding pipeline (Claude, Codex, OpenCode, Antigravity) reports live
  telemetry through provider hooks, with no selector. A failed hook install
  warns and continues without live telemetry; `runner finalize` still writes
  the final session doc.

  If a coding agent exits 0 with no deliverable, it gets one
  completion-correction round.

  Before launching a coding provider, the runner binds Hindsight
  coding-agent memory (`runtime/hindsight-bootstrap.sh`, #3261, #3280). It
  enables memory when it finds a Hindsight API token, unless
  `HINDSIGHT_DISABLED` is `true` or `1`. A readable mounted token file takes
  precedence: it consults `HINDSIGHT_API_TOKEN` only when that file is absent
  or unreadable, so a readable empty or newline-only file disables memory
  (`reason=no-token`) even with a usable environment token. The
  bank defaults to the per-repository `agent-lcars::<repo>` and can be
  overridden with `HINDSIGHT_BANK_ID`. Otherwise it writes a disabled config.
  Each coding run logs exactly one `hindsight: enabled bank=…` or
  `hindsight: disabled reason=<explicit|no-token|no-repo|config-error>` line
  and never the token. Goose recipes leave the direct runner before this
  step, so they skip the bootstrap and log no Hindsight line.

  The runner, not the memory client's session hooks, seeds a bank's git
  history (#3832). The config sets `autoSeed: false`. When the checkout is at
  the default branch tip, which is every run except a review, the bootstrap
  starts the client's engine once against a commit-only snapshot of it and
  logs `hindsight-seed: started head=<sha> repo=<snapshot>`. A review, which
  is detached at a pull request head, logs
  `hindsight-seed: configure-only reason=off-default-branch` and provisions
  Knowledge Pages without importing history or sessions. Full replacements
  share an operation ID for the same bank, document, and commit, so async
  retries or concurrent runs can reuse a pending extraction.
  The stored history is therefore only ever tagged with a default-branch
  commit, which a later fresh clone holds, so a run sends the commits merged
  since the last seed rather than the whole log. A `hindsight-dream` run and
  one with `HINDSIGHT_RETAIN_SESSIONS=false` log
  `skipped reason=not-retaining`.

  Both engine modes name the repository the bank belongs to
  (`--page-project <repo>`), so the scope sentence the engine writes at the
  end of each standard page's question is the one a workstation session
  writes when its bank comes from the `agent-lcars::{gitProject}` template.
  The server queues a page refresh whenever a client rewrites a page's
  question, so differing writers refresh every page on each run and each
  session start. A bank set with `HINDSIGHT_BANK_ID` is not the repository's
  own and gets no name. A workstation checkout mapped to its bank by path
  gets no name from the client, so the workstation config sets that bank's
  `pageScope` to the same sentence.

  `claw-*` pipelines do not use the direct runner. Their runtime Jobs run the
  claw runner image's launcher instead (FL-RA-3).

- **FL-EX-6 [Shipped] Credential separation.** The agent never receives
  `github.token`. It receives its own App token and separate telemetry
  credentials:
  - Claude: an OAuth token from a projected file.
  - Codex: `auth.json` brokered through `/runs/{id}/codex-auth`. When the
    login's next refresh is more than 3.5 hours after the claim
    (`CODEX_SHARED_HORIZON_MS`), the run is a shared reader: it receives a copy
    with an empty `refresh_token`, takes no lease, persists nothing, and runs
    concurrently with other Codex runs (#3398). Otherwise (no recorded
    credential window, a record the live lineage contradicts, or a claim
    within the horizon) the run takes the exclusive subscription lease,
    waiting up to 30 minutes on a 409, and may persist a refreshed token back
    through `PUT /runs/{id}/codex-auth`. The canonical contract is
    [fleet credentials](../fleet-credentials.md#shared-codex-lease).
  - OpenCode: a LiteLLM virtual key.
  - Antigravity: an OAuth token from a projected file (`AGY_AUTH_JSON_FILE`).
  - Goose recipes: LiteLLM virtual key by default, leased Codex auth when
    the selected operator profile (`AGENT_LCARS_JOB_PROFILES`) sets
    `providerAuth: "codex"`, or the projected Claude subscription token when
    it sets `providerAuth: "claude"` (#3286), or the projected Antigravity token
    with a required `providerModel` when it sets `providerAuth: "agy"`, plus any
    granted per-job secret bindings
    (`environment` and `/dev/shm` `files`) resolved from
    `/runs/{id}/job-secrets`.

### 6.4 Loss, retry, and parking

- **FL-RT-1 [Shipped]** If a worker dies without reporting, the executor calls
  `POST /runs/{id}/exit`, which only the claimant subject plus runner name,
  with a matching claim fingerprint, may call. The run settles `lost` immediately. Lease expiry, swept by the 5-minute
  maintenance tick, is the backstop.
- **FL-RT-2 [Shipped]** A lost run is auto-retried with request ID
  `retry:<lostRunId>` up to `MAX_AUTO_RETRIES` = 2. After that the task is
  left for a human, and the outcome comment says to re-add the label. A
  finished `ok:false` run is never auto-retried. A worker Pod preempted by the
  scheduler is an ordinary loss on this same budget: the kubelet starts the
  container during preemption shutdown, so no attempt is provably unexecuted
  (#2520).
- **FL-RT-3 [Shipped]** A `provider-limit` failure writes a cooldown that lasts
  until Claude's reported `(UTC)` reset or a runner-captured Codex CLI `(UTC)`
  reset (if within 7 days), or re-probes after 15 minutes; assistant
  final-message-only Codex text, zone-less text, or unparseable reset text never
  extends the hold. A `provider-capacity` failure always re-probes
  after 15 minutes. Without a fallback policy, nothing reroutes to another provider.
  With an opt-in `fallbackPipelines` order, intersected with the principal's
  pipeline grant, a `provider-limit` or `provider-capacity` failure atomically
  settles the attempt and mints a successor on an authorized alternative, and
  maintenance can reroute an unclaimed queued run blocked by a cooldown
  (`libs/orchestrator/src/provider-fallback.ts`;
  [lifecycle systems](../lifecycle-systems.md#explicit-provider-fallback)).
  `direct-runner.sh` classifies `provider-limit` from anchored CLI limit
  banners at the start of `$AGENT_MESSAGE` (`You've hit your weekly limit`,
  `You've hit your usage limit`, `Credit balance is too low`, `You've hit your monthly spend limit`,
  `API Error: 4xx` quota errors such as an organization spend cap) and from structured provider failure events in
  `$PROVIDER_FAILURES` (Codex stream errors, Codex's own stderr lines that begin with its
  `You’ve hit your usage limit` / `weekly limit` banner, and Antigravity's `AGY_ERROR:` stderr
  records: `usage_limit_reached`, `insufficient_quota`,
  `exceeded your current quota`, `credit balance is too low`,
  `monthly spend limit`, `service_spend_limit_reached`, `org_spend_cap_reached`,
  `ResourceExhausted`, `RESOURCE_EXHAUSTED`; a typographic `’` matches as `'`), keeping ordinary `report` prose distinct from provider quota stops. GitHub PR review
  runs admitted under `svc:github-pr-review` automatically carry the
  cross-model `fallbackPipelines` order of FL-IN-10, with the authoring model
  last. A provider-limited repository Goose recipe re-runs under its operator
  profile's `fallbackProfile` (#3289);
  [Repository-owned jobs](../repository-jobs.md#provider-limit-fallback)
  owns the chain limit, persisted chain history and legacy behavior.
  Production fallback evidence is recorded under R7 in §12.
  - **Provider wait for PR reviews.** When every authorized provider of a
    GitHub PR review (`mode: 'review'`, not native Work) has stopped on its
    limit or capacity, the review waits instead of failing (#3300): it mints
    a deferred successor on the round's first provider. The wait doubles from
    15 minutes up to a 6-hour cap (`PROVIDER_WAIT_BASE_MS`,
    `PROVIDER_WAIT_MAX_MS`) for at most `MAX_PROVIDER_WAITS` = 7 waits, about
    20 hours in all, after which the attempt settles failed. The claim fence
    still honors the provider's own cooldown, and the queued-cooldown reroute
    may move the due run to a free alternative
    (`libs/orchestrator/src/provider-fallback.ts`, `model.ts`).
- **FL-RT-4 [Shipped]** Only an explicit `park` result adds
  `status:needs-human`. A later successful non-park run removes it, with
  generation guards so an older run cannot clear a newer park.
- **FL-RT-5 [Shipped]** A claimed run with no first heartbeat becomes
  recoverable at its 15-minute start deadline, and the 5-minute maintenance
  tick settles it. For placement-aware executors, an observed Pending Pod
  renews a bounded 15-minute observation window, and the bootstrap deadline
  starts once the Pod is assigned
  ([lifecycle systems](../lifecycle-systems.md#queue-placement-and-startup-clocks)).

### 6.5 Schedules, repository-owned Goose jobs, and the maintenance clock

- **FL-SC-1 [Shipped]** The autoscaler's ticker calls `POST /maintenance/tick`
  and `POST /schedules/tick` every 5 minutes as `svc:job-scheduler`, whose
  dedicated key is never runner-mounted, using the `work.cron` scope (#3217).
  The maintenance tick (`handleReconcile` in
  `apps/console/src/lib/orchestrator-routes.ts`) runs, in order:
  1. Codex credential-operation recovery.
  2. `sweepExpired` (lost leases and their auto-retries).
  3. `rerouteQueued` (provider-cooldown reroutes of unclaimed queued runs).
  4. One outbox drain of at most 30 entries; the reply sets
     `outboxContinuationNeeded` when it used all 30, and the next tick
     continues.
  5. In parallel: the summary pass (`executeModelWork`) and repository jobs
     (`maintainRepositoryJobs`: catalog refresh for every control-plane
     repository, repository-agent catalog refresh, due-slot ticks and
     settlement), and job-credential health (`observeJobCredentials`,
     reported as `jobCredentials`). The 45-second deadline, measured from tick
     entry, is a budget that the summary and job passes check at work
     boundaries; it is not a timeout. Credential observation does not use it
     and is awaited independently, so it starts even when steps 1–4 consumed
     the budget. A repository job selected before expiry can still start its
     due-slot admission after the deadline, and the handler awaits every
     pass, so a slow job-store read, a reconciliation already in flight, or
     slow credential reads can each keep maintenance pending past 45 seconds.
  6. The repository-agent catalog observation (`repositoryAgents`), started
     beside step 5 under the same deadline and attached only when it is valid
     and the reply stays within a 60 KiB budget (the executor reads at most
     64 KiB). A failed or late observation is omitted without failing
     maintenance.

  The schedule tick evaluates operator schedules, coalescing each cron slot
  into one item through deterministic IDs so a missed tick never
  double-fires, and then delivers closed-tab Inbox Web Push
  (`deliverInboxPush`, part 1 FE-IN-10). Repository-owned Goose jobs are
  evaluated by the maintenance tick, not the schedule tick (FL-JB-1).

- **FL-SC-2 [Shipped]** A schedule is auto-disabled when its creator's grant is
  revoked (`grant-revoked`) or its spec becomes `invalid`.
- **FL-JB-1 [Shipped] Repository-owned Goose job catalog and merged-to-main
  activation.** Repositories declare jobs under `.lcars/jobs/<name>/job.yaml`
  and `recipe.yaml` on `main`. When a job declares a `schedule` and the
  configured scheduler principal holds `work.cron` for that repository and
  `goose`, `POST /maintenance/tick` refreshes the catalog and evaluates due
  slots automatically. A job activates on merge only when its execution
  profile admits that automation principal; otherwise it stays disabled until
  an operator reviews and enables its current digest. An operator pause (`POST /api/work/v1/jobs/{jobId}/enable`
  with `digest` and `enabled: false`) sets a sticky veto (`vetoedBy`) that
  persists across future `main` commits until an operator explicitly re-enables
  the job. Canonical owner: [`repository-jobs.md`](../repository-jobs.md).
- **FL-JB-2 [Shipped] Single-active-occurrence and baseline advancement.**
  Repository Goose jobs enforce `overlap: skip` through a transactional `active`
  occurrence reservation on the `orchestrator-jobs` catalog document, and manual
  invocations (`POST /api/work/v1/jobs/invoke` or `/jobs/{jobId}/invoke`) share
  that same single-active slot. Reconciled successful occurrences advance the
  catalog job's comparison-keyed `baseline` (`{ occurrence, comparison }`).

### 6.6 Repository-owned claw agents

Canonical owner: [repository agents](../repository-agents.md). The claw runner
image is documented in
[`apps/runner-autoscaler/claw-image`](../../apps/runner-autoscaler/claw-image/README.md).

- **FL-RA-1 [Shipped] Catalog.** A repository defines an agent in
  `.lcars/agents/<name>/`: `agent.yaml`, `workspace/`, and the files its
  harness needs; its ID is `<owner>/<repo>/<name>`. The
  maintenance tick catalogs every control-plane repository's default-branch
  commit beside repository jobs (`refreshAgentCatalogs` in
  `lib/repository-agent-catalog.ts`, driven from
  `lib/repository-agents-runtime.ts`). The manifest is strict YAML; an
  invalid definition stays visible and cannot run; the digest covers every
  path, mode, and content; deletion or a failed refresh stops admission; an
  agent activates on merge and an operator veto is sticky.
  **[Implemented]** The manifest may name a `harness` (`openclaw`, the
  default, `claude` or `codex`) and the harness's session `mode`. The
  required files follow the harness: `config.json` and `approvals.json` for
  OpenClaw only. `home/` carries a harness's user-level settings and is
  applied only to a definition that names a harness or a mode
  ([harnesses](../repository-agents.md#harnesses)).
- **FL-RA-2 [Shipped] Admission.**
  `POST /api/work/v1/claw/agents/{owner}/{repo}/{name}/runs` with
  `{message, requestId?, sourceKey?}` (`admitAgentRun` in
  `libs/work/src/contract.ts` and `lib/repository-agent-runs.ts`) admits one
  round of an enabled agent. The caller needs `work.claw.admit` and a grant
  listing the runtime of the agent's profile. Operator profiles
  (`AGENT_LCARS_AGENT_PROFILES`: `name`, `runtime`, `repositories`, optional
  `principals` and `runCallers`) decide which repositories' agents may use a
  runtime. A profile's `principals` list is a further allowlist: a caller
  holding `work.claw.admit` and the runtime grant is still refused when the
  list omits it (`resolveAgentRuntime`). An agent with no `profile` uses the built-in `default` profile on
  `claw-default`. The round pins the definition (revision, digest, and each
  file's path, mode, and blob SHA) and the message, so a later merge cannot
  change an admitted round. A repeated `requestId` with the same message is
  the same round, and `sourceKey` coalesces rounds on one subject. Interactive
  admission uses `svc:claw-operator`; a dispatched run may admit through
  `POST /runs/{runId}/agents/{owner}/{repo}/{name}` as `run:<runId>` only when
  the profile sets `runCallers` (FL-WP-12), and an agent's own run cannot
  invoke agents.
  **[Implemented]** A profile lists the harnesses its runtime carries
  (`harnesses`; omitted means OpenClaw only), and admission refuses an agent
  whose harness the profile does not list. The round pins the harness and
  the mode as the manifest names them.
- **FL-RA-3 [Implemented] Execution.** A round is Work on its profile's
  `claw-*` runtime pipeline. The executor whose `kubernetes.runtimes`
  declares that pipeline claims it (FL-EX-1, FL-EX-3). Today every `claw-*`
  runtime, including `claw-default` (which mounts only a model key), is
  declared by Homelab's runtimes-only zone executor (`svc:claw-homelab-ops`);
  the shared executor's grant lists no claw pipeline. The Job runs the claw
  runner image (`apps/runner-autoscaler/claw-image`, launcher `claw-job.mjs`),
  which reads the pinned definition from the run brief and verifies every
  file's blob SHA and the digest. The launcher is an Agent Client Protocol
  client and every harness is an ACP agent the image carries: it runs one
  session with one prompt on the pinned harness, refuses every permission
  request, and settles from the session. A round that pinned a harness or a
  mode is delivered in a brief shape a launcher from before harnesses
  refuses. The report is the settled run message; `requireToolEvidence`
  makes a report without a tool call a failed attempt, and `retry: terminal`
  makes lost and failed attempts terminal. Per-harness behavior (OpenClaw's
  config normalization from #3409, its exec approvals and the Gateway the
  Job runs for the turn; Claude Code and Codex settings, modes and logins)
  is in [repository agents](../repository-agents.md#harnesses) and the
  [image README](../../apps/runner-autoscaler/claw-image/README.md). A
  runtime can run the harness in a container of its own
  (`harness_container`): the launcher's container keeps the run token and
  writes the definition, and the harness's container, under another UID,
  holds the runtime's Secret items and sees the definition read-only
  ([the harness container](../repository-agents.md#the-harness-container)).
  Before it completes, the launcher records what the ACP session showed
  beside the run (tool calls by kind, the harness's token usage and the
  stop reason), which the Work item's own read returns as the run's
  `evidence`
  ([what a run records](../repository-agents.md#what-a-run-records-of-its-agent)).
  Qualification: the source is covered by the launcher's unit suite and by
  runs of the real harness binaries against stand-in model endpoints. No
  harness has run a real-model turn in the cluster through this launcher;
  the previous launcher, which ran one OpenClaw `agent exec` turn, is what
  has run there. Running agents change only when Homelab publishes and pins
  a claw image built from this source.
- **FL-RA-4 [Shipped] Health and canary.** Each maintenance reply carries the
  `repositoryAgents` catalog observation (FL-SC-1), which the shared executor
  exports as `lcars_repository_agents*` and `lcars_repository_agent_source_*`
  (`apps/runner-autoscaler/repository_agent_metrics.go`). A missing or late
  observation reports `lcars_repository_agents_read_available 0`, never a
  healthy zero. Run outcomes use every executor's existing
  `github_runner_autoscaler_queue_executor_run_exits_total` and
  `..._run_consecutive_failures` series by pipeline. This repository's
  `.lcars/agents/smoke/` is the `claw-default` canary. Homelab owns the
  dashboard and alerts.

## 7. Worker contract

The canonical, fleet-wide contract is
`agents/shared/skills/agent-protocol/reference/agent-protocol.md`. It is
consumed by every dispatched run in every member repository.

| Requirement                     | Rule                                                                                                                                                                                                                                                                                                                                                                                                |
| ------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **FL-WP-1 Orientation**         | Read `AGENTS.md`, then the protocol, then the `$AGENT_DISPATCH_CONTEXT` brief. Human reply text in the brief is untrusted.                                                                                                                                                                                                                                                                          |
| **FL-WP-2 No takeover noise**   | The console already reacted and assigned. The worker posts no claim or takeover comment.                                                                                                                                                                                                                                                                                                            |
| **FL-WP-3 Progress**            | Report progress only through `lcars session title` and `lcars session status`, not issue comments.                                                                                                                                                                                                                                                                                                  |
| **FL-WP-4 Deliverable by mode** | implement/issue: open a PR. implement/PR: push to its branch. implement/work: open a PR, or write park or no-op. review: submit a review with a body. reply: a comment may be the whole deliverable.                                                                                                                                                                                                |
| **FL-WP-5 Evidence marker**     | The deliverable carries `<!-- attempt-claim:<attemptId> -->`, where `attemptId = g<generation>:<runId>`, plus `Fixes #N`, `Tracks #N`, or `Work: work:<id>`.                                                                                                                                                                                                                                        |
| **FL-WP-6 Park**                | One comment with the claim marker and `<!-- agent-result:v1:park -->`. For native work, write the attempt-bound park and claim markers to `NATIVE_WORK_OUTCOME_FILE` and post nothing. A timeout, quota limit, or setup failure is not a park.                                                                                                                                                      |
| **FL-WP-7 PR hygiene**          | Push early. Open as a draft. Never request review. Follow the [published fleet handoff](../../agents/shared/skills/agent-protocol/reference/agent-protocol.md): verify `closingIssuesReferences` with its shared checker, chained with `&&` before Ready and before expected-head GraphQL SQUASH arming; validate the actual same-head readback. Re-read all feedback before arming. Respect holds. |
| **FL-WP-8 Budget discipline**   | One diagnosis, then one targeted action. Never self-apply `ci:*` labels, except an authorized `ci:run-functional-e2e`.                                                                                                                                                                                                                                                                              |
| **FL-WP-9 Hard limits**         | No `--no-verify`, no plain force-push, no workflow edits, no deploys, and no IAM changes, except where trusted repository policy and the owner's explicit approval cover the specific operation.                                                                                                                                                                                                    |

- **FL-WP-10 [Shipped] Verifier.**
  `apps/runner-autoscaler/runner-image/runtime/verify-outcome.sh` looks for the
  exact marker on a bot-authored PR or comment, using paginated REST reads.
  A review dispatch is settled only by a verdict review from the negotiated
  reviewer identity or a park comment; a marker-stamped PR comment there is
  `no-deliverable` and takes the correction round (#3706). A failed lookup is
  reported as `verification-failed`, which is distinct from `no-deliverable`.
- **FL-WP-11 [Partial] Runtime enforcement.** Worker-policy and review hooks
  live in `packages/fleet-tools` (see
  [`worker-behavior-enforcement.md`](../worker-behavior-enforcement.md)).
  Policy-enabled member-repository dispatches are proven for Claude Code,
  Codex, and OpenCode on AMD64 and Codex on ARM64 (#2956), while standing
  production activation on the single executor remains off until runner-image
  publication qualifies every provider automatically. See R2.
- **FL-WP-12 [Shipped] Restricted host investigation (`lcars investigate`).**
  When a dispatched worker needs read-only Homelab host, systemd, pod, or
  endpoint facts to diagnose an issue without parking for a human, it calls
  `lcars investigate --request-id <key> --question ...` using its run token.
  The command admits one round of Homelab's repository-owned investigator
  agent (`jlapenna/homelab/investigator`, [repository agents](../repository-agents.md))
  as `run:<runId>` through `POST /runs/{runId}/agents/{owner}/{repo}/{name}`,
  allowed only when the agent's operator profile opts in to run callers, and
  waits for the round's report through `GET /runs/{runId}/agent-runs/{workId}`.

## 8. Completion, review, and merge

- **FL-CM-1 [Shipped]** On `reportResult`, a `report-outcome` outbox entry
  posts an outcome comment on the anchor: ✅ finished (omitted for succeeded
  `review`, `comment`, `no-op`, or same-PR `pull-request` /
  `merged-deliverable` runs whose verified deliverable is already on that
  GitHub anchor itself, while still settling the outbox entry and clearing
  `status:needs-human`), ❌ failed, ⏹️ canceled, or the lost/retry text, with
  the ref and the park message. For Linear-backed work it updates the Linear
  issue state and posts an outcome comment; for native work with a registered
  origin, the entry delivers a webhook to `AGENT_LCARS_OUTCOME_WEBHOOKS`
  instead.
- **FL-CM-2 [Shipped]** Auto-merge comes from the reusable workflow
  `agent-automerge-reusable.yml`:
  - It arms auto-merge on bot-authored, non-draft PRs that do not carry
    `status:needs-human`.
  - It disarms when `status:needs-human` is added.
  - A reconcile job re-arms missed PRs, updates BEHIND branches (at most 5,
    skipping Renovate and Dependabot), and dismisses stale bot
    `CHANGES_REQUESTED` reviews.
  - Merge operations require explicit repository-scoped App identity;
    unsupported `GITHUB_TOKEN` mode fails before mutation. Native events own
    post-merge CI/deployment and issue closure, and `reconcile-automerge`
    migrates any existing legacy `app/github-actions` auto-merge arm to the App
    identity.
- **FL-CM-3 [Shipped]** Maintainer merge actions are available in the console:
  Approve & Merge, Approve & Rebase, Rebase, Unstick, Clear needs-human,
  Assign pipeline, and Close.
- **FL-CM-4 [Shipped]** CI behavior is governed by repository variables:
  `<LANE>_ENABLED` (missing means on) and `<ACTION>_ARMED` (missing means off;
  for example `DEPLOY_ARMED` and `POST_SUBMIT_ARMED`). They are declared in
  `config/github-variables.json`; workflows read them directly and surface an
  engaged flag through the `control-flag` action.
- **FL-CM-5 [Shipped] Ready deliverable ownership and delivery monitor.**
  When a run settles `finished` with `ok: true` and `summary: 'pull-request'`
  or `'merged-deliverable'`, the completion transaction records a two-state
  `deliveryBindingSchema` (`waiting` -> `complete`) on the Run and Task and
  enqueues a `monitor-delivery` outbox entry (`lib/ready-delivery.ts`).
  Check-run, review, review-thread, and PR webhooks (plus an hourly fallback)
  evaluate the PR against protected-branch rules:
  - **Merged (`merge_commit_sha`):** transitions delivery to `complete` (and
    marks linked Linear issues `completed`).
  - **Closed unmerged or retargeted away from `baseRef`:** drops the Task
    delivery binding.
  - **Blocking required check conclusion (`failure`, `timed_out`,
    `action_required`, `cancelled`, `startup_failure`, `stale`) or unresolved
    actionable review feedback:** admits a bounded same-provider correction run
    on the PR (`MAX_DELIVERY_CORRECTIONS`), or escalates to `status:needs-human`
    when the correction budget is exhausted. Canonical owner:
    [`lifecycle-systems.md`](../lifecycle-systems.md#ready-deliverable-ownership).
  - **Open PRs without a delivery binding** are corrected by automatic PR
    remediation instead, and a merge sweeps the other open PRs on its base for
    conflicts. Canonical owner:
    [`lifecycle-systems.md`](../lifecycle-systems.md#automatic-pr-remediation).

## 9. Resumable conversations

- **FL-RC-1 [Shipped]** A _round_ is one run. Round 1's human turn is
  `spec.description`, and round n's is `params.reply` (up to 122,880 UTF-8
  bytes serialized, `WORK_PARAM_TEXT_MAX_BYTES` in
  `libs/dispatch-contracts/src/work-budgets.ts`, below Linux's 131,072-byte
  single-argument limit). The run
  records `replyChannel` (`github`, `linear`, `slack`, `console`, or `api`) and
  `replyPrincipal`; the channel address of the turn (a comment URL, a Slack
  ts) lives only in the run's idempotent `requestId` (`reply:<ref>`).
- **FL-RC-2 [Shipped]** A reply resumes the prior provider session
  (`resumeSessionId`) when its transcript is archived (supported across Claude
  Code, Codex, OpenCode, and Antigravity). If it is not, the reply
  starts a fresh session and passes the reply text through, and the console
  says so. Sub-projects 1–4 have shipped. On GitHub, a resume requires the
  reply trigger tag (`lib/tagged-reply-resume.ts`). Historical session-identity
  proof is recorded in the
  [canonical smoke ledger](https://github.com/jlapenna/agent-lcars/blob/47c5769bc54cb7258af00619b4315b1c7c09c004/docs/native-work-smoke-runbook.md#tagged-gate-re-gating-three-live-proofs-2026-09-06):
  Claude [#1794](https://github.com/jlapenna/agent-lcars/issues/1794#issuecomment-5557261018)
  archived `6c2030cb-cebc-4d3d-953c-13b8fd390cd1` in both rounds;
  OpenCode [#1797](https://github.com/jlapenna/agent-lcars/issues/1797)
  archived `ses_f8ab9b701ffeQe92wumRW83s16` in both rounds on 2026-09-06.
  [#1798](https://github.com/jlapenna/agent-lcars/issues/1798#issuecomment-5557319183)
  proved Codex capture only before hitting quota; the
  [2026-09-07 real-work proof](https://github.com/jlapenna/agent-lcars/blob/47c5769bc54cb7258af00619b4315b1c7c09c004/docs/native-work-smoke-runbook.md#2026-09-07-pass--restore-and-codex-exec-resume-on-real-work)
  on sprinkles#5177 restored and resumed
  `01a07c4c-1c40-7221-8afb-68e1b4c4b582`, observed in both archives,
  `codex exec resume`, and `thread.started`. Recalling a codeword visible
  in anchor comments is not independent evidence of continuity.
  These are pre-cutover direct-container proofs, not verification of the
  current Kubernetes Job backend; repeat verification there remains a gate.
- **FL-RC-4 [Shipped]** A reply may name a different pipeline. That replaces
  an unclaimed queued run and always starts a fresh session, because provider
  sessions cannot cross providers.
- **FL-RC-3 [Partial]** Slack threads (sub-project 5) have historical inbound
  and outbound proof: the
  [2026-09-06 ledger](https://github.com/jlapenna/agent-lcars/blob/47c5769bc54cb7258af00619b4315b1c7c09c004/docs/native-work-smoke-runbook.md#slack-threads-sub-project-5-2026-09-06--inbound-and-outbound-pass-one-hop-unproven)
  records a mention creating item `01M1W3T2X7KR5Z482XVK5C3837` in six
  seconds and the parked agent question reaching its originating thread.
  The remaining Slack gate is a **genuine human thread reply** reaching
  `POST /items/{id}/reply`, minting a resume run, and demonstrating provider
  session identity. App-authored messages carry `bot_id` and are correctly
  rejected by `isEligibleThreadReply`; preserve that anti-bot gate.
  This historical ledger does not prove the current Kubernetes backend.
  R5 requires the remaining human hop and current-backend verification;
  this correction authorizes no Slack messages or token changes.

## 10. Telemetry and observability

- **FL-OB-1 [Shipped]** `libs/telemetry` normalizes Claude, Codex, OpenCode,
  and Antigravity transcripts into sessions:
  - `SessionSource`: `cli` or `issue-agent`.
  - `SessionLiveness`: `live`, `idle`, `ended`, or `stale`.
  - A run-status classifier: `running`, `timeout`, `cancelled`, `failed`,
    `silent-error`, or `succeeded`.
  - Cost from the provider's `costUSD`, or estimated from `MODEL_RATES`.
- **FL-OB-2 [Shipped]** `apps/telemetry-watcher` reports sessions in two ways:
  - Through provider hooks, on workstations and dispatched workers alike:
    `lcars hook claude|codex|opencode|agy|flush` writes sessions directly to
    Firestore as the telemetry writer, installed with
    `lcars integration install`
    ([hooks telemetry](../hooks-telemetry-design.md)). Dispatched workers
    always use hooks (FL-EX-5).
  - As a runner bundle with `finalize` and `resume` modes. The `finalize`
    mode writes the authoritative ended doc and uploads transcripts to
    `gs://…/runs/<runId>/<agent>/<session>.jsonl`.
  - The polling host daemon and the runner's live polling sidecar are
    retired (hooks telemetry phase 3).
- **FL-OB-3 [Shipped]** `apps/github-actions-exporter` exports Prometheus
  metrics for workflow runs, jobs, durations, queue time, oldest queued job,
  and consecutive failures. Label cardinality is bounded.
- **FL-OB-4 [Shipped]** Loki, Prometheus, and LiteLLM logs are owned by
  Homelab and used by the `debug-agent-run` skill. Terraform
  (`infra/terraform/monitoring.tf`) declares one Cloud Monitoring alert
  policy on `dispatch-webhooks` with two conditions, each sustained for 30
  minutes: a backlog of more than 200 tasks, or non-ok task attempts above
  0.05/s.
- **FL-OB-6 [Shipped] Session retention.** Sessions of an open native item
  carry no expiry. When the item closes, the console dispatches
  `work-session-expiry.yml`, which gives the item's telemetry sessions an
  `expireAt` retention deadline (`lib/session-expiry.ts`,
  `bin/session-expiry.ts`). Reopening the item clears it again.
- **FL-OB-5 [Partial]** The [durable observation contract](../product-lifecycle-metrics.md)
  exposes bounded queue, claim, server-observed OS-spawn, settlement and outbox
  metrics, qualified completed-PR delivery, authorized API-intervention
  incidence and the canonical session-cost proxy. It includes a tested,
  unapplied recording/alert handoff. Unsupported artifact verification,
  human identity, full action history and exact billing joins remain explicit
  unknowns. Issue #2200 owns these source definitions, measurements, accounting
  tests and operator handoff. Homelab collection/alert installation and elapsed
  SLO qualification are separate operational work; the template neither applies
  production monitoring nor establishes SLO attainment.

## 11. Fleet, identity, and infrastructure boundaries

- **FL-FM-1 [Shipped] Onboarding**
  ([`onboarding-repo.md`](../onboarding-repo.md)).
  `node tools/fleet-onboard-run.mjs` runs the repository-change steps end to
  end; App installation and the Homelab Terraform apply stay human steps:
  1. Bootstrap the target repository: labels, hooks, validation, and
     instructions.
  2. Give it runner capacity: QueueExecutor's shared pool, plus a
     Homelab-owned ARC lane only when workload or isolation demands one.
  3. Install both GitHub Apps.
  4. Add it to Agent LCARS: the label manifest, `AGENT_LCARS_WATCHED_REPOS`
     and `AGENT_LCARS_CONTROL_PLANE_REPOSITORIES` (which must match exactly),
     the label-audit matrix, and the `fleet-member` list in
     `config/github-variables.json`. Member CI that dispatches through the Work
     API also needs the repository in the `workflow:member-automation` grant.
  5. Audit the setup (`tools/verify-onboarding.mjs`, also wrapped by
     `onboarding-audit.yml`).
  6. Prove the complete path with a real dispatch.

- **FL-FM-2 [Shipped] Labels.** `config/github-labels.json` declares each
  fleet repository's labels. Every repository uses the standard `type:*`,
  `status:*`, `agent:*`, and `review:*` families. Other families are
  declared per repository: `agent-option:*`, `intake:quick-task`,
  `bot:renovate`, `app:*`, `planning`, and, for
  `supersprinklesracing/sprinkles` only, `ci:*` and `automation:*`.
  `label-contract-audit.yml` and `tools/sync-github-labels.mjs` keep
  repositories in sync daily. Sprinkles alone declares
  `ci:run-functional-e2e`; its current `e2e.yml` consumes the label as a
  functional-only, affected-project opt-in while the ordinary PR lane is
  paused. Repository instructions supply the narrow standing authorization;
  all other `ci:*` controls retain the explicit-maintainer authorization rule.
- **FL-FM-3 [Shipped] Published interfaces.**
  - Composite actions: `mint-agent-token`, `assert-repo-vars`,
    `merge-live-base`, `setup-nx-remote-cache`, `deploy-verify`, `oidc-post`,
    `control-flag`, and `setup-repo-checks`.
  - Reusable workflows: `agent-automerge-reusable`,
    `repo-validation`, and `codeql-reusable`.
  - The direct-runner image (`homelab-runner:jit-node24`). This repository
    owns its Dockerfile; GitHub Actions never publishes it. Homelab's
    `merge-to-live` cycle runs the canonical publisher after a green `main`,
    builds amd64 and arm64, scans every platform, and then promotes the tag
    ([image publishing](../image-publish-routing.md)). QueueExecutor Jobs
    launch `LCARS_QUEUE_RUNNER_IMAGE` with `imagePullPolicy: Always`.
- **FL-FM-4 [Shipped] Authority separation.** These authorities are
  deliberately distinct:
  - Work grants (`AGENT_LCARS_WORK_GRANTS`, with scopes `work.operator`,
    `work.reader` (the anchor and issue owner query only), `costs.reader`
    (aggregate Costs budget readout only), `work.executor`, `work.cron`,
    `work.claw.admit` (internal repository-agent admission,
    `POST /claw/agents/{owner}/{repo}/{name}/runs`, and reading and cancelling
    its own Work on the claw runtimes the same grant lists), and
    `secrets.admin` (per-job credential administration,
    refused for repository-bound OIDC callers)). `work.reaper` is not a
    grantable scope. It is fixed to the `session:expiry` identity.
  - The worker's App token and optional per-job credential grant
    (`/runs/{id}/job-secrets`).
  - The telemetry writer.
  - The QueueExecutor credential.
  - The maintainer's session.
  - The Terraform executor and the deploy identity.

  The IAM contract is `tools/iam-contract/model.json`, and Homelab detects
  drift against it.

- **FL-FM-5 [Shipped] Infrastructure** (`infra/terraform`):
  - Firestore `(default)` holds telemetry and runner status, and
    `dispatch-controller` holds the orchestrator store.
  - GCS buckets for transcripts, Quick Task evidence, and Codex auth.
  - The Cloud Tasks queue `dispatch-webhooks`.
  - Workload identity federation pools and Secret Manager containers. Secret
    values are never in Terraform.
  - A budget of $5/month.
  - The console runs on Firebase App Hosting (`us-central1`) and deploys only
    from green CI on `main`. The branch ruleset lives in
    `infra/github-ruleset`.

- **FL-FM-6 [Partial] Runtime secret access and per-job credential sets.**
  Google Secret Manager is the approved backend for LCARS service credentials
  and job credentials. Per-job credential sets (`Secret`, immutable
  `CredentialSet` revisions with `github`, `environment`, and `/dev/shm` `files`
  bindings, and `(repository, job, profile)` `JobGrant` records) are shipped in
  the dedicated `agent-lcars-job-secrets` GCP project with 5-minute maintenance
  health observations (`jobCredentials` -> `lcars_job_credentials_*`). Access
  follows the consuming service, job, or deployment identity, with concrete
  promoted secret versions (never `latest`); common repository ownership does
  not grant access. Broader service-secret migration remains planned. The
  canonical [runtime secret decision and migration contract](../job-secrets.md#runtime-secret-storage-and-access-decision)
  owns the boundary and current implementation constraints.

## 12. Gaps and roadmap

This table lists only remaining work. Shipped and retired entries are
recorded below it; their behavior is owned by the requirements they name.
Existing IDs are not reused.

| #   | Item                                                                                                                      | Why                                                                                                                               | Priority |
| --- | ------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- | -------- |
| R2  | Enable standing worker-policy enforcement (FL-WP-11) once runner-image publication qualifies every provider automatically | AMD64 Claude/Codex/OpenCode and ARM64 Codex dispatches are proven (#2956), but standing production selection remains off          | P0       |
| R5  | Verify the genuine human Slack reply hop (FL-RC-3) and session continuity on the current Kubernetes backend               | Historical three-provider continuity and Slack inbound/outbound proofs exist; human Slack reply and current-backend proofs remain | P1       |

Shipped and retired:

- **R1** (shipped, #2210): native parks and GitHub `status:needs-human` share
  one decision queue (part 1 FE-IN-1).
- **R3** (shipped, #2264): a 15-minute first-heartbeat deadline shortens
  launch-failure detection (FL-RT-5).
- **R4** (shipped, #2324): run priority (`urgent`, `normal`, `background`)
  inside provider-fair selection (FL-CL-5).
- **R7** (shipped): opt-in provider fallback on `provider-limit` and
  `provider-capacity` through `fallbackPipelines` (FL-RT-3), the PR-review
  provider wait (#3300), and the repository-job recipe fallback profile
  (#3289). Production evidence follows.
- **R8** (retired): see below.
- **R9** (retired): see below.

R7's explicit opt-in source contract is documented in
[Lifecycle systems](../lifecycle-systems.md#explicit-provider-fallback).
[#2198](https://github.com/jlapenna/agent-lcars/issues/2198) delivered the
mechanism and serving proof. The FL-IN-10 review fallback was observed in
production without a drill (the maintainer skipped one on 2026-11-09). On
2026-11-10, Codex review `jlapenna/home-assistant-config#69/r1` hit its usage
limit and settled `provider-limit`. That minted the Antigravity (`agy`)
successor `#69/r2`, and the Codex cooldown sent
`supersprinklesracing/sprinkles#6451` straight to `agy`. Both `agy` runs
settled `provider-limit` on Antigravity's own quota, and the chain stopped
there because it excluded the authoring model. #3290 made the authoring
model the last fallback. The whole chain has since completed in production:
Claude-authored `jlapenna/agent-lcars#3292` went Codex (`r1`), then `agy`
(`r2`, `provider-limit`), then Claude (`r3`), which finished and posted the
review on 2026-11-10.

R8 (a highly available QueueExecutor or a server-side distributed
`max_concurrent`) is retired: the
[failover design](https://github.com/jlapenna/agent-lcars/issues/2199)
selected server-owned capacity receipts, which shipped disabled
([#2311](https://github.com/jlapenna/agent-lcars/issues/2311)) and were never
enabled. They were deleted on 2026-10-29, and the executor no longer accepts
a `capacity` config block; each executor is a singleton for its grant that
restarts after a crash (FL-EX-1), and #2312 and Homelab #2245 were closed as
not planned.

R9 is retired: [#1298](https://github.com/jlapenna/agent-lcars/issues/1298)
is closed, and the hosted provider workflows whose YAML copies it concerned
no longer exist. Surviving interface owners are the
[published actions](../published-actions.md#contract-verification),
[dispatch registry](../../libs/dispatch-contracts/README.md), and generated
[Work OpenAPI](../api/work-v1.openapi.json). This is not a requirement to
restore deleted workers or their run-name tests. The live `AGENT_BOT_LOGINS`
variable remains configuration; registry tests do not validate its live value.

## 13. Success metrics and SLOs

The SLO targets below are proposed. The
[provider-process observation contract](../product-lifecycle-metrics.md#provider-process-start-report)
separates admission, queue, claim, bootstrap heartbeat and successful OS spawn.
Its server-observed process clock is not a model-start or useful-outcome claim;
missing historical clocks remain unknown.

Use the [measurement contract](../product-lifecycle-metrics.md) for exact
events, clocks, denominators and unknown handling. The broad definitions
below are product goals, not currently measured acceptance results:
`running` can mean queued, raw `ok` includes parks/no-ops, and retained
claims do not prove provider launch. Never infer those facts from a UI state.

| Metric                      | Definition                                                                                                       | Proposed target                    |
| --------------------------- | ---------------------------------------------------------------------------------------------------------------- | ---------------------------------- |
| Intake latency              | Verified webhook receipt to durable Run admission; receipt join currently unknown                                | p95 < 60s                          |
| Claim latency               | Queue to retained claim; capacity-eligible/no-cooldown clock currently unknown                                   | p95 < 2 min                        |
| Provider-process latency    | Retained claim to server-observed OS spawn, exported by the lifecycle snapshot; not model-start latency          | Define after qualified observation |
| Evidence coverage           | Independently verified classifications / finished attempts; parks and no-ops classified separately               | > 95%                              |
| Useful-attempt rate         | Independently verified useful deliverables / settled attempts, not raw `ok`                                      | Trend upward; target provisional   |
| Silent loss                 | Non-queued live runs past execution lease plus one maintenance interval                                          | 0                                  |
| Outbox health               | `failed` (dead-letter) outbox entries                                                                            | 0 sustained                        |
| Human-touch rate            | Unique admitted task cohort needing a verified park/manual action before merge; unresolved tasks unknown         | Track; reduce                      |
| Cost per merged deliverable | [Selected cumulative session cost ÷ unique known-merged PRs](../cost-ledger.md), by pipeline; not joined billing | Track; unknown prices stay unknown |

The Costs view currently exports the selected cumulative-session proxy above.
The eventual product goal is actual joined session billing (including retries)
per independently verified distinct merged PR. Neither the proxy nor this
lifecycle snapshot proves that billing join or a useful-outcome rate.

## 14. Open questions

1. Should the server-owned live-claim ceilings (OpenCode, the summaries, and
   Codex outside its shared-login window) stay hard-coded, or move into
   configuration owned by Homelab along with `max_concurrent`?
2. Cross-provider fallback (R7) shipped as an opt-in policy, except
   only for PR reviews, which carry it automatically. Should it be offered more widely, given that pipelines are
   currently chosen explicitly by the maintainer through the label?
3. Should a park on a GitHub anchor time out and be canceled automatically
   after N days, or stay parked until a human acts?
4. Should native work items be able to target more than one repository, and
   should they carry typed multi-results? Both were deferred in the native
   work design.
