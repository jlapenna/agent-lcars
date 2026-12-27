import 'server-only';

import { createHash } from 'node:crypto';

import { logger } from '@agent-lcars/logging';
import { required } from '@agent-lcars/util-server';
import {
  type FormValues,
  type Interaction,
  interactionSchema,
  type InteractionView,
  offersAction,
} from '@agent-lcars/work';
import { z } from 'zod';

import { anchorSessionReads } from './anchor-sessions';
import { enqueueSlackTask } from './hosted-webhook-queue';
import {
  createOrchestratorRuntime,
  createScheduleStore,
} from './orchestrator-runtime';
import {
  closedQuestion,
  hasInputs,
  slackCard,
  slackModal,
  slackNotice,
  slackValues,
} from './slack-blocks';
import {
  applyControl,
  controlMeta,
  controlValues,
  matches,
  type SlackControl,
  type SlackView,
} from './slack-control';
import { privateChannel, slackApi, verifyChannel } from './slack-http';
import { slackToMarkdown } from './slack-markdown';
import {
  acknowledgement,
  lifecycle,
  pullRequestMarkdownLink,
  pullRequestUrl,
  statusDialog,
} from './slack-status';
import { awaitingForm } from './work-form';
import { grantForPrincipal, workGrants } from './work-grants';
import { interact } from './work-interactions-router';
import type { WorkContext } from './work-mint';
import {
  sessionDocsForRuns,
  sessionForResume,
  sessionsForRuns,
} from './work-sessions';
import {
  denied,
  discoverRoute,
  enrollRoute,
  installation,
  interactionDb,
  resolveRoute,
  SLACK_PRINCIPAL,
  slackActor,
  slackPolicy,
  slackQuestionKey,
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

export async function routedMessage(raw: unknown, token: string) {
  const direct = slackMessage(raw);
  if (direct) return direct;
  const parsed = message.safeParse(raw);
  const config = installation();
  if (!parsed.success || !config?.discovery) return;
  const { event: e, team_id: team, api_app_id: app } = parsed.data;
  if (
    team !== config.team ||
    app !== config.app ||
    (e.user_team && e.user_team !== team) ||
    slackPolicy(e.channel) ||
    !Object.hasOwn(config.discovery.users, e.user) ||
    !/^C[A-Z0-9]+$/u.test(e.channel)
  )
    return;
  const existing = await resolveRoute(e.channel);
  if (existing) return slackMessage(raw, existing);
  if (e.thread_ts && e.thread_ts !== e.ts) return;
  const route = discoverRoute(
    e.channel,
    await privateChannel(token, e.channel),
  );
  if (!route) return;
  const input = slackMessage(raw, route);
  if (input?.op !== 'slack-root') return;
  slackActor(e.user, route, slackContext());
  await enrollRoute(route);
  return input;
}

export function slackMessage(
  raw: unknown,
  route?: ReturnType<typeof slackPolicy>,
) {
  const result = message.safeParse(raw);
  if (!result.success) return;
  const { api_app_id: app, team_id: team, event: e } = result.data;
  const { channel, user, ts } = e;
  const text = slackToMarkdown(e.text).trim();
  const policy = route ?? slackPolicy(channel);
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

const SENDING_RESERVATION_TTL_MS = 30_000;

function createdAtMillis(value: unknown): number | undefined {
  if (value instanceof Date) return value.getTime();
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (
    value &&
    typeof value === 'object' &&
    'toMillis' in value &&
    typeof (value as { toMillis: unknown }).toMillis === 'function'
  )
    return (value as { toMillis: () => number }).toMillis();
  return undefined;
}

// Reserve each public projection once. A lost response is ambiguous, so
// never blindly replay chat.postMessage after a transport failure.
async function publish(
  token: string,
  address: Address,
  view: InteractionView,
  key: string,
  first?: ReturnType<typeof acknowledgement>,
  cardOptions?: { overflow?: boolean; reportLink?: boolean },
) {
  const ref = receipt(address, key);
  const db = interactionDb();
  const nowMs = Date.now();
  const reservation = await db.runTransaction(async (tx) => {
    const prior = await tx.get(ref);
    if (!prior.exists) {
      tx.create(ref, {
        state: 'sending',
        createdAt: new Date(nowMs),
        workState: view.state,
      });
      return { kind: 'reserved' as const };
    }
    if (prior.get('state') === 'sending') {
      const startedAt =
        prior.createTime?.toMillis() ?? createdAtMillis(prior.get('createdAt'));
      if (
        startedAt !== undefined &&
        nowMs - startedAt < SENDING_RESERVATION_TTL_MS
      )
        return { kind: 'in-progress' as const };
      tx.set(
        ref,
        { state: 'uncertain', reconciledAt: new Date(nowMs) },
        { merge: true },
      );
      return {
        kind: 'reconciled' as const,
        workState: prior.get('workState') as string | undefined,
      };
    }
    return {
      kind: 'existing' as const,
      workState: prior.get('workState') as string | undefined,
    };
  });
  if (reservation.kind === 'in-progress')
    throw new Error('Slack delivery in progress');
  if (reservation.kind === 'reconciled') {
    logger.warn(
      'Slack delivery reservation expired; fenced uncertain receipt for %s',
      view.id,
    );
    return reservation.workState;
  }
  if (reservation.kind === 'existing') return reservation.workState;
  let result;
  try {
    result = await slackApi(token, 'chat.postMessage', {
      channel: address.channel,
      thread_ts: address.root,
      ...(first?.message ?? slackCard(view, consoleUrl(), cardOptions)),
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
    ...(first ? { status: first.status } : {}),
    ...(view.form
      ? {
          openThread: digest(address),
          prompt: view.form.prompt,
          questionKey: key,
        }
      : {}),
  });
  return view.state;
}

function questionKey(view: InteractionView) {
  return slackQuestionKey(view.runId, view.form?.requestId ?? '');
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
    const key = doc.get('questionKey');
    const answered =
      doc.id === current
        ? !!latest.answeredBy
        : typeof key === 'string' &&
          (await interactionDb().runTransaction(
            async (tx) =>
              (
                await tx.get(
                  interactionDb().collection('slack-answered').doc(key),
                )
              ).exists,
          ));
    const result = await slackApi(token, 'chat.update', {
      channel: address.channel,
      ts: doc.get('ts'),
      ...closedQuestion(doc.get('prompt'), answered),
    });
    if (!result.ok && result.error !== 'message_not_found')
      throw new Error('Slack question edit declined');
    await doc.ref.update({ openThread: null, prompt: null });
  }
}

async function refreshAcknowledgement(
  address: Address,
  key: string,
  view: SlackView,
  token: string,
) {
  const ref = receipt(address, key);
  const posted = await ref.get();
  const ts = posted.get('ts') as string | undefined;
  const next = acknowledgement(view, consoleUrl());
  if (!ts || posted.get('status') === next.status) return;
  // A lost response may still have changed the message. Trust no recorded
  // state until Slack confirms, or returning to the old one would be skipped.
  await ref.update({ status: null });
  const result = await slackApi(token, 'chat.update', {
    channel: address.channel,
    ts,
    ...next.message,
  });
  const gone = ['message_not_found', 'edit_window_closed'];
  if (!result.ok && !gone.includes(result.error ?? ''))
    throw new Error('Slack status edit declined');
  await ref.update({ status: next.status });
}

// Serialize changes to the first reply's state and the bot's reaction. Keep the
// intended reaction through transport errors so a retry can clean up a
// successful but unacknowledged add.
async function refreshStatus(
  address: Address,
  key: string,
  token: string,
  context: WorkContext,
) {
  const db = interactionDb();
  const ref = db.collection('slack-reactions').doc(digest(address));
  const lease = crypto.randomUUID();
  const { previous, confirmed } = await db.runTransaction(async (tx) => {
    const snapshot = await tx.get(ref);
    if (snapshot.get('until') > Date.now())
      throw new Error('Slack status busy');
    tx.set(ref, { lease, until: Date.now() + 30000 }, { merge: true });
    return {
      previous: snapshot.get('name') as string | null | undefined,
      confirmed: snapshot.get('confirmed') === true,
    };
  });
  async function save(name: string | null, release: boolean) {
    await db.runTransaction(async (tx) => {
      if ((await tx.get(ref)).get('lease') !== lease)
        throw new Error('Slack status lease expired');
      tx.set(
        ref,
        { name, confirmed: release, ...(release ? { until: 0 } : {}) },
        { merge: true },
      );
    });
  }
  async function rejected(error: string | undefined, name: string | null) {
    if (
      !error ||
      ![
        'missing_scope',
        'invalid_name',
        'message_not_found',
        'not_reactable',
        'too_many_reactions',
        'too_many_emoji',
      ].includes(error)
    )
      throw new Error('Slack reaction deferred');
    logger.warn('Slack lifecycle reaction unavailable: %s', error);
    await save(name, true);
  }
  const target = { channel: address.channel, timestamp: address.root };
  const view = await interact(address, context);
  await refreshAcknowledgement(address, key, view, token);
  if (!installation()?.reactions) return save(previous ?? null, true);
  const next = lifecycle(view);
  if (previous && previous !== next) {
    const removed = await slackApi(token, 'reactions.remove', {
      ...target,
      name: previous,
    });
    if (!removed.ok && removed.error !== 'no_reaction')
      return rejected(removed.error, previous);
  }
  if (next && (previous !== next || !confirmed)) {
    await save(next, false);
    const added = await slackApi(token, 'reactions.add', {
      ...target,
      name: next,
    });
    if (!added.ok && added.error !== 'already_reacted')
      return rejected(added.error, null);
  }
  await save(next, true);
}
export async function processControl(control: SlackControl, token: string) {
  const context = slackContext();
  await verifyChannel(token, control.address.channel);
  const view = await interact(control.address, context);
  await applyControl(control, view, context);
  await processSlack(control.address, token);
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
  const key = digest(start);
  const current =
    input.op === 'slack-view' ? view : await interact(address, context);
  await publish(
    token,
    address,
    start,
    key,
    acknowledgement(current, consoleUrl()),
  );
  await publishUpdates(current, token, address, context);
  await refreshStatus(address, key, token, context);
}

async function publishUpdates(
  current: Awaited<ReturnType<typeof interact>>,
  token: string,
  address: Address,
  context: WorkContext,
) {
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
  const rich = {
    ...(current.presentation ? { presentation: current.presentation } : {}),
    ...(current.blocks ? { blocks: current.blocks } : {}),
  };
  const hasRich = Boolean(current.presentation || current.blocks);
  if (pause && (update || hasRich) && (update !== pause || hasRich)) {
    const progress = {
      id,
      state: 'running',
      runId,
      ...(update ? { update } : {}),
      ...rich,
    };
    await publish(token, address, progress, digest(progress));
  }
  const failure = current.activity?.failure;
  const pr = current.activity?.pullRequest;
  const prCompletion =
    state === 'done' && pr?.state === 'merged'
      ? `Merged ${pullRequestMarkdownLink(pr)}${pr.mergeCommit ? ` (\`${pr.mergeCommit.slice(0, 7)}\`).` : '.'}`
      : undefined;
  const text = pause ?? update;
  if (text || (!pause && hasRich)) {
    const progress = {
      id,
      state: 'running',
      runId,
      ...(text ? { update: text } : {}),
      ...(!pause ? rich : {}),
    };
    const alreadyNamesPr =
      !pr || JSON.stringify([text, rich]).includes(pullRequestUrl(pr));
    const combinedUpdate =
      failure && text
        ? `${text}\n\n${failure}`
        : failure
          ? failure
          : prCompletion && !alreadyNamesPr
            ? text
              ? `${text}\n\n${prCompletion}`
              : prCompletion
            : text;
    const shown = await publish(
      token,
      address,
      {
        ...progress,
        state,
        ...(combinedUpdate ? { update: combinedUpdate } : {}),
      },
      digest(progress),
    );
    if (shown === state) return;
  } else if (state === 'running' && pr?.state === 'waiting') {
    const handoff = {
      id,
      state: 'running',
      runId: `pr:${pr.repo}#${pr.number}:waiting`,
      update: `Opened ${pullRequestMarkdownLink(pr)} — waiting on checks and review.`,
    };
    await publish(token, address, handoff, digest(handoff));
    return;
  }
  if (state === 'running' || (state === 'parked' && form && !pause)) return;
  const report =
    state === 'done' && !pause && !update && !hasRich
      ? current.activity?.report
      : undefined;
  const reportText = report
    ? `${report.recovered ? '_Recovered report — may be incomplete._\n\n' : ''}${report.text}`
    : undefined;
  const status = { id, state, runId };
  await publish(
    token,
    address,
    {
      ...status,
      ...(failure
        ? { update: failure }
        : prCompletion
          ? { update: prCompletion }
          : reportText
            ? { update: reportText }
            : {}),
    },
    digest(status),
    undefined,
    report ? { overflow: report.overflow, reportLink: true } : undefined,
  );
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
  state: z.object({ values: z.unknown() }).optional(),
  actions: z.tuple([
    z.object({
      // A screen's button adds its own name: lcars_answer:<name>.
      action_id: z
        .string()
        .regex(/^lcars_(?:status|open|answer(?::[\w-]{1,64})?)$/u),
      value: z.string().optional(),
    }),
  ]),
});
const submission = z.object({
  ...actor,
  type: z.literal('view_submission'),
  view: z.object({
    id: z.string(),
    callback_id: z.enum(['lcars_answer', 'lcars_manage']),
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
  action: z.string().optional(),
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
      : (p.view.callback_id === 'lcars_manage' ? controlMeta : metadata).parse(
          JSON.parse(p.view.private_metadata),
        );
  const { channel, root } = source;
  const policy = await resolveRoute(channel);
  if (
    !policy ||
    policy.app !== p.api_app_id ||
    policy.team !== p.team.id ||
    user !== source.user
  )
    denied();
  const context = slackContext();
  slackActor(user, policy, context);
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
  const reply = (
    questionId: string,
    values: FormValues,
    pressed: string | undefined,
    delivery: string,
  ) =>
    interact(
      interactionSchema.parse({
        ...input,
        op: 'slack-answer',
        runId,
        user,
        questionId,
        requestId: digest([user, delivery]),
        values,
        ...(pressed ? { action: pressed } : {}),
      }),
      { ...context, defer },
    );
  if (p.type === 'block_actions') {
    const button = p.actions[0];
    if (button.action_id === 'lcars_open') return;
    const answer = button.action_id.startsWith('lcars_answer');
    const pressed = button.action_id.split(':')[1];
    const open =
      answer &&
      form &&
      !view.answeredBy &&
      offersAction(form, pressed) &&
      button.value ===
        JSON.stringify([runId, form.requestId, ...(pressed ? [pressed] : [])])
        ? form
        : undefined;
    const raw = p.state?.values ?? {};
    const given = open ? slackValues(open, raw, pressed) : undefined;
    // The value names the run, question and button, so a repeated delivery is
    // the same answer.
    if (open && given && given.error === undefined && hasInputs(open, raw)) {
      await reply(open.requestId, given.values, pressed, button.value ?? '');
      return;
    }
    const modal = open
      ? slackModal(
          open,
          JSON.stringify({
            channel,
            root,
            user,
            runId,
            questionId: open.requestId,
            action: pressed,
          }),
          pressed,
          raw,
        )
      : !answer && button.value === view.id
        ? statusDialog(view, consoleUrl(), source)
        : slackNotice(view, consoleUrl(), answer);
    const result = await slackApi(token, 'views.open', {
      trigger_id: p.trigger_id,
      view: modal,
    });
    if (!result.ok) throw new Error('Slack declined the modal');
    return;
  }
  if (p.view.callback_id === 'lcars_manage') {
    if (!('state' in source)) denied();
    if (!matches(view, source))
      return {
        response_action: 'errors',
        errors: {
          operation: 'Work changed. Close this dialog and reopen Status.',
        },
      };
    const values = controlValues(view, p.view.state.values);
    if (!values)
      return {
        response_action: 'errors',
        errors: {
          operation:
            'Choose an available action. Include instructions to continue.',
        },
      };
    await enqueueSlackTask({
      op: 'slack-control',
      address: input,
      expected: source,
      ...values,
      requestId: digest([user, p.view.id]),
    });
    return { response_action: 'clear' };
  }
  if (
    !form ||
    !('questionId' in source) ||
    source.runId !== runId ||
    source.questionId !== form.requestId ||
    !offersAction(form, source.action)
  )
    denied();
  const parsed = slackValues(form, p.view.state.values, source.action);
  if (parsed.error !== undefined)
    return {
      response_action: 'errors',
      errors: { [parsed.error]: 'Check this value.' },
    };
  await reply(form.requestId, parsed.values, source.action, p.view.id);
  return { response_action: 'clear' };
}
