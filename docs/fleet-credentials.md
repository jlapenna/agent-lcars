# Fleet credentials: what each token is and how to mint it

Every credential the agent fleet consumes, who is able to mint it, where the
canonical copy lives, and the exact commands. Written to be executable by an
agent session driving the maintainer's workstation: every step is a concrete
command, and the two OAuth mints are doable by an agent with browser tooling
against the maintainer's already-signed-in browser (they only _require_ a
human when no browser automation is available).

**Preconditions** (verify before starting, don't assume): `gh auth status`
shows the maintainer's login; `gcloud auth list` shows an account with
Secret Manager access to the named projects; `ssh homelab@homelab true`
succeeds. Never echo a secret value into terminal output, chat, or shell
history — move values with pipes, `read -rs`, or files created under
`umask 077`, and delete temporaries when done.

| Credential                | Consumed by                                                                                                                                                                                                                                                 | Canonical home                                                                           | Mintable by                           |
| ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- | ------------------------------------- |
| `CLAUDE_CODE_OAUTH_TOKEN` | Console QueueExecutor (run time)                                                                                                                                                                                                                            | Secret Manager `CLAUDE_CODE_OAUTH_TOKEN` (project `agent-lcars`)                         | maintainer only (browser OAuth)       |
| Codex `auth.json` lineage | Console QueueExecutor (run time)                                                                                                                                                                                                                            | GCS `gs://agent-lcars-codex-auth/jlapenna/agent-lcars/auth.json`, one LCARS-owned object | maintainer only (`codex login`)       |
| Claude quota login        | Console review admission (usage read only, never inference)                                                                                                                                                                                                 | GCS `gs://agent-lcars-codex-auth/claude/quota-login.json`, one LCARS-owned object        | maintainer only (`claude auth login`) |
| `OPENCODE_LLM_API_KEY`    | Console QueueExecutor (run time)                                                                                                                                                                                                                            | age store + homelab vault (`lcars-runner-credentials`)                                   | anyone with the LiteLLM master key    |
| `antigravity-oauth-token` | Console QueueExecutor (run time)                                                                                                                                                                                                                            | homelab vault `agent_lcars_antigravity_oauth_token` (`lcars-runner-credentials`)         | maintainer only (`agy auth login`)    |
| `hindsight-api-token`     | Console QueueExecutor (run time, per-repo `agent-lcars::<repo>` memory)                                                                                                                                                                                     | homelab vault `hindsight_api_token` + age store `HINDSIGHT_API_TOKEN`                    | maintainer (homelab secrets)          |
| `AGENT_LCARS_PRIVATE_KEY` | every pipeline's token mint; console                                                                                                                                                                                                                        | Secret Manager `AGENT_LCARS_APP_PRIVATE_KEY` (project `agent-lcars`)                     | maintainer (App settings UI)          |
| Autoscaler App key        | runner registration (homelab autoscaler)                                                                                                                                                                                                                    | homelab vault `github_autoscaler_lcars_app_private_key`                                  | maintainer (App settings UI)          |
| Actions exporter key      | github-actions-exporter (homelab) Pub/Sub subscriber                                                                                                                                                                                                        | homelab vault `github_actions_exporter_key_json`                                         | maintainer (`gcloud` keys create)     |
| Agent event delivery keys | `lcars events agent` on provisioned hosts (`homelab`, `laforge`, `laptop`, `pike`, `worf`; each key-allowlisted in `tools/iam-contract/model.json`): Pub/Sub subscriber, `events.deliver` Work grant, and upload to the host's own `session-archive` folder | homelab vault `agent_events_<host>_key_json`                                             | maintainer (`gcloud` keys create)     |
| OpenClaw archive key      | the OpenClaw account's archiver on worf (key-allowlisted in `tools/iam-contract/model.json`): upload to `hosts/worf-openclaw/` in `session-archive`, and nothing else                                                                                       | homelab vault `archive_worf_openclaw_key_json`                                           | maintainer (`gcloud` keys create)     |
| `work-reader` ID token    | interactive sessions' authorized Work CLI operations (Console Work API)                                                                                                                                                                                     | none stored; minted per call by Google impersonation                                     | `user:jlapenna@gmail.com` only        |
| `claw-operator` ID token  | interactive claw admission (`POST /api/work/v1/claw/agents/{owner}/{repo}/{name}/runs`, cancel)                                                                                                                                                             | none stored; minted per call by Google impersonation                                     | `user:jlapenna@gmail.com` only        |

Three GitHub Apps serve separate roles:

- **Fleet App** (`agent-lcars`, client `Iv23liO6X8pLJLcTFzyv`): what the
  implementation lanes and console authenticate as — claims, PRs, comments as
  `agent-lcars[bot]`. Since 2026-11-19 it also carries `checks: write`
  (App settings UI) so it can publish code-review check runs on Homelab PRs
  (jlapenna/homelab#3647); modelled in `tools/iam-contract/model.json`.
  Each dispatched implementation run gets a repository-scoped installation
  token downscoped to `DIRECT_RUNNER_PERMISSIONS`: `actions: write`,
  `contents: write`, `pull_requests: write`, `issues: write`, `checks: read`,
  and the optional `workflows: write` (retried without it when an
  installation has not approved it). `checks: read` is what lets a worker
  read a private repository's check runs; see
  [Agent CI reruns](deployment-boundary.md#agent-ci-reruns).
  Installations:
  [jlapenna 150568943](https://github.com/settings/installations/150568943),
  [supersprinklesracing 150568991](https://github.com/organizations/supersprinklesracing/settings/installations/150568991).
- **Reviewer App** (`agent-lcars-reviewer`, client `Iv23liqY0yfhlYJB6YtN`):
  compatible runner review checkouts and automatic dependency approvals use
  this identity. See the [review rollout](published-actions.md) for legacy
  runner behavior.
  Authors keep their existing identities. The App carries `contents: write` and
  `pull_requests: write` alongside `actions: read`, `checks: read`, and
  `issues: read` so GitHub counts its approvals toward branch rulesets
  (`authorCanPushToRepository: true`), while Console downscopes every minted
  review installation token (`apps/console/src/lib/github-app-tokens.ts`).
  A brokered review run holds `REVIEWER_RUN_PERMISSIONS`: read-only
  `actions`, `checks`, `contents`, `issues` and `pull_requests`, so nothing
  it holds can approve, comment or resolve a thread. Console's own run-bound
  verdict and park routes act with `REVIEWER_PERMISSIONS`, which adds
  `pull_requests: write` but keeps `contents: read` (no code pushes or CI
  reruns). The one `contents: write` scope is
  `REVIEWER_THREAD_PERMISSIONS` (`contents: write`, `pull_requests: write`):
  GitHub refuses `resolveReviewThread` to an installation token without
  `contents: write`, so Console mints it only for that mutation, after proving
  the thread is the reviewer's own on the run's pull request (#4166).
  Owner: `agent-lcars` (user account, same as the Fleet App). All-repository
  installations: `185984458` (jlapenna),
  `185984517` (supersprinklesracing), `185984591` (jlaorg). The private key
  remains in Secret Manager `AGENT_LCARS_AUTHOR_APP_PRIVATE_KEY`, provisioned
  before this role decision; App Hosting exposes it as
  `AGENT_LCARS_REVIEWER_APP_PRIVATE_KEY`. A missing or failed reviewer mint
  refuses a checkout that negotiated the reviewer identity.
- **Autoscaler App** (`agent-lcars-autoscaler`, client `Iv23lir3t9e2k4RAkWxw`):
  what runner scale-set listeners register with (Administration R/W and
  Metadata R/O). Its former Actions R/O grant served only the
  github-actions-exporter's REST polling and was removed after the exporter
  moved to webhooks (#3525; see "Actions exporter key" below). Its
  jlapenna installation uses "All repositories", confirmed by the maintainer
  during labels onboarding on 2026-10-12. The supersprinklesracing baseline
  remains "All repositories"; #1381 records its separately owned narrowing
  decision. Installations `154210710` (jlapenna) / `154210731`
  (supersprinklesracing).

Both `agent-lcars` installation `150568943` and `agent-lcars-autoscaler`
installation `154210710` use "All repositories" on jlapenna, which the
maintainer confirmed on 2026-10-12. A new jlapenna repository is covered by
both without a model change; the IAM model asserts only that selection.

`agent-lcars` installation `150568991` on supersprinklesracing also uses
"All repositories", which the maintainer confirmed on 2026-10-28 after the
installation was widened from the former `girosf`, `sprinkles` and `www`
selection; a new supersprinklesracing repository is covered without a model
change. Its `jlaorg` installation `154278523` uses "All repositories" too.
Changing an installation's selection mode or, for a selected installation,
its membership uses the GitHub UI or the
[repository-membership REST endpoints](https://docs.github.com/en/rest/apps/installations?apiVersion=2026-03-10)
with a supported credential; the two require distinct administrative
capabilities.

`labels` uses GitHub-hosted CI and adds no dedicated ARC lane. The Homelab
Actions exporter receives its `workflow_job`/`workflow_run` events through the
`agent-lcars` installation.
GitHub App access does not itself admit a repository to the Console, establish
an active runner, or widen Terraform-owned WIF access.

These lists declare the required contract, not a receipt of a settings change.
After saving installation scope, verify the genuine Homelab IAM collector,
ARC/listener and exporter consumers, and the normal deployment health gate.
If the shared browser redirects to sign-in, live scope remains unverified;
Do not assume `gh`'s current credential or an App installation token can change
the selection mode: membership access and an authenticated administrative
settings session are different capabilities.

> Everything above is prose, and prose rots — this file documented the
> private-key lineage two contradictory ways until a live JWT mint settled it.
> The machine-checkable half now lives in `tools/iam-contract/model.json`, and
> homelab's observability layer diffs it against live GitHub and GCP state on a
> schedule: see [docs/iam-contract.md](iam-contract.md) (#1376). Change the two
> together.
> It already earned that: on its first live run it found the fleet App was not
> installed on `supersprinklesracing/www` (#1380, since fixed), and it measured the autoscaler App's installation scope, which this
> file had described as select-repositories when one installation was not
> (#1381).

The Sprinkles `claude-agent-github` WIF provider admits only the workflow paths
for `ci.yml`, `e2e.yml`, `deploy.yml`, `deploy-rules-and-indexes.yml`,
`deploy-qbp-appsscript.yml`, and `config-reconcile.yml`. Each prefix ends at
the `@` delimiter, so a similarly prefixed sibling filename cannot match, while
the branch, tag, or SHA suffix after `@` is intentionally unrestricted.
Admission to the provider is only the first gate; a workflow still needs an
explicit service-account impersonation binding. The byte-exact condition is
source-owned by homelab Terraform and mirrored in the IAM contract model here
so live drift detection covers both accidental widening and a stale declared
boundary (#1620).

The same pool carries a second provider, `www-github`, for the website
deploy. The site lives in the sprinkles monorepo as `apps/www`
(supersprinklesracing/sprinkles#6484), and the provider is narrower than its
sibling there: one workflow file (`supersprinklesracing/sprinkles`'s
`.github/workflows/www.yml`) and `refs/heads/main` only — a tag, a non-main
branch or any other workflow cannot match. Admission reaches exactly one
identity, `www-deploy@`, which holds `firebasehosting.admin` and
`firebase.viewer` — a static-site deploy and nothing more.

It deliberately maps no `attribute.repository`. Its sibling maps that
attribute for the same repository, and `claude-agent-readonly@` is bound to
`attribute.repository/supersprinklesracing/sprinkles`, so a token from this
provider carrying it would inherit that binding. `www-deploy@` is instead
bound to `attribute.workflow_class/www-deploy`, a value only this provider
produces (the sibling's classes are `ci`, `deploy` and `agent`).

A third provider, `girosf-github`, has the same shape for the Il Giro di San
Francisco site (`apps/girosf`, supersprinklesracing/sprinkles#6496): it admits
only sprinkles' `.github/workflows/girosf.yml` on `refs/heads/main` and reaches
only `girosf-deploy@girosf` (`firebasehosting.admin` and `firebase.viewer` in
the `girosf` project, no keys), bound to `attribute.workflow_class/girosf-deploy`.
It replaced the exported `FIREBASE_SERVICE_ACCOUNT_GIROSF` key the site's own
repository deployed with.

Its history is the reason this file and the model are kept in step. The
provider and its impersonation binding were created outside Terraform and
declared nowhere, and stayed invisible until the contract check compared the
live pool against the model (homelab#1497). They were then declared in
homelab's `terraform/gcp_sprinkles_wif.tf` and adopted by import — `2 imported,
0 added, 0 changed` — so the boundary above is now source-owned rather than
hand-made. Note what did _not_ fix it: adding the provider to the model while
it was still unmanaged would have stopped the alert without closing the gap it
found.

## `CLAUDE_CODE_OAUTH_TOKEN` (QueueExecutor)

A long-lived OAuth token for the maintainer's Claude subscription. It does
**not** rotate — `claude setup-token` mints it once and nothing writes it
back — so unlike the Codex lineage below one value is safely shared across
every repo, and it lives in exactly one place (#1350).

No repo carries a copy. Homelab's `ansible/deploy_queue_kubernetes.yml`
(run by `bin/reconcile-fleet.sh`) renders `claude-code-oauth-token` from
Homelab's encrypted vault (`agent_lcars_claude_oauth_token` in
`ansible/secrets.yml`) into the `lcars-runner-credentials` Kubernetes Secret for
QueueExecutor, so onboarding a repository needs no credential work at all, and
an expiry updates the Secret Manager canonical store plus Homelab's vault entry
rather than an N-repo fan-out. The modelled Secret Manager accessor identity is
`claude-token-reader@agent-lcars.iam.gserviceaccount.com`: it holds
`secretAccessor` on this one secret and nothing else, carries zero GitHub
Actions WIF impersonation bindings, and is never exported as ambient ADC into
the agent's shell.

The runtime projects only the provider-specific key into a Claude worker pod;
it is never mounted into a target-repository checkout or passed through a
GitHub Actions workflow.

1. Run `claude setup-token`. It prints an authorization URL and waits.
   Open that URL in the maintainer's signed-in browser (an agent with
   browser tooling can do this — navigate, click **Authorize**, and copy
   the resulting code back into the waiting prompt if one is shown). The
   command then prints the long-lived token exactly once.
2. Publish it as a new version of the canonical Secret Manager secret and update
   `agent_lcars_claude_oauth_token` in Homelab's `ansible/secrets.yml`, without
   touching shell history or chat. `printf %s`, not `echo`: a trailing newline
   corrupts the credential.

   ```bash
   read -rs TOKEN   # paste the token, press Enter (nothing echoes)
   printf %s "$TOKEN" | gcloud secrets versions add CLAUDE_CODE_OAUTH_TOKEN \
     --project=agent-lcars --data-file=-
   unset TOKEN
   ```

3. Verify the stored digest, run Homelab's `ansible/deploy_queue_kubernetes.yml`
   to refresh `lcars-runner-credentials`, and dispatch an `agent:claude` run to
   exercise the new token.

   ```bash
   gcloud secrets versions access latest --secret=CLAUDE_CODE_OAUTH_TOKEN \
     --project=agent-lcars | sha256sum
   ```

## `work-reader` (interactive Work owner query)

Interactive Claude and Codex sessions ask Console who owns an issue before
starting work (#2502) with `lcars work owner <owner/repo>#<n>`. They
authenticate as `work-reader@agent-lcars.iam.gserviceaccount.com`, a dedicated
identity with no stored key and no project role. Its Console Work grant,
`svc:work-reader`, carries `work.reader`, `costs.reader`, `work.operator` and
`console.admin` (the [Console views and Inbox](console-api.md))
for `claude`, `codex`, `opencode`, `agy`, `pi` and `goose`. Despite its historical
name, it permits issue inspection, dispatch, item reads, Work management and
repository jobs on the built-in `repository` profile
(`lcars work job invoke`) for authorized interactive tasks. It cannot run a job
on an operator profile that does not list it. Like every Jobs operator it can
disable or cancel any repository job, including one on such a profile; a
disable is a per-job veto that only an operator authorized on that profile can
clear. It does not grant secret administration, executor claims or schedule
ticks.

Only `user:jlapenna@gmail.com`, the Google account interactive hosts sign in
as, holds `roles/iam.serviceAccountTokenCreator` on it. Do not instead grant
impersonation of the workflow identity `codex-agent`: the interactive identity
already carries the required Work authority. Terraform declares both the
account and the binding in `infra/terraform/main.tf`; the binding is modelled
in [`tools/iam-contract/model.json`](../tools/iam-contract/model.json).

```bash
gcloud auth list   # the active account must be jlapenna@gmail.com
LCARS_SERVICE_ACCOUNT=work-reader@agent-lcars.iam.gserviceaccount.com \
  lcars work owner jlapenna/agent-lcars#2502
```

Nothing is minted or rotated by hand: each CLI call runs
`gcloud auth print-identity-token --impersonate-service-account` for the
`agent-lcars-work` audience. Revoke by removing the Terraform binding or the
Console grant.

## `claw-operator` (interactive claw admission)

Interactive maintainer sessions admit, read (`GET /items/{id}`, own claw
Work only) and cancel read-only claw investigations as `claw-operator@agent-lcars.iam.gserviceaccount.com`. It has
no key and no project role; only `user:jlapenna@gmail.com` may impersonate it
(`google_service_account_iam_member.claw_operator_token_creator`). Its Console
grant, `svc:claw-operator`, carries only `work.claw.admit` for
`claw-investigator` and `claw-default`, so it can neither claim, settle nor operate other Work:

```bash
LCARS_SERVICE_ACCOUNT=claw-operator@agent-lcars.iam.gserviceaccount.com \
  token=$(gcloud auth print-identity-token \
    --impersonate-service-account=claw-operator@agent-lcars.iam.gserviceaccount.com \
    --audiences=agent-lcars-work --include-email)
```

## `host-telemetry` and `telemetry-writer` (session telemetry)

Two accounts write session telemetry, each with one user-managed key
(allowlisted in
[`tools/iam-contract/model.json`](../tools/iam-contract/model.json)):

|                  | `host-telemetry`                                                                         | `telemetry-writer`                                                                  |
| ---------------- | ---------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| Used by          | Hooks and transcript sharing on enrolled workstations                                    | The Homelab QueueExecutor and its runner pods                                       |
| Canonical source | Homegit secret `AGENT_TELEMETRY_WRITER_KEY_JSON_B64` (base64 of the key JSON)            | Homelab vault `agent_lcars_writer_key_json`                                         |
| Delivery         | `homegit publish`, which installs `~/.config/agent-lcars/writer-key.json` on every host  | Homelab's fleet reconciler                                                          |
| Other copies     | None                                                                                     | Secret Manager `AGENT_TELEMETRY_WRITER_KEY_JSON`                                    |
| Authority        | Session entries and consented seven-day copies. No Work grant and no runner transcripts. | Session entries, runner transcripts, and the `svc:telemetry-writer` `work.executor` |

Never install the `telemetry-writer` key on a workstation: it can claim and
finish jobs. Minting either key needs permission to create keys on the account
(`roles/iam.serviceAccountKeyAdmin` or project owner), which only the
maintainer holds.

To rotate the workstation key, mint a new one and store it without writing it
to a file, then commit and publish as homegit describes:

```bash
gcloud iam service-accounts keys create /dev/stdout \
  --iam-account=host-telemetry@agent-lcars.iam.gserviceaccount.com \
  | base64 -w0 | secrets set --capture AGENT_TELEMETRY_WRITER_KEY_JSON_B64
```

To rotate the runner key, pipe a new `telemetry-writer` key into
`./bin/manage-secrets.sh set agent_lcars_writer_key_json` in a Homelab feature
worktree, and add it as a new Secret Manager version. Runner pods keep the key
they started with.

The events agent loads the workstation key once, when it starts, and shares
transcripts with it. After the new key file is on a host, restart the agent
there (`systemctl --user restart lcars-events-agent`), or its sharing fails
from the moment the old key is deleted.

For both, delete the old key with `gcloud iam service-accounts keys delete`
only after every host or pod has moved. A compromised key is the exception:
delete it at once and accept the gap in telemetry.

## `claw-homelab-ops` (claw zone executor)

The homelab-ops claw zone runs its own QueueExecutor instance on the homelab
controller (spec "### `claw`", execution zones; #3349). It authenticates to
the Work API as `claw-homelab-ops@agent-lcars.iam.gserviceaccount.com`, an
identity with no project role. Its Console grant, `svc:claw-homelab-ops`,
holds `work.executor` for the zone's claw pipelines only, so it cannot claim
coding work, and the shared `svc:telemetry-writer` grant never lists a claw
pipeline, so the shared executor cannot claim zone work. It holds no
`work.cron`: the zone executor refuses to start with scheduler credentials.

Like `telemetry-writer` and `job-scheduler`, it uses a user-managed key
because the controller runs outside GitHub Actions and has no OIDC identity to
federate (allowlisted in
[`tools/iam-contract/model.json`](../tools/iam-contract/model.json)). Mint it
after the Terraform apply and move it straight into the Homelab vault; it is
never written to a repository, a log or a claw Job pod:

```bash
gcloud iam service-accounts keys create /dev/stdout \
  --iam-account=claw-homelab-ops@agent-lcars.iam.gserviceaccount.com \
  | (cd <homelab feature worktree> && \
     ./bin/manage-secrets.sh set --create claw_zone_executor_key_json)
```

Rotate by creating a new key the same way, deploying it, and deleting the old
key with `gcloud iam service-accounts keys delete`. Revoke by removing the
Console grant.

## Codex `auth.json` lineage (Console QueueExecutor)

The Console owns one rotating subscription lineage at
`gs://agent-lcars-codex-auth/jlapenna/agent-lcars/auth.json`. Every direct
QueueExecutor Codex run restores that object and conditionally persists the
same object with the exact generation it restored. This is one login for the
fleet, not one login per target repository.

The credential locator is deliberately central, but target-repository
authorization is not: the broker first verifies the live, Codex-only run token
and derives its target repository from the authoritative run. It records that
repository in the lease and separately mints the short-lived checkout token
for that exact repository. A direct container receives neither GCS credentials
nor an arbitrary repository selector.

That same short-lived checkout token — one call, shared by every pipeline, not
just Codex — is where `agent-option:cross-repo` (#1993) adds one token per
additional GitHub owner the fleet's App installations reach, present only when
the run carries that label. The direct runner writes the anchor's own token to
`$RUNNER_TEMP/github-credentials/token`/`expires-at` exactly as it always has,
and each granted owner's token to
`$RUNNER_TEMP/github-credentials/owners/<owner>/token` alongside a
`repositories` file (one repo name per line) and its own `expires-at`. The
generated `git-credential-lcars` helper and `gh` wrapper both try the anchor
repository first; only for some other `owner/repo` — a git remote path, or a
`gh` selector via `-R`/`--repo`, `GH_REPO`, or a `gh api repos/<owner>/...`
path — do they consult that owner's grant, and only when `repositories` lists
the exact name. An owner with no grant on disk falls back to the anchor token,
so GitHub's own 403/404 is the only difference a caller sees. A run without
the label never populates `owners/`, so single-repository behavior is
unchanged.

### Shared Codex lease

Most Codex runs do not take this lease. The single-use refresh token is the
only thing that needs exclusivity, and Codex refreshes only within five minutes
of its access token's expiry (the lineage has rotated about every ten days, the
token lifetime). The Console records that expiry as the `codex` credential
window whenever it reads or rotates the lineage. A run claimed at time C cannot
still be executing after C + 1 h (placement wait) + 2 h (pod deadline), so when
the expiry is later than C plus `CODEX_SHARED_HORIZON_MS` (3.5 h) the run is a
shared reader: it receives a copy whose `refresh_token` is the empty string,
takes no lease and persists nothing, so any number of Codex runs may execute
concurrently and none can rotate the lineage. Persisting such a copy is always
a no-op. Claim admission and restore both apply this test to the claim time, so
a run admitted without Codex's one-claim ceiling always restores shared, however
long its checkout takes. With no recorded window, a record the live lineage
contradicts (restore always re-reads it), or a claim within the horizon, a run
uses the exclusive lease below and the ceiling applies (#3392). A shared
reader's reported auth failure is logged: it is the signal that the
refresh-at-expiry assumption no longer holds. Raise the horizon before raising
the pod deadline (`queueRunLeaseSeconds`) or the placement wait.

The shared `gs://agent-lcars-codex-auth/_leases/codex-subscription.json`
record serializes the single-use subscription refresh token. A run first takes
that record with generation CAS, then restores the central object. Every
mutation binds both the original run claim fingerprint and the exact object
generation. An unexpired historical lease without a fingerprint is readable
but cannot be adopted or changed; an expired lease may be adopted by CAS.
A changed `auth.json` requires a positive restored generation. A conflict is
terminal and must not be retried against a newer lineage.

The canonical Run reserves restore, renew, persistence, and cleanup before
external IO. An ambiguous write keeps its prepared action and blocks claim
release, replacement, cancellation, exit, and expiry settlement. Reconciliation
attempts at most thirty due operations per pass, rotating unresolved candidates.
Five minutes schedules recovery; elapsed time never unlocks an unknown RPC.
Recovery acknowledges the exact action only after observing its write receipt
or establishing a conditional generation barrier. Action IDs are never reused.

A canceled run can still save its login once. The refresh token is single-use,
so a login the run had already refreshed exists nowhere else, and losing it
logs the whole fleet out of Codex. Cancellation reserves the run's lease cleanup
in the same transaction that makes the run terminal. For five minutes from that
reservation, the run's token is accepted by `PUT .../codex-auth` and by no other
route. The save runs inside the reserved cleanup: it needs the same claim
fingerprint, the same live lease and the restored generation as any other save,
so it cannot replace a newer login. It then releases the lease and ends the
reservation, which closes the route. If no save arrives, recovery
releases the lease as before. A cancel that arrives while a save is already
reserved is refused until that save resolves. Runs that end any other way get
no late save (#4401).

Lease cleanup writes an expired, generation-conditional tombstone rather than
deleting the live object. Retaining this live tombstone prevents a delayed
create-if-generation-zero request from becoming valid after later owners finish.
The declared bucket lifecycle removes archived versions, not this live barrier.
Cleanup uses the original owned lease snapshot, so it cannot release a successor.
The current writer is Console App Hosting; direct containers receive no GCS IAM.

A timely, authenticated completion during unresolved credential IO records its
first exact result on the Run and returns `completion-pending`. Recovery settles
that accepted result, releases the Task, and creates the normal outcome outbox
atomically, even after the deadline. Canonical finish also requires a positive
lease-retirement or absence proof for the current operation mutation sequence
before settling a pending result. If completion arrives after a renewal's cleanup
decision, finish retains the reservation and resolves the exact lease first;
a later prepared action invalidates an earlier resolution proof. Healthy renewal
without completion retains its live lease. A different later result cannot replace it.
Confirmed credential receipts permit exact persistence retries without rewriting
a newer generation. A worker resends the same save for up to a minute while
another operation of its run, such as a heartbeat, holds the reservation; any
other refusal is final. Recovery errors log the run ID without credential material.

These storage barriers do not revoke OAuth credentials already restored by a
still-running worker. Existing worker termination and claim-release preconditions
still apply; production provider-use revocation requires separate runtime evidence.

The central activation contract is:

1. The Console App Hosting identity has generation-CAS access to the one
   central auth object and the one lease object.
2. The central `svc:telemetry-writer` `work.executor` grant covers `claude`,
   `codex`, `opencode`, `agy`, `pi`, and `goose`.
   Direct QueueExecutor heartbeats renew the same record to the broker run expiry.
   This source configuration does not grant IAM access or deploy the production
   change. Onboarding another target repository requires its normal LCARS
   authorization, but no additional Codex login or auth object.

### Codex login renewal signal

The Console logs two structured events, so a lost login is reported by the first
native Codex run that meets it. Neither carries token text or account identity.

- `lcars-codex-login`, once per run that reports back after a renewal or a
  refusal. `outcome` is `renewed` (the new login was saved), `rejected` (OpenAI
  refused the login: it was already refreshed elsewhere, revoked or could not be
  refreshed) or `save_failed` (the run changed the login and the save was
  refused or did not complete). A heartbeat that holds the run's credential
  reservation refuses the save; a skill-evals recipe then repeats it. `renewed`
  for the same run supersedes an earlier `save_failed`. Without one, treat the
  save as failed and do not wait for a retry. A save whose storage answer was
  lost is reported by recovery, once it knows whether the write landed. Each
  event names the run and the generation it restored, plus the new expiry for
  `renewed`. A run that left the login unchanged logs nothing.
- `lcars-codex-login-state`, once per five-minute maintenance sweep, with
  `refreshDueAt` from the recorded credential window, or `null` when there is
  none. The sweep reads only that record, never the login.

An expiry in the past is not a failure by itself. Codex renews when a run next
uses the login, so an idle fleet passes the expiry and the next run renews it. A
run that dies between renewing and saving logs nothing; the next Codex run then
logs `rejected`. A skill-evals recipe cannot report `rejected`: the runner sees
only Goose's conversation, which may quote the same error text, so the next
native Codex run reports it. Homelab turns both events into
`node_lcars_codex_login_*` gauges and alerts on `rejected` and `save_failed`.
Recover with the steps below.

### Seed or recover the one lineage

1. Mint into an **isolated `CODEX_HOME`**, not your real one. `codex login`
   writes `$CODEX_HOME/auth.json`, and `CODEX_HOME` defaults to `~/.codex`.
   Point it at a temporary directory so the fleet lineage does not share a
   workstation's live session:

   ```bash
   export CODEX_HOME=$(mktemp -d) && chmod 700 "$CODEX_HOME"
   codex login          # authorization URL; complete it in a signed-in browser
   codex login status   # prove it authenticates BEFORE it becomes the lineage
   ```

2. After confirming no live lease owner, publish the mint to the central
   object. Use `0` only for the first seed; for recovery, read the current
   generation and use that exact value. Then remove the isolated home:

   ```bash
   # Initial seed only:
   gcloud storage cp "$CODEX_HOME/auth.json" \
     gs://agent-lcars-codex-auth/jlapenna/agent-lcars/auth.json \
     --if-generation-match=0

   # Recovery of an existing central lineage (never retry a 412):
   GENERATION="$(gcloud storage objects describe \
     gs://agent-lcars-codex-auth/jlapenna/agent-lcars/auth.json \
     --format='value(generation)')"
   gcloud storage cp "$CODEX_HOME/auth.json" \
     gs://agent-lcars-codex-auth/jlapenna/agent-lcars/auth.json \
     --if-generation-match="$GENERATION"
   unset GENERATION
   rm -rf "$CODEX_HOME"; unset CODEX_HOME
   ```

3. Verify with a real native Codex Work run. It must show the target
   repository's normal checkout authorization, a central auth restore, and a
   generation-CAS persistence (or an explicit byte-identical no-op).

## Claude quota login (Console review admission)

The Console holds one Claude login at
`gs://agent-lcars-codex-auth/claude/quota-login.json`, used only to read the
fleet subscription's usage while a Claude limit hold is active
([lifecycle](lifecycle-systems.md)). The runners' `CLAUDE_CODE_OAUTH_TOKEN`
lacks the `user:profile` scope that the usage API requires.

It is provider session state like the Codex lineage, not a static secret, and
lives in GCS for the same reason: Anthropic rotates its refresh token with
reuse detection, so each renewal must replace exactly the generation it read.
Secret Manager version adds are not conditional.

- **Fencing:** the Console writes the renewed login with
  `ifGenerationMatch` on the generation it read, under the lease
  `_leases/claude-quota-login.json`, which names that generation and is
  released only after the save. A failed or ambiguous save keeps the lease, so
  a possibly spent refresh token is never sent again; a re-seed clears it.
- **Access:** the Console service account's object-scoped condition
  (`codex_auth_broker_objects` in `infra/terraform/main.tf`) covers exactly the
  login and its lease. No runner or job receives it.
- **Retention:** the bucket keeps noncurrent generations for 7 days. A
  noncurrent generation's refresh token has already been rotated away; its
  access token expires within hours of the renewal that replaced it.
- **Seeding:** maintainer only, per OPERATIONS.md "Seed or re-seed the
  Console's Claude quota login".

## `OPENCODE_LLM_API_KEY` (OpenCode and Pi)

Pi jobs mount the same Homelab LiteLLM virtual key as OpenCode. Pi reads
the projected file through its trusted model configuration. Keep the key
out of command arguments, environment variables and saved sessions.

A **LiteLLM virtual key** (`sk-…`) for the homelab LiteLLM proxy
(`llm.jlapenna.net`) that `opencode.json` points every repo at. Mint a
scoped key rather than reusing the master key:

```bash
# The master key lives only on the homelab host; read it without echoing:
LITELLM_MASTER_KEY=$(ssh homelab@homelab \
  "grep '^LITELLM_MASTER_KEY=' /home/homelab/homelab/litellm/.env" | cut -d= -f2-)
curl -sS https://llm.jlapenna.net/key/generate \
  -H "Authorization: Bearer $LITELLM_MASTER_KEY" \
  -H 'Content-Type: application/json' \
  -d '{"key_alias": "opencode-fleet-2026-08", "duration": null}'
unset LITELLM_MASTER_KEY
```

Copy the **`key` field** (`sk-…`) of the response — _not_ `token`, which is
the sha256 hash LiteLLM stores; shipping the hash is the exact mistake
behind the 2026-08 Prometheus-scrape incident (homelab
`docs/incidents.md`). Store it in the age store
(`printf '%s' "$value" | secrets set OPENCODE_LLM_API_KEY`) and update
`agent_lcars_opencode_llm_api_key` in Homelab's `ansible/secrets.yml` so
`ansible/deploy_queue_kubernetes.yml` refreshes `opencode-llm-api-key` in
`lcars-runner-credentials` (repositories no longer carry `OPENCODE_LLM_API_KEY`
GitHub Actions secrets now that OpenCode runs on QueueExecutor).

## `AGENT_LCARS_PRIVATE_KEY` (fleet App key)

The fleet App's RSA private key. Canonical copy: Secret Manager secret
`AGENT_LCARS_APP_PRIVATE_KEY` in project `agent-lcars` (the console reads
it there directly; repos carry fan-out copies as Actions secrets).

**One App, one lineage** (#1340 D3, settling a contradiction two documents
carried): the Secret Manager secret and every fleet repository's
`AGENT_LCARS_PRIVATE_KEY` Actions secret (the repositories of the non-`jobs-only`
profiles in `config/github-variables.json`) are the same credential of the same App — verified by
minting an App JWT from the Secret Manager value and calling `GET /app`,
which returns `agent-lcars` (App id `4457090`, client
`Iv23liO6X8pLJLcTFzyv`), the same client id every repo's
`AGENT_LCARS_CLIENT_ID` var and the console's `AGENT_LCARS_APP_CLIENT_ID`
name. `infra/terraform/main.tf`'s #1204 comment used to describe the two as
deliberately separate lineages; that was the pre-population intent, not what
shipped, and the comment has been corrected. Treat Secret Manager as the
only place a new key is ever written first, and always run the fan-out below
afterwards: a repo left on a previous version keeps working only for as long
as the older key stays registered on the App, which is exactly the kind of
silent expiry this doc exists to prevent.

Rotation / (re)provisioning:

1. GitHub → Settings → Developer settings → GitHub Apps → _agent-lcars_ →
   "Generate a private key" (downloads a `.pem`).
2. Canonical copy first, then fan out to every fleet repository in
   `config/github-variables.json` using `tools/fleet-onboard-github.mjs --rotate-secret`:

   ```bash
   gcloud secrets versions add AGENT_LCARS_APP_PRIVATE_KEY \
     --project=agent-lcars --data-file=key.pem
   rm key.pem
   # Run for each repository in config/github-variables.json:
   node tools/fleet-onboard-github.mjs --repo OWNER/NAME \
     --copy-from jlapenna/sync-padd \
     --private-key-command 'gcloud secrets versions access latest --secret=AGENT_LCARS_APP_PRIVATE_KEY --project=agent-lcars' \
     --rotate-secret --skip-labels --skip-installations
   ```

3. Verify: any lane run's `mint-agent-token` step. In production, the
   Console's next GitHub write that uses an installation token
   (`apps/console/src/lib/github-app-tokens.ts`), such as an outcome comment,
   covers the App-auth path; the Console has no health route for it.

## Autoscaler App key (runner registration)

The autoscaler App's private key backs every scale-set listener. It is
vaulted in homelab as `github_autoscaler_lcars_app_private_key` and
deployed to the controller as `/secrets/lcars-app-private-key.pem` by
`deploy_secrets.yml`. Rotate by generating a new key in that App's
settings, updating the vault value, and redeploying — see homelab's
`github-runner-autoscaler/README.md` ("GitHub App setup") for the
provisioning walkthrough and installation IDs.

### Actions exporter key

The github-actions-exporter no longer calls GitHub (#3525). The `agent-lcars`
App's `workflow_job` and `workflow_run` webhooks reach the console, which
publishes them to the Pub/Sub topic `github-actions-events`; the exporter on
homelab reads subscription `github-actions-exporter` as the
`github-actions-exporter` service account, which holds only
`roles/pubsub.subscriber` on that subscription. It runs outside GitHub Actions
with no OIDC identity, so it uses a user-managed key (allowlisted in
`tools/iam-contract/model.json`). Mint it after the Terraform apply straight
into the Homelab vault:

```bash
gcloud iam service-accounts keys create /dev/stdout \
  --iam-account=github-actions-exporter@agent-lcars.iam.gserviceaccount.com \
  | (cd <homelab feature worktree> && \
     ./bin/manage-secrets.sh set --create github_actions_exporter_key_json)
```

Rotate by minting a new key the same way, redeploying the exporter, and
deleting the old key with `gcloud iam service-accounts keys delete`.

## Repo vars that ride along

Every fleet repo (the `agent-lcars`, `sprinkles` and `fleet-member` profiles
in `config/github-variables.json`) also carries non-secret vars the lanes
read: `AGENT_LCARS_CLIENT_ID` (fleet App client id), `AGENT_FLEET_LOGIN`
(`agent-lcars-bot`), and `AGENT_BOT_LOGINS`. Those profiles declare all three
required, so the onboarding audit fails a repository missing one. The
`jobs-only` repositories (`jlapenna/dev`, `jlapenna/fleet-runtime`) run only
repository jobs and carry none of them.
These are plain `gh variable set` calls and safe to provision from any
session.

### Provisioning them with `tools/fleet-onboard-github.mjs`

After the repository has its Agent PR Auto-Merge caller, use this command
to provision the GitHub-side enrollment settings:

```bash
node tools/fleet-onboard-github.mjs --repo OWNER/NAME \
  --copy-from jlapenna/sync-padd \
  --private-key-command 'gcloud secrets versions access latest --secret=AGENT_LCARS_APP_PRIVATE_KEY --project=agent-lcars' \
  [--fleet-token-command 'secrets get AGENT_LCARS_BOT_GITHUB_TOKEN'] \
  [--dry-run | --verify] [--rotate-secret] [--skip-labels] [--skip-installations]
```

It sets `AGENT_BOT_LOGINS`, `AGENT_FLEET_LOGIN`, and `AGENT_LCARS_CLIENT_ID`,
sets the `AGENT_LCARS_PRIVATE_KEY` secret, gives the fleet login push access
(a collaborator invitation, accepted with the fleet account's token from
`--fleet-token-command`, which reaches `gh` through its environment only;
without it the invitation is reported for that account to accept), checks that the fleet and
autoscaler App installations include the repository, and runs
`tools/sync-github-labels.mjs --apply` for it. Its secrecy guarantees:

- Variable values come only from same-named environment variables or
  `gh variable get` on the `--copy-from` repository (`APP_CLIENT_ID` also
  serves `AGENT_LCARS_CLIENT_ID`). No flag accepts a value.
- The private key is never copied from a repository. It is read from
  `APP_PRIVATE_KEY`, `GITHUB_APP_PRIVATE_KEY`, or the stdout of
  `--private-key-command`, and reaches `gh secret set` through stdin only,
  never argv. A present secret is skipped unless `--rotate-secret` is given.
- Output is one JSON line per fact (`PASS`, `FAIL`, `SKIP`, `PLAN`, or
  `UNVERIFIED`) naming variables, installation ids, and counts; it never
  prints a value, token, or raw GitHub error body.
- Every write compares before setting, so re-running is a no-op. `--dry-run`
  reports `PLAN` for each write it would make and performs none; `--verify`
  is read-only (its only non-GET requests mint and revoke the short-lived
  metadata-read installation tokens used for the membership check).
- Installation membership is checked with the fleet App
  (`APP_CLIENT_ID`/`APP_PRIVATE_KEY`) and the autoscaler App
  (`RUNNER_APP_CLIENT_ID`/`RUNNER_APP_PRIVATE_KEY`; `UNVERIFIED` when
  absent). It never modifies an installation: a missing membership fails
  with the exact settings-page instruction for the maintainer.
- `--skip-labels` skips the label sync and `--skip-installations` skips the
  installation-membership checks; each reports `SKIP`.

`svc:work-reader` retains `costs.reader` for interactive queries against the
operator's fixed-selection `GET /api/work/v1/costs/budget` readout, which
exposes aggregate pricing/coverage from Costs and never session transcripts or
Work mutation authority. Homelab's cost-budget collector authenticates as
`svc:homelab-observer` (`homelab-observer@homeforjla-169908.iam.gserviceaccount.com`),
whose Console grant carries `costs.reader` and `review-metrics.reader`.

## Runtime secret storage

[LCARS runtime secrets and job credentials](job-secrets.md) records the approved
shared Google Secret Manager backend and access by consuming process. Broader
service-secret migration is planned; the existing service and deployment
credential workflows in this document remain authoritative until their owning
consumers migrate.

The Console already declares these service credentials in Secret Manager in its
application project. The references are owned by
[`apphosting.yaml`](../apps/console/apphosting.yaml); containers and grants are
owned by [`infra/terraform/main.tf`](../infra/terraform/main.tf).

| Consumer                               | Secret references                                                                                                                          |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| Console sessions and GitHub sign-in    | `AUTH_SECRET`, `AUTH_GITHUB_ID`, `AUTH_GITHUB_SECRET`                                                                                      |
| GitHub App authentication and webhooks | `AGENT_LCARS_APP_PRIVATE_KEY`, `AGENT_LCARS_REVIEWER_APP_PRIVATE_KEY` (`AGENT_LCARS_AUTHOR_APP_PRIVATE_KEY`), `AGENT_LCARS_WEBHOOK_SECRET` |
| Linear integration                     | `AGENT_LCARS_LINEAR_API_KEY`, `AGENT_LCARS_LINEAR_WEBHOOK_SECRET`                                                                          |
| Outline webhooks                       | `AGENT_LCARS_OUTLINE_WEBHOOK_SECRET`                                                                                                       |
| Handoff summaries                      | `AGENT_LCARS_HANDOFF_SUMMARY_API_KEY`                                                                                                      |
| Inbox Web Push                         | `AGENT_LCARS_PUSH_VAPID`                                                                                                                   |
| Webhook event sources                  | `AGENT_LCARS_HOOK_SOURCES` (read directly from Secret Manager at runtime rather than bound in `apphosting.yaml`)                           |

These declarations identify consumers and references; they do not prove live
value availability or qualify a rotation. They need no project move to follow
the shared-backend decision. Provider session state, including the Codex auth
lineage, the Claude quota login and their leases described above, retains its existing refresh and concurrency
protocol rather than becoming an interchangeable static job secret.

## Job-specific application credentials

[LCARS runtime secrets and job credentials](job-secrets.md) owns credentials selected by recurring or
manual Goose jobs: a dedicated Google Secret Manager project, versioned sets,
per-job grants and runtime delivery. These values are independent of homegit
and Homelab secret stores. This document's platform bootstrap, Work transport,
provider subscription and runner-registration credentials retain their existing
owning workflows; they are not implicitly exposed to job credential sets.

### LCARS Slack

Console reads the dedicated `AGENT_LCARS_SLACK` Secret Manager version at
runtime. Its JSON contains only `signingSecret` and `botToken` for the
jlapenna LCARS Work installation. Terraform owns the container and the
existing Console identity's read grant. Use the existing webhook task
identity for delayed delivery. No app-level token or service key is needed.

Configure `AGENT_LCARS_SLACK_POLICY` with the app, team, repository, channel,
pipeline and mapped users. Remove the policy to disable intake. Use a private
channel named for the repository. Set both Slack request URLs to the
[Console webhook](work-interactions.md#dedicated-slack-installation).
Subscribe to `message.groups` and enable interactivity. Bot permissions are
`groups:history`, `groups:read` and `chat:write`.
