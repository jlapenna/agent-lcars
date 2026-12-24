import { logger } from '@agent-lcars/logging';
import { required } from '@agent-lcars/util-server';
import { interactionSchema } from '@agent-lcars/work';
import { ORPCError } from '@orpc/server';

import { slackTaskTarget } from '@/lib/hosted-webhook-queue';
import { slackControlSchema } from '@/lib/slack-control';
import { slackCredentials } from '@/lib/slack-http';
import { processControl, processSlack } from '@/lib/slack-work';
import { googleIdTokenVerifier, rawBearerToken } from '@/lib/work-auth';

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
  try {
    const body: unknown = await request.json();
    const control = slackControlSchema.safeParse(body);
    if (control.success) {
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
    const credentials = await slackCredentials();
    if (!credentials) return respond(503);
    await processSlack(parsed.data, credentials.botToken);
    return respond(204);
  } catch (error) {
    // A reply may arrive before the root. Let the queue retry NOT_FOUND.
    if (
      error instanceof ORPCError &&
      ['BAD_REQUEST', 'CONFLICT', 'FORBIDDEN'].includes(error.code)
    ) {
      logger.warn('Slack task rejected', { code: error.code });
      return respond(204);
    }
    logger.warn('Slack task deferred');
    return respond(503);
  }
}
