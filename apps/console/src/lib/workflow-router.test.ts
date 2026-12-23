import { MemoryStore } from '@agent-lcars/orchestrator';
import { ulid } from '@agent-lcars/work';
import { expect, it, vi } from 'vitest';

import type { WorkPrincipal } from './work-auth';
import type { WorkContext } from './work-mint';
import { createWorkHandler } from './work-router';

it('admits immutable owner-scoped workflows through the real Work handler', async () => {
  const operator: WorkPrincipal = {
    principal: 'user:test',
    subject: 'github:test',
    pipelines: ['codex'],
    scopes: new Set(['work.operator']),
    via: 'session',
  };
  const store = new MemoryStore();
  const handler = createWorkHandler();
  const id = ulid();
  const path = '/workflows/' + id;
  const spec = {
    title: 'check',
    description: 'review',
    pipeline: 'codex',
    target: { repo: 'jlapenna/agent-lcars' },
  };
  const plan = { title: 'example', steps: [{ key: 'one', spec }] };
  const drain = vi.fn();
  async function call(
    method: string,
    url: string,
    body?: unknown,
    principal = operator,
  ) {
    const context = {
      principal,
      runtime: { store, drain },
      grants: () => [
        {
          principal: principal.principal,
          pipelines: ['codex'],
          scopes: ['work.operator'],
          subjects: [principal.subject],
        },
      ],
      now: () => new Date(),
    } as unknown as WorkContext;
    const { response } = await handler.handle(
      new Request('https://lcars.test/api/work/v1' + url, {
        method,
        ...(body
          ? {
              body: JSON.stringify(body),
              headers: { 'content-type': 'application/json' },
            }
          : {}),
      }),
      { prefix: '/api/work/v1', context },
    );
    return { status: response?.status, json: await response?.json() };
  }
  expect(
    (
      await call(
        'PUT',
        path,
        { plan },
        { ...operator, sourceRepository: spec.target.repo },
      )
    ).status,
  ).toBe(403);
  expect(
    (await call('PUT', path, { plan }, { ...operator, scopes: new Set() }))
      .status,
  ).toBe(401);
  expect(
    (await call('PUT', path, { plan: { ...plan, steps: [] } })).status,
  ).toBe(400);
  const created = await call('PUT', path, { plan });
  expect(created.status).toBe(200);
  const workId = created.json.steps[0].workId;
  expect((await store.readTask({ workId }))?.task.work).toMatchObject({
    origin: { channel: 'console' },
  });
  expect(await call('PUT', path, { plan })).toEqual(created);
  expect(
    (await call('PUT', path, { plan: { ...plan, title: 'replacement' } }))
      .status,
  ).toBe(409);
  expect(await call('GET', path)).toEqual(created);
  const other = { ...operator, principal: 'user:other' };
  expect((await call('GET', path, undefined, other)).status).toBe(404);
  expect((await call('POST', path + '/cancel', undefined, other)).status).toBe(
    404,
  );
  expect(
    (
      await call(
        'PUT',
        '/workflows/' + ulid(),
        { plan: { ...plan, steps: [{ key: 'linked', workId }] } },
        other,
      )
    ).status,
  ).toBe(404);
  expect(
    (await call('GET', '/workflows', undefined, other)).json.workflows,
  ).toEqual([]);
  expect((await call('GET', '/workflows')).json.workflows).toEqual([
    created.json,
  ]);
  expect((await call('POST', path + '/cancel')).json.state).toBe('canceled');
  expect(await store.listLiveRuns()).toEqual([]);

  // A scheduled parent is shared with jobs operators, unlike an authored plan.
  const scheduled = ulid();
  const scheduledPath = '/workflows/' + scheduled;
  const shared = { ...operator, pipelines: ['goose', 'codex'] };
  const view = {
    ...created.json,
    id: scheduled,
    state: 'running',
    steps: [{ key: 'one', state: 'waiting' }],
  };
  await store.transactWorkflow({
    id: scheduled,
    linkedIds: [],
    decide: () => ({
      document: {
        id: scheduled,
        owner: 'svc:test-jobs',
        session: false,
        sourceJobWorkId: ulid(),
        active: true,
        workIds: [],
        view,
      },
      decisions: [],
    }),
  });
  expect((await call('GET', scheduledPath)).status).toBe(404);
  expect((await call('POST', scheduledPath + '/cancel')).status).toBe(404);
  expect((await call('GET', scheduledPath, undefined, shared)).json).toEqual(
    view,
  );
  expect(
    (await call('GET', '/workflows', undefined, shared)).json.workflows,
  ).toContainEqual(view);
  expect((await call('PUT', scheduledPath, { plan }, shared)).status).toBe(404);
  expect(
    (await call('POST', scheduledPath + '/cancel', undefined, shared)).json
      .state,
  ).toBe('canceled');
});
