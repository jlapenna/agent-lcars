import { type Decision, type Refusal, refused } from './decide';
import {
  type AcceptedSteer,
  isClaimant,
  isLive,
  isWorkAnchor,
  MAX_ACCEPTED_STEERS,
  type Run,
  type Task,
} from './model';

/** A message waiting for a live run, as its driver receives it. */
export interface RunSteer {
  readonly id: string;
  readonly kind: 'event';
  readonly text: string;
}

export type RunInterruptReason = 'canceled' | 'settled' | 'superseded';

export type RunControl =
  | { readonly interrupt: RunInterruptReason }
  | { readonly steers: readonly RunSteer[] };

const STEERABLE_MODES: ReadonlySet<string> = new Set([
  'implement',
  'reply',
  'event',
]);

/** A review judges a fixed commit and an occurrence runs a pinned definition,
 * so neither takes new input. A run on the one-shot CLI has no channel. */
function isSteerable(run: Run): boolean {
  return (
    isLive(run.state) &&
    run.queue?.drive === 'driver' &&
    isWorkAnchor(run.task) &&
    STEERABLE_MODES.has(run.params?.['mode'] ?? '') &&
    !run.params?.['jobOccurrence']
  );
}

function offered(task: Task, run: Run) {
  if (!isSteerable(run)) return [];
  const room = MAX_ACCEPTED_STEERS - (run.acceptedSteers?.length ?? 0);
  return (task.eventResumes?.pending ?? []).slice(0, Math.max(0, room));
}

/** What the worker holding `claimFingerprint` should do now. Derived from the
 * stored state alone, so a reconnecting driver needs no earlier event. */
export function runControl(
  task: Task | undefined,
  run: Run,
  claimFingerprint: string,
): RunControl {
  if (!isLive(run.state))
    return { interrupt: run.state === 'canceled' ? 'canceled' : 'settled' };
  if (
    task === undefined ||
    task.activeRunId !== run.runId ||
    !isClaimant(run, claimFingerprint)
  )
    return { interrupt: 'superseded' };
  return {
    steers: offered(task, run).map((event) => ({
      id: event.deliveryId,
      kind: 'event' as const,
      text: event.notice,
    })),
  };
}

/**
 * The harness accepted these messages: they stop waiting on the task and are
 * recorded on the run, in one transaction, so its settlement does not start
 * another run for them. An id that is not waiting is ignored, which makes a
 * repeated acknowledgement a no-op.
 */
export function acceptSteers(input: {
  now: string;
  task: Task;
  run: Run;
  claimFingerprint: string;
  ids: readonly string[];
}): Decision | Refusal {
  const { now, task, run } = input;
  if (!isClaimant(run, input.claimFingerprint)) return refused('not-claimant');
  if (!isLive(run.state)) return refused('run-not-live');
  if (task.activeRunId !== run.runId) return refused('stale-lease');
  const ids = new Set(input.ids);
  const accepted = offered(task, run).filter((event) =>
    ids.has(event.deliveryId),
  );
  if (task.eventResumes === undefined || accepted.length === 0)
    return { task, run, outbox: [] };
  const taken = new Set(accepted.map((event) => event.deliveryId));
  return {
    task: {
      ...task,
      eventResumes: {
        ...task.eventResumes,
        pending: task.eventResumes.pending.filter(
          (event) => !taken.has(event.deliveryId),
        ),
      },
      updatedAt: now,
    },
    run: {
      ...run,
      acceptedSteers: [
        ...(run.acceptedSteers ?? []),
        ...accepted.map((event): AcceptedSteer => ({
          kind: 'event',
          event,
          acceptedAt: now,
        })),
      ],
      updatedAt: now,
    },
    outbox: [],
  };
}
