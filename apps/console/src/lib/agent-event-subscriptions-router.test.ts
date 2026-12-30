import type { Run } from '@agent-lcars/orchestrator';
import type { CliSessionDoc, SessionDoc } from '@agent-lcars/telemetry';
import { agentEventDeliverySchema } from '@agent-lcars/work';
import { describe, expect, it, vi } from 'vitest';

import { routeAgentEvent } from './agent-event-routing';
import { MemoryAgentEventSubscriptionStore } from './agent-event-store';
import {
  type AgentEventsContext,
  agentEventSubscriptionId,
  createAgentEventsHandler,
  deliveryHost,
  MAX_SUBSCRIPTIONS_PER_SESSION,
  MAX_SUBSCRIPTIONS_PER_WORK,
  sessionEventId,
  sessionLiveOnHost,
  sessionReportedByHost,
} from './agent-event-subscriptions-router';
import { HookRegistryUnavailableError } from './hook-event-source';
import type {
  OutlineDocumentObservation,
  OutlineEventStore,
} from './outline-event-store';
import { hashRunToken } from './run-token';
import { MemorySessionAttentionStore } from './session-attention-store';
import { MemorySessionMessageStore } from './session-message-store';
import type { WorkPrincipal } from './work-auth';

const NOW = new Date('2026-11-25T12:00:00.000Z');
const handler = createAgentEventsHandler();

function outlineFixture() {
  const documents = new Map<string, OutlineDocumentObservation>();
  const store: OutlineEventStore = {
    wasRouted: vi.fn(async () => false),
    markRouted: vi.fn(async () => undefined),
    saveNotice: vi.fn(async () => undefined),
    receivedAt: vi.fn(async () => Date.now()),
    notice: vi.fn(async () => undefined),
    document: vi.fn(async (id) => documents.get(id)),
    observe: vi.fn(async (id, agentCreated) => {
      documents.set(id, {
        ...documents.get(id),
        agentCreated,
        creatorVerified: true,
      });
    }),
    saveReceipt: vi.fn(async () => undefined),
    receipt: vi.fn(async () => undefined),
  };
  const ctx = context();
  const publish = vi.fn(async () => undefined);
  ctx.outline = {
    store,
    publish,
    routing: {
      store: ctx.store,
      publisher: { publish: vi.fn(async () => 'message') },
      resumeWork: vi.fn(async () => ({
        outcome: 'queued' as const,
        runId: 'work:a/r2',
      })),
    },
  };
  return { ctx, documents, store, publish };
}

describe('Outline source and creator authority', () => {
  const documentId = '00000000-0000-4000-8000-000000000001';
  const request = { sessionId: 'session-a', key: `outline:doc:${documentId}` };
  it.each([true, false])(
    'records Outline document creator observation (%s)',
    async (agentCreated) => {
      const f = outlineFixture();
      expect(
        (
          await call(f.ctx, 'POST', '/events/outline/observations', {
            documentId,
            agentCreated,
          })
        ).status,
      ).toBe(200);
      expect(f.store.observe).toHaveBeenCalledWith(documentId, agentCreated);
      expect(await f.ctx.store.listForKey(request.key)).toEqual([]);
    },
  );
  it('creates a pending subscription while creator verification is pending and activates or revokes on observation', async () => {
    const f = outlineFixture();
    const pendingRes = await call(
      f.ctx,
      'POST',
      '/events/subscriptions',
      request,
    );
    expect(pendingRes.status).toBe(201);
    expect(pendingRes.json['status']).toBe('pending');
    expect(typeof pendingRes.json['pendingExpiresAt']).toBe('string');
    expect(f.publish).toHaveBeenCalledWith({
      type: 'outline-observe',
      documentId,
    });
    const storedPending = await f.ctx.store.listForKey(request.key);
    expect(storedPending).toHaveLength(1);
    expect(storedPending[0]?.status).toBe('pending');

    // Confirming agentCreated === true activates the pending subscription
    expect(
      (
        await call(f.ctx, 'POST', '/events/outline/observations', {
          documentId,
          agentCreated: true,
        })
      ).status,
    ).toBe(200);
    const storedActive = await f.ctx.store.listForKey(request.key);
    expect(storedActive).toHaveLength(1);
    expect(storedActive[0]?.status).toBe('active');
    expect(storedActive[0]?.pendingExpiresAt).toBeUndefined();

    // Confirming agentCreated === false revokes a pending subscription
    const f2 = outlineFixture();
    expect(
      (await call(f2.ctx, 'POST', '/events/subscriptions', request)).status,
    ).toBe(201);
    expect(
      (
        await call(f2.ctx, 'POST', '/events/outline/observations', {
          documentId,
          agentCreated: false,
        })
      ).status,
    ).toBe(200);
    expect(await f2.ctx.store.listForKey(request.key)).toEqual([]);
  });
  it('rechecks an old ambiguous negative and activates once access returns', async () => {
    const f = outlineFixture();
    f.documents.set(documentId, { agentCreated: false });
    const res = await call(f.ctx, 'POST', '/events/subscriptions', request);
    expect(res.status).toBe(201);
    expect(res.json['status']).toBe('pending');
    expect(f.publish).toHaveBeenCalledWith({
      type: 'outline-observe',
      documentId,
    });
    expect(
      (
        await call(f.ctx, 'POST', '/events/outline/observations', {
          documentId,
          agentCreated: true,
        })
      ).status,
    ).toBe(200);
    const active = await f.ctx.store.listForKey(request.key);
    expect(active).toHaveLength(1);
    expect(active[0]?.status).toBe('active');
  });
  it('rejects another creator even when the session is local and live', async () => {
    const f = outlineFixture();
    f.documents.set(documentId, { agentCreated: false, creatorVerified: true });
    expect(
      (await call(f.ctx, 'POST', '/events/subscriptions', request)).status,
    ).toBe(403);
    expect(await f.ctx.store.listForKey(request.key)).toEqual([]);
  });
  it('accepts creator observations only from the verified pike identity', async () => {
    const f = outlineFixture();
    f.ctx.principal = deliveryPrincipal('laforge');
    expect(
      (
        await call(f.ctx, 'POST', '/events/outline/observations', {
          documentId,
          agentCreated: true,
        })
      ).status,
    ).toBe(403);
    expect(f.store.observe).not.toHaveBeenCalled();
    f.ctx.principal = deliveryPrincipal('pike');
    expect(
      (
        await call(f.ctx, 'POST', '/events/outline/observations', {
          documentId,
          agentCreated: true,
        })
      ).status,
    ).toBe(200);
    expect(f.store.observe).toHaveBeenCalledWith(documentId, true);
  });
  it('refuses a non-source host before accepting a notice report', async () => {
    const f = outlineFixture();
    f.ctx.principal = deliveryPrincipal('laforge');
    expect(
      (
        await call(f.ctx, 'POST', '/events/outline', {
          noticeId: documentId,
          outcome: 'accepted',
          agentCreated: true,
        })
      ).status,
    ).toBe(403);
    expect(f.store.notice).not.toHaveBeenCalled();
  });
  it('does not let an unverified bearer act as a source host', async () => {
    const f = outlineFixture();
    f.ctx.principal = undefined;
    f.ctx.bearerToken = 'unverified';
    expect(
      (
        await call(f.ctx, 'POST', '/events/outline/observations', {
          documentId,
          agentCreated: true,
        })
      ).status,
    ).toBe(401);
    expect(f.store.observe).not.toHaveBeenCalled();
  });
});

function deliveryPrincipal(host: string): WorkPrincipal {
  return {
    principal: `svc:agent-events-${host}`,
    subject: `agent-events-${host}@agent-lcars.iam.gserviceaccount.com`,
    scopes: new Set(['events.deliver']),
    pipelines: ['goose'],
    via: 'google',
  };
}

