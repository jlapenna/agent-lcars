import type { SessionDoc } from '@agent-lcars/telemetry';
import { workflowPlanSchema } from '@agent-lcars/work';
import { MantineProvider } from '@mantine/core';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { expect, it, vi } from 'vitest';

import { cancelWorkflow, createWorkflow } from './actions';
import { DependencyGraph } from './dependency-graph';
import { ExampleGraph } from './example-graph';
import { graphLayout, nodeHeight } from './graph-layout';
import { Outcomes, workflowSpend } from './outcomes';
import { WorkflowControls } from './workflow-controls';

vi.mock('./actions', () => ({
  createWorkflow: vi.fn(),
  cancelWorkflow: vi.fn(),
}));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }),
}));

const id = '01M8CE6BS51XFPGFHJ5P5E6AWM';
const spec = {
  title: 'Check the release',
  description: 'Run verification',
  target: { repo: 'example/app' },
  pipeline: 'codex',
};
const plan = workflowPlanSchema.parse({
  title: 'Release',
  steps: [
    { key: 'join', spec, needs: ['api', 'web', 'start'], when: 'merged' },
    { key: 'api', spec, needs: ['start'] },
    { key: 'start', workId: id },
    { key: 'web', spec, needs: ['start'] },
  ],
});

it('lays out unordered forks, joins and a direct bypass without overlapping steps', () => {
  const { nodes, edges } = graphLayout(plan.steps);
  const [start, api, web, join] = nodes;
  expect(nodes.map((n) => n.step.key)).toEqual(['start', 'api', 'web', 'join']);
  expect(api!.y).toBe(web!.y);
  expect(api!.x).toBeLessThan(web!.x);
  expect(start!.y + nodeHeight).toBeLessThan(api!.y);
  expect(join!.y).toBeGreaterThan(web!.y + nodeHeight);
  expect(edges).toHaveLength(5);
  expect(edges.filter((e) => e.to === 'join').map((e) => e.from)).toEqual([
    'api',
    'web',
    'start',
  ]);
  expect(edges.find((e) => e.from === 'start' && e.to === 'join')?.d).toContain(
    'H',
  );
});

it('shows the selected result, its neighbors, and its native evidence', () => {
  render(
    <DependencyGraph
      plan={plan}
      results={[
        {
          key: 'start',
          state: 'done',
          workId: id,
          mergeCommit: 'a'.repeat(40),
        },
        { key: 'api', state: 'parked', reason: 'Choose API version' },
        { key: 'web', state: 'running' },
        { key: 'join', state: 'waiting' },
      ]}
    />,
  );
  const detail = within(screen.getByRole('group', { name: 'Selected step' }));
  expect(detail.getByText('Choose API version')).toBeVisible();
  fireEvent.click(detail.getByRole('button', { name: /join/ }));
  expect(detail.getByText('After all prerequisites merge')).toBeVisible();
  expect(detail.getAllByRole('button')).toHaveLength(3);
  expect(
    screen.getByRole('button', { name: /^join ·/, pressed: true }),
  ).toHaveFocus();
  fireEvent.click(detail.getByRole('button', { name: /start/ }));
  expect(detail.getByRole('link', { name: /Open Work/ })).toHaveAttribute(
    'href',
    '/work/' + id,
  );
  expect(
    detail.getByRole('link', { name: 'Check acceptance evidence' }),
  ).toHaveAttribute('href', '/work/' + id + '#acceptance-' + 'a'.repeat(40));
  expect(detail.getByText('a'.repeat(40))).toBeVisible();
});

