# Repository tools

Scripts CI and operators invoke directly (`pnpm exec tsx tools/<name>.mts`,
`node tools/<name>.mjs`). No Nx project builds, typechecks or lints this
directory — root `eslint.config.mjs` ignores `tools/**/*`.

## Import rule for a `.mts` tool

Import the module that declares a symbol, not a workspace barrel
(`@agent-lcars/telemetry`). The repository root and most workspace packages
do not declare `"type": "module"` (only `libs/work`, `libs/dispatch-contracts`
and `libs/util-server` do), so `tsx` loads those packages' `.ts` sources as
CommonJS and Node then exposes only the names it detects statically: a name that reaches a barrel
through `export *` alone is absent, and the tool fails at import. Named imports
from the declaring file are unaffected (#3696).

Self-contained `.mjs` tools called from workflows have no workspace imports and
are not affected.
