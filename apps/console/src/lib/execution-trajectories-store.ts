import 'server-only';

import {
  type OrchestratorStore,
  type Run,
  type RunListCursor,
  taskKey,
} from '@agent-lcars/orchestrator';

import { executionTrajectories } from './execution-trajectories';
import type { Outcome } from './factory';
import { createOrchestratorRuntime } from './orchestrator-runtime';
import type { SessionArchiveResult } from './session-archive';

/** Exhaustive admission-period read. No writes, provider starts, repair or
 * GitHub requests. A page failure rejects the entire run cohort. */
export async function readExecutionRuns(
  store: Pick<OrchestratorStore, 'listRecentRuns'>,
  from: string,
) {
  const runs: Run[] = [];
  let cursor: RunListCursor | undefined;
  const seen = new Set<string>();
  while (true) {
    const page = await store.listRecentRuns(500, cursor, from);
    runs.push(...page);
    if (page.length < 500) return runs;
    const last = page.at(-1)!;
    const key = `${last.updatedAt}/${last.runId}`;
    if (seen.has(key)) throw Error('Run cursor did not advance');
    seen.add(key);
    cursor = { updatedAt: last.updatedAt, runId: last.runId };
  }
}

export async function loadExecutionTrajectories(input: {
  from: string;
  until: string;
  receipts: Outcome[];
  archive?: SessionArchiveResult;
}) {
  const { store } = createOrchestratorRuntime();
  const runs = await readExecutionRuns(store, input.from);
  const ids = new Map(
    runs
      .filter(
        (run) =>
          Date.parse(run.createdAt) > Date.parse(input.from) &&
          Date.parse(run.createdAt) <= Date.parse(input.until),
      )
      .map((run) => [taskKey(run.task), run.task]),
  );
  const tasks = await store.readTasks([...ids.values()]);
  return executionTrajectories({
    ...input,
    runs,
    tasks: new Map([...tasks].map(([key, value]) => [key, value.task])),
  });
}
