import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { URL } from 'node:url';
import { runInNewContext } from 'node:vm';

import { describe, expect, it, vi } from 'vitest';
const source = readFileSync(
  existsSync(resolve(process.cwd(), 'apps/console/public'))
    ? resolve(process.cwd(), 'apps/console/public/inbox-notifications-sw.js')
    : resolve(process.cwd(), 'public/inbox-notifications-sw.js'),
  'utf8',
);

describe('actual notification worker click boundary', () => {
  it.each([
    [
      '/inbox?item=owner%2Frepo%231',
      'https://console.example/inbox?item=owner%2Frepo%231',
    ],
    ['https://evil.example/inbox?item=secret', 'https://console.example/inbox'],
    ['javascript:alert(1)', 'https://console.example/inbox'],
    ['/api/work?item=secret', 'https://console.example/inbox'],
    [
      '/inbox?item=x&redirect=https://evil.example',
      'https://console.example/inbox?item=x',
    ],
  ])(
    'opens only an internal authenticated Inbox link for %s',
    async (href, expected) => {
      const handlers: Record<string, (event: unknown) => unknown> = {};
      const openWindow = vi.fn().mockResolvedValue(undefined);
      runInNewContext(source, {
        URL,
        self: {
          location: { origin: 'https://console.example' },
          clients: { openWindow },
          skipWaiting: vi.fn(),
          addEventListener: (name: string, cb: (event: unknown) => unknown) => {
            handlers[name] = cb;
          },
        },
      });
      const close = vi.fn();
      let pending: Promise<unknown> | undefined;
      handlers.notificationclick({
        notification: { data: { href }, close },
        waitUntil: (promise: Promise<unknown>) => {
          pending = promise;
        },
      });
      await pending;
      expect(openWindow).toHaveBeenCalledWith(expected);
      expect(close).toHaveBeenCalledOnce();
      expect(Object.keys(handlers).sort()).toEqual([
        'install',
        'notificationclick',
        'notificationclose',
        'push',
      ]);
    },
  );
});

describe('closed-tab push receiver', () => {
  it('rechecks live cookie and subscription, removes resolved candidates, and shows the human decision', async () => {
    const handlers: Record<string, (event: unknown) => unknown> = {};
    const showNotification = vi.fn().mockResolvedValue(undefined);
    const fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        available: true,
        principalId: 'viewer',
        observedAt: Date.now(),
        decisions: [
          {
            id: 'owner/repo#1',
            generation: 'current',
            title: 'repo #1: Rotate staging key',
            decision: 'Approve rotating the staging key now?',
          },
        ],
      }),
    });
    const self = {
      addEventListener: (
        name: string,
        handler: (event: unknown) => unknown,
      ) => {
        handlers[name] = handler;
      },
      registration: {
        pushManager: {
          getSubscription: async () => ({
            endpoint: 'https://fcm.googleapis.com/test',
          }),
        },
        showNotification,
      },
    };
    runInNewContext(source, {
      self,
      fetch,
      URLSearchParams,
      AbortSignal,
      Date,
    });
    async function push(
      principalId = 'viewer',
      attemptAt: unknown = Date.now(),
    ) {
      let done: Promise<unknown> = Promise.resolve();
      handlers.push({
        data: {
          json: () => ({
            principalId,
            attemptAt,
            decisions: [
              { id: 'owner/repo#1', generation: 'current' },
              { id: 'resolved', generation: 'old' },
            ],
          }),
        },
        waitUntil: (promise: Promise<unknown>) => {
          done = promise;
        },
      });
      await done;
    }
    await push();
    expect(showNotification).toHaveBeenCalledWith(
      'repo #1: Rotate staging key',
      expect.objectContaining({
        body: 'Approve rotating the staging key now?',
        tag: 'lcars-inbox-push',
        silent: false,
        data: expect.objectContaining({ href: '/inbox?item=owner%2Frepo%231' }),
      }),
    );
    showNotification.mockClear();
    fetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        available: true,
        principalId: 'viewer',
        observedAt: Date.now(),
        decisions: [
          {
            id: 'owner/repo#1',
            generation: 'current',
            title: 'repo #1: First',
            decision: 'Approve deploy?\nApprove: Deploy',
          },
          {
            id: 'work:01ABC',
            generation: 'r2',
            title: 'Choose storage',
            decision: 'Firestore or GitHub?',
          },
        ],
      }),
    });
    await push();
    expect(showNotification).toHaveBeenCalledWith(
      'Agent LCARS — 2 human decisions',
      expect.objectContaining({
        body: '• repo #1: First — Approve deploy?\n• Choose storage — Firestore or GitHub?',
        tag: 'lcars-inbox-push',
        silent: false,
        data: expect.objectContaining({ href: '/inbox' }),
      }),
    );
    showNotification.mockClear();
    await push('previous-user');
    await push('viewer', 'not-a-timestamp');
    fetch.mockResolvedValue({ ok: false } as never);
    await push();
    expect(showNotification).not.toHaveBeenCalled();
  });

  it.each([
    ['behind', 5 * 60_000],
    ['ahead of', -5 * 60_000],
  ])(
    'displays a server-fresh push when the device clock runs %s the server',
    async (_direction, skew) => {
      // The server clock is `skew` ms ahead of this device's clock.
      const handlers: Record<string, (event: unknown) => unknown> = {};
      const showNotification = vi.fn().mockResolvedValue(undefined);
      const fetch = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          available: true,
          principalId: 'viewer',
          observedAt: Date.now() + skew,
          decisions: [{ id: 'owner/repo#1', generation: 'current' }],
        }),
      });
      runInNewContext(source, {
        self: {
          addEventListener: (
            name: string,
            handler: (event: unknown) => unknown,
          ) => {
            handlers[name] = handler;
          },
          registration: {
            pushManager: {
              getSubscription: async () => ({
                endpoint: 'https://fcm.googleapis.com/test',
              }),
            },
            showNotification,
          },
        },
        fetch,
        URLSearchParams,
        AbortSignal,
        Date,
      });
      const attemptAt = Date.now() + skew;
      let done: Promise<unknown> = Promise.resolve();
      handlers.push({
        data: {
          json: () => ({
            principalId: 'viewer',
            attemptAt,
          }),
        },
        waitUntil: (promise: Promise<unknown>) => {
          done = promise;
        },
      });
      await done;
      expect(JSON.parse(fetch.mock.calls[0][1].body)).toEqual({
        endpoint: 'https://fcm.googleapis.com/test',
        attemptAt,
        canRefresh: true,
      });
      expect(showNotification).toHaveBeenCalledOnce();
    },
  );
});

