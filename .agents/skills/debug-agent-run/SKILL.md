---
name: debug-agent-run
description: Diagnose a dispatched QueueExecutor/direct-runner agent run using the fleet's own observability instead of waiting on GitHub - the live Kubernetes Job, Loki, Prometheus, and the LiteLLM logs. Use when an agent run is slow, silent, stuck, or finished badly; when you want to know whether it has actually committed anything yet; when asking "is it working or hung"; or before concluding a run failed for a reason you have not measured.
---

# Debugging a dispatched agent run

**Do not look for a GitHub log.** QueueExecutor starts these runs as Kubernetes
Jobs, not GitHub Actions jobs, so `gh run view --log` has nothing for them.
The pod runs in the queue deployment's namespace. Its workspace and git state
are readable while it runs; its transcript is in the Console (§4).

## 0. The two questions worth answering first

Almost every triage reduces to one of these, and both are answerable in under
a minute without GitHub:

| Question                           | Where the answer is                                                  |
| ---------------------------------- | -------------------------------------------------------------------- |
| Has it actually produced anything? | The runner's working tree, by operator opt-in — §2                   |
| Is it working, throttled, or hung? | Console session activity; LiteLLM rate for OpenCode and Pi only — §3 |

An agent can look identical from GitHub whether it is thinking hard, starved
by a competing run, or wedged. It does not look identical in these two places.

## 1. Find the live or retained direct run

The helper below is **operator-only**: it requires an already trusted SSH
bastion and authorized runtime reads. Its presence in a checkout does not
grant a dispatched runner that capability. A worker without that context
first reads retained evidence on its anchor and asks `lcars investigate` for
host facts; if evidence is still insufficient, use the [bounded evidence handoff](references/evidence-handoff.md) through
the existing result/decision/reply path. Do not request unrestricted SSH,
change host trust, or repeat an access-failing probe.

From an authorized operator context, run the existing read-only helper first:

```bash
.agents/skills/debug-agent-run/scripts/run-evidence.sh 1900
.agents/skills/debug-agent-run/scripts/run-evidence.sh 'jlapenna/agent-lcars#1900/r1'
.agents/skills/debug-agent-run/scripts/run-evidence.sh 'work:01ABC/r1'
```

It connects to the operator SSH bastion and reads the running controller's
mounted `/config/orchestrator.yml` and inspects Jobs in its `kubernetes`
section's declared namespace. The helper prints exact run identity, original Job UID and bounded state,
without container environments, Secret contents, credentials, or raw logs.
The bastion needs Python 3, PyYAML, `kubectl`, and Docker unless
`DEBUG_RUN_CONFIG` is set.

Kubernetes Jobs are matched by the `agent-lcars.run-id` annotation, and pods
are matched to the exact Job owner UID. A retained failed pod is never
executed. The controller's restricted kubeconfig can read Jobs/pods for status;
its path is translated through the actual controller mounts. An in-cluster
controller or a config-path override may need `DEBUG_RUN_KUBECONFIG`, which is
an **operator-side bastion path**, never a new worker credential.

Live worktree inspection is explicit because the queue controller intentionally
cannot exec into worker pods. Use an existing operator credential allowed to
read Jobs/pods and invoke `pods/exec`; the executed script only reads Git state:

```bash
DEBUG_RUN_KUBECONFIG=/path/to/operator-kubeconfig \
DEBUG_RUN_KUBE_WORKTREES=true \
  .agents/skills/debug-agent-run/scripts/run-evidence.sh 'work:01ABC/r1'
```

