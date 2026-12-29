import { parseRunGeneration } from '@agent-lcars/dispatch-contracts';
import type { ItemTimelineEvent } from '@agent-lcars/work';
import type {
  ItemRunView,
  ItemSessionView,
  ItemView,
} from '@agent-lcars/work/derive';
import { Anchor, Group, Stack, Text } from '@mantine/core';

import {
  sessionContinuity,
  sessionExplanation,
} from '../item/session-continuity';
import { OpsPanel } from '../ops-primitives';
import { SessionRow } from '../session-row';

interface Segment {
  provider: string;
  sessionId?: string;
  sessions: Map<string, ItemSessionView>;
  attempts: { run: ItemRunView; evidence?: ItemTimelineEvent }[];
}

/** Runs are in conversation order. A requested ID identifies a target,
 * never proof that the provider actually continued that conversation. */
export function sessionGroups(item: ItemView, events: ItemTimelineEvent[]) {
  const evidence = sessionContinuity(events);
  const byRun = new Map<string, ItemSessionView[]>();
  for (const session of item.sessions) {
    const rows = byRun.get(session.runId) ?? [];
    rows.push(session);
    byRun.set(session.runId, rows);
  }
  const groups: Segment[] = [];
  for (const run of item.runs) {
    const receipt = evidence.get(run.runId);
    const sessions = byRun.get(run.runId) ?? [];
    const resumed =
      receipt?.label === 'Resumed the previous session' && receipt.sessionId;
    const previous = groups.at(-1);
    const segment: Segment =
      previous &&
      resumed &&
      previous.sessionId === resumed &&
      previous.provider === run.pipeline
        ? previous
        : {
            provider: run.pipeline,
            sessionId:
              resumed ||
              (sessions.length === 1 && !receipt?.sessionId
                ? sessions[0].sessionId
                : undefined),
            sessions: new Map(),
            attempts: [],
          };
    if (segment !== previous) groups.push(segment);
    segment.attempts.push({ run, evidence: receipt });
    for (const session of sessions)
      segment.sessions.set(session.sessionId, session);
  }
  return groups.reverse();
}

function Attempt({
  run,
  evidence,
  canViewSessions,
  targetTitle,
  sessions,
}: Segment['attempts'][number] & {
  canViewSessions: boolean;
  sessions: Segment['sessions'];
  targetTitle?: string;
}) {
  const detail = evidence && sessionExplanation(evidence);
  const id = evidence?.sessionId;
  const confirmed = evidence?.label === 'Resumed the previous session';
  return (
    <div>
      <Group gap="xs">
        <Anchor
          size="sm"
          href={'#run-' + encodeURIComponent(run.runId)}
          title={run.runId}
        >
          Run {parseRunGeneration(run.runId) ?? run.runId}
        </Anchor>
        <Text size="xs" c="dimmed" component="time" dateTime={run.createdAt}>
          {new Date(run.createdAt).toISOString().slice(0, 16).replace('T', ' ')}{' '}
          UTC
        </Text>
        <Text size="sm" fw={500}>
          {evidence?.label ??
            (sessions.size
              ? 'Session recorded'
              : run.state === 'running'
                ? 'No session recorded yet'
                : run.pipeline.startsWith('claw-')
                  ? 'Sessions on this runtime are not recorded'
                  : 'Session history unknown')}
        </Text>
      </Group>
      {detail && (
        <Text size="sm" c="dimmed">
          {detail}
        </Text>
      )}
      {canViewSessions && id && (!confirmed || !sessions.has(id)) && (
        <Anchor size="sm" href={'/sessions/' + encodeURIComponent(id)}>
          {confirmed ? 'Continued session' : 'Requested session'}
          {targetTitle && ' · ' + targetTitle}
        </Anchor>
      )}
    </div>
  );
}

export function SessionHistory({
  item,
  events,
  canViewSessions,
}: {
  item: ItemView;
  events: ItemTimelineEvent[];
  canViewSessions: boolean;
}) {
  const groups = sessionGroups(item, events);
  const titles = new Map(item.sessions.map((s) => [s.sessionId, s.title]));
  const pinned =
    item.state === 'running' ||
    item.state === 'parked' ||
    item.state === 'failed';
  return (
    <OpsPanel title="Session history" aria-label="Session history">
      {groups.length === 0 && (
        <Text size="sm" c="dimmed">
          No sessions yet.
        </Text>
      )}
      {groups.map(({ attempts, provider, sessions }, index) => {
        const first = attempts[0];
        const count = attempts.length;
        const content = (
          <Stack gap="xs" className="session-attempts">
            {[...sessions.values()].map((session) => (
              <SessionRow
                key={session.sessionId}
                form="card"
                itemSession={session}
                canViewSessions={canViewSessions}
                pinned={pinned}
              />
            ))}
            {attempts.map((attempt) => (
              <Attempt
                key={attempt.run.runId}
                {...attempt}
                sessions={sessions}
                targetTitle={
                  attempt.evidence?.sessionId
                    ? titles.get(attempt.evidence.sessionId)
                    : undefined
                }
                canViewSessions={canViewSessions}
              />
            ))}
          </Stack>
        );
        const title =
          provider + ' · ' + count + (count === 1 ? ' run' : ' runs');
        return index === 0 ? (
          <div key={first.run.runId}>
            <Text size="sm" fw={600}>
              Latest · {title}
            </Text>
            {content}
          </div>
        ) : (
          <details className="lcars-disclosure" key={first.run.runId}>
            <summary className="lcars-disclosure__summary">
              {provider} · Run{' '}
              {parseRunGeneration(first.run.runId) ?? first.run.runId}
              {count > 1 && ' + ' + (count - 1)} ·{' '}
              {first.evidence?.label ??
                sessions.values().next().value?.title ??
                (sessions.size
                  ? 'Session recorded'
                  : provider.startsWith('claw-')
                    ? 'Not recorded'
                    : 'Unknown history')}
            </summary>
            {content}
          </details>
        );
      })}
    </OpsPanel>
  );
}
