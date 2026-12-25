import { z } from 'zod';

import { agentEventSessionIdSchema } from './agent-events';
import { workIdSchema } from './work-id';

/**
 * Local and fleet handoff (docs/lifecycle-systems.md, "Local and fleet
 * handoff"): the one explicit record of which side holds a piece of work, a
 * local CLI session or the fleet.
 */

/** What a handoff is about: native Work, or a GitHub issue or pull request. */
export const handoffAnchorSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('work'), id: workIdSchema }),
  z.strictObject({
    kind: z.literal('github'),
    repo: z
      .string()
      .max(140)
      .regex(/^[\w.-]+\/[\w.-]+$/u),
    issue: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  }),
]);
export type HandoffAnchor = z.infer<typeof handoffAnchorSchema>;

/** One key per anchor. GitHub names are case-insensitive. */
export function handoffAnchorKey(anchor: HandoffAnchor): string {
  return anchor.kind === 'work'
    ? `work:${anchor.id}`
    : `github:${anchor.repo.toLowerCase()}#${anchor.issue}`;
}

/** An anchor as a person types and reads it: a Work id or `owner/repo#n`. */
export function formatHandoffAnchor(anchor: HandoffAnchor): string {
  return anchor.kind === 'work' ? anchor.id : `${anchor.repo}#${anchor.issue}`;
}

/** The reverse of {@link formatHandoffAnchor}; undefined for anything else. */
export function parseHandoffAnchor(text: string): HandoffAnchor | undefined {
  const github = /^([\w.-]+\/[\w.-]+)#([1-9][0-9]*)$/u.exec(text);
  const parsed = handoffAnchorSchema.safeParse(
    github
      ? { kind: 'github', repo: github[1], issue: Number(github[2]) }
      : { kind: 'work', id: text },
  );
  return parsed.success ? parsed.data : undefined;
}

/** `fleet`: the session gave the work to the fleet. `session`: it took it. */
export const handoffToSchema = z.enum(['fleet', 'session']);
export type HandoffTo = z.infer<typeof handoffToSchema>;

/** A branch name git accepts, without the characters a ref can never hold. */
export const handoffBranchSchema = z
  .string()
  .min(1)
  .max(255)
  .regex(/^(?!-)(?!.*\.\.)(?!.*@\{)[^\s~^:?*[\\\p{Cc}]+(?<![/.])$/u);
export const handoffShaSchema = z.string().regex(/^[a-f0-9]{40}$/u);

/** What a session sends to record a handoff. Its host and agent are not
 * here: Console takes them from the session's own telemetry. */
export const recordHandoffInputSchema = z.strictObject({
  anchor: handoffAnchorSchema,
  to: handoffToSchema,
  sessionId: agentEventSessionIdSchema,
  /** Where the work stood: the checkout's branch and the commit pushed. */
  branch: handoffBranchSchema.optional(),
  sha: handoffShaSchema.optional(),
  /** Replace the standing record of another session that took the anchor
   * over. Without it that record is kept and the call is refused. */
  replace: z.boolean().optional(),
});
export type RecordHandoffInput = z.infer<typeof recordHandoffInputSchema>;

/** With `sessionId`, only that session's record is removed. */
export const releaseHandoffInputSchema = z.strictObject({
  anchor: handoffAnchorSchema,
  sessionId: agentEventSessionIdSchema.optional(),
});
export type ReleaseHandoffInput = z.infer<typeof releaseHandoffInputSchema>;

/**
 * Why a handoff was refused although the request was well formed:
 *
 * - `running`: a run is live on the anchor, which cannot be taken over.
 * - `held`: another session's standing record holds the anchor; `sessionId`
 *   names it.
 * - `changed`: the anchor's record changed while this request was being
 *   answered. Read it and decide again.
 */
export const handoffConflictSchema = z.strictObject({
  reason: z.enum(['running', 'held', 'changed']),
  sessionId: agentEventSessionIdSchema.optional(),
});
export type HandoffConflict = z.infer<typeof handoffConflictSchema>;

/** Whether two records are the same write. */
export function sameHandoffRecord(
  a: Pick<HandoffRecord, 'sessionId' | 'to' | 'at'> | undefined,
  b: Pick<HandoffRecord, 'sessionId' | 'to' | 'at'> | undefined,
): boolean {
  return a === undefined || b === undefined
    ? a === b
    : a.sessionId === b.sessionId && a.to === b.to && a.at === b.at;
}

export const handoffRecordSchema = z.strictObject({
  anchor: handoffAnchorSchema,
  to: handoffToSchema,
  sessionId: agentEventSessionIdSchema,
  host: z.string().min(1).max(128),
  agent: z.string().min(1).max(64),
  branch: handoffBranchSchema.optional(),
  sha: handoffShaSchema.optional(),
  /** The Work principal that recorded it. */
  by: z.string().min(1).max(256),
  at: z.iso.datetime(),
});
export type HandoffRecord = z.infer<typeof handoffRecordSchema>;

/** A record as it is read back. `host`, `branch`, `sha` and `title` are left
 * out when the session does not run in the repository the reader asked
 * about: they describe work that repository does not cover. */
export const handoffViewSchema = handoffRecordSchema.extend({
  host: handoffRecordSchema.shape.host.optional(),
  /** The session's liveness now; absent when its telemetry is gone. */
  liveness: z.enum(['live', 'blocked', 'idle', 'ended', 'stale']).optional(),
  title: z.string().optional(),
  /** Whether the record still holds: always for `fleet`, and for `session`
   * only while that session is live or idle. */
  standing: z.boolean(),
});
export type HandoffView = z.infer<typeof handoffViewSchema>;

/** Whether a record holds, given its session's liveness now. */
export function handoffStanding(
  to: HandoffTo,
  liveness: HandoffView['liveness'],
): boolean {
  return (
    to === 'fleet' ||
    liveness === 'live' ||
    liveness === 'blocked' ||
    liveness === 'idle'
  );
}
