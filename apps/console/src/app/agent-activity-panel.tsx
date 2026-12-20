import type {
  RunStatusClassification,
  SessionAgent,
  SessionSource,
} from '@agent-lcars/telemetry';
import type { StoredPipeline } from '@agent-lcars/work';
import { Alert, Badge, Text } from '@mantine/core';

import type { AgentRun } from '../lib/agent-activity';
import {
  duplicateLivePipelineGroups,
  findStalledQueuedRun,
} from '../lib/agent-activity';
import type { CliSession } from '../lib/cli-sessions';
import {
  getWatchedRepos,
  repoDisplayName,
  repoKey,
} from '../lib/github-client';
import { itemHref } from '../lib/item-href';
import { BridgePaneLink } from './bridge-pane-link';
import { runKey } from './bridge-selection';
import { formatDuration } from './format';
import { RepoScopeBadge } from './repo-scope-badge';

export { FleetChip } from './fleet-status';

// Labels/colors are keyed by the run-status classifier's own output
// (@agent-lcars/telemetry's classifyRunStatus, wrapped for this app by
// classifyAgentRun) rather than a presentation-local conclusion - this is also
// where the old "cancelled at ~the timeout budget -> show 'timeout'
// instead" special case now lives, moved into the classifier itself so
// there's one source of truth instead of a UI-local re-derivation.
// Exported (mirroring PipelineBadge/FleetChip's #3024 precedent) so
// run rows reuse the identical labels; the tone is RUN_OUTCOME_TONE.
export const STATUS_LABELS: Record<RunStatusClassification, string> = {
  running: 'running',
  succeeded: 'success',
  failed: 'failed',
  timeout: 'timeout',
  cancelled: 'cancelled',
  'silent-error': 'silent error',
};

export function budgetColor(fraction: number): string {
  if (fraction >= 0.8) return 'red';
  if (fraction >= 0.5) return 'yellow';
  return 'blue';
}

/** The issue/PR a live run is working, joined server-side in page.tsx. */
export interface RunItemRef {
  number: number;
  title: string;
  url: string;
}

/** How many of the most recent outcomes the Bridge's operations panel shows.
 * Exported so the two-panel detail resolver selects from the *same* slice the
 * list renders - a run that ages past this cutoff has no row to select and so
 * must not resolve to detail either. */
export const RECENT_OUTCOMES_LIMIT = 5;

/** A CLI session the Bridge lists as current work. Exported for the same
 * reason as `RECENT_OUTCOMES_LIMIT`: the detail resolver and the list must
 * agree on which sessions exist, or an ended session lingers in the detail
 * pane after its row disappears. */
export function isActiveCliSession(session: CliSession): boolean {
  return session.liveness === 'live' || session.liveness === 'idle';
}

/**
 * The bold leading label on an operational row. On the Bridge's unified
 * two-panel view the row doubles as the master list, so the title becomes the
 * responsive navigation control: its canonical detail route opens on mobile,
 * while desktop changes the Bridge's `?sel=` and opens the row in the right
 * pane. Everywhere else it stays the plain non-interactive text it has always
 * been. Only a list's row passes `selectHref`; a row's `preview` form, which
 * the pane draws, never does.
 */
export function RowTitle({
  text,
  mobileHref,
  selectHref,
}: {
  text: string;
  mobileHref?: string;
  selectHref?: string;
}) {
  if (!selectHref) {
    return (
      <Text size="sm" fw={600} className="operations-item-title">
        {text}
      </Text>
    );
  }
  return (
    <BridgePaneLink
      mobileHref={mobileHref ?? selectHref}
      paneHref={selectHref}
      size="sm"
      fw={600}
      c="inherit"
      td="none"
      className="preview-link operations-item-title"
      data-testid="bridge-row-select"
    >
      {text}
    </BridgePaneLink>
  );
}

/** The item page a run belongs to: its native work id, else its GitHub
 * issue (the projected item's number first). Undefined for a run with
 * neither anchor. */
export function runItemHref(
  run: AgentRun,
  item?: RunItemRef,
): string | undefined {
  if (run.workId) return itemHref({ workId: run.workId });
  const issue = item?.number ?? run.issueNumber;
  return issue === undefined
    ? undefined
    : itemHref({ repo: repoKey(run.repo), issue });
}

