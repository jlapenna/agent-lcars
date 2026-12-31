import type { SessionDoc } from '@agent-lcars/telemetry';
import { describe, expect, it, vi } from 'vitest';

import { MemorySessionMessageStore } from './session-message-store';
import { sessionMessageStatusLabel } from './session-message-view';
import {
  readSessionMessages,
  sendSessionMessage,
  type SessionMessageDeps,
  sessionMessageHost,
  sessionMessageInFlight,
  sessionMessagePanel,
} from './session-messages';

vi.mock('server-only', () => ({}));

const NOW = new Date('2026-12-25T12:00:00.000Z');
const SESSION = '0b6f3c1e-58a3-4a0e-9d7c-2f4e5a6b7c8d';
const FIRST = '3f2c1b7e-6a55-4d1e-9c0a-8f1f6f1f2a10';
const SECOND = '9a2c1b7e-6a55-4d1e-9c0a-8f1f6f1f2a11';

function cliSession(overrides: Partial<SessionDoc> = {}): SessionDoc {
  return {
    sessionId: SESSION,
    source: 'cli',
    agent: 'claude-code',
    host: 'Pike',
    liveness: 'live',
    startedAt: '2026-12-25T11:00:00.000Z',
    lastActivityAt: '2026-12-25T11:59:50.000Z',
    observedAt: '2026-12-25T11:59:50.000Z',
    title: 'Tune the alert',
    ...overrides,
  } as SessionDoc;
}

function setup(doc: SessionDoc | 'unknown' = cliSession()) {
  let now = NOW;
  const store = new MemorySessionMessageStore();
  const published: { body: unknown; attributes: Record<string, string> }[] = [];
  let publishFails: 'rejected' | 'uncertain' | undefined;
  const deps: SessionMessageDeps = {
    store,
    publisher: {
      publish: async (data, attributes) => {
        // PERMISSION_DENIED is a rejection; a lost connection is not.
        if (publishFails === 'rejected')
          throw Object.assign(new Error('denied'), { code: 7 });
        if (publishFails) throw new Error('pubsub down');
        published.push({ body: JSON.parse(data.toString('utf8')), attributes });
        return 'm1';
      },
    },
    getSessionDoc: async () => (doc === 'unknown' ? undefined : doc),
    now: () => now,
  };
  const send = (text: string, messageId = FIRST, sessionId = SESSION) =>
    sendSessionMessage(deps, 'octocat', { sessionId, messageId, text });
  return {
    deps,
    store,
    published,
    send,
    failPublishing: (how?: 'rejected' | 'uncertain') => (publishFails = how),
    advance: (ms: number) => (now = new Date(now.getTime() + ms)),
  };
}

