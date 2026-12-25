import { webcrypto } from 'node:crypto';

import type { TranscriptTimelineEvent } from '@agent-lcars/telemetry';
import { MantineProvider } from '@mantine/core';
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { transcriptLink } from '../../../lib/transcript-link';
import { PaginatedTranscriptView } from './paginated-transcript-view';

vi.mock('react-markdown', () => ({
  __esModule: true,
  default: ({ children }: { children: string }) => (
    <div data-testid="markdown-stub">{children}</div>
  ),
}));
vi.mock('remark-gfm', () => ({ __esModule: true, default: () => undefined }));

describe('PaginatedTranscriptView', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('loads subsequent pages incrementally, merges continued sidechains, and updates the panel count', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          events: [
            {
              kind: 'sidechain-group',
              continuesPrevious: true,
              events: [{ kind: 'tool_result', content: 'subagent match 2' }],
            },
            { kind: 'text', role: 'assistant', text: 'Final summary.' },
          ],
          hasMore: false,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    const initialEvents: TranscriptTimelineEvent[] = [
      { kind: 'text', role: 'user', text: 'Investigate' },
      {
        kind: 'sidechain-group',
        events: [{ kind: 'tool_use', name: 'Grep', inputJson: '{"q":"bug"}' }],
      },
    ];

    render(
      <MantineProvider>
        <PaginatedTranscriptView
          sessionId="session-42"
          initialEvents={initialEvents}
          initialNextCursor="cursor-page-2"
        />
      </MantineProvider>,
    );

    expect(screen.getByText('2+')).toBeInTheDocument();
    const button = screen.getByTestId('transcript-load-more');
    expect(button).toHaveStyle({ minHeight: '44px' });

    fireEvent.click(button);

    await waitFor(() => {
      expect(screen.getByText('Final summary.')).toBeInTheDocument();
    });

    expect(fetchMock).toHaveBeenCalledWith(
      '/api/sessions/session-42/transcript?cursor=cursor-page-2',
      expect.objectContaining({
        credentials: 'same-origin',
        cache: 'no-store',
      }),
    );
    expect(screen.getAllByTestId('transcript-sidechain-group')).toHaveLength(1);
    expect(
      screen.getByText('subagent activity (2 events)'),
    ).toBeInTheDocument();
    expect(screen.getByText('3')).toBeInTheDocument();
    expect(screen.queryByTestId('transcript-load-more')).toBeNull();
  });

  it('preserves already-loaded events and surfaces expiry warnings on HTTP 410', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          events: [],
          hasMore: false,
          warning: 'Transcript unavailable (archive retention expired).',
        }),
        { status: 410, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    render(
      <MantineProvider>
        <PaginatedTranscriptView
          sessionId="cli-1"
          initialEvents={[{ kind: 'text', role: 'user', text: 'Keep me' }]}
          initialNextCursor="cursor-2"
        />
      </MantineProvider>,
    );

    fireEvent.click(screen.getByTestId('transcript-load-more'));

    await waitFor(() => {
      expect(screen.getByTestId('transcript-warning')).toHaveTextContent(
        'retention expired',
      );
    });
    expect(screen.getByText('Keep me')).toBeInTheDocument();
    expect(screen.queryByTestId('transcript-load-more')).toBeNull();
  });

  it('preserves loaded events and offers reload action on HTTP 409 snapshot replacement', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          events: [],
          hasMore: false,
          code: 'snapshot-changed',
          warning:
            'Transcript snapshot changed since this page loaded. Reload to view the updated archive.',
        }),
        { status: 409, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    render(
      <MantineProvider>
        <PaginatedTranscriptView
          sessionId="cli-1"
          initialEvents={[
            { kind: 'text', role: 'user', text: 'Snapshot 1 event' },
          ]}
          initialNextCursor="stale-cursor"
        />
      </MantineProvider>,
    );

    fireEvent.click(screen.getByTestId('transcript-load-more'));

    await waitFor(() => {
      expect(screen.getByTestId('transcript-warning')).toHaveTextContent(
        'snapshot changed',
      );
    });
    expect(screen.getByText('Snapshot 1 event')).toBeInTheDocument();
    expect(screen.queryByTestId('transcript-load-more')).toBeNull();
    const reloadButton = screen.getByTestId('transcript-reload');
    expect(reloadButton).toHaveStyle({ minHeight: '44px' });
  });

  it('retains loaded events and allows retrying after a transient 503 storage error', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            error: 'Transcript storage unavailable',
            warning:
              'Failed to load more transcript events from storage. Try again.',
          }),
          { status: 503 },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            events: [{ kind: 'text', role: 'assistant', text: 'Recovered!' }],
            hasMore: false,
          }),
          { status: 200 },
        ),
      );

    render(
      <MantineProvider>
        <PaginatedTranscriptView
          sessionId="session-retry"
          initialEvents={[{ kind: 'text', role: 'user', text: 'Page 1 turn' }]}
          initialNextCursor="cursor-retry"
        />
      </MantineProvider>,
    );

    fireEvent.click(screen.getByTestId('transcript-load-more'));
    await waitFor(() => {
      expect(screen.getByTestId('transcript-warning')).toHaveTextContent(
        'Failed to load more transcript events from storage. Try again.',
      );
    });
    expect(screen.getByText('Page 1 turn')).toBeInTheDocument();
    expect(screen.getByTestId('transcript-load-more')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('transcript-load-more'));
    await waitFor(() => {
      expect(screen.getByText('Recovered!')).toBeInTheDocument();
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(screen.queryByTestId('transcript-warning')).toBeNull();
  });
});

