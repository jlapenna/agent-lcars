import { logger } from '@agent-lcars/logging';
import type { VersionedTask } from '@agent-lcars/orchestrator';
import type { SessionDoc } from '@agent-lcars/telemetry';
import type { StoredArtifactRecord } from '@agent-lcars/work';
import { describe, expect, it, vi } from 'vitest';

import { MemoryAgentEventSubscriptionStore } from './agent-event-store';
import { type ArtifactsPageDeps, readArtifactsPage } from './artifacts-page';

const WORK_ID = '01J00000000000000000000001';

function record(
  id: string,
  minute: number,
  extra: Partial<StoredArtifactRecord> = {},
): StoredArtifactRecord {
  const at = new Date(Date.UTC(2026, 11, 30, 12, minute)).toISOString();
  return {
    id,
    uri: `lcars://artifact/outline/${id}`,
    provider: 'outline',
    externalId: id,
    title: id,
    revision: 1,
    watchKey: `hook:tool:${id}`,
    totalFiles: 0,
    files: [],
    owner: { kind: 'session', host: 'pike', sessionId: 's1' },
    usedBy: [],
    source: 'cli',
    createdAt: at,
    updatedAt: at,
    ...extra,
  };
}

function workTask(title: string): VersionedTask {
  const work = {
    origin: { principal: 'user:octo', channel: 'api' },
    spec: {
      title,
      description: 'Write it up',
      pipeline: 'codex',
      target: { repo: 'octo/widget' },
    },
  };
  return { task: { work } } as unknown as VersionedTask;
}

const FEEDBACK = { feedbackAt: '2026-12-30T13:00:00.000Z' };

const RECORDS = [
  record('old', 1),
  record('heard', 2, FEEDBACK),
  record('alone', 3, FEEDBACK),
  record('answered', 4, {
    ...FEEDBACK,
    repliedAt: '2026-12-30T14:00:00.000Z',
  }),
  // A tool that reports no feedback is never new, whatever is stored.
  record('silent', 5, { ...FEEDBACK, watchKey: undefined, provider: 'garage' }),
  record('site', 6, {
    provider: 'public',
    watchKey: undefined,
    owner: { kind: 'work', workId: WORK_ID },
  }),
];

async function deps(
  overrides: Partial<ArtifactsPageDeps> = {},
): Promise<ArtifactsPageDeps> {
  const subscriptions = new MemoryAgentEventSubscriptionStore();
  await subscriptions.create({
    id: 'w',
    key: 'hook:tool:heard',
    source: 'hook',
    target: { type: 'session', host: 'pike', sessionId: 's1' },
    createdAt: '2026-12-30T12:00:00.000Z',
  });
  return {
    store: { listAll: async () => RECORDS },
    subscriptions,
    outlineDocument: async () => undefined,
    getSessionDoc: async () => undefined,
    getSessionDocs: async () => [
      { sessionId: 's1', title: 'Fix the widget' } as SessionDoc,
    ],
    readTasks: async () =>
      new Map([[`work:${WORK_ID}`, workTask('Publish it')]]),
    now: () => new Date('2026-12-30T15:00:00.000Z'),
    ...overrides,
  };
}

const ids = (rows: readonly { id: string }[]) => rows.map((row) => row.id);

describe('readArtifactsPage', () => {
  it('leads with unanswered feedback, nobody listening first', async () => {
    const page = await readArtifactsPage(await deps(), { show: 30 });
    expect(page.fresh.map((row) => [row.id, row.listening])).toEqual([
      ['alone', 'none'],
      ['heard', 'watching'],
    ]);
    expect(ids(page.quiet)).toEqual(['site', 'silent', 'answered', 'old']);
    expect(page.counts).toEqual({ newFeedback: 2, public: 1 });
    expect(page.providers).toEqual(['garage', 'outline', 'public']);
  });

  it('looks up listening only for rows with new feedback', async () => {
    const given = await deps();
    const listForKey = vi.spyOn(given.subscriptions, 'listForKey');
    await readArtifactsPage(given, { show: 30 });
    expect(listForKey.mock.calls.flat().sort()).toEqual([
      'hook:tool:alone',
      'hook:tool:heard',
    ]);
  });

  it('shows as many quiet rows as asked and counts the rest', async () => {
    const page = await readArtifactsPage(await deps(), { show: 2 });
    expect(ids(page.quiet)).toEqual(['site', 'silent']);
    expect(page.quietTotal).toBe(4);
  });

  it('keeps the totals when a filter narrows the rows', async () => {
    const given = await deps();
    const fresh = await readArtifactsPage(given, {
      newFeedback: true,
      show: 30,
    });
    expect([fresh.fresh.length, fresh.quietTotal]).toEqual([2, 0]);
    const open = await readArtifactsPage(given, { publicOnly: true, show: 30 });
    expect(ids(open.quiet)).toEqual(['site']);
    expect(open.counts).toEqual({ newFeedback: 2, public: 1 });
    const garage = await readArtifactsPage(given, {
      provider: 'garage',
      show: 30,
    });
    expect(ids(garage.quiet)).toEqual(['silent']);
  });

  it('names the session or Work that owns a row, and lists it without', async () => {
    const page = await readArtifactsPage(await deps(), { show: 30 });
    expect(page.quiet[0]?.ownerTitle).toBe('Publish it');
    expect(page.quiet[1]?.ownerTitle).toBe('Fix the widget');

    const logged = vi.spyOn(logger, 'error').mockReturnValue(undefined);
    const untitled = await readArtifactsPage(
      await deps({
        getSessionDocs: async () => {
          throw new Error('telemetry is down');
        },
      }),
      { show: 30 },
    );
    expect(ids(untitled.quiet)).toEqual(ids(page.quiet));
    expect(untitled.quiet[1]?.ownerTitle).toBeUndefined();
    expect(logged).toHaveBeenCalledOnce();
    logged.mockRestore();
  });
});
