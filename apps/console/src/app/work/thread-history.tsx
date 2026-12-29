import type { ItemView } from '@agent-lcars/work/derive';

import { ConsoleMarkdown } from '../console-markdown';
import { ExecutionStatus } from '../execution-status';
import { RelativeTime } from '../relative-time';
import { clawRoundQuestion } from './event-work';
import { HumanReply } from './human-reply';
import { safeHttpUrl } from './safe-url';

/** Quick Task appends its capture metadata to the stored description.
 * Keep the full payload in Full details. */
export function requestText(description: string) {
  const footer = description.lastIndexOf(
    '\n\n## Source context\n\n- Repository: `',
  );
  return footer > 0 ? description.slice(0, footer) : description;
}

export function pullRequest(href: string) {
  const safe = safeHttpUrl(href);
  if (!safe) return;
  const url = new URL(safe);
  if (url.hostname !== 'github.com') return;
  const match = /^\/([^/]+\/[^/]+)\/pull\/(\d+)\/?$/.exec(url.pathname);
  return match ? match[1] + '#' + match[2] : undefined;
}

/** A task and its runs can link to the same PR, a specific review or a
 * comment. Read status once per PR while keeping the exact deep links. */
export function uniquePullRequests(refs: string[]) {
  const pulls = new Map<string, string>();
  for (const href of refs) {
    const key = pullRequest(href)?.toLowerCase();
    if (!key) continue;
    const url = new URL(href);
    if (!pulls.has(key) || (!url.search && !url.hash)) pulls.set(key, href);
  }
  return [...pulls.values()];
}

function outputLabel(url: URL, pr?: string) {
  if (!pr) return url.host + url.pathname;
  if (url.hash.startsWith('#pullrequestreview-')) return 'Open review on ' + pr;
  if (
    url.hash.startsWith('#issuecomment-') ||
    url.hash.startsWith('#discussion_r')
  )
    return 'Open comment on ' + pr;
  return 'Open ' + pr;
}

export function OutputLinks({ refs }: { refs: string[] }) {
  return refs.map((value) => {
    const href = safeHttpUrl(value);
    if (!href) return null;
    const url = new URL(href);
    const pr = pullRequest(href);
    return (
      <a
        className="thread-output"
        key={href}
        href={href}
        target="_blank"
        rel="noreferrer"
      >
        {outputLabel(url, pr)} ↗
      </a>
    );
  });
}

export function ThreadHistory({ item }: { item: ItemView }) {
  return (
    <ol aria-label="Conversation" className="thread-history">
      {item.runs.map((run, index) => {
        const clawQuestion = clawRoundQuestion(run);
        const isReply = clawQuestion === undefined && run.reply !== undefined;
        const request =
          clawQuestion ??
          run.reply ??
          (index === 0
            ? (run.issue?.description ?? requestText(item.spec.description))
            : undefined);
        return (
          <li
            key={run.runId}
            data-run-id={run.runId}
            id={index === item.runs.length - 1 ? 'latest-turn' : undefined}
          >
            <div className="thread-meta">
              <b>
                Round {index + 1} · {run.pipeline}
              </b>
              <RelativeTime iso={run.createdAt} variant="compact" />
            </div>
            <div className="thread-request">
              <strong>
                {isReply ? 'Reply' : request ? 'Request' : 'Retry'}
              </strong>
              {request &&
                (isReply ? (
                  <HumanReply text={request} />
                ) : (
                  <ConsoleMarkdown>{request}</ConsoleMarkdown>
                ))}
            </div>
            <div className="thread-response" data-testid="agent-turn">
              <strong>
                {run.result?.summary === 'report' ? 'Report' : 'Agent'}
              </strong>
              {run.result?.message ? (
                <ConsoleMarkdown>{run.result.message}</ConsoleMarkdown>
              ) : (
                run.state !== 'running' && <p>{run.state}</p>
              )}
              <ExecutionStatus run={run} />
            </div>
          </li>
        );
      })}
    </ol>
  );
}
