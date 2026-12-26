# E2E reliability policy

The console E2E suite is a merge-safety tool. Its pass/fail contract should be
limited to behavior a user depends on: navigation, visible state, interactions,
and responsive layout. Screenshots, traces, and reports remain valuable failure
diagnostics, but broad pixel equality is not a reliable proxy for those
contracts.

## The contract we keep

Agent LCARS uses semantic assertions for merge-critical E2E coverage:

- assert the accessible role, label, text, URL, enabled state, or data state
  that represents the user outcome;
- assert responsive contracts directly, such as absence of horizontal
  overflow, usable controls, and the intended mobile navigation at the
  supported 320 px and 390 px widths;
- wait for the resolved application state, not a loading fallback that may
  briefly coexist with streamed content;
- capture screenshots, traces, and the HTML report on failure rather than
  committing screenshot goldens;
- run the real E2E task without replaying its result from Nx cache.

Pixel comparison is appropriate only for a small, explicitly curated visual
contract whose inputs are deterministic and whose reviewer can explain what
regression it catches that semantic assertions cannot. Such a test must freeze
time and data, eliminate or mask volatile regions, run in a pinned rendering
environment, and have an intentional review path for baseline changes. It must
not become the default assertion for an entire page.

An E2E failure falls into one of four classes:

1. **Product regression:** a user-observable behavior is broken. E2E should
   fail and block delivery.
2. **Test-contract failure:** the assertion covers incidental output, such as
   a relative-time label, font rasterization, an intentional style change, or a
   transitional streaming state.
3. **Harness failure:** checkout, Git LFS, cache lifetime, environment setup,
   emulator startup, or another prerequisite fails before the product is
   exercised.
4. **Gate-policy failure:** the E2E workflow is red but branch policy does not
   require it, so the change can merge despite the apparent safety signal.

Do not treat every class as "refresh the baselines". A baseline refresh can be
correct only after a human has confirmed that the rendered change is
intentional and the assertion itself is worth preserving.

## Harness rules

- CI has the required E2E check. It selects affected console and harness
  changes and runs the hermetic suite. Any local E2E run is optional; do not
  make it a delivery prerequisite.
- Selected CI runs partition whole spec files across four isolated jobs.
  Each runs a single browser worker against its own server and emulators.
  Give the jobs about equal test time: group by measured duration, not spec
  count, and include every unassigned spec in the remaining partition. All four must pass, even on drafts.
  Preserve diagnostics per partition. Compare wall time from the first job
  start through the last finish, never the mean of the four job durations.
  Local runs without a filter still execute the full suite.
- When local reproduction is useful, use
  `./tools/nx run @agent-lcars/console-e2e:e2e-local` so the documented
  credential-free environment is created consistently.
- Give each host-direct run a run-scoped Nx L1 cache. Another worktree must not
  be able to delete build output while the suite is using it.
- Keep affected-project selection conservative. If detection cannot prove that
  E2E is unaffected, run the suite instead of silently skipping it.
- On persistent runners, migrations that repair checkout prerequisites must run
  before `actions/checkout`. Guard cleanup by the exact stale hook content; do
  not remove unrelated hooks.
- Selectors must identify stable, resolved UI state. Do not solve streaming
  races with arbitrary sleeps.
- If E2E is expected to protect merges, its aggregate check must be required by
  branch policy.
- The browser suite runs on pull requests, where `E2E` is required, and on
  manual dispatch. It does not run again on `main` after a merge: nothing
  consumed that result (console delivery waits only for `Verify`, and no alert
  read it), and in the eight days to 2026-12-25 its 216 browser jobs on `main`
  used 26 runner-hours on the shared fleet without one failure.

