import {
  parentSessionIdOf,
  parseSessionPlan,
  SESSION_PLAN_FORMAT_LABELS,
  type SessionDoc,
  type SessionPlan,
} from '@agent-lcars/telemetry';
import type { WorkflowResult } from '@agent-lcars/work';

import { preferredStep } from './graph-layout';
import { drillLink } from './inspection-link';
import { workflowSpend } from './outcomes';

export type InspectionQuery = {
  step?: string;
  attempt?: string;
  session?: string;
  tab?: string;
};

// Resolve the default once, before the inspector or refresh stream mounts.
// Subsequent refreshes must read the same step even if another needs attention.
export function initialStepHref(
  id: string,
  steps: WorkflowResult[],
  query: InspectionQuery,
) {
  if (query.step !== undefined) return undefined;
  const key = preferredStep(steps) ?? steps[0]?.key;
  return key
    ? drillLink(id, key, query.tab, query.attempt, query.session)
    : undefined;
}

type Session = Pick<
  SessionDoc,
  'sessionId' | 'agent' | 'lastActivityAt' | 'liveness'
> & { parent?: string; delegated: boolean };
export type Attempt = {
  key: string;
  runId?: string;
  attempts: number[];
  attempt?: number;
  session?: Session;
  related?: Session[];
  plan?: SessionPlan;
  previous?: SessionPlan;
  problem?: string;
};
export type Inspection = {
  summary: string;
  badges: { key: string; label: string; gates: string }[];
  current?: Attempt;
};

function sessions(docs: SessionDoc[] | undefined, runId: string) {
  const byId = new Map<string, SessionDoc>();
  for (const doc of docs ?? []) {
    if (doc.source !== 'issue-agent' || doc.intentId !== runId) continue;
    const older = byId.get(doc.sessionId);
    if (
      !older ||
      Date.parse(doc.lastActivityAt) > Date.parse(older.lastActivityAt)
    )
      byId.set(doc.sessionId, doc);
  }
  const all = [...byId.values()].sort(
    (a, b) =>
      Date.parse(b.lastActivityAt) - Date.parse(a.lastActivityAt) ||
      a.sessionId.localeCompare(b.sessionId),
  );
  const root = all.find((d) => !parentSessionIdOf(d));
  return { all, root, plan: parseSessionPlan(root?.plan) };
}

export function badge(key: string, plan: SessionPlan) {
  const proofs = plan.proofs ?? [];
  const failed = proofs.filter((p) => p.status === 'failed').length;
  const pending = proofs.filter((p) => p.status === 'pending').length;
  return {
    key,
    label:
      SESSION_PLAN_FORMAT_LABELS[plan.format] +
      (plan.totalSteps
        ? ' · ' + plan.completedSteps + '/' + plan.totalSteps
        : ''),
    gates: failed
      ? failed + ' failed'
      : pending
        ? pending + ' pending'
        : proofs.length
          ? proofs.filter((p) => p.status === 'passed').length +
            '/' +
            proofs.length +
            ' passed'
          : '',
  };
}

// Only expand canonical native Work identities. A selector can pick a row,
// never supply an intent ID or trigger an arbitrary historical lookup.
function history(step: WorkflowResult) {
  const latest = step.attempts;
  if (
    !latest ||
    !Number.isSafeInteger(latest) ||
    latest < 1 ||
    !step.workId ||
    step.runId !== 'work:' + step.workId + '/r' + latest
  )
    return [];
  return Array.from({ length: Math.min(latest, 3) }, (_, i) => ({
    attempt: latest - i,
    runId: 'work:' + step.workId + '/r' + (latest - i),
  }));
}

type ReadSessions = (ids: string[]) => Promise<SessionDoc[] | undefined>;

// Called only after getWorkflow authorizes this workflow. The normal cost
// projection is shared, but history and session fields require admin access.
export async function workflowTelemetry(
  steps: WorkflowResult[],
  isAdmin: boolean,
  query: InspectionQuery,
  read: ReadSessions,
) {
  const runs = new Set(steps.flatMap((s) => (s.runId ? [s.runId] : [])));
  const docs = await read([...runs]);
  const spend = workflowSpend(steps, docs);
  const inspection = isAdmin
    ? await inspectRuns(steps, docs, query, read)
    : undefined;
  return { spend, inspection };
}