function cliSession(
  sessionId: string,
  overrides: Partial<CliSessionDoc> = {},
): CliSessionDoc {
  return {
    sessionId,
    source: 'cli',
    host: 'pike',
    liveness: 'live',
    agent: 'claude-code',
    startedAt: '2026-11-25T11:00:00.000Z',
    lastActivityAt: '2026-11-25T11:59:00.000Z',
    turns: 3,
    toolCallCounts: {},
    tokens: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 },
    deliverables: {},
    ...overrides,
  } as CliSessionDoc;
}

function context(
  overrides: Partial<AgentEventsContext> & {
    sessions?: SessionDoc[];
  } = {},
): AgentEventsContext & { store: MemoryAgentEventSubscriptionStore } {
  const sessions = new Map(
    (overrides.sessions ?? [cliSession('session-a')]).map((doc) => [
      doc.sessionId,
      doc,
    ]),
  );
  return {
    githubRepositories: ['jlapenna/homelab', 'jlapenna/agent-lcars'],
    principal: deliveryPrincipal('pike'),
    store: new MemoryAgentEventSubscriptionStore(),
    attention: new MemorySessionAttentionStore(),
    messages: new MemorySessionMessageStore(),
    readRun: async () => undefined,
    getSessionDoc: async (id) => sessions.get(id),
    readSessionDoc: async (id) => sessions.get(id),
    now: () => NOW,
    ...overrides,
  } as AgentEventsContext & { store: MemoryAgentEventSubscriptionStore };
}

async function call(
  ctx: AgentEventsContext,
  method: string,
  path: string,
  body?: unknown,
) {
  const { matched, response } = await handler.handle(
    new Request(`https://lcars.test/api/work/v1${path}`, {
      method,
      ...(body === undefined
        ? {}
        : {
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body),
          }),
    }),
    { prefix: '/api/work/v1', context: ctx },
  );
  expect(matched).toBe(true);
  return {
    status: response?.status,
    json: (await response?.json()) as Record<string, unknown>,
  };
}

const subscribe = (ctx: AgentEventsContext, body: Record<string, unknown>) =>
  call(ctx, 'POST', '/events/subscriptions', body);

describe('deliveryHost', () => {
  it('reads the host from a verified delivery service account', () => {
    expect(
      deliveryHost({
        subject: 'agent-events-pike@agent-lcars.iam.gserviceaccount.com',
        via: 'google',
      }),
    ).toBe('pike');
  });

  it.each([
    [
      'another service account',
      'work-reader@agent-lcars.iam.gserviceaccount.com',
      'google',
    ],
    ['a non-service-account email', 'agent-events-pike@example.com', 'google'],
    ['a session login', 'github:agent-events-pike', 'session'],
    [
      'a delivery email reached without a Google token',
      'agent-events-pike@agent-lcars.iam.gserviceaccount.com',
      'oidc',
    ],
  ] as const)('refuses %s', (_label, subject, via) => {
    expect(deliveryHost({ subject, via })).toBeUndefined();
  });
});

describe('sessionLiveOnHost', () => {
  it('accepts a live or idle CLI session reported by the host', () => {
    expect(sessionLiveOnHost(cliSession('a'), 'pike')).toBe(true);
    expect(
      sessionLiveOnHost(cliSession('a', { liveness: 'idle' }), 'pike'),
    ).toBe(true);
  });

  it.each(['live', 'idle'] as const)(
    'accepts a %s session that has been quiet for days: only a recorded end ends it',
    (liveness) => {
      const doc = cliSession('a', {
        liveness,
        lastActivityAt: '2026-11-20T09:00:00.000Z',
      });
      expect(sessionLiveOnHost(doc, 'pike')).toBe(true);
    },
  );

  it.each([
    ['missing', undefined],
    ['on another host', cliSession('a', { host: 'laforge' })],
    ['without a host', cliSession('a', { host: undefined })],
    ['ended', cliSession('a', { liveness: 'ended' })],
    ['stale', cliSession('a', { liveness: 'stale' })],
    [
      'a dispatched run',
      { ...cliSession('a'), source: 'issue-agent' } as unknown as SessionDoc,
    ],
  ])('refuses a session that is %s', (_label, doc) => {
    expect(sessionLiveOnHost(doc, 'pike')).toBe(false);
  });
});

describe('POST /events/comment-receipts', () => {
  const path = '/events/comment-receipts';
  const body = {
    key: 'github:pr:jlapenna/homelab#3827',
    operation: '6030420b-abac-4962-b488-58a35f95f56c',
    sessionId: 'session-a',
  };
  it('authenticates the target and refuses a forged target or wrong provider ID', async () => {
    const ctx = context();
    await subscribe(ctx, {
      key: body.key,
      sessionId: body.sessionId,
      excludeSelf: true,
    });
    expect(
      (await call(ctx, 'POST', path, { ...body, sessionId: 'absent' })).status,
    ).toBe(403);
    expect(
      (
        await call(ctx, 'POST', path, {
          ...body,
          target: { type: 'work', workId: 'x' },
        })
      ).status,
    ).toBe(400);
    expect(
      (await call(ctx, 'POST', path, { ...body, commentId: body.operation }))
        .status,
    ).toBe(400);
    expect((await call(ctx, 'POST', path, body)).json).toEqual({
      recorded: true,
    });
    expect(
      (await call(ctx, 'POST', path, { ...body, commentId: '10' })).json,
    ).toEqual({ recorded: true });
  });
});

