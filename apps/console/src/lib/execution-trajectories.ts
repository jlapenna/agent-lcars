import {
  hasObservedExecutionExit,
  type Run,
  runTerminalAt,
  type Task,
  taskKey,
} from '@agent-lcars/orchestrator';
import { storedWorkPayloadSchema } from '@agent-lcars/work';

import type { Delivery, Outcome } from './factory';
import type { SessionArchiveResult, SessionRow } from './session-archive';

const fullHead = (value?: string) =>
  value && /^[a-f0-9]{40}$/u.test(value) ? value : undefined;
const prKey = (repo: string, number: number, head: string) =>
  `${repo.toLowerCase()}#${number}@${head}`;
const counts = (values: string[]) =>
  Object.fromEntries(
    [...new Set(values)]
      .sort()
      .map((value) => [value, values.filter((v) => v === value).length]),
  );

function role(run: Run, task?: Task) {
  if (run.params?.['mode'] === 'review') return 'review';
  if (run.params?.['deliveryPredecessor']) return 'correction';
  const work = storedWorkPayloadSchema.safeParse(
    run.sourceRevision?.input ?? task?.work,
  );
  if (work.success) {
    if (work.data.origin.internal) return work.data.origin.internal;
    if (
      'deliverable' in work.data.spec &&
      work.data.spec.deliverable === 'report'
    )
      return 'report';
  }
  return run.params?.['mode'] === 'implement' ? 'authoring' : 'unknown';
}

function outcome(run: Run) {
  if (run.reviewSuperseded) return 'superseded';
  if (run.state === 'pending' || run.state === 'running') return run.state;
  if (run.state === 'lost') return 'lost';
  if (run.state === 'canceled') {
    if (run.queue?.providerProcessStartedAt) return 'canceled-after-start';
    return 'canceled-start-unknown';
  }
  if (run.result?.ok && run.delivery?.hold?.kind === 'draft')
    return 'draft-held';
  if (run.result?.summary === 'park') return 'parked';
  if (run.result?.ok === true) return 'reported-success';
  return run.result?.ok === false ? 'reported-failure' : 'unknown';
}

/** Only server-owned identity joins. No messages, titles, PR URL hints or
 * transcript content participates in ownership or monetary attribution. */
