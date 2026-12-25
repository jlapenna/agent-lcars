import type { ItemSessionView } from '@agent-lcars/work/derive';
import {
  Anchor,
  Badge,
  Group,
  Stack,
  TableTd,
  TableTr,
  Text,
} from '@mantine/core';

import { ArtifactList } from '../components/artifact-list';
import type { CliSession } from '../lib/cli-sessions';
import { sessionLiveViewUrl, shareArtifactUrl } from '../lib/deployment';
import {
  sessionDurationSeconds,
  type SessionRow as ArchivedSession,
} from '../lib/session-archive';
import {
  AgentBadge,
  RepoBadge,
  RowTitle,
  SourceBadge,
} from './agent-activity-panel';
import { BridgePaneLink } from './bridge-pane-link';
import { formatDuration } from './format';
import { RelativeTime } from './relative-time';
import { SessionAsk } from './session-ask';
import { SessionLivenessMark } from './session-liveness-mark';
import { SessionStatusLine } from './session-status-line';
import { PlanProgressMark } from './sessions/[id]/session-plan-panel';

/**
 * The one session row (docs/console-information-architecture.md, "Rows,
 * tables, panels and status marks"). Every list and preview of a session
 * draws it; `form` picks a `table` row, a `card` or the selection pane's
 * `preview`, and the list picks its columns by the session view it holds:
 *
 * - `session`, the archive's row: the Sessions archive's table and its
 *   phone cards.
 * - `cliSession`, a CLI session in flight: the Bridge's CLI sessions
 *   (`card`, selecting into the pane through `selectHref`) and its preview.
 * - `itemSession`, a session linked to a work item: the item page's
 *   Sessions (`card`).
 */
export type SessionRowProps =
  | {
      form: 'table';
      session: ArchivedSession;
      /** The active FIND, so a matched older PR stays among the shown links. */
      find?: string;
    }
  | { form: 'card'; session: ArchivedSession }
  | { form: 'card'; cliSession: CliSession; selectHref?: string }
  | {
      form: 'preview';
      cliSession: CliSession;
      /** `false` when the surrounding detail offers Open live itself. */
      liveLink?: boolean;
    }
  | {
      form: 'card';
      itemSession: ItemSessionView;
      /** The item is still open (`running`, `parked` or `failed`). */
      pinned: boolean;
      /** Session links open `/sessions`, which is admin only. */
      canViewSessions: boolean;
    };

export function SessionRow(props: SessionRowProps) {
  if ('itemSession' in props) {
    return (
      <ItemSessionCard
        session={props.itemSession}
        pinned={props.pinned}
        canViewSessions={props.canViewSessions}
      />
    );
  }
  if ('cliSession' in props) {
    return props.form === 'preview' ? (
      <CliSessionPreview
        session={props.cliSession}
        liveLink={props.liveLink ?? true}
      />
    ) : (
      <CliSessionCard
        session={props.cliSession}
        selectHref={props.selectHref}
      />
    );
  }
  return props.form === 'table' ? (
    <ArchivedSessionTableRow row={props.session} find={props.find} />
  ) : (
    <ArchivedSessionCard row={props.session} />
  );
}

/** A list row's share of a long question. */
const ROW_ASK_LINES = 3;

function Status({
  session,
  askLines,
}: {
  session: Pick<
    CliSession,
    'status' | 'statusUpdatedAt' | 'liveness' | 'blocked'
  >;
  /** At most this many lines of what the session asks; all by default. */
  askLines?: number;
}) {
  return (
    <>
      <SessionAsk blocked={session.blocked} lines={askLines} />
      <SessionStatusLine
        status={session.status}
        statusUpdatedAt={session.statusUpdatedAt}
        liveness={session.liveness}
      />
    </>
  );
}

// ---- The archive's row ----

/** The table keeps a session on one row: its latest PRs, the rest counted.
 * A long-running CLI session can reference dozens; its page lists them all. */
const TABLE_PR_LIMIT = 3;

/** The latest PRs, plus any the active FIND matched, so a search for an
 * older PR still shows the link it matched. */
function tablePrs<T extends { number: number }>(
  prs: readonly T[],
  find: string | undefined,
): T[] {
  const q = find?.toLowerCase();
  return prs.filter(
    (pr, i) =>
      i >= prs.length - TABLE_PR_LIMIT ||
      (q !== undefined && q !== '' && `#${pr.number}`.includes(q)),
  );
}

