import * as fs from 'node:fs';
import * as path from 'node:path';

import {
  type SessionAgent,
  TRANSCRIPT_ARCHIVE_RETENTION_DAYS,
} from '@agent-lcars/telemetry';
import { z } from 'zod';

import { writeJsonAtomic } from '../atomic-file';
import type { SourceSession } from './source-session';

const DAY_MS = 24 * 60 * 60 * 1000;
const MINUTE_MS = 60 * 1000;
/** Upload once a session has been quiet this long… */
const QUIET_MS = 10 * MINUTE_MS;
/** …or longer for a large one that was uploaded before, as all of it is sent
 * again… */
const QUIET_MS_PER_MB = 2 * MINUTE_MS;
/** …or once its oldest change has waited this long. */
const MAX_WAIT_MS = 4 * 60 * MINUTE_MS;
const GAP_RECHECK_MS = DAY_MS;

export const GAP_REASONS = [
  'excluded',
  'held_back',
  'too_large',
  'shrunk',
  'duplicate_id',
  'unreadable',
] as const;
export type GapReason = (typeof GAP_REASONS)[number];

const sessionRecord = z.object({
  /** The source version last uploaded. */
  uploaded: z.string().optional(),
  uploadedAt: z.number().optional(),
  uploadedBytes: z.number().optional(),
  gap: z
    .object({
      reason: z.enum(GAP_REASONS),
      version: z.string(),
      /** The exclusions it was judged by. */
      exclusions: z.string(),
      at: z.number(),
    })
    .optional(),
  /** Never looked at again. */
  settled: z.enum(['deleted', 'before_start']).optional(),
  /** Time of the oldest change not uploaded. */
  waitingSince: z.number().optional(),
  seenAt: z.number(),
});
export type SessionRecord = z.infer<typeof sessionRecord>;

const ledgerFile = z.object({
  version: z.literal(1),
  lastSuccessAt: z.number().optional(),
  sessions: z.record(z.string(), sessionRecord),
});

export type SessionStanding =
  | { state: 'uploaded' | 'settled' | 'expired' }
  | { state: 'gap'; reason: GapReason }
  | { state: 'waiting' | 'due'; since: number };

export function archiveLedgerPath(home: string): string {
  return path.join(home, '.local/state/agent-lcars/transcript-archive.json');
}

/** What this host has uploaded. Losing it costs only repeated uploads, so a
 * missing or damaged file starts empty. */
export class ArchiveLedger {
  lastSuccessAt: number | undefined;
  private readonly sessions: Map<string, SessionRecord>;

  constructor(private readonly filePath: string) {
    let stored: z.infer<typeof ledgerFile> | undefined;
    try {
      stored = ledgerFile.safeParse(
        JSON.parse(fs.readFileSync(filePath, 'utf8')),
      ).data;
    } catch {
      // Starts empty.
    }
    this.lastSuccessAt = stored?.lastSuccessAt;
    this.sessions = new Map(Object.entries(stored?.sessions ?? {}));
  }

  /** Where a session stands, noting a change seen for the first time. */
  look(
    session: SourceSession,
    exclusions: string,
    now: number,
  ): SessionStanding {
    const key = sessionKey(session);
    const record = this.sessions.get(key);
    if (
      !record?.uploaded &&
      session.changedAt < now - TRANSCRIPT_ARCHIVE_RETENTION_DAYS * DAY_MS
    )
      return { state: 'expired' };
    const next: SessionRecord = { ...record, seenAt: now };
    this.sessions.set(key, next);
    if (next.settled) return { state: 'settled' };
    if (next.uploaded === session.version) {
      delete next.waitingSince;
      return { state: 'uploaded' };
    }
    const { gap } = next;
    if (
      gap?.version === session.version &&
      gap.exclusions === exclusions &&
      now - gap.at < GAP_RECHECK_MS
    )
      return { state: 'gap', reason: gap.reason };
    const changedAt = Math.min(session.changedAt, now);
    const since = (next.waitingSince ??= changedAt);
    const quiet = Math.max(
      QUIET_MS,
      ((next.uploadedBytes ?? 0) / 1e6) * QUIET_MS_PER_MB,
    );
    const due = now - changedAt >= quiet || now - since >= MAX_WAIT_MS;
    return { state: due ? 'due' : 'waiting', since };
  }

  uploaded(session: SourceSession, bytes: number, now: number): void {
    this.sessions.set(sessionKey(session), {
      uploaded: session.version,
      uploadedAt: now,
      uploadedBytes: bytes,
      seenAt: now,
    });
  }

  gap(
    session: SourceSession,
    reason: GapReason,
    exclusions: string,
    now: number,
  ): void {
    const { waitingSince: _, ...record } = this.record(session, now);
    this.sessions.set(sessionKey(session), {
      ...record,
      gap: { reason, version: session.version, exclusions, at: now },
    });
  }

  settle(
    session: SourceSession,
    settled: NonNullable<SessionRecord['settled']>,
    now: number,
  ): void {
    this.sessions.set(sessionKey(session), { settled, seenAt: now });
  }

  /** Forgets sessions their agent dropped long ago. */
  save(now: number): void {
    const sessions = [...this.sessions].filter(
      ([, { seenAt }]) =>
        seenAt >= now - TRANSCRIPT_ARCHIVE_RETENTION_DAYS * DAY_MS,
    );
    writeJsonAtomic(this.filePath, {
      version: 1,
      ...(this.lastSuccessAt !== undefined && {
        lastSuccessAt: this.lastSuccessAt,
      }),
      sessions: Object.fromEntries(sessions),
    });
  }

  private record(session: SourceSession, now: number): SessionRecord {
    return this.sessions.get(sessionKey(session)) ?? { seenAt: now };
  }
}

function sessionKey({
  agent,
  sessionId,
}: {
  agent: SessionAgent;
  sessionId: string;
}): string {
  return `${agent}/${sessionId}`;
}
