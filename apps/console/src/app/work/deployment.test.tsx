import { MantineProvider } from '@mantine/core';
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import { expect, it, vi } from 'vitest';

import { Deployment } from './deployment';
import { inspectDeployment } from './deployment-action';

vi.mock('./deployment-action', () => ({ inspectDeployment: vi.fn() }));

const sha = '40edf8dc90'.repeat(4);
const href = 'https://github.com/jlapenna/agent-lcars/actions/runs/45803031921';

function showDelivery(hasRecordedRuns: boolean) {
  render(
    <MantineProvider>
      <Deployment
        repo="jlapenna/agent-lcars"
        number={3617}
        merged
        steps={{
          Implementation: 'PR opened',
          Review: 'Optional',
          Checks: 'See checks',
          Merge: 'Complete',
        }}
        hasRecordedRuns={hasRecordedRuns}
      >
        {hasRecordedRuns ? (
          <a href={href}>Recorded workflow</a>
        ) : (
          <small>Deployment history unavailable</small>
        )}
      </Deployment>
    </MantineProvider>,
  );
}

it.each([
  'Verified',
  'Reported',
  'In progress',
  'Workflow failed',
  'Failed',
  'Inactive',
] as const)(
  'replaces the missing history message when the lookup returns %s',
  async (state) => {
    vi.mocked(inspectDeployment).mockResolvedValueOnce({ state, sha, href });
    showDelivery(false);
    expect(screen.getByText('Deployment history unavailable')).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Verify deployment' }));
    const proof = await screen.findByRole('status');
    expect(proof).toHaveTextContent(state);
    expect(within(proof).getByRole('link')).toHaveAttribute('href', href);
    expect(screen.queryByText('Deployment history unavailable')).toBeNull();
  },
);

it('preserves recorded workflow links after verification', async () => {
  vi.mocked(inspectDeployment).mockResolvedValueOnce({
    state: 'Verified',
    at: '2026-07-01T01:30:00Z',
    sha,
    href,
  });
  showDelivery(true);
  fireEvent.click(screen.getByRole('button', { name: 'Verify deployment' }));
  expect(await screen.findByRole('status')).toHaveTextContent('Verified');
  expect(
    screen.getByText('Jun 30, 2026, 6:30 PM PDT', { selector: 'time' }),
  ).toHaveAttribute('datetime', '2026-07-01T01:30:00Z');
  expect(screen.getByRole('link', { name: 'Recorded workflow' })).toBeVisible();
});

it('keeps missing history explicit after an inconclusive lookup and allows a retry', async () => {
  vi.mocked(inspectDeployment)
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce({ state: 'Verified', sha, href });
  showDelivery(false);
  fireEvent.click(screen.getByRole('button', { name: 'Verify deployment' }));
  expect(await screen.findByRole('status')).toHaveTextContent('Unavailable');
  expect(screen.getByText('Deployment history unavailable')).toBeVisible();
  const retry = screen.getByRole('button', { name: 'Check again' });
  await waitFor(() => expect(retry).toBeEnabled());
  fireEvent.click(retry);
  expect(await screen.findByText(/Console serving check passed/)).toBeVisible();
  expect(screen.queryByText('Deployment history unavailable')).toBeNull();
});
