import {
  renderSessionMessage,
  type SessionMessage,
  type SessionMessageReport,
} from '@agent-lcars/work';
import { describe, expect, it, vi } from 'vitest';

import type { CodexSubmission } from './codex-notice';
import type { InboundDelivery } from './delivery-agent';
import type { HerdrSendResult } from './herdr-core-send';
import {
  OPERATOR_MESSAGE_CONFIRM_MS,
  OPERATOR_REPORT_GIVE_UP_MS,
  OPERATOR_REPORT_RETRY_INITIAL_MS,
  type OperatorMessageEntry,
  OperatorMessageHandler,
} from './operator-message-handler';
import type { ForwardResult } from './subscribe-forwarder';
import type { TargetCheck } from './terminal-target';

const START = Date.parse('2026-12-25T12:00:00.000Z');
const SESSION = '0b6f3c1e-58a3-4a0e-9d7c-2f4e5a6b7c8d';
const MESSAGE: SessionMessage = {
  messageId: '3f2c1b7e-6a55-4d1e-9c0a-8f1f6f1f2a10',
  sessionId: SESSION,
  host: 'pike',
  author: 'octocat',
  text: '/clear\nthen rebase onto main',
  createdAt: '2026-12-25T12:00:00.000Z',
  expiresAt: '2026-12-25T12:05:00.000Z',
};
const READY: TargetCheck = { kind: 'ready', address: 't1', turn: 3 };
const CODEX_READY: TargetCheck = { ...READY, codex: true };
const WORKING: TargetCheck = {
  kind: 'busy',
  address: 't1',
  turn: 3,
  status: 'working',
};

function inbound(
  body: unknown = MESSAGE,
  attributes: Record<string, string> = {
    host: 'pike',
    source: 'operator-message',
    delivery_id: MESSAGE.messageId,
  },
) {
  const message = {
    attributes,
    data: Buffer.from(typeof body === 'string' ? body : JSON.stringify(body)),
    publishTime: new Date(START),
    ack: vi.fn(async () => undefined),
    nack: vi.fn(async () => undefined),
  };
  return message satisfies InboundDelivery;
}

function harness(
  options: {
    entries?: [string, OperatorMessageEntry][];
    accepted?: boolean;
    /** Runs while the Codex queue looks the message up, before it renders. */
    codexLookup?: () => void;
    /** What Codex makes of a rendered message. */
    codex?: () => CodexSubmission;
  } = {},
) {
  let now = START;
  let accepted = options.accepted ?? true;
  let check: TargetCheck | (() => TargetCheck) = READY;
  let sent: HerdrSendResult = { kind: 'sent', started: true };
  let reportResult: ForwardResult<{ recorded: boolean }> = {
    ok: true,
    value: { recorded: true },
  };
  const typed: string[] = [];
  const reports: SessionMessageReport[] = [];
  const counted: string[] = [];
  const reportCounts: string[] = [];
  const logs: Record<string, unknown>[] = [];
  const entries = new Map<string, OperatorMessageEntry>(options.entries);
  const saves = vi.fn();
  const next = vi.fn(async () => 'delivered' as const);
  const handler = new OperatorMessageHandler({
    host: 'pike',
    accepted: () => accepted,
    checkTarget: async () => (typeof check === 'function' ? check() : check),
    send: async (_address, text) => {
      if (sent.kind === 'sent' || sent.kind === 'failed') typed.push(text);
      return sent;
    },
    sendCodex: async (_sessionId, ids, _since, render) => {
      options.codexLookup?.();
      const result = options.codex?.() ?? 'confirmed';
      // The queue could not be read, so nothing is rendered.
      if (result === 'unavailable') return result;
      const text = await render(ids);
      if (text === undefined) return 'declined';
      if (result !== 'refused') typed.push(text);
      return result;
    },
    report: async (report) => {
      reports.push(report);
      return reportResult;
    },
    ledger: { entries, save: saves },
    metrics: {
      countOperatorMessage: (outcome) => counted.push(outcome),
      countOperatorMessageReport: (outcome) => reportCounts.push(outcome),
    },
    log: (fields) => logs.push(fields),
    now: () => now,
    sleep: async (ms) => {
      now += ms;
    },
    next,
  });
  return {
    handler,
    typed,
    reports,
    counted,
    reportCounts,
    logs,
    entries,
    saves,
    next,
    advance: (ms: number) => (now += ms),
    setAccepted: (value: boolean) => (accepted = value),
    setCheck: (value: TargetCheck | (() => TargetCheck)) => (check = value),
    setSent: (value: HerdrSendResult) => (sent = value),
    setReport: (value: ForwardResult<{ recorded: boolean }>) =>
      (reportResult = value),
    outcome: () => entries.get(MESSAGE.messageId)?.outcome,
    reason: () => entries.get(MESSAGE.messageId)?.reason,
  };
}

