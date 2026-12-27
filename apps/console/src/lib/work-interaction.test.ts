import {
  formSchema,
  interactionSchema,
  invalidField,
  slackPolicySchema,
} from '@agent-lcars/work';
import { describe, expect, it } from 'vitest';

import { claimedAt, project, transition } from './work-interaction';
const runId = 'work:01J5Z3K9QX8F0N2B4V6C8D1E3G/r1';
const form = formSchema.parse({
  requestId: 'csv',
  prompt: 'Export?',
  fields: [
    {
      id: 'rows',
      label: 'Rows',
      kind: 'choice',
      options: ['All', 'Page'],
      required: true,
    },
    {
      id: 'columns',
      label: 'Fields',
      kind: 'multiple',
      options: ['Title', 'State'],
    },
  ],
});
const question = { runId, form };
const answer = {
  op: 'answer' as const,
  runId,
  id: runId.slice(5, 31),
  questionId: 'csv',
  requestId: 'a',
  values: { rows: 'All' },
};
describe('shared form', () => {
  it('keeps one immutable answer across Slack and Console', () => {
    const first = transition(question, answer, 'alice', 'running');
    expect(transition(first, { op: 'inbox', runId }, 'run', 'running')).toBe(
      first,
    );
    expect(() =>
      transition(first, { op: 'inbox', runId, ack: 'stale' }, 'run', 'running'),
    ).toThrow();
    const second = transition(
      { ...first, seen: true },
      { op: 'ask', runId, form: { ...form, requestId: 'other' } },
      'run',
      'running',
    );
    expect(() =>
      transition(
        { ...second, seen: true },
        { op: 'ask', runId, form },
        'run',
        'running',
      ),
    ).toThrow();
    expect(transition(first, answer, 'alice', 'running')).toBe(first);
    expect(() =>
      transition(
        first,
        {
          ...answer,
          op: 'slack-answer',
          user: 'user',
          team: 'team',
          repo: 'owner/repo',
          app: 'app',
          channel: 'channel',
          root: '1.000000',
        },
        'bob',
        'running',
      ),
    ).toThrow();
    expect(
      project(answer.id, 'running', first, 'slack-view'),
    ).not.toHaveProperty('values');
    expect(project(answer.id, 'running', first, 'inbox').values).toEqual(
      answer.values,
    );
    expect(
      transition(first, { op: 'inbox', runId, ack: 'csv' }, 'run', 'running')
        .seen,
    ).toBe(true);
  });
  it('rejects stale, changed, invalid and closed decisions', () => {
    for (const patch of [
      { runId: 'r2' },
      { questionId: 'other' },
      { values: { rows: 'missing' } },
    ])
      expect(() =>
        transition(question, { ...answer, ...patch }, 'a', 'parked'),
      ).toThrow();
    expect(() => transition(question, answer, 'a', 'canceled')).toThrow();
    expect(
      invalidField(form, { rows: 'Page', columns: ['State', 'State'] }),
    ).toBe('columns');
    expect(invalidField(form, { rows: 'Page', secret: true })).toBe('secret');
    expect(invalidField(form, {})).toBe('rows');
    expect(
      formSchema.safeParse({ ...form, fields: form.fields.concat(form.fields) })
        .success,
    ).toBe(false);
  });
  it('deduplicates live notes without answering a question', () => {
    const note = {
      op: 'slack-reply' as const,
      requestId: 'm',
      user: 'u',
      text: 'note',
      app: 'app',
      team: 'team',
      repo: 'owner/repo',
      channel: 'c',
      root: '1.000000',
    };
    const first = transition(question, note, 'user', 'running');
    expect(transition(first, note, 'user', 'running')).toBe(first);
    expect(first.answer).toBeUndefined();
    expect(first.notes).toHaveLength(1);
  });
  it('rejects two channels for one repo and two repos for one channel', () => {
    const route = {
      channel: 'C1',
      repo: 'a/b',
      pipeline: 'codex',
      users: { U1: 'user:alice' },
    };
    const valid = (other: typeof route) =>
      slackPolicySchema.safeParse({
        app: 'A1',
        team: 'T1',
        routes: [route, other],
      }).success;
    expect(valid({ ...route, repo: 'a/c' })).toBe(false);
    expect(valid({ ...route, repo: 'A/B', channel: 'C2' })).toBe(false);
    expect(valid({ ...route, repo: 'a/c', channel: 'C2' })).toBe(true);
  });
});

it('counts work from the claim, not from the queue', () => {
  const createdAt = '2026-12-26T09:00:00.000Z';
  const claimed = '2026-12-26T09:30:00.000Z';
  expect(claimedAt({ createdAt, queue: { claimedAt: claimed } })).toBe(claimed);
  expect(claimedAt({ createdAt, queue: {} })).toBeUndefined();
  expect(claimedAt({ createdAt })).toBe(createdAt);
});

