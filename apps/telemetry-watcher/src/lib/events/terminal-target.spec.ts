import { describe, expect, it, vi } from 'vitest';

import type { HerdrCoreAnswer } from '../hook/herdr-pane';
import type { HookSessionState } from '../hook/hook-state';
import {
  checkTerminalTarget,
  type TargetCheck,
  type TerminalTargetDependencies,
} from './terminal-target';

const SESSION = 'session-1';
const START = 'boot-1/12345';

function state(overrides: Partial<HookSessionState> = {}): HookSessionState {
  return {
    version: 1,
    sessionId: SESSION,
    seq: 3,
    lastKind: 'stop',
    herdrPaneId: 't36',
    herdrForeground: { pid: 800, start: START },
    herdrPaneResolved: true,
    updatedAt: '2026-11-25T12:00:00.000Z',
    ...overrides,
  };
}

function terminal(overrides: Record<string, unknown> = {}): HerdrCoreAnswer {
  return {
    ok: true,
    result: {
      address: 't36',
      state: 'live',
      turn: 4,
      foreground: { pid: 800, name: 'claude', argv: ['claude'], cwd: '/' },
      status: { app: 'claude-code', state: 'done' },
      ...overrides,
    },
  };
}

function deps(
  session: HookSessionState | undefined,
  answer: HerdrCoreAnswer,
  processStart: (pid: number) => string | undefined = () => START,
): TerminalTargetDependencies {
  return {
    readSession: vi.fn(() => session),
    listSessions: vi.fn(() => []),
    getTerminal: vi.fn(async () => answer),
    processStart: vi.fn(processStart),
  };
}

