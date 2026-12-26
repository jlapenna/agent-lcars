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

`ci-times` runs every Thursday at 14:00 UTC on Codex, with Claude as the
fallback. It runs `repo-ci-times` from `jlapenna/repo-tools` over `ci.yml` and `console-browser-ci.yml`,
comparing the last 7 days with the 28 before, then with the 28 days about a
quarter earlier to catch slow creep. A regression is a median at
least 10% and 10 seconds slower that a rank test does not put down to chance. The run
proves the root cause and opens one protected fix PR, settles as a no-op when
nothing regressed, or parks when the fix belongs elsewhere (runner capacity is
Homelab's) or needs a maintainer. It never trades tests, required checks or
larger runners for time. Unlike the frontend scan, a manual run can also open
a PR.

`skill-evals` scores this repository's agent skills every Sunday (see
`.lcars/jobs/skill-evals/job.yaml` for the time) with `repo-skill-evals` and
keeps the report and per-skill result as artifacts; it changes nothing.

`hindsight-dream` runs nightly at 00:45 Pacific on `opencode` (Spark) using the
shared `hindsight-dream` skill and `repo-hindsight-dream` CLI from
`jlapenna/repo-tools`: it verifies stored `agent-lcars::agent-lcars` claims
against `HEAD`, compacts duplicate/ephemeral facts and completed initiative
pages, records bounded cross-cutting evolution notes, and reconciles
consolidations and stale knowledge pages; report only.

`spec-drift` runs Wednesday at 09:00 Pacific. A read-only inventory runs on
Codex with AgY and Claude fallbacks under `job-artifacts`. Scheduled inventories
start an [audit workflow](../../docs/workflows.md#reusable-templates) with four
read-only domain checks, one docs-only PR or no-op, verification and a report.
Manual runs only refresh the inventory. See Jobs for the inventory and
Workflows for the audit outcome.

`skill-regressions` runs Sundays at 06:15 Pacific using the repository
profile. It reads the previous seven days of interactive Hindsight conversations
in this repository through the shared `repo-skill-evals discover` command.
The LCARS Work report exposes counts, topic labels and opaque candidate IDs.
From the repository root, run
`repo-skill-evals discover --days 30 --out "$HOME/agent-lcars-skill-drafts.json"`
to recover private drafts locally. Keep the raw file outside Git. Review and
sanitize each draft before proposing a test. The job never edits suites or
promotes candidates.
