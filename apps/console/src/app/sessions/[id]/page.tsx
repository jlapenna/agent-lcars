import { logger } from '@agent-lcars/logging';
import type { SessionDoc } from '@agent-lcars/telemetry';
import {
  type ArtifactListing,
  type HandoffRecord,
  ownerIdentityKey,
} from '@agent-lcars/work';
import { Code, Stack, Text } from '@mantine/core';
import { notFound } from 'next/navigation';

import { anchorSessionReads } from '../../../lib/anchor-sessions';
import {
  artifactListingDeps,
  toArtifactListings,
} from '../../../lib/artifacts-listing-runtime';
import { artifactStore } from '../../../lib/artifacts-store';
import { readSessionHandoffs } from '../../../lib/handoffs';
import type { QuickTaskSourceIdentity } from '../../../lib/quick-task-evidence';
import { getSessionDetail } from '../../../lib/session-detail';
import {
  sessionLatest,
  type SessionLatestMessage,
} from '../../../lib/session-latest';
import {
  type SessionMessagePanel,
  sessionMessagePanel,
} from '../../../lib/session-messages';
import {
  resolveSessionTranscriptTarget,
  type SessionTranscriptResult,
  showsSharedCopy,
} from '../../../lib/session-transcript';
import { consolePage } from '../../console-page';
import { ConsoleWorkspace } from '../../console-workspace';
import { ConversationPreview } from '../../decision-trajectory';
import { LiveDashboard } from '../../live-dashboard';
import { OpsPanel } from '../../ops-primitives';
import { SessionHandoffs } from '../session-handoffs';
import { SessionMessages } from '../session-messages';
import { UntilLiveExpiry } from './live-expiry';
import { PaginatedTranscriptView } from './paginated-transcript-view';
import { RemoteTranscript } from './remote-transcript';
import {
  SessionDetails,
  SessionResults,
  SessionStanding,
} from './session-header';
import { SessionPlanPanel } from './session-plan-panel';
import { sessionSubtitle } from './session-standing';
import { TranscriptRequest } from './transcript-request';

interface PageProps {
  params: Promise<{ id: string }>;
}

/**
 * The archive section renders supported capture-time transcripts, consented CLI
 * transcripts and separately archived OpenCode full exports. Unsupported formats
 * keep their URI note. Older OpenCode exports may predate the renderable flag;
 * the fetch result is used only alongside that explicit export capability.
 */
export function ArchivedSessionTranscript({
  doc,
  transcript,
}: {
  doc: SessionDoc;
  transcript?: SessionTranscriptResult;
}) {
  if (doc.transcriptArchive) {
    const target = resolveSessionTranscriptTarget(doc);
    if (target.status === 'eligible')
      return transcript ? (
        <LoadedTranscript doc={doc} transcript={transcript} />
      ) : null;
    if (target.status !== 'ineligible')
      return (
        <OpsPanel title="Transcript">
          <Text size="sm" c="dimmed" data-testid="archived-transcript-state">
            {target.warning}
          </Text>
        </OpsPanel>
      );
  }

  if (!doc.transcriptGcsUri) {
    if (doc.source !== 'cli') return null;
    if (doc.cliTranscriptArchive?.live && !doc.cliTranscriptArchive.captureId)
      return null;
    const status = doc.cliTranscriptArchive?.status;
    const messages = {
      pending: 'Transcript archival enabled; waiting for the session to end.',
      failed:
        'Transcript unavailable (archive upload failed; the watcher will retry).',
      'too-large':
        'Transcript unavailable (exceeded historical archive size limit).',
      expired: 'Transcript unavailable (archive retention expired).',
      unsupported:
        'Transcript unavailable (provider does not support console transcripts).',
      available: 'Transcript unavailable (archive reference missing).',
    };
    return (
      <OpsPanel title="Transcript">
        <Text size="sm" c="dimmed" data-testid="cli-transcript-state">
          {status
            ? messages[status]
            : 'Transcript archival not enabled for this CLI session.'}
        </Text>
      </OpsPanel>
    );
  }

  const agent = doc.agent;

  if (
    !doc.renderable &&
    !(
      doc.source === 'issue-agent' &&
      doc.agent === 'opencode' &&
      doc.resumeGcsUri &&
      transcript
    )
  ) {
    return (
      <OpsPanel title="Transcript" meta="not yet renderable">
        <Stack gap={4} data-testid="session-archive-note">
          <Text size="sm" c="dimmed">
            Session archive stored ({agent} format) — not yet renderable
          </Text>
          <Code
            data-testid="session-archive-uri"
            style={{ overflowX: 'auto', whiteSpace: 'nowrap' }}
          >
            {doc.transcriptGcsUri}
          </Code>
        </Stack>
      </OpsPanel>
    );
  }

  if (!transcript) {
    return null;
  }

  return <LoadedTranscript doc={doc} transcript={transcript} />;
}

