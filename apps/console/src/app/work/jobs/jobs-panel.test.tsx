import { MantineProvider } from '@mantine/core';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

import { JobsPanel } from './jobs-panel';

afterEach(() => vi.unstubAllGlobals());

it('keeps a newer registry refresh when the initial request resolves late', async () => {
  let finishInitial!: (response: Response) => void;
  const initial = new Promise<Response>((resolve) => {
    finishInitial = resolve;
  });
  const registered = (id: string) => ({
    id,
    repository: 'owner/repo',
    name: id,
    enabled: false,
    error: 'Source unavailable',
  });
  const fetch = vi
    .fn()
    .mockReturnValueOnce(initial)
    .mockResolvedValueOnce(
      new Response(
        JSON.stringify([registered('new-job'), registered('another-job')]),
      ),
    );
  vi.stubGlobal('fetch', fetch);
  render(
    <MantineProvider>
      <JobsPanel repositories={['owner/repo']} />
    </MantineProvider>,
  );
  expect(screen.getByRole('status')).toHaveTextContent(
    'Loading registered jobs',
  );
  expect(screen.queryByText('No jobs registered')).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Refresh list' }));
  await screen.findByText('2 registered');
  await act(async () => {
    finishInitial(new Response(JSON.stringify([registered('old-job')])));
  });
  expect(screen.getByText('2 registered')).toBeInTheDocument();
  expect(screen.queryByText('Old job')).not.toBeInTheDocument();
});

it('sends a signed-out browser to sign in instead of showing a grant error', async () => {
  const assign = vi.fn();
  vi.stubGlobal('location', { ...window.location, assign });
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ error: 'Sign in required' }), {
        status: 401,
      }),
    ),
  );
  render(
    <MantineProvider>
      <JobsPanel repositories={['owner/repo']} />
    </MantineProvider>,
  );
  await screen.findByText('Sign in again to manage jobs');
  expect(assign).toHaveBeenCalledWith('/login');
});

it('groups matching jobs by repository and selects the first visible job', async () => {
  const job = (id: string, repository: string) => ({
    id,
    repository,
    name: id,
    enabled: false,
    error: 'Source unavailable',
  });
  vi.stubGlobal(
    'fetch',
    vi
      .fn()
      .mockResolvedValue(
        new Response(
          JSON.stringify([
            job('sync', 'org/z'),
            job('audit', 'org/a'),
            job('check', 'org/z'),
          ]),
        ),
      ),
  );
  render(
    <MantineProvider>
      <JobsPanel repositories={['org/z', 'org/a']} />
    </MantineProvider>,
  );
  await screen.findByText('3 registered');
  const registry = within(
    screen.getByRole('region', { name: 'Registered jobs' }),
  );
  expect(
    registry.getAllByRole('heading', { level: 3 }).map((h) => h.textContent),
  ).toEqual(['org/a', 'org/z']);
  expect(
    registry.getByRole('button', { name: /Audit.*org\/a/ }),
  ).toHaveAttribute('aria-current', 'true');
  const z = within(registry.getByRole('list', { name: 'org/z' }));
  expect(z.getAllByRole('button')).toHaveLength(2);
  fireEvent.click(z.getByRole('button', { name: /Check/ }));
  fireEvent.change(screen.getByRole('searchbox'), {
    target: { value: 'org/z' },
  });
  expect(registry.queryByRole('heading', { name: 'org/a' })).toBeNull();
  expect(registry.getByRole('button', { name: /Check/ })).toHaveAttribute(
    'aria-current',
    'true',
  );
});
