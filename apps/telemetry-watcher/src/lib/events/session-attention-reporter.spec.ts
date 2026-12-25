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
  ATTENTION_RETRY_INITIAL_MS,
  ATTENTION_SETTLE_MS,
  attentionFromTerminal,
  fileSessionAttentionStore,
  type ReportedAttention,
  SessionAttentionReporter,
  type SessionAttentionStore,
} from './session-attention-reporter';
import type { ForwardResult } from './subscribe-forwarder';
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
  let saves = 0;
  const store: SessionAttentionStore = {
    entries: new Map(Object.entries(options.stored ?? {})),
    save: () => {
      saves += 1;
    },
  };
  const metrics = new DeliveryMetrics();
  const reporter = new SessionAttentionReporter({
    listSessions: () => sessions,
    readSession: (id) => sessions.find((s) => s.sessionId === id),
    checkTarget: async () => check,
    getTerminal: async () => answer,
    report: async (sessionId, attention, occurredAt) => {
      reports.push([sessionId, attention, occurredAt]);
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

  it('reads an unseen finished or failed turn in a root terminal as waiting', () => {
    for (const status of ['done', 'error'])
      expect(
        attentionFromTerminal({
          state: 'live',
          parent: null,
          status: { state: status },
        }),
      ).toEqual({ attention: 'waiting', sinceMs: undefined });
  });

  it('leaves a worker that finished to its parent', () => {
    expect(
      attentionFromTerminal({
        state: 'live',
        parent: 't9',
        status: { state: 'done' },
      }),
    ).toEqual({ attention: 'none' });
  });

  it('reads a seen prompt, a working turn and a finished terminal as none', () => {
    for (const status of ['idle', 'working', 'unknown'])
      expect(
        attentionFromTerminal({ state: 'live', status: { state: status } }),
      ).toEqual({ attention: 'none' });
    expect(
      attentionFromTerminal({ state: 'finished', status: { state: 'done' } }),
    ).toEqual({ attention: 'none' });
  });

  it('gives no answer for something that is not a terminal', () => {
    expect(attentionFromTerminal('nope')).toBeUndefined();
  });
});

describe('SessionAttentionReporter', () => {
  it('reports a wait once it has held for the settle time, with when it began', async () => {
    const t = harness({});
    t.setTerminal(terminal('done', { status_ms: T0 - 4_000 }));
    await t.reporter.tick();
    expect(t.reports).toEqual([]);
    t.advance(ATTENTION_SETTLE_MS);
    await t.reporter.tick();
    expect(t.reports).toEqual([
      [SESSION, 'waiting', new Date(T0 - 4_000).toISOString()],
    ]);
    expect(t.store.entries.get(SESSION)).toEqual({
      attention: 'waiting',
      since: new Date(T0 - 4_000).toISOString(),
      reportedAt: new Date(T0 + ATTENTION_SETTLE_MS).toISOString(),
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
          attention: 'waiting',
          since: '2026-12-25T11:00:00.000Z',
          reportedAt: new Date(T0).toISOString(),
        },
      },
    });
    t.setTerminal(terminal('done'));
    t.advance(ATTENTION_CONFIRM_MS - 1);
    await t.reporter.tick();
    expect(t.reports).toEqual([]);
    t.advance(1);
    await t.reporter.tick();
    expect(t.reports).toEqual([
      [SESSION, 'waiting', '2026-12-25T11:00:00.000Z'],
    ]);
    expect(t.store.entries.get(SESSION)?.reportedAt).toBe(
      new Date(T0 + ATTENTION_CONFIRM_MS).toISOString(),
    );
    await t.reporter.tick();
    expect(t.reports).toHaveLength(1);
  });

  it('stops confirming a wait LCARS no longer takes', async () => {
    const t = harness({
      stored: {
        [SESSION]: {
          attention: 'waiting',
          since: '2026-12-25T11:00:00.000Z',
          reportedAt: new Date(T0).toISOString(),
        },
      },
    });
    t.setTerminal(terminal('done'));
    t.setResult({
      ok: false,
      error: 'forbidden',
      message: 'ended',
      retryable: false,
    });
    t.advance(ATTENTION_CONFIRM_MS);
    await t.reporter.tick();
    t.advance(ATTENTION_CONFIRM_MS);
    await t.reporter.tick();
    expect(t.reports).toHaveLength(1);
    expect(t.store.entries.get(SESSION)).toMatchObject({ rejected: true });
  });

  it('does not report a wait that ends before it settles', async () => {
    const t = harness({});
    t.setTerminal(terminal('done'));
    await t.reporter.tick();
    t.advance(ATTENTION_SETTLE_MS / 2);
    t.setTerminal(terminal('working'));
    await t.reporter.tick();
    t.advance(ATTENTION_SETTLE_MS);
    await t.reporter.tick();
    expect(t.reports).toEqual([]);
  });

  it('clears a reported wait at once when the operator looks at it', async () => {
    const t = harness({
      stored: {
        [SESSION]: {
          attention: 'waiting',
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

  it('reports a dialog that replaces a wait', async () => {
    const t = harness({
      stored: {
        [SESSION]: {
          attention: 'waiting',
          since: '2026-12-25T11:00:00.000Z',
          reportedAt: REPORTED,
        },
      },
    });
    t.setCheck({ kind: 'busy', address: 't1', turn: 2, status: 'blocked' });
    t.setTerminal(terminal('blocked'));
    await t.reporter.tick();
    t.advance(ATTENTION_SETTLE_MS);
    await t.reporter.tick();
    expect(t.reports.map(([, attention]) => attention)).toEqual(['blocked']);
    expect(t.store.entries.get(SESSION)?.attention).toBe('blocked');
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
          attention: 'waiting',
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
      getTerminal: async () => terminal('done'),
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
          attention: 'waiting',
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
      getTerminal: async () => terminal('done'),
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
    t.setTerminal(terminal('done'));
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
    expect(t.store.entries.get(SESSION)?.attention).toBe('waiting');
  });

  it('does not repeat a refused report, and clears it locally', async () => {
    const t = harness({});
    t.setTerminal(terminal('done'));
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
    expect(t.store.entries.get(SESSION)).toMatchObject({ rejected: true });
    // LCARS holds nothing, so going back to work sends nothing.
    t.setTerminal(terminal('working'));
    await t.reporter.tick();
    expect(t.reports).toHaveLength(1);
    expect(t.store.entries.has(SESSION)).toBe(false);
  });
});

describe('fileSessionAttentionStore', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0))
      fs.rmSync(dir, { recursive: true, force: true });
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
