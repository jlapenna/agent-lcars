import type {
  CliSessionDoc,
  IssueAgentSessionDoc,
} from '@agent-lcars/telemetry';
import {
  fetchSessionTranscript,
  getSessionDoc,
  MAX_RUNNER_TRANSCRIPT_LINE_BYTES,
  MAX_TRANSCRIPT_SINGLE_LINE_BYTES,
} from '@agent-lcars/telemetry/server';
import { afterEach, describe, expect, it, type Mock, vi } from 'vitest';

import { getSessionDetail } from './session-detail';
import { getSessionTranscript } from './session-transcript';

vi.mock('@agent-lcars/telemetry/server', async () => {
  const actual = await vi.importActual<
    typeof import('@agent-lcars/telemetry/server')
  >('@agent-lcars/telemetry/server');
  return {
    ...actual,
    getAgentTelemetryReaderFirestore: vi.fn(),
    getSessionDoc: vi.fn(),
    getAgentSessionTranscriptsBucketName: () => 'archives',
    fetchSessionTranscript: vi.fn(),
  };
});

vi.mock('./session-transcript', async () => {
  const actual = await vi.importActual<typeof import('./session-transcript')>(
    './session-transcript',
  );
  return {
    ...actual,
    getSessionTranscript: vi.fn(),
  };
});

function cliDoc(overrides: Partial<CliSessionDoc> = {}): CliSessionDoc {
  return {
    sessionId: 'cli-1',
    source: 'cli',
    agent: 'claude-code',
    liveness: 'ended',
    startedAt: '2026-07-10T10:00:00.000Z',
    lastActivityAt: '2026-07-10T10:05:00.000Z',
    turns: 3,
    toolCallCounts: {},
    tokens: {
      inputTokens: 100,
      outputTokens: 50,
      cacheCreationTokens: 0,
      cacheReadTokens: 0,
    },
    deliverables: { prNumbers: [], commitShas: [] },
    ...overrides,
  };
}

