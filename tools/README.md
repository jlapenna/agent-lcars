# Repository tools

Scripts CI and operators invoke directly (`pnpm exec tsx tools/<name>.mts`,
`node tools/<name>.mjs`). No Nx project builds, typechecks or lints this
directory — root `eslint.config.mjs` ignores `tools/**/*` — so nothing here
catches a tool that cannot start. `tools/contract-tests/operator-tool-startup.test.ts`
is the guard: it runs each operator tool's documented invocation and requires the
tool's own usage error.

## Import rule for a `.mts` tool

Import the module that declares a symbol, not a workspace barrel
(`@agent-lcars/telemetry`). Nothing from the repository root down declares
`"type": "module"`, so `tsx` loads workspace `.ts` sources as CommonJS and Node
then exposes only the names it detects statically: a name that reaches a barrel
through `export *` alone is absent, and the tool fails at import. Named imports
from the declaring file are unaffected. This is #3696; the contract test above
fails with that signature if an import is "cleaned" back to an alias.

Self-contained `.mjs` tools called from workflows have no workspace imports and
are not affected.
