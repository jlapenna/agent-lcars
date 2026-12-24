# Session plans and proofs

LCARS surfaces structured execution plans and verification/review proofs directly
on agent sessions so operators can track progress in flight and after a run
without reading raw transcripts.

## Supported plan formats

| Format slug        | Source                                                                                                                                              |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `egm-lite`         | EGM-Lite checklist (`egm_lite_checklist.md`) with GFM checkboxes, assumption tags (`[⚠️ UNVERIFIED]`, `[⏳ ACK]`), and `**Spec Review Status:**`    |
| `egm-classic`      | EGM single-file design doc (`docs/designs/<feature>.md` with `*Drafted with EGM*` or `## Detailed Implementation Plan`) and `### Verification Plan` |
| `egm-openspec`     | OpenSpec change bundle (`openspec/changes/<slug>/tasks.md`, with companion `proposal.md`, `design.md`, and `specs/*/spec.md`)                       |
| `claude-plan`      | Claude Code native plan files (`~/.claude/plans/*.md`) or transcript `TodoWrite` / `TaskCreate`+`TaskUpdate` tool calls                             |
| `codex-plan`       | Codex transcript `update_plan` tool calls or `~/.codex/plans/*.md`                                                                                  |
| `antigravity-plan` | Antigravity transcript `update_steps` tool calls or `implementation_plan.md` / `task.md`                                                            |
| `opencode-plan`    | OpenCode transcript `todowrite` tool calls                                                                                                          |
| `superpowers-plan` | Superpowers implementation plans (`docs/superpowers/plans/*.md`)                                                                                    |
| `markdown-plan`    | Generic repository plan files (`PLAN.md`, `TODO.md`, `docs/plans/*.md`) containing GFM task checkboxes or numbered step sections                    |

### EGM proofs and review gates

When a session uses EGM (or a plan with explicit verification/proof artifacts),
LCARS extracts bounded proof records (`SessionPlanProof`) alongside steps:

- **Spec / Goldfish / Diff review reports**: `goldfish_review_report.md`,
  `critic_report.md`, `implementation_readiness_report.md`, `*_report.md`
  written or referenced alongside the plan, plus inline `**Spec Review Status:**`
  markers (for example `[✅ LGTM]`).
- **Verification plans and proof files**: `### Verification Plan` /
  `## Verification` / `## Proof` sections inside the plan, or companion
  `proof.md` / `*_proof.md` files.
- **Drift reports**: `{YYYY-MM-DD}_DRIFT_REPORT.md`.

## Bounded `SessionPlan` contract

`SessionPlan` lives on `SessionSummary` and `SessionDoc`
(`libs/telemetry/src/lib/session-plan.ts`, re-exported from
`@agent-lcars/telemetry`). It preserves the telemetry zero-prose boundary: only
bounded structural metadata, short step titles, statuses, and proof verdicts
are persisted to Firestore—never raw Markdown bodies, message text, or absolute
workstation home paths.

| Field             | Bound / Type                                                                                      |
| ----------------- | ------------------------------------------------------------------------------------------------- |
| `format`          | One of `SESSION_PLAN_FORMATS` above                                                               |
| `title`           | Optional single-line string, max 160 chars                                                        |
| `sourcePath`      | Optional repo-relative path or basename, max 200 chars (never an absolute host path)              |
| `totalSteps`      | Non-negative integer (total parsed steps before truncation)                                       |
| `completedSteps`  | Non-negative integer                                                                              |
| `inProgressSteps` | Non-negative integer                                                                              |
| `failedSteps`     | Non-negative integer                                                                              |
| `skippedSteps`    | Non-negative integer                                                                              |
| `steps`           | Up to 50 `SessionPlanStep` items (`title` <= 160 chars, `status`, optional `section` <= 80 chars) |
| `truncated`       | Optional `true` when `totalSteps > 50`                                                            |
| `proofs`          | Optional array of up to 10 `SessionPlanProof` items (`label`, `kind`, `status`, `path`, `detail`) |
| `updatedAt`       | Optional ISO-8601 timestamp                                                                       |

`parseSessionPlan` validates every field defensively on read and write so
malformed or legacy documents never break Console rendering.

## Detection and precedence

Plan extraction runs in two fail-soft stages:

1. **Transcript adapters (`libs/telemetry`)**: Each adapter extracts native
   plan tool calls (`TodoWrite`, `TaskCreate`/`TaskUpdate`, `update_plan`,
   `update_steps`, `todowrite`), inline Markdown plan content written via file
   tools, and referenced plan/proof file paths.
2. **Host hook and runner finalize (`apps/telemetry-watcher`)**: When a
   workspace `cwd` is available, the hook client and runner finalize inspect
   plan and proof files referenced by the session (plus well-known workspace
   EGM/plan files such as `egm_lite_checklist.md`,
   `openspec/changes/<slug>/tasks.md`, and `PLAN.md`), reading at most 256 KiB
   per file.

When both a file-backed EGM/OpenSpec plan and a harness tool checklist are
present in the same session:

- A file-backed EGM or OpenSpec plan with parsed steps takes precedence as the
  session's primary plan (carrying its proofs).
- If a file-backed EGM design doc has no step checkboxes of its own and the
  agent tracks live execution via native plan tool calls, the live step list is
  kept while preserving the EGM format label, `sourcePath`, and proofs.
- Proofs sharing a kind, label and path keep the latest report. Proofs from
  files and companion reports take the 10 slots before those already on the
  tool or existing plan.
- When a lifecycle-only hook event arrives without a new summary, any existing
  `plan` on the stored `SessionDoc` is preserved.

## Console presentation

- **Session detail (`/sessions/<id>`)**: Renders an `OpsPanel` titled `Plan`
  between the `Session` summary panel and the `Transcript` panel whenever
  `doc.plan` is present. It displays the format badge, progress counter
  (`completed/total`), flat LCARS progress bar (radius 0, route accent fill,
  WCAG AA contrast), plan title and `sourcePath`, proofs/review gates strip
  using `StateMark`, and the step list grouped by section.
- **Session lists and previews (`SessionRow`)**: Displays a compact progress
  indicator (format label and `completed/total`) on `table`, `card`, and
  `preview` forms when `plan` is present, without duplicating the full step
  list.

## Workflow drill-down

After workflow access checks, only admins receive session data. Derive run
keys from the workflow results, never URL parameters. Within each run, prefer
the most recently active root even when it has no plan. Expose bounded plan
fields, session identity and activity, and same-run delegation only. Proof
paths are text. Missing telemetry, no recorded plan and pending gates are
different states. All supported formats use the session plan presentation.

Compare recorded steps and proof statuses across adjacent attempts or across
successive observations of one session while the inspector is open. These
are snapshots, not a persistent event log. Truncated lists cannot establish
that an omitted step was removed.
