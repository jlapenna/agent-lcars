import {
  isWorkAnchor,
  type OrchestratorStore,
  type Run,
} from '@agent-lcars/orchestrator';
import type { SessionDoc } from '@agent-lcars/telemetry';

export const CODEX_TOKEN_FIELDS = [
  ['input', 'Input tokens (incl. cached)'],
  ['cached_input', 'Cached input tokens'],
  ['output', 'Output tokens (incl. reasoning)'],
  ['reasoning', 'Reasoning tokens'],
] as const;

const GROUPS = [
  'Review',
  'Other LCARS work',
  'Interactive Codex',
  'Unclassified',
] as const;
const MAX_RUN_IDS = 300;
const READ_BATCH_SIZE = 30;

function groupFor(
  doc: SessionDoc,
  run: Run | undefined,
): (typeof GROUPS)[number] {
  if (doc.source === 'cli') return 'Interactive Codex';
  if (
    !run ||
    run.pipeline !== 'codex' ||
    (!isWorkAnchor(run.task) &&
      run.task.repo.toLowerCase() !==
        `${doc.repo.owner}/${doc.repo.name}`.toLowerCase())
  ) {
    return 'Unclassified';
  }
  if (run.params?.['mode'] === 'review') return 'Review';
  return run.params?.['mode'] === 'implement' || isWorkAnchor(run.task)
    ? 'Other LCARS work'
    : 'Unclassified';
}

export async function summarizeCodexSessionUsage(
  docs: SessionDoc[],
  readRun: OrchestratorStore['readRun'],
) {
  const codex = docs
    .filter((doc) => doc.agent === 'codex')
    .sort((left, right) =>
      right.lastActivityAt.localeCompare(left.lastActivityAt),
    );
  const runIds = [
    ...new Set(
      codex.flatMap((doc) =>
        doc.source === 'issue-agent' && doc.runId ? [doc.runId] : [],
      ),
    ),
  ].slice(0, MAX_RUN_IDS);
  const runs = new Map<string, Run>();
  for (let offset = 0; offset < runIds.length; offset += READ_BATCH_SIZE) {
    const batch = runIds.slice(offset, offset + READ_BATCH_SIZE);
    const results = await Promise.allSettled(batch.map((id) => readRun(id)));
    for (const [index, result] of results.entries()) {
      if (result.status !== 'fulfilled') continue;
      const run = result.value;
      if (run && run.runId === batch[index]) runs.set(run.runId, run);
    }
  }
  const groups = new Map(GROUPS.map((label) => [label, [] as SessionDoc[]]));
  for (const doc of codex) {
    const run =
      doc.source === 'issue-agent' && doc.runId
        ? runs.get(doc.runId)
        : undefined;
    groups.get(groupFor(doc, run))?.push(doc);
  }
  return [...groups].flatMap(([label, sessions]) => {
    if (sessions.length === 0) return [];
    return [
      {
        label,
        sessions: sessions.length,
        tokens: CODEX_TOKEN_FIELDS.map(([field, fieldLabel]) => {
          const values = sessions.flatMap(({ codexUsage }) => {
            const count = codexUsage?.[field];
            return typeof count === 'number' &&
              Number.isSafeInteger(count) &&
              count >= 0
              ? [count]
              : [];
          });
          return {
            field,
            label: fieldLabel,
            measured: values.length,
            total: values.reduce((sum, value) => sum + value, 0),
          };
        }),
      },
    ];
  });
}

export type CodexSessionUsage = Awaited<
  ReturnType<typeof summarizeCodexSessionUsage>
>;
