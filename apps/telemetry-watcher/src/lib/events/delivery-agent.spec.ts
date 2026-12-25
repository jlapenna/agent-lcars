import { describe, expect, it, vi } from 'vitest';

import { deliverCodexNotice } from './codex-notice';
import type { DeliveredStore } from './delivered-store';
import {
  DeliveryAgent,
  type DeliveryAgentDependencies,
  type InboundDelivery,
} from './delivery-agent';
import type { HerdrSendResult } from './herdr-core-send';
import { DeliveryMetrics } from './metrics';
import { memorySubscriptionLedger } from './subscription-ledger';
import type { TargetCheck } from './terminal-target';
import {
  DELIVERY_ID,
  deliveryBody,
  deliveryMessage,
  HOST,
  SESSION,
} from './test-fixtures';

const PUBLISHED = Date.parse('2026-11-25T12:00:00.000Z');
const READY = { kind: 'ready', address: 't36', turn: 4 } as const;
const WORKING: TargetCheck = {
  kind: 'busy',
  address: 't36',
  turn: 4,
  status: 'working',
};
const BLOCKED: TargetCheck = { ...WORKING, status: 'blocked' };
const STARTED: TargetCheck = { ...WORKING, turn: 4 };
const ADVANCED: TargetCheck = { kind: 'ready', address: 't36', turn: 5 };

interface Harness {
  agent: DeliveryAgent;
  deps: DeliveryAgentDependencies;
  metrics: DeliveryMetrics;
  logs: Record<string, unknown>[];
  sent: string[];
  recorded: Map<string, number>;
  onUndeliverable: ReturnType<typeof vi.fn>;
  clock: { t: number };
}

/** A fake clock that sleeping advances, a scripted terminal, and fakes for
 * everything else. The last scripted check repeats. */
function harness(
  checks: TargetCheck[],
  sends: HerdrSendResult[] = [{ kind: 'sent', started: true }],
  overrides: Partial<DeliveryAgentDependencies> = {},
): Harness {
  const clock = { t: PUBLISHED + 2_000 };
  const metrics = new DeliveryMetrics();
  const logs: Record<string, unknown>[] = [];
  const sent: string[] = [];
  const recorded = new Map<string, number>();
  const delivered: DeliveredStore = {
    has: (id) => recorded.has(id),
    record: (id, at) => recorded.set(id, at),
  };
  let check = 0;
  let send = 0;
  const onUndeliverable = vi.fn(async () => undefined);
  const deps: DeliveryAgentDependencies = {
    host: HOST,
    checkTarget: vi.fn(async (sessionId: string) => {
      expect(sessionId).toBe(SESSION);
      return checks[Math.min(check++, checks.length - 1)];
    }),
    hooks: {
      offer: vi.fn(async (_sessionId, _address, render) => {
        const text = render();
        if (!text) return 'waiting' as const;
        sent.push(text);
        return 'delivered' as const;
      }),
    },
    send: vi.fn(async (address: string, text: string) => {
      expect(address).toBe('t36');
      sent.push(text);
      return sends[Math.min(send++, sends.length - 1)];
    }),
    delivered,
    onUndeliverable,
    metrics,
    log: (record) => logs.push(record),
    now: () => clock.t,
    sleep: async (ms) => {
      clock.t += ms;
    },
    ...overrides,
  };
  return {
    agent: new DeliveryAgent(deps),
    deps,
    metrics,
    logs,
    sent,
    recorded,
    onUndeliverable,
    clock,
  };
}

function inbound(message = deliveryMessage()): InboundDelivery & {
  ack: ReturnType<typeof vi.fn>;
  nack: ReturnType<typeof vi.fn>;
} {
  return {
    ...message,
    publishTime: new Date(PUBLISHED),
    ack: vi.fn(async () => undefined),
    nack: vi.fn(async () => undefined),
  };
}

