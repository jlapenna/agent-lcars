import { workRepository } from '@agent-lcars/work';
import { workTitle } from '@agent-lcars/work/derive';
import Link from 'next/link';
import { Suspense } from 'react';

import { deploySummaries } from '../../lib/deploy-status';
import { markdownText } from '../../lib/markdown-preview';
import {
  repoDisplayName,
  repoKey,
  type WatchedRepo,
} from '../../lib/watched-repo';
import { repoScopedConsoleHrefs } from '../console-hrefs';
import { ConsoleWorkspace } from '../console-workspace';
import { LiveDashboard } from '../live-dashboard';
import { queueReasonFor } from '../queue-reason';
import { QuickTaskButton } from '../quick-task-button';
import { RelativeTime } from '../relative-time';
import { StartTime } from '../start-time';
import { developerData } from './developer-data';
import { homeLink } from './home-link';
import { RepositoryScope } from './queue-controls';
import { resultRefs } from './result-refs';
import { TaskThread } from './task-thread';
import { OutputLinks, uniquePullRequests } from './thread-history';
import { RestorePlace, Triage } from './triage';
import { groups, type Queue, type Tier, workQueue } from './work-queue';
import {
  anchorRow,
  byActivity,
  nativeRow,
  OVERVIEW_ROWS,
  pullState,
  type WorkRow,
} from './work-rows';
import { WorkSubnav } from './work-subnav';

interface HomeProps {
  operatorLogin?: string;
  repo?: string;
  focus?: string;
  queue: Queue;
  isAdmin: boolean;
  canCreateWork: boolean;
  watchedRepos: WatchedRepo[];
}

function Navigation({
  repo,
  queue,
  watchedRepos,
  isAdmin,
  canCreateWork,
}: HomeProps) {
  const scope = repoScopedConsoleHrefs(repo);
  return (
    <div className="desk-side">
      {canCreateWork && (
        <QuickTaskButton
          primary
          size="md"
          watchedRepos={watchedRepos}
          initialRepoKey={repo}
          openInWorkspace
        />
      )}
      <nav aria-label="Recent work" className="desk-views">
        {groups.map(([key, label], index) => (
          <Link
            href={homeLink(repo, key)}
            key={key}
            prefetch={false}
            aria-current={queue === key ? 'page' : undefined}
          >
            <span aria-hidden="true">0{index + 1}</span>
            {label}
          </Link>
        ))}
      </nav>
      {canCreateWork && (
        <nav className="desk-repos" aria-label="Repositories">
          <h2>Repositories</h2>
          {watchedRepos.map((r) => (
            <Link
              key={repoKey(r)}
              href={homeLink(repoKey(r))}
              prefetch={false}
              title={repoKey(r)}
              aria-current={repo === repoKey(r) ? 'page' : undefined}
            >
              <span>{r.alias || r.name}</span>
            </Link>
          ))}
        </nav>
      )}
      <div className="desk-more">
        <details>
          <summary>Work tools</summary>
          <WorkSubnav current="home" repo={repo} />
        </details>
        <nav aria-label="Console sections">
          <Link href={homeLink(repo)} prefetch={false} aria-current="page">
            Work
          </Link>
          {isAdmin && (
            <>
              <Link href={scope?.inbox ?? '/inbox'} prefetch={false}>
                Inbox
              </Link>
              <Link href={scope?.sessions ?? '/sessions'} prefetch={false}>
                Sessions
              </Link>
              <Link href={scope?.deck ?? '/'} prefetch={false}>
                Diagnostics
              </Link>
            </>
          )}
        </nav>
      </div>
    </div>
  );
}

type Scope = Pick<HomeProps, 'repo' | 'queue' | 'isAdmin'>;

function TaskRow({
  href,
  row: { tier, state, title, lead, preview, project, updated, action, startAt },
  note,
}: {
  href: string;
  row: WorkRow;
  note?: string;
}) {
  const detail = lead ? title : preview;
  return (
    <Link className="desk-row" data-tier={tier} href={href} prefetch={false}>
      <small className="desk-meta">
        <b>{state}</b>
        <span>
          <span title={project}>{project.split('/').at(-1)}</span>
          {note && <> · {note}</>} ·{' '}
          {startAt ? (
            <>
              Starts <StartTime iso={startAt} />
            </>
          ) : (
            <RelativeTime iso={updated} variant="compact" />
          )}
        </span>
      </small>
      <span className="desk-copy">
        <strong>{lead ?? title}</strong>
        {detail && <span className="desk-excerpt">{detail}</span>}
      </span>
      {action && <span className="desk-verb">{action}</span>}
    </Link>
  );
}