Without that opt-in, the helper states that worktrees were not inspected.
Unavailable API access or requested worktree reads produce incomplete evidence,
never an inferred zero. Namespace/API endpoint/readiness ownership stays in
[the queue deployment contract](../../../apps/runner-autoscaler/README.md#kubernetes-jobs).

Defaults can be overridden with `DEBUG_RUN_BASTION`, `DEBUG_RUN_AUTOSCALER`,
and `DEBUG_RUN_CONFIG` (a bastion-side config path). A bare issue number is scoped to `DEBUG_RUN_REPO` (default
`jlapenna/agent-lcars`); pass a full anchor/run ID for another repository or
native Work. Each command and the overall scan have deadlines. Unavailable
API inventory returns nonzero and explicit incomplete evidence.

## 2. Ground truth: has it committed anything?

The default helper command does not read worktrees. Without the operator opt-in
in §1, the evidence is the branches pushed to GitHub and the Console transcript;
neither shows uncommitted work. With it, the helper inspects the current
`/tmp/agent-lcars-direct/checkout` and every linked worktree. It also recognizes
the hosted checkout path if found inside a selected direct runner. Each
worktree reports commits ahead of `origin/main` and changed-file count:

| commits | dirty | What it proves                                                          |
| ------: | ----: | ----------------------------------------------------------------------- |
|       0 |     0 | No visible changes in this worktree yet.                                |
|       0 |    >0 | Uncommitted work exists and is at risk when the pod ends.               |
|      >0 |   any | Local commits exist; check GitHub separately to prove they were pushed. |

A clean primary checkout does not imply an idle agent: implementation belongs
in linked worktrees. Missing checkouts can mean bootstrap has not finished.
For a completed pod, inspect retained logs separately,
with bounded output and credential redaction. Never exec into a completed run.

This helper targets QueueExecutor direct runners. For a GitHub Actions
runner, use the workflow/job identity and retained job logs rather than
inferring a direct-run identity from a random runner name.

## 3. Is it working, or starved?

Every run's Console session shows its last activity. OpenCode and Pi runs also
call their model through LiteLLM, whose logs in Loki give the model-call rate.
Claude, Codex and Antigravity runs do not, so a quiet LiteLLM says nothing
about them.

Loki publishes no host port. An authorized operator queries it from inside the
`grafana` container on the bastion; a worker asks `lcars investigate`:

```bash
ssh homelab@homelab.lan.jlapenna.net docker exec -i grafana sh -s <<'EOF'
curl -sG http://loki:3100/loki/api/v1/query_range \
  --data-urlencode 'query=sum(count_over_time({container="litellm"} |= "chat/completions" [5m]))' \
  --data-urlencode since=35m --data-urlencode step=300
EOF
```

A bucket near zero while an OpenCode or Pi run is live means throttling or a
wedged engine, not thinking.

OpenCode and Pi share two live claims (`QUEUE_PIPELINE_MAX_LIVE_CLAIMS`), so a
third run of either waits in the queue. A second one runs beside the first and
slows both a little.

### Do not attribute background noise to your run

Check the rate over hours before blaming anything on the run in front of you.
LiteLLM logs steady background errors unrelated to agent dispatches. A flat
rate across a window where runs both succeeded and failed is the tell.

Useful error greps against `{container="litellm"}`: `capacity`, `503`,
`ServiceUnavailable`, `429`. The runner's `default` route has **no fallback
group**, so a capacity rejection
hard-fails the run.

## 4. After the run ends

Read the Console run and its archived transcript. For OpenCode and Pi, judge
context settings by the acceptance guidance in
[docs/opencode-context-limit.md](../../../docs/opencode-context-limit.md);
a compaction count alone does not show whether the run delivered useful work.

Before you call a failure new, an authorized operator searches earlier sessions
for its exact text. Runs that hit it and recovered count as much as those that
failed:

```bash
lcars session search '"<exact error text>"' --host runner --days 90
```

[Past sessions](../lcars-usage/references/past-sessions.md) covers the filters
and how far to trust a match.

## 5. Order of operations

1. Establish the evidence context: workers consume retained operator receipts or request the [bounded handoff](references/evidence-handoff.md); authorized operators use `run-evidence.sh` for exact run and backend state. Inspect worktrees only with the appropriate operator access.
   If you have no such access, use pushed branches and the Console transcript, and skip steps 2 and 3.
2. If `commits=0, dirty=0`: nothing is written yet. Check §3 before assuming it
   is stuck.
3. If `dirty>0`: work exists and is at risk. That is the urgent case.
4. If an OpenCode or Pi rate is near zero: check LiteLLM for capacity errors.
5. After the run ends, read its transcript, and search earlier sessions for the
   same error (§4).

## Related

- **oncall** (homelab) — bastion access, the fleet's alert pipeline, and
  inference troubleshooting when the model server itself is the problem.
- **github-ci-monitor** — for _PRs_ awaiting checks, which is a different
  question from a _run_ behaving badly.
