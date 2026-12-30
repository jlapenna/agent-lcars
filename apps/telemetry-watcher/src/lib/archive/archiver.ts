import * as fs from 'node:fs';
import * as path from 'node:path';

import {
  type AvailableTranscriptArchive,
  parseClaudeSubagentPath,
  type SessionAgent,
  type SessionRepository,
  transcriptArchiveExpiry,
  transcriptArchiveTime,
} from '@agent-lcars/telemetry';

import { redactDatabase } from '../antigravity-conversation';
import { secretByteRedactor } from '../runner-secrets';
import { ARCHIVE_SESSION_MSG, type ArchiveStatus } from './archive-status';
import type { ArchiveEntries } from './entry';
import type { ArchiveExclusions, ExclusionVerdict } from './exclusions';
import type { ArchiveFiles } from './files';
import type { ArchiveLedger, GapReason } from './ledger';
import {
  type ReadSession,
  readSession,
  type ReadSessionOptions,
  type StagedFile,
  StartedTooEarly,
} from './read-session';
import { SessionGap } from './session-gap';
import type { SessionSource, SourceSession } from './source-session';
import { withoutSubagents } from './sources';

export const ARCHIVE_PASS_MS = 60 * 60 * 1000;
/** Sooner, after a pass that failed. */
export const ARCHIVE_RETRY_MS = 10 * 60 * 1000;
const MAX_CONSECUTIVE_FAILURES = 3;

export type ArchiveLog = (
  entry: Record<string, unknown> & { level: string; msg: string },
) => void;

export interface ArchiverDeps {
  readonly host: string;
  readonly bucket: string;
  readonly agents: readonly SessionAgent[];
  readonly sources: readonly SessionSource[];
  readonly startedAfter: Date;
  readonly stagingDirectory: string;
  readonly ledger: ArchiveLedger;
  readonly files: ArchiveFiles;
  readonly entries: ArchiveEntries;
  /** Both throw when the file cannot be read, which stops the pass. */
  readonly readExclusions: () => ArchiveExclusions;
  readonly loadSecrets: () => string[];
  readonly checkExclusions: (
    cwds: readonly string[],
    exclusions: ArchiveExclusions,
  ) => Promise<ExclusionVerdict>;
  readonly resolveRepo: (cwd: string) => Promise<SessionRepository | undefined>;
  readonly now: () => number;
  readonly log: ArchiveLog;
  readonly signal: AbortSignal;
}

type Outcome =
  | { kind: 'uploaded'; bytes: number }
  | { kind: 'gap'; reason: GapReason }
  | { kind: 'settled'; why: 'deleted' | 'before_start' }
  /** Moved or changed while it was read; the next pass sees it again. */
  | { kind: 'moved' };

type Redactor = Pick<ReadSessionOptions, 'redact' | 'redactDatabase'>;

/** A failure outside this host, whose message holds no transcript text. */
class RemoteError extends Error {}
const remote = async <T>(step: string, call: Promise<T>): Promise<T> => {
  try {
    return await call;
  } catch (error) {
    throw new RemoteError(
      `${step}: ${error instanceof Error ? error.message.slice(0, 300) : 'failed'}`,
    );
  }
};

export class SessionArchiver {
  constructor(private readonly deps: ArchiverDeps) {}

  /** Sessions of the last pass that changed while they were read. */
  readonly moved = new Set<string>();

  /** Uploads every session that is due, or only the `asked` ones, which need
   * not wait. Never throws. */
  async pass(asked?: ReadonlySet<string>): Promise<ArchiveStatus> {
    const { deps } = this;
    let state: ArchiveStatus['state'] = 'running';
    try {
      if (!(await this.uploadDue(asked))) state = 'failed';
      else if (!asked && !deps.signal.aborted)
        deps.ledger.lastSuccessAt = deps.now();
      deps.ledger.save(deps.now());
    } catch (error) {
      state = 'failed';
      deps.log({
        level: 'error',
        msg: 'session archive pass failed',
        reason: reasonOf(error),
      });
    }
    return this.status(state);
  }

  private exclusionsKey = '';
  /** Whether every agent's sessions could be listed in this pass. */
  private listed = true;

  /** One agent's unreadable list must not hold up the others. */
  private list(source: SessionSource): SourceSession[] {
    try {
      return source.list();
    } catch (error) {
      this.listed = false;
      this.deps.log({
        level: 'error',
        msg: 'session list cannot be read',
        agent: source.agent,
        reason: reasonOf(error),
      });
      return [];
    }
  }

