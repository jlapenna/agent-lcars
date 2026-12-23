import { parseRunGeneration } from '@agent-lcars/dispatch-contracts';
import type { Run, RunEvent, RunState } from '@agent-lcars/orchestrator';
import { isLive } from '@agent-lcars/orchestrator';
import type { ItemRunView } from '@agent-lcars/work/derive';
import {
  Anchor,
  Badge,
  Divider,
  Group,
  Stack,
  TableTd,
  TableTr,
  Text,
} from '@mantine/core';

import type { AgentPipeline } from '../../lib/agent-activity';
import { PipelineBadge } from '../agent-activity-panel';
import { ExecutionStatus } from '../execution-status';
import { RUN_STATE_TONE, StateMark, type StateTone } from '../ops-primitives';
import { RelativeTime } from '../relative-time';
import { ProviderFallbackSummary } from '../work/provider-fallback-summary';
import { resultRefs } from '../work/result-refs';
import { safeHttpUrl } from '../work/safe-url';

/**
 * The one item run row (docs/console-information-architecture.md, "Rows,
 * tables, panels and status marks"). The item page draws every run of the
 * item with it; the list picks its form and fields by the run view it holds:
 *
 * - `itemRun`, the item view's run: the Runs panel's table (`table`), with
 *   its input revision, execution, triage publication, executor, result,
 *   summary and references.
 * - `run`, the orchestrator's run: a GitHub anchor's run timeline (`card`),
 *   with its state, pipeline, generation, admission, lease, parameters,
 *   execution, provider fallback, events and result.
 */
export type RunRowProps =
  | { form: 'table'; itemRun: ItemRunView }
  | { form: 'card'; run: Run; anchorPrefix: string };

export function RunRow(props: RunRowProps) {
  return props.form === 'table' ? (
    <ItemRunTableRow run={props.itemRun} />
  ) : (
    <RunCard run={props.run} anchorPrefix={props.anchorPrefix} />
  );
}

const RUN_STATE_LABELS: Record<RunState, string> = {
  pending: 'pending',
  running: 'running',
  finished: 'finished',
  canceled: 'canceled',
  lost: 'lost',
};

/** Who caused a run event, in reader-facing terms - mirrors
 * `libs/orchestrator/src/model.ts`'s own `runEventSchema.by` doc comment. */
const EVENT_BY_LABELS: Record<RunEvent['by'], string> = {
  request: 'requested',
  dispatch: 'dispatched',
  report: 'reported',
  operator: 'operator',
  expiry: 'lease expired',
  executor: 'worker exited',
  'provider-fallback': 'provider fallback',
};

const KNOWN_PIPELINES = new Set<AgentPipeline>([
  'claude',
  'codex',
  'opencode',
  'agy',
  'pi',
]);

function isKnownPipeline(pipeline: string): pipeline is AgentPipeline {
  return KNOWN_PIPELINES.has(pipeline as AgentPipeline);
}

/** A finished-but-unsuccessful run reads as "failed", the one place this
 * view diverges from a flat `RUN_STATE_LABELS` lookup. */
function runStateMark(run: Run): { label: string; tone: StateTone } {
  if (run.state === 'finished' && run.result && !run.result.ok) {
    return { label: 'failed', tone: 'fail' };
  }
  return {
    label: RUN_STATE_LABELS[run.state],
    tone: RUN_STATE_TONE[run.state],
  };
}

function RunPipelineBadge({ pipeline }: { pipeline: string }) {
  if (isKnownPipeline(pipeline)) return <PipelineBadge pipeline={pipeline} />;
  return (
    <Badge variant="outline" color="gray" size="xs">
      {pipeline}
    </Badge>
  );
}

function RunParamChips({ params }: { params: Run['params'] }) {
  const entries = Object.entries(params ?? {});
  if (entries.length === 0) return null;
  return (
    <>
      {entries.map(([key, value]) => (
        <Badge
          key={key}
          variant="outline"
          color="gray"
          size="xs"
          title={`${key}: ${value}`}
        >
          {key}: {value.length > 60 ? `${value.slice(0, 60)}…` : value}
        </Badge>
      ))}
    </>
  );
}

function RunEventRow({ event }: { event: RunEvent }) {
  return (
    <Group gap={6} wrap="wrap">
      <Text size="xs" c="dimmed">
        <RelativeTime iso={event.at} variant="compact" />
      </Text>
      <Text size="xs" fw={600}>
        {RUN_STATE_LABELS[event.to]}
      </Text>
      <Text size="xs" c="dimmed">
        ({EVENT_BY_LABELS[event.by]})
      </Text>
      {event.note && (
        <Text size="xs" c="dimmed">
          {event.note}
        </Text>
      )}
    </Group>
  );
}

function RunResultView({ result }: { result: Run['result'] }) {
  if (!result) return null;
  return (
    <Group gap={6} wrap="wrap" data-testid="run-result">
      <StateMark tone={result.ok ? 'ok' : 'fail'}>
        {result.ok ? 'ok' : 'not ok'}
      </StateMark>
      {result.summary && (
        <Text size="xs" style={{ whiteSpace: 'pre-wrap' }}>
          {result.summary}
        </Text>
      )}
      {resultRefs(result).map((ref) =>
        safeHttpUrl(ref) ? (
          <Anchor
            key={ref}
            href={safeHttpUrl(ref)}
            target="_blank"
            rel="noreferrer"
            size="xs"
          >
            {ref}
          </Anchor>
        ) : (
          <Text key={ref} size="xs" c="dimmed">
            {ref}
          </Text>
        ),
      )}
    </Group>
  );
}