it('redraws a valid draft and removes stale previews when a dependency becomes cyclic', () => {
  render(
    <MantineProvider>
      <WorkflowControls repo="example/app" />
    </MantineProvider>,
  );
  fireEvent.click(screen.getByRole('button', { name: 'New workflow' }));
  const editor = screen.getByLabelText(/^Workflow plan/);
  fireEvent.change(editor, { target: { value: JSON.stringify(plan) } });
  const start = screen.getByRole('button', { name: 'Start workflow' });
  expect(start).toBeEnabled();
  fireEvent.click(screen.getByRole('button', { name: /^join ·/ }));
  expect(screen.getByText('After all prerequisites merge')).toBeVisible();
  const cycle = { ...plan, steps: [{ key: 'loop', spec, needs: ['loop'] }] };
  fireEvent.change(editor, { target: { value: JSON.stringify(cycle) } });
  expect(
    screen.queryByRole('region', { name: 'Step dependencies' }),
  ).toBeNull();
  expect(screen.getByText(/cyclic dependency/)).toBeVisible();
  expect(start).toBeDisabled();
  fireEvent.change(editor, { target: { value: '{' } });
  expect(screen.getByText(/valid JSON/)).toBeVisible();
  expect(createWorkflow).not.toHaveBeenCalled();
  expect(cancelWorkflow).not.toHaveBeenCalled();
});

it('previews both template shapes without admission', () => {
  render(
    <MantineProvider>
      <WorkflowControls repo="example/app" />
    </MantineProvider>,
  );
  fireEvent.click(screen.getByRole('button', { name: 'New workflow' }));
  fireEvent.click(screen.getByRole('button', { name: 'Audit' }));
  expect(screen.getByRole('button', { name: /^consolidate ·/ })).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: 'Independent repairs' }));
  expect(screen.getByRole('button', { name: /^verify-links ·/ })).toBeVisible();
  expect(createWorkflow).not.toHaveBeenCalled();
});
it('shows partial cost, merges and reported improvements separately', () => {
  const steps = [
    {
      key: 'check-api',
      state: 'done' as const,
      report: 'Findings: 3\nREADME paths',
      runId: 'a',
    },
    {
      key: 'consolidate',
      state: 'done' as const,
      mergeCommit: 'a'.repeat(40),
      pullRequest: { repo: 'example/app', number: 4 },
      runId: 'b',
    },
    {
      key: 'verify',
      state: 'done' as const,
      report: 'Verified: 2\nLinks fixed',
    },
    { key: 'report', state: 'failed' as const, reason: 'Timeout' },
  ];
  const sample = {
    source: 'issue-agent',
    sessionId: 'one',
    intentId: 'a',
    totalCostUsd: 2,
  } as SessionDoc;
  const unpriced = {
    source: 'issue-agent',
    sessionId: 'two',
    intentId: 'b',
    tokens: {},
  } as SessionDoc;
  const spend = workflowSpend(steps, [sample, sample, unpriced]);
  expect(spend).not.toContain('estimated');
  expect(spend).toContain('$2.00 reported');
  expect(spend).toContain('1/2 runs (partial)');
  expect(workflowSpend(steps, undefined)).toBe('Cost unavailable');
  const at = '2026-01-01T00:00:00.000Z';
  render(
    <MantineProvider>
      <Outcomes
        view={{
          state: 'failed',
          createdAt: at,
          updatedAt: at,
          steps,
        }}
        spend={spend}
        now={0}
      />
    </MantineProvider>,
  );
  expect(screen.getByText('3')).toBeVisible();
  expect(screen.getByText('2')).toBeVisible();
  expect(screen.getByText(/1 failed or blocked/)).toBeVisible();
  expect(screen.getByRole('link', { name: 'example/app#4' })).toHaveAttribute(
    'href',
    'https://github.com/example/app/pull/4',
  );
});

it('renders the final report and step evidence as Markdown without loading images', () => {
  const at = '2026-01-01T00:00:00.000Z';
  render(
    <MantineProvider>
      <Outcomes
        view={{
          state: 'done',
          createdAt: at,
          updatedAt: at,
          steps: [
            {
              key: 'verify',
              state: 'done',
              report: 'Verified: 2\n\n- **Passed**',
            },
            {
              key: 'report',
              state: 'done',
              report:
                '[Changes](https://example.org/diff) ![pixel](https://example.org/p.png)',
            },
          ],
        }}
        spend=""
        now={0}
      />
    </MantineProvider>,
  );
  expect(screen.getByRole('link', { name: 'Changes' })).toHaveAttribute(
    'href',
    'https://example.org/diff',
  );
  fireEvent.click(screen.getByText('View evidence'));
  expect(screen.getByText('Passed').tagName).toBe('STRONG');
  expect(screen.queryByRole('img')).toBeNull();
});

