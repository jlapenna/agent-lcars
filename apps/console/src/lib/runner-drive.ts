import 'server-only';

import {
  type AgentPipeline,
  DISPATCH_PIPELINES,
  isDispatchPipeline,
} from '@agent-lcars/dispatch-contracts';
import { logger } from '@agent-lcars/logging';
import { required } from '@agent-lcars/util-server';
import { Firestore } from '@google-cloud/firestore';
import { z } from 'zod';

import { withinDeadline } from './within-deadline';

// Which runs use their harness's driver instead of the one-shot CLI
// (docs/lifecycle/provider-drive.md#rollout).
const DRIVE_SCOPES = ['off', 'except-reviews', 'all'] as const;
export type DriveScope = (typeof DRIVE_SCOPES)[number];

const scopes = z.partialRecord(
  z.enum(DISPATCH_PIPELINES as [AgentPipeline, ...AgentPipeline[]]),
  z.enum(DRIVE_SCOPES),
);
const storedSetting = z.strictObject({
  scopes,
  revision: z.number().int().positive(),
  updatedAt: z.iso.datetime(),
  updatedBy: z.string().min(1),
});
export const runnerDriveEdit = z.strictObject({
  scopes,
  revision: z.number().int().nonnegative(),
});

export interface RunnerDriveSetting {
  scopes: z.infer<typeof scopes>;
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
  return database.collection('console-settings').doc('runner-drive');
}

function decode(data: unknown): RunnerDriveSetting {
  return data === undefined
    ? {
        scopes: { claude: 'all' },
        revision: 0,
        updatedAt: null,
        updatedBy: null,
      }
    : storedSetting.parse(data);
}

/** Undefined when the setting cannot be read or is invalid. */
export async function readRunnerDriveSetting(): Promise<
  RunnerDriveSetting | undefined
> {
  try {
    const snapshot = await withinDeadline(
      document().get(),
      2000,
      'Runner driver setting read timed out',
    );
    return decode(snapshot.data());
  } catch (error) {
    logger.warn(
      'agent-lcars: runner driver setting unavailable; runs use the one-shot CLI:',
      error,
    );
    return undefined;
  }
}

export async function isRunDriven(
  pipeline: string,
  mode: string,
): Promise<boolean> {
  if (!isDispatchPipeline(pipeline)) return false;
  const scope = (await readRunnerDriveSetting())?.scopes[pipeline];
  return scope === 'all' || (scope === 'except-reviews' && mode !== 'review');
}

export async function writeRunnerDriveSetting(
  edit: z.infer<typeof runnerDriveEdit>,
  actor: string,
) {
  const ref = document();
  return ref.firestore.runTransaction(async (tx) => {
    const before = decode((await tx.get(ref)).data());
    if (before.revision !== edit.revision)
      return { kind: 'conflict' as const, setting: before };
    const after = storedSetting.parse({
      scopes: edit.scopes,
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
