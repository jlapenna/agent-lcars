import {
  type AvailableTranscriptArchive,
  buildSessionWrite,
  isCanonicalSessionRepository,
  parseTranscriptArchive,
  SESSION_WRITTEN_AT_FIELD,
  sessionSpendForWrite,
  type SessionSummary,
  type TranscriptArchive,
} from '@agent-lcars/telemetry';
import {
  type DocumentSnapshot,
  FieldValue,
  Firestore,
} from '@google-cloud/firestore';

import type { HookWriterCredentials } from '../hook/hook-config';
import { hookEventPayload } from '../hook/hook-store';

/** Under Firestore's limit of 500 writes in one transaction. */
const MAX_LINKED_SUBAGENTS = 400;

export interface ArchivedSession {
  summary: SessionSummary;
  archive: AvailableTranscriptArchive;
  /** Claude Code subagents, whose own entries point at their files. */
  subagents: { sessionId: string; archive: AvailableTranscriptArchive }[];
}

export interface StoredArchive {
  /** What the session's entry says about its transcript. */
  archive?: TranscriptArchive;
  /** Subagents whose own transcripts were deleted. */
  deletedSubagents: string[];
}

export interface ArchiveEntries {
  read(
    sessionId: string,
    subagentIds: readonly string[],
  ): Promise<StoredArchive>;
  /** `deleted` when the transcript was deleted meanwhile; nothing is written.
   * Otherwise the subagents that were. */
  record(
    session: ArchivedSession,
  ): Promise<'deleted' | Pick<StoredArchive, 'deletedSubagents'>>;
}

export function firestoreArchiveEntries(
  writer: HookWriterCredentials,
  databaseId = process.env['AGENT_TELEMETRY_DATABASE_ID'] ?? '(default)',
): ArchiveEntries {
  const firestore = new Firestore({
    projectId: writer.projectId,
    databaseId,
    ...(writer.credentials && { credentials: writer.credentials }),
    ...(writer.emulatorHost && { host: writer.emulatorHost, ssl: false }),
  });
  const ref = (id: string) => firestore.collection('sessions').doc(id);
  const stored = (
    [entry, ...children]: DocumentSnapshot[],
    subagentIds: readonly string[],
  ): StoredArchive => {
    const archive = parseTranscriptArchive(entry?.get('transcriptArchive'));
    return {
      ...(archive && { archive }),
      deletedSubagents: subagentIds.filter(
        (_, index) =>
          parseTranscriptArchive(children[index]?.get('transcriptArchive'))
            ?.status === 'deleted',
      ),
    };
  };
  return {
    read: async (id, subagentIds) =>
      stored(await firestore.getAll(ref(id), ...subagentIds.map(ref)), [
        ...subagentIds,
      ]),
    record: ({ summary, archive, subagents }) =>
      firestore.runTransaction(async (transaction) => {
        const ids = subagents.map(({ sessionId }) => sessionId);
        const snapshots = await transaction.getAll(
          ref(summary.sessionId),
          ...ids.map(ref),
        );
        const [entry, ...children] = snapshots;
        const before = stored(snapshots, ids);
        if (!entry || before.archive?.status === 'deleted') return 'deleted';
        const data = entry.data();
        const written = {
          [SESSION_WRITTEN_AT_FIELD]: FieldValue.serverTimestamp(),
        };
        // Hooks stamp `observer` and runners `issue-agent`; both know more
        // about their session than its transcript does.
        if (data && (data['observer'] || data['source'] !== 'cli')) {
          transaction.update(entry.ref, {
            transcriptArchive: archive,
            ...written,
          });
        } else {
          const { repo, ...rest } = summary;
          const write = buildSessionWrite(
            {
              ...rest,
              ...(isCanonicalSessionRepository(repo) && { repo }),
            },
            'ended',
            { forceSource: 'cli', transcriptArchive: archive },
          );
          transaction.set(
            entry.ref,
            {
              ...hookEventPayload(write),
              spend: sessionSpendForWrite(write, data),
            },
            { merge: true },
          );
        }
        const linked = subagents
          .map((subagent, index) => ({ ...subagent, child: children[index] }))
          .filter(
            ({ sessionId, child }) =>
              child?.exists && !before.deletedSubagents.includes(sessionId),
          )
          .slice(0, MAX_LINKED_SUBAGENTS);
        for (const { sessionId, archive: transcriptArchive } of linked)
          transaction.update(ref(sessionId), { transcriptArchive, ...written });
        return { deletedSubagents: before.deletedSubagents };
      }),
  };
}
