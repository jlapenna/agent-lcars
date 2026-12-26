import 'server-only';

import { fleetTriageReportSchema } from '@agent-lcars/dispatch-contracts';
import { logger } from '@agent-lcars/logging';
import {
  type OrchestratorStore,
  readFullRunMessage,
  type TaskId,
  taskKey,
  type VersionedTask,
  withFullRunMessages,
} from '@agent-lcars/orchestrator';
import { isInternalWork, isSourceManagedWork } from '@agent-lcars/work';
import { toWorkSummary } from '@agent-lcars/work/derive';

import {
  type NativeDecisionCard,
  nativeReportRun,
  REPORT_INBOX_WINDOW_MS,
} from '../app/inbox-card';
import { agentEventSubscriptionStore } from './agent-event-store';
import { reportsNoFailure } from './factory';
import { readHandoffActions } from './handoff-summary-work';
import { shareInFlight } from './in-flight';
import { readNativeEventWait } from './native-event-wait';
import type { WorkPrincipal } from './work-auth';
import { forbiddenReason } from './work-mint';

/** Native tasks read per page: a page holds the whole current set (about 440
 * tasks on 2026-11-25) rather than 200. */
const NATIVE_TASK_PAGE = 1000;

/** Scan bounded datastore pages so older human decisions never disappear
 * behind newer completed work. GitHub parks use their existing projection,
 * giving an anchor represented by both a task and a label exactly one row.
 * A report that settled within REPORT_INBOX_WINDOW_MS is listed too; older
 * ones stay readable from Work. */
export function getNativeInboxCards(
  store: OrchestratorStore,
  principal: WorkPrincipal | undefined,
  selectedItemKey?: string,
  now?: number,
): Promise<NativeDecisionCard[]> {
  // Bridge and the frame's inbox count read the same cards at the same
  // moment; share a read in flight (in-flight.ts). Cards depend on the
  // principal (Reply), so its grant is part of the key.
  if (selectedItemKey !== undefined || now !== undefined)
    return readNativeInboxCards(store, principal, selectedItemKey, now);
  const grant = principal
    ? JSON.stringify([
        principal.principal,
        [...principal.scopes].sort(),
        [...principal.pipelines].sort(),
        principal.sourceRepository ?? null,
      ])
    : 'anonymous';
  return shareInFlight(`native-inbox-cards:${grant}`, () =>
    readNativeInboxCards(store, principal),
  );
}

async function readNativeInboxCards(
  store: OrchestratorStore,
  principal: WorkPrincipal | undefined,
  selectedItemKey?: string,
  now = Date.now(),
): Promise<NativeDecisionCard[]> {
  const cards: NativeDecisionCard[] = [];
  for (const work of await inboxCandidates(store, selectedItemKey, now)) {
    const card = await cardFor(store, principal, work, selectedItemKey, now);
    if (card) cards.push(card);
  }
  return cards;
}

/**
 * The native items that can produce a card, newest first. Without a selected
 * item that is only a parked task, or one whose run reported within the Inbox
 * window, so neither old reports nor GitHub-anchored parks are read. A
 * selected item may be any task, so it keeps the full scan.
 */
async function inboxCandidates(
  store: OrchestratorStore,
  selectedItemKey: string | undefined,
  now: number,
): Promise<ReturnType<typeof toWorkSummary>[]> {
  if (selectedItemKey !== undefined)
    return withRuns(store, await nativeTasks(store));
  const [parked, reports] = await Promise.all([
    nativeTasks(store, 'parked'),
    store.listRunRefsWithSummary(
      'report',
      new Date(now - REPORT_INBOX_WINDOW_MS).toISOString(),
    ),
  ]);
  const byKey = new Map(
    parked.map((entry) => [taskKey(entry.task.task), entry]),
  );
  const reported = new Map<string, TaskId>();
  for (const { task } of reports)
    if ('workId' in task && !byKey.has(taskKey(task)))
      reported.set(taskKey(task), task);
  if (reported.size > 0)
    for (const [key, entry] of await store.readTasks([...reported.values()]))
      byKey.set(key, entry);
  return withRuns(
    store,
    [...byKey.values()].sort((a, b) => workIdOf(b).localeCompare(workIdOf(a))),
  );
}

/** Sorting by work id (a ULID) descending puts the newest first, the order
 * `listNativeTasks` returns. */
function workIdOf(entry: VersionedTask): string {
  const id = entry.task.task;
  return 'workId' in id ? id.workId : '';
}

/** Every native task, or every one in `state`. */
async function nativeTasks(
  store: OrchestratorStore,
  state?: 'parked',
): Promise<VersionedTask[]> {
  const all: VersionedTask[] = [];
  let cursor: string | undefined;
  do {
    const tasks = await store.listNativeTasks(NATIVE_TASK_PAGE, cursor, state);
    all.push(...tasks);
    const last = tasks.at(-1);
    cursor =
      tasks.length === NATIVE_TASK_PAGE && last ? workIdOf(last) : undefined;
  } while (cursor);
  return all;
}

