import { claudeSubagentSessionId } from '@agent-lcars/telemetry';
import { describe, expect, it } from 'vitest';

import type {
  ArchiveSession,
  CliArchiveDependencies,
} from './cli-archive-types';
import type { HookSessionState } from './hook/hook-state';
import {
  SHARE_RETRY_INITIAL_MS,
  SHARER_SNAPSHOT_MSG,
  SHARER_STATUS_MSG,
  type SharerLogEntry,
  TranscriptSharer,
} from './transcript-sharer';
import type { TranscriptSharingConsent } from './transcript-sharing-consent';

const T0 = Date.parse('2026-12-25T12:00:00Z');
const ALL: TranscriptSharingConsent = {
  repos: ['*'],
  grantedAt: '2026-12-25T11:00:00.000Z',
};

function hookState(
  sessionId: string,
  overrides: Partial<HookSessionState> = {},
): HookSessionState {
  return {
    version: 1,
    sessionId,
    runtime: 'claude',
    seq: 3,
    lastKind: 'tool',
    transcriptPath: `/home/op/.claude/projects/p/${sessionId}.jsonl`,
    updatedAt: new Date(T0).toISOString(),
    ...overrides,
  };
}

function doc(
  sessionId: string,
  overrides: Partial<ArchiveSession> = {},
): ArchiveSession {
  return {
    sessionId,
    source: 'cli',
    agent: 'claude-code',
    host: 'pike',
    repo: { owner: 'acme', name: 'widget' },
    ...overrides,
  };
}

function harness() {
  let now = T0;
  let consent: TranscriptSharingConsent | undefined = ALL;
  let sessions: HookSessionState[] = [];
  const docs = new Map<string, ArchiveSession>();
  const failing = new Set<string>();
  const runs: { sessionId: string; args: readonly string[] }[] = [];
  const logs: SharerLogEntry[] = [];
  const archive = {
    getSession: (id: string) => Promise.resolve(docs.get(id)),
  } as CliArchiveDependencies;
  const sharer = new TranscriptSharer({
    readConsent: () => consent,
    listSessions: () => sessions,
    archive,
    // The real command, reduced to what the sharer relies on: it reads the
    // session through the given dependencies, follows until told to stop,
    // and reports whether it worked.
    run: async (args, deps) => {
      const sessionId = deps.env['LCARS_SESSION_ID'] ?? '';
      runs.push({ sessionId, args });
      if (!(await deps.getSession(sessionId)))
        return { ok: false, message: 'excluded' };
      if (failing.has(sessionId)) return { ok: false, message: 'failed' };
      if (args.includes('--follow') && deps.changes) {
        for await (const _ of deps.changes(args[1])) {
          deps.onLiveStart?.();
        }
      }
      return { ok: true, message: 'done' };
    },
    changes: async function* (_file, signal) {
      yield;
      if (!signal.aborted)
        await new Promise<void>((resolve) =>
          signal.addEventListener('abort', () => resolve(), { once: true }),
        );
    },
    now: () => now,
    log: (entry) => logs.push(entry),
  });
  const settle = () => new Promise<void>((resolve) => setImmediate(resolve));
  return {
    sharer,
    runs,
    logs,
    docs,
    failing,
    settle,
    setConsent: (next: TranscriptSharingConsent | undefined) => {
      consent = next;
    },
    setSessions: (next: HookSessionState[]) => {
      sessions = next;
    },
    advance: (ms: number) => {
      now += ms;
    },
    status: () =>
      logs.filter((entry) => entry.msg === SHARER_STATUS_MSG).at(-1),
    snapshots: () => logs.filter((entry) => entry.msg === SHARER_SNAPSHOT_MSG),
  };
}