describe('POST /events/subscriptions', () => {
  it.each([
    { key: 'github:pr:outside/upstream#1' },
    { key: 'github:run:outside/upstream/42' },
    { key: 'github:issue:outside/upstream#1' },
    { key: 'outline:doc:12345678-1234-1234-1234-123456789abc' },
  ])('refuses a registration without a producer: %j', async (request) => {
    const ctx = context();
    const { status } = await subscribe(ctx, {
      sessionId: 'session-a',
      ...request,
    });
    expect(status).toBe(403);
    expect(await ctx.store.countForSession('session-a')).toBe(0);
  });

  it('reuses the structured subscription when registered by query URI', async () => {
    const ctx = context();
    const sessionId = 'session-a';
    const uri = await subscribe(ctx, {
      sessionId,
      key: 'lcars://github/pr/JLaPenna/Homelab%233827?kinds=review,merged&until=merged&exclude-actors=Joe&deliver=idle',
    });
    const legacy = await subscribe(ctx, {
      sessionId,
      key: 'github:pr:jlapenna/homelab#3827',
      kinds: ['review', 'merged'],
      until: 'merged',
      excludeActors: ['joe'],
      deliver: 'idle',
    });
    expect(uri.status).toBe(201);
    expect(uri.json).toEqual(legacy.json);
    expect(await ctx.store.countForSession(sessionId)).toBe(1);
  });

  it('reuses a pre-rollout default subscription without freezing its kinds', async () => {
    const ctx = context();
    const legacy = {
      key: 'github:pr:jlapenna/homelab#3827',
      source: 'github:pr' as const,
      target: {
        type: 'session' as const,
        sessionId: 'session-a',
        host: 'pike',
      },
      until: 'merged',
      createdAt: NOW.toISOString(),
    };
    const id = agentEventSubscriptionId(legacy);
    await ctx.store.create({ ...legacy, id });
    const result = await subscribe(ctx, {
      sessionId: 'session-a',
      key: legacy.key,
      until: 'merged',
    });
    expect(result.status).toBe(201);
    expect(result.json['id']).toBe(id);
    expect(result.json['kinds']).toBeUndefined();
    expect(await ctx.store.countForSession('session-a')).toBe(1);
  });

  it('keeps existing watch IDs for running delivery and stores idle-only watches separately', async () => {
    const ctx = context();
    const request = {
      key: 'github:pr:jlapenna/homelab#3827',
      sessionId: 'session-a',
    };
    const plain = await subscribe(ctx, request);
    const running = await subscribe(ctx, { ...request, deliver: 'running' });
    const idle = await subscribe(ctx, { ...request, deliver: 'idle' });
    expect(running.status).toBe(201);
    expect(running.json['id']).toBe(plain.json['id']);
    expect(idle.status).toBe(201);
    expect(idle.json['deliver']).toBe('idle');
    expect(idle.json['id']).not.toBe(plain.json['id']);
  });

  it('gives excluded actors their own subscription id', async () => {
    const ctx = context();
    const plain = await subscribe(ctx, {
      sessionId: 'session-a',
      key: 'github:pr:jlapenna/homelab#3827',
    });
    const excluded = await subscribe(ctx, {
      sessionId: 'session-a',
      key: 'github:pr:jlapenna/homelab#3827',
      excludeActors: ['JLaPenna'],
    });
    expect(excluded.status).toBe(201);
    expect(excluded.json['id']).not.toBe(plain.json['id']);
    expect(excluded.json['excludeActors']).toEqual(['jlapenna']);
    const again = await subscribe(ctx, {
      sessionId: 'session-a',
      key: 'github:pr:jlapenna/homelab#3827',
      excludeActors: ['jlapenna'],
    });
    expect(again.json['id']).toBe(excluded.json['id']);
  });

  it('subscribes a live session on the calling host', async () => {
    const ctx = context();
    const { status, json } = await subscribe(ctx, {
      sessionId: 'session-a',
      key: 'github:pr:JLapenna/Homelab#3827',
      kinds: ['review', 'merged'],
      until: 'merged',
    });
    expect(status).toBe(201);
    const target = { type: 'session', sessionId: 'session-a', host: 'pike' };
    expect(json).toEqual({
      id: agentEventSubscriptionId({
        key: 'github:pr:jlapenna/homelab#3827',
        kinds: ['review', 'merged'],
        until: 'merged',
        target: target as never,
      }),
      key: 'github:pr:jlapenna/homelab#3827',
      source: 'github:pr',
      kinds: ['review', 'merged'],
      until: 'merged',
      target,
      createdAt: NOW.toISOString(),
    });
    expect(ctx.store.documents.size).toBe(1);
  });

  it('returns the existing subscription for a repeated request', async () => {
    const ctx = context();
    const body = { sessionId: 'session-a', key: 'lcars:session:other' };
    const first = await subscribe(ctx, body);
    const later = context({
      store: ctx.store,
      now: () => new Date(NOW.getTime() + 60_000),
    });
    const second = await subscribe(later, body);
    expect(second.status).toBe(201);
    expect(second.json).toEqual(first.json);
    expect(ctx.store.documents.size).toBe(1);
  });

  it('takes the host from the identity, never the body', async () => {
    const ctx = context();
    const { status } = await subscribe(ctx, {
      sessionId: 'session-a',
      key: 'lcars:session:other',
      host: 'laforge',
    });
    expect(status).toBe(400);
    expect(ctx.store.documents.size).toBe(0);
  });

  it('refuses a session another host reports, with no hint that it exists', async () => {
    const ctx = context({
      principal: deliveryPrincipal('laforge'),
    });
    const { status, json } = await subscribe(ctx, {
      sessionId: 'session-a',
      key: 'lcars:session:other',
    });
    expect(status).toBe(403);
    expect(json['message']).toBe(
      'Session session-a is not a live session reported by laforge',
    );
    const missing = await subscribe(ctx, {
      sessionId: 'session-missing',
      key: 'lcars:session:other',
    });
    expect(missing.status).toBe(403);
    expect(ctx.store.documents.size).toBe(0);
  });

  it('refuses an ended session', async () => {
    const ctx = context({
      sessions: [cliSession('session-a', { liveness: 'ended' })],
    });
    const { status } = await subscribe(ctx, {
      sessionId: 'session-a',
      key: 'lcars:session:other',
    });
    expect(status).toBe(403);
  });

  it.each([
    [{ key: 'nope' }, 'not a key of the form'],
    [{ key: 'lcars:session:other', kinds: ['merged'] }, 'has no kind merged'],
    [
      { key: 'lcars:session:other', kinds: ['idle'], until: 'ended' },
      'is not covered by the subscribed kinds',
    ],
  ])('refuses a malformed request %j', async (request, message) => {
    const ctx = context();
    const { status, json } = await subscribe(ctx, {
      sessionId: 'session-a',
      ...request,
    });
    expect(status).toBe(400);
    expect(String(json['message'])).toContain(message);
  });

  it('leaves Work targets to a dispatched run with its run token', async () => {
    const ctx = context();
    for (const extra of [
      { workId: '01J5Z3K9QX8F0N2B4V6C8D1E3G' },
      { runId: 'work:01J5Z3K9QX8F0N2B4V6C8D1E3G/r1' },
    ]) {
      const { status, json } = await subscribe(ctx, {
        sessionId: 'session-a',
        key: 'lcars:session:other',
        ...extra,
      });
      expect(status).toBe(400);
      expect(json['message']).toBe(
        'Work targets are subscribed by a dispatched run with its run token; subscribe a session with sessionId',
      );
    }
  });

  it('requires a sessionId', async () => {
    const { status, json } = await subscribe(context(), {
      key: 'lcars:session:other',
    });
    expect(status).toBe(400);
    expect(json['message']).toBe('sessionId is required');
  });

  it('caps subscriptions per session', async () => {
    const ctx = context();
    for (let n = 0; n < MAX_SUBSCRIPTIONS_PER_SESSION; n++)
      expect(
        (
          await subscribe(ctx, {
            sessionId: 'session-a',
            key: `lcars:session:other-${n}`,
          })
        ).status,
      ).toBe(201);
    const { status } = await subscribe(ctx, {
      sessionId: 'session-a',
      key: 'lcars:session:one-too-many',
    });
    expect(status).toBe(409);
    // A repeat of an existing subscription is still answered.
    expect(
      (
        await subscribe(ctx, {
          sessionId: 'session-a',
          key: 'lcars:session:other-0',
        })
      ).status,
    ).toBe(201);
  });
});

describe('authorization', () => {
  const operator: WorkPrincipal = {
    principal: 'user:jlapenna',
    subject: 'github:jlapenna',
    scopes: new Set(['work.operator', 'secrets.admin', 'work.claw.admit']),
    pipelines: ['claude'],
    via: 'session',
  };
  const misconfigured: WorkPrincipal = {
    ...deliveryPrincipal('pike'),
    subject: 'work-reader@agent-lcars.iam.gserviceaccount.com',
  };

  it.each([
    ['no principal', undefined],
    ['a Work operator', operator],
    ['events.deliver granted to a non-delivery identity', misconfigured],
  ])('answers 401 to %s before reading anything', async (_label, principal) => {
    const reads: string[] = [];
    const ctx = context({
      getSessionDoc: async (id) => {
        reads.push(id);
        return cliSession(id);
      },
    });
    if (principal === undefined) delete ctx.principal;
    else ctx.principal = principal;
    for (const [method, path, body] of [
      ['POST', '/events/subscriptions', { sessionId: 'session-a', key: 'x' }],
      ['GET', '/events/subscriptions', undefined],
      ['DELETE', '/events/subscriptions/abc', undefined],
    ] as const)
      expect((await call(ctx, method, path, body)).status).toBe(401);
    expect(reads).toEqual([]);
  });
});