async function FocusedTask({
  repo,
  queue,
  focus,
  isAdmin,
  operatorLogin,
  watchedRepos,
}: Scope & {
  operatorLogin?: string;
  focus: string;
  watchedRepos: WatchedRepo[];
}) {
  const thread = (
    <TaskThread
      key={focus}
      operatorLogin={operatorLogin}
      focus={focus}
      repo={repo}
      isAdmin={isAdmin}
      watchedRepos={watchedRepos}
    />
  );
  if (queue !== 'review') return thread;
  const { native, github } = await developerData(repo, isAdmin, true);
  const ids = [
    ...workQueue(native, 'review').flatMap((group) =>
      group.rows.map((row) => row.item.id),
    ),
    ...github.filter((row) => row.review).map((row) => row.id),
  ];
  return (
    <Triage focus={focus} repo={repo} ids={ids}>
      {thread}
    </Triage>
  );
}

async function TaskList({ repo, queue, isAdmin }: Scope) {
  // Every queue reads the same sample, so a total that Overview links to
  // is the number of rows its queue lists.
  const data = await developerData(repo, isAdmin, true);
  const { native, github, warnings } = data;
  const overview = queue === 'all';
  const automation =
    overview || queue === 'review' ? data.automation : undefined;
  const projectView = !!repo && overview;
  const sections = workQueue(native, queue);
  const tiers = groups.slice(1).flatMap(([key, label]) => {
    if (!overview && queue !== key) return [];
    const anchors = github.filter(
      (row) => key === (row.review ? 'review' : 'active'),
    );
    // A repository overview lists its idle pull requests in their own
    // group. The queue lists them with the rest, so the total counts them.
    const listed = projectView
      ? anchors.filter((row) => row.review || row.item.kind !== 'pr')
      : anchors;
    const rows = [
      ...(sections.find((g) => g.key === key)?.rows ?? []).map(nativeRow),
      ...listed.map(anchorRow),
    ];
    if (key !== 'review') rows.sort(byActivity);
    const shown =
      overview && key !== 'review' ? rows.slice(0, OVERVIEW_ROWS) : rows;
    const total = rows.length + anchors.length - listed.length;
    return [{ key, label, rows, shown, total }];
  });
  const visible = new Set(tiers.flatMap((t) => t.shown.map((row) => row.id)));
  const summaries = isAdmin
    ? await deploySummaries(native.filter((item) => visible.has(item.id)))
    : undefined;
  const pulls = projectView
    ? uniquePullRequests(
        native.flatMap((item) =>
          item.runs.flatMap((run) => resultRefs(run.result)),
        ),
      )
    : [];
  const items = repoScopedConsoleHrefs(repo);
  const changes = github.filter((row) => row.item.kind === 'pr');

  function group(tier: Tier) {
    const found = tiers.find((t) => t.key === tier);
    if (!found) return null;
    const { key, label, rows, shown, total } = found;
    if (!rows.length && overview && key !== 'review') return null;
    return (
      <section data-group={key} data-empty={rows.length ? undefined : ''}>
        <h2>
          {label}
          <span>{rows.length}</span>
        </h2>
        {!rows.length && (
          <p>
            {key === 'review'
              ? 'Nothing needs you.'
              : 'No recent tasks in this view.'}
          </p>
        )}
        {shown.map((row) => (
          <TaskRow
            key={row.id}
            href={homeLink(repo, queue, row.id)}
            row={row}
            note={summaries?.get(row.id)}
          />
        ))}
        {shown.length < total && (
          <Link
            className="desk-search"
            href={homeLink(repo, key)}
            prefetch={false}
          >
            All {total} {label.toLowerCase()} →
          </Link>
        )}
      </section>
    );
  }

  return (
    <section aria-label="Continue work" className="desk-list">
      {queue === 'review' && <RestorePlace scope={homeLink(repo, queue)} />}
      {warnings.map((warning) => (
        <p key={warning} role="alert">
          {warning}
        </p>
      ))}
      {group('review')}
      {projectView && changes.length > 0 && (
        <section aria-label="Open pull requests" className="desk-pulls">
          <h2>
            Open pull requests <span>{changes.length}</span>
          </h2>
          {changes.map(({ item, id, review }) => (
            <Link key={id} href={homeLink(repo, queue, id)} prefetch={false}>
              <b>#{item.number}</b>
              <span>{item.title}</span>
              <small>
                {(review && pullState(item) === 'Open'
                  ? queueReasonFor(item)?.label
                  : undefined) ?? pullState(item)}
              </small>
            </Link>
          ))}
        </section>
      )}
      {group('active')}
      {group('finished')}
      {projectView && pulls.length > 0 && (
        <section aria-label="Linked pull requests" className="desk-linked">
          <details>
            <summary>
              Linked pull requests <span>{pulls.length}</span>
            </summary>
            <OutputLinks refs={pulls} />
          </details>
        </section>
      )}
      {automation && automation.groups.length > 0 && (
        <section aria-label="Automation" className="desk-failures">
          <h2>
            Automation{' '}
            <span>
              {automation.groups.length} failure{' '}
              {automation.groups.length === 1 ? 'group' : 'groups'}
            </span>
          </h2>
          {automation.groups.map((g) => {
            const times = g.members
              .map((i) => i.createdAt.slice(11, 16))
              .sort();
            return (
              <details key={g.members[0]?.id}>
                <summary>
                  <strong>
                    {g.members.length} {g.family} failures
                  </strong>{' '}
                  · {g.repositories}{' '}
                  {g.repositories === 1 ? 'repository' : 'repositories'} ·{' '}
                  {g.pipeline}
                  <span>
                    {g.day} · {times[0]}–{times.at(-1)} UTC
                  </span>
                  <span>{markdownText(g.message).slice(0, 240)}</span>
                </summary>
                <p>
                  Cause unknown
                  {g.lastDay && (
                    <>
                      {' '}
                      · {g.lastDay} ·{' '}
                      {g.previous.filter((i) => i.state === 'done').length} of{' '}
                      {g.previous.length} completed in sample
                    </>
                  )}
                </p>
                {g.members.map((item) => (
                  <TaskRow
                    key={item.id}
                    href={'/work/' + item.id}
                    row={{
                      id: item.id,
                      tier: 'finished',
                      state: 'Run failed',
                      title: workTitle(item),
                      project: workRepository(item.spec),
                      updated: item.updatedAt,
                      live: false,
                    }}
                  />
                ))}
              </details>
            );
          })}
          <p>
            Grouped across {automation.sampleSize} recent items
            {automation.truncated ? ' · Older items excluded' : ''}
          </p>
        </section>
      )}
      <Link
        className="desk-search"
        href={items ? items.work + '&view=items' : '/work?view=items'}
        prefetch={false}
      >
        Search all items →
      </Link>
    </section>
  );
}

