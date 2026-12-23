import 'server-only';

import { createHash } from 'node:crypto';

import { logger } from '@agent-lcars/logging';
import { required } from '@agent-lcars/util-server';
import {
  type Interaction,
  interactionSchema,
  type InteractionView,
} from '@agent-lcars/work';
import { z } from 'zod';

import { anchorSessionReads } from './anchor-sessions';
import {
  createOrchestratorRuntime,
  createScheduleStore,
} from './orchestrator-runtime';
import {
  closedQuestion,
  slackCard,
  slackModal,
  slackNotice,
  slackValues,
} from './slack-blocks';
import { slackApi, verifyChannel } from './slack-http';
import { grantForPrincipal, workGrants } from './work-grants';
import { awaitingForm, interact } from './work-interactions-router';
import type { WorkContext } from './work-mint';
import {
  sessionDocsForRuns,
  sessionForResume,
  sessionsForRuns,
} from './work-sessions';
import {
  denied,
  interactionDb,
  SLACK_PRINCIPAL,
  slackActor,
  slackPolicy,
} from './work-slack';

type SlackInput = Extract<Interaction, { app: string }>;
type Address = Extract<SlackInput, { op: 'slack-view' }>;
const digest = (data: unknown) =>
  createHash('sha256').update(JSON.stringify(data)).digest('hex');

function slackContext(): WorkContext {
  const grant = grantForPrincipal(SLACK_PRINCIPAL);
  if (
    !grant ||
    grant.channel !== 'slack' ||
    !grant.subjects.includes('slack-webhook-adapter')
  )
    denied();
  return {
    principal: {
      principal: grant.principal,
      via: 'slack',
      channel: 'slack',
      subject: 'slack-webhook-adapter',
      scopes: new Set(grant.scopes),
      pipelines: grant.pipelines,
    },
    runtime: createOrchestratorRuntime(),
    grants: workGrants,
    awaitingForm,
    sessionsFor: sessionsForRuns,
    getSessionDoc: sessionForResume,
    sessionDocsForRuns,
    ...anchorSessionReads,
    scheduleStore: createScheduleStore(),
    now: () => new Date(),
  };
}

const message = z.object({
  api_app_id: z.string(),
  team_id: z.string(),
  type: z.literal('event_callback'),
  is_ext_shared_channel: z.literal(false).optional(),
  event: z.object({
    type: z.literal('message'),
    channel: z.string(),
    user: z.string(),
    ts: z.string().regex(/^\d{1,16}\.\d{6}$/u),
    thread_ts: z.string().optional(),
    text: z.string().trim(),
    subtype: z.never().optional(),
    bot_id: z.never().optional(),
    app_id: z.never().optional(),
    user_team: z.string().optional(),
  }),
});

export function slackMessage(raw: unknown) {
  const result = message.safeParse(raw);
  if (!result.success) return;
  const { api_app_id: app, team_id: team, event: e } = result.data;
  const { channel, user, text, ts } = e;
  const policy = slackPolicy(channel);
  if (
    !policy ||
    policy.app !== app ||
    policy.team !== team ||
    (e.user_team && e.user_team !== team) ||
    !Object.hasOwn(policy.users, user)
  )
    return;
  const root = e.thread_ts ?? ts;
  if (root !== ts && /^note:/iu.test(text)) return;
  const parsed = interactionSchema.safeParse({
    app,
    team,
    channel,
    user,
    text,
    root,
    repo: policy.repo,
    ...(root === ts
      ? { op: 'slack-root' }
      : { op: 'slack-reply', requestId: digest([team, channel, ts]) }),
  });
  if (
    parsed.success &&
    (parsed.data.op === 'slack-root' || parsed.data.op === 'slack-reply')
  )
    return parsed.data;
  return undefined;
}

function thread(input: SlackInput): Address {
  const { app, team, channel, repo, root } = input;
  return { op: 'slack-view', app, team, channel, repo, root };
}