describe('OperatorMessageHandler', () => {
  it('passes everything that is not an operator message on', async () => {
    const t = harness();
    const notice = inbound(MESSAGE, { host: 'pike', delivery_id: 'd1' });
    expect(await t.handler.handle(notice)).toBe('delivered');
    expect(t.next).toHaveBeenCalledWith(notice);
    expect(t.typed).toEqual([]);
  });

  it('types a message once at the prompt, behind its own first line, and reports it', async () => {
    const t = harness();
    const message = inbound();
    expect(await t.handler.handle(message)).toBe('delivered');
    expect(t.typed).toEqual([renderSessionMessage(MESSAGE)]);
    expect(t.typed[0]).toMatch(
      /^\[lcars-operator\] octocat sent this from the LCARS Console:\n\/clear\n/u,
    );
    expect(message.ack).toHaveBeenCalledTimes(1);
    await t.handler.tick();
    expect(t.reports).toEqual([
      {
        sessionId: SESSION,
        messageId: MESSAGE.messageId,
        outcome: 'delivered',
        occurredAt: '2026-12-25T12:00:00.000Z',
      },
    ]);
    expect(t.counted).toEqual(['delivered']);
    expect(t.reportCounts).toEqual(['reported']);
    // Nothing the operator wrote is kept or logged on the host.
    expect(JSON.stringify([...t.entries])).not.toContain('rebase');
    expect(JSON.stringify(t.logs)).not.toContain('rebase');
  });

  it('acknowledges before it types, and types nothing when it cannot', async () => {
    const t = harness();
    const message = inbound();
    const order: string[] = [];
    message.ack.mockImplementation(async () => {
      order.push(`ack typed=${t.typed.length}`);
    });
    await t.handler.handle(message);
    expect(order).toEqual(['ack typed=0']);

    const refused = harness();
    const lost = inbound();
    lost.ack.mockRejectedValue(new Error('ack lost'));
    expect(await refused.handler.handle(lost)).toBe('retried');
    expect(refused.typed).toEqual([]);
    expect(refused.entries.size).toBe(0);
    expect(lost.nack).toHaveBeenCalled();
  });

  it('never types a message twice: a redelivery is a duplicate', async () => {
    const t = harness();
    await t.handler.handle(inbound());
    const again = inbound();
    expect(await t.handler.handle(again)).toBe('duplicate');
    expect(again.ack).toHaveBeenCalled();
    expect(t.typed).toHaveLength(1);
  });

  it('does not retype a message that started no turn', async () => {
    const t = harness();
    t.setSent({ kind: 'sent', started: null });
    await t.handler.handle(inbound());
    expect(t.typed).toHaveLength(1);
    expect(t.outcome()).toBe('unconfirmed');
  });

  it('confirms a turn that herdr-core could not vouch for', async () => {
    const t = harness();
    t.setSent({ kind: 'sent', started: false });
    let looks = 0;
    t.setCheck(() => (++looks > 2 ? WORKING : READY));
    await t.handler.handle(inbound());
    expect(t.outcome()).toBe('delivered');
    expect(OPERATOR_MESSAGE_CONFIRM_MS).toBeGreaterThan(2_000);
  });

  it('refuses when the host has messages turned off, and types nothing', async () => {
    const t = harness({ accepted: false });
    expect(await t.handler.handle(inbound())).toBe('undeliverable');
    expect(t.typed).toEqual([]);
    expect(t.outcome()).toBe('refused');
    await t.handler.tick();
    expect(t.reports[0]?.outcome).toBe('refused');
  });

  it('stops waiting when the operator turns messages off', async () => {
    const t = harness();
    let looks = 0;
    t.setCheck(() => {
      if (++looks === 3) t.setAccepted(false);
      return WORKING;
    });
    await t.handler.handle(inbound());
    expect(t.outcome()).toBe('refused');
    expect(t.typed).toEqual([]);
  });

  it('does not type a message that arrives after its expiry', async () => {
    const t = harness();
    t.advance(5 * 60_000);
    await t.handler.handle(inbound());
    expect(t.typed).toEqual([]);
    expect(t.outcome()).toBe('expired');
  });

  it('types nothing when the host sleeps past the expiry and wakes to a ready prompt', async () => {
    const t = harness();
    let looks = 0;
    t.setCheck(() => {
      if (++looks === 1) return WORKING;
      // The two-second wait took hours.
      t.advance(3 * 60 * 60_000);
      return READY;
    });
    await t.handler.handle(inbound());
    expect(looks).toBe(2);
    expect(t.typed).toEqual([]);
    expect(t.outcome()).toBe('busy');
  });

  it('types nothing when the first look at the terminal outlasts the expiry', async () => {
    const t = harness();
    t.setCheck(() => {
      t.advance(5 * 60_000);
      return READY;
    });
    await t.handler.handle(inbound());
    expect(t.typed).toEqual([]);
    expect(t.outcome()).toBe('expired');
  });

  it('types nothing when messages are turned off during the look at the terminal', async () => {
    const t = harness();
    t.setCheck(() => {
      t.setAccepted(false);
      return READY;
    });
    await t.handler.handle(inbound());
    expect(t.typed).toEqual([]);
    expect(t.outcome()).toBe('refused');
  });

  it('queues a Codex message through its own queue', async () => {
    const t = harness();
    t.setCheck(CODEX_READY);
    await t.handler.handle(inbound());
    expect(t.typed).toHaveLength(1);
    expect(t.outcome()).toBe('delivered');
  });

  it.each([
    ['queued', 'unconfirmed', undefined, 1],
    ['refused', 'failed', 'codex-refused', 0],
    ['unknown', 'failed', 'send-failed', 1],
  ] as const)(
    'settles a Codex message that was %s as %s (%s), once',
    async (codex, outcome, reason, typed) => {
      let attempts = 0;
      const t = harness({
        codex: () => {
          attempts += 1;
          return codex;
        },
      });
      t.setCheck(CODEX_READY);
      await t.handler.handle(inbound());
      expect(attempts).toBe(1);
      expect(t.typed).toHaveLength(typed);
      expect(t.outcome()).toBe(outcome);
      expect(t.reason()).toBe(reason);
    },
  );

  it('keeps trying a Codex queue it cannot read, and says so when the message expires', async () => {
    let attempts = 0;
    const t = harness({
      codex: () => {
        attempts += 1;
        return 'unavailable';
      },
    });
    t.setCheck(CODEX_READY);
    await t.handler.handle(inbound());
    expect(attempts).toBeGreaterThan(1);
    expect(t.typed).toEqual([]);
    expect(t.outcome()).toBe('failed');
    expect(t.reason()).toBe('codex-unavailable');
  });

  it('submits nothing to Codex when its queue lookup outlasts the expiry', async () => {
    const t = harness({ codexLookup: () => t.advance(5 * 60_000) });
    t.setCheck(CODEX_READY);
    await t.handler.handle(inbound());
    expect(t.typed).toEqual([]);
    expect(t.outcome()).toBe('expired');
  });

  it('submits nothing to Codex when messages are turned off during its queue lookup', async () => {
    const t = harness({ codexLookup: () => t.setAccepted(false) });
    t.setCheck(CODEX_READY);
    await t.handler.handle(inbound());
    expect(t.typed).toEqual([]);
    expect(t.outcome()).toBe('refused');
  });

  it('waits for a working session, and types when it reaches its prompt', async () => {
    const t = harness();
    let looks = 0;
    t.setCheck(() => (++looks > 3 ? READY : WORKING));
    await t.handler.handle(inbound());
    expect(t.typed).toHaveLength(1);
    expect(t.outcome()).toBe('delivered');
  });

  it('gives up as busy when the session works until the message expires', async () => {
    const t = harness();
    t.setCheck(WORKING);
    await t.handler.handle(inbound());
    expect(t.typed).toEqual([]);
    expect(t.outcome()).toBe('busy');
  });

  it('treats a dialog herdr-core refuses to type over as busy', async () => {
    const t = harness();
    t.setSent({ kind: 'refused', error: 'blocked' });
    await t.handler.handle(inbound());
    expect(t.typed).toEqual([]);
    expect(t.outcome()).toBe('busy');
  });

  it('reports why a session cannot be typed into', async () => {
    const t = harness();
    t.setCheck({ kind: 'gone', reason: 'session-ended' });
    await t.handler.handle(inbound());
    expect(t.outcome()).toBe('undeliverable');
    expect(t.reason()).toBe('session-ended');

    const closed = harness();
    closed.setSent({ kind: 'gone', error: 'not_found' });
    await closed.handler.handle(inbound());
    expect(closed.reason()).toBe('terminal-gone');
  });

  it('never sends again after a send whose effect is unknown', async () => {
    const t = harness();
    t.setSent({ kind: 'failed', error: 'exit_1' });
    await t.handler.handle(inbound());
    expect(t.typed).toHaveLength(1);
    expect(t.outcome()).toBe('failed');
    expect(t.reason()).toBe('send-failed');
  });

  it('fails when the terminal cannot be read until the message expires', async () => {
    const t = harness();
    t.setCheck({ kind: 'unavailable' });
    await t.handler.handle(inbound());
    expect(t.outcome()).toBe('failed');
    expect(t.reason()).toBe('terminal-unavailable');
  });

  it.each([
    ['not JSON', 'nope', undefined],
    ['another host in the body', { ...MESSAGE, host: 'laforge' }, undefined],
    [
      'another host in the attributes',
      MESSAGE,
      {
        host: 'laforge',
        source: 'operator-message',
        delivery_id: MESSAGE.messageId,
      },
    ],
    [
      'a delivery id that is not its own',
      MESSAGE,
      { host: 'pike', source: 'operator-message', delivery_id: 'other' },
    ],
    ['a control character', { ...MESSAGE, text: 'a\u001b[2Jb' }, undefined],
    ['an unknown field', { ...MESSAGE, command: 'rm' }, undefined],
    [
      'a body over the size limit',
      JSON.stringify(MESSAGE) + ' '.repeat(70_000),
      undefined,
    ],
  ])('discards a message with %s', async (_name, body, attributes) => {
    const t = harness();
    const message = inbound(body, attributes);
    expect(await t.handler.handle(message)).toBe('invalid');
    expect(message.ack).toHaveBeenCalled();
    expect(t.typed).toEqual([]);
    expect(t.entries.size).toBe(0);
    expect(t.counted).toEqual(['invalid']);
  });

  it('settles a message a restart cut off as failed, and never types it', async () => {
    const t = harness({
      entries: [[MESSAGE.messageId, { sessionId: SESSION, at: START - 1_000 }]],
    });
    expect(t.outcome()).toBe('failed');
    expect(t.reason()).toBe('interrupted');
    expect(await t.handler.handle(inbound())).toBe('duplicate');
    expect(t.typed).toEqual([]);
  });

  it('keeps an outcome until the Console has it, with a growing delay', async () => {
    const t = harness();
    t.setReport({
      ok: false,
      error: 'unavailable',
      message: 'down',
      retryable: true,
    });
    await t.handler.handle(inbound());
    await t.handler.tick();
    expect(t.reportCounts).toEqual(['retried']);
    await t.handler.tick();
    expect(t.reports).toHaveLength(1);
    t.advance(OPERATOR_REPORT_RETRY_INITIAL_MS);
    t.setReport({ ok: true, value: { recorded: true } });
    await t.handler.tick();
    expect(t.reportCounts).toEqual(['retried', 'reported']);
    t.advance(60 * 60_000);
    await t.handler.tick();
    expect(t.reports).toHaveLength(2);
  });

  it('stops reporting an outcome the Console refuses or never takes', async () => {
    const t = harness();
    t.setReport({
      ok: false,
      error: 'forbidden',
      message: 'no such message',
      retryable: false,
    });
    await t.handler.handle(inbound());
    await t.handler.tick();
    expect(t.reportCounts).toEqual(['rejected']);
    t.advance(60 * 60_000);
    await t.handler.tick();
    expect(t.reports).toHaveLength(1);

    const stale = harness({
      entries: [
        [
          MESSAGE.messageId,
          {
            sessionId: SESSION,
            at: START - OPERATOR_REPORT_GIVE_UP_MS - 1,
            outcome: 'delivered',
            occurredAt: '2026-12-24T11:00:00.000Z',
          },
        ],
      ],
    });
    await stale.handler.tick();
    expect(stale.reports).toEqual([]);
    expect(stale.reportCounts).toEqual(['rejected']);
  });

  it('types messages to one session in arrival order', async () => {
    const t = harness();
    const second: SessionMessage = {
      ...MESSAGE,
      messageId: '9a2c1b7e-6a55-4d1e-9c0a-8f1f6f1f2a11',
      text: 'second',
    };
    await Promise.all([
      t.handler.handle(inbound()),
      t.handler.handle(
        inbound(second, {
          host: 'pike',
          source: 'operator-message',
          delivery_id: second.messageId,
        }),
      ),
    ]);
    expect(t.typed.map((text) => text.split('\n').at(-1))).toEqual([
      'then rebase onto main',
      'second',
    ]);
  });
});
