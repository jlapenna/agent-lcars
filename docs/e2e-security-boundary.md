# E2E security boundary

Console E2E does not need production credentials. Its GitHub API is a local
fixture, Firebase uses the `demo-no-project` emulators, and every credential-like
value in `tools/e2e/ci.env` is a documented dummy value.

CI has the required E2E check. The local entrypoint below is an optional,
credential-free diagnostic tool; it is not required before delivery. Both
local diagnostics and CI use the same hermetic boundary:

```sh
./tools/e2e-local.sh
```

Scope a host run without leaving the boundary by setting `E2E_GREP`, for
example `E2E_GREP='@smoke' ./tools/e2e-local.sh`.

## Private journeys

For the proposed [trial](testing-policy.md#hidden-console-journey-trial),
only the Console writer, trusted evaluator and adjudicating admin can access
private records. Deny client reads and omit contents from issue and PR text,
Work payloads and APIs, agent memory, session transcripts, telemetry and
support exports. Disable writer prompt and response logging. Delete private
inputs and evidence at decision time, including on early termination.

Use a trusted runner-side controller pinned outside the PR checkout. Console
authorizes a single evaluation for the bound repository, PR, head, tested
merge SHA and workflow attempt through the runner control plane. Keep that
channel outside the job. Deliver only declarative fixture IDs, browser actions
and semantic expectations to the isolated controller in memory. Reject
arbitrary scripts, external URLs and unrecognized operations. Never mount
the plan, controller credentials or result channel into PR processes.

Run the PR app and browser in a fresh loopback-only sandbox with dummy
configuration. Drive the browser over a private pipe from the controller.
The app can observe interactions, so deny egress, shared writable caches,
persistent state and exported app logs during this phase. Destroy the
sandbox before returning control to PR code. Separate ordinary diagnostics
beforehand. No private trace, screenshot, video, stdout, artifact, cache
entry or report may reach CI. Verify isolation and redaction with sentinel
data before enabling. Without isolation the result is unavailable.

Return only a coarse verdict to CI. After independent comparison, remediation
may see the affected surface, expected user outcome and observed symptom
in plain language. Never forward raw exceptions, selectors, steps, fixture
values, assertion text or other journeys, including in review comments.

## Rendered diagnostics

Console E2E uses semantic interaction and layout assertions rather than
committed pixel goldens. Playwright captures a screenshot automatically when a
test fails, and CI uploads it with the trace and HTML report in the
`console-e2e-diagnostics-<run_attempt>` artifact. This preserves rendered evidence without
making real-time labels, font rasterization, or intentional styling changes a
pass/fail contract.

See [E2E reliability policy](e2e-reliability.md) for the failure taxonomy,
baseline decision rule, harness requirements, and review checklist.

Host-direct runs also use a run-scoped Nx L1 cache inside their isolated HOME.
That keeps another worktree's cache reset from deleting terminal-output paths
mid-build; the allowlisted remote-cache capability can still satisfy or store
deterministic build inputs.

The public and internal Nx targets support only the `emulator` execution path.
They retain an explicit `live` tombstone because Nx silently falls back to the
default configuration when a named configuration is absent. The tombstone
exits before entering any test tooling and explains that real Firebase
configuration conflicts with this dummy-only boundary. Any future live
write-path verification must use a separately validated design with explicit
authorization, never the direct `e2e-run` target.

`tools/e2e-local.sh` starts the Nx process with an empty environment, a temporary
`HOME`, the Nx daemon and Nx dotenv auto-loading disabled, and an explicit
allowlist. That list contains the build-time `AUTH_SECRET` dummy value,
Playwright's browser location, the safe suite-selection control (`E2E_GREP`),
the network-boundary control (`E2E_NETWORK_MODE`), and the caller's
conventional Corepack, Firebase emulator and SWC native-addon cache paths.
Keeping `COREPACK_HOME`, `FIREBASE_EMULATORS_PATH` and
`SWC_NATIVE_BINDING_CACHE` at those three derived locations lets already
installed package-manager and emulator distributions work offline, and lets SWC
load its native addon when the temporary `HOME` sits in a tree SWC refuses as a
cache root, without exposing the rest of the caller's home as process
configuration; ambient cache overrides are not trusted.

`E2E_NETWORK_MODE` accepts `host` (the unchanged default) or `loopback`. The
`loopback` mode requires an existing Linux network namespace with only the
loopback interface; it refuses before acquiring the host lock or starting
tooling when that boundary is absent. The preflight receives only `PATH` and
the selected mode in an empty environment, so ambient `NODE_OPTIONS` and
provider credentials cannot configure it. The helper does not create a
namespace or change host networking. Use the supported external
`PrivateNetwork` launch in [the network-isolation guide](inbox-phone-budget.md#hosts-with-unrelated-network-interface-turnover)
to place the app, emulators, and browser in the same namespace.

Playwright's browser cache is also derived from the caller's home using the
platform default (`~/.cache/ms-playwright` on Linux,
`~/Library/Caches/ms-playwright` on macOS, or
`~/AppData/Local/ms-playwright` in Windows Bash environments). An explicit
`PLAYWRIGHT_BROWSERS_PATH` remains the supported escape hatch for custom
installations.

The script deliberately does not load a developer's `.env.e2e` or
`.env.e2e.local`. The public Nx `e2e-local` target uses this entrypoint too; only the
internal `e2e-implementation` target retains the dotenv compatibility
defaults, and it validates both files before loading them. Docker explicitly
points that internal target at the checked-in fixture and an empty
local-override path.

`tools/e2e/validate-env.mjs` rejects verbose `DEBUG` mode and any
credential-shaped key unless both its name and dummy value are explicitly
approved. The sole runtime exception is the paired remote-cache L2 server/
token capability, which this script admits only when both are set to a
complete pair (any server, not a hard-coded one); it can cache deterministic
build artifacts but not the E2E task. It also
rejects dotenv keys outside the checked-in fixture schema, including
process-injection controls such as `NODE_OPTIONS`. The internal implementation
target refuses to run without the isolation marker set by the wrapper or
Docker path. Its build is a separate uncached guard target that validates the
boundary before invoking the console build, so Nx cannot run a dependency
build ahead of the check. The same guard validates `.env` files that Next.js
would auto-load from `apps/console`, closing the file-based path around the
clean process environment. Validation errors name the unsafe key but never
echo its value.