describe('TranscriptSharer', () => {
  it('follows each eligible session once, by the path its hook named', async () => {
    const t = harness();
    t.docs.set('s1', doc('s1'));
    t.setSessions([hookState('s1')]);
    expect(await t.sharer.tick()).toBe(true);
    await t.settle();
    await t.sharer.tick();
    expect(t.runs).toEqual([
      {
        sessionId: 's1',
        args: ['--consent', '/home/op/.claude/projects/p/s1.jsonl', '--follow'],
      },
    ]);
    expect(t.status()).toMatchObject({ following: 1, retrying: 0 });
    await t.sharer.stop();
  });

  it('never follows an ended session, a subagent, another harness or one without a transcript path', async () => {
    const t = harness();
    t.setSessions([
      hookState('ended', { lastKind: 'end' }),
      hookState(claudeSubagentSessionId('parent', 'child') ?? ''),
      hookState('open', { runtime: 'opencode' }),
      hookState('nopath', { transcriptPath: undefined }),
    ]);
    await t.sharer.tick();
    await t.settle();
    expect(t.runs).toEqual([]);
  });

  it('removes the live window and archives one snapshot when the session ends', async () => {
    const t = harness();
    t.docs.set('s1', doc('s1'));
    t.setSessions([hookState('s1')]);
    await t.sharer.tick();
    await t.settle();
    t.setSessions([hookState('s1', { lastKind: 'end' })]);
    await t.sharer.tick();
    await t.sharer.stop();
    expect(t.runs.map((run) => run.args.includes('--follow'))).toEqual([
      true,
      false,
    ]);
    expect(t.snapshots()).toEqual([
      expect.objectContaining({ sessionId: 's1', outcome: 'archived' }),
    ]);
    // Ended: nothing follows it again.
    await t.sharer.tick();
    await t.settle();
    expect(t.runs).toHaveLength(2);
  });

  it('archives a snapshot when a session falls silent out of the recent list', async () => {
    const t = harness();
    t.docs.set('s1', doc('s1'));
    t.setSessions([hookState('s1')]);
    await t.sharer.tick();
    await t.settle();
    t.setSessions([]);
    await t.sharer.tick();
    await t.sharer.stop();
    expect(t.snapshots()).toHaveLength(1);
  });

  it('stops every follower and archives nothing when consent is withdrawn', async () => {
    const t = harness();
    t.docs.set('s1', doc('s1'));
    t.setSessions([hookState('s1')]);
    await t.sharer.tick();
    await t.settle();
    t.setConsent(undefined);
    expect(await t.sharer.tick()).toBe(false);
    expect(t.snapshots()).toEqual([]);
    expect(t.status()).toMatchObject({ following: 0, retrying: 0 });
  });

  it('leaves out a session the consent does not cover, without calling it a failure', async () => {
    const t = harness();
    t.setConsent({ ...ALL, repos: ['acme/other'] });
    t.docs.set('s1', doc('s1'));
    t.setSessions([hookState('s1')]);
    await t.sharer.tick();
    await t.settle();
    await t.sharer.tick();
    expect(t.status()).toMatchObject({ following: 0, retrying: 0 });
    expect(t.runs).toHaveLength(1);
    // It is looked at again later, in case the consent or the session changed.
    t.advance(SHARE_RETRY_INITIAL_MS);
    await t.sharer.tick();
    await t.settle();
    expect(t.runs).toHaveLength(2);
    await t.sharer.stop();
  });

  it('keeps a session the operator revoked unshared, and one without a repository', async () => {
    const t = harness();
    t.docs.set(
      'revoked',
      doc('revoked', { cliTranscriptArchive: { status: 'expired' } }),
    );
    t.docs.set('norepo', doc('norepo', { repo: undefined }));
    t.setSessions([hookState('revoked'), hookState('norepo')]);
    await t.sharer.tick();
    await t.settle();
    await t.sharer.tick();
    expect(t.status()).toMatchObject({ following: 0, retrying: 0 });
    // Consenting for that session again makes it shareable.
    t.docs.set(
      'revoked',
      doc('revoked', { cliTranscriptArchive: { status: 'available' } }),
    );
    t.advance(SHARE_RETRY_INITIAL_MS);
    await t.sharer.tick();
    await t.settle();
    await t.sharer.tick();
    expect(t.status()).toMatchObject({ following: 1 });
    await t.sharer.stop();
  });

  it('retries a follow that failed, with a delay, and counts it as retrying', async () => {
    const t = harness();
    t.docs.set('s1', doc('s1'));
    t.failing.add('s1');
    t.setSessions([hookState('s1')]);
    await t.sharer.tick();
    await t.settle();
    await t.sharer.tick();
    expect(t.status()).toMatchObject({ following: 0, retrying: 1 });
    expect(t.runs).toHaveLength(1);
    t.failing.clear();
    t.advance(SHARE_RETRY_INITIAL_MS - 1);
    await t.sharer.tick();
    expect(t.runs).toHaveLength(1);
    t.advance(1);
    await t.sharer.tick();
    await t.settle();
    await t.sharer.tick();
    expect(t.status()).toMatchObject({ following: 1, retrying: 0 });
    await t.sharer.stop();
  });

  it('restarts a follower when the scope of consent changes, without a snapshot', async () => {
    const t = harness();
    t.docs.set('s1', doc('s1'));
    t.setSessions([hookState('s1')]);
    await t.sharer.tick();
    await t.settle();
    t.setConsent({
      repos: ['acme/widget'],
      grantedAt: '2026-12-25T12:00:00.000Z',
    });
    await t.sharer.tick();
    await t.settle();
    await t.sharer.tick();
    await t.settle();
    expect(t.runs).toHaveLength(2);
    expect(t.snapshots()).toEqual([]);
    await t.sharer.stop();
  });
});