export async function inspectRuns(
  steps: WorkflowResult[],
  docs: SessionDoc[] | undefined,
  query: InspectionQuery,
  read: ReadSessions,
): Promise<Inspection> {
  const runs = new Map<string, ReturnType<typeof sessions>>();
  const badges: Inspection['badges'] = [];
  for (const step of steps) {
    if (!step.runId) continue;
    if (!runs.has(step.runId)) runs.set(step.runId, sessions(docs, step.runId));
    const plan = runs.get(step.runId)?.plan;
    if (plan) badges.push(badge(step.key, plan));
  }
  const plans = [...runs.values()].flatMap((r) => (r.plan ? [r.plan] : []));
  const summary = !docs
    ? 'Session telemetry unavailable'
    : summarize(runs.size, plans);
  const result: Inspection = { summary, badges };
  const step = steps.find((s) => s.key === query.step);
  if (!step) return result;
  const rows = history(step);
  const index =
    query.attempt === undefined
      ? 0
      : rows.findIndex((row) => String(row.attempt) === query.attempt);
  const current: Attempt = {
    key: step.key,
    attempts: rows.map((r) => r.attempt),
  };
  result.current = current;
  if (index < 0) {
    current.problem = 'Requested attempt is unavailable.';
    return result;
  }
  const runId = rows[index]?.runId ?? step.runId;
  if (!runId) {
    current.problem = 'No run recorded yet.';
    return result;
  }
  current.runId = runId;
  current.attempt = rows[index]?.attempt;
  const previous = rows[index + 1];
  const latest = runs.get(runId);
  const compareLatest =
    latest?.plan &&
    (query.session === undefined || query.session === latest.root?.sessionId);
  const lookups = [
    ...(index ? [runId] : []),
    ...(previous && (index || compareLatest) ? [previous.runId] : []),
  ];
  const past = lookups.length ? await read(lookups) : undefined;
  const source = index ? past : docs;
  if (!source) {
    current.problem = 'Session telemetry unavailable.';
    return result;
  }
  const { all, root } = latest ?? sessions(source, runId);
  const ids = new Set(all.map((d) => d.sessionId));
  const project = (doc: SessionDoc): Session => {
    const parent = parentSessionIdOf(doc);
    return {
      sessionId: doc.sessionId,
      agent: doc.agent,
      liveness: doc.liveness,
      lastActivityAt: doc.lastActivityAt,
      delegated: !!parent,
      parent: parent && ids.has(parent) ? parent : undefined,
    };
  };
  const selected =
    query.session === undefined
      ? root
      : all.find((d) => d.sessionId === query.session);
  current.related = all.filter((d) => d !== selected).map(project);
  if (!selected) {
    current.problem =
      query.session !== undefined
        ? 'Requested session is unavailable.'
        : all.length
          ? 'No root session recorded.'
          : 'No session recorded yet.';
    return result;
  }
  current.session = project(selected);
  current.plan = parseSessionPlan(selected.plan);
  if (selected === root && previous && past)
    current.previous = sessions(past, previous.runId).plan;
  return result;
}

function summarize(runCount: number, plans: SessionPlan[]) {
  if (!runCount) return 'No runs yet';
  const scope =
    'Root plans · ' + plans.length + ' of ' + runCount + ' current runs';
  if (!plans.length) return scope;
  const counts = [scope];
  const completed = plans.reduce((sum, p) => sum + p.completedSteps, 0);
  const total = plans.reduce((sum, p) => sum + p.totalSteps, 0);
  if (total) counts.push(completed + '/' + total + ' steps complete');
  const proofs = plans.flatMap((p) => p.proofs ?? []);
  const gates = [];
  for (const status of ['passed', 'failed', 'pending', 'skipped']) {
    const n = proofs.filter((p) => p.status === status).length;
    if (n) gates.push(n + ' ' + status);
  }
  counts.push(
    gates.length ? 'Proofs ' + gates.join(', ') : 'No proofs recorded',
  );
  return counts.join(' · ');
}
