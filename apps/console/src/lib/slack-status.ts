import { slackNotice, workLink } from './slack-blocks';
import {
  actionsFor,
  type SlackControl,
  type SlackPullRequest,
  type SlackView,
} from './slack-control';
import { createSlackBudget, markdownSections } from './slack-markdown';

const plain = (text: string) => ({ type: 'plain_text', text, emoji: false });

export const pullRequestUrl = ({ repo, number }: SlackPullRequest) =>
  `https://github.com/${repo}/pull/${number}`;

export const pullRequestSlackLink = (pr: SlackPullRequest) =>
  `<${pullRequestUrl(pr)}|${pr.repo}#${pr.number}>`;

export const pullRequestMarkdownLink = (pr: SlackPullRequest) =>
  `[${pr.repo}#${pr.number}](${pullRequestUrl(pr)})`;
const labels = {
  cancel: 'Cancel this work item',
  retry: 'Retry the failed run',
  continue: 'Continue with instructions',
};

export function lifecycle(view: SlackView) {
  switch (view.state) {
    case 'running':
      return view.form && !view.answeredBy
        ? 'question'
        : view.activity?.queued
          ? 'eyes'
          : 'gear';
    case 'parked':
      return 'question';
    case 'done':
      return 'white_check_mark';
    case 'failed':
      return 'x';
    default:
      return null;
  }
}

function stateTitle(view: SlackView) {
  const state = lifecycle(view);
  const titles = {
    eyes: 'Queued',
    gear:
      view.activity?.pullRequest?.state === 'waiting'
        ? 'Waiting on checks and review'
        : 'Working on it',
    white_check_mark: 'Completed',
    x: 'Failed',
    question:
      view.pause || !view.form
        ? 'Paused'
        : view.answeredBy
          ? 'Answer received'
          : 'Waiting for an answer',
  };
  return state ? titles[state] : 'Canceled';
}

const icons = {
  eyes: '👀',
  gear: '⚙️',
  white_check_mark: '✅',
  x: '❌',
  question: '❓',
};

/** The first LCARS reply: where the work stands now, with its controls. */
export function acknowledgement(view: SlackView, url: string) {
  const state = lifecycle(view);
  const title = stateTitle(view);
  const pr = view.activity?.pullRequest;
  const started = Date.parse(view.activity?.claimed ?? '') / 1000;
  const statusHead =
    (state ? icons[state] + ' ' : '') +
    '*' +
    title +
    '*' +
    // Slack shows this in the reader's own time zone.
    (state === 'gear' && pr?.state !== 'waiting' && Number.isFinite(started)
      ? ' since <!date^' + Math.floor(started) + '^{time}|earlier>'
      : '');
  const status = pr
    ? `${statusHead} · ${pullRequestSlackLink(pr)}`
    : statusHead;
  return {
    status,
    message: {
      text: 'LCARS · ' + title,
      blocks: [
        {
          type: 'section',
          text: {
            type: 'mrkdwn',
            text: status + ' · ' + workLink(view.id, url, 'Open in LCARS').text,
            verbatim: true,
          },
          accessory: {
            type: 'button',
            text: plain('Status'),
            action_id: 'lcars_status',
            value: view.id,
          },
        },
      ],
    },
  };
}

function elapsed(view: SlackView) {
  const activity = view.activity;
  if (!activity) return '';
  const end =
    view.state === 'running' ? Date.now() : Date.parse(activity.updated);
  const seconds = Math.max(
    0,
    Math.floor((end - Date.parse(activity.started)) / 1000),
  );
  if (!Number.isFinite(seconds)) return '';
  const minutes = Math.floor(seconds / 60);
  return (
    ' · ' +
    (minutes >= 60
      ? Math.floor(minutes / 60) + 'h ' + (minutes % 60) + 'm'
      : minutes
        ? minutes + 'm ' + (seconds % 60) + 's'
        : seconds + 's')
  );
}

function reportSnippet(
  report: NonNullable<SlackView['activity']>['report'],
): string | undefined {
  if (!report) return undefined;
  const prefix = report.recovered
    ? '_Recovered report — may be incomplete._\n\n'
    : '';
  const body =
    report.text.length > 600
      ? `${report.text.slice(0, 600).trimEnd()}…`
      : report.text;
  return prefix + body;
}

export function statusDialog(
  view: SlackView,
  url: string,
  source: Pick<SlackControl['expected'], 'user' | 'channel' | 'root'>,
) {
  const base = slackNotice(view, url, false);
  const title = stateTitle(view);
  const latest =
    view.activity?.latest ??
    view.update ??
    reportSnippet(view.activity?.report);
  const reason =
    view.activity?.failure ??
    view.pause ??
    (view.form && !view.answeredBy
      ? view.form.prompt + '\nUse Answer in the thread.'
      : undefined);
  const pr = view.activity?.pullRequest;
  const prSummary = pr
    ? pr.state === 'merged'
      ? `Merged ${pullRequestMarkdownLink(pr)}${pr.mergeCommit ? ` (\`${pr.mergeCommit.slice(0, 7)}\`)` : ''}`
      : pr.state === 'waiting'
        ? `Pull request ${pullRequestMarkdownLink(pr)} — waiting on checks and review`
        : `Pull request ${pullRequestMarkdownLink(pr)}`
    : undefined;
  const budget = createSlackBudget();
  const blocks: object[] = [
    { type: 'header', text: plain(title + elapsed(view)) },
    ...(prSummary ? markdownSections(prSummary, budget) : []),
    ...(reason ? markdownSections(reason, budget) : []),
    ...(latest && latest !== reason
      ? markdownSections('**Latest update**\n' + latest, budget)
      : []),
    ...base.blocks,
  ];
  const actions = actionsFor(view);
  if (!actions.length) return { ...base, blocks };
  blocks.push({
    type: 'input',
    block_id: 'operation',
    label: plain('Choose an action to confirm'),
    element: {
      type: 'radio_buttons',
      action_id: 'select',
      options: actions.map((value) => ({ value, text: plain(labels[value]) })),
    },
  });
  if (actions.includes('continue'))
    blocks.push({
      type: 'input',
      block_id: 'instructions',
      label: plain('Instructions for the next run'),
      optional: actions.includes('cancel'),
      element: {
        type: 'plain_text_input',
        action_id: 'text',
        multiline: true,
        max_length: 3000,
      },
    });
  return {
    ...base,
    blocks,
    callback_id: 'lcars_manage',
    private_metadata: JSON.stringify({
      user: source.user,
      channel: source.channel,
      root: source.root,
      runId: view.runId,
      state: view.state,
      question: view.form?.requestId ?? null,
      answered: !!view.answeredBy,
    }),
    submit: plain('Confirm'),
  };
}
