import type { SessionDoc, TranscriptArchive } from '@agent-lcars/telemetry';
import {
  displayLiveness,
  isClaudeSubagentSessionId,
  totalTokens,
  watchableHerdrPaneId,
} from '@agent-lcars/telemetry';
import type { ArtifactSummary } from '@agent-lcars/work';
import { Anchor, Button, Group, SimpleGrid, Stack, Text } from '@mantine/core';
import type { ReactNode } from 'react';

import { ArtifactList } from '../../../components/artifact-list';
import { CODEX_TOKEN_FIELDS } from '../../../lib/codex-session-usage';
import {
  agentSessionResumeScript,
  sessionLiveViewUrl,
  shareArtifactUrl,
} from '../../../lib/deployment';
import {
  sessionDurationSeconds,
  transcriptStatus,
} from '../../../lib/session-archive';
import { AgentBadge, SourceBadge } from '../../agent-activity-panel';
import { Eyebrow } from '../../eyebrow';
import { formatCost, formatDuration } from '../../format';
import { OpsPanel } from '../../ops-primitives';
import { RelativeTime } from '../../relative-time';
import { SessionAsk } from '../../session-ask';
import { SessionLivenessMark } from '../../session-liveness-mark';
import { SessionStatusLine } from '../../session-status-line';
import { TakeoverCommand } from '../../takeover-command';
import { sessionStanding, sessionTaskHref } from './session-standing';

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <Stack gap={0}>
      <Eyebrow>{label}</Eyebrow>
      <Text size="sm" style={{ overflowWrap: 'anywhere' }}>
        {children}
      </Text>
    </Stack>
  );
}

function formatTokens(doc: SessionDoc): string {
  const total = totalTokens(doc.tokens);
  const parts = [
    `in ${doc.tokens.inputTokens.toLocaleString('en-US')}`,
    `out ${doc.tokens.outputTokens.toLocaleString('en-US')}`,
  ];
  if (doc.tokens.cacheCreationTokens > 0) {
    parts.push(
      `cache-create ${doc.tokens.cacheCreationTokens.toLocaleString('en-US')}`,
    );
  }
  if (doc.tokens.cacheReadTokens > 0) {
    parts.push(
      `cache-read ${doc.tokens.cacheReadTokens.toLocaleString('en-US')}`,
    );
  }
  return `${total.toLocaleString('en-US')} cost-weighted total (${parts.join(', ')})`;
}

/** How long the session archive keeps the transcript. The time zone is fixed so
 * that the server and the browser agree. */
function transcriptKept(archive: TranscriptArchive, now: string): string {
  const { status, ...kept } = transcriptStatus(archive, now);
  if ('expiresAt' in kept)
    return `Kept until ${new Date(kept.expiresAt).toLocaleDateString('en-US', {
      dateStyle: 'medium',
      timeZone: 'America/Los_Angeles',
    })}`;
  return status === 'deleted' ? 'Deleted' : 'Expired';
}

const isKept = (doc: SessionDoc, now: string) =>
  !doc.transcriptArchive ||
  transcriptStatus(doc.transcriptArchive, now).status === 'available';

function resumable(doc: SessionDoc, now: string): boolean {
  // Gated on the agent, not just the source: `resume-archive` installs the
  // JSONL under ~/.claude/projects and runs `claude --resume`, so it cannot
  // resume a Codex rollout. Native session records include a transcript URI
  // for every provider, so offering this unconditionally would hand out a
  // command that silently cannot work for the session shown.
  return (
    doc.source === 'issue-agent' &&
    Boolean(doc.transcriptGcsUri) &&
    isKept(doc, now) &&
    doc.agent === 'claude-code' &&
    !isClaudeSubagentSessionId(doc.sessionId)
  );
}

/**
 * The page's lead (docs/console-information-architecture.md, "Session
 * page"): where the session stands in one sentence, what the agent says it
 * is doing, where it runs, and the page's only action controls. `children`
 * is the message control, which the page owns. Renders unconditionally
 * (never gated on the transcript load succeeding) so a GCS failure never
 * takes down the whole page - see session-detail.ts/session-transcript.ts.
 */