describe('GET and DELETE /events/subscriptions', () => {
  async function seeded() {
    const store = new MemoryAgentEventSubscriptionStore();
    const sessions = [
      cliSession('session-a'),
      cliSession('session-b'),
      cliSession('session-c', { host: 'laforge' }),
    ];
    const pike = context({ store, sessions });
    const laforge = context({
      store,
      sessions,
      principal: deliveryPrincipal('laforge'),
    });
    const a = await subscribe(pike, {
      sessionId: 'session-a',
      key: 'lcars:session:x',
    });
    const b = await subscribe(pike, {
      sessionId: 'session-b',
      key: 'lcars:session:x',
    });
    const c = await subscribe(laforge, {
      sessionId: 'session-c',
      key: 'lcars:session:x',
    });
    return {
      store,
      pike,
      laforge,
      ids: [a, b, c].map(({ json }) => String(json['id'])),
    };
  }

  it("lists only the calling host's subscriptions, optionally one session's", async () => {
    const { pike, ids } = await seeded();
    const all = await call(pike, 'GET', '/events/subscriptions');
    expect(all.status).toBe(200);
    expect(
      (all.json['subscriptions'] as { id: string }[]).map(({ id }) => id),
    ).toEqual([ids[0], ids[1]].sort());
    const one = await call(
      pike,
      'GET',
      '/events/subscriptions?sessionId=session-b',
    );
    expect(
      (one.json['subscriptions'] as { id: string }[]).map(({ id }) => id),
    ).toEqual([ids[1]]);
  });

  it('refuses cleanup for a registration replaced before DELETE reaches the Console', async () => {
    const { store, pike, ids } = await seeded();
    const id = ids[0]!;
    const stale = new Date(NOW.getTime() - 1000).toISOString();
    const result = await call(pike, 'DELETE', '/events/subscriptions/' + id, {
      expectedCreatedAt: stale,
    });
    expect(result.status).toBe(409);
    expect((await store.get(id))?.createdAt).toBe(NOW.toISOString());
  });

  it('preserves a replacement made between authorization and unsubscribe', async () => {
    const { store, pike, ids } = await seeded();
    const id = ids[0]!;
    const original = (await store.get(id))!;
    const replacement = { ...original, createdAt: '2026-11-25T12:01:00.000Z' };
    vi.spyOn(store, 'get').mockImplementationOnce(async () => {
      await store.delete(id);
      await store.create(replacement);
      return original;
    });

    const result = await call(pike, 'DELETE', `/events/subscriptions/${id}`);
    expect(await store.get(id)).toEqual(replacement);
    expect(result.status).toBe(409);
  });

  it("deletes the calling host's subscription and hides another host's", async () => {
    const { store, pike, laforge, ids } = await seeded();
    const other = await call(pike, 'DELETE', `/events/subscriptions/${ids[2]}`);
    expect(other.status).toBe(404);
    expect(store.documents.has(ids[2]!)).toBe(true);

    const own = await call(pike, 'DELETE', `/events/subscriptions/${ids[0]}`);
    expect(own).toEqual({
      status: 200,
      json: { id: ids[0], deleted: true, createdAt: NOW.toISOString() },
    });
    expect(store.documents.has(ids[0]!)).toBe(false);
    // A lost success response must still let the owner cancel its queued notices.
    const path = `/events/subscriptions/${ids[0]}`;
    expect(await call(pike, 'DELETE', path)).toEqual(own);
    expect((await call(laforge, 'DELETE', path)).status).toBe(404);
    expect(
      (
        await call(pike, 'DELETE', path, {
          expectedCreatedAt: new Date(NOW.getTime() - 1000).toISOString(),
        })
      ).status,
    ).toBe(404);
  });
});

