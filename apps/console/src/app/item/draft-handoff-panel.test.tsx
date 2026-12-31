import { MantineProvider } from '@mantine/core';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';

import { DraftHandoffPanel } from './draft-handoff-panel';

const calls = vi.hoisted(() => ({ release: vi.fn(), refresh: vi.fn() }));
vi.mock('../work/actions', () => ({ releaseDraftItem: calls.release }));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: calls.refresh }),
}));
const delivery = {
  runId: 'work:01MARDZX8A0RAWT8HPPZ4GW7ED/r1',
  repo: 'o/r',
  number: 7,
  baseRef: 'main',
  head: 'a'.repeat(40),
  state: 'waiting' as const,
  observedAt: '2026-12-31T09:00:00.000Z',
  hold: { kind: 'draft' as const, releasePrincipal: 'user:requester' },
};

it('keeps a failed release held and retries the same explicit head', async () => {
  calls.release
    .mockResolvedValueOnce([
      { code: 'CONFLICT', message: 'The PR is still draft' },
      undefined,
    ])
    .mockResolvedValueOnce([undefined, {}]);
  render(
    <MantineProvider env="test">
      <DraftHandoffPanel id="work-id" delivery={delivery} canRelease />
    </MantineProvider>,
  );
  expect(screen.getByText('Draft held · Unlanded')).toBeVisible();
  expect(screen.getByText('Release owner · user:requester')).toBeVisible();
  const input = screen.getByRole('textbox', { name: 'Reviewed head' });
  fireEvent.change(input, { target: { value: 'invalid' } });
  expect(screen.getByRole('button', { name: 'Release draft' })).toBeDisabled();
  fireEvent.change(input, { target: { value: delivery.head } });
  fireEvent.click(screen.getByRole('button', { name: 'Release draft' }));
  expect(await screen.findByRole('alert')).toHaveTextContent(
    'The PR is still draft',
  );
  expect(input).toHaveValue(delivery.head);
  expect(calls.refresh).not.toHaveBeenCalled();
  await waitFor(() =>
    expect(screen.getByRole('button', { name: 'Release draft' })).toBeEnabled(),
  );
  fireEvent.click(screen.getByRole('button', { name: 'Release draft' }));
  await waitFor(() => expect(calls.refresh).toHaveBeenCalledOnce());
  expect(calls.release.mock.calls).toEqual([
    [{ id: 'work-id', head: delivery.head }],
    [{ id: 'work-id', head: delivery.head }],
  ]);
});
it('shows the owner and artifact without release controls to a reader', () => {
  render(
    <MantineProvider env="test">
      <DraftHandoffPanel id="work-id" delivery={delivery} canRelease={false} />
    </MantineProvider>,
  );
  expect(screen.getByRole('link', { name: 'o/r#7' })).toHaveAttribute(
    'href',
    'https://github.com/o/r/pull/7',
  );
  expect(
    screen.queryByRole('button', { name: 'Release draft' }),
  ).not.toBeInTheDocument();
});
