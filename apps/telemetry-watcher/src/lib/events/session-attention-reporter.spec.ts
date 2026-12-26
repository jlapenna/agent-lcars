import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import type { SessionAttention } from '@agent-lcars/work';
import { afterEach, describe, expect, it } from 'vitest';

import type { HerdrCoreAnswer } from '../hook/herdr-pane';
import type { HookSessionState } from '../hook/hook-state';
import { DeliveryMetrics } from './metrics';
import {
  ATTENTION_CONFIRM_MS,
  ATTENTION_LATE_REPORT_MS,
  ATTENTION_RECLEAR_MS,
  ATTENTION_RETRY_INITIAL_MS,
  ATTENTION_SETTLE_MS,
  attentionFromTerminal,
  fileSessionAttentionStore,
  type ReportedAttention,
  SessionAttentionReporter,
  type SessionAttentionStore,
} from './session-attention-reporter';
import type { ForwardResult } from './subscribe-forwarder';
import type { TerminalLook } from './terminal-status';
import type { TargetCheck } from './terminal-target';

const T0 = Date.parse('2026-12-25T12:00:00.000Z');
const SESSION = '11111111-2222-4333-8444-555555555555';
/** Recent enough that no stored wait is due a confirmation. */
const REPORTED = '2026-12-25T11:59:50.000Z';

function state(overrides: Partial<HookSessionState> = {}): HookSessionState {
  return {
    version: 1,
    sessionId: SESSION,
    seq: 3,
    lastKind: 'stop',
    herdrPaneId: 't1',
    herdrForeground: { pid: 100, start: 'boot/1' },
    updatedAt: '2026-12-25T11:59:00.000Z',
    ...overrides,
  };
}

function terminal(
  status: string,
  extra: Record<string, unknown> = {},
): HerdrCoreAnswer {
  return {
    ok: true,
    result: {
      state: 'live',
      parent: null,
      status: { app: 'claude-code', state: status },
      ...extra,
    },
  };
}

type Report = [string, SessionAttention, string];

function harness(options: {
  sessions?: HookSessionState[];
  stored?: Record<string, ReportedAttention>;
}) {
  let now = T0;
  let sessions = options.sessions ?? [state()];
  let check: TargetCheck = { kind: 'ready', address: 't1', turn: 1 };
  let answer: HerdrCoreAnswer = terminal('working');
  let result: ForwardResult<{ recorded: boolean }> = {
    ok: true,
    value: { recorded: true },
  };
  const reports: Report[] = [];
  /** Runs while a report is with LCARS, before its answer. */
  let duringReport: (() => void) | undefined;
  /** The terminal each report named, in step with `reports`. */
  const terminals: (string | undefined)[] = [];
  let saves = 0;
  const store: SessionAttentionStore = {
    // Reported from the terminal the session is still found in, unless
    // the test says otherwise.
    entries: new Map(
      Object.entries(options.stored ?? {}).map(([id, entry]) => [
        id,
        { terminal: 't1', ...entry },
      ]),
    ),
    save: () => {
      saves += 1;
    },
  };
  const looks: TerminalLook[] = [];
  const metrics = new DeliveryMetrics();
  const reporter = new SessionAttentionReporter({
    listSessions: () => sessions,
    readSession: (id) => sessions.find((s) => s.sessionId === id),
    checkTarget: async () => check,
    getTerminal: async () => answer,
    onLook: async (_session, look) => {
      looks.push(look);
    },
    report: async (sessionId, attention, occurredAt, terminal) => {
      reports.push([sessionId, attention, occurredAt]);
      terminals.push(terminal);
      duringReport?.();
      return result;
    },
    store,
    metrics,
    log: () => undefined,
    now: () => now,
  });
  return {
    reporter,
    reports,
    looks,
    terminals,
    store,
    metrics,
    saves: () => saves,
    advance: (ms: number) => {
      now += ms;
    },
    setSessions: (next: HookSessionState[]) => {
      sessions = next;
    },
    setCheck: (next: TargetCheck) => {
      check = next;
    },
    setTerminal: (next: HerdrCoreAnswer) => {
      answer = next;
    },
    setResult: (next: ForwardResult<{ recorded: boolean }>) => {
      result = next;
    },
    setDuringReport: (next: (() => void) | undefined) => {
      duringReport = next;
    },
  };
}

describe('attentionFromTerminal', () => {
  it('reads a dialog as blocked, in a worker terminal too', () => {
    expect(
      attentionFromTerminal({
        state: 'live',
        parent: 't9',
        status: { state: 'blocked' },
        status_ms: T0,
      }),
    ).toEqual({ attention: 'blocked', sinceMs: T0 });
  });

  it('reads a session at its prompt, a working turn and a finished terminal as none', () => {
    for (const status of ['done', 'error', 'idle', 'working', 'unknown'])
      expect(
        attentionFromTerminal({
          state: 'live',
          parent: null,
          status: { state: status },
        }),
      ).toEqual({ attention: 'none' });
    expect(
      attentionFromTerminal({
        state: 'finished',
        status: { state: 'blocked' },
      }),
    ).toEqual({ attention: 'none' });
  });

  it('gives no answer for something that is not a terminal', () => {
    expect(attentionFromTerminal('nope')).toBeUndefined();
  });
});

