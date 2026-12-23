import { logger } from '@agent-lcars/logging';
import {
  type GithubAnchorProjection,
  type Run as OrchestratorRun,
  withFullRunMessages,
  withRunEvidence,
} from '@agent-lcars/orchestrator';
import type { WorkSpec } from '@agent-lcars/work';
import type { ItemView } from '@agent-lcars/work/derive';

import {
  type ActionItem,
  actionItemFromGithubAnchorProjection,
} from './action-items';
import { duplicateLiveGroups } from './agent-activity';
import {
  type AuthoritativeTaskState,
  readAuthoritativeTaskStates,
} from './authoritative-task-state';
import {
  repoItemKey,
  repoKey,
  resolveWatchedRepo,
  UnwatchedRepoError,
  type WatchedRepo,
} from './github-client';
import { withHandoffActions } from './handoff-summary-work';
import { withItemRunIssues } from './item-run-issues';
import {
  coarsenRunStates,
  deriveLogicalWork,
  duplicateRunAnomaly,
  type LogicalWork,
  type LogicalWorkAnomaly,
  type LogicalWorkState,
} from './logical-work';
import { createOrchestratorRuntime } from './orchestrator-runtime';
import { taskRefKey } from './watched-repo';
import { sessionsForRuns } from './work-sessions';

export type TaskDetailResult =
  | {
      status: 'ok';
      work: LogicalWork;
      /** This task's own authoritative orchestrator Run history, verbatim. */
      runs: OrchestratorRun[];
      item: ActionItem;
      repo: WatchedRepo;
      anchorState: 'open' | 'closed';
      mergeCommit?: string;
      /** Server-owned anchor projection timestamp. */
      generatedAt: string;
      /** The task's immutable Work specification, when this anchor has an
       * authoritative Task record. */
      spec?: WorkSpec;
      history?: ItemView;
    }
  | { status: 'not-found' }
  | { status: 'error'; warning: string };

/**
 * Loads everything the `/task/<owner>/<repo>/<issue>` canonical detail page
 * needs from the durable anchor projection plus its Task/Run state. Closed
 * anchors remain addressable in the projection store; no render path queries
 * GitHub or substitutes a live GitHub response when projection data is absent.
 */
export async function getTaskDetail(
  owner: string,
  repoName: string,
  issueNumber: number,
): Promise<TaskDetailResult> {
  let repo: WatchedRepo;
  try {
    repo = resolveWatchedRepo({ owner, name: repoName });
  } catch (error) {
    if (error instanceof UnwatchedRepoError) return { status: 'not-found' };
    throw error;
  }

  const anchor: GithubAnchorProjection['anchor'] = {
    repo: repoKey(repo),
    issue: issueNumber,
  };
  let projection: GithubAnchorProjection | undefined;
  try {
    const { store } = createOrchestratorRuntime();
    projection = await store.readGithubAnchorProjection(anchor);
  } catch (error) {
    logger.error(
      'agent-lcars: failed to load stored task projection (%s#%s):',
      anchor.repo,
      anchor.issue,
      error,
    );
    return {
      status: 'error',
      warning: 'Task detail unavailable (stored projection read failed).',
    };
  }
  if (projection === undefined) return { status: 'not-found' };

  const key = repoItemKey(repo, issueNumber);
  const authoritative = await readAuthoritativeTaskStates([
    { repository: repo, issueNumber },
  ]);
  const humanNeeded = projection.labels.includes('status:needs-human');
  const { work } = deriveLogicalWork({
    runs: [],
    unavailableTaskKeys: authoritative.unavailableTaskKeys,
    taskMeta: new Map([
      [
        key,
        {
          repo,
          issueNumber,
          title: projection.title,
          url: projection.url,
          humanNeeded,
        },
      ],
    ]),
  });

  const baseTask = work.find(
    (w) => 'issueNumber' in w.task && taskRefKey(w.task) === key,
  );
  // Unreachable in practice - `taskMeta` above always seeds exactly this
  // key - but keeps the return type honest instead of a non-null assertion.
  if (!baseTask) return { status: 'not-found' };
  const task = applyOrchestratorTruth(
    baseTask,
    authoritative.states.get(key),
    humanNeeded,
  );

  const item = actionItemFromGithubAnchorProjection(projection, repo);

  const state = authoritative.states.get(key);
  const { store } = createOrchestratorRuntime();
  return {
    status: 'ok',
    work: task,
    runs: state?.runs ?? [],
    item,
    repo,
    anchorState: projection.state,
    ...(projection.kind === 'pr' &&
    projection.mergedAt &&
    projection.mergeCommit
      ? { mergeCommit: projection.mergeCommit }
      : {}),
    generatedAt: projection.observedAt,
    ...(state?.spec === undefined ? {} : { spec: state.spec }),
    ...(state?.item === undefined
      ? {}
      : {
          history: {
            ...state.item,
            runs: await withRunEvidence(
              store,
              await withFullRunMessages(
                store,
                await withItemRunIssues(
                  store,
                  await withHandoffActions(store, state.item.runs),
                  state.runs,
                ),
                (runId) =>
                  logger.error(
                    'agent-lcars: stored final message unreadable for run %s; serving its preview',
                    runId,
                  ),
              ),
              state.runs,
              (error) =>
                logger.error(
                  'agent-lcars: run evidence unreadable for %s; serving the item without it: %s',
                  repoKey(repo),
                  String(error),
                ),
            ),
            sessions: await sessionsForRuns(state.runs.map((run) => run.runId)),
          },
        }),
  };
}

