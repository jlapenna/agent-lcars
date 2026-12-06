import 'server-only';

import {
  isWorkAnchor,
  type Run,
  type Task,
  type WorkAnchor,
} from '@agent-lcars/orchestrator';
import { z } from 'zod';

export interface AnchorTarget {
  repo: string;
  /** Present for GitHub anchors only. */
  issue?: number;
}

export class UnresolvableAnchor extends Error {
  override readonly name = 'UnresolvableAnchor';
}

/** The slice of a native task's opaque `work` payload the console needs.
 *  `libs/work` (Plan 2) owns the full shape; this pick is deliberately
 *  loose about everything else. */
const targetPick = z.object({
  spec: z.object({ target: z.object({ repo: z.string().min(1) }) }),
});

export function anchorTarget(
  run: Pick<Run, 'task'>,
  task?: Pick<Task, 'work'>,
): AnchorTarget {
  if (!isWorkAnchor(run.task)) {
    return { repo: run.task.repo, issue: run.task.issue };
  }
  return { repo: resolveNativeTarget(run.task, task).repo };
}

export function resolveNativeTarget<T extends Pick<Task, 'work'>>(
  anchor: WorkAnchor,
  task: T | undefined,
) {
  if (task !== undefined) {
    const parsed = targetPick.safeParse(task.work);
    if (parsed.success) {
      return {
        workId: anchor.workId,
        repo: parsed.data.spec.target.repo,
        task,
      };
    }
  }
  throw new UnresolvableAnchor(
    `native task work:${anchor.workId} has no spec.target.repo`,
  );
}
