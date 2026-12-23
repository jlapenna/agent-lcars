import { workRepository } from '@agent-lcars/work';
import { type ItemView, workTitle } from '@agent-lcars/work/derive';
import Link from 'next/link';
import { Suspense } from 'react';

import {
  repoDisplayName,
  repoKey,
  type WatchedRepo,
} from '../../lib/watched-repo';
import { repoScopedConsoleHrefs } from '../console-hrefs';
import { ConsoleMarkdown } from '../console-markdown';
import { ConsoleWorkspace } from '../console-workspace';
import { ExecutionStatus } from '../execution-status';
import { HumanNeededSummary } from '../human-needed-summary';
import { nativeItemActions } from '../item/item-page';
import { LiveDashboard } from '../live-dashboard';
import { QuickTaskButton } from '../quick-task-button';
import { RelativeTime } from '../relative-time';
import { getItem, listItems } from './actions';
import { clawRoundQuestion } from './event-work';
import { type FailureGroup, recentQueue } from './failure-groups';
import { QueuePreview, RepositoryScope, ThreadView } from './queue-controls';
import { resultRefs } from './result-refs';
import {
  OutputLinks,
  pullRequest,
  requestText,
  ThreadHistory,
} from './thread-history';
import { scanWorkPages } from './work-list-scan';
import {
  groups as groupsForNavigation,
  homeLink,
  type Queue,
  queueEntry,
  workQueue,
} from './work-queue';
import { WorkSubnav } from './work-subnav';

interface HomeProps {
  repo?: string;
  focus?: string;
  queue: Queue;
  isAdmin: boolean;
  canCreateWork: boolean;
  watchedRepos: WatchedRepo[];
}

function SelectedThread({ item }: { item: ItemView }) {
  const { run, managed, label } = queueEntry(item);
  const result = run?.result;
  const request =
    (run && clawRoundQuestion(run)) ||
    run?.issue?.description ||
    requestText(item.spec.description);
  const active = item.state === 'running';
  const instructions = run?.reply ?? request;
  const message = active ? instructions : result?.message?.trim();
  const repository = workRepository(item.spec);
  return (
    <div className="conversation" data-state={item.state}>
      <div className="thread-meta">
        <span>
          {repository && repository + ' · '}
          {run?.pipeline ?? item.spec.pipeline}
        </span>
        <RelativeTime iso={item.updatedAt} variant="compact" />
      </div>
      <h2>{workTitle(item)}</h2>
      <ThreadView
        rounds={item.runs.length}
        history={<ThreadHistory item={item} />}
        actions={nativeItemActions(item, true)}
        context={
          <>
            {!active && run?.reply && (
              <details>
                <summary>Latest instructions</summary>
                <ConsoleMarkdown>{run.reply}</ConsoleMarkdown>
              </details>
            )}
            {request && (!active || run?.reply) && (
              <details>
                <summary>Original request</summary>
                <ConsoleMarkdown>{request}</ConsoleMarkdown>
              </details>
            )}
          </>
        }
        latest={
          <div className="thread-answer">
            <div className="thread-signal">
              {label}
              {active && run && <ExecutionStatus run={run} />}
            </div>
            {message && (
              <div
                className="thread-message"
                data-testid={active ? undefined : 'agent-turn'}
              >
                <ConsoleMarkdown>{message}</ConsoleMarkdown>
              </div>
            )}
            {!message && !active && item.state !== 'canceled' && (
              <p>No message was recorded for this run.</p>
            )}
            {(result?.summary === 'park' ||
              result?.summary === 'handoff-summary') && (
              <HumanNeededSummary actions={result.humanNeededActions} />
            )}
            <OutputLinks refs={resultRefs(result)} />
            {managed && (
              <p>
                Managed by its source. Open full details to trace this update.
              </p>
            )}
          </div>
        }
      />
    </div>
  );
}

