import type { IssueAgentSessionDoc } from '@agent-lcars/telemetry';
import { MantineProvider } from '@mantine/core';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../work/actions', () => ({
  createItem: vi.fn(),
  createItemWithEvidence: vi.fn(),
}));

import { ArchivedSessionTranscript } from './page';

function agentDoc(
  overrides: Partial<IssueAgentSessionDoc> = {},
): IssueAgentSessionDoc {
  return {
    sessionId: 'agent-1',
    source: 'issue-agent',
    agent: 'claude-code',
    repo: { owner: 'supersprinklesracing', name: 'sprinkles' },
    liveness: 'ended',
    startedAt: '2026-07-19T10:00:00.000Z',
    lastActivityAt: '2026-07-19T10:05:00.000Z',
    turns: 6,
    toolCallCounts: {},
    tokens: {
      inputTokens: 1000,
      outputTokens: 400,
      cacheCreationTokens: 0,
      cacheReadTokens: 0,
    },
    deliverables: { prNumbers: [], commitShas: [] },
    ...overrides,
  };
}

function renderWithProvider(ui: ReactElement) {
  return render(<MantineProvider>{ui}</MantineProvider>);
}

describe('ArchivedSessionTranscript', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('renders nothing when the doc has no transcriptGcsUri', () => {
    renderWithProvider(<ArchivedSessionTranscript doc={agentDoc()} />);
    expect(screen.queryByTestId('transcript-timeline')).toBeNull();
    expect(screen.queryByTestId('session-archive-note')).toBeNull();
  });

  it('renders nothing for a claude-code doc whose transcript has not loaded', () => {
    renderWithProvider(
      <ArchivedSessionTranscript
        doc={agentDoc({
          agent: 'claude-code',
          transcriptGcsUri: 'gs://bucket/runs/1/session.jsonl',
          renderable: true,
        })}
      />,
    );
    expect(screen.queryByTestId('transcript-timeline')).toBeNull();
    expect(screen.queryByTestId('session-archive-note')).toBeNull();
  });

  it('renders the transcript timeline for a claude-code doc with a loaded transcript', () => {
    renderWithProvider(
      <ArchivedSessionTranscript
        doc={agentDoc({
          agent: 'claude-code',
          transcriptGcsUri: 'gs://bucket/runs/1/session.jsonl',
          renderable: true,
        })}
        transcript={{ events: [] }}
      />,
    );

    expect(screen.getByText('Transcript')).toBeInTheDocument();
    expect(screen.getByTestId('transcript-timeline')).toBeInTheDocument();
    expect(screen.queryByTestId('session-archive-note')).toBeNull();
    expect(screen.queryByTestId('transcript-load-more')).toBeNull();
  });

  it('recovers a failed first page when refreshing the same snapshot', () => {
    const doc = agentDoc({
      transcriptGcsUri: 'gs://bucket/transcript',
      renderable: true,
    });
    const { rerender } = renderWithProvider(
      <ArchivedSessionTranscript
        doc={doc}
        transcript={{
          snapshotId: 'one',
          events: [],
          storageError: true,
          warning: 'Unavailable',
        }}
      />,
    );
    expect(screen.getByText('Unavailable')).toBeVisible();
    rerender(
      <MantineProvider>
        <ArchivedSessionTranscript
          doc={doc}
          transcript={{
            snapshotId: 'one',
            events: [{ kind: 'text', role: 'user', text: 'Recovered' }],
          }}
        />
      </MantineProvider>,
    );
    expect(screen.queryByText('Unavailable')).toBeNull();
    expect(screen.getByText('Recovered')).toBeVisible();
  });

  it('renders the incremental paginated view with N+ count when nextCursor is present', () => {
    renderWithProvider(
      <ArchivedSessionTranscript
        doc={agentDoc({
          agent: 'claude-code',
          transcriptGcsUri: 'gs://bucket/runs/1/session.jsonl',
          renderable: true,
        })}
        transcript={{
          events: [{ kind: 'text', role: 'user', text: 'First page' }],
          nextCursor: 'cursor-next',
          hasMore: true,
        }}
      />,
    );

    expect(screen.getByText('1+')).toBeInTheDocument();
    expect(screen.getByTestId('transcript-load-more')).toBeInTheDocument();
  });

  it('says that the transcript was deleted', () => {
    renderWithProvider(
      <ArchivedSessionTranscript
        doc={agentDoc({ transcriptArchive: { status: 'deleted' } })}
      />,
    );
    expect(screen.getByTestId('archived-transcript-state')).toHaveTextContent(
      'The transcript was deleted.',
    );
  });

  it('remounts PaginatedTranscriptView when Console Refresh delivers a replacement snapshotId', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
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

    const doc = agentDoc({
      agent: 'claude-code',
      transcriptGcsUri: 'gs://cli/claude/snap-1.jsonl',
      renderable: true,
    });

    const { rerender } = render(
      <MantineProvider>
        <ArchivedSessionTranscript
          doc={doc}
          transcript={{
            events: [{ kind: 'text', role: 'user', text: 'Snapshot 1 page 1' }],
            snapshotId: 'snap-1',
            nextCursor: 'cursor-snap-1',
            hasMore: true,
          }}
        />
      </MantineProvider>,
    );

    fireEvent.click(screen.getByTestId('transcript-load-more'));
    await waitFor(() => {
      expect(screen.getByTestId('transcript-reload')).toBeInTheDocument();
    });
    expect(screen.queryByTestId('transcript-load-more')).toBeNull();

    // Simulate Next.js router Refresh re-rendering the same session with a
    // newly captured multi-page snapshot (`snap-2`).
    rerender(
      <MantineProvider>
        <ArchivedSessionTranscript
          doc={{
            ...doc,
            transcriptGcsUri: 'gs://cli/claude/snap-2.jsonl',
          }}
          transcript={{
            events: [{ kind: 'text', role: 'user', text: 'Snapshot 2 page 1' }],
            snapshotId: 'snap-2',
            nextCursor: 'cursor-snap-2',
            hasMore: true,
          }}
        />
      </MantineProvider>,
    );

    expect(screen.getByText('Snapshot 2 page 1')).toBeInTheDocument();
    expect(screen.queryByText('Snapshot 1 page 1')).toBeNull();
    expect(screen.queryByTestId('transcript-reload')).toBeNull();
    expect(screen.queryByTestId('transcript-warning')).toBeNull();
    expect(screen.getByTestId('transcript-load-more')).toBeInTheDocument();
  });

  it('renders a muted archive note for an unsupported agent', () => {
    renderWithProvider(
      <ArchivedSessionTranscript
        doc={agentDoc({
          agent: 'opencode',
          transcriptGcsUri:
            'gs://supersprinklesracing-agent-session-transcripts/runs/999/opencode/',
          renderable: false,
        })}
      />,
    );

    expect(screen.getByTestId('session-archive-note')).toBeInTheDocument();
    expect(
      screen.getByText(
        'Session archive stored (opencode format) — not yet renderable',
      ),
    ).toBeInTheDocument();
    expect(screen.getByTestId('session-archive-uri')).toHaveTextContent(
      'gs://supersprinklesracing-agent-session-transcripts/runs/999/opencode/',
    );
    expect(screen.queryByTestId('transcript-timeline')).toBeNull();
  });

  it('reads doc.renderable rather than re-deriving it from agent (#645 Bug 3)', () => {
    renderWithProvider(
      <ArchivedSessionTranscript
        doc={agentDoc({
          agent: 'codex',
          renderable: true,
          transcriptGcsUri: 'gs://bucket/runs/1/codex/session.jsonl',
        })}
        transcript={{ events: [] }}
      />,
    );

    expect(screen.getByTestId('transcript-timeline')).toBeInTheDocument();
    expect(screen.queryByTestId('session-archive-note')).toBeNull();
  });

  it('renders the archive note when doc.renderable is explicitly false, even for claude-code', () => {
    renderWithProvider(
      <ArchivedSessionTranscript
        doc={agentDoc({
          agent: 'claude-code',
          renderable: false,
          transcriptGcsUri: 'gs://bucket/runs/1/session.jsonl',
        })}
        transcript={{ events: [] }}
      />,
    );

    expect(screen.getByTestId('session-archive-note')).toBeInTheDocument();
    expect(screen.queryByTestId('transcript-timeline')).toBeNull();
  });

  it('keeps an explicitly archive-only Codex doc archive-only', () => {
    renderWithProvider(
      <ArchivedSessionTranscript
        doc={agentDoc({
          agent: 'codex',
          transcriptGcsUri: 'gs://bucket/runs/1/codex/',
          renderable: false,
        })}
        transcript={{ events: [] }}
      />,
    );

    expect(screen.getByTestId('session-archive-note')).toBeInTheDocument();
    expect(screen.queryByTestId('transcript-timeline')).toBeNull();
  });
});

