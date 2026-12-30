import 'server-only';

import { agentEventSubscriptionStore } from './agent-event-store';
import type { ArtifactListingDeps } from './artifacts-listing';
import { outlineEventStore } from './outline-event-store';

export { listAllArtifacts, toArtifactListings } from './artifacts-listing';

export const artifactListingDeps: ArtifactListingDeps = {
  subscriptions: agentEventSubscriptionStore,
  outlineDocument: (documentId) => outlineEventStore.document(documentId),
  now: () => new Date(),
};