describe('SessionAttentionReporter', () => {
  it('hands each look at a terminal on, and its end once', async () => {
    const h = harness({});
    h.setTerminal(terminal('blocked'));
    await h.reporter.tick();
    h.setCheck({ kind: 'unavailable' });
    await h.reporter.tick();
    h.setCheck({ kind: 'gone', reason: 'terminal-gone' });
    await h.reporter.tick();
    await h.reporter.tick();
    expect(h.looks).toEqual([
      expect.objectContaining({ kind: 'live', address: 't1' }),
      { kind: 'gone' },
    ]);
  });

  it('hands on the end of a blocked terminal until it is recorded', async () => {
    const h = harness({ sessions: [state({ lastKind: 'blocked' })] });
    h.setCheck({ kind: 'gone', reason: 'terminal-gone' });
    // Its record failed: the hook state still says blocked.
    await h.reporter.tick();
    await h.reporter.tick();
    expect(h.looks).toEqual([{ kind: 'gone' }, { kind: 'gone' }]);
    h.setSessions([state({ lastKind: 'end' })]);
    await h.reporter.tick();
    expect(h.looks).toHaveLength(2);
  });

  describe('an open Codex question', () => {
    const asked = (seconds: number) =>
      new Date(T0 + seconds * 1000).toISOString();
    const open = (openQuestionAt?: string) =>
      state({ runtime: 'codex', openQuestionAt });

    it.each(['working', 'done', 'idle'])(
      'is a wait while its terminal says %s, until it is answered',
      async (status) => {
        const t = harness({ sessions: [open(asked(-20))] });
        t.setTerminal(terminal(status));
        await t.reporter.tick();
        t.advance(ATTENTION_SETTLE_MS);
        await t.reporter.tick();
        expect(t.reports).toEqual([[SESSION, 'blocked', asked(-20)]]);
        expect(t.terminals).toEqual(['t1']);
        t.setSessions([open()]);
        await t.reporter.tick();
        expect(t.reports.at(-1)).toEqual([SESSION, 'none', asked(10)]);
      },
    );

    it('is a new wait when another question follows', async () => {
      const t = harness({ sessions: [open(asked(-20))] });
      await t.reporter.tick();
      t.advance(ATTENTION_SETTLE_MS);
      await t.reporter.tick();
      t.setSessions([open(asked(5))]);
      await t.reporter.tick();
      t.advance(ATTENTION_SETTLE_MS);
      await t.reporter.tick();
      expect(t.reports).toEqual([
        [SESSION, 'blocked', asked(-20)],
        [SESSION, 'blocked', asked(5)],
      ]);
    });

    it('is a wait in a session with no terminal', async () => {
      const t = harness({ sessions: [open(asked(-20))] });
      t.setCheck({ kind: 'ready', codex: true, turn: 3 });
      await t.reporter.tick();
      t.advance(ATTENTION_SETTLE_MS);
      await t.reporter.tick();
      expect(t.reports).toEqual([[SESSION, 'blocked', asked(-20)]]);
      expect(t.terminals).toEqual([undefined]);
    });

    it.each([
      ['a finished terminal', { state: 'finished' }, {}],
      ['an old question', {}, { openQuestionAt: asked(-13 * 3600) }],
      ['a session outside the allowlist', {}, { outsideAt: asked(0) }],
    ])('is no wait for %s', async (_name, extra, more) => {
      const t = harness({ sessions: [{ ...open(asked(-20)), ...more }] });
      t.setTerminal(terminal('done', extra));
      await t.reporter.tick();
      t.advance(ATTENTION_SETTLE_MS);
      await t.reporter.tick();
      expect(t.reports).toEqual([]);
    });
  });

  it('reports a wait once it has held for the settle time, with when it began', async () => {
    const t = harness({});
    t.setTerminal(terminal('blocked', { status_ms: T0 - 4_000 }));
    await t.reporter.tick();
    expect(t.reports).toEqual([]);
    t.advance(ATTENTION_SETTLE_MS);
    await t.reporter.tick();
    expect(t.reports).toEqual([
      [SESSION, 'blocked', new Date(T0 - 4_000).toISOString()],
    ]);
    expect(t.store.entries.get(SESSION)).toEqual({
      attention: 'blocked',
      since: new Date(T0 - 4_000).toISOString(),
      reportedAt: new Date(T0 + ATTENTION_SETTLE_MS).toISOString(),
      terminal: 't1',
    });
    // It stands: nothing more is sent until it is due a confirmation.
    t.advance(60_000);
    await t.reporter.tick();
    expect(t.reports).toHaveLength(1);
  });

  it('confirms a wait that still stands every fifteen minutes, with its original time', async () => {
    const t = harness({
      stored: {
        [SESSION]: {
          attention: 'blocked',
          since: '2026-12-25T11:00:00.000Z',
          reportedAt: new Date(T0).toISOString(),
        },
      },
    });
    t.setTerminal(terminal('blocked'));
    t.advance(ATTENTION_CONFIRM_MS - 1);
    await t.reporter.tick();
    expect(t.reports).toEqual([]);
    t.advance(1);
    await t.reporter.tick();
    expect(t.reports).toEqual([
      [SESSION, 'blocked', '2026-12-25T11:00:00.000Z'],
    ]);
    expect(t.store.entries.get(SESSION)?.reportedAt).toBe(
      new Date(T0 + ATTENTION_CONFIRM_MS).toISOString(),
    );
    await t.reporter.tick();
    expect(t.reports).toHaveLength(1);
  });

  it('keeps a wait whose confirmation failed, and confirms it once LCARS answers', async () => {
    const since = '2026-12-25T11:00:00.000Z';
    const t = harness({
      stored: {
        [SESSION]: {
          attention: 'blocked',
          since,
          reportedAt: new Date(T0).toISOString(),
          terminal: 't1',
        },
      },
    });
    t.setTerminal(terminal('blocked'));
    // LCARS could not read its telemetry: a 5xx, not a refusal.
    t.setResult({
      ok: false,
      error: 'unavailable',
      message: 'HTTP 500',
      retryable: true,
    });
    t.advance(ATTENTION_CONFIRM_MS);
    await t.reporter.tick();
    expect(t.reports).toEqual([[SESSION, 'blocked', since]]);
    expect(t.store.entries.get(SESSION)).toMatchObject({
      attention: 'blocked',
      since,
    });
    expect(await t.metrics.render()).toContain(
      'lcars_events_agent_session_attention_reports_total{attention="blocked",outcome="retried"} 1',
    );
    t.setResult({ ok: true, value: { recorded: true } });
    t.advance(ATTENTION_RETRY_INITIAL_MS);
    await t.reporter.tick();
    // The same wait again, never a clear.
    expect(t.reports).toEqual([
      [SESSION, 'blocked', since],
      [SESSION, 'blocked', since],
    ]);
    expect(t.store.entries.get(SESSION)).toEqual({
      attention: 'blocked',
      since,
      reportedAt: new Date(
        T0 + ATTENTION_CONFIRM_MS + ATTENTION_RETRY_INITIAL_MS,
      ).toISOString(),
      terminal: 't1',
    });
    await t.reporter.tick();
    expect(t.reports).toHaveLength(2);
  });

  describe('a session with no terminal', () => {
    const OPENED = '2026-12-25T11:59:30.000Z';
    const blocked = (overrides: Partial<HookSessionState> = {}) =>
      state({
        runtime: 'opencode',
        herdrPaneId: undefined,
        herdrForeground: undefined,
        herdrPaneResolved: true,
        lastKind: 'blocked',
        blocked: { at: OPENED, by: 'session' },
        ...overrides,
      });
    const settle = async (t: ReturnType<typeof harness>) => {
      await t.reporter.tick();
      t.advance(ATTENTION_SETTLE_MS);
      await t.reporter.tick();
    };

    it('reports the block its hooks recorded, and clears it on the answer', async () => {
      const t = harness({ sessions: [blocked()] });
      await settle(t);
      expect(t.reports).toEqual([[SESSION, 'blocked', OPENED]]);
      expect(t.terminals).toEqual([undefined]);
      // The next question is a new wait.
      const next = '2026-12-25T12:00:09.000Z';
      t.setSessions([blocked({ blocked: { at: next, by: 'session' } })]);
      await settle(t);
      expect(t.reports.at(-1)).toEqual([SESSION, 'blocked', next]);
      t.setSessions([blocked({ lastKind: 'heartbeat', blocked: undefined })]);
      await t.reporter.tick();
      expect(t.reports.at(-1)?.[1]).toBe('none');
      expect(t.store.entries.has(SESSION)).toBe(false);
    });

    it.each([
      ['a harness that can close a prompt silently', { runtime: 'claude' }],
      ['a terminal not looked for yet', { herdrPaneResolved: undefined }],
      ['a session outside the allowlist', { outsideAt: OPENED }],
      ['a finished turn', { lastKind: 'stop', blocked: undefined }],
      [
        'a prompt opened more than twelve hours ago',
        { blocked: { at: '2026-12-24T23:59:00.000Z' } },
      ],
    ] as const)('reports nothing for %s', async (_, overrides) => {
      const t = harness({ sessions: [blocked(overrides)] });
      await settle(t);
      expect(t.reports).toEqual([]);
    });
  });

  it('clears and reports no wait while the session is outside the allowlist', async () => {
    const t = harness({
      sessions: [state({ outsideAt: '2026-12-25T11:59:30.000Z' })],
      stored: {
        [SESSION]: {
          attention: 'blocked',
          since: '2026-12-25T11:59:00.000Z',
          reportedAt: REPORTED,
        },
      },
    });
    t.setTerminal(terminal('blocked'));
    await t.reporter.tick();
    expect(t.reports.map(([, attention]) => attention)).toEqual(['none']);
    expect(t.store.entries.has(SESSION)).toBe(false);
    t.advance(ATTENTION_SETTLE_MS);
    await t.reporter.tick();
    expect(t.reports).toHaveLength(1);
    // Its own admitted event shows it came back: the dialog counts again.
    t.setSessions([state()]);
    await t.reporter.tick();
    t.advance(ATTENTION_SETTLE_MS);
    await t.reporter.tick();
    expect(t.reports.map(([, attention]) => attention)).toEqual([
      'none',
      'blocked',
    ]);
  });

  it('names the terminal it found the session in, and reports a move at once', async () => {
    const t = harness({});
    t.setTerminal(terminal('blocked'));
    await t.reporter.tick();
    t.advance(ATTENTION_SETTLE_MS);
    await t.reporter.tick();
    expect(t.terminals).toEqual(['t1']);
    expect(t.store.entries.get(SESSION)?.terminal).toBe('t1');
    // Nothing more while it stays where it is.
    t.advance(60_000);
    await t.reporter.tick();
    expect(t.reports).toHaveLength(1);
    // The session's thread is now shown in another terminal.
    t.setCheck({ kind: 'ready', address: 't7', turn: 1 });
    await t.reporter.tick();
    expect(t.terminals).toEqual(['t1', 't7']);
    // The same wait, with the time it began.
    expect(t.reports[1]).toEqual(t.reports[0]);
    expect(t.store.entries.get(SESSION)?.terminal).toBe('t7');
    await t.reporter.tick();
    expect(t.reports).toHaveLength(2);
    // Clearing it names no terminal.
    t.setTerminal(terminal('working'));
    await t.reporter.tick();
    expect(t.reports[2]?.[1]).toBe('none');
    expect(t.terminals[2]).toBeUndefined();
  });

  it('clears a wait LCARS refuses to keep, then leaves it alone', async () => {
    const t = harness({
      stored: {
        [SESSION]: {
          attention: 'blocked',
          since: '2026-12-25T11:00:00.000Z',
          reportedAt: new Date(T0).toISOString(),
        },
      },
    });
    t.setTerminal(terminal('blocked'));
    t.setResult({
      ok: false,
      error: 'forbidden',
      message: 'ended',
      retryable: false,
    });
    t.advance(ATTENTION_CONFIRM_MS);
    await t.reporter.tick();
    // LCARS still holds the document it would not confirm.
    expect(t.store.entries.has(SESSION)).toBe(true);
    t.setResult({ ok: true, value: { recorded: true } });
    await t.reporter.tick();
    expect(t.reports.map(([, attention]) => attention)).toEqual([
      'blocked',
      'none',
    ]);
    expect(t.store.entries.has(SESSION)).toBe(false);
    t.advance(ATTENTION_CONFIRM_MS);
    await t.reporter.tick();
    expect(t.reports).toHaveLength(2);
  });

  it('clears a reported wait at once when its dialog is answered', async () => {
    const t = harness({
      stored: {
        [SESSION]: {
          attention: 'blocked',
          since: '2026-12-25T11:00:00.000Z',
          reportedAt: REPORTED,
        },
      },
    });
    t.setTerminal(terminal('idle'));
    await t.reporter.tick();
    expect(t.reports).toEqual([[SESSION, 'none', new Date(T0).toISOString()]]);
    expect(t.store.entries.has(SESSION)).toBe(false);
  });

  it('never reports a finished turn, and clears the dialog before it', async () => {
    const t = harness({});
    t.setTerminal(terminal('done'));
    await t.reporter.tick();
    t.advance(ATTENTION_SETTLE_MS);
    await t.reporter.tick();
    expect(t.reports).toEqual([]);
    t.setTerminal(terminal('blocked'));
    await t.reporter.tick();
    t.advance(ATTENTION_SETTLE_MS);
    await t.reporter.tick();
    t.setTerminal(terminal('done'));
    await t.reporter.tick();
    expect(t.reports.map(([, attention]) => attention)).toEqual([
      'blocked',
      'none',
    ]);
    expect(t.store.entries.has(SESSION)).toBe(false);
  });

  it('publishes how many sessions wait, from what LCARS holds', async () => {
    const t = harness({
      stored: {
        [SESSION]: {
          attention: 'blocked',
          since: '2026-12-25T11:00:00.000Z',
          reportedAt: REPORTED,
        },
        refused: {
          attention: 'blocked',
          since: '2026-12-25T11:00:00.000Z',
          reportedAt: REPORTED,
          uncertain: true,
        },
      },
    });
    // Known from the file before the first tick, so a restart shows it.
    expect(t.metrics.sessionAttentionWaiting).toEqual({
      blocked: 1,
    });
    expect(await t.metrics.render()).toContain(
      'lcars_events_agent_session_attention_waiting{attention="blocked"} 1',
    );
    t.setTerminal(terminal('idle'));
    await t.reporter.tick();
    expect(t.metrics.sessionAttentionWaiting).toEqual({
      blocked: 0,
    });
  });

  it('clears a remembered wait whose session ended or whose terminal is gone', async () => {
    const stored = {
      [SESSION]: {
        attention: 'blocked' as const,
        since: '2026-12-25T11:00:00.000Z',
        reportedAt: REPORTED,
      },
    };
    const ended = harness({
      stored,
      sessions: [state({ lastKind: 'end' })],
    });
    await ended.reporter.tick();
    expect(ended.reports.map(([, attention]) => attention)).toEqual(['none']);

    const gone = harness({ stored });
    gone.setCheck({ kind: 'gone', reason: 'terminal-gone' });
    await gone.reporter.tick();
    expect(gone.reports.map(([, attention]) => attention)).toEqual(['none']);
  });

  it('keeps looking at a remembered session whose hook state is no longer recent', async () => {
    const t = harness({
      stored: {
        [SESSION]: {
          attention: 'blocked',
          since: '2026-12-23T11:00:00.000Z',
          reportedAt: REPORTED,
        },
      },
    });
    const old = state();
    t.setSessions([]);
    // listSessions no longer returns it; readSession still does.
    const reporter = new SessionAttentionReporter({
      listSessions: () => [],
      readSession: () => old,
      checkTarget: async () => ({ kind: 'ready', address: 't1', turn: 1 }),
      getTerminal: async () => terminal('blocked'),
      report: async (sessionId, attention, occurredAt) => {
        t.reports.push([sessionId, attention, occurredAt]);
        return { ok: true, value: { recorded: true } };
      },
      store: t.store,
      metrics: t.metrics,
      log: () => undefined,
      now: () => T0,
    });
    await reporter.tick();
    expect(t.reports).toEqual([]);
    expect(t.store.entries.has(SESSION)).toBe(true);
  });

  it('holds what stands while herdr-core does not answer', async () => {
    const t = harness({
      stored: {
        [SESSION]: {
          attention: 'blocked',
          since: '2026-12-25T11:00:00.000Z',
          reportedAt: REPORTED,
        },
      },
    });
    t.setCheck({ kind: 'unavailable' });
    await t.reporter.tick();
    t.setCheck({ kind: 'ready', address: 't1', turn: 1 });
    t.setTerminal({ ok: false, absent: false, error: 'timeout' });
    await t.reporter.tick();
    t.setTerminal({ ok: false, absent: true });
    await t.reporter.tick();
    expect(t.reports).toEqual([]);
    expect(t.store.entries.has(SESSION)).toBe(true);
    // herdr-core's own word that the terminal is gone does clear it.
    t.setTerminal({ ok: false, absent: false, error: 'not_found' });
    await t.reporter.tick();
    expect(t.reports.map(([, attention]) => attention)).toEqual(['none']);
  });

  it('does not ask again about a terminal found gone until the session has a new hook event', async () => {
    const t = harness({});
    let checks = 0;
    let current = state();
    const reporter = new SessionAttentionReporter({
      listSessions: () => [current],
      readSession: () => current,
      checkTarget: async () => {
        checks += 1;
        return { kind: 'gone', reason: 'terminal-gone' };
      },
      getTerminal: async () => terminal('blocked'),
      report: async () => ({ ok: true, value: { recorded: true } }),
      store: t.store,
      metrics: t.metrics,
      log: () => undefined,
      now: () => T0,
    });
    await reporter.tick();
    await reporter.tick();
    expect(checks).toBe(1);
    current = state({ updatedAt: '2026-12-25T12:00:30.000Z' });
    await reporter.tick();
    expect(checks).toBe(2);
  });

  it('never reports a session outside a herdr-core terminal or a subagent', async () => {
    const t = harness({
      sessions: [
        state({ herdrPaneId: undefined, herdrForeground: undefined }),
        state({ sessionId: `${SESSION}--subagent--abc` }),
      ],
    });
    t.setTerminal(terminal('blocked'));
    await t.reporter.tick();
    t.advance(ATTENTION_SETTLE_MS);
    await t.reporter.tick();
    expect(t.reports).toEqual([]);
  });

  it('retries a failed report with backoff and keeps the original time', async () => {
    const t = harness({});
    t.setTerminal(terminal('blocked'));
    t.setResult({
      ok: false,
      error: 'unavailable',
      message: 'down',
      retryable: true,
    });
    await t.reporter.tick();
    t.advance(ATTENTION_SETTLE_MS);
    await t.reporter.tick();
    expect(t.reports).toHaveLength(1);
    // Not due yet.
    t.advance(ATTENTION_RETRY_INITIAL_MS - 1);
    await t.reporter.tick();
    expect(t.reports).toHaveLength(1);
    t.setResult({ ok: true, value: { recorded: true } });
    t.advance(1);
    await t.reporter.tick();
    expect(t.reports).toHaveLength(2);
    expect(t.reports[1]).toEqual(t.reports[0]);
    expect(t.store.entries.get(SESSION)?.attention).toBe('blocked');
  });

  it('does not repeat a wait LCARS refused, and has nothing to clear', async () => {
    const t = harness({});
    t.setTerminal(terminal('blocked'));
    t.setResult({
      ok: false,
      error: 'forbidden',
      message: 'not this host',
      retryable: false,
    });
    await t.reporter.tick();
    t.advance(ATTENTION_SETTLE_MS);
    await t.reporter.tick();
    t.advance(60_000);
    await t.reporter.tick();
    expect(t.reports).toHaveLength(1);
    expect(t.store.entries.has(SESSION)).toBe(false);
    // LCARS holds nothing, so going back to work sends nothing.
    t.setTerminal(terminal('working'));
    await t.reporter.tick();
    expect(t.reports).toHaveLength(1);
  });

  it('asks once more about a session refused before any of its telemetry arrived', async () => {
    const t = harness({});
    const forbidden = {
      ok: false,
      error: 'forbidden',
      message: 'no such session',
      retryable: false,
    } as const;
    t.setTerminal(terminal('blocked'));
    t.setResult(forbidden);
    await t.reporter.tick();
    t.advance(ATTENTION_SETTLE_MS);
    await t.reporter.tick();
    t.advance(60_000);
    await t.reporter.tick();
    expect(t.reports).toHaveLength(1);
    // Its first telemetry is delivered: LCARS knows the session now.
    t.setSessions([state({ lastDeliveredAt: '2026-12-25T12:01:30.000Z' })]);
    t.setResult({ ok: true, value: { recorded: true } });
    await t.reporter.tick();
    expect(t.reports).toHaveLength(2);
    // The same wait, with the time it began.
    expect(t.reports[1]).toEqual(t.reports[0]);
    expect(t.store.entries.get(SESSION)).toMatchObject({
      attention: 'blocked',
    });
    expect(t.store.entries.get(SESSION)?.uncertain).toBeUndefined();
  });

  it('asks once more when the first delivery happened while LCARS was refusing', async () => {
    const t = harness({});
    t.setTerminal(terminal('blocked'));
    t.setResult({
      ok: false,
      error: 'forbidden',
      message: 'no such session',
      retryable: false,
    });
    // LCARS reads no telemetry, then the hook flusher delivers the first
    // event before the refusal reaches this host.
    t.setDuringReport(() =>
      t.setSessions([state({ lastDeliveredAt: '2026-12-25T12:00:10.000Z' })]),
    );
    await t.reporter.tick();
    t.advance(ATTENTION_SETTLE_MS);
    await t.reporter.tick();
    expect(t.reports).toHaveLength(1);
    t.setDuringReport(undefined);
    t.setResult({ ok: true, value: { recorded: true } });
    await t.reporter.tick();
    expect(t.reports).toHaveLength(2);
    expect(t.reports[1]).toEqual(t.reports[0]);
    expect(t.store.entries.get(SESSION)).toMatchObject({
      attention: 'blocked',
    });
  });

  it('leaves alone a session LCARS refused although its telemetry had arrived', async () => {
    const t = harness({
      sessions: [state({ lastDeliveredAt: '2026-12-25T11:59:00.000Z' })],
    });
    t.setTerminal(terminal('blocked'));
    t.setResult({
      ok: false,
      error: 'forbidden',
      message: 'not this host',
      retryable: false,
    });
    await t.reporter.tick();
    t.advance(ATTENTION_SETTLE_MS);
    await t.reporter.tick();
    // Later deliveries change nothing about why it was refused.
    t.setSessions([state({ lastDeliveredAt: '2026-12-25T12:02:00.000Z' })]);
    t.advance(60_000);
    await t.reporter.tick();
    expect(t.reports).toHaveLength(1);
  });

  it('asks only once more: a second refusal stands', async () => {
    const t = harness({});
    t.setTerminal(terminal('blocked'));
    t.setResult({
      ok: false,
      error: 'forbidden',
      message: 'no such session',
      retryable: false,
    });
    await t.reporter.tick();
    t.advance(ATTENTION_SETTLE_MS);
    await t.reporter.tick();
    for (const deliveredAt of [
      '2026-12-25T12:01:00.000Z',
      '2026-12-25T12:02:00.000Z',
      '2026-12-25T12:03:00.000Z',
    ]) {
      t.setSessions([state({ lastDeliveredAt: deliveredAt })]);
      t.advance(60_000);
      await t.reporter.tick();
    }
    expect(t.reports).toHaveLength(2);
  });

  it('asks again when a refused session waits on something new', async () => {
    const t = harness({});
    t.setCheck({ kind: 'busy', address: 't1', turn: 1, status: 'blocked' });
    t.setTerminal(terminal('blocked', { status_ms: T0 - 1_000 }));
    t.setResult({
      ok: false,
      error: 'forbidden',
      message: 'no telemetry yet',
      retryable: false,
    });
    await t.reporter.tick();
    t.advance(ATTENTION_SETTLE_MS);
    await t.reporter.tick();
    expect(t.reports).toHaveLength(1);
    // The next dialog is a new wait, and this time LCARS takes it.
    t.setResult({ ok: true, value: { recorded: true } });
    t.setTerminal(terminal('blocked', { status_ms: T0 + 12_000 }));
    t.advance(5_000);
    await t.reporter.tick();
    t.advance(ATTENTION_SETTLE_MS);
    await t.reporter.tick();
    expect(t.reports.at(-1)).toEqual([
      SESSION,
      'blocked',
      new Date(T0 + 12_000).toISOString(),
    ]);
  });

  it('treats an identity or routing failure as an outage, never as a refusal', async () => {
    for (const error of ['unauthorized', 'not-found'] as const) {
      const t = harness({});
      t.setTerminal(terminal('blocked'));
      t.setResult({ ok: false, error, message: 'no', retryable: false });
      await t.reporter.tick();
      t.advance(ATTENTION_SETTLE_MS);
      await t.reporter.tick();
      expect(t.reports).toHaveLength(1);
      t.setResult({ ok: true, value: { recorded: true } });
      t.advance(ATTENTION_RETRY_INITIAL_MS);
      await t.reporter.tick();
      expect(t.reports).toHaveLength(2);
      expect(t.store.entries.get(SESSION)).toMatchObject({
        attention: 'blocked',
      });
      expect(t.store.entries.get(SESSION)?.uncertain).toBeUndefined();
    }
  });

  it('reports the next dialog as a new wait when it follows within one look', async () => {
    const t = harness({
      stored: {
        [SESSION]: {
          attention: 'blocked',
          since: new Date(T0 - 60_000).toISOString(),
          reportedAt: REPORTED,
        },
      },
    });
    t.setCheck({ kind: 'busy', address: 't1', turn: 1, status: 'blocked' });
    // The same dialog: nothing to say.
    t.setTerminal(terminal('blocked', { status_ms: T0 - 60_000 }));
    await t.reporter.tick();
    expect(t.reports).toEqual([]);
    // Answered, and another opened before the next tick.
    t.setTerminal(terminal('blocked', { status_ms: T0 + 4_000 }));
    t.advance(5_000);
    await t.reporter.tick();
    expect(t.reports).toEqual([]);
    t.advance(ATTENTION_SETTLE_MS);
    await t.reporter.tick();
    expect(t.reports).toEqual([
      [SESSION, 'blocked', new Date(T0 + 4_000).toISOString()],
    ]);
    expect(t.store.entries.get(SESSION)?.since).toBe(
      new Date(T0 + 4_000).toISOString(),
    );
  });

  it('clears a wait whose report got no answer once it is answered', async () => {
    const t = harness({});
    t.setTerminal(terminal('blocked'));
    // LCARS may have stored it before the answer was lost.
    t.setResult({
      ok: false,
      error: 'unavailable',
      message: 'timed out',
      retryable: true,
    });
    await t.reporter.tick();
    t.advance(ATTENTION_SETTLE_MS);
    await t.reporter.tick();
    expect(t.store.entries.get(SESSION)).toMatchObject({ uncertain: true });
    t.setResult({ ok: true, value: { recorded: true } });
    t.setTerminal(terminal('idle'));
    await t.reporter.tick();
    expect(t.reports.map(([, attention]) => attention)).toEqual([
      'blocked',
      'none',
    ]);
    expect(t.store.entries.has(SESSION)).toBe(false);
  });

  describe('a wait report that got no answer and may land after its clear', () => {
    const unanswered = {
      ok: false,
      error: 'unavailable',
      message: 'timed out',
      retryable: true,
    } as const;
    const answered = { ok: true, value: { recorded: true } } as const;

    /** A wait whose report timed out, then cleared with an answer. */
    async function cleared() {
      const t = harness({});
      t.setTerminal(terminal('blocked'));
      t.setResult(unanswered);
      await t.reporter.tick();
      t.advance(ATTENTION_SETTLE_MS);
      await t.reporter.tick();
      const sentAt = T0 + ATTENTION_SETTLE_MS;
      t.advance(2_000);
      t.setResult(answered);
      t.setTerminal(terminal('idle'));
      await t.reporter.tick();
      expect(t.reports.map(([, attention]) => attention)).toEqual([
        'blocked',
        'none',
      ]);
      return { t, sentAt, clear: t.reports[1]! };
    }

    it('sends the clear again a minute later and once the report can no longer land', async () => {
      const { t, sentAt, clear } = await cleared();
      t.advance(ATTENTION_RECLEAR_MS - 1);
      await t.reporter.tick();
      expect(t.reports).toHaveLength(2);
      t.advance(1);
      await t.reporter.tick();
      // The same clear, with the time it first carried.
      expect(t.reports.slice(2)).toEqual([clear]);
      t.advance(sentAt + ATTENTION_LATE_REPORT_MS - 1 - (T0 + 72_000));
      await t.reporter.tick();
      expect(t.reports).toHaveLength(3);
      t.advance(1);
      await t.reporter.tick();
      expect(t.reports.slice(2)).toEqual([clear, clear]);
      // Then never again, and the host holds nothing throughout.
      t.advance(60 * 60_000);
      await t.reporter.tick();
      expect(t.reports).toHaveLength(4);
      expect(t.store.entries.has(SESSION)).toBe(false);
    });

    it('keeps a newer wait: it begins after the clear, whatever herdr-core says, and the repeat leaves it held', async () => {
      const { t, clear } = await cleared();
      // The same dialog is found again: herdr-core dates its status
      // from before the clear.
      t.advance(5_000);
      t.setTerminal(terminal('blocked', { status_ms: T0 - 60_000 }));
      await t.reporter.tick();
      t.advance(ATTENTION_SETTLE_MS);
      await t.reporter.tick();
      const wait = t.reports[2]!;
      expect(wait[1]).toBe('blocked');
      expect(Date.parse(wait[2])).toBeGreaterThan(Date.parse(clear[2]));
      // The repeated clear is older than that wait, so LCARS ignores it,
      // and this host goes on holding the wait.
      t.advance(ATTENTION_RECLEAR_MS);
      await t.reporter.tick();
      expect(t.reports.slice(3)).toEqual([clear]);
      expect(t.store.entries.get(SESSION)).toMatchObject({
        attention: 'blocked',
        since: wait[2],
      });
    });

    it('drops the repeat when this host holds a wait that is no newer', async () => {
      const { t, clear } = await cleared();
      t.store.entries.set(SESSION, {
        attention: 'blocked',
        since: clear[2],
        reportedAt: clear[2],
        terminal: 't1',
      });
      t.setTerminal(terminal('blocked'));
      t.advance(ATTENTION_LATE_REPORT_MS);
      await t.reporter.tick();
      expect(t.reports.filter(([, attention]) => attention === 'none')).toEqual(
        [clear],
      );
    });

    it('repeats nothing when the report was answered, or is too old to land', async () => {
      const t = harness({});
      t.setTerminal(terminal('blocked'));
      await t.reporter.tick();
      t.advance(ATTENTION_SETTLE_MS);
      await t.reporter.tick();
      t.setTerminal(terminal('idle'));
      await t.reporter.tick();
      t.advance(ATTENTION_LATE_REPORT_MS);
      await t.reporter.tick();
      expect(t.reports.map(([, attention]) => attention)).toEqual([
        'blocked',
        'none',
      ]);

      const old = harness({});
      old.setTerminal(terminal('blocked'));
      old.setResult(unanswered);
      await old.reporter.tick();
      old.advance(ATTENTION_SETTLE_MS);
      await old.reporter.tick();
      // It stands, unanswered, long past when that report could land.
      old.advance(ATTENTION_LATE_REPORT_MS);
      old.setResult(answered);
      await old.reporter.tick();
      old.setTerminal(terminal('idle'));
      await old.reporter.tick();
      const before = old.reports.length;
      old.advance(ATTENTION_LATE_REPORT_MS);
      await old.reporter.tick();
      expect(old.reports).toHaveLength(before);
    });
  });

  it('reports a new wait after a clear that got no answer', async () => {
    const t = harness({
      stored: {
        [SESSION]: {
          attention: 'blocked',
          since: '2026-12-25T11:00:00.000Z',
          reportedAt: REPORTED,
        },
      },
    });
    // LCARS may have cleared it before the answer was lost.
    t.setResult({
      ok: false,
      error: 'unavailable',
      message: 'timed out',
      retryable: true,
    });
    t.setTerminal(terminal('working'));
    await t.reporter.tick();
    expect(t.reports.map(([, attention]) => attention)).toEqual(['none']);
    expect(t.store.entries.get(SESSION)).toMatchObject({ uncertain: true });
    // Another dialog opens before the clear is retried.
    t.setResult({ ok: true, value: { recorded: true } });
    t.setTerminal(terminal('blocked', { status_ms: T0 + 2_000 }));
    t.advance(3_000);
    await t.reporter.tick();
    t.advance(ATTENTION_SETTLE_MS);
    await t.reporter.tick();
    expect(t.reports.at(-1)).toEqual([
      SESSION,
      'blocked',
      new Date(T0 + 2_000).toISOString(),
    ]);
    expect(t.store.entries.get(SESSION)?.uncertain).toBeUndefined();
  });

  it('sends an uncertain wait again after a restart, with its original time', async () => {
    const t = harness({
      stored: {
        [SESSION]: {
          attention: 'blocked',
          since: '2026-12-25T11:00:00.000Z',
          reportedAt: REPORTED,
          uncertain: true,
        },
      },
    });
    // herdr-core gives no time for the status this time.
    t.setTerminal(terminal('blocked'));
    await t.reporter.tick();
    t.advance(ATTENTION_SETTLE_MS);
    await t.reporter.tick();
    expect(t.reports).toEqual([
      [SESSION, 'blocked', '2026-12-25T11:00:00.000Z'],
    ]);
  });
});

