import { logger } from '@agent-lcars/logging';
import { sessionArchiveBucketName } from '@agent-lcars/telemetry';
import { required } from '@agent-lcars/util-server';
import { z } from 'zod';

import { BigQueryError } from '@/lib/bigquery';
import { indexArchivedObject } from '@/lib/transcript-index';
import { googleIdTokenVerifier } from '@/lib/work-auth';

const record = (level: 'info' | 'error', fields: Record<string, unknown>) =>
  logger.structured(
    level,
    'LCARS transcript index delivery',
    { component: 'lcars-transcript-index', ...fields },
    { enrich: false },
  );

const pushSchema = z.object({
  message: z.object({
    attributes: z.object({
      eventType: z.string(),
      bucketId: z.string(),
      objectId: z.string().min(1),
      objectGeneration: z.string().min(1),
      overwrittenByGeneration: z.string().optional(),
    }),
    data: z.string(),
  }),
});
const objectSchema = z.object({
  customTime: z.string().optional(),
  updated: z.string(),
});

const respond = (outcome: string, status: number) =>
  Response.json(
    { outcome },
    { status, headers: { 'Cache-Control': 'no-store' } },
  );

/** One file at a time in each instance: a transcript can be 128 MB. */
let isBusy = false;

/** Receives Cloud Storage's announcement of each file archived or deleted, through a
 * Pub/Sub push subscription (docs/transcript-search.md). Any answer but 2xx is
 * delivered again. */
export async function POST(request: Request): Promise<Response> {
  const audience = `${required('AUTH_URL').replace(/\/$/u, '')}/api/control-plane/transcript-index`;
  const bearer = request.headers
    .get('authorization')
    ?.match(/^Bearer (.+)$/u)?.[1];
  try {
    if (!bearer) return respond('unauthorized', 401);
    const identity = await googleIdTokenVerifier(audience)(bearer);
    if (
      !identity.emailVerified ||
      identity.email !==
        `transcript-index-push@${required('PROJECT_ID')}.iam.gserviceaccount.com`
    )
      return respond('unauthorized', 401);
  } catch {
    return respond('unauthorized', 401);
  }

  let attributes: z.infer<typeof pushSchema>['message']['attributes'];
  let object: z.infer<typeof objectSchema>;
  try {
    const { message } = pushSchema.parse(await request.json());
    attributes = message.attributes;
    object = objectSchema.parse(
      JSON.parse(Buffer.from(message.data, 'base64').toString('utf8')),
    );
  } catch {
    // The same bytes would fail the same way again.
    record('error', { outcome: 'invalid' });
    return respond('invalid', 200);
  }
  if (
    !['OBJECT_FINALIZE', 'OBJECT_DELETE'].includes(attributes.eventType) ||
    // The file that replaced it is announced as well.
    attributes.overwrittenByGeneration !== undefined ||
    attributes.bucketId !== sessionArchiveBucketName(required('PROJECT_ID'))
  )
    return respond('ignored', 200);

  if (isBusy) return respond('busy', 429);
  isBusy = true;
  const startedAt = Date.now();
  try {
    const result = await indexArchivedObject({
      name: attributes.objectId,
      uri: `gs://${attributes.bucketId}/${attributes.objectId}`,
      generation: attributes.objectGeneration,
      time: new Date(object.customTime ?? object.updated),
    });
    if (result.outcome !== 'ignored')
      record('info', { ...result, durationMs: Date.now() - startedAt });
    return respond(result.outcome, result.outcome === 'busy' ? 429 : 200);
  } catch (error) {
    record('error', {
      outcome: 'failed',
      durationMs: Date.now() - startedAt,
      // Only these messages are known to hold no file name or text.
      error:
        error instanceof BigQueryError
          ? error.reason
          : error instanceof Error
            ? error.name
            : 'unknown',
    });
    return respond('failed', 503);
  } finally {
    isBusy = false;
  }
}
