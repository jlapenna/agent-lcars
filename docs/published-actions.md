# Fleet-consumable GitHub Actions

Agent LCARS publishes selected composite actions and reusable workflows for
fleet repositories. The action or workflow manifest is the executable input,
output, and permission contract; this page identifies supported surfaces and
their operating constraints.

## Support tiers

| Tier          | Consumer contract                                                                                                  |
| ------------- | ------------------------------------------------------------------------------------------------------------------ |
| **Published** | Cross-repository use is supported. Composite-action surfaces are guarded by `published-actions.contract.test.mjs`. |
| **Internal**  | Used only by Agent LCARS workflows. No compatibility promise.                                                      |
| **Coupled**   | Bound to the Agent LCARS dispatch or runner trust boundary. Do not consume.                                        |

## Published composite actions

| Action                  | Purpose                                                                 |
| ----------------------- | ----------------------------------------------------------------------- |
| `setup-repo-checks`     | Install pinned native gitleaks or actionlint without Docker.            |
| `mint-agent-token`      | Mint a scoped Agent LCARS App installation token.                       |
| `assert-repo-vars`      | Report all missing required repository variables.                       |
| `merge-live-base`       | Merge the live base into a PR head before validation.                   |
| `setup-nx-remote-cache` | Configure trusted Nx jobs for the shared L2 cache.                      |
| `deploy-verify`         | Poll a deployed URL and optionally annotate deployment status.          |
| `oidc-post`             | Send an OIDC-authenticated request and expose its single response.      |
| `control-flag`          | Make an engaged fleet control flag visible in logs and the job summary. |

`mint-agent-token` requires at least one explicit `permission-*` input,
including when the requested token only needs `permission-metadata: read`.
Blank or whitespace-only permission sets fail before minting; tokens never
inherit every installation permission through an omitted allowlist. The pinned
GitHub-owned action enforces the permission and repository request and revokes
the actual token after the job. `permission-workflows: write` stays explicit;
unsupported installation grants fail at the native mint. Leaving both target
inputs empty still scopes to the workflow repository; explicitly setting an
owner without repositories intentionally selects that owner's installation.

## The review gate

The review gate is GitHub's own review requirement, the same in every
review-gated repository: `Protect main` sets
`required_approving_review_count = 1` with `dismiss_stale_reviews_on_push`,
and requires review-thread resolution. Nothing in a repository publishes a
review check, and no workflow, secret or marker carries a verdict.

LCARS reviews as an ordinary reviewer. It submits `APPROVE` or
`REQUEST_CHANGES` on the reviewed commit; a `COMMENT` is not a verdict. Every
repository gets the same triggers: a review is dispatched when a non-draft PR
opens, becomes ready, receives a push or is reopened, and a maintainer can
request a fresh one on any PR with `/review`. GitHub dismisses an approval
when the head moves and when the base changes, so no rule here tracks either.