/** `run.result.ref` is agent-reported and opaque (see `model.ts`'s
 *  `runResultSchema`); render it as a link only once `safeHttpUrl` confirms
 *  it is an absolute http(s) URL, otherwise as inert text. */
function RunRef({ value }: { value: string | undefined }) {
  const href = safeHttpUrl(value);
  if (href) {
    return (
      <Anchor href={href} target="_blank" rel="noreferrer" size="xs">
        {new URL(href).hostname === 'github.com' ? 'GitHub ref ↗' : 'ref'}
      </Anchor>
    );
  }
  if (value) {
    return (
      <Text size="xs" c="dimmed">
        {value}
      </Text>
    );
  }
  return null;
}

/** An item run's `table` row: the item page's Runs table. */
function ItemRunTableRow({ run }: { run: ItemRunView }) {
  return (
    <TableTr id={`run-${run.runId}`} data-testid={`item-run-row-${run.runId}`}>
      <TableTd>
        {run.runId}
        {run.sourceRevision && (
          <details>
            <summary>Input revision · attempt {run.revisionAttempt}</summary>
            <Text size="xs">{run.sourceRevision.key}</Text>
            <pre
              style={{
                whiteSpace: 'pre-wrap',
                overflowWrap: 'anywhere',
              }}
            >
              {JSON.stringify(run.sourceRevision.input, null, 2)}
            </pre>
          </details>
        )}
      </TableTd>
      <TableTd>
        {run.state}
        <ExecutionStatus run={run} />
        {run.triagePublication && (
          <Text size="xs">
            Triage updates: {run.triagePublication.state}
            {run.triagePublication.error && ` — ${run.triagePublication.error}`}
          </Text>
        )}
      </TableTd>
      <TableTd>
        <Stack gap={0}>
          <Text size="xs">
            {['inbox-summary', 'handoff-summary'].includes(run.pipeline)
              ? 'Model call'
              : run.pipeline.startsWith('claw-')
                ? 'Claw job'
                : 'Queue executor'}{' '}
            · {run.pipeline}
          </Text>
          {run.queue?.state !== 'queued' && run.queue?.claimedBy && (
            <Text size="xs" c="dimmed">
              claimed by {run.queue.claimedBy}
            </Text>
          )}
        </Stack>
      </TableTd>
      <TableTd>
        {run.result && (
          <StateMark tone={run.result.ok ? 'ok' : 'fail'}>
            {run.result.ok ? 'ok' : 'not ok'}
          </StateMark>
        )}
      </TableTd>
      <TableTd>{run.result?.summary}</TableTd>
      <TableTd>
        {resultRefs(run.result).map((value) => (
          <RunRef key={value} value={value} />
        ))}
      </TableTd>
    </TableTr>
  );
}

/**
 * One authoritative Run from the orchestrator's own history: the item page's
 * run timeline, as a `card`.
 */
function RunCard({ run, anchorPrefix }: { run: Run; anchorPrefix: string }) {
  const mark = runStateMark(run);
  const generation = parseRunGeneration(run.runId);
  return (
    <Stack
      gap={6}
      id={`${anchorPrefix}-${run.runId}`}
      data-testid={`${anchorPrefix}-${run.runId}`}
    >
      <Group gap="xs" wrap="wrap">
        <StateMark tone={mark.tone} data-testid="run-state">
          {mark.label}
        </StateMark>
        <RunPipelineBadge pipeline={run.pipeline} />
        {generation !== undefined && (
          <Badge variant="outline" color="gray" size="xs">
            g{generation}
          </Badge>
        )}
        <Text size="xs" c="dimmed">
          admitted <RelativeTime iso={run.createdAt} />
        </Text>
        {isLive(run.state) && (
          <Text size="xs" c="dimmed">
            lease expires <RelativeTime iso={run.leaseExpiresAt} />
          </Text>
        )}
        <RunParamChips params={run.params} />
      </Group>
      <ExecutionStatus run={run} />
      <ProviderFallbackSummary run={run} />
      {run.events.length > 0 && (
        <Stack gap={2} pl="xs" data-testid={`run-events-${run.runId}`}>
          {run.events.map((event, index) => (
            <RunEventRow key={index} event={event} />
          ))}
        </Stack>
      )}
      <RunResultView result={run.result} />
    </Stack>
  );
}

/**
 * The task's whole orchestrator run history, newest first - the native
 * replacement (#1015) for task-detail.ts's old attempts-only mapping
 * through `LogicalWork`. Every run's own lifecycle (`events`), lease, and
 * result renders directly from `@agent-lcars/orchestrator`'s `Run` model
 * (libs/orchestrator/src/model.ts) instead of a lossy re-derivation.
 */
export function RunsSection({
  runs,
  anchorPrefix = 'run',
  title = 'Runs',
}: {
  runs: Run[];
  anchorPrefix?: string;
  /** Inside a task's Runs panel the section is that panel's timeline, so it
   * does not repeat the panel's own title. */
  title?: string;
}) {
  const sorted = [...runs].sort((a, b) =>
    b.createdAt.localeCompare(a.createdAt),
  );
  return (
    <Stack gap={10} data-testid="runs-section">
      <Text size="sm" fw={600}>
        {title} ({runs.length})
      </Text>
      {sorted.map((run, index) => (
        <Stack key={run.runId} gap={10}>
          {index > 0 && <Divider />}
          <RunRow form="card" run={run} anchorPrefix={anchorPrefix} />
        </Stack>
      ))}
    </Stack>
  );
}
