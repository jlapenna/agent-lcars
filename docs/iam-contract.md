# The IAM contract: the model this repo owns

`docs/fleet-credentials.md` describes the fleet's identity model in prose.
Nothing verified it, and that cost real time: the App-location table sent the
maintainer to two empty settings pages, the private-key lineage was documented
two contradictory ways until a live JWT mint settled it, and the #1368 outage
was spent testing IAM hypotheses one CI run at a time.

`tools/iam-contract/model.json` is the part a machine can check (#1376).

## Where the halves live

**This repo owns the model.** Comparing the model to live GitHub and GCP is
_drift detection_ — that is monitoring, not a test, and this fleet has exactly
one place for monitoring: Homelab.

Homelab's collector reads Google as its read-only `homelab-observer` account
and asserts the fleet and autoscaler Apps with the copies of their keys already
deployed on its controller. It holds no reviewer App key, and that account
reads no secret values. So the reviewer App is asserted here, by the
`app-registrations` job of the daily `Fleet onboarding audit` workflow
(`tools/verify-app-registrations.mjs`, #3901). It reads the reviewer key from
Secret Manager as `app-registration-audit`, an account only that workflow on
`main` can assume. A failing run reaches Homelab's monitoring through the
existing `GitHubActionsMainWorkflowFailing` alert, which fires after two
consecutive failed runs.

| Half                     | Where                                                                                        | What                                                                                                                                                                                                                                                                                                                                      |
| ------------------------ | -------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The model                | here — `tools/iam-contract/model.json`                                                       | Fleet repositories, all three GitHub Apps and their installations, every WIF pool/provider with its byte-exact condition, the per-project user-managed-key allowlist, `CLAUDE_CODE_OAUTH_TOKEN`'s binding set, and the IAM binding sets for `work-reader`, `claw-operator`, `job-secret-operator` and sprinkles' `claude-agent-readonly`. |
| Offline self-consistency | here — `tools/contract-tests/iam-contract-model.test.ts`, in `pnpm check:contracts`          | The model must agree with Terraform's `local.github_repositories`, the modelled shared-pool condition must equal the string Terraform generates, every exemption must carry a reason, and `work-reader`'s modelled binding must equal the Terraform resource that declares it. No credentials, so it runs on every PR.                    |
| Live App drift detection | here — `tools/verify-app-registrations.mjs`, in the `Fleet onboarding audit` workflow        | The reviewer App: registration, installations and granted permissions. Prints each finding with its expected and actual value and fails the run.                                                                                                                                                                                          |
| Live drift detection     | [jlapenna/homelab](https://github.com/jlapenna/homelab) — `bin/emit-iam-contract-metrics.py` | A scheduled collector on the homelab controller (which already holds `gcloud` and `gh` credentials) reads this file from `main`, diffs it against live state, and publishes `node_homelab_iam_contract_*` through node-exporter. Alerts live in `observability/prometheus/rules.yml`, group `iam-contract`.                               |

The collector reads the model from `main`, so **this repo's change lands
first** and the collector picks it up on its next cycle — no pinning, no copy
to keep in sync.

## What the collector asserts

| Surface               | Assertion                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| --------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| GitHub Apps           | Per App: slug, client id, owner login **and type** (all three Apps — `agent-lcars`, `agent-lcars-autoscaler`, and `agent-lcars-reviewer` — are owned by the `agent-lcars` _user_), and the exact permission set. Per installation: the exact set of ids, each one's account and its `repository_selection`; a `selected` installation's repository list is exact. An `all` installation carries no list: the account decides its membership, so a list would only mirror it. Then: every fleet repository is covered by some installation.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Trusted workflow refs | Every `owner/repo/.github/workflows/x.yml` appearing in a modelled provider condition still exists on that repository. A dead `deploy.yml` clause survived exactly this way.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| WIF                   | The exact set of pools per project, each pool's state, the exact set of providers, and per provider its state, issuer URI, attribute mapping and **byte-exact** attribute condition.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Service account keys  | No service account in either modelled project (`agent-lcars`, `supersprinklesracing`) holds a user-managed key, except the allowlisted ones. The allowlist is a ratchet: an allowlisted account that no longer holds a key is **also** drift, so a retired exemption cannot be inherited by the next key.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Secret bindings       | `CLAUDE_CODE_OAUTH_TOKEN` carries exactly one binding — `secretAccessor` for `claude-token-reader`. Two speculative grants were added while chasing #1368 and pruned the same night; nothing else stops the next ones from persisting.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| Service account IAM   | `work-reader@agent-lcars.iam.gserviceaccount.com`, `claw-operator@agent-lcars.iam.gserviceaccount.com` and `job-secret-operator@agent-lcars.iam.gserviceaccount.com` each carry exactly one binding — `serviceAccountTokenCreator` for `user:jlapenna@gmail.com`. `work-reader`'s Console grant is `work.reader`, `costs.reader`, `work.operator` and `console.admin` for the five coding pipelines and `goose`, and `claw-operator`'s Console grant is `work.claw.admit` for the claw pipelines, so any other member would extend Work operator or claw admission access to a principal nobody approved. `work-reader`'s binding is also pinned to its Terraform resource offline. `claude-agent-readonly@supersprinklesracing.iam.gserviceaccount.com` carries exactly its modelled set: `serviceAccountTokenCreator` for the Console runtime (`firebase-app-hosting-compute@agent-lcars`) and `user:jlapenna@gmail.com`, its own `serviceAccountOpenIdTokenCreator`, and `workloadIdentityUser` for `supersprinklesracing/sprinkles` on `claude-agent-pool`; another token creator would extend sprinkles production read. |

The separate `agent-lcars-job-secrets` project (`infra/terraform/job_secrets.tf`)
is not yet in the model: Homelab's `homelab-observer` identity has no grant
there (`terraform/google/observer_identity.tf` in Homelab), so the collector
cannot read it. Its `job-secret-writer` account (impersonable only by
`firebase-app-hosting-compute`) and the per-secret bindings are covered by
Terraform and the project's Data Access audit logs until Homelab grants the
observer `roles/iam.serviceAccountViewer` there and this model adds the
project.

Every drift series carries `resource`, `expected` and `actual` labels, and the
alert annotation prints them — so the next incident starts with an answer
rather than a hypothesis.

## Transcript and session-entry access

Terraform's tests (`infra/terraform/tests/session_archive.tftest.hcl`) hold
these boundaries.

| Identity                | `session-archive` bucket                                     | `session-transcripts` bucket                          | `sessions` entries |
| ----------------------- | ------------------------------------------------------------ | ----------------------------------------------------- | ------------------ |
| `agent-events-<host>`   | Create, replace and delete under `hosts/<host>/` only        | None                                                  | None               |
| `archive-worf-openclaw` | Create, replace and delete under `hosts/worf-openclaw/` only | None                                                  | None               |
| `host-telemetry`        | None                                                         | `cli-consented-v1/` copies, and the bucket's settings | Read and write     |
| `telemetry-writer`      | Create, read and delete under `runs/` only                   | All objects                                           | Read and write     |
| Console                 | List, read and delete                                        | List and read                                         | Read               |

`archive-worf-openclaw` uploads for OpenClaw on worf, which runs under an
account of its own. `host-telemetry` is the identity for enrolled hosts' hooks and transcript
sharing. `telemetry-writer` is for runners: it also holds the `work.executor`
grant, so no workstation holds its key.

## Changing the model

Drift has exactly two causes, and the alert says which to look for: either the
world drifted (fix the world) or the model is out of date. When it is the
model, edit `tools/iam-contract/model.json` **and** `docs/fleet-credentials.md`
in the same change — the prose and the model going out of step is the original
failure this exists to prevent.

To see live state in the model's own shape, run the homelab collector's dump
mode from a machine with `gcloud` and `gh` credentials:

```bash
bin/emit-iam-contract-metrics.py --dump
```

## Gaps the check closed

- **`supersprinklesracing/www` was not covered by the fleet App installation**
  (#1380). The shared `github` WIF pool trusted it, but installation
  `150568991` covered only `sprinkles` and `girosf`. Now installed.
- **The autoscaler App was believed unassertable** because its private key was
  thought to exist only in homelab's ansible vault. The key is deployed on the
  controller for the runner scale-set listeners and the collector reads it
  there in place, so both Apps are asserted (jlapenna/homelab#768).

## Installation scope and repository onboarding

The autoscaler App holds `administration: write`, so an installation's scope is
authority over every repository it covers. The maintainer confirmed
"All repositories" for both jlapenna Apps during labels onboarding on
2026-10-12, so a new jlapenna repository is covered by both Apps without a
model change.

| App                      | Installation | Account              | Selection |
| ------------------------ | ------------ | -------------------- | --------- |
| `agent-lcars`            | `150568943`  | jlapenna             | `all`     |
| `agent-lcars`            | `150568991`  | supersprinklesracing | `all`     |
| `agent-lcars`            | `154278523`  | jlaorg               | `all`     |
| `agent-lcars-reviewer`   | `185984458`  | jlapenna             | `all`     |
| `agent-lcars-reviewer`   | `185984517`  | supersprinklesracing | `all`     |
| `agent-lcars-reviewer`   | `185984591`  | jlaorg               | `all`     |
| `agent-lcars-autoscaler` | `154210710`  | jlapenna             | `all`     |
| `agent-lcars-autoscaler` | `154210731`  | supersprinklesracing | `all`     |

The jlapenna autoscaler installation was previously narrowed under #1381.
The maintainer's current confirmed scope supersedes that account's selected
contract. The organization-side `154210731` baseline and its separately owned
narrowing decision remain unchanged. When that narrowing occurs, update the
model, credential documentation and genuine consumer verification together.

`agent-lcars` installation `150568991` on `supersprinklesracing` uses `all`
repositories (widened from the former `girosf`, `sprinkles` and `www`
selection on 2026-10-28). Its separate `jlaorg` installation remains unchanged.
`jlapenna/labels` is covered by both jlapenna installations; its source
onboarding uses GitHub-hosted CI and adds no ARC lane.

A model merge alone does not prove live convergence. GitHub App
membership does not widen the Terraform-owned WIF `fleetRepositories` list
or its provider condition; that remains a separate authorization boundary.

`jlapenna/homegit` is covered by `154210710` but has no `registrations:` entry
in homelab's `orchestrator.yml`: covered-but-unregistered, modelled as such
rather than treated as drift. Its one runner is registered with a manual
`RUNNER_TOKEN`, not by this App.

## The key file is part of the contract

The autoscaler App's private key is deployed on the controller and read there
in place. Its **mode and owner are modelled facts** (`600`, `homelab:homelab`),
asserted with `stat()` — which needs no read permission, so a key the collector
cannot open still produces a finding naming the mode rather than only an
unexplained blind section. This is not hypothetical: the mode went `600` → `000`
and back inside one evening.