The gate counts GitHub's approvals, and the expected answer is the LCARS
review, against every author class alike: maintainer, agent, and dependency
bot. A session must not answer the gate in LCARS's place. Before reviewing,
approving, or merging a pull request in a review-gated repository, ask Console
who owns the work (`lcars work owner <owner>/<repo>#<n>`, the interactive
operator query described in
[fleet credentials](fleet-credentials.md#work-reader-interactive-work-owner-query)
— a dispatched run has no work-reader credential, so for one the rule is
simply the sentence above). While Console reports a live review run for the
current head, wait for its verdict — `gh event listen` on the pull request, or
`lcars work status <work-id> --watch` on the `workId` that owner query
reports — instead of submitting a maintainer-identity approval or merging.
GitHub counts such an approval exactly like a dedicated review, but a
session's own approval is not the LCARS review. A maintainer acting directly,
in their own name, remains free to review or merge.

Non-draft Renovate and Dependabot PRs whose commits are all authored by the
bot and signed by GitHub (excluding LCARS's qualification-gated
`renovate/runner-cli-runtimes` and `renovate/major-runner-cli-runtimes`
branches) get an approving review
from the control plane, as `agent-lcars-reviewer[bot]`, without a review run. It does
not approve a head that carries `status:needs-human` or `status:blocked`, a
change request, an open trusted review thread, or a dismissed LCARS review.
A commit from anyone else ends the exemption and the PR is reviewed normally.

When the effective policy pauses automatic code reviews and enables automated
approval, the open-PR sweep recovers waiting, ready, same-repository heads
from trusted maintainers and fleet authors. The dedicated reviewer App records
the exact commit and explicitly states that no code review was performed. Required CI
and GitHub merge protections still apply. Drafts, holds, change requests,
unresolved threads, incomplete reads, previous reviewer verdicts and live work
prevent publication. A signed manual request accepted first takes precedence.
While publication owns that head a new manual request receives busy. The
operator can request it again after publication with a fresh label delivery.
Replaying a delivery refused during publication retains its original refusal. Each head has a durable
publication record outside model Run history. After an uncertain submission Console looks for the
dedicated App's receipt on that exact commit and reconciles it without another
POST. While the outcome is unknown the head remains held. Inspect the PR's
reviews and the Console publication error for that repo, number and SHA. If
GitHub has no matching receipt, push a new head and reapply the manual label
to request a code review. A definitive API rejection releases the claim. After automatic code reviews resume, recovery
requires a qualifying automatic review request for that head since resumption.

Review runners advertise `X-LCARS-Reviewer-Checkout: v2` on the startup
heartbeat. Console atomically records the dedicated App binding with the first
accepted heartbeat, using an executor event that older releases can read.
Reviews started on an older Console or by a legacy runner stay on the fleet
App for the whole claim. Later heartbeats and checkout requests cannot change
that choice. The startup acknowledgement selects the checkout endpoint for
both the initial grant and renewals. Dedicated reviews use an endpoint absent
from older Console releases and fail closed if the endpoint or the dedicated
credentials are unavailable.

Console also exposes `POST /api/work/v1/runs/{runId}/review` for
run-token-authenticated verdict submission. It accepts an approval or change
request only for the GitHub pull request and full commit SHA recorded for the
live review run bound to the dedicated reviewer. PR webhook and remediation
admission record that SHA. Console compares it with the live head, stamps the
attempt marker and publishes as the Reviewer App; review runs receive a
read-only checkout grant without approving credentials (#3595, #3738). Legacy
and manually admitted runs without a recorded SHA cannot use this route.
The dedicated App holds `contents: write` and `pull_requests: write` alongside
`actions: read`, `checks: read`, `issues: read`, and `metadata: read` (so
GitHub counts its approvals toward `required_approving_review_count`); Console
downscopes minted publication tokens to `contents: read` (and brokered review
run tokens to read-only `pull_requests: read`). Automatic dependency approvals
also use it.
GitHub change requests, unresolved threads, and dismissal vetoes still apply.
Implementation authors remain unchanged, including `agent-lcars[bot]`, and
GitHub's ordinary approving review counts because author and reviewer differ.
GitHub's auto-merge, armed when the PR opened, acts on these approvals.
Actions' `can_approve_pull_request_reviews` remains off in every gated repository.

Enabling the gate in a repository is one change to its entry in Homelab's
[`terraform/github_rulesets.tf`](https://github.com/jlapenna/homelab/blob/main/terraform/github_rulesets.tf),
applied by Homelab's deploy.

## Published reusable workflows

| Workflow                       | Purpose                                           |
| ------------------------------ | ------------------------------------------------- |
| `agent-automerge-reusable.yml` | Arm PR auto-merge on open and repair missed arms. |
| `repo-validation.yml`          | Run actionlint, runner-label, schedule checks.    |
| `codeql-reusable.yml`          | Run the caller-configured CodeQL analysis job.    |

Hosted provider workflows are retired; providers execute through the Console
QueueExecutor instead.

The `automerge` job arms squash auto-merge, as the Agent LCARS App, on every
open, non-draft PR that carries neither `status:needs-human` nor
`status:blocked` (a _parked_ PR carries either) and is either
agent-authored (`bot-logins`) or from the same repository, whoever opened it,
as soon as it opens, is reopened or becomes ready. No approval is needed to
arm: the arm is not the merge gate. `Protect main`'s required approving review,
review-thread resolution and required checks are, and GitHub's native
auto-merge waits for all of them. Arming on approval instead left PRs approved
and unarmed whenever GitHub withheld `APPROVED` behind an open thread
(jlapenna/homelab#4695, jlapenna/x1c#190). For the same reason the Console refuses an
LCARS reviewer approval while that reviewer's own threads on the PR are
unresolved: the merge would stay blocked behind them. Fork PRs and Renovate or Dependabot
PRs are never armed this way; dependency bots keep their own automerge. Only
agent-authored PRs are assigned to `fleet-login` and have their review requests
cleared. An existing arm is kept whoever made it. The job decides from the live
PR, not the event payload: it also runs for a parked PR and disarms it, and it
re-reads the PR after arming and undoes the arm if a park landed meanwhile. A
later label event can cancel the `labeled` run under the caller's per-PR
concurrency before its disarm job runs, so the disarm cannot rely on that run.

Only a PR into the repository's default branch is armed. `Protect main` guards
only that branch, so a PR stacked on another branch would otherwise merge into
it with no review; the event job disarms such a PR if it is armed, and the
sweep skips it (jlapenna/homelab#4708). When its parent merges and GitHub
retargets it to the default branch, its next push, CI completion or the sweep
arms it.

Adding `status:needs-human` or `status:blocked` disarms the PR; removing the
last of them (`unlabeled`) re-arms it. `status:blocked` records an obstacle
the agent cannot resolve on its own, as defined by the
[label contract](github-label-contract.md#shared-vocabulary); it is not a
general-purpose merge hold, and review or CI waits do not qualify. The label
alone keeps the item out of the Decision Inbox. Every disarm and every arm reads the live labels first:
a label event or a sweep that starts from an older view neither disarms a PR
whose last hold is gone nor arms one that gained a hold. The read sits
immediately before the call, not inside it. A hold added in the instant
between them is undone while the arm is still pending, but a PR that is
already mergeable merges with that call, so the label cannot reliably stop a
merge already under way. A caller that does not yet subscribe to `unlabeled` re-arms at the
PR's next push, label change, CI completion or the sweep.

`reconcile-automerge` is the repair path for an arm lost to event delivery: on
a successful PR CI run, a push to the base branch, the daily schedule or a
manual dispatch it arms exactly the PRs the event job would, and disarms
parked ones. The ruleset does not require up-to-date branches, so the sweep
no longer updates `BEHIND` branches; the merge does not wait for them.
GitHub refuses to queue auto-merge on a PR that is already mergeable
(`Pull request is in clean status`), which happens when the PR turns
mergeable after `gh` read its state. Both the event arm and the sweep report
that refusal as a `Ready PR not armed` warning naming the PR and keep the run
green; a later sweep merges it through the ruleset (#3820). Every other arm
refusal still fails the run.

The workflow's required `runs-on` input selects the short-lived glue-job
pool. It no longer runs persistent post-merge CI/deploy monitors.

### Auto-merge identity

Set `app-token-enabled: true`, pass `vars.AGENT_LCARS_CLIENT_ID` as
`app-client-id`, and map `secrets.AGENT_LCARS_PRIVATE_KEY` to
`APP_PRIVATE_KEY`. These inputs are required for the supported fleet path. The reusable workflow mints a
short-lived token limited to the current repository and only the permissions
used by its arm or reconcile job. GitHub then performs the merge as the Agent
LCARS App, preserving the normal `push` and `workflow_run` event chain, native
`Closes` handling, and repository branch deletion.

The sweep requests `workflows: write` on its merge token. If the installation
cannot grant it, ordinary merges continue under the standard App token. A
workflow-specific merge refusal adds `merge:workflow-permission-required` to
the pull request and fails the run after independent maintenance steps finish.
The existing Homelab `GitHubActionsMainWorkflowFailing` alert covers repeated
failures. This also covers an App-owned queue that is still open, approved,
and eligible for a protected merge with a workflow change. Other actors keep
ownership of their queue.
Check the pending permission request in the account's installation settings
or use the protected operator merge for the independently reviewed exact head.
A subsequent successful App arm or merge clears the label.

An App-enabled caller must use `pull_request_target`, not `pull_request` or
`pull_request_review`, and must never check out or execute PR-head content in
that workflow. This keeps the private key in workflow code loaded from the
trusted default branch. The reusable arm job rejects App mode on any other PR
event. False or omitted `app-token-enabled` fails configuration validation
before any mutation job runs; it never falls back to a different merge identity.

The caller must also grant its `GITHUB_TOKEN` `statuses: read` alongside
`checks: read`; GitHub's `statusCheckRollup` query fails as a whole when a
commit-status context exists and either scope is missing. Read-only rollup
queries use that token because the fleet App intentionally has no commit-status
grant; mutations continue to use the repository-scoped App token. Human and
other App auto-merge arms are preserved.

The `app-token-enabled` input keeps its false default so an omitted value
fails clearly instead of silently changing a caller's identity. All fleet
callers explicitly enable App mode. The former `GITHUB_TOKEN` recovery jobs
and their inputs are retired: `restore-runs-on`, `ci-workflow`,
`extra-main-workflows`, `post-ci-workflows`, `deploy-workflow`,
`post-deploy-verify-workflow`, `post-submit-enabled`, `check-wait-minutes`,
`restore-timeout-minutes`, `monitor-pr`, `monitor-head-sha`, and
`required-checks`.

Every fleet caller, this repository's included, is the file
[repo-tools](https://github.com/jlapenna/repo-tools)' `repo-adopt --with
agent-automerge` renders from its `templates/agent-automerge.yml`. Only the
runner lane and, for a repository that pins the reusable workflow (Homelab),
its commit differ; `.repo-tools.json` records both, and repository validation
fails a hand edit (below). The caller subscribes `pull_request_target` to
`opened`, `reopened`, `synchronize`, `ready_for_review`, `labeled` and
`unlabeled`, and reconciles on events instead of a short poll: `workflow_run`
`completed` for every workflow but itself on branches other than main (when an
armed PR turns green, the moment the stale-review dismissal and the
workflow-file merge can act; the reusable admits successful same-repository
`pull_request` runs, so a new check workflow needs no caller change) and
`push` to main. Approvals and thread resolution need no trigger: GitHub's own auto-merge
acts on them. An arm event lost to an Actions outage or a transiently failed
sweep emits nothing subscribable, so keep at most a daily `schedule` backstop
plus `workflow_dispatch` for manual repair. Pass no restore-chain inputs.

The caller's workflow-level concurrency may supersede `pull_request_target`
runs only for PRs whose author is in `AGENT_BOT_LOGINS`; every other run keeps
a group unique to its run ID. A superseded run leaves cancelled check runs on
the PR head, and Renovate's own automerge treats any cancelled check run as
pending, so per-PR cancellation on a Renovate PR blocks its merge indefinitely.

## Not consumer surfaces

| Tier     | Names                                                                                   |
| -------- | --------------------------------------------------------------------------------------- |
| Internal | `setup-node-pnpm`, `console-browser-ci.yml` (reusable workflow called only by `ci.yml`) |

## Consume a published surface

```yaml
- uses: jlapenna/agent-lcars/.github/actions/<name>@main
```

```yaml
jobs:
  task:
    uses: jlapenna/agent-lcars/.github/workflows/<workflow>.yml@main
```

`@main` intentionally follows current fleet behavior. A deprecated surface
is removed outright once nothing references it, with that verification --
every fleet repository grepped, plus a GitHub-wide code search -- recorded
in the removing pull request.

Reusable-workflow callers retain their triggers, workflow-level permissions,
concurrency, repository-variable spellings, and any required fallback job.
Each workflow's `workflow_call` declaration is authoritative for required
inputs and secrets; add a `with:` block only for inputs that declaration
accepts.

## Security invariants

- Request the narrowest `mint-agent-token` permissions.
- A QueueExecutor run succeeds only when its native verifier finds its exact
  `<!-- attempt-claim:<attempt-id> -->` marker on a deliverable. Progress and
  takeover comments are not deliverables.
- Marker stamping is enabled only for the untrusted agent step. Post-agent
  gates must never enable it, because a gate must not satisfy its own evidence
  check.
- `refresh-repo-tools` is the only `agent-automerge-reusable.yml` job that
  reads PR-head content, and it treats that content as data:
  - Provenance: it runs on `pull_request_target`, so its code comes from the
    default branch. It admits only same-repository PRs that `renovate[bot]`
    opened, on events `renovate[bot]` sent, and only when every PR commit is
    GitHub-verified and authored by `renovate[bot]` or `agent-lcars[bot]`.
    It never commits on top of anyone else's push.
  - Scope: the head may change only `.repo-tools.json`'s `version`, to a
    higher `MAJOR.MINOR.PATCH` release. Any other change to that file fails
    the job.
  - Data: nothing is checked out. The job reads the files `repo-adopt` owns
    through the API and refuses a symlink, a gitlink or a non-directory
    parent at any of them.
  - Code: the only program it runs is `adopt.mjs`, from the repo-tools
    commit that the version's tag resolves to. That tag must be a published
    release reachable from repo-tools `main`. The tarball is downloaded by
    that SHA, in a step with no token.
  - Write: the App token is minted only after rendering changed something.
    `createCommitOnBranch` makes a verified commit and lands it only if the
    branch still points at the rendered head (`expectedHeadOid`). The job
    has no concurrency group, so a stale run can't cancel the current one.
- A cross-repository `uses:` download contains the whole referenced repository.
  An action that relies on a sibling path must declare that dependency in its
  manifest.

`oidc-post` exposes the exact response body through its `response`
output for a successful bodyless or `payload` request. Batch `payloads` mode
has no singular response, so its output is empty. The action does not parse or
assign endpoint-specific meaning to either response shape. GitHub-anchor
automation uses that generic transport with the Work API's `/dispatches/github`
endpoint and `agent-lcars-work` audience; the generated Work OpenAPI contract,
not this transport action, defines the dispatch payload and response. A GitHub
dispatch may send GitHub's complete
valid anchor body (including an empty body). The Work payload budget holds
any complete GitHub body, so the service preserves non-empty bodies exactly.
It normalizes an empty body, and marks and shortens only a body whose
serialized form still exceeds the Work byte budget (possible only with heavy
use of JSON-escaped control characters), before authorization or storage;
callers must not pre-truncate it.

## Native repository checks

`setup-repo-checks` is Published. Set `tool: gitleaks` to add Gitleaks to PATH,
or `tool: actionlint` to add actionlint, ShellCheck and Pyflakes. The
[shared scanner pins](../apps/runner-autoscaler/runner-image/repo-checks.env)
pin Pyflakes, while
[`runtime-releases.json`](../apps/runner-autoscaler/runner-image/runtime-releases.json)
pins the Gitleaks and ShellCheck versions and SHA-256 digests. Leave the
optional `actionlint-version` empty to use the
[fleet actionlint pin](../apps/runner-autoscaler/runner-image/actionlint-version).

On Linux x64/arm64, the default `tool-source: install` uses a temporary
directory and verified release archives, preserving GitHub-hosted and fork
support and custom actionlint releases. The actionlint toolchain requires
xz to unpack ShellCheck and Python 3.11 or newer with pip to install Pyflakes.
The fleet runner image includes these prerequisites.

`tool-source: baked` validates the selected tools already on PATH: Gitleaks,
or actionlint plus ShellCheck and Pyflakes. Every version must match the
requested actionlint version and shared scanner pins exactly. Missing, broken
or mismatched tools fail before creating a temporary package target or calling
an installer; there is no fallback. Baked mode checks against the pins the
image was built with, `/usr/local/share/agent-lcars-tooling/repo-checks.env`
and, for an empty `actionlint-version`, the sibling `actionlint-version`
(missing fails), not the action's own copies: callers take this action at `@main`
immediately, but a new image only after Homelab republishes it, so a pin bump
would otherwise fail every baked caller until then (#3120). Install mode uses
the downloaded action's siblings
`apps/runner-autoscaler/runner-image/repo-checks.env` and `actionlint-version`,
the shared scanner pin owners. It installs Gitleaks and ShellCheck with the
image's `install-github-release.sh`, which verifies the reviewed SHA-256 in
`runtime-releases.json` (so it needs `jq`, present on GitHub-hosted runners
including ubuntu-slim); actionlint, whose version a caller may choose, is
verified against that release's checksums file.

The runner image source bakes these scanners, with Pyflakes in the root-owned
`/opt/runner-python-tools` venv and executables on ordinary PATH. Its Gitleaks
is compiled from source at the `runtime-releases.json` version with the image's
Go toolchain rather than taken from the release archive, whose embedded Go
predates the image's (#3693). Callers opt
into baked mode per job (including this repository's trusted `validation` job
in `.github/workflows/ci.yml`), while fork PRs and callers without baked
scanners use install mode.

`repo-validation.yml` uses this action, so registered consumer repositories can
set its `runs-on` input to their socketless fleet pool, which must run the
shared runner image. It forwards optional
`tool-source` (default `install`) to the setup action. Both modes require xz
already on PATH and validate the mode before checking that prerequisite. The
workflow does not invoke sudo or a system package manager. Keep
GitHub-hosted routing for fork pull requests. Secret scanning can use the same
setup action without changing its check name, commit range, redaction or
repository config.

`repo-validation.yml` also runs repo-tools' `repo-check-runner-labels` at a
pinned commit. It fails when a job's `runs-on` pairs `self-hosted` with a label
the caller declares under `self-hosted-runner.labels` in
`.github/actionlint.yaml`: fleet labels are runner scale sets, which match only
their own name, so that combination never schedules. Declaring the repo's pool
labels there is the opt-in; a caller with no declared labels gets a no-op. Set
`check-runner-labels: false` only for classic runners that carry both labels.
The check is a step of the required `repository validation` job, on the
caller's `runs-on`. A caller whose own validation routing is misrouted never
starts that job, so its required check stays pending and blocks the merge.

It also runs repo-tools' `repo-check-schedules` as a step of `repository
validation` (on the caller's `runs-on`, provisioning Node without
package-manager caching). Every systemd timer, workflow cron or Kubernetes
CronJob in the caller's tracked files that fires more often than hourly needs an
adjacent `# schedule-justification: <reason>` comment; frequent polling usually
means the design should react to an event instead. The step prints the caller's
full inventory of sub-hourly schedules. `check-schedules: false` turns it off.

A caller that commits `.repo-tools.json` also gets `repo-adopt --check` from
the repo-tools release that file records. It fails when any file repo-adopt
owns, the auto-merge caller among them, differs from that release's render;
rerun `repo-adopt` and commit its output instead of editing those files.

Renovate keeps those files current. The shared repo-tools Renovate preset
bumps `.repo-tools.json`'s `version` in the same PR as the repository's other
repo-tools pins. When renovate[bot] opens or updates such a PR,
`agent-automerge-reusable.yml`'s `refresh-repo-tools` job renders the owned
files with `repo-adopt` from the new release and commits any change to the
Renovate branch as `agent-lcars[bot]` through the GraphQL API. The App commit runs
CI normally, and the first `--check` run fails until it lands. The App's own
commit event is not sent by renovate[bot], so it starts no second render.
The preset lists the App's commit author in `gitIgnoredAuthors`, so Renovate
keeps rebasing the branch, and each rebase renders again. Mend-hosted
Renovate cannot run `repo-adopt` as a `postUpgradeTask`, which is why this
job exists.

These checks share the validation job, so validation starts exactly one job on
whichever runner the caller chose and none on GitHub unless the caller routes
it there. Use the repository's configured lane and keep the GitHub-hosted
fallback for fork pull requests. Each GitHub-hosted job bills
at least one minute in a private repository, so `agent-automerge-reusable.yml` starts its `validate-configuration`
job only for a misconfigured caller; every other job gates on
`app-token-enabled` itself.

## Contract verification

`published-actions.contract.test.mjs` verifies each Published composite
action's declared inputs and outputs. Modify its manifest with every deliberate
surface change. Reusable workflows are verified through actionlint; review
their `workflow_call` surfaces as public API.

## Related documents

| Topic                            | Document                                                                             |
| -------------------------------- | ------------------------------------------------------------------------------------ |
| Dispatch and worker ownership    | [Agent dispatch ownership](lifecycle-systems.md)                                     |
| Credential and variable boundary | [Deployment boundary](deployment-boundary.md)                                        |
| Fleet protocol                   | [Agent protocol](../agents/shared/skills/agent-protocol/reference/agent-protocol.md) |
| Workstation agent tools          | `packages/fleet-tools/`                                                              |
