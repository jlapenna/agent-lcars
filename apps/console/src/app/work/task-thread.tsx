import type { GithubAnchorProjection } from '@agent-lcars/orchestrator';
import { workRepository } from '@agent-lcars/work';
import { type ItemView, workTitle } from '@agent-lcars/work/derive';
import Link from 'next/link';
import type { ReactNode } from 'react';

import { actionItemFromGithubAnchorProjection } from '../../lib/action-items';
import { agentEventSubscriptionStore } from '../../lib/agent-event-store';
import { getCachedQueueItems } from '../../lib/dashboard-data';
import { itemHref } from '../../lib/item-href';
import { markdownText } from '../../lib/markdown-preview';
import { readNativeEventWait } from '../../lib/native-event-wait';
import { getTaskDetail } from '../../lib/task-detail';
import { repoKey, type WatchedRepo } from '../../lib/watched-repo';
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
import { ConversationPosition } from './conversation-position';
import { deliveryProgress } from './delivery-progress';
import {
  deliveryRefs,
  DeployStatus,
  githubAnchor,
  readDeployStatus,
  readPull,
  recentPulls,
  RecordedDeploy,
} from './deploy-status';
import { Deployment } from './deployment';
import { homeLink } from './home-link';
import { githubAttention, parkedQuestion } from './parked-handoff';
import { AnswerAgent, ParkedQuestion, type Question } from './parked-question';
import { RelatedWork } from './related-work';
import { safeHttpUrl } from './safe-url';
import { StatusSummary } from './status-summary';
import { TaskStatus } from './task-status';
import {
  OutputLinks,
  pullRequest,
  requestText,
  ThreadHistory,
} from './thread-history';
import { queueEntry } from './work-queue';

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

async function readDelivery(href: string) {
  const key = pullRequest(href);
  const anchor = key && githubAnchor(key);
  if (!anchor || !key) return;
  const repo = repoKey(anchor.repo);
  const pr = await readPull(repo, anchor.number);
  if (pr?.kind === 'pr') return { key, anchor, repo, pr, href };
  return undefined;
}

type Pull = NonNullable<Awaited<ReturnType<typeof readDelivery>>>;

