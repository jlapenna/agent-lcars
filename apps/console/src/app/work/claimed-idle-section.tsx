import { Anchor, Badge, Group, Text } from '@mantine/core';

import type { ActionItem } from '../../lib/action-items';
import type { AuthoritativeTaskState } from '../../lib/authoritative-task-state';
import {
  claimedIdleReason,
  mostRecentSessionForItem,
} from '../../lib/claimed-idle';
import type { CliSession } from '../../lib/cli-sessions';
import { repoItemKey, repoKey } from '../../lib/watched-repo';
import { CompactItemRow } from '../compact-item-row';
import { CloseIssueButton, ItemOverflowMenu } from '../item-overflow-menu';
import { OpsPanel, UNAVAILABLE } from '../ops-primitives';
import { RelativeTime } from '../relative-time';

/**
 * The orchestrator's own view of whether this item's mutex is actually
 * held, independent of the attempts/CLI-session signal that put it in this
 * section in the first place (#1015). `deriveClaimedIdle` only sees a GitHub
 * Actions attempt or a live/idle CLI session as "live" - a run the
 * orchestrator has decided but not yet dispatched (`pending`), or one whose
 * attempt fell out of the console's own visibility, would still show up
 * here as a false "idle" claim without this. Absent authoritative state
 * (repo outside the orchestrator's coverage, or the read failed) renders
 * nothing, same as `LogicalWorkCard`'s own `provenance: 'unavailable'`
 * handling.
 */
function activeOrchestratorRun(state: AuthoritativeTaskState | undefined) {
  if (!state?.activeRunId) return undefined;
  return state.runs.find((run) => run.runId === state.activeRunId);
}

/**
 * "Claimed but Idle": open items the fleet has claimed (assignee
 * `agent-lcars-bot`) with no live run and no live/idle CLI session actually
 * working them - see deriveClaimedIdle in claimed-idle.ts. A stale claim
 * per the agent-lcars-dev skill's issue-ownership guardrail ("agent-lcars-bot
 * assigned but no live run or session ⇒ the claim is stale; take over"). Before this
 * section existed these were only discoverable by noticing silence on an
 * issue.
 */
export function ClaimedIdleSection({
  items,
  cliSessions = [],
  authoritativeStates,
  unavailableTaskKeys,
  warnings = [],
}: {
  items: ActionItem[];
  /** Reads that failed behind this list: a missing live run or session can
   * make busy work look idle, so the list says it may be wrong. */
  warnings?: readonly string[];
  /** Every fetched CLI session, any liveness - joined per item (via
   * `mostRecentSessionForItem`) so a maintainer can click into whatever the
   * fleet last did here, even after the session itself went idle/ended
   * (#182). Deliberately not just `activeSessions`: an item only lands in
   * this section *because* it has no active session behind it. */
  cliSessions?: CliSession[];
  /** The same orchestrator-authoritative read `page.tsx` already fetches
   * for every item on this page (see `readAuthoritativeTaskStates`) -
   * surfaces a "locked" badge when the orchestrator disagrees with this
   * section's own attempts/session-based idleness signal (#1015). */
  authoritativeStates?: Map<string, AuthoritativeTaskState>;
  /** Task keys whose authoritative read failed, from the same fetch. Tells
   * a missing `authoritativeStates` entry apart from a task the orchestrator
   * genuinely has no record of (never dispatched). */
  unavailableTaskKeys?: ReadonlySet<string>;
}) {
  // This panel exists to surface a problem that needs intervention. An empty
  // "all clear" panel pushes the working set below the fold while adding no
  // decision or action, so let the live Fleet strip be the quiet healthy
  // state and reserve this space for actual stale claims.
  // A failed read is not an all-clear, so it keeps the panel.
  if (items.length === 0 && warnings.length === 0) return null;

  return (
    <OpsPanel
      title="Claimed but idle"
      // A failed read behind the list makes its size unknown, not this count.
      count={warnings.length > 0 ? UNAVAILABLE : items.length}
      meta="no live run or session"
      className="operations-panel"
      data-testid="claimed-idle-section"
    >
      {warnings.map((warning) => (
        <Text
          key={warning}
          role="alert"
          size="sm"
          data-testid="claimed-idle-warning"
        >
          {warning}
        </Text>
      ))}
      <div className="ops-rows">
        {items.map((item) => {
          const session = mostRecentSessionForItem(item, cliSessions);
          const key = repoItemKey(item.repo, item.number);
          const state = authoritativeStates?.get(key);
          const activeRun = activeOrchestratorRun(state);
          const reason = claimedIdleReason(
            state ??
              (authoritativeStates === undefined ||
              unavailableTaskKeys?.has(key)
                ? undefined
                : 'absent'),
            { observeUntil: item.observeUntil },
          );
          return (
            <div
              key={`${repoKey(item.repo)}-${item.kind}-${item.number}`}
              className="operations-row"
            >
              <CompactItemRow
                item={item}
                hint={
                  <>
                    updated <RelativeTime iso={item.updatedAt} />
                  </>
                }
                action={
                  <Group gap={4} wrap="nowrap">
                    {activeRun && (
                      <Badge
                        variant="filled"
                        color="blue"
                        size="xs"
                        data-testid="claimed-idle-active-run"
                      >
                        locked · {activeRun.state}
                      </Badge>
                    )}
                    {reason && (
                      <Badge
                        variant="light"
                        color={
                          reason.kind === 'finished'
                            ? 'green'
                            : reason.kind === 'observing'
                              ? 'blue'
                              : 'gray'
                        }
                        size="xs"
                        data-testid="claimed-idle-reason"
                        title={
                          reason.kind === 'observing' && item.observeUntil
                            ? item.observeUntil
                            : reason.label
                        }
                      >
                        {reason.label}
                      </Badge>
                    )}
                    {session && (
                      <Anchor
                        href={`/sessions/${session.sessionId}`}
                        size="xs"
                        c="dimmed"
                        data-testid="claimed-idle-session-link"
                      >
                        session
                      </Anchor>
                    )}
                  </Group>
                }
              />
              <Group gap={4} wrap="nowrap" className="operations-row__actions">
                {reason?.kind === 'finished' && (
                  <CloseIssueButton item={item} />
                )}
                <ItemOverflowMenu item={item} />
              </Group>
            </div>
          );
        })}
      </div>
    </OpsPanel>
  );
}
