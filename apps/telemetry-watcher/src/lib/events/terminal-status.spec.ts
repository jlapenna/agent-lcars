import { describe, expect, it, vi } from 'vitest';

import type { HookSessionState } from '../hook/hook-state';
import type { PaneChange } from '../hook/pane-event';
import { DeliveryMetrics } from './metrics';
import { terminalStatusRecorder } from './terminal-status';

const T0 = Date.parse('2026-12-25T12:00:00.000Z');

function session(overrides: Partial<HookSessionState> = {}): HookSessionState {
  return {
    version: 1,
    sessionId: 's1',
    runtime: 'codex',
    seq: 3,
    lastKind: 'tool',
    herdrPaneId: 't1',
    updatedAt: '2026-12-25T11:59:00.000Z',
    ...overrides,
  };
}

const look = (state: string, statusMs = T0, kind?: string) => ({
  kind: 'live' as const,
  address: 't1',
  terminal: {
    status: { state, kind, msg: 'rm -rf secret' },
    status_ms: statusMs,
  },
});

function recorder() {
  const record = vi.fn(
    async (_session: HookSessionState, _change: PaneChange, _at: string) =>
      true,
  );
  const log = vi.fn();
  return {
    record,
    log,
    see: terminalStatusRecorder({
      record,
      metrics: new DeliveryMetrics(),
      log,
      now: () => T0 + 1000,
    }),
  };
}

describe('terminalStatusRecorder', () => {
  it.each([
    [
      'codex',
      'blocked',
      'tool',
      { kind: 'blocked', reason: 'permission', ask: 'rm -rf secret' },
    ],
    [
      'agy',
      'blocked',
      'tool',
      { kind: 'blocked', reason: 'permission', ask: 'rm -rf secret' },
    ],
    ['claude', 'blocked', 'tool', undefined],
    ['codex', 'error', 'tool', { kind: 'failed' }],
    ['agy', 'error', 'tool', undefined],
    ['claude', 'error', 'blocked', { kind: 'stopped' }],
    ['claude', 'working', 'blocked', { kind: 'answered' }],
    ['claude', 'working', 'tool', undefined],
    ['claude', 'idle', 'blocked', { kind: 'stopped' }],
    ['claude', 'done', 'blocked', { kind: 'stopped' }],
    ['claude', 'idle', 'stop', undefined],
  ] as const)(
    'reads %s %s after %s',
    async (runtime, status, lastKind, change) => {
      const { see, record } = recorder();
      await see(session({ runtime, lastKind }), look(status, T0, 'permission'));
      expect(record.mock.calls.map(([, recorded]) => recorded)).toEqual(
        change ? [change] : [],
      );
    },
  );

  it('ends a block whose terminal is gone, and nothing else', async () => {
    const { see, record } = recorder();
    await see(session(), { kind: 'gone' });
    expect(record).not.toHaveBeenCalled();
    await see(session({ lastKind: 'blocked' }), { kind: 'gone' });
    expect(record.mock.calls[0]?.[1]).toEqual({ kind: 'gone' });
  });

  it('ends an open question with its terminal, not with a turn', async () => {
    const { record, see } = recorder();
    const open = session({
      lastKind: 'stop',
      openQuestionAt: '2026-12-25T11:59:00.000Z',
    });
    await see(open, look('working'));
    await see(open, look('done'));
    expect(record).not.toHaveBeenCalled();
    await see(open, { kind: 'gone' });
    expect(record.mock.calls[0]?.[1]).toEqual({ kind: 'gone' });
  });

  it('records a standing block once, and the next one again', async () => {
    const { see, record } = recorder();
    const unplaced = session({ herdrPaneId: undefined });
    await see(unplaced, look('blocked'));
    await see({ ...unplaced, lastKind: 'blocked' }, look('blocked'));
    // The approved tool's hook can arrive while the status still lags.
    await see(unplaced, look('blocked'));
    expect(record).toHaveBeenCalledTimes(1);
    expect(record.mock.calls[0]?.slice(1)).toEqual([
      {
        kind: 'blocked',
        reason: 'unknown',
        ask: 'rm -rf secret',
        paneId: 't1',
      },
      '2026-12-25T12:00:00.000Z',
    ]);
    await see(unplaced, look('blocked', T0 + 500));
    expect(record).toHaveBeenCalledTimes(2);
  });

  it('withdraws only a block it raised from a Codex thread no longer shown', async () => {
    const { see, record } = recorder();
    const blocked = session({ lastKind: 'blocked' });
    await see(blocked, { kind: 'not-visible' });
    expect(record).not.toHaveBeenCalled();
    await see(session(), look('blocked'));
    await see(blocked, { kind: 'not-visible' });
    expect(record.mock.calls.at(-1)?.[1]).toEqual({ kind: 'stopped' });
  });

  it('tries a withdrawal again until it is recorded', async () => {
    const { see, record } = recorder();
    const blocked = session({ lastKind: 'blocked' });
    await see(session(), look('blocked'));
    record.mockResolvedValueOnce(false);
    await see(blocked, { kind: 'not-visible' });
    record.mockRejectedValueOnce(new Error('disk full'));
    await see(blocked, { kind: 'not-visible' });
    await see(blocked, { kind: 'not-visible' });
    await see(blocked, { kind: 'not-visible' });
    expect(record.mock.calls.map(([, change]) => change.kind)).toEqual([
      'blocked',
      'stopped',
      'stopped',
      'stopped',
    ]);
  });

  it('never logs the status message, and survives a failed record', async () => {
    const { see, record, log } = recorder();
    record.mockRejectedValueOnce(new Error('disk full'));
    await see(session(), look('blocked'));
    await see(session(), look('blocked'));
    expect(record).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(log.mock.calls)).not.toContain('secret');
  });
});
