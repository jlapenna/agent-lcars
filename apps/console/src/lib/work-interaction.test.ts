import { formSchema, invalidField, slackPolicySchema } from '@agent-lcars/work';
import { describe, expect, it } from 'vitest';

import { project, transition } from './work-interaction';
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