function FailureSummary({ group: g }: { group: FailureGroup }) {
  const times = g.members.map((i) => i.createdAt.slice(11, 16)).sort();
  return (
    <summary>
      <strong>
        {g.members.length} {g.family} failures
      </strong>
      <div>
        {g.repositories} {g.repositories === 1 ? 'repository' : 'repositories'}{' '}
        · {g.pipeline}
      </div>
      <div>
        {g.day} · {times[0]}–{times.at(-1)} UTC
      </div>
      <div className="thread-excerpt">{g.message.slice(0, 240)}</div>
      <small>
        Cause unknown
        {g.lastDay && (
          <>
            {' '}
            · {g.lastDay} ·{' '}
            {g.previous.filter((i) => i.state === 'done').length} of{' '}
            {g.previous.length} completed in sample
          </>
        )}
      </small>
    </summary>
  );
}

type Scope = Pick<HomeProps, 'repo' | 'queue' | 'focus' | 'isAdmin'>;

async function Threads({ repo, queue, focus, isAdmin }: Scope) {
  const scope = repoScopedConsoleHrefs(repo);
  const limit = queue === 'all' || queue === 'review' ? 200 : 50;
  const scan = await scanWorkPages<ItemView, { message: string }>({
    list: async (cursor) => {
      const [error, page] = await listItems({ repo, limit, cursor });
      return error ? { error } : { page };
    },
    cursor: undefined,
    matches: () => true,
    scan: !!repo,
    fill: limit,
  });
  const error = 'error' in scan ? scan.error : undefined;
  const page =
    'items' in scan
      ? {
          items: scan.items.slice(0, limit),
          hasMore: Boolean(scan.nextCursor) || scan.items.length > limit,
        }
      : undefined;
  const sample = recentQueue(page?.items ?? [], queue === 'review');
  const groups = workQueue(sample.items, queue);
  function row({ item, run, label }: ReturnType<typeof queueEntry>) {
    const excerpt =
      item.state === 'running' ? run?.reply : run?.result?.message;
    return (
      <Link
        key={item.id}
        prefetch={false}
        scroll={false}
        className="thread-link"
        data-state={item.state}
        href={homeLink(repo, queue, item.id)}
        aria-current={selected?.id === item.id ? 'page' : undefined}
      >
        <span className="thread-meta">
          <b>{label}</b>
          <RelativeTime iso={item.updatedAt} variant="compact" />
        </span>
        <strong>{workTitle(item)}</strong>
        {excerpt && (
          <span className="thread-excerpt">{excerpt.slice(0, 240)}</span>
        )}
        <small>{workRepository(item.spec) || item.spec.pipeline}</small>
      </Link>
    );
  }
  const rows = groups.flatMap((group) => group.rows);
  const overview = Boolean(repo && !focus && queue === 'all');
  const pullRequests = overview
    ? [
        ...new Set(
          rows
            .flatMap(({ item }) =>
              item.runs.flatMap((run) => resultRefs(run.result)),
            )
            .filter(pullRequest),
        ),
      ]
    : [];
  const first = overview ? undefined : rows[0]?.item;
  let selected: ItemView | undefined;
  const id = focus ?? first?.id;
  if (id) {
    // Single-item reads include admitted issue snapshots for each round.
    const [, item] = await getItem({ id });
    if (item && (!repo || repo === workRepository(item.spec))) selected = item;
  }
  const index = rows.findIndex(({ item }) => item.id === selected?.id);
  const next = rows[index + 1] ?? rows[0];
  const home = homeLink(repo, queue);
  const selectedHref = id && homeLink(repo, queue, id);
  return (
    <QueuePreview key={home} first={selectedHref} explicit={Boolean(focus)}>
      <div
        className="thread-layout"
        data-overview={overview ? '' : undefined}
        data-selected={focus ? '' : undefined}
      >
        <aside aria-label="Continue work" className="thread-list">
          {overview && (
            <div className="thread-overview">
              <h2>{repo}</h2>
              {pullRequests.length > 0 && (
                <section aria-label="Linked pull requests">
                  <h3>Linked pull requests</h3>
                  <OutputLinks refs={pullRequests} />
                </section>
              )}
            </div>
          )}
          <nav aria-label="Recent work" className="thread-filters">
            {groupsForNavigation.map(([value, title]) => (
              <Link
                key={value}
                prefetch={false}
                href={homeLink(repo, value)}
                aria-current={value === queue ? 'page' : undefined}
              >
                {title}
              </Link>
            ))}
          </nav>
          <div className="thread-groups">
            {error ? (
              <p role="alert">Could not load recent work. {error.message}</p>
            ) : (
              groups.map((group) => (
                <section className="thread-group" key={group.key}>
                  <h3>
                    {group.title}
                    <span>{group.rows.length}</span>
                  </h3>
                  {group.rows.map((entry) => {
                    const match = sample.grouped.get(entry.item.id);
                    if (!match) return row(entry);
                    if (entry.item !== match.members[0]) return null;
                    return (
                      <details
                        key={entry.item.id}
                        className="thread-failures"
                        open={match.members.some((i) => i.id === id)}
                      >
                        <FailureSummary group={match} />
                        {match.members.map((i) => row(queueEntry(i)))}
                      </details>
                    );
                  })}
                </section>
              ))
            )}
            {!error && !rows.length && (
              <p>
                {queue === 'all' && !page?.hasMore
                  ? 'No recent work. Choose New work to start a change or request a report.'
                  : 'No matches in recent work.'}
              </p>
            )}
          </div>
          <div className="thread-more">
            {'stoppedOn' in scan && scan.stoppedOn && (
              <span role="alert">
                Partial results. Could not load older items.
              </span>
            )}
            {limit === 200 ? (
              <span>
                Failure groups cover {page?.items.length ?? 0} recent items
                {page?.hasMore ? ' · Older items excluded' : ''}
              </span>
            ) : (
              page?.hasMore && <span>Showing up to 50 recent items</span>
            )}
            {isAdmin && (
              <a href={scope?.inbox ?? '/inbox'}>Answer decisions →</a>
            )}
            <a href={scope ? scope.work + '&view=items' : '/work?view=items'}>
              Search all items →
            </a>
          </div>
        </aside>
        {id && (
          <section className="thread-pane" aria-label="Selected work">
            <div className="thread-route">
              <Link
                className="thread-back"
                data-visible={focus ? '' : undefined}
                prefetch={false}
                href={home}
              >
                ← Back to work
              </Link>
              {repo && queue !== 'all' && (
                <Link prefetch={false} href={homeLink(repo)}>
                  Repository
                </Link>
              )}
              {selected && (
                <Link
                  prefetch={false}
                  href={'/work/' + encodeURIComponent(selected.id)}
                >
                  Full details ↗
                </Link>
              )}
              {next && next.item.id !== selected?.id && (
                <Link
                  prefetch={false}
                  href={homeLink(repo, queue, next.item.id)}
                >
                  Next item →
                </Link>
              )}
            </div>
            {selected ? (
              <SelectedThread key={selected.id} item={selected} />
            ) : (
              <p role="alert">
                This item is unavailable in the current workspace.
              </p>
            )}
          </section>
        )}
      </div>
    </QueuePreview>
  );
}

