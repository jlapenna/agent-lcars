import {
  ARCHIVE_REQUEST_SOURCE,
  type ArchiveRequest,
  archiveRequestSchema,
} from '@agent-lcars/work';

import type { DeliveryLog, InboundDelivery } from './delivery-agent';
import type { DeliveryOutcome } from './metrics';

export interface ArchiveRequestHandlerDeps {
  readonly host: string;
  /** Passes it to the archiver; false when none runs here. */
  readonly request: (request: ArchiveRequest) => boolean;
  readonly log: DeliveryLog;
  readonly now: () => number;
  /** Everything that is not an archive request. */
  readonly next: (message: InboundDelivery) => Promise<DeliveryOutcome>;
}

/** Takes the Console's requests to upload a session somebody opened. */
export function archiveRequestHandler(deps: ArchiveRequestHandlerDeps) {
  return async (message: InboundDelivery): Promise<DeliveryOutcome> => {
    if (message.attributes['source'] !== ARCHIVE_REQUEST_SOURCE)
      return deps.next(message);
    const request = parse(message.data);
    // Nothing is lost with it: the session is uploaded later anyway.
    await message.ack();
    if (request?.host !== deps.host) {
      deps.log({ level: 'warn', msg: 'archive request invalid' });
      return 'invalid';
    }
    const { sessionId } = request;
    if (Date.parse(request.expiresAt) <= deps.now()) return 'undeliverable';
    const taken = deps.request(request);
    deps.log({ level: 'info', msg: 'archive requested', sessionId, taken });
    return taken ? 'delivered' : 'undeliverable';
  };
}

function parse(data: Buffer): ArchiveRequest | undefined {
  try {
    return archiveRequestSchema.safeParse(JSON.parse(data.toString('utf8')))
      .data;
  } catch {
    return undefined;
  }
}
