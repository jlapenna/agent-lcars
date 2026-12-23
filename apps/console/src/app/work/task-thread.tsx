import type { GithubAnchorProjection } from '@agent-lcars/orchestrator';
import { workRepository } from '@agent-lcars/work';
import { type ItemView, workTitle } from '@agent-lcars/work/derive';
import Link from 'next/link';
import type { ReactNode } from 'react';

import { actionItemFromGithubAnchorProjection } from '../../lib/action-items';
import { agentEventSubscriptionStore } from '../../lib/agent-event-store';
import { getCachedQueueItems } from '../../lib/dashboard-data';
import { getWatchedRepos } from '../../lib/github-client';
import { itemHref } from '../../lib/item-href';
import { readNativeEventWait } from '../../lib/native-event-wait';
import { getTaskDetail } from '../../lib/task-detail';
import { repoKey } from '../../lib/watched-repo';
import { ConsoleMarkdown } from '../console-markdown';
import { HumanNeededSummary } from '../human-needed-summary';
import { AcceptancePanel } from '../item/acceptance-panel';
import { nativeItemActions } from '../item/item-page';
import { ItemOverflowMenu } from '../item-overflow-menu';
import { RelativeTime } from '../relative-time';
import { GithubDetailReply } from '../task/github-detail-reply';
import { ReviewWait } from '../task/review-wait';
import { getItem } from './actions';
import { context } from './context';
import { resultRefs } from './result-refs';
import { safeHttpUrl } from './safe-url';
import {
  OutputLinks,
  pullRequest,
  requestText,
  ThreadHistory,
} from './thread-history';
import { homeLink, queueEntry } from './work-queue';

function githubAnchor(id: string) {
  const match = /^([\w.-]+)\/([\w.-]+)#([1-9]\d{0,9})$/.exec(id);
  if (!match) return;
  const repo = getWatchedRepos().find(
    (r) => repoKey(r) === match[1] + '/' + match[2],
  );
  if (repo) return { repo, number: Number(match[3]) };
  return undefined;
}

export function deliveryStatus(pr: GithubAnchorProjection) {
  if (pr.mergedAt) return 'Merged';
  if (pr.state === 'closed')
    return pr.mergedAt === null ? 'Closed without merging' : 'Closed';
  return [
    pr.draft ? 'Draft' : 'Open',
    pr.ciRunning ? 'Checks running' : undefined,
    pr.failingChecks?.length
      ? pr.failingChecks.length +
        (pr.failingChecks.length === 1 ? ' failing check' : ' failing checks')
      : undefined,
    pr.requestedReviewerLogins?.length ? 'Review requested' : undefined,
    pr.unresolvedReviewThreadCount
      ? pr.unresolvedReviewThreadCount +
        (pr.unresolvedReviewThreadCount === 1
          ? ' unresolved thread'
          : ' unresolved threads')
      : undefined,
    pr.autoMergeEnabled ? 'Auto-merge on' : undefined,
  ]
    .filter(Boolean)
    .join(' · ');
}

async function Delivery({ href }: { href: string }) {
  const key = pullRequest(href);
  const anchor = key && githubAnchor(key);
  if (!anchor) return <OutputLinks refs={[href]} />;
  const { runtime } = await context();
  const repo = repoKey(anchor.repo);
  const pr = await runtime.store
    .readGithubAnchorProjection({ repo, issue: anchor.number })
    .catch(() => undefined);
  if (pr?.kind !== 'pr')
    return (
      <div>
        <OutputLinks refs={[href]} /> · Status unavailable
      </div>
    );
  const item = actionItemFromGithubAnchorProjection(pr, anchor.repo);
  return (
    <section className="desk-pr" aria-label={'Delivery for ' + key}>
      <div className="desk-line">
        <a href={href} target="_blank" rel="noreferrer">
          {key} ↗
        </a>
        <strong>{deliveryStatus(pr)}</strong>
        {pr.state === 'open' && <ItemOverflowMenu item={item} />}
      </div>
      <span>{pr.title}</span>
      <small>
        Updated <RelativeTime iso={pr.observedAt} variant="compact" />
      </small>
      <AcceptancePanel
        inDelivery
        anchor={'acceptance-' + key}
        key={key + '@' + item.headSha}
        repo={repo}
        number={anchor.number}
      />
      {pr.state === 'open' && <ReviewWait repo={repo} number={anchor.number} />}
      {!!pr.checkRuns?.length && (
        <details>
          <summary>
            Checks ({pr.checkRuns.length}
            {pr.checksTruncated ? '+' : ''})
          </summary>
          {pr.checkRuns.map((check, index) => (
            <div key={index}>
              <a href={safeHttpUrl(check.url)} target="_blank" rel="noreferrer">
                {check.name}
              </a>{' '}
              · {check.conclusion ?? check.status}
            </div>
          ))}
        </details>
      )}
      {pr.failingChecks?.map((check) => (
        <a
          key={check.url + check.name}
          href={safeHttpUrl(check.url)}
          target="_blank"
          rel="noreferrer"
        >
          Inspect failure · {check.name} ↗
        </a>
      ))}
    </section>
  );
}

