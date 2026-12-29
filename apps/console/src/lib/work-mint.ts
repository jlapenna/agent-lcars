import 'server-only';

import type { TrackerIssue } from '@agent-lcars/dispatch-contracts';
import { logger } from '@agent-lcars/logging';
import {
  isRefusal,
  type ScheduleStore,
  type Task,
  withFullRunMessages,
  withRunEvidence,
} from '@agent-lcars/orchestrator';
import type { SessionDoc } from '@agent-lcars/telemetry';
import {
  storedWorkPayloadSchema,
  storedWorkSpecSchema,
  type WorkOrigin,
  type WorkSpec,
} from '@agent-lcars/work';
import { type ItemSessionView, toItemView } from '@agent-lcars/work/derive';
import { ORPCError } from '@orpc/server';

import type { AnchorSessionReads } from './anchor-sessions';
import { withHandoffActions } from './handoff-summary-work';
import { withItemRunIssues } from './item-run-issues';
import { itemTimeline } from './item-timeline';
import type { OrchestratorRouteDeps } from './orchestrator-routes';
import type { AgentProfile } from './repository-agent-runs';
import type { AgentStore } from './repository-agent-store';
import type { WorkPrincipal } from './work-auth';
import {
  mayAccessStoredWork,
  type WorkAuthority,
  workForbiddenReason,
} from './work-authorization';
import type { WorkGrant } from './work-grants';
import { authorizeProviderFallback } from './work-provider-fallback';

export interface WorkContext {
  /** Server-only guard for a previously displayed operator decision. */
  expectedWork?: { runId: string; state: string };
  expectedProse?: { title: string; description: string };
  deferScheduledDreams?: boolean;
  /** A parked structured question accepts only a validated form answer. */
  awaitingForm?: (id: string, runId: string) => Promise<boolean>;
  /** Resolved by the route from the request's bearer token or session;
   *  `undefined` means "no recognized principal", which every procedure
   *  turns into a 401 through its scope gate. */
  principal?: WorkPrincipal;
  runtime: OrchestratorRouteDeps;
  sessionsFor: (runIds: string[]) => Promise<ItemSessionView[]>;
  /** Reads one session doc by id, for `redispatch`'s `resumeSessionId`
   *  validation (sub-project 6) -- the same read-only telemetry accessor
   *  `sessionsFor` uses, scoped to a single session. */
  getSessionDoc: (sessionId: string) => Promise<SessionDoc | undefined>;
  /** Raw session docs for a set of runs, for `requestReply`'s resume
   *  selection (`work-reply.ts`). Distinct from `sessionsFor`: that one
   *  returns the console's trimmed `ItemSessionView` projection, which
   *  drops `source`/`agent`/`intentId` -- exactly the fields resume
   *  ownership and pipeline matching need. */
  sessionDocsForRuns: (runIds: string[]) => Promise<SessionDoc[] | undefined>;
  /** One repository's recent CLI session telemetry
   *  (`getCliSessions({ repo })`) for the read-only anchor-owner query
   *  (`anchor-owner.ts`). A failed or possibly truncated read is reported in
   *  `warnings`. */
  cliSessions: AnchorSessionReads['cliSessions'];
  /** The CLI sessions that wrote a pull request, for the same query
   *  (`anchor-sessions.ts`). */
  pullRequestAuthors?: AnchorSessionReads['pullRequestAuthors'];
  /** Handoff records and the read of the session one names
   *  (docs/lifecycle-systems.md, "Local and fleet handoff"). */
  handoffs?: AnchorSessionReads['handoffs'];
  cliSession?: AnchorSessionReads['cliSession'];
  /** Schedule storage -- separate from `OrchestratorRouteDeps` on purpose:
   *  a schedule is not a `Task` (see `schedule-store.ts`). */
  scheduleStore: ScheduleStore;
  /** The grant list, injected the way `sessionsFor` is: the schedule tick
   *  handler re-resolves a schedule's `createdBy` principal against it
   *  directly (`grantForPrincipal`), independent of the tick caller's own
   *  principal and separate `work.cron` authority. */
  grants: () => WorkGrant[];
  /** Injected clock: the tick handler's "latest due slot" computation must
   *  be deterministic under test, not tied to wall-clock `Date.now()`. */
  now: () => Date;
  /** Repository-owned agent catalog and operator profiles
   *  (docs/repository-agents.md); production defaults to Firestore and
   *  `AGENT_LCARS_AGENT_PROFILES`. */
  agents?: AgentStore;
  agentProfiles?: () => AgentProfile[];
}

/** Common item lookup for API reads and mutations, before side effects. */
export async function readWorkTask(context: WorkContext, workId: string) {
  const task = await context.runtime.store.readTask({ workId });
  if (
    task !== undefined &&
    !mayAccessStoredWork(context.principal ?? {}, task.task.work)
  )
    throw new ORPCError('FORBIDDEN');
  return task;
}

async function viewOf(context: WorkContext, workId: string, task: Task) {
  const { store } = context.runtime;
  const runs = await store.listRuns({ workId });
  const sessions = await context.sessionsFor(runs.map((run) => run.runId));
  const item = toItemView({
    workId,
    task,
    // One item's view carries every round's whole message; listings keep
    // the inline preview and its `messageOverflow` marker.
    runs: await withFullRunMessages(
      store,
      await withHandoffActions(store, runs),
      (runId) =>
        logger.error(
          'agent-lcars: stored final message unreadable for run %s; serving its preview',
          runId,
        ),
    ),
    sessions,
  });
  return {
    item: { ...item, runs: await withItemRunIssues(store, item.runs, runs) },
    runs,
  };
}

