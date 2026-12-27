import { type InteractionView } from '@agent-lcars/work';
import { call, ORPCError } from '@orpc/server';
import { z } from 'zod';

import { operation, type SlackControl } from './slack-control-schema';
export {
  controlMeta,
  type SlackControl,
  slackControlSchema,
} from './slack-control-schema';
import { grantForPrincipal } from './work-grants';
import type { WorkContext } from './work-mint';
import { requestReply } from './work-reply';
import { workRouter } from './work-router';
import { denied, resolveRoute, slackActor } from './work-slack';

export interface SlackPullRequest {
  repo: string;
  number: number;
  state: 'waiting' | 'merged' | 'open';
  mergeCommit?: string;
}

export interface SlackReport {
  text: string;
  overflow?: boolean;
  recovered?: boolean;
}

export type SlackView = InteractionView & {
  pause?: string;
  activity?: {
    started: string;
    /** When an agent began the run. Before that it was only waiting. */
    claimed?: string;
    updated: string;
    queued: boolean;
    failure?: string;
    latest?: string;
    pullRequest?: SlackPullRequest;
    report?: SlackReport;
  };
};

export function actionsFor(view: SlackView): SlackControl['action'][] {
  switch (view.state) {
    case 'running':
      return ['cancel'];
    case 'failed':
      return ['retry'];
    case 'parked':
      return view.form && !view.pause ? ['cancel'] : ['continue', 'cancel'];
    case 'done':
      return ['continue'];
    default:
      return [];
  }
}
export function matches(view: SlackView, expected: SlackControl['expected']) {
  return (
    view.runId === expected.runId &&
    view.state === expected.state &&
    !!view.answeredBy === expected.answered &&
    (view.form?.requestId ?? null) === expected.question
  );
}

export function controlValues(view: SlackView, raw: unknown) {
  const result = z
    .object({
      operation: z.object({
        select: z.object({ selected_option: z.object({ value: operation }) }),
      }),
      instructions: z
        .object({
          text: z.object({ value: z.string().trim().max(3000).nullish() }),
        })
        .optional(),
    })
    .safeParse(raw);
  if (!result.success) return;
  const action = result.data.operation.select.selected_option.value;
  if (!actionsFor(view).includes(action)) return;
  const text = result.data.instructions?.text.value;
  if (action === 'continue' && !text) return;
  return { action, ...(action === 'continue' && text ? { text } : {}) };
}

export async function applyControl(
  input: SlackControl,
  view: SlackView,
  context: WorkContext,
) {
  const { expected, address, action, text } = input;
  const route = await resolveRoute(address.channel);
  if (
    !route ||
    route.team !== address.team ||
    route.repo !== address.repo ||
    route.app !== address.app ||
    expected.channel !== address.channel ||
    expected.root !== address.root
  )
    denied();
  const actor = slackActor(expected.user, route, context);
  const grant = grantForPrincipal(actor, context.grants());
  if (!grant) denied();
  if (!matches(view, expected) || !actionsFor(view).includes(action)) return;
  const operator: WorkContext = {
    ...context,
    expectedWork: { runId: view.runId, state: view.state },
    principal: {
      principal: actor,
      subject: actor,
      via: 'slack',
      channel: 'slack',
      scopes: new Set(grant.scopes),
      pipelines: [route.pipeline],
    },
  };
  const id = view.id;
  if (action === 'continue') {
    if (!text) denied();
    const reply = await requestReply(operator, {
      task: { workId: id },
      channel: 'slack',
      principal: actor,
      text,
      requestId: 'slack:' + input.requestId,
      ...(view.state === 'parked' ? { expectedParkedRunId: view.runId } : {}),
    });
    if (!reply.ok) throw new ORPCError(reply.code);
    return;
  }
  if (action === 'cancel')
    await call(workRouter.cancel, { id }, { context: operator });
  else await call(workRouter.redispatch, { id }, { context: operator });
}
