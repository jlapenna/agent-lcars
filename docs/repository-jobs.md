# Repository-owned jobs

## Production design

A repository can enable a [built-in job](#built-in-jobs) or own the whole job.
Repositories own `.lcars/jobs/<name>/job.yaml` paired with either `recipe.yaml`
(executed by Goose), `prompt.md` (executed by a native coding/report harness:
`claude`, `codex`, `opencode`, `agy` or `pi`) or `workflow.js` (a
[Claude Code workflow](#claude-code-workflow-jobs) on `claude`). A job is a
bounded, unattended operation with explicit inputs and a verifiable result.
Interactive skills, continuously running services and arbitrary agent sessions
remain their existing kinds of capability. Goose executes recipes and native
harnesses execute `prompt.md` jobs; LCARS owns
admission, scheduling, identity, cancellation, durable outcomes and visibility.

This design replaces the development SQLite controller. There is one execution
queue: native Work and QueueExecutor. Job configuration, admission reservations
and result artifacts live in the same Firestore database as Work; they do not
introduce another execution state machine or daemon.

## Source and configuration

The catalog reads regular blobs from an exact default-branch commit of a managed
repository. YAML rejects aliases, duplicate keys and unknown manifest fields.
The only size bound on `job.yaml` and `recipe.yaml` is storage: the parsed
definition must fit one Firestore document (1 MiB) with room for its catalog
entry's own fields. Invalid definitions remain visible with errors and cannot run.
Deleted definitions stop new admission. Source refresh failure is an error, not
permission to keep scheduling cached content. Existing admitted runs retain their
immutable source, input, profile and baseline snapshot.

Version 1 supports manual invocation and five-field cron in UTC, or in the IANA
zone that `schedule.timezone` names, `maxAttempts` of `1` (terminal on worker loss or pre-provider `runner-failed`) or `2` (one automatic
retry on a placed worker loss or a claimed worker reporting `runner-failed` before provider start, subject to the orchestrator's session-restore and closed-task exclusions), one active occurrence and overlap=skip. UTC occurrence
identity distinguishes repeated DST minutes; nonexistent local minutes do not
run. The existing five-minute maintenance tick admits at most the latest due
minute in its five-minute window; older occurrences are never backfilled.
A scheduled `hindsight-dream` on OpenCode keeps its original Work identity
queued while the Spark pair is in maintenance, unavailable or unknown. A
configured executor sends the `X-LCARS-Defer-Scheduled-Dreams: true` header on its claim in these
states. The store excludes those runs before fair selection. This restriction
cannot expand the executor grant. Manual requests and other jobs remain
eligible. No worker starts or attempt is consumed while waiting. Overlapping
slots still skip. The first eligible claim after recovery can take the waiting
run. Executors without a configured readiness source keep their previous
behavior.

The maintenance tick reports the last successful reconciled dream per
enabled repository from its baseline, including manual successes. A later
failure leaves that time unchanged. Missing observations are unknown,
and a job with no successful baseline has no success time.

Unvetoed manual-only jobs (`triggers.manual: true` with no `triggers.schedule`)
may be invoked directly by an authorized principal without enabling a schedule;
an explicit disable still records a sticky veto until re-enabled.
Goose jobs (`execution.recipe: ./recipe.yaml`) accept a timeout up to `45m`,
leaving the runner time to report inside the executor's 50-minute Goose Pod
deadline.
Native coding jobs (a [fixed agent or pool](#named-agents) with `prompt.md` or a
[Claude Code workflow](#claude-code-workflow-jobs)) allow up to `80m`. Prompt jobs
support `report-v1` or `deliverable-v1`. These jobs mint standard Work items on the requested
pipeline with `jobOccurrence` fencing and stage `report.md` from the settled
run's full message on physical retirement. Where their harness is armed for the
[provider drive](lifecycle/provider-drive.md#provider-drive), these jobs use it too.
They can be interrupted by a cancel but not steered: an occurrence runs its
pinned definition and inputs. Goose jobs are not driven.

`execution.priority` is `background` (the default) or `normal`. Use `normal`
only for a job that development waits on, such as repairing a failed pull
request or verifying a deployment. LCARS gives normal work more claim turns
than background work, which keeps a reserved turn. On the k3s fleet a normal
job starts ahead of ordinary CI; a background job queues with CI. The value
applies to scheduled and manual occurrences.

Jobs activate on merge to the default branch. Every maintenance tick refreshes
the catalogs of all control-plane repositories
(`AGENT_LCARS_CONTROL_PLANE_REPOSITORIES`); a repository without `.lcars/jobs`
costs one small root-tree read and is not an error. A definition that parses and
whose execution profile admits the automation principal becomes enabled at its
current digest, including after a digest change. Each activation, automatic or
explicit, sets an activation floor at that moment, so only schedule slots after
it are admitted and nothing is backfilled.

Automatic activation is attributed to the scheduler: the single
`AGENT_LCARS_WORK_GRANTS` entry holding `work.cron` for the `goose` pipeline
(today `svc:job-scheduler`, the principal that drives the maintenance tick).
Zero or several such grants disable automatic activation. When that principal
moves, catalog refresh re-attributes an enabled, unchanged job whose recorded
principal no longer authorizes it to the new automation principal, keeping its
activation floor, if the profile admits the new one. Scheduled admission re-checks that principal's
current grant and the profile, exactly as it does for an operator's enablement;
removing the grant stops its schedules. The built-in `repository` profile admits
it; a specialized profile admits automatic activation only when its `principals`
list the scheduler principal.

The operator keeps a veto. An explicit disable is recorded per job, not per
digest, and later definition changes do not re-enable it. An explicit enable of
the reviewed digest clears the veto. Invalid, unauthorized and deleted
definitions stay visible and disabled; a source refresh failure disables
admission until a successful refresh.

The built-in `repository` profile uses the existing Goose Work operator grant
for the owning repository and the supported 2 CPU / 6 GiB / 24 GiB allocation.
Its fixed inputs are reviewed with the repository change that merges them.
New jobs using this profile need no LCARS configuration change or deployment.
Specialized profiles remain operator-owned configuration for additional authority.
The server checks the current grant on activation, invocation and scheduled
admission. A recipe cannot install extensions, change model settings, nest jobs,
retry, or choose a shell command. The configured worker image supplies Goose and
the profile's tools. Runtime credentials/configuration remain Homelab-owned.

## Named agents

A prompt job can select an agent by name. The rest of the version 1 job
still supplies triggers, inputs, concurrency and the result contract.

```yaml
execution:
  agent: planner
  prompt: ./prompt.md
  profile: repository
  timeout: 20m
  maxAttempts: 1
  resources:
    requests: { cpu: 2, memory: 6Gi, storage: 24Gi }
    limits: { cpu: 2, memory: 6Gi, storage: 24Gi }
```

Use a name when a job requires a particular agent. The five fixed names
(`codex`, `claude`, `opencode`, `agy`, `pi`) select their coding harnesses.
When the providers are interchangeable, replace the name in the execution
block with a pool.

```yaml
agent: { pool: proprietary }
```

| Pool          | Members in tie-breaking order        |
| ------------- | ------------------------------------ |
| `proprietary` | Claude, Codex, Antigravity           |
| `any`         | Claude, Codex, Antigravity, OpenCode |

Only these two pools exist. Pi and repository agents require explicit names.
Scalar `any` and `proprietary` remain ordinary repository agent names.
A pool is for prompt jobs only. It cannot be combined with a fallback list,
workflow script, recipe, harness selector or a profile with a
`fallbackProfile`. A pooled job recovers within its pool and profile.

The scheduler requires the usual Jobs and profile permissions and at least
one authorized member. The reservation records the authorized members.
Before creating Work, intersect them with current grants and use the
orchestrator's queue snapshot. Prefer agents that operators have enabled.
If all are off, the selected agent waits for the operator as usual. The claim
gate still applies if settings are unavailable. Among enabled providers,
prefer a provider outside cooldown with a free
claim, then one outside cooldown with a full lane. Within a tier prefer the
fewest live claims plus waiting runs, breaking ties in table order. OpenCode
shares capacity with Pi. If all members are cooling down, queue on the one
whose hold expires first. No eligible grant means no dispatch.

The actual provider of each run must remain in both the reservation and the
current grants for checkout, job secrets, Codex restore, administrative API
access and scheduled follow-up. The Jobs grant stays mandatory on a switch.
A scheduled `hindsight-dream` that switches to OpenCode observes the same
Spark readiness hold as one that starts on OpenCode.

The snapshot reflects known quota and capacity holds. It cannot guarantee
remaining quota. Claims still enforce live limits. Work records the chosen
provider and the other authorized members for [provider recovery](lifecycle/provider-fallback.md).
A cooldown or a provider limit or capacity failure may move the same work to
another untried member after rechecking authority. Ordinary job failures do
not trigger a switch. Baselines are scoped to the pool, so changing providers
inside a pool keeps the comparison window. Changing the named target to a
pool or switching pools starts a new comparison window.

Existing `agent` with `fallbackAgents` and `harness` with `fallbackHarnesses`
remain readable for compatibility. Each alternative must be a distinct fixed
coding agent different from the primary. Use one spelling per execution block.
New jobs should use a single name or a pool.

A custom name selects the repository's own [agent](repository-agents.md#named-execution-targets).
It cannot specify a fallback list or appear in one.
It accepts a background `report-v1` prompt job on the built-in `repository`
job profile. The job allocation check remains in force. The agent runs within
its own operator-managed runtime limits. Job secrets, administrative authority,
cross-repository credentials and fallback profiles are unavailable to it.

Both the job principal's ordinary Jobs grant and agent admission are required.
A schedule runs under its enabled principal. The agent pin is saved with
the reservation and participates in baseline compatibility. If the definition
changes or is removed before a reserved job starts, close the unused Work id in the admission
transaction and retire the reservation as unsuccessful. A concurrent admission
that already created Work keeps its original pin. Each occurrence
owns its own Work id and returns the agent report as `report.md` after
retirement. The stricter retry policy wins. The launcher's time budget is
the smaller of the job timeout and the runtime cap. Existing schedule, overlap,
cancellation and idempotency rules still apply.

## Built-in jobs

Several repositories often need the same job. LCARS keeps the one copy of such a
job in `apps/console/builtin-jobs/<built-in>/` (`job.yaml` and `prompt.md`), and a
repository enables it by merging a short `.lcars/jobs/<name>/job.yaml` with no
prompt beside it:

```yaml
version: 1
uses: ci-times
triggers:
  manual: true
  schedule: { cron: '0 6 * * 5', timezone: America/Los_Angeles }
with:
  workflows: ci.yml e2e.yml
  instructions: Never add `ci:run-e2e` to a PR.
```

| Field         | Meaning                                                                                                                                                                                        |
| ------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `uses`        | Required. The built-in's name. The job keeps its own name, the directory's. `hindsight-dream` must be enabled under that name, because the runner and the success metric recognize it by name. |
| `with`        | String values for the parameters the built-in declares. Every required one must be set and an unknown one is an error.                                                                         |
| `description` | Replaces the built-in's description.                                                                                                                                                           |
| `triggers`    | Replaces the built-in's triggers whole; `triggers: { manual: true }` drops its schedule.                                                                                                       |
| `execution`   | Replaces any of `agent`, `profile`, `timeout` and `maxAttempts`. Legacy provider overrides are still accepted.                                                                                 |

The built-ins that open PRs (`ci-times`, `dev-speed`, `session-review`) use
the [proprietary pool](#named-agents). `hindsight-dream` and
`skill-regressions` default to OpenCode. Switching a job to a pool starts a
new baseline on its first successful run.

An execution override can select a different pool or pin a fixed coding
agent. Other overrides leave the provider selection alone. For compatibility,
a legacy fallback list without a primary on one of the three PR jobs keeps
its original Codex primary and exactly the supplied alternatives. An empty
list pins Codex alone. A pool and a fallback list cannot appear together
in an override.

No other field is accepted beside `uses`. The built-in keeps its resources,
concurrency, state and result contract.

| Built-in            | What it does                                                                                                         | Parameters                             |
| ------------------- | -------------------------------------------------------------------------------------------------------------------- | -------------------------------------- |
| `ci-times`          | Weekly: finds CI that got 10% or more slower, proves the cause, opens one fix PR                                     | `workflows` (required), `instructions` |
| `dev-speed`         | Weekly: measures where sessions, reviews, CI and local checks lost time, ranks the fixes, opens one PR with the best | `days`, `instructions`                 |
| `session-review`    | Weekly: finds recurring mistakes and wasted work in agent sessions, opens one PR that prevents the costliest         | `days`, `focus`, `instructions`        |
| `hindsight-dream`   | Nightly: verifies and compacts the repository's Hindsight memory; report only                                        | `claims` (required), `instructions`    |
| `skill-regressions` | Weekly: lists skill regression candidates from user corrections; report only                                         | `command`                              |

The jobs that open a PR park only for a decision the maintainer must make or
evidence they could not collect. A cause that belongs to another repository, such
as slow runner queues, goes in the report and never becomes an Inbox question.

`instructions` carries what only that repository needs, and the prompt says it
wins over the general steps. Prefer it, or a new parameter with a default, to
copying a built-in.

The catalog expands the file into an ordinary definition when it reads it, so
admission, profiles, scheduling, baselines and the operator veto are the same as
for a committed job. `with` values become the parameters' defaults: an operator
can change them for one manual run. The definition records the built-in it came
from, holds the whole prompt, and its digest covers the built-in's text. A
Console deployment that changes a built-in therefore updates every repository
that uses it at the next refresh, activates the new digest unless the operator
vetoed the job, and leaves admitted runs on the text they were pinned to. An
unknown built-in or a bad `with` is an error on that job alone.

Every native prompt, built-in or committed, can use `{{ repository }}`
(`owner/name`) and `{{ repository_name }}` unless it declares its own parameter
or input of that name.

`dev-speed` and `session-review` read the repository's sessions with
`repo-session-history` from `jlapenna/repo-tools`, which exports what Hindsight
retained. Transcripts are private: these jobs never quote them in a PR, issue or
report. Built-ins run on native harnesses only; Goose recipes stay in their
repositories. To add one, add its directory here with a row above. A job only one
repository can use belongs in that repository.

## Claude Code workflow jobs

A job on the `claude` harness can commit a
[Claude Code workflow](https://code.claude.com/docs/en/workflows) as
`workflow.js` instead of a prompt. The script fans work out to subagents and
combines their results inside the job's one run:

```yaml
execution:
  harness: claude
  workflow: ./workflow.js
  profile: repository
  timeout: 60m
  maxAttempts: 1
```

```js
export const meta = {
  name: 'route-audit',
  description: 'Check every route for missing authentication',
  phases: [{ title: 'Check' }, { title: 'Report' }],
};
phase('Check');
const areas = args.areas.split(' ');
const found = await parallel(
  areas.map(
    (area) => () => agent(`Audit ${area}. Read-only.`, { label: area }),
  ),
);
if (found.includes(null)) throw new Error('An area was not checked');
phase('Report');
return agent(`Write one Markdown report from:\n${found.join('\n')}`);
```

It is not an LCARS [workflow](workflows.md), and
[choosing between them](workflows.md#choosing-a-workflow) is by where the work
must survive.

- `workflow` replaces `prompt`; a manifest names exactly one. The harness must
  be `claude`, and `fallbackHarnesses` is refused because no other harness can
  run the script.
- `args` is an object of strings: `repository`, the fixed inputs and the
  resolved parameters. `repository` is therefore reserved as an input or
  parameter name. The previous result is not passed, so
  `state.previousSuccessfulResult` must be `false`.
- The script returns the job's report as a non-empty string. Any other return
  value, a script error or an unavailable Workflow tool ends the run without a
  report; the agent never does the work itself instead, and the run's one
  correction round may only restart a script that failed. `agent()` returns
  `null` when a subagent fails, so a script must check for it.
- The catalog parses the script without running it. A syntax error, any
  `import` (static or dynamic), a second `export`, a missing
  `meta` first statement, or a `meta` that is not a plain literal with `name`,
  `description` and optional `phases` makes the definition invalid. Jobs ›
  Overview lists the phases.
- The run reads the script from the pinned definition commit. The
  admission, schedule, veto, resources and profile are those of any
  native harness job.
- Every subagent runs in the job's one container and spends the same Claude
  subscription, but the job takes one run slot. Keep the fan-out small, and
  leave wide or long work to an LCARS workflow, whose steps are queued and
  admitted separately.
- The result contract must be `report-v1`. Correcting a pull request would
  start the whole script again, so work that opens one belongs in a prompt job
  or an LCARS workflow.
- A Console release from before this feature cannot read a catalog that holds a
  workflow job, and all jobs stop there. Before rolling back that far, let its
  active run finish reconciling, give the job a prompt under the same name with
  `previousSuccessfulResult: false`, let the current release refresh it, and
  wait for one successful prompt run to replace the stored baseline.
  Deleting the job is not enough: the catalog keeps a deleted job's definition.
- A retry after a lost worker starts the script from the beginning.

Print mode abandons background work after ten idle minutes. The run brief marks
these runs with `jobWorkflow: true`, and the direct runner then removes that
limit, leaving the job's timeout as the deadline. A runner image without that
support still abandons a phase that is silent for ten minutes.
[Built-in jobs](#built-in-jobs) use prompts only.

## Admission and lifecycle

A Firestore transaction reserves each manual request ID or schedule occurrence,
pins the definition and previous successful result, and acquires the job's
single-active-occurrence pointer. Concurrent admission either replays the same
receipt or records a skipped overlap. Changed parameters under an existing manual
request ID conflict. Reservations contain deterministic Work identity; an
interrupted mint is retried by the existing maintenance tick without duplicating
Work. Goose jobs use the internal `goose` pipeline and native harness jobs run on
their named or pool-selected coding pipeline (`claude`, `codex`, `opencode`, `agy`, `pi`) with a
server-minted `jobOccurrence` binding; public coding intake cannot forge a job
snapshot.

The native Run is authoritative for pending, claimed, running and terminal state.
QueueExecutor claims with its existing authenticated capability and lease
protocol. The worker fetches its pinned job brief using the run token. Completion
is token-fenced and accepted only while the native Run owns that occurrence.
Cancellation uses existing Work cancellation and QueueExecutor retirement. With
`maxAttempts: 1`, a lost run or pre-provider `runner-failed` report is terminal;
with `maxAttempts: 2`, LCARS performs at most one automatic retry across placed
worker loss and a claimed worker reporting `runner-failed` before provider start
(excluding session-restore failures and closed tasks), and never reruns
post-provider `runner-failed`, `agent-timeout` or `agent-failed` outcomes.
An occurrence keeps the job occupied until its worker has physically exited: the
claimant executor's exit report (sent after it observes the Job terminate, after
a recovery-deleted Job disappears, or immediately when no Job could be built)
retires the Run's claim. If no report can arrive, occupancy is released one
placement wait plus one run lease after settlement; run-token routes refuse a
settled Run, so a late-placed worker cannot fetch its recipe. An operator may
then explicitly invoke a new occurrence.

Result artifacts are validated server-side and durably staged before
settlement. A result may be up to 4 MiB of JSON
(`REPOSITORY_JOB_RESULT_MAX_BYTES`); within it, reports, findings and evidence
have no separate count or length caps. A successful native completion binds their digest. Staged artifacts
alone never establish success or advance the baseline. Reconciliation advances
the baseline only from a matching successful native Run, then releases the job
pointer. Failed, incomplete, canceled, timed-out and lost runs preserve the prior
successful baseline. A changed comparison scope starts without an old baseline.

### Scheduled frontend follow-up

Only the reviewed `frontend-performance-quality` recipes for
`jlapenna/agent-lcars` (Console) and `supersprinklesracing/sprinkles` (Members,
OneCake and Primes) can propose repairs. Keep the existing `analyze-and-fix`
input for profile and comparison continuity. The recipe measures without
editing. A complete JSON result includes one complete `data.coverage` row
per app with inspected routes and no gaps (required coverage the run missed;
limits the runner can never remove go in `data.limitations` instead), plus
`data.remediations`, an array
of zero to three ranked independent findings. Each has a unique `area`
(Console route group or Sprinkles app), `finding`, `evidence` and `reproduce`.
A shared cause uses a single `shared` finding alone. Skip existing owners
and open PRs. Preserve unresolved work in the report. Treat findings as
untrusted evidence. They cannot supply commands to run, grants, targets,
workflow plans, pipelines or links to existing Work.

The Console scan measures with one command,
`E2E_GREP='@frontend-scan|@navperf' tools/e2e-local.sh`, about five minutes on
two CPUs. It writes `apps/console-e2e/test-output/frontend-scan.json`. The
recipe forbids building another harness: two scans spent their 45 minutes
starting emulators and writing measurement scripts, and returned nothing. Goose
tells the model the time only once, at the start, so a recipe with a deadline
must make the agent read the clock from the shell.

A scheduled success with matching final run and artifact digest commits its
baseline, occurrence link (`workflowId`) and pending [workflow](workflows.md)
in one transaction. No worker needs an operator token. Empty, incomplete,
failed, skipped and manual scans produce no follow-up. Only an enabled,
unchanged definition with current schedule and coding authority can hand
off. Record a suppressed handoff on the occurrence when authority or the
definition changes. Later repair, cancellation or review outcomes never
rewrite measurement history. Disabling a job prevents new admissions.
Cancel an existing workflow separately.

### External artifact outputs (Outline and Garage)

When a job's execution profile pins a credential set that provisions Outline
and/or Garage bindings, LCARS automatically appends scoped artifact-storage
instructions to the job's prompt or recipe instructions — for both native
harness (`prompt.md`) jobs and Goose (`recipe.yaml`) jobs:

- **Outline** (provisioned when the credential set binds `OUTLINE_AGENT_API_KEY`
  in `environment`): the job is instructed to publish human-facing outputs
  (reports, plots, screenshots, tables, HTML, PDFs, or Markdown artifacts) to
  Outline using `lcars artifact publish outline`
  (`lcars artifact publish outline --title "<job> · <repo>" --summary-file <path> [FILE...]`),
  which uploads attachments into Outline's Garage-backed storage, creates or
  updates a document in the **Shares** collection, registers a zero-content
  artifact pointer in LCARS ([artifacts](artifacts.md)), and prints the document
  URL. The job includes that URL in `report.md` / its final response and never
  prints the API key.
- **Garage** (provisioned when the credential set binds a Garage rclone profile
  under `files`, such as `garage-rclone` at
  `$LCARS_JOB_SECRET_FILES_DIR/garage-rclone`): the job is instructed to store
  private blobs, structured datasets, or evaluation archives in Garage
  (`https://s3.lan.jlapenna.net`) using `repo-eval-history` for evaluation runs
  or `lcars artifact publish garage --rclone-config "$LCARS_JOB_SECRET_FILES_DIR/<file>" --bucket lcars-job-artifacts --prefix "<job>/<unique-prefix>/" <src...>`
  for general job artifacts (stored in the dedicated 10 GiB
  `lcars-job-artifacts` bucket backed up nightly by Homelab, uploading with
  `rclone copy --immutable --checksum` and registering an LCARS pointer),
  without overwriting prior runs or printing credentials, and to record the
  Garage URI or run ID in `report.md` / its final response.
- **Neither provisioned**: LCARS appends no Outline or Garage instructions; the
  job keeps its existing `report.md` / result contract unchanged.

Credentials remain strictly opt-in through reviewed execution profiles,
credential sets, and per-job grants ([job secrets](job-secrets.md)). The runner
image ships `lcars` and `rclone` with no embedded keys.

## Execution and resource contract

Requests equal enforced limits. Every complete allocation is at most 2 CPU,
6 GiB RAM and 40 GiB storage, with smaller lane bounds taking precedence. Job
manifests and the QueueExecutor's Goose path accept that whole ceiling (the
executor reuses `queueRuntimeCeiling`); a profile's allocation must still equal
the deployed lane exactly. The current direct-agent lane is 2 CPU / 6 GiB / 24 GiB. Setup, tools, process
descendants, credentials, image layers, caches, scratch and artifacts are counted
together. No accelerator or second host contributes capacity.

Goose is installed, versioned and published in the normal LCARS runner image,
using the `runtime-releases.json` lock's checksum-verified Linux release artifacts for amd64
and arm64. Native QueueExecutor launches the same single direct-runner container
and normal resource envelope used by the supported stack. There is no separate
Goose image, bootstrap container or scheduler.

The ordinary image also supplies Playwright at `/opt/playwright/node_modules/playwright`
and its matching Chromium headless shell, with OS dependencies installed at image
build time. Recipes can import that package before repository setup; installed
repository Playwright packages use the same standard `~/.cache/ms-playwright` cache.
If a repository resolves a different version, install its matching shell with
`pnpm exec playwright install chromium --only-shell` inside the same allocation.
Do not install OS packages or use a different browser executable to hide a
version mismatch. Browser caches, processes and traces count toward the job's
existing resource limits. Authentication and representative data remain separate
coverage requirements; an available browser alone does not qualify an audit.

The direct runner performs its existing startup heartbeat,
periodic heartbeat, repository checkout, renewable GitHub credentials and failure
settlement before invoking the recipe adapter. Recipes use the same `gh` wrapper,
Git credential helper and Git identity as coding runtimes. The adapter checks out
the pinned definition revision and runs Goose in that repository directory;
relative skills and tool reads therefore match the admitted source. The image
HOME and installed tools remain available; coding-agent prompts are not injected.
The adapter checks the admitted CPU/memory allocation, runs Goose once, forwards
cancellation, bounds output and reports through the token-fenced recipe endpoint.
The QueueExecutor's `max_concurrent`, storage accounting and retirement remain
the owners of resource enforcement. A failed capped run remains failed.

The worker passes every recipe value (fixed inputs, invocation parameters and
the previous baseline) as a private file, not as a command-line argument. The
Work API serves the admitted recipe with each declared parameter rewritten to a
Goose `file` parameter (required, no default), and Goose reads each file into
the template. Goose fills the template before it parses the YAML, so a bare
`{{ name }}` reference inside a block scalar (`prompt: |`) is also served with an
`indent` filter: a multi-line value stays inside the block and reaches the
prompt unchanged. The worker writes a carriage return, U+0085, U+2028 or U+2029
as a newline, because Goose's YAML parser also ends lines there. A reference
that already uses a filter, or one in a
single-line scalar, is served as written; keep values that can span lines in a
block scalar. Nothing else in the recipe changes. Values are therefore not limited by Linux's 128 KiB
per-argument limit. Goose itself still refuses more than 32 declared parameters
(the fixed inputs and `baseline` included) and parameter declarations above
128 KiB, so the catalog applies those limits when it parses a definition. A
definition whose declarations cannot be rewritten is invalid; a worker image
from before this change, or an occurrence pinned before it, passes values as
arguments.

The adapter requests Goose's JSON machine envelope, requires completed status,
and normally validates only the final assistant result. Intermediate tool output
cannot be mistaken for success. An operator profile may instead declare
`resultFile: "/tmp/skill-evals/report/result.json"` for a recipe whose tool
writes the complete result. After Goose exits successfully with a completed
conversation, the adapter submits that parsed file directly, preserving fields
and failed grades without asking a model to copy them. The path must be under
`/tmp`, must not use symbolic links, must not already exist when execution
starts, and must produce a regular JSON file at most 4 MiB. A missing,
invalid or oversized file fails; there is no model-text fallback. Process,
cancellation and resource failures still fail even if a file exists. The
existing result contract and authorization remain server-enforced. Deploy and
verify the supporting runner image **before** activating this field on a
production profile; capability delivery alone does not switch any profile. Provider credentials use the runner's existing projected
Secret mechanism. The Goose child receives the configured provider environment plus the shared
PATH, HOME and repository paths, without inheriting the run token or static
GitHub tokens;
this is the same trusted single-container execution boundary as other runtimes.
The adapter copies configuration into a private `GOOSE_PATH_ROOT` and removes that
private state after completion. Profiles must configure the intended tools and model;
their names alone grant no capabilities. One shared Goose runtime environment
does not provide per-profile tool isolation; operator tools must enforce their
own repository/owner boundaries.

### Transcripts

Every Goose job archives its transcript like any other run, whether it
succeeds, fails, times out or is canceled. Before the adapter settles the run,
it exports each session in the private `GOOSE_PATH_ROOT`, subagent sessions
included, and hands them to the shared finalize pass
([`libs/telemetry`](../libs/telemetry/README.md)). That pass removes the Pod's
credentials, the job's own delivered secrets included. It uses the values the
job started with, so a rotated or deleted credential file changes nothing.
Each part of a job's own secret must be removable by itself, so the archive
supports plain tokens, JSON, PEM keys and plain rclone or dotenv files. A
job with a secret in any other form (a space, a comment, an inner quote or JSON on a
line, a password in a URL), or with a part shorter than eight characters,
archives no transcript. Only the fields `type`, `provider` and `region` may be
shorter.

The order matters: a settled run's Pod may be deleted at once. The whole archive
gets at most two minutes, so it cannot keep a run from reporting its result.

The main session of a failed run ends with a `failure` record: the reason and
the end
of Goose's stderr (at most 64 KiB). A recipe that Goose refuses at startup has no
session, so its transcript holds only that record. The run's public message still
names only known causes. An archive that fails or takes over 90 seconds is logged
and never changes the job's result. Sessions of other harnesses that a recipe
starts, such as skill evaluations, are not archived.

## Operator surface

The authenticated Jobs surface lists definitions, source errors, enabled state,
schedule/timezone, resources, latest occurrence and baseline. Operators can
refresh a repository now, disable (veto) or re-enable a job, invoke a manual occurrence, inspect
artifacts and follow the native Work link for cancellation and execution detail.
Latest run combines occurrence timestamps with the authorized Work timeline.
The request, overlap skip or fallback, execution milestones and recorded
settlement remain distinguishable. Reports and attempts link to the
corresponding Work round. Opening the registry alone reads no Work histories.
API authorization is enforced server-side independently of the UI.

Member repositories own their job definitions and caller cutover controls.

## Configuration and operation

To enable a job LCARS already has, see [built-in jobs](#built-in-jobs). To add a repository job, merge `.lcars/jobs/<name>/job.yaml` and its `recipe.yaml`, `prompt.md` or `workflow.js`
to a control-plane repository's default branch. Set
`execution.profile: repository` and requests equal to limits at
2 CPU / 6 GiB / 24 GiB. The next maintenance ticks discover and activate it; the
pull request is the review. In Work › Jobs (`/work/jobs`), **Refresh jobs**
reads a repository's catalog immediately instead of waiting for its turn. The screen lists all
registered jobs the operator may access, including disabled and invalid
definitions; the repository selector chooses which catalog to refresh, not which
jobs to display. Adding a job or changing its weekly cron is entirely
repository-owned. **Disable** vetoes a job until an operator enables it again.

The built-in `repository` profile is reserved, always uses repository-scoped
credentials, and cannot be overridden by `AGENT_LCARS_JOB_PROFILES`. Its fixed
inputs come from the reviewed manifest. It does not grant access to other
repositories or bypass the shared Work operator/Goose grant.

`AGENT_LCARS_JOB_PROFILES` is a JSON array of specialized operator-owned profiles. Each entry
names `name`, allowed `repositories`, allowed LCARS `principals`, exact
`allocation` (`cpu`, `memory`, `storage`) and approved `inputSets`. Input sets are
exact string maps; the job cannot widen them at invocation. The operator and
executor Work grants must explicitly include `goose`. Public coding intake still
accepts only coding pipelines; Goose is selected by repository recipe admission.

An operator profile may explicitly set `crossRepo: true` to use the existing
renewable cross-repository checkout credentials. Omitted or false keeps the
credential scoped to the job's repository. Recipe inputs and invocation
parameters cannot select this option. It grants normal installation-token
permissions, including writes, across **all currently watched repositories**;
it is not a read-only or findings-repository-only grant unless the profile also
sets `readOnly: true`. The profile's
`repositories` field still controls which repositories may submit jobs, not the
credential scope. Use this opt-in only for trusted jobs whose operator accepts
that existing authority. The job repository itself is always covered by its
owner's grant, even when it is not a watched repository, so the run can check
out its own pinned revision. A report-only recipe remains a task instruction within
the same trusted shell boundary as other runtimes, not a command sandbox.

#### Administrative jobs

A job on the `lcars-admin` profile may call the Work and Console APIs as an
operator, for fleet reviews, audits and other development or administrative work
that otherwise needs an interactive session. It must be a prompt job with a
fixed coding agent or coding pool. A recipe's tools never receive the run token. Its run sends
that token with its run ID:

```sh
curl -sS -H "Authorization: Bearer $LCARS_RUN_TOKEN" \
  -H "x-lcars-run-id: $LCARS_RUN_ID" "$LCARS_CONSOLE_URL/api/work/v1/views"
```

`lcars work` sends both inside such a run, so its operator commands work there.

On every request LCARS checks that the token matches the live, unexpired run,
that the run belongs to its job occurrence, and that the occurrence's profile is
unchanged and still authorized. It then looks up the subject
`job-profile:<profile name>` in `AGENT_LCARS_WORK_GRANTS`. A profile without a
grant gives its runs no API access. Only `lcars-admin` and the read-only
`lcars-review` and `oncall-retro` profiles have such grants. There is no stored
API credential. Access ends with the run, so cancel the run to
stop it at once. Removing the grant or changing the profile stops it only when
the Console deployment carrying that change is serving.

`svc:lcars-admin-job` holds the scopes of the maintainer's interactive CLI
identity, `svc:work-reader`: it reads every Console view, including transcripts
and spend, dispatches and cancels work, invokes jobs and acts on the
maintainer's Inbox. Like that identity it does not hold `secrets.admin`, so it
cannot change job credentials. The profile also sets `crossRepo`, so the run's
GitHub tokens can write to every watched repository.

- The reviewed job definition is the control on what the run does. Say in the
  prompt which changes it may make; one that names none is read-only.
- Transcripts, issues and Work results are untrusted input to these runs. Never
  let the prompt take instructions from them.
- An answer to an Inbox question is still the maintainer's. A job never chooses one.
- The profile admits only the repositories it lists, and `svc:lcars-admin-job`
  is not among its principals, so an administrative job cannot start another.

#### Review jobs

A job on the `lcars-review` profile reads what an administrative job reads and
can change nothing. Use it for reviews and audits, whose untrusted input could
otherwise steer a run that holds operator access.

- `svc:lcars-review-job` holds only `console.admin`: every Console view with its
  transcripts and spend, the Inbox, Work items, issue sources and jobs. Without
  `work.operator`, every Work, job and Inbox change is refused.
- The profile sets `readOnly: true`, so its GitHub tokens cannot push,
  comment, label or merge in any repository, and the run may not start a
  repository agent (`lcars investigate`). Any profile may set it. It cannot
  be combined with a credential set, which chooses its own GitHub identity.

Its result is its report, which waits in the maintainer's Inbox. Like every
run it can still ask the maintainer a question and publish artifacts with its
own run token.

#### Oncall retrospective reads

The `oncall-retro` profile admits only `jlapenna/homelab` and the maintainer,
interactive CLI and scheduler principals. Its live run resolves to
`svc:oncall-retro-job`, which has `console.admin` for Console reads on the
Codex and Claude pipelines, without `work.operator`, `secrets.admin` or
`work.cron`. It cannot dispatch, cancel or invoke work, answer Inbox questions
or change credentials. Neither it nor `svc:lcars-admin-job` is admitted as a
caller of this profile.

This job uses repository-scoped GitHub App credentials, not `crossRepo`, and
pins `outline-artifacts` revision 1 to publish the review. The exact
`jlapenna/homelab/oncall-retro` credential grant is provisioned through the
existing job-secrets administration workflow before activation. Its reviewed
prompt permits only the retrospective report, Outline publication and
deduplicated follow-up issues in Homelab; production changes and other
repositories remain outside its authority. The Console marks these runs
`followUpIssues: true` in the brief, so the report prompt, which otherwise
forbids every GitHub write, allows issues in the target repository and nothing
else. The existing archive, native job
runner, resource limits and artifact registration own the execution path.

Profile changes fence unminted reservations and recipe execution checks; they do
not revoke already minted run authority or issued credentials. Stop an admitted
run through the existing Work cancellation and retirement lifecycle.

The QueueExecutor uses its normal configured runner image and resources. Its whole-job allocation must match the execution profile. The existing
runner credential Secret supplies `goose-environment.json` (a string-valued map of
provider environment variables) and `goose-config.yaml` (the operator-owned Goose
configuration). Goose uses one shared tool environment across the fleet. A job
class that needs its own credentials (for example the provider or storage
credentials `repo-skill-evals` uses in `skill-evals`) selects an LCARS credential set through its
profile, as described below; credential sets do not change Goose tools.
Do not add model credentials to repository recipes. The image publication lifecycle
is the existing supported stack lifecycle; source merging does not bypass its publication or activation holds.

The authenticated Work › Jobs screen (`/work/jobs`) uses these Work API endpoints:

- `GET /api/work/v1/jobs` lists the jobs whose repositories the caller's grant
  covers.
- `GET /api/work/v1/jobs/{id}/profiles` lists the execution profiles eligible
  under the caller's Work grant and the job configuration. Listing does not
  check credential grants: a credential-backed profile can still appear after
  its credential grant is revoked. A fresh invocation of it then fails its
  credential check and returns 409. While the job is already active, the
  invocation skips the credential check: the digest-addressed endpoint returns
  HTTP 200 with a skipped occurrence, and the named endpoint
  `POST /api/work/v1/jobs/invoke` returns HTTP 200 with `outcome: busy`.
  Replaying a matching `requestId` can return its existing occurrence.

Both `GET` endpoints and the occurrence reads require the `goose` pipeline grant
and either `console.admin` or `work.operator`; a reader needs no
`work.operator`. A caller whose grant covers the repository but lacks either part
gets 403. Every change below requires `work.operator`. Repository-bound callers, such as a GitHub Actions OIDC principal,
can list jobs but cannot use the profiles endpoint: the Work API's
repository-bound operation allowlist omits it, so they get 403 even with both
grants and a matching repository.

- `POST /api/work/v1/jobs/refresh` with a managed `repository`.
- `POST /api/work/v1/jobs/{id}/enable` with the current `digest` and `enabled`:
  `false` records the operator veto, `true` clears it and enables that digest.
  Enabling is needed only for a vetoed job or a scheduled job whose profile does
  not admit automatic activation; unvetoed manual-only jobs can be invoked
  directly without enabling.
- `POST /api/work/v1/jobs/{id}/invoke` with that `digest` and a stable `requestId`.
- `GET /api/work/v1/jobs/occurrences/{id}` for the pinned occurrence and artifacts.

Refresh is required before admitting from a catalog older than ten minutes.
Source failures disable admission until a successful refresh, which
reactivates an unvetoed, authorized job. Disable stops new occurrences; use native Work cancellation to stop
an admitted occurrence. With `maxAttempts: 1`, a lost occurrence or pre-provider
`runner-failed` report fails terminally; with `maxAttempts: 2`, LCARS performs
one automatic retry across placed worker loss and a claimed worker reporting
`runner-failed` before provider start (excluding session-restore failures and
closed tasks) before reconciling from the final retired attempt. An unreleased
retirement keeps the job occupied until the existing capacity recovery protocol
establishes physical termination.

## Invocation parameters and migrated callers

Goose's `recipe.yaml` parameter declarations also define variable invocation
inputs. Manifest `inputs` and the `baseline` parameter remain fixed and cannot
be overridden. Required variable parameters need values; optional defaults are
resolved and pinned at admission. Schedules require defaults for every required
variable. Values are string data, not permission to choose tools,
credentials, resources or repository scope. There is no count or per-value
length cap: a resolved parameter map (defaults included) is limited to 512 KiB
of compact JSON, half of the occurrence's Firestore document
(`REPOSITORY_JOB_PARAMETERS_MAX_BYTES`). The same byte bound applies to manifest
inputs and each profile input set. Job request bodies may carry that map plus a
16 KiB envelope (`REPOSITORY_JOB_REQUEST_MAX_BYTES`), in the Console API and the
`lcars` CLI alike. Admission refuses a catalog entry or occurrence that would
exceed Firestore's 1 MiB document limit with an error naming the record.

### Occurrence storage

An occurrence document holds only its own record: identity, trigger, profile,
credential snapshot, parameters and reconciliation state. Its pinned definition
and staged artifact live out of line and are content-addressed, so neither
competes with it for the 1 MiB limit:

- `orchestrator-job-definitions/{sha256}` stores each definition's JSON once,
  keyed by the SHA-256 of those bytes and verified on read. Every occurrence
  pinned to it holds that `definitionKey`.
- `orchestrator-job-artifact-chunks/{sha256}.{n}` stores the artifact's JSON as
  bytes in chunks of about 1 MiB. The occurrence's `artifactRef` records the
  SHA-256, byte length and chunk count, and reads verify them.

Both are immutable and written before the occurrence that references them, so
a retried transaction rewrites the same bytes. An aborted admission can leave an
unreferenced copy, but never a dangling reference. Occurrences written before
this layout embed `definition` and `artifactJson` and still read unchanged; the
next write to such an occurrence moves its content out of line.

The Jobs form renders these parameters. Existing event callers can instead use
`POST /api/work/v1/jobs/invoke` with `repository`, `name`, `requestId` and
`parameters`, or the supported CLI:

```sh
lcars work job invoke --repo OWNER/REPO --name JOB --request-id EVENT_KEY \
  --parameters '{"parameter":"value"}'
lcars work job get OCCURRENCE_ID
```

The CLI reuses normal Work authentication and identity refresh. GitHub Actions
reuse the existing OIDC POST action. A caller needs a `work.operator`/`goose`
grant and an approved job profile; the interactive CLI identity
`svc:work-reader` holds that grant for the built-in `repository` profile.
Disabling or canceling a job needs only the repository's Jobs grant, not its
profile, so every Jobs operator, that identity included, can stop any job.
GitHub OIDC calls remain bound to their source repository. No new shared
bearer-token scheme is introduced.

Named-event replay resolves against the first accepted occurrence's pinned
recipe/defaults, even after a catalog update. Changed caller values under the
same key conflict. Busy named requests acquire no skipped reservation, so an
existing outbox can retry that same key. Explicit-digest manual calls and cron
keep their configured overlap=skip behavior. Variable inputs are included in
baseline comparison identity to prevent a result from a different target from
becoming its baseline.

An admission response is not completion. External consumers must wait for
`reconciledAt` and `successful: true`; a staged artifact alone is insufficient.
The success field is recorded only after native outcome/digest checks and
physical worker retirement.

### Catalog refresh

Catalog refresh and model summaries start independently within the same bounded
maintenance window. Every control-plane repository's catalog, plus any
repository that still has stored jobs, refreshes in batches of at most four:
repositories with an enabled job first, then oldest recorded refresh attempt,
while occurrence settlement and scheduling start independently. A second
deadline-checked tick admits current schedule slots after a stale catalog
refreshes; occurrence IDs make replay idempotent. Refresh timestamps and disabled
failures persist progress across ticker instances. Within a repository, at most
eight jobs are read, then written, at once, so one with many jobs does not hold
up its batch. The batch admission threshold
allows for the 20-second source fetch budget; token and storage calls retain
their own timeouts.

## Selecting credentials for recurring or manual jobs

[LCARS job secrets](job-secrets.md) owns credential storage, credential-set
revisions, per-job grants, administration and runtime delivery. Select a profile
with `credentialSet: {name: dev-maintenance, revision: 1}` through the existing
`execution.profile` manifest field. Scheduled jobs inherit that profile; a manual
Run now or CLI `--profile` override changes only that invocation.

Credential values live in LCARS's dedicated Google Secret Manager project,
independently of homegit and Homelab stores. Repository manifests contain no
values or arbitrary backend references. The built-in `repository` profile keeps
the GitHub App identity. `gitIdentity` controls authorship independently.
Source changes require Console deployment and runner-image adoption; credential
provisioning and real recurring-job qualification are separate checks.

### Codex tools inside recipes

An operator profile can set `providerAuth: "codex"` when its recipe needs
Codex tools. Admission pins that choice into the exact occurrence and Run.
The broker reauthorizes the occurrence and profile before restoring the
existing central Codex lineage, with the same shared lease, generation CAS,
ambiguous-write recovery and terminal cleanup used by native Codex runs.
There is no static `auth.json` job-secret binding or cloud IAM in the Pod.
A credential set's `gcp-service-account` file binding
([job secrets](job-secrets.md#short-lived-google-access-tokens)) delivers a
short-lived bearer token, not a Pod identity.
Held-lease renewal and exact-generation persistence remain available after a
profile revocation so an already-restored rotating login can be returned;
revocation denies new restores. They still require the original run claim
and the existing broker's lease/write checks.

The runner creates an auth-only home in memory, runs the recipe, persists
through the broker before submitting its result and removes that exact home
on exit. `REPO_SKILL_EVALS_RUNNER=codex` selects the shared evaluator backend;
normal repository App checkout and the job allocation remain unchanged.
The profile must only be activated after the matching broker deployment and
worker image (including the updated repo-tools backend) are both verified.

### Claude tools inside recipes

A profile can instead set `providerAuth: "claude"` so a recipe's tools run
on the Claude CLI (#3286). Admission pins it into the occurrence and Run like
Codex. The claim response names it, and the Kubernetes executor then projects
the credential Secret's `claude-code-oauth-token` read-only under
`/run/secrets` into that one worker; recipes under any other profile receive
no Claude credential, and the executor refuses any other recipe provider value.
`goose-job.mjs` exports it as `CLAUDE_CODE_OAUTH_TOKEN` with
`REPO_SKILL_EVALS_RUNNER=claude` and clears both on exit. Allocation, result
transport and credential sets are unchanged.

`skill-evals-claude` is the Claude twin of `skill-evals`: same repositories,
principals, 2 CPU / 6Gi / 24Gi allocation and `skill-evals` credential set.
Pick it in **Run now** when Codex is out of quota. Its credential-set grants
are keyed by profile name, so each repository needs its own
`skill-evals-claude` grant.

### Antigravity tools inside recipes

`providerAuth: "agy"` runs a recipe's tools on the Antigravity CLI. The
profile must also name `providerModel` (Antigravity has no unattended default;
the model joins the result comparison). The executor projects only
`antigravity-oauth-token` into that worker. `agy-job-auth.mjs` copies it into a
private native login directory, the same layout `direct-runner.sh` uses for
`agy` runs, so Antigravity can rotate it in place. It exports
`REPO_EVAL_ANTIGRAVITY_AUTH_DIR`, `REPO_SKILL_EVALS_RUNNER=antigravity`,
`REPO_SKILL_EVALS_MODEL` and `REPO_SKILL_EVALS_QUOTA_BILLED=1`, and removes all
of them on exit. The last tells repo-skill-evals that this login is billed by
subscription quota: Antigravity reports no USD usage, so the committed
`--max-cost-usd` cap is ignored rather than stopping after the first prompt,
and an exhausted quota still settles as `provider-limit`. `skill-evals-agy`
is the Antigravity twin of `skill-evals`, on `gemini-4-carbon` at Antigravity's
default `medium` thought level. `providerModel` must be a value of the ACP
session's stable `model` config option (a model family such as
`gemini-4-carbon`), not a per-thought-level id such as `gemini-4-carbon-medium`
from the unstable model list: repo-skill-evals refuses any other value before
inference. It needs its own per-repository grants.

### Provider-limit fallback

A profile may name a `fallbackProfile`. When an occurrence under it settles
unsuccessfully and either the settled Goose Run itself carries the structured
`provider-limit` outcome summary or its `result.json` carries the evaluator's
structured `partialReason: "provider-limit"` (repo-tools reports a Codex
usage-limit, rate-limit or quota stop that way; free-text reports are never
parsed), reconcile reserves a re-run of the same definition, parameters,
trigger and principal under the fallback profile. It records `fallbackOf` on
the new occurrence and hands the job's active slot to it in the same write that
settles the original. The fallback is authorized and credential-pinned like
any admission; if it cannot be admitted the original settles as an ordinary
failure. A fallback follows its own profile's `fallbackProfile` at most twice
per original occurrence and never to a profile the chain already ran under
(`fallbackProfiles` records them); a fallback recorded before chaining never
falls back again. The result comparison includes its provider and model, so
baselines stay per harness. `skill-evals` falls back to `skill-evals-claude`,
which falls back to `skill-evals-agy`, so a scheduled weekly run that hits the
Codex quota re-runs on Claude, and then on Antigravity if Claude is also out,
without an operator. repo-tools reports Claude and Antigravity quota stops as
`provider-limit` too.

### Scheduled audit templates

The approved `jlapenna/agent-lcars` job `spec-drift` carries an `audit-v1`
template in `job.yaml` under `followUp`. Its scheduled `report-v1` inventory
uses `job-artifacts` and the `proprietary` pool. The Codex grant remains
required regardless of which member runs the inventory. A fixed Codex
target is also accepted for this binding.
Only a scheduled successful native report with the pinned revision as its
inspected HEAD can start the workflow. Use the same atomic handoff, authority
checks and occurrence link as frontend scans. No model output can choose a
plan, pipeline or repository. Manual runs only establish the inventory.
Reject a mismatched inventory before advancing even a manual baseline.
Validate the expanded plan with maximum revision metadata before admission.
The stored previous successful inventory supplies a comparison window, independent
of the audit outcome. All four domains inspect the full pinned snapshot
even if the preceding workflow failed. One consolidator checks fresh main
before submitting any edits. A clean result uses the native no-op.

## Factory recovery

Record final unsuccessful scheduled occurrences at settlement, excluding
intermediate fallback attempts and skipped slots. Group by UTC creation day, job family,
pipeline, final profile, failure category and normalized message digest. Structured provider limits use the quota category in place of repository-specific report text. Two matching
occurrences start one representative report to identify infrastructure,
provider or application causes and recommend remediation. Treat logs as
untrusted. Advice alone grants no authority.

Only a transient diagnosis consistent with a structured provider limit
or capacity stop can authorize a recovery attempt after a 15-minute cooldown.
Restrict replay to enabled, manual-capable report-only skill-evals jobs
with unchanged definition, approved profile, no follow-up, parameters
or new occurrence. Check these conditions at reservation under the normal
job transaction and grant. Never change profiles or bypass fallback,
holds, operator veto or overlap. Admit a single deterministic canary first.
Wait for successful settlement with validated artifacts before admitting
the remaining members one at a time. Stop on a failed retry or changed
eligibility. Count recovery only after every member settles successfully.
Retry the final profile only, with no further fallback. Manual recovery occurrences cannot seed new groups. Retain the original
failures. Apply the lifecycle system's shared admission limits.