/** Compact token count for the archive's Tokens column ("1.11M", "88.2k"). */
export function formatTokenCount(tokens: number): string {
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(2)}M`;
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1)}k`;
  return String(tokens);
}

function issueRef(row: ArchivedSession): string {
  return `${row.repo ? row.repo.name : ''}#${row.issueNumber}`;
}

/** The Session column's mono identifier: the run for a dispatched session,
 * the host for a CLI one, else the session id. */
function SessionRef({ row }: { row: ArchivedSession }) {
  if (row.source === 'issue-agent' && row.runId) {
    return row.runUrl ? (
      <Anchor
        href={row.runUrl}
        target="_blank"
        rel="noreferrer"
        className="session-ref"
      >
        run {row.runId} ↗
      </Anchor>
    ) : (
      <span className="session-ref">{row.runId}</span>
    );
  }
  if (row.source === 'cli' && row.host) {
    return <span className="session-ref">{row.host}</span>;
  }
  return <span className="session-ref">{row.sessionId.slice(0, 12)}</span>;
}

/** One archived session as a row of the archive's table: Session · Issue ·
 * Agent · Outcome · Duration · Tokens · Started. */
function ArchivedSessionTableRow({
  row,
  find,
}: {
  row: ArchivedSession;
  find?: string;
}) {
  const prs = tablePrs(row.prUrls, find);
  return (
    <TableTr data-testid={`session-row-${row.sessionId}`}>
      <TableTd className="data-table__session">
        <Group gap={6} wrap="nowrap" className="session-ref-line">
          <SourceBadge source={row.source} size="xs" />
          <SessionRef row={row} />
        </Group>
        <Anchor
          href={`/sessions/${encodeURIComponent(row.sessionId)}`}
          size="sm"
          className="session-title-link operations-item-title"
          style={{ display: 'block' }}
        >
          {row.title}
        </Anchor>
        <Status session={row} askLines={ROW_ASK_LINES} />
      </TableTd>
      <TableTd>
        {row.issueNumber !== undefined && row.issueUrl && (
          <Anchor
            href={row.issueUrl}
            target="_blank"
            rel="noreferrer"
            className="session-ref"
            title="Open the issue on GitHub"
          >
            {issueRef(row)}
          </Anchor>
        )}
      </TableTd>
      <TableTd>
        <AgentBadge agent={row.agent} />
      </TableTd>
      <TableTd>
        <SessionLivenessMark session={row} testId="session-row-liveness" />
        {row.plan && (
          <div style={{ marginTop: 4 }}>
            <PlanProgressMark plan={row.plan} />
          </div>
        )}
        {row.prUrls.length > 0 && (
          <Group gap={6} wrap="wrap" className="session-prs">
            {prs.map((pr) => (
              <Anchor
                key={pr.number}
                href={pr.url}
                target="_blank"
                rel="noreferrer"
                className="session-ref"
              >
                PR #{pr.number}
              </Anchor>
            ))}
            {row.prUrls.length > prs.length && (
              <Text span size="xs" c="dimmed">
                +{row.prUrls.length - prs.length} earlier
              </Text>
            )}
          </Group>
        )}
      </TableTd>
      <TableTd className="data-table__num">
        {formatDuration(
          sessionDurationSeconds(row.startedAt, row.lastActivityAt),
        )}
      </TableTd>
      <TableTd
        className="data-table__num"
        title={`${row.totalTokens.toLocaleString('en-US')} cost-weighted tokens`}
      >
        {formatTokenCount(row.totalTokens)}
      </TableTd>
      <TableTd className="data-table__num">
        <RelativeTime iso={row.startedAt} variant="compact" />
      </TableTd>
    </TableTr>
  );
}

/** The same archived session laid out for a phone (below `sm`):
 * re-laid-out rather than truncated. */
