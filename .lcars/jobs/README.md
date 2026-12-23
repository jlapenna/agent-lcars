# Repository jobs

`frontend-performance-quality` measures and investigates Console
performance and quality issues every Tuesday at 14:00 UTC. Sprinkles owns a
separate job covering its three frontends every Monday at 14:00 UTC. Both use
the existing cron scheduler. Complete scheduled scans with actionable findings start a
[remediation workflow](../../docs/workflows.md#scheduled-frontend-repairs).
Manual scans only measure.

See [repository-owned jobs](../../docs/repository-jobs.md#configuration-and-operation)
for the resource contract and activation: jobs merged here activate
automatically; an operator disable is a sticky veto.

`skill-evals` scores this repository's agent skills every Sunday (see
`.lcars/jobs/skill-evals/job.yaml` for the time) with `repo-skill-evals` and
keeps the report and per-skill result as artifacts; it changes nothing.

`hindsight-dream` runs nightly at 00:45 Pacific on `opencode` (Spark) using the
shared `hindsight-dream` skill and `repo-hindsight-dream` CLI from
`jlapenna/repo-tools`: it verifies stored `agent-lcars::agent-lcars` claims
against `HEAD`, compacts duplicate/ephemeral facts and completed initiative
pages, records bounded cross-cutting evolution notes, and reconciles
consolidations and stale knowledge pages; report only.

`spec-drift` runs weekly on Wednesday at 09:00 Pacific on `codex` (falling back
to `agy`, then `claude`) under the built-in `repository` profile
(`deliverable-v1`): it audits canonical domain documentation (`docs/*.md`,
`design/DESIGN.md`, `design/README.md`, `ARCHITECTURE.md`, `README.md`,
`OPERATIONS.md`, and component READMEs) across all four repository domains
against `HEAD`, opens a protected PR with verified doc-only fixes when factual
drift is found, or settles as a clean no-op with `report.md` when none exists.

`skill-regressions` runs Sundays at 06:15 Pacific using the repository
profile. It reads the previous seven days of interactive Hindsight conversations
in this repository through the shared `repo-skill-evals discover` command.
The LCARS Work report exposes counts, topic labels and opaque candidate IDs.
Recover a private draft locally with `repo-skill-evals discover --days 30 --out
drafts.json` in the same repository. Review and sanitize each draft before
proposing a regression test. The job never edits suites or promotes candidates.