describe('a dispatched run subscribing its Work (#3570)', () => {
  const WORK_ID = '01J5Z3K9QX8F0N2B4V6C8D1E3G';
  const OTHER_WORK = '01J5Z3K9QX8F0N2B4V6C8D1E3H';
  const RUN_ID = `work:${WORK_ID}/r1`;
  const TOKEN = 'run-token-1';

  function run(overrides: Partial<Run> = {}): Run {
    return {
      runId: RUN_ID,
      task: { workId: WORK_ID },
      state: 'running',
      pipeline: 'claude',
      priority: 'normal',
      requestId: 'req-1',
      requestSource: 'caller',
      params: { mode: 'implement' },
      queue: {
        state: 'claimed',
        claimedAt: '2026-11-25T11:50:00.000Z',
        tokenHash: hashRunToken(TOKEN),
      },
      leaseExpiresAt: '2026-11-25T13:00:00.000Z',
      events: [],
      createdAt: '2026-11-25T11:50:00.000Z',
      updatedAt: '2026-11-25T11:50:00.000Z',
      ...overrides,
    };
  }

  function runContext(runs: Run[] = [run()], token = TOKEN) {
    const byId = new Map(runs.map((r) => [r.runId, r]));
    const ctx = context({
      bearerToken: token,
      readRun: async (id) => byId.get(id),
    });
    delete ctx.principal;
    return ctx;
  }

  it('binds comment receipts to the authenticated run’s Work', async () => {
    const ctx = runContext();
    const key = 'github:pr:jlapenna/homelab#3827';
    const body = {
      key,
      runId: RUN_ID,
      operation: '6030420b-abac-4962-b488-58a35f95f56c',
    };
    await subscribe(ctx, { key, runId: RUN_ID, excludeSelf: true });
    const path = '/events/comment-receipts';
    expect(
      (await call(runContext([run()], 'incorrect'), 'POST', path, body)).status,
    ).toBe(401);
    expect(
      (await call(ctx, 'POST', path, { ...body, sessionId: 'other' })).status,
    ).toBe(403);
    expect((await call(ctx, 'POST', path, body)).json).toEqual({
      recorded: true,
    });
    expect(
      (await call(ctx, 'POST', path, { ...body, commentId: '42' })).json,
    ).toEqual({ recorded: true });
  });

  it('subscribes the run’s own Work, idempotently', async () => {
    const ctx = runContext();
    const first = await subscribe(ctx, {
      runId: RUN_ID,
      key: 'github:run:jlapenna/agent-lcars/42',
      until: 'completed',
    });
    expect(first.status).toBe(201);
    expect(first.json).toMatchObject({
      key: 'github:run:jlapenna/agent-lcars/42',
      until: 'completed',
      target: { type: 'work', workId: WORK_ID },
    });
    const again = await subscribe(ctx, {
      runId: RUN_ID,
      workId: WORK_ID,
      key: 'github:run:jlapenna/agent-lcars/42',
      until: 'completed',
    });
    expect(again.json['id']).toBe(first.json['id']);
    expect(ctx.store.documents.size).toBe(1);
  });

  it('refuses a watch on the session of a run, which reports no events', async () => {
    const ctx = runContext();
    ctx.getSessionDoc = async (id) =>
      ({
        ...cliSession(id),
        source: id === 'run-session' ? 'issue-agent' : 'cli',
      }) as SessionDoc;
    const refused = await subscribe(ctx, {
      runId: RUN_ID,
      key: 'lcars:session:run-session',
    });
    expect(refused.status).toBe(403);
    expect(refused.json['message']).toContain('watch its pull request');
    expect(ctx.store.documents.size).toBe(0);
    expect(
      (await subscribe(ctx, { runId: RUN_ID, key: 'lcars:session:cli' }))
        .status,
    ).toBe(201);
  });

  it('refuses terminal delivery in a Work subscription URI', async () => {
    const result = await subscribe(runContext(), {
      runId: RUN_ID,
      key: 'lcars://lcars/session/other?deliver=running',
    });
    expect(result.status).toBe(400);
    expect(result.json['message']).toContain('terminal sessions');
  });

  it('refuses a run subscribing for another Work', async () => {
    const ctx = runContext();
    const { status, json } = await subscribe(ctx, {
      runId: RUN_ID,
      workId: OTHER_WORK,
      key: 'lcars:session:other',
    });
    expect(status).toBe(403);
    expect(json['message']).toBe('A run may subscribe only its own Work');
    expect(ctx.store.documents.size).toBe(0);
  });

  it.each([
    ['a wrong token', [run()], 'not-the-token'],
    ['a settled run', [run({ state: 'finished' })], TOKEN],
    [
      'an expired lease',
      [run({ leaseExpiresAt: '2026-11-25T11:59:59.000Z' })],
      TOKEN,
    ],
    ['an unknown run', [], TOKEN],
    ['an unclaimed run', [run({ queue: { state: 'queued' } })], TOKEN],
  ] as const)(
    'answers 401 to %s before reading anything else',
    async (_label, runs, token) => {
      const ctx = runContext([...runs], token);
      for (const [method, path, body] of [
        [
          'POST',
          '/events/subscriptions',
          { runId: RUN_ID, key: 'lcars:session:x' },
        ],
        [
          'GET',
          `/events/subscriptions?runId=${encodeURIComponent(RUN_ID)}`,
          undefined,
        ],
        // A DELETE carries its runId in the body, as the oRPC client sends it.
        ['DELETE', '/events/subscriptions/abc', { runId: RUN_ID }],
      ] as const)
        expect((await call(ctx, method, path, body)).status).toBe(401);
      expect(ctx.store.documents.size).toBe(0);
    },
  );

  it('needs the runId the token belongs to', async () => {
    const { status, json } = await subscribe(runContext(), {
      key: 'lcars:session:x',
    });
    expect(status).toBe(401);
    expect(json['message']).toBe(
      'events.deliver scope, or a run token with its runId, required',
    );
  });

  it.each([
    [
      'a run of issue work',
      run({
        runId: 'octo/example#7/r1',
        task: { repo: 'octo/example', issue: 7 },
      }),
      403,
      'Only a run of native Work can subscribe; LCARS already resumes issue and pull-request work on reviews and CI',
    ],
    [
      'a recipe run',
      run({ pipeline: 'goose', params: { mode: 'recipe' } }),
      403,
      'This run’s Work cannot be resumed by an event: only agent runs (claude, codex, opencode, agy, pi) of coding Work can',
    ],
    [
      'a review run',
      run({ params: { mode: 'review' } }),
      403,
      'This run’s Work cannot be resumed by an event: only agent runs (claude, codex, opencode, agy, pi) of coding Work can',
    ],
  ] as const)('refuses %s', async (_label, subscriber, status, message) => {
    const ctx = runContext([subscriber]);
    const result = await subscribe(ctx, {
      runId: subscriber.runId,
      key: 'lcars:session:x',
    });
    expect(result.status).toBe(status);
    expect(result.json['message']).toBe(message);
  });

  it('refuses a session target and the Work’s own state from a run', async () => {
    const ctx = runContext();
    expect(
      (
        await subscribe(ctx, {
          runId: RUN_ID,
          sessionId: 'session-a',
          key: 'lcars:session:x',
        })
      ).json['message'],
    ).toBe('A run subscribes its Work, not a session');
    expect(
      (await subscribe(ctx, { runId: RUN_ID, key: `lcars:work:${WORK_ID}` }))
        .json['message'],
    ).toBe('A Work cannot subscribe to its own state');
  });

  it('caps subscriptions per Work', async () => {
    const ctx = runContext();
    for (let n = 0; n < MAX_SUBSCRIPTIONS_PER_WORK; n++)
      expect(
        (await subscribe(ctx, { runId: RUN_ID, key: `lcars:session:s-${n}` }))
          .status,
      ).toBe(201);
    expect(
      (await subscribe(ctx, { runId: RUN_ID, key: 'lcars:session:too-many' }))
        .status,
    ).toBe(409);
  });

  it('lists and removes only its own Work’s subscriptions', async () => {
    const ctx = runContext();
    const own = await subscribe(ctx, { runId: RUN_ID, key: 'lcars:session:x' });
    const ownId = String(own.json['id']);
    const otherId = agentEventSubscriptionId({
      key: 'lcars:session:x',
      target: { type: 'work', workId: OTHER_WORK },
    });
    await ctx.store.create({
      id: otherId,
      key: 'lcars:session:x',
      source: 'lcars:session',
      target: { type: 'work', workId: OTHER_WORK },
      createdAt: NOW.toISOString(),
    });
    const sessionId = agentEventSubscriptionId({
      key: 'lcars:session:x',
      target: { type: 'session', sessionId: 'session-a', host: 'pike' },
    });
    await ctx.store.create({
      id: sessionId,
      key: 'lcars:session:x',
      source: 'lcars:session',
      target: { type: 'session', sessionId: 'session-a', host: 'pike' },
      createdAt: NOW.toISOString(),
    });
    const q = `runId=${encodeURIComponent(RUN_ID)}`;
    const listed = await call(ctx, 'GET', `/events/subscriptions?${q}`);
    expect(
      (listed.json['subscriptions'] as { id: string }[]).map(({ id }) => id),
    ).toEqual([ownId]);
    for (const id of [otherId, sessionId])
      expect(
        (
          await call(ctx, 'DELETE', `/events/subscriptions/${id}`, {
            runId: RUN_ID,
          })
        ).status,
      ).toBe(404);
    expect(
      (
        await call(ctx, 'DELETE', `/events/subscriptions/${ownId}`, {
          runId: RUN_ID,
        })
      ).json,
    ).toEqual({ id: ownId, deleted: true });

    // A host sees no Work subscriptions and cannot remove one.
    const host = context({ store: ctx.store });
    expect(
      (
        (await call(host, 'GET', '/events/subscriptions')).json[
          'subscriptions'
        ] as { id: string }[]
      ).map(({ id }) => id),
    ).toEqual([sessionId]);
    expect(
      (await call(host, 'DELETE', `/events/subscriptions/${otherId}`)).status,
    ).toBe(404);
  });

  it('cannot opt native Work into a host stream or publish host events', async () => {
    const ctx = runContext();
    expect(
      (
        await subscribe(ctx, {
          runId: RUN_ID,
          key: 'github:pr:outside/upstream#1',
          githubStream: true,
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await call(ctx, 'POST', '/events/github', {
          event: {
            id: 'preview1',
            key: 'github:pr:outside/upstream#1',
            kind: 'merged',
            occurredAt: NOW.toISOString(),
          },
        })
      ).status,
    ).toBe(401);
  });

  it('may not report session events', async () => {
    const ctx = runContext();
    expect(
      (
        await call(ctx, 'POST', '/events/session', {
          sessionId: 'session-a',
          kind: 'ended',
          occurredAt: '2026-11-25T11:59:30.000Z',
        })
      ).status,
    ).toBe(401);
  });
});

describe('POST /events/session', () => {
  /** A context whose events are routed for real through its own store, to
   * a recording publisher. */
  function routed(overrides: Parameters<typeof context>[0] = {}) {
    const ctx = context({
      sessions: [cliSession('session-a'), cliSession('session-b')],
      ...overrides,
    });
    let n = 0;
    const publish = vi.fn(async () => `message-${++n}`);
    ctx.routeEvent = (event, origin) =>
      routeAgentEvent(
        event,
        {
          store: ctx.store,
          publisher: { publish },
          resumeWork: async () => ({ outcome: 'queued' }),
        },
        origin,
      );
    return { ctx, publish };
  }

  const report = (ctx: AgentEventsContext, body: Record<string, unknown>) =>
    call(ctx, 'POST', '/events/session', body);

  it('skips only the originating session and still ends both subscriptions', async () => {
    const { ctx, publish } = routed();
    for (const sessionId of ['session-a', 'session-b']) {
      const created = await subscribe(ctx, {
        sessionId,
        key: 'lcars://lcars/session/session-a?exclude-self=true',
      });
      expect(created.json['excludeSelf']).toBe(true);
    }
    const body = {
      sessionId: 'session-a',
      occurredAt: '2026-11-25T11:59:30.000Z',
    };
    expect(
      (await report(ctx, { ...body, kind: 'idle' })).json['delivered'],
    ).toBe(1);
    const [data] = publish.mock.calls[0] as unknown as [Buffer];
    expect(JSON.parse(data.toString()).target.sessionId).toBe('session-b');
    expect(
      (await report(ctx, { ...body, kind: 'ended' })).json['delivered'],
    ).toBe(2);
    expect(ctx.store.documents.size).toBe(0);
  });

  it('routes an ended session to its subscribers once', async () => {
    const { ctx, publish } = routed();
    await subscribe(ctx, {
      sessionId: 'session-b',
      key: 'lcars:session:session-a',
      until: 'ended',
    });
    const body = {
      sessionId: 'session-a',
      kind: 'ended',
      occurredAt: '2026-11-25T11:59:30.000Z',
    };
    const first = await report(ctx, body);
    expect(first).toEqual({
      status: 200,
      json: {
        eventId: 'session.session-a.ended.2026-11-25T11:59:30.000Z',
        delivered: 1,
      },
    });
    const [data, attributes] = publish.mock.calls[0] as unknown as [
      Buffer,
      Record<string, string>,
    ];
    expect(attributes['host']).toBe('pike');
    const delivery = agentEventDeliverySchema.parse(
      JSON.parse(data.toString('utf8')),
    );
    expect(delivery).toMatchObject({
      target: { type: 'session', sessionId: 'session-b', host: 'pike' },
      event: {
        key: 'lcars:session:session-a',
        kind: 'ended',
        occurredAt: '2026-11-25T11:59:30.000Z',
      },
      ended: true,
    });
    // The until kind ended the subscription; a repeat routes nowhere.
    expect(ctx.store.documents.size).toBe(0);
    expect((await report(ctx, body)).json['delivered']).toBe(0);
    expect(publish).toHaveBeenCalledTimes(1);
  });

  it('accepts an ended report for a session that is no longer live', async () => {
    const { ctx } = routed({
      sessions: [cliSession('session-a', { liveness: 'ended' })],
    });
    expect(
      (
        await report(ctx, {
          sessionId: 'session-a',
          kind: 'ended',
          occurredAt: '2026-11-25T11:59:30.000Z',
        })
      ).status,
    ).toBe(200);
  });

  it('routes idle only for a live session on the host', async () => {
    const live = routed();
    await subscribe(live.ctx, {
      sessionId: 'session-b',
      key: 'lcars:session:session-a',
      kinds: ['idle'],
    });
    const idle = {
      sessionId: 'session-a',
      kind: 'idle',
      occurredAt: '2026-11-25T11:59:50.000Z',
    };
    expect((await report(live.ctx, idle)).json['delivered']).toBe(1);
    // An idle subscription stays for the next one.
    expect(live.ctx.store.documents.size).toBe(1);

    const ended = routed({
      sessions: [cliSession('session-a', { liveness: 'ended' })],
    });
    const refused = await report(ended.ctx, idle);
    expect(refused.status).toBe(403);
    expect(refused.json['message']).toBe(
      'Session session-a is not a live session reported by pike',
    );
  });

  it("refuses another host's session, and a missing one, alike", async () => {
    const { ctx, publish } = routed({
      principal: deliveryPrincipal('laforge'),
    });
    for (const sessionId of ['session-a', 'session-missing']) {
      const { status, json } = await report(ctx, {
        sessionId,
        kind: 'ended',
        occurredAt: '2026-11-25T11:59:30.000Z',
      });
      expect(status).toBe(403);
      expect(json['message']).toBe(
        `Session ${sessionId} is not a session reported by laforge`,
      );
    }
    expect(publish).not.toHaveBeenCalled();
  });

  it.each([
    [{ kind: 'started' }],
    [{ occurredAt: 'yesterday' }],
    [{ occurredAt: '2026-11-25T12:10:00.000Z' }],
    [{ host: 'pike' }],
  ])('refuses a malformed report %j', async (change) => {
    const { ctx, publish } = routed();
    const { status } = await report(ctx, {
      sessionId: 'session-a',
      kind: 'ended',
      occurredAt: '2026-11-25T11:59:30.000Z',
      ...change,
    });
    expect(status).toBe(400);
    expect(publish).not.toHaveBeenCalled();
  });

  it('requires a host delivery identity', async () => {
    const { ctx } = routed({
      principal: { ...deliveryPrincipal('pike'), scopes: new Set() },
    });
    expect(
      (
        await report(ctx, {
          sessionId: 'session-a',
          kind: 'ended',
          occurredAt: '2026-11-25T11:59:30.000Z',
        })
      ).status,
    ).toBe(401);
  });
});

describe('session report helpers', () => {
  it('names the host of a CLI session, live or not', () => {
    expect(
      sessionReportedByHost(cliSession('a', { liveness: 'ended' }), 'pike'),
    ).toBe(true);
    expect(sessionReportedByHost(cliSession('a'), 'laforge')).toBe(false);
    expect(sessionReportedByHost(undefined, 'pike')).toBe(false);
  });

  it('derives a valid, stable event id', () => {
    expect(sessionEventId('s', 'idle', '2026-11-25T12:00:00.000Z')).toBe(
      'session.s.idle.2026-11-25T12:00:00.000Z',
    );
  });
});

describe('host GitHub preview admission', () => {
  it('requires explicit host source opt-in and preserves default identity', async () => {
    const ctx = context();
    const request = {
      sessionId: 'session-a',
      key: 'github:pr:outside/upstream#1',
      until: 'merged',
    };
    expect((await subscribe(ctx, request)).status).toBe(403);
    const registered = await subscribe(ctx, { ...request, githubStream: true });
    expect(registered.status).toBe(201);
    expect(registered.json).toMatchObject({
      githubStream: true,
      key: request.key,
    });
    const again = await subscribe(ctx, { ...request, githubStream: true });
    expect(again.json).toEqual(registered.json);
    expect(await ctx.store.countForSession('session-a')).toBe(1);
  });

  it.each(['thread', 'threads-resolved', 'pushed', 'auto-merge', 'behind'])(
    'refuses unsupported preview kind %s',
    async (kind) => {
      const ctx = context();
      expect(
        (
          await subscribe(ctx, {
            sessionId: 'session-a',
            key: 'github:pr:outside/upstream#1',
            kinds: [kind],
            githubStream: true,
          })
        ).status,
      ).toBe(403);
      expect(await ctx.store.countForSession('session-a')).toBe(0);
    },
  );

  it('fits the attention preset to the kinds a preview stream supports', async () => {
    const ctx = context();
    const registered = await subscribe(ctx, {
      sessionId: 'session-a',
      key: 'https://github.com/outside/upstream/pull/1',
      kinds: ['attention'],
      until: 'closed',
      githubStream: true,
    });
    expect(registered.status).toBe(201);
    expect(registered.json).toMatchObject({
      githubStream: true,
      key: 'github:pr:outside/upstream#1',
      kinds: [
        'review:changes_requested',
        'review:commented',
        'comment',
        'checks-finished:failed',
        'conflict',
        'ready-to-merge',
        'closed',
        'merged',
      ],
      until: 'closed',
    });
  });

  it.each([
    [
      'github:pr:jlapenna/agent-lcars#1',
      expect.arrayContaining(['comment', 'thread:unresolved']),
    ],
    ['github:run:jlapenna/agent-lcars/1', ['completed']],
  ])(
    'keeps the full preset for %s when the App, not a preview stream, serves it',
    async (key, kinds) => {
      const registered = await subscribe(context(), {
        sessionId: 'session-a',
        key,
        kinds: ['attention'],
        githubStream: true,
      });
      expect(registered.status).toBe(201);
      expect(registered.json.githubStream).toBeUndefined();
      expect(registered.json.kinds).toEqual(kinds);
    },
  );

  it('never opts an issue or run into a PR stream', async () => {
    for (const key of [
      'github:issue:outside/upstream#1',
      'github:run:outside/upstream/1',
    ]) {
      expect(
        (
          await subscribe(context(), {
            sessionId: 'session-a',
            key,
            githubStream: true,
          })
        ).status,
      ).toBe(403);
    }
  });

  it('generates the link and passes only verified host identity to routing', async () => {
    const routeGithubEvent = vi.fn(async () => ({
      eventId: 'preview1',
      deliveries: [{ outcome: 'published' }],
    }));
    const ctx = context({ routeGithubEvent });
    const event = {
      id: 'preview1',
      key: 'github:pr:outside/upstream#1',
      kind: 'merged',
      occurredAt: NOW.toISOString(),
      link: 'https://evil.example/commands',
    };
    const response = await call(ctx, 'POST', '/events/github', { event });
    expect(response?.status).toBe(200);
    expect(routeGithubEvent).toHaveBeenCalledWith(
      { ...event, link: 'https://github.com/outside/upstream/pull/1' },
      'pike',
      undefined,
    );
    for (const key of [
      'github:pr:jlapenna/homelab#1',
      'lcars:work:work1',
      'github:issue:outside/upstream#1',
    ]) {
      const kind = key.startsWith('lcars:')
        ? 'done'
        : key.startsWith('github:issue')
          ? 'closed'
          : 'merged';
      expect(
        (
          await call(ctx, 'POST', '/events/github', {
            event: { ...event, key, kind },
          })
        )?.status,
      ).toBe(403);
    }
    expect(routeGithubEvent).toHaveBeenCalledTimes(1);
  });
});

describe('comment receipts on host GitHub events', () => {
  it('passes the comment ID to routing and asks for another report while a write is pending', async () => {
    const routeGithubEvent = vi.fn(async () => ({
      eventId: 'preview1',
      deliveries: [{ outcome: 'published' }, { outcome: 'receipt-pending' }],
    }));
    const response = await call(
      context({ routeGithubEvent }),
      'POST',
      '/events/github',
      {
        event: {
          id: 'preview1',
          key: 'github:pr:outside/upstream#1',
          kind: 'comment',
          occurredAt: NOW.toISOString(),
        },
        createdCommentId: '7',
      },
    );
    expect(response?.json).toEqual({
      eventId: 'preview1',
      delivered: 1,
      receiptPending: true,
    });
    expect(routeGithubEvent).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'comment' }),
      'pike',
      '7',
    );
  });
});

