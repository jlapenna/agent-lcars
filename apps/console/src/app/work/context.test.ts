import { describe, expect, it, vi } from 'vitest';

const { authenticate } = vi.hoisted(() => ({
  authenticate: vi.fn(async () => ({ scopes: new Set(['work.operator']) })),
}));
vi.mock('react', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react')>()),
  // Stand in for React's per-request memo, as one server request would see it.
  cache: <A extends unknown[], R>(fn: (...args: A) => R) => {
    let hit: { value: R } | undefined;
    return (...args: A) => (hit ??= { value: fn(...args) }).value;
  },
}));
vi.mock('@/auth', () => ({ auth: vi.fn() }));
vi.mock('@/lib/anchor-sessions', () => ({ anchorSessionReads: {} }));
vi.mock('@/lib/deployment', () => ({ controlPlaneRepository: vi.fn() }));
vi.mock('@/lib/github-actions-oidc', () => ({
  verifySessionExpiryOidcToken: vi.fn(),
}));
vi.mock('@/lib/orchestrator-runtime', () => ({
  createOrchestratorRuntime: vi.fn(() => ({})),
  createScheduleStore: vi.fn(() => ({})),
}));
vi.mock('@/lib/work-auth', () => ({
  authenticateWorkRequest: authenticate,
  googleIdTokenVerifier: vi.fn(),
}));
vi.mock('@/lib/work-grants', () => ({ workGrants: vi.fn() }));
vi.mock('@/lib/work-sessions', () => ({
  sessionDocsForRuns: vi.fn(),
  sessionForResume: vi.fn(),
  sessionsForRuns: vi.fn(),
}));

import { context } from './context';

describe('work context', () => {
  it('authenticates once per request however many reads ask', async () => {
    const [a, b, c] = await Promise.all([context(), context(), context()]);
    expect(a).toBe(b);
    expect(b).toBe(c);
    expect(authenticate).toHaveBeenCalledTimes(1);
  });
});