/** New title links need a known projection; existing explicit task actions
 * retain their task-history navigation contract. */
export function titleHrefForRun(
  run: AgentRun,
  item?: RunItemRef,
  previewHref: string = internalRunHref(run),
): string {
  return (
    (run.workId || item ? runItemHref(run, item) : undefined) ?? previewHref
  );
}

/** Inspect the existing run record without requiring a GitHub projection:
 * a run in flight previews on Bridge, a finished one on Sessions, each the
 * home of its list (docs/console-information-architecture.md). */
export function internalRunHref(run: AgentRun): string {
  const query = new URLSearchParams({
    repo: repoKey(run.repo),
    sel: runKey(run),
  });
  return run.status === 'completed' ? `/sessions?${query}` : `/?${query}`;
}

/** The run's preview on Agents, in its repository: where the Bridge and
 * Agents linked a run without an item page before the unification, and
 * still do (`previewHref` on the run rows). */
export function agentsRunHref(run: AgentRun): string {
  return `/agents?${new URLSearchParams({ repo: repoKey(run.repo), sel: runKey(run) })}`;
}

type FixedPipeline = Exclude<StoredPipeline, `claw-${string}`>;

const PIPELINE_LABELS: Record<FixedPipeline, string> = {
  claude: 'claude',
  codex: 'codex',
  opencode: 'opencode',
  agy: 'agy',
  goose: 'goose',
  'inbox-summary': 'inbox summary',
  'handoff-summary': 'handoff summary',
};

const PIPELINE_COLORS: Record<FixedPipeline, string> = {
  claude: 'blue',
  codex: 'teal',
  // The default violet outline shade fails AA on the dark ground.
  opencode: 'var(--lcars-periwinkle)',
  agy: 'grape',
  // Internal recipe and summary work is background context, not a coding
  // provider, so it stays neutral.
  goose: 'gray',
  'inbox-summary': 'gray',
  'handoff-summary': 'gray',
};

const isClawPipeline = (
  pipeline: StoredPipeline,
): pipeline is `claw-${string}` => pipeline.startsWith('claw-');

/**
 * Subtle pipeline source tag on run rows - context, not status, so it stays
 * small and outlined rather than competing visually with the
 * status/conclusion badge next to it. Exported (#3024) for reuse outside a
 * run/session row.
 */
export function PipelineBadge({ pipeline }: { pipeline: StoredPipeline }) {
  return (
    <Badge
      variant="outline"
      // A claw runtime is an internal executor, not a coding provider.
      color={isClawPipeline(pipeline) ? 'orange' : PIPELINE_COLORS[pipeline]}
      size="xs"
      style={{ flexShrink: 0 }}
    >
      {isClawPipeline(pipeline)
        ? `claw ${pipeline.slice('claw-'.length)}`
        : PIPELINE_LABELS[pipeline]}
    </Badge>
  );
}

// Labels/colors for the coding agent that produced a session. Distinct from
// PIPELINE_LABELS/PIPELINE_COLORS above, which tag an authoritative Run by
// its selected provider: a session's `agent` instead names the tool that
// actually produced the transcript.
const AGENT_LABELS: Record<SessionAgent, string> = {
  'claude-code': 'claude code',
  codex: 'codex',
  gemini: 'gemini',
  antigravity: 'antigravity',
  opencode: 'opencode',
};

const AGENT_COLORS: Record<SessionAgent, string> = {
  'claude-code': 'gray',
  codex: 'teal',
  gemini: 'blue',
  antigravity: 'grape',
  opencode: 'var(--lcars-periwinkle)',
};

/**
 * Session-identity badge: which coding agent produced this session's
 * transcript. Every caller passes the persisted explicit identity, which is
 * always rendered so the console does not imply Claude for another agent.
 */
export function AgentBadge({ agent }: { agent: SessionAgent }) {
  return (
    <Badge
      variant="outline"
      color={AGENT_COLORS[agent]}
      size="xs"
      style={{ flexShrink: 0 }}
    >
      {AGENT_LABELS[agent]}
    </Badge>
  );
}