const consoleUrl = () => required('AUTH_URL').replace(/\/$/u, '');

function receipt(address: Address, key: string) {
  return interactionDb()
    .collection('slack-deliveries')
    .doc(digest([address, key]));
}

// Reserve each public projection once. A lost response is ambiguous, so
// never blindly replay chat.postMessage after a transport failure.
async function publish(
  token: string,
  address: Address,
  view: InteractionView,
  key: string,
) {
  const ref = receipt(address, key);
  const db = interactionDb();
  const existing = await db.runTransaction(async (tx) => {
    const prior = await tx.get(ref);
    if (prior.exists) return prior;
    tx.create(ref, {
      state: 'sending',
      createdAt: new Date(),
      workState: view.state,
    });
    return undefined;
  });
  if (existing) {
    // Do not let a concurrent refresh overtake a post still in flight.
    // An abandoned reservation stays fenced without starving later messages.
    if (
      existing.get('state') === 'sending' &&
      Date.now() - (existing.createTime?.toMillis() ?? Date.now()) < 30_000
    )
      throw new Error('Slack delivery in progress');
    return existing.get('workState') as string | undefined;
  }
  let result;
  try {
    result = await slackApi(token, 'chat.postMessage', {
      channel: address.channel,
      thread_ts: address.root,
      ...slackCard(view, consoleUrl()),
      unfurl_links: false,
      unfurl_media: false,
    });
  } catch {
    logger.warn('Slack delivery requires reconciliation for %s', view.id);
    await ref.update({ state: 'uncertain' });
    throw new Error('Slack delivery uncertain');
  }
  if (!result.ok || !result.ts) {
    await ref.delete();
    throw new Error('Slack declined delivery');
  }
  await ref.update({
    state: 'posted',
    ts: result.ts,
    ...(view.form
      ? { openThread: digest(address), prompt: view.form.prompt }
      : {}),
  });
  return view.state;
}

function questionKey(view: InteractionView) {
  return digest([view.runId, view.form?.requestId]);
}

// Read the authoritative view *after* finding posted questions. A resume can
// race chat.postMessage and an older task must never retire a newer button.
async function retireQuestions(
  token: string,
  address: Address,
  context: WorkContext,
) {
  const open = await interactionDb()
    .collection('slack-deliveries')
    .where('openThread', '==', digest(address))
    .get();
  if (open.empty) return;
  const latest = await interact(address, context);
  const current = latest.form && receipt(address, questionKey(latest)).id;
  for (const doc of open.docs) {
    if (doc.id === current && !latest.answeredBy) continue;
    const result = await slackApi(token, 'chat.update', {
      channel: address.channel,
      ts: doc.get('ts'),
      ...closedQuestion(
        doc.get('prompt'),
        doc.id === current && !!latest.answeredBy,
      ),
    });
    if (!result.ok && result.error !== 'message_not_found')
      throw new Error('Slack question edit declined');
    await doc.ref.update({ openThread: null, prompt: null });
  }
}

export async function processSlack(input: SlackInput, token: string) {
  const context = slackContext();
  await verifyChannel(token, input.channel);
  const view = await interact(input, context);
  const address = thread(input);
  // Reuse the original first-run receipt across retries, resumes and rollouts.
  const start = {
    id: view.id,
    state: 'running',
    runId: 'work:' + view.id + '/r1',
  };
  await publish(token, address, start, digest(start));
  const current =
    input.op === 'slack-view' ? view : await interact(address, context);
  const { form, update, runId, state, id, answeredBy, pause } = current;
  try {
    if (form && !answeredBy)
      await publish(
        token,
        address,
        { id, state, runId, form },
        questionKey(current),
      );
  } finally {
    await retireQuestions(token, address, context);
  }
  // A single refresh may see both the last progress update and a newer
  // request for help. Reuse the progress receipt before posting the request.
  if (pause && update && update !== pause) {
    const progress = { id, state: 'running', runId, update };
    await publish(token, address, progress, digest(progress));
  }
  const text = pause ?? update;
  if (text) {
    const progress = { id, state: 'running', runId, update: text };
    const shown = await publish(
      token,
      address,
      { ...progress, state },
      digest(progress),
    );
    if (shown === state) return;
  }
  if (state === 'running' || (state === 'parked' && form && !pause)) return;
  const status = { id, state, runId };
  await publish(token, address, status, digest(status));
}