describe('complete archive reads', () => {
  beforeEach(() => {
    vi.stubGlobal('crypto', webcrypto);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });
  const text = (value: string) => ({
    kind: 'text' as const,
    role: 'user' as const,
    text: value,
  });
  const mount = (next?: string) =>
    render(
      <MantineProvider>
        <PaginatedTranscriptView
          sessionId="s"
          snapshotId="snap"
          initialEvents={[text('First')]}
          initialNextCursor={next}
        />
      </MantineProvider>,
    );
  afterEach(() => {
    vi.restoreAllMocks();
    window.history.replaceState(null, '', '/');
  });

  it('searches across empty pages and retains the original query', async () => {
    const fetch = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        Response.json({ events: [], hasMore: true, nextCursor: 'last' }),
      )
      .mockResolvedValueOnce(
        Response.json({ events: [text('Last')], hasMore: false }),
      );
    mount('second');
    const search = screen.getByLabelText('Search loaded events');
    fireEvent.change(search, { target: { value: 'Last' } });
    expect(screen.getByText('0 matching events')).toBeVisible();
    fireEvent.click(screen.getByText('Search full archive'));
    expect(await screen.findByText('Last')).toBeVisible();
    expect(screen.getByText('1 matching events')).toBeVisible();
    expect(fetch.mock.calls.map((c) => c[0])).toEqual([
      '/api/sessions/s/transcript?cursor=second',
      '/api/sessions/s/transcript?cursor=last',
    ]);
    expect(screen.queryByTestId('transcript-load-more')).toBeNull();
    expect(search).toHaveFocus();
  });

  it('lets a new search supersede a pending Inbox link even if the last page arrives late', async () => {
    const last = text('Last');
    window.history.replaceState(
      null,
      '',
      await transcriptLink('snap', 1, last),
    );
    const pending = Promise.withResolvers<Response>();
    const fetch = vi
      .spyOn(globalThis, 'fetch')
      .mockReturnValueOnce(pending.promise);
    mount('next');
    const search = screen.getByLabelText('Search loaded events');
    search.focus();
    fireEvent.change(search, { target: { value: 'First' } });
    expect(fetch.mock.calls[0][1]?.signal?.aborted).toBe(true);
    expect(window.location.hash).toBe('');
    await act(async () =>
      pending.resolve(Response.json({ events: [last], hasMore: false })),
    );
    expect(screen.getByText('1 matching events')).toBeVisible();
    expect(screen.queryByText(/Linked message/)).toBeNull();
    expect(search).toHaveFocus();
    expect(screen.getByText('Search full archive')).toBeEnabled();
  });

  it('cancels an export and ignores a late last page', async () => {
    let finish!: (response: Response) => void;
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    mount('next');
    fireEvent.click(screen.getByText('Export full ATIF'));
    fireEvent.click(screen.getByText('Cancel'));
    expect(fetch.mock.calls[0][1]?.signal?.aborted).toBe(true);
    await act(async () =>
      finish(Response.json({ events: [text('Late')], hasMore: false })),
    );
    expect(screen.queryByText('Late')).toBeNull();
    expect(screen.getByText('Export full ATIF')).toBeEnabled();
  });

  it('stops on a repeated cursor without publishing partial progress', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      Response.json({
        events: [text('Uncommitted')],
        hasMore: true,
        nextCursor: 'next',
      }),
    );
    mount('next');
    fireEvent.change(screen.getByLabelText('Search loaded events'), {
      target: { value: 'Missing' },
    });
    fireEvent.click(screen.getByText('Export full ATIF'));
    expect(await screen.findByText(/cursor did not advance/)).toBeVisible();
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(screen.queryByText('Uncommitted')).toBeNull();
    expect(screen.getByText('Export loaded ATIF')).toBeVisible();
  });

  it('keeps skipped records partial even after reading to the end', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      Response.json({
        events: [text('Last')],
        hasMore: false,
        warning: 'Skipped a record.',
      }),
    );
    mount('next');
    fireEvent.click(screen.getByText('Export full ATIF'));
    expect(await screen.findByText(/Full export unavailable/)).toBeVisible();
    expect(screen.getByText('Export loaded ATIF')).toBeVisible();
    expect(screen.getByText('Skipped a record.')).toBeVisible();
  });

  it('focuses the right repeated message across a page boundary, ignoring nested messages', async () => {
    const item = text('Again'.repeat(500));
    const hash = await transcriptLink('snap', 2, item);
    window.history.replaceState(null, '', hash);
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      Response.json({
        index: 3,
        events: [
          text('Earlier'),
          text('Neighbor'),
          text('Previous'),
          item,
          { kind: 'sidechain-group', events: [item] },
          item,
        ],
      }),
    );
    mount('next');
    expect(
      await screen.findByText('Linked message · Recent context'),
    ).toBeVisible();
    expect(document.activeElement).toHaveTextContent('Again');
    await waitFor(() =>
      expect(document.activeElement).toHaveAttribute('aria-current', 'true'),
    );
    expect(fetch).toHaveBeenCalledExactlyOnceWith(
      '/api/sessions/s/transcript?view=turn-context&snapshot=snap&fromEnd=2',
      expect.objectContaining({ cache: 'no-store' }),
    );
    expect(screen.queryByText('Earlier')).toBeNull();
    expect(screen.queryByText('Load more transcript')).toBeNull();
    const focused = document.activeElement;
    expect(focused?.querySelector('details')).toHaveAttribute('open');
    fireEvent.click(screen.getByText('Show more context'));
    expect(document.activeElement).toBe(focused);
    expect(focused?.querySelector('details')).toHaveAttribute('open');
    expect(screen.getByText('Earlier')).toBeVisible();
    fireEvent.click(screen.getByText('Show full timeline'));
    expect(screen.getByText('Load more transcript')).toBeVisible();
    expect(screen.getByText('First')).toBeVisible();
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(window.location.hash).toBe('');
    expect(screen.queryByText(/Linked message/)).toBeNull();
  });

  it('checks the message digest before focusing even when the snapshot matches', async () => {
    window.history.replaceState(
      null,
      '',
      await transcriptLink('snap', 1, text('Expected')),
    );
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      Response.json({ index: 0, events: [text('Replacement')] }),
    );
    mount('next');
    expect(await screen.findByText(/message is unavailable/)).toBeVisible();
    expect(screen.queryByText('Replacement')).toBeNull();
    expect(screen.getByText('First')).toBeVisible();
  });

  it('does not fetch a replacement archive or guess a changed message', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch');
    window.history.replaceState(
      null,
      '',
      await transcriptLink('old', 1, text('First')),
    );
    const first = mount('next');
    expect(await screen.findByText(/message is unavailable/)).toBeVisible();
    expect(fetch).not.toHaveBeenCalled();
    first.unmount();
    window.history.replaceState(
      null,
      '',
      await transcriptLink('snap', 1, text('Other')),
    );
    mount();
    expect(await screen.findByText(/message is unavailable/)).toBeVisible();
    expect(screen.queryByText(/Linked message/)).toBeNull();
  });
});
