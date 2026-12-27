// @vitest-environment node
import { createHash, createHmac } from 'node:crypto';

import {
  type FormValues,
  type ScreenComponent,
  type WorkForm,
} from '@agent-lcars/work';
import { ORPCError } from '@orpc/server';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { POST as processTask } from '@/app/api/control-plane/slack/process/route';
import { POST as receive } from '@/app/api/control-plane/slack/webhook/route';

import { defaultWebhookTaskQueue } from './hosted-webhook-queue';
import { slackCard, slackModal, slackValues } from './slack-blocks';
import { actionsFor, controlValues, slackControlSchema } from './slack-control';
import { slackApi, verifyChannel } from './slack-http';
import { acknowledgement, statusDialog } from './slack-status';
import { processSlack, slackMessage } from './slack-work';
import { interact } from './work-interactions-router';
import {
  discoverRoute,
  slackQuestionKey,
  unboundSlackThread,
} from './work-slack';

const receipts = vi.hoisted(() => new Map<string, Record<string, unknown>>());
vi.mock('./work-slack', async (original) => ({
  ...(await original<typeof import('./work-slack')>()),
  interactionDb: () => ({
    collection: () => ({
      doc: (id: string) => ({
        id,
        get: () => ({ get: (name: string) => receipts.get(id)?.[name] }),
        delete: () => receipts.delete(id),
        update: (value: object) =>
          receipts.set(id, { ...receipts.get(id), ...value }),
      }),
      where: (field: string, _op: string, value: string) => ({
        get: () => {
          const docs = [...receipts]
            .filter(([, data]) => data[field] === value)
            .map(([id, data]) => ({
              id,
              get: (name: string) => data[name],
              ref: {
                update: (patch: object) =>
                  receipts.set(id, { ...data, ...patch }),
              },
            }));
          return { empty: docs.length === 0, docs };
        },
      }),
    }),
    runTransaction: (fn: (tx: object) => unknown) =>
      fn({
        get: ({ id }: { id: string }) => ({
          exists: receipts.has(id),
          get: (name: string) => receipts.get(id)?.[name],
        }),
        set: ({ id }: { id: string }, data: Record<string, unknown>) =>
          receipts.set(id, { ...receipts.get(id), ...data }),
        create: ({ id }: { id: string }, data: Record<string, unknown>) =>
          receipts.set(id, data),
      }),
  }),
}));
vi.mock('./work-auth', async (original) => ({
  ...(await original<typeof import('./work-auth')>()),
  googleIdTokenVerifier: () => async (token: string) => {
    if (token !== 'worker-oidc') throw new Error('invalid token');
    return { email: 'worker@example.com', emailVerified: true };
  },
}));
vi.mock('./orchestrator-runtime', () => ({
  createScheduleStore: () => ({}),
  createOrchestratorRuntime: () => ({}),
}));
vi.mock('./work-interactions-router', () => ({ interact: vi.fn() }));
vi.mock('./work-form', () => ({ awaitingForm: vi.fn() }));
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
    const posts = sent('chat.postMessage');
    expect(posts).toHaveLength(3);
    expect(posts[0].blocks[0].accessory.action_id).toBe('lcars_status');
    expect(JSON.stringify(posts.slice(1))).not.toMatch(
      /lcars_status|Open in LCARS/,
    );
    expect(JSON.stringify(posts[1])).toContain(update);
    expect(JSON.stringify(posts[2])).not.toContain(update);
    expect(posts[2].blocks).toContainEqual({
      type: 'section',
      text: { type: 'mrkdwn', text: pause, verbatim: true },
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
  ).toMatchObject({ error: 'env' });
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
  vi.mocked(interact).mockResolvedValue(view);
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
  expect([...receipts.values()].filter((r) => 'workState' in r)).toEqual([
    expect.objectContaining({ state: 'posted', ts: '124.000000' }),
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

const address = {
  op: 'slack-view' as const,
  channel: 'C',
  app: 'A',
  team: 'T',
  repo,
  root: event.ts,
};
function sent(method: string) {
  return vi
    .mocked(fetch)
    .mock.calls.filter(([url]) => String(url).endsWith(method))
    .map(([, init]) => JSON.parse(String(init?.body)));
}

const isFirstReply = (message: { blocks: object[] }) =>
  JSON.stringify(message.blocks).includes('lcars_status');
const questionEdits = () =>
  sent('chat.update').filter((edit) => !isFirstReply(edit));

it('keeps thread controls on the first reply and only Answer on the prompt', () => {
  const url = 'https://lcars.test';
  const update = '<!channel> check this';
  expect(acknowledgement(view, url).message.blocks).toEqual([
    {
      type: 'section',
      text: {
        type: 'mrkdwn',
        text:
          '⚙️ *Working on it* · <https://lcars.test/work/' +
          view.id +
          '|Open in LCARS>',
        verbatim: true,
      },
      accessory: expect.objectContaining({
        type: 'button',
        action_id: 'lcars_status',
        value: view.id,
        text: expect.objectContaining({ text: 'Status' }),
      }),
    },
  ]);
  expect(slackCard({ ...view, update }, url).blocks).toEqual([
    {
      type: 'section',
      text: {
        type: 'mrkdwn',
        text: '&lt;!channel&gt; check this',
        verbatim: true,
      },
    },
  ]);
  expect(slackCard({ ...view, form }, url).blocks).toEqual([
    {
      type: 'section',
      text: { type: 'mrkdwn', text: form.prompt, verbatim: true },
    },
    expect.objectContaining({ type: 'input', block_id: 'env' }),
    {
      type: 'actions',
      elements: [
        expect.objectContaining({
          type: 'button',
          action_id: 'lcars_answer',
          value: JSON.stringify([view.runId, form.requestId]),
        }),
      ],
    },
  ]);
});

it('keeps one actionable prompt through parking and retries the edit after an answer', async () => {
  const api = vi.mocked(fetch);
  api.mockImplementation(async () => respond({ channel, ts: '124.000000' }));
  await processSlack(address, 'test');
  vi.mocked(interact).mockResolvedValue({ ...view, form, state: 'parked' });
  await processSlack(address, 'test');
  expect(sent('chat.postMessage')).toHaveLength(2);
  expect(questionEdits()).toHaveLength(0);
  vi.mocked(interact).mockResolvedValue({
    ...view,
    form,
    answeredBy: 'slack',
    values: { env: 'secret' },
  });
  api
    .mockResolvedValueOnce(respond({ channel }))
    .mockResolvedValueOnce(new Response('', { status: 429 }));
  await expect(processSlack(address, 'test')).rejects.toThrow('edit declined');
  await processSlack(address, 'test');
  await processSlack(address, 'test');
  expect(sent('chat.postMessage')).toHaveLength(2);
  const edits = questionEdits();
  expect(edits).toHaveLength(2);
  expect(edits[1]).toMatchObject({
    channel: 'C',
    ts: '124.000000',
    text: 'LCARS · Answered',
  });
  expect(JSON.stringify(edits)).toContain(form.prompt);
  expect(JSON.stringify(edits)).not.toMatch(/secret|lcars_answer/);
});

it('retires a question even when the run resumes during posting', async () => {
  vi.mocked(fetch).mockImplementation(async () =>
    respond({ channel, ts: '124.000000' }),
  );
  vi.mocked(interact)
    .mockResolvedValueOnce({ ...view, form })
    .mockResolvedValue({ ...view, runId: view.runId + '2' });
  await processSlack(address, 'test');
  expect(questionEdits()).toMatchObject([
    { ts: '124.000000', text: 'LCARS · Question closed' },
  ]);
});

it.each(['lcars_answer', 'lcars_status'])(
  'opens a private notice for old %s buttons without posting to the thread',
  async (action_id) => {
    const old = {
      api_app_id: 'A',
      team: { id: 'T' },
      user: { id: 'U' },
      type: 'block_actions',
      channel: { id: 'C' },
      message: { ts: '124.000000', thread_ts: event.ts },
      trigger_id: 'trigger',
      actions: [
        { action_id, value: JSON.stringify([view.runId, 'old-question']) },
      ],
    };
    expect((await receive(request(old, 0, false, true))).status).toBe(200);
    const notices = sent('views.open');
    expect(notices).toHaveLength(1);
    expect(notices[0].view.title.text).toBe(
      action_id === 'lcars_answer' ? 'Question closed' : 'LCARS Work',
    );
    expect(notices[0].view.submit).toBeUndefined();
    expect(JSON.stringify(notices)).toContain('/work/' + view.id);
    expect(JSON.stringify(notices)).not.toContain(form.prompt);
    expect(sent('chat.postMessage')).toHaveLength(0);
  },
);

it('reports completion after an agent reads an answer without posting an update', async () => {
  vi.mocked(fetch).mockImplementation(async () =>
    respond({ channel, ts: '124.000000' }),
  );
  await processSlack(address, 'test');
  vi.mocked(interact).mockResolvedValue({
    ...view,
    form,
    answeredBy: 'console',
    state: 'done',
  });
  await processSlack(address, 'test');
  expect(sent('chat.postMessage').map((message) => message.text)).toEqual([
    'LCARS · Waiting for an answer',
    'LCARS · Question',
    'LCARS · done',
  ]);
  expect(questionEdits()).toMatchObject([{ text: 'LCARS · Answered' }]);
});

it('keeps a single question while publishing separate progress and retires it before a new run posts', async () => {
  const api = vi.mocked(fetch);
  api.mockImplementation(async () => respond({ channel, ts: '124.000000' }));
  await processSlack(address, 'test');
  vi.mocked(interact).mockResolvedValue({
    ...view,
    form,
    update: 'First draft ready',
  });
  await processSlack(address, 'test');
  expect(sent('chat.postMessage')).toHaveLength(3);
  expect(
    JSON.stringify(sent('chat.postMessage')).match(/lcars_answer/g),
  ).toHaveLength(1);
  vi.mocked(interact).mockResolvedValue({
    ...view,
    runId: view.runId + '2',
    update: 'Another draft ready',
  });
  api
    .mockResolvedValueOnce(respond({ channel }))
    .mockResolvedValueOnce(respond({ ts: '124.000000' }))
    .mockResolvedValueOnce(new Response('', { status: 429 }));
  await expect(processSlack(address, 'test')).rejects.toThrow('declined');
  expect(questionEdits()).toMatchObject([
    { ts: '124.000000', text: 'LCARS · Question closed' },
  ]);
});

it('acknowledges one start across retries and resumes without losing progress or the outcome', async () => {
  vi.mocked(fetch).mockImplementation(async () =>
    respond({ channel, ts: '124.000000' }),
  );
  const resumed = { ...view, runId: 'work:' + view.id + '/r2' };
  for (const current of [
    view,
    view,
    { ...view, form },
    { ...view, form, state: 'parked' },
    resumed,
    resumed,
    { ...resumed, update: 'Review complete' },
    { ...resumed, state: 'done', update: 'Review complete' },
    { ...resumed, state: 'done', update: 'Review complete' },
  ]) {
    vi.mocked(interact).mockResolvedValue(current);
    await processSlack(address, 'test');
  }
  const messages = sent('chat.postMessage');
  expect(messages.map((m) => m.text)).toEqual([
    'LCARS · Working on it',
    'LCARS · Question',
    'LCARS · Update',
    'LCARS · done',
  ]);
  expect(JSON.stringify(messages[0])).toContain('lcars_status');
  expect(JSON.stringify(messages[0])).toContain('Open in LCARS');
  expect(
    JSON.stringify([...messages.slice(1), ...questionEdits()]),
  ).not.toMatch(/lcars_status|Open in LCARS|https:\/\/lcars.test/);
  expect(JSON.stringify(messages)).not.toContain('LCARS · running');
  expect(JSON.stringify(messages).match(/Review complete/g)).toHaveLength(1);
  expect(questionEdits()).toMatchObject([{ text: 'LCARS · Question closed' }]);
});

it('does not announce an open pull request as delivered alongside a final update', async () => {
  vi.mocked(fetch).mockImplementation(async () =>
    respond({ channel, ts: '124.000000' }),
  );
  const time = '2026-01-01T00:00:00Z';
  vi.mocked(interact).mockResolvedValue({
    ...view,
    state: 'done',
    update: 'Review complete',
    activity: {
      started: time,
      updated: time,
      queued: false,
      pullRequest: { repo: 'example/project', number: 42, state: 'open' },
    },
  });

  await processSlack(address, 'test');

  const [, completion] = sent('chat.postMessage');
  expect(completion).toMatchObject({ text: 'LCARS · done' });
  expect(JSON.stringify(completion)).toContain('Review complete');
  expect(JSON.stringify(completion)).not.toMatch(/Delivered|Merged/);
});

it('delivers a first update at completion with its status exactly once', async () => {
  vi.mocked(fetch).mockImplementation(async () =>
    respond({ channel, ts: '124.000000' }),
  );
  vi.mocked(interact).mockResolvedValue({
    ...view,
    state: 'done',
    update: 'Here is the checklist',
  });
  await processSlack(address, 'test');
  await processSlack(address, 'test');
  expect(sent('chat.postMessage')).toMatchObject([
    { text: 'LCARS · Completed' },
    { text: 'LCARS · done' },
  ]);
  expect(JSON.stringify(sent('chat.postMessage'))).toContain(
    'Here is the checklist',
  );
});

it('opens the first reply’s Status privately with fresh state, even when a question arrived first', async () => {
  const api = vi.mocked(fetch);
  api.mockImplementation(async () => respond({ channel, ts: '124.000000' }));
  await processSlack(address, 'test');
  const [first, prompt] = sent('chat.postMessage');
  expect(first.thread_ts).toBe(event.ts);
  expect(first.blocks[0].accessory.action_id).toBe('lcars_status');
  expect(prompt.blocks.at(-1).elements[0].action_id).toBe('lcars_answer');
  vi.mocked(interact).mockResolvedValue({ ...view, state: 'parked', form });
  for (const trigger_id of ['one', 'two', 'three']) {
    const click = {
      type: 'block_actions',
      api_app_id: 'A',
      team: { id: 'T' },
      user: { id: 'U' },
      channel: { id: 'C' },
      message: { ts: '124.000000', thread_ts: event.ts },
      trigger_id,
      actions: [first.blocks[0].accessory],
    };
    expect((await receive(request(click, 0, false, true))).status).toBe(200);
  }
  expect(sent('views.open')).toHaveLength(3);
  expect(JSON.stringify(sent('views.open'))).toContain('parked');
  expect(sent('chat.postMessage')).toHaveLength(2);
  expect(questionEdits()).toHaveLength(0);
});

it('does not let a concurrent question overtake the first reply', async () => {
  const posted = Promise.withResolvers<Response>();
  const started = Promise.withResolvers<void>();
  const api = vi.mocked(fetch);
  api
    .mockResolvedValueOnce(respond({ channel }))
    .mockImplementationOnce(() => {
      started.resolve();
      return posted.promise;
    })
    .mockImplementation(async () => respond({ channel, ts: '125.000000' }));
  const first = processSlack(address, 'test');
  await started.promise;
  try {
    await expect(processSlack(address, 'test')).rejects.toThrow('in progress');
    expect(sent('chat.postMessage')).toHaveLength(1);
  } finally {
    posted.resolve(respond({ channel, ts: '124.000000' }));
    await first;
  }
  await processSlack(address, 'test');
  expect(
    sent('chat.postMessage').map(
      ({ blocks }) =>
        (blocks[0].accessory ?? blocks.at(-1).elements[0]).action_id,
    ),
  ).toEqual(['lcars_status', 'lcars_answer']);
});

it('does not repeat an update that becomes the request for help', async () => {
  const update = 'Pick a target.';
  vi.mocked(fetch).mockImplementation(async () =>
    respond({ channel, ts: '124.000000' }),
  );
  vi.mocked(interact).mockResolvedValue({ ...view, update });
  await processSlack(address, 'test');
  vi.mocked(interact).mockResolvedValue({
    ...view,
    state: 'parked',
    update,
    pause: update,
  });
  await processSlack(address, 'test');
  await processSlack(address, 'test');
  const posts = sent('chat.postMessage');
  expect(posts.map((p) => p.text)).toEqual([
    'LCARS · Working on it',
    'LCARS · Update',
    'LCARS · parked',
  ]);
  expect(JSON.stringify(posts).match(/Pick a target/g)).toHaveLength(1);
});

it('binds a confirmed private action to the user, channel, round and current state', async () => {
  const actor = { api_app_id: 'A', team: { id: 'T' }, user: { id: 'U' } };
  const open = {
    ...actor,
    type: 'block_actions',
    channel: { id: 'C' },
    message: { ts: '124.000000', thread_ts: event.ts },
    trigger_id: 'trigger',
    actions: [{ action_id: 'lcars_status', value: view.id }],
  };
  const activity = {
    started: '2026-12-01T00:00:00Z',
    updated: '2026-12-01T00:04:02Z',
    queued: false,
    failure: 'Retry after checking this run.',
    latest: 'Built package',
  };
  const failed = { ...view, state: 'failed', activity };
  vi.mocked(interact).mockResolvedValue(failed);
  expect((await receive(request(open, 0, false, true))).status).toBe(200);
  const modal = sent('views.open')[0].view;
  expect(modal.callback_id).toBe('lcars_manage');
  const rendered = JSON.stringify(modal.blocks);
  for (const text of [
    'Failed · 4m 2s',
    activity.latest,
    activity.failure,
    'Retry the failed run',
  ])
    expect(rendered).toContain(text);
  expect(rendered).not.toMatch(/initial_option|Cancel this/);
  const submit = {
    ...actor,
    type: 'view_submission',
    view: {
      id: 'V',
      private_metadata: modal.private_metadata,
      callback_id: modal.callback_id,
      state: {
        values: {
          operation: { select: { selected_option: { value: 'retry' } } },
        },
      },
    },
  };
  const send = () => receive(request(submit, 0, false, true));
  const enqueue = vi.mocked(defaultWebhookTaskQueue.enqueue);
  expect(
    (await receive(request({ ...submit, user: { id: 'V' } }, 0, false, true)))
      .status,
  ).toBe(403);
  vi.mocked(interact).mockResolvedValue({ ...failed, runId: view.runId + '2' });
  expect(await (await send()).json()).toMatchObject({
    response_action: 'errors',
  });
  expect(enqueue).not.toHaveBeenCalled();
  vi.mocked(interact).mockResolvedValue(failed);
  for (let i = 0; i < 2; i++)
    expect(await (await send()).json()).toEqual({ response_action: 'clear' });
  const [first, second] = enqueue.mock.calls;
  expect(first[0].taskId).toEqual(second[0].taskId);
  expect(
    slackControlSchema.parse(JSON.parse(first[0].body.toString())),
  ).toMatchObject({
    address,
    action: 'retry',
    expected: { user: 'U', state: 'failed', runId: view.runId },
  });
  expect(sent('chat.postMessage')).toHaveLength(0);
});
it('requires text to continue and never bypasses a form', () => {
  const parked = { ...view, state: 'parked' };
  expect(actionsFor(parked)).toEqual(['continue', 'cancel']);
  expect(actionsFor({ ...parked, form })).toEqual(['cancel']);
  expect(
    actionsFor({ ...parked, form, answeredBy: 'slack', pause: 'New handoff' }),
  ).toContain('continue');
  expect(actionsFor({ ...view, state: 'canceled' })).toEqual([]);
  const operation = { select: { selected_option: { value: 'continue' } } };
  expect(controlValues(parked, { operation })).toBeUndefined();
  const values = {
    operation,
    instructions: { text: { value: ' Keep going ' } },
  };
  expect(controlValues(parked, values)).toEqual({
    action: 'continue',
    text: 'Keep going',
  });
  expect(controlValues({ ...parked, form }, values)).toBeUndefined();
});
it('retires a delivered question as answered after a new round starts', async () => {
  vi.mocked(fetch).mockImplementation(async () =>
    respond({ channel, ts: '124.000000' }),
  );
  await processSlack(address, 'test');
  receipts.set(slackQuestionKey(view.runId, form.requestId), {
    answered: true,
  });
  vi.mocked(interact).mockResolvedValue({ ...view, runId: view.runId + '2' });
  await processSlack(address, 'test');
  expect(questionEdits()).toMatchObject([{ text: 'LCARS · Answered' }]);
});
function withPolicy(options: object) {
  vi.stubEnv(
    'AGENT_LCARS_SLACK_POLICY',
    JSON.stringify({
      ...JSON.parse(process.env['AGENT_LCARS_SLACK_POLICY'] ?? '{}'),
      ...options,
    }),
  );
}
it('moves one bot reaction on the root and ignores duplicate refreshes', async () => {
  withPolicy({ reactions: true });
  vi.mocked(fetch).mockImplementation(async () =>
    respond({ channel, ts: '124.000000' }),
  );
  const activity = {
    started: '',
    updated: '',
    queued: true,
    failure: undefined,
    latest: undefined,
  };
  for (const current of [
    { ...view, activity },
    view,
    view,
    { ...view, form },
    { ...view, state: 'failed' },
    { ...view, state: 'done' },
    { ...view, state: 'canceled' },
  ]) {
    vi.mocked(interact).mockResolvedValue(current);
    await processSlack(address, 'test');
  }
  const reactions = ['eyes', 'gear', 'question', 'x', 'white_check_mark'].map(
    (name) => ({ name, timestamp: event.ts, channel: 'C' }),
  );
  expect(sent('reactions.add')).toEqual(reactions);
  expect(sent('reactions.remove')).toEqual(reactions);
});
it('keeps the first reply on the current state, editing only when it changes', async () => {
  vi.mocked(fetch).mockImplementation(async () =>
    respond({ channel, ts: '124.000000' }),
  );
  const activity = {
    started: '2026-12-26T22:40:00.000Z',
    claimed: '2026-12-26T23:10:51.000Z',
    updated: '',
    queued: false,
  };
  const working = { ...view, activity };
  for (const current of [
    { ...view, activity: { ...activity, queued: true } },
    working,
    working,
    { ...working, form },
    { ...working, form, answeredBy: 'slack' as const },
    { ...working, state: 'parked', pause: 'Need a key' },
    { ...working, state: 'failed' },
    { ...working, state: 'done' },
    { ...working, state: 'canceled' },
  ]) {
    vi.mocked(interact).mockResolvedValue(current);
    await processSlack(address, 'test');
  }
  const [first] = sent('chat.postMessage');
  const shown = [first, ...sent('chat.update').filter(isFirstReply)];
  expect(shown.map(({ text }) => text)).toEqual([
    'LCARS · Queued',
    'LCARS · Working on it',
    'LCARS · Waiting for an answer',
    'LCARS · Working on it',
    'LCARS · Paused',
    'LCARS · Failed',
    'LCARS · Completed',
    'LCARS · Canceled',
  ]);
  expect(shown[1].blocks[0].text.text).toContain(
    '*Working on it* since <!date^1798326651^{time}|earlier>',
  );
  expect(JSON.stringify(shown)).not.toContain('Need a key');
});

it('retries a refused state edit and gives up on a deleted reply', async () => {
  const api = vi.mocked(fetch);
  api.mockImplementation(async () => respond({ channel, ts: '124.000000' }));
  vi.mocked(interact).mockResolvedValue(view);
  await processSlack(address, 'test');
  vi.mocked(interact).mockResolvedValue({ ...view, state: 'failed' });
  let error = 'internal_error';
  api.mockImplementation(async (url) =>
    String(url).endsWith('chat.update')
      ? respond({ ok: false, error })
      : respond({ channel, ts: '125.000000' }),
  );
  await expect(processSlack(address, 'test')).rejects.toThrow('status edit');
  vi.useFakeTimers({ now: Date.now() + 31_000, toFake: ['Date'] });
  try {
    error = 'message_not_found';
    await processSlack(address, 'test');
    await processSlack(address, 'test');
  } finally {
    vi.useRealTimers();
  }
  expect(sent('chat.update')).toHaveLength(2);
});

it('corrects the first reply after an edit whose response was lost', async () => {
  const api = vi.mocked(fetch);
  api.mockImplementation(async () => respond({ channel, ts: '124.000000' }));
  vi.mocked(interact).mockResolvedValue(view);
  await processSlack(address, 'test');
  vi.mocked(interact).mockResolvedValue({ ...view, state: 'parked' });
  api.mockImplementation(async (url) => {
    if (String(url).endsWith('chat.update')) throw new Error('timeout');
    return respond({ channel, ts: '125.000000' });
  });
  await expect(processSlack(address, 'test')).rejects.toThrow('timeout');
  // The person answers before the retry, so the state is what it was before.
  vi.mocked(interact).mockResolvedValue(view);
  api.mockImplementation(async () => respond({ channel, ts: '124.000000' }));
  vi.useFakeTimers({ now: Date.now() + 31_000, toFake: ['Date'] });
  try {
    await processSlack(address, 'test');
  } finally {
    vi.useRealTimers();
  }
  expect(sent('chat.update').map(({ text }) => text)).toEqual([
    'LCARS · Paused',
    'LCARS · Working on it',
  ]);
});

it('discovers only an enrolled repository under this owner without a static channel', () => {
  withPolicy({
    discovery: {
      owner: 'jlapenna',
      pipeline: 'codex',
      users: { U: 'user:jlapenna' },
    },
  });
  vi.stubEnv(
    'AGENT_LCARS_CONTROL_PLANE_REPOSITORIES',
    repo + ',jlapenna/homelab,other/demo',
  );
  vi.stubEnv(
    'AGENT_LCARS_WATCHED_REPOS',
    JSON.stringify([
      { owner: 'jlapenna', name: 'agent-lcars' },
      { owner: 'jlapenna', name: 'homelab' },
      { owner: 'other', name: 'demo' },
    ]),
  );
  expect(discoverRoute('C2', 'homelab')).toMatchObject({
    repo: 'jlapenna/homelab',
    channel: 'C2',
  });
  for (const name of ['agent-lcars', 'demo', 'unknown'])
    expect(discoverRoute('C2', name)).toBeUndefined();
  expect(discoverRoute('C', 'homelab')).toBeUndefined();
});

it('keeps questions available if reaction scope is missing', async () => {
  withPolicy({ reactions: true });
  vi.mocked(fetch).mockImplementation(async (url) =>
    String(url).endsWith('reactions.add')
      ? respond({ ok: false, error: 'missing_scope' })
      : respond({ channel, ts: '124.000000' }),
  );
  await processSlack(address, 'test');
  await processSlack(address, 'test');
  expect(sent('chat.postMessage')).toHaveLength(2);
  expect(sent('reactions.add')).toHaveLength(2);
});

it('formats rich content and Markdown links while escaping broadcasts', () => {
  const card = slackCard(
    {
      ...view,
      update:
        'Shipped [PR #4476](https://github.com/jlapenna/agent-lcars/pull/4476) and https://outline.lan.jlapenna.net/doc/notes',
      blocks: [
        {
          kind: 'checklist',
          title: 'Tests',
          items: [{ text: '<!channel>', done: true }],
        },
        {
          kind: 'comparison',
          title: 'Elapsed',
          rows: [
            { label: 'Before', detail: '4m' },
            { label: 'After', detail: '2m' },
          ],
        },
        {
          kind: 'screenshot',
          title: 'Status',
          alt: 'Work item',
          url: 'https://example.org/file?a=1&b=2',
        },
      ],
    },
    'https://lcars.test',
  );
  expect(card.blocks[0]).toMatchObject({
    text: {
      type: 'mrkdwn',
      verbatim: true,
      text: 'Shipped <https://github.com/jlapenna/agent-lcars/pull/4476|PR #4476> and <https://outline.lan.jlapenna.net/doc/notes|outline.lan.jlapenna.net/doc/notes>',
    },
  });
  expect(card.blocks[1]).toMatchObject({
    text: {
      type: 'mrkdwn',
      verbatim: true,
      text: '*Tests*\n☑ &lt;!channel&gt;',
    },
  });
  expect(JSON.stringify(card)).toContain('*Before* — 4m');
  expect(JSON.stringify(card)).toContain('a=1&amp;b=2|View screenshot');
  expect(JSON.stringify(card)).not.toMatch(/lcars_status|lcars_answer/);
});

it('publishes an A2UI presentation surface with formatted links and checklists', async () => {
  vi.mocked(fetch).mockImplementation(async () =>
    respond({ channel, ts: '124.000000' }),
  );
  const presentation = {
    components: [
      {
        id: 'root',
        component: 'Column' as const,
        children: ['note', 'checks', 'pr'],
      },
      {
        id: 'note',
        component: 'Text' as const,
        text: 'Updated [work-interactions.md](https://github.com/jlapenna/agent-lcars/blob/main/docs/work-interactions.md) <!channel>.',
      },
      {
        id: 'checks',
        component: 'Checklist' as const,
        items: [
          { text: 'Unit tests', done: true },
          { text: 'Deploy smoke', done: false },
        ],
      },
      {
        id: 'pr',
        component: 'Link' as const,
        text: 'PR #4476',
        url: 'https://github.com/jlapenna/agent-lcars/pull/4476',
      },
    ],
  };
  vi.mocked(interact).mockResolvedValue({
    ...view,
    state: 'done',
    presentation,
  });
  await processSlack(address, 'test');
  const posts = sent('chat.postMessage');
  expect(posts).toHaveLength(2);
  const body = JSON.stringify(posts[1]);
  expect(body).toContain(
    '<https://github.com/jlapenna/agent-lcars/blob/main/docs/work-interactions.md|work-interactions.md> &lt;!channel&gt;.',
  );
  expect(body).toContain('☑ Unit tests\\n☐ Deploy smoke');
  expect(body).toContain(
    '<https://github.com/jlapenna/agent-lcars/pull/4476|PR #4476 (github.com)>',
  );
  expect(body).toContain('LCARS · done');

  // Even a combined update + 39-component presentation + 36-component question screen stays <= 50 blocks.
  const manyText = Array.from({ length: 39 }, (_, i) => ({
    id: 't' + i,
    component: 'Text' as const,
    text: 'Line ' + i,
  }));
  const combined = slackCard(
    {
      ...view,
      update: 'Progress lead',
      presentation: {
        components: [
          {
            id: 'root',
            component: 'Column' as const,
            children: manyText.map((c) => c.id),
          },
          ...manyText,
        ],
      },
      form: screen,
    },
    'https://lcars.test',
  );
  expect(combined.blocks.length).toBeLessThanOrEqual(50);
});

it('normalizes inbound Slack wire links and entities on roots and replies', () => {
  vi.stubEnv(
    'AGENT_LCARS_SLACK_POLICY',
    JSON.stringify({
      app: 'A',
      team: 'T',
      routes: [
        { channel: 'C', repo, pipeline: 'codex', users: { U: 'user:j' } },
      ],
    }),
  );
  const parsed = slackMessage({
    ...envelope,
    event: {
      ...event,
      text: 'Check <https://github.com/jlapenna/agent-lcars/pull/4480|PR #4480> &amp; <http://slack-work.ts|slack-work.ts>',
    },
  });
  expect(parsed).toMatchObject({
    op: 'slack-root',
    text: 'Check [PR #4480](https://github.com/jlapenna/agent-lcars/pull/4480) & slack-work.ts',
  });
});

it('links a bound pull request through ready-delivery wait, status dialog and merge completion', async () => {
  vi.mocked(fetch).mockImplementation(async () =>
    respond({ channel, ts: '124.000000' }),
  );
  const pr = { repo, number: 4480 };
  vi.mocked(interact).mockResolvedValue({
    ...view,
    state: 'running',
    activity: {
      started: '2026-12-27T01:00:00Z',
      claimed: '2026-12-27T01:00:05Z',
      updated: '2026-12-27T01:05:00Z',
      queued: false,
      pullRequest: { ...pr, state: 'waiting' },
    },
  });
  await processSlack(address, 'test');
  // A remediation round re-entering waiting on the same PR does not duplicate the handoff card.
  vi.mocked(interact).mockResolvedValue({
    ...view,
    runId: view.runId + '2',
    state: 'running',
    activity: {
      started: '2026-12-27T01:00:00Z',
      claimed: '2026-12-27T01:06:00Z',
      updated: '2026-12-27T01:08:00Z',
      queued: false,
      pullRequest: { ...pr, state: 'waiting' },
    },
  });
  await processSlack(address, 'test');
  expect(sent('chat.postMessage')).toHaveLength(2);
  const [firstReply, handoffPost] = sent('chat.postMessage');
  expect(JSON.stringify(firstReply)).toContain(
    '⚙️ *Waiting on checks and review* · <https://github.com/jlapenna/agent-lcars/pull/4480|jlapenna/agent-lcars#4480> · <https://lcars.test/work/' +
      view.id +
      '|Open in LCARS>',
  );
  expect(JSON.stringify(handoffPost)).toContain(
    'Opened <https://github.com/jlapenna/agent-lcars/pull/4480|jlapenna/agent-lcars#4480> — waiting on checks and review.',
  );

  // Merge completion updates the first reply and posts the formatted merge link + short SHA once.
  vi.mocked(interact).mockResolvedValue({
    ...view,
    state: 'done',
    activity: {
      started: '2026-12-27T01:00:00Z',
      claimed: '2026-12-27T01:00:05Z',
      updated: '2026-12-27T01:10:00Z',
      queued: false,
      pullRequest: {
        ...pr,
        state: 'merged',
        mergeCommit: 'cd7aaf643d7933f9d77c259ab2ed990250f51d37',
      },
    },
  });
  await processSlack(address, 'test');
  await processSlack(address, 'test');
  expect(sent('chat.postMessage')).toHaveLength(3);
  expect(JSON.stringify(sent('chat.postMessage')[2])).toContain(
    'Merged <https://github.com/jlapenna/agent-lcars/pull/4480|jlapenna/agent-lcars#4480> (`cd7aaf6`).',
  );
  const latestAck = sent('chat.update').filter(isFirstReply).at(-1);
  expect(JSON.stringify(latestAck)).toContain(
    '✅ *Completed* · <https://github.com/jlapenna/agent-lcars/pull/4480|jlapenna/agent-lcars#4480> · <https://lcars.test/work/' +
      view.id +
      '|Open in LCARS>',
  );

  // A subsequent Continue round that finishes done without its own PR still posts its completion once.
  vi.mocked(interact).mockResolvedValue({
    ...view,
    runId: view.runId + '3',
    state: 'done',
    activity: {
      started: '2026-12-27T01:12:00Z',
      claimed: '2026-12-27T01:12:05Z',
      updated: '2026-12-27T01:14:00Z',
      queued: false,
    },
  });
  await processSlack(address, 'test');
  expect(sent('chat.postMessage')).toHaveLength(4);
  expect(JSON.stringify(sent('chat.postMessage')[3])).not.toContain('Merged');
  expect(JSON.stringify(sent('chat.postMessage')[3])).toContain('LCARS · done');
});

const screen: WorkForm = {
  requestId: 'mongo',
  prompt: 'How should it upgrade?',
  fields: [
    {
      id: 'path',
      label: 'Upgrade path',
      kind: 'choice',
      options: ['Step', 'Fresh'],
      required: true,
    },
    { id: 'notes', label: 'Notes', kind: 'text', required: false },
  ],
  actions: [
    { name: 'go', label: 'Use this path', primary: true },
    { name: 'stay', label: 'Stay on 7.0', primary: false },
  ],
  screen: {
    initial: {},
    components: [
      {
        id: 'root',
        component: 'Column',
        children: ['why', 'compare', 'run', 'docs', 'path', 'go'],
      },
      { id: 'why', component: 'Text', text: 'The data is <!channel> small.' },
      {
        id: 'compare',
        component: 'Comparison',
        rows: [
          { label: 'Step', detail: 'Keeps the data' },
          { label: 'Fresh', detail: 'Starts empty' },
        ],
      },
      { id: 'run', component: 'Code', text: 'mongodump' },
      {
        id: 'docs',
        component: 'Link',
        text: 'Guide <a|b>',
        url: 'https://docs.test/a|b?x=1&y=2',
      },
      {
        id: 'path',
        component: 'ChoicePicker',
        label: 'Upgrade path',
        value: { '@path': '/path' },
        options: [
          { label: 'Step', value: 'Step' },
          { label: 'Fresh', value: 'Fresh' },
        ],
      },
      { id: 'go-label', component: 'Text', text: 'Use this path' },
      {
        id: 'go',
        component: 'Button',
        child: 'go-label',
        action: { event: { name: 'go' } },
      },
    ],
  },
};
interface Block {
  type: string;
  text?: { type: string; text: string };
  elements?: { type: string; text: string; action_id: string }[];
  label?: { text: string };
  optional?: boolean;
}
const said = (blocks: object[]) =>
  (blocks as Block[]).flatMap((b) =>
    b.type === 'section' ? [b.text?.text] : [],
  );

it('shows a screen’s content and its own buttons in the thread', () => {
  const card = slackCard({ ...view, form: screen }, 'https://lcars.test');
  const content = [
    'How should it upgrade?',
    'The data is &lt;!channel&gt; small.',
    '*Step*\nKeeps the data\n\n*Fresh*\nStarts empty',
    '```\nmongodump\n```',
  ];
  expect(said(card.blocks)).toEqual(content);
  const sections = (card.blocks as Block[]).filter((b) => b.type === 'section');
  expect(new Set(sections.map((b) => b.text?.type))).toEqual(
    new Set(['mrkdwn']),
  );
  const all = JSON.stringify(card.blocks);
  expect(all).toContain(
    '<https://docs.test/a%7Cb?x=1&amp;y=2|Guide &lt;a|b&gt; (docs.test)>',
  );
  expect(all).toContain('See the full question in LCARS');
  const actions = (card.blocks as Block[]).find((b) => b.type === 'actions');
  expect(actions?.elements).toMatchObject([
    {
      action_id: 'lcars_answer:go',
      text: { text: 'Use this path' },
      style: 'primary',
    },
    { action_id: 'lcars_answer:stay', text: { text: 'Stay on 7.0' } },
  ]);
  expect(said(slackModal(screen, 'key', 'go').blocks)).toEqual(content);
});

it('keeps any valid screen within Slack’s limits and says where it continues', () => {
  const card = (content: ScreenComponent[]) =>
    slackCard(
      {
        ...view,
        form: {
          ...screen,
          screen: {
            initial: {},
            components: [
              {
                id: 'root',
                component: 'Column',
                children: content.map(({ id }) => id),
              },
              ...content,
            ],
          },
        },
      },
      'https://lcars.test',
    ).blocks;
  // Every component a 40-component screen can spend on content.
  const many = Array.from({ length: 36 }, (_, i) => ({
    id: 'c' + i,
    component: 'Comparison' as const,
    rows: Array.from({ length: 8 }, () => ({ label: 'a', detail: 'b' })),
  }));
  expect(card(many).length).toBeLessThanOrEqual(50);
  expect(JSON.stringify(card(many))).not.toContain('continues in LCARS');

  const code = (id: string, length: number) => ({
    id,
    component: 'Code' as const,
    text: 'x'.repeat(length),
  });
  const long = card([code('a', 4_000), code('b', 4_000), code('c', 4_000)]);
  const texts = said(long)
    .slice(1)
    .map((text) => text ?? '');
  expect(Math.max(...texts.map((t) => t.length))).toBe(3_000);
  expect(texts.join('')).toHaveLength(9_000);
  expect(JSON.stringify(long)).toContain('continues in LCARS');

  const link = {
    id: 'l',
    component: 'Link' as const,
    text: 'Guide',
    url: 'https://docs.test/',
  };
  const limit = [code('a', 4_000), code('b', 4_000), code('c', 1_000)];
  const full = card([...limit, link]);
  expect(JSON.stringify(full)).not.toContain('docs.test');
  expect(JSON.stringify(full)).toContain('continues in LCARS');

  const linked = card([link, ...limit]);
  expect(JSON.stringify(linked)).toContain('docs.test');
  const linkLength = link.url.length + 'Guide (docs.test)'.length;
  expect(said(linked).slice(1).join('')).toHaveLength(9_000 - linkLength);
  expect(JSON.stringify(linked)).toContain('continues in LCARS');
});

it('puts every input in the thread and only what a button uses in the dialog', () => {
  const inputs = (blocks: object[]) =>
    (blocks as Block[])
      .filter((b) => b.type === 'input')
      .map((b) => [b.label?.text, b.optional]);
  const both = [
    ['Upgrade path', false],
    ['Notes', true],
  ];
  const card = slackCard({ ...view, form: screen }, 'https://lcars.test');
  expect(inputs(card.blocks)).toEqual(both);
  const go = slackModal(screen, 'key', 'go', {
    notes: { value: { value: 'after lunch' } },
  });
  expect(inputs(go.blocks)).toEqual(both);
  expect(go.submit.text).toBe('Use this path');
  expect(JSON.stringify(go.blocks)).toContain('"initial_value":"after lunch"');
  expect(inputs(slackModal(screen, 'key', 'stay').blocks)).toEqual([
    ['Notes', true],
  ]);
  const path = { value: { selected_option: { value: '0' } } };
  expect(slackValues(screen, { path }, 'go')).toEqual({
    values: { path: 'Step' },
  });
  expect(slackValues(screen, {}, 'go')).toEqual({ values: {}, error: 'path' });
  expect(slackValues(screen, { path }, 'stay')).toEqual({
    values: { path: 'Step' },
  });
});

it('shows the agent’s suggested values and never a number input in a message', () => {
  const kinds: [WorkForm['fields'][number]['kind'], FormValues[string]][] = [
    ['choice', 'B'],
    ['multiple', ['A', 'B']],
    ['boolean', false],
    ['date', '2026-12-26'],
    ['number', 3],
    ['text', 'hello'],
  ];
  const preset: WorkForm = {
    ...screen,
    fields: kinds.map(([kind]) => ({
      id: kind,
      label: kind,
      kind,
      required: false,
      ...(kind === 'choice' || kind === 'multiple'
        ? { options: ['A', 'B'] }
        : {}),
    })),
    screen: { components: [], initial: Object.fromEntries(kinds) },
  };
  const { blocks } = slackCard({ ...view, form: preset }, 'https://lcars.test');
  const elements = blocks.flatMap((b) => ('element' in b ? [b.element] : []));
  const option = (text: string, value: string) => ({
    text: { type: 'plain_text', text, emoji: false },
    value,
  });
  expect(elements).toMatchObject([
    { type: 'static_select', initial_option: option('B', '1') },
    {
      type: 'checkboxes',
      initial_options: [option('A', '0'), option('B', '1')],
    },
    { type: 'static_select', initial_option: option('No', '1') },
    { type: 'datepicker', initial_date: '2026-12-26' },
    { type: 'plain_text_input', initial_value: '3' },
    { type: 'plain_text_input', initial_value: 'hello' },
  ]);
});

it('answers with the button pressed in the thread and no other', async () => {
  vi.mocked(fetch).mockImplementation(async () => respond({ channel }));
  vi.mocked(interact).mockResolvedValue({ ...view, form: screen });
  const actor = { api_app_id: 'A', team: { id: 'T' }, user: { id: 'U' } };
  const click = (name: string, sentName = name) => ({
    ...actor,
    type: 'block_actions',
    channel: { id: 'C' },
    message: { ts: '124.000000', thread_ts: event.ts },
    trigger_id: 'trigger',
    actions: [
      {
        action_id: 'lcars_answer:' + name,
        value: JSON.stringify([view.runId, 'mongo', sentName]),
      },
    ],
  });
  for (const stale of [click('gone'), click('go', 'stay')])
    await receive(request(stale, 0, false, true));
  expect(sent('views.open').map((opened) => opened.view.title.text)).toEqual([
    'Question closed',
    'Question closed',
  ]);
  await receive(request(click('stay'), 0, false, true));
  const modal = sent('views.open')[2].view;
  const submit = (private_metadata: string) =>
    request(
      {
        ...actor,
        type: 'view_submission',
        view: { ...modal, private_metadata, id: 'V', state: { values: {} } },
      },
      0,
      false,
      true,
    );
  const forged = JSON.stringify({
    ...JSON.parse(modal.private_metadata),
    action: 'gone',
  });
  expect((await receive(submit(forged))).status).toBe(403);
  expect(await (await receive(submit(modal.private_metadata))).json()).toEqual({
    response_action: 'clear',
  });
  expect(interact).toHaveBeenLastCalledWith(
    expect.objectContaining({ op: 'slack-answer', action: 'stay', values: {} }),
    expect.anything(),
  );
});

it('keeps a cleared suggestion cleared and always names the answer', () => {
  const label = 'Proceed with the staged rollout';
  const form: WorkForm = {
    ...screen,
    fields: [
      ...screen.fields,
      {
        id: 'hosts',
        label: 'Hosts',
        kind: 'multiple',
        options: ['A', 'B'],
        required: false,
      },
    ],
    actions: [{ name: 'go', label, primary: true }],
    screen: { components: [], initial: { hosts: ['A'], notes: 'Suggested' } },
  };
  const cleared = slackModal(form, 'key', 'go', {
    path: { value: { selected_option: null } },
    notes: { value: { value: null } },
    hosts: { value: { selected_options: [] } },
  });
  expect(JSON.stringify(cleared.blocks)).not.toContain('initial_');
  expect(cleared.submit.text).toBe('Send answer');
  expect(said(cleared.blocks)).toContain('Your answer: ' + label);
  // A message without inputs never offered the suggestions.
  const older = JSON.stringify(slackModal(form, 'key', 'go').blocks);
  expect(older).toContain('"initial_value":"Suggested"');
  expect(older).toContain('initial_options');
});

it('answers on one press, and opens the dialog only when it cannot', async () => {
  vi.mocked(fetch).mockImplementation(async () => respond({ channel }));
  const press = (name: string, values?: object) =>
    receive(
      request(
        {
          api_app_id: 'A',
          team: { id: 'T' },
          user: { id: 'U' },
          type: 'block_actions',
          channel: { id: 'C' },
          message: { ts: '124.000000', thread_ts: event.ts },
          trigger_id: 'trigger',
          ...(values ? { state: { values } } : {}),
          actions: [
            {
              action_id: 'lcars_answer:' + name,
              value: JSON.stringify([view.runId, 'mongo', name]),
            },
          ],
        },
        0,
        false,
        true,
      ),
    );
  const answers = () =>
    vi
      .mocked(interact)
      .mock.calls.flatMap(([input]) =>
        input.op === 'slack-answer' ? [input] : [],
      );
  const chosen = { value: { selected_option: { value: '0' } } };
  const unchosen = { value: { selected_option: null } };
  const typed = { value: { value: 'after lunch' } };

  vi.mocked(interact).mockResolvedValue({ ...view, form: screen });
  // A required choice is missing: ask for it and keep the note.
  await press('go', { path: unchosen, notes: typed });
  expect(JSON.stringify(sent('views.open')[0])).toContain('after lunch');
  // A message posted before inputs were in the thread sends none.
  await press('stay');
  expect(sent('views.open')).toHaveLength(2);
  expect(answers()).toEqual([]);

  await press('go', { path: chosen, notes: typed });
  await press('go', { path: chosen, notes: typed });
  const [first, repeat] = answers();
  expect(first).toMatchObject({
    user: 'U',
    runId: view.runId,
    questionId: 'mongo',
    action: 'go',
    values: { path: 'Step', notes: 'after lunch' },
  });
  expect(repeat).toEqual(first);

  // With no inputs at all, the press is the whole answer.
  vi.mocked(interact).mockResolvedValue({
    ...view,
    form: { ...screen, fields: [] },
  });
  await press('stay');
  expect(answers().at(-1)).toMatchObject({ action: 'stay', values: {} });
  expect(sent('views.open')).toHaveLength(2);
});

it('shows the current report instead of prior-round progress in the private Status dialog', () => {
  const latest = 'Checking inventory';
  const report = { text: 'All items accounted for' };
  const dialog = statusDialog(
    {
      ...view,
      runId: `work:${view.id}/r2`,
      state: 'done',
      activity: {
        started: '2026-01-01T00:00:00Z',
        updated: '2026-01-01T00:01:00Z',
        queued: false,
        latest,
        report,
      },
    },
    'https://lcars.test',
    { user: event.user, channel: event.channel, root: event.ts },
  );

  const rendered = JSON.stringify(dialog.blocks);
  expect(rendered).toContain(report.text);
  expect(rendered).not.toContain(latest);
});

it('projects deliverable: report findings to Slack within block budgets and links to LCARS', async () => {
  vi.mocked(fetch).mockImplementation(async () =>
    respond({ channel, ts: '124.000000' }),
  );
  const headings = Array.from(
    { length: 55 },
    (_, i) =>
      `### Finding ${i + 1}\n\nSee [doc ${i + 1}](https://example.org/doc/${i + 1}).`,
  ).join('\n\n');
  vi.mocked(interact).mockResolvedValue({
    ...view,
    state: 'done',
    activity: {
      started: '2026-12-27T01:00:00Z',
      claimed: '2026-12-27T01:00:05Z',
      updated: '2026-12-27T01:04:00Z',
      queued: false,
      report: {
        text: headings,
        overflow: true,
        recovered: true,
      },
    },
  });
  await processSlack(address, 'test');
  const posts = sent('chat.postMessage');
  expect(posts).toHaveLength(2);
  const reportPost = posts[1] as { blocks: unknown[] };
  expect(reportPost.blocks.length).toBeLessThanOrEqual(50);
  const payload = JSON.stringify(reportPost);
  expect(payload).toContain('Recovered report');
  expect(payload).toContain('<https://example.org/doc/1|doc 1>');
  expect(payload).toContain(
    `<https://lcars.test/work/${view.id}|This update continues in LCARS.>`,
  );
  expect(payload).toContain(
    `<https://lcars.test/work/${view.id}|Read full report in LCARS>`,
  );

  // If the round already posted an explicit lcars work say update, do not duplicate the report.
  receipts.clear();
  vi.mocked(fetch).mockClear();
  vi.mocked(interact).mockResolvedValue({
    ...view,
    state: 'done',
    update: 'Custom [summary](https://example.org/custom).',
    activity: {
      started: '2026-12-27T01:00:00Z',
      claimed: '2026-12-27T01:00:05Z',
      updated: '2026-12-27T01:04:00Z',
      queued: false,
      report: { text: '# Full report body' },
    },
  });
  await processSlack(address, 'test');
  const customPosts = sent('chat.postMessage');
  expect(customPosts).toHaveLength(2);
  expect(JSON.stringify(customPosts[1])).toContain(
    '<https://example.org/custom|summary>',
  );
  expect(JSON.stringify(customPosts[1])).not.toContain('Full report body');
});

it('reconciles stranded sending reservations past 30s and drops unrooted thread replies outside the root race window', async () => {
  vi.mocked(fetch).mockImplementation(async () =>
    respond({ channel, ts: '124.000000' }),
  );
  vi.mocked(interact).mockResolvedValue({
    ...view,
    state: 'done',
    update: 'Completed cleanly.',
  });
  // First seed a fresh sending reservation (< 30s): concurrent delivery defers.
  const normalizedAddress = {
    op: 'slack-view' as const,
    app: address.app,
    team: address.team,
    channel: address.channel,
    repo: address.repo,
    root: address.root,
  };
  const startDigest = createHash('sha256')
    .update(
      JSON.stringify({
        id: view.id,
        state: 'running',
        runId: 'work:' + view.id + '/r1',
      }),
    )
    .digest('hex');
  const startKey = createHash('sha256')
    .update(JSON.stringify([normalizedAddress, startDigest]))
    .digest('hex');
  receipts.set(startKey, {
    state: 'sending',
    createdAt: new Date(Date.now() - 5_000),
    workState: 'running',
  });
  await expect(processSlack(address, 'test')).rejects.toThrow(
    'Slack delivery in progress',
  );

  // Age the stranded reservation past 30s: it reconciles to uncertain and unblocks subsequent thread updates.
  receipts.set(startKey, {
    state: 'sending',
    createdAt: new Date(Date.now() - 35_000),
    workState: 'running',
  });
  await processSlack(address, 'test');
  expect(receipts.get(startKey)).toMatchObject({ state: 'uncertain' });
  expect(receipts.get(startKey)?.['reconciledAt']).toBeInstanceOf(Date);
  expect(sent('chat.postMessage')).toHaveLength(1);
  expect(JSON.stringify(sent('chat.postMessage')[0])).toContain(
    'Completed cleanly.',
  );

  // Unrooted thread reply: 204 no-op only for unbound threads past the 25h root retry ceiling;
  // unbound threads inside the 25h window and bound threads missing their minted task retry with 503.
  vi.mocked(interact).mockImplementation(async () => unboundSlackThread());
  const taskReq = (body: object) =>
    new Request('https://lcars.test/api/control-plane/slack/process', {
      method: 'POST',
      headers: {
        authorization: 'Bearer worker-oidc',
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
    });
  const expiredUnrooted = ((Date.now() - 26 * 60 * 60 * 1000) / 1000).toFixed(
    6,
  );
  const retryingRootWindow = ((Date.now() - 2 * 60 * 60 * 1000) / 1000).toFixed(
    6,
  );
  expect(
    (
      await processTask(
        taskReq({
          op: 'slack-reply',
          app: 'A',
          team: 'T',
          channel: 'C',
          repo,
          root: expiredUnrooted,
          user: 'U',
          requestId: 'r_old',
          text: 'Unrooted historic thread chatter',
        }),
      )
    ).status,
  ).toBe(204);
  expect(
    (
      await processTask(
        taskReq({
          op: 'slack-reply',
          app: 'A',
          team: 'T',
          channel: 'C',
          repo,
          root: retryingRootWindow,
          user: 'U',
          requestId: 'r_delayed_root',
          text: 'Reply while root may still retry on queue',
        }),
      )
    ).status,
  ).toBe(503);
  vi.mocked(interact).mockRejectedValue(new ORPCError('NOT_FOUND'));
  expect(
    (
      await processTask(
        taskReq({
          op: 'slack-reply',
          app: 'A',
          team: 'T',
          channel: 'C',
          repo,
          root: expiredUnrooted,
          user: 'U',
          requestId: 'r_bound_unminted',
          text: 'Bound thread whose task mint is still retrying',
        }),
      )
    ).status,
  ).toBe(503);
});