describe('DeliveryAgent', () => {
  it('isolates terminal delivery and native receipts when a watch ID is reused', async () => {
    const h = harness([READY]);
    const first = '2026-11-25T10:00:00.000Z';
    const second = '2026-11-25T11:00:00.000Z';
    const notice = (subscriptionCreatedAt: string) =>
      inbound(deliveryMessage(deliveryBody({ subscriptionCreatedAt })));
    expect(await h.agent.handle(notice(first))).toBe('delivered');
    const restarted = new DeliveryAgent(h.deps);
    expect(await restarted.handle(notice(second))).toBe('delivered');
    expect(await restarted.handle(notice(first))).toBe('duplicate');
    expect(h.sent).toHaveLength(2);
    expect(h.sent[1]).toContain('Subscription sub123 has ended.');
  });

  it('keeps a replacement watch live after cancellation of the old registration', async () => {
    const h = harness([READY]);
    const first = '2026-11-25T10:00:00.000Z';
    const second = '2026-11-25T11:00:00.000Z';
    h.agent.cancelSubscription('sub123', first);
    const notice = (subscriptionCreatedAt: string) =>
      inbound(deliveryMessage(deliveryBody({ subscriptionCreatedAt })));
    expect(await h.agent.handle(notice(first))).toBe('dropped');
    expect(await h.agent.handle(notice(second))).toBe('delivered');
    expect(h.sent).toHaveLength(1);
  });

  it('cancels an unconfirmed terminal delivery even after restart', async () => {
    const subscriptions = memorySubscriptionLedger();
    const h = harness([BLOCKED], undefined, {
      subscriptions,
      options: { holdMs: 1 },
    });
    const createdAt = '2026-11-25T10:00:00.000Z';
    const notice = () =>
      inbound(
        deliveryMessage(deliveryBody({ subscriptionCreatedAt: createdAt })),
      );
    expect(await h.agent.handle(notice())).toBe('retried');
    expect(h.agent.lastSubscriptionRecord('sub123')?.reason).toBe('ended');
    h.agent.cancelSubscription('sub123', createdAt);
    const next = harness([READY], undefined, { subscriptions });
    expect(await next.agent.handle(notice())).toBe('dropped');
    expect(next.sent).toHaveLength(0);
  });

  it('submits to an attached session without looking at its terminal', async () => {
    const submit = vi.fn(async (_id, ids: readonly string[], render) => {
      expect(render(ids)).toContain('[lcars-event]');
      return 'delivered' as const;
    });
    const h = harness([READY], undefined, {
      native: { target: () => 'working', submit },
    });
    const message = inbound();
    expect(await h.agent.handle(message)).toBe('delivered');
    expect(message.ack).toHaveBeenCalledOnce();
    expect(h.deps.checkTarget).not.toHaveBeenCalled();
    expect(h.sent).toEqual([]);
    expect(h.logs).toContainEqual(
      expect.objectContaining({ outcome: 'delivered', channel: 'native' }),
    );
    expect(await h.agent.handle(inbound())).toBe('duplicate');
  });

  it('releases a notice an attached session holds but has not taken in', async () => {
    const h = harness([READY], undefined, {
      native: { target: () => 'working', submit: async () => 'pending' },
    });
    const message = inbound();
    expect(await h.agent.handle(message)).toBe('retried');
    expect(message.nack).toHaveBeenCalledOnce();
    expect(h.sent).toEqual([]);
  });

  it('steers a running Codex turn before it offers the hook', async () => {
    const h = harness(
      [{ ...WORKING, codex: true, acceptsRunning: true }],
      undefined,
      {
        steerCodex: async (_id, ids, _since, render) => {
          expect(render(ids)).toContain('[lcars-event]');
          return 'delivered';
        },
      },
    );
    expect(await h.agent.handle(inbound())).toBe('delivered');
    expect(h.deps.hooks?.offer).not.toHaveBeenCalled();
    expect(h.logs).toContainEqual(
      expect.objectContaining({ outcome: 'delivered', channel: 'codex-steer' }),
    );
  });

  it('uses the hook when the Codex turn cannot be steered', async () => {
    const h = harness(
      [{ ...WORKING, codex: true, acceptsRunning: true }],
      undefined,
      { steerCodex: async () => 'unavailable' },
    );
    expect(await h.agent.handle(inbound())).toBe('delivered');
    expect(h.sent).toHaveLength(1);
    expect(h.logs).toContainEqual(
      expect.objectContaining({ outcome: 'delivered', channel: 'hook' }),
    );
  });

  it('looks for the receipt of an unconfirmed steer instead of repeating it', async () => {
    const submitted = new Map<string, number>();
    const steerCodex = vi.fn(async () => 'unconfirmed' as const);
    const h = harness(
      [{ ...WORKING, codex: true, acceptsRunning: true }],
      undefined,
      {
        steerCodex,
        options: { holdMs: 100 },
        codexSubmissions: {
          has: (id) => submitted.has(id),
          recordedAt: (id) => submitted.get(id),
          record: (id, at) => void submitted.set(id, at),
        },
      },
    );
    expect(await h.agent.handle(inbound())).toBe('retried');
    expect(await h.agent.handle(inbound())).toBe('retried');
    expect(steerCodex).toHaveBeenCalledOnce();
    expect(h.deps.hooks?.offer).not.toHaveBeenCalled();
  });

  it('uses the terminal once a session that dropped does not come back', async () => {
    const targets = ['settling', 'settling', undefined] as const;
    let look = 0;
    const h = harness([READY], undefined, {
      native: {
        target: () => targets[Math.min(look++, 2)],
        submit: async () => 'waiting',
      },
    });
    expect(await h.agent.handle(inbound())).toBe('delivered');
    expect(h.sent).toHaveLength(1);
    expect(h.logs).toContainEqual(
      expect.objectContaining({ outcome: 'delivered', channel: 'terminal' }),
    );
  });

  it('types the locally rendered notice into an idle session, then acks', async () => {
    const h = harness([READY]);
    const message = inbound();
    expect(await h.agent.handle(message)).toBe('delivered');
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0]).toContain(
      '[lcars-event] lcars:session:other-session ended',
    );
    expect(message.ack).toHaveBeenCalledTimes(1);
    expect(message.nack).not.toHaveBeenCalled();
    expect(h.recorded.has(DELIVERY_ID)).toBe(true);
    expect(h.metrics.deliveries.get('delivered')).toBe(1);
    expect(await h.metrics.render()).toContain(
      'lcars_events_agent_delivery_latency_seconds_bucket{le="5"} 1',
    );
    expect(h.metrics.inFlight).toBe(0);
  });

  it('settles overlapping receipts after one submission to a running turn', async () => {
    const h = harness(
      [{ ...WORKING, acceptsRunning: true }],
      [{ kind: 'sent', started: false }],
    );
    const a = inbound(),
      b = inbound();
    expect(await Promise.all([h.agent.handle(a), h.agent.handle(b)])).toEqual([
      'delivered',
      'duplicate',
    ]);
    expect(h.sent).toHaveLength(1);
    expect(h.deps.send).not.toHaveBeenCalled();
    expect(a.ack).toHaveBeenCalledOnce();
    expect(b.ack).toHaveBeenCalledOnce();
  });

  it('never logs the notice', async () => {
    const h = harness([READY]);
    await h.agent.handle(inbound());
    const text = JSON.stringify(h.logs);
    expect(text).not.toContain('[lcars-event]');
    expect(text).not.toContain('https://');
    expect(h.logs.at(-1)).toMatchObject({
      msg: 'delivered',
      deliveryId: DELIVERY_ID,
      sessionId: SESSION,
      key: 'lcars:session:other-session',
      kind: 'ended',
    });
  });

  it('waits with backoff while the session works or sits on an approval prompt', async () => {
    const h = harness([WORKING, BLOCKED, WORKING, READY]);
    const message = inbound();
    expect(await h.agent.handle(message)).toBe('delivered');
    expect(h.sent).toHaveLength(1);
    // 2 s, 4 s, 8 s of backoff before the session was free.
    expect(h.clock.t - (PUBLISHED + 2_000)).toBe(14_000);
    expect(message.ack).toHaveBeenCalledTimes(1);
  });

  it('releases the delivery to Pub/Sub when the session stays busy past the hold', async () => {
    const h = harness([WORKING], [], {
      options: { holdMs: 60_000 },
    });
    const message = inbound();
    expect(await h.agent.handle(message)).toBe('retried');
    expect(h.sent).toHaveLength(0);
    expect(message.nack).toHaveBeenCalledTimes(1);
    expect(message.ack).not.toHaveBeenCalled();
    expect(h.recorded.size).toBe(0);
    expect(h.metrics.deliveries.get('retried')).toBe(1);
    expect(h.logs.at(-1)).toMatchObject({ reason: 'busy-working' });
  });

  it('reconciles a drained native entry before requeueing across agent restarts', async () => {
    const markers = new Map<string, number>();
    const adds: string[] = [];
    let visible = false;
    const rpc = async (method: string, params: Record<string, unknown>) => {
      if (method === 'thread/queue/add') {
        adds.push(String(params['clientUserMessageId']));
        return {};
      }
      if (method === 'thread/turns/list' && visible)
        return {
          data: [{ items: [{ type: 'userMessage', clientId: adds[0] }] }],
        };
      return { data: [] };
    };
    function restart(age: number) {
      const h = harness([{ ...READY, codex: true }], [], {
        codexSubmissions: {
          has: (id) => markers.has(id),
          recordedAt: (id) => markers.get(id),
          record: (id, at) => markers.set(id, at),
        },
        sendCodex: (session, ids, since, render) =>
          deliverCodexNotice(rpc, session, ids, since, render, async () => {
            throw new Error('lost receipt');
          }),
      });
      h.clock.t += age;
      return h;
    }
    expect(await restart(0).agent.handle(inbound())).toBe('retried');
    const retry = restart(41000);
    const msg = inbound();
    expect(await retry.agent.handle(msg)).toBe('retried');
    expect(msg.ack).not.toHaveBeenCalled();
    expect(retry.logs.at(-1)).toMatchObject({
      reason: 'codex-receipt-pending',
    });
    expect(markers.get(DELIVERY_ID)).toBe(PUBLISHED + 2000);
    visible = true;
    expect(await restart(162000).agent.handle(inbound())).toBe('delivered');
    expect(adds).toHaveLength(1);
  });

  it('allows a new submission after a crash before queue/add', async () => {
    const record = vi.fn();
    const h = harness([{ ...READY, codex: true }], [], {
      codexSubmissions: {
        has: () => true,
        recordedAt: () => PUBLISHED + 2000,
        record,
      },
      sendCodex: async (_session, ids, _since, render) => !!(await render(ids)),
    });
    h.clock.t += 299999;
    expect(await h.agent.handle(inbound())).toBe('retried');
    expect(record).not.toHaveBeenCalled();
    // The last delay stops at the resubmission deadline.
    expect(h.clock.t).toBe(PUBLISHED + 2000 + 300000);
    expect(await h.agent.handle(inbound())).toBe('delivered');
    expect(record).toHaveBeenCalledExactlyOnceWith(DELIVERY_ID, h.clock.t);
  });

  it('keeps a native submission on the same transport if redelivery finds the thread working', async () => {
    const pinned = new Map<string, number>();
    const codexSubmissions = {
      has: (id: string) => pinned.has(id),
      recordedAt: (id: string) => pinned.get(id),
      record: (id: string, at: number) => {
        pinned.set(id, at);
      },
    };
    const first = harness([{ ...READY, codex: true }], [], {
      codexSubmissions,
      sendCodex: async (_session, ids, _since, render) => {
        await render(ids);
        return false;
      },
    });
    expect(await first.agent.handle(inbound())).toBe('retried');
    expect(pinned.has(DELIVERY_ID)).toBe(true);
    const next = harness(
      [{ ...WORKING, codex: true, acceptsRunning: true }],
      [],
      { codexSubmissions, options: { holdMs: 100 } },
    );
    const message = inbound();
    expect(await next.agent.handle(message)).toBe('retried');
    expect(next.deps.hooks?.offer).not.toHaveBeenCalled();
    expect(message.ack).not.toHaveBeenCalled();
  });

  it.each<TargetCheck>([
    { kind: 'unavailable', reason: 'codex-ambiguous' },
    { kind: 'gone', reason: 'session-ended' },
    { ...READY, codex: true, address: 't37' },
    { ...READY, codex: true, turn: 5 },
    { ...WORKING, codex: true, acceptsRunning: true },
    BLOCKED,
  ])(
    'does not submit if the target changes during native receipt lookup %#',
    async (changed) => {
      const submitted = vi.fn();
      const pin = vi.fn();
      const h = harness([{ ...READY, codex: true }, changed], [], {
        codexSubmissions: {
          has: () => false,
          recordedAt: () => undefined,
          record: pin,
        },
        sendCodex: async (_id, ids, _since, render) => {
          const text = await render(ids);
          if (text) submitted(text);
          return !!text;
        },
      });
      const msg = inbound();
      expect(await h.agent.handle(msg)).toBe('retried');
      expect(submitted).not.toHaveBeenCalled();
      expect(pin).not.toHaveBeenCalled();
      expect(msg.ack).not.toHaveBeenCalled();
      expect(h.deps.send).not.toHaveBeenCalled();
    },
  );

  it('holds an ambiguous Codex target without submitting or acknowledging', async () => {
    const h = harness(
      [{ kind: 'unavailable', reason: 'codex-ambiguous' }],
      [],
      { options: { holdMs: 100 }, sendCodex: vi.fn() },
    );
    const message = inbound();
    expect(await h.agent.handle(message)).toBe('retried');
    expect(h.deps.sendCodex).not.toHaveBeenCalled();
    expect(h.deps.send).not.toHaveBeenCalled();
    expect(message.ack).not.toHaveBeenCalled();
    expect(h.logs.at(-1)).toMatchObject({ reason: 'codex-ambiguous' });
  });

  it('logs scan failure counts on retry without screen text', async () => {
    const scanIssues = { failed: 1, incomplete: 2 };
    const h = harness(
      [{ kind: 'unavailable', reason: 'codex-identity-unknown', scanIssues }],
      [],
      { options: { holdMs: 100 } },
    );
    expect(await h.agent.handle(inbound())).toBe('retried');
    expect(h.logs.at(-1)).toMatchObject({
      reason: 'codex-identity-unknown',
      scanIssues,
    });
  });

  it('retries later when herdr-core does not answer', async () => {
    const h = harness([{ kind: 'unavailable' }], [], {
      options: { holdMs: 10_000 },
    });
    const message = inbound();
    expect(await h.agent.handle(message)).toBe('retried');
    expect(message.nack).toHaveBeenCalledTimes(1);
  });

  it('waits again when hc refuses because the session went busy', async () => {
    const h = harness(
      [READY, WORKING, READY],
      [
        { kind: 'refused', error: 'blocked' },
        { kind: 'sent', started: true },
      ],
    );
    expect(await h.agent.handle(inbound())).toBe('delivered');
    expect(h.sent).toHaveLength(2);
  });

  it('confirms the turn by polling when hc cannot tell it started', async () => {
    const h = harness(
      [READY, READY, ADVANCED],
      [{ kind: 'sent', started: null }],
    );
    expect(await h.agent.handle(inbound())).toBe('delivered');
    expect(h.sent).toHaveLength(1);
  });

  it.each([
    ['went to work', STARTED],
    ['opened an approval dialog', BLOCKED],
  ])('counts a turn as started when the session %s', async (_name, after) => {
    const h = harness([READY, after], [{ kind: 'sent', started: false }]);
    expect(await h.agent.handle(inbound())).toBe('delivered');
  });

  it('types once more when the first notice started no turn', async () => {
    const h = harness(
      [READY],
      [
        { kind: 'sent', started: false },
        { kind: 'sent', started: true },
      ],
    );
    expect(await h.agent.handle(inbound())).toBe('delivered');
    expect(h.sent).toHaveLength(2);
    expect(h.logs.at(-1)).toMatchObject({ attempt: 2 });
  });

  it('gives up after two notices that start no turn', async () => {
    const h = harness([READY], [{ kind: 'sent', started: false }]);
    const message = inbound();
    expect(await h.agent.handle(message)).toBe('undeliverable');
    expect(h.sent).toHaveLength(2);
    expect(message.ack).toHaveBeenCalledTimes(1);
    expect(h.metrics.undeliverable.get('turn-not-started')).toBe(1);
  });

  it('acks a delivery to a session that is gone and hands it to the fallback', async () => {
    const h = harness([{ kind: 'gone', reason: 'foreground-changed' }]);
    const message = inbound();
    expect(await h.agent.handle(message)).toBe('undeliverable');
    expect(h.sent).toHaveLength(0);
    expect(message.ack).toHaveBeenCalledTimes(1);
    expect(h.onUndeliverable).toHaveBeenCalledWith(
      expect.objectContaining({ deliveryId: DELIVERY_ID, sessionId: SESSION }),
      'foreground-changed',
    );
    expect(h.recorded.has(DELIVERY_ID)).toBe(true);
    expect(h.metrics.deliveries.get('undeliverable')).toBe(1);
  });

  it('retries a failed fallback without marking the delivery finished', async () => {
    const h = harness([{ kind: 'gone', reason: 'session-ended' }], [], {
      onUndeliverable: async () => {
        throw new Error('outline down');
      },
    });
    const message = inbound();
    expect(await h.agent.handle(message)).toBe('retried');
    expect(message.ack).not.toHaveBeenCalled();
    expect(message.nack).toHaveBeenCalledTimes(1);
    expect(h.recorded.has(DELIVERY_ID)).toBe(false);
    expect(
      h.logs.some((log) => log['msg'] === 'undeliverable fallback failed'),
    ).toBe(true);
  });

  it('treats a terminal that disappears at send time as undeliverable', async () => {
    const h = harness([READY], [{ kind: 'gone', error: 'finished' }]);
    expect(await h.agent.handle(inbound())).toBe('undeliverable');
    expect(h.metrics.undeliverable.get('terminal-gone')).toBe(1);
  });

  it('releases the delivery when hc itself fails', async () => {
    const h = harness([READY], [{ kind: 'failed', error: 'exit_null' }]);
    const message = inbound();
    expect(await h.agent.handle(message)).toBe('retried');
    expect(message.nack).toHaveBeenCalledTimes(1);
    expect(h.logs.at(-1)).toMatchObject({ reason: 'send-exit_null' });
  });

  it('acks an invalid delivery without typing anything', async () => {
    const h = harness([READY]);
    const message = inbound(
      deliveryMessage(deliveryBody(), {
        host: 'laforge',
        delivery_id: DELIVERY_ID,
      }),
    );
    expect(await h.agent.handle(message)).toBe('invalid');
    expect(h.deps.checkTarget).not.toHaveBeenCalled();
    expect(message.ack).toHaveBeenCalledTimes(1);
    expect(h.logs.at(-1)).toMatchObject({ reason: 'wrong-host' });
  });

  it('drops a delivery id it already finished', async () => {
    const h = harness([READY]);
    await h.agent.handle(inbound());
    const repeat = inbound();
    expect(await h.agent.handle(repeat)).toBe('duplicate');
    expect(h.sent).toHaveLength(1);
    expect(repeat.ack).toHaveBeenCalledTimes(1);
    expect(h.metrics.deliveries.get('duplicate')).toBe(1);
  });

  it('serializes deliveries to one session, so a repeat arriving meanwhile is dropped', async () => {
    const h = harness([WORKING, READY]);
    const [first, second] = await Promise.all([
      h.agent.handle(inbound()),
      h.agent.handle(inbound()),
    ]);
    expect([first, second]).toEqual(['delivered', 'duplicate']);
    expect(h.sent).toHaveLength(1);
  });

  it('keeps a redelivery retryable when the original times out waiting for the terminal', async () => {
    const h = harness([WORKING], [], { options: { holdMs: 0 } });
    const original = inbound();
    const repeat = inbound();
    const results = await Promise.all([
      h.agent.handle(original),
      h.agent.handle(repeat),
    ]);
    expect(results).toEqual(['retried', 'retried']);
    for (const message of [original, repeat]) {
      expect(message.ack).not.toHaveBeenCalled();
      expect(message.nack).toHaveBeenCalledOnce();
    }
    expect(h.sent).toHaveLength(0);

    vi.mocked(h.deps.checkTarget).mockResolvedValue(READY);
    vi.mocked(h.deps.send).mockResolvedValue({ kind: 'sent', started: true });
    const later = inbound();
    expect(await h.agent.handle(later)).toBe('delivered');
    expect(later.ack).toHaveBeenCalledOnce();
    expect(h.deps.send).toHaveBeenCalledOnce();
  });

  it('collapses a busy-session PR backlog past holdMs into only the terminal merged notice (#3745)', async () => {
    const prKey = 'github:pr:jlapenna/homelab#3971';
    let sessionIdle = false;
    const h = harness([], [{ kind: 'sent', started: true }], {
      checkTarget: vi.fn(async () => (sessionIdle ? READY : WORKING)),
      options: { holdMs: 5_000, initialBackoffMs: 2_000, maxBackoffMs: 2_000 },
    });

    const makePrMsg = (
      id: string,
      kind: string,
      ended = false,
      occurredAt = '2026-11-29T18:50:00.000Z',
    ) => {
      const deliveryId = `sub-pr-3971:${id}`;
      return inbound(
        deliveryMessage(
          deliveryBody({
            deliveryId,
            subscriptionId: 'sub-pr-3971',
            ended,
            event: {
              id,
              key: prKey,
              kind,
              occurredAt,
            },
          }),
          { host: HOST, delivery_id: deliveryId },
        ),
      );
    };

    // Backlog arrives while the session is busy, including a terminal merged event.
    const backlog = [
      makePrMsg('e1', 'auto-merge'),
      makePrMsg('e2', 'checks-finished'),
      makePrMsg('e3', 'review'),
      makePrMsg('e4', 'pushed'),
      makePrMsg('e5', 'comment'),
      makePrMsg('e6', 'review'),
    ];
    const merged = makePrMsg('e7', 'merged', true, '2026-11-29T19:00:00.000Z');

    // First pass: session stays busy past holdMs, so the terminal event nacks
    // after superseding the 6 earlier events.
    const outcomes = await Promise.all([
      ...backlog.map((m) => h.agent.handle(m)),
      h.agent.handle(merged),
    ]);
    expect(outcomes.slice(0, 6)).toEqual(Array(6).fill('superseded'));
    expect(outcomes[6]).toBe('retried');
    expect(h.sent).toHaveLength(0);
    for (const m of backlog) expect(m.ack).toHaveBeenCalledOnce();
    expect(merged.nack).toHaveBeenCalledOnce();

    // Even if another stale event arrives from Pub/Sub after the nack, it is
    // immediately superseded and counted.
    const lateStale = makePrMsg('e8', 'pushed');
    expect(await h.agent.handle(lateStale)).toBe('superseded');
    expect(lateStale.ack).toHaveBeenCalledOnce();

    // Now the session becomes idle and Pub/Sub redelivers the terminal merged event.
    sessionIdle = true;
    const redeliveredMerged = makePrMsg(
      'e7',
      'merged',
      true,
      '2026-11-29T19:00:00.000Z',
    );
    expect(await h.agent.handle(redeliveredMerged)).toBe('delivered');
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0]).toContain(
      '[lcars-event] github:pr:jlapenna/homelab#3971 merged',
    );
    expect(h.sent[0]).toContain('Superseded 7 earlier events while waiting.');
    expect(h.metrics.deliveries.get('superseded')).toBe(7);
    expect(h.metrics.deliveries.get('delivered')).toBe(1);
    expect(h.metrics.deliveries.get('duplicate')).toBe(0);
    expect(h.metrics.deliveries.get('undeliverable')).toBe(0);
  });

  it('cancels pending, in-flight, and future deliveries when a subscription is unsubscribed', async () => {
    const prKey = 'github:pr:jlapenna/homelab#4000';
    let releaseFirstCheck!: () => void;
    const firstCheckPaused = new Promise<void>((resolve) => {
      releaseFirstCheck = resolve;
    });
    let calls = 0;
    const h = harness([], [{ kind: 'sent', started: true }], {
      checkTarget: vi.fn(async () => {
        calls += 1;
        if (calls === 1) await firstCheckPaused;
        return READY;
      }),
    });

    const makeMsg = (id: string, kind: string) => {
      const deliveryId = `sub-unsub:${id}`;
      return inbound(
        deliveryMessage(
          deliveryBody({
            deliveryId,
            subscriptionId: 'sub-unsub',
            ended: false,
            event: {
              id,
              key: prKey,
              kind,
              occurredAt: '2026-11-29T19:00:00.000Z',
            },
          }),
          { host: HOST, delivery_id: deliveryId },
        ),
      );
    };

    const first = makeMsg('u1', 'review');
    const second = makeMsg('u2', 'comment');
    const p1 = h.agent.handle(first);
    const p2 = h.agent.handle(second);

    const canceled = h.agent.cancelSubscription('sub-unsub');
    expect(canceled.canceled).toBe(2);
    releaseFirstCheck();

    expect(await Promise.all([p1, p2])).toEqual(['dropped', 'dropped']);
    expect(h.sent).toHaveLength(0);
    expect(first.ack).toHaveBeenCalledOnce();
    expect(second.ack).toHaveBeenCalledOnce();

    // A later Pub/Sub redelivery for the same subscription is also dropped.
    const late = makeMsg('u3', 'review');
    expect(await h.agent.handle(late)).toBe('dropped');
    expect(h.sent).toHaveLength(0);
    expect(h.metrics.deliveries.get('dropped')).toBe(3);
  });

  it('survives an ack that Pub/Sub rejects', async () => {
    const h = harness([READY]);
    const message = inbound();
    message.ack.mockRejectedValueOnce(new Error('invalid ack id'));
    expect(await h.agent.handle(message)).toBe('delivered');
    expect(h.logs.at(-1)).toMatchObject({ msg: 'ack failed' });
  });

  it('catches store failures in drainSession without stranding queued items', async () => {
    let failOnce = true;
    const h = harness(
      [READY, READY],
      [
        { kind: 'sent', started: true },
        { kind: 'sent', started: true },
      ],
      {
        delivered: {
          has: () => false,
          record: () => {
            if (failOnce) {
              failOnce = false;
              throw new Error('ENOSPC');
            }
          },
        },
      },
    );

    const first = inbound(
      deliveryMessage(
        deliveryBody({
          deliveryId: 'sub-err:e1',
          subscriptionId: 'sub-err',
          ended: false,
          event: {
            id: 'e1',
            key: 'github:pr:jlapenna/homelab#4001',
            kind: 'comment',
            occurredAt: '2026-11-29T19:00:00.000Z',
          },
        }),
        { host: HOST, delivery_id: 'sub-err:e1' },
      ),
    );
    const second = inbound(
      deliveryMessage(
        deliveryBody({
          deliveryId: 'sub-err:e2',
          subscriptionId: 'sub-err',
          ended: false,
          event: {
            id: 'e2',
            key: 'github:pr:jlapenna/homelab#4001',
            kind: 'review',
            occurredAt: '2026-11-29T19:00:01.000Z',
          },
        }),
        { host: HOST, delivery_id: 'sub-err:e2' },
      ),
    );

    const results = await Promise.all([
      h.agent.handle(first),
      h.agent.handle(second),
    ]);

    expect(results).toEqual(['retried', 'delivered']);
    expect(first.nack).toHaveBeenCalledOnce();
    expect(second.ack).toHaveBeenCalledOnce();
    expect(h.metrics.inFlight).toBe(0);
    expect(h.metrics.deliveries.get('retried')).toBe(1);
    expect(h.metrics.deliveries.get('delivered')).toBe(1);
    expect(h.logs).toContainEqual(
      expect.objectContaining({
        level: 'error',
        msg: 'delivery failed unexpectedly',
        deliveryId: 'sub-err:e1',
      }),
    );
  });

  it('catches store failures in finishCanceled on unsubscribe without stranding handle()', async () => {
    let releaseFirstCheck!: () => void;
    const firstCheckPaused = new Promise<void>((resolve) => {
      releaseFirstCheck = resolve;
    });
    let calls = 0;
    const h = harness([], [{ kind: 'sent', started: true }], {
      checkTarget: vi.fn(async () => {
        calls += 1;
        if (calls === 1) await firstCheckPaused;
        return READY;
      }),
      delivered: {
        has: () => false,
        record: () => {
          throw new Error('EROFS');
        },
      },
    });

    const first = inbound(
      deliveryMessage(
        deliveryBody({
          deliveryId: 'sub-ro:r1',
          subscriptionId: 'sub-ro',
          ended: false,
          event: {
            id: 'r1',
            key: 'github:pr:jlapenna/homelab#4002',
            kind: 'comment',
            occurredAt: '2026-11-29T19:00:00.000Z',
          },
        }),
        { host: HOST, delivery_id: 'sub-ro:r1' },
      ),
    );
    const second = inbound(
      deliveryMessage(
        deliveryBody({
          deliveryId: 'sub-ro:r2',
          subscriptionId: 'sub-ro',
          ended: false,
          event: {
            id: 'r2',
            key: 'github:pr:jlapenna/homelab#4002',
            kind: 'review',
            occurredAt: '2026-11-29T19:00:01.000Z',
          },
        }),
        { host: HOST, delivery_id: 'sub-ro:r2' },
      ),
    );

    const p1 = h.agent.handle(first);
    const p2 = h.agent.handle(second);
    h.agent.cancelSubscription('sub-ro');
    releaseFirstCheck();

    expect(await Promise.all([p1, p2])).toEqual(['retried', 'retried']);
    expect(first.nack).toHaveBeenCalledOnce();
    expect(second.nack).toHaveBeenCalledOnce();
    expect(h.metrics.inFlight).toBe(0);
    expect(h.metrics.deliveries.get('retried')).toBe(2);
  });

  it('delivers terminal event even when ledger.addSuperseded throws during admission collapse', async () => {
    const h = harness([READY], [{ kind: 'sent', started: true }], {
      subscriptions: {
        get: () => undefined,
        recordEnded: vi.fn(),
        recordUnsubscribed: vi.fn(),
        addSuperseded: () => {
          throw new Error('ENOSPC');
        },
      },
    });
    const prKey = 'github:pr:jlapenna/homelab#4003';
    const pending = inbound(
      deliveryMessage(
        deliveryBody({
          deliveryId: 'sub-col:c1',
          subscriptionId: 'sub-col',
          ended: false,
          event: {
            id: 'c1',
            key: prKey,
            kind: 'comment',
            occurredAt: '2026-11-29T19:00:00.000Z',
          },
        }),
        { host: HOST, delivery_id: 'sub-col:c1' },
      ),
    );
    const merged = inbound(
      deliveryMessage(
        deliveryBody({
          deliveryId: 'sub-col:c2',
          subscriptionId: 'sub-col',
          ended: true,
          event: {
            id: 'c2',
            key: prKey,
            kind: 'merged',
            occurredAt: '2026-11-29T19:00:01.000Z',
          },
        }),
        { host: HOST, delivery_id: 'sub-col:c2' },
      ),
    );

    const results = await Promise.all([
      h.agent.handle(pending),
      h.agent.handle(merged),
    ]);
    expect(results).toEqual(['superseded', 'delivered']);
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0]).toContain('Superseded 1 earlier event while waiting.');
    expect(h.metrics.inFlight).toBe(0);
  });

  it('delivers out-of-order events in chronological occurredAt order once the session is idle', async () => {
    const prKey = 'github:pr:jlapenna/homelab#4010';
    let sessionIdle = false;
    let releaseFirstCheck!: () => void;
    const firstCheckPaused = new Promise<void>((resolve) => {
      releaseFirstCheck = resolve;
    });
    let checks = 0;
    const h = harness([], [{ kind: 'sent', started: true }], {
      checkTarget: vi.fn(async () => {
        checks += 1;
        if (checks === 1) await firstCheckPaused;
        return sessionIdle ? READY : WORKING;
      }),
      options: { holdMs: 30_000, initialBackoffMs: 2_000, maxBackoffMs: 2_000 },
    });

    const makeMsg = (id: string, kind: string, occurredAt: string) => {
      const deliveryId = `sub-order:${id}`;
      return inbound(
        deliveryMessage(
          deliveryBody({
            deliveryId,
            subscriptionId: 'sub-order',
            ended: false,
            event: {
              id,
              key: prKey,
              kind,
              occurredAt,
            },
          }),
          { host: HOST, delivery_id: deliveryId },
        ),
      );
    };

    const newer = makeMsg('e3', 'comment', '2026-11-29T19:03:00.000Z');
    const middle = makeMsg('e2', 'thread', '2026-11-29T19:02:00.000Z');
    const oldest = makeMsg('e1', 'review', '2026-11-29T19:01:00.000Z');

    // Newer arrives first and becomes active while the session is busy.
    const pNewer = h.agent.handle(newer);
    // Older events arrive out of order while active is paused in checkTarget.
    const pMiddle = h.agent.handle(middle);
    const pOldest = h.agent.handle(oldest);

    // Session becomes idle; active yields to oldest without nacking.
    sessionIdle = true;
    releaseFirstCheck();

    expect(await Promise.all([pNewer, pMiddle, pOldest])).toEqual([
      'delivered',
      'delivered',
      'delivered',
    ]);
    // One digest, oldest first, instead of one turn per notice.
    expect(h.sent).toHaveLength(1);
    const digest = h.sent[0];
    expect(digest).toContain('3 notices arrived while this session was busy');
    expect(digest.indexOf(`1. ${prKey} review`)).toBeGreaterThan(0);
    expect(digest.indexOf(`2. ${prKey} thread`)).toBeGreaterThan(
      digest.indexOf(`1. ${prKey} review`),
    );
    expect(digest.indexOf(`3. ${prKey} comment`)).toBeGreaterThan(
      digest.indexOf(`2. ${prKey} thread`),
    );
    expect(newer.nack).not.toHaveBeenCalled();
    expect(middle.nack).not.toHaveBeenCalled();
    expect(oldest.nack).not.toHaveBeenCalled();
    expect(newer.ack).toHaveBeenCalledOnce();
    expect(middle.ack).toHaveBeenCalledOnce();
    expect(oldest.ack).toHaveBeenCalledOnce();
    expect(h.metrics.deliveries.get('retried')).toBe(0);
    expect(h.metrics.deliveries.get('delivered')).toBe(3);
  });

  it('never lets an older late-arriving coalesced event supersede a newer active one', async () => {
    const prKey = 'github:pr:jlapenna/homelab#4011';
    let releaseFirstCheck!: () => void;
    const firstCheckPaused = new Promise<void>((resolve) => {
      releaseFirstCheck = resolve;
    });
    let checks = 0;
    const h = harness([], [{ kind: 'sent', started: true }], {
      checkTarget: vi.fn(async () => {
        checks += 1;
        if (checks === 1) await firstCheckPaused;
        return READY;
      }),
    });

    const makePushed = (id: string, occurredAt: string, detail: string) => {
      const deliveryId = `sub-coalesce:${id}`;
      return inbound(
        deliveryMessage(
          deliveryBody({
            deliveryId,
            subscriptionId: 'sub-coalesce',
            ended: false,
            event: {
              id,
              key: prKey,
              kind: 'pushed',
              occurredAt,
              detail,
            },
          }),
          { host: HOST, delivery_id: deliveryId },
        ),
      );
    };

    const newer = makePushed('p2', '2026-11-29T19:02:00.000Z', 'commit-new');
    const older = makePushed('p1', '2026-11-29T19:01:00.000Z', 'commit-old');

    const pNewer = h.agent.handle(newer);
    const pOlder = h.agent.handle(older);
    releaseFirstCheck();

    expect(await Promise.all([pNewer, pOlder])).toEqual([
      'delivered',
      'superseded',
    ]);
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0]).toContain('(commit-new)');
    expect(h.sent[0]).toContain('Superseded 1 earlier event while waiting.');
    expect(older.ack).toHaveBeenCalledOnce();
    expect(newer.ack).toHaveBeenCalledOnce();
    expect(h.metrics.deliveries.get('superseded')).toBe(1);
    expect(h.metrics.deliveries.get('delivered')).toBe(1);
  });

  it('releases remaining pending items when head expires holdMs so newer events cannot overtake it', async () => {
    const prKey = 'github:pr:jlapenna/homelab#4012';
    let sessionIdle = false;
    const h = harness([], [{ kind: 'sent', started: true }], {
      checkTarget: vi.fn(async () => (sessionIdle ? READY : WORKING)),
      options: { holdMs: 5_000, initialBackoffMs: 2_000, maxBackoffMs: 2_000 },
    });

    const makeMsg = (id: string, kind: string, occurredAt: string) => {
      const deliveryId = `sub-hold:${id}`;
      return inbound(
        deliveryMessage(
          deliveryBody({
            deliveryId,
            subscriptionId: 'sub-hold',
            ended: false,
            event: {
              id,
              key: prKey,
              kind,
              occurredAt,
            },
          }),
          { host: HOST, delivery_id: deliveryId },
        ),
      );
    };

    const older = makeMsg('h1', 'review', '2026-11-29T19:01:00.000Z');
    const newer = makeMsg('h2', 'comment', '2026-11-29T19:02:00.000Z');

    // Session stays busy past holdMs; head retries and releases pending newer item too.
    const firstPass = await Promise.all([
      h.agent.handle(older),
      h.agent.handle(newer),
    ]);
    expect(firstPass).toEqual(['retried', 'retried']);
    expect(h.sent).toHaveLength(0);
    expect(older.nack).toHaveBeenCalledOnce();
    expect(newer.nack).toHaveBeenCalledOnce();
    expect(older.ack).not.toHaveBeenCalled();
    expect(newer.ack).not.toHaveBeenCalled();
    expect(h.metrics.deliveries.get('retried')).toBe(2);
    expect(h.logs).toContainEqual(
      expect.objectContaining({
        msg: 'released for a later attempt',
        outcome: 'retried',
        reason: 'head-retried',
        deliveryId: 'sub-hold:h2',
      }),
    );

    // Once session is idle and Pub/Sub redelivers (even out of order), they
    // deliver in chronological order.
    sessionIdle = true;
    const redeliveredNewer = makeMsg(
      'h2',
      'comment',
      '2026-11-29T19:02:00.000Z',
    );
    const redeliveredOlder = makeMsg(
      'h1',
      'review',
      '2026-11-29T19:01:00.000Z',
    );
    // Pause first checkTarget so both redeliveries are in the queue before send.
    let releaseRedeliveryCheck!: () => void;
    const redeliveryCheckPaused = new Promise<void>((resolve) => {
      releaseRedeliveryCheck = resolve;
    });
    let redeliveryChecks = 0;
    vi.mocked(h.deps.checkTarget).mockImplementation(async () => {
      redeliveryChecks += 1;
      if (redeliveryChecks === 1) await redeliveryCheckPaused;
      return READY;
    });

    const p2 = h.agent.handle(redeliveredNewer);
    const p1 = h.agent.handle(redeliveredOlder);
    releaseRedeliveryCheck();

    expect(await Promise.all([p2, p1])).toEqual(['delivered', 'delivered']);
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0]).toContain(`1. ${prKey} review`);
    expect(h.sent[0]).toContain(`2. ${prKey} comment`);
    expect(h.metrics.inFlight).toBe(0);
  });

  describe('digest', () => {
    const prKey = 'github:pr:jlapenna/homelab#4020';
    const outlineKey = 'outline:doc:00000000-0000-4000-8000-000000000001';
    const makeMsg = (
      sub: string,
      id: string,
      kind: string,
      minute: number,
      deliver?: 'idle',
      key = prKey,
    ) => {
      const deliveryId = `${sub}:${id}`;
      return inbound(
        deliveryMessage(
          deliveryBody({
            deliveryId,
            subscriptionId: sub,
            deliver,
            ended: false,
            event: {
              id,
              key,
              kind,
              occurredAt: `2026-11-29T19:${String(minute).padStart(2, '0')}:00.000Z`,
              actor: 'jlapenna',
            },
          }),
          { host: HOST, delivery_id: deliveryId },
        ),
      );
    };

    it('tries a newer running notice after an idle-only head exhausts its own hold', async () => {
      const running: TargetCheck = { ...WORKING, acceptsRunning: true };
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const h = harness([], undefined, {
        checkTarget: async () => {
          await gate;
          return running;
        },
        options: { holdMs: 1000 },
      });
      const idle = makeMsg('sub-idle', 'a', 'review', 1, 'idle');
      const later = makeMsg('sub-later', 'b', 'comment', 2);
      const a = h.agent.handle(idle);
      h.clock.t += 999;
      const b = h.agent.handle(later);
      h.clock.t += 1;
      release();
      expect(await Promise.all([a, b])).toEqual(['retried', 'delivered']);
      expect(idle.nack).toHaveBeenCalledOnce();
      expect(later.nack).not.toHaveBeenCalled();
      expect(later.ack).toHaveBeenCalledOnce();
      expect(h.deps.send).not.toHaveBeenCalled();
    });

    it('does not submit a superseded companion after native receipt lookup', async () => {
      const submitted = vi.fn();
      let newer!: Promise<string>;
      const h = harness([{ ...READY, codex: true }], [], {
        sendCodex: async (_id, ids, _since, render) => {
          newer = h.agent.handle(makeMsg('sub-b', 'e3', 'pushed', 3));
          const text = await render(ids);
          if (!text) return false;
          submitted(text);
          return true;
        },
      });
      const a = h.agent.handle(makeMsg('sub-a', 'e1', 'review', 1));
      const b = h.agent.handle(makeMsg('sub-b', 'e2', 'pushed', 2));
      expect(await Promise.all([a, b])).toEqual(['retried', 'superseded']);
      expect(await newer).toBe('retried');
      expect(submitted).not.toHaveBeenCalled();
    });

    it('omits a superseded companion when retyping an unconfirmed digest', async () => {
      let newer!: Promise<string>;
      let checks = 0;
      const h = harness(
        [],
        [
          { kind: 'sent', started: false },
          { kind: 'sent', started: true },
        ],
        {
          checkTarget: async () => {
            if (++checks === 2)
              newer = h.agent.handle(makeMsg('sub-b', 'e3', 'pushed', 3));
            return READY;
          },
          options: { confirmMs: 0 },
        },
      );
      const a = h.agent.handle(makeMsg('sub-a', 'e1', 'review', 1));
      const b = h.agent.handle(makeMsg('sub-b', 'e2', 'pushed', 2));
      expect(await Promise.all([a, b])).toEqual(['delivered', 'superseded']);
      expect(await newer).toBe('delivered');
      expect(h.sent[0]).toContain('sub-b');
      expect(h.sent[1]).not.toContain('sub-b');
      expect(h.sent[2]).toContain('sub-b');
    });

    it('records the whole confirmed digest before starting its first ack', async () => {
      const h = harness([READY]);
      const a = makeMsg('sub-a', 'e1', 'review', 1);
      const b = makeMsg('sub-b', 'e2', 'thread', 2);
      let persistedAtAck: string[] = [];
      a.ack.mockImplementation(async () => {
        persistedAtAck = [...h.recorded.keys()];
      });
      expect(await Promise.all([h.agent.handle(a), h.agent.handle(b)])).toEqual(
        ['delivered', 'delivered'],
      );
      expect(persistedAtAck).toEqual(['sub-a:e1', 'sub-b:e2']);
    });

    it('keeps a hook notice eligible when the idle digest loses readiness before queue/add', async () => {
      const running: TargetCheck = {
        ...WORKING,
        codex: true,
        acceptsRunning: true,
      };
      const h = harness([{ ...READY, codex: true }, running], [], {
        sendCodex: async (_id, ids, _since, render) => !!(await render(ids)),
      });
      const idle = makeMsg('sub-idle', 'a', 'review', 1, 'idle');
      const later = makeMsg('sub-hook', 'b', 'comment', 2);
      expect(
        await Promise.all([idle, later].map((m) => h.agent.handle(m))),
      ).toEqual(['retried', 'delivered']);
      expect(h.sent).toHaveLength(1);
      expect(h.sent[0]).toContain('sub-hook');
      expect(h.sent[0]).not.toContain('sub-idle');
      expect(idle.nack).toHaveBeenCalledOnce();
      expect(later.ack).toHaveBeenCalledOnce();
    });

    it('paces a pending receipt without blocking the session or losing duplicate ownership', async () => {
      const pending = 'sub-old:old';
      let finishDelay!: () => void;
      let startDelay!: (ms: number) => void;
      const delay = new Promise<void>((resolve) => {
        finishDelay = resolve;
      });
      const started = new Promise<number>((resolve) => {
        startDelay = resolve;
      });
      const submit = vi.fn();
      const h = harness([{ ...READY, codex: true }], [], {
        codexSubmissions: {
          has: (id) => id === pending,
          recordedAt: (id) => (id === pending ? PUBLISHED : undefined),
          record: submit,
        },
        sendCodex: async (_session, ids, _since, render) =>
          !!(await render(ids)),
        sleep: async (ms) => {
          startDelay(ms);
          await delay;
        },
      });
      const old = makeMsg('sub-old', 'old', 'review', 1);
      const duplicate = makeMsg('sub-old', 'old', 'review', 1);
      const original = h.agent.handle(old);
      const first = await Promise.race([started, original]);
      expect(first).toBe(30000);
      const second = h.agent.handle(duplicate);
      const fresh = makeMsg('sub-new', 'new', 'comment', 2);
      expect(await h.agent.handle(fresh)).toBe('delivered');
      expect(submit).toHaveBeenCalledExactlyOnceWith('sub-new:new', h.clock.t);
      expect(old.nack).not.toHaveBeenCalled();
      expect(duplicate.nack).not.toHaveBeenCalled();
      expect(h.metrics.inFlight).toBe(2);
      finishDelay();
      expect(await Promise.all([original, second])).toEqual([
        'retried',
        'retried',
      ]);
      expect(old.nack).toHaveBeenCalledOnce();
      expect(duplicate.nack).toHaveBeenCalledOnce();
      expect(h.metrics.inFlight).toBe(0);
    });

    it.each([
      [1, false],
      [2, false],
      [1, true],
    ] as const)(
      'isolates a pending native receipt at position %i (still queued: %s)',
      async (position, queued) => {
        const pending = 'sub-old:old';
        const submitted = vi.fn();
        const h = harness([{ ...READY, codex: true }], [], {
          sleep: async () => undefined,
          codexSubmissions: {
            has: (id) => id === pending,
            recordedAt: (id) => (id === pending ? PUBLISHED : undefined),
            record: submitted,
          },
          sendCodex: async (_session, ids, _since, render) =>
            queued && ids.includes(pending) ? false : !!(await render(ids)),
        });
        const old = makeMsg('sub-old', 'old', 'review', position);
        const fresh = makeMsg('sub-new', 'new', 'comment', 3 - position);
        expect(
          await Promise.all([h.agent.handle(old), h.agent.handle(fresh)]),
        ).toEqual(['retried', 'delivered']);
        expect(submitted).toHaveBeenCalledExactlyOnceWith(
          'sub-new:new',
          h.clock.t,
        );
        expect(old.ack).not.toHaveBeenCalled();
        expect(fresh.ack).toHaveBeenCalledOnce();
      },
    );

    it('lets newer hook notices progress after a native submission exhausts its hold', async () => {
      const h = harness(
        [{ ...WORKING, codex: true, acceptsRunning: true }],
        [],
        {
          codexSubmissions: {
            has: (id) => id === 'sub-native:a',
            recordedAt: () => undefined,
            record: vi.fn(),
          },
          options: { holdMs: 1000 },
        },
      );
      const first = h.agent.handle(makeMsg('sub-native', 'a', 'review', 1));
      h.clock.t += 1000;
      const later = h.agent.handle(makeMsg('sub-hook', 'b', 'comment', 2));
      expect(await Promise.all([first, later])).toEqual([
        'retried',
        'delivered',
      ]);
      expect(h.sent).toHaveLength(1);
      expect(h.sent[0]).toContain('sub-hook');
      expect(h.sent[0]).not.toContain('sub-native');
    });

    it('passes an idle-only watch while working and excludes it from the running digest', async () => {
      const running: TargetCheck = { ...WORKING, acceptsRunning: true };
      const h = harness([running, running, READY]);
      const idle = makeMsg('sub-idle', 'a', 'review', 1, 'idle');
      const later = makeMsg('sub-later', 'b', 'comment', 2);
      const last = makeMsg('sub-last', 'c', 'thread', 3);
      expect(
        await Promise.all([idle, later, last].map((m) => h.agent.handle(m))),
      ).toEqual(['delivered', 'delivered', 'delivered']);
      expect(h.sent).toHaveLength(2);
      expect(h.sent[0]).toContain('sub-later');
      expect(h.sent[0]).toContain('sub-last');
      expect(h.sent[0]).not.toContain('sub-idle');
      expect(h.sent[1]).toContain('sub-idle');
    });

    /** Holds every check until released, so all messages queue first. */
    function gated(
      options: Record<string, number> = {},
      sends?: HerdrSendResult[],
    ) {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const h = harness([], sends ?? [{ kind: 'sent', started: true }], {
        checkTarget: vi.fn(async () => {
          await gate;
          return READY;
        }),
        options,
      });
      return { h, release };
    }

    it('types every waiting notice as one, keeping each subscription line, then acks each', async () => {
      const { h, release } = gated();
      const a = makeMsg('sub-a', 'e1', 'review', 1);
      const b = makeMsg('sub-b', 'e2', 'thread', 2);
      const pa = h.agent.handle(a);
      const pb = h.agent.handle(b);
      release();
      expect(await Promise.all([pa, pb])).toEqual(['delivered', 'delivered']);
      expect(h.sent).toHaveLength(1);
      const [digest] = h.sent;
      expect(digest.split('\n')[0]).toBe(
        '[lcars-event] 2 notices arrived while this session was busy, oldest first:',
      );
      expect(digest).toContain(`1. ${prKey} review by jlapenna`);
      expect(digest).toContain(
        '   Subscription sub-a; stop it with: lcars unwatch sub-a',
      );
      expect(digest).toContain(`2. ${prKey} thread by jlapenna`);
      expect(digest).toContain('   Subscription sub-b;');
      expect(digest.match(/This is a notice about/gu)).toHaveLength(1);
      expect(a.ack).toHaveBeenCalledOnce();
      expect(b.ack).toHaveBeenCalledOnce();
      expect(h.recorded.has('sub-a:e1')).toBe(true);
      expect(h.recorded.has('sub-b:e2')).toBe(true);
      expect(h.metrics.deliveries.get('delivered')).toBe(2);
      expect(h.logs).toContainEqual(
        expect.objectContaining({
          msg: 'delivered',
          deliveryId: 'sub-b:e2',
          digestOf: 'sub-a:e1',
        }),
      );
      expect(h.logs).toContainEqual(
        expect.objectContaining({ deliveryId: 'sub-a:e1', digestSize: 2 }),
      );
    });

    it('types every waiting notice in one digest, however many', async () => {
      const { h, release } = gated();
      const msgs = Array.from({ length: 25 }, (_, i) =>
        makeMsg(`sub-${i}`, `e${i}`, 'review', i),
      );
      const results = msgs.map((m) => h.agent.handle(m));
      release();
      expect(await Promise.all(results)).toEqual(msgs.map(() => 'delivered'));
      expect(h.sent).toHaveLength(1);
      expect(h.sent[0]).toContain('25 notices arrived');
      expect(h.sent[0]).toContain('25. github:pr:');
    });

    it('keeps order across digests when a smaller notice would fit ahead of a larger one', async () => {
      const { h, release } = gated({ maxDigestBytes: 600 });
      const messages = [
        makeMsg('first', 'a', 'review', 1),
        makeMsg('second'.repeat(20), 'b', 'review', 2),
        makeMsg('third', 'c', 'review', 3),
      ];
      const results = messages.map((msg) => h.agent.handle(msg));
      release();
      expect(await Promise.all(results)).toEqual([
        'delivered',
        'delivered',
        'delivered',
      ]);
      expect(h.sent.join('\n')).toMatch(
        /Subscription first[\s\S]*Subscription second[\s\S]*Subscription third/u,
      );
    });

    it('types what does not fit one hc send in a later digest', async () => {
      const { h, release } = gated({ maxDigestBytes: 1_500 });
      const msgs = Array.from({ length: 6 }, (_, i) =>
        makeMsg(`sub-${i}`, `e${i}`, 'review', i),
      );
      const results = msgs.map((m) => h.agent.handle(m));
      release();
      expect(await Promise.all(results)).toEqual(msgs.map(() => 'delivered'));
      expect(h.sent.length).toBeGreaterThan(1);
      for (const text of h.sent) {
        expect(Buffer.byteLength(text)).toBeLessThanOrEqual(1_500);
      }
      expect(h.sent.join('\n')).toContain('sub-5');
    });

    it('returns companions to the queue in order when the digest is not delivered', async () => {
      const { h, release } = gated({}, [
        { kind: 'failed', error: 'exit' } as HerdrSendResult,
      ]);
      const a = makeMsg('sub-a', 'e1', 'review', 1);
      const b = makeMsg('sub-b', 'e2', 'thread', 2);
      const pa = h.agent.handle(a);
      const pb = h.agent.handle(b);
      release();
      // The head is released to Pub/Sub, and so is the companion behind it.
      expect(await Promise.all([pa, pb])).toEqual(['retried', 'retried']);
      expect(a.nack).toHaveBeenCalledOnce();
      expect(b.nack).toHaveBeenCalledOnce();
      expect(a.ack).not.toHaveBeenCalled();
      expect(b.ack).not.toHaveBeenCalled();
    });

    it('settles a digest that starts no turn as one, typing it only twice', async () => {
      const { h, release } = gated({}, [{ kind: 'sent', started: false }]);
      const msgs = [1, 2, 3].map((m) =>
        makeMsg(`sub-${m}`, `e${m}`, 'review', m),
      );
      const results = msgs.map((m) => h.agent.handle(m));
      release();
      expect(await Promise.all(results)).toEqual([
        'undeliverable',
        'undeliverable',
        'undeliverable',
      ]);
      // The same three-notice digest twice, never a shrinking re-type.
      expect(h.sent).toHaveLength(2);
      expect(h.sent[1]).toBe(h.sent[0]);
      expect(h.sent[0]).toContain('3 notices arrived');
      expect(h.onUndeliverable).toHaveBeenCalledTimes(3);
      for (const m of msgs) expect(m.ack).toHaveBeenCalledOnce();
    });

    it('skips fallback for an Outline companion unwatched during the second confirmation', async () => {
      let checks = 0;
      const h = harness([], [{ kind: 'sent', started: false }], {
        checkTarget: async () => {
          if (++checks === 4) h.agent.cancelSubscription('sub-b');
          return READY;
        },
        options: { confirmMs: 0 },
      });
      const a = makeMsg('sub-a', 'e1', 'review', 1);
      const b = makeMsg('sub-b', 'e2', 'edit', 2, undefined, outlineKey);
      expect(await Promise.all([h.agent.handle(a), h.agent.handle(b)])).toEqual(
        ['undeliverable', 'dropped'],
      );
      expect(h.onUndeliverable).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ deliveryId: 'sub-a:e1' }),
        'turn-not-started',
      );
      expect(b.ack).toHaveBeenCalledOnce();
    });

    it('checks for cancellation and supersession after an earlier fallback awaits', async () => {
      const h = harness([READY], [{ kind: 'sent', started: false }], {
        options: { confirmMs: 0 },
      });
      const a = makeMsg('sub-a', 'e1', 'review', 1);
      const b = makeMsg('sub-b', 'e2', 'edit', 2, undefined, outlineKey);
      const c = makeMsg('sub-c', 'e3', 'edit', 3, undefined, outlineKey);
      let newer!: Promise<string>;
      h.onUndeliverable.mockImplementationOnce(async () => {
        await Promise.resolve();
        h.agent.cancelSubscription('sub-b');
        newer = h.agent.handle(
          makeMsg('sub-c', 'e4', 'edit', 4, undefined, outlineKey),
        );
      });
      expect(
        await Promise.all([a, b, c].map((m) => h.agent.handle(m))),
      ).toEqual(['undeliverable', 'dropped', 'superseded']);
      expect(await newer).toBe('undeliverable');
      expect(h.onUndeliverable.mock.calls.map(([d]) => d.deliveryId)).toEqual([
        'sub-a:e1',
        'sub-c:e4',
      ]);
      expect(b.ack).toHaveBeenCalledOnce();
      expect(c.ack).toHaveBeenCalledOnce();
    });

    it('retries an unconfirmed digest when the last check is unavailable', async () => {
      const h = harness(
        [READY, READY, READY, { kind: 'unavailable' }],
        [{ kind: 'sent', started: false }],
        { options: { confirmMs: 0 } },
      );
      const a = makeMsg('sub-a', 'e1', 'review', 1);
      const b = makeMsg('sub-b', 'e2', 'edit', 2, undefined, outlineKey);
      expect(await Promise.all([h.agent.handle(a), h.agent.handle(b)])).toEqual(
        ['retried', 'retried'],
      );
      expect(h.onUndeliverable).not.toHaveBeenCalled();
      expect(a.nack).toHaveBeenCalledOnce();
      expect(b.nack).toHaveBeenCalledOnce();
    });

    it('returns companions to the queue while a refusing session works, so an unsubscribe reaches them', async () => {
      let canceled: number | undefined;
      let slept = 0;
      const { h, release } = gated({}, [
        { kind: 'refused', error: 'status_mismatch' },
        { kind: 'sent', started: true },
      ]);
      const sleep = h.deps.sleep;
      Object.assign(h.deps, {
        sleep: async (ms: number) => {
          slept += 1;
          if (slept === 1) {
            canceled = h.agent.cancelSubscription('sub-b').canceled;
          }
          await sleep(ms);
        },
      });
      const a = makeMsg('sub-a', 'e1', 'review', 1);
      const b = makeMsg('sub-b', 'e2', 'thread', 2);
      const pa = h.agent.handle(a);
      const pb = h.agent.handle(b);
      release();
      expect(await Promise.all([pa, pb])).toEqual(['delivered', 'dropped']);
      expect(canceled).toBe(1);
      expect(h.sent).toHaveLength(2);
      expect(h.sent[0]).toContain('2 notices arrived');
      expect(h.sent[1]).not.toContain('sub-b');
    });

    it('treats a nacked digest notice that comes straight back as a new attempt, not a duplicate', async () => {
      const { h, release } = gated({}, [{ kind: 'sent', started: false }]);
      const a = makeMsg('sub-a', 'e1', 'review', 1);
      const b = makeMsg('sub-b', 'e2', 'thread', 2);
      let redelivered: Promise<string> | undefined;
      const again = makeMsg('sub-a', 'e1', 'review', 1);
      let calls = 0;
      h.onUndeliverable.mockImplementation(async () => {
        calls += 1;
        // The head's fallback fails, so it is nacked ...
        if (calls === 1) throw new Error('fallback 503');
        // ... and Pub/Sub redelivers it while the companion still settles.
        if (calls === 2) redelivered = h.agent.handle(again);
      });
      const pa = h.agent.handle(a);
      const pb = h.agent.handle(b);
      release();
      expect(await Promise.all([pa, pb])).toEqual(['retried', 'undeliverable']);
      expect(a.nack).toHaveBeenCalledOnce();
      // Queued behind the failed head, it is released with it (order is
      // kept), never acked away as a duplicate of the attempt that failed.
      expect(await redelivered).toBe('retried');
      expect(again.nack).toHaveBeenCalledOnce();
      expect(again.ack).not.toHaveBeenCalled();
      expect(h.onUndeliverable).toHaveBeenCalledTimes(2);
      expect(h.logs).not.toContainEqual(
        expect.objectContaining({
          msg: 'duplicate delivery',
          deliveryId: 'sub-a:e1',
        }),
      );
    });

    it('leaves out a notice for a subscription unsubscribed meanwhile', async () => {
      const { h, release } = gated();
      const a = makeMsg('sub-a', 'e1', 'review', 1);
      const b = makeMsg('sub-b', 'e2', 'thread', 2);
      const pa = h.agent.handle(a);
      const pb = h.agent.handle(b);
      h.agent.cancelSubscription('sub-b');
      release();
      expect(await Promise.all([pa, pb])).toEqual(['delivered', 'dropped']);
      expect(h.sent).toHaveLength(1);
      expect(h.sent[0]).not.toContain('sub-b');
    });

    it('settles unsubscribed and superseded companions when restoring after an in-flight send fails', async () => {
      let releaseFirstCheck!: () => void;
      const firstCheckPaused = new Promise<void>((resolve) => {
        releaseFirstCheck = resolve;
      });
      let sendStarted!: () => void;
      const sendInFlight = new Promise<void>((resolve) => {
        sendStarted = resolve;
      });
      let finishSend!: (res: HerdrSendResult) => void;
      const sendResult = new Promise<HerdrSendResult>((resolve) => {
        finishSend = resolve;
      });
      const h = harness([], [], {
        checkTarget: vi.fn(async () => {
          await firstCheckPaused;
          return READY;
        }),
        send: vi.fn(async (_address, text) => {
          h.sent.push(text);
          sendStarted();
          return sendResult;
        }),
      });

      const a = makeMsg('sub-a', 'e1', 'review', 1);
      const b1 = makeMsg('sub-b', 'e2', 'pushed', 2);
      const c = makeMsg('sub-c', 'e3', 'comment', 3);
      const b2 = makeMsg('sub-b', 'e4', 'pushed', 4);
      const pa = h.agent.handle(a);
      const pb1 = h.agent.handle(b1);
      const pc = h.agent.handle(c);
      releaseFirstCheck();

      await sendInFlight;
      expect(h.agent.cancelSubscription('sub-c').canceled).toBe(1);
      const pb2 = h.agent.handle(b2);
      finishSend({ kind: 'failed', error: 'exit' });

      expect(await Promise.all([pa, pb1, pc, pb2])).toEqual([
        'retried',
        'superseded',
        'dropped',
        'retried',
      ]);
      expect(b1.ack).toHaveBeenCalledOnce();
      expect(b1.nack).not.toHaveBeenCalled();
      expect(c.ack).toHaveBeenCalledOnce();
      expect(c.nack).not.toHaveBeenCalled();
      expect(a.nack).toHaveBeenCalledOnce();
      expect(b2.nack).toHaveBeenCalledOnce();
      expect(h.metrics.inFlight).toBe(0);
    });

    it('deduplicates concurrent redelivery of a companion while an earlier companion ack is in flight', async () => {
      const { h, release } = gated();
      const a = makeMsg('sub-a', 'e1', 'review', 1);
      const b = makeMsg('sub-b', 'e2', 'thread', 2);
      const c = makeMsg('sub-c', 'e3', 'comment', 3);
      let bAckStarted!: () => void;
      const bAckInFlight = new Promise<void>((resolve) => {
        bAckStarted = resolve;
      });
      let releaseBAck!: () => void;
      const bAckGate = new Promise<void>((resolve) => {
        releaseBAck = resolve;
      });
      b.ack.mockImplementation(async () => {
        bAckStarted();
        await bAckGate;
      });

      const pa = h.agent.handle(a);
      const pb = h.agent.handle(b);
      const pc = h.agent.handle(c);
      release();

      await bAckInFlight;
      const dupC = makeMsg('sub-c', 'e3', 'comment', 3);
      const repeated = h.agent.handle(dupC);
      expect(dupC.ack).not.toHaveBeenCalled();

      releaseBAck();
      expect(await repeated).toBe('duplicate');
      expect(dupC.ack).toHaveBeenCalledOnce();
      expect(await Promise.all([pa, pb, pc])).toEqual([
        'delivered',
        'delivered',
        'delivered',
      ]);
      expect(h.sent).toHaveLength(1);
      expect(h.metrics.deliveries.get('duplicate')).toBe(1);
      expect(h.metrics.inFlight).toBe(0);
    });

    it('drops a companion unsubscribed during confirmMs before retyping attempt 2 without nacking it if attempt 2 fails', async () => {
      let releaseFirstCheck!: () => void;
      const firstCheckPaused = new Promise<void>((resolve) => {
        releaseFirstCheck = resolve;
      });
      let checks = 0;
      let canceled: number | undefined;
      const h = harness(
        [],
        [
          { kind: 'sent', started: false },
          { kind: 'failed', error: 'exit' },
        ],
        {
          checkTarget: vi.fn(async () => {
            checks += 1;
            if (checks === 1) await firstCheckPaused;
            if (checks === 2) {
              canceled = h.agent.cancelSubscription('sub-b').canceled;
            }
            return READY;
          }),
        },
      );
      const a = makeMsg('sub-a', 'e1', 'review', 1);
      const b = makeMsg('sub-b', 'e2', 'thread', 2);
      const pa = h.agent.handle(a);
      const pb = h.agent.handle(b);
      releaseFirstCheck();

      expect(await Promise.all([pa, pb])).toEqual(['retried', 'dropped']);
      expect(canceled).toBe(1);
      expect(h.sent).toHaveLength(2);
      expect(h.sent[0]).toContain('sub-b');
      expect(h.sent[1]).not.toContain('sub-b');
      expect(b.ack).toHaveBeenCalledOnce();
      expect(b.nack).not.toHaveBeenCalled();
      expect(a.nack).toHaveBeenCalledOnce();
      expect(h.metrics.inFlight).toBe(0);
    });

    it('re-queues a redelivered turn-not-started companion nacked when onUndeliverable fails while a later companion is settling', async () => {
      let cFallbackStarted!: () => void;
      const cFallbackInFlight = new Promise<void>((resolve) => {
        cFallbackStarted = resolve;
      });
      let releaseCFallback!: () => void;
      const cFallbackGate = new Promise<void>((resolve) => {
        releaseCFallback = resolve;
      });
      let bFallbackCalls = 0;

      const { h, release } = gated({}, [{ kind: 'sent', started: false }]);
      vi.mocked(h.deps.onUndeliverable).mockImplementation(async (delivery) => {
        if (delivery.deliveryId === 'sub-b:e2') {
          bFallbackCalls += 1;
          if (bFallbackCalls === 1) throw new Error('console 503');
          return;
        }
        if (delivery.deliveryId === 'sub-c:e3') {
          cFallbackStarted();
          await cFallbackGate;
        }
      });

      const a = makeMsg('sub-a', 'e1', 'review', 1);
      const b = makeMsg('sub-b', 'e2', 'thread', 2);
      const c = makeMsg('sub-c', 'e3', 'comment', 3);
      const pa = h.agent.handle(a);
      const pb = h.agent.handle(b);
      const pc = h.agent.handle(c);
      release();

      await cFallbackInFlight;
      expect(b.nack).toHaveBeenCalledOnce();
      expect(b.ack).not.toHaveBeenCalled();
      const bRedelivered = makeMsg('sub-b', 'e2', 'thread', 2);
      const pbRedelivered = h.agent.handle(bRedelivered);
      // An unprocessed companion is still deduplicated while settling.
      const dupC = makeMsg('sub-c', 'e3', 'comment', 3);
      const repeated = h.agent.handle(dupC);
      expect(dupC.ack).not.toHaveBeenCalled();

      releaseCFallback();
      expect(await repeated).toBe('duplicate');
      expect(dupC.ack).toHaveBeenCalledOnce();
      expect(await Promise.all([pa, pb, pc, pbRedelivered])).toEqual([
        'undeliverable',
        'retried',
        'undeliverable',
        'undeliverable',
      ]);
      expect(a.ack).toHaveBeenCalledOnce();
      expect(c.ack).toHaveBeenCalledOnce();
      expect(bRedelivered.ack).toHaveBeenCalledOnce();
      expect(bRedelivered.nack).not.toHaveBeenCalled();
      expect(bFallbackCalls).toBe(2);
      expect(h.recorded.has('sub-b:e2')).toBe(true);
      expect(h.metrics.deliveries.get('duplicate')).toBe(1);
      expect(h.metrics.inFlight).toBe(0);
    });

    it('re-queues a redelivered companion nacked by failItem while a later companion ack is in flight', async () => {
      let cAckStarted!: () => void;
      const cAckInFlight = new Promise<void>((resolve) => {
        cAckStarted = resolve;
      });
      let releaseCAck!: () => void;
      const cAckGate = new Promise<void>((resolve) => {
        releaseCAck = resolve;
      });

      const { h, release } = gated();
      let bRecordAttempts = 0;
      const origRecord = h.deps.delivered.record.bind(h.deps.delivered);
      Object.assign(h.deps.delivered, {
        record: (id: string, at: number) => {
          if (id === 'sub-b:e2') {
            bRecordAttempts += 1;
            if (bRecordAttempts === 1) throw new Error('disk full');
          }
          origRecord(id, at);
        },
      });

      const a = makeMsg('sub-a', 'e1', 'review', 1);
      const b = makeMsg('sub-b', 'e2', 'thread', 2);
      const c = makeMsg('sub-c', 'e3', 'comment', 3);
      c.ack.mockImplementation(async () => {
        cAckStarted();
        await cAckGate;
      });

      const pa = h.agent.handle(a);
      const pb = h.agent.handle(b);
      const pc = h.agent.handle(c);
      release();

      await cAckInFlight;
      expect(b.nack).toHaveBeenCalledOnce();
      expect(b.ack).not.toHaveBeenCalled();
      const bRedelivered = makeMsg('sub-b', 'e2', 'thread', 2);
      const pbRedelivered = h.agent.handle(bRedelivered);

      releaseCAck();
      expect(await Promise.all([pa, pb, pc, pbRedelivered])).toEqual([
        'delivered',
        'retried',
        'delivered',
        'delivered',
      ]);
      expect(bRedelivered.ack).toHaveBeenCalledOnce();
      expect(bRedelivered.nack).not.toHaveBeenCalled();
      expect(h.recorded.has('sub-b:e2')).toBe(true);
      expect(h.metrics.deliveries.get('duplicate')).toBe(0);
      expect(h.metrics.inFlight).toBe(0);
    });

    it('keeps a nacking retry head out of coalescing and unsubscribe counts while nack is in flight', async () => {
      let nackStarted!: () => void;
      const nackInFlight = new Promise<void>((resolve) => {
        nackStarted = resolve;
      });
      let releaseNack!: () => void;
      const nackGate = new Promise<void>((resolve) => {
        releaseNack = resolve;
      });

      const { h, release } = gated({}, [
        { kind: 'failed', error: 'exit' },
        { kind: 'sent', started: true },
      ]);
      const a = makeMsg('sub-a', 'e1', 'pushed', 1);
      a.nack.mockImplementation(async () => {
        nackStarted();
        await nackGate;
      });

      const pa = h.agent.handle(a);
      release();
      await nackInFlight;

      // While a's nack is still awaiting, a terminal event arriving for sub-a
      // must not supersede the already-nacked head (which would double-count
      // supersededCount when Pub/Sub redelivers a).
      const terminal = inbound(
        deliveryMessage(
          deliveryBody({
            deliveryId: 'sub-a:e2',
            subscriptionId: 'sub-a',
            ended: true,
            event: {
              id: 'e2',
              key: prKey,
              kind: 'merged',
              occurredAt: '2026-11-29T19:02:00.000Z',
              actor: 'jlapenna',
            },
          }),
          { host: HOST, delivery_id: 'sub-a:e2' },
        ),
      );
      const pTerm = h.agent.handle(terminal);
      const cancel = h.agent.cancelSubscription('sub-a');
      expect(cancel.canceled).toBe(1);
      expect(cancel.ended).toMatchObject({
        reason: 'ended',
        supersededCount: 0,
      });

      releaseNack();
      expect(await Promise.all([pa, pTerm])).toEqual(['retried', 'dropped']);
      expect(h.metrics.inFlight).toBe(0);
    });

    it('does not count a nacking retry head as canceled when unsubscribed while nack is in flight', async () => {
      let nackStarted!: () => void;
      const nackInFlight = new Promise<void>((resolve) => {
        nackStarted = resolve;
      });
      let releaseNack!: () => void;
      const nackGate = new Promise<void>((resolve) => {
        releaseNack = resolve;
      });

      const { h, release } = gated({}, [{ kind: 'failed', error: 'exit' }]);
      const a = makeMsg('sub-a', 'e1', 'review', 1);
      a.nack.mockImplementation(async () => {
        nackStarted();
        await nackGate;
      });

      const pa = h.agent.handle(a);
      release();
      await nackInFlight;

      expect(h.agent.cancelSubscription('sub-a').canceled).toBe(0);
      releaseNack();
      expect(await pa).toBe('retried');
      expect(h.metrics.inFlight).toBe(0);
    });
  });
});