/** Overlays the task's durable Run history onto GitHub presentation metadata.
 * A missing task record is intentionally shown as no history, never replaced
 * with a hosted Actions attempt. */
function applyOrchestratorTruth(
  work: LogicalWork,
  state: AuthoritativeTaskState | undefined,
  humanNeeded: boolean,
): LogicalWork {
  if (!state) return work;

  const anomalies = nativeRunAnomalies(state.runs);
  const orchestratorState = stateFromOrchestratorTask(state);
  const nextState: LogicalWorkState =
    work.state === 'unavailable'
      ? 'unavailable'
      : anomalies.length > 0
        ? 'anomaly'
        : humanNeeded
          ? 'human-needed'
          : orchestratorState;

  return {
    ...work,
    state: nextState,
    anomalies,
    provenance: { kind: 'authoritative', revision: state.storageRevision },
  };
}

/** A duplicate live Run is durable broker state, not a hosted-workflow
 * compatibility signal. Surface it on task detail just as the activity view
 * does, so operators never lose an unsafe concurrent execution behind a
 * single active-state badge. The `OrchestratorRun` adapter over
 * `duplicateLiveGroups` (`agent-activity.ts`): live means
 * `pending|running` - this run type's own vocabulary for "not yet terminal",
 * distinct from `AgentRun`'s `queued|running` - pipeline is
 * `OrchestratorRun.pipeline`. */
function nativeRunAnomalies(
  runs: readonly OrchestratorRun[],
): LogicalWorkAnomaly[] {
  const duplicated = duplicateLiveGroups(runs, {
    isLive: (run) => run.state === 'pending' || run.state === 'running',
    pipeline: (run) => run.pipeline,
  });
  return Array.from(duplicated).map(([pipeline, group]) =>
    duplicateRunAnomaly(
      pipeline,
      group.map((run) => run.runId),
    ),
  );
}

/** Same durable admission versus provider-start rule as the Agents page. */
function stateFromOrchestratorTask(
  state: AuthoritativeTaskState,
): LogicalWorkState {
  return coarsenRunStates({
    running: state.runs.some((run) => run.state === 'running'),
    queued: state.runs.some((run) => run.state === 'pending'),
    providerExecution: state.runs.some(
      (run) =>
        run.state === 'running' &&
        run.queue?.providerProcessStartedAt !== undefined,
    ),
    any: state.runs.length > 0,
  });
}
