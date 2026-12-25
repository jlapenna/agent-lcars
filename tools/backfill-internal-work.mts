// Marks the internal work stored before `origin.internal` existed
// (libs/orchestrator/README.md, "Backfill the internal-work marker").
// Scans without writing unless --apply is given. Remove this tool with
// `isLegacyInternalWork` once a scan from the beginning finds no candidates.
import { parseArgs } from 'node:util';

import { FirestoreStore } from '../libs/orchestrator/src/firestore-store.ts';
import {
  isLegacyInternalWork,
  storedWorkPayloadSchema,
} from '../libs/work/src/spec.ts';

const { values } = parseArgs({
  options: {
    apply: { type: 'boolean', default: false },
    project: { type: 'string' },
    database: { type: 'string' },
    'start-after': { type: 'string' },
  },
});
if (!values.project || !values.database) {
  throw new Error(
    'Usage: pnpm exec tsx tools/backfill-internal-work.mts --project <project-id> --database <database-id> [--apply] [--start-after <cursor>]',
  );
}
const store = new FirestoreStore({
  projectId: values.project,
  databaseId: values.database,
});
let cursor = values['start-after'];
let scanned = 0;
let candidates = 0;
let rewritten = 0;
for (;;) {
  const page = await store.rewriteWork({
    apply: values.apply,
    cursor,
    rewrite: (work) => {
      const stored = storedWorkPayloadSchema.safeParse(work);
      if (
        !stored.success ||
        stored.data.origin.internal === true ||
        !isLegacyInternalWork(stored.data)
      )
        return undefined;
      return { ...work, origin: { ...stored.data.origin, internal: true } };
    },
  });
  scanned += page.scanned;
  candidates += page.candidates;
  rewritten += page.rewritten;
  cursor = page.nextCursor;
  console.log(
    JSON.stringify({
      mode: values.apply ? 'apply' : 'dry-run',
      scanned,
      candidates,
      rewritten,
      nextCursor: cursor ?? null,
    }),
  );
  if (cursor === undefined) break;
}