describe('checkTerminalTarget', () => {
  it('keeps a notice for an OpenClaw session until its Gateway attaches it', async () => {
    const waiting = state({
      runtime: 'openclaw',
      herdrPaneId: undefined,
      herdrForeground: undefined,
      herdrPaneResolved: true,
      lastKind: 'stop',
    });
    expect(
      await checkTerminalTarget(deps(waiting, terminal()), SESSION),
    ).toEqual({ kind: 'unavailable', reason: 'not-attached' });
    expect(
      await checkTerminalTarget(
        deps({ ...waiting, lastKind: 'end' }, terminal()),
        SESSION,
      ),
    ).toEqual({ kind: 'gone', reason: 'session-ended' });
  });

  it('never uses a Claude parent prompt for a subagent notice', async () => {
    const sessionId = 'parent--subagent--child';
    const d = deps(state({ sessionId, runtime: 'claude' }), terminal());
    expect(await checkTerminalTarget(d, sessionId)).toEqual({
      kind: 'gone',
      reason: 'not-addressable',
    });
    expect(d.getTerminal).not.toHaveBeenCalled();
  });

  it('does not expire a Codex session that resumed during the visibility scan', async () => {
    const old = state({ runtime: 'codex' });
    const resumed = state({
      runtime: 'codex',
      seq: old.seq + 1,
      lastKind: 'start',
      updatedAt: '2026-12-23T06:00:00.000Z',
    });
    const d = {
      ...deps(old, terminal()),
      readSession: vi.fn(() => resumed).mockReturnValueOnce(old),
      now: () => Date.parse(resumed.updatedAt),
      findCodex: async () =>
        ({ kind: 'unavailable', reason: 'codex-not-visible' }) as const,
    };
    expect(await checkTerminalTarget(d, SESSION)).toMatchObject({
      kind: 'unavailable',
    });
  });

  it('does not type into a prompt after the session ends during terminal lookup', async () => {
    const active = state({ runtime: 'claude' });
    const d = {
      ...deps(active, terminal()),
      readSession: vi
        .fn(() => state({ runtime: 'claude', seq: 4, lastKind: 'end' }))
        .mockReturnValueOnce(active),
    };
    expect(await checkTerminalTarget(d, SESSION)).toEqual({
      kind: 'gone',
      reason: 'session-ended',
    });
  });

  it('checks a record without a runtime against its recorded terminal only', async () => {
    const d = {
      ...deps(state(), { ok: false, absent: false, error: 'finished' }),
      findCodex: vi.fn(),
    };
    expect(await checkTerminalTarget(d, SESSION)).toEqual({
      kind: 'gone',
      reason: 'terminal-gone',
    });
    expect(d.findCodex).not.toHaveBeenCalled();
  });
  it('keeps the foreground-change verdict for a Claude terminal later used by Codex', async () => {
    const d = {
      ...deps(
        state({ runtime: 'claude' }),
        terminal({
          foreground: { name: 'codex', pid: 901 },
          status: { app: 'codex', state: 'done' },
        }),
      ),
      findCodex: vi.fn(),
    };
    expect(await checkTerminalTarget(d, SESSION)).toEqual({
      kind: 'gone',
      reason: 'foreground-changed',
    });
    expect(d.findCodex).not.toHaveBeenCalled();
  });
  it.each(['idle', 'working', 'unknown', undefined])(
    'never routes a legacy record through terminal input when Codex is %s',
    async (status) => {
      const d = deps(
        state(),
        terminal({ status: { app: 'codex', state: status } }),
      );
      expect(await checkTerminalTarget(d, SESSION)).toMatchObject({
        kind: 'unavailable',
      });
    },
  );

  it('does not expire an old session on an incomplete scan', async () => {
    const d = {
      ...deps(state({ runtime: 'codex' }), { ok: false, absent: true }),
      now: () => Date.parse('2026-12-23T06:00:00Z'),
      findCodex: async () =>
        ({ kind: 'unavailable', reason: 'codex-identity-unknown' }) as const,
    };
    expect(await checkTerminalTarget(d, SESSION)).toMatchObject({
      kind: 'unavailable',
    });
    expect(d.getTerminal).not.toHaveBeenCalled();
  });

  it('does not expire an invisible thread on an incomplete recorded-pane answer', async () => {
    const d = {
      ...deps(state({ runtime: 'codex' }), { ok: true, result: {} }),
      now: () => Date.parse('2026-11-25T12:30:00Z'),
      findCodex: async () =>
        ({ kind: 'unavailable', reason: 'codex-not-visible' }) as const,
    };
    expect(await checkTerminalTarget(d, SESSION)).toMatchObject({
      kind: 'unavailable',
    });
  });

  it.each(['idle', 'done', 'error'])(
    'is ready when the terminal still runs the session, which reports %s',
    async (status) => {
      const d = deps(state(), terminal({ status: { state: status } }));
      expect(await checkTerminalTarget(d, SESSION)).toEqual({
        kind: 'ready',
        ...(status === 'idle' && { condition: 'idle' }),
        address: 't36',
        turn: 4,
      });
      expect(d.getTerminal).toHaveBeenCalledWith('t36');
      expect(d.processStart).toHaveBeenCalledWith(800);
    },
  );

  it.each([
    ['claude-code', 'working', true],

    ['opencode', 'working', false],
    ['antigravity', 'working', true],
    ['claude-code', 'blocked', false],
  ] as const)(
    'classifies %s in %s for running delivery',
    async (app, status, accepts) => {
      const result = await checkTerminalTarget(
        deps(state(), terminal({ status: { app, state: status } })),
        SESSION,
      );
      expect(result.kind === 'busy' && result.acceptsRunning === true).toBe(
        accepts,
      );
    },
  );

  it.each(['working', 'blocked'])(
    'is busy mid-turn or on an approval prompt (%s)',
    async (status) => {
      expect(
        await checkTerminalTarget(
          deps(state(), terminal({ status: { state: status } })),
          SESSION,
        ),
      ).toEqual({ kind: 'busy', address: 't36', turn: 4, status });
    },
  );

  it.each(['agy', 'opencode'] as const)(
    'treats a %s session as ready (without --if idle) when its Stop hook is newer than a stale working status_ms',
    async (runtime) => {
      const statusMs = Date.parse('2026-12-23T04:00:30.773Z');
      const result = await checkTerminalTarget(
        deps(
          state({
            runtime,
            lastKind: 'stop',
            lastShippedAt: '2026-12-23T05:49:09.435Z',
          }),
          terminal({
            status: {
              app: runtime === 'agy' ? 'antigravity' : 'opencode',
              state: 'working',
            },
            status_ms: statusMs,
          }),
        ),
        SESSION,
      );
      expect(result).toEqual({ kind: 'ready', address: 't36', turn: 4 });
    },
  );

  it.each([
    { kind: 'ready', address: 't37', turn: 5, codex: true },
    { kind: 'unavailable', reason: 'codex-identity-unknown' },
  ] as const)(
    'rechecks a moved or obscured thread after the old pane disappears ($kind)',
    async (next) => {
      const findCodex = vi
        .fn(async (): Promise<TargetCheck> => next)
        .mockResolvedValueOnce({
          kind: 'unavailable',
          reason: 'codex-not-visible',
        });
      const d = {
        ...deps(state({ runtime: 'codex' }), { ok: false, absent: true }),
        now: () => Date.parse('2026-11-25T12:30:00Z'),
        findCodex,
      };
      expect(await checkTerminalTarget(d, SESSION)).toEqual(next);
      expect(findCodex).toHaveBeenLastCalledWith(SESSION, true);
    },
  );

  it('settles a stale codex-not-visible session as gone once its recorded terminal is gone or after 24h', async () => {
    const nowMs = Date.parse('2026-12-23T06:00:00.000Z');
    const notVisible = vi.fn(
      async () =>
        ({ kind: 'unavailable', reason: 'codex-not-visible' }) as const,
    );

    // Recent (< 15m) invisible session stays unavailable even if pane is gone
    const recent = {
      ...deps(
        state({
          runtime: 'codex',
          lastShippedAt: '2026-12-23T05:55:00.000Z',
        }),
        { ok: false, error: 'not_found', absent: false },
      ),
      findCodex: notVisible,
      now: () => nowMs,
    };
    expect(await checkTerminalTarget(recent, SESSION)).toEqual({
      kind: 'unavailable',
      reason: 'codex-not-visible',
    });

    // Stale (>= 15m) invisible session with gone recorded pane becomes gone
    const staleGonePane = {
      ...deps(
        state({
          runtime: 'codex',
          lastShippedAt: '2026-12-23T05:30:00.000Z',
        }),
        { ok: false, error: 'not_found', absent: false },
      ),
      findCodex: notVisible,
      now: () => nowMs,
    };
    expect(await checkTerminalTarget(staleGonePane, SESSION)).toEqual({
      kind: 'gone',
      reason: 'terminal-gone',
    });

    // Stale (>= 15m, < 24h) invisible session whose recorded pane is still live (sibling) stays unavailable
    const staleLivePane = {
      ...deps(
        state({
          runtime: 'codex',
          lastShippedAt: '2026-12-23T05:30:00.000Z',
        }),
        terminal(),
      ),
      findCodex: notVisible,
      now: () => nowMs,
    };
    expect(await checkTerminalTarget(staleLivePane, SESSION)).toEqual({
      kind: 'unavailable',
      reason: 'codex-not-visible',
    });

    // Abandoned (>= 24h) invisible session becomes gone even if recorded pane is live
    const abandoned = {
      ...deps(
        state({
          runtime: 'codex',
          lastShippedAt: '2026-12-21T05:30:00.000Z',
        }),
        terminal(),
      ),
      findCodex: notVisible,
      now: () => nowMs,
    };
    expect(await checkTerminalTarget(abandoned, SESSION)).toEqual({
      kind: 'gone',
      reason: 'terminal-gone',
    });
  });

  it.each([
    [
      'status_ms is newer than Stop',
      {
        runtime: 'agy' as const,
        lastKind: 'stop' as const,
        lastShippedAt: '2026-12-23T04:00:00.000Z',
      },
      {
        status: { app: 'antigravity', state: 'working' },
        status_ms: Date.parse('2026-12-23T04:00:30.000Z'),
      },
      {
        kind: 'busy',
        address: 't36',
        turn: 4,
        status: 'working',
        acceptsRunning: true,
      },
    ],
    [
      'lastKind is prompt',
      {
        runtime: 'agy' as const,
        lastKind: 'prompt' as const,
        lastShippedAt: '2026-12-23T05:49:09.000Z',
      },
      {
        status: { app: 'antigravity', state: 'working' },
        status_ms: Date.parse('2026-12-23T04:00:30.000Z'),
      },
      {
        kind: 'busy',
        address: 't36',
        turn: 4,
        status: 'working',
        acceptsRunning: true,
      },
    ],
    [
      'terminal is blocked on a dialog',
      {
        runtime: 'agy' as const,
        lastKind: 'stop' as const,
        lastShippedAt: '2026-12-23T05:49:09.000Z',
      },
      {
        status: { app: 'antigravity', state: 'blocked' },
        status_ms: Date.parse('2026-12-23T04:00:30.000Z'),
      },
      { kind: 'busy', address: 't36', turn: 4, status: 'blocked' },
    ],
  ])(
    'keeps agy busy when %s',
    async (_label, sessionOverrides, termOverrides, expected) => {
      expect(
        await checkTerminalTarget(
          deps(state(sessionOverrides), terminal(termOverrides)),
          SESSION,
        ),
      ).toEqual(expected);
    },
  );

  describe('a session without a terminal', () => {
    const now = Date.parse('2026-12-25T12:00:00.000Z');
    const check = (over: Partial<HookSessionState>, ageMs = 1_000) => {
      const updatedAt = new Date(now - ageMs).toISOString();
      const d = {
        ...deps(
          state({
            herdrPaneId: undefined,
            herdrForeground: undefined,
            herdrPaneResolved: true,
            seq: 7,
            lastShippedAt: updatedAt,
            updatedAt,
            ...over,
          }),
          terminal(),
        ),
        now: () => now,
        findCodex: async () =>
          ({ kind: 'unavailable', reason: 'codex-not-visible' }) as const,
      };
      return checkTerminalTarget(d, SESSION);
    };
    const gone = { kind: 'gone', reason: 'not-addressable' };

    it.each(['claude', 'agy', 'codex', 'opencode'] as const)(
      'reaches %s through its hooks while a turn runs',
      async (runtime) => {
        expect(await check({ runtime, lastKind: 'tool' })).toEqual({
          kind: 'busy',
          ...(runtime === 'codex' && { codex: true }),
          turn: 7,
          status: 'working',
          acceptsRunning: true,
        });
      },
    );

    it.each(['claude', 'codex'] as const)(
      'holds notices while %s waits on a prompt',
      async (runtime) => {
        expect(await check({ runtime, lastKind: 'blocked' })).toEqual({
          kind: 'busy',
          ...(runtime === 'codex' && { codex: true }),
          turn: 7,
          status: 'blocked',
        });
      },
    );

    it('queues for an idle Codex thread only', async () => {
      expect(await check({ runtime: 'codex', lastKind: 'stop' })).toEqual({
        kind: 'ready',
        codex: true,
        turn: 7,
      });
      expect(await check({ runtime: 'agy', lastKind: 'stop' })).toEqual(gone);
      expect(await check({ runtime: 'pi', lastKind: 'tool' })).toEqual(gone);
    });

    it('stops waiting for a turn that went quiet', async () => {
      const hour = 60 * 60 * 1000;
      expect(await check({ runtime: 'agy', lastKind: 'tool' }, hour)).toEqual(
        gone,
      );
      expect(
        await check({ runtime: 'codex', lastKind: 'stop' }, 24 * hour),
      ).toEqual({ kind: 'gone', reason: 'terminal-gone' });
    });

    it('does not guess before the terminal lookup answered', async () => {
      expect(
        await check({
          runtime: 'agy',
          lastKind: 'tool',
          herdrPaneResolved: undefined,
        }),
      ).toEqual(gone);
    });
  });

  it.each<[string, HookSessionState | undefined, string]>([
    ['no hook state', undefined, 'unknown-session'],
    ['an ended session', state({ lastKind: 'end' }), 'session-ended'],
    [
      'no terminal',
      state({ herdrPaneId: undefined, herdrForeground: undefined }),
      'not-addressable',
    ],
    [
      'a terminal found before its process was recorded',
      state({ herdrForeground: undefined }),
      'not-addressable',
    ],
  ])('is gone for %s, without asking herdr-core', async (_name, s, reason) => {
    const d = deps(s, terminal());
    expect(await checkTerminalTarget(d, SESSION)).toEqual({
      kind: 'gone',
      reason,
    });
    expect(d.getTerminal).not.toHaveBeenCalled();
  });

  it('is gone when the terminal runs another process, even an idle one', async () => {
    // The session exited and its shell, or a new agent, took the terminal.
    expect(
      await checkTerminalTarget(
        deps(
          state(),
          terminal({ foreground: { pid: 700, name: 'bash' }, status: null }),
        ),
        SESSION,
      ),
    ).toEqual({ kind: 'gone', reason: 'foreground-changed' });
  });

  it('is gone when another conversation in the same pane and process reported later', async () => {
    // OpenCode and agy serve several conversations from one process, so the
    // pane and its foreground match every conversation. The newest reporter
    // holds the pane; a message for an older one would be typed into the
    // conversation now shown there.
    const d = {
      ...deps(state({ lastShippedAt: '2026-11-25T12:00:00.000Z' }), terminal()),
      listSessions: vi.fn(() => [
        state({ lastShippedAt: '2026-11-25T12:00:00.000Z' }),
        state({
          sessionId: 'session-2',
          lastShippedAt: '2026-11-25T12:05:00.000Z',
        }),
      ]),
    };
    expect(await checkTerminalTarget(d, SESSION)).toEqual({
      kind: 'gone',
      reason: 'conversation-switched',
    });
  });

  it.each<[string, HookSessionState]>([
    [
      'a subagent record of the parent',
      state({
        sessionId: 'parent--subagent--child',
        lastShippedAt: '2026-11-25T12:05:00.000Z',
      }),
    ],
    [
      'a session in another pane',
      state({
        sessionId: 'session-2',
        herdrPaneId: 't37',
        lastShippedAt: '2026-11-25T12:05:00.000Z',
      }),
    ],
    [
      'a session in another process',
      state({
        sessionId: 'session-2',
        herdrForeground: { pid: 801, start: START },
        lastShippedAt: '2026-11-25T12:05:00.000Z',
      }),
    ],
    [
      'a session that reported at the same instant',
      state({
        sessionId: 'session-2',
        lastShippedAt: '2026-11-25T12:00:00.000Z',
      }),
    ],
  ])('keeps the pane against %s', async (_name, peer) => {
    const d = {
      ...deps(state({ lastShippedAt: '2026-11-25T12:00:00.000Z' }), terminal()),
      listSessions: vi.fn(() => [peer]),
    };
    expect(await checkTerminalTarget(d, SESSION)).toEqual({
      kind: 'ready',
      address: 't36',
      turn: 4,
    });
  });

  it('is gone when the PID was reused by another process', async () => {
    expect(
      await checkTerminalTarget(
        deps(state(), terminal(), () => 'boot-1/99999'),
        SESSION,
      ),
    ).toEqual({ kind: 'gone', reason: 'foreground-changed' });
  });

  it('is gone when the process start cannot be read', async () => {
    expect(
      await checkTerminalTarget(
        deps(state(), terminal(), () => undefined),
        SESSION,
      ),
    ).toEqual({ kind: 'gone', reason: 'foreground-changed' });
  });

  it('is gone when the program never reports a status', async () => {
    expect(
      await checkTerminalTarget(
        deps(state(), terminal({ status: null })),
        SESSION,
      ),
    ).toEqual({ kind: 'gone', reason: 'no-status' });
  });

  it.each<[string, HerdrCoreAnswer]>([
    ['no core', { ok: false, absent: true }],
    ['an unknown terminal', { ok: false, absent: false, error: 'not_found' }],
    ['a finished terminal', terminal({ state: 'finished', foreground: null })],
  ])('is gone for %s', async (_name, answer) => {
    expect(await checkTerminalTarget(deps(state(), answer), SESSION)).toEqual({
      kind: 'gone',
      reason: 'terminal-gone',
    });
  });

  it('is unavailable when herdr-core does not answer this time', async () => {
    expect(
      await checkTerminalTarget(
        deps(state(), { ok: false, absent: false }),
        SESSION,
      ),
    ).toEqual({ kind: 'unavailable' });
  });
});
