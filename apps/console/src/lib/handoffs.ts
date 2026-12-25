import 'server-only';

import { deriveItemState, type TaskId } from '@agent-lcars/orchestrator';
import {
  type HandoffAnchor,
  type HandoffRecord,
  handoffRecordSchema,
  handoffStanding,
  type HandoffView,
  type RecordHandoffInput,
  type ReleaseHandoffInput,
  sameHandoffRecord,
  storedWorkPayloadSchema,
  workRepository,
} from '@agent-lcars/work';

import type { AnchorSessionReads } from './anchor-sessions';
import type { CliSession } from './cli-sessions';
import { type HandoffRemoval, SESSION_HANDOFFS_LISTED } from './handoff-store';
import type { OrchestratorRouteDeps } from './orchestrator-routes';

/**
 * Local and fleet handoff (docs/lifecycle-systems.md): reading and writing
 * the record of which side holds a piece of work. How a record changes
 * interactive ownership lives where that ownership is read
 * (`anchor-sessions.ts`).
 */
export interface HandoffContext {
  handoffs: NonNullable<AnchorSessionReads['handoffs']>;
  cliSession: NonNullable<AnchorSessionReads['cliSession']>;
  runtime: {
    store: Pick<OrchestratorRouteDeps['store'], 'readTask' | 'listRuns'>;
  };
  now: () => Date;
}

/** Whose details a view may carry: sessions running in this repository, or
 * every session (`all`, for an admin page). */
export type HandoffScope = { repo: string } | 'all';

/** The repository an anchor's readers are bound to. Work with no repository
 * target covers no session. */
export function handoffScope(
  anchor: HandoffAnchor,
  work?: unknown,
): HandoffScope {
  if (anchor.kind === 'github') return { repo: anchor.repo };
  const parsed = storedWorkPayloadSchema.safeParse(work);
  return { repo: parsed.success ? workRepository(parsed.data.spec) : '' };
}

/**
 * A record with its session's liveness now. The session's host, title,
 * branch and commit are left out unless the session runs in the scope's
 * repository, as the owner answer leaves them out of a session
 * (`anchor-owner.ts`): a session that took over from another checkout
 * describes work the reader's repository binding does not cover.
 */
export function viewHandoff(
  record: HandoffRecord,
  session: CliSession | undefined,
  scope: HandoffScope,
): HandoffView {
  const covered =
    scope === 'all' ||
    (session?.repo !== undefined &&
      `${session.repo.owner}/${session.repo.name}`.toLowerCase() ===
        scope.repo.toLowerCase());
  return {
    anchor: record.anchor,
    to: record.to,
    sessionId: record.sessionId,
    agent: record.agent,
    by: record.by,
    at: record.at,
    ...(covered && {
      host: record.host,
      ...(record.branch && { branch: record.branch }),
      ...(record.sha && { sha: record.sha }),
      ...(session?.title && { title: session.title }),
    }),
    ...(session && { liveness: session.liveness }),
    standing: handoffStanding(record.to, session?.liveness),
  };
}

/** An anchor's record as it is shown, or nothing. A failed read shows
 * nothing: a handoff line is never the reason a page or a query fails. */
export async function readHandoffView(
  reads: Pick<AnchorSessionReads, 'handoffs' | 'cliSession'>,
  anchor: HandoffAnchor,
  scope: HandoffScope,
  onError: (error: unknown) => void = () => undefined,
): Promise<HandoffView | undefined> {
  const { handoffs, cliSession } = reads;
  if (handoffs === undefined || cliSession === undefined) return undefined;
  try {
    const record = await handoffs.get(anchor);
    return (
      record && viewHandoff(record, await cliSession(record.sessionId), scope)
    );
  } catch (error) {
    onError(error);
    return undefined;
  }
}