Agent LCARS currently requires `E2E` and `Verify`, declared in Homelab's
[`terraform/github_rulesets.tf`](https://github.com/jlapenna/homelab/blob/main/terraform/github_rulesets.tf). A change
there is a reviewed Homelab pull request, applied by Homelab's deploy.

## Hidden journey verdicts

For the proposed [trial](testing-policy.md#hidden-console-journey-trial),
extend the selected `interactions` partition of Console browser CI after its
ordinary tests. Reuse its hermetic build of the PR merge revision, single
browser worker budget, local GitHub fixture and reset `demo-no-project`
emulators under the [private boundary](e2e-security-boundary.md#private-journeys).
Allow at most three minutes within the existing job timeout. No additional
shard, larger runner, live credentials, production traffic or wider selection.

The required `E2E` aggregate must check the trusted controller's verdict
independently of PR output. For registered trial branches, require an authenticated lookup
even on an unaffected result. Only a confirmed nonparticipant may take the
ordinary skip path. An enrolled PR that no longer selects browsers stays
blocked as unavailable. Bind it to enrollment, suite version, PR head,
tested merge SHA and workflow attempt. Preserve ordinary partition results
separately for comparison. Require all ordinary checks and every active
journey to pass on that revision. A new head invalidates prior evidence.
A partial retry without matching evidence requires a full matrix rerun.
Draft results must already include this gate because readying an unchanged
head does not rerun CI. An approval cannot override a failed check.

| Observation                                          | Action                                                                                                                                                                                                     |
| ---------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| User expectation fails                               | Fail E2E. After comparison send the confirmed symptom for correction and rerun the frozen suite on the new head.                                                                                           |
| Disputed or wrong expectation                        | Keep blocked for maintainer adjudication against the issue. Record a false alarm and version the corrected expectation with a reason. Rerun independently on the same head. Never silently drop a failure. |
| Missing, stale, skipped, timed out or broken harness | Record unavailable and fail the gate. Retry once on the same revision for infrastructure failure. Never request a product fix for missing evidence.                                                        |

Allow **two correction rounds and four total browser evaluations per PR**,
including the initial run, retries, replacements and interrupted starts.
Reserve a run atomically before execution. Apply any tighter Work limits.
At exhaustion hold for the maintainer to withdraw the trial explicitly or
close the PR. No automatic waiver. Require working trusted verdict delivery
and enabled browser CI before activation. Withdraw the trial before an
emergency E2E pause. A skipped check never supplies trial evidence.

## Browser prerequisites for local diagnostics

The generic direct-worker/JIT image
([Dockerfile](../apps/runner-autoscaler/runner-image/Dockerfile)) bakes
Chromium's OS libraries (`playwright install-deps chromium`) and the Chromium
headless shell (`playwright install chromium --only-shell`, gated by
`browser-smoke.mjs`) for repository performance jobs, while keeping the worker
non-root with no privilege escalation. It does **not** supply the full
console-E2E sandbox (full Chromium browser build, Firebase emulators, and
matched Playwright version). Do not use sudo, host installs, temporary library
extraction, runtime package downloads, or weaker container privileges to make
an optional console-E2E journey run in that worker.

The supported prepared environment is the published pinned
[E2E sandbox](../tools/e2e/Dockerfile), with matching Chromium and its system
libraries. The dedicated `agent-lcars-e2e` runner derives from that sandbox; CI
checks its installed browser by launching it and handles version drift in its
own setup lane. On a separately prepared Docker host, use
`E2E_GREP='@smoke' ./tools/e2e-docker.sh @agent-lcars/console-e2e` to consume
the published sandbox. This needs a working Docker engine and the existing
registry access; the direct worker has neither a local engine nor a host
socket. It is not a Docker-in-Docker workaround. Follow that wrapper's
checkout/dependency warning before using it.

On a host whose owner has already provisioned matching browsers and libraries,
use `E2E_GREP='@smoke' ./tools/e2e-local.sh`. Set `PLAYWRIGHT_BROWSERS_PATH`
to its prepared cache if it is outside the normal Playwright cache. The
existing `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH` override selects an explicitly
prepared executable; an unavailable override fails rather than silently
choosing another browser. Both controls cross the hermetic boundary without
forwarding library-loader overrides or ambient credentials.

Before a build, port cleanup, or emulator startup, `e2e-local.sh` now launches
and closes Chromium under the suite's exact hermetic environment. Discovery
is bounded to 45 seconds (launch to 30). It prints the installed Playwright
version, expected Chromium version/revision from that dependency's browser
manifest, and the actual launched version when available. A failure prints a
fixed category or bounded missing-library name, never a raw launch log or
environment dump. It performs no prerequisite installation. A failure means
zero browser assertions ran, not a product failure; push ready source and let
the required CI E2E lane run. Local diagnostics remain optional.

Expanding the generic worker image's browser stack beyond the headless shell
(for example to bundle Firebase emulators or full console-E2E dependencies)
requires a separate reviewed image contract, with independent live-contract
review, publication, and adoption evidence. A source merge alone cannot
establish active-image adoption or authorize a fleet rollout.

## Triage a failure

1. Find the first failing stage. A checkout or setup failure is a harness
   incident, not a failed browser assertion.
2. Classify the failure using the four classes above before changing code or
   artifacts.
3. For a browser failure, inspect the Playwright report, trace, screenshot, and
   error context together.
4. When local reproduction will speed diagnosis, use `E2E_GREP` for the
   smallest stable test. Push the fix once the proportional local checks pass;
   CI owns the complete required E2E run.
5. Fix the product contract or harness cause. Never regenerate a baseline only
   to turn the check green.

The harness emits a dependency-named `::error::` when an emulator or its port
fails, and diagnostics upload is non-gating because it does not change the
browser result ([#2096](https://github.com/jlapenna/agent-lcars/issues/2096)).

## Review checklist

For every E2E change, reviewers should be able to answer:

- What user-observable contract does this assertion protect?
- Can time, seeded data, rendering, motion, or streaming make it vary?
- Does a semantic assertion express the contract more directly?
- Will failure artifacts make the problem diagnosable without a committed
  golden image?
- Does the affected-project logic run the test for every relevant source and
  workflow change?
- Does CI exercise the same setup path that developers are told to use?
- Can the required merge check actually see and enforce the result?

See [E2E security boundary](e2e-security-boundary.md) for environment isolation
and [the contributor verification guide](../.agents/skills/agent-lcars-dev/references/verify.md#console-e2e)
for commands.