describe('sendSessionMessage', () => {
  it('stores the message and publishes it to the session host, then shows it as sending', async () => {
    const t = setup();
    const result = await t.send('  Rebase onto main.\r\nThen push.  ');
    expect(result).toEqual({
      ok: true,
      messages: [
        {
          messageId: FIRST,
          host: 'pike',
          author: 'octocat',
          text: 'Rebase onto main.\nThen push.',
          createdAt: NOW.toISOString(),
          status: 'sending',
        },
      ],
    });
    expect(t.published).toEqual([
      {
        body: {
          messageId: FIRST,
          sessionId: SESSION,
          host: 'pike',
          author: 'octocat',
          text: 'Rebase onto main.\nThen push.',
          createdAt: NOW.toISOString(),
          expiresAt: '2026-12-25T12:05:00.000Z',
        },
        attributes: {
          host: 'pike',
          source: 'operator-message',
          delivery_id: FIRST,
        },
      },
    ]);
  });

  it('stores a repeated request once, and publishes it again under its id while it has no outcome', async () => {
    const t = setup();
    await t.send('hello');
    t.advance(20_000);
    expect((await t.send('hello')).ok).toBe(true);
    expect(await readSessionMessages(t.deps, SESSION)).toHaveLength(1);
    // The same message both times, which its host types at most once.
    expect(t.published).toHaveLength(2);
    expect(t.published[1]).toEqual(t.published[0]);

    await t.store.settle({
      sessionId: SESSION,
      messageId: FIRST,
      host: 'pike',
      outcome: 'delivered',
      now: t.deps.now(),
    });
    expect((await t.send('hello')).ok).toBe(true);
    expect(t.published).toHaveLength(2);
  });

  it('takes one message at a time, until the first has an outcome or lapses', async () => {
    const t = setup();
    await t.send('first');
    expect(await t.send('second', SECOND)).toEqual({
      ok: false,
      error: 'An earlier message to this session is still on its way.',
    });
    expect(await sessionMessageInFlight(t.deps, SESSION)).toBe(true);
    await t.store.settle({
      sessionId: SESSION,
      messageId: FIRST,
      host: 'pike',
      outcome: 'delivered',
      now: NOW,
    });
    expect(await sessionMessageInFlight(t.deps, SESSION)).toBe(false);
    expect((await t.send('second', SECOND)).ok).toBe(true);
    expect(t.published).toHaveLength(2);
  });

  it.each([
    ['empty', '   '],
    ['an escape sequence', 'look \u001b[31mred'],
    ['too long', 'x'.repeat(4_001)],
  ])('refuses text that is %s, and stores nothing', async (_name, text) => {
    const t = setup();
    expect((await t.send(text)).ok).toBe(false);
    expect(t.published).toEqual([]);
    expect(await t.store.list(SESSION)).toEqual([]);
  });

  it.each([
    ['is unknown', 'unknown' as const],
    ['is a fleet session', cliSession({ source: 'issue-agent' } as never)],
    ['has ended', cliSession({ liveness: 'ended' })],
    ['has gone stale', cliSession({ liveness: 'stale' })],
    ['has no host', cliSession({ host: undefined } as never)],
    ...(['opencode', 'antigravity', 'pi'] as const).map(
      (agent) =>
        [
          `is a quiet ${agent} one, which may have switched unreported`,
          cliSession({
            agent,
            liveness: 'idle',
            lastActivityAt: '2026-12-24T12:00:00.000Z',
            observedAt: '2026-12-24T12:00:00.000Z',
          }),
        ] as const,
    ),
  ])('refuses a session that %s', async (_name, doc) => {
    const t = setup(doc);
    expect(await t.send('hello')).toEqual({
      ok: false,
      error:
        'This session is not live on a workstation, so it cannot be messaged.',
    });
    expect(t.published).toEqual([]);
  });

  it('stores and publishes a message to a session quiet past the display hour', async () => {
    const t = setup(
      cliSession({
        liveness: 'idle',
        lastActivityAt: '2026-12-24T12:00:00.000Z',
        observedAt: '2026-12-24T12:00:00.000Z',
      }),
    );
    // Left at its prompt: the display has decayed the session, but no end
    // is recorded, so the host still holds it and answers for what it
    // cannot type into.
    expect(await t.send('hello')).toMatchObject({ ok: true });
    expect((await readSessionMessages(t.deps, SESSION))[0]).toMatchObject({
      messageId: FIRST,
      host: 'pike',
      status: 'sending',
    });
    expect(t.published).toHaveLength(1);
    expect(t.published[0]?.attributes).toMatchObject({
      host: 'pike',
      source: 'operator-message',
      delivery_id: FIRST,
    });
  });

  it.each([
    [
      'a session id that is not one',
      { sessionId: '../x', messageId: FIRST, text: 'a' },
    ],
    [
      'a message id that is not a UUID',
      { sessionId: SESSION, messageId: 'm', text: 'a' },
    ],
    [
      'an extra field',
      { sessionId: SESSION, messageId: FIRST, text: 'a', host: 'laforge' },
    ],
    ['no text', { sessionId: SESSION, messageId: FIRST }],
  ])('refuses %s', async (_name, input) => {
    const t = setup();
    expect(await sendSessionMessage(t.deps, 'octocat', input)).toEqual({
      ok: false,
      error: 'Invalid message.',
    });
  });

  it('records a message the topic rejected as not sent', async () => {
    const t = setup();
    t.failPublishing('rejected');
    const result = await t.send('hello');
    expect(result).toMatchObject({
      ok: false,
      error: 'The message could not be sent. Nothing left the Console.',
    });
    const [message] = await readSessionMessages(t.deps, SESSION);
    expect(message?.status).toBe('unsent');
    expect(result).toHaveProperty('messages', [message]);
    // It does not hold the session's one slot.
    expect(await sessionMessageInFlight(t.deps, SESSION)).toBe(false);
  });

  it('reports a definite rejection even when history cannot be read back', async () => {
    const t = setup();
    t.failPublishing('rejected');
    vi.spyOn(t.store, 'list').mockRejectedValueOnce(new Error('read failed'));

    expect(await t.send('hello')).toEqual({
      ok: false,
      error: 'The message could not be sent. Nothing left the Console.',
    });
    expect(await sessionMessageInFlight(t.deps, SESSION)).toBe(false);
  });

  describe('two overlapping sends of one message', () => {
    // The browser lost the first answer and sent the message again while
    // the first publication was still under way.
    function overlapping() {
      const t = setup();
      const publications: {
        accept: () => void;
        fail: (code?: number) => void;
      }[] = [];
      t.deps.publisher.publish = () =>
        new Promise<string>((resolve, reject) => {
          publications.push({
            accept: () => resolve('m'),
            fail: (code) =>
              reject(Object.assign(new Error('publish failed'), { code })),
          });
        });
      const started = async (count: number) =>
        vi.waitFor(() => expect(publications).toHaveLength(count));
      return { ...t, publications, started };
    }
    const UNAUTHENTICATED = 16;
    const report = (t: ReturnType<typeof overlapping>) =>
      t.store.settle({
        sessionId: SESSION,
        messageId: FIRST,
        host: 'pike',
        outcome: 'delivered',
        now: NOW,
      });

    it.each([
      ['the retry is accepted, then the original is rejected', [1, 0]],
      ['the original is rejected, then the retry is accepted', [0, 1]],
    ] as const)(
      'keeps the session slot and the host’s answer when %s',
      async (_name, order) => {
        const t = overlapping();
        const original = t.send('hello');
        await t.started(1);
        const retry = t.send('hello');
        await t.started(2);
        // Each settles in turn, in the order given.
        const settle = [
          async () => {
            t.publications[0]!.fail(UNAUTHENTICATED);
            return original;
          },
          async () => {
            t.publications[1]!.accept();
            return retry;
          },
        ];
        const results: Awaited<typeof original>[] = [];
        for (const index of order) results[index] = await settle[index]!();
        // One rejection proves nothing: the other publication may leave,
        // or has.
        expect(results[0]).toMatchObject({
          ok: false,
          error: expect.stringContaining('could not confirm'),
        });
        expect(results[1]?.ok).toBe(true);
        const [message] = await readSessionMessages(t.deps, SESSION);
        expect(message?.status).toBe('sending');
        // Accepted once, so nothing about it is unconfirmed.
        expect(message?.sendUnconfirmed).toBeUndefined();
        // The host may hold it: no other instruction runs beside it.
        expect(await sessionMessageInFlight(t.deps, SESSION)).toBe(true);
        expect(await t.send('something else', SECOND)).toMatchObject({
          ok: false,
          error: 'An earlier message to this session is still on its way.',
        });
        // The late report is the message's outcome.
        expect(await report(t)).toBe('recorded');
        expect((await readSessionMessages(t.deps, SESSION))[0]?.status).toBe(
          'delivered',
        );
      },
    );

    it('calls it unsent only once both were rejected', async () => {
      const t = overlapping();
      const original = t.send('hello');
      await t.started(1);
      const retry = t.send('hello');
      await t.started(2);
      t.publications[0]!.fail(UNAUTHENTICATED);
      await original;
      expect(await sessionMessageInFlight(t.deps, SESSION)).toBe(true);
      t.publications[1]!.fail(UNAUTHENTICATED);
      expect(await retry).toMatchObject({
        ok: false,
        error: 'The message could not be sent. Nothing left the Console.',
      });
      expect((await readSessionMessages(t.deps, SESSION))[0]?.status).toBe(
        'unsent',
      );
      expect(await sessionMessageInFlight(t.deps, SESSION)).toBe(false);
    });

    it('never calls it unsent when the other failed where nobody can tell', async () => {
      const t = overlapping();
      const original = t.send('hello');
      await t.started(1);
      const retry = t.send('hello');
      await t.started(2);
      t.publications[1]!.fail();
      await retry;
      t.publications[0]!.fail(UNAUTHENTICATED);
      await original;
      const [message] = await readSessionMessages(t.deps, SESSION);
      expect(message).toMatchObject({
        status: 'sending',
        sendUnconfirmed: true,
      });
      expect(await report(t)).toBe('recorded');
    });
  });

  it.each([
    ['its acceptance cannot be recorded', 'recordPublication'],
    ['the messages cannot be read back', 'list'],
  ] as const)(
    'answers a published message as sent when %s',
    async (_name, method) => {
      const t = setup();
      vi.spyOn(t.store, method).mockRejectedValue(new Error('timed out'));
      const result = await t.send('hello');
      // Its host may already be typing it: never a failure.
      expect(result).toMatchObject({
        ok: true,
        messages: [{ messageId: FIRST, text: 'hello', status: 'sending' }],
      });
      expect(t.published).toHaveLength(1);
      vi.restoreAllMocks();
      // It holds the session's slot like any other sent message.
      expect(await t.send('edited', SECOND)).toMatchObject({
        ok: false,
        error: 'An earlier message to this session is still on its way.',
      });
      expect(t.published).toHaveLength(1);
    },
  );

  it('never says nothing left when a failed publication could not be recorded', async () => {
    const t = setup();
    t.failPublishing('rejected');
    vi.spyOn(t.store, 'recordPublication').mockRejectedValue(
      new Error('timed out'),
    );
    const result = await t.send('hello');
    expect(result).toMatchObject({
      ok: false,
      error: expect.stringContaining('could not confirm'),
    });
    expect((await readSessionMessages(t.deps, SESSION))[0]?.status).toBe(
      'sending',
    );
  });

  it('does not confirm a retry whose message was refused by its host meanwhile', async () => {
    const t = setup();
    await t.send('hello');
    // The host's answer lands between the store counting the retry and
    // the Console reading the message.
    const create = t.store.create.bind(t.store);
    vi.spyOn(t.store, 'create').mockImplementation(async (...given) => {
      const created = await create(...given);
      await t.store.settle({
        sessionId: SESSION,
        messageId: FIRST,
        host: 'pike',
        outcome: 'busy',
        now: NOW,
      });
      return created;
    });
    const result = await t.send('hello');
    expect(result).toMatchObject({ ok: false, renew: true });
    expect(t.published).toHaveLength(1);
  });

  it('publishes a rejected message when the same message is sent again', async () => {
    const t = setup();
    t.failPublishing('rejected');
    expect((await t.send('hello')).ok).toBe(false);
    expect(t.published).toEqual([]);
    t.failPublishing(undefined);
    t.advance(20_000);
    const result = await t.send('hello');
    expect(result.ok).toBe(true);
    // Under the same id, which the host types at most once, and counted
    // from the retry, not from the failed attempt.
    expect(t.published).toHaveLength(1);
    expect(t.published[0]?.attributes['delivery_id']).toBe(FIRST);
    expect(t.published[0]?.body).toMatchObject({
      messageId: FIRST,
      text: 'hello',
      createdAt: '2026-12-25T12:00:20.000Z',
    });
    const messages = await readSessionMessages(t.deps, SESSION);
    expect(messages.map((message) => message.status)).toEqual(['sending']);
  });

  it('keeps a message whose publication is uncertain in the session slot until its host answers', async () => {
    const t = setup();
    // Pub/Sub took the message, and the answer was lost on the way back.
    t.failPublishing('uncertain');
    const failed = await t.send('first wording');
    expect(failed).toMatchObject({ ok: false });
    expect(failed).toHaveProperty('messages.0.status', 'sending');
    expect(failed).toHaveProperty('messages.0.sendUnconfirmed', true);
    expect(await sessionMessageInFlight(t.deps, SESSION)).toBe(true);
    t.failPublishing(undefined);

    // An edited draft is a new message, and the host may hold the first.
    expect(await t.send('second wording', SECOND)).toEqual({
      ok: false,
      error: 'An earlier message to this session is still on its way.',
    });
    expect(t.published).toEqual([]);

    // The host did hold it, and its late answer is recorded.
    expect(
      await t.store.settle({
        sessionId: SESSION,
        messageId: FIRST,
        host: 'pike',
        outcome: 'delivered',
        now: t.deps.now(),
      }),
    ).toBe('recorded');
    const [message] = await readSessionMessages(t.deps, SESSION);
    expect(message?.status).toBe('delivered');
    // Only now does the session take the next one.
    expect((await t.send('second wording', SECOND)).ok).toBe(true);
    expect(t.published.map((entry) => entry.attributes['delivery_id'])).toEqual(
      [SECOND],
    );
  });

  it('publishes an uncertain message again as it was stored, and never calls it unsent', async () => {
    const t = setup();
    t.failPublishing('uncertain');
    await t.send('hello');
    t.advance(20_000);
    // A rejection now proves nothing about the first publication.
    t.failPublishing('rejected');
    expect(await t.send('hello')).toMatchObject({ ok: false });
    expect((await readSessionMessages(t.deps, SESSION))[0]).toMatchObject({
      status: 'sending',
      sendUnconfirmed: true,
    });
    t.failPublishing(undefined);
    expect((await t.send('hello')).ok).toBe(true);
    // The stored message, with its first expiry: a retry extends nothing.
    expect(t.published).toHaveLength(1);
    expect(t.published[0]?.body).toMatchObject({
      messageId: FIRST,
      createdAt: NOW.toISOString(),
      expiresAt: '2026-12-25T12:05:00.000Z',
    });
    const [message] = await readSessionMessages(t.deps, SESSION);
    expect(message).toMatchObject({ status: 'sending' });
    expect(message).not.toHaveProperty('sendUnconfirmed');
  });

  it.each([
    ['while its host may still answer', 5 * 60_000 + 30_000, 'sending'],
    ['after that', 7 * 60_000, 'unanswered'],
  ] as const)(
    'neither publishes nor confirms an expired uncertain message sent again %s',
    async (_when, after, status) => {
      const t = setup();
      t.failPublishing('uncertain');
      await t.send('hello');
      t.failPublishing(undefined);
      t.advance(after);
      const result = await t.send('hello');
      expect(result).toMatchObject({
        ok: false,
        renew: true,
        error:
          'This message expired before its host answered. Send it again to send it as a new message.',
      });
      expect(result).toHaveProperty('messages.0.status', status);
      expect(result).toHaveProperty('messages.0.sendUnconfirmed', true);
      expect(t.published).toEqual([]);
    },
  );

  it('sends the draft of an expired message as a new message once the session is free', async () => {
    const t = setup();
    t.failPublishing('uncertain');
    await t.send('hello');
    t.failPublishing(undefined);
    t.advance(7 * 60_000);
    expect(await t.send('hello')).toMatchObject({ ok: false, renew: true });
    expect((await t.send('hello', SECOND)).ok).toBe(true);
    expect(t.published.map((entry) => entry.attributes['delivery_id'])).toEqual(
      [SECOND],
    );
  });

  it('says what became of a repeated message that was not typed, and confirms one that was', async () => {
    const settled = async (outcome: 'busy' | 'failed' | 'delivered') => {
      const t = setup();
      await t.send('hello');
      await t.store.settle({
        sessionId: SESSION,
        messageId: FIRST,
        host: 'pike',
        outcome,
        ...(outcome === 'failed' && { reason: 'send-failed' }),
        now: t.deps.now(),
      });
      const result = await t.send('hello');
      // Only the first send was published.
      expect(t.published).toHaveLength(1);
      return result;
    };
    expect(await settled('busy')).toMatchObject({
      ok: false,
      renew: true,
      error:
        'Not typed: the session was busy until the message expired. Send it again to send it as a new message.',
    });
    expect(await settled('failed')).toMatchObject({
      ok: false,
      renew: true,
      error:
        'Delivery failed: the terminal did not confirm the text. Open the session to check. Send it again to send it as a new message.',
    });
    expect(await settled('delivered')).toMatchObject({ ok: true });
  });

  it('refuses an id that is stored with other text, and publishes nothing', async () => {
    const t = setup();
    t.failPublishing('rejected');
    await t.send('hello');
    t.failPublishing(undefined);
    expect(await t.send('hello, edited')).toEqual({
      ok: false,
      error:
        'This message was already sent with other text. Write it as a new message.',
    });
    expect(t.published).toEqual([]);
    const [message] = await readSessionMessages(t.deps, SESSION);
    expect(message?.status).toBe('unsent');
  });

  it('shows a message with no outcome as unanswered a minute after it expires', async () => {
    const t = setup();
    await t.send('hello');
    t.advance(5 * 60_000 + 59_000);
    expect((await readSessionMessages(t.deps, SESSION))[0]?.status).toBe(
      'sending',
    );
    t.advance(1_000);
    const [message] = await readSessionMessages(t.deps, SESSION);
    expect(message?.status).toBe('unanswered');
    expect(sessionMessageStatusLabel(message!)).toBe(
      'No answer from pike: its agent is offline or out of date',
    );
  });
});