/** A session's records as its page lists them, newest first. */
export async function readSessionHandoffs(
  reads: Pick<AnchorSessionReads, 'handoffs'>,
  sessionId: string,
  onError: (error: unknown) => void = () => undefined,
): Promise<HandoffRecord[]> {
  try {
    return ((await reads.handoffs?.forSession(sessionId)) ?? []).slice(
      0,
      SESSION_HANDOFFS_LISTED,
    );
  } catch (error) {
    onError(error);
    return [];
  }
}

export const handoffTaskId = (anchor: HandoffAnchor): TaskId =>
  anchor.kind === 'work'
    ? { workId: anchor.id }
    : { repo: anchor.repo, issue: anchor.issue };

export type RecordHandoffResult =
  | { ok: true; handoff: HandoffView }
  | { ok: false; reason: 'not-admitted' | 'session' | 'running' | 'changed' }
  /** Another session's standing record holds the anchor. */
  | { ok: false; reason: 'held'; sessionId: string };

/**
 * Records a handoff. The caller has already authorized the principal for the
 * anchor. Refuses an anchor Console has not admitted, a session that is not
 * a live or idle CLI session, a takeover while the item is running, and,
 * without `replace`, an anchor another session took over and still holds.
 * The record's host and agent come from the session's telemetry. The write
 * is conditional on the record this call read, so two calls cannot both
 * replace it.
 */
export async function recordHandoff(
  context: HandoffContext,
  input: RecordHandoffInput,
  by: string,
): Promise<RecordHandoffResult> {
  const taskId = handoffTaskId(input.anchor);
  const [task, session, existing] = await Promise.all([
    context.runtime.store.readTask(taskId),
    context.cliSession(input.sessionId),
    context.handoffs.get(input.anchor),
  ]);
  if (task === undefined) return { ok: false, reason: 'not-admitted' };
  const running = async () =>
    deriveItemState(task.task, await context.runtime.store.listRuns(taskId)) ===
    'running';
  if (!session || !handoffStanding('session', session.liveness))
    return { ok: false, reason: 'session' };
  if (
    existing?.to === 'session' &&
    existing.sessionId !== input.sessionId &&
    !input.replace
  ) {
    // A holder whose telemetry cannot be read may still be working, so
    // that read fails the call instead of reading as "gone".
    const holder = await context.cliSession(existing.sessionId);
    if (handoffStanding('session', holder?.liveness))
      return { ok: false, reason: 'held', sessionId: existing.sessionId };
  }
  if (input.to === 'session' && (await running()))
    return { ok: false, reason: 'running' };
  const record = handoffRecordSchema.safeParse({
    anchor: input.anchor,
    to: input.to,
    sessionId: input.sessionId,
    host: session.host ?? 'unknown',
    agent: session.agent,
    ...(input.branch && { branch: input.branch }),
    ...(input.sha && { sha: input.sha }),
    by,
    at: context.now().toISOString(),
  } satisfies HandoffRecord);
  // Telemetry this record cannot hold would be stored unreadable.
  if (!record.success) return { ok: false, reason: 'session' };
  if (!(await context.handoffs.put(record.data, existing)))
    return { ok: false, reason: 'changed' };
  // A run admitted since the first look holds the work: the takeover is
  // withdrawn and the record before it put back, unless something has
  // replaced the takeover already.
  if (input.to === 'session' && (await running())) {
    if (existing) await context.handoffs.put(existing, record.data);
    else
      await context.handoffs.remove(input.anchor, (stored) =>
        sameHandoffRecord(stored, record.data),
      );
    return { ok: false, reason: 'running' };
  }
  return {
    ok: true,
    handoff: viewHandoff(
      record.data,
      session,
      handoffScope(input.anchor, task.task.work),
    ),
  };
}

/** Removes an anchor's record: `sessionId`'s own, or with none whoever's. */
export function releaseHandoff(
  context: Pick<HandoffContext, 'handoffs'>,
  input: ReleaseHandoffInput,
): Promise<HandoffRemoval> {
  const { sessionId } = input;
  return context.handoffs.remove(
    input.anchor,
    sessionId === undefined
      ? undefined
      : (record) => record.sessionId === sessionId,
  );
}