export function SessionStanding({
  doc,
  now,
  children,
}: {
  doc: SessionDoc;
  now: string;
  children?: ReactNode;
}) {
  const liveness = displayLiveness(
    doc.liveness,
    doc.lastActivityAt,
    now,
    doc.observedAt,
  );
  const standing = sessionStanding(doc, liveness);
  const liveViewUrl =
    doc.source === 'cli'
      ? sessionLiveViewUrl({
          liveness,
          host: doc.host,
          herdrPaneId: watchableHerdrPaneId(doc),
        })
      : undefined;
  const taskHref = sessionTaskHref(doc);
  const branch =
    doc.deliverables.branch ?? (doc.source === 'cli' ? doc.branch : undefined);

  return (
    <OpsPanel title="Standing">
      <Stack gap="sm" data-testid="session-header">
        <Text
          size="lg"
          fw={600}
          data-testid="session-standing"
          data-tone={standing.tone}
          style={{ overflowWrap: 'anywhere' }}
        >
          {standing.lead} <RelativeTime iso={standing.at} />
          {standing.over &&
            ` after ${formatDuration(sessionDurationSeconds(doc.startedAt, doc.lastActivityAt))}`}
          {standing.reason && `: ${standing.reason}`}
        </Text>

        <SessionAsk blocked={doc.blocked} />

        <SessionStatusLine
          status={doc.status}
          statusUpdatedAt={doc.statusUpdatedAt}
          liveness={liveness}
        />

        <Group gap="sm" wrap="wrap" align="center">
          <SessionLivenessMark
            session={{ ...doc, liveness }}
            testId="session-header-liveness"
          />
          <SourceBadge source={doc.source} />
          <AgentBadge agent={doc.agent} />
          {doc.repo && (
            <Text size="sm" c="dimmed" style={{ overflowWrap: 'anywhere' }}>
              {doc.repo.owner}/{doc.repo.name}
            </Text>
          )}
          {branch && (
            <Text size="sm" c="dimmed" style={{ overflowWrap: 'anywhere' }}>
              {branch}
            </Text>
          )}
          {doc.source === 'cli' && doc.host && (
            <Text size="sm" c="dimmed">
              {doc.host}
            </Text>
          )}
        </Group>

        {(taskHref || liveViewUrl) && (
          <Group gap="xs" wrap="wrap" align="center">
            {taskHref && (
              <Button
                component="a"
                href={taskHref}
                size="compact-sm"
                data-testid="session-open-task"
              >
                Open task
              </Button>
            )}
            {liveViewUrl && (
              <Anchor
                href={liveViewUrl}
                target="_blank"
                rel="noreferrer"
                size="sm"
                data-testid="session-header-live-view"
              >
                Open live ↗
              </Anchor>
            )}
            {taskHref && (
              <Text size="xs" c="dimmed">
                Replies, retries and review happen on the task.
              </Text>
            )}
          </Group>
        )}

        {children}

        {resumable(doc, now) && (
          <details className="lcars-disclosure" data-testid="session-continue">
            <summary className="lcars-disclosure__summary">
              Continue locally
            </summary>
            <Stack gap={4} className="lcars-disclosure__content">
              <Text size="xs" c="dimmed">
                This runner&apos;s container is gone, but its transcript is
                archived — run this on a workstation checkout to resume it
                there.
              </Text>
              <TakeoverCommand
                command={`${agentSessionResumeScript()} resume-archive ${doc.transcriptGcsUri}`}
              />
            </Stack>
          </details>
        )}
      </Stack>
    </OpsPanel>
  );
}

/**
 * What the session produced: pull requests, branch and commits, the files
 * it shared, and the Work it took over or handed to the fleet (`children`).
 * Omitted when there is none of them.
 */
