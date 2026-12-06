import { describe, expect, it, vi } from 'vitest';

import { HookNotices } from './hook-notices';

describe('running watch delivery through PostToolUse', () => {
  it('allows only the targeted hook to claim once and settles after its receipt', async () => {
    const hooks = new HookNotices();
    const result = hooks.offer('s1', 't4', () => 'notice', 5000);
    expect(hooks.take('s2', 't4')).toBeUndefined();
    expect(hooks.take('s1', 't5')).toBeUndefined();
    const notice = hooks.take('s1', 't4');
    expect(notice?.text).toBe('notice');
    expect(hooks.take('s1', 't4')).toBeUndefined();
    expect(hooks.confirm('s1', 't5', notice?.receipt ?? '')).toBe(false);
    expect(hooks.confirm('s1', 't4', 'stale')).toBe(false);
    expect(hooks.confirm('s1', 't4', notice?.receipt ?? '')).toBe(true);
    expect(await result).toBe('delivered');
  });

  it('keeps a lost hook response retryable and withdraws an unclaimed offer', async () => {
    vi.useFakeTimers();
    try {
      const hooks = new HookNotices();
      const first = hooks.offer('s1', 't4', () => 'notice', 1000);
      await vi.advanceTimersByTimeAsync(1000);
      expect(await first).toBe('waiting');
      expect(hooks.take('s1', 't4')).toBeUndefined();
      const second = hooks.offer('s1', 't4', () => 'notice', 1000);
      expect(hooks.take('s1', 't4')).toBeDefined();
      await vi.runAllTimersAsync();
      expect(await second).toBe('unconfirmed');
    } finally {
      vi.useRealTimers();
    }
  });
});