describe('sessionMessagePanel', () => {
  it('offers a live workstation session and lists its last five messages', async () => {
    const t = setup();
    for (let index = 0; index < 7; index += 1) {
      const messageId = `${FIRST.slice(0, -1)}${index}`;
      await t.send(`message ${index}`, messageId);
      await t.store.settle({
        sessionId: SESSION,
        messageId,
        host: 'pike',
        outcome: 'delivered',
        now: NOW,
      });
    }
    const panel = await sessionMessagePanel(cliSession(), NOW, t.deps);
    expect(panel?.target).toEqual({
      sessionId: SESSION,
      title: 'Tune the alert',
      host: 'pike',
    });
    expect(panel?.recent.map((message) => message.text)).toEqual([
      'message 6',
      'message 5',
      'message 4',
      'message 3',
      'message 2',
    ]);
  });

  it('keeps showing what was sent to a session that can no longer be messaged', async () => {
    const t = setup();
    await t.send('hello');
    const panel = await sessionMessagePanel(
      cliSession({ liveness: 'ended' }),
      NOW,
      t.deps,
    );
    expect(panel?.target).toBeUndefined();
    expect(panel?.recent).toHaveLength(1);
  });

  it('offers a session quiet past the display hour', async () => {
    const t = setup();
    const panel = await sessionMessagePanel(
      cliSession({
        liveness: 'idle',
        lastActivityAt: '2026-12-24T12:00:00.000Z',
        observedAt: '2026-12-24T12:00:00.000Z',
      }),
      NOW,
      t.deps,
    );
    expect(panel?.target).toEqual({
      sessionId: SESSION,
      title: 'Tune the alert',
      host: 'pike',
    });
  });

  it('is absent for a fleet session', async () => {
    const t = setup();
    expect(
      await sessionMessagePanel(
        cliSession({ source: 'issue-agent' } as never),
        NOW,
        t.deps,
      ),
    ).toBeUndefined();
    expect(sessionMessageHost(undefined, NOW)).toBeUndefined();
  });
});