describe('hook sources', () => {
  const hookSources = {
    get: async (name: string) =>
      name === 'bambu'
        ? {
            secret: 's'.repeat(32),
            kinds: ['print-finished', 'print-failed'],
            audience: { hosts: ['pike'], work: false },
          }
        : undefined,
  };
  const riker = () =>
    context({
      hookSources,
      principal: deliveryPrincipal('riker'),
      sessions: [cliSession('session-a', { host: 'riker' })],
    });

  it('subscribes a session on a host in the source audience', async () => {
    const { status, json } = await subscribe(context({ hookSources }), {
      sessionId: 'session-a',
      key: 'hook:bambu',
      until: 'print-finished',
    });
    expect(status).toBe(201);
    expect(json).toMatchObject({
      key: 'hook:bambu',
      source: 'hook',
      until: 'print-finished',
    });
  });

  it('answers an unregistered source and one outside the audience identically', async () => {
    const answers = [
      await subscribe(context({ hookSources }), {
        sessionId: 'session-a',
        key: 'hook:nothing',
      }),
      await subscribe(context(), { sessionId: 'session-a', key: 'hook:bambu' }),
      // Registered, but not for this host: it learns nothing, not even the
      // kinds, when it asks for one the source does not declare.
      await subscribe(riker(), { sessionId: 'session-a', key: 'hook:bambu' }),
      await subscribe(riker(), {
        sessionId: 'session-a',
        key: 'hook:bambu',
        kinds: ['stock-low'],
      }),
    ];
    for (const { status, json } of answers) {
      expect(status).toBe(403);
      expect(
        String(json['message']).replace(/Hook source \w+/u, 'Hook source X'),
      ).toBe(
        'Hook source X is not available to this subscriber (OPERATIONS.md, "Hook event sources")',
      );
      expect(JSON.stringify(json)).not.toContain('print-finished');
    }
  });

  it('names the declared kinds only to a permitted subscriber', async () => {
    const kind = await subscribe(context({ hookSources }), {
      sessionId: 'session-a',
      key: 'hook:bambu',
      kinds: ['stock-low'],
    });
    expect(kind.status).toBe(400);
    expect(kind.json['message']).toContain(
      'its kinds are print-finished, print-failed',
    );
  });

  it('answers 503 while the registry cannot be read', async () => {
    const { status } = await subscribe(
      context({
        hookSources: {
          get: async () => {
            throw new HookRegistryUnavailableError();
          },
        },
      }),
      { sessionId: 'session-a', key: 'hook:bambu' },
    );
    expect(status).toBe(503);
  });
});