const actor = {
  api_app_id: z.string(),
  team: z.object({ id: z.string() }),
  user: z.object({ id: z.string() }),
};
const action = z.object({
  ...actor,
  type: z.literal('block_actions'),
  trigger_id: z.string(),
  channel: z.object({ id: z.string() }),
  message: z.object({ thread_ts: z.string(), ts: z.string() }),
  actions: z.tuple([
    z.object({
      action_id: z.enum(['lcars_answer', 'lcars_status', 'lcars_open']),
      value: z.string().optional(),
    }),
  ]),
});
const submission = z.object({
  ...actor,
  type: z.literal('view_submission'),
  view: z.object({
    id: z.string(),
    callback_id: z.literal('lcars_answer'),
    private_metadata: z.string(),
    state: z.object({ values: z.unknown() }),
  }),
});
const metadata = z.object({
  channel: z.string(),
  root: z.string(),
  user: z.string(),
  runId: z.string(),
  questionId: z.string(),
});

export async function slackAction(
  raw: unknown,
  token: string,
  defer: (task: () => Promise<void>) => void,
) {
  const p = z.discriminatedUnion('type', [action, submission]).parse(raw);
  const user = p.user.id;
  const source =
    p.type === 'block_actions'
      ? { channel: p.channel.id, root: p.message.thread_ts, user }
      : metadata.parse(JSON.parse(p.view.private_metadata));
  const { channel, root } = source;
  const policy = slackPolicy(channel);
  if (
    !policy ||
    policy.app !== p.api_app_id ||
    policy.team !== p.team.id ||
    user !== source.user
  )
    denied();
  const context = slackContext();
  slackActor(user, channel, context);
  const input = interactionSchema.parse({
    op: 'slack-view',
    channel,
    root,
    repo: policy.repo,
    app: policy.app,
    team: policy.team,
  });
  if (input.op !== 'slack-view') denied();
  const [view] = await Promise.all([
    interact(input, context),
    verifyChannel(token, channel),
  ]);
  const { form, runId } = view;
  if (p.type === 'block_actions') {
    const button = p.actions[0];
    if (button.action_id === 'lcars_open') return;
    const answer = button.action_id === 'lcars_answer';
    const modal =
      answer &&
      form &&
      !view.answeredBy &&
      button.value === JSON.stringify([runId, form.requestId])
        ? slackModal(
            form,
            JSON.stringify({
              channel,
              root,
              user,
              runId,
              questionId: form.requestId,
            }),
          )
        : slackNotice(view, consoleUrl(), answer);
    const result = await slackApi(token, 'views.open', {
      trigger_id: p.trigger_id,
      view: modal,
    });
    if (!result.ok) throw new Error('Slack declined the modal');
    return;
  }
  if (
    !form ||
    !('runId' in source) ||
    source.runId !== runId ||
    source.questionId !== form.requestId
  )
    denied();
  const parsed = slackValues(form, p.view.state.values);
  if (!parsed.values)
    return {
      response_action: 'errors',
      errors: { [parsed.error]: 'Check this value.' },
    };
  await interact(
    interactionSchema.parse({
      ...input,
      op: 'slack-answer',
      runId,
      user,
      questionId: form.requestId,
      requestId: digest([user, p.view.id]),
      values: parsed.values,
    }),
    { ...context, defer },
  );
  return { response_action: 'clear' };
}
