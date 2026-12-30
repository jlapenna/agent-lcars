# Repository jobs

`frontend-performance-quality` measures and investigates Console
performance and quality issues every Tuesday at 14:00 UTC. Sprinkles owns a
separate job covering its three frontends every Monday at 14:00 UTC. Both use
the existing cron scheduler. Complete scheduled scans with actionable findings start a
[remediation workflow](../../docs/workflows.md#scheduled-frontend-repairs).
Manual scans only measure. A metric whose median is 10% or more worse than the
last comparable scan is a regression: the scan must trace its root cause and
ranks it ahead of every other finding.

See [repository-owned jobs](../../docs/repository-jobs.md#configuration-and-operation)
for the resource contract and activation: jobs merged here activate
automatically; an operator disable is a sticky veto.

`skill-evals` scores this repository's agent skills every Sunday (see
`.lcars/jobs/skill-evals/job.yaml` for the time) with `repo-skill-evals` and
keeps the report and per-skill result as artifacts; it changes nothing.

`spec-drift` runs Wednesday at 09:00 Pacific. Its read-only inventory uses the
[proprietary pool](../../docs/repository-jobs.md#named-agents) under
`job-artifacts` and still requires the Codex grant. Scheduled inventories
start an [audit workflow](../../docs/workflows.md#reusable-templates) with four
read-only domain checks, one docs-only PR or no-op, verification and a report.
Manual runs only refresh the inventory. See Jobs for the inventory and
Workflows for the audit outcome.

`skill-drift` checks each agent skill in `.agents/skills` against the code it
describes and reports what is wrong. It changes nothing and runs only when
started by hand; `only` limits it to named skills. It is a
[Claude Code workflow job](../../docs/repository-jobs.md#claude-code-workflow-jobs):
one subagent per skill, then one that confirms every finding.

## Built-in jobs

These files only enable a [built-in job](../../docs/repository-jobs.md#built-in-jobs);
its prompt is in `apps/console/builtin-jobs/`. Change the shared behavior there
and this repository's schedule and facts here.

`ci-times`, `session-review` and `dev-speed` use the proprietary pool.
`hindsight-dream` and `skill-regressions` stay on OpenCode.

| Job                 | Schedule (Pacific)  | Result                                                                         |
| ------------------- | ------------------- | ------------------------------------------------------------------------------ |
| `ci-times`          | Thursday, 14:00 UTC | One PR that fixes a proven CI slowdown, or a clean week. A manual run can too. |
| `session-review`    | Monday 06:00        | One PR that prevents the costliest recurring agent mistakes                    |
| `dev-speed`         | Tuesday 06:00       | One PR with the best ways to speed up development                              |
| `hindsight-dream`   | Nightly 00:45       | Report on this repository's curated Hindsight memory                           |
| `skill-regressions` | Sunday 06:15        | Report of skill regression candidates                                          |

`skill-regressions` reports counts, topic labels and opaque candidate IDs. From
the repository root, run
`repo-skill-evals discover --days 30 --out "$HOME/agent-lcars-skill-drafts.json"`
to recover the private drafts locally. Keep the raw file outside Git, and review
and sanitize each draft before proposing a test. The job never edits suites or
promotes candidates.