describe('CLI archive detail rendering', () => {
  const cli = (
    overrides: Partial<import('@agent-lcars/telemetry').CliSessionDoc> = {},
  ): import('@agent-lcars/telemetry').CliSessionDoc => ({
    ...agentDoc(),
    source: 'cli',
    ...overrides,
  });
  it('shows that default CLI transcript archival is not enabled', () => {
    renderWithProvider(<ArchivedSessionTranscript doc={cli()} />);
    expect(screen.getByTestId('cli-transcript-state')).toHaveTextContent(
      'not enabled',
    );
  });
  it('preserves historical too-large state wording without claiming an active 5 MiB limit', () => {
    renderWithProvider(
      <ArchivedSessionTranscript
        doc={cli({ cliTranscriptArchive: { status: 'too-large' } })}
      />,
    );
    expect(screen.getByTestId('cli-transcript-state')).toHaveTextContent(
      'historical archive size limit',
    );
  });
  it('renders consented CLI transcript events through the existing safe timeline', () => {
    renderWithProvider(
      <ArchivedSessionTranscript
        doc={cli({
          transcriptGcsUri: 'gs://cli-archives/cli/a.jsonl',
          renderable: true,
          cliTranscriptArchive: {
            status: 'available',
            expiresAt: '2099-01-01T00:00:00Z',
          },
        })}
        transcript={{
          events: [
            {
              kind: 'text',
              role: 'user',
              timestamp: '2026-10-09T10:00:00Z',
              text: '<script>alert(1)</script>',
            },
          ],
        }}
      />,
    );
    expect(screen.getByTestId('transcript-timeline')).toBeInTheDocument();
    expect(document.querySelector('script')).toBeNull();
  });
  it('shows a missing-storage warning instead of losing the CLI detail', () => {
    renderWithProvider(
      <ArchivedSessionTranscript
        doc={cli({
          transcriptGcsUri: 'gs://cli-archives/cli/a.jsonl',
          renderable: true,
          cliTranscriptArchive: {
            status: 'available',
            expiresAt: '2099-01-01T00:00:00Z',
          },
        })}
        transcript={{
          events: [],
          warning: 'Transcript unavailable (failed to fetch from storage).',
        }}
      />,
    );
    expect(
      screen.getByText(
        'Transcript unavailable (failed to fetch from storage).',
      ),
    ).toBeInTheDocument();
  });
});
