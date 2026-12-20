# Onboard a repository to the agent fleet

Use this runbook to add a repository to Agent LCARS. It is the entry point
for the whole process: console discovery, QueueExecutor capacity, GitHub Apps,
repository integration, and an end-to-end dispatch.

`tools/fleet-onboard.mjs` prepares the target's Agent PR Auto-Merge caller
and this repository's membership projections. The GitHub helper handles
App installation checks, repository variables, the App key and labels.
For service repositories, [service-template](https://github.com/jlapenna/service-template)
and Copier own the shared files. Homelab owns deployment and the ruleset
executor.

This runbook deliberately coordinates the focused runbooks rather than
copying them. Those documents own their domains and should be updated there
when the underlying system changes:

- [Console and telemetry onboarding](onboarding-console-and-telemetry.md) —
  protocol, telemetry, console configuration, and the telemetry IAM boundary.
- [Fleet credentials](fleet-credentials.md) — credential ownership, minting,
  and centrally owned Codex authentication.
- [Published actions](published-actions.md) — supported reusable workflows
  and composite actions.

## At a glance

One command runs the repository-change steps end to end:

```sh
node tools/fleet-onboard-run.mjs --repo OWNER/NAME \
  [--runner-label NAME-default] \
  [--ci-workflow ci.yml --ci-checks "A,B" [--ci-workflow-name NAME]] \
  [--alias NAME] [--copy-from OWNER/MEMBER] \
  [--private-key-command CMD] [--fleet-token-command CMD] \
  [--homelab ../homelab-dev] [--workdir DIR] \
  [--dry-run] [--skip target|lcars|homelab|github]...
```

`--ci-workflow-name`, when given, needs one name per `--ci-workflow`, in order.
`--skip` is repeatable (or comma-separated) and names the steps to leave out:
`target` (auto-merge caller PR), `lcars` (admission PR), `homelab` (membership PR), and
`github` (variables, secret, installations, labels). `--workdir` holds the
clones and worktrees (default: a `fleet-onboard-NAME` directory under the
system temp directory). `--homelab` names the Homelab clone its worktree is
created from (default: a sibling `homelab-dev`, Homelab's authoring clone, else
a sibling `homelab`). `--alias` is passed to `admit`. `--private-key-command`
and `--fleet-token-command` are passed to the GitHub helper (see
[fleet credentials](fleet-credentials.md#provisioning-them-with-toolsfleet-onboard-githubmjs)).

It adds the target's auto-merge caller if missing, opens this
repository's admission PR and Homelab's membership PR, then runs the
GitHub-side helper (`tools/fleet-onboard-github.mjs`) for variables, the
secret, the fleet login's write access, the App-installation check, and
labels. Each PR commits every file its generator wrote (a change left outside
the commit fails the step), and the Homelab worktree is prepared with
Homelab's `tools/setup-worktree.sh` so its hooks pass. Every step is idempotent: an
open PR on the step's branch counts as done, so a rerun resumes. It leaves
the App installations and the Homelab Terraform apply to a human and prints
them. The numbered steps below are what it does, and how to do each by hand.

Run the commands from a dedicated worktree of this repository. Each step
links to the section that owns its policy and evidence.

1. **Prepare** the target repository's auto-merge caller —
   `node tools/fleet-onboard.mjs scaffold --repo OWNER/NAME --target ../NAME`
   ([step 1](#1-bootstrap-the-target-repository)).
2. **Target PR merges** — review the auto-merge caller and confirm the target's
   `main` carries the enrollment prerequisites
   ([step 1](#1-bootstrap-the-target-repository)).
3. **Homelab PR** — in a Homelab worktree prepared by its
   `tools/setup-worktree.sh`, `bin/fleet-admit-repo.sh OWNER/NAME` makes the
   membership edits; capacity and ruleset execution stay with
   `jlapenna/homelab` ([step 2](#2-give-it-runner-capacity)).
4. **App installations and variables** — maintainer adds the repository to
   both GitHub App installations in the GitHub UI and provisions the
   variables and secret the plan output names
   ([step 3](#3-install-both-github-apps-and-provision-variables)).
5. **Admit** — `node tools/fleet-onboard.mjs admit --repo OWNER/NAME`, then
   `node tools/fleet-onboard.mjs check`; open and merge this repository's PR
   only after the target PR has landed
   ([step 4](#4-add-the-repository-to-agent-lcars)).
6. **Audit** — `node tools/verify-onboarding.mjs --repo=OWNER/NAME` from the
   approved credential environment
   ([step 5](#5-audit-setup-before-dispatch)).
7. **Prove** — label exactly one real issue `agent:*` and record the
   evidence ([step 6](#6-prove-the-complete-path)).
8. **Qualify** — run the full audit with existing maintainer and actual
   registration identities, retaining every fact as the final setup record
   ([step 7](#7-complete-the-authoritative-onboarding-audit)).

### Operations beyond the scaffolder

The scaffold command prepares the auto-merge caller locally. A
repository-onboarding request also authorizes the necessary account, credential and infrastructure operations below; do not
ask for a separate maintainer approval. Use the owning workflows and preserve
unrelated access and resources:

- **GitHub App installations.** Adding the repository to the fleet and
  autoscaler App installations uses a supported GitHub credential or the
  signed-in App-installation UI. A missing credential or sign-in is a
  capability blocker, not an additional approval requirement (step 3).
- **Variable and secret provisioning.** Values come from the existing
  credential environment described in [fleet credentials](fleet-credentials.md)
  and are set with `gh variable set` / `gh secret set`; the plan output
  prints the commands with placeholders, never values (step 3).
- **Ruleset declaration.** The repository's `Protect main` ruleset is
  declared by hand in Homelab's `terraform/github_rulesets.tf`, in the same
  pull request as the admission; Homelab's deploy applies it (step 2).
- **Lane capacity decisions.** Whether the repository needs a dedicated ARC
  lane, and sizing it, is a measured Homelab decision, not a scaffold
  default (step 2).

## What “onboarded” means

A repository is onboarded only when all of the following are true:

1. The fleet and autoscaler GitHub Apps can access the repository.
2. QueueExecutor's shared direct-runner pool has capacity for its agent
   runs, and, if its own CI uses self-hosted runners, a Homelab-owned ARC
   runner scale set accepts those jobs.
3. The repository has its label and local-instruction contract.
4. The console knows to watch the repository and QueueExecutor can report its
   telemetry (and bind Hindsight coding-agent memory to its isolated
   `agent-lcars::<repo>` bank when `hindsight-api-token` is mounted).
5. A real issue dispatch reaches QueueExecutor and leaves useful,
   inspectable evidence.

Merging configuration or seeing a green check is not sufficient evidence
on its own.

## Before you start

Choose the owner, repository, and first provider(s). Confirm the repo is not
already covered by the relevant GitHub App installations, console config, or
autoscaler registration. Reuse the shared runner image and start with one
general-purpose pool unless measured workload needs a separate pool.

This work normally spans three independent changes:

| Surface           | Owner              | Outcome                                                    |
| ----------------- | ------------------ | ---------------------------------------------------------- |
| Agent LCARS       | this repository    | Console discovery, labels, and QueueExecutor authorization |
| Homelab           | `jlapenna/homelab` | QueueExecutor capacity and any approved infrastructure     |
| Target repository | new repository     | Auto-merge caller, application CI and ruleset              |

Use a dedicated worktree for every repository change. Complete the operational
steps needed for the requested onboarding through their owning workflows;
inspect plans and keep changes within that scope. Do not add another approval
gate. Never print, commit, or paste a credential value into an issue, PR,
terminal log, or chat.

**Order matters: configure the target repository (step 1) before admitting it
to the control plane (step 4).** Admission lets the Console turn the
repository's webhook events into QueueExecutor work. The target uses the published auto-merge workflow.

## 1. Bootstrap the target repository

For a Homelab service repository, use [service-template](https://github.com/jlapenna/service-template#existing-repository)
with Copier to generate the shared callers and guide. The template includes
`agent-automerge.yml`.

If a repository lacks the caller, generate it for admission:

```sh
node tools/fleet-onboard.mjs scaffold --repo OWNER/NAME --target ../NAME \
  [--runner-label NAME-ci] \
  [--ci-workflow ci.yml [--ci-workflow-name CI]] \
  [--default-branch BRANCH] [--check]
```

The command creates only `.github/workflows/agent-automerge.yml` and reports
missing subscriptions in an existing caller. `--ci-workflow` names an
additional workflow whose required check runs on the PR head. Repeat it for
each workflow and supply its `name:` using `--ci-workflow-name` if its file
does not exist yet. The command discovers the standard validation, Gitleaks
and image workflows when those files run on pull requests.
`--runner-label` selects the admitted lane for auto-merge. The default is
`ubuntu-slim`. `--check` reports whether the caller would need to be added.

Before opening the target PR, verify that the repo-owned Terraform root
requires only observed check contexts. Verify the chosen workflows provide
Gitleaks, repository validation and Terraform validation under the exact names
required on the default branch. Use the [published workflow contracts](published-actions.md)
for any caller the target repository configures directly. Keep GitHub-hosted
fallbacks for forks and declare ARC labels in `.github/actionlint.yaml`.

Verify the target's guide links to the shared fleet protocol, and use the
repo-tools hooks and Renovate preset according to the target repository's
workflow. Provider telemetry follows [console and telemetry onboarding](onboarding-console-and-telemetry.md).

Merge the prerequisite changes in the target repository and read back its
default branch before admitting the repository to the Console.

## 2. Give it runner capacity

In a `jlapenna/homelab` worktree prepared by its `tools/setup-worktree.sh`
(Homelab's hooks need the ignored runtime files it copies in), run
`bin/fleet-admit-repo.sh OWNER/NAME [--lane L]`. It adds the repository to
the GitHub Actions exporter's `GITHUB_REPOSITORIES` list and prints any
lane edits for a capacity decision. In the same worktree, add the repository
to `terraform/github_rulesets.tf` with its required checks; the helper does
not write that file. Open one `jlapenna/homelab` PR with those edits.
`node tools/fleet-onboard.mjs plan --repo OWNER/NAME` prints the same steps
with this repository's values. Declaring and verifying the ruleset is owned
by "Onboarding or changing a repository" in that repository's
`terraform/README.md`.

Every GitHub Actions runner lane runs on Actions Runner Controller (k3s),
owned and deployed by `jlapenna/homelab` (homelab#1623); `apps/runner-autoscaler`
in this repo no longer manages GitHub scale-set runner registrations, only the
LCARS QueueExecutor's shared direct-runner pool. Confirm QueueExecutor's
shared runner pool has capacity for the target repository's work, and provision
a dedicated ARC lane in `jlapenna/homelab` only when measured workload
duration or isolation demands it. Declare the repository's ruleset in
homelab's `terraform/github_rulesets.tf` as well. Every repository starts with required `gitleaks` and
`validate / repository validation` checks: secret scanning is the fleet's
minimum security baseline, and a reusable validation workflow has no consumer
until its result blocks merges. It must also retain linear history, protection
against force-push and deletion, and required review-thread resolution.
Homelab's deploy applies the ruleset after that pull request merges.

The registration uses the autoscaler GitHub App, not the fleet App. Its App
key belongs in the homelab encrypted secret store; it never belongs in this
repository or the target repository. After the homelab change deploys, verify
the real listener is polling for the new scale set. A configuration merge or
healthy container alone does not prove registration coverage.

## 3. Install both GitHub Apps and provision variables

Use a supported credential or the signed-in GitHub App-installation UI to add
the target repository to both installations:

- **Fleet App**: QueueExecutor dispatch authorization, claims, comments, pull
  requests, labels, and console reads.
- **Autoscaler App**: ARC runner registration and scale-set listener
  (deployed by Homelab).

Use least privilege: add the target repository while retaining the
installation's other approved repositories. The selected-repository list is
the installation's complete access set, so replacing it with just the new
repository would silently revoke access from existing fleet members. Verify
membership with an installation token and `/installation/repositories` rather
than assuming that an account-wide installation includes it. A new Fleet App
installation must approve every permission the App requests, including
`checks: write`: direct-run tokens require `checks: read`, so a mint on an
installation without it fails with HTTP 422. The exact App
identifiers and installation guidance live in
[fleet credentials](fleet-credentials.md).

Provision the target repository's variables and secret from the approved
credential environment. The plan output prints the baseline
`gh variable set` and `gh secret set` commands (`AGENT_BOT_LOGINS`,
`AGENT_FLEET_LOGIN`, `AGENT_LCARS_CLIENT_ID`, `AGENT_LCARS_PRIVATE_KEY`) with
placeholders; [fleet credentials](fleet-credentials.md) owns the complete
list, including provider credentials, and the fan-out loop for the fleet App
key. Never paste a value into a command line, log, PR, or chat.

## 4. Add the repository to Agent LCARS

Open one PR in this repository to make the control plane recognize the new
repository:

```sh
node tools/fleet-onboard.mjs admit --repo OWNER/NAME [--alias NAME] [--like OWNER/NAME]
node tools/fleet-onboard.mjs check
```

`admit` makes all four edits below, copying the standard member label
profile (`--like` names a different member to copy from). `check`, and the
`fleet-onboard` contract test on every CI run, fail when any projection of
fleet membership disagrees with the others; `admit --check` reports the
projections a repository is missing from without writing.

- The repository’s label manifest in `config/github-labels.json`, using
  the fleet’s standard `type:*`, `status:*`, `agent:*`, and `review:*` labels.
- Both console settings in `apps/console/apphosting.yaml`:
  `AGENT_LCARS_CONTROL_PLANE_REPOSITORIES` and
  `AGENT_LCARS_WATCHED_REPOS`. The repository name is its console alias
  unless a distinct human-facing alias is needed (`--alias`). `admit`
  refuses to proceed when a repository is already in only one of the two
  lists; repair that by hand first.
- The matrix in `.github/workflows/label-contract-audit.yml`; a manifest
  entry without this matrix entry will not be reconciled.
- The `fleet-member` repository list in `config/github-variables.json`, so
  the onboarding audit recognizes the repository's shared variable contract.

The normal deployment path deploys the console after green CI on `main`.
Do not run a direct deploy merely to accelerate this step. Do this step only
after step 1 has merged and landed on the target repository's `main` — see
"Order matters" above.

## 5. Audit setup before dispatch

Run `node tools/verify-onboarding.mjs` with `APP_CLIENT_ID`,
`APP_PRIVATE_KEY`, and `AGENT_FLEET_LOGIN` supplied by the approved credential
environment. Do not paste credentials into commands or logs. Use
`--repo=OWNER/REPO` to narrow repository checks, or `--registrations=PATH` to
read an operator-supplied ARC registration inventory. The default watches the
console's actual repository list. Without an inventory, the audit emits
`registrations/configuration: unverifiable`, explicitly reporting that runner
coverage was not audited. An empty or entirely disabled inventory produces the
same result; a green workflow is not complete coverage. The retired root
`github`/`app` registration shape is rejected; use `registrations` entries with
resolved App identities.

For ARC runner-scope checks, an operator must supply current registration data
from Homelab in the accepted format: `registrations` entries with `name`,
`github.url`, and resolved `app.client_id` / `app.installation_id`. Homelab's
public listener-routing lane list alone is insufficient: it does not carry the
App identity. Supplying this inventory verifies the named targets only; it
does not establish inventory completeness, live listener polling, or deployment.

The tool emits one JSON result per repository and setup fact: App installation,
fleet-login push permission and assignability, declared label metadata,
required variables, required-check contexts, and registration runner-list
scope. It only reads configuration. The only non-GET requests mint temporary
read-permission installation tokens and revoke them afterward. Values of
variables, private keys, tokens, and raw GitHub error bodies are not reported.
Label repair remains the separate, explicit label-sync operation.

`config/github-variables.json` classifies every variable referenced by this
repository's workflows. The other fleet profiles specify their shared inputs;
they do not replace each member repository's application-specific configuration
contract. Required values are checked through the published `assert-repo-vars`
implementation. Required check names and App identities come from the effective
default-branch rules and are compared with checks/statuses observed on its
current head. A head whose CI has not emitted every context yet needs a repeat
after CI completes; this audit does not wait for CI or grade check conclusions.
The review gate is the ruleset's required approving review, not a check, so
the audit does not look for one and does not read rule suites; GitHub's rule
suite for a merge records whether the gate passed.

`pass` means that particular setup fact was observed. `fail` identifies a
measured mismatch or operational error. `unverifiable` means the necessary
access, identity, inventory, or completed CI evidence was unavailable. GitHub
403 and 404 responses are unverifiable because they can hide resources from
the current identity; they never establish a pass. Rate limits (including
403 with exhausted quota or Retry-After), invalid authentication, server errors,
and token-revocation failures remain failures. Only `fail` produces a nonzero
exit; an all-unverifiable run is successful execution with zero verified facts.
For every run, retain the per-fact statuses rather than treating green workflow
conclusion as full onboarding qualification. Supply each registration's actual
App credential for its check; another App's successful runner-list response is
not evidence for it. No private-key file referenced by registration YAML is
opened by this tool. Record per-fact results when registrations use different
Apps, rather than treating one credential's audit as complete fleet coverage.

At onboarding, `AUDIT_READ_TOKEN` supplies the existing maintainer credential
for repository variables and rules/check metadata (see the final step below). All use of that token is GET-only; installation,
claim permission, labels, and runner scope still use the actual fleet or
runner App. This avoids granting administrative visibility to the fleet App
solely for auditing. For a separate runner App, supply `RUNNER_APP_CLIENT_ID` and
`RUNNER_APP_PRIVATE_KEY`; its identity must match the resolved `app` metadata in
the inventory, not whichever credential happens to be available.
Missing optional credentials and authorization gaps are emitted as
`unverifiable` facts without failing the workflow; only an observed mismatch or
operational request failure is `fail`.

The `Fleet onboarding audit` workflow runs daily, on demand, and after changes
to its local configuration sources. Its `app-registrations` job separately
asserts the reviewer App against the
[IAM contract model](iam-contract.md). It uses the existing fleet App credential;
an unavailable permission or different registration App remains a reported gap,
not an automatic permission grant. Rerun after changes to watched repositories,
App permissions, registration configuration, or rulesets. A configuration audit
does not establish that committed configuration is deployed or that a real
dispatch works.

The scheduled and manual workflow accepts the optional repository variable
`ONBOARDING_AUDIT_REGISTRATIONS` containing the resolved registration YAML.
The approved Homelab ARC apply produces
`github-runner-autoscaler/.arc-registration-audit.yml` beside its accepted
`.arc-lanes.applied.yml` receipt; see the
[Homelab input owner](https://github.com/jlapenna/homelab/blob/main/github-runner-autoscaler/README.md#resolved-arc-onboarding-input).
After an approved apply, an operator can copy that public identity projection
into the variable. Refresh it after each accepted lane/App identity change;
a source merge alone does not create a deployed receipt. The workflow validates the nonempty allowlisted identity shape, rejects duplicate
lane names and extra fields (including private keys), and passes the value as data through a private temporary file to `--registrations=PATH`
and removes the file on exit. An unset variable reports the explicit runner
coverage gap without fetching obsolete autoscaler configuration. A supplied
empty or invalid inventory is rejected. GitHub may display public step environment values in its run log. Keep private
keys out of this inventory. This transport does not authenticate the declared App;
runner scope still requires its separately supplied actual credential.
Publishing the public inventory remains an operator action. Reuse existing
identities; do not provision another unattended credential or widen App grants
for this audit.

The scheduled workflow uses only the existing Fleet App client ID and private
key, minting temporary read-only installation tokens within its existing grants.
It does not use a maintainer metadata token or a separate runner private key.
Facts outside that identity's visibility remain `unverifiable`. A registration
belonging to another App cannot be authenticated by substituting the Fleet App.
These visibility gaps are expected schedule results, not requests to provision
new credentials. The full audit at onboarding is authoritative for them.

## 6. Prove the complete path

Use a real, suitably scoped issue rather than a synthetic success check.

1. Apply exactly one `agent:*` routing label for an enabled lane.
2. Confirm the Console shows the QueueExecutor run and its dispatch marker;
   there is no target-repository provider workflow to inspect.
3. Confirm the agent acknowledges and reports through the shared protocol:
   claim, progress, handoff/parking when needed, and a durable deliverable.
4. Confirm the console shows the provider-appropriate telemetry and final
   archive after the run; do not treat an absent GitHub Actions workflow as a
   failure because none is dispatched.
5. If a provider is intentionally not credentialed yet, record its first named
   QueueExecutor failure as the known dark state. Do not call it onboarded for
   that provider until its credential and dispatch are proven.

## 7. Complete the authoritative onboarding audit

As the final setup step, run the same verifier from the approved maintainer
credential environment with the existing maintainer credential available as
`AUDIT_READ_TOKEN`. Keep the actual Fleet App environment from step 5 for
installation, login, and label facts. Supply the accepted Homelab registration
receipt and, when its identity differs from the Fleet App, its **existing**
`RUNNER_APP_CLIENT_ID` / `RUNNER_APP_PRIVATE_KEY` environment. Do not copy these
credentials into Actions or add App permissions. No registration credential
file named by the YAML is read automatically.

```bash
# Existing approved credentials are already in the environment; no values in
# shell history or logs. gh uses the existing maintainer login for this command.
AUDIT_READ_TOKEN="$(gh auth token)" \
  node tools/verify-onboarding.mjs --registrations=/path/to/accepted-registration-receipt.yml
```

After changing a required check, wait for default-branch CI to finish on a commit merged under it, then run the audit there. A head whose CI has not finished gives an unverifiable result. A required check that is absent once CI has finished fails the audit. Preserve all per-repository
and per-registration JSON facts. Repeat the audit after adding a watched repo
or changing App permissions, registration identities, or rulesets. Every fact
must be `pass` for complete qualification; `unverifiable` explicitly records
what remains unproven even when the command exits zero. Resolve a measured
`fail` through its owning setup path; no repair mode is provided. If the
existing maintainer or actual registration identity still cannot read a fact,
record that exact gap rather than treating the scheduled job as its proof.

Before closing the onboarding work, record the audit results, links to the
three PRs, their merged commits, the App-membership verification,
QueueExecutor-capacity evidence, Console admission, and the test dispatch.
State which providers are fully live, which are intentionally dark, and any
maintainer-owned follow-up.

This evidence makes the next repository onboarding faster without turning an
old rollout's incidental identifiers into a new repository's instructions.