describe('Slack pause explanation', () => {
  const ask = 'Upload the LCARS logo in the Slack app settings.';
  const handoff =
    'Human ask: ' + ask + '\n\nPrivate diagnostics\nPARK access required';
  const progress = {
    runId,
    update: { requestId: 'step', text: 'Checking settings' },
  };
  it('shows the current public request in the Slack card without exposing the full handoff', () => {
    const view = project(answer.id, 'parked', progress, 'slack-view', handoff);
    expect(view.pause).toBe(ask);
    expect(view.update).toBe('Checking settings');
    expect(JSON.stringify(view)).not.toContain('Private diagnostics');
    expect(
      project(answer.id, 'parked', progress, 'read', handoff).pause,
    ).toBeUndefined();
    expect(
      project(answer.id, 'running', progress, 'slack-view', handoff).pause,
    ).toBeUndefined();
  });
  it('does not duplicate an outstanding form or repeat a submitted answer', () => {
    expect(
      project(answer.id, 'parked', question, 'slack-view', handoff).pause,
    ).toBeUndefined();
    const answered = transition(question, answer, 'alice', 'running');
    const view = project(answer.id, 'parked', answered, 'slack-view', handoff);
    expect(view.pause).toBeUndefined();
    expect(view.values).toBeUndefined();
    expect(
      project(
        answer.id,
        'parked',
        { ...answered, seen: true },
        'slack-view',
        handoff,
      ).pause,
    ).toBe(ask);
  });
  it('includes validated options and keeps approvals in Console', () => {
    const render = (details: string) =>
      project(
        answer.id,
        'parked',
        { runId },
        'slack-view',
        'Human ask: Choose a target.\n' + details,
      ).pause;
    expect(render('Human option: Test\nHuman option: Live\n\nPrivate')).toBe(
      'Choose a target.\n• Test\n• Live\nReply in this thread with your choice.',
    );
    expect(render('Human approval: Go live')).toBe(
      'Choose a target.\nReview the approval in LCARS.',
    );
  });
  it('explains waits and unstructured pauses without leaking internal details', () => {
    const render = (message?: string) =>
      project(answer.id, 'parked', { runId }, 'slack-view', message).pause;
    expect(
      render('Waiting on event: private-key merged (subscription private-id)'),
    ).toBe(
      'The agent is waiting for an external event. View the work item for details.',
    );
    expect(render('Private log\nHuman ask: secret')).toBe(render());
    expect(render()).toContain('View the work item');
  });
});

it.each([
  'http://example.org',
  'javascript:alert(1)',
  'https://user:pass@example.org/',
  'https://example.org/|spoof',
  'https://example.org/>',
])('blocks unsafe update links %s', (url) => {
  expect(
    interactionSchema.safeParse({
      op: 'say',
      runId,
      requestId: 'demo',
      surface: {
        version: '1.0',
        createSurface: {
          surfaceId: 'demo',
          catalogId: 'lcars.jlapenna.net:present/v1',
          components: [
            { id: 'root', component: 'Column', children: ['link'] },
            { id: 'link', component: 'Link', text: 'Demo', url },
          ],
        },
      },
    }).success,
  ).toBe(false);
});

it('rejects retired blocks payloads on new say updates', () => {
  expect(
    interactionSchema.safeParse({
      op: 'say',
      runId,
      requestId: 'demo',
      text: 'Result',
      blocks: [
        {
          kind: 'deliverable',
          url: 'https://example.org/report',
          title: 'Report',
          description: 'Summary',
        },
      ],
    }).success,
  ).toBe(false);
});

describe('interactive screen', () => {
  const button = (name: string, label: string, primary: boolean) => [
    {
      id: name,
      component: 'Button' as const,
      child: `${name}-label`,
      variant: primary ? ('primary' as const) : ('default' as const),
      action: { event: { name } },
    },
    { id: `${name}-label`, component: 'Text' as const, text: label },
  ];
  const ask = {
    op: 'ask' as const,
    runId,
    form: {
      requestId: 'mongo',
      prompt: 'Upgrade?',
      surface: {
        version: '1.0' as const,
        createSurface: {
          surfaceId: 'mongo',
          catalogId: 'lcars.jlapenna.net:question/v1' as const,
          components: [
            {
              id: 'root',
              component: 'Row' as const,
              children: ['go', 'stay'],
            },
            ...button('go', 'Upgrade', true),
            ...button('stay', 'Stay', false),
          ],
        },
      },
    },
  };
  const press = { ...answer, questionId: 'mongo', values: {} };

  it('returns the pressed button to the agent, and only an offered one', () => {
    const asked = transition({ runId }, ask, 'run', 'running');
    expect(transition(asked, ask, 'run', 'running')).toBe(asked);
    for (const action of [undefined, 'delete'])
      expect(() =>
        transition(asked, { ...press, action }, 'alice', 'parked'),
      ).toThrow('Choose one of the offered answers.');
    const answered = transition(
      asked,
      { ...press, action: 'stay' },
      'alice',
      'parked',
    );
    expect(project(answer.id, 'running', answered, 'inbox')).toMatchObject({
      action: 'stay',
      values: {},
    });
    expect(
      project(answer.id, 'running', answered, 'slack-view'),
    ).not.toHaveProperty('action');
  });

  it('refuses a button on a plain form', () => {
    expect(() =>
      transition(question, { ...answer, action: 'go' }, 'a', 'parked'),
    ).toThrow();
  });
});
