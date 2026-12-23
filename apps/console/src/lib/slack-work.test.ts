// @vitest-environment node
import { createHmac } from 'node:crypto';

import { type WorkForm } from '@agent-lcars/work';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { POST as processTask } from '@/app/api/control-plane/slack/process/route';
import { POST as receive } from '@/app/api/control-plane/slack/webhook/route';

import { defaultWebhookTaskQueue } from './hosted-webhook-queue';
import { slackCard, slackModal, slackValues } from './slack-blocks';
import { slackApi, verifyChannel } from './slack-http';
import { processSlack, slackMessage } from './slack-work';
import { interact } from './work-interactions-router';

const receipts = vi.hoisted(() => new Map<string, object>());
vi.mock('./work-slack', async (original) => ({
  ...(await original<typeof import('./work-slack')>()),
  interactionDb: () => ({
    collection: () => ({
      doc: (id: string) => ({
        id,
        delete: () => receipts.delete(id),
        update: (value: object) => receipts.set(id, value),
      }),
    }),
    runTransaction: (fn: (tx: object) => unknown) =>
      fn({
        get: ({ id }: { id: string }) => ({ exists: receipts.has(id) }),
        create: ({ id }: { id: string }, data: object) =>
          receipts.set(id, data),
      }),
  }),
}));
vi.mock('./orchestrator-runtime', () => ({
  createScheduleStore: () => ({}),
  createOrchestratorRuntime: () => ({}),
}));
vi.mock('./work-interactions-router', () => ({
  interact: vi.fn(),
  awaitingForm: vi.fn(),
}));
vi.mock('./work-sessions', () => ({
  sessionDocsForRuns: vi.fn(),
  sessionForResume: vi.fn(),
  sessionsForRuns: vi.fn(),
}));
vi.mock('./anchor-sessions', () => ({ anchorSessionReads: {} }));