describe('clearing resolved decisions', () => {
  const sourceTimes = { queue: 1, activity: 1, native: 1 };
  function worker(
    displayed: { close: () => void; data: object }[],
    response: object,
  ) {
    const handlers: Record<string, (event: unknown) => unknown> = {};
    const showNotification = vi.fn().mockResolvedValue(undefined);
    const fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        available: true,
        principalId: 'viewer',
        sourceTimes,
        ...response,
      }),
    });
    runInNewContext(source, {
      self: {
        addEventListener: (name: string, cb: (event: unknown) => unknown) => {
          handlers[name] = cb;
        },
        registration: {
          pushManager: {
            getSubscription: async () => ({ endpoint: 'https://push/e' }),
          },
          getNotifications: async () => displayed,
          showNotification,
        },
      },
      fetch,
      URLSearchParams,
      AbortSignal,
    });
    const dispatch = async (name: string, event: object) => {
      let done: unknown;
      handlers[name]({
        ...event,
        waitUntil: (promise: unknown) => (done = promise),
      });
      await done;
    };
    const push = () =>
      dispatch('push', {
        data: { json: () => ({ principalId: 'viewer', attemptAt: 9 }) },
      });
    return { push, dispatch, showNotification, fetch };
  }
  const waiting = { id: 'owner/repo#1', generation: 'g', title: 'Still open' };
  const resolved = { id: 'owner/repo#2', generation: 'g' };
  const notice = (data = {}) => ({
    close: vi.fn(),
    data: {
      principalId: 'viewer',
      sourceTimes,
      attemptAt: 5,
      decisions: [{ id: waiting.id, generation: 'g' }, resolved],
      ...data,
    },
  });

  it('closes the notification when nothing it listed still waits', async () => {
    const displayed = notice();
    const { push, showNotification } = worker([displayed], {
      refresh: true,
      decisions: [],
    });
    await push();
    expect(displayed.close).toHaveBeenCalledOnce();
    expect(showNotification).not.toHaveBeenCalled();
  });
  it('closes instead of showing a new generation of the same decision on refresh', async () => {
    const displayed = notice({ decisions: [waiting] });
    const { push, showNotification } = worker([displayed], {
      refresh: true,
      decisions: [{ ...waiting, generation: 'next' }],
    });
    await push();
    expect(showNotification).not.toHaveBeenCalled();
    expect(displayed.close).toHaveBeenCalledOnce();
  });
  it('silently lists what remains, with what a page needs to clear it', async () => {
    const { push, showNotification } = worker([notice()], {
      refresh: true,
      // A page already removed the second one from the notification.
      decisions: [waiting, { id: 'owner/repo#3', generation: 'g' }],
    });
    await push();
    expect(showNotification).toHaveBeenCalledExactlyOnceWith(
      'Still open',
      expect.objectContaining({
        tag: 'lcars-inbox-push',
        silent: true,
        data: {
          href: '/inbox?item=owner%2Frepo%231',
          principalId: 'viewer',
          sourceTimes,
          decisions: [{ id: 'owner/repo#1', generation: 'g' }],
          attemptAt: 9,
        },
      }),
    );
  });
  it.each([
    [
      'read before a page updated it',
      { sourceTimes: { ...sourceTimes, queue: 2 } },
    ],
    ['for another account', { principalId: 'other' }],
    ['older than a later push', { attemptAt: 10 }],
  ])('leaves the notification alone for a reply %s', async (_, data) => {
    const displayed = notice(data);
    const { push, showNotification } = worker([displayed], {
      refresh: true,
      decisions: [],
    });
    await push();
    expect(displayed.close).not.toHaveBeenCalled();
    expect(showNotification).not.toHaveBeenCalled();
  });
  it('never brings back a dismissed notification', async () => {
    const { push, showNotification } = worker([], {
      refresh: true,
      decisions: [waiting],
    });
    await push();
    expect(showNotification).not.toHaveBeenCalled();
  });
  it('reports a dismissal by the attempt that displayed it', async () => {
    const { dispatch, fetch } = worker([], {});
    await dispatch('notificationclose', {
      notification: { data: { attemptAt: 9 } },
    });
    expect(JSON.parse(fetch.mock.calls[0][1].body)).toEqual({
      endpoint: 'https://push/e',
      dismissedAt: 9,
    });
  });
});
