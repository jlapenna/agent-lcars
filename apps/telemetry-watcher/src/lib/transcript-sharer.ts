import { isClaudeSubagentSessionId } from '@agent-lcars/telemetry';

import type {
  ArchiveSession,
  CliArchiveDependencies,
} from './cli-archive-types';
import type { HookSessionState, SessionScope } from './hook/hook-state';
import { matchesRepoAllowlist } from './hook/repo-allowlist';
import {
  consentCovers,
  type TranscriptSharingConsent,
} from './transcript-sharing-consent';

/** How often the sharer looks at this host's sessions. */
export const SHARER_TICK_MS = 10_000;
/** The least time between two uploads of one session's live window. Nobody
 * may be watching, so it is slower than the foreground command. */
export const STANDING_UPLOAD_COOLDOWN_MS = 30_000;
/** A followed session whose hook state has not changed for this long is
 * done for now: its window is removed and a snapshot archived. */
export const SESSION_SILENCE_MS = 24 * 60 * 60_000;
export const SHARE_RETRY_INITIAL_MS = 30_000;
export const SHARE_RETRY_MAX_MS = 10 * 60_000;

/** Lines the sharer prints for the events agent that runs it. */
export const SHARER_STATUS_MSG = 'transcript sharing status';
export const SHARER_SNAPSHOT_MSG = 'transcript snapshot';

export type SnapshotOutcome = 'archived' | 'failed';

export interface SharerLogEntry {
  readonly level: 'info' | 'warn' | 'error';
  readonly msg: string;
  readonly [key: string]: unknown;
}

type ArchiveCommand = (
  args: readonly string[],
  deps: CliArchiveDependencies,
) => Promise<{ ok: boolean; message: string }>;

export interface TranscriptSharerDeps {
  readonly readConsent: () => TranscriptSharingConsent | undefined;
  /** The telemetry allowlist as it stands now. */
  readonly allowlist: () => readonly string[];
  /** Sessions whose hooks reported recently. */
  readonly listSessions: () => readonly HookSessionState[];
  /** One session's hook state, whether or not it is in the recent list. */
  readonly readSession: (sessionId: string) => HookSessionState | undefined;
  /** Where the hooks saw the session work; undefined when unrecorded. */
  readonly sessionScope: (sessionId: string) => SessionScope | undefined;
  /** The per-session archive command's own dependencies. */
  readonly archive: CliArchiveDependencies;
  readonly run: ArchiveCommand;
  readonly changes: (file: string, signal: AbortSignal) => AsyncIterable<void>;
  readonly now: () => number;
  readonly log: (entry: SharerLogEntry) => void;
}

interface Follower {
  readonly file: string;
  readonly scope: string;
  readonly abort: AbortController;
  /** Its live window is published. */
  live: boolean;
  /** Why the sharer stopped it: `ended` archives a snapshot, `stopped` does
   * not. Unset when it stopped by itself. */
  stopped?: 'ended' | 'stopped';
  done: Promise<void>;
}

interface Retry {
  attempts: number;
  nextAt: number;
  /** Not a failure: the consent, the allowlist, the operator's revoke or
   * the operator's own foreground follow keeps it unshared for now. */
  readonly excluded: boolean;
}

type FollowableState = HookSessionState & { transcriptPath: string };

const FOLLOWED_RUNTIMES = new Set(['claude', 'codex', 'agy']);

function followable(state: HookSessionState): state is FollowableState {
  return (
    state.runtime !== undefined &&
    FOLLOWED_RUNTIMES.has(state.runtime) &&
    state.lastKind !== 'end' &&
    state.transcriptPath !== undefined &&
    !isClaudeSubagentSessionId(state.sessionId)
  );
}

/**
 * Shares this host's sessions under the operator's standing consent: follows
 * each eligible session's transcript as a live window and archives one
 * snapshot when it ends. Every upload goes through the per-session archive
 * command, so validation, pinning, leases, fencing and retention are that
 * command's. Consent, the allowlist and what the hook saw are read again
 * before every upload and publication, never remembered.
 */
export class TranscriptSharer {
  private readonly followers = new Map<string, Follower>();
  private readonly retries = new Map<string, Retry>();
  private readonly snapshots = new Set<Promise<void>>();
  private lastScope = '';
  private lastStatus = '';
  /** Above zero while a stop is under way. */
  private stopping = 0;

  constructor(private readonly deps: TranscriptSharerDeps) {}

  /** The consent and the allowlist together: a change to either stops every
   * follower, and those still covered start again. */
  private scope(): string | undefined {
    const consent = this.deps.readConsent();
    return (
      consent &&
      JSON.stringify([consent.repos, consent.grantedAt, this.deps.allowlist()])
    );
  }