function Conversation({
  item,
  repository,
  title,
  details,
  label,
  actions,
  admin,
  source,
  children,
}: {
  item?: ItemView;
  repository: string;
  title: string;
  details: string;
  label: string;
  actions: ReactNode;
  admin: boolean;
  source?: string[];
  children?: ReactNode;
}) {
  const refs = [
    ...new Set(
      [
        ...(source ?? []),
        ...(item?.runs.flatMap((run) => resultRefs(run.result)) ?? []),
      ].filter((href) => safeHttpUrl(href)),
    ),
  ];
  const pulls = refs.filter(pullRequest);
  const result = item?.runs.at(-1)?.result;
  const multipleRounds = item && item.runs.length > 1;
  return (
    <section className="conversation desk-task" aria-label="Selected work">
      <div className="desk-line">
        {repository && (
          <Link
            href={homeLink(repository)}
            prefetch={false}
            aria-label="Repository"
          >
            {repository}
          </Link>
        )}
        <Link prefetch={false} href={details}>
          Full details ↗
        </Link>
      </div>
      <h2>{title}</h2>
      <div className="desk-actions">
        <strong>{label}</strong>
        {actions}
        {(multipleRounds || (refs.length > 0 && !!item?.runs.length)) && (
          <nav className="desk-jumps" aria-label="Within this task">
            <a href="#conversation-start">Request</a>
            {multipleRounds && <a href="#latest-turn">Latest turn</a>}
            {refs.length > 0 && <a href="#task-outputs">Delivery</a>}
          </nav>
        )}
      </div>
      {refs.length > 0 && (
        <section
          id="task-outputs"
          aria-label="Outputs"
          className="desk-outputs"
        >
          <h3>Delivery</h3>
          {admin &&
            pulls
              .slice(0, 10)
              .map((href) => <Delivery href={href} key={href} />)}
          <OutputLinks
            refs={
              admin
                ? refs.filter((href) => !pulls.slice(0, 10).includes(href))
                : refs
            }
          />
        </section>
      )}
      <h3 id="conversation-start">Conversation</h3>
      {item &&
        (item.runs.length ? (
          <ThreadHistory item={item} />
        ) : (
          <ConsoleMarkdown>
            {requestText(item.spec.description)}
          </ConsoleMarkdown>
        ))}
      {(result?.summary === 'park' ||
        result?.summary === 'handoff-summary') && (
        <HumanNeededSummary actions={result.humanNeededActions} />
      )}
      {children}
    </section>
  );
}

export async function TaskThread({
  repo,
  focus,
  isAdmin,
}: {
  repo?: string;
  focus: string;
  isAdmin: boolean;
}) {
  const unavailable = (
    <p role="alert">This item is unavailable in the current workspace.</p>
  );
  if (focus.includes('#')) {
    const anchor = isAdmin && githubAnchor(focus);
    if (!anchor || (repo && repo !== repoKey(anchor.repo))) return unavailable;
    const { owner, name } = anchor.repo;
    const task = await getTaskDetail(owner, name, anchor.number);
    if (task.status !== 'ok') return unavailable;
    const { item, history, anchorState } = task;
    const project = repoKey(anchor.repo);
    const message = history?.runs.at(-1)?.result?.message;
    const linked =
      item.kind === 'issue'
        ? await getCachedQueueItems()
            .then(({ data }) =>
              data.items
                .filter(
                  (pr) =>
                    pr.kind === 'pr' &&
                    repoKey(pr.repo) === project &&
                    pr.linkedIssueNumbers?.includes(item.number),
                )
                .map((pr) => pr.url),
            )
            .catch(() => undefined)
        : [];
    return (
      <Conversation
        admin
        item={history}
        title={item.title}
        repository={project}
        label={
          (item.kind === 'pr' ? 'Pull request' : 'Issue') +
          ' #' +
          item.number +
          ' · ' +
          anchorState
        }
        details={itemHref({ repo: project, issue: item.number })}
        source={[item.url, ...(linked ?? [])]}
        actions={
          anchorState === 'open' && (
            <>
              <GithubDetailReply
                key={focus}
                item={item}
                message={message ?? item.lastCommentBody}
              />
              {item.kind === 'issue' && <ItemOverflowMenu item={item} />}
            </>
          )
        }
      >
        {!linked && <p role="alert">Linked pull requests are unavailable.</p>}
        {!history && item.body && (
          <ConsoleMarkdown>{item.body}</ConsoleMarkdown>
        )}
        {item.lastCommentBody && item.lastCommentBody !== message && (
          <div className="thread-response">
            <strong>{item.lastCommentAuthor ?? 'Latest comment'}</strong>
            <ConsoleMarkdown>{item.lastCommentBody}</ConsoleMarkdown>
          </div>
        )}
        <HumanNeededSummary actions={item.humanNeededActions} />
      </Conversation>
    );
  }
  const [, item] = await getItem({ id: focus });
  if (!item || (repo && repo !== workRepository(item.spec))) return unavailable;
  const { label } = queueEntry(item);
  const wait =
    item.state === 'parked'
      ? await readNativeEventWait(
          (await context()).runtime.store,
          agentEventSubscriptionStore,
          { ...item, anchor: { workId: item.id } },
        ).catch(() => undefined)
      : undefined;
  return (
    <Conversation
      admin={isAdmin}
      item={item}
      title={workTitle(item)}
      repository={workRepository(item.spec)}
      details={itemHref({ workId: item.id })}
      label={wait ? 'Waiting for ' + wait.kind : label}
      actions={nativeItemActions(item, true)}
    />
  );
}