// How a session's transcript reached the console: streamed live off a
// developer's machine by the watcher (`cli`) or reported by a worker
// session (`issue-agent`). Orthogonal to AGENT_* above (*which* tool
// wrote the transcript) - a codex session can arrive by either route.
const SOURCE_LABELS: Record<SessionSource, string> = {
  cli: 'cli',
  'issue-agent': 'agent',
};

const SOURCE_COLORS: Record<SessionSource, string> = {
  cli: 'blue',
  'issue-agent': 'violet',
};

/**
 * Session-provenance badge, shared by the /sessions archive (table and
 * card layouts) and the session detail header. Those three call sites each
 * carried their own inline `source === 'cli' ? 'blue' : 'violet'` copy of
 * this mapping until #43 - they agreed, but nothing made them agree, so a
 * tweak to one would have drifted silently from the others.
 */
export function SourceBadge({
  source,
  size,
}: {
  source: SessionSource;
  size?: string;
}) {
  return (
    <Badge variant="outline" size={size} color={SOURCE_COLORS[source]}>
      {SOURCE_LABELS[source]}
    </Badge>
  );
}

/**
 * Which watched repo an item/run/session belongs to. Renders nothing when
 * only one repo is configured - the overwhelmingly common case today - so
 * every row stays exactly as quiet as it was before multi-repo support
 * existed.
 */
export function RepoBadge({ repo }: { repo: { owner: string; name: string } }) {
  const watchedRepos = getWatchedRepos();
  if (watchedRepos.length <= 1) {
    return null;
  }
  // Re-resolve against the current config rather than trusting `repo`'s own
  // `alias` field: `repo` may be a run/session record that predates the
  // repo's alias being set (or that was fetched straight from stored
  // telemetry, never touching getWatchedRepos() at all), so the config is
  // the only reliably up to date source of truth for display purposes.
  const configured = watchedRepos.find(
    (watched) => watched.owner === repo.owner && watched.name === repo.name,
  );
  return (
    <RepoScopeBadge
      repoKey={repoKey(configured ?? repo)}
      display={repoDisplayName(configured ?? repo)}
    />
  );
}

export function ScreenshotStableDuration({ seconds }: { seconds: number }) {
  return (
    <span data-screenshot="hide" data-screenshot-width="duration">
      {formatDuration(seconds)}
    </span>
  );
}

/**
 * The autoscaler-aware replacement for the old "all runners offline" alert:
 * that condition can no longer fire meaningfully (a scaled-to-zero pool is
 * normal), so the real health signal is a live run stuck waiting for a
 * runner the autoscaler should have supplied by now.
 */
export function QueueHealthAlert({ liveRuns }: { liveRuns: AgentRun[] }) {
  const stalledRun = findStalledQueuedRun(liveRuns);
  if (!stalledRun) return null;
  return (
    <Alert color="red" variant="light" data-testid="queue-health-alert">
      A run has been queued for{' '}
      <ScreenshotStableDuration seconds={stalledRun.elapsedSeconds} /> — the
      runner autoscaler may not be supplying runners.
    </Alert>
  );
}

/**
 * Every run in a live-run group is already live (queued/running), so a
 * pipeline appearing more than once in one group is unambiguously a duplicate
 * dispatch, not a status-mix artifact. Returns e.g. `"2 claude"` per
 * duplicated pipeline, undefined when the group's runs are each on a distinct
 * pipeline (a genuine cross-pipeline race, not an anomaly - see #306's
 * LogicalWork model, which treats these two cases distinctly).
 */
export function duplicatePipelineSummary(runs: AgentRun[]): string | undefined {
  const duplicated = duplicateLivePipelineGroups(runs);
  if (duplicated.size === 0) return undefined;
  return Array.from(duplicated.entries())
    .map(([pipeline, group]) => `${group.length} ${pipeline}`)
    .join(', ');
}

// Exported (mirroring PipelineBadge/FleetChip's #3024 precedent) for reuse
// on the /sessions archive page's liveness column.
export const LIVENESS_LABELS: Record<CliSession['liveness'], string> = {
  live: 'live',
  idle: 'idle',
  ended: 'ended',
  stale: 'stale',
};