describe('sessionMessageStatusLabel', () => {
  it.each([
    ['delivered', undefined, 'Typed into the session'],
    [
      'busy',
      undefined,
      'Not typed: the session was busy until the message expired',
    ],
    ['undeliverable', 'terminal-gone', 'Not typed: its terminal has closed'],
    [
      'undeliverable',
      'conversation-switched',
      'Not typed: its terminal now shows another conversation',
    ],
    ['undeliverable', 'something-new', 'Not typed: something-new'],
    [
      'refused',
      undefined,
      'Messages are off on pike. Turn them on there with: lcars session messages on',
    ],
    ['unsent', undefined, 'Not sent: nothing left the Console'],
    [
      'failed',
      'interrupted',
      "Delivery failed: the workstation's agent restarted while delivering it. Open the session to check.",
    ],
    [
      'failed',
      'codex-refused',
      'Delivery failed: Codex refused the message. Open the session to check.',
    ],
    ['failed', 'error', 'Delivery failed. Open the session to check.'],
  ] as const)('says what %s (%s) means', (status, reason, label) => {
    expect(sessionMessageStatusLabel({ status, reason, host: 'pike' })).toBe(
      label,
    );
  });

  it('says so while the Console cannot tell whether a message left', () => {
    const uncertain = { host: 'pike', sendUnconfirmed: true } as const;
    expect(sessionMessageStatusLabel({ ...uncertain, status: 'sending' })).toBe(
      'The Console could not confirm this left. It may still be typed: waiting for pike to answer or for it to expire.',
    );
    expect(
      sessionMessageStatusLabel({ ...uncertain, status: 'unanswered' }),
    ).toBe(
      'Probably not sent: the Console could not confirm it left, and pike never answered',
    );
    // Its host's answer says what happened, whatever the Console knew.
    expect(
      sessionMessageStatusLabel({ ...uncertain, status: 'delivered' }),
    ).toBe('Typed into the session');
  });
});
