import 'server-only';

import { createHash } from 'node:crypto';

import { required } from '@agent-lcars/util-server';
import {
  type Interaction,
  slackPolicySchema,
  ulid,
  workSpecSchema,
} from '@agent-lcars/work';
import { Firestore } from '@google-cloud/firestore';
import { PubSub } from '@google-cloud/pubsub';
import { ORPCError } from '@orpc/server';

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
export function denied(): never {
  throw new ORPCError('FORBIDDEN');
}
export function slackPolicy(channel: string) {
  const raw = process.env['AGENT_LCARS_SLACK_POLICY'];
  if (!raw) return undefined;
  const policy = slackPolicySchema.parse(JSON.parse(raw));
  const route = policy.routes.find((r) => r.channel === channel);
  return route ? { ...route, team: policy.team, app: policy.app } : undefined;
}
export function slackActor(
  user: string,
  channel: string,
  context: WorkContext,
) {
  const policy = slackPolicy(channel);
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
  const config = slackPolicy(input.channel);
  if (
    !config ||
    svc?.via !== 'google' ||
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
    'user' in input
      ? slackActor(input.user, input.channel, context)
      : svc.principal;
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
    if (input.op !== 'slack-root') throw new ORPCError('NOT_FOUND');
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
let publisher: PubSub | undefined;
export async function notifySlack(thread: string) {
  const [team, channel, root] = thread.split('/');
  const config = slackPolicy(channel ?? '');
  if (!config) denied();
  if (team !== config.team || channel !== config.channel || !root) denied();
  publisher ??= new PubSub({ projectId: required('PROJECT_ID') });
  await publisher
    .topic(required('AGENT_LCARS_SLACK_TOPIC'))
    .publishMessage({
      json: { app: config.app, team, channel, root, repo: config.repo },
    });
}