const channel = {
  id: 'C',
  name: 'agent-lcars',
  is_member: true,
  is_private: true,
  is_archived: false,
  is_shared: false,
};
const event = {
  type: 'message',
  user: 'U',
  ts: '123.000001',
  channel: 'C',
  text: 'Review this',
};
const envelope = {
  type: 'event_callback',
  api_app_id: 'A',
  team_id: 'T',
  event,
};
const repo = 'jlapenna/agent-lcars';
const view = {
  id: '01J5Z3K9QX8F0N2B4V6C8D1E3G',
  state: 'running',
  runId: 'work:01J5Z3K9QX8F0N2B4V6C8D1E3G/r1',
};
const form: WorkForm = {
  requestId: 'release',
  prompt: 'Where?',
  fields: [
    {
      id: 'env',
      kind: 'choice',
      label: 'Target',
      options: ['Test', 'Live'],
      required: true,
    },
  ],
};
const respond = (data: object) => Response.json({ ok: true, ...data });
beforeEach(() => {
  vi.stubEnv(
    'AGENT_LCARS_SLACK',
    JSON.stringify({ signingSecret: 'test', botToken: 'test' }),
  );
  vi.stubEnv(
    'AGENT_LCARS_SLACK_POLICY',
    JSON.stringify({
      app: 'A',
      team: 'T',
      routes: [
        {
          channel: 'C',
          repo,
          pipeline: 'codex',
          users: { U: 'user:jlapenna' },
        },
      ],
    }),
  );
  vi.stubEnv(
    'AGENT_LCARS_WORK_GRANTS',
    JSON.stringify([
      {
        principal: 'svc:lcars-slack-jlapenna',
        subjects: ['slack-webhook-adapter'],
        pipelines: ['codex'],
        scopes: ['slack.interact'],
        channel: 'slack',
      },
      {
        principal: 'user:jlapenna',
        subjects: ['github:jlapenna'],
        pipelines: ['codex'],
        scopes: ['work.operator'],
      },
    ]),
  );
  vi.stubEnv('AUTH_URL', 'https://lcars.test');
  vi.stubEnv('AGENT_LCARS_WEBHOOK_TASK_SERVICE_ACCOUNT', 'worker@example.com');
  vi.spyOn(defaultWebhookTaskQueue, 'enqueue').mockResolvedValue();
  vi.stubGlobal(
    'fetch',
    vi.fn().mockImplementation(async () => respond({ channel })),
  );
  vi.mocked(interact).mockResolvedValue({ ...view, form });
});
afterEach(() => {
  receipts.clear();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

function request(
  payload: object,
  offset = 0,
  tamper = false,
  interactive = false,
) {
  const ts = String(Math.floor(Date.now() / 1000) + offset);
  const json = JSON.stringify(payload);
  const body = interactive
    ? new URLSearchParams({ payload: json }).toString()
    : json;
  const signature = createHmac('sha256', 'test')
    .update('v0:' + ts + ':' + body)
    .digest('hex');
  return new Request('https://lcars.test/api/control-plane/slack/webhook', {
    method: 'POST',
    headers: {
      'content-type': interactive
        ? 'application/x-www-form-urlencoded'
        : 'application/json',
      'x-slack-request-timestamp': ts,
      'x-slack-signature': 'v0=' + signature,
    },
    body: body + (tamper ? ' ' : ''),
  });
}

it('authenticates even the URL challenge over the original bytes', async () => {
  const challenge = { type: 'url_verification', challenge: 'proof' };
  expect(await (await receive(request(challenge))).json()).toEqual({
    challenge: 'proof',
  });
  expect((await receive(request(challenge, 0, true))).status).toBe(401);
  for (const offset of [301, -301])
    expect((await receive(request(envelope, offset))).status).toBe(401);
  expect(defaultWebhookTaskQueue.enqueue).not.toHaveBeenCalled();
});
it('acknowledges only durable tasks and deduplicates retries', async () => {
  const enqueue = vi.mocked(defaultWebhookTaskQueue.enqueue);
  enqueue
    .mockRejectedValueOnce(new Error('unavailable'))
    .mockRejectedValueOnce({ code: 6 });
  expect((await receive(request(envelope))).status).toBe(503);
  expect((await receive(request(envelope))).status).toBe(200);
  const first = enqueue.mock.calls[0]?.[0];
  expect(first).toEqual(enqueue.mock.calls[1]?.[0]);
  expect(first?.oidcToken?.audience).toBe(
    'https://lcars.test/api/control-plane/slack/process',
  );
  expect(JSON.parse(first?.body.toString() ?? '')).toMatchObject({
    op: 'slack-root',
    repo,
    root: event.ts,
  });
  expect((await processTask(request(envelope))).status).toBe(401);
});
it.each([true, false])(
  'delivers the pause and the last update once, even when progress was already sent (%s)',
  async (alreadySent) => {
    const input = {
      op: 'slack-view' as const,
      channel: 'C',
      app: 'A',
      team: 'T',
      repo,
      root: event.ts,
    };
    const update = 'Found the logo.';
    const pause = 'An admin needs to upload it in the Slack app settings.';
    vi.mocked(fetch).mockImplementation(async () =>
      respond({ channel, ts: '124.000000' }),
    );
    vi.mocked(interact).mockResolvedValue({ ...view, update });
    if (alreadySent) await processSlack(input, 'test');
    vi.mocked(interact).mockResolvedValue({
      ...view,
      state: 'parked',
      update,
      pause,
    });
    await processSlack(input, 'test');
    await processSlack(input, 'test');
    const posts = vi
      .mocked(fetch)
      .mock.calls.filter(([url]) => String(url).endsWith('chat.postMessage'))
      .map(([, init]) => JSON.parse(String(init?.body)));
    expect(posts).toHaveLength(2);
    expect(JSON.stringify(posts[0])).toContain(update);
    expect(JSON.stringify(posts[1])).not.toContain(update);
    expect(posts[1].blocks).toContainEqual({
      type: 'section',
      text: { type: 'plain_text', text: pause, emoji: false },
    });
  },
);

it('never promotes a reply and ignores notes, echoes, edits and other routes', () => {
  const reply = { ...event, thread_ts: '100.000000' };
  expect(slackMessage({ ...envelope, event: reply })).toMatchObject({
    op: 'slack-reply',
    root: reply.thread_ts,
  });
  for (const patch of [
    { text: 'Note: private' },
    { bot_id: 'B' },
    { subtype: 'message_changed' },
    { user: 'V' },
    { channel: 'D' },
    { user_team: 'T2' },
  ])
    expect(
      slackMessage({ ...envelope, event: { ...reply, ...patch } }),
    ).toBeUndefined();
  for (const patch of [
    { api_app_id: 'other' },
    { team_id: 'T2' },
    { is_ext_shared_channel: true },
  ])
    expect(slackMessage({ ...envelope, ...patch })).toBeUndefined();
});
it('rejects renamed, shared and public channels and accepts Slack posted timestamps', async () => {
  for (const patch of [
    { name: 'renamed' },
    { is_shared: true },
    { is_private: false },
    { is_member: false },
    { is_archived: true },
  ]) {
    vi.mocked(fetch).mockResolvedValueOnce(
      respond({ channel: { ...channel, ...patch } }),
    );
    await expect(verifyChannel('test', 'C')).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
  }
  vi.mocked(fetch).mockResolvedValueOnce(
    respond({ channel: 'C', ts: '123.000003' }),
  );
  expect((await slackApi('test', 'chat.postMessage', {})).ts).toBe(
    '123.000003',
  );
});
it('opens the current question and binds typed answers to the original run and user', async () => {
  const actor = { api_app_id: 'A', team: { id: 'T' }, user: { id: 'U' } };
  const open = {
    ...actor,
    type: 'block_actions',
    channel: { id: 'C' },
    message: { ts: '124.000000', thread_ts: event.ts },
    trigger_id: 'trigger',
    actions: [
      {
        action_id: 'lcars_answer',
        value: JSON.stringify([view.runId, form.requestId]),
      },
    ],
  };
  expect((await receive(request(open, 0, false, true))).status).toBe(200);
  const modal = JSON.parse(
    String(vi.mocked(fetch).mock.calls[1]?.[1]?.body),
  ).view;
  const payload = {
    ...actor,
    type: 'view_submission',
    view: {
      ...modal,
      id: 'V',
      state: {
        values: { env: { value: { selected_option: { value: '0' } } } },
      },
    },
  };
  expect(
    (await receive(request({ ...payload, user: { id: 'V' } }, 0, false, true)))
      .status,
  ).toBe(403);
  expect(
    await (await receive(request(payload, 0, false, true))).json(),
  ).toEqual({ response_action: 'clear' });
  expect(interact).toHaveBeenLastCalledWith(
    expect.objectContaining({
      op: 'slack-answer',
      user: 'U',
      root: event.ts,
      runId: view.runId,
      questionId: form.requestId,
      values: { env: 'Test' },
    }),
    expect.anything(),
  );
  vi.mocked(interact).mockResolvedValueOnce({
    ...view,
    form,
    runId: view.runId + '2',
  });
  expect((await receive(request(payload, 0, false, true))).status).toBe(403);
});
it('round trips all six field types without echoing values on the card', () => {
  const all: WorkForm = {
    ...form,
    fields: [
      ...form.fields,
      ...(['boolean', 'text', 'number', 'date', 'multiple'] as const).map(
        (kind) => ({
          id: kind,
          kind,
          label: kind,
          required: true,
          ...(kind === 'multiple' ? { options: ['A', 'B'] } : {}),
        }),
      ),
    ],
  };
  expect(slackModal(all, 'key').blocks).toHaveLength(7);
  const state = {
    env: { value: { selected_option: { value: '1' } } },
    boolean: { value: { selected_option: { value: '1' } } },
    number: { value: { value: '12.5' } },
    date: { value: { selected_date: '2026-12-23' } },
    multiple: { value: { selected_options: [{ value: '0' }] } },
    text: { value: { value: 'private reply' } },
  };
  const values = {
    env: 'Live',
    boolean: false,
    number: 12.5,
    date: '2026-12-23',
    multiple: ['A'],
    text: 'private reply',
  };
  expect(slackValues(all, state)).toEqual({ values });
  expect(slackValues(all, { ...state, extra: state.env })).toHaveProperty(
    'error',
  );
  expect(
    slackValues(all, {
      ...state,
      env: { value: { selected_option: { value: '8' } } },
    }),
  ).toEqual({ error: 'env' });
  expect(
    JSON.stringify(
      slackCard(
        { ...view, form: all, values, answeredBy: 'console' },
        'https://lcars.test',
      ),
    ),
  ).not.toContain('private reply');
});

it('retries a definite rate limit once and fences ambiguous or successful posts', async () => {
  const input = {
    op: 'slack-view' as const,
    channel: 'C',
    app: 'A',
    team: 'T',
    repo,
    root: event.ts,
  };
  const api = vi.mocked(fetch);
  api
    .mockResolvedValueOnce(respond({ channel }))
    .mockResolvedValueOnce(new Response('', { status: 429 }));
  await expect(processSlack(input, 'test')).rejects.toThrow('declined');
  expect(receipts.size).toBe(0);
  api
    .mockResolvedValueOnce(respond({ channel }))
    .mockResolvedValueOnce(respond({ ts: '124.000000', channel: 'C' }));
  await processSlack(input, 'test');
  await processSlack(input, 'test');
  expect([...receipts.values()]).toEqual([
    { state: 'posted', ts: '124.000000' },
  ]);
  api
    .mockResolvedValueOnce(respond({ channel }))
    .mockRejectedValueOnce(new Error('lost'));
  const another = { ...input, root: '125.000000' };
  await expect(processSlack(another, 'test')).rejects.toThrow('uncertain');
  await processSlack(another, 'test');
  expect(
    api.mock.calls.filter(([url]) => String(url).endsWith('chat.postMessage')),
  ).toHaveLength(3);
});
