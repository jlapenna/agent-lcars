import {
  fetchSessionTranscript,
  fetchSessionTranscriptByteRange,
  fetchSessionTranscriptTail,
  MAX_RUNNER_TRANSCRIPT_LINE_BYTES,
  OPENCODE_EXPORT_MAX_BYTES,
  sliceTranscriptByteRangeFromBuffer,
} from '@agent-lcars/telemetry/server';
import { afterEach, describe, expect, it, type Mock, vi } from 'vitest';

import {
  encodeTranscriptCursor,
  getSessionTrajectoryPreview,
  getSessionTranscript,
  getSessionTurnContext,
  parseTranscriptCursor,
} from './session-transcript';
import { transcriptLink } from './transcript-link';

vi.mock('@agent-lcars/telemetry/server', async () => {
  const actual = await vi.importActual<
    typeof import('@agent-lcars/telemetry/server')
  >('@agent-lcars/telemetry/server');
  return {
    ...actual,
    fetchSessionTranscript: vi.fn(),
    fetchSessionTranscriptByteRange: vi.fn(),
    fetchSessionTranscriptTail: vi.fn(),
  };
});

describe('getSessionTranscript', () => {
  afterEach(() => vi.resetAllMocks());

  it('parses a fetched JSONL transcript page into timeline events', async () => {
    (fetchSessionTranscriptByteRange as Mock).mockResolvedValue({
      chunk: Buffer.from(
        JSON.stringify({
          type: 'user',
          isSidechain: false,
          sessionId: 's1',
          timestamp: '2026-07-01T00:00:00.000Z',
          message: { role: 'user', content: [{ type: 'text', text: 'hi' }] },
        }) + '\n',
        'utf8',
      ),
      eof: true,
    });

    const result = await getSessionTranscript('gs://bucket/runs/1/a.jsonl');

    expect(result).toEqual({
      events: [
        {
          kind: 'text',
          role: 'user',
          text: 'hi',
          timestamp: '2026-07-01T00:00:00.000Z',
        },
      ],
    });
  });

  it('degrades to a warning and storageError flag when the GCS byte-range fetch fails', async () => {
    (fetchSessionTranscriptByteRange as Mock).mockRejectedValue(
      new Error('storage: not found'),
    );

    const result = await getSessionTranscript('gs://bucket/runs/1/a.jsonl');

    expect(result.events).toEqual([]);
    expect(result.storageError).toBe(true);
    expect(result.warning).toContain('storage');
  });

  it('parses a fetched Codex transcript with the selected agent parser', async () => {
    (fetchSessionTranscriptByteRange as Mock).mockResolvedValue({
      chunk: Buffer.from(
        JSON.stringify({
          type: 'event_msg',
          timestamp: '2026-07-01T00:00:00.000Z',
          payload: { type: 'user_message', message: 'hello from codex' },
        }) + '\n',
        'utf8',
      ),
      eof: true,
    });

    const result = await getSessionTranscript(
      'gs://bucket/runs/1/codex.jsonl',
      'codex',
    );

    expect(result.events).toMatchObject([
      { kind: 'text', role: 'user', text: 'hello from codex' },
    ]);
  });

  it('surfaces a warning (but still returns the parsed events) when some lines are unparseable', async () => {
    (fetchSessionTranscriptByteRange as Mock).mockResolvedValue({
      chunk: Buffer.from(
        [
          'not json {{{',
          JSON.stringify({ type: 'queue-operation', sessionId: 's1' }),
        ].join('\n'),
        'utf8',
      ),
      eof: true,
    });

    const result = await getSessionTranscript('gs://bucket/runs/1/a.jsonl');

    expect(result.events).toEqual([]);
    expect(result.warning).toContain('could not be parsed');
  });

  it('paginates multi-page JSONL transcripts with carry-state cursors instead of truncating at 5 MiB', async () => {
    const line1 =
      JSON.stringify({
        type: 'user',
        isSidechain: false,
        message: { role: 'user', content: [{ type: 'text', text: 'page 1' }] },
      }) + '\n';
    const line2 =
      JSON.stringify({
        type: 'assistant',
        isSidechain: false,
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'page 2' }],
        },
      }) + '\n';
    const backing = Buffer.from(line1 + line2, 'utf8');
    (fetchSessionTranscriptByteRange as Mock).mockImplementation(
      async (_uri: string, { startOffset }: { startOffset: number }) => {
        if (startOffset === 0) {
          return {
            chunk: backing.subarray(0, Buffer.byteLength(line1, 'utf8')),
            eof: false,
          };
        }
        return {
          chunk: backing.subarray(startOffset),
          eof: true,
        };
      },
    );

    const first = await getSessionTranscript(
      'gs://cli-archives/cli/host/claude-code/a.jsonl',
      'claude-code',
      { pageBytes: 64 },
    );
    expect(first.hasMore).toBe(true);
    expect(first.nextCursor).toBeTruthy();
    expect(first.events).toEqual([
      { kind: 'text', role: 'user', text: 'page 1', timestamp: undefined },
    ]);

    const cursor = parseTranscriptCursor(first.nextCursor!, 'claude-code');
    expect(cursor).toBeTruthy();

    const second = await getSessionTranscript(
      'gs://cli-archives/cli/host/claude-code/a.jsonl',
      'claude-code',
      { cursor, pageBytes: 64 },
    );
    expect(second.hasMore).toBeUndefined();
    expect(second.nextCursor).toBeUndefined();
    expect(second.events).toEqual([
      {
        kind: 'text',
        role: 'assistant',
        text: 'page 2',
        timestamp: undefined,
      },
    ]);
  });

  it('distinguishes empty and malformed OpenCode archives and bounds export download', async () => {
    (fetchSessionTranscript as Mock).mockResolvedValue(
      JSON.stringify({ info: { id: 'ses_empty' }, messages: [] }),
    );
    expect(
      await getSessionTranscript('gs://bucket/empty.export.json', 'opencode'),
    ).toEqual({ events: [] });
    expect(fetchSessionTranscript).toHaveBeenCalledWith(
      'gs://bucket/empty.export.json',
      OPENCODE_EXPORT_MAX_BYTES,
    );
    (fetchSessionTranscript as Mock).mockResolvedValue('{}');
    expect(
      await getSessionTranscript('gs://bucket/bad.export.json', 'opencode'),
    ).toMatchObject({
      events: [],
      warning: expect.stringContaining('malformed'),
    });
  });

  it('paginates large OpenCode exports across event pages', async () => {
    (fetchSessionTranscript as Mock).mockResolvedValue(
      JSON.stringify({
        info: { id: 'ses_paged' },
        messages: Array.from({ length: 5 }, (_, i) => ({
          info: { role: 'assistant' },
          parts: [{ type: 'text', text: `turn ${i}` }],
        })),
      }),
    );

    const page1 = await getSessionTranscript(
      'gs://bucket/paged.export.json',
      'opencode',
      { pageEvents: 3 },
    );
    expect(page1.events).toHaveLength(3);
    expect(page1.hasMore).toBe(true);
    const cursor = parseTranscriptCursor(page1.nextCursor!, 'opencode');
    expect(cursor).toMatchObject({
      v: 1,
      agent: 'opencode',
      mode: 'events',
      offset: 3,
      snapshot: expect.any(String),
    });

    const page2 = await getSessionTranscript(
      'gs://bucket/paged.export.json',
      'opencode',
      { cursor, pageEvents: 3 },
    );
    expect(page2.events).toHaveLength(2);
    expect(page2.nextCursor).toBeUndefined();
  });

  it('returns the last messages of a paged OpenCode export from its one parse', async () => {
    (fetchSessionTranscript as Mock).mockResolvedValue(
      JSON.stringify({
        info: { id: 'ses_paged' },
        messages: Array.from({ length: 5 }, (_, i) => ({
          info: { role: 'assistant' },
          parts: [{ type: 'text', text: `turn ${i}` }],
        })),
      }),
    );

    const page1 = await getSessionTranscript(
      'gs://bucket/paged.export.json',
      'opencode',
      { pageEvents: 3, snapshotId: 'snap', latest: true },
    );
    // The first page holds turns 0-2; the last messages are past it.
    expect(page1.hasMore).toBe(true);
    expect(page1.latest?.map((message) => message.text)).toEqual([
      'turn 0',
      'turn 1',
      'turn 2',
      'turn 3',
      'turn 4',
    ]);
    expect(page1.latest?.at(-1)?.anchor).toMatch(/^#turn=snap\.1\./u);
    expect(fetchSessionTranscript).toHaveBeenCalledTimes(1);

    const unasked = await getSessionTranscript(
      'gs://bucket/paged.export.json',
      'opencode',
      { pageEvents: 3 },
    );
    expect(unasked.latest).toBeUndefined();
  });

  it('elides a very long transcript that fits on page 1', async () => {
    const lines = Array.from({ length: 500 }, (_, i) =>
      JSON.stringify({
        type: 'assistant',
        isSidechain: false,
        sessionId: 's1',
        timestamp: `2026-07-01T00:00:${String(i % 60).padStart(2, '0')}.000Z`,
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: `event ${i}` }],
        },
      }),
    );
    (fetchSessionTranscriptByteRange as Mock).mockResolvedValue({
      chunk: Buffer.from(lines.join('\n'), 'utf8'),
      eof: true,
    });

    const result = await getSessionTranscript('gs://bucket/runs/1/a.jsonl');

    expect(result.events.some((e) => e.kind === 'elision')).toBe(true);
    expect(result.events).toHaveLength(251);
  });

  it('renders a >32 MiB Claude tool-result record in a runner archive instead of skipping it', async () => {
    const prefix = Buffer.from(
      '{"type":"user","isSidechain":false,"message":{"role":"user","content":[{"type":"tool_result","content":"',
      'utf8',
    );
    const body = Buffer.alloc(33 * 1024 * 1024, 0x7a);
    const suffix = Buffer.from(
      '"}]}}\n{"type":"assistant","isSidechain":false,"message":{"role":"assistant","content":[{"type":"text","text":"tail"}]}}\n',
      'utf8',
    );
    const backing = Buffer.concat([prefix, body, suffix]);

    (fetchSessionTranscriptByteRange as Mock).mockImplementation(
      (
        _uri: string,
        opts: Parameters<typeof sliceTranscriptByteRangeFromBuffer>[1],
      ) => sliceTranscriptByteRangeFromBuffer(backing, opts),
    );

    const page1 = await getSessionTranscript(
      'gs://bucket/runs/1/huge-runner-record.jsonl',
      'claude-code',
      { maxSingleLineBytes: MAX_RUNNER_TRANSCRIPT_LINE_BYTES },
    );
    expect(page1.storageError).toBeUndefined();
    expect(page1.warning).toBeUndefined();
    expect(page1.hasMore).toBe(true);
    expect(page1.events).toHaveLength(1);
    expect(page1.events[0]).toMatchObject({ kind: 'tool_result' });
    expect((page1.events[0] as { content: string }).content.length).toBe(
      33 * 1024 * 1024,
    );
  });

  it('appends 150,000 events from a single Codex record without overflowing V8 call stack', async () => {
    const blocks = Array.from({ length: 150_000 }, (_, i) => ({
      type: 'output_text',
      text: `${i % 2 === 0 ? 'a' : 'b'}${i}`,
    }));
    const rawLine = `${JSON.stringify({
      type: 'response_item',
      payload: { type: 'message', role: 'assistant', content: blocks },
    })}\n${JSON.stringify({
      type: 'event_msg',
      payload: { type: 'agent_message', message: 'page 2' },
    })}\n`;
    const backing = Buffer.from(rawLine, 'utf8');
    const firstNewline = backing.indexOf(0x0a);

    (fetchSessionTranscriptByteRange as Mock).mockResolvedValue({
      chunk: backing.subarray(0, firstNewline + 1),
      eof: false,
    });

    const page1 = await getSessionTranscript(
      'gs://bucket/runs/1/many-blocks.jsonl',
      'codex',
    );
    expect(page1.storageError).toBeUndefined();
    expect(page1.warning).toBeUndefined();
    expect(page1.hasMore).toBe(true);
    expect(page1.events).toHaveLength(150_000);
  });

  it('validates cursor integrity against agent, mode, offset, and length', () => {
    const valid = encodeTranscriptCursor({
      v: 1,
      agent: 'codex',
      mode: 'bytes',
      offset: 1024,
      state: { pendingCodexTurnHash: 'u:5:abc:def' },
    });
    expect(parseTranscriptCursor(valid, 'codex')).toMatchObject({
      offset: 1024,
      state: { pendingCodexTurnHash: 'u:5:abc:def' },
    });
    expect(parseTranscriptCursor(valid, 'claude-code')).toBeUndefined();
    expect(parseTranscriptCursor('', 'codex')).toBeUndefined();
    expect(parseTranscriptCursor('a'.repeat(513), 'codex')).toBeUndefined();
    expect(
      parseTranscriptCursor(
        Buffer.from(
          JSON.stringify({ v: 1, agent: 'codex', mode: 'bytes', offset: 0 }),
        ).toString('base64url'),
        'codex',
      ),
    ).toBeUndefined();
    expect(
      parseTranscriptCursor(
        Buffer.from(
          JSON.stringify({
            v: 1,
            agent: 'codex',
            mode: 'events',
            offset: 10,
          }),
        ).toString('base64url'),
        'codex',
      ),
    ).toBeUndefined();
  });
});

