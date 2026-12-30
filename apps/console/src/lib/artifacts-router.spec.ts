import { createHash } from 'node:crypto';

import type { Run } from '@agent-lcars/orchestrator';
import type { SessionDoc } from '@agent-lcars/telemetry';
import {
  artifactRecordId,
  type ArtifactUpsertInput,
  hasNewFeedback,
  MAX_ARTIFACTS_PER_SESSION,
} from '@agent-lcars/work';
import { describe, expect, it } from 'vitest';

import { MemoryAgentEventSubscriptionStore } from './agent-event-store';
import { fakeFirestore } from './artifacts-firestore.test-fake';
import {
  type ArtifactsContext,
  createArtifactsHandler,
} from './artifacts-router';
import { FirestoreArtifactStore, MemoryArtifactStore } from './artifacts-store';
import type { WorkPrincipal } from './work-auth';
import { workRequestForbiddenReason } from './work-authorization';

const NOW = new Date('2026-12-23T04:00:00.000Z');
const SHA_1 = '1'.repeat(64);
const SHA_2 = '2'.repeat(64);
const RUN_TOKEN = 'run-secret-token';
const RUN_TOKEN_HASH = createHash('sha256').update(RUN_TOKEN).digest('hex');

function hostPrincipal(host: string): WorkPrincipal {
  return {
    principal: `svc:agent-events-${host}`,
    subject: `agent-events-${host}@agent-lcars-dev.iam.gserviceaccount.com`,
    scopes: new Set(['events.deliver']),
    pipelines: [],
    via: 'google',
  };
}

function operatorPrincipal(sourceRepository?: string): WorkPrincipal {
  return {
    principal: sourceRepository ? `gha:${sourceRepository}` : 'op:joe',
    subject: sourceRepository ? `repo:${sourceRepository}` : 'joe@example.com',
    scopes: new Set(['work.operator']),
    pipelines: ['claude'],
    via: sourceRepository ? 'oidc' : 'google',
    ...(sourceRepository === undefined ? {} : { sourceRepository }),
  };
}

function liveSessionDoc(
  sessionId: string,
  host: string,
  repo?: { owner: string; name: string },
): SessionDoc {
  return {
    sessionId,
    source: 'cli',
    agent: 'claude-code',
    host,
    liveness: 'live',
    startedAt: NOW.toISOString(),
    lastActivityAt: NOW.toISOString(),
    observedAt: NOW.toISOString(),
    turns: 1,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
    deliverables: { prNumbers: [], commitShas: [] },
    ...(repo === undefined ? {} : { repo }),
  };
}

function sampleInput(
  overrides: Partial<ArtifactUpsertInput> = {},
): ArtifactUpsertInput {
  const externalId =
    overrides.externalId ?? '11111111-2222-3333-4444-555555555555';
  const provider = overrides.provider ?? 'outline';
  return {
    uri: overrides.uri ?? `lcars://artifact/${provider}/${externalId}`,
    provider,
    externalId,
    title: 'Design Spec',
    contentSha256: SHA_1,
    remoteRevision: 1,
    viewerUrl: `https://outline.lan.jlapenna.net/doc/${externalId}`,
    watchKey: `outline:doc:${externalId}`,
    totalFiles: 0,
    files: [],
    source: 'cli',
    ...overrides,
  };
}

function makeRun(overrides: Partial<Run> = {}): Run {
  return {
    runId: 'run-1',
    task: { workId: '01J00000000000000000000001' },
    pipeline: 'claude',
    params: { mode: 'implement', repository: 'jlapenna/agent-lcars' },
    state: 'running',
    attempt: 1,
    createdAt: NOW.toISOString(),
    updatedAt: NOW.toISOString(),
    leaseExpiresAt: new Date(NOW.getTime() + 60_000).toISOString(),
    queue: { tokenHash: RUN_TOKEN_HASH, claimedAt: NOW.toISOString() },
    ...overrides,
  } as Run;
}