export function WorkHome({
  repo,
  focus,
  queue,
  isAdmin,
  canCreateWork,
  watchedRepos,
}: HomeProps) {
  return (
    <>
      {isAdmin && <LiveDashboard />}
      <div
        className="thread-tools"
        data-selected={focus && canCreateWork ? '' : undefined}
      >
        <WorkSubnav current="home" repo={repo} />
        {canCreateWork && (
          <div className="thread-launch">
            <RepositoryScope
              repo={repo}
              options={[
                {
                  name: 'All repositories',
                  key: '',
                  href: homeLink(),
                },
                ...watchedRepos.map((r) => ({
                  name: repoDisplayName(r),
                  key: repoKey(r),
                  href: homeLink(repoKey(r)),
                })),
              ]}
            />
            <QuickTaskButton
              primary
              size="md"
              watchedRepos={watchedRepos}
              initialRepoKey={repo}
              openInWorkspace
            />
          </div>
        )}
      </div>
      <ConsoleWorkspace
        variant="split"
        ariaLabel="Developer workspace"
        warnings={false}
      >
        {canCreateWork ? (
          <Suspense fallback={<p>Loading recent work…</p>}>
            <Threads
              repo={repo}
              focus={focus}
              queue={queue}
              isAdmin={isAdmin}
            />
          </Suspense>
        ) : (
          <p>Your GitHub login has no work grant.</p>
        )}
      </ConsoleWorkspace>
    </>
  );
}
