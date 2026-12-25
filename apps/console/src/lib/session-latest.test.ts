import type {
  CliSessionDoc,
  IssueAgentSessionDoc,
  TranscriptTimelineEvent,
} from '@agent-lcars/telemetry';
import { afterEach, describe, expect, it, type Mock, vi } from 'vitest';

import { sessionLatest } from './session-latest';
import {
  getSessionTrajectoryPreview,
  resolveSessionTranscriptTarget,
} from './session-transcript';

vi.mock('./session-transcript', () => ({
  getSessionTrajectoryPreview: vi.fn(),
  resolveSessionTranscriptTarget: vi.fn(),
}));

const base = {
  agent: 'claude-code' as const,
  liveness: 'ended' as const,
  startedAt: '2026-07-10T10:00:00.000Z',
  lastActivityAt: '2026-07-10T10:05:00.000Z',
  turns: 1,
  toolCallCounts: {},
  tokens: {
    inputTokens: 0,
    outputTokens: 0,
    cacheCreationTokens: 0,
    cacheReadTokens: 0,
  },
  deliverables: { prNumbers: [], commitShas: [] },
};
const run: IssueAgentSessionDoc = {
  ...base,
  sessionId: 'agent-1',
  source: 'issue-agent',
  repo: { owner: 'jlapenna', name: 'homelab' },
};
const local: CliSessionDoc = { ...base, sessionId: 'cli-1', source: 'cli' };
const eligible = {
  status: 'eligible',
  agent: 'claude-code',
  transcriptGcsUri: 'gs://archives/a.jsonl',
  snapshotId: 'snap',
};
const preview = {
  messages: [
    { role: 'user', text: 'Fix it.', anchor: '#turn=snap.2.aaaa' },
    { role: 'assistant', text: 'Fixed.', anchor: '#turn=snap.1.bbbb' },
  ],
};
const text = (
  role: 'user' | 'assistant',
  value: string,
): TranscriptTimelineEvent =>
  ({ kind: 'text', role, text: value }) as TranscriptTimelineEvent;

afterEach(() => vi.clearAllMocks());

describe('sessionLatest', () => {
  it('reads the archive tail and keeps its turn links for a fleet run', async () => {
    (resolveSessionTranscriptTarget as Mock).mockReturnValue(eligible);
    (getSessionTrajectoryPreview as Mock).mockResolvedValue(preview);
    await expect(
      sessionLatest({
        status: 'ok',
        doc: run,
        transcript: { events: [], nextCursor: 'more' },
      }),
    ).resolves.toEqual(preview.messages);
  });

  it('points a paged local archive at the transcript, where no turn can be verified', async () => {
    (resolveSessionTranscriptTarget as Mock).mockReturnValue(eligible);
    (getSessionTrajectoryPreview as Mock).mockResolvedValue(preview);
    const latest = await sessionLatest({
      status: 'ok',
      doc: local,
      transcript: { events: [], nextCursor: 'more' },
    });
    expect(latest.map((message) => message.anchor)).toEqual([
      '#transcript',
      '#transcript',
    ]);
    await expect(
      sessionLatest({ status: 'ok', doc: local, transcript: { events: [] } }),
    ).resolves.toEqual(preview.messages);
  });

  it('takes a followed session from its live window without reading the archive', async () => {
    const latest = await sessionLatest({
      status: 'ok',
      doc: local,
      live: {
        expiresAt: '2026-07-10T11:00:00.000Z',
        truncated: false,
        events: [
          text('user', 'Go.'),
          { kind: 'tool_use' } as TranscriptTimelineEvent,
          text('assistant', '   '),
          text('assistant', 'x'.repeat(1300)),
        ],
      },
    });
    expect(latest).toHaveLength(2);
    expect(latest[0]).toEqual({
      role: 'user',
      text: 'Go.',
      anchor: '#transcript',
    });
    expect(latest[1].text).toHaveLength(1201);
    expect(resolveSessionTranscriptTarget).not.toHaveBeenCalled();
  });

  it('takes an OpenCode export from the transcript parse and never reads it again', async () => {
    (resolveSessionTranscriptTarget as Mock).mockReturnValue({
      ...eligible,
      agent: 'opencode',
    });
    const doc = { ...run, agent: 'opencode' as const };
    await expect(
      sessionLatest({
        status: 'ok',
        doc,
        transcript: { events: [], latest: preview.messages },
      }),
    ).resolves.toEqual(preview.messages);
    await expect(
      sessionLatest({
        status: 'ok',
        doc,
        transcript: { events: [], storageError: true },
      }),
    ).resolves.toEqual([]);
    expect(getSessionTrajectoryPreview).not.toHaveBeenCalled();
  });

  it('has nothing for a session without a readable archive, or when the read fails', async () => {
    (resolveSessionTranscriptTarget as Mock).mockReturnValue({
      status: 'none',
    });
    await expect(sessionLatest({ status: 'ok', doc: local })).resolves.toEqual(
      [],
    );
    (resolveSessionTranscriptTarget as Mock).mockReturnValue(eligible);
    (getSessionTrajectoryPreview as Mock).mockRejectedValue(new Error('gcs'));
    await expect(sessionLatest({ status: 'ok', doc: run })).resolves.toEqual(
      [],
    );
  });
});
