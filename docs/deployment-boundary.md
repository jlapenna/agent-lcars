# What is the app, and what is our deployment of it

This repo holds both the Agent LCARS application and the configuration that
runs _our particular instance_ of it. Telling them apart used to be a
grep-and-hope exercise. This document is the inventory, and names the one
place each kind of instance-specific value lives.

The honest headline: **most of it cannot be moved into a single
`deploy/` directory**, for reasons that are external constraints rather than
choices. So the boundary is enforced by _module_, not by directory, and this
file is the map.

## Why there is no single deployment directory

| Config                         | Where it must live                 | Why it can't move                                                                                                                                                             |
| ------------------------------ | ---------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apps/console/apphosting.yaml` | the App Hosting backend's root dir | `firebase.json` sets `apphosting[0].rootDir: apps/console`, and App Hosting reads `apphosting.yaml` from that root. Moving it means the backend stops finding its own config. |
| `.github/workflows/*.yml`      | `.github/workflows/`               | GitHub only reads workflows from that exact path. There is no configuration that relocates it.                                                                                |
| `firebase.json`                | repo root (by convention)          | Moving it requires `--config` for the local SUT and E2E emulator. The prebuilt deploy passes `--root-dir apps/console` and `--backend` explicitly.                            |
| `infra/terraform/`             | anywhere                           | Already separate — this one _is_ co-located, and always was.                                                                                                                  |

## Where instance identity actually lives

### 1. `apps/console/src/lib/deployment.ts`

The **only** module in console source that names this instance. Everything
else asks it:

| Value                      | Env var                                             | This deployment                                                                                                                                               |
| -------------------------- | --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| console admin logins       | `AGENT_LCARS_ADMIN_GITHUB_LOGINS`                   | `jlapenna,lizsprinkles`                                                                                                                                       |
| maintainer login           | `AGENT_LCARS_ADMIN_GITHUB_LOGIN`                    | `jlapenna` -- **required**, no fallback                                                                                                                       |
| agent fleet login          | `AGENT_LCARS_FLEET_GITHUB_LOGIN`                    | `agent-lcars-bot`                                                                                                                                             |
| artifact share base URL    | `AGENT_LCARS_ARTIFACT_SHARE_BASE_URL`               | `https://share.lan.jlapenna.net` -- **required**, no fallback                                                                                                 |
| Ovis URL per session host  | `AGENT_LCARS_OVIS_URL_BY_HOST`                      | `{"pike":"https://herdr.lan.jlapenna.net","worf":"https://…/?machine=hc-…"}`; optional, only a `machine` query, unlisted host: no link, malformed: no start   |
| control-plane repository   | `AGENT_LCARS_CONTROL_PLANE_REPOSITORY`              | `jlapenna/agent-lcars`                                                                                                                                        |
| control-plane repositories | `AGENT_LCARS_CONTROL_PLANE_REPOSITORIES`            | required; matches `AGENT_LCARS_WATCHED_REPOS`                                                                                                                 |
| watched repos              | `AGENT_LCARS_WATCHED_REPOS`                         | required, matches control-plane set. Optional [issueProfiles](repository-agents.md#github-issue-agent-profiles) maps labels to local agents                   |
| this console's own URL     | `AGENT_LCARS_CONSOLE_URL`                           | `https://lcars.jlapenna.net` -- **required**, no fallback                                                                                                     |
| console description        | `AGENT_LCARS_CONSOLE_DESCRIPTION`                   | `jlapenna/agent-lcars — multi-agent issue activity`; unset falls back to a generic, deployment-neutral string (build-time metadata can't read a required var) |
| console repository URL     | derived from `AGENT_LCARS_CONTROL_PLANE_REPOSITORY` | `https://github.com/jlapenna/agent-lcars` -- no separate var                                                                                                  |
| Codex central auth object  | `AGENT_LCARS_CODEX_CENTRAL_AUTH_OBJECT`             | `jlapenna/agent-lcars/auth.json` -- **required**, no fallback (#1751)                                                                                         |

Repository identity is explicit: the watched and control-plane sets are both
required and must match exactly. `apphosting.yaml` records that shared set so
what production runs with is visible in config rather than only in source.

Six of the values above are `required()`: maintainer login, artifact share
base URL, this console's own URL, control-plane repository, control-plane
repositories, and the Codex central auth object (#1751).
A fork that leaves a required value unset fails at startup
with a clear
`process.env.<NAME> not defined` message
(`validateStartupConfiguration()` in `startup-configuration.ts`, called from
`instrumentation.ts`'s `register()`; it runs `validateDeploymentIdentity()`
and parses `AGENT_LCARS_CONTROL_PLANE_REPOSITORIES`).
The fleet login is optional. `agentFleetLogin()` defaults to `agent-lcars-bot`
when `AGENT_LCARS_FLEET_GITHUB_LOGIN` is unset.
The console description is also optional. Next.js reads it
from `layout.tsx`'s static `export const metadata`, which Next.js evaluates
during `next build` itself, before any runtime env is available -- a
`required()` read there fails the production build, not a request. It falls
back to a generic, deployment-neutral string instead.

`tools/saved-session`'s CLI tools (`capture.mjs`, `mint.mjs`, `verify.mjs`)
default their `--origin` flag to `AGENT_LCARS_CONSOLE_URL` when it's set in
the calling shell's environment -- the same variable this table names, so
pointing the tools at a deployment means exporting that one variable, not
editing source. Unset and no `--origin` flag is a clear startup error, not a
silent fall-through to this fleet's console.

Server-only. `@agent-lcars/util-server` must never reach a client bundle, which is
why `shareArtifactUrl` lives here rather than in `format.ts` — that module
is imported by client components.

### 2. Telemetry privacy scope (`~/.config/agent-lcars/config.json`)

The retired host watcher's `AGENT_TELEMETRY_CHECKOUT_ROOTS` scope is
deleted along with the daemon. Workstation telemetry now comes from the
`lcars hook` client, whose privacy boundary is the per-host
`~/.config/agent-lcars/config.json` `repos` allowlist (see
`apps/telemetry-watcher/README.md`, "Host setup"), delivered by Homelab's
homegit. `runner finalize` uses the wildcard runner roots from
`@agent-lcars/telemetry`'s `runnerWatchRoots`, which is correct because the
container is single-purpose.

### 3. `apps/console/src/lib/work-grants.ts`

Who may operate the Work API, and how many runs it will let be live at once.
`authenticateWorkRequest` (`work-auth.ts`) maps a verified Google
service-account ID token, GitHub Actions OIDC identity, or Auth.js session to
a principal by looking it up here — an unlisted subject gets no access at all,
regardless of how it authenticated. A GitHub Actions caller's signed
repository maps generically to `github-actions:<owner/repo>`; it is neither a
Sprinkles-specific branch nor a provider-routing selector.

| Value                    | Env var                     | This deployment                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| ------------------------ | --------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| grants                   | `AGENT_LCARS_WORK_GRANTS`   | operators, allowed `github-actions:<owner/repo>` automation (`claude`, `codex`, `opencode`, `agy`, `pi`, `goose`), `svc:telemetry-writer` executor (`claude`, `codex`, `opencode`, `agy`, `pi`, `goose`), and the interactive operator `svc:work-reader`: `claude`, `codex`, `opencode`, `agy`, `pi`, `goose`; the `svc:job-scheduler` ticker: `goose`, `claude`, `codex`, `opencode`, `agy`, `pi` (`work.cron`); the `svc:claw-homelab-ops` zone executor: `claw-investigator`, `claw-default` (`work.executor`); `user:jlapenna` and the maintainer-impersonated `svc:claw-operator` admit `claw-investigator`, `claw-default` (`work.claw.admit`); `svc:linear` (`work.operator`, `channel: "linear"`); `svc:job-secret-operator` (`secrets.admin`); `svc:homelab-observer` (`costs.reader`, `review-metrics.reader`); each workstation's `svc:agent-events-<host>` delivery agent: `goose` (`events.deliver` only) |
| Google ID token audience | `AGENT_LCARS_WORK_AUDIENCE` | `agent-lcars-work`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |

Authorized native Work creation, redispatch, replies, and due schedule slots
enter the durable queue even when the fleet is full. QueueExecutor reserves
host capacity before claiming a run; queued capacity waits do not expire or
consume execution retries. The former `AGENT_LCARS_WORK_MAX_LIVE_RUNS` intake
cap is retired. Execution capacity remains controlled by the autoscaler.

Unlike `deployment.ts`, these have no fallback identity or scope baked into
source — an unset `AGENT_LCARS_WORK_GRANTS` means an empty grant list (nobody
can operate the API), and every configured grant must explicitly declare its
non-empty `scopes` list. Every admitted run uses
QueueExecutor, regardless of its provider or whether it came from GitHub, the
console, a Work API GitHub-anchor dispatch, native Work, a schedule tick, or
redispatch. Callers and work specifications never choose a route.

The autoscaler's identities need their own grant rows in
`AGENT_LCARS_WORK_GRANTS`, distinct from an operator's. The executor
(`svc:telemetry-writer`, whose key is mounted into runner pods) receives only
`work.executor` to claim queued runs. The schedule and maintenance ticker
authenticates with the dedicated `job-scheduler` key
(`LCARS_SCHEDULER_CREDENTIALS`, never runner-mounted) and its
`svc:job-scheduler` grant holds the separately checked `work.cron` scope across
`goose` and the five native coding harnesses (`claude`, `codex`, `opencode`,
`agy`, `pi`), where holding `work.cron` for `goose` also identifies it as the
repository-job automation principal (`#3217`). Neither scope implies
`work.operator`:

```json
[
  {
    "principal": "svc:telemetry-writer",
    "subjects": ["telemetry-writer@agent-lcars.iam.gserviceaccount.com"],
    "pipelines": ["claude", "codex", "opencode", "agy", "pi", "goose"],
    "scopes": ["work.executor"]
  },
  {
    "principal": "svc:job-scheduler",
    "subjects": ["job-scheduler@agent-lcars.iam.gserviceaccount.com"],
    "pipelines": ["goose", "claude", "codex", "opencode", "agy", "pi"],
    "scopes": ["work.cron"]
  }
]
```

`runs-router.ts`'s `claim` route requires `work.executor`, never
`work.operator`; `schedules/tick` requires `work.cron`, never
`work.operator` or `work.executor` alone. A principal granted only either
scope is refused from every other `/items`/`/schedules` operation
(`work-router.test.ts`/`schedule-router.test.ts`'s "…-only principal"
tests). `pipelines` gates which pipelines the executor may claim, the same
field an operator's grant uses to gate `create`/`redispatch`. `POST
/runs/claim` derives selection from that grant alone.

The operator grants include the four existing coding pipelines (`claude`,
`codex`, `opencode`, `agy`) — plus `goose` on the maintainer,
`svc:production-verifier`, interactive `svc:work-reader`, and
repository-bounded `workflow:member-automation` grants — alongside `workflow:work-create` and Sprinkles' App Hosting service
principal. Pi is enabled for the maintainer, interactive reader, Linear and both workflow operators. Each declares `work.operator` explicitly. The
published `work-create.yml` workflow is contract-tested against that list, so
its provider canaries cannot fail at API admission. The telemetry-writer
identity remains a provider-neutral executor, distinct from an operator, whose
executor grant and direct-runner claim support cover every admitted provider;
the separate `svc:job-scheduler` identity holds `work.cron` exclusively for the
server-owned schedule and maintenance ticks.

`svc:work-reader` (`work-reader@agent-lcars.iam.gserviceaccount.com`) is the
interactive-session Work CLI identity (#2502). Its grant declares
`work.reader`, `costs.reader`, `work.operator` and `console.admin` for the five coding
pipelines and `goose`, covering ownership queries, authorized Work operations
and repository jobs on the built-in `repository` profile. The
historical account name remains stable. Only the maintainer's Google
account may impersonate it; see
[fleet credentials](fleet-credentials.md#work-reader-interactive-work-owner-query).

`svc:lcars-admin-job` holds the same scopes and pipelines for the runs of an
[administrative job](repository-jobs.md#administrative-jobs). Its subject,
`job-profile:lcars-admin`, names a job profile, not an external identity: only a
live run of a job on that profile resolves to it. `svc:lcars-review-job` does
the same for `job-profile:lcars-review` with `console.admin` alone, for a
[review job](repository-jobs.md#review-jobs).

#### Queue executor routing

QueueExecutor is the only execution route; there is no App Hosting flag or
per-request executor selection, and every entry point reaches the same
durable queue. The
autoscaler's matching console URL and credentials claim and run that
queue, and the shared executor also ticks native schedules every five
minutes through the Work API. A `runtimes_only` zone executor never ticks and
refuses to start with `LCARS_SCHEDULER_CREDENTIALS` set. Every healthy
shared-executor replica may tick; deterministic schedule item ids and the Work API's durable orchestrator coalesce a shared
due slot to one item/run. Its image and mounts are documented in
`apps/runner-autoscaler/README.md`. This repository owns server routing,
executor/scheduler grants, and the Kubernetes Job backend (the queue
executor's only backend); Homelab owns autoscaler deployment, Kubernetes
namespace/RBAC, provider Secrets, node readiness taints, and sizing. Job-specific
application credentials are a separate LCARS-owned boundary: its dedicated
Google Secret Manager project, credential sets and exact job grants are described
in [job secrets](job-secrets.md). They are not provisioned through homegit or
Homelab's secret store. Executor
configuration changes how workers launch, never server admission or provider
credential authorization.

### 4. Workflows — repo variables

Not extractable by relocation (`.github/workflows/` is a fixed path), so
these live as **repo variables** instead. Identity and deployment variables
fail _closed_ if unset: an empty value makes an auth step or workflow input
check fail. Telemetry is the deliberate exception: the shared lane owns
its non-secret fleet WIF/provider identity and uses that canonical default
when a caller omits or empties the legacy override variables.

| Variable                          | This deployment                                                                  | Used by                                                                                                                                                                                    |
| --------------------------------- | -------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `E2E_ENABLED`                     | `true`                                                                           | CI E2E operational kill switch; unset/missing enables the job; only `false` disables it                                                                                                    |
| `GCP_PROJECT_ID`                  | `agent-lcars`                                                                    | deploy-console, configure-github-app-webhook, onboarding-audit                                                                                                                             |
| `GCP_WIF_PROVIDER`                | `projects/611425338852/…/providers/github`                                       | Console-adjacent GitHub workflows only                                                                                                                                                     |
| `GCP_DEPLOYER_WIF_PROVIDER`       | `projects/611425338852/…/workloadIdentityPools/github-deployer/providers/github` | deploy-console only; provider accepts `deploy-console.yml` from `main`                                                                                                                     |
| `GCP_DEPLOYER_SA`                 | `github-deployer@agent-lcars…`                                                   | deploy-console only; the App Hosting deploy impersonates it through `GCP_DEPLOYER_WIF_PROVIDER`                                                                                            |
| `GCP_WEBHOOK_CONFIG_WIF_PROVIDER` | Terraform output `github_app_webhook_configurator_workload_identity_provider`    | configure-github-app-webhook only; provider accepts that workflow from `main`                                                                                                              |
| `GCP_CODEX_AGENT_SA`              | `codex-agent@agent-lcars…`                                                       | `work-create.yml`, QueueExecutor Codex auth broker, and console-session verification                                                                                                       |
| `GCP_WEBHOOK_CONFIG_SA`           | Terraform output `github_app_webhook_configurator_service_account`               | configure-github-app-webhook; reads only the webhook HMAC secret                                                                                                                           |
| `GCP_APP_AUDIT_WIF_PROVIDER`      | Terraform output `app_registration_audit_workload_identity_provider`             | onboarding-audit only; provider accepts that workflow from `main`                                                                                                                          |
| `GCP_APP_AUDIT_SA`                | Terraform output `app_registration_audit_service_account`                        | onboarding-audit `app-registrations` job; reads only the reviewer App key                                                                                                                  |
| `AGENT_FLEET_LOGIN`               | `agent-lcars-bot`                                                                | agent-automerge, onboarding-audit                                                                                                                                                          |
| `AGENT_LCARS_CLIENT_ID`           | `Iv23liO6X8pLJLcTFzyv` (the Agent LCARS GitHub App)                              | agent-automerge, configure-github-app-webhook, label-contract-audit, onboarding-audit, refresh-runner-pnpm-seed (the Console reads its own `AGENT_LCARS_APP_CLIENT_ID`, not this variable) |
| `APPHOSTING_BACKEND_ID`           | `agent-lcars`                                                                    | deploy-console                                                                                                                                                                             |
| `AGENT_BOT_LOGINS`                | `["claude[bot]","agent-lcars[bot]","agent-lcars-reviewer[bot]"]`                 | agent-automerge — REST-shaped, see `docs/bot-identity-formats.md`                                                                                                                          |
| `NX_CACHE_URL`                    | homelab Nx cache                                                                 | CI jobs                                                                                                                                                                                    |
| `ONBOARDING_AUDIT_REGISTRATIONS`  | optional                                                                         | `onboarding-audit.yml`                                                                                                                                                                     |

`deploy-console.yml` runs admission, native container construction, and
App Hosting import as three separate jobs. Admission runs on the
`agent-lcars-ci-control` lane and import on `agent-lcars-ci-light`.

CI's `Build Console image` job on a push to main builds the same image while
`Verify` runs, and construction reuses it. Reuse needs an unexpired artifact
named for the source commit, in the CI run that triggered the deployment, whose
manifest names that commit and whose archive matches its recorded checksum.
Anything else, including a manual or recovered deployment, builds from source.
An early image grants nothing: it holds no deployment credential, `Verify`
ignores the job's result, and automatic deployment checks for a successful
`Verify` before import. On `workflow_dispatch`, the gate sets
`verify_passed=true` without querying CI. The separate source-order check
still applies to `recovered-ci`. The CI run does not end until this job does, so a deployment
and the next main run wait for it; it stops after 8 minutes.

Construction
stays on GitHub-hosted `ubuntu-slim` because the production image is native
amd64 and ARC lanes can place a job on the arm64 overflow nodes; it uses that
lane's 1 CPU, 5 GiB RAM, 14 GiB storage envelope and a 15-minute deadline. The build uploads an immutable container artifact;
the deploy job verifies it before authenticating and imports its registry
digest without a managed Cloud Build. App Hosting import uses the lane’s baked
Node 26 when it matches the runner architecture and runs the setup action otherwise.
Only admitted runs enter the shared
deployment lock. Inside
that lock, automatic sources must belong to current main history and move
forward from the last actual rollout. A validated ancestor can deploy while a
newer tip waits for CI. The same fence applies to `recovered-ci`; explicit
manual source pins retain their intentional override.

The fence reads paginated deployment history and all job attempts. Immutable
`[source:<SHA>]` markers identify the source; workflow `head_sha`, aggregate
success and creation order do not prove rollout. A started failed/cancelled
rollout remains a possible effect, and a failed serving check does not undo a
successful rollout. Unknown provenance, incomplete history, incomparable
commits or API errors fail closed. History scanning treats the earlier of run `updated_at` and
`run_started_at` plus GitHub's 35-day run-attempt limit as an upper bound on
its steps (retention cleanup advances `updated_at` on old runs), rejects
observed violations, and excludes earlier
records only after a proved later successful rollout. This contract covers the
owning workflow's retained history; deleted history or out-of-band production
changes require operator reconciliation. Actual rollout and serving evidence
remain necessary for completion.

`DISPATCH_FIRESTORE_DATABASE_ID` is deliberately absent from this table: it
is not a repo variable. It is an App Hosting environment value
(`apps/console/apphosting.yaml`) read by the hosted orchestrator runtime
(`apps/console/src/lib/orchestrator-runtime.ts`). The worker-side dispatch
preflight that once read it — authenticating as a dedicated
`dispatch-preflight` service account is retired: QueueExecutor workers do not
authenticate directly to Firestore.

After applying Terraform, map the dedicated webhook configurator and App
registration audit outputs to the repository variables their workflows consume:

```sh
gh variable set GCP_WEBHOOK_CONFIG_WIF_PROVIDER --body "$(terraform -chdir=infra/terraform output -raw github_app_webhook_configurator_workload_identity_provider)"
gh variable set GCP_WEBHOOK_CONFIG_SA --body "$(terraform -chdir=infra/terraform output -raw github_app_webhook_configurator_service_account)"
gh variable set GCP_APP_AUDIT_WIF_PROVIDER --body "$(terraform -chdir=infra/terraform output -raw app_registration_audit_workload_identity_provider)"
gh variable set GCP_APP_AUDIT_SA --body "$(terraform -chdir=infra/terraform output -raw app_registration_audit_service_account)"
```

The webhook configuration workflow deliberately does not read the `latest`
secret version. App Hosting resolves Secret Manager values into a serving
revision during deployment, so a newer secret version can exist before that
revision is live. Deploy and verify App Hosting first, then configure GitHub
with the exact positive-integer version used by that deployment:

```sh
gh workflow run configure-github-app-webhook.yml --ref main -f webhook_secret_version=1
```

For a rotation, replace `1` with the new version only after the deployment
carrying that version has completed and the production route is healthy.

Image publication intentionally has no repository variable or workflow.
Canonical `jlapenna/homelab` owns the internal registry endpoint, remote
BuildKit endpoint, and publisher credential; see
`docs/image-publish-routing.md` for the source-to-image map. A fork changes
those trust decisions in its own canonical infrastructure, not through an
Agent LCARS repository variable. This repository sends Homelab no rollout
signal: Homelab and Agent LCARS are separate systems, so no workflow here uses
the Agent LCARS App to dispatch Homelab. Homelab learns that `ci` passed on
`main` from its own
[GitHub Actions exporter](../apps/github-actions-exporter/README.md#how-events-arrive),
which writes a file on the Homelab controller when Homelab's deployment sets
`PASSED_RUN_SIGNALS` and watches that file. Homelab also delivers `main` on
its own daily backstop, when it applies new configuration, or through the
maintainer handoff below.

#### Homelab-owned source delivery

After required CI succeeds for a reviewed commit on Agent LCARS `main`, record
that full lowercase 40-character commit SHA and its successful CI run. Obtain
approval for the specific reconciliation command and target before dispatching
from a maintainer environment with Homelab access:

```sh
# Replace this value with the full main commit SHA validated by required CI.
validated_sha='<40-character-lowercase-main-commit-sha>'
gh workflow run source-reconcile.yml -R jlapenna/homelab \
  -f source=agent-lcars -f sha="$validated_sha"
```

Both `source` and `sha` are required by Homelab's
[source reconciliation workflow](https://github.com/jlapenna/homelab/blob/main/.github/workflows/source-reconcile.yml).
The SHA identifies the CI-validated request; it does not install a new version
pin. The reconciler delivers latest reviewed `main`. Read the current remote
workflow inputs before preparing this handoff; comparing its input declarations
does not require dispatching it. Record the resulting reconciliation run and
verify adoption by each affected consumer rather than treating workflow
submission or Console deployment success as delivery evidence.

#### CLI consumers and adoption gates

The `lcars` CLI is built from telemetry-watcher source, but its consumers have
independent delivery paths:

| Consumer            | Delivery owner and existing contract                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | Adoption evidence                                                                                                                     |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| Workstation CLI     | [Publish workstation CLI](../.github/workflows/publish-workstation-cli.yml) builds the bundles and launcher from each `main` revision that passes CI and publishes them as the `workstation-cli` release asset `lcars-workstation-cli.tar.gz`, replacing it only when the CLI changed. Homegit owns installation: it unpacks that asset at `~/.local/share/agent-lcars-cli`, links `~/.local/bin/lcars` to the launcher inside, and refreshes it on apply, on the hosts it enrolls for telemetry. The release follows `main` and is never pinned. The [installer](../apps/telemetry-watcher/bin/install-session-title-cli.sh) is for development only and refuses to write over the managed copy. | Read `~/.local/share/agent-lcars-cli/REVISION` on the host, check `sha256sum -c SHA256SUMS` there, and invoke the installed launcher. |
| Runner CLI          | Homelab owns publication and reconciliation under the [image-publish routing contract](image-publish-routing.md). The [runner Dockerfile](../apps/runner-autoscaler/runner-image/Dockerfile) bakes the CLI bundle and launcher. The former watcher-daemon image is retired (hooks telemetry phase 3).                                                                                                                                                                                                                                                                                                                                                                                             | Record the running image digest and source revision; test the CLI baked into that runner digest.                                      |
| Artifact viewer     | This repository owns the [viewer app](../apps/artifact-viewer/README.md) and its image; its [contract](artifacts.md#6-share-viewer-the-lcars-artifact-viewer) is in `docs/artifacts.md`. Homelab publishes the image under the [image-publish routing contract](image-publish-routing.md), runs it, and owns the Caddy routes, security headers and probes in front of it. The hosts it names are in its `src/deployment.ts`, `sandbox/index.html` and `Caddyfile`.                                                                                                                                                                                                                               |
| Managed Codex hooks | Homelab's Ansible writes the root-owned `/etc/codex/hooks.json` on workstations, with the text `lcars integration managed codex` prints ([hook ownership](hooks-telemetry-design.md#46-workstation-distribution-homegit)). Add the entry to the capability record here first, then update Homelab's copy.                                                                                                                                                                                                                                                                                                                                                                                         | `lcars integration status codex` on the host reports the managed hooks as current.                                                    |

For a CLI source change, workstations need no handoff: the publish workflow
and homegit deliver it. The archive's `REVISION` names the last `main` commit
that changed what the CLI is built into, so a merge that leaves the bundles
byte-identical publishes nothing and moves nothing. To confirm a change that
does alter them, read the `Publish workstation CLI` run for the merged
revision, then `~/.local/share/agent-lcars-cli/REVISION` on each affected
host after homegit's next apply. The release notes name the revision the
publisher last started on, which can be ahead of the archive after an
interrupted run; the archive is the evidence. To take a bad build back,
revert it on `main`: the revert's own run publishes the earlier bundles.
For the runner image, hand the maintainer the reviewed main SHA and CI
receipt, the affected image consumers, the image-publish link above, and the
verification command below, and obtain approval for any Homelab rollout
before executing it. Follow the existing image selection contract; Console
rollout does not update workstation bundles or prove image adoption.

After delivery or rollout, invoke the installed workstation launcher or
the runner image's baked `/usr/local/bin/lcars`, using an existing failed Work
item that the caller is authorized to read:

```sh
lcars work status <failed-work-id> --watch
```

It must print `failed` and exit **1 promptly**, without waiting for another
poll when the first response is already terminal. Record the launcher path,
bundle hash or immutable image digest, output, elapsed time and exit status.
A bounded loopback fixture with a fixture-only token and an explicitly
local API origin can verify the same behavior without production reads or
Work mutation. Exercise the installed/baked artifact, not a freshly built
source bundle. A stale bundle that rejects `work status` or `--watch` is an
**unmet delivery gate**, even if CI, Console deployment or the source issue
is already complete. Retain that gate and its installation/rollout resume
trigger in the delivery handoff.

One further exception:

- **Prose still names the logins** — step names ("Claim the issue as
  agent-lcars-bot"), `::warning::` text, and the agent prompt bodies. These are
  human-readable strings, not config; interpolating them would make the
  already-long prompts harder to read for no functional gain. A fork should
  update the prompt text by hand.

`deploy-console.yml` previously read the provider and deployer SA from
repository _secrets_, duplicating what the agent workflows hardcoded.
Neither value is confidential, and both are determined by
`infra/terraform/main.tf`: it declares a dedicated `github-deployer` workload
identity pool and provider
(`google_iam_workload_identity_pool_provider.github_deployer`, alongside the
separate `github`, `github-app-webhook-config`, and `app-registration-audit`
pools) in project `agent-lcars` (number `611425338852`), and the deployer SA is
`google_service_account.github_deployer`'s `account_id`. `deploy-console.yml`
now reads them from the dedicated `GCP_DEPLOYER_WIF_PROVIDER` and
`GCP_DEPLOYER_SA` repository variables rather than the shared `github` pool.

The old `GCP_WORKLOAD_IDENTITY_PROVIDER` / `GCP_DEPLOYER_SERVICE_ACCOUNT`
secrets are now unreferenced. They were left in place rather than deleted —
secret values cannot be read back, so deleting them is irreversible and
buys nothing. Remove them by hand once a deploy has run green on the
variables.

#### Agent CI reruns

Agents may rerun failed CI on the pull request they are working on
(`agent-protocol` reference §8). That needs `actions: write`. Direct runs
get it from their own checkout token: `DIRECT_RUNNER_PERMISSIONS` in
`apps/console/src/lib/github-app-tokens.ts` mints a repository-scoped App
installation token that includes `actions: write`, and the runner's `gh`
wrapper reads the renewed token from disk on every call, so the one-hour
expiry never cuts a long run off. A Goose job whose profile supplies its
own GitHub credential gets that credential's permissions instead, which
may lack `actions: write`. Nothing exports `$ACTIONS_RERUN_TOKEN`. The
retired hosted lane's `AGENT_CI_RERUN_TOKEN` repository secret was deleted
on 2026-11-13.

The direct-run token's complete grant is `actions: write`, `contents: write`,
`pull_requests: write`, `issues: write`, `checks: read`, and the optional
`workflows: write`. `checks: read` lets a worker read the check runs it must
see green before it readies, arms, or merges a pull request
(`gh pr checks`, `statusCheckRollup`). A private repository's check runs are
unreadable without it; public `agent-lcars` hid that gap. Every fleet
installation has approved the App's `checks: write`, so the grant does not
make a mint fail; a new installation must approve it, or every direct-run mint
there fails with HTTP 422. Commit statuses (`statuses`) are deliberately not
requested.

The credential must never be an Actions workflow's own `GITHUB_TOKEN`: that is
the control plane's credential, and handing it to agent code would let that
code act as the controller ([#645](https://github.com/jlapenna/agent-lcars/issues/645)).
QueueExecutor direct runs unset `GITHUB_TOKEN` and `GH_TOKEN` before spawning
any provider process (`direct-runner.sh`, `goose-job.mjs`).

### 5. Terraform

`infra/terraform/` is entirely instance config by definition: project id,
service accounts, WIF pool, secret containers, budget. It owns secret
_containers_ but never secret _values_ (see `AGENTS.md`).

### 6. Protocol docs

The shared `agent-protocol` names `jlapenna` and `agent-lcars-bot` directly
because they are fleet-wide constants across every onboarded repository.
Agent LCARS-specific deployment and infrastructure policy stays in
`agent-lcars-dev`, whose `references/control-plane.md` describes control-plane
internals.

## If you fork this

1. `apps/console/src/lib/deployment.ts` — or just set the env vars.
2. `~/.config/agent-lcars/config.json` on each host — the `lcars hook`
   repository allowlist; there is no default.
3. `infra/terraform/variables.tf` — project id, owner, repo.
4. The repo variables in §4 (`gh variable set …`) — no workflow edits needed.
5. `firebase.json` — set `apphosting[0].backendId` to match the deployment
   variable `APPHOSTING_BACKEND_ID`. Update the environment block in
   `apps/console/apphosting.yaml`.
