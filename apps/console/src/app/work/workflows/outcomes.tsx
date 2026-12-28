import { sessionCost, type SessionDoc } from '@agent-lcars/telemetry';
import type { WorkflowResult, WorkflowView } from '@agent-lcars/work';
import { Group, SimpleGrid, Stack, Text } from '@mantine/core';
import Link from 'next/link';

import { ConsoleMarkdown } from '../../console-markdown';
import { formatCost, formatDuration } from '../../format';

function count(steps: WorkflowResult[], label: 'Findings' | 'Verified') {
  let total = 0;
  let seen = 0;
  for (const step of steps) {
    if (!step.report) continue;
    const match = /^(Findings|Verified): (\d{1,5})\s*$/u.exec(
      step.report.split('\n')[0] ?? '',
    );
    if (
      !match ||
      match[1] !== label ||
      (Number(match[2]) > 0 && !step.report.includes('\n'))
    )
      continue;
    total += Number(match[2]);
    seen++;
  }
  if (!seen) return '—';
  return String(total) + (seen < steps.length ? ' (partial)' : '');
}
export function progress(steps: WorkflowResult[]) {
  const done = steps.filter((s) => s.state === 'done').length;
  const failed = steps.filter(
    (s) => s.state === 'failed' || s.state === 'blocked',
  ).length;
  const skipped = steps.filter(
    (s) => s.state === 'skipped' || s.state === 'canceled',
  ).length;
  return [
    done + ' of ' + steps.length + ' succeeded',
    failed ? failed + ' failed or blocked' : '',
    skipped ? skipped + ' skipped or canceled' : '',
  ]
    .filter(Boolean)
    .join(' · ');
}

export function workflowSpend(
  steps: WorkflowResult[],
  docs: SessionDoc[] | undefined,
) {
  if (!docs?.length) return 'Cost unavailable';
  const runs = new Set(steps.flatMap((s) => (s.runId ? [s.runId] : [])));
  const sessions = new Set<string>();
  const covered = new Set<string>();
  let reported: number | undefined;
  let estimated: number | undefined;
  let priced = 0;
  for (const doc of docs) {
    if (
      doc.source !== 'issue-agent' ||
      !doc.intentId ||
      !runs.has(doc.intentId) ||
      sessions.has(doc.sessionId)
    )
      continue;
    sessions.add(doc.sessionId);
    const cost = sessionCost(doc);
    if (cost.costUsd === undefined) continue;
    covered.add(doc.intentId);
    priced++;
    if (cost.estimated) estimated = (estimated ?? 0) + cost.costUsd;
    else reported = (reported ?? 0) + cost.costUsd;
  }
  if (!priced) return 'Cost unavailable';
  const partial =
    covered.size < runs.size ||
    priced < sessions.size ||
    steps.some((s) => (s.attempts ?? 0) > 1);
  return [
    reported === undefined ? undefined : formatCost(reported) + ' reported',
    estimated === undefined ? undefined : formatCost(estimated) + ' estimated',
    covered.size + '/' + runs.size + ' runs' + (partial ? ' (partial)' : ''),
  ]
    .filter(Boolean)
    .join(' · ');
}

export function Outcomes({
  view,
  spend,
  now,
  example = false,
}: {
  view: Pick<WorkflowView, 'steps' | 'state' | 'createdAt' | 'updatedAt'>;
  example?: boolean;
  spend: string;
  now: number;
}) {
  const { steps } = view;
  const fixes = steps.filter((s) => s.key.startsWith('fix-'));
  const checks = steps.filter((s) => s.key.startsWith('check-'));
  const verification = steps.filter(
    (s) => s.key === 'verify' || s.key.startsWith('verify-'),
  );
  const terminal = ['done', 'failed', 'expired', 'canceled'].includes(
    view.state,
  );
  const duration = Math.max(
    0,
    Math.floor(
      ((terminal ? Date.parse(view.updatedAt) : now) -
        Date.parse(view.createdAt)) /
        1000,
    ),
  );
  const evidence = steps.filter(
    (s) => s.report || s.noOp || s.pullRequest || s.reason,
  );
  const metrics = [
    ['Elapsed', formatDuration(duration)],
    fixes.length
      ? ['Planned repairs', String(fixes.length)]
      : ['Reported findings', count(checks, 'Findings')],
    ['Merged', String(steps.filter((s) => s.mergeCommit).length)],
    ['Reported improvements', count(verification, 'Verified')],
  ];
  return (
    <section aria-label={example ? 'Sample outcomes' : 'Workflow outcomes'}>
      <Stack gap="xs">
        <Group justify="space-between">
          <Text fw={600}>{example ? 'Sample outcomes' : 'Outcomes'}</Text>
          <Text size="sm">{progress(steps)}</Text>
        </Group>
        <SimpleGrid type="container" cols={{ base: 2, '36em': 4 }}>
          {metrics.map(([label, value]) => (
            <div key={label}>
              <Text size="xs" c="dimmed">
                {label}
              </Text>
              <Text fw={600} size="lg">
                {value}
              </Text>
            </div>
          ))}
        </SimpleGrid>
        <Text size="sm">{spend}</Text>
        <Text size="xs" c="dimmed">
          Latest step runs only. Session totals may include earlier activity. A
          dash means no evidence yet.
        </Text>
        {evidence.map((s) => (
          <div key={s.key}>
            <Group gap="xs">
              {s.workId ? (
                <Link href={'/work/' + s.workId}>{s.key}</Link>
              ) : (
                s.key
              )}
              {s.pullRequest && (
                <a
                  href={
                    'https://github.com/' +
                    s.pullRequest.repo +
                    '/pull/' +
                    s.pullRequest.number
                  }
                >
                  {s.pullRequest.repo}#{s.pullRequest.number}
                </a>
              )}
              {s.mergeCommit && (
                <Text size="sm">Merged · {s.mergeCommit.slice(0, 8)}</Text>
              )}
              {s.noOp && <Text size="sm">No change needed</Text>}
              {s.reason && <Text size="sm">{s.reason}</Text>}
            </Group>
            {s.report && (
              <details open={s.key === 'report'}>
                <summary>
                  {s.key === 'report' ? 'Final report' : 'View evidence'}
                </summary>
                <Text component="div" size="sm" className="conversation">
                  <ConsoleMarkdown hideImages>{s.report}</ConsoleMarkdown>
                </Text>
              </details>
            )}
          </div>
        ))}
      </Stack>
    </section>
  );
}
