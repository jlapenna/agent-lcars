# @agent-lcars/env

Typed environment-variable access shared by the Console and libraries
(directory `libs/env-vars`, Nx project `@agent-lcars/env`).

- `src/env-vars.ts` declares `EnvVars`, the typed list of variables code may
  read.
- `src/index.ts` re-exports `required()`, `optional()` and `isTrue()` from
  `@jlapenna/fleet-runtime/env`.
- `src/logging-accessors.ts` provides `isOnGoogleCloud()` and
  `forceStructuredLogging()`, which `@agent-lcars/logging` reads.

Add a variable to `EnvVars` before reading it. Deployment values and their
owners are described in
[`docs/deployment-boundary.md`](../../docs/deployment-boundary.md).

Run `./tools/nx test @agent-lcars/env` for the unit tests.