describe('artifacts router & store', () => {
  const handler = createArtifactsHandler();
  const subscriptions = new MemoryAgentEventSubscriptionStore();

  async function call(
    method: string,
    path: string,
    context: ArtifactsContext,
    body?: unknown,
  ): Promise<Response> {
    const request = new Request(
      `https://lcars.example.net/api/work/v1${path}`,
      {
        method,
        headers:
          body === undefined ? {} : { 'content-type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      },
    );
    const res = await handler.handle(request, {
      prefix: '/api/work/v1',
      context,
    });
    expect(res.matched).toBe(true);
    return res.response!;
  }

  it('upserts session artifacts, increments revision on changed sha, and enforces single 403 anti-enumeration', async () => {
    const store = new MemoryArtifactStore();
    const sessions = new Map<string, SessionDoc>([
      [
        's1',
        liveSessionDoc('s1', 'pike', {
          owner: 'jlapenna',
          name: 'agent-lcars',
        }),
      ],
      ['s-other', liveSessionDoc('s-other', 'laforge')],
      ['s-ended', { ...liveSessionDoc('s-ended', 'pike'), liveness: 'ended' }],
    ]);
    const ctx: ArtifactsContext = {
      principal: hostPrincipal('pike'),
      store,
      subscriptions,
      readRun: async () => undefined,
      outlineDocument: async () => undefined,
      getSessionDoc: async (id) => sessions.get(id),
      now: () => NOW,
    };

    const first = await call('POST', '/events/artifacts', ctx, {
      sessionId: 's1',
      artifact: sampleInput(),
    });
    expect(first.status).toBe(200);
    const firstJson = (await first.json()) as {
      artifact: { id: string; revision: number };
    };
    expect(firstJson.artifact.revision).toBe(1);

    // Same sha256 is a no-op
    const same = await call('POST', '/events/artifacts', ctx, {
      sessionId: 's1',
      artifact: sampleInput({ contentSha256: SHA_1 }),
    });
    expect(
      ((await same.json()) as { artifact: { revision: number } }).artifact
        .revision,
    ).toBe(1);

    // Changed sha256 increments revision
    const updated = await call('POST', '/events/artifacts', ctx, {
      sessionId: 's1',
      artifact: sampleInput({ contentSha256: SHA_2, remoteRevision: 2 }),
    });
    expect(
      ((await updated.json()) as { artifact: { revision: number } }).artifact
        .revision,
    ).toBe(2);

    // Foreign host, unknown, and ended sessions all return single 403
    for (const badSessionId of ['s-other', 's-missing', 's-ended']) {
      const denied = await call('POST', '/events/artifacts', ctx, {
        sessionId: badSessionId,
        artifact: sampleInput(),
      });
      expect(denied.status).toBe(403);
    }
  });

  it('enforces 64-item per-owner cap with 409 Conflict', async () => {
    const store = new MemoryArtifactStore();
    const doc = liveSessionDoc('s1', 'pike');
    const ctx: ArtifactsContext = {
      principal: hostPrincipal('pike'),
      store,
      subscriptions,
      readRun: async () => undefined,
      outlineDocument: async () => undefined,
      getSessionDoc: async (id) => (id === 's1' ? doc : undefined),
      now: () => NOW,
    };
    for (let i = 0; i < MAX_ARTIFACTS_PER_SESSION; i += 1) {
      const res = await call('POST', '/events/artifacts', ctx, {
        sessionId: 's1',
        artifact: sampleInput({
          externalId: `doc-${i}`,
          viewerUrl: `https://outline.lan.jlapenna.net/doc/doc-${i}`,
        }),
      });
      expect(res.status).toBe(200);
    }
    const over = await call('POST', '/events/artifacts', ctx, {
      sessionId: 's1',
      artifact: sampleInput({
        externalId: 'doc-overflow',
        viewerUrl: 'https://outline.lan.jlapenna.net/doc/doc-overflow',
      }),
    });
    expect(over.status).toBe(409);
  });

  it('supports runToken upserts with canWatch and repository-bound OIDC 403 enforcement', async () => {
    const store = new MemoryArtifactStore();
    const workRun = makeRun();
    const gooseRun = makeRun({
      runId: 'run-goose',
      pipeline: 'goose',
      params: { mode: 'recipe', repository: 'jlapenna/agent-lcars' },
    });
    const runCtx: ArtifactsContext = {
      bearerToken: RUN_TOKEN,
      store,
      subscriptions,
      readRun: async (id) =>
        id === 'run-1' ? workRun : id === 'run-goose' ? gooseRun : undefined,
      outlineDocument: async () => undefined,
      getSessionDoc: async () => undefined,
      now: () => NOW,
    };

    const res1 = await call('POST', '/runs/run-1/artifacts', runCtx, {
      artifact: sampleInput(),
    });
    expect(res1.status).toBe(200);
    const json1 = (await res1.json()) as {
      artifact: { id: string };
      canWatch: boolean;
    };
    expect(json1.canWatch).toBe(true);

    const res2 = await call('POST', '/runs/run-goose/artifacts', runCtx, {
      artifact: sampleInput({
        externalId: 'doc-2',
        viewerUrl: 'https://outline.lan.jlapenna.net/doc/doc-2',
      }),
    });
    expect(res2.status).toBe(200);
    expect(((await res2.json()) as { canWatch: boolean }).canWatch).toBe(false);

    // Repository-bound OIDC admission in workRequestForbiddenReason
    const oidcAllowed = operatorPrincipal('jlapenna/agent-lcars');
    const oidcForeign = operatorPrincipal('jlapenna/homelab');
    expect(
      workRequestForbiddenReason(
        new Request(
          `https://lcars.example.net/api/work/v1/artifacts/${json1.artifact.id}`,
        ),
        oidcAllowed,
      ),
    ).toBeUndefined();

    // Matching OIDC can read point lookup
    const okGet = await call('GET', `/artifacts/${json1.artifact.id}`, {
      principal: oidcAllowed,
      store,
      subscriptions,
      readRun: async () => undefined,
      outlineDocument: async () => undefined,
      getSessionDoc: async () => undefined,
      now: () => NOW,
    });
    expect(okGet.status).toBe(200);

    // Foreign OIDC gets 403
    const deniedGet = await call('GET', `/artifacts/${json1.artifact.id}`, {
      principal: oidcForeign,
      store,
      subscriptions,
      readRun: async () => undefined,
      outlineDocument: async () => undefined,
      getSessionDoc: async () => undefined,
      now: () => NOW,
    });
    expect(deniedGet.status).toBe(403);

    // Repo-less session artifact is hidden from repository-bound OIDC (403) but visible to Console viewer
    const sessionDoc = liveSessionDoc('s-norepo', 'pike');
    await store.upsert({
      input: sampleInput({
        externalId: 'doc-norepo',
        viewerUrl: 'https://outline.lan.jlapenna.net/doc/doc-norepo',
      }),
      owner: { kind: 'session', host: 'pike', sessionId: 's-norepo' },
      now: NOW,
    });
    const noRepoId = artifactRecordId('lcars://artifact/outline/doc-norepo');
    const oidcNoRepo = await call('GET', `/artifacts/${noRepoId}`, {
      principal: oidcAllowed,
      store,
      subscriptions,
      readRun: async () => undefined,
      outlineDocument: async () => undefined,
      getSessionDoc: async () => sessionDoc,
      now: () => NOW,
    });
    expect(oidcNoRepo.status).toBe(403);

    const viewerOk = await call('GET', `/artifacts/${noRepoId}`, {
      viewerLogin: 'jlapenna',
      store,
      subscriptions,
      readRun: async () => undefined,
      outlineDocument: async () => undefined,
      getSessionDoc: async () => sessionDoc,
      now: () => NOW,
    });
    expect(viewerOk.status).toBe(200);
  });

  const URI = sampleInput().uri;
  const DOC_KEY = sampleInput().watchKey!;
  const JOB = 'c'.repeat(64);

  async function watch(
    store: MemoryAgentEventSubscriptionStore,
    id: string,
    target:
      | { type: 'session'; sessionId: string; host: string }
      | { type: 'work'; workId: string },
    key = DOC_KEY,
  ) {
    await store.create({
      id,
      key,
      source: 'outline:doc',
      target,
      createdAt: NOW.toISOString(),
    });
  }

  function sessionContext(
    store: MemoryArtifactStore,
    watches: MemoryAgentEventSubscriptionStore,
  ): ArtifactsContext {
    return {
      principal: hostPrincipal('pike'),
      store,
      subscriptions: watches,
      readRun: async () => undefined,
      outlineDocument: async () => undefined,
      getSessionDoc: async (id) => liveSessionDoc(id, 'pike'),
      now: () => NOW,
    };
  }

  async function register(
    context: ArtifactsContext,
    sessionId: string,
    overrides: Partial<ArtifactUpsertInput> = {},
  ) {
    const res = await call('POST', '/events/artifacts', context, {
      sessionId,
      artifact: sampleInput(overrides),
    });
    expect(res.status).toBe(200);
  }

  it('keeps one record for two sessions and moves the watch to the latest', async () => {
    const store = new MemoryArtifactStore();
    const watches = new MemoryAgentEventSubscriptionStore();
    const ctx = sessionContext(store, watches);
    await register(ctx, 'a');
    await watch(watches, 'watch-a', {
      type: 'session',
      host: 'pike',
      sessionId: 'a',
    });
    await watch(watches, 'watch-bystander', {
      type: 'work',
      workId: 'never-used-it',
    });

    await register(ctx, 'b', { watch: false });
    await register(ctx, 'b', { source: 'hook-passive' });
    expect(watches.documents.has('watch-a')).toBe(true);

    await register(ctx, 'b');
    expect([...watches.documents.keys()]).toEqual(['watch-bystander']);
    expect(store.documents.size).toBe(1);
    for (const sessionId of ['a', 'b']) {
      const res = await call(
        'GET',
        `/events/artifacts?sessionId=${sessionId}`,
        ctx,
      );
      const { artifacts } = (await res.json()) as {
        artifacts: { owner: { sessionId: string } }[];
      };
      expect(artifacts.map((a) => a.owner.sessionId)).toEqual(['b']);
    }
  });

  it('keeps a shared hook watch the previous owner still needs', async () => {
    const store = new MemoryArtifactStore();
    const watches = new MemoryAgentEventSubscriptionStore();
    const ctx = sessionContext(store, watches);
    const hook = { watchKey: 'hook:x1c' };
    await register(ctx, 'a', hook);
    await register(ctx, 'a', { ...hook, externalId: 'other-part' });
    await watch(
      watches,
      'watch-a',
      { type: 'session', host: 'pike', sessionId: 'a' },
      'hook:x1c',
    );
    // Another spelling of the same subscription address.
    await register(ctx, 'b', { watchKey: 'lcars://hook/x1c' });
    expect(watches.documents.has('watch-a')).toBe(true);
  });

  it('adds a passive capture to usedBy without changing the record', async () => {
    const store = new MemoryArtifactStore();
    const ctx = sessionContext(store, new MemoryAgentEventSubscriptionStore());
    await register(ctx, 'a');
    await register({ ...ctx, now: () => new Date(NOW.getTime() + 1000) }, 'b', {
      source: 'hook-passive',
      title: 'Passive',
    });
    expect(await store.get(artifactRecordId(URI))).toMatchObject({
      title: 'Design Spec',
      updatedAt: NOW.toISOString(),
      owner: { sessionId: 'a' },
      usedBy: ['session:pike:a', 'session:pike:b'],
    });
  });

  it('keeps the last agent revision when a register supplies none', async () => {
    const store = new MemoryArtifactStore();
    const ctx = sessionContext(store, new MemoryAgentEventSubscriptionStore());
    await register(ctx, 'a');
    await register(ctx, 'b', {
      source: 'register',
      contentSha256: undefined,
      remoteRevision: undefined,
    });
    expect(await store.get(artifactRecordId(URI))).toMatchObject({
      contentSha256: SHA_1,
      remoteRevision: 1,
      owner: { sessionId: 'b' },
    });
  });

  it('never adds a repository to a record created without one', async () => {
    const store = new MemoryArtifactStore();
    const owner = { kind: 'session', host: 'pike', sessionId: 's1' } as const;
    await store.upsert({ input: sampleInput(), owner, now: NOW });
    const taken = await store.upsert({
      input: sampleInput(),
      owner: { ...owner, sessionId: 's2' },
      repository: 'jlapenna/agent-lcars',
      now: NOW,
    });
    expect(taken.repository).toBeUndefined();
  });

  it('refuses a run of another repository until its Work has used the artifact', async () => {
    const store = new MemoryArtifactStore();
    const watches = new MemoryAgentEventSubscriptionStore();
    await store.upsert({
      input: sampleInput(),
      owner: { kind: 'session', host: 'pike', sessionId: 's1' },
      repository: 'jlapenna/agent-lcars',
      now: NOW,
    });
    const foreign = makeRun({
      params: {
        mode: 'implement',
        repository: 'jlapenna/homelab',
        jobOccurrence: JOB,
      },
    });
    const ctx: ArtifactsContext = {
      bearerToken: RUN_TOKEN,
      store,
      subscriptions: watches,
      readRun: async () => foreign,
      outlineDocument: async () => undefined,
      getSessionDoc: async () => undefined,
      now: () => NOW,
    };
    const write = () =>
      call('POST', '/runs/run-1/artifacts', ctx, {
        artifact: sampleInput({ title: 'Taken over', watch: true }),
      });
    const id = artifactRecordId(URI);

    expect((await write()).status).toBe(403);
    expect((await store.get(id))?.title).toBe('Design Spec');
    const read = await call('GET', `/runs/run-1/artifacts?id=${id}`, ctx);
    expect(await read.json()).toEqual({ artifact: null });

    await store.upsert({
      input: sampleInput({ source: 'hook-passive' }),
      owner: { kind: 'work', workId: '01J00000000000000000000001' },
      now: NOW,
    });
    expect((await write()).status).toBe(200);
    const taken = await store.get(id);
    expect(taken?.repository).toBe('jlapenna/agent-lcars');
    expect(taken?.usedBy).toEqual([
      'session:pike:s1',
      'work:01J00000000000000000000001',
      `job:${JOB}`,
    ]);
  });

  /** A record written before the merge: no `usedBy`, stored under another ID. */
  function legacyStore(extra: Record<string, unknown> = {}) {
    const db = fakeFirestore();
    db.artifacts.set('legacy', {
      ...sampleInput(),
      id: 'legacy',
      revision: 1,
      owner: { kind: 'session', host: 'pike', sessionId: 'a' },
      repository: 'jlapenna/agent-lcars',
      createdAt: NOW.toISOString(),
      updatedAt: NOW.toISOString(),
      ...extra,
    });
    return {
      db,
      store: new FirestoreArtifactStore(() => db.firestore),
    };
  }

  it('refuses a foreign run that reaches a legacy record before the sweep', async () => {
    const { db, store } = legacyStore();
    const foreign = makeRun({
      params: { mode: 'implement', repository: 'jlapenna/homelab' },
    });
    const res = await call(
      'POST',
      '/runs/run-1/artifacts',
      {
        bearerToken: RUN_TOKEN,
        store,
        subscriptions,
        readRun: async () => foreign,
        outlineDocument: async () => undefined,
        getSessionDoc: async () => undefined,
        now: () => NOW,
      },
      { artifact: sampleInput({ title: 'Taken over' }) },
    );
    expect(res.status).toBe(403);
    expect([...db.artifacts.keys()]).toEqual([artifactRecordId(URI)]);
    expect(db.artifacts.get(artifactRecordId(URI))).toMatchObject({
      title: 'Design Spec',
      usedBy: ['session:pike:a'],
    });
  });

  it('ends a legacy holder watch on a handoff before the sweep', async () => {
    const { store } = legacyStore();
    const watches = new MemoryAgentEventSubscriptionStore();
    await watch(watches, 'watch-a', {
      type: 'session',
      host: 'pike',
      sessionId: 'a',
    });
    await register(
      { ...sessionContext(new MemoryArtifactStore(), watches), store },
      'b',
    );
    expect(watches.documents.size).toBe(0);
  });

  it('returns a legacy manifest to a by-id read that names the uri', async () => {
    const files = [{ name: 'a.png' }];
    const { store } = legacyStore({ files, totalFiles: 1 });
    const ctx = {
      ...sessionContext(new MemoryArtifactStore(), subscriptions),
      store,
    };
    const res = await call(
      'GET',
      `/events/artifacts?sessionId=b&id=${artifactRecordId(URI)}&uri=${encodeURIComponent(URI)}`,
      ctx,
    );
    expect(await res.json()).toMatchObject({
      artifact: { files, totalFiles: 1 },
    });
  });

  it('refuses a write while the older records are too large to merge', async () => {
    const files = Array.from({ length: 32 }, (_, i) => ({
      name: `${i}-${'f'.repeat(250)}`,
      viewerUrl: `https://example.test/${'u'.repeat(720)}`,
    }));
    const { db, store } = legacyStore({ files, totalFiles: 32 });
    await expect(
      store.upsert({
        input: sampleInput(),
        owner: { kind: 'session', host: 'pike', sessionId: 'b' },
        now: NOW,
      }),
    ).rejects.toThrow('too large to merge');
    expect([...db.artifacts.keys()]).toEqual(['legacy']);
  });

  it('keeps a shared hook watch needed by a record the sweep has not reached', async () => {
    const hook = { watchKey: 'hook:x1c' };
    const { db, store } = legacyStore(hook);
    db.artifacts.set('sibling', {
      ...db.artifacts.get('legacy'),
      ...sampleInput({ ...hook, externalId: 'other-part' }),
      id: 'sibling',
    });
    const watches = new MemoryAgentEventSubscriptionStore();
    await watch(
      watches,
      'watch-a',
      { type: 'session', host: 'pike', sessionId: 'a' },
      'hook:x1c',
    );
    const ctx = {
      ...sessionContext(new MemoryArtifactStore(), watches),
      store,
    };
    await register(ctx, 'b', hook);
    expect(watches.documents.has('watch-a')).toBe(true);
    await register(ctx, 'b', { ...hook, externalId: 'other-part' });
    expect(watches.documents.size).toBe(0);
  });

  it('ends only the watch key the record already had', async () => {
    const store = new MemoryArtifactStore();
    const watches = new MemoryAgentEventSubscriptionStore();
    const ctx = sessionContext(store, watches);
    const PR = 'github:pr:jlapenna/agent-lcars#1';
    await register(ctx, 'a');
    for (const [id, key] of [
      ['watch-doc', DOC_KEY],
      ['watch-pr', PR],
    ]) {
      await watch(
        watches,
        id,
        { type: 'session', host: 'pike', sessionId: 'a' },
        key,
      );
    }
    await register(ctx, 'b', { watchKey: PR, watch: false });
    await register(ctx, 'b', { watchKey: PR });
    expect([...watches.documents.keys()]).toEqual(['watch-pr']);
    expect((await store.get(artifactRecordId(URI)))?.watchKey).toBe(DOC_KEY);
  });

  describe.each([
    ['memory', () => new MemoryArtifactStore()],
    [
      'firestore',
      () => {
        const db = fakeFirestore();
        return new FirestoreArtifactStore(() => db.firestore);
      },
    ],
  ])('public copies (§5.3, %s store)', (_name, makeStore) => {
    const original = sampleInput();
    const originalId = artifactRecordId(original.uri);
    const copy = (name: string, overrides = {}) =>
      sampleInput({
        provider: 'public',
        externalId: name,
        title: name,
        viewerUrl: `https://pub.jlapenna.net/${name}/`,
        watchKey: undefined,
        remoteRevision: undefined,
        ...overrides,
      });
    const unpublish = (name: string) =>
      copy(name, {
        unpublished: true,
        viewerUrl: undefined,
        contentSha256: undefined,
      });

    function setup() {
      const store = makeStore();
      const context = (host: string): ArtifactsContext => ({
        principal: hostPrincipal(host),
        store,
        subscriptions: new MemoryAgentEventSubscriptionStore(),
        readRun: async () => undefined,
        outlineDocument: async () => undefined,
        getSessionDoc: async (id) =>
          liveSessionDoc(id, host, {
            owner: 'jlapenna',
            name: 'agent-lcars',
          }),
        now: () => NOW,
      });
      const write = (sessionId: string, artifact: ArtifactUpsertInput) =>
        call('POST', '/events/artifacts', context('pike'), {
          sessionId,
          artifact,
        });
      const publicIds = async () => {
        const res = await call('GET', '/artifacts?public=true', {
          ...context('pike'),
          principal: operatorPrincipal(),
        });
        const body = (await res.json()) as { artifacts: { id: string }[] };
        return body.artifacts.map((a) => a.id);
      };
      return { store, write, publicIds, context };
    }

    it('records the copy on the original and changes nothing else', async () => {
      const { store, write, publicIds } = setup();
      await write('s1', original);
      const before = (await store.get(originalId))!;

      const res = await write('s2', copy('plan', { copyOf: original.uri }));
      expect(res.status).toBe(200);
      expect(await store.listAll()).toHaveLength(1);
      expect(await store.get(originalId)).toEqual({
        ...before,
        publicCopy: {
          name: 'plan',
          url: 'https://pub.jlapenna.net/plan/',
          revision: 1,
        },
        usedBy: ['session:pike:s1', 'session:pike:s2'],
      });
      expect(await publicIds()).toEqual([originalId]);

      // A new version leaves the copy on the one it was made from.
      await write('s1', sampleInput({ contentSha256: SHA_2 }));
      expect(await store.get(originalId)).toMatchObject({
        revision: 2,
        publicCopy: { revision: 1 },
      });

      expect((await write('s1', unpublish('plan'))).status).toBe(200);
      expect((await store.get(originalId))!.publicCopy).toBeUndefined();
      expect(await publicIds()).toEqual([]);
    });

    it('moves a public name to whichever record published it last', async () => {
      const { store, write, publicIds } = setup();
      const other = sampleInput({
        externalId: '99999999-2222-3333-4444-555555555555',
      });
      const ownId = artifactRecordId('lcars://artifact/public/plan');
      await write('s1', original);
      await write('s1', other);
      await write('s1', copy('plan'));
      expect(await publicIds()).toEqual([ownId]);

      // Naming an original drops the item's own record.
      await write('s1', copy('plan', { copyOf: original.uri }));
      expect(await store.get(ownId)).toBeUndefined();
      await write('s1', copy('plan', { copyOf: other.uri }));
      expect((await store.get(originalId))!.publicCopy).toBeUndefined();
      expect(await publicIds()).toEqual([artifactRecordId(other.uri)]);

      // A publish with no original takes the name back.
      await write('s1', copy('plan'));
      expect(await publicIds()).toEqual([ownId]);
      await write('s1', unpublish('plan'));
      expect((await store.get(ownId))!.publicCopy).toBeNull();
      expect(await publicIds()).toEqual([]);
      await write('s1', copy('plan'));
      expect(await publicIds()).toEqual([ownId]);
    });

    it('refuses an unknown original or name, and a run of another repository', async () => {
      const { store, write, context } = setup();
      expect(
        (await write('s1', copy('plan', { copyOf: original.uri }))).status,
      ).toBe(400);
      expect((await write('s1', unpublish('plan'))).status).toBe(400);
      expect(await store.listAll()).toEqual([]);

      await write('s1', original);
      await write('s1', copy('plan', { copyOf: original.uri }));
      const foreign: ArtifactsContext = {
        ...context('pike'),
        principal: undefined,
        bearerToken: RUN_TOKEN,
        readRun: async () =>
          makeRun({
            params: { mode: 'implement', repository: 'jlapenna/homelab' },
          }),
      };
      for (const artifact of [
        copy('other', { copyOf: original.uri }),
        unpublish('plan'),
        copy('plan'),
      ]) {
        const res = await call('POST', '/runs/run-1/artifacts', foreign, {
          artifact,
        });
        expect(res.status).toBe(403);
      }
      expect((await store.get(originalId))!.publicCopy?.name).toBe('plan');
    });
  });

  describe('the whole list (§8.1)', () => {
    type Page = {
      artifacts: {
        externalId: string;
        feedback: string;
        listening: string;
      }[];
      next?: string;
      providers: string[];
    };

    async function seed(store: MemoryArtifactStore | FirestoreArtifactStore) {
      const add = (
        externalId: string,
        minute: number,
        overrides: Partial<ArtifactUpsertInput> = {},
        repository = 'jlapenna/agent-lcars',
      ) =>
        store.upsert({
          input: sampleInput({
            externalId,
            viewerUrl: undefined,
            ...overrides,
          }),
          owner: { kind: 'session', host: 'pike', sessionId: 's1' },
          repository,
          now: new Date(NOW.getTime() + minute * 60_000),
        });
      await add('doc-old', 1);
      await add('doc-new', 2);
      await add('trace', 3, { provider: 'garage', watchKey: undefined });
      await add('site', 4, { provider: 'public' }, 'jlapenna/homelab');
    }

    function context(
      store: ArtifactsContext['store'],
      watches = new MemoryAgentEventSubscriptionStore(),
      principal = operatorPrincipal(),
    ): ArtifactsContext {
      return {
        principal,
        store,
        subscriptions: watches,
        readRun: async () => undefined,
        getSessionDoc: async () => undefined,
        outlineDocument: async () => undefined,
        now: () => NOW,
      };
    }

    const list = async (ctx: ArtifactsContext, query = '') =>
      (await (await call('GET', `/artifacts${query}`, ctx)).json()) as Page;
    const ids = (page: Page) => page.artifacts.map((a) => a.externalId);

    it.each([
      ['memory', () => new MemoryArtifactStore()],
      [
        'Firestore',
        () => {
          const db = fakeFirestore();
          return new FirestoreArtifactStore(() => db.firestore);
        },
      ],
    ])(
      'puts new feedback first and pages without gaps (%s)',
      async (_name, make) => {
        const store = make();
        await seed(store);
        await store.markActivity(
          'outline:doc:doc-old',
          'feedbackAt',
          // After the publish that would otherwise answer it.
          new Date(NOW.getTime() + 600_000).toISOString(),
        );
        const ctx = context(store);
        const first = await list(ctx, '?limit=3');
        expect(ids(first)).toEqual(['doc-old', 'site', 'trace']);
        expect(first.providers).toEqual(['garage', 'outline', 'public']);
        const second = await list(ctx, `?limit=3&cursor=${first.next}`);
        expect(ids(second)).toEqual(['doc-new']);
        expect(second.next).toBeUndefined();
        // Neither time is returned.
        expect(JSON.stringify(first)).not.toContain('feedbackAt');
      },
    );

    it('filters by new feedback, tool and public', async () => {
      const store = new MemoryArtifactStore();
      await seed(store);
      const ctx = context(store);
      expect(ids(await list(ctx, '?feedback=new'))).toEqual([]);
      expect(ids(await list(ctx, '?provider=garage'))).toEqual(['trace']);
      expect(ids(await list(ctx, '?public=true'))).toEqual(['site']);
      expect((await call('GET', '/artifacts?cursor=nope', ctx)).status).toBe(
        400,
      );
      expect(
        (await call('GET', '/artifacts?workId=w&feedback=new', ctx)).status,
      ).toBe(400);
    });

    it("shows a repository-bound caller only its repository's records", async () => {
      const store = new MemoryArtifactStore();
      await seed(store);
      const page = await list(
        context(
          store,
          new MemoryAgentEventSubscriptionStore(),
          operatorPrincipal('jlapenna/homelab'),
        ),
      );
      expect(ids(page)).toEqual(['site']);
      expect(page.providers).toEqual(['public']);
    });
  });

  it('reads listening from subscriptions and says when a tool reports nothing', async () => {
    const store = new MemoryArtifactStore();
    const watches = new MemoryAgentEventSubscriptionStore();
    const uuid = '11111111-2222-3333-4444-555555555555';
    for (const [externalId, watchKey] of [
      [uuid, `outline:doc:${uuid}`],
      ['trace', undefined],
    ] as const) {
      await store.upsert({
        input: sampleInput({ externalId, watchKey, viewerUrl: undefined }),
        owner: { kind: 'session', host: 'pike', sessionId: 'a' },
        now: NOW,
      });
    }
    await watch(
      watches,
      'w',
      { type: 'session', host: 'pike', sessionId: 'a' },
      `outline:doc:${uuid}`,
    );
    const read = async (agentCreated: boolean) => {
      const response = await call('GET', '/artifacts', {
        principal: operatorPrincipal(),
        store,
        subscriptions: watches,
        readRun: async () => undefined,
        getSessionDoc: async () => undefined,
        outlineDocument: async () => ({ agentCreated }),
        now: () => NOW,
      });
      const { artifacts } = (await response.json()) as {
        artifacts: {
          externalId: string;
          feedback: string;
          listening: string;
        }[];
      };
      return Object.fromEntries(
        artifacts.map((a) => [a.externalId, [a.feedback, a.listening]]),
      );
    };
    expect(await read(true)).toEqual({
      [uuid]: ['none', 'watching'],
      trace: ['not-reported', 'none'],
    });
    expect((await read(false))[uuid]).toEqual(['not-reported', 'watching']);
  });

  it('clears feedback on a new published version only', async () => {
    const store = new MemoryArtifactStore();
    const publish = (overrides: Partial<ArtifactUpsertInput>, minute: number) =>
      store.upsert({
        input: sampleInput(overrides),
        owner: { kind: 'session', host: 'pike', sessionId: 'a' },
        now: new Date(NOW.getTime() + minute * 60_000),
      });
    const fresh = async () =>
      hasNewFeedback((await store.get(artifactRecordId(URI))) ?? {});
    await publish({}, 0);
    await store.markActivity(
      DOC_KEY,
      'feedbackAt',
      new Date(NOW.getTime() + 60_000).toISOString(),
    );
    await publish({}, 2);
    await publish({ source: 'register', contentSha256: undefined }, 3);
    expect(await fresh()).toBe(true);
    await publish({ contentSha256: SHA_2, remoteRevision: 2 }, 4);
    expect(await fresh()).toBe(false);
  });

  it('counts no new version for a publish of an existing record that sends none', async () => {
    const store = new MemoryArtifactStore();
    const publish = (source: 'cli' | 'register') =>
      store.upsert({
        input: sampleInput({ source, contentSha256: undefined }),
        owner: { kind: 'session', host: 'pike', sessionId: 'a' },
        now: NOW,
      });
    await publish('register');
    await store.markActivity(
      DOC_KEY,
      'feedbackAt',
      new Date(NOW.getTime() - 60_000).toISOString(),
    );
    await publish('cli');
    expect(hasNewFeedback((await store.get(artifactRecordId(URI))) ?? {})).toBe(
      true,
    );
  });

  it.each([
    ['memory', () => new MemoryArtifactStore()],
    [
      'Firestore',
      () => {
        const db = fakeFirestore();
        return new FirestoreArtifactStore(() => db.firestore);
      },
    ],
  ])(
    'keeps a watch address as registered and looks it up by its object key (%s)',
    async (_name, make) => {
      const store = make();
      const watches = new MemoryAgentEventSubscriptionStore();
      const address = 'lcars://hook/bambu/job-7?exclude-self=true';
      const { record } = await store.upsert({
        input: sampleInput({ watchKey: address }),
        owner: { kind: 'session', host: 'pike', sessionId: 'a' },
        now: NOW,
      });
      expect(record.watchKey).toBe(address);
      await watch(
        watches,
        'w',
        { type: 'session', host: 'pike', sessionId: 'a' },
        'hook:bambu:job-7',
      );
      await store.markActivity(
        'hook:bambu:job-7',
        'feedbackAt',
        new Date(NOW.getTime() + 60_000).toISOString(),
      );
      const response = await call('GET', '/artifacts', {
        principal: operatorPrincipal(),
        store,
        subscriptions: watches,
        readRun: async () => undefined,
        getSessionDoc: async () => undefined,
        outlineDocument: async () => undefined,
        now: () => NOW,
      });
      expect(await response.json()).toMatchObject({
        artifacts: [{ feedback: 'new', listening: 'watching' }],
      });
    },
  );

  it('lets a session without a grant read only as a current admin', async () => {
    const context: ArtifactsContext = {
      store: new MemoryArtifactStore(),
      subscriptions,
      readRun: async () => undefined,
      getSessionDoc: async () => undefined,
      outlineDocument: async () => undefined,
      now: () => NOW,
    };
    for (const path of ['/artifacts', '/artifacts?workId=w']) {
      expect(
        (await call('GET', path, { ...context, viewerLogin: 'revoked' }))
          .status,
      ).toBe(403);
    }
    expect(
      (await call('GET', '/artifacts', { ...context, viewerLogin: 'jlapenna' }))
        .status,
    ).toBe(200);
  });
});