  private due(
    asked?: ReadonlySet<string>,
  ): { session: SourceSession; since: number }[] {
    const { deps } = this;
    return deps.sources
      .filter(({ agent }) => deps.agents.includes(agent))
      .flatMap((source) => this.list(source))
      .filter(
        ({ sessionId, changedAt }) =>
          changedAt >= deps.startedAfter.getTime() &&
          (!asked || asked.has(sessionId)),
      )
      .flatMap((session) => {
        const standing = deps.ledger.look(
          session,
          this.exclusionsKey,
          deps.now(),
        );
        return standing.state === 'due' ||
          (asked && standing.state === 'waiting')
          ? [{ session, since: standing.since }]
          : [];
      })
      .sort((a, b) => a.since - b.since);
  }

  private status(state: ArchiveStatus['state']): ArchiveStatus {
    const { deps } = this;
    const status: ArchiveStatus = {
      state,
      waitingSince: {},
      gaps: {},
      ...(deps.ledger.lastSuccessAt !== undefined && {
        lastSuccessAt: deps.ledger.lastSuccessAt,
      }),
    };
    for (const source of deps.sources) {
      const { agent } = source;
      if (!deps.agents.includes(agent)) continue;
      status.waitingSince[agent] = 0;
      status.gaps[agent] = {};
      let sessions: SourceSession[];
      try {
        sessions = source.list();
      } catch {
        // The pass already failed on it.
        continue;
      }
      for (const session of sessions) {
        if (session.changedAt < deps.startedAfter.getTime()) continue;
        const standing = deps.ledger.look(
          session,
          this.exclusionsKey,
          deps.now(),
        );
        if (standing.state === 'due') {
          status.waitingSince[agent] = Math.min(
            standing.since,
            status.waitingSince[agent] || Infinity,
          );
        } else if (standing.state === 'gap') {
          const gaps = status.gaps[agent];
          gaps[standing.reason] = (gaps[standing.reason] ?? 0) + 1;
        }
      }
    }
    return status;
  }

  /** False when uploads do not work. */
  private async uploadDue(asked?: ReadonlySet<string>): Promise<boolean> {
    const { deps } = this;
    this.moved.clear();
    this.listed = true;
    fs.rmSync(deps.stagingDirectory, { recursive: true, force: true });
    this.exclusionsKey = JSON.stringify(deps.readExclusions());
    const secrets = deps.loadSecrets();
    const redactor: Redactor = {
      redact: secretByteRedactor(secrets),
      redactDatabase: (file) => redactDatabase(file, secrets),
    };
    let consecutive = 0;
    let failed = 0;
    let uploaded = 0;
    for (const { session } of this.due(asked)) {
      if (deps.signal.aborted) return true;
      const started = deps.now();
      const about = {
        msg: ARCHIVE_SESSION_MSG,
        agent: session.agent,
        sessionId: session.sessionId,
      };
      try {
        const outcome = await this.archive(session, redactor);
        const now = deps.now();
        if (outcome.kind === 'uploaded') {
          deps.ledger.uploaded(session, outcome.bytes, now);
          consecutive = 0;
          uploaded += 1;
          deps.log({
            level: 'info',
            ...about,
            outcome: 'uploaded',
            bytes: outcome.bytes,
            durationMs: now - started,
          });
        } else if (outcome.kind === 'gap') {
          deps.ledger.gap(session, outcome.reason, this.exclusionsKey, now);
          deps.log({
            level: 'info',
            ...about,
            outcome: 'gap',
            reason: outcome.reason,
          });
        } else if (outcome.kind === 'settled') {
          deps.ledger.settle(session, outcome.why, now);
        } else this.moved.add(session.sessionId);
        deps.ledger.save(now);
      } catch (error) {
        if (error instanceof PassStopped) throw error;
        failed += 1;
        consecutive += 1;
        deps.log({
          level: 'error',
          ...about,
          outcome: 'failed',
          reason: reasonOf(error),
        });
        if (consecutive >= MAX_CONSECUTIVE_FAILURES) return false;
      } finally {
        fs.rmSync(deps.stagingDirectory, { recursive: true, force: true });
      }
    }
    return this.listed && (failed === 0 || uploaded > 0);
  }