export function executionTrajectories(input: {
  runs: Run[];
  tasks: ReadonlyMap<string, Task>;
  archive?: SessionArchiveResult;
  receipts: Outcome[];
  from: string;
  until: string;
}) {
  const from = Date.parse(input.from),
    until = Date.parse(input.until);
  const byRun = new Map<string, Run>();
  for (const run of input.runs) {
    const prior = byRun.get(run.runId);
    if (!prior || run.updatedAt > prior.updatedAt) byRun.set(run.runId, run);
  }
  const runs = [...byRun.values()]
    .filter(
      (run) =>
        Date.parse(run.createdAt) > from && Date.parse(run.createdAt) <= until,
    )
    .sort(
      (a, b) =>
        b.createdAt.localeCompare(a.createdAt) ||
        b.runId.localeCompare(a.runId),
    );
  const cohort = new Set(runs.map((run) => run.runId));
  const sessionsAvailable =
    input.archive !== undefined && input.archive.available !== false;
  const sessionComplete =
    sessionsAvailable && input.archive?.warnings.length === 0;
  const runnerSessions = (input.archive?.rows ?? []).filter(
    (row) => row.source === 'issue-agent',
  );
  const sessions = new Map<string, SessionRow[]>();
  for (const session of runnerSessions) {
    if (session.runId && cohort.has(session.runId)) {
      const group = sessions.get(session.runId) ?? [];
      group.push(session);
      sessions.set(session.runId, group);
    }
  }
  const receipts = new Map<string, Delivery>();
  const regression = new Map<string, Delivery>();
  for (const row of input.receipts) {
    if (row.kind !== 'delivery') continue;
    const key = prKey(row.repo, row.number, row.head);
    const prior = receipts.get(key);
    if (!prior || row.at > prior.at) receipts.set(key, row);
    if (row.regression) regression.set(row.regression, row);
  }
  const rows = runs.map((run) => {
    const key = taskKey(run.task),
      task = input.tasks.get(key);
    const observed = sessions.get(run.runId) ?? [];
    const own = new Set(observed.map((session) => session.sessionId));
    const binding =
      run.delivery?.runId === run.runId
        ? run.delivery
        : task?.delivery?.runId === run.runId ||
            task?.delivery?.correctionRunId === run.runId
          ? task.delivery
          : undefined;
    const reviewed = fullHead(run.params?.['reviewHead']);
    const capture =
      'workId' in run.task ? regression.get(run.task.workId) : undefined;
    const pr = binding
      ? { repo: binding.repo, number: binding.number, head: binding.head }
      : reviewed && 'repo' in run.task
        ? { repo: run.task.repo, number: run.task.issue, head: reviewed }
        : capture
          ? { repo: capture.repo, number: capture.number, head: capture.head }
          : undefined;
    const receipt = pr
      ? receipts.get(prKey(pr.repo, pr.number, pr.head))
      : undefined;
    const settledAt = runTerminalAt(run);
    return {
      runId: run.runId,
      task: key,
      href:
        'workId' in run.task
          ? `/work/${run.task.workId}`
          : `/task/${run.task.repo}/${run.task.issue}`,
      role: role(run, task),
      outcome: outcome(run),
      state: run.state,
      createdAt: run.createdAt,
      ...(settledAt && { settledAt }),
      ...(run.executorExitObservedAt && {
        executorExitObservedAt: run.executorExitObservedAt,
      }),
      executionExitObserved: hasObservedExecutionExit(run, input.until),
      requestedPipeline: run.pipeline,
      ...(run.params?.['model'] && { requestedModel: run.params['model'] }),
      ...(run.params?.['deliveryPredecessor'] && {
        correctionPredecessor: run.params['deliveryPredecessor'],
      }),
      ...(run.providerFallback && {
        providerPredecessor: run.providerFallback.fromRunId,
      }),
      ...(pr && { pr }),
      // This is the head's Factory receipt, not this attempt's review output.
      ...(receipt && {
        headReceipt: {
          review: receipt.review,
          passed: receipt.passed,
          total: receipt.total,
          regressionWork: receipt.regression,
        },
      }),
      taskKnown: task !== undefined,
      ...(sessionsAvailable && {
        sessions: observed.map((session) => ({
          id: session.sessionId,
          ...(session.parentSessionId && {
            parentId: session.parentSessionId,
            parentInRun: own.has(session.parentSessionId),
          }),
          agent: session.agent,
          ...(session.model && { model: session.model }),
          ...(session.resolvedModel && {
            resolvedModel: session.resolvedModel,
          }),
        })),
      }),
    };
  });
  const joined = rows.flatMap((row) => row.sessions ?? []);
  return {
    from: input.from,
    until: input.until,
    complete: true,
    attempts: rows.length,
    listed: Math.min(rows.length, 100),
    roles: counts(rows.map((row) => row.role)),
    outcomes: counts(rows.map((row) => row.outcome)),
    missingTasks: rows.filter((row) => !row.taskKnown).length,
    exactHeadAttempts: rows.filter((row) => row.pr).length,
    executionExitObserved: rows.filter((row) => row.executionExitObserved)
      .length,
    terminalAttempts: rows.filter(
      (row) => !['pending', 'running'].includes(row.state),
    ).length,
    sessions: {
      available: sessionsAvailable,
      complete: sessionComplete,
      ...(sessionsAvailable && {
        observed: runnerSessions.length,
        joined: joined.length,
        children: joined.filter((session) => session.parentId).length,
        missingParents: joined.filter(
          (session) => session.parentId && !session.parentInRun,
        ).length,
        missingRunId: runnerSessions.filter((session) => !session.runId).length,
        outsideCohort: runnerSessions.filter(
          (session) => session.runId && !cohort.has(session.runId),
        ).length,
        attemptsWithoutSessions: rows.filter(
          (row) => row.sessions?.length === 0,
        ).length,
      }),
    },
    // Existing archive-ledger coverage, including CLI and carry-over sessions;
    // cumulative prices are never assigned to a run by this projection.
    ...(input.archive?.available !== false &&
      input.archive?.spend && {
        archivePricing: {
          sessions: input.archive.spend.totals.sessions,
          unpriced: input.archive.spend.totals.unpricedSessions,
          withoutPR: input.archive.spend.withoutPR.sessions,
        },
      }),
    rows: rows.slice(0, 100),
  };
}