function LoadedTranscript({
  doc,
  transcript,
}: {
  doc: SessionDoc;
  transcript: SessionTranscriptResult;
}) {
  return (
    <PaginatedTranscriptView
      key={`${doc.sessionId}:${transcript.snapshotId ?? transcript.nextCursor}:${transcript.storageError ? 'error' : 'loaded'}`}
      sessionId={doc.sessionId}
      agent={doc.agent}
      snapshotId={transcript.snapshotId}
      initialEvents={transcript.events}
      initialNextCursor={transcript.nextCursor}
      initialWarning={transcript.warning}
    />
  );
}

interface SessionDetailViewProps {
  detail: Awaited<ReturnType<typeof getSessionDetail>>;
  generatedAt: string;
  messages?: SessionMessagePanel;
  handoffs?: HandoffRecord[];
  latest?: SessionLatestMessage[];
  artifacts?: ArtifactListing[];
}

/** The session's repository: the quick task's initial repository and the
 * scope the rail and phone menu keep. */
function sessionRepoKey(
  detail: Awaited<ReturnType<typeof getSessionDetail>>,
): string | undefined {
  return detail.status === 'ok' && detail.doc.repo
    ? `${detail.doc.repo.owner}/${detail.doc.repo.name}`
    : undefined;
}

/** Quick task evidence identities for a session detail page. */
function sessionSourceIdentities(
  detail: Awaited<ReturnType<typeof getSessionDetail>>,
): QuickTaskSourceIdentity[] {
  if (detail.status !== 'ok') return [];
  const { doc } = detail;
  return [
    { label: 'Session' as const, value: doc.sessionId },
    ...(doc.source === 'issue-agent' && doc.repo && doc.runId
      ? [
          {
            label: 'Run' as const,
            value: `${doc.repo.owner}/${doc.repo.name}#${doc.runId}`,
          },
        ]
      : []),
    ...(doc.source === 'issue-agent' && doc.repo && doc.issueNumber
      ? [
          {
            label: 'Task' as const,
            value: `${doc.repo.owner}/${doc.repo.name}#${doc.issueNumber}`,
          },
        ]
      : []),
  ];
}

/** A failed read never takes the page down: the list then loads itself. */
async function readSessionArtifacts(
  doc: SessionDoc,
): Promise<ArtifactListing[] | undefined> {
  if (doc.source !== 'cli' || !doc.host) return undefined;
  try {
    const records = await artifactStore.recordsUsedBy(
      ownerIdentityKey({
        kind: 'session',
        host: doc.host.toLowerCase(),
        sessionId: doc.sessionId,
      }),
    );
    return await toArtifactListings(records, artifactListingDeps);
  } catch (error) {
    logger.error(
      'agent-lcars: artifacts unreadable for session %s: %s',
      doc.sessionId,
      String(error),
    );
    return undefined;
  }
}

