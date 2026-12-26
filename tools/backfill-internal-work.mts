// Converts the internal work stored with the first marker (`true`) to its
// kind (libs/orchestrator/README.md, "Backfill the internal-work kind").
// Scans without writing unless --apply is given. Remove this tool with
// `legacyInternalKind` once a scan from the beginning finds no candidates.
import { parseArgs } from 'node:util';

import { FirestoreStore } from '../libs/orchestrator/src/firestore-store.ts';
import {
  legacyInternalKind,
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
// Candidates by kind, with `unclassified` for a `true` that matches none.
const kinds: Record<string, number> = {};
for (;;) {
  const page = await store.rewriteWork({
    apply: values.apply,
    cursor,
    rewrite: (work) => {
      const stored = storedWorkPayloadSchema.safeParse(work);
      if (!stored.success || stored.data.origin.internal !== true)
        return undefined;
      const kind = legacyInternalKind(stored.data);
      // An apply reads each candidate twice, so only a scan counts.
      if (!values.apply) {
        const key = kind ?? 'unclassified';
        kinds[key] = (kinds[key] ?? 0) + 1;
      }
      if (kind === undefined) return undefined;
      return { ...work, origin: { ...stored.data.origin, internal: kind } };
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
      ...(values.apply ? {} : { kinds }),
      nextCursor: cursor ?? null,
    }),
  );
  if (cursor === undefined) break;
}
