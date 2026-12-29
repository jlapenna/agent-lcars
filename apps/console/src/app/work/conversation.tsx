import { isClaudeSubagentSessionId } from '@agent-lcars/telemetry';
import type { ItemView } from '@agent-lcars/work/derive';
import { Anchor, Badge, Group, Stack, Text } from '@mantine/core';

import { outputReport } from '../../lib/output-report';
import { ConsoleMarkdown } from '../console-markdown';
import { HumanNeededSummary } from '../human-needed-summary';
import { IssueSourceLink } from '../issue-source';
import { clawRoundQuestion } from './event-work';
import { HumanReply } from './human-reply';
import { ProviderFallbackSummary } from './provider-fallback-summary';
import { resultRefs } from './result-refs';
import { RunEvidenceSummary } from './run-evidence-summary';
import { safeHttpUrl } from './safe-url';

/** Same rendering rule `page.tsx`'s `RunRef` already uses: `result.ref` is
 *  agent-reported and opaque, so it becomes a link only once `safeHttpUrl`
 *  confirms it is an absolute http(s) URL. */
function TurnRef({ value }: { value: string | undefined }) {
  const href = safeHttpUrl(value);
  if (!href) return null;
  return (
    <Anchor href={href} target="_blank" rel="noreferrer" size="xs">
      {new URL(href).hostname === 'github.com' ? 'GitHub ref ↗' : 'ref'}
    </Anchor>
  );
}

function HumanTurn({
  text,
  principal,
  channel,
  isReply,
}: {
  text: string;
  principal: string;
  channel: string;
  isReply: boolean;
}) {
  return (
    <Stack gap={2}>
      <Text size="xs" c="dimmed">
        {principal} via {channel}
      </Text>
      {isReply ? (
        <HumanReply text={text} showOriginal />
      ) : (
        <ConsoleMarkdown>{text}</ConsoleMarkdown>
      )}
    </Stack>
  );
}

function AgentTurn({
  message,
  report,
  resultRef,
  sessionId,
  canViewSessions,
}: {
  message: string;
  /** The message is the round's deliverable, not commentary on one. */
  report: ReturnType<typeof outputReport>;
  resultRef: string[];
  sessionId: string | undefined;
  canViewSessions: boolean;
}) {
  return (
    <Stack gap={2} data-testid="agent-turn">
      <Group gap="xs">
        <Text size="xs" c="dimmed">
          agent
        </Text>
        {report && (
          <Badge size="xs" color="teal" variant="light">
            {report.preview ? 'Report preview' : 'Report'}
          </Badge>
        )}
        {report?.warning && <Text size="sm">{report.warning}</Text>}
      </Group>
      <ConsoleMarkdown hideImages={Boolean(report)}>{message}</ConsoleMarkdown>
      <Group gap="xs">
        <>
          {resultRef.map((value) => (
            <TurnRef key={value} value={value} />
          ))}
        </>
        {canViewSessions && sessionId !== undefined && (
          <Anchor href={`/sessions/${encodeURIComponent(sessionId)}`} size="xs">
            session
          </Anchor>
        )}
      </Group>
    </Stack>
  );
}

/**
 * The derived conversation view: for each round (`ItemView.runs`, already
 * oldest-first), the human turn that opened it followed by the agent's
 * turn, when it left one. Round 1's human turn is the item's own
 * description, attributed to its origin -- there is no `reply` on the
 * first run, `params.reply` only exists from round 2 on
 * (`libs/work/src/derive.ts`'s `ItemRunView`).
 *
 * Presentational only: no data fetching, no server calls. `item.sessions`
 * is joined by `runId` for the agent turn's session link, same join key
 * the item page's Sessions (`TaskDetailHistory`) uses.
 */
export function Conversation({
  item,
  canViewSessions = true,
}: {
  item: ItemView;
  canViewSessions?: boolean;
}) {
  const rounds = item.runs.map((run, index) => {
    const isFirstRound = index === 0;
    const clawQuestion = clawRoundQuestion(run);
    const humanText =
      clawQuestion ??
      run.reply ??
      (isFirstRound
        ? (run.issue?.description ?? item.spec.description)
        : undefined);
    const humanPrincipal =
      clawQuestion !== undefined || (isFirstRound && run.reply === undefined)
        ? item.origin.principal
        : (run.replyPrincipal ?? 'unknown');
    const humanChannel =
      clawQuestion !== undefined || (isFirstRound && run.reply === undefined)
        ? item.origin.channel
        : (run.replyChannel ?? 'unknown');
    const session = item.sessions.find(
      (s) => s.runId === run.runId && !isClaudeSubagentSessionId(s.sessionId),
    );
    return (
      <Stack key={run.runId} gap="xs">
        {run.issue ? <IssueSourceLink issue={run.issue} /> : null}
        <ProviderFallbackSummary run={run} />
        {humanText !== undefined && (
          <HumanTurn
            text={humanText}
            isReply={clawQuestion === undefined && run.reply !== undefined}
            principal={humanPrincipal}
            channel={humanChannel}
          />
        )}
        {(run.result?.message !== undefined ||
          Boolean(run.result?.humanNeededActions?.length)) && (
          <Stack id={`output-${run.runId}`} tabIndex={-1} gap="xs">
            {(run.result?.summary === 'park' ||
              run.result?.summary === 'handoff-summary') && (
              <HumanNeededSummary actions={run.result.humanNeededActions} />
            )}
            {run.result?.message !== undefined && (
              <AgentTurn
                message={run.result.message}
                report={outputReport(run)}
                resultRef={resultRefs(run.result)}
                sessionId={session?.sessionId}
                canViewSessions={canViewSessions}
              />
            )}
          </Stack>
        )}
        {run.evidence && (
          <details className="lcars-disclosure">
            <summary className="lcars-disclosure__summary">Run details</summary>
            <RunEvidenceSummary run={run} />
          </details>
        )}
      </Stack>
    );
  });
  return (
    <Stack gap="md" className="conversation">
      {rounds.length > 1 && (
        <details className="lcars-disclosure">
          <summary className="lcars-disclosure__summary">
            Earlier rounds ({rounds.length - 1})
          </summary>
          <Stack gap="md">{rounds.slice(0, -1)}</Stack>
        </details>
      )}
      {rounds.at(-1)}
    </Stack>
  );
}