it('returns only the last five root messages from complete lines at the end of a JSONL archive', async () => {
  const line = (
    role: 'user' | 'assistant',
    text: string,
    isSidechain = false,
  ) =>
    JSON.stringify({
      type: role,
      message: { role, content: [{ type: 'text', text }] },
      isSidechain,
    });
  const finalText = 'x'.repeat(1300);
  const archive = Buffer.from(
    [
      line('user', 'a'.repeat(1024 * 1024)),
      line('user', 'first complete line'),
      line('assistant', 'too old'),
      line('user', 'one'),
      line('assistant', 'two'),
      line('user', 'three'),
      line('assistant', 'four'),
      line('assistant', 'subagent', true),
      line('assistant', finalText),
    ].join('\n'),
  );
  vi.mocked(fetchSessionTranscriptTail).mockImplementation(
    async (_, maxBytes) => archive.subarray(-maxBytes),
  );

  expect(
    await getSessionTrajectoryPreview({
      status: 'eligible',
      agent: 'claude-code',
      transcriptGcsUri: 'gs://bucket/trajectory.jsonl',
      snapshotId: 'snapshot',
      maxSingleLineBytes: MAX_RUNNER_TRANSCRIPT_LINE_BYTES,
    }),
  ).toEqual({
    messages: [
      {
        anchor: expect.stringMatching(/^#turn=snapshot\.5\.[0-9a-f]{24}$/),
        role: 'user',
        text: 'one',
      },
      {
        anchor: expect.stringMatching(/^#turn=snapshot\.4\.[0-9a-f]{24}$/),
        role: 'assistant',
        text: 'two',
      },
      {
        anchor: expect.stringMatching(/^#turn=snapshot\.3\.[0-9a-f]{24}$/),
        role: 'user',
        text: 'three',
      },
      {
        anchor: expect.stringMatching(/^#turn=snapshot\.2\.[0-9a-f]{24}$/),
        role: 'assistant',
        text: 'four',
      },
      {
        anchor: await transcriptLink('snapshot', 1, {
          kind: 'text',
          role: 'assistant',
          text: finalText,
        }),
        role: 'assistant',
        text: finalText.slice(0, 1200) + '…',
      },
    ],
  });
  const target = {
    status: 'eligible',
    agent: 'claude-code',
    transcriptGcsUri: 'gs://bucket/trajectory.jsonl',
    snapshotId: 'snapshot',
    maxSingleLineBytes: MAX_RUNNER_TRANSCRIPT_LINE_BYTES,
  } as const;
  const context = await getSessionTurnContext(target, 2);
  expect(context?.events[context.index]).toMatchObject({ text: 'four' });
  expect(context?.events.at(-1)).toMatchObject({ text: finalText });
  expect(context?.events[0]).toMatchObject({ text: 'first complete line' });
  expect(await getSessionTurnContext(target, 8)).toBeUndefined();
  expect(fetchSessionTranscriptTail).toHaveBeenCalledTimes(3);
});

it('limits the context response around a linked OpenCode message', async () => {
  const messages = Array.from({ length: 40 }, (_, i) => ({
    type: 'user',
    text: 'Message ' + i,
  }));
  vi.mocked(fetchSessionTranscript).mockResolvedValueOnce(
    JSON.stringify({ info: { id: 's' }, messages }),
  );
  const context = await getSessionTurnContext(
    {
      status: 'eligible',
      agent: 'opencode',
      transcriptGcsUri: 'gs://bucket/archive.json',
      snapshotId: 'snapshot',
      maxSingleLineBytes: MAX_RUNNER_TRANSCRIPT_LINE_BYTES,
    },
    20,
  );
  expect(context?.index).toBe(12);
  expect(context?.events).toHaveLength(25);
  expect(context?.events[12]).toMatchObject({ text: 'Message 20' });
  expect(fetchSessionTranscript).toHaveBeenCalledWith(
    'gs://bucket/archive.json',
    OPENCODE_EXPORT_MAX_BYTES,
  );
});

it('extracts the full human reply before clipping the runner envelope and preserves ordinary messages', async () => {
  const line = (text: string) =>
    JSON.stringify({ type: 'user', message: { role: 'user', content: text } });
  const answer =
    '{"question":"Which format?","values":{"format":"Quick checklist"}}';
  const ordinary =
    'A human replied on slack (user:someone):\n\nKeep this literal.';
  const wrapped =
    'A human replied on slack (user:someone):\n\n' +
    answer +
    '\n\nThis continues the same work item. The brief at $AGENT_DISPATCH_CONTEXT\n' +
    'protocol '.repeat(500);
  const transcript = [
    line(
      'Work the routed anchor in the JSON brief at $AGENT_DISPATCH_CONTEXT.\nRead AGENTS.md, then the shared protocol.',
    ),
    line(ordinary),
    line(wrapped),
  ].join('\n');
  vi.mocked(fetchSessionTranscriptTail).mockResolvedValue(
    Buffer.from(transcript),
  );
  expect(
    await getSessionTrajectoryPreview({
      status: 'eligible',
      agent: 'claude-code',
      transcriptGcsUri: 'gs://bucket/run.jsonl',
      snapshotId: 'snapshot',
      maxSingleLineBytes: MAX_RUNNER_TRANSCRIPT_LINE_BYTES,
    }),
  ).toEqual({
    messages: [
      {
        anchor: await transcriptLink('snapshot', 2, {
          kind: 'text',
          role: 'user',
          text: ordinary,
        }),
        role: 'user',
        text: ordinary,
      },
      {
        anchor: await transcriptLink('snapshot', 1, {
          kind: 'text',
          role: 'user',
          text: wrapped,
        }),
        role: 'user',
        text: answer,
      },
    ],
  });
});
