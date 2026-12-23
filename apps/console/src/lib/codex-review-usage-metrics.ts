import 'server-only';

import {
  isLive,
  LIFECYCLE_METRICS_WINDOW_SECONDS,
  type LifecycleMetricRecords,
} from '@agent-lcars/orchestrator';
import type { SessionDoc } from '@agent-lcars/telemetry';
import {
  getAgentTelemetryReaderFirestore,
  listSessionDocsByRunIds,
} from '@agent-lcars/telemetry/server';
import { Gauge, Registry } from 'prom-client';

const MODELS = [
  'gpt-6.3-astra',
  'gpt-6.2-astra',
  'gpt-6-astra',
  'gpt-6.2-sol',
  'gpt-6.1-sol',
  'gpt-6-sol',
  'gpt-6.1-terra',
  'gpt-6-luna',
  'gpt-5.6-sol',
  'gpt-5.6-terra',
  'gpt-5.6-luna',
];
const EFFORTS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
const KINDS = ['input', 'cached_input', 'output', 'reasoning'] as const;
const MAX_RUNS = 300;

function reviewAttempts(records: LifecycleMetricRecords, observedAt: string) {
  const end = Date.parse(observedAt);
  const start = end - LIFECYCLE_METRICS_WINDOW_SECONDS * 1000;
  const newestById = new Map<
    string,
    LifecycleMetricRecords['recentRuns'][number]
  >();
  for (const run of [...records.recentRuns, ...records.liveRuns]) {
    const prior = newestById.get(run.runId);
    if (!prior || prior.updatedAt < run.updatedAt)
      newestById.set(run.runId, run);
  }
  return [...newestById.values()].filter((run) => {
    if (
      run.pipeline !== 'codex' ||
      run.params?.['mode'] !== 'review' ||
      isLive(run.state)
    )
      return false;
    const terminal = run.events.findLast((event) => event.to === run.state);
    const at = Date.parse(terminal?.at ?? '');
    return at >= start && at <= end;
  });
}

function attribution(
  roots: SessionDoc[],
  field: 'model' | 'codexReasoningEffort',
  allowed: string[],
): string {
  const reported = new Set(roots.map((session) => session[field] || 'unknown'));
  if (reported.size > 1) return 'mixed';
  const value = [...reported][0] ?? 'unknown';
  return value === 'unknown' || allowed.includes(value) ? value : 'other';
}

async function codexReviewUsageMetrics(
  attempts: ReturnType<typeof reviewAttempts>,
  sessions: SessionDoc[] | undefined,
  complete: boolean,
): Promise<string> {
  const prefix = 'lcars_product_codex_review_';
  const registry = new Registry();
  const registers = [registry];
  const available = sessions !== undefined;
  new Gauge({
    name: `${prefix}usage_read_complete`,
    help: 'One when the run and session reads are complete.',
    registers,
  }).set(Number(complete && available));
  const sessionsByRun = new Map<string, Map<string, SessionDoc>>();
  for (const session of sessions ?? []) {
    if (
      session.source !== 'issue-agent' ||
      session.agent !== 'codex' ||
      !session.runId
    )
      continue;
    const group = sessionsByRun.get(session.runId) ?? new Map();
    group.set(session.sessionId, session);
    sessionsByRun.set(session.runId, group);
  }
  const groups = new Map<
    string,
    {
      labels: {
        provider: 'codex';
        model: string;
        reasoning_effort: string;
        outcome: 'review' | 'other';
      };
      attempts: number;
      usage: Map<
        (typeof KINDS)[number],
        {
          samples: number;
          sum: number;
          max: number;
        }
      >;
    }
  >();
  for (const run of attempts) {
    const joined = [...(sessionsByRun.get(run.runId)?.values() ?? [])];
    const roots = joined.filter((session) => !session.parentSessionId);
    const model = attribution(roots, 'model', MODELS);
    const effort = attribution(roots, 'codexReasoningEffort', EFFORTS);
    const outcome =
      run.state === 'finished' && run.result?.summary === 'review'
        ? 'review'
        : 'other';
    const key = JSON.stringify([model, effort, outcome]);
    const group = groups.get(key) ?? {
      labels: {
        provider: 'codex',
        model,
        reasoning_effort: effort,
        outcome,
      },
      attempts: 0,
      usage: new Map(),
    };
    group.attempts++;
    groups.set(key, group);
    if (!roots.length || joined.some((session) => session.liveness !== 'ended'))
      continue;
    for (const kind of KINDS) {
      const counts = joined.map((session) => session.codexUsage?.[kind]);
      if (
        !counts.every(
          (value): value is number =>
            typeof value === 'number' &&
            Number.isSafeInteger(value) &&
            value >= 0,
        )
      )
        continue;
      const total = counts.reduce((sum, value) => sum + value, 0);
      const usage = group.usage.get(kind) ?? { samples: 0, sum: 0, max: 0 };
      usage.samples++;
      usage.sum += total;
      usage.max = Math.max(usage.max, total);
      group.usage.set(kind, usage);
    }
  }
  const attemptsGauge = new Gauge({
    name: `${prefix}attempts_window`,
    help: 'Terminal Codex PR review attempts in the rolling hour.',
    labelNames: ['provider', 'model', 'reasoning_effort', 'outcome'] as const,
    registers,
  });
  for (const group of groups.values()) {
    attemptsGauge.set(group.labels, group.attempts);
  }
  if (available) {
    for (const [name, help, field] of [
      [
        'usage_samples_window',
        'Review attempts with measured usage by token kind.',
        'samples',
      ],
      [
        'tokens_window',
        'Sum of measured per-attempt provider tokens by kind.',
        'sum',
      ],
      [
        'max_tokens_window',
        'Maximum measured per-attempt provider tokens by kind.',
        'max',
      ],
    ] as const) {
      const metric = new Gauge({
        name: `${prefix}${name}`,
        help,
        labelNames: [
          'provider',
          'model',
          'reasoning_effort',
          'outcome',
          'token_kind',
        ] as const,
        registers,
      });
      for (const group of groups.values()) {
        for (const [kind, value] of group.usage) {
          metric.set({ ...group.labels, token_kind: kind }, value[field]);
        }
      }
    }
  }
  return registry.metrics();
}

export async function readCodexReviewUsageMetrics(
  records: LifecycleMetricRecords,
  observedAt: string,
): Promise<string> {
  const attempts = reviewAttempts(records, observedAt);
  if (!records.complete) return codexReviewUsageMetrics([], undefined, false);
  if (!attempts.length)
    return codexReviewUsageMetrics(attempts, [], records.complete);
  if (attempts.length > MAX_RUNS)
    return codexReviewUsageMetrics(attempts, undefined, false);
  try {
    const firestore = await getAgentTelemetryReaderFirestore();
    const sessions = await listSessionDocsByRunIds(
      firestore,
      attempts.map((run) => run.runId),
      { limitPerChunk: 301 },
    );
    return codexReviewUsageMetrics(attempts, sessions, records.complete);
  } catch {
    return codexReviewUsageMetrics(attempts, undefined, false);
  }
}
