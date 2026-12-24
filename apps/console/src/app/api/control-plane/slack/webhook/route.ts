import { logger } from '@agent-lcars/logging';
import { ORPCError } from '@orpc/server';
import { after } from 'next/server';
import { z } from 'zod';

import { readBoundedRequestBody } from '@/lib/bounded-request-body';
import { enqueueSlackTask } from '@/lib/hosted-webhook-queue';
import {
  signedBySlack,
  slackCredentials,
  slackSignature,
} from '@/lib/slack-http';
import { routedMessage, slackAction } from '@/lib/slack-work';

const challenge = z.object({
  type: z.literal('url_verification'),
  challenge: z.string().max(1024),
});
export async function POST(request: Request) {
  const respond = (status: number, body?: object) =>
    new Response(body ? JSON.stringify(body) : null, {
      status,
      headers: {
        'cache-control': 'no-store',
        'content-type': 'application/json',
      },
    });
  try {
    const signature = slackSignature(request.headers);
    if (!signature) return respond(401);
    const raw = await readBoundedRequestBody(request, 512 * 1024, 2000);
    if (!raw) return respond(413);
    const credentials = await slackCredentials();
    if (!credentials) return respond(503);
    if (!signedBySlack(raw, signature, credentials.signingSecret))
      return respond(401);
    const type = request.headers.get('content-type')?.split(';')[0]?.trim();
    if (type === 'application/x-www-form-urlencoded') {
      const payload = new URLSearchParams(raw.toString()).get('payload');
      if (!payload) return respond(400);
      const result = await slackAction(
        JSON.parse(payload),
        credentials.botToken,
        after,
      );
      return respond(200, result);
    }
    if (type !== 'application/json') return respond(415);
    const data: unknown = JSON.parse(raw.toString());
    const check = challenge.safeParse(data);
    if (check.success) return respond(200, { challenge: check.data.challenge });
    const input = await routedMessage(data, credentials.botToken);
    if (input) await enqueueSlackTask(input);
    return respond(200);
  } catch (error) {
    if (error instanceof SyntaxError || error instanceof z.ZodError)
      return respond(400);
    if (error instanceof ORPCError) {
      if (error.code === 'FORBIDDEN') return respond(403);
      if (error.code === 'BAD_REQUEST') return respond(400);
      if (error.code === 'NOT_FOUND' || error.code === 'CONFLICT')
        return respond(409);
    }
    logger.error('Slack webhook failed');
    return respond(503);
  }
}