function SessionDetailViewContent({
  detail,
  generatedAt,
  messages,
  handoffs = [],
  latest = [],
  artifacts,
}: SessionDetailViewProps) {
  const latestPanel = detail.status === 'ok' && (
    <OpsPanel title="Latest" data-testid="session-latest">
      <ConversationPreview
        messages={latest}
        sessionHref={`/sessions/${encodeURIComponent(detail.doc.sessionId)}`}
      />
    </OpsPanel>
  );
  return (
    <ConsoleWorkspace
      variant="detail"
      ariaLabel="Session"
      warnings={detail.status === 'error' ? false : undefined}
    >
      {detail.status === 'error' && (
        <Text size="sm" c="orange" data-testid="session-detail-error">
          {detail.warning}
        </Text>
      )}
      {detail.status === 'ok' && (
        <Stack gap={28}>
          <SessionStanding doc={detail.doc} now={generatedAt}>
            {messages && (
              <SessionMessages
                key={detail.doc.sessionId}
                sessionId={detail.doc.sessionId}
                target={messages.target}
                initial={messages.recent}
              />
            )}
          </SessionStanding>

          {latest.length > 0 &&
            (detail.live ? (
              // Copied from the shared live window, so it goes when that does.
              <UntilLiveExpiry expiresAt={detail.live.expiresAt}>
                {latestPanel}
              </UntilLiveExpiry>
            ) : (
              latestPanel
            ))}

          <SessionResults doc={detail.doc} artifacts={artifacts}>
            {handoffs.length > 0 && <SessionHandoffs handoffs={handoffs} />}
          </SessionResults>

          {detail.doc.plan && (
            <div id="plan">
              <SessionPlanPanel plan={detail.doc.plan} />
            </div>
          )}

          <div id="transcript">
            <LiveDashboard sessionId={detail.doc.sessionId} />
            {detail.live && (
              <RemoteTranscript
                window={detail.live}
                sessionId={detail.doc.sessionId}
                agent={detail.doc.agent}
              />
            )}
            {detail.doc.source === 'cli' && (
              <TranscriptRequest
                key={detail.doc.sessionId}
                sessionId={detail.doc.sessionId}
                wanted={!detail.live && !showsSharedCopy(detail.doc)}
                uploadedAt={
                  detail.doc.transcriptArchive?.status === 'available'
                    ? detail.doc.transcriptArchive.uploadedAt
                    : undefined
                }
              />
            )}
            <ArchivedSessionTranscript
              doc={detail.doc}
              transcript={detail.transcript}
            />
          </div>

          <div id="details">
            <SessionDetails doc={detail.doc} now={generatedAt} />
          </div>
        </Stack>
      )}
    </ConsoleWorkspace>
  );
}

/**
 * A single session's page, in a developer's reading order
 * (docs/console-information-architecture.md, "Session page"): where it
 * stands and what can be done, what it said last, what it produced, its
 * plan, then - for a session whose transcript was archived to GCS - the
 * turn-by-turn transcript timeline (or, for an unsupported agent's
 * archive-first stub, a note that it exists), and last its identity, usage
 * and environment. A missing doc is a real 404; every other
 * failure mode (store read failure, GCS fetch/parse failure) fails soft to
 * a warning rather than a 500 - see session-detail.ts/session-transcript.ts
 * for where each of those is absorbed.
 */
export default consolePage<PageProps>({
  current: 'sessions',
  title: 'Session detail',
  loadingRows: 4,
  access: 'admin',
  async render({ route }) {
    const { id } = await route.params;
    const detail = await getSessionDetail(id);

    if (detail.status === 'not-found') {
      notFound();
    }

    const repoFilter = sessionRepoKey(detail);
    const now = new Date();
    const [messages, handoffs, latest, artifacts] =
      detail.status === 'ok'
        ? await Promise.all([
            sessionMessagePanel(detail.doc, now),
            detail.doc.source === 'cli'
              ? readSessionHandoffs(
                  anchorSessionReads,
                  detail.doc.sessionId,
                  (error) =>
                    logger.error(
                      'agent-lcars: handoffs unreadable for session %s; serving the page without them: %s',
                      detail.doc.sessionId,
                      String(error),
                    ),
                )
              : [],
            sessionLatest(detail),
            readSessionArtifacts(detail.doc),
          ])
        : [undefined, [], []];
    return {
      title:
        detail.status === 'ok'
          ? (detail.doc.title ?? detail.doc.sessionId)
          : 'Session unavailable',
      subtitle:
        detail.status === 'ok'
          ? sessionSubtitle(detail.doc)
          : 'The session archive could not be read.',
      scope: { repoFilter },
      utilities: {
        initialRepoKey: repoFilter,
        sourceIdentities: sessionSourceIdentities(detail),
      },
      body: (
        <SessionDetailViewContent
          detail={detail}
          generatedAt={now.toISOString()}
          messages={messages}
          handoffs={handoffs}
          latest={latest}
          artifacts={artifacts}
        />
      ),
    };
  },
});
