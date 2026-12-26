import 'server-only';

import {
  type AgentPipeline,
  DISPATCH_PIPELINES,
} from '@agent-lcars/dispatch-contracts';
import { logger } from '@agent-lcars/logging';
import { required } from '@agent-lcars/util-server';
import { Firestore } from '@google-cloud/firestore';
import { z } from 'zod';

import { withinDeadline } from './within-deadline';

// Coding agents whose runs an operator stopped starting
// (docs/lifecycle/provider-drive.md#turning-a-coding-agent-off).
const agent = z.enum(DISPATCH_PIPELINES as [AgentPipeline, ...AgentPipeline[]]);
const off = z.array(agent);
const storedSetting = z.strictObject({
  off,
  onSince: z.partialRecord(agent, z.iso.datetime()),
  revision: z.number().int().positive(),
  updatedAt: z.iso.datetime(),
  updatedBy: z.string().min(1),
});
export const agentDispatchEdit = z.strictObject({
  off,
  revision: z.number().int().nonnegative(),
});

export interface AgentDispatchSetting {
  off: AgentPipeline[];
  /** When each agent that was off was last turned on again. */
  onSince: Partial<Record<AgentPipeline, string>>;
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
  return database.collection('console-settings').doc('agent-dispatch');
}

function decode(data: unknown): AgentDispatchSetting {
  return data === undefined
    ? { off: [], onSince: {}, revision: 0, updatedAt: null, updatedBy: null }
    : storedSetting.parse(data);
}

/** Undefined when the setting cannot be read or is invalid. */
export async function readAgentDispatchSetting(): Promise<
  AgentDispatchSetting | undefined
> {
  try {
    const snapshot = await withinDeadline(
      document().get(),
      2000,
      'Coding agent setting read timed out',
    );
    return decode(snapshot.data());
  } catch (error) {
    logger.warn(
      'agent-lcars: coding agent setting unavailable; no runs start:',
      error,
    );
    return undefined;
  }
}

export async function writeAgentDispatchSetting(
  edit: z.infer<typeof agentDispatchEdit>,
  actor: string,
) {
  const ref = document();
  return ref.firestore.runTransaction(async (tx) => {
    const before = decode((await tx.get(ref)).data());
    if (before.revision !== edit.revision)
      return { kind: 'conflict' as const, setting: before };
    const updatedAt = new Date().toISOString();
    const after = storedSetting.parse({
      off: edit.off,
      onSince: {
        ...before.onSince,
        ...Object.fromEntries(
          before.off
            .filter((pipeline) => !edit.off.includes(pipeline))
            .map((pipeline) => [pipeline, updatedAt]),
        ),
      },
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