  private covers(repo: { owner: string; name: string }): boolean {
    const consent = this.deps.readConsent();
    return (
      consent !== undefined &&
      consentCovers(consent, repo) &&
      matchesRepoAllowlist(repo, this.deps.allowlist())
    );
  }

  /** What this host itself knows about where the session worked. It fails
   * closed: a session with no record, or one tracked only from part-way
   * through, is never in scope. */
  private seenInScope(state: HookSessionState | undefined): boolean {
    const seen = state && this.deps.sessionScope(state.sessionId);
    return (
      seen !== undefined &&
      !seen.leftScope &&
      seen.repos.length > 0 &&
      seen.repos.every((slug) => {
        const [owner, name] = slug.split('/');
        return this.covers({ owner, name });
      })
    );
  }

  private admits(session: ArchiveSession): boolean {
    return (
      session.repo !== undefined &&
      this.covers(session.repo) &&
      // `lcars session archive --revoke` keeps a session unshared until the
      // operator consents for it again.
      session.cliTranscriptArchive?.status !== 'expired' &&
      this.seenInScope(this.deps.readSession(session.sessionId))
    );
  }

  /** One look at the consent and the sessions. Resolves false once consent
   * is gone and every follower has stopped. */
  async tick(): Promise<boolean> {
    const scope = this.scope();
    if (scope === undefined) {
      await this.stop();
      return false;
    }
    if (scope !== this.lastScope) {
      // What was excluded or failing under the old scope is looked at afresh.
      this.retries.clear();
      this.lastScope = scope;
    }
    const now = this.deps.now();
    for (const [sessionId, follower] of this.followers) {
      if (follower.stopped) continue;
      // Its own state, not the recent list: that list is capped, and a
      // session missing from it has not ended.
      const state = this.deps.readSession(sessionId);
      const silent =
        state !== undefined &&
        now - Date.parse(state.updatedAt) > SESSION_SILENCE_MS;
      if (
        follower.scope !== scope ||
        !state ||
        !this.seenInScope(state) ||
        (state.lastKind !== 'end' && state.transcriptPath !== follower.file)
      )
        follower.stopped = 'stopped';
      else if (state.lastKind === 'end' || silent) follower.stopped = 'ended';
      if (follower.stopped) follower.abort.abort();
    }
    const eligible = new Map<string, FollowableState>();
    for (const state of this.deps.listSessions()) {
      if (followable(state) && this.seenInScope(state))
        eligible.set(state.sessionId, state);
    }
    for (const sessionId of this.retries.keys()) {
      if (!eligible.has(sessionId)) this.retries.delete(sessionId);
    }
    for (const [sessionId, state] of eligible) {
      if (this.followers.has(sessionId)) continue;
      const retry = this.retries.get(sessionId);
      if (retry && retry.nextAt > now) continue;
      this.follow(sessionId, state.transcriptPath, scope);
    }
    this.reportStatus();
    return true;
  }

  /** Stop every follower, removing its live window, and publish nothing
   * more: a snapshot still claiming or uploading is abandoned, whether the
   * consent was withdrawn or the agent is shutting down with it left on. */
  async stop(): Promise<void> {
    this.stopping += 1;
    try {
      for (const follower of this.followers.values()) {
        // One that already ended would otherwise archive its snapshot.
        follower.stopped = 'stopped';
        follower.abort.abort();
      }
      await Promise.all(
        [...this.followers.values()].map((follower) => follower.done),
      );
      await Promise.all(this.snapshots);
      this.retries.clear();
      this.reportStatus();
    } finally {
      this.stopping -= 1;
    }
  }

  /** Whether a step that uploads or publishes may go ahead right now. */
  private mayPublish(session: ArchiveSession): boolean {
    return this.stopping === 0 && this.admits(session);
  }

  private reportStatus(): void {
    const retrying = [...this.retries.values()].filter(
      (retry) => !retry.excluded,
    ).length;
    const following = [...this.followers.values()].filter(
      (follower) => follower.live,
    ).length;
    const status = { following, retrying };
    const line = JSON.stringify(status);
    if (line === this.lastStatus) return;
    this.lastStatus = line;
    this.deps.log({ level: 'info', msg: SHARER_STATUS_MSG, ...status });
  }

