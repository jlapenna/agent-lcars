import type { CliSessionDoc, SessionDoc } from '@agent-lcars/telemetry';
import { describe, expect, it, vi } from 'vitest';

vi.mock('server-only', () => ({}));
vi.mock('@agent-lcars/telemetry/server', () => ({
  getAgentTelemetryReaderFirestore: vi.fn(),
  getSessionDocsByIds: vi.fn(),
  listSessionDocs: vi.fn(),
  MAX_LIST_LIMIT: 500,
}));

import {
  readSessionAttentionCards,
  SESSION_ATTENTION_FRESH_MS,
} from './session-attention-inbox';
import { MemorySessionAttentionStore } from './session-attention-store';

const NOW = new Date('2026-11-25T12:00:00.000Z');

function cliSession(
  sessionId: string,
  overrides: Partial<CliSessionDoc> = {},
): CliSessionDoc {
  return {
    sessionId,
    source: 'cli',
    host: 'pike',
    liveness: 'idle',
    agent: 'claude-code',
    title: 'Fix the importer',
    herdrPaneId: 't1mb',
    startedAt: '2026-11-25T08:00:00.000Z',
    lastActivityAt: '2026-11-25T09:00:00.000Z',
    turns: 3,
    toolCallCounts: {},
    tokens: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 },
    deliverables: {},
    ...overrides,
  } as CliSessionDoc;
}

async function read(
  docs: SessionDoc[],
  reports: {
    sessionId: string;
    host?: string;
    confirmedAt?: Date;
    terminal?: string;
    attention?: 'blocked' | 'waiting';
  }[],
) {
  const store = new MemorySessionAttentionStore();
  for (const entry of reports)
    await store.report({
      sessionId: entry.sessionId,
      host: entry.host ?? 'pike',
      attention: entry.attention ?? 'blocked',
      occurredAt: '2026-11-25T09:00:10.000Z',
      ...(entry.terminal !== undefined && { terminal: entry.terminal }),
      now: entry.confirmedAt ?? NOW,
    });
  const getSessionDocs = vi.fn(async (ids: readonly string[]) =>
    docs.filter((doc) => ids.includes(doc.sessionId)),
  );
  return {
    getSessionDocs,
    result: await readSessionAttentionCards({
      store,
      getSessionDocs,
      now: () => NOW,
    }),
  };
}

describe('readSessionAttentionCards', () => {
  it('lists a blocked session and keeps its live view offered past the idle hour', async () => {
    // Three hours since its last hook event: telemetry alone would show it
    // as ended, but its host still reports the wait.
    const { result } = await read(
      [cliSession('s1')],
      [{ sessionId: 's1', terminal: 't1mb' }],
    );
    expect(result.available).toBe(true);
    expect(result.cards).toHaveLength(1);
    expect(result.cards[0]).toMatchObject({
      host: 'pike',
      since: '2026-11-25T09:00:10.000Z',
      session: {
        sessionId: 's1',
        title: 'Fix the importer',
        liveness: 'idle',
        herdrPaneId: 't1mb',
      },
    });
  });

  it('keeps what a blocked session needs', async () => {
    const { result } = await read(
      [
        cliSession('s1', {
          liveness: 'blocked',
          blocked: { reason: 'permission', since: '2026-11-25T09:00:00.000Z' },
        }),
      ],
      [{ sessionId: 's1' }],
    );
    expect(result.cards[0]?.session).toMatchObject({
      liveness: 'blocked',
      blocked: { reason: 'permission' },
    });
  });

  it('never lists a session at its prompt, which an older host agent still reports', async () => {
    const { result } = await read(
      [cliSession('s1')],
      [{ sessionId: 's1', attention: 'waiting' }],
    );
    expect(result).toMatchObject({ available: true, cards: [] });
  });

  it('opens the terminal the host reported, never the one telemetry recorded', async () => {
    // The session moved to another terminal after its last hook event; the
    // one telemetry names may show a different session by now.
    const moved = await read(
      [cliSession('s1', { herdrPaneId: 't1mb' })],
      [{ sessionId: 's1', terminal: 't7' }],
    );
    expect(moved.result.cards[0]?.session.herdrPaneId).toBe('t7');
    const unnamed = await read(
      [cliSession('s1', { herdrPaneId: 't1mb' })],
      [{ sessionId: 's1' }],
    );
    expect(unnamed.result.cards).toHaveLength(1);
    expect(unnamed.result.cards[0]?.session).not.toHaveProperty('herdrPaneId');
  });

  it('marks only a title the session declared, not one its harness took from the conversation', async () => {
    const { result } = await read(
      [
        cliSession('declared', { titleSource: 'declared' }),
        cliSession('inferred', { titleSource: 'inferred' }),
        cliSession('generated', { titleSource: 'generated' }),
        cliSession('unknown'),
      ],
      ['declared', 'inferred', 'generated', 'unknown'].map((sessionId) => ({
        sessionId,
      })),
    );
    expect(
      Object.fromEntries(
        result.cards.map((card) => [
          card.session.sessionId,
          card.titleDeclared,
        ]),
      ),
    ).toEqual({
      declared: true,
      inferred: undefined,
      generated: undefined,
      unknown: undefined,
    });
    // The Inbox still shows every title.
    expect(result.cards.every((card) => card.session.title)).toBe(true);
  });

  it('lists a session whose host telemetry spells with capitals', async () => {
    const { result } = await read(
      [cliSession('s1', { host: 'Pike' })],
      [{ sessionId: 's1' }],
    );
    expect(result.cards).toHaveLength(1);
  });

  it("leaves out an ended session, another host's, a fleet run and one without telemetry", async () => {
    const { result } = await read(
      [
        cliSession('ended', { liveness: 'ended' }),
        cliSession('elsewhere', { host: 'laforge' }),
        { ...cliSession('fleet'), source: 'issue-agent' } as SessionDoc,
      ],
      [
        { sessionId: 'ended' },
        { sessionId: 'elsewhere' },
        { sessionId: 'fleet' },
        { sessionId: 'missing' },
      ],
    );
    expect(result).toMatchObject({ available: true, cards: [] });
  });

  it('does not list a wait its host stopped confirming', async () => {
    const stale = new Date(NOW.getTime() - SESSION_ATTENTION_FRESH_MS - 1);
    const { result, getSessionDocs } = await read(
      [cliSession('s1'), cliSession('s2')],
      [
        { sessionId: 's1', confirmedAt: stale },
        {
          sessionId: 's2',
          confirmedAt: new Date(NOW.getTime() - SESSION_ATTENTION_FRESH_MS),
        },
      ],
    );
    expect(result.cards.map((card) => card.session.sessionId)).toEqual(['s2']);
    expect(getSessionDocs).toHaveBeenCalledWith(['s2']);
  });

  it('reports a failed read as unavailable with a warning, never as an empty Inbox', async () => {
    const result = await readSessionAttentionCards({
      store: {
        report: async () => true,
        list: async () => {
          throw new Error('firestore down');
        },
      },
      getSessionDocs: async () => [],
      now: () => NOW,
    });
    expect(result.available).toBe(false);
    expect(result.cards).toEqual([]);
    expect(result.warnings).toHaveLength(1);
  });
});
