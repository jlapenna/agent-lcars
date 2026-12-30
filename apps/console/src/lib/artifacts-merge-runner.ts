import 'server-only';

import { logger } from '@agent-lcars/logging';
import {
  artifactRecordByteLength,
  MAX_ARTIFACT_RECORD_BYTES,
  planArtifactMerge,
  type StoredArtifact,
} from '@agent-lcars/work';
import { FieldPath, type Firestore } from '@google-cloud/firestore';

import { ARTIFACTS_COLLECTION } from './artifacts-store';

/** One-time merge to one record per artifact (docs/artifacts.md §12). */
export const ARTIFACT_MERGE_COLLECTION = 'artifact-merge';
export const ARTIFACT_MERGE_DOC = 'one-record';
export const ARTIFACT_MERGE_BATCH = 50;

export interface ArtifactMergeState {
  /** Last document ID read in this pass; empty at the start of one. */
  readonly cursor: string;
  readonly merged: number;
  /** URIs merged, failed and left as they are in this pass. */
  readonly passMerged: number;
  readonly passFailed: number;
  readonly unmerged: number;
  readonly done: boolean;
}

const START: ArtifactMergeState = {
  cursor: '',
  merged: 0,
  passMerged: 0,
  passFailed: 0,
  unmerged: 0,
  done: false,
};

type MergeOutcome = 'merged' | 'unchanged' | 'too-large';

async function mergeUri(
  firestore: Firestore,
  uri: string,
): Promise<MergeOutcome> {
  const collection = firestore.collection(ARTIFACTS_COLLECTION);
  // Read inside the transaction so a concurrent write is never lost.
  return firestore.runTransaction(async (tx) => {
    const current = await tx.get(collection.where('uri', '==', uri));
    const plan = planArtifactMerge(
      current.docs.map((doc) => ({
        id: doc.id,
        data: doc.data() as StoredArtifact['data'],
      })),
    );
    if (plan === undefined) return 'unchanged';
    if (artifactRecordByteLength(plan.write) > MAX_ARTIFACT_RECORD_BYTES) {
      return 'too-large';
    }
    tx.set(collection.doc(plan.write.id), plan.write);
    for (const id of plan.deleteIds) tx.delete(collection.doc(id));
    return 'merged';
  });
}

async function mergeBatch(
  firestore: Firestore,
  state: ArtifactMergeState,
): Promise<{ state: ArtifactMergeState; passEnded: boolean }> {
  const ordered = firestore
    .collection(ARTIFACTS_COLLECTION)
    .orderBy(FieldPath.documentId());
  const page = await (
    state.cursor === '' ? ordered : ordered.startAfter(state.cursor)
  )
    .limit(ARTIFACT_MERGE_BATCH)
    .get();

  let { merged, passMerged, passFailed, unmerged } = state;
  const outcomes = new Map<string, MergeOutcome | 'failed'>();
  for (const doc of page.docs) {
    const data = doc.data() as StoredArtifact['data'];
    if (data.usedBy !== undefined) continue;
    let outcome = outcomes.get(data.uri);
    if (outcome === undefined) {
      try {
        outcome = await mergeUri(firestore, data.uri);
      } catch (error) {
        logger.error(
          'agent-lcars: artifact merge failed for %s: %s',
          data.uri,
          String(error),
        );
        outcome = 'failed';
      }
      outcomes.set(data.uri, outcome);
      if (outcome === 'merged') {
        merged += 1;
        passMerged += 1;
      } else if (outcome === 'failed') {
        passFailed += 1;
      } else if (outcome === 'too-large') {
        logger.warn(
          'agent-lcars: artifact merge kept the old records of %s: the merged record is too large',
          data.uri,
        );
      }
    }
    if (outcome === 'too-large') unmerged += 1;
  }

  const next = {
    cursor: page.docs.at(-1)?.id ?? state.cursor,
    merged,
    passMerged,
    passFailed,
    unmerged,
    done: false,
  };
  if (page.docs.length === ARTIFACT_MERGE_BATCH) {
    return { state: next, passEnded: false };
  }
  // A clean pass finishes the merge; otherwise the next tick starts another.
  return {
    state:
      passMerged === 0 && passFailed === 0
        ? { ...next, done: true }
        : { ...START, merged },
    passEnded: true,
  };
}

/** Runs batches until the pass ends or `deadline` (epoch ms) is reached. It
 * never rejects: a failure is logged and the next tick resumes. */
export async function mergeLegacyArtifacts(
  firestore: Firestore,
  deadline: number,
): Promise<void> {
  try {
    const ref = firestore
      .collection(ARTIFACT_MERGE_COLLECTION)
      .doc(ARTIFACT_MERGE_DOC);
    const stored = (await ref.get()).data() as ArtifactMergeState | undefined;
    if (stored?.done) return;
    if (stored === undefined)
      logger.info('agent-lcars: artifact merge started');
    let state = stored ?? START;
    let passEnded = false;
    while (!passEnded && Date.now() < deadline) {
      ({ state, passEnded } = await mergeBatch(firestore, state));
      await ref.set(state);
      if (state.done) {
        logger.info(
          'agent-lcars: artifact merge completed: %d artifacts merged, %d old records left unmerged',
          state.merged,
          state.unmerged,
        );
      } else {
        logger.info(
          'agent-lcars: artifact merge progress: %d artifacts merged, at %s',
          state.merged,
          state.cursor || 'the start of another pass',
        );
      }
    }
  } catch (error) {
    logger.error('agent-lcars: artifact merge failed: %s', String(error));
  }
}
