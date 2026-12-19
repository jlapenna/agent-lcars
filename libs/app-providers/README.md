# @agent-lcars/app-providers

Client-side React wrappers the Console's root layout renders once.

- `AppProviders` (`src/lib/app-providers.tsx`) mounts Mantine's
  `MantineProvider`, `Notifications` and `ModalsProvider`. It pins the
  notification z-index just below the modal tier so a toast never covers an
  open dialog's controls (#266).
- `BrowserErrorReporter` (`src/lib/browser-error-reporter.tsx`) installs
  `@agent-lcars/logging/browser`'s global error capture once and forwards
  browser errors to `/api/logs/error`, tagged with the optional GCP `traceId`
  so they join the request log. It renders nothing.

Run `./tools/nx test @agent-lcars/app-providers` for the unit tests.
