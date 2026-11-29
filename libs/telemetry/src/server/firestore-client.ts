import { assertNotBrowser } from '@agent-lcars/util';
import {
  getFirestoreEmulatorHost,
  getProjectId,
  isEmulator,
} from '@agent-lcars/util-server';
import { Firestore } from '@google-cloud/firestore';
import { GoogleAuth } from 'google-auth-library';

assertNotBrowser();

// The database the session store lives in. In the deployed project this is the
// project's `(default)` Firestore database — the same one the app writes — which
// is what infra/terraform/main.tf scopes both grants to (its
// `telemetry-default-database` and `console-default-database-reader` conditions
// name `google_firestore_database.default.name`). No separate `agent-telemetry`
// database is provisioned.
export const AGENT_TELEMETRY_DATABASE_ID =
  process.env['AGENT_TELEMETRY_DATABASE_ID'] ?? '(default)';

let cachedFirestore: Firestore | Promise<Firestore> | undefined;

function buildFirestore(projectId: string): Firestore {
  return new Firestore({
    projectId,
    databaseId: AGENT_TELEMETRY_DATABASE_ID,
    auth: new GoogleAuth({ projectId }),
  });
}

/**
 * Read-only Firestore client for the session store, which shares the project's
 * `(default)` database with the app (see {@link AGENT_TELEMETRY_DATABASE_ID}). In
 * prod this runs as the console's own runtime identity
 * (firebase-app-hosting-compute), granted `roles/datastore.viewer` on that
 * database only (see infra/terraform/main.tf's `apphosting_firestore`) — no
 * impersonation or key file involved. Distinct from
 * `getAgentTelemetryWriterFirestore` in store.ts, which `upsertSession` uses and
 * this client cannot do.
 */
export function getAgentTelemetryReaderFirestore():
  Firestore | Promise<Firestore> {
  if (cachedFirestore) {
    return cachedFirestore;
  }

  const projectId = getProjectId();
  const emulatorHost = getFirestoreEmulatorHost();

  if (isEmulator() && emulatorHost) {
    cachedFirestore = new Firestore({
      projectId,
      databaseId: AGENT_TELEMETRY_DATABASE_ID,
      host: emulatorHost,
      ssl: false,
    });
    return cachedFirestore;
  }

  cachedFirestore = buildFirestore(projectId);
  return cachedFirestore;
}
