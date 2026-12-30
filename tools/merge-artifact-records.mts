/**
 * One-time, repeatable merge to one artifact record per URI
 * (docs/artifacts.md §12). Reports only, unless `--apply` is passed.
 */
import { parseArgs } from 'node:util';

import { Firestore } from '@google-cloud/firestore';

import {
  planArtifactMerge,
  type StoredArtifact,
} from '../libs/work/src/artifacts-merge';

const { values } = parseArgs({
  options: {
    project: { type: 'string' },
    database: { type: 'string' },
    apply: { type: 'boolean' },
  },
});
if (!values.project || !values.database) {
  console.error(
    'usage: merge-artifact-records.mts --project <id> --database <id> [--apply]',
  );
  process.exit(2);
}

const firestore = new Firestore({
  projectId: values.project,
  databaseId: values.database,
});
const collection = firestore.collection('artifacts');
const toStored = (doc: FirebaseFirestore.QueryDocumentSnapshot) => ({
  id: doc.id,
  data: doc.data() as StoredArtifact['data'],
});

const byUri = new Map<string, StoredArtifact[]>();
for (const doc of (await collection.get()).docs) {
  const record = toStored(doc);
  byUri.set(record.data.uri, [...(byUri.get(record.data.uri) ?? []), record]);
}

let changed = 0;
let removed = 0;
for (const [uri, records] of byUri) {
  // Re-read inside the transaction so a concurrent write is never lost.
  const plan = values.apply
    ? await firestore.runTransaction(async (tx) => {
        const current = await tx.get(collection.where('uri', '==', uri));
        const next = planArtifactMerge(current.docs.map(toStored));
        if (next) {
          tx.set(collection.doc(next.write.id), next.write);
          for (const id of next.deleteIds) tx.delete(collection.doc(id));
        }
        return next;
      })
    : planArtifactMerge(records);
  if (!plan) continue;
  changed += 1;
  removed += plan.deleteIds.length;
  console.log(
    `${uri}: write ${plan.write.id} (used by ${plan.write.usedBy.length}), delete ${plan.deleteIds.length}`,
  );
}
console.log(
  `${values.apply ? 'Merged' : 'Would merge'} ${changed} of ${byUri.size} artifacts, deleting ${removed} old records.`,
);