async function Delivery({
  work,
  reply,
  focus,
  pull,
  watchedRepos,
  featured,
}: {
  work?: ItemView;
  pull: Pull;
  watchedRepos: WatchedRepo[];
  featured: boolean;
  reply?: ReactNode;
  focus: string;
}) {
  const { key, anchor, repo, pr, href } = pull;
  const item = actionItemFromGithubAnchorProjection(pr, anchor.repo);
  const needsFix = pr.state === 'open' && !!pr.failingChecks?.length;
  const recorded = await readDeployStatus({
    item: work,
    prKey: key,
    mergeCommit: pr.mergedAt ? pr.mergeCommit : undefined,
  });
  return (
    <section className="desk-pr" aria-label={'Progress for ' + key}>
      <div className="desk-line">
        <a href={href} target="_blank" rel="noreferrer">
          {key} ↗
        </a>
        <strong>{deliveryStatus(pr)}</strong>
        {reply}
        {pr.state === 'open' && <ItemOverflowMenu item={item} />}
      </div>
      {key !== focus && <span>{pr.title}</span>}
      <small>
        Updated <RelativeTime iso={pr.observedAt} variant="compact" />
      </small>
      <Deployment
        steps={deliveryProgress(pr)}
        merged={!!pr.mergedAt}
        recorded={recorded?.stage}
        hasRecordedRuns={!!recorded?.runs?.length}
        repo={repo}
        number={anchor.number}
      >
        {recorded && <RecordedDeploy {...recorded} />}
      </Deployment>
      <AcceptancePanel
        inDelivery
        anchor={'acceptance-' + key}
        key={key + '@' + item.headSha}
        repo={repo}
        number={anchor.number}
      />
      <div className="desk-tools">
        {pr.state === 'open' && (
          <ReviewWait repo={repo} number={anchor.number} />
        )}
        {needsFix ? (
          !featured && <Fix pull={pull} repos={watchedRepos} />
        ) : (
          <RelatedWork
            repos={watchedRepos}
            kind="PR"
            id={key}
            title={pr.title}
            repository={repo}
          />
        )}
      </div>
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
      {pr.failingChecks
        ?.slice(featured && safeHttpUrl(pr.failingChecks[0]?.url) ? 1 : 0)
        .map((check) => (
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

function Fix({ pull, repos }: { pull: Pull; repos: WatchedRepo[] }) {
  return (
    <RelatedWork
      repos={repos}
      kind="PR"
      id={pull.key}
      title={pull.pr.title}
      repository={pull.repo}
      failures={pull.pr.failingChecks?.map((check) => check.name)}
    />
  );
}

function taskUpdate(
  deliveries: (Pull | undefined)[],
  kind: 'task' | 'issue' | 'PR',
  item?: ItemView,
  summary?: string,
  eventWait?: string,
): {
  headline?: string;
  fullUpdate?: string;
  featured?: Pull;
  review?: Pull;
  attention?: boolean;
} {
  if (eventWait)
    return {
      headline:
        'Waiting for ' +
        eventWait +
        '. Work will resume when the event arrives.',
    };
  const latest = item?.runs.at(-1);
  if (kind !== 'task' && item?.state === 'running' && latest?.reply) {
    return {
      headline: latest.queue?.providerProcessStartedAt
        ? 'The agent is working on your reply.'
        : 'Reply accepted. Waiting for the agent to start.',
    };
  }
  const message =
    latest?.result?.message && markdownText(latest.result.message);
  if (summary)
    return {
      headline: markdownText(summary),
      fullUpdate: summary,
      attention: true,
    };
  if (kind === 'task' && item?.state === 'parked')
    return {
      headline:
        message ||
        'The agent paused. Review the latest turn and reply to continue.',
      attention: true,
      fullUpdate: message ? latest?.result?.message : undefined,
    };
  if (kind === 'task' && item?.state === 'failed')
    return {
      headline:
        message ||
        (item.retryBlocked === 'job'
          ? 'Run failed. Start a new run from Jobs.'
          : item.retryBlocked === 'delivery'
            ? 'Run failed. Reply with a correction.'
            : 'Run failed. Retry the request or reply with a correction.'),
      attention: true,
      fullUpdate: message ? latest?.result?.message : undefined,
    };

  const open = deliveries.filter(
    (pull): pull is Pull => pull?.pr.state === 'open',
  );
  const featured = open.find((pull) => pull.pr.failingChecks?.length);
  const failures = featured?.pr.failingChecks;
  if (featured && failures?.length)
    return {
      headline:
        featured.key +
        ' · ' +
        failures.length +
        (failures.length === 1 ? ' failed check' : ' failed checks') +
        ' · ' +
        failures[0].name,
      featured,
      attention: true,
    };
  const waiting = open.find(
    (pull) =>
      pull.pr.unresolvedReviewThreadCount ||
      pull.pr.requestedReviewerLogins?.length,
  );
  const review = waiting ?? open[0];
  if (review)
    return {
      headline:
        review.key +
        ' · ' +
        (review.pr.ciRunning && !waiting
          ? 'Waiting for checks to finish.'
          : deliveryStatus(review.pr)),
      review,
    };
  if (item?.state === 'running')
    return {
      headline: queueEntry(item).scheduled
        ? 'Work hasn’t started yet. It waits for the start time below.'
        : 'Work is in progress. Follow this conversation for the next update.',
    };
  if (deliveries.some((p) => p?.pr.mergedAt))
    return { headline: 'Merged changes. Check deployment evidence below.' };
  if (kind === 'PR' && deliveries[0])
    return {
      headline:
        deliveryStatus(deliveries[0].pr) +
        '. Review the changes or start related work.',
    };
  if (kind === 'issue' && !message)
    return { headline: 'Review the request and start work from this issue.' };
  return { headline: message, fullUpdate: latest?.result?.message };
}

async function Conversation({
  watchedRepos,
  origin,
  summary,
  question,
  eventWait,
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
  watchedRepos: WatchedRepo[];
  origin: { kind: 'task' | 'issue' | 'PR'; id: string };
  summary?: string;
  question?: Question;
  eventWait?: string;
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
  const outputs = [
    ...(source ?? []),
    ...(item?.runs.flatMap((run) => deliveryRefs(run, admin)) ?? []),
  ].filter((href) => safeHttpUrl(href));
  const refs = [...new Set(outputs)];
  const pulls = admin ? recentPulls(outputs) : [];
  const deliveries = await Promise.all(pulls.map(readDelivery));
  const { headline, fullUpdate, featured, review, attention } = taskUpdate(
    question ? [] : deliveries,
    origin.kind,
    item,
    summary,
    eventWait,
  );
  const inspect = safeHttpUrl(featured?.pr.failingChecks?.[0]?.url);
  const result = item?.runs.at(-1)?.result;
  const multipleRounds = item && item.runs.length > 1;
  const focusedPull = deliveries.find((pull) => pull?.key === origin.id);
  const compactPull = focusedPull && !item?.runs.length;
  const conversation = (
    <>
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
    </>
  );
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
      <div className="desk-task-layout">
        <TaskStatus
          question={question && { id: origin.id, runId: question.runId }}
        >
          {question ? (
            <ParkedQuestion question={question} label={label} />
          ) : (
            headline && (
              <div className="desk-brief" data-attention={attention}>
                <StatusSummary
                  label={
                    attention
                      ? item?.state === 'failed'
                        ? 'Failure'
                        : 'Needs attention'
                      : 'What changed'
                  }
                  preview={headline}
                  text={fullUpdate ?? headline}
                />
                {featured ? (
                  <div className="desk-tools">
                    {inspect && (
                      <a href={inspect} target="_blank" rel="noreferrer">
                        Inspect failure ↗
                      </a>
                    )}
                    <Fix pull={featured} repos={watchedRepos} />
                  </div>
                ) : (
                  review && (
                    <a href={review.href} target="_blank" rel="noreferrer">
                      Review changes ↗
                    </a>
                  )
                )}
              </div>
            )
          )}
          {!compactPull && (
            <div className="desk-actions" data-question={!!question}>
              {!question && (
                <strong>
                  {focusedPull?.pr.mergedAt
                    ? 'Pull request #' + focusedPull.anchor.number + ' merged'
                    : label}
                </strong>
              )}
              {actions}
              {(multipleRounds || (refs.length > 0 && !!item?.runs.length)) && (
                <nav className="desk-jumps" aria-label="Within this task">
                  <a href="#conversation-start">Request</a>
                  {multipleRounds && <a href="#latest-turn">Latest turn</a>}
                  {refs.length > 0 && <a href="#task-outputs">Progress</a>}
                </nav>
              )}
            </div>
          )}
          {refs.length > 0 && (
            <section
              id="task-outputs"
              aria-labelledby="task-progress-heading"
              className="desk-outputs"
            >
              <h3 id="task-progress-heading">Progress</h3>
              {pulls.map((href, index) => {
                const pull = deliveries[index];
                const key = pullRequest(href);
                return pull ? (
                  <Delivery
                    key={href}
                    reply={
                      compactPull && focusedPull === pull ? actions : undefined
                    }
                    focus={origin.id}
                    work={item}
                    pull={pull}
                    watchedRepos={watchedRepos}
                    featured={featured === pull}
                  />
                ) : (
                  <div key={href}>
                    <OutputLinks refs={[href]} /> · Status unavailable
                    {key && <DeployStatus item={item} prKey={key} />}
                  </div>
                );
              })}
              <OutputLinks
                refs={refs.filter((href) => !pulls.includes(href))}
              />
            </section>
          )}
          <div className="desk-context">
            {origin.kind !== 'PR' && (
              <RelatedWork
                repos={watchedRepos}
                repository={repository}
                kind={origin.kind}
                id={origin.id}
                title={title}
                message={item?.runs.at(-1)?.result?.message}
                // A finished task's own actions offer the follow-up.
                retired={
                  origin.kind === 'task' && item?.state === 'done' && !!actions
                }
              />
            )}
          </div>
        </TaskStatus>
        <ConversationPosition
          key={origin.kind + ':' + origin.id}
          task={origin.kind + ':' + origin.id}
          enterLatest={Boolean(multipleRounds) && !attention && !question}
        >
          {conversation}
        </ConversationPosition>
      </div>
    </section>
  );
}

export async function TaskThread({
  operatorLogin,
  repo,
  focus,
  isAdmin,
  watchedRepos,
}: {
  operatorLogin?: string;
  watchedRepos: WatchedRepo[];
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
    const question =
      anchorState === 'open'
        ? parkedQuestion(item, history, operatorLogin)
        : undefined;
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
        watchedRepos={watchedRepos}
        origin={{ kind: item.kind === 'pr' ? 'PR' : 'issue', id: focus }}
        question={question}
        summary={
          anchorState === 'open' ? githubAttention(item, history) : undefined
        }
        item={history}
        title={item.title}
        repository={project}
        label={
          (item.kind === 'pr' ? 'Pull request' : 'Issue') +
          ' #' +
          item.number +
          ' · ' +
          (anchorState === 'open' && item.draft ? 'draft' : anchorState)
        }
        details={itemHref({ repo: project, issue: item.number })}
        source={[item.url, ...(linked ?? [])]}
        actions={
          anchorState === 'open' && (
            <>
              {question && operatorLogin && (
                <AnswerAgent
                  key={question.runId}
                  item={item}
                  question={question}
                />
              )}
              <GithubDetailReply
                secondary={!!question}
                key={focus}
                item={item}
                message={question?.ask ?? message ?? item.lastCommentBody}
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
        {!question?.comment &&
          item.lastCommentBody &&
          item.lastCommentBody !== message && (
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
      watchedRepos={operatorLogin ? watchedRepos : []}
      origin={{ kind: 'task', id: focus }}
      eventWait={wait?.kind}
      item={item}
      title={workTitle(item)}
      repository={workRepository(item.spec)}
      details={itemHref({ workId: item.id })}
      label={wait ? 'Waiting for ' + wait.kind : label}
      actions={nativeItemActions(
        item,
        true,
        operatorLogin ? watchedRepos : [],
        Boolean(operatorLogin),
      )}
    />
  );
}