it('labels the example outcomes and keeps sample steps separate from live work', () => {
  render(
    <MantineProvider>
      <ExampleGraph />
    </MantineProvider>,
  );
  const sample = within(
    screen.getByRole('region', { name: 'Sample outcomes' }),
  );
  expect(sample.getByText('2 of 4 succeeded')).toBeVisible();
  expect(sample.getByText('Cost unavailable')).toBeVisible();
  expect(screen.queryByRole('link')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Start workflow' })).toBeNull();
});

it('preserves the Plan tab as sessions arrive and resets observations between attempts', () => {
  const root = {
    sessionId: 's1',
    agent: 'codex' as const,
    lastActivityAt: '2026-01-01T00:00:00Z',
    liveness: 'live' as const,
    delegated: false,
  };
  const initial = {
    format: 'egm-lite' as const,
    totalSteps: 1,
    completedSteps: 0,
    inProgressSteps: 1,
    failedSteps: 0,
    skippedSteps: 0,
    steps: [{ title: 'Wire endpoint', status: 'in_progress' as const }],
  };
  const completed = {
    ...initial,
    completedSteps: 1,
    inProgressSteps: 0,
    steps: [{ title: 'Wire endpoint', status: 'completed' as const }],
  };
  const show = (
    attempt: number,
    snapshot?: typeof initial | typeof completed,
  ) => (
    <MantineProvider>
      <DependencyGraph
        plan={plan}
        workflowId={id}
        query={{ step: 'api' }}
        inspection={{
          summary: 'Current runs',
          badges: [],
          current: {
            key: 'api',
            attempts: [attempt],
            attempt,
            runId: 'work:item/r' + attempt,
            session: snapshot ? root : undefined,
            plan: snapshot,
          },
        }}
      />
    </MantineProvider>
  );
  const { rerender } = render(show(1));
  const detail = within(screen.getByRole('group', { name: 'Selected step' }));
  fireEvent.click(detail.getByRole('button', { name: 'Plan' }));
  rerender(show(1, initial));
  expect(detail.getByText('Wire endpoint')).toBeVisible();
  expect(
    detail.getByRole('link', { name: 'Open plan in session' }),
  ).toHaveAttribute('href', '/sessions/s1#plan');
  expect(detail.getByRole('link', { name: 'Permalink' })).toHaveAttribute(
    'href',
    '/work/workflows?id=' + id + '&step=api&tab=Plan&attempt=1&session=s1',
  );
  rerender(show(1, completed));
  expect(detail.getByText(/Last change observed/)).toBeVisible();
  rerender(show(2, initial));
  expect(detail.queryByText(/Last change observed/)).toBeNull();
  expect(
    detail.getByRole('button', { name: 'Plan', pressed: true }),
  ).toBeVisible();
});

it('opens the sample plan and proof without manufacturing any live links', () => {
  render(
    <MantineProvider>
      <ExampleGraph />
    </MantineProvider>,
  );
  fireEvent.click(screen.getByRole('button', { name: /^ui · .*EGM Lite/ }));
  const step = within(screen.getByRole('group', { name: 'Selected step' }));
  fireEvent.click(step.getByRole('button', { name: 'Plan' }));
  expect(step.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '1');
  fireEvent.click(step.getByRole('button', { name: 'Evidence' }));
  expect(step.getByText('pending')).toBeVisible();
  expect(step.getByText('Waiting for the preview deployment')).toBeVisible();
  fireEvent.click(step.getByRole('button', { name: 'Session' }));
  expect(step.queryByRole('link')).toBeNull();
});
