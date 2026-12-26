import 'server-only';

import { required } from '@agent-lcars/util-server';
import { Firestore } from '@google-cloud/firestore';
import { z } from 'zod';

import { withinDeadline } from './within-deadline';

// Whether LCARS verifies merged pull requests by itself
// (docs/lifecycle-systems.md#automatic-evidence-after-merge).
const storedSetting = z.strictObject({
  enabled: z.boolean(),
  revision: z.number().int().positive(),
  updatedAt: z.iso.datetime(),
  updatedBy: z.string().min(1),
});
export const mergeVerificationEdit = z.strictObject({
  enabled: z.boolean(),
  revision: z.number().int().nonnegative(),
});

export interface MergeVerificationSetting {
  enabled: boolean;
  revision: number;
  updatedAt: string | null;
  updatedBy: string | null;
}

let database: Firestore | undefined;
function document() {
  database ??= new Firestore({
    projectId: required('PROJECT_ID'),
    databaseId: required('DISPATCH_FIRESTORE_DATABASE_ID'),
  });
  return database.collection('console-settings').doc('merge-verification');
}

function decode(data: unknown): MergeVerificationSetting {
  return data === undefined
    ? { enabled: true, revision: 0, updatedAt: null, updatedBy: null }
    : storedSetting.parse(data);
}

/** Throws when the setting cannot be read or is invalid, so a caller never
 * mistakes an unreadable setting for either choice. */
export async function readMergeVerificationSetting(): Promise<MergeVerificationSetting> {
  const snapshot = await withinDeadline(
    document().get(),
    2000,
    'Merge verification setting read timed out',
  );
  return decode(snapshot.data());
}

export async function writeMergeVerificationSetting(
  edit: z.infer<typeof mergeVerificationEdit>,
  actor: string,
) {
  const ref = document();
  return ref.firestore.runTransaction(async (tx) => {
    const before = decode((await tx.get(ref)).data());
    if (before.revision !== edit.revision)
      return { kind: 'conflict' as const, setting: before };
    const after = storedSetting.parse({
      enabled: edit.enabled,
      revision: before.revision + 1,
      updatedAt: new Date().toISOString(),
      updatedBy: actor,
    });
    tx.set(ref, after);
    tx.create(ref.collection('revisions').doc(String(after.revision)), {
      before,
      after,
    });
    return { kind: 'saved' as const, setting: after };
  });
}
