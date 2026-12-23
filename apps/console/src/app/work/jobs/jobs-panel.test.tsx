import { MantineProvider } from '@mantine/core';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

import { JobsPanel } from './jobs-panel';

const getItem = vi.hoisted(() => vi.fn());
vi.mock('../actions', () => ({ getItem }));
vi.mock('@/components/artifact-list', () => ({ ArtifactList: () => null }));

afterEach(() => {
  vi.unstubAllGlobals();
  getItem.mockReset();
});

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

const workId = '01J5Z3K9QX8F0N2B4V6C8D1E3G';
const runId = `work:${workId}/r1`;
async function openLatest(overrides: Record<string, unknown> = {}) {
  const job = {
    id: 'job',
    repository: 'org/widgets',
    name: 'daily-audit',
    enabled: true,
    latest: 'occurrence',
  };
  const occurrence = {
    id: job.latest,
    jobId: job.id,
    workId,
    trigger: 'schedule',
    createdAt: '2026-12-21T01:00:00Z',
    profile: { name: 'repository' },
    skipped: false,
    ...overrides,
  };
  vi.stubGlobal(
    'fetch',
    vi.fn(async (path: string) =>
      Response.json(
        path.endsWith('/occurrences/occurrence') ? occurrence : [job],
      ),
    ),
  );
  render(
    <MantineProvider>
      <JobsPanel repositories={[job.repository]} />
    </MantineProvider>,
  );
  const latest = await screen.findByRole('button', { name: 'Latest run' });
  expect(getItem).not.toHaveBeenCalled();
  fireEvent.click(latest);
  return within(await screen.findByRole('region', { name: 'Timeline' }));
}

it('shows the scheduled trigger, work report and job outcome with links to the exact round', async () => {
  getItem.mockResolvedValue([
    null,
    {
      id: workId,
      state: 'done',
      runs: [
        {
          runId,
          result: {
            ok: true,
            summary: 'report',
            message: 'All backups passed.',
          },
        },
      ],
      timeline: [
        { runId, at: '2026-12-21T01:00:01Z', label: 'Run requested' },
        { runId, at: '2026-12-21T01:04:00Z', label: 'Run succeeded' },
      ],
    },
  ]);
  const timeline = await openLatest({
    reconciledAt: '2026-12-21T01:05:00Z',
    successful: true,
    workflowId: '01J5Z3K9QX8F0N2B4V6C8D1E3H',
  });
  expect(
    screen.getByRole('link', { name: 'Open remediation workflow' }),
  ).toHaveAttribute('href', '/work/workflows?id=01J5Z3K9QX8F0N2B4V6C8D1E3H');
  expect(await timeline.findByText('All backups passed.')).toBeVisible();
  expect(timeline.getByText('The schedule triggered this run')).toBeVisible();
  expect(timeline.queryByText('Work was requested')).toBeNull();
  expect(timeline.getByText('The job completed successfully')).toBeVisible();
  expect(getItem).toHaveBeenCalledWith({ id: workId, timeline: 'full' });
  expect(
    timeline.getByRole('link', { name: 'Read full report' }),
  ).toHaveAttribute(
    'href',
    `/work/${workId}#output-${encodeURIComponent(runId)}`,
  );
  fireEvent.click(timeline.getByText('Event log · 4 events'));
  expect(timeline.getAllByRole('link', { name: 'Run 1' })[0]).toHaveAttribute(
    'href',
    `/work/${workId}#run-${encodeURIComponent(runId)}`,
  );
});

it('explains a skipped manual run without looking up nonexistent Work', async () => {
  const timeline = await openLatest({ trigger: 'manual', skipped: true });
  expect(timeline.getByText('A manual run was skipped')).toBeVisible();
  expect(timeline.getByText('Another run was already active.')).toBeVisible();
  expect(screen.queryByRole('link', { name: /Open Work/ })).toBeNull();
  expect(getItem).not.toHaveBeenCalled();
});

it('keeps the job facts when Work is unavailable and refreshes the timeline', async () => {
  getItem
    .mockResolvedValueOnce([{ code: 'FORBIDDEN' }, undefined])
    .mockResolvedValueOnce([
      null,
      {
        id: workId,
        state: 'parked',
        runs: [
          {
            runId,
            result: { ok: true, summary: 'park', message: 'Which region?' },
          },
        ],
        timeline: [
          { at: '2026-12-21T01:02:01Z', runId, label: 'Waiting for a reply' },
        ],
      },
    ]);
  const timeline = await openLatest({
    trigger: 'manual',
    fallbackOf: 'prior',
    fallbackProfiles: ['primary'],
  });
  expect(await screen.findByText(/Work history is unavailable/)).toBeVisible();
  expect(timeline.queryByText('A manual run was requested')).toBeNull();
  expect(
    within(timeline.getByRole('list', { name: 'Work milestones' })).getByText(
      /manual run retried with repository after primary/,
    ),
  ).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: 'Refresh run' }));
  expect(await screen.findByText('Waiting for a decision')).toBeVisible();
  expect(screen.getByText('Which region?')).toBeVisible();
  expect(screen.queryByText(/Work history is unavailable/)).toBeNull();
});

it('keeps an unsuccessful job separate from an individual successful attempt', async () => {
  getItem.mockResolvedValue([
    null,
    {
      id: workId,
      state: 'done',
      runs: [{ runId, result: { ok: true } }],
      timeline: [
        { runId, at: '2026-12-21T01:00:00Z', label: 'Run requested' },
        { runId, at: '2026-12-21T01:01:00Z', label: 'Run succeeded' },
      ],
    },
  ]);
  const timeline = await openLatest({
    trigger: 'manual',
    reconciledAt: '2026-12-21T01:05:00Z',
    successful: false,
  });
  const story = within(timeline.getByRole('list', { name: 'Work milestones' }));
  expect(
    await story.findByText('The agent finished this attempt'),
  ).toBeVisible();
  expect(
    story
      .getAllByRole('listitem')
      .map((step) => step.querySelector('strong')?.textContent),
  ).toEqual([
    'A manual run was requested',
    'The agent finished this attempt',
    'The job finished unsuccessfully',
  ]);
});