describe('fileSessionAttentionStore', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0))
      fs.rmSync(dir, { recursive: true, force: true });
  });

  it("clears what an older agent kept as a finished turn's wait", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'attention-'));
    dirs.push(dir);
    const file = path.join(dir, 'session-attention.json');
    const entry = {
      attention: 'waiting',
      since: '2026-12-25T11:00:00.000Z',
      reportedAt: REPORTED,
    };
    fs.writeFileSync(file, JSON.stringify({ sessions: { [SESSION]: entry } }));
    const t = harness({
      stored: Object.fromEntries(fileSessionAttentionStore(file).entries),
    });
    t.setTerminal(terminal('done'));
    await t.reporter.tick();
    expect(t.reports.map(([, attention]) => attention)).toEqual(['none']);
    expect(t.store.entries.has(SESSION)).toBe(false);

    // A dialog that opens during the first look is a new wait: it settles from
    // the second look and is reported with its own time.
    const dialog = harness({
      stored: Object.fromEntries(fileSessionAttentionStore(file).entries),
    });
    dialog.setTerminal(terminal('blocked', { status_ms: T0 + 1 }));
    await dialog.reporter.tick();
    expect(dialog.reports).toEqual([]);
    dialog.advance(1_000);
    await dialog.reporter.tick();
    expect(dialog.reports).toEqual([]);
    dialog.advance(ATTENTION_SETTLE_MS);
    await dialog.reporter.tick();
    expect(dialog.reports).toEqual([
      [SESSION, 'blocked', new Date(T0 + 1).toISOString()],
    ]);
  });

  it('round-trips reports and drops malformed entries', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'attention-'));
    dirs.push(dir);
    const file = path.join(dir, 'session-attention.json');
    const store = fileSessionAttentionStore(file);
    expect(store.entries.size).toBe(0);
    store.entries.set(SESSION, {
      attention: 'blocked',
      since: '2026-12-25T11:00:00.000Z',
      reportedAt: REPORTED,
    });
    store.save();
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    raw.sessions['bad id!'] = { attention: 'blocked', since: 'x' };
    raw.sessions['22222222-2222-4333-8444-555555555555'] = {
      attention: 'idle',
      since: '2026-12-25T11:00:00.000Z',
      reportedAt: REPORTED,
    };
    fs.writeFileSync(file, JSON.stringify(raw));
    expect([...fileSessionAttentionStore(file).entries]).toEqual([
      [
        SESSION,
        {
          attention: 'blocked',
          since: '2026-12-25T11:00:00.000Z',
          reportedAt: REPORTED,
        },
      ],
    ]);
  });
});