function ArchivedSessionCard({ row }: { row: ArchivedSession }) {
  const latestPr = row.prUrls.at(-1);
  const earlierPrCount = Math.max(0, row.prUrls.length - 1);
  return (
    <article
      className="session-card"
      data-testid={`session-card-${row.sessionId}`}
    >
      <Stack gap={6}>
        <Group justify="space-between" align="center" wrap="wrap" gap={6}>
          <Group gap={6} wrap="wrap">
            <SourceBadge source={row.source} size="xs" />
            <AgentBadge agent={row.agent} />
            {row.repo && <RepoBadge repo={row.repo} />}
          </Group>
          <SessionLivenessMark session={row} testId="session-card-liveness" />
        </Group>

        <Anchor
          href={`/sessions/${encodeURIComponent(row.sessionId)}`}
          size="sm"
          fw={500}
          className="session-title-link session-card__title"
          style={{ display: 'block' }}
        >
          <Text component="span" inherit lineClamp={2}>
            {row.title}
          </Text>
        </Anchor>

        <Status session={row} askLines={ROW_ASK_LINES} />
        <PlanProgressMark plan={row.plan} />

        {(row.model || row.resolvedModel) && (
          <Text size="xs" c="dimmed">
            {row.model ?? '—'}
            {row.resolvedModel ? ` → ${row.resolvedModel}` : ''}
          </Text>
        )}

        {(row.issueNumber !== undefined || row.prUrls.length > 0) && (
          <Group gap={10} wrap="wrap">
            {row.issueNumber !== undefined && row.issueUrl && (
              <Group gap={4} wrap="nowrap">
                <Text size="xs" c="dimmed">
                  issue
                </Text>
                <Anchor
                  href={row.issueUrl}
                  target="_blank"
                  rel="noreferrer"
                  size="xs"
                >
                  {issueRef(row)}
                </Anchor>
              </Group>
            )}
            {latestPr && (
              <Group gap={4} wrap="wrap">
                <Text size="xs" c="dimmed">
                  PR
                </Text>
                <Anchor
                  href={latestPr.url}
                  target="_blank"
                  rel="noreferrer"
                  size="xs"
                >
                  PR #{latestPr.number}
                </Anchor>
                {earlierPrCount > 0 && (
                  <Text size="xs" c="dimmed">
                    +{earlierPrCount} earlier
                  </Text>
                )}
              </Group>
            )}
          </Group>
        )}

        <Text size="xs" c="dimmed">
          Last active <RelativeTime iso={row.lastActivityAt} /> · {row.turns}{' '}
          turn{row.turns === 1 ? '' : 's'} ·{' '}
          {formatDuration(
            sessionDurationSeconds(row.startedAt, row.lastActivityAt),
          )}
        </Text>
      </Stack>
    </article>
  );
}

// ---- A CLI session in flight ----

/** A transcript UUID is a routing key, not a useful label on the Bridge. */
function cliSessionLabel(session: CliSession): string {
  return (
    session.title ??
    session.branch ??
    (session.host ? `Session on ${session.host}` : 'Untitled CLI session')
  );
}

/** A row of the Bridge's CLI sessions: identity, status and the action that
 * advances the operator. Detailed evidence stays on the session page. */
function CliSessionCard({
  session,
  selectHref,
}: {
  session: CliSession;
  selectHref?: string;
}) {
  const liveViewUrl = sessionLiveViewUrl(session);
  const openSession = (
    <BridgePaneLink
      mobileHref={`/sessions/${encodeURIComponent(session.sessionId)}`}
      paneHref={
        selectHref ?? `/sessions/${encodeURIComponent(session.sessionId)}`
      }
      size="sm"
      className="operations-primary-action"
      data-testid="cli-session-link"
    >
      Open session
    </BridgePaneLink>
  );
  return (
    <div
      className="operations-row"
      data-testid={`cli-session-${session.sessionId}`}
    >
      <Stack gap={5} style={{ minWidth: 0 }}>
        <RowTitle
          text={cliSessionLabel(session)}
          mobileHref={`/sessions/${encodeURIComponent(session.sessionId)}`}
          selectHref={selectHref}
        />
        <Status session={session} askLines={ROW_ASK_LINES} />
        <Group gap="xs" wrap="wrap">
          <SessionLivenessMark
            session={session}
            testId="cli-session-liveness"
          />
          <AgentBadge agent={session.agent} />
          {session.repo && <RepoBadge repo={session.repo} />}
          <PlanProgressMark plan={session.plan} />
        </Group>
      </Stack>
      {liveViewUrl ? (
        // One tap from the list, on a phone too: the row is where a
        // session is chosen, and the live view is the reason to choose a
        // running one. Without a live view the row keeps its single
        // action exactly as it was.
        <Group gap="sm" wrap="nowrap" className="operations-row__actions">
          <Anchor
            href={liveViewUrl}
            target="_blank"
            rel="noreferrer"
            size="sm"
            className="operations-secondary-action"
            data-testid="cli-session-live-view"
          >
            Open live ↗
          </Anchor>
          {openSession}
        </Group>
      ) : (
        openSession
      )}
    </div>
  );
}

