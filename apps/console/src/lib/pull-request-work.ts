import {
  isWorkAnchor,
  type OrchestratorStore,
  PULL_REQUEST_WORK_PARAM,
  type TaskId,
} from '@agent-lcars/orchestrator';

/** The mark that queues a run with open-pull-request work. A caller that does
 * not know what the anchor is gets the answer from its stored projection. */
export async function pullRequestWorkParams(
  store: Pick<OrchestratorStore, 'readGithubAnchorProjection'>,
  task: TaskId,
  knownKind?: 'issue' | 'pr',
): Promise<Record<string, string>> {
  if (isWorkAnchor(task)) return {};
  const kind =
    knownKind ?? (await store.readGithubAnchorProjection(task))?.kind;
  return kind === 'pr' ? { [PULL_REQUEST_WORK_PARAM]: 'true' } : {};
}