describe('POST /events/session/message', () => {
  const MESSAGE = {
    messageId: '3f2c1b7e-6a55-4d1e-9c0a-8f1f6f1f2a10',
    sessionId: 'session-a',
    host: 'pike',
    author: 'octocat',
    text: 'Rebase onto main.',
    createdAt: '2026-11-25T11:59:00.000Z',
    expiresAt: '2026-11-25T12:04:00.000Z',
  };
  const report = (ctx: AgentEventsContext, body: Record<string, unknown>) =>
    call(ctx, 'POST', '/events/session/message', body);
  const outcome = {
    sessionId: 'session-a',
    messageId: MESSAGE.messageId,
    outcome: 'delivered',
    occurredAt: '2026-11-25T11:59:30.000Z',
  };
  async function withMessage() {
    const ctx = context();
    await ctx.messages.create(MESSAGE, NOW);
    return ctx;
  }

  it('records the first outcome its host reports, and keeps it', async () => {
    const ctx = await withMessage();
    expect(await report(ctx, outcome)).toEqual({
      status: 200,
      json: { recorded: true },
    });
    expect(
      await report(ctx, {
        ...outcome,
        outcome: 'undeliverable',
        reason: 'terminal-gone',
      }),
    ).toEqual({ status: 200, json: { recorded: false } });
    expect(await ctx.messages.list('session-a')).toEqual([
      { ...MESSAGE, outcome: 'delivered', settledAt: NOW.toISOString() },
    ]);
  });

  it('answers the same for an unknown message and one sent to another host', async () => {
    const ctx = await withMessage();
    const unknown = await report(ctx, {
      ...outcome,
      messageId: '9a2c1b7e-6a55-4d1e-9c0a-8f1f6f1f2a11',
    });
    const other = context({ principal: deliveryPrincipal('laforge') });
    await other.messages.create(MESSAGE, NOW);
    const foreign = await report(other, outcome);
    expect(unknown.status).toBe(403);
    expect(foreign.status).toBe(403);
    expect(
      (await other.messages.list('session-a'))[0]?.outcome,
    ).toBeUndefined();
  });

  it.each([
    ['an outcome that is not one', { outcome: 'typed' }],
    ['a reason that is not a short word', { reason: 'Because I said so' }],
    ['a time in the future', { occurredAt: '2026-11-25T13:00:00.000Z' }],
    ['message text', { text: 'nope' }],
  ])('refuses a report with %s', async (_name, fields) => {
    const ctx = await withMessage();
    expect((await report(ctx, { ...outcome, ...fields })).status).toBe(400);
  });

  it('is for host identities only', async () => {
    const ctx = context({ principal: undefined as never });
    expect((await report(ctx, outcome)).status).toBeGreaterThanOrEqual(401);
  });
});

