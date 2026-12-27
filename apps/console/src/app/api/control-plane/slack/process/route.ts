import { logger } from '@agent-lcars/logging';
import { required } from '@agent-lcars/util-server';
import { interactionSchema } from '@agent-lcars/work';
import { ORPCError } from '@orpc/server';

import { slackTaskTarget } from '@/lib/hosted-webhook-queue';
import { slackControlSchema } from '@/lib/slack-control';
import { slackCredentials } from '@/lib/slack-http';
import { processControl, processSlack } from '@/lib/slack-work';
import { googleIdTokenVerifier, rawBearerToken } from '@/lib/work-auth';
import { isUnboundSlackThreadError } from '@/lib/work-slack';

// dispatch-webhooks retries queued tasks for up to 24h (infra/terraform/main.tf)
// after Slack's ~1h webhook delivery window; never drop a reply inside that bound.
const SLACK_ROOT_MAX_RETRY_AGE_MS = (24 * 60 * 60 + 60 * 60) * 1000;

function mayAwaitRootAdmission(
  op: string | undefined,
  root: string | undefined,
  nowMs = Date.now(),
): boolean {
  if (op !== 'slack-reply' || !root) return false;
  const rootMs = Number(root) * 1000;
  return (
    Number.isFinite(rootMs) &&
    nowMs >= rootMs - 5_000 &&
    nowMs - rootMs < SLACK_ROOT_MAX_RETRY_AGE_MS
  );
}

export async function POST(request: Request) {
  const respond = (status: number) =>
    new Response(null, { status, headers: { 'cache-control': 'no-store' } });
  const bearer = rawBearerToken(request);
  if (!bearer) return respond(401);
  try {
    const id = await googleIdTokenVerifier(slackTaskTarget())(bearer);
    if (
      !id.emailVerified ||
      id.email !== required('AGENT_LCARS_WEBHOOK_TASK_SERVICE_ACCOUNT')
    )
      return respond(401);
  } catch {
    return respond(401);
  }
  let taskOp: string | undefined;
  let taskRoot: string | undefined;
  try {
    const body: unknown = await request.json();
    const control = slackControlSchema.safeParse(body);
    if (control.success) {
      taskOp = control.data.op;
      taskRoot = control.data.address.root;
      const credentials = await slackCredentials();
      if (!credentials) return respond(503);
      await processControl(control.data, credentials.botToken);
      return respond(204);
    }
    const parsed = interactionSchema.safeParse(body);
    if (
      !parsed.success ||
      !['slack-view', 'slack-root', 'slack-reply'].includes(parsed.data.op) ||
      !('app' in parsed.data)
    )
      return respond(400);
    taskOp = parsed.data.op;
    taskRoot = parsed.data.root;
    const credentials = await slackCredentials();
    if (!credentials) return respond(503);
    await processSlack(parsed.data, credentials.botToken);
    return respond(204);
  } catch (error) {
    // Settle NOT_FOUND only when the thread itself has no root binding and no
    // queued slack-root can still be retrying; a bound thread whose task mint
    // failed transiently keeps returning 503 until the task exists.
    if (
      error instanceof ORPCError &&
      (['BAD_REQUEST', 'CONFLICT', 'FORBIDDEN'].includes(error.code) ||
        (isUnboundSlackThreadError(error) &&
          !mayAwaitRootAdmission(taskOp, taskRoot)))
    ) {
      logger.warn('Slack task rejected', { code: error.code });
      return respond(204);
    }
    logger.warn('Slack task deferred');
    return respond(503);
  }
}
