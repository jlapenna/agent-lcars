# Verify — Definition of Done

The full gate, which `.github/workflows/ci.yml` runs across its `validation`,
`verify-full`, `verify-full-console` and `verify-integration` jobs. The
required `Verify` check passes only when they do:

```bash
pnpm check:dependencies    # lockfile / workspace-mandate integrity
pnpm format:check          # prettier, nx format:check --all
pnpm lint                  # nx run-many -t lint --all
pnpm lint:circular          # madge circular-dependency check
./tools/nx run-many -t test typecheck build test-race --all
```

The composite `pnpm verify` runs formatting, lint, circular-dependency checks,
tests, typecheck, and build. It does not include `check:dependencies`,
`test-race`, or the workflow's Terraform/tooling checks; do not call it the
complete CI gate. Consult `.github/workflows/ci.yml` for those additional
boundaries and use CI delegation below.

## CI delegation

For a failed or stalled publication, use
[delivery-recovery.md](delivery-recovery.md) to distinguish transport, hook and
ambiguous-response failures before retrying. A transport error does not waive
any verification gate below.

Don't run the full gate above locally before every push — see "Push early"
in [SKILL.md](../SKILL.md#hard-guardrails). The pre-push hook runs the fast
slice (`format:check`, affected `lint`/`typecheck`); the whole-tree `test`
and `build` targets — the two steps that scan/compile the whole affected set
and take the longest — are deliberately left out, because CI's `Verify` job
re-runs them anyway the moment you push, on its own runner rather than your
workstation. The gate still runs exactly once as far as the merge
requirement is concerned; running it a second time locally first only adds
a serialized wait in front of a check that was going to happen regardless.

That fast slice is the entire local gate for every push. The hook used to
build and probe the Console bundle too; on a workstation shared by several
agents that build was the slowest part of a push and competed for memory. CI's
Console job owns that check now: the production `next build` through
`@agent-lcars/console:bundle`, then `tools/console-standalone-smoke.sh`, which
boots a copy of the standalone bundle from outside the repository, loads every
external its server chunks traced, and expects HTTP 401 from the webhook route.

After a change to a server/client boundary, a `'use client'` module or a
server-only dependency, you can find a break before CI does:

```bash
./tools/nx run @agent-lcars/console:bundle && ./tools/console-standalone-smoke.sh
```

`LCARS_CONSOLE_BUILD_CPUS`
([apps/console/build-workers.cjs](../../../../apps/console/build-workers.cjs))
sets that build's worker concurrency.

Run the full local gate only when you have a specific reason not to trust
CI's answer for it — e.g. iterating on a change to the Nx config or task
graph itself, where you want to see the affected-project computation
directly. Otherwise: fast layer locally, push, let CI's `Verify` job carry
the rest.

## Local verification and k3s CI scope

The shared job-sizing rules apply **only to CI jobs running through k3s**.
Interactive local setup, builds, tests, hooks, browser verification and
OpenDesign do not require a resource profile, host/cluster capacity audit,
supervisor, or storage quota. Run them through the normal repository workflow;
do not move local work into Kubernetes merely to satisfy those CI rules.

For CI dispatched through k3s, use the supported lane and complete-operation
budget in Homelab's `docs/k3s.md`. Retain requests equal to limits, CPU/memory
enforcement, and ephemeral-storage requests/limits with kubelet accounting and
eviction. Do not add a synchronous filesystem-quota requirement. Deployment
and image-publisher operations retain their separate owning workflows.

Normal local verification still includes the affected lint/typecheck gate
described in [CI delegation](#ci-delegation). Keep hooks, cache isolation and source
ownership checks intact. Preserve actual command failures; do not label a
stopped build or a successful setup as a passing verification gate.

To re-run Console tests as evidence at a reviewed SHA, follow
[frozen-console-tests.md](frozen-console-tests.md).

### Local toolchain and cache diagnostics

Use the checkout's supported Node and pnpm versions and normal worktree setup.
If explicitly using a supervisor, pass its working directory and toolchain
PATH through its environment controls; a login-shell lookup does not prove
what its child resolves. Preserve the child's actual exit status.

For `ERR_SWC_NATIVE_CACHE`, inspect the nested loader error before reinstalling.
A group-writable ancestor can invalidate an otherwise private cache. Use the
supported `SWC_NATIVE_BINDING_CACHE` override with a user-owned mode-0700
location under trusted, writable, executable ancestors when needed. Preserve
SDK integrity checks, the existing `HOME`, Nx cache setup and normal hooks;
do not change shared permissions or disable plugins to repair a local cache.

Agents on one workstation share a memory limit, so `tools/nx` lets one heavy
command (build, test, typecheck, lint, e2e) run at a time, or two when at least
4 GiB is free, and divides workers sized to the free memory between the targets
that run at once. It counts the limit on the
user's cgroup, which can be full while `free` still shows gigabytes. A waiting
command says so on stderr and runs anyway after `NX_LOCK_WAIT_SECONDS` (900).
Do not wrap `tools/nx` in your own `flock`. `VITEST_MAX_WORKERS` and
`NX_PARALLEL` override the worker counts, and CI skips all of this. A direct
`npx vitest` or `tsc` takes no slot; use the Nx target for a whole suite.

To check one runner scenario, use
`bash apps/runner-autoscaler/runner-image/direct-runner.test.sh --only <scenario>`
(`--list` prints the names) instead of a cut-down copy of the file.

A timeout alone does not prove a source defect or CPU throttling. Record the
command, source revision and actual failure, diagnose the cause, and use the
required CI checks for supported-runner evidence. Do not relax assertions or
raise timeouts just to turn a failure green.

## Console e2e

`pnpm verify` does **not** run the console E2E suite locally. CI has the
required E2E check: it selects affected console and harness changes and runs
the hermetic suite. Local E2E is optional diagnostic evidence for reproducing
or iterating on a browser failure; it is not required before pushing or part
of deliverable proof.

When a local reproduction is useful, use the same hermetic entrypoint as CI:

```bash
./tools/nx run @agent-lcars/console-e2e:e2e-local
```

### RSC client/server boundary traps

`apps/console` is a Next.js App Router app: scoped vitest + typecheck are
structurally blind to bugs at the server/client component boundary. Four
distinct traps shipped past both in one night (retro #521) and were only
caught by the hermetic e2e suite or CI's prerender step, each with a
multi-minute feedback loop:

1. **Component-as-prop across the boundary.** Passing a component
   reference as a prop from a server component into a client component's
   polymorphic prop (e.g. Mantine's `component={SomeComponent}`) fails at
   render with "Functions cannot be passed directly to Client Components."
2. **A `'use client'` module value-importing a server-deps module.**
   Drags Node-only dependencies (firebase-admin, google-auth-library, ...)
   into the browser bundle and fails the build with dozens of Turbopack
   resolve errors (the #59 failure mode). `import type` is always safe.
   Reusable Console modules that touch secrets, data stores, or Node-only
   dependencies start with `import 'server-only';`. That framework-native
   marker is the authoritative transitive build guard. The
   `fleet/no-server-only-imports-in-client` rule from
   `@jlapenna/repo-tools/eslint` derives its package and local-module coverage
   from Nx `platform:server` tags plus the actual
   `server-only`/`assertNotBrowser()` markers, and catches direct imports in
   the editor without a second hand-maintained denylist.
3. **Server code calling a function exported from a client module.**
   Fails at runtime with "Attempted to call X() from the server."
4. **Cross-page `next/link` transitions retaining hidden controls** (#503).
   Next.js Cache Components preserves prior routes in hidden Activity trees;
   that is expected behavior, not two visible pages. DOM/label queries can
   match cached controls and fail strictness (#2239). Assert the destination
   URL and resolved UI, and use exact accessible-role queries or explicit
   visibility filtering. A real browser observes this boundary; unit and
   type checks do not. See [Next's testing guidance](https://nextjs.org/docs/app/guides/preserving-ui-state#testing).

None of these are reliably caught by unit tests or typecheck (#537). Treat
any change that adds/removes a `'use client'` directive, moves a component
across the server/client line, or touches `apps/console/src/app`'s
navigation/layout as boundary-adjacent. CI will run the browser gate for that
change; run `console-e2e:e2e-local` (above) locally only when debugging or
reproducing a boundary failure.

Use `'use server'` only for exported Server Functions/Actions; it is not a
general replacement for `server-only`. Vitest aliases `server-only` to a
shared no-op fixture so plain Node/Vite unit tests can import server modules;
the production Next build does not use that alias and still fails if a marked
module enters the client graph.

CI's Console job also smoke-tests the production bundle: it builds
`@agent-lcars/console:bundle`, then `tools/console-standalone-smoke.sh` boots
an isolated copy, loads every external its server chunks traced, and probes
the webhook route for HTTP 401. It catches class 1 and prerenderable cases of
class 3, and the isolated boot also catches a dependency the build traced but
did not execute. Run both locally when you want that answer before CI (see
[CI delegation](#ci-delegation)). It is not a substitute for the E2E gate: a
build can't see anything that only breaks at request time on a
non-prerendered route or in a real browser (class 4 stays browser-e2e-only).
Local E2E remains available for focused diagnosis, but is not required to
deliver the change.

Run it through `./tools/e2e-local.sh`, the entrypoint CI uses. It supplies the
hermetic environment from `tools/e2e/ci.env`. The suite's target is
`cache: false`, so a green result is never replayed. Use
`:e2e-docker` when reproducing a browser/runtime-specific CI failure in the
pinned runner environment. Screenshots are retained as failure diagnostics;
they are not committed pixel-equality gates. The repository-wide contract and
failure-triage checklist live in
[`docs/e2e-reliability.md`](../../../../docs/e2e-reliability.md).

To scope a run, set `E2E_GREP`; the script refuses trailing arguments:

```bash
E2E_GREP='@smoke' ./tools/e2e-local.sh
```