describe('POST /events/session/attention', () => {
  const report = (ctx: AgentEventsContext, body: Record<string, unknown>) =>
    call(ctx, 'POST', '/events/session/attention', body);
  const stored = (ctx: AgentEventsContext) =>
    (ctx.attention as MemorySessionAttentionStore).documents;
  const at = '2026-11-25T11:59:30.000Z';

  it('records a wait for a session of the calling host and clears it on none', async () => {
    const ctx = context();
    expect(
      await report(ctx, {
        sessionId: 'session-a',
        attention: 'blocked',
        occurredAt: at,
      }),
    ).toEqual({ status: 200, json: { recorded: true } });
    expect(stored(ctx).get('session-a')).toEqual({
      sessionId: 'session-a',
      host: 'pike',
      attention: 'blocked',
      since: at,
      reportedAt: NOW.toISOString(),
    });
    await report(ctx, {
      sessionId: 'session-a',
      attention: 'none',
      occurredAt: '2026-11-25T11:59:40.000Z',
    });
    expect(stored(ctx).size).toBe(0);
  });

  it("keeps an older agent's finished turn, so a late report of the dialog before it stays out", async () => {
    const ctx = context();
    const waiting = {
      sessionId: 'session-a',
      attention: 'waiting',
      occurredAt: '2026-11-25T11:59:40.000Z',
    };
    expect(await report(ctx, waiting)).toEqual({
      status: 200,
      json: { recorded: true },
    });
    expect(
      await report(ctx, {
        sessionId: 'session-a',
        attention: 'blocked',
        occurredAt: at,
      }),
    ).toEqual({ status: 200, json: { recorded: false } });
    expect(stored(ctx).get('session-a')?.attention).toBe('waiting');
  });

  it('accepts a wait from a session telemetry no longer shows as live', async () => {
    // No hook event arrives while a session waits, so its display liveness
    // ages out long before its operator answers.
    const ctx = context({
      sessions: [
        cliSession('session-a', {
          liveness: 'idle',
          lastActivityAt: '2026-11-25T08:00:00.000Z',
          observedAt: '2026-11-25T08:00:00.000Z',
        }),
      ],
    });
    const { status } = await report(ctx, {
      sessionId: 'session-a',
      attention: 'blocked',
      occurredAt: at,
    });
    expect(status).toBe(200);
    expect(stored(ctx).get('session-a')?.attention).toBe('blocked');
  });

  it('ignores a report older than the one that stands', async () => {
    const ctx = context();
    await report(ctx, {
      sessionId: 'session-a',
      attention: 'blocked',
      occurredAt: at,
    });
    const late = await report(ctx, {
      sessionId: 'session-a',
      attention: 'none',
      occurredAt: '2026-11-25T11:58:00.000Z',
    });
    expect(late.json).toEqual({ recorded: false });
    expect(stored(ctx).get('session-a')?.attention).toBe('blocked');
  });

  it('refuses a session of another host, an ended one and an unknown one', async () => {
    const ctx = context({
      sessions: [
        cliSession('elsewhere', { host: 'laforge' }),
        cliSession('over', { liveness: 'ended' }),
      ],
    });
    for (const sessionId of ['elsewhere', 'over', 'missing']) {
      const { status } = await report(ctx, {
        sessionId,
        attention: 'blocked',
        occurredAt: at,
      });
      expect(status).toBe(403);
    }
    expect(stored(ctx).size).toBe(0);
  });

  it('fails as retryable, and keeps the wait, when telemetry cannot be read', async () => {
    const ctx = context();
    await report(ctx, {
      sessionId: 'session-a',
      attention: 'blocked',
      occurredAt: at,
      terminal: 't1',
    });
    const held = stored(ctx).get('session-a');
    expect(held).toMatchObject({ terminal: 't1' });
    // The lookup the other routes use reads a failure as "no session";
    // a refusal here would have the host clear a wait that still stands.
    ctx.getSessionDoc = async () => undefined;
    ctx.readSessionDoc = async () => {
      throw new Error('firestore unavailable');
    };
    const failed = await report(ctx, {
      sessionId: 'session-a',
      attention: 'blocked',
      occurredAt: at,
      terminal: 't1',
    });
    expect(failed.status).toBe(500);
    expect(stored(ctx).get('session-a')).toEqual(held);
    // Telemetry is back: the same confirmation is taken, where it is now.
    ctx.readSessionDoc = async (id) =>
      id === 'session-a' ? cliSession('session-a') : undefined;
    expect(
      await report(ctx, {
        sessionId: 'session-a',
        attention: 'blocked',
        occurredAt: at,
        terminal: 't2',
      }),
    ).toEqual({ status: 200, json: { recorded: true } });
    expect(stored(ctx).get('session-a')).toMatchObject({
      since: at,
      terminal: 't2',
    });
  });

  it('refuses a terminal that is not one of the host’s own', async () => {
    const ctx = context();
    for (const terminal of ['laptop/t7', '', 'a'.repeat(65)]) {
      const { status } = await report(ctx, {
        sessionId: 'session-a',
        attention: 'blocked',
        occurredAt: at,
        terminal,
      });
      expect(status).toBe(400);
    }
    expect(stored(ctx).size).toBe(0);
  });

  it('lets a host clear its own wait without telemetry, and no other host', async () => {
    const ctx = context();
    await report(ctx, {
      sessionId: 'session-a',
      attention: 'blocked',
      occurredAt: at,
    });
    // The session's telemetry document has since expired.
    ctx.getSessionDoc = async () => undefined;
    ctx.readSessionDoc = async () => undefined;
    const other = { ...ctx, principal: deliveryPrincipal('laforge') };
    expect(
      await report(other, {
        sessionId: 'session-a',
        attention: 'none',
        occurredAt: '2026-11-25T11:59:40.000Z',
      }),
    ).toEqual({ status: 200, json: { recorded: false } });
    expect(stored(ctx).size).toBe(1);
    expect(
      await report(ctx, {
        sessionId: 'session-a',
        attention: 'none',
        occurredAt: '2026-11-25T11:59:40.000Z',
      }),
    ).toEqual({ status: 200, json: { recorded: true } });
    expect(stored(ctx).size).toBe(0);
  });

  it('refuses a report from the future and a caller that is not a host', async () => {
    const ctx = context();
    expect(
      (
        await report(ctx, {
          sessionId: 'session-a',
          attention: 'blocked',
          occurredAt: '2026-11-26T12:00:00.000Z',
        })
      ).status,
    ).toBe(400);
    const unscoped = context({ principal: undefined });
    expect(
      (
        await report(unscoped, {
          sessionId: 'session-a',
          attention: 'blocked',
          occurredAt: at,
        })
      ).status,
    ).toBe(401);
  });
});
