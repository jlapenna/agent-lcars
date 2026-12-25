import { isClaudeSubagentSessionId } from '@agent-lcars/telemetry';

import type {
  ArchiveSession,
  CliArchiveDependencies,
} from './cli-archive-types';
import type { HookSessionState } from './hook/hook-state';
import {
  consentCovers,
  type TranscriptSharingConsent,
} from './transcript-sharing-consent';

/** How often the sharer looks at this host's sessions. */
export const SHARER_TICK_MS = 10_000;
/** The least time between two uploads of one session's live window. Nobody
 * may be watching, so it is slower than the foreground command. */
export const STANDING_UPLOAD_COOLDOWN_MS = 30_000;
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
  /** Sessions whose hooks reported recently. */
  readonly listSessions: () => readonly HookSessionState[];
  /** The per-session archive command's own dependencies. */
  readonly archive: CliArchiveDependencies;
  readonly run: ArchiveCommand;
  readonly changes: (file: string, signal: AbortSignal) => AsyncIterable<void>;
  readonly now: () => number;
  readonly log: (entry: SharerLogEntry) => void;
}

interface Follower {
  readonly file: string;
  readonly consent: string;
  readonly abort: AbortController;
  /** Its live window is published. */
  live: boolean;
  /** Why the sharer stopped it; unset when it stopped by itself. */
  stopped?: 'ended' | 'withdrawn';
  done: Promise<void>;
}

interface Retry {
  attempts: number;
  nextAt: number;
  /** The consent, the allowlist or the operator's revoke keeps it unshared;
   * that is not a failure. */
  readonly excluded: boolean;
}

const FOLLOWED_RUNTIMES = new Set(['claude', 'codex', 'agy']);

const consentKey = (consent: TranscriptSharingConsent) =>
  JSON.stringify([consent.repos, consent.grantedAt]);

function followable(
  state: HookSessionState,
): state is HookSessionState & { transcriptPath: string } {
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
 * command's.
 */
export class TranscriptSharer {
  private readonly followers = new Map<string, Follower>();
  private readonly retries = new Map<string, Retry>();
  private readonly snapshots = new Set<Promise<void>>();
  private lastStatus = '';

  constructor(private readonly deps: TranscriptSharerDeps) {}

  /** One look at the consent and the sessions. Resolves false once consent
   * is gone and every follower has stopped. */
  async tick(): Promise<boolean> {
    const consent = this.deps.readConsent();
    if (!consent) {
      await this.stop();
      return false;
    }
    const key = consentKey(consent);
    const eligible = new Map<
      string,
      HookSessionState & { transcriptPath: string }
    >();
    for (const state of this.deps.listSessions()) {
      if (followable(state)) eligible.set(state.sessionId, state);
    }
    for (const [sessionId, follower] of this.followers) {
      const state = eligible.get(sessionId);
      if (follower.stopped) continue;
      if (follower.consent !== key) {
        // The scope changed: stop, and start again if it is still covered.
        follower.stopped = 'withdrawn';
        follower.abort.abort();
      } else if (!state || state.transcriptPath !== follower.file) {
        follower.stopped = 'ended';
        follower.abort.abort();
      }
    }
    for (const sessionId of this.retries.keys()) {
      if (!eligible.has(sessionId)) this.retries.delete(sessionId);
    }
    const now = this.deps.now();
    for (const [sessionId, state] of eligible) {
      if (this.followers.has(sessionId)) continue;
      const retry = this.retries.get(sessionId);
      if (retry && retry.nextAt > now) continue;
      this.follow(sessionId, state.transcriptPath, key);
    }
    this.reportStatus();
    return true;
  }

  /** Stop every follower, removing its live window, and archive nothing. */
  async stop(): Promise<void> {
    for (const follower of this.followers.values()) {
      follower.stopped ??= 'withdrawn';
      follower.abort.abort();
    }
    await Promise.all(
      [...this.followers.values()].map((follower) => follower.done),
    );
    await Promise.all(this.snapshots);
    this.retries.clear();
    this.reportStatus();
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

  /** The archive command's dependencies, narrowed to one session the
   * standing consent still covers. */
  private sessionDeps(
    sessionId: string,
    signal: AbortSignal,
    onExcluded: () => void,
    onLive?: () => void,
  ): CliArchiveDependencies {
    const { archive } = this.deps;
    return {
      ...archive,
      env: { LCARS_SESSION_ID: sessionId },
      onLiveStart: onLive,
      changes: (file) => this.deps.changes(file, signal),
      getSession: async (id) => {
        const session = await archive.getSession(id);
        if (session && this.admits(session)) return session;
        onExcluded();
        return undefined;
      },
    };
  }

  private admits(session: ArchiveSession): boolean {
    const consent = this.deps.readConsent();
    return (
      consent !== undefined &&
      session.repo !== undefined &&
      consentCovers(consent, session.repo) &&
      // `lcars session archive --revoke` keeps a session unshared until the
      // operator consents for it again.
      session.cliTranscriptArchive?.status !== 'expired'
    );
  }

  private follow(sessionId: string, file: string, consent: string): void {
    const abort = new AbortController();
    let excluded = false;
    const follower: Follower = {
      file,
      consent,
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
      this.retries.set(sessionId, {
        attempts,
        nextAt: this.deps.now() + delay,
        excluded: excluded || ok,
      });
      if (!excluded && !ok)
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
    const deps = this.sessionDeps(sessionId, never.signal, () => undefined);
    const task = (async () => {
      const outcome: SnapshotOutcome = await this.deps
        .run(['--consent', file], deps)
        .then(
          (result) => (result.ok ? 'archived' : 'failed'),
          () => 'failed',
        );
      this.deps.log({
        level: outcome === 'archived' ? 'info' : 'warn',
        msg: SHARER_SNAPSHOT_MSG,
        sessionId,
        outcome,
      });
    })();
    this.snapshots.add(task);
    void task.finally(() => this.snapshots.delete(task));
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
