import { MantineProvider } from '@mantine/core';
import { fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';

import { handleProposal } from './actions';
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
  handleProposal: vi.fn(async () => ({})),
  listWorkflowAgents: async () => ({ agents: [directory], drafts: [] }),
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
const report = JSON.stringify(readProposal(JSON.stringify(proposal)));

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
  expect(handleProposal).toHaveBeenCalledExactlyOnceWith({
    source: { report },
  });
  fireEvent.click(approval);
  expect(handleProposal).toHaveBeenLastCalledWith({
    source: { report },
    change: {
      action: 'approve',
      repo: directory.repo,
      version: 0,
      implement: [],
      report: JSON.stringify(
        readProposal(
          JSON.stringify({
            ...proposal,
            tasks: [
              { ...task, description: 'Check gates' },
              { ...proposal.tasks[1], agent: 'planner' },
            ],
          }),
        ),
      ),
    },
  });
});

it('resumes a saved revision without carrying implementation consent', async () => {
  const draft = {
    id: 'a'.repeat(64),
    repo: directory.repo,
    version: 3,
    report,
    updatedAt: 'now',
    source: undefined,
  };
  vi.mocked(handleProposal)
    .mockResolvedValueOnce({ draft })
    .mockResolvedValueOnce({ draft })
    .mockResolvedValueOnce({ draft });
  render(
    <MantineProvider>
      <ProposalReview repo={directory.repo} report={report} />
    </MantineProvider>,
  );
  fireEvent.click(screen.getByRole('button', { name: 'Review proposal' }));
  fireEvent.click(
    await screen.findByLabelText('Authorize implementation · next'),
  );
  fireEvent.click(screen.getByRole('button', { name: 'Save draft' }));
  expect(handleProposal).toHaveBeenLastCalledWith({
    source: { id: draft.id },
    change: { action: 'save', repo: directory.repo, report, version: 3 },
  });
  await screen.findByText(/Draft saved/);
  fireEvent.click(screen.getByRole('button', { name: 'Back to report' }));
  fireEvent.click(
    await screen.findByRole('button', { name: /Resume Release/ }),
  );
  expect(
    await screen.findByLabelText('Authorize implementation · next'),
  ).not.toBeChecked();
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

it('keeps the previewed planner round if a newer round arrives before approval', async () => {
  const workId = '01J5Z3K9QX8F0N2B4V6C8D1E3G';
  const origin = { workId, runId: 'work:' + workId + '/r1' };
  function page(runId: string) {
    return (
      <MantineProvider>
        <ProposalReview
          repo={directory.repo}
          report={report}
          origin={{ workId, runId }}
        />
      </MantineProvider>
    );
  }
  const { rerender } = render(page(origin.runId));
  fireEvent.click(screen.getByRole('button', { name: 'Review proposal' }));
  const approve = await screen.findByRole('button', {
    name: 'Approve and start',
  });
  rerender(page('work:' + workId + '/r2'));
  fireEvent.click(approve);
  expect(handleProposal).toHaveBeenLastCalledWith(
    expect.objectContaining({ source: origin }),
  );
});

it('keeps the draft version saved by a refused start for the next edit', async () => {
  const draft = {
    id: 'b'.repeat(64),
    version: 1,
    report,
    repo: directory.repo,
    updatedAt: 'now',
    source: undefined,
  };
  vi.mocked(handleProposal)
    .mockResolvedValueOnce({})
    .mockResolvedValueOnce({ draft, error: 'Start refused' });
  render(
    <MantineProvider>
      <ProposalReview repo={directory.repo} report={report} />
    </MantineProvider>,
  );
  fireEvent.click(screen.getByRole('button', { name: 'Review proposal' }));
  fireEvent.click(
    await screen.findByRole('button', { name: 'Approve and start' }),
  );
  expect(await screen.findByRole('alert')).toHaveTextContent('Start refused');
  fireEvent.change(screen.getByLabelText('Instructions · plan'), {
    target: { value: 'Revised after refusal' },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Save draft' }));
  expect(handleProposal).toHaveBeenLastCalledWith({
    source: { id: draft.id },
    change: {
      action: 'save',
      version: 1,
      repo: directory.repo,
      report: expect.stringContaining('Revised after refusal'),
    },
  });
});
