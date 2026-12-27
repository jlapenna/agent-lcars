import 'server-only';

import { createHash } from 'node:crypto';

import { logger } from '@agent-lcars/logging';
import { required } from '@agent-lcars/util-server';
import {
  type Interaction,
  slackPolicySchema,
  storedWorkPayloadSchema,
  ulid,
  workSpecSchema,
} from '@agent-lcars/work';
import { Firestore } from '@google-cloud/firestore';
import { ORPCError } from '@orpc/server';

import { controlPlaneRepositories } from './deployment';
import { enqueueSlackTask } from './hosted-webhook-queue';
import { grantForPrincipal } from './work-grants';
import { conflict } from './work-interaction';
import { mintItem, type WorkContext } from './work-mint';
export const SLACK_PRINCIPAL = 'svc:lcars-slack-jlapenna';
let client: Firestore | undefined;
export function interactionDb() {
  return (client ??= new Firestore({
    projectId: required('PROJECT_ID'),
    databaseId: required('DISPATCH_FIRESTORE_DATABASE_ID'),
  }));
}
export function slackQuestionKey(runId: string, questionId: string) {
  return createHash('sha256')
    .update(JSON.stringify([runId, questionId]))
    .digest('hex');
}
export function denied(): never {
  throw new ORPCError('FORBIDDEN');
}
export function unboundSlackThread(): never {
  throw new ORPCError('NOT_FOUND', {
    message: 'Unbound Slack thread',
    data: { unboundSlackThread: true },
  });
}
export function isUnboundSlackThreadError(error: unknown): boolean {
  return (
    error instanceof ORPCError &&
    error.code === 'NOT_FOUND' &&
    typeof error.data === 'object' &&
    error.data !== null &&
    'unboundSlackThread' in error.data &&
    (error.data as { unboundSlackThread?: unknown }).unboundSlackThread === true
  );
}
export function installation() {
  const raw = process.env['AGENT_LCARS_SLACK_POLICY'];
  if (!raw) return undefined;
  return slackPolicySchema.parse(JSON.parse(raw));
}
export function slackPolicy(channel: string) {
  const policy = installation();
  if (!policy) return;

  const route = policy.routes.find((r) => r.channel === channel);
  return route ? { ...route, team: policy.team, app: policy.app } : undefined;
}
type Route = NonNullable<ReturnType<typeof slackPolicy>>;
export function discoverRoute(
  channel: string,
  name: string,
): Route | undefined {
  const config = installation();
  if (
    !config?.discovery ||
    slackPolicy(channel) ||
    !/^C[A-Z0-9]+$/u.test(channel)
  )
    return;
  const { owner, users, pipeline } = config.discovery;
  const matches = controlPlaneRepositories().filter(
    (r) => r.toLowerCase() === owner.toLowerCase() + '/' + name,
  );
  const repo = matches[0];
  if (
    !repo ||
    matches.length !== 1 ||
    config.routes.some((r) => r.repo.toLowerCase() === repo.toLowerCase())
  )
    return;
  return { team: config.team, app: config.app, channel, repo, users, pipeline };
}

export async function resolveRoute(channel: string) {
  const route = slackPolicy(channel);
  const config = installation();
  if (route || !config?.discovery || !/^C[A-Z0-9]+$/u.test(channel))
    return route;
  const doc = await interactionDb()
    .collection('slack-channels')
    .doc([config.team, config.app, channel].join('.'))
    .get();
  const repo = doc.get('repo');
  if (typeof repo !== 'string') return;
  const found = discoverRoute(channel, repo.split('/')[1]?.toLowerCase() ?? '');
  return found?.repo === repo ? found : undefined;
}

export async function enrollRoute(config: Route) {
  const { team, app, repo, channel } = config;
  const db = interactionDb();
  const ref = db
    .collection('slack-channels')
    .doc([team, app, channel].join('.'));
  const reverse = db
    .collection('slack-repositories')
    .doc([team, app, encodeURIComponent(repo.toLowerCase())].join('.'));
  await db.runTransaction(async (tx) => {
    const [byChannel, byRepo] = await tx.getAll(ref, reverse);
    if (byChannel.exists || byRepo.exists) {
      if (byChannel.get('repo') !== repo || byRepo.get('channel') !== channel)
        denied();
      return;
    }
    tx.create(ref, { repo });
    tx.create(reverse, { channel });
  });
}
export function slackActor(user: string, policy: Route, context: WorkContext) {
  const who = policy?.users[user];
  if (!policy || typeof who !== 'string') denied();
  const grant = grantForPrincipal(who, context.grants());
  if (
    !grant?.scopes.includes('work.operator') ||
    !grant.pipelines.includes(policy.pipeline)
  )
    denied();
  return who;
}
type SlackInput = Extract<Interaction, { app: string }>;
export async function bindSlack(input: SlackInput, context: WorkContext) {
  const svc = context.principal;
  const config = await resolveRoute(input.channel);
  if (
    !config ||
    svc?.via !== 'slack' ||
    svc.principal !== SLACK_PRINCIPAL ||
    !svc.scopes.has('slack.interact') ||
    svc.channel !== 'slack' ||
    !svc.pipelines.includes(config.pipeline) ||
    input.app !== config.app ||
    input.repo !== config.repo ||
    input.team !== config.team ||
    input.channel !== config.channel
  )
    denied();
  const actor =
    'user' in input ? slackActor(input.user, config, context) : svc.principal;
  const thread = [input.team, input.channel, input.root].join('/');
  const key = createHash('sha256')
    .update(input.app + '/' + thread)
    .digest('hex');
  const db = interactionDb();
  const ref = db.collection('slack-threads').doc(key);
  const id = await db.runTransaction(async (tx) => {
    const prior = await tx.get(ref);
    if (prior.exists) {
      if (
        prior.get('repo') !== config.repo ||
        prior.get('thread') !== thread ||
        prior.get('app') !== config.app
      )
        denied();
      return String(prior.get('id'));
    }
    if (input.op !== 'slack-root') unboundSlackThread();
    const reserved = ulid();
    tx.create(ref, {
      id: reserved,
      actor,
      thread,
      app: input.app,
      repo: config.repo,
    });
    return reserved;
  });
  if (input.op === 'slack-root') {
    const parsed = workSpecSchema.safeParse({
      target: { repo: config.repo },
      pipeline: config.pipeline,
      title: input.text.slice(0, 200),
      description: input.text,
    });
    if (!parsed.success) throw new ORPCError('BAD_REQUEST');
    const outcome = await mintItem(context, {
      id,
      spec: parsed.data,
      grantsPrincipal: svc,
      origin: { principal: svc.principal, channel: 'slack', thread },
    });
    if (outcome.kind === 'forbidden') denied();
    if (outcome.kind === 'conflict') conflict();
  }
  return { id, actor, thread, config, ref };
}

export async function notifySlack(thread: string) {
  const [team, channel, root] = thread.split('/');
  const config = await resolveRoute(channel ?? '');
  if (!config) denied();
  if (team !== config.team || channel !== config.channel || !root) denied();
  await enqueueSlackTask({
    op: 'slack-view',
    app: config.app,
    team,
    channel,
    root,
    repo: config.repo,
  });
}

/** A claim, reopening or parked cancellation has no terminal run outbox entry. */
export async function refreshSlackWork(work: unknown) {
  const origin = storedWorkPayloadSchema.safeParse(work).data?.origin;
  if (
    origin?.channel === 'slack' &&
    origin.principal === SLACK_PRINCIPAL &&
    origin.thread
  )
    await notifySlack(origin.thread).catch(() =>
      logger.warn('Unable to refresh Slack Work status'),
    );
}