function agentDoc(
  overrides: Partial<IssueAgentSessionDoc> = {},
): IssueAgentSessionDoc {
  return {
    sessionId: 'agent-1',
    source: 'issue-agent',
    agent: 'claude-code',
    repo: { owner: 'supersprinklesracing', name: 'sprinkles' },
    liveness: 'ended',
    startedAt: '2026-07-10T10:00:00.000Z',
    lastActivityAt: '2026-07-10T10:05:00.000Z',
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

describe('getSessionDetail', () => {
  afterEach(() => vi.resetAllMocks());

  it('reads a bounded live window and rechecks consent after fetching', async () => {
    const live = {
      publisher: 'p',
      revision: 'a'.repeat(36),
      agent: 'claude-code',
      host: 'host',
      repo: 'owner/repo',
      truncated: false,
      expiresAt: new Date(Date.now() + 60000).toISOString(),
    };
    const doc = cliDoc({
      host: 'host',
      repo: { owner: 'owner', name: 'repo' },
      cliTranscriptArchive: { status: 'pending', live },
    });
    vi.mocked(getSessionDoc).mockResolvedValue(doc);
    vi.mocked(fetchSessionTranscript).mockResolvedValue(
      '{"type":"user","message":{"role":"user","content":"shared"}}\n'.repeat(
        251,
      ),
    );
    const result = await getSessionDetail('cli-1');
    expect(result).toMatchObject({
      status: 'ok',
      live: { truncated: true, events: expect.any(Array) },
    });
    if (result.status !== 'ok') throw new Error('missing session');
    expect(result.live?.events).toHaveLength(250);
    expect(fetchSessionTranscript).toHaveBeenCalledWith(
      'gs://archives/cli-consented-v1/claude-code/cli-1/live-' +
        live.revision +
        '.jsonl',
      524288,
    );
    vi.mocked(getSessionDoc)
      .mockResolvedValueOnce(doc)
      .mockResolvedValueOnce(cliDoc());
    expect(await getSessionDetail('cli-1')).not.toHaveProperty('live');
    vi.mocked(fetchSessionTranscript).mockClear();
    for (const change of [
      { host: 'elsewhere' },
      { repo: 'other/repo' },
      { revision: '../unexpected' },
      { expiresAt: '2000-01-01' },
    ]) {
      vi.mocked(getSessionDoc).mockResolvedValue({
        ...doc,
        cliTranscriptArchive: {
          status: 'pending',
          live: { ...live, ...change },
        },
      });
      expect(await getSessionDetail('cli-1')).not.toHaveProperty('live');
    }
    expect(fetchSessionTranscript).not.toHaveBeenCalled();
  });
  it('returns not-found when the doc does not exist', async () => {
    (getSessionDoc as Mock).mockResolvedValue(undefined);

    const result = await getSessionDetail('missing');

    expect(result).toEqual({ status: 'not-found' });
  });

  it('returns error with a warning when the store throws', async () => {
    (getSessionDoc as Mock).mockRejectedValue(new Error('boom'));

    const result = await getSessionDetail('any');

    expect(result.status).toBe('error');
    expect(result).toHaveProperty('warning');
  });

  it('returns the doc with no transcript for a CLI session', async () => {
    (getSessionDoc as Mock).mockResolvedValue(cliDoc());

    const result = await getSessionDetail('cli-1');

    expect(result.status).toBe('ok');
    expect(result).not.toHaveProperty('transcript');
    expect(getSessionTranscript).not.toHaveBeenCalled();
  });

  it('returns the doc with no transcript for an issue-agent session missing a transcriptGcsUri', async () => {
    (getSessionDoc as Mock).mockResolvedValue(
      agentDoc({ transcriptGcsUri: undefined }),
    );

    const result = await getSessionDetail('agent-1');

    expect(result.status).toBe('ok');
    expect(result).not.toHaveProperty('transcript');
    expect(getSessionTranscript).not.toHaveBeenCalled();
  });

  it('fetches and attaches the transcript for a claude-code issue-agent session that has one', async () => {
    (getSessionDoc as Mock).mockResolvedValue(
      agentDoc({
        agent: 'claude-code',
        transcriptGcsUri: 'gs://bucket/runs/1/a.jsonl',
        renderable: true,
      }),
    );
    (getSessionTranscript as Mock).mockResolvedValue({ events: [] });

    const result = await getSessionDetail('agent-1');

    expect(getSessionTranscript).toHaveBeenCalledWith(
      'gs://bucket/runs/1/a.jsonl',
      'claude-code',
      {
        snapshotId: expect.any(String),
        maxSingleLineBytes: MAX_RUNNER_TRANSCRIPT_LINE_BYTES,
        latest: true,
      },
    );
    expect(result.status).toBe('ok');
    expect(result).toMatchObject({ transcript: { events: [] } });
  });

  it('reads doc.renderable rather than re-deriving it from agent (#645 Bug 3)', async () => {
    (getSessionDoc as Mock).mockResolvedValue(
      agentDoc({
        agent: 'codex',
        renderable: true,
        transcriptGcsUri: 'gs://bucket/runs/1/codex/a.jsonl',
      }),
    );
    (getSessionTranscript as Mock).mockResolvedValue({ events: [] });

    const result = await getSessionDetail('agent-1');

    expect(getSessionTranscript).toHaveBeenCalledWith(
      'gs://bucket/runs/1/codex/a.jsonl',
      'codex',
      {
        snapshotId: expect.any(String),
        maxSingleLineBytes: MAX_RUNNER_TRANSCRIPT_LINE_BYTES,
        latest: true,
      },
    );
    expect(result.status).toBe('ok');
    expect(result).toMatchObject({ transcript: { events: [] } });
  });

  it('renders an existing OpenCode full export despite the older metadata-only flag', async () => {
    const doc = agentDoc({
      agent: 'opencode',
      renderable: false,
      transcriptGcsUri: 'gs://bucket/ses.jsonl',
      resumeGcsUri: 'gs://bucket/ses.export.json',
    });
    (getSessionDoc as Mock).mockResolvedValue(doc);
    (getSessionTranscript as Mock).mockResolvedValue({
      events: [],
      warning: 'Transcript unavailable',
    });
    expect(await getSessionDetail('agent-1')).toMatchObject({
      status: 'ok',
      doc,
      transcript: { warning: 'Transcript unavailable' },
    });
    expect(getSessionTranscript).toHaveBeenCalledWith(
      'gs://bucket/ses.export.json',
      'opencode',
      {
        snapshotId: expect.any(String),
        maxSingleLineBytes: MAX_RUNNER_TRANSCRIPT_LINE_BYTES,
        latest: true,
      },
    );
    expect(doc.renderable).toBe(false);
  });

  it('does not fetch a transcript when doc.renderable is explicitly false, even for claude-code', async () => {
    (getSessionDoc as Mock).mockResolvedValue(
      agentDoc({
        agent: 'claude-code',
        renderable: false,
        transcriptGcsUri: 'gs://bucket/runs/1/a.jsonl',
      }),
    );

    const result = await getSessionDetail('agent-1');

    expect(getSessionTranscript).not.toHaveBeenCalled();
    expect(result.status).toBe('ok');
    expect(result).not.toHaveProperty('transcript');
  });

  it('does not fetch a transcript for a non-claude-code agent even when transcriptGcsUri is set (#3123 phase 2)', async () => {
    (getSessionDoc as Mock).mockResolvedValue(
      agentDoc({
        agent: 'opencode',
        transcriptGcsUri:
          'gs://supersprinklesracing-agent-session-transcripts/runs/1/opencode/',
        renderable: false,
      }),
    );

    const result = await getSessionDetail('agent-1');

    expect(getSessionTranscript).not.toHaveBeenCalled();
    expect(result.status).toBe('ok');
    expect(result).not.toHaveProperty('transcript');
    expect(result).toMatchObject({
      doc: {
        agent: 'opencode',
        transcriptGcsUri:
          'gs://supersprinklesracing-agent-session-transcripts/runs/1/opencode/',
      },
    });
  });
});

describe('CLI session transcript detail', () => {
  afterEach(() => vi.resetAllMocks());
  it('reads page 1 of a consented CLI archive through the shared paginated loader', async () => {
    (getSessionDoc as Mock).mockResolvedValue(
      cliDoc({
        agent: 'codex',
        transcriptGcsUri: 'gs://cli-archives/cli/host/codex/a.jsonl',
        renderable: true,
        cliTranscriptArchive: {
          status: 'available',
          expiresAt: '2099-01-01T00:00:00Z',
        },
      }),
    );
    (getSessionTranscript as Mock).mockResolvedValue({
      events: [],
      nextCursor: 'cursor-2',
      hasMore: true,
    });
    expect(await getSessionDetail('cli-1')).toMatchObject({
      status: 'ok',
      transcript: { events: [], nextCursor: 'cursor-2', hasMore: true },
    });
    expect(getSessionTranscript).toHaveBeenCalledWith(
      'gs://cli-archives/cli/host/codex/a.jsonl',
      'codex',
      {
        snapshotId: expect.any(String),
        maxSingleLineBytes: MAX_TRANSCRIPT_SINGLE_LINE_BYTES,
        latest: true,
      },
    );
  });
  it('never reads an expired CLI archive', async () => {
    (getSessionDoc as Mock).mockResolvedValue(
      cliDoc({
        transcriptGcsUri: 'gs://cli-archives/cli/host/claude-code/a.jsonl',
        renderable: true,
        cliTranscriptArchive: {
          status: 'available',
          expiresAt: '2000-01-01T00:00:00Z',
        },
      }),
    );
    expect(await getSessionDetail('cli-1')).toMatchObject({
      transcript: { warning: expect.stringContaining('retention expired') },
    });
    expect(getSessionTranscript).not.toHaveBeenCalled();
  });
});
