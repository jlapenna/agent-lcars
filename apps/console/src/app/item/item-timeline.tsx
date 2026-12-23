import { parseRunGeneration } from '@agent-lcars/dispatch-contracts';
import type { ItemTimelineEvent } from '@agent-lcars/work';
import { Anchor, Group, Text } from '@mantine/core';

import { OpsPanel } from '../ops-primitives';
import { safeHttpUrl } from '../work/safe-url';
import { type TimelineRun, workMilestones } from './work-milestones';

const dayFormat = new Intl.DateTimeFormat('en-GB', {
  dateStyle: 'medium',
  timeZone: 'UTC',
});

export function ItemTimeline({
  events,
  title,
  runs,
  hasConversation,
  waitingRunId,
  workHref = '',
  canViewSessions = false,
  recoveryRunId,
}: {
  events: ItemTimelineEvent[];
  title: string;
  runs: TimelineRun[];
  hasConversation: boolean;
  waitingRunId?: string;
  /** Jobs links to the Work page that owns the run and output anchors. */
  workHref?: string;
  canViewSessions?: boolean;
  recoveryRunId?: string;
}) {
  const utc = events.map((event) =>
    event.at.endsWith('Z')
      ? event
      : { ...event, at: new Date(event.at).toISOString() },
  );
  const story = workMilestones(utc, title, runs, {
    waitingRunId,
    hasConversation,
  });
  return (
    <OpsPanel title="Timeline" aria-label="Timeline">
      {utc.length === 0 ? (
        <Text size="sm" c="dimmed">
          No events recorded.
        </Text>
      ) : (
        <div className="item-timeline">
          {story.length > 0 ? (
            <ol className="timeline-track" aria-label="Work milestones">
              {story.map(
                (
                  {
                    at,
                    headline,
                    detail,
                    ref,
                    output,
                    sessionId,
                    restoreFailureRunId,
                  },
                  i,
                ) => {
                  const href = safeHttpUrl(ref);
                  const newDay =
                    at.slice(0, 10) !== story[i - 1]?.at.slice(0, 10);
                  return (
                    <li key={i}>
                      {newDay && (
                        <span className="timeline-day">
                          {dayFormat.format(new Date(at))} · UTC
                        </span>
                      )}
                      <time dateTime={at}>{at.slice(11, 19)}</time>
                      <strong>{headline}</strong>
                      {detail && <p>{detail}</p>}
                      {canViewSessions && sessionId && (
                        <Anchor
                          size="sm"
                          href={`/sessions/${encodeURIComponent(sessionId)}`}
                        >
                          Previous session
                        </Anchor>
                      )}
                      {restoreFailureRunId &&
                        recoveryRunId === restoreFailureRunId && (
                          <p>
                            <Anchor href="#item-actions" size="sm">
                              Go to Actions
                            </Anchor>{' '}
                            and open Reply or Retry. Choose an agent if needed,
                            then select <b>Start a new session</b>.
                          </p>
                        )}
                      {(href || (hasConversation && output)) && (
                        <Group gap="md" mt={4}>
                          {hasConversation && output && (
                            <Anchor size="sm" href={workHref + output.href}>
                              {output.label}
                            </Anchor>
                          )}
                          {href && (
                            <Anchor href={href} size="sm">
                              View deliverable
                            </Anchor>
                          )}
                        </Group>
                      )}
                    </li>
                  );
                },
              )}
            </ol>
          ) : (
            <Text c="dimmed" size="sm">
              Only technical events were recorded.
            </Text>
          )}
          <details className="lcars-disclosure">
            <summary className="lcars-disclosure__summary">
              Event log · {utc.length} {utc.length === 1 ? 'event' : 'events'}
            </summary>
            <ol
              className="timeline-log lcars-disclosure__content"
              aria-label="Recorded events"
            >
              {utc.map(({ at, label, detail, runId }, i) => (
                <li key={i}>
                  <time dateTime={at}>
                    {at.replace('T', ' ').replace(/(?:\.000)?Z$/, '')}
                  </time>
                  {' · '}
                  {runId && (
                    <>
                      <Anchor
                        size="sm"
                        href={`${workHref}#run-${encodeURIComponent(runId)}`}
                        title={runId}
                      >
                        Run {parseRunGeneration(runId) ?? runId}
                      </Anchor>
                      {' · '}
                    </>
                  )}
                  <strong>{label}</strong>
                  {detail && <> · {detail}</>}
                </li>
              ))}
            </ol>
          </details>
        </div>
      )}
    </OpsPanel>
  );
}
