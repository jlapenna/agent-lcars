import { MantineProvider } from '@mantine/core';
import { render, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ search: vi.fn(), find: vi.fn() }));
vi.mock('../../lib/transcript-search', () => ({
  searchTranscripts: mocks.find,
}));
vi.mock('../../lib/console-views', () => ({
  ConsoleViewError: class extends Error {},
  transcriptSearchView: mocks.search,
}));

import { ConsoleViewError } from '../../lib/console-views';
import { TranscriptMatches } from './transcript-matches';

const session = (sessionId: string, source: string) => ({
  sessionId,
  title: `Title ${sessionId}`,
  lastActivityAt: '2027-01-01T10:00:00.000Z',
  agent: 'codex',
  source,
  repo: { owner: 'o', name: 'r' },
  passages: [
    {
      kind: 'error',
      tool: 'Bash',
      at: '2027-01-01T10:00:00Z',
      subagent: false,
      excerpt: 'no space left',
    },
  ],
});
const show = async (
  find: string,
  query: Partial<Parameters<typeof TranscriptMatches>[0]['query']> = {},
) =>
  render(
    <MantineProvider>
      {await TranscriptMatches({ find, query: { days: 14, ...query } })}
    </MantineProvider>,
  );

beforeEach(() => {
  mocks.search.mockReset();
  mocks.find.mockReset();
});

describe('TranscriptMatches', () => {
  it('links each session and shows what matched', async () => {
    mocks.search.mockResolvedValue({
      data: { sessions: [session('a', 'cli'), session('b', 'issue-agent')] },
    });
    await show('space', { source: 'cli' });
    const panel = within(screen.getByTestId('transcript-matches'));
    expect(panel.getAllByRole('link').map((link) => link.textContent)).toEqual([
      'Title a',
    ]);
    expect(panel.getByRole('link').getAttribute('href')).toBe('/sessions/a');
    expect(panel.getByText('Error · Bash')).toBeTruthy();
    expect(panel.getByText(/no space left/u)).toBeTruthy();
  });

  it("searches with the page's filters, and the index once", async () => {
    mocks.find.mockResolvedValue([]);
    mocks.search.mockImplementation(async (input, find) => {
      await find(input);
      return { data: { sessions: [] } };
    });
    const query = {
      days: 1 / 24,
      repo: { owner: 'o', name: 'r' },
      source: 'issue-agent' as const,
    };
    await show('again', query);
    await show('again', query);
    expect(mocks.find.mock.calls).toEqual([
      [{ q: 'again', days: 1, limit: 10, repo: 'o/r', host: 'runner' }],
    ]);
    // Deleted sessions are left out by the view, so it runs every time.
    expect(mocks.search).toHaveBeenCalledTimes(2);
  });

  it('says when the index cannot be read, and tries again', async () => {
    mocks.search.mockRejectedValueOnce(
      new ConsoleViewError('SERVICE_UNAVAILABLE', 'x'),
    );
    await show('down');
    expect(screen.getByTestId('transcript-matches')).toBeTruthy();
    mocks.search.mockResolvedValue({ data: { sessions: [] } });
    await show('down');
    expect(mocks.search).toHaveBeenCalledTimes(2);
  });
});
