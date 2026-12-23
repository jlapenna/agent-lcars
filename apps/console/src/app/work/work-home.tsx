import { workRepository } from '@agent-lcars/work';
import { type ItemView, latestRun, workTitle } from '@agent-lcars/work/derive';
import { Suspense } from 'react';

import type { WatchedRepo } from '../../lib/watched-repo';
import { repoScopedConsoleHrefs } from '../console-hrefs';
import { ConsoleWorkspace } from '../console-workspace';
import { ExecutionStatus } from '../execution-status';
import { nativeItemActions } from '../item/item-page';
import { LiveDashboard } from '../live-dashboard';
import { ITEM_STATE_TONE, StateMark } from '../ops-primitives';
import { QuickTaskDialog } from '../quick-task-dialog';
import { RelativeTime } from '../relative-time';
import { getItem, listItems } from './actions';
import { Conversation } from './conversation';
import { WorkSubnav } from './work-subnav';

interface HomeProps {
  repo?: string;
  focus?: string;
  isAdmin: boolean;
  canCreateWork: boolean;
  watchedRepos: WatchedRepo[];
}

function homeLink(repo?: string, focus?: string) {
  const params = new URLSearchParams();
  if (repo) params.set('repo', repo);
  if (focus) params.set('focus', focus);
  return params.size ? '/work?' + params : '/work';
}

function ThreadGroup({
  title,
  items,
  focus,
  repo,
}: Pick<HomeProps, 'focus' | 'repo'> & { title: string; items: ItemView[] }) {
  if (!items.length) return null;
  return (
    <section className="thread-group">
      <h3>
        {title} <span>{items.length}</span>
      </h3>
      {items.map((item) => {
        const message = latestRun(item.runs)?.result?.message?.trim();
        return (
          <a
            key={item.id}
            className="thread-link"
            href={homeLink(repo, item.id)}
            aria-current={focus === item.id ? 'page' : undefined}
          >
            <span className="thread-meta">
              <StateMark tone={ITEM_STATE_TONE[item.state]}>
                {item.state}
              </StateMark>
              <RelativeTime iso={item.updatedAt} variant="compact" />
            </span>
            <strong>{workTitle(item)}</strong>
            {message && item.state !== 'running' && (
              <span className="thread-excerpt">{message.slice(0, 200)}</span>
            )}
            <small>
              {workRepository(item.spec)} · {item.spec.pipeline}
            </small>
          </a>
        );
      })}
    </section>
  );
}

async function Threads({ repo, focus }: Pick<HomeProps, 'repo' | 'focus'>) {
  const [error, page] = await listItems({ repo, limit: 50 });
  if (error)
    return <p role="alert">Could not load recent work. {error.message}</p>;
  const items = [...page.items].sort((a, b) =>
    b.updatedAt.localeCompare(a.updatedAt),
  );
  if (!items.length)
    return (
      <p>
        {page.nextCursor
          ? 'No matches in recent work. Browse all items to search further.'
          : 'No recent work. Start a task to see it here.'}
      </p>
    );
  return (
    <>
      <ThreadGroup
        title="Review next"
        items={items.filter(
          (i) => i.state === 'parked' || i.state === 'failed',
        )}
        repo={repo}
        focus={focus}
      />
      <ThreadGroup
        title="In progress"
        items={items.filter((i) => i.state === 'running')}
        repo={repo}
        focus={focus}
      />
      <ThreadGroup
        title="Finished"
        items={items.filter(
          (i) => i.state === 'done' || i.state === 'canceled',
        )}
        repo={repo}
        focus={focus}
      />
    </>
  );
}

async function SelectedThread({
  id,
  isAdmin,
  repo,
}: {
  id: string;
  isAdmin: boolean;
  repo?: string;
}) {
  const [error, item] = await getItem({ id });
  if (error || !item || (repo && repo !== workRepository(item.spec)))
    return (
      <p role="alert">
        This item is unavailable in the current workspace.{' '}
        <a href={homeLink(repo)}>Back to work</a>
      </p>
    );
  const run = latestRun(item.runs);
  return (
    <>
      <div className="thread-meta">
        <StateMark tone={ITEM_STATE_TONE[item.state]}>{item.state}</StateMark>
        {workRepository(item.spec)} · {run?.pipeline ?? item.spec.pipeline}
        <a href={'/work/' + encodeURIComponent(id)}>Full details →</a>
      </div>
      <h2>{workTitle(item)}</h2>
      {item.state === 'running' && run && <ExecutionStatus run={run} />}
      <div className="thread-conversation">
        {item.runs.length ? (
          <Conversation item={item} canViewSessions={isAdmin} />
        ) : (
          item.spec.description
        )}
      </div>
      {nativeItemActions(item)}
    </>
  );
}

export function WorkHome({
  repo,
  focus,
  isAdmin,
  canCreateWork,
  watchedRepos,
}: HomeProps) {
  const scope = repoScopedConsoleHrefs(repo);
  const home = homeLink(repo);
  return (
    <>
      {isAdmin && <LiveDashboard />}
      <WorkSubnav current="home" repo={repo} />
      <ConsoleWorkspace
        variant="split"
        ariaLabel="Developer workspace"
        warnings={false}
      >
        <div className="thread-layout" data-selected={focus ? '' : undefined}>
          <aside
            id="recent-work"
            aria-label="Continue work"
            className="thread-list"
          >
            <div className="thread-list-head">
              <h2>Continue work</h2>
              {repo && <a href="/work">Clear {repo} ×</a>}
              {isAdmin && (
                <a className="thread-inbox" href={scope?.inbox ?? '/inbox'}>
                  Answer decisions <span aria-hidden>→</span>
                </a>
              )}
              <a href={scope ? scope.work + '&view=items' : '/work?view=items'}>
                Search all items →
              </a>
            </div>
            {canCreateWork && (
              <Suspense fallback={<p>Loading recent work…</p>}>
                <Threads repo={repo} focus={focus} />
              </Suspense>
            )}
          </aside>
          <section
            className="thread-pane"
            aria-label={focus ? 'Selected work' : 'Start work'}
          >
            {!canCreateWork ? (
              <p>Your GitHub login has no work grant.</p>
            ) : focus ? (
              <>
                <a className="thread-back" href={home}>
                  ← Back to work
                </a>
                <Suspense key={focus} fallback={<p>Loading conversation…</p>}>
                  <SelectedThread id={focus} isAdmin={isAdmin} repo={repo} />
                </Suspense>
              </>
            ) : (
              <>
                <div className="thread-meta">
                  <span className="lcars-eyebrow">New work</span>
                  <a href="#recent-work" className="thread-jump">
                    Continue work ↓
                  </a>
                </div>
                <h2>What do you want to work on?</h2>
                <QuickTaskDialog
                  watchedRepos={watchedRepos}
                  initialRepoKey={repo}
                />
              </>
            )}
          </section>
        </div>
      </ConsoleWorkspace>
    </>
  );
}