export function SessionResults({
  doc,
  artifacts,
  children,
}: {
  doc: SessionDoc;
  /** The session's registered artifacts; undefined when they could not be
   * read, which leaves the list to load and report them itself. */
  artifacts?: readonly ArtifactSummary[];
  children?: ReactNode;
}) {
  const cliHost = doc.source === 'cli' ? doc.host : undefined;
  const cliArtifacts = doc.source === 'cli' ? (doc.artifacts ?? []) : [];
  const repo = doc.repo;
  const hasDeliverables =
    doc.deliverables.prNumbers.length > 0 ||
    doc.deliverables.commitShas.length > 0 ||
    Boolean(doc.deliverables.branch);
  const artifactHost =
    artifacts?.length === 0 && cliArtifacts.length === 0 ? undefined : cliHost;
  if (!hasDeliverables && !artifactHost && !children) return null;

  return (
    <OpsPanel title="Results">
      <Stack gap="md" data-testid="session-results">
        {hasDeliverables && (
          <Stack gap={4}>
            <Eyebrow>Deliverables</Eyebrow>
            <Group gap="sm" wrap="wrap">
              {doc.deliverables.branch && (
                <Text size="sm">branch: {doc.deliverables.branch}</Text>
              )}
              {repo &&
                doc.deliverables.prNumbers.map((number) => (
                  <Anchor
                    key={number}
                    href={`https://github.com/${repo.owner}/${repo.name}/pull/${number}`}
                    target="_blank"
                    rel="noreferrer"
                    size="sm"
                  >
                    GitHub PR #{number} ↗
                  </Anchor>
                ))}
              {doc.deliverables.commitShas.length > 0 && (
                <Text size="sm" c="dimmed">
                  commits: {doc.deliverables.commitShas.join(', ')}
                </Text>
              )}
            </Group>
          </Stack>
        )}

        {artifactHost && (
          <Stack gap={4}>
            <Eyebrow>Artifacts</Eyebrow>
            <ArtifactList
              filter={{
                kind: 'session',
                host: artifactHost,
                sessionId: doc.sessionId,
              }}
              initialArtifacts={artifacts}
              legacyFiles={cliArtifacts.map((filename) => ({
                name: filename,
                href: shareArtifactUrl(artifactHost, doc.sessionId, filename),
              }))}
            />
          </Stack>
        )}

        {children}
      </Stack>
    </OpsPanel>
  );
}

/**
 * Identity, usage and environment: every figure the page carried before it
 * led with the session's standing, unchanged, behind a disclosure that is
 * closed on arrival. Source-specific fields (cli: host/cwd/worktree/branch;
 * issue-agent: run/issue links) and the archive's location live here.
 */