  /** The archive command's dependencies, narrowed to one session and
   * checked against the standing consent at every step that publishes. */
  private sessionDeps(
    sessionId: string,
    signal: AbortSignal,
    onExcluded: () => void,
    onLive?: () => void,
  ): CliArchiveDependencies {
    const { archive } = this.deps;
    const { updateLive } = archive;
    let first = true;
    // The session this command read, for the steps that are not given it.
    let read: ArchiveSession | undefined;
    return {
      ...archive,
      env: { LCARS_SESSION_ID: sessionId },
      repos: this.deps.allowlist(),
      onLiveStart: onLive,
      changes: (file) => this.deps.changes(file, signal),
      getSession: async (id) => {
        const session = await archive.getSession(id);
        const live = session?.cliTranscriptArchive?.live;
        // The operator's own foreground follow keeps its window.
        const foreign =
          first &&
          live !== undefined &&
          Date.parse(live.expiresAt) > this.deps.now();
        if (session && this.admits(session) && !foreign) {
          first = false;
          read = session;
          return session;
        }
        onExcluded();
        return undefined;
      },
      ...(updateLive && {
        // Removing the window is always allowed; keeping it is not.
        updateLive: (session, previous, next) =>
          next && !this.mayPublish(session)
            ? Promise.resolve(false)
            : updateLive(session, previous, next),
      }),
      claim: async (session, captureId) => {
        if (!this.mayPublish(session)) throw new Error('consent-changed');
        await archive.claim(session, captureId);
      },
      // The claim is a round trip to the store: the consent can be
      // withdrawn while it is pending, and the transcript must then never
      // reach storage. The command settles its claim when this throws.
      upload: async (object, stream, bytes) => {
        if (!read || !this.mayPublish(read)) throw new Error('consent-changed');
        await archive.upload(object, stream, bytes);
      },
      publish: async (session, captureId, uri, expiresAt) => {
        if (this.mayPublish(session))
          return archive.publish(session, captureId, uri, expiresAt);
        // Not a superseding capture: nothing else will settle this claim,
        // so an ended session would stay pending with no upload running.
        await archive.fail(session, captureId).catch(() => undefined);
        return false;
      },
    };
  }

  private follow(sessionId: string, file: string, scope: string): void {
    const abort = new AbortController();
    let excluded = false;
    const follower: Follower = {
      file,
      scope,
      abort,
      live: false,
      done: Promise.resolve(),
    };
    const deps = this.sessionDeps(
      sessionId,
      abort.signal,
      () => {
        excluded = true;
      },
      () => {
        follower.live = true;
        this.retries.delete(sessionId);
      },
    );
    follower.done = (async () => {
      const ok = await this.deps
        .run(['--consent', file, '--follow'], deps)
        .then(
          (result) => result.ok,
          () => false,
        );
      this.followers.delete(sessionId);
      if (ok && follower.stopped) {
        this.retries.delete(sessionId);
        if (follower.stopped === 'ended') this.snapshot(sessionId, file);
        return;
      }
      // It failed, was excluded, or its file was replaced under it.
      const attempts = (this.retries.get(sessionId)?.attempts ?? 0) + 1;
      const delay = Math.min(
        SHARE_RETRY_INITIAL_MS * 2 ** (attempts - 1),
        SHARE_RETRY_MAX_MS,
      );
      const quiet = excluded || ok || follower.stopped !== undefined;
      this.retries.set(sessionId, {
        attempts,
        nextAt: this.deps.now() + delay,
        excluded: quiet,
      });
      if (!quiet)
        this.deps.log({
          level: 'warn',
          msg: 'transcript follow failed; retrying',
          sessionId,
          retryInMs: delay,
        });
    })();
    this.followers.set(sessionId, follower);
  }

  private snapshot(sessionId: string, file: string): void {
    const never = new AbortController();
    let excluded = false;
    const deps = this.sessionDeps(sessionId, never.signal, () => {
      excluded = true;
    });
    const task = (async () => {
      let abandoned = this.stopping > 0;
      const archived =
        !abandoned &&
        (await this.deps.run(['--consent', file], deps).then(
          (result) => result.ok,
          () => false,
        ));
      abandoned ||= this.stopping > 0;
      // A stop, or consent that no longer covers it, archives nothing;
      // neither is a failure.
      if (
        !archived &&
        (abandoned || excluded || !this.admitsLocally(sessionId))
      )
        return;
      const outcome: SnapshotOutcome = archived ? 'archived' : 'failed';
      this.deps.log({
        level: archived ? 'info' : 'warn',
        msg: SHARER_SNAPSHOT_MSG,
        sessionId,
        outcome,
      });
    })();
    this.snapshots.add(task);
    void task.finally(() => this.snapshots.delete(task));
  }

  private admitsLocally(sessionId: string): boolean {
    return (
      this.scope() !== undefined &&
      this.seenInScope(this.deps.readSession(sessionId))
    );
  }
}

export interface RunTranscriptSharerOptions {
  readonly sharer: TranscriptSharer;
  /** Aborted by a termination signal or a lost parent. */
  readonly signal: AbortSignal;
  readonly sleep: (ms: number, signal: AbortSignal) => Promise<void>;
}

/** Tick until consent is withdrawn or the process is told to stop. */
export async function runTranscriptSharer({
  sharer,
  signal,
  sleep,
}: RunTranscriptSharerOptions): Promise<void> {
  try {
    while (!signal.aborted && (await sharer.tick())) {
      await sleep(SHARER_TICK_MS, signal);
    }
  } finally {
    await sharer.stop();
  }
}
