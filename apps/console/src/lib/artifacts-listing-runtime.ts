import 'server-only';

import {
  getAgentTelemetryReaderFirestore,
  getSessionDocsByIds,
} from '@agent-lcars/telemetry/server';

import { agentEventSubscriptionStore } from './agent-event-store';
import type { ArtifactListingDeps } from './artifacts-listing';
import type { ArtifactsPageDeps } from './artifacts-page';
import { artifactStore } from './artifacts-store';
import { createOrchestratorRuntime } from './orchestrator-runtime';
import { outlineEventStore } from './outline-event-store';
import { sessionForResume } from './work-sessions';

export { toArtifactListings } from './artifacts-listing';

export const artifactListingDeps: ArtifactListingDeps = {
  subscriptions: agentEventSubscriptionStore,
  outlineDocument: (documentId) => outlineEventStore.document(documentId),
  getSessionDoc: sessionForResume,
  now: () => new Date(),
};

export const artifactsPageDeps: ArtifactsPageDeps = {
  ...artifactListingDeps,
  store: artifactStore,
  getSessionDocs: async (ids) =>
    getSessionDocsByIds(await getAgentTelemetryReaderFirestore(), ids),
  readTasks: (ids) => createOrchestratorRuntime().store.readTasks(ids),
};