/** The Bridge's preview of a CLI session: the card's identity and status,
 * then where it runs, its PR, its live view and its shared artifacts. */
function CliSessionPreview({
  session,
  liveLink,
}: {
  session: CliSession;
  liveLink: boolean;
}) {
  const { host, artifacts } = session;
  const liveViewUrl = liveLink ? sessionLiveViewUrl(session) : undefined;
  return (
    <Stack gap={2} data-testid={`cli-session-${session.sessionId}`}>
      <Anchor
        href={`/sessions/${encodeURIComponent(session.sessionId)}`}
        size="sm"
        fw={600}
        c="inherit"
        style={{ minWidth: 0 }}
        className="cli-session-title-link operations-item-title"
        data-testid="cli-session-link"
      >
        {cliSessionLabel(session)}
      </Anchor>
      <Status session={session} />
      <Group gap="xs" wrap="wrap">
        <SessionLivenessMark session={session} testId="cli-session-liveness" />
        <AgentBadge agent={session.agent} />
        {session.repo && <RepoBadge repo={session.repo} />}
        <PlanProgressMark plan={session.plan} />
        {session.pr && (
          <Anchor
            href={session.pr.url}
            target="_blank"
            rel="noreferrer"
            size="xs"
            style={{ marginLeft: 'auto', flexShrink: 0 }}
          >
            GitHub PR #{session.pr.number} ↗
          </Anchor>
        )}
      </Group>
      <Group gap={6} wrap="wrap">
        {session.host && (
          <Text size="xs" c="dimmed">
            {session.host}
          </Text>
        )}
        {session.branch && (
          <Text size="xs" c="dimmed">
            {session.branch}
            {session.worktree ? ` (${session.worktree})` : ''}
          </Text>
        )}
        <Text size="xs" c="dimmed">
          last active <RelativeTime iso={session.lastActivityAt} />
        </Text>
        {liveViewUrl && (
          <Anchor
            href={liveViewUrl}
            target="_blank"
            rel="noreferrer"
            size="xs"
            data-testid="cli-session-live-view"
          >
            Open live ↗
          </Anchor>
        )}
      </Group>
      {host && (
        <ArtifactList
          compact
          filter={{ kind: 'session', host, sessionId: session.sessionId }}
          legacyFiles={(artifacts ?? []).map((filename) => ({
            name: filename,
            href: shareArtifactUrl(host, session.sessionId, filename),
          }))}
        />
      )}
    </Stack>
  );
}

// ---- A session linked to a work item ----

/** A line of the item page's Sessions: the session's title and status,
 * linked to its page where the login may open it. */
function ItemSessionCard({
  session,
  pinned,
  canViewSessions,
}: {
  session: ItemSessionView;
  pinned: boolean;
  canViewSessions: boolean;
}) {
  const label = `${session.title ?? session.sessionId}${
    session.status ? ` · ${session.status}` : ''
  }`;
  return (
    <Group gap="xs" data-testid={`item-session-${session.sessionId}`}>
      {canViewSessions ? (
        <Anchor
          href={`/sessions/${encodeURIComponent(session.sessionId)}`}
          size="sm"
        >
          {label}
        </Anchor>
      ) : (
        <Text size="sm">{label}</Text>
      )}
      {canViewSessions && session.transcriptGcsUri && (
        <Anchor
          href={`/sessions/${encodeURIComponent(session.sessionId)}#transcript`}
          size="sm"
        >
          Transcript
        </Anchor>
      )}
      {pinned && (
        <Badge size="xs" variant="outline" color="teal">
          pinned
        </Badge>
      )}
    </Group>
  );
}
