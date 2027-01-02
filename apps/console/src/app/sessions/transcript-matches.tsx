import { Anchor, Text } from '@mantine/core';

import {
  ConsoleViewError,
  transcriptSearchView,
} from '../../lib/console-views';
import { repoKey } from '../../lib/github-client';
import type { SessionArchiveQuery } from '../../lib/session-archive';
import {
  searchTranscripts,
  type TranscriptSearch,
} from '../../lib/transcript-search';
import { OpsPanel } from '../ops-primitives';
import { RelativeTime } from '../relative-time';

const SHOWN = 10;
/** The page reads itself again as runs finish, and a search costs money. */
const KEEP_MS = 10 * 60 * 1000;
const KEPT = 50;

type Found = ReturnType<typeof searchTranscripts>;
const recent = new Map<string, { at: number; found: Found }>();

/** Only what the index answered is kept. Whether a session has since been
 * deleted is read each time. */
function recentSearch(input: TranscriptSearch): Found {
  const key = JSON.stringify(input);
  const known = recent.get(key);
  if (known && Date.now() - known.at < KEEP_MS) return known.found;
  const found = searchTranscripts(input);
  recent.delete(key);
  recent.set(key, { at: Date.now(), found });
  for (const oldest of recent.keys()) {
    if (recent.size <= KEPT) break;
    recent.delete(oldest);
  }
  found.catch(() => recent.delete(key));
  return found;
}

const KIND_LABEL: Record<string, string> = {
  user: 'You',
  assistant: 'Agent',
  call: 'Command',
  output: 'Output',
  error: 'Error',
};

/** What archived sessions said and did that matches Find
 * (docs/transcript-search.md). It streams in: a search takes seconds. */
export async function TranscriptMatches({
  query,
  find,
}: {
  query: SessionArchiveQuery;
  find: string;
}) {
  const title = 'In transcripts';
  let matches: Awaited<ReturnType<typeof transcriptSearchView>>;
  try {
    matches = await transcriptSearchView(
      {
        q: find,
        days: Math.min(90, Math.max(1, Math.ceil(query.days))),
        // Hosts' sessions have no filter of their own.
        limit: query.source === 'cli' ? 50 : SHOWN,
        ...(query.repo && { repo: repoKey(query.repo) }),
        ...(query.agent && { agent: query.agent }),
        ...(query.source === 'issue-agent' && { host: 'runner' }),
      },
      recentSearch,
    );
  } catch (error) {
    if (!(error instanceof ConsoleViewError)) throw error;
    return (
      <OpsPanel title={title} data-testid="transcript-matches">
        <p className="ops-empty">{error.message}.</p>
      </OpsPanel>
    );
  }
  const sessions = matches.data.sessions
    .filter(({ source }) => !query.source || source === query.source)
    .slice(0, SHOWN);
  return (
    <OpsPanel
      title={title}
      count={sessions.length}
      meta={sessions.length === SHOWN ? `best ${SHOWN}` : undefined}
      data-testid="transcript-matches"
    >
      {sessions.length === 0 ? (
        <p className="ops-empty">
          No transcript has these words. Try others, or a longer window.
        </p>
      ) : (
        <div className="ops-rows">
          {sessions.map((session) => (
            <article key={session.sessionId} className="transcript-match">
              <Anchor
                href={`/sessions/${encodeURIComponent(session.sessionId)}`}
                size="sm"
              >
                {session.title}
              </Anchor>
              <Text size="xs" c="dimmed">
                {[
                  session.agent,
                  session.host ?? 'runner',
                  ...(session.repo ? [repoKey(session.repo)] : []),
                ].join(' · ')}{' '}
                · <RelativeTime iso={session.lastActivityAt} />
              </Text>
              <ul>
                {session.passages.map((passage) => (
                  <li key={`${passage.at}:${passage.excerpt}`}>
                    <b>
                      {KIND_LABEL[passage.kind] ?? passage.kind}
                      {passage.tool ? ` · ${passage.tool}` : ''}
                    </b>{' '}
                    {passage.excerpt}
                  </li>
                ))}
              </ul>
            </article>
          ))}
        </div>
      )}
    </OpsPanel>
  );
}
