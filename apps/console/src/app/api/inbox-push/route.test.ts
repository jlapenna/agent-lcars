import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({
  auth: vi.fn(),
  status: vi.fn(),
  release: vi.fn(),
  receive: vi.fn(),
  dismiss: vi.fn(),
  pushSnapshot: vi.fn(),
  warn: vi.fn(),
}));
vi.mock('@agent-lcars/logging', () => ({ logger: { warn: mocks.warn } }));
vi.mock('../../../auth', () => ({ auth: mocks.auth }));
vi.mock('../../../lib/deployment', () => ({
  isAdminGithubLogin: () => true,
}));
vi.mock('../../../lib/inbox-notifications', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  notificationSnapshotFresh: () => true,
}));
vi.mock('../../../lib/inbox-push', () => ({
  getInboxPushStore: () => ({
    status: mocks.status,
    release: mocks.release,
    receive: mocks.receive,
    dismiss: mocks.dismiss,
  }),
  pushSnapshot: mocks.pushSnapshot,
}));
import { POST } from './route';

const decision = { id: 'jlapenna/agent-lcars#2201', generation: 'g1' };
const decisionWithPreview = {
  ...decision,
  title: 'agent-lcars #2201: Rotate key',
  decision: 'Approve rotating the staging key?',
};
// App Hosting forwards to the internal Cloud Run host; browsers send the public one.
const checkIn = (origin?: string, body: object = { attemptAt: 1 }) =>
  POST(
    new Request(
      'https://agent-lcars-611425338852.us-central1.run.app/api/inbox-push',
      {
        method: 'POST',
        headers: origin ? { origin } : {},
        body: JSON.stringify({
          endpoint: 'https://push.example/e',
          ...body,
        }),
      },
    ),
  );

beforeEach(() => {
  vi.stubEnv('AUTH_URL', 'https://lcars.jlapenna.net');
  mocks.auth.mockResolvedValue({
    user: { id: 'viewer', isAdmin: true, login: 'jlapenna' },
  });
  mocks.status.mockResolvedValue(true);
  mocks.pushSnapshot.mockResolvedValue({
    principalId: 'viewer',
    decisions: [decisionWithPreview],
  });
  mocks.receive.mockResolvedValue({
    decisions: [decisionWithPreview],
    refresh: false,
  });
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetAllMocks();
});

describe('worker check-in origin gate', () => {
  it('accepts the public AUTH_URL origin when request.url is the internal host and returns fresh decision previews', async () => {
    const response = await checkIn('https://lcars.jlapenna.net');
    expect(response.status).toBe(200);
    expect((await response.json()).decisions).toEqual([decisionWithPreview]);
  });
  it.each([
    ['a foreign origin', 'https://evil.example'],
    [
      'the internal host as origin',
      'https://agent-lcars-611425338852.us-central1.run.app',
    ],
    ['no origin', undefined],
  ])('rejects %s before reading the session', async (_, origin) => {
    const response = await checkIn(origin);
    expect(response.status).toBe(403);
    expect(response.headers.get('Cache-Control')).toBe('private, no-store');
    expect(mocks.auth).not.toHaveBeenCalled();
  });
});

describe('worker refresh support', () => {
  it.each([
    [{ attemptAt: 1 }, false],
    [{ attemptAt: 1, canRefresh: true }, true],
  ])('passes on what the worker declares: %o', async (body, canRefresh) => {
    await checkIn('https://lcars.jlapenna.net', body);
    expect(mocks.receive).toHaveBeenCalledExactlyOnceWith(
      'viewer',
      'https://push.example/e',
      1,
      expect.objectContaining({ principalId: 'viewer' }),
      canRefresh,
    );
  });
});

describe('worker dismissal report', () => {
  it('records the dismissal without consuming an attempt or reading decisions', async () => {
    const response = await checkIn('https://lcars.jlapenna.net', {
      dismissedAt: 7,
    });
    expect(response.status).toBe(204);
    expect(mocks.dismiss).toHaveBeenCalledExactlyOnceWith(
      'viewer',
      'https://push.example/e',
      7,
    );
    expect(mocks.receive).not.toHaveBeenCalled();
    expect(mocks.pushSnapshot).not.toHaveBeenCalled();
  });
});

describe('worker check-in refusal', () => {
  it.each([
    [
      'attempt superseded or already received',
      () => mocks.receive.mockResolvedValue(undefined),
    ],
    [
      'error',
      () =>
        mocks.receive.mockRejectedValue(new Error('https://push.example/e')),
    ],
  ])('logs "%s" and the age, never the endpoint', async (reason, arrange) => {
    arrange();
    expect((await checkIn('https://lcars.jlapenna.net')).status).toBe(503);
    expect(mocks.warn).toHaveBeenCalledExactlyOnceWith(expect.any(String), {
      reason,
      attemptAgeSeconds: expect.any(Number),
    });
    expect(JSON.stringify(mocks.warn.mock.calls)).not.toContain('push.example');
  });
});

describe('worker check-in deadline', () => {
  it('leaves the attempt unreceived when its reads outlast the deadline', async () => {
    vi.useFakeTimers();
    try {
      mocks.pushSnapshot.mockImplementation(
        () =>
          new Promise((resolve) =>
            setTimeout(() => resolve({ decisions: [] }), 6_000),
          ),
      );
      const response = checkIn('https://lcars.jlapenna.net');
      await vi.advanceTimersByTimeAsync(7_000);
      expect((await response).status).toBe(503);
      expect(mocks.receive).not.toHaveBeenCalled();
      expect(mocks.warn.mock.calls[0][1].reason).toBe('timed out');
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('worker check-in principal', () => {
  it('releases copies of the endpoint held for earlier sign-ins before checking consent', async () => {
    mocks.status.mockResolvedValue(false);
    const response = await checkIn('https://lcars.jlapenna.net');
    expect(response.status).toBe(503);
    expect(mocks.release).toHaveBeenCalledWith(
      'viewer',
      'https://push.example/e',
    );
    expect(mocks.release.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.status.mock.invocationCallOrder[0],
    );
    expect(mocks.receive).not.toHaveBeenCalled();
  });
});