export async function view(context: WorkContext, workId: string, task: Task) {
  return (await viewOf(context, workId, task)).item;
}

/** The item's own read: its view, and what each round's worker saw its
 *  agent do, where one reported it. Only a read waits on that lookup. A
 *  mutation answers with {@link view}, so the confirmation of a change that
 *  has already committed never depends on it. */
export async function viewWithEvidence(
  context: WorkContext,
  workId: string,
  task: Task,
  timeline?: 'full',
) {
  const { item, runs } = await viewOf(context, workId, task);
  const store = context.runtime.store;
  return {
    ...item,
    ...(timeline === 'full'
      ? { timeline: itemTimeline(runs, item, task) }
      : {}),
    runs: await withRunEvidence(store, item.runs, runs, (error) =>
      logger.error(
        'agent-lcars: run evidence unreadable for work %s; serving the item without it: %s',
        workId,
        String(error),
      ),
    ),
  };
}

/** Who a mint's grant is checked against: the caller for `items.create`,
 *  a schedule's `createdBy` for `schedules.tick`. */
export type GrantsPrincipal = WorkAuthority;

/** Shared scope gate for every native Work creation adapter. */
export function isWorkOperatorPrincipal(
  principal: WorkPrincipal | undefined,
): principal is WorkPrincipal {
  return principal?.scopes.has('work.operator') === true;
}

/** All native admission paths use the common resource policy. */
export const forbiddenReason = workForbiddenReason;

/** Both sides go through the same schema first, so the comparison is over
 *  normalized values rather than whatever shape the caller happened to
 *  send. */
export function sameSpec(a: unknown, b: unknown): boolean {
  return (
    JSON.stringify(storedWorkSpecSchema.parse(a)) ===
    JSON.stringify(storedWorkSpecSchema.parse(b))
  );
}

export type MintOutcome =
  | { kind: 'forbidden'; message: string }
  | { kind: 'conflict'; message: string }
  | { kind: 'start-passed'; message: string }
  | { kind: 'existing'; task: Task }
  | { kind: 'minted'; task: Task };

/**
 * Shared by `items.create` and `schedules.tick` (extracted from
 * `items.create`'s body, #1502 sub-project 3): read-or-create-by-id,
 * grant-checked. `id` is the work item id (a client ULID for
 * `create`, `slotItemId(scheduleId, slot)` for a tick); `grantsPrincipal`
 * is who the pipeline/repo grant is checked against.
 */
export async function mintItem(
  context: Pick<WorkContext, 'runtime'>,
  input: {
    id: string;
    spec: WorkSpec;
    origin: WorkOrigin;
    issue?: TrackerIssue;
    params?: Record<string, string>;
    requestId?: string;
    grantsPrincipal: GrantsPrincipal;
    /** Earliest start of the first run (libs/work/README.md, "Start time"). */
    startAt?: string;
  },
): Promise<MintOutcome> {
  const forbidden = forbiddenReason(input.grantsPrincipal, input.spec);
  if (forbidden !== undefined) return { kind: 'forbidden', message: forbidden };

  // Run times are compared as text, so store the one canonical UTC form.
  const startAt =
    input.startAt === undefined
      ? undefined
      : new Date(input.startAt).toISOString();
  const matches = (payload: unknown) => {
    const stored = storedWorkPayloadSchema.parse(payload);
    return sameSpec(stored.spec, input.spec) && stored.startAt === startAt;
  };
  const conflict = {
    kind: 'conflict' as const,
    message: `item ${input.id} already exists with a different spec or start time`,
  };

  const existing = await context.runtime.store.readTask({ workId: input.id });
  if (existing !== undefined) {
    if (!matches(existing.task.work)) return conflict;
    return { kind: 'existing', task: existing.task };
  }
  if (startAt !== undefined && Date.parse(startAt) <= Date.now()) {
    return {
      kind: 'start-passed',
      message: `start time ${startAt} has already passed`,
    };
  }

  // Intake is durable even when workers are full. QueueExecutor reserves
  // execution capacity before claiming; queued runs do not expire.

  const outcome = await context.runtime.orchestrator.request({
    taskId: { workId: input.id },
    requestId: input.requestId ?? input.id,
    pipeline: input.spec.pipeline,
    priority: input.spec.priority,
    providerFallback: authorizeProviderFallback(
      input.grantsPrincipal,
      input.spec.pipeline,
      input.spec.fallbackPipelines,
    ),
    params: input.params ?? { mode: 'implement' },
    ...(startAt === undefined ? {} : { startAt }),
    work: {
      origin: input.origin,
      spec: input.spec,
      ...(startAt === undefined ? {} : { startAt }),
    },
    ...(input.issue === undefined ? {} : { issue: input.issue }),
    // This comparison must execute in the store transaction. Two native
    // creates can both observe an absent Task above; the loser must not mint
    // a Run against the winner's immutable Work specification.
    isStoredWorkCompatible: matches,
  });
  if (isRefusal(outcome)) {
    if (outcome.reason === 'work-spec-mismatch') return conflict;
    return { kind: 'conflict', message: outcome.reason };
  }
  await context.runtime.drain();
  return { kind: 'minted', task: outcome.task };
}
