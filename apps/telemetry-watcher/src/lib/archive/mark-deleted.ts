import { parseTranscriptArchive } from '@agent-lcars/telemetry';
import {
  type DocumentSnapshot,
  FieldPath,
  FieldValue,
  Firestore,
} from '@google-cloud/firestore';

import type { HookWriterCredentials } from '../hook/hook-config';

const DELETED = { status: 'deleted' } as const;
/** Under Firestore's limit of 500 writes in one batch. */
const BATCH = 400;

export interface MarkResult {
  /** `unknown`: no such session. `not_archived`: a runner transcript from before
   * the session archive, left as it is. */
  outcome: 'marked' | 'unknown' | 'not_archived';
  /** A copy made by `lcars session share`, which this does not remove. */
  sharedCopy?: boolean;
  /** Sessions this one started that have IDs of their own, as Codex's do. They
   * are separate sessions and keep their transcripts. */
  children?: string[];
  /** Claude Code subagents whose runner transcripts are from before the session
   * archive. Their entries are left as they are. */
  notArchived?: string[];
}

const isRunner = (entry: DocumentSnapshot) =>
  entry.get('source') === 'issue-agent';

/** A runner transcript from before the session archive. Its entry is the only
 * record of where it is. */
const isLegacy = (entry: DocumentSnapshot) =>
  isRunner(entry) &&
  !!entry.get('transcriptGcsUri') &&
  !parseTranscriptArchive(entry.get('transcriptArchive'));

/** Marks a session's transcript, and those of its Claude Code subagents, as
 * deleted, so
 * that no host or runner uploads them again. */
export async function markTranscriptDeleted(
  firestore: Firestore,
  sessionId: string,
): Promise<MarkResult> {
  const sessions = firestore.collection('sessions');
  const changes = (runner: boolean) => ({
    transcriptArchive: DELETED,
    // A runner's entry cannot be read with only some of these.
    ...(runner && {
      transcriptGcsUri: FieldValue.delete(),
      resumeGcsUri: FieldValue.delete(),
      renderable: FieldValue.delete(),
    }),
  });
  const result = await firestore.runTransaction(
    async (transaction): Promise<MarkResult> => {
      const entry = await transaction.get(sessions.doc(sessionId));
      if (!entry.exists) return { outcome: 'unknown' };
      if (isLegacy(entry)) return { outcome: 'not_archived' };
      const runner = isRunner(entry);
      transaction.update(entry.ref, changes(runner));
      return {
        outcome: 'marked',
        sharedCopy: !runner && !!entry.get('transcriptGcsUri'),
      };
    },
  );
  if (result.outcome !== 'marked') return result;
  const prefix = `${sessionId}--subagent--`;
  const { docs } = await sessions
    .where(FieldPath.documentId(), '>=', prefix)
    .where(FieldPath.documentId(), '<', `${prefix}\uf8ff`)
    .select('source', 'transcriptGcsUri', 'transcriptArchive')
    .get();
  const marked = docs.filter((child) => !isLegacy(child));
  const notArchived = docs.filter(isLegacy).map((child) => child.id);
  for (let start = 0; start < marked.length; start += BATCH) {
    const batch = firestore.batch();
    for (const child of marked.slice(start, start + BATCH))
      batch.update(child.ref, changes(isRunner(child)));
    await batch.commit();
  }
  const linked = await sessions
    .where('parentSessionId', '==', sessionId)
    .select('transcriptArchive')
    .get();
  const children = linked.docs
    .filter(
      (child) =>
        !child.id.startsWith(prefix) &&
        parseTranscriptArchive(child.get('transcriptArchive'))?.status !==
          'deleted',
    )
    .map((child) => child.id);
  return {
    ...result,
    ...(children.length > 0 && { children }),
    ...(notArchived.length > 0 && { notArchived }),
  };
}

export function markDeletedWith(
  writer: HookWriterCredentials,
  sessionId: string,
): Promise<MarkResult> {
  return markTranscriptDeleted(
    new Firestore({
      projectId: writer.projectId,
      databaseId: process.env['AGENT_TELEMETRY_DATABASE_ID'] ?? '(default)',
      ...(writer.credentials && { credentials: writer.credentials }),
      ...(writer.emulatorHost && { host: writer.emulatorHost, ssl: false }),
    }),
    sessionId,
  );
}
