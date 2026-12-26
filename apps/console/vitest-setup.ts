import { afterAll, beforeEach, vi } from 'vitest';

import {
  installTimerTracking,
  sweepArmedTimers,
} from './src/test-support/timer-hygiene';

// VM contexts reuse a worker's process.env. Restore direct writes and
// deletions as well as vi.stubEnv changes before the next file loads.
const originalEnv = { ...process.env };
afterAll(() => {
  vi.unstubAllEnvs();
  for (const key of Object.keys(process.env)) {
    if (!Object.hasOwn(originalEnv, key)) delete process.env[key];
  }
  Object.assign(process.env, originalEnv);
});

// Route fixtures use a healthy, empty policy store. Policy persistence tests
// exercise the real reader against a controlled Firestore dependency.
vi.mock('./src/lib/review-policy', async (importOriginal) => {
  const policy =
    await importOriginal<typeof import('./src/lib/review-policy')>();
  return {
    ...policy,
    readEffectiveReviewPolicy: vi.fn(async () => policy.initialReviewPolicy()),
  };
});

vi.mock('./src/lib/agent-dispatch', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./src/lib/agent-dispatch')>()),
  readAgentDispatchSetting: vi.fn(async () => ({
    off: [],
    onSince: {},
    revision: 0,
    updatedAt: null,
    updatedBy: null,
  })),
}));

// The real plugin spaces GitHub writes 1 to 3 seconds apart, which made a few
// server test files spend minutes asleep. Tests of the client's own throttle
// options replace this mock with one that captures them.
vi.mock('@octokit/plugin-throttling', () => ({ throttling: () => ({}) }));

// Keep the real retry decisions and counts, but back off in milliseconds:
// a read that keeps failing otherwise sleeps 1 s and then 4 s per call.
vi.mock('@octokit/plugin-retry', async (importOriginal) => {
  const { retry } =
    await importOriginal<typeof import('@octokit/plugin-retry')>();
  const fastRetry: typeof retry = (octokit, options) =>
    retry(octokit, {
      ...options,
      retry: { ...options.retry, retryAfterBaseValue: 1 },
    });
  return { retry: fastRetry };
});

const TEST_HOME_REPOSITORY = 'jlapenna/agent-lcars';
const TEST_WATCHED_REPOS = JSON.stringify([
  { owner: 'jlapenna', name: 'agent-lcars' },
]);

// Repository identity is intentionally explicit in every deployed runtime.
// Supply the same complete configuration to each unit test; individual tests
// can still delete or replace a variable to assert malformed-config failures.
//
// The four values below back apps/console/src/lib/deployment.ts's
// `required()` deployment-identity accessors (#1731: no jlapenna-shaped
// fallback in source any more) -- every test that reaches one of them
// (directly, or transitively, e.g. e2e-github-fixtures.ts's module-scope
// `maintainerLogin()` call) needs a value here, since production no longer
// supplies one for free.
function applyIdentityDefaults() {
  process.env['AGENT_LCARS_CONTROL_PLANE_REPOSITORY'] ??= TEST_HOME_REPOSITORY;
  process.env['AGENT_LCARS_CONTROL_PLANE_REPOSITORIES'] ??=
    TEST_HOME_REPOSITORY;
  process.env['AGENT_LCARS_WATCHED_REPOS'] ??= TEST_WATCHED_REPOS;
  process.env['AGENT_LCARS_ADMIN_GITHUB_LOGIN'] ??= 'jlapenna';
  process.env['AGENT_LCARS_CONSOLE_URL'] ??= 'https://lcars.jlapenna.net';
  process.env['AGENT_LCARS_ARTIFACT_SHARE_BASE_URL'] ??=
    'https://share.lan.jlapenna.net';
  process.env['AGENT_LCARS_CODEX_CENTRAL_AUTH_OBJECT'] ??=
    'jlapenna/agent-lcars/auth.json';
}

// Applied once, unconditionally, at module load -- setupFiles run before the
// test file itself is imported, so this is what covers a `required()` read
// at the test file's own module scope (e2e-github-fixtures.ts's
// `maintainerLogin()`); a `beforeEach` alone would run too late for that.
applyIdentityDefaults();

beforeEach(applyIdentityDefaults);

// A timer left armed when this file's jsdom is torn down fires into a dead
// environment and fails the whole run (#1871). Install the tracking at
// module load -- before the test file is imported, so nothing it arms at
// module scope is missed -- and sweep once the file is done.
installTimerTracking();
afterAll(sweepArmedTimers);
