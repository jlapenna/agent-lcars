import type { SessionDoc, SessionPlan } from '@agent-lcars/telemetry';
import type { WorkflowResult } from '@agent-lcars/work';
import { expect, it, vi } from 'vitest';

import { initialStepHref, inspectRuns, workflowTelemetry } from './inspection';
import { planChanges } from './plan-changes';

const runId = 'work:item/r4';
const step: WorkflowResult = {
  key: 'api',
  state: 'running',
  attempts: 4,
  runId,
  workId: 'item',
};
const plan: SessionPlan = {
  format: 'egm-lite',
  completedSteps: 0,
  totalSteps: 1,
  failedSteps: 0,
  inProgressSteps: 1,
  skippedSteps: 0,
  steps: [{ title: 'Build', status: 'in_progress' }],
  proofs: [{ label: 'Browser', kind: 'verification', status: 'pending' }],
};
function doc(sessionId: string, options: Record<string, unknown> = {}) {
  return {
    sessionId,
    source: 'issue-agent',
    intentId: runId,
    lastActivityAt: '2026-01-01T00:00:00Z',
    agent: 'codex',
    plan,
    secret: 'private',
    ...options,
  } as SessionDoc;
}
it('projects one latest root per run, isolates delegated sessions and hides untrusted fields', async () => {
  const read = vi.fn().mockResolvedValue([]);
  const result = await inspectRuns(
    [step, { ...step, key: 'linked' }],
    [
      doc('old'),
      doc('new', { lastActivityAt: '2026-02-02T00:00:00Z', plan: undefined }),
      doc('child', {
        parentSessionId: 'new',
        lastActivityAt: '2026-03-01T00:00:00Z',
      }),
      doc('alien', { intentId: 'other' }),
      doc('cli', { source: 'cli' }),
    ],
    { step: 'api', session: 'child' },
    read,
  );
  expect(result.summary).toContain('0 of 1');
  expect(result.current?.session?.sessionId).toBe('child');
  expect(result.current?.session?.parent).toBe('new');
  expect(result.current?.plan).toEqual(plan);
  expect(JSON.stringify(result)).not.toMatch(/alien|private|"cli"/);
  expect(read).not.toHaveBeenCalled();
});
it('only derives bounded trusted history, with adjacent root snapshots and explicit missing states', async () => {
  const read = vi
    .fn()
    .mockResolvedValue([
      doc('prior', { intentId: 'work:item/r3' }),
      doc('older', { intentId: 'work:item/r2' }),
    ]);
  const result = await inspectRuns(
    [step],
    [],
    { step: 'api', attempt: '3' },
    read,
  );
  expect(read).toHaveBeenCalledWith(['work:item/r3', 'work:item/r2']);
  expect(result.current?.session?.sessionId).toBe('prior');
  expect(result.current?.previous).toEqual(plan);
  read.mockClear();
  for (const attempt of ['1', '-1', 'work:alien/r1', '5']) {
    const invalid = await inspectRuns(
      [step],
      [],
      { step: 'api', attempt },
      read,
    );
    expect(invalid.current?.problem).toMatch(/attempt/i);
  }
  expect(read).not.toHaveBeenCalled();
  const absent = await inspectRuns([step], undefined, { step: 'api' }, read);
  expect(absent.current?.problem).toMatch(/unavailable/i);
  const empty = await inspectRuns([step], [], { step: 'api' }, read);
  expect(empty.current?.problem).toMatch(/no session/i);
  const stale = await inspectRuns(
    [step],
    [doc('root')],
    { step: 'api', session: 'gone' },
    read,
  );
  expect(stale.current?.plan).toBeUndefined();
  expect(stale.current?.problem).toMatch(/session/i);
});
it('compares duplicate steps and proofs without claiming truncated omissions', () => {
  const before = { ...plan, steps: [...plan.steps, ...plan.steps] };
  expect(
    planChanges(before, {
      ...plan,
      truncated: true,
      steps: [{ title: 'Build', status: 'completed' }],
      proofs: [{ label: 'Browser', kind: 'verification', status: 'passed' }],
    }),
  ).toEqual(['Build · in progress → completed', 'Browser · pending → passed']);
  expect(
    planChanges(plan, { ...plan, updatedAt: '2026-12-24T00:00:00Z' }),
  ).toEqual([]);
});

it('keeps previous root comparisons on permalinks, while omitting unrelated sessions', async () => {
  const read = vi
    .fn()
    .mockResolvedValue([doc('previous', { intentId: 'work:item/r3' })]);
  const result = await inspectRuns(
    [step],
    [doc('root')],
    { step: 'api', attempt: '4', session: 'root' },
    read,
  );
  expect(result.current?.previous).toEqual(plan);
  expect(read).toHaveBeenCalledWith(['work:item/r3']);
});

it('keeps session fields and history reads out of non-admin workflow results', async () => {
  const read = vi
    .fn()
    .mockResolvedValue([doc('root', { tokens: { input: 0, output: 0 } })]);
  const data = await workflowTelemetry(
    [step],
    false,
    { step: 'api', session: 'root', attempt: '3', tab: 'Plan' },
    read,
  );
  expect(data.inspection).toBeUndefined();
  expect(JSON.stringify(data)).not.toMatch(/private|root|Build|egm-lite/);
  expect(read.mock.calls).toEqual([[['work:item/r4']]]);
});

it('pins the default node before live updates can change which node needs attention', async () => {
  const waiting: WorkflowResult = { key: 'ui', state: 'waiting' };
  const first = [step, waiting];
  const refreshed: WorkflowResult[] = [
    { ...step, state: 'blocked' },
    { ...waiting, state: 'running' },
  ];
  const href = initialStepHref('workflow', first, {});
  expect(href).toBe('/work/workflows?id=workflow&step=ui');
  const query = Object.fromEntries(
    new URL(href ?? '', 'https://console.test').searchParams,
  );
  expect(initialStepHref('workflow', refreshed, query)).toBeUndefined();
  const live = await inspectRuns(refreshed, [], query, vi.fn());
  expect(live.current?.key).toBe('ui');
  expect(initialStepHref('workflow', refreshed, {})).toBe(
    '/work/workflows?id=workflow&step=api',
  );
});
it('preserves the requested tab, attempt and session when filling in a missing step', () => {
  const href = initialStepHref('workflow', [step], {
    tab: 'Evidence',
    attempt: '3',
    session: 'a:b',
  });
  expect(href).toBe(
    '/work/workflows?id=workflow&step=api&tab=Evidence&attempt=3&session=a%3Ab',
  );
  expect(initialStepHref('workflow', [], {})).toBeUndefined();
});
