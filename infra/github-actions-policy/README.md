# Agent LCARS GitHub Actions event policy

GitHub blocks `pull_request_target` by default on public repositories that
have no Actions event policy (enforced since 2026-12-02). Agent LCARS is the
fleet's only public repository, and `.github/workflows/agent-automerge.yml`
needs that trigger: it arms an agent PR as soon as it opens and disarms a PR
the moment it is labelled `status:needs-human`, before its CI can finish and
merge it. Without the policy every such run ends in `startup_failure`.

`policy.json` declares the one repository policy. It applies only to that
workflow and allows exactly the events the workflow declares; the contract
test `tools/contract-tests/actions-event-policy.test.ts` fails if they drift
apart. The workflow never checks out or runs pull-request content.

The Terraform GitHub provider has no resource for Actions policies yet, so
this policy is applied through the REST API rather than `../github-ruleset`.
With a maintainer's `gh` login:

```sh
infra/github-actions-policy/apply.sh --check   # compare live with policy.json
infra/github-actions-policy/apply.sh           # create or update it
```

Move it into Terraform when the provider gains a resource for it.
