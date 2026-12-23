import { parseRunGeneration } from '@agent-lcars/dispatch-contracts';
import type { ItemTimelineEvent } from '@agent-lcars/work';
import { Anchor, Text } from '@mantine/core';

import { OpsPanel } from '../ops-primitives';

export function ItemTimeline({ events }: { events: ItemTimelineEvent[] }) {
  return (
    <OpsPanel title="Timeline" count={events.length} aria-label="Timeline">
      {events.length === 0 ? (
        <Text size="sm" c="dimmed">
          No events recorded.
        </Text>
      ) : (
        <details className="lcars-disclosure">
          <summary className="lcars-disclosure__summary">
            Full timeline · oldest first · UTC
          </summary>
          <ol className="item-events lcars-disclosure__content">
            {events.map(({ at, label, detail, runId }, index) => (
              <li key={index}>
                <time dateTime={at}>
                  {at.replace('T', ' ').replace(/(?:\.000)?Z$/, '')}
                </time>
                {' · '}
                {runId && (
                  <>
                    <Anchor
                      size="sm"
                      href={`#run-${encodeURIComponent(runId)}`}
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
      )}
    </OpsPanel>
  );
}
