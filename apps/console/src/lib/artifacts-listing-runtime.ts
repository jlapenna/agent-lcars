import 'server-only';

import { agentEventSubscriptionStore } from './agent-event-store';
import type { ArtifactListingDeps } from './artifacts-listing';
import { outlineEventStore } from './outline-event-store';
import { sessionForResume } from './work-sessions';

export { listAllArtifacts, toArtifactListings } from './artifacts-listing';

export const artifactListingDeps: ArtifactListingDeps = {
  subscriptions: agentEventSubscriptionStore,
  outlineDocument: (documentId) => outlineEventStore.document(documentId),
  getSessionDoc: sessionForResume,
  now: () => new Date(),
};
