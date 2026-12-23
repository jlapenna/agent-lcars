import { workRepository } from '@agent-lcars/work';
import { workTitle } from '@agent-lcars/work/derive';
import Link from 'next/link';
import { Suspense } from 'react';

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
import { developerData } from './developer-data';
import { RepositoryScope } from './queue-controls';
import { resultRefs } from './result-refs';
import { TaskThread } from './task-thread';
import { OutputLinks, pullRequest, requestText } from './thread-history';
import { groups, homeLink, type Queue, workQueue } from './work-queue';
import { WorkSubnav } from './work-subnav';

interface HomeProps {
  repo?: string;
  focus?: string;
  queue: Queue;
  isAdmin: boolean;
  canCreateWork: boolean;
  watchedRepos: WatchedRepo[];
}

const paths = {
  all: 'M3 3h7v7H3z M14 3h7v7h-7z M3 14h7v7H3z M14 14h7v7h-7z',
  review: 'M3 13h5l2 4h4l2-4h5 M3 13l3-9h12l3 9v7H3z',
  active: 'M12 3a9 9 0 1 0 9 9M12 7v5l4 2M17 4h.1M20 7h.1',
  finished: 'M21 12a9 9 0 1 1-5-8M8 11l4 4 9-10',
  repo: 'M5 3h14v18H5z M9 3v18 M12 7h4',
};
function SymbolMark({ name }: { name: keyof typeof paths }) {
  return (
    <svg
      width="17"
      height="17"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinejoin="round"
      strokeLinecap="round"
      aria-hidden="true"
    >
      <path d={paths[name]} />
    </svg>
  );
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
      <Link href="/work" className="desk-brand" prefetch={false}>
        <i aria-hidden="true" />
        LCARS
      </Link>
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
        {groups.map(([key, label]) => (
          <Link
            href={homeLink(repo, key)}
            key={key}
            prefetch={false}
            aria-current={queue === key ? 'page' : undefined}
          >
            <SymbolMark name={key} />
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
              <SymbolMark name="repo" />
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
  title,
  project,
  label,
  excerpt,
  updated,
  action,
}: {
  href: string;
  title: string;
  project: string;
  label: string;
  excerpt?: string;
  updated: string;
  action: string;
}) {
  const question = action === 'Answer' && excerpt?.trim().slice(0, 240);
  const detail = question ? title : excerpt;
  return (
    <Link className="desk-row" href={href} prefetch={false}>
      <span className="desk-marker" aria-hidden="true" />
      <span className="desk-copy">
        <strong>{question || title}</strong>
        {detail && (
          <span className="desk-excerpt">{detail.trim().slice(0, 240)}</span>
        )}
        <small>
          <b>{label}</b> ·{' '}
          <span title={project}>{project.split('/').at(-1)}</span> ·{' '}
          <RelativeTime iso={updated} variant="compact" />
        </small>
      </span>
      <span className="desk-verb">
        {action} <span aria-hidden="true">→</span>
      </span>
    </Link>
  );
}

async function TaskList({ repo, queue, isAdmin }: Scope) {
  const { native, github, warnings } = await developerData(repo, isAdmin);
  const sections = workQueue(native, queue);
  const pulls =
    repo && queue === 'all'
      ? [
          ...new Set(
            native
              .flatMap((item) =>
                item.runs.flatMap((run) => resultRefs(run.result)),
              )
              .filter(pullRequest),
          ),
        ]
      : [];
  const items = repoScopedConsoleHrefs(repo);
  const projectView = !!repo && queue === 'all';
  const changes = github.filter((row) => row.item.kind === 'pr');

  return (
    <section aria-label="Continue work" className="desk-list">
      {warnings.map((warning) => (
        <p key={warning} role="alert">
          {warning}
        </p>
      ))}
      {projectView && (
        <div className="desk-project-work">
          {changes.length > 0 && (
            <section aria-label="Open pull requests">
              <h2>
                Open pull requests <span>{changes.length}</span>
              </h2>
              {changes.map(({ item, id, review }) => (
                <Link
                  key={id}
                  href={homeLink(repo, queue, id)}
                  prefetch={false}
                >
                  <b>#{item.number}</b>
                  <span>{item.title}</span>
                  <small>
                    {item.failingChecks?.length
                      ? 'Checks failed'
                      : item.draft
                        ? 'Draft'
                        : item.ciRunning
                          ? 'Checks running'
                          : review
                            ? queueReasonFor(item)?.label
                            : 'Open'}
                  </small>
                </Link>
              ))}
            </section>
          )}
          {pulls.length > 0 && (
            <section aria-label="Linked pull requests">
              <h2>Linked pull requests</h2>
              <OutputLinks refs={pulls} />
            </section>
          )}
        </div>
      )}
      {groups.slice(1).map(([key, label]) => {
        if (queue !== 'all' && queue !== key) return null;
        const rows = sections.find((group) => group.key === key)?.rows ?? [];
        const anchors = github.filter(
          (row) =>
            key === (row.review ? 'review' : 'active') &&
            !(projectView && !row.review && row.item.kind === 'pr'),
        );
        const count = rows.length + anchors.length;
        if (!count && queue === 'all' && key !== 'review') return null;
        return (
          <section key={key} data-group={key}>
            <h2>
              {label}
              <span>{count}</span>
            </h2>
            {!count && (
              <p>
                {key === 'review'
                  ? 'No decisions waiting here.'
                  : 'No recent tasks in this view.'}
              </p>
            )}
            {rows.map(({ item, run, label }) => (
              <TaskRow
                key={item.id}
                href={homeLink(repo, queue, item.id)}
                title={workTitle(item)}
                label={label}
                updated={item.updatedAt}
                project={workRepository(item.spec) || item.spec.pipeline}
                excerpt={
                  item.state === 'running'
                    ? (run?.reply ?? requestText(item.spec.description))
                    : run?.result?.message
                }
                action={
                  item.state === 'parked'
                    ? 'Answer'
                    : item.state === 'failed'
                      ? 'Retry'
                      : item.state === 'done'
                        ? 'Read'
                        : 'Open'
                }
              />
            ))}
            {anchors.map(({ item, id, review }) => (
              <TaskRow
                key={id}
                href={homeLink(repo, queue, id)}
                title={item.title}
                project={id}
                updated={item.updatedAt}
                label={
                  review
                    ? (queueReasonFor(item)?.label ?? 'Review')
                    : item.kind === 'pr'
                      ? 'Open pull request'
                      : 'In progress'
                }
                excerpt={
                  item.humanDecision?.ask ??
                  item.silentErrorDiagnosis ??
                  item.failingChecks?.[0]?.name ??
                  item.lastCommentBody
                }
                action={
                  review
                    ? item.actionTypes.includes('needs-human')
                      ? 'Answer'
                      : 'Review'
                    : 'Open'
                }
              />
            ))}
          </section>
        );
      })}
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
    <ConsoleWorkspace
      variant="split"
      ariaLabel="Developer workspace"
      warnings={false}
    >
      {isAdmin && <LiveDashboard />}
      <div className="desk">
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
                    ← Back to work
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
                  key={homeLink(repo, queue, focus)}
                  fallback={
                    <p role="status">
                      {focus ? 'Opening task…' : 'Loading work…'}
                    </p>
                  }
                >
                  {focus ? (
                    <TaskThread focus={focus} repo={repo} isAdmin={isAdmin} />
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
