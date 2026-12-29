import { MantineProvider } from '@mantine/core';
import { fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';

import { createWorkflow } from './actions';
import { proposedWorkflow, readProposal } from './proposal';
import { ProposalReview } from './proposal-review';

const directory = {
  repo: 'example/app',
  agents: [
    { name: 'planner', description: 'Plan', labels: ['agent:planner'] },
    { name: 'claude', description: 'Code', labels: ['agent:claude'] },
  ],
};
vi.mock('./actions', () => ({
  createWorkflow: vi.fn(async () => [null, { id: 'example' }]),
  listWorkflowAgents: async () => [directory],
}));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }),
}));
const task = {
  key: 'plan',
  agent: 'planner',
  needs: [],
  title: 'Plan',
  description: 'Scope it',
  acceptance: ['List risks'],
};
const proposal = {
  title: 'Release',
  version: 1,
  assumptions: [],
  questions: ['Which release?'],
  tasks: [task, { ...task, key: 'next', needs: ['plan'], agent: 'claude' }],
};
const report = JSON.stringify(proposal);

it('only starts the edited graph on explicit approval and clears implementation when reassigned', async () => {
  render(
    <MantineProvider>
      <ProposalReview repo={directory.repo} report={report} />
    </MantineProvider>,
  );
  fireEvent.click(screen.getByRole('button', { name: 'Review proposal' }));
  const approval = await screen.findByRole('button', {
    name: 'Approve and start',
  });
  expect(screen.getByText(/Which release/)).toBeVisible();
  expect(screen.getByRole('button', { name: 'Remove plan' })).toBeDisabled();
  fireEvent.click(screen.getByLabelText('Authorize implementation · next'));
  fireEvent.change(screen.getByLabelText('Agent · next'), {
    target: { value: 'planner' },
  });
  expect(screen.queryByLabelText('Authorize implementation · next')).toBeNull();
  fireEvent.change(screen.getByLabelText('Instructions · plan'), {
    target: { value: 'Check gates' },
  });
  expect(createWorkflow).not.toHaveBeenCalled();
  fireEvent.click(approval);
  expect(createWorkflow).toHaveBeenCalledTimes(1);
  expect(vi.mocked(createWorkflow).mock.calls[0]?.[0].plan.steps).toMatchObject(
    [
      {
        key: 'plan',
        prompt: { description: expect.stringContaining('Check gates') },
      },
      { key: 'next', needs: ['plan'], agent: 'planner' },
    ],
  );
});

it('rejects authority fields, unknown targets, cycles and missing prerequisites', () => {
  for (const extra of [
    { repo: 'other/app' },
    { workId: 'abc' },
    { implement: true },
    { profile: 'admin' },
  ])
    expect(() =>
      readProposal(
        JSON.stringify({ ...proposal, tasks: [{ ...task, ...extra }] }),
      ),
    ).toThrow();
  for (const extra of [
    { agent: 'missing' },
    { needs: ['plan'] },
    { needs: ['missing'] },
  ]) {
    const draft = readProposal(
      JSON.stringify({ ...proposal, tasks: [{ ...task, ...extra }] }),
    );
    expect(() => proposedWorkflow(draft, directory, new Set())).toThrow();
  }
  expect(() =>
    proposedWorkflow(readProposal(report), directory, new Set(['plan'])),
  ).toThrow();
  expect(
    proposedWorkflow(readProposal(report), directory, new Set(['next']))
      .steps[1]?.spec,
  ).toMatchObject({ pipeline: 'claude', target: { repo: directory.repo } });
});