export function WorkHome(props: HomeProps) {
  const { repo, focus, queue, isAdmin, canCreateWork, watchedRepos } = props;
  return (
    <ConsoleWorkspace variant="split" ariaLabel="Developer workspace">
      {isAdmin && <LiveDashboard />}
      <div className="desk">
        <Link href="/work" className="lcars-rail-head" prefetch={false}>
          LCARS
        </Link>
        <Navigation {...props} />
        <div className="desk-main">
          <header className="desk-bar">
            <h1>Work</h1>
            {canCreateWork && (
              <RepositoryScope
                repo={repo}
                options={[
                  { name: 'All repositories', key: '', href: homeLink() },
                  ...watchedRepos.map((r) => ({
                    name: repoDisplayName(r),
                    key: repoKey(r),
                    href: homeLink(repoKey(r)),
                  })),
                ]}
              />
            )}
          </header>
          <div className="desk-body">
            {!canCreateWork ? (
              <p>Your GitHub login has no work grant.</p>
            ) : (
              <>
                {focus ? (
                  <Link
                    className="desk-back"
                    href={homeLink(repo, queue)}
                    prefetch={false}
                  >
                    ← Back to{' '}
                    {queue === 'all'
                      ? 'work'
                      : groups.find(([id]) => id === queue)?.[1]}
                  </Link>
                ) : (
                  repo && (
                    <div className="desk-line">
                      <h2 className="desk-project">{repo}</h2>
                      <Link
                        className="desk-search"
                        href={'/work/issues?' + new URLSearchParams({ repo })}
                        prefetch={false}
                      >
                        Start from an issue →
                      </Link>
                    </div>
                  )
                )}
                <Suspense
                  key={
                    queue === 'review' && focus
                      ? homeLink(repo, queue) + '/triage'
                      : homeLink(repo, queue, focus)
                  }
                  fallback={
                    <p role="status">
                      {focus ? 'Opening task…' : 'Loading work…'}
                    </p>
                  }
                >
                  {focus ? (
                    <FocusedTask {...props} focus={focus} />
                  ) : (
                    <TaskList repo={repo} queue={queue} isAdmin={isAdmin} />
                  )}
                </Suspense>
              </>
            )}
          </div>
        </div>
      </div>
    </ConsoleWorkspace>
  );
}
