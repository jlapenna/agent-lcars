# Frozen Console test reviews

Use a separate, normally installed Git worktree at the exact reviewed commit
for immutable Console test evidence. A relocated `git archive` with
`node_modules` symlinked to another checkout is not an equivalent harness:
shared setup can resolve outside the archive root and fail collection with a
literal Vite `/@fs/` module identifier even when the underlying file exists.
That failure executes zero tests; it is not evidence of a missing dependency
or a failing HTTP contract. Do not repair it by disabling setup, copying shared
helpers or inventing another Vitest configuration.

1. Record the full reviewed SHA and check live ownership. Follow the
   [worktree guardrails](../SKILL.md#hard-guardrails) to create an exclusively
   owned review worktree and unique local branch at that SHA. Keep application
   changes in their separate feature worktree; do not switch or reinstall
   another owner's checkout.
2. Install the reviewed revision's frozen lockfile without running its
   lifecycle scripts:

   ```bash
   pnpm install --frozen-lockfile --ignore-scripts
   bash tools/setup-nx-native-file-cache.sh
   ```

   If using `env -i`, preserve the existing user `HOME` or pass an explicit
   owned `XDG_CACHE_HOME` on the budgeted filesystem to cache setup and the
   selected commands. Use the supported
   [cache setup](../../../../tools/setup-nx-native-file-cache.sh) and
   [cache helper](../../../../tools/nx-native-file-cache.sh); these own cache
   selection, validation and the install receipt. Do not repurpose `HOME`,
   copy their logic, disable setup guards or set `CI` merely to bypass cache
   readiness. Confirm setup actually exits 0 and the selected cache artifacts
   are available before running tests. If setup fails, stop and retain its
   true exit/log as zero executed tests; a completed install does not prove
   the isolated environment is ready. Keep the corrected environment's receipt
   separate, and reuse an already successful frozen install when unchanged.

   Do not run `setup-worktree.sh`, `setup-git-hooks.sh` or the workspace
   `prepare` script from the frozen review. Git stores the Husky bootstrap
   and hook path in the shared common directory; an older reviewed installer
   can replace that policy for every active sibling worktree. Record the
   configured hook path and shared bootstrap hashes before and after the
   install and require them to remain unchanged. Existing commit/push hooks
   stay enabled; author feature worktrees still use normal worktree setup.
   Retain the normal project config and shared test setup. If an ignored
   dependency build script is required by the selected tests, treat that as
   an explicit setup gate rather than running the reviewed workspace lifecycle
   or changing shared hooks.

3. Bind evidence to source before and after testing: require `git rev-parse
HEAD` to equal the reviewed SHA and `git diff --exit-code <reviewed-sha> --
.` to pass. Inspect untracked files; record hashes and the explicit scope
   of any independent test overlays separately from unchanged production,
   owning tests, setup, configuration and lockfile bytes.
4. Run the selected owning tests directly, without an Nx result-cache replay.
   From the review worktree root, for example:

   ```bash
   pnpm exec vitest run --config apps/console/vitest.config.mts \
     src/lib/runs-router.test.ts --maxWorkers=1 --no-passWithNoTests
   ```

   Select the actual file needed for the review. Retain the command, cwd,
   true exit status, complete log and executed test count. Preserve earlier
   zero-test collection failures separately from a successful rerun; do not
   replace their receipt with the new result.

5. When proving a regression boundary, apply a bounded negative mutation only
   in an owned isolated fixture, retain its diff and assertion failure, then
   restore and recheck the frozen source. A setup/collection failure is not a
   successful negative control. A run in an existing owning checkout can be
   additional evidence only when its source is byte-bound to the reviewed
   revision and using it respects that checkout's live ownership.

This procedure establishes scoped test evidence, not browser acceptance,
full PR CI, protected delivery or deployed functionality. Keep deeper
tooling attribution uncertain until traced; a successful supported worktree
does not identify an upstream Vite defect.