export function SessionDetails({ doc, now }: { doc: SessionDoc; now: string }) {
  const durationSeconds = sessionDurationSeconds(
    doc.startedAt,
    doc.lastActivityAt,
  );

  return (
    <OpsPanel title="Session details">
      <details className="lcars-disclosure" data-testid="session-details">
        <summary className="lcars-disclosure__summary">
          Identity, usage and environment
        </summary>
        <Stack gap="md" className="lcars-disclosure__content">
          <SimpleGrid cols={{ base: 2, sm: 4 }} spacing="md">
            <Field label="Session">{doc.sessionId}</Field>
            {doc.model && (
              <Field
                label={doc.agent === 'opencode' ? 'Requested route' : 'Model'}
              >
                {doc.model}
              </Field>
            )}
            {doc.resolvedModel && (
              <Field label="Resolved backend">{doc.resolvedModel}</Field>
            )}
            {doc.permissionMode && (
              <Field label="Permission mode">{doc.permissionMode}</Field>
            )}
            <Field label="Turns">{doc.turns}</Field>
            <Field label="Cost-weighted tokens">{formatTokens(doc)}</Field>
            {doc.agent === 'codex' &&
              CODEX_TOKEN_FIELDS.map(([key, label]) => (
                <Field key={key} label={label}>
                  {doc.codexUsage?.[key]?.toLocaleString('en-US') ??
                    'Unavailable'}
                </Field>
              ))}
            <Field label="Session quota">Attributable usage unavailable</Field>
            <Field label="Cost">
              {doc.totalCostUsd !== undefined
                ? formatCost(doc.totalCostUsd)
                : '—'}
            </Field>
            <Field label="Started">
              <RelativeTime iso={doc.startedAt} />
            </Field>
            <Field label="Last activity">
              <RelativeTime iso={doc.lastActivityAt} />
            </Field>
            <Field label="Duration">{formatDuration(durationSeconds)}</Field>
            {doc.transcriptArchive && (
              <Field label="Transcript">
                {transcriptKept(doc.transcriptArchive, now)}
              </Field>
            )}

            {doc.source === 'cli' && doc.host && (
              <Field label="Host">{doc.host}</Field>
            )}
            {doc.source === 'cli' && doc.cwd && (
              <Field label="Cwd">{doc.cwd}</Field>
            )}
            {doc.source === 'cli' && doc.worktree && (
              <Field label="Worktree">{doc.worktree}</Field>
            )}
            {doc.source === 'cli' && doc.branch && (
              <Field label="Branch">{doc.branch}</Field>
            )}

            {doc.source === 'issue-agent' && doc.runId && (
              <Field label="Run">
                {/^[1-9][0-9]*$/u.test(doc.runId) ? (
                  <Anchor
                    href={`https://github.com/${doc.repo.owner}/${doc.repo.name}/actions/runs/${doc.runId}`}
                    target="_blank"
                    rel="noreferrer"
                    size="sm"
                  >
                    GitHub run #{doc.runId} ↗
                  </Anchor>
                ) : (
                  doc.runId
                )}
              </Field>
            )}
            {doc.source === 'issue-agent' && doc.issueNumber !== undefined && (
              <Field label="Issue">
                <Anchor
                  href={`https://github.com/${doc.repo.owner}/${doc.repo.name}/issues/${doc.issueNumber}`}
                  target="_blank"
                  rel="noreferrer"
                  size="sm"
                >
                  GitHub #{doc.issueNumber}
                </Anchor>
              </Field>
            )}
          </SimpleGrid>

          {/* Codex, OpenCode, Antigravity, and Claude subagent issue-agent sessions
          archive their transcripts to GCS, while `fleet-tools` workstation
          `resume-archive` targets root Claude sessions only. */}
          {doc.source === 'issue-agent' &&
            isKept(doc, now) &&
            doc.transcriptGcsUri &&
            (doc.agent === 'codex' ||
              doc.agent === 'opencode' ||
              doc.agent === 'antigravity' ||
              (doc.agent === 'claude-code' &&
                isClaudeSubagentSessionId(doc.sessionId))) && (
              <Stack gap={4}>
                <Eyebrow>Archived transcript</Eyebrow>
                <Text size="xs" c="dimmed" data-testid="archive-no-resume-note">
                  Archived at <code>{doc.transcriptGcsUri}</code>.{' '}
                  {doc.agent === 'claude-code'
                    ? 'Subagent transcripts are archived for inspection; resume the parent Claude session instead.'
                    : doc.agent === 'codex'
                      ? 'No workstation resume command yet for Codex sessions, but replying on this item continues the same conversation automatically.'
                      : doc.agent === 'opencode'
                        ? 'No workstation resume command yet for OpenCode sessions, but replying on this item continues the same conversation automatically.'
                        : 'No workstation resume command yet for Antigravity sessions, but replying on this item continues the same work item automatically.'}
                </Text>
              </Stack>
            )}

          {doc.source === 'issue-agent' &&
            isKept(doc, now) &&
            doc.transcriptGcsUri &&
            doc.agent !== 'claude-code' &&
            doc.agent !== 'codex' &&
            doc.agent !== 'opencode' &&
            doc.agent !== 'antigravity' && (
              <Stack gap={4}>
                <Eyebrow>Archived transcript</Eyebrow>
                <Text size="xs" c="dimmed" data-testid="archive-no-resume-note">
                  Archived at <code>{doc.transcriptGcsUri}</code>. No resume
                  command yet for {doc.agent} sessions — the existing one is
                  Claude-specific.
                </Text>
              </Stack>
            )}

          {doc.source === 'cli' && !doc.transcriptArchive && (
            <Text size="xs" c="dimmed" data-testid="cli-summary-note">
              CLI sessions ship summaries only — no full transcript is archived
              for this session.
            </Text>
          )}
        </Stack>
      </details>
    </OpsPanel>
  );
}
