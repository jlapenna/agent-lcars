import { describe, expect, it, vi } from 'vitest';

import { archiveRequestHandler } from './archive-request-handler';

const NOW = Date.parse('2027-01-01T00:00:00.000Z');
const request = {
  sessionId: 's1',
  host: 'laforge',
  expiresAt: '2027-01-01T00:05:00.000Z',
};

function harness(running = true) {
  const passed = vi.fn(() => running);
  const next = vi.fn(async () => 'delivered' as const);
  const ack = vi.fn(async () => undefined);
  const handle = archiveRequestHandler({
    host: 'laforge',
    request: passed,
    log: () => undefined,
    now: () => NOW,
    next,
  });
  const send = (body: unknown, source = 'archive-request') =>
    handle({
      attributes: { host: 'laforge', source },
      data: Buffer.from(JSON.stringify(body)),
      publishTime: new Date(NOW),
      ack,
      nack: async () => undefined,
    });
  return { send, passed, next, ack };
}

describe('archiveRequestHandler', () => {
  it('passes a request to the archiver', async () => {
    const t = harness();
    expect(await t.send(request)).toBe('delivered');
    expect(t.passed).toHaveBeenCalledWith(request);
    expect(t.ack).toHaveBeenCalledOnce();
    expect(await harness(false).send(request)).toBe('undeliverable');
  });

  it.each([
    ['another host', { ...request, host: 'pike' }],
    ['an unknown field', { ...request, text: 'hello' }],
    ['an expired one', { ...request, expiresAt: '2026-12-31T23:59:00.000Z' }],
  ])('drops a request with %s', async (_name, body) => {
    const t = harness();
    await t.send(body);
    expect(t.passed).not.toHaveBeenCalled();
    expect(t.ack).toHaveBeenCalledOnce();
  });

  it('leaves every other message alone', async () => {
    const t = harness();
    await t.send(request, 'operator-message');
    expect(t.next).toHaveBeenCalledOnce();
    expect(t.ack).not.toHaveBeenCalled();
  });
});