/** One batched read of the tasks' run history, not a query per task. */
async function withRuns(
  store: OrchestratorStore,
  tasks: readonly VersionedTask[],
): Promise<ReturnType<typeof toWorkSummary>[]> {
  if (tasks.length === 0) return [];
  const runsByTask = await store.listRunsForTasks(
    tasks.map(({ task }) => task.task),
  );
  return tasks.map(({ task }) =>
    toWorkSummary({ task, runs: runsByTask.get(taskKey(task.task)) ?? [] }),
  );
}

/** The card one native item produces, if any. */
async function cardFor(
  store: OrchestratorStore,
  principal: WorkPrincipal | undefined,
  work: ReturnType<typeof toWorkSummary>,
  selectedItemKey: string | undefined,
  now: number,
): Promise<NativeDecisionCard | undefined> {
  const closedSource =
    work.issue?.reference.tracker === 'linear' && work.issue.state === 'closed';
  if (closedSource && work.id !== selectedItemKey) return undefined;
  const sourceManaged = isSourceManagedWork({
    origin: work.origin,
    spec: work.spec,
  });
  let triageDecision = false;
  if (sourceManaged && work.issue?.reference.tracker === 'linear') {
    try {
      const latest = work.runs.at(-1);
      const report = fleetTriageReportSchema.parse(
        JSON.parse((latest && (await readFullRunMessage(store, latest))) ?? ''),
      );
      triageDecision = ['needs-owner', 'needs-evidence'].includes(
        report.disposition,
      );
    } catch {
      /* An unavailable report does not invent a human decision. */
    }
  }
  if ('sourceKey' in work.spec || (sourceManaged && !triageDecision))
    return undefined;
  const report = nativeReportRun(work);
  const freshReport =
    report !== undefined &&
    now - Date.parse(report.updatedAt) <= REPORT_INBOX_WINDOW_MS;
  if (
    !('workId' in work.anchor) ||
    (work.state !== 'parked' && !freshReport && work.id !== selectedItemKey)
  )
    return undefined;
  // LCARS reads a verification's report itself; only a failure is for people.
  const handledReport =
    freshReport &&
    isInternalWork(work) &&
    reportsNoFailure((await readFullRunMessage(store, report)) ?? '');
  if (handledReport && work.id !== selectedItemKey) return undefined;
  const latest = work.runs.at(-1);
  let waitingOnEvent;
  try {
    waitingOnEvent = await readNativeEventWait(
      store,
      agentEventSubscriptionStore,
      work,
    );
  } catch {
    // Unavailable subscription evidence must not hide a human decision.
    logger.warn('agent-lcars: native event wait read unavailable');
  }
  if (waitingOnEvent && work.id !== selectedItemKey) return undefined;
  let humanNeededActions = latest?.result?.humanNeededActions;
  try {
    if (latest !== undefined && work.state === 'parked' && !waitingOnEvent)
      humanNeededActions = await readHandoffActions(store, latest);
  } catch {
    logger.warn('agent-lcars: human-needed summary read unavailable');
  }
  // Repository jobs expose artifacts and invocation through Jobs; coding
  // replies must not create a second attempt of an effectful occurrence.
  if (work.spec.pipeline === 'goose') return undefined;
  return {
    waitingOnEvent,
    humanNeededActions,
    // A card shows the whole report or question, never the preview.
    work: {
      ...work,
      anchor: work.anchor,
      // Only the latest round is shown (its report or parked question).
      runs: [
        ...work.runs.slice(0, -1),
        ...(await withFullRunMessages(store, work.runs.slice(-1), (runId) =>
          logger.error(
            'agent-lcars: stored final message unreadable for run %s; serving its preview',
            runId,
          ),
        )),
      ],
    },
    kind: report ? 'report' : 'decision',
    queued:
      !closedSource &&
      !waitingOnEvent &&
      (work.state === 'parked' || (freshReport && !handledReport)),
    // A follow-up on a report starts a new round, as a reply to a park does.
    canReply:
      !closedSource &&
      !sourceManaged &&
      (work.state === 'parked' || report !== undefined) &&
      principal?.scopes.has('work.operator') === true &&
      forbiddenReason(principal, {
        ...work.spec,
        pipeline: (work.runs.at(-1)?.pipeline ??
          work.spec.pipeline) as typeof work.spec.pipeline,
      }) === undefined,
  };
}

/** Optional Bridge evidence must not reject its GitHub rendering boundary. */
export async function getNativeInboxEvidence(
  load: () => Promise<{
    store: OrchestratorStore;
    principal: WorkPrincipal | undefined;
  }>,
): Promise<{
  cards: NativeDecisionCard[];
  available: boolean;
  warnings: string[];
}> {
  try {
    const { store, principal } = await load();
    return {
      cards: await getNativeInboxCards(store, principal),
      available: true,
      warnings: [],
    };
  } catch (error) {
    logger.error('agent-lcars: native Inbox count unavailable:', error);
    return {
      cards: [],
      available: false,
      warnings: [
        'Native decisions unavailable; the Inbox count includes GitHub decisions only.',
      ],
    };
  }
}
