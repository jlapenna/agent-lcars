# @agent-lcars/util-server

Server-only environment helpers (`src/env.ts`) built on `@agent-lcars/env`:
`getProjectId()` (from `PROJECT_ID` or `GCLOUD_PROJECT`), the Firestore
emulator host helper `getFirestoreEmulatorHost()`, and
`isE2eTesting()` (`E2E_TESTING`). It re-exports `required`, `optional` and
`isOnGoogleCloud`.

Run `./tools/nx test @agent-lcars/util-server` for the unit tests.
