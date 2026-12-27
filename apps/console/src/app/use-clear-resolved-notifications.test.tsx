import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ read: vi.fn() }));
vi.mock('../lib/inbox-notifications-client', () => ({
  readInboxNotificationSnapshot: mocks.read,
}));
import { useClearResolvedNotifications } from './use-clear-resolved-notifications';

const now = Date.parse('2026-12-27T18:00:00Z');
const times = (time: number) => ({ queue: time, activity: time, native: time });
const a = { id: 'owner/repo#1', generation: 'g1' };
const b = { id: 'owner/repo#2', generation: 'g1', title: 'Second' };
const snapshot = (decisions: object[], overrides = {}) => ({
  principalId: 'viewer',
  observedAt: now,
  available: true,
  sourceTimes: times(now),
  decisions,
  ...overrides,
});
const close = vi.fn();
const showNotification = vi.fn();
const fetch = vi.fn();
let displayed: { tag: string; close: () => void; data: unknown }[];
const notice = (data = {}) => ({
  tag: 'lcars-inbox-push',
  close,
  data: {
    href: '/inbox',
    principalId: 'viewer',
    sourceTimes: times(now - 1_000),
    decisions: [a, { id: b.id, generation: b.generation }],
    attemptAt: 9,
    ...data,
  },
});
const mount = () =>
  act(async () => {
    renderHook(() => useClearResolvedNotifications('viewer'));
    await vi.advanceTimersByTimeAsync(0);
  });

describe('clearing resolved notifications from an open page', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(now);
    vi.clearAllMocks();
    displayed = [notice()];
    vi.stubGlobal('Notification', {});
    vi.stubGlobal('fetch', fetch);
    fetch.mockResolvedValue({ ok: true });
    Object.defineProperty(navigator, 'serviceWorker', {
      configurable: true,
      value: {
        getRegistration: async () => ({
          getNotifications: async ({ tag }: { tag: string }) =>
            displayed.filter((n) => n.tag === tag),
          showNotification,
          pushManager: {
            getSubscription: async () => ({ endpoint: 'https://push/e' }),
          },
        }),
      },
    });
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('closes a fully resolved notification and tells the server', async () => {
    mocks.read.mockResolvedValue(snapshot([]));
    await mount();
    expect(close).toHaveBeenCalledOnce();
    expect(JSON.parse(fetch.mock.calls[0][1].body)).toEqual({
      endpoint: 'https://push/e',
      dismissedAt: 9,
    });
  });
  it('silently replaces a partly resolved one with what remains', async () => {
    mocks.read.mockResolvedValue(snapshot([b]));
    await mount();
    expect(close).not.toHaveBeenCalled();
    expect(showNotification).toHaveBeenCalledExactlyOnceWith(
      'Second',
      expect.objectContaining({
        tag: 'lcars-inbox-push',
        silent: true,
        data: expect.objectContaining({
          href: '/inbox?item=owner%2Frepo%232',
          decisions: [{ id: b.id, generation: b.generation }],
        }),
      }),
    );
  });
  it('clears an open-tab notification too', async () => {
    displayed = [{ ...notice({ attemptAt: undefined }), tag: 'inbox:viewer' }];
    mocks.read.mockResolvedValue(snapshot([]));
    await mount();
    expect(close).toHaveBeenCalledOnce();
    expect(fetch).not.toHaveBeenCalled();
  });
  it.each([
    ['partial data', snapshot([], { available: false })],
    ['another account', snapshot([], { principalId: 'other' })],
    [
      'a source older than the notification',
      snapshot([], { sourceTimes: { ...times(now), queue: now - 2_000 } }),
    ],
    ['decisions that all still wait', snapshot([a, b])],
  ])('changes nothing for %s', async (_, value) => {
    mocks.read.mockResolvedValue(value);
    await mount();
    expect(mocks.read).toHaveBeenCalledOnce();
    expect(close).not.toHaveBeenCalled();
    expect(showNotification).not.toHaveBeenCalled();
  });
  it('reads no snapshot while nothing is on display', async () => {
    displayed = [];
    await mount();
    expect(mocks.read).not.toHaveBeenCalled();
  });
});
