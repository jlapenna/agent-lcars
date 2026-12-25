import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { UntilLiveExpiry, useLiveExpired } from './live-expiry';

const NOW = Date.parse('2026-07-10T10:00:00.000Z');
const EXPIRES = '2026-07-10T10:01:00.000Z';

function Guarded({ onExpire }: { onExpire: () => void }) {
  return useLiveExpired(EXPIRES, onExpire) ? 'expired' : 'live';
}

describe('live window expiry', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it('removes copied live content at expiry without any refresh', () => {
    render(
      <UntilLiveExpiry expiresAt={EXPIRES}>
        <p>Shared from the foreground CLI.</p>
      </UntilLiveExpiry>,
    );
    act(() => void vi.advanceTimersByTime(59_000));
    expect(screen.getByText('Shared from the foreground CLI.')).toBeTruthy();
    act(() => void vi.advanceTimersByTime(1_000));
    expect(screen.queryByText('Shared from the foreground CLI.')).toBeNull();
  });

  it('removes content whose window had already expired when it mounted', () => {
    vi.setSystemTime(NOW + 120_000);
    render(
      <UntilLiveExpiry expiresAt={EXPIRES}>
        <p>stale</p>
      </UntilLiveExpiry>,
    );
    act(() => void vi.advanceTimersByTime(0));
    expect(screen.queryByText('stale')).toBeNull();
  });

  it('reports expiry once, so the owner can ask for a refresh', () => {
    const onExpire = vi.fn();
    render(<Guarded onExpire={onExpire} />);
    expect(screen.getByText('live')).toBeTruthy();
    act(() => void vi.advanceTimersByTime(60_000));
    expect(screen.getByText('expired')).toBeTruthy();
    act(() => void vi.advanceTimersByTime(60_000));
    expect(onExpire).toHaveBeenCalledTimes(1);
  });
});
