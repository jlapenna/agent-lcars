# runner-autoscaler

Go source for the LCARS queue executor: a long-running process that polls
the console's Work API and launches ephemeral "direct-runner" Kubernetes
Jobs for admitted work items. Also includes `runner-image/` and
`control-plane-image/` (Dockerfiles for images still consumed by Actions
Runner Controller pods on k3s) and is a sibling of `tools/e2e-runner/`.

This package used to also run a custom multi-scale-set GitHub Actions
runner-fleet control plane (independent GitHub scale-set listeners across
`supersprinklesracing/sprinkles` and `jlapenna/agent-lcars`, with its own
host-load-aware placement, degradation ladder, drain semantics, and restart
checkpoint). Every GitHub Actions runner lane has migrated onto Actions
Runner Controller (homelab#1623); that scale-set runner management was
retired in Phase 3 of that issue. The queue executor below is this process's
only remaining job.

Kubernetes Jobs are the only execution backend. The former Docker backend
(SSH/Docker host inventory, per-host bind-probe preflight and readiness gates,
Docker image refresh, container recovery, and the exited-container sweep) was
removed once production ran only Kubernetes.

This Go module is an Nx application managed by
[`@naxodev/gonx`](https://gonx.naxo.dev/). GoNx infers the standard Go
targets and dependencies from `go.mod`, so local validation, CI, caching,
and affected-project detection all run through the workspace task graph.

## Build & test

```sh
./tools/nx build @agent-lcars/runner-autoscaler
./tools/nx test @agent-lcars/runner-autoscaler
./tools/nx typecheck @agent-lcars/runner-autoscaler
```

The Nx `build` target explicitly passes `-buildvcs=false`. Go 1.26's
automatic VCS stamping can resolve the wrong Git directory from a linked
worktree and fail an otherwise valid build. The autoscaler does not inspect
Go's embedded VCS settings at runtime, and the production Docker build already
copies only the Go sources into its build stage (not `.git`), so it does not
provide those settings either. Keeping the Nx artifact consistent with that
production boundary makes builds deterministic without discarding runtime
metadata that any consumer uses.

## Configuration

Optional `arc_lanes` entries publish listener capacity to the console using
the existing telemetry writer (`AGENT_LCARS_AUTOSCALER_STATUS_ENABLED=true`):

```yaml
arc_lanes:
  - name: example-ci
    registration_url: https://github.com/example/repository
    metrics_url: http://cluster.example:30081/metrics
```

Derive this list from the deployment's ARC lane inventory. Each listener is
fetched independently every ten seconds with a five-second deadline. Complete
capacity snapshots use `schemaVersion: 3`, `kind: arc-lane` in `runner-status`;
failed or incomplete scrapes are never written, so the last complete
snapshot expires after three minutes. Pending jobs mean
`max(assigned - running, 0)`, while desired, registered, idle and maximum
runners retain ARC's own semantics. They are separate from Kubernetes Pending
pods and from QueueExecutor's native Work capacity.

A snapshot may also carry `jobStartup`: the listener's
`gha_job_startup_duration_seconds` histogram, summed across label sets, as
one cumulative-count vector per recorded minute over the last 30 minutes
(`bounds` are the finite bucket bounds in seconds, and each interval's last
count is the `+Inf` bucket), plus `startedAt`, when the oldest interval
began. The console's Shuttlebay sums lanes
per minute for CI wait p50. Each autoscaler replica keeps the window in
memory. It is absent until two snapshots are known. A listener restart, a
vanished histogram, a bucket-layout change or a gap of more than two minutes
in successful scrapes starts it again rather than publishing a delta across
the reset. A malformed histogram drops only `jobStartup`; the lane's capacity
snapshot is still written. A listener that has reported no job
start since it began exposes no histogram, so it publishes no window.

The executor's own status document carries `workApiLatency` in the same
window shape: the response times (request sent to response headers) of
every Work API call this process makes, timed by a wrapper around Go's
default HTTP transport, which all of its Work API clients use. A call that
hits its deadline is recorded at the time it waited; other failures without
a response are not. The console reads it for Work API
p95.

Once the Kubernetes preflight passes, the executor also publishes `hosts`
(`schemaVersion: 1`, `kind: hosts`): every node with its allocatable CPU and
memory, Ready and cordon state, the summed requests of pods still occupying
it (counted like `nodesFit`) and its ARC runner and queue Job pod counts. It
uses the executor's existing `nodes`/`pods` list grant. A failed read
publishes nothing, so the document expires. Where metrics-server has sampled
a node, the host also carries `usedCpuMillis` and `usedMemoryBytes`. That
read needs `list` on `metrics.k8s.io` `nodes`, granted by Homelab's
`lcars-queue-capacity-reader` role. Without the grant or metrics-server, or
when the read fails, hosts publish requests alone: the console's Load column
then reads "requested", and the executor logs the failure once, when it
starts or changes. Load and usage changes ride the 60s heartbeat; a node
joining, leaving, going NotReady or being cordoned writes at once.

Each successful lane snapshot also carries `runnerHistory`: registered and
running counts at most once a minute over the last 30 minutes, for the
console's Runners online and Busy sparklines. A minute without a successful
scrape has no sample.

Each successful lane snapshot repeats `expectedLanes`: the sorted,
comma-separated DNS-label names from the validated `arc_lanes` configuration.
This bounded inventory uses the existing change/heartbeat write gate, with no
extra Firestore writes. Fleet totals require a consistent inventory and one
fresh snapshot per configured lane, including lanes that never published or
whose documents have been removed by TTL. During producer rollout, older
snapshots without inventory remain visible as individual Shuttlebay lanes but
cannot establish complete fleet totals; the console's CI runners figure,
Bridge's Shuttlebay summary and Shuttlebay report unavailable
until the current producer contract arrives. Homelab owns producer delivery.

`orchestrator.yml`'s whole schema is:

```yaml
version: 1
server:
  metrics_addr: 127.0.0.1:8080 # optional, this is the default
  log_level: info # optional, this is the default
  log_format: text # optional, this is the default
kubernetes: # required; see "Kubernetes Jobs" below
  namespace: lcars-work
  # ...
arc_lanes: [] # optional, see above
```

Decoding is strict: any other key, including the retired Docker backend's
`fleet` stanza and the scale-set manager's `github`, `registrations`,
`scale_sets` and `server.state_path`, fails startup and `--check-config` with
the decoder's "field not found" error, so a stale file can never be mistaken
for live configuration. Every value the executor uses is captured at startup;
applying a change needs a full daemon restart (homelab's `deploy.sh` runs
`--check-config` before every restart).

## LCARS live runner status

The queue executor can publish its current readiness and active-run count to
the LCARS console. It writes one bounded document
(`schemaVersion: 2`, `kind: "queue-executor"`) to the session store's existing
Firestore database — the id `AGENT_TELEMETRY_DATABASE_ID` names, which is the
project's `(default)`, not a database named `agent-telemetry`; the console
already has read-only access there. This keeps the console out of the launch
path and does not grant it a new writer role.

Publishing is deliberately opt-in and fail-soft. Set these only in the
homelab deployment, with the existing telemetry-writer credential mounted as
`GOOGLE_APPLICATION_CREDENTIALS`:

```sh
AGENT_LCARS_AUTOSCALER_STATUS_ENABLED=true
AGENT_TELEMETRY_PROJECT_ID=agent-lcars
AGENT_TELEMETRY_DATABASE_ID=(default)
GOOGLE_APPLICATION_CREDENTIALS=/run/secrets/telemetry-writer.json
```

The credential stays in the encrypted homelab secret store. A missing or
temporarily unavailable credential logs a warning and never blocks a claim or
launch. Health is sampled immediately on startup and then every 10 seconds,
but a sample is written to Firestore only when its content differs from the
last write or when the 60-second heartbeat is due. The console's Shuttlebay
panel receives each write through a server-sent stream backed by a Firestore
listener, not a poll, and stops presenting a snapshot as live after three
minutes (three heartbeats, also the document's TTL) without one. It reports only generic worker health: readiness,
configured `max_concurrent` capacity, and an unfinished-Job count when the
Job inventory can be read. It has no pipeline, repository, provider,
credential, or individual-run data -- queue lifecycle counts (queued,
claimed, running, and outcomes) remain the console's authoritative
orchestrator Run records, not autoscaler telemetry.

The scale-set runtime this process used to also run published one additional
document per scale set to the same collection (`schemaVersion: 1`); that
publication was retired along with the scale-set code itself. The console
ignores that retired shape and reads only current ARC lane and direct-executor
records, with the shared three-minute staleness window. GitHub Actions runner
capacity and direct agent Job occupancy are displayed separately.

## Queue executor (direct-mode runners)

Server-dispatched work: a goroutine that polls the console's `POST
/api/work/v1/runs/claim` every 15 seconds while it has capacity and, on a
successful claim, launches one direct-mode runner Job (not GitHub-registered,
one-shot). The console routes every admitted run through this one
server-authoritative executor; the run's pipeline selects only its provider
adapter after the queue has claimed it. Its environment is:

```sh
LCARS_CONSOLE_URL=https://lcars.jlapenna.net
LCARS_WORK_AUDIENCE=agent-lcars-work
GOOGLE_APPLICATION_CREDENTIALS=/run/secrets/telemetry-writer.json
LCARS_SCHEDULER_CREDENTIALS=/secrets/lcars/scheduler-key.json
LCARS_QUEUE_RUNNER_IMAGE=registry.example.com/homelab-runner:jit-node24
```

A process exit is not a deliverable. `runtime/worker-completion.sh` gives a
worker at most one same-session correction round: only after an exit-zero
round whose exact-marker lookup reports no deliverable, after the runner
rechecks its live lease, and within the round's original deadline (kernel
monotonic uptime, not wall-clock time). Its prompt carries the check's own
reason as bounded printable text. Provider errors, lookup failures,
terminal Work records and missing session identity never earn a correction.
Claude resumes its preallocated session ID, and the other harnesses the session
their driver reported.

`runtime/provider-drive.mjs` runs each round through the harness's programmatic
mode, with the harness's module in `runtime/drive/`
([provider drive](../../docs/lifecycle/provider-drive.md#provider-drive)). A worker Pod has 240 seconds after `SIGTERM` to interrupt the
harness, drain telemetry and finalize. The
driver and any harness server count toward the same 2 CPU / 6 GiB lane.

For a requested resume, the direct runner checks the restored file is
nonempty or the OpenCode import returned the requested session ID. Empty
output or an error stops execution and reports a setup failure. The shared
`restore_session` helper reports success or failure once by heartbeat before
provider startup. Pi calls the sidecar directly and checks for a nonempty
file without reporting a restore heartbeat. Losing that
observation does not turn a restore failure into a fresh run or prevent a
successful restore from proceeding.

Before the provider starts, `runtime/prepare-dispatch.sh` writes the run
brief and exports the trusted documents the prompt names, all resolved from
the baked skill tree beside the runtime helpers, never from the checkout:

- `AGENT_DISPATCH_CONTEXT`: the JSON brief.
- `AGENT_PROTOCOL_PATH`: the shared protocol, `reference/agent-protocol.md`.
- `AGENT_PROTOCOL_IMPLEMENT_PATH`: its implementation companion,
  `reference/implement.md`, for every mode except `review`. The prompt does
  not ask a report run to read it, unless an event resumed the run.
- `AGENT_REVIEW_PATH`: the review procedure, for `review` only (`opencode.md`
  for OpenCode and Pi, otherwise `README.md`).

A missing or empty file fails the dispatch. The runner's initial prompts list
the reading order. A review reads `AGENTS.md`, the protocol and the review
procedure. An implementation, a reply without a resumed session and an event
without one read `AGENTS.md`, the protocol and its implementation companion.
Each new briefing asks for each file once, in its own read. Each protocol file
stays under the per-file byte budgets in
`tools/contract-tests/protocol-reading-budget.test.ts`, so one read returns it
whole on every provider.

The direct runner selects one deliverable from the trusted dispatch fields.
Reply and event context can change what the agent works on, but cannot select
the deliverable. A resumed session gets the new turn. A fresh session also
gets the briefing. The single correction round keeps the same deliverable,
attempt and deadline.

- Implementation can deliver a PR, a justified no-op or a park. A human-owned
  PR needs a stamped comment after a push.
  A GitHub reply that only answers a question can deliver the answer in
  one stamped comment. On native Work it sends the answer with
  `lcars work say` and records a no-op. If that Work has an unmerged PR that
  still needs something, the no-op is refused
  ([ready delivery](../../docs/lifecycle/ready-delivery.md)), so the reply then
  finishes that PR or parks. It leaves a draft or unarmed PR unchanged and
  parks, naming who releases it, unless the reply asks to finish it.
- An initial draft request (`draftHandoff` in the Console's brief) reaches the
  agent only through its prompt, which then asks for an unarmed draft PR.
- Native report Work makes no GitHub write, except the follow-up issues its job
  profile documents (`followUpIssues` in the Console's brief). It gets the private file markers, full answer and recovery
  instructions without the implementation PR ending. A real blocker or a
  justified no-op still uses the two-line outcome record, and the correction
  round restates it. A job prompt may name a failure to park on, such as a
  failed scan.
- Review uses the Console and the assigned commit. Only an explicit Console
  supersession response ends the review without a verdict or park. Never
  infer that outcome from a generic conflict or a claim in task content.
  The [review lifecycle](../../docs/lifecycle-systems.md) owns settlement.

A fresh briefing names the task on one line, `Task title (untrusted): <title>`,
taken from the brief's `anchor.title` with control characters and repeated
spaces collapsed. Hindsight searches a run's first prompt, and the rest of a
briefing is the same for every run, so without that line each run recalled
notes about dispatch procedure instead of its task. `hindsight-bootstrap.sh`
sets the client's `injectQueryStrip` to drop every other line of a prompt that
has a title line, so memory is searched with the title alone. A turn that resumes a
session with a reply or an event has no title line and is searched as written.
The setting changes only the search text: the saved session includes the title
line.

Run `bash apps/runner-autoscaler/runner-image/dispatch-prompts.test.sh` for
offline cases covering initial dispatch, resumption and correction. These
checks evaluate the instructions passed to a provider. The direct-runner
fixtures separately check publication and settlement with simulated providers.

Every pipeline reports live telemetry through provider hooks
([design](../../docs/hooks-telemetry-design.md), phase 3); there is no
selector. Claude, Codex, and Antigravity workers install `lcars` hook entries
after their own config exists; for OpenCode the image's `lcars-telemetry/`
plugin activates once the writer credentials path is exported. The worker fences
and drains the hook flusher before `runner finalize`, which writes the
authoritative final session doc. A worker that dies first never finalizes;
when the Work API settles that run `lost`, the executor marks the run's
still-`live`/`idle` session docs `ended` (best effort, only with status
publication enabled; `lost_run_sessions.go`). A missing credentials file or failed
install prints a `::warning::` and the run continues without live
telemetry; there is no polling sidecar fallback.

The poller starts only after the Kubernetes preflight below passes. A failed
preflight is retried with backoff (10 seconds doubling to 2 minutes) until it
passes, so an API server that is briefly unreachable at startup delays claiming
instead of leaving the executor misconfigured until its next restart. Once the
preflight passes, the poller sends a claim body containing only its runner
identity. The server derives claimable pipelines from the authenticated
`work.executor` grant; no autoscaler-local pipeline allowlist exists.

Admission is provider-aware. The server selects the FIFO head of the granted
pipeline with the fewest live claimed runs; provider-head age breaks occupancy
ties. This keeps a busy provider from taking the next released fleet slot while
another granted provider has fewer live claims. OpenCode and Pi share two live
claims because their sessions use the same local inference backend, and Codex is serialized because
its global subscription credential lease admits one session. Claude remains
bounded by `max_concurrent` and cluster capacity. The claim request cannot select pipelines or
change these server-owned limits.

This process has nothing else to run: an unconfigured queue executor (an
absent `LCARS_CONSOLE_URL`, or any required value missing) fails startup and
`--check-config` outright rather than running forever as a silent no-op.

### Kubernetes Jobs

The required top-level `kubernetes` section configures the backend. The
singleton controller uses the standard Kubernetes Go client; `kubeconfig`
selects a restricted external credential, and an omitted path uses in-cluster
ServiceAccount authentication.

```yaml
kubernetes:
  namespace: lcars-work
  kubeconfig: /run/secrets/queue-kubeconfig
  credentials_secret: lcars-runner-credentials
  service_account: lcars-direct-runner
  max_concurrent: 5
  node_selector:
    kubernetes.io/os: linux
  requests: { cpu: '2', memory: 6Gi, ephemeral-storage: 24Gi }
  limits: { cpu: '2', memory: 6Gi, ephemeral-storage: 24Gi }
  # Optional smaller shape for provider `review` runs (requests equal limits, within `requests`):
  review_resources: { cpu: '1', memory: 2Gi, ephemeral-storage: 12Gi }
```

The deployment owns namespace, RBAC, node labels/readiness taints, Secret values,
and resource sizing. Every complete job is capped at 2 CPU, 6 GiB RAM and
40 GiB storage; smaller lane limits still apply. Requests equal enforced limits,
including setup, helpers, services, caches, images and scratch. Reduce oversized
allocations and run within those caps, preserving failures rather than raising
limits. The controller requires namespace Jobs
`get,list,create,update,delete`, namespace Secrets `get,create`, and cluster
Nodes/Pods `list`, plus `get` on the configured worker ServiceAccount. Its
credential never reaches worker pods. Startup verifies the account exists and
write grants are allowed before claiming. `--check-config` performs the same
read-only API inventory and permission preflight before a deployment stops its
previous controller; it creates no Jobs, Secrets or workers. Preflight checks
that the provider Secret has nonempty `telemetry-writer.json`,
`claude-code-oauth-token`, and `opencode-llm-api-key` keys (`antigravity-oauth-token`
is projected only into `agy` pods, and optional `hindsight-api-token` into
`/run/hindsight`). Each pod projects only the writer and its own provider key. Codex restores subscription credentials through the existing
Console broker and keeps rotating credentials/transcripts in a 64Mi memory
`emptyDir`. Workers disable ServiceAccount token mounting, run as uid/gid 1001,
and use no host paths, Docker socket, or SSH key.

Worker pods use `ClusterFirst` DNS with `ndots:1`. External bootstrap and provider
API names such as `chatgpt.com` are queried before Kubernetes search suffixes,
avoiding musl resolver failures on search responses. Bare cluster service names
still use the cluster search list. This default is part of the controller's Job
manifest; adopting it requires the published controller image, not a worker-image
rebuild, and applies to newly created Jobs.

Before claiming, the controller counts unfinished Jobs (including Pending or
suspended Jobs), reserves a process-local slot, and checks that a matching
node is Ready, uncordoned and tolerated and that its total allocatable
CPU/memory/storage/pod budget fits the Job shape. Ordinary claims compete with ARC through the native scheduler.
If exactly one Job has an unschedulable Pod, a direct executor with configured
`review_resources` can claim a legacy provider review when a single eligible
node has room after assigned requests and no eligible node currently fits the
waiting Pod. Shared executors can use this path alongside declared runtimes.
Recipe and Claw runs are ineligible for these slots. Only one such review can
run alongside the same unplaced Job at a time. Missing
Pods, uncertain inventory or two unplaced Jobs block further claims. The
existing concurrency and provider limits apply to both paths. API uncertainty
or no eligible node leaves work queued. Kubernetes makes the final placement
decision: another workload can still consume capacity between this
observation and scheduling. Optional
`tolerations` require explicit keys, `Exists` or `Equal`, and `NoSchedule`;
do not tolerate deployment readiness, inference-busy, or maintenance taints.
`max_concurrent` is a cluster-wide bound for the **singleton** queue controller,
not a distributed reservation protocol; do not overlap controller generations.
There is no failover executor: the capacity-receipt design for one
([R8](https://github.com/jlapenna/agent-lcars/issues/2199)) was
removed unused on 2026-10-29.

Each run has one deterministic Job name. The controller creates it suspended,
creates an immutable per-run token Secret owned by that exact Job, and resumes
it. Startup and normal poll ticks recover eligible incomplete handoffs on the
same Job. Each bounded conflict retry reads fresh state and validates the
original UID, run, runner, generation-1 suspended spec, owned immutable token,
and live run/lease through the read-only Work brief route. Previously executed,
re-suspended, deleting or mismatched Jobs are never resumed. An already
unsuspended Job is an idempotent success. An ambiguous create reads that same
name rather than allocating a replacement. Jobs use `restartPolicy: Never`,
`backoffLimit: 0`, `podReplacementPolicy: Failed`, and fail on disruption.
Kubernetes does not promise exactly-once process execution under every node
failure; Work API authentication, completion fencing and provider credential
leases remain authoritative. Jobs have a two-hour wall-clock deadline including scheduling and image pulls,
which bounds infrastructure launch waits independently of worker heartbeat
renewal or the 80-minute agent budget at which the runner stops the provider. Finished Jobs retain their
terminated pod logs for six hours through the Kubernetes TTL controller
(`ttlSecondsAfterFinished`), which is the only finished-Job retention. Until
then the node also keeps the pod's sandbox and exited containers; a day held
about 60 dead sandboxes on one busy node.
Normal 15-second recovery ticks retire original Jobs whose exact claim
has settled, including unsuspended Pending Jobs and a Job shell left when
the executor died between creating the Job and its Secret. The read-only
Work API `GET /runs/{runId}/claim-status` uses the existing executor identity
and requires the same claimant subject, pipeline grant, runner and SHA-256
token fingerprint. The fingerprint annotation is persisted on Job creation,
before its Secret, and verified on read-back; a Job without it names no claim
and is never retired or exit-reported. An expired but still-live run, an
ambiguous response, a missing credential, or a mismatched claim never
authorizes retirement. UID/resourceVersion preconditions and foreground
deletion protect replacements and concurrent spec changes; admission stays
closed while the deleting Job or nonterminal owned Pods remain. Executed or
re-suspended Jobs are never resumed. Recovery remains single-flight, with its
20-second sweep deadline, off the reservation/claim path. Its rotating cursor
resumes after the last attempted Job so slow early lookups cannot indefinitely
hide a later settled claim. Status token acquisition shares one outstanding
callback, returns promptly on sweep cancellation, and uses the real shared
source's bounded OAuth HTTP refresh.

A full process restart is required for backend, credentials, topology or
resource configuration changes. `--check-config` performs the environment
checks and the read-only Kubernetes preflight described above.

Each Job and its Pod carry the label `agent-lcars.priority` with the claimed
run's priority: `urgent`, `normal` or `background`. The claim response names it.
The executor sets no scheduling class. Homelab reads the label when the Pod is
created and decides the order
([homelab#5053](https://github.com/jlapenna/homelab/issues/5053)). A Pod without
the label came from a Console or executor older than this contract, or from a
value the executor does not know.

Homelab places `background` Pods with ordinary CI, so one can wait a long time.
It must not hold up other work: while the only waiting Pod is `background`, the
executor claims with `skipBackground`, and the Console returns only `urgent` and
`normal` runs. A second background run is not admitted until the first is placed.
A waiting `urgent` or `normal` Pod keeps the one-Pending gate: only a review that
fits the free room may pass it.

### Declared runtimes and zone executors

`kubernetes.runtimes` declares per-pipeline execution runtimes for the
[`claw` adapter](../../docs/superpowers/specs/2026-10-15-unified-work-dataflow-design.md#claw),
keyed by claimed pipeline name. When a claim returns a pipeline with an entry,
the Job is built from that entry alone; every other pipeline keeps the
direct-runner Job described above, unchanged. Entries come only from this
trusted configuration file; Work input never selects an image, resource,
Secret, key or environment value.

```yaml
kubernetes:
  namespace: homelab-ops-claw
  kubeconfig: /run/secrets/queue-kubeconfig
  service_account: claw-runner
  max_concurrent: 1
  node_selector:
    homelab.jlapenna.net/queue-runner: 'true'
  runtimes_only: true
  runtimes:
    claw-investigator:
      image: registry.example.com/openclaw@sha256:<64 hex>
      requests: { cpu: '2', memory: 3Gi, ephemeral-storage: 8Gi }
      limits: { cpu: '2', memory: 3Gi, ephemeral-storage: 8Gi }
      active_deadline_seconds: 3300
      secret_name: claw-investigator
      items:
        - { key: investigator-ssh-key, path: ssh/id_ed25519 }
        - { key: known-hosts, path: ssh/known_hosts }
        - { key: litellm-api-key, path: env/LITELLM_API_KEY }
      env:
        - { name: CLAW_AGENT, value: investigator }
      harness_container: true # optional; see below
```

A runtime mounts no agent definition: a repository-owned agent's pinned files
arrive in its run brief ([docs/repository-agents.md](../../docs/repository-agents.md)).
The retired `agent` ConfigMap block is an unknown key, which the strict decoder
refuses.

Validation refuses to start the executor unless:

- the runtime name matches `^claw-[a-z0-9-]+$`, so it can never shadow a
  provider pipeline;
- `image` is tagged (`<registry>/<repository>:<tag>`, pulled with `Always`) or
  pinned by digest (`<repository>@sha256:<64 hex>`, pulled with `IfNotPresent`);
- `requests` equal `limits` for `cpu`, `memory` and `ephemeral-storage`, all
  three present and within 2 CPU / 6 GiB / 40 GiB;
- `active_deadline_seconds` is at least 360 and strictly below the 7200 s run
  lease;
- `secret_name` is a valid Secret name other than `credentials_secret`, with at
  least one item. Item keys are valid keys. Paths are clean relative
  paths with no `.` segment and no segment starting with `..` (Kubernetes
  reserves `..data`). They do not repeat, and none is a parent of another
  (`ssh` alongside `ssh/id_ed25519`);
- declared `env` names, and the name after `env/` in each Secret item path
  (which the harness host exports as a variable), are valid and share one
  namespace without repeats. An `env/` path has exactly one segment after the
  prefix. Neither may be `RUNNER_MODE`, `CLAW_TURN_DEADLINE_SECONDS`,
  `NODE_OPTIONS`, `PATH`, `HOME`, `CLAW_HARNESS_SOCKET`, or any `LCARS_*` or
  `OPENCLAW_*` name;
- with `harness_container`, each limit is at least twice the launcher's
  share (below), so the harness gets at least as much as the launcher, and
  `env` does not set `CLAW_WORK_DIR`: the two containers share the definition
  at `/work/agent` only.

If the apiserver still refuses a Job spec as invalid, launch settles the claim
immediately rather than holding it until its placement deadline.

A runtime Job reuses the shared template (suspended single attempt, per-run
token Secret, non-root pod security context, `ndots:1` DNS, node selector and
tolerations) and differs only in:

- the container `claw` runs the declared image with `IfNotPresent` and its own
  entrypoint (no command or args override) and a read-only root filesystem;
- requests and limits are the runtime's, and the Pod deadline is
  `active_deadline_seconds`;
- the environment is exactly `RUNNER_MODE=claw`, `LCARS_RUN_ID`,
  `LCARS_CONSOLE_URL`, `LCARS_RUN_TOKEN` (from the per-Job run-token Secret),
  `CLAW_TURN_DEADLINE_SECONDS` (the Pod deadline minus 300 s, so the launcher's
  outer turn deadline ends first) and the declared `env`;
- the only Secret material is the declared items of `secret_name`, read-only
  at `/run/claw-secrets` (the harness host exports items under `env/` as
  environment variables for the harness, and with `harness_container` only
  the harness's container mounts them). Secret items stay 0440 and are never executable;
- `/work` is an `emptyDir` bounded by the runtime's ephemeral-storage limit
  (OpenClaw state, workspace copy, `HOME=/work/home`), and `/tmp` is a second
  `emptyDir`.

**`harness_container: true`** runs the agent's harness in a container of its
own, so that the pod, not the harness's settings, bounds what an agent can
reach ([the two sides](claw-image/README.md#trust-boundary-inside-the-pod)).
The Pod then has three containers from the runtime's image:

- `claw-home`, an init container run as the Pod's user: `mkdir -m 1775` of
  the three directories the others mount, the definition directory, `HOME`
  and the harness's `/work` scratch. A volume's own root belongs to root and
  is writable by every user without the sticky bit, so only a directory this
  user created can be sticky, or be a mount point the harness cannot rename.
  OpenClaw (2026.12.5 and later) also refuses its state database below such
  a root, so `openclaw doctor` exits 1 when `/work` is the volume's root.
- `harness`, a sidecar (an init container whose restart policy is `Always`):
  `node /opt/claw/claw-harness.mjs` as UID 1002 in the Pod's group. It alone
  mounts the declared Secret items and the `/work` scratch, and it mounts
  the definition read-only. Its environment is `CLAW_HARNESS_SOCKET` and the
  declared `env`. The kubelet starts it before the launcher and stops it
  when the launcher exits.
- `claw`, the launcher and the Pod's only regular container, so its exit
  decides the Pod's phase as before. It keeps `LCARS_RUN_TOKEN` and the rest
  of the run environment, adds `CLAW_HARNESS_SOCKET`, and mounts the
  definition and `HOME` writable. It mounts no Secret item and no scratch.

They share an `emptyDir` for the socket (`/run/claw`) and no PID namespace.
Each has a read-only root filesystem, no privilege escalation and no
capabilities. The launcher's container takes a fixed share of the runtime's
resources (100m CPU, 384Mi memory, 1Gi ephemeral storage) and the harness's
container the rest, so the Pod requests and is limited to exactly what the
runtime declares, and admission and node-fit accounting do not change. The
`/work` scratch is bounded by the harness's storage limit.

Sidecar containers need Kubernetes 1.29 or later, on the API server and on
the kubelet of every node a Job can land on: an earlier kubelet runs the
harness as an ordinary init container that never exits. The executor reads
the cluster's version and the kubelet version of every node its node
selector matches at startup, and refuses to start with the flag set when
either is older. It reads them once, so do not add an older node to a zone
with the flag set. From 1.29 to 1.32 sidecars are the `SidecarContainers`
feature gate, on by default; a cluster that turned it off must turn it back
on, which the executor cannot see. The flag also needs an
image that carries `claw-harness.mjs` and a passwd entry for UID 1002. An
earlier image has neither, so its harness container would not start and
every attempt on that runtime would fail. Set the flag per runtime after
that runtime's image is pinned, and clear it before pinning an earlier
image again. An executor from before this field refuses the key at startup,
because its configuration decoder is strict: deploy the executor first.

No runtime Job receives `telemetry-writer.json`, a provider key, the Hindsight
token or the Codex volatile volume. Its memory launch metric reads `isolated`,
and claim and launch metrics carry the runtime name as their `pipeline` label.

**Zone executors.** `runtimes_only: true` makes an executor serve only its
declared runtimes. It must not set `credentials_secret`, `requests` or
`limits`, and needs at least one runtime. It does not read
`LCARS_QUEUE_RUNNER_IMAGE`, does not require the legacy provider keys, and
refuses (and settles) any claim for a pipeline without a runtime entry. Its environment is `LCARS_CONSOLE_URL`,
`LCARS_WORK_AUDIENCE` and `GOOGLE_APPLICATION_CREDENTIALS` (the zone executor
principal's own key, whose `work.executor` grant admits only the zone's
pipelines). It runs no schedule or maintenance ticker, which belongs to the
shared executor: `LCARS_SCHEDULER_CREDENTIALS` must be unset, and startup and
`--check-config` refuse a zone executor that sets it. Preflight
requires every declared item of each runtime's Secret to be nonempty. A shared executor may also declare runtimes; it
then still requires its legacy keys.

**Capacity.** The claimed pipeline, and so the run's shape, is known only
after the claim. The pre-claim node-fit check, and the startup free-room
preflight, therefore use the per-resource maximum over every shape the
executor serves: the legacy `requests` unless `runtimes_only`, plus every
runtime's `requests`. `max_concurrent` and the one-pending-placement rule are
unchanged.

### Native schedule ticker

The shared executor process ticks native schedules through
`POST /api/work/v1/schedules/tick` once at startup and then every five
minutes. Required `LCARS_SCHEDULER_CREDENTIALS` points the schedule and
maintenance ticker at its dedicated service-account key
(`job-scheduler@agent-lcars.iam.gserviceaccount.com`) so the `work.cron` scope
and repository-job automatic activation (`#3217`) stay separate from the
runner-mounted `telemetry-writer.json` executor key. The Console grants `work.cron` exclusively to `svc:job-scheduler`; an unset
`LCARS_SCHEDULER_CREDENTIALS` fails `--check-config` closed, and an unreadable
or missing key file at `LCARS_SCHEDULER_CREDENTIALS` fails the schedule ticker
closed at runtime without falling back to `GOOGLE_APPLICATION_CREDENTIALS`.
`work.executor` alone cannot mint schedules, and `work.cron` cannot claim runs. This keeps schedule state and admission in the Work API and
removes GitHub Actions schedule delivery from the ingress path.
`github_runner_autoscaler_schedule_ticks_total` reports `success` and `error`
outcomes for operations monitoring. A `runtimes_only` zone executor runs no
ticker and refuses `LCARS_SCHEDULER_CREDENTIALS`
([zone executors](#declared-runtimes-and-zone-executors)).

The same cadence posts `POST /api/work/v1/maintenance/tick`, the Console's
bounded maintenance pass (context in
[docs/lifecycle-systems.md](../../docs/lifecycle-systems.md)). Its handler,
`handleReconcile` in `apps/console/src/lib/orchestrator-routes.ts`, is the
authority for the full step list and failure behavior: it recovers credential
operations, settles expired leases, reroutes queued work off cooling
providers, drains the dispatch outbox, runs model-work, repository-job and
job-credential passes, and attaches the optional repository-agent health
observation. A rejected pass fails the tick; per-entry outbox failures are
returned as `outboxDrainFailed` instead. Ticks are reported by
`github_runner_autoscaler_maintenance_ticks_total` and
`..._maintenance_last_success_timestamp_seconds`. Any HTTP 200 is a
successful tick: the Console owns outbox retry and dead-lettering, so
`outboxDrainFailed` entries in the response are logged as warnings, not
counted as tick errors.

Every healthy shared-executor replica performs this tick; there is
deliberately no host leader election. A `runtimes_only` zone executor runs no
schedule or maintenance ticker and refuses to start with
`LCARS_SCHEDULER_CREDENTIALS` set, so it cannot become a second schedule
owner (`runsScheduleTicker` in `queue_startup.go`). The Work API derives one deterministic item/request id
per `(scheduleId, due slot)` and the orchestrator persists it with
compare-and-set, so simultaneous ticks coalesce to one durable item and run.

Provider credentials stay behind the direct-runner adapter boundary: each
Claude, OpenCode, or Antigravity pod projects only its own key from the
credential Secret as a read-only file, never an environment value; Codex
receives no provider key and uses the run-token-authenticated Console broker
for its repository auth.json. The Secret's `opencode-llm-api-key` must hold the LiteLLM virtual
key (`OPENCODE_LLM_API_KEY`). The direct adapter
uses the baked, trusted `/usr/local/bin/opencode` binary, not its
GitHub Actions-only `github run` integration. `direct-runner.sh` defaults
`OPENCODE_MODEL` to `homelab/default` from the worker container environment
(the Kubernetes queue executor does not forward an `OPENCODE_MODEL` override
from the autoscaler process environment). The baked OpenCode config consumes the
read-only key file directly, rather than exporting the key to the OpenCode
process, so routine agent tool-shell environment inspection cannot recover it.

The direct runner clones the target repository at `$RUNNER_TEMP/checkout`
(`--filter=blob:none`, retrying transient clone or promisor-checkout failures up
to `CHECKOUT_CLONE_ATTEMPTS` attempts, default `4`, with doubling backoff
starting at `CHECKOUT_CLONE_RETRY_SECONDS`, default `5` seconds, after clearing
any partial directory) and discards it with the Pod. It exports that path to
recipes and providers
as `WORKSPACE` and as `REPO_DISPOSABLE_CHECKOUT`, repo-tools'
runtime-neutral disposable-checkout contract: `repo-require-worktree` lets
the agent branch and commit in place in that one checkout (never on `main`),
and every other checkout in the Pod stays guarded.

Before the provider starts, the direct runner synchronously initializes
OpenCode's local store with a pure session listing, bounded to 30 seconds by
default (`OPENCODE_BOOTSTRAP_TIMEOUT_SECONDS`, valid range 1-120), unless the
image's baked empty store matches. The resulting baseline lets a
continuation pick the one new workspace session. If an
OpenCode round exits zero after completed verifier lookups find no exact-marker
deliverable, the runner may continue the one unambiguous workspace session
once. That continuation shares the original `OPENCODE_TIMEOUT_SECONDS`
deadline; nonzero exits, verifier lookup failures, structured terminal
handoffs, ambiguous session discovery, and exhausted time stop immediately.

The console claim call is authenticated with a Google ID token minted
directly from the telemetry-writer service-account key (self-signed, no
metadata server, no new IAM grant -- this fleet does not run on GCE/Cloud
Run), for the audience `LCARS_WORK_AUDIENCE` names (default
`agent-lcars-work`, the same default the console's own
`AGENT_LCARS_WORK_AUDIENCE` falls back to -- see `docs/deployment-
boundary.md`'s work-grants table). Set both sides together if either ever
changes; a mismatch fails every claim with 401, not a helpful error naming
the audience.

**None of this reloads at runtime.** Every `LCARS_QUEUE_*`/
`LCARS_CONSOLE_URL`/`LCARS_WORK_AUDIENCE` value above, and the `kubernetes`
stanza, is read once at process startup inside `runOrchestrator` and closed
over by the poller goroutine for its whole lifetime. Changing any of them
needs a full daemon restart; the process handles no reload or pause signal.

`LCARS_QUEUE_RUNNER_IMAGE` is the one container image reference every
direct-mode run launches, whichever pipeline (Claude, Codex, OpenCode, or
Antigravity) claimed it. It has no fleet-named default: this is
deployment-specific registry/tag knowledge the autoscaler cannot infer, so it
is required for queue-executor startup and a missing value fails boot, naming
the variable.

Each Job uses `imagePullPolicy: Always`, so a launch follows the configured
tag as soon as a new runner image is promoted; there is no background refresh.

### Readiness and claim outcomes

The metrics endpoint exposes the queue worker's own health:

- `github_runner_autoscaler_queue_executor_ready` is `1` only after the
  queue executor has all required deployment configuration, a claim-token
  source, and a passing Kubernetes preflight; it is `0` when misconfigured,
  including while a failed preflight is being retried.
- `github_runner_autoscaler_queue_executor_state{state}` is a one-hot state
  (`misconfigured` or `ready`). An unconfigured executor (absent
  `LCARS_CONSOLE_URL` or credential) never runs: startup refuses it.
- `github_runner_autoscaler_queue_executor_polls_total{outcome}` separates a
  healthy empty queue (`idle_204` or `idle_empty`) from `capacity_wait` and
  `poll_error`.
- `github_runner_autoscaler_queue_executor_claims_total{pipeline}` counts valid claims by provider pipeline
  returned by the server. `github_runner_autoscaler_queue_executor_launches_total{outcome}`
  then records whether that claim launched a direct runner (`success` or
  `error`). A launch error therefore remains visible as a successful claim
  followed by a failed launch, rather than looking like an idle poll.
- `github_runner_autoscaler_queue_executor_memory_launches_total{pipeline,memory}`
  counts launch attempts that reach a matching suspended Job (including one
  recovered by name after an ambiguous create), by the Hindsight memory
  credential state at launch. It increments before the run credential is
  created and the Job resumed, so a credential-creation failure still counts
  even though no worker starts. States: `configured`, `isolated` (goose and
  declared runtimes; no token mounted by design), `no_token` (memory expected but `hindsight-api-token` is
  missing, empty, or only CR/LF), or `unknown` (Secret read failed). The
  classifier reads the Secret value and trims CR/LF the way the worker
  bootstrap does; only the resulting state is exported.
- `github_runner_autoscaler_queue_executor_run_exits_total{pipeline,outcome}`
  counts each delivered worker-exit report once, by claimed pipeline and the
  run's settled outcome as the exit route answers it: `succeeded` or `failed`
  (finished with that result), `finished` (no result), `lost`, `canceled`,
  `unknown_run`, `not_claimant` or `other`. Jobs carry an
  `agent-lcars.pipeline` annotation for this; one created before it reports
  `pipeline="unknown"`. `..._run_duration_seconds{pipeline,outcome}` is the
  Job's start-to-terminal wall time (inventory-observed exits only), and
  `..._run_exit_last_timestamp_seconds{pipeline,outcome}` is absent until the
  first exit in the process. A claim whose Job could not be built or was
  refused by the apiserver is also reported (and counted) without a Job, so
  it has no duration. Only exits this process watched happen are counted:
  a Job it created or saw running, then saw end (or recovery deleted while
  running). Every terminated Job is still reported, but one already
  terminal when the process first sees it (retained across a restart) is
  not counted, so a restart never recounts; an exit during executor
  downtime is not counted either. `..._run_consecutive_failures{pipeline}` counts failed or
  lost exits since the last succeeded or canceled one, in report order — exits,
  so attempts rather than Work items: one Work that fails three times and then
  succeeds moves the streak to three and then back to zero; an
  unattributed exit (`pipeline="unknown"`) and a finished run without a
  result (a Console that predates `ok`) leave it unchanged. Once the exit
  reporter starts, the executor zero-initializes each declared runtime's
  `succeeded`, `failed`, `finished`, `lost` and `canceled` counters and
  duration histograms and its streak, and sets
  `..._run_exit_metrics_supported 1`, and starts the claim counters and the
  `idle_204`/`idle_empty` poll answers at zero (support reads 0 until then, including after a failed
  preflight). The diagnostic `unknown_run`, `not_claimant` and `other`
  outcomes appear only once observed. An absent streak is unknown (scrape
  down, preflight failed or older producer); a zero streak with no exit
  timestamp is idle. These are best-effort operational metrics: exits during
  executor downtime are not counted, Jobs shorter than a second record no
  duration, and a terminal Job kept past the reporter's 12-hour receipt
  could be counted again.
- `lcars_repository_agents*` and the per-repository
  `lcars_repository_agent_source_*` gauges (shared executor only, registered
  with the maintenance ticker) export the repository
  agent catalog observation from the maintenance reply: agents by admission
  state, and per repository the last refresh attempt, success and failure
  ([docs/repository-agents.md](../../docs/repository-agents.md#health)).
- The shared executor exports [issue session reuse](../../docs/product-lifecycle-metrics.md#issue-session-reuse)
  from each maintenance reply, alongside `lcars_session_reuse_read_available`
  and `lcars_session_reuse_observed_timestamp_seconds`. A missing or invalid
  snapshot drops the counts and timestamp independently of queue health.
- `lcars_queue_backlog_read_available`,
  `lcars_queue_backlog_observed_timestamp_seconds`,
  `lcars_product_oldest_queued_seconds{pipeline}`, and
  `lcars_product_provider_wait_runs{pipeline}` (`queue_backlog_metrics.go`)
  export the Console's durable queue backlog observation: oldest queued run age
  excluding provider waits and policy-held automatic reviews, and per-pipeline provider-wait counts (deferred
  reviews, queued runs under an unexpired provider cooldown, and reviews
  waiting on an exhausted hourly review budget).
  `lcars_product_review_turn_wait_runs{pipeline}` counts the reviews that wait
  for an active review to finish, on their provider or in total, and
  `lcars_product_oldest_queued_review_seconds{pipeline}` is the oldest queued
  run age among reviews only. `lcars_product_oldest_queued_background_seconds{pipeline}`
  is that of `background` runs, which `lcars_product_oldest_queued_seconds`
  leaves out because they wait behind ordinary CI by design. Each is absent until the
  Console reports it. A missing
  or invalid observation drops the `lcars_product_*` series rather than
  reporting an idle queue.
- `lcars_job_credentials_*` (`job_credential_metrics.go`) export the Console
  job secret store's health and durable delivery/refusal counters from the
  latest maintenance reply (`supported`, `read_available`, `configured`,
  `metadata_available`, `observed_timestamp_seconds`,
  `dependency_state{state}`, `records{state}`, `deliveries_total`,
  `delivery_duration_seconds_total`, `delivery_duration_observations_total`,
  `last_delivery_timestamp_seconds`, `refusals_total{stage}`, and
  `last_refusal_timestamp_seconds`).

The existing v2 `runner-status` document carries an additive `claims` sample
for Shuttlebay. It differences these same four provider counters over an
exact `windowStart`–`windowEnd` interval, bounded to 15 minutes and 92 samples.
The initial baseline, a metric error, counter reset, or gap beyond the status
TTL is unavailable; a restart never invents a full preceding window. Changed
counts publish immediately and unchanged counts follow the normal heartbeat.
This is successful-claim throughput before launch, not provider execution or
completed functionality. Durable cooldowns and provider queue eligibility are
read separately from the orchestrator in a bounded, read-only transaction.

### Failed launches and pausing

**A failed launch leaves the run claimed on the control plane.** There is no
callback here to un-claim it. An eligible original never-started Job with its
owned immutable credential and a live run/lease is retried at startup and
on normal 15-second poll ticks. Recovery is single-flight, has a 20-second
sweep deadline, and runs off the reservation/claim path. The one-Pending
admission gate still blocks another claim until placement; recovery does not
mint a new run, Job or credential.

If startup cannot safely complete, a claim without a first heartbeat has a
15-minute startup deadline. The five-minute maintenance tick settles it
`lost` and creates a bounded retry (`MAX_AUTO_RETRIES`, then parked). Subsequent
normal recovery ticks retire its exact original Job after authoritative
settlement and Pod drainage, letting a later poll claim the successor. Claims
that have heartbeated retain the ordinary two-hour renewable lease. An
unavailable or mismatched claim status fails closed and may need operator
investigation. Recovery does not restart an executed attempt or delete on a
generic run-token refusal.

The regression in `queue_claim_status_test.go`,
`TestKubernetesRetirementAllowsSuccessorAndUnrelatedLaunch`, exercises the
authenticated status client, retirement, foreground admission fence, and fresh
credential/unsuspend path for both successor and unrelated runs. Its fake
Kubernetes API explicitly simulates garbage collection; deployed controller
adoption, real owned-Pod drainage, and useful successor execution require
separate live evidence.

There is no pause signal: a redeploy stops the container, and a claim minted
moments before that is recovered as a startup handoff (above) by the next
controller.

### Delivering the claude CLI's own credential

`kubernetesQueue.job` (`queue_kubernetes.go`) sets `RUNNER_MODE`,
`LCARS_RUN_ID`, `LCARS_CONSOLE_URL`, and `LCARS_RUN_TOKEN` (from the per-run
Secret) on the worker, and projects the credential Secret's
`telemetry-writer.json` plus, for Claude, `claude-code-oauth-token` -- a
plain-text file holding the current `CLAUDE_CODE_OAUTH_TOKEN` value, the
`claude` CLI's own subscription credential -- read-only under
`/run/secrets`. `direct-runner.sh` reads that file and exports it as
`CLAUDE_CODE_OAUTH_TOKEN` into its own process environment immediately before
invoking `claude` (`claude` reads it straight from its process environment; no
flag or file path is accepted directly). It is deliberately a file, not a
Pod environment value, so it is never part of the Job or Pod spec.

OpenCode's runner-local loopback proxy observes LiteLLM's selected deployment
header after each response, maps it through the same virtual-key-authorized
`/model/info` endpoint, and persists only the bounded physical model identifier
beside the requested route. Runner hosts never contact llama-swap directly.

**Placing the secret's value in the credential Secret is a maintainer-gated
deployment action this repo's own code cannot perform**: the homelab
encrypted secret store (`secrets-cli` skill) owns the value. Not a Terraform
change, not a new IAM grant, and not something any workflow in this repo
performs. See `docs/deployment-boundary.md`'s "Queue executor routing" section
for the ownership boundary.

### Delivering Codex subscription authentication

Codex direct mode receives no host-mounted subscription credential and no
GCS-capable key. A live run token fetches repository-scoped `auth.json` from
the console's Codex-auth broker and later writes a rotated credential back only
with the exact restored GCS generation. The broker rejects known burned
refresh lineages and treats a generation conflict as terminal, so a stale
runner cannot overwrite a newer rotation.

When another live run holds the global credential lease, the broker's HTTP
409 response leaves the direct runner waiting with its run heartbeat active.
It retries with backoff from 5 to 30 seconds for up to 1800 seconds.
`CODEX_AUTH_WAIT_SECONDS` may be set from 0 through 7200; zero permits one
request without waiting. Other HTTP failures and transport errors are not
retried by this capacity wait. Exhaustion or cancellation reports a sanitized
reason and cleans up volatile state, without persisting or releasing another
run's credential. This behavior requires a runner image built from the fix;
merging the source alone does not update existing images.

Codex session files remain only in the runner's volatile filesystem until the
telemetry finalize pass has archived them; cleanup then removes the
per-run directory. A retained Job's Pod therefore holds neither the
subscription credential nor its session transcript.

Direct Codex requires the separately reviewed,
repository-prefix-preserving runtime grant on `agent-lcars-codex-auth` and a
single-run canary before activation. This repository does not make that IAM
change; queue readiness does not bypass the broker's lease and repository
authorization checks.

### Google Cloud CLI

The image installs `google-cloud-cli` from Google's apt repository, unpinned
like `gh`, and its build fails unless `gcloud --version` runs. The image runs
it on the base's `python3` (`CLOUDSDK_PYTHON`) and deletes the bundled
interpreter and its bytecode, which cuts the SDK from 826 MB to 394 MB
uncompressed. The tool carries
no credential: there is no Pod identity, key or metadata credential. A Goose
recipe whose credential set binds a `gcp-service-account` record receives a
short-lived access-token file under `LCARS_JOB_SECRET_FILES_DIR` and points
`CLOUDSDK_AUTH_ACCESS_TOKEN_FILE` at it
([job secrets](../../docs/job-secrets.md)).
The `sprinkles-verify` profile is the first consumer: it admits only sprinkles'
`verify-deployment` recipe, runs its tools on the Claude subscription login
(`providerAuth: "claude"`) and selects the `sprinkles-verify` credential set.
Revision 2 of that set also delivers the read-only Primes corpus API token as
the file `primes-corpus-read`; the corpus API refuses it for any change.
`sprinkles-jobs`, which runs `heal-pr` on pull-request code, holds no
credential set.

## Runner-image helpers

Beyond `direct-runner.sh`, these single-purpose helpers live in
`runner-image/`. Unless noted, each is present in the running image under
`/usr/local/lib/agent-lcars/` (the `runtime/` files under its `runtime/`
directory):

- `opencode-litellm-proxy.mjs`: loopback proxy `direct-runner.sh` starts in
  front of LiteLLM for OpenCode runs; it records the physical model behind
  `x-litellm-model-id` to a file and strips upstream `content-encoding` and
  `content-length` headers when re-streaming `fetch`-decoded response bodies.
  That model lookup is best effort: its failure never replaces the upstream
  response.
- `toolchain-health.sh`: present, but run at image build: predicates (pnpm through the baked
  Corepack cache, offline fleet pnpm pins, and other job tools) sourced by
  `verify-image-invariants.sh`, so an image with a broken job tool is never
  published.
- `externals-health.sh`: present, but run at image build: predicate that the baked Actions Node 24
  runtime runs and that `FORCE_JAVASCRIPT_ACTIONS_TO_NODE24` is set. The pinned
  runner also uses that external for its own `hashFiles()` evaluation. The build
  patches the legacy Node 20 external only when an older base still supplies it.
- `prepare-opencode-store.sh`: present, but run at image build: bakes an empty, migrated OpenCode store for
  the runner user after checking the binary matches its pin; refuses a store
  with session history.
- `packages/anthropic-code-review/package-review.sh` (outside this directory):
  build-time only, run in a builder stage and absent from the running image.
  It packages the code-review command and license from the pnpm-locked
  `@anthropics/claude-plugins-official` dependency, only while they hash to
  the reviewed bytes in `reviewed.sha256`, records its revision and
  renders that revision into the LCARS reviewer instructions. The running image holds only
  that packaged output, under
  `/usr/local/lib/agent-lcars/agents/shared/skills/agent-protocol/reference/anthropic-code-review`.
- `runtime/cap-output-lines.mjs`: `entrypoint.sh` runs `direct-runner.sh`
  under it in direct mode, staying PID 1 itself so bash still reaps orphaned
  processes and forwards termination signals to the wrapper. It caps every line the Job prints to its container
  stdout or stderr at 4096 bytes (the collector projection's own budget): an
  oversized line keeps its leading bytes, cut on a UTF-8 boundary, and ends
  with the marker
  `…[lcars: line truncated, N bytes omitted; full output is in the run transcript]`.
  One unbounded print, such as a file listing, therefore can no
  longer exceed the `lcars_workers` Vector source's merged-line ceiling and be
  discarded whole (#3949); raising that ceiling is not the control. The cap
  applies only to the container log: provider transcripts, the captured final
  message and other result files are written upstream of it and stay
  complete. It forwards `SIGTERM`/`SIGINT`/`SIGHUP` to the runner, exits with
  its status, and waits at most two seconds after that exit for background
  children's output to drain.
- `runtime/gh-command-guard.sh`: invoked by `direct-runner.sh`'s renewable
  `$CREDENTIAL_BIN/gh` wrapper before delegating to the real `gh` binary across
  every pipeline, including Goose recipe jobs. It rejects unexpanded `@<path>`
  values passed to literal-text flags (`-b`/`--body`, `--notes`, `-m`/`--message`,
  and `gh api` `-f`/`--raw-field`, naming `--body-file` or `-F` instead) so a
  path string is never posted as a GitHub comment, issue, pull request, or
  review body. It also refuses adding `status:needs-human` (`gh issue/pr create`
  or `edit`, or `gh api` `POST`/`PUT` `repos/<owner>/<repo>/issues/<number>/labels`)
  unless the body being created or an existing comment on that issue or pull
  request carries a valid `Human ask: <1-400 characters>` header line.
- `runtime/verify-outcome.sh`: exact attempt-marker deliverable verifier for
  GitHub issue and pull-request anchors. A bot comment carrying
  `<!-- agent-result:v1:park -->` and the run's `<!-- attempt-claim:... -->`
  marker settles as `park` only when its first non-blank, non-HTML-comment line
  is a valid `Human ask: <1-400 characters>` header (never an unexpanded `@/`
  file path); otherwise verification fails closed with `NO_DELIVERABLE=1` (rather
  than parking with no human ask or falling through to a plain `comment`),
  earning the same-session correction round.
- `runtime/goose-executor.mjs`: the Goose adapter `runtime/goose-job.mjs`
  uses for repository-job recipes; runs only inside a caller-owned, enforced
  job allocation and bounds the result it returns.
- `runtime/claude-job-auth.mjs`: for a recipe admitted under a Claude-harness
  profile, reads the projected subscription token file into the worker's
  environment and removes it on close.
- `runtime/codex-job-auth.mjs`: for a recipe admitted under a Codex-harness
  profile, restores the subscription credential through the Console broker into
  a private `/dev/shm` directory with lease/CAS semantics and removes it on
  close.
- `runtime/agy-job-auth.mjs`: for a recipe admitted under an
  Antigravity-harness profile, copies the projected OAuth token file into a
  private worker-owned directory, sets `REPO_EVAL_ANTIGRAVITY_AUTH_DIR`, and
  removes it on close.

The image's pnpm store seed is described in
[runner-image/pnpm-seed/README.md](runner-image/pnpm-seed/README.md).
`.github/workflows/refresh-runner-pnpm-seed.yml` refreshes it weekly through
`tools/sync-runner-pnpm-seed.py`, which processes only the repositories listed
in `pnpm-seed/fleet.json` and writes filtered copies of their lockfiles (patch
data and entries the image cannot prefetch anonymously removed) with minimal
`package.json`/`pnpm-workspace.yaml` data. When the seed contents change it
opens or updates one bot PR that auto-merges after normal CI.

## Deployment

The actual runtime config (`orchestrator.yml`: the `kubernetes` stanza and
ARC lane inventory) and the Ansible playbook that deploys this are owned by
[`jlapenna/homelab`](https://github.com/jlapenna/homelab)
(`github-runner-autoscaler/`). Homelab also builds and publishes the images
from this repository's source; GitHub Actions does not publish them (see
[`docs/image-publish-routing.md`](../../docs/image-publish-routing.md)). See
that repo for operational docs (secrets, fleet topology).

Migrated from `jlapenna/homelab` -- see
[agent-lcars#52](https://github.com/jlapenna/agent-lcars/issues/52).

### Execution exit observation

The existing maintenance tick receives the optional bounded `executionExits`
observation described in [product lifecycle metrics](../../docs/product-lifecycle-metrics.md#executor-observation-collection).
The native metrics endpoint publishes one atomically validated rolling-hour
sample, availability and freshness. Missing/invalid observations remove counts,
including on older Console versions; they do not fail maintenance or imply an
idle executor. No new ticker, credential, provider call or persisted state is
introduced. Homelab owns freshness-gated panels and collection alerts.