  private async archive(
    listed: SourceSession,
    redactor: Redactor,
  ): Promise<Outcome> {
    const { deps } = this;
    const { agent, sessionId } = listed;
    const folder = `hosts/${deps.host}/${agent}/${sessionId}/`;
    const address = (name: string) => `gs://${deps.bucket}/${folder}${name}`;

    const { archive: existing, deletedSubagents } = await remote(
      'entry',
      deps.entries.read(
        sessionId,
        listed.companions.flatMap(
          (file) => parseClaudeSubagentPath(file.path)?.sessionId ?? [],
        ),
      ),
    );
    if (existing?.status === 'deleted') {
      await this.remove(folder, listed);
      return { kind: 'settled', why: 'deleted' };
    }
    const session = withoutSubagents(listed, new Set(deletedSubagents));
    await this.remove(folder, listed, session);

    // The copy's time: it may lack anything written from here on, so that can
    // still be asked for.
    const now = new Date(deps.now());
    let read: ReadSession;
    try {
      read = await readSession(session, {
        ...redactor,
        stageDirectory: deps.stagingDirectory,
        startedAfter: deps.startedAfter,
      });
    } catch (error) {
      if (error instanceof SessionGap)
        return { kind: 'gap', reason: error.reason };
      if (error instanceof StartedTooEarly)
        return { kind: 'settled', why: 'before_start' };
      if ((error as NodeJS.ErrnoException).code === 'ENOENT')
        return { kind: 'moved' };
      throw error;
    }

    // A copy another host or a runner made is not this file's earlier self.
    if (
      existing?.mainFile === address(session.main.name) &&
      read.sourceBytes < existing.sourceBytes * (session.capture ? 0.5 : 1)
    )
      return { kind: 'gap', reason: 'shrunk' };

    let exclusions: ArchiveExclusions;
    try {
      exclusions = deps.readExclusions();
    } catch (error) {
      throw new PassStopped(reasonOf(error));
    }
    this.exclusionsKey = JSON.stringify(exclusions);
    const verdict = await deps.checkExclusions(read.cwds, exclusions);
    if (verdict !== 'allowed') return { kind: 'gap', reason: verdict };

    const customTime = transcriptArchiveTime(read.summary.lastActivityAt, now);
    const bytes = read.files.reduce((sum, file) => sum + file.bytes, 0);
    const describe = (
      file: StagedFile,
      total: number,
      sourceBytes: number,
    ): AvailableTranscriptArchive => ({
      status: 'available',
      mainFile: address(file.name),
      folder: address(''),
      bytes: total,
      sourceBytes,
      uploadedAt: now.toISOString(),
      expiresAt: transcriptArchiveExpiry(customTime),
    });
    const [main] = read.files;
    if (!main) return { kind: 'gap', reason: 'unreadable' };
    // The main file last, so it never names companions that are not there.
    for (const file of [...read.files].reverse())
      await remote(
        'upload',
        deps.files.upload(`${folder}${file.name}`, file, customTime),
      );

    const { cwd } = read.summary;
    const repo = cwd ? await deps.resolveRepo(cwd) : undefined;
    const recorded = await remote(
      'entry',
      deps.entries.record({
        summary: { ...read.summary, host: deps.host, ...(repo && { repo }) },
        archive: describe(main, bytes, read.sourceBytes),
        subagents: read.subagents.map(({ sessionId: id, file }) => ({
          sessionId: id,
          archive: describe(file, file.bytes, file.bytes),
        })),
      }),
    );
    if (recorded === 'deleted') {
      await this.remove(folder, listed);
      return { kind: 'settled', why: 'deleted' };
    }
    await this.remove(
      folder,
      session,
      withoutSubagents(session, new Set(recorded.deletedSubagents)),
    );
    return { kind: 'uploaded', bytes };
  }

  /** Removes any uploaded copy of the files of `session` that `keep` lacks.
   * The session stays due if this fails, so the next pass repeats it. */
  private async remove(
    folder: string,
    session: SourceSession,
    keep?: SourceSession,
  ): Promise<void> {
    const kept = new Set(keep && [keep.main, ...keep.companions]);
    for (const file of [session.main, ...session.companions])
      if (!kept.has(file))
        await remote('remove', this.deps.files.remove(`${folder}${file.name}`));
  }
}

/** The exclusions became unreadable, so no other session may go either. */
class PassStopped extends Error {}

/** Never a local error's message, which can quote a file. */
function reasonOf(error: unknown): string {
  if (error instanceof RemoteError || error instanceof PassStopped)
    return error.message;
  if (!(error instanceof Error)) return 'error';
  const code = (error as NodeJS.ErrnoException).code;
  if (code) return String(code);
  return /^(?:archive exclusions|sign-in file) /u.test(error.message)
    ? error.message
    : error.name;
}

export function archiveStagingDirectory(home: string): string {
  return path.join(home, '.local/state/agent-lcars/archive-staging');
}
