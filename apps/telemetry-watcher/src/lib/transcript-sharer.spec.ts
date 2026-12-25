import {
  claudeSubagentSessionId,
  type LiveTranscriptWindow,
} from '@agent-lcars/telemetry';
import { describe, expect, it } from 'vitest';

import type {
  ArchiveSession,
  CliArchiveDependencies,
} from './cli-archive-types';
import type { HookSessionState } from './hook/hook-state';
import {
  SESSION_SILENCE_MS,
  SHARE_RETRY_INITIAL_MS,
  SHARER_SNAPSHOT_MSG,
  SHARER_STATUS_MSG,
  type SharerLogEntry,
  TranscriptSharer,
} from './transcript-sharer';
import type { TranscriptSharingConsent } from './transcript-sharing-consent';

const T0 = Date.parse('2026-12-25T12:00:00Z');
const LIVE: LiveTranscriptWindow = {
  publisher: 'p',
  revision: 'r',
  expiresAt: '2026-12-25T12:02:00.000Z',
  host: 'pike',
  agent: 'claude-code',
  repo: 'acme/widget',
  truncated: false,
};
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
  let allowlist: readonly string[] = ['acme/*'];
  let sessions: HookSessionState[] = [];
  const unlisted = new Set<string>();
  const leftScope = new Set<string>();
  const seenRepos = new Map<string, readonly string[] | undefined>();
  const docs = new Map<string, ArchiveSession>();
  const failing = new Set<string>();
  const runs: { sessionId: string; args: readonly string[] }[] = [];
  const published: string[] = [];
  const logs: SharerLogEntry[] = [];
  const uploaded: string[] = [];
  const settled: string[] = [];
  const removed: string[] = [];
  let duringClaim: (() => void | Promise<void>) | undefined;
  let duringUpload: (() => void | Promise<void>) | undefined;
  let beforePublish: (() => void) | undefined;
  const archive = {
    getSession: (id: string) => Promise.resolve(docs.get(id)),
    updateLive: () => Promise.resolve(true),
    claim: async () => {
      await duringClaim?.();
    },
    upload: async (object: string) => {
      uploaded.push(object);
      await duringUpload?.();
    },
    fail: (session: ArchiveSession) => {
      settled.push(session.sessionId);
      return Promise.resolve();
    },
    remove: (object: string) => {
      removed.push(object);
      return Promise.resolve();
    },
    publish: (session: ArchiveSession) => {
      published.push(session.sessionId);
      return Promise.resolve(true);
    },
  } as unknown as CliArchiveDependencies;
  const sharer = new TranscriptSharer({
    readConsent: () => consent,
    allowlist: () => allowlist,
    listSessions: () =>
      sessions.filter((session) => !unlisted.has(session.sessionId)),
    readSession: (id) => sessions.find((session) => session.sessionId === id),
    // A tracked session seen only in acme/widget, unless a test says otherwise.
    sessionScope: (id) => {
      const repos = seenRepos.has(id) ? seenRepos.get(id) : ['acme/widget'];
      return repos || leftScope.has(id)
        ? { leftScope: leftScope.has(id), repos: repos ?? [] }
        : undefined;
    },
    archive,
    // The real command, reduced to what the sharer relies on: it reads the
    // session through the given dependencies, follows until told to stop or
    // claims and publishes a snapshot, and reports whether it worked.
    run: async (args, deps) => {
      const sessionId = deps.env['LCARS_SESSION_ID'] ?? '';
      runs.push({ sessionId, args });
      const session = await deps.getSession(sessionId);
      if (!session) return { ok: false, message: 'excluded' };
      if (failing.has(sessionId)) return { ok: false, message: 'failed' };
      if (args.includes('--follow') && deps.changes) {
        for await (const _ of deps.changes(args[1])) {
          if (!(await deps.updateLive?.(session, undefined, LIVE)))
            return { ok: false, message: 'consent changed' };
          deps.onLiveStart?.();
        }
        return { ok: true, message: 'stopped' };
      }
      // As the real command: claim, upload, publish; a throw after the
      // claim settles it, and a refused publication removes the object.
      await deps.claim(session, 'capture');
      try {
        await deps.upload('object', undefined as never, 1);
      } catch {
        await deps.fail(session, 'capture');
        return { ok: false, message: 'failed' };
      }
      beforePublish?.();
      if (await deps.publish(session, 'capture', 'gs://b/o', 'later'))
        return { ok: true, message: 'archived' };
      await deps.remove('object');
      return { ok: false, message: 'consent changed' };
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
  /** Let a follower that was told to stop finish, and its snapshot run. */
  const drain = async () => {
    for (let turn = 0; turn < 5; turn += 1) await settle();
  };
  return {
    sharer,
    runs,
    logs,
    docs,
    failing,
    unlisted,
    leftScope,
    seenRepos,
    published,
    uploaded,
    settled,
    removed,
    settle,
    drain,
    setDuringClaim: (next: () => void | Promise<void>) => {
      duringClaim = next;
    },
    setDuringUpload: (next: () => void | Promise<void>) => {
      duringUpload = next;
    },
    setConsent: (next: TranscriptSharingConsent | undefined) => {
      consent = next;
    },
    setAllowlist: (next: readonly string[]) => {
      allowlist = next;
    },
    setSessions: (next: HookSessionState[]) => {
      sessions = next;
    },
    setBeforePublish: (next: () => void) => {
      beforePublish = next;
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
    await t.drain();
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

  it('keeps following a session the capped recent list no longer names', async () => {
    const t = harness();
    t.docs.set('s1', doc('s1'));
    t.setSessions([hookState('s1')]);
    await t.sharer.tick();
    await t.settle();
    t.unlisted.add('s1');
    await t.sharer.tick();
    await t.settle();
    expect(t.status()).toMatchObject({ following: 1 });
    expect(t.snapshots()).toEqual([]);
    await t.sharer.stop();
  });

  it('archives a snapshot once a followed session has been silent for a day', async () => {
    const t = harness();
    t.docs.set('s1', doc('s1'));
    t.setSessions([hookState('s1')]);
    await t.sharer.tick();
    await t.settle();
    t.unlisted.add('s1');
    t.advance(SESSION_SILENCE_MS + 1);
    await t.sharer.tick();
    await t.drain();
    expect(t.snapshots()).toHaveLength(1);
  });

  it('stops without a snapshot when the allowlist no longer lists the repository', async () => {
    const t = harness();
    t.docs.set('s1', doc('s1'));
    t.setSessions([hookState('s1')]);
    await t.sharer.tick();
    await t.settle();
    t.setAllowlist(['acme/other']);
    await t.sharer.tick();
    await t.settle();
    await t.sharer.tick();
    await t.settle();
    expect(t.status()).toMatchObject({ following: 0, retrying: 0 });
    expect(t.snapshots()).toEqual([]);
    await t.sharer.stop();
  });

  it('never shares a session seen outside the allowlist, even when it ends', async () => {
    const t = harness();
    t.docs.set('s1', doc('s1'));
    t.setSessions([hookState('s1')]);
    await t.sharer.tick();
    await t.settle();
    t.leftScope.add('s1');
    await t.sharer.tick();
    await t.settle();
    t.setSessions([hookState('s1', { lastKind: 'end' })]);
    await t.sharer.tick();
    await t.sharer.stop();
    expect(t.snapshots()).toEqual([]);
    expect(t.runs).toHaveLength(1);
  });

  it('requires consent to cover every repository the session was seen in', async () => {
    const t = harness();
    t.setConsent({ ...ALL, repos: ['acme/widget'] });
    t.docs.set('s1', doc('s1'));
    t.seenRepos.set('s1', ['acme/other', 'acme/widget']);
    t.setSessions([hookState('s1')]);
    await t.sharer.tick();
    await t.settle();
    expect(t.runs).toEqual([]);
    t.seenRepos.set('s1', ['acme/widget']);
    await t.sharer.tick();
    await t.settle();
    expect(t.runs).toHaveLength(1);
    await t.sharer.stop();
  });

  it('never shares a session whose history this host did not record', async () => {
    const t = harness();
    t.docs.set('s1', doc('s1'));
    t.docs.set('s2', doc('s2'));
    // No record at all, and a record that names no repository yet.
    t.seenRepos.set('s1', undefined);
    t.seenRepos.set('s2', []);
    t.setSessions([hookState('s1'), hookState('s2')]);
    await t.sharer.tick();
    await t.settle();
    expect(t.runs).toEqual([]);
  });

  it("leaves the operator's own foreground follow alone", async () => {
    const t = harness();
    t.docs.set(
      's1',
      doc('s1', { cliTranscriptArchive: { status: 'pending', live: LIVE } }),
    );
    t.setSessions([hookState('s1')]);
    await t.sharer.tick();
    await t.settle();
    await t.sharer.tick();
    expect(t.status()).toMatchObject({ following: 0, retrying: 0 });
    // Once that window has lapsed the session is shared again.
    t.advance(SHARE_RETRY_INITIAL_MS + 120_000);
    await t.sharer.tick();
    await t.settle();
    await t.sharer.tick();
    expect(t.status()).toMatchObject({ following: 1 });
    await t.sharer.stop();
  });

  it('picks up a session at once when consent widens to cover it', async () => {
    const t = harness();
    t.setAllowlist(['acme/*', 'beta/*']);
    t.setConsent({ ...ALL, repos: ['acme/widget'] });
    // Telemetry places it in a repository the consent does not name, so it
    // is excluded and would otherwise wait out its retry delay.
    t.docs.set('s1', doc('s1', { repo: { owner: 'beta', name: 'tool' } }));
    t.setSessions([hookState('s1')]);
    await t.sharer.tick();
    await t.settle();
    expect(t.runs).toHaveLength(1);
    t.setConsent({
      repos: ['acme/widget', 'beta/tool'],
      grantedAt: '2026-12-25T12:00:01.000Z',
    });
    await t.sharer.tick();
    await t.settle();
    await t.sharer.tick();
    expect(t.status()).toMatchObject({ following: 1 });
    await t.sharer.stop();
  });

  it('publishes no snapshot when consent is withdrawn while it uploads', async () => {
    const t = harness();
    t.docs.set('s1', doc('s1'));
    t.setSessions([hookState('s1')]);
    await t.sharer.tick();
    await t.settle();
    t.setBeforePublish(() => t.setConsent(undefined));
    t.setSessions([hookState('s1', { lastKind: 'end' })]);
    await t.sharer.tick();
    await t.drain();
    expect(t.published).toEqual([]);
    expect(t.snapshots()).toEqual([]);
    // The claim is settled and the uploaded object removed, so the ended
    // session is not left pending with nothing running.
    expect(t.settled).toEqual(['s1']);
    expect(t.removed).toEqual(['object']);
  });

  it('uploads nothing when consent is withdrawn while the claim is pending', async () => {
    const t = harness();
    t.docs.set('s1', doc('s1'));
    t.setSessions([hookState('s1')]);
    await t.sharer.tick();
    await t.settle();
    t.setDuringClaim(() => t.setConsent(undefined));
    t.setSessions([hookState('s1', { lastKind: 'end' })]);
    await t.sharer.tick();
    await t.drain();
    expect(t.uploaded).toEqual([]);
    expect(t.published).toEqual([]);
    expect(t.settled).toEqual(['s1']);
    expect(t.snapshots()).toEqual([]);
  });

  it('publishes no snapshot when the agent stops during an upload, with consent left on', async () => {
    const t = harness();
    t.docs.set('s1', doc('s1'));
    t.setSessions([hookState('s1')]);
    await t.sharer.tick();
    await t.settle();
    let release!: () => void;
    const uploading = new Promise<void>((resolve) => {
      t.setDuringUpload(
        () =>
          new Promise<void>((finish) => {
            release = finish;
            resolve();
          }),
      );
    });
    t.setSessions([hookState('s1', { lastKind: 'end' })]);
    await t.sharer.tick();
    await uploading;
    const stopped = t.sharer.stop();
    release();
    await stopped;
    expect(t.uploaded).toEqual(['object']);
    expect(t.published).toEqual([]);
    expect(t.settled).toEqual(['s1']);
    expect(t.removed).toEqual(['object']);
    expect(t.snapshots()).toEqual([]);
  });

  it('archives nothing for a session that ended just as the agent stops', async () => {
    const t = harness();
    t.docs.set('s1', doc('s1'));
    t.setSessions([hookState('s1')]);
    await t.sharer.tick();
    await t.settle();
    t.setSessions([hookState('s1', { lastKind: 'end' })]);
    // The tick marks it ended; the stop arrives before its snapshot starts.
    const ticking = t.sharer.tick();
    const stopped = t.sharer.stop();
    await Promise.all([ticking, stopped]);
    await t.settle();
    expect(t.uploaded).toEqual([]);
    expect(t.published).toEqual([]);
    expect(t.snapshots()).toEqual([]);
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

  it('never reads telemetry for a session seen where the consent does not reach', async () => {
    const t = harness();
    t.setConsent({ ...ALL, repos: ['acme/other'] });
    t.docs.set('s1', doc('s1'));
    t.setSessions([hookState('s1')]);
    await t.sharer.tick();
    await t.settle();
    expect(t.runs).toEqual([]);
    expect(t.status()).toMatchObject({ following: 0, retrying: 0 });
  });

  it('leaves out a session telemetry places in an uncovered repository, without calling it a failure', async () => {
    const t = harness();
    t.setConsent({ ...ALL, repos: ['acme/widget'] });
    t.docs.set('s1', doc('s1', { repo: { owner: 'acme', name: 'other' } }));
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
