import type { ItemView } from '@agent-lcars/work/derive';

import { ConsoleMarkdown } from '../console-markdown';
import { ExecutionStatus } from '../execution-status';
import { RelativeTime } from '../relative-time';
import { clawRoundQuestion } from './event-work';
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
        {pr ? 'Open ' + pr : url.host + url.pathname} ↗
      </a>
    );
  });
}

export function ThreadHistory({ item }: { item: ItemView }) {
  return (
    <ol aria-label="Conversation" className="thread-history">
      {item.runs.map((run, index) => {
        const request =
          clawRoundQuestion(run) ??
          run.reply ??
          (index === 0
            ? (run.issue?.description ?? requestText(item.spec.description))
            : undefined);
        return (
          <li
            key={run.runId}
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
                {run.reply ? 'Reply' : request ? 'Request' : 'Retry'}
              </strong>
              {request && <ConsoleMarkdown>{request}</ConsoleMarkdown>}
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
