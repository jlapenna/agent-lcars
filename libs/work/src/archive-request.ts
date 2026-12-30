import { z } from 'zod';

import { agentEventSessionIdSchema } from './agent-events';

/** Pub/Sub `source` attribute of a request that a host upload one session to
 * the session archive now, because somebody opened it
 * (apps/telemetry-watcher/README.md, "Session archive"). */
export const ARCHIVE_REQUEST_SOURCE = 'archive-request';
export const ARCHIVE_REQUEST_TTL_MS = 5 * 60_000;

export const archiveRequestSchema = z.strictObject({
  sessionId: agentEventSessionIdSchema,
  host: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/u),
  expiresAt: z.iso.datetime(),
});
export type ArchiveRequest = z.infer<typeof archiveRequestSchema>;
