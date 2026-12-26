import 'server-only';

import { required } from '@agent-lcars/util-server';
import { Firestore } from '@google-cloud/firestore';
import { z } from 'zod';

import { withinDeadline } from './within-deadline';

// Whether LCARS verifies merged pull requests by itself
// (docs/lifecycle-systems.md#automatic-evidence-after-merge).
const storedSetting = z.strictObject({
  enabled: z.boolean(),
  enabledSince: z.iso.datetime().nullable(),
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
  /** When it was last turned on again; null if it was never off. */
  enabledSince: string | null;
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
    ? {
        enabled: true,
        enabledSince: null,
        revision: 0,
        updatedAt: null,
        updatedBy: null,
      }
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

/** Whether a pull request merged at this time gets a new report. */
export async function verifiesMergeAt(at: string): Promise<boolean> {
  const { enabled, enabledSince } = await readMergeVerificationSetting();
  return (
    enabled && (!enabledSince || Date.parse(at) >= Date.parse(enabledSince))
  );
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
    const updatedAt = new Date().toISOString();
    const after = storedSetting.parse({
      enabled: edit.enabled,
      enabledSince:
        edit.enabled && !before.enabled ? updatedAt : before.enabledSince,
      revision: before.revision + 1,
      updatedAt,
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
