import type { IssueAgentSessionDoc } from '@agent-lcars/telemetry';

import type { AgentRun } from '../../lib/agent-activity';
import type { CliSession } from '../../lib/cli-sessions';
import type { RunItemRef } from '../agent-activity-panel';
import { ActiveDispatchesPanel, CliSessionsPanel } from '../ops-panels';

/**
 * Every actor currently working something (design/fleet-console.html
 * #agents): the active dispatches table with its Runner column, then the
 * interactive CLI sessions in the same panel language.
 */
export function ActiveAgentsSection({
  liveRuns,
  itemsByRunId,
  activeSessions,
  sessionsByRunId = {},
  activityFetchedAt,
  hiddenHostSessions,
  allSessionsHref,
  previewHrefFor,
}: {
  liveRuns: AgentRun[];
  itemsByRunId: Record<string, RunItemRef>;
  activeSessions: CliSession[];
  /** Joined `issue-agent` session docs, keyed by `AgentRun.id` - see
   * `indexSessionsByRunId` in run-classification.ts. */
  sessionsByRunId?: Record<string, IssueAgentSessionDoc>;
  /** When the runs were read, for the panel's `updated` age. */
  activityFetchedAt?: string;
  /** Active host-scoped sessions this view's repository filter left out. */
  hiddenHostSessions?: number;
  /** Where the hidden host sessions can still be listed, unfiltered. */
  allSessionsHref?: string;
  /** Previews a run without an item page on the Agents page itself. */
  previewHrefFor?: (run: AgentRun) => string;
}) {
  return (
    <div className="agents-active" data-testid="active-agents-section">
      <ActiveDispatchesPanel
        liveRuns={liveRuns}
        itemsByRunId={itemsByRunId}
        sessionsByRunId={sessionsByRunId}
        showRunner
        // The fleet snapshot bar above already carries the alert.
        showQueueHealth={false}
        testId="active-dispatches"
        previewHrefFor={previewHrefFor}
        updatedAt={activityFetchedAt}
      />
      {activeSessions.length > 0 && (
        <CliSessionsPanel
          sessions={activeSessions}
          hiddenHostSessions={hiddenHostSessions}
          allSessionsHref={allSessionsHref}
        />
      )}
    </div>
  );
}
