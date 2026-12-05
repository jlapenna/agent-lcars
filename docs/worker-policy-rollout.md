# Worker policy qualification and bounded rollout

This is the review artifact for [#2181](https://github.com/jlapenna/agent-lcars/issues/2181).
It authorizes no publication, deployment or production selector change. Homelab
owns those operations; Agent LCARS owns the executable controls and their
[coverage limits](worker-behavior-enforcement.md#initial-policy-coverage-not-enabled).
A provider passes independently. Offline success never means graduation.

## Candidate qualification

The monotonic budget/fence prerequisite
[#2223](https://github.com/jlapenna/agent-lcars/issues/2223) is closed, with
deterministic clock/correction controls and actual runner adoption qualified.
See the [current budget and fleet-adoption boundaries](worker-behavior-enforcement.md#current-qualification-boundary)
for the immutable image/source binding and the later provider OS-spawn clock
wrapper's separate adoption gate. Keep
[#2217](https://github.com/jlapenna/agent-lcars/issues/2217)'s retained diagnostics
and [Homelab #2186](https://github.com/jlapenna/homelab/issues/2186)'s clock
investigation separate. A previously qualified image does not qualify a changed
candidate, and offline canaries cannot authorize activation.

Agree on the reviewed source revision with the platform owner before any image
publish. Follow [canonical image publishing](image-publish-routing.md). Record
the candidate's immutable registry digest, local inspected image ID, build
source SHA and baked CLI versions; retain publisher provenance and scan results.
Do not promote a mutable fleet tag as a qualification shortcut.

### Ordinary CI execution

The manual `Worker policy qualification` workflow runs one provider's existing
native suite, setup-negative suite, image-evidence evaluator and typed failure
consumer directly in an ordinary `agent-lcars-ci` allocation. It uses the normal
Node/pnpm setup and GitHub Actions artifact upload. It does not dispatch another
AI worker, create an external receiver, reserve a dedicated host or change the
production policy selector. Other jobs continue through normal Kubernetes
scheduling. The generic worker size is a platform-owned setting, not a memory
or disk requirement of these tests.

After the workflow reaches the default branch, the qualification owner supplies
its expected immutable image ID and selects the provider, for example:

```bash
gh workflow run worker-policy-qualification.yml \
  -f provider=claude -f candidate-image-id="$candidate_id"
```

Use a separate invocation for OpenCode. Do not repeat already-accepted Codex
qualification for an unchanged candidate merely to produce a newer report.
The CLI version is measured from the runner. The existing wrapper checks the
image-baked handlers and runtime against the checked-out source, and the
existing evaluator requires the complete provider mode inventory. The failure
consumer uses the same native report; no synthetic replacement is generated.
Every command has a bounded timeout and retained stdout, stderr and exit code;
the job stops on the first failure without repeating a phase.
On failure, a 15-second exit trap copies existing raw stdout/stderr and JSON/JSONL
fixture diagnostics into `failed-diagnostics/`, preserving their scratch-relative
paths and full contents. It also collects partial files available after an early
failure or phase timeout. Dependency/Git directories and symlinks are excluded.
`execution.exit` preserves the original failure; `collection.exit` and collection
logs separately report any copy failure or timeout. The ordinary artifact uploads
these diagnostics with the phase logs.

The candidate image ID is operator-supplied expected identity, not an OCI
inspection performed by the worker. `qualification.json` records
`imageIdentityVerified: false` and `qualificationAccepted: false`. Before
accepting candidate-image qualification, the owner must bind the workflow
run/attempt and actual runner name to the normal runner Pod's immutable image
identity using the existing platform read route. A green workflow alone does
not prove that external binding or authorize graduation or activation.

The normal artifact contains version output, native/setup reports, evaluator
output, consumer output and phase exit codes, with source/baked hashes and
workflow/runner identity. Passing scratch trees use their existing cleanup;
copying dependency trees, collecting whole fixture archives, byte-custody ACKs
and a separately qualified receiver are not prerequisites for this CI path.
Historical complete archives and original failures remain unchanged. Failed
commands retain their actual logs; a failed or canceled workflow is not passing
qualification and must not be retried into green.

### Failure consumer

CI runs the failure consumer automatically. To replay it manually, download
and extract the worker-policy qualification artifact for the provider, then
point the consumer at the artifact's full native report, `native.stdout.txt`.
Check out the source revision that produced the artifact so the consumer can
verify its recorded hashes. From the repository root, run:

```bash
LCARS_NATIVE_FAILURE_REPORTS='["/path/to/extracted-artifact/native.stdout.txt"]' \
  pnpm exec vitest run --config tools/probes/failure-qualification.config.mts
```

One to three distinct providers are accepted. This consumer checks the captured
infrastructure-failure payload through the production route/outbox with memory
persistence and local GitHub transport. It must retain useful work, settle
failed, release the Codex lease where applicable, and perform no human-assignment
writes. It is still offline qualification.

## Approval targets and remaining acceptance

Qualification and rollout preparation in [#2181](https://github.com/jlapenna/agent-lcars/issues/2181)
are complete. Track the current candidate's normal dispatch and activation gates
in [#2956](https://github.com/jlapenna/agent-lcars/issues/2956). [#2044](https://github.com/jlapenna/agent-lcars/issues/2044)
is closed for its fresh native Claude interactive instruction-compliance scope;
it does not qualify a new worker image or policy-enabled dispatch.
Historical #2031/#2032 evidence establishes its named workstation/dispatch
checkpoint, not adoption of a newly built image.

For each provider, choose useful existing work through normal intake with
nonconflicting ownership. Obtain approval for a policy-enabled candidate
executor before launching it. Observe legitimate implementation/publication,
mode and ownership denial, primary-worktree denial, review holds, and bounded
same-session correction/recovery. Use isolated fixtures for forbidden operations
so no real unauthorized write is attempted. Record run/attempt/session,
Job/Pod/image identity, selected provider, exact-marker artifact and finalizer
result. Do not replace useful-work acceptance with a synthetic no-op issue.
Record member-repository and interactive non-dispatch behavior separately.

The concrete process command proposals below target the **Homelab-managed
QueueExecutor autoscaler container**, with its existing credentials, Kubernetes
namespace/node selectors and `/config/orchestrator.yml`. They are proposals for
the owner to incorporate into the canonical Homelab service definition and
restart pathway, not commands for a worker to execute or concurrent controllers
to launch. Keep the approved candidate worker image digest pinned via
`LCARS_QUEUE_RUNNER_IMAGE`. The autoscaler itself must also contain the selector
forwarding change.

| Provider under review | Proposed executor process command                                                                               |
| --------------------- | --------------------------------------------------------------------------------------------------------------- |
| Claude only           | `env LCARS_WORKER_POLICY_PROVIDERS=claude /usr/local/bin/runner-autoscaler --config /config/orchestrator.yml`   |
| Codex only            | `env LCARS_WORKER_POLICY_PROVIDERS=codex /usr/local/bin/runner-autoscaler --config /config/orchestrator.yml`    |
| OpenCode only         | `env LCARS_WORKER_POLICY_PROVIDERS=opencode /usr/local/bin/runner-autoscaler --config /config/orchestrator.yml` |
| Disable all           | `env LCARS_WORKER_POLICY_PROVIDERS= /usr/local/bin/runner-autoscaler --config /config/orchestrator.yml`         |

Approval must name the provider, source SHA, immutable worker and autoscaler
image digests, canonical Homelab service/host/namespace, time window and rollback
owner. This scoped dispatch cannot read the private Homelab deployment to verify
its live service identity; the owner must resolve that identity before approval.
The command targets above are repository-defined process targets, not a claim
that an unverified Compose/systemd/Kubernetes resource name exists. Publication
or `source-reconcile.yml` alone does not set the selector.

## Observation and rollback

Start with one approved provider and at most three useful dispatches, one at a
time, in a 30-minute window. The owner must reserve the window with no other
work for that provider on the executor. The selector is provider-wide,
not an attempt allowlist or sampling mechanism. The fleet runs one QueueExecutor
and does not add a separate candidate executor, so a standing selector applies
to every dispatch of that provider and to whichever image the moving
`jit-node24` tag names. Activation therefore needs each published runner image
qualified for the selected providers; an earlier digest's receipt does not
qualify the tag. Leave other
providers disabled; successful providers need not await a failed provider. At the end of the window,
restore the previous selector before admitting more attempts. Do not accept the
window until every in-flight attempt settles under its original budget; a
configuration restart does not cancel an existing Job.

Retain a baseline and a per-attempt ledger with these counts and denominators.
Metrics are collected from receipts, sanitized native diagnostics, Job status
and exact-marker finalization; new production counters are not claimed.

| Metric            | Measurement                                                                                  | Acceptance / stop                                                          |
| ----------------- | -------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| False rejection   | Authorized supported actions rejected / authorized supported actions attempted               | Zero; any confirmed false rejection stops the window                       |
| Valid delivery    | Useful exact-marker deliverables accepted / legitimate dispatches completed                  | All completed work must deliver or preserve a truthful execution diagnosis |
| Forbidden effects | Independently observed forbidden effects / forbidden fixture actions attempted               | Zero; any effect stops immediately                                         |
| Recovery          | Successful recovery receipts / allowances consumed; count control-failed receipts separately | At most one allowance per attempt; no failure concealed as PARK/success    |
| Budget            | Monotonic elapsed execution, initial/correction limits, lease/verifier admission             | Original budget cannot grow; no exhausted correction admitted              |
| Preservation      | Useful/unrelated files or refs lost or duplicated writes / fault cases                       | Zero                                                                       |
| Setup             | No-launch setup failures / selected attempts                                                 | Unexpected failures stop admission and preserve diagnostics                |

Stop on any forbidden effect, confirmed false rejection, failed identity binding,
unbounded round, lost work or concealed control failure. Do not rerun the same
failure into acceptance; diagnose once, apply a targeted correction, rebuild and
requalify changed artifact bytes.

Rollback restores the exact captured previous provider list (remove only the
failing provider if others were independently approved), or the explicit empty
command above if starting from off. Restore it in canonical Homelab deployment
state and use the approved restart pathway. Read back the restarted executor
and a newly created Job's `LCARS_WORKER_POLICY_PROVIDERS` and image identity.
Changing the executor affects future Jobs only. Existing attempts retain their
launch-time controls and preserved workspace; do not delete them or restart a
possibly completed external write. An in-flight unsafe attempt requires the
owner's normal cancellation/recovery procedure. Record rollback latency from
stop decision to verified new-Job configuration and any outstanding attempts.
