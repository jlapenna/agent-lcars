import { Suspense } from 'react';

import { DataWarnings } from '../console-header';

interface WorkReadError {
  code: string;
  message: string;
}

type WorkRead = { error: WorkReadError } | { stoppedOn?: WorkReadError };

/** The band's warnings for a Work API read: a failed or partial read warns;
 * no read (invalid filters) or a login without the Work grant does not. */
export function workReadWarnings(read: WorkRead | undefined): string[] {
  if (read === undefined) return [];
  if ('error' in read) {
    return read.error.code === 'UNAUTHORIZED'
      ? []
      : [`Work API unavailable: ${read.error.message}`];
  }
  return read.stoppedOn
    ? [`Work API stopped reading older work: ${read.stoppedOn.message}`]
    : [];
}

type ReadWork = () => Promise<WorkRead | undefined>;

async function WorkReadVerdict({ read }: { read: ReadWork }) {
  return <DataWarnings warnings={workReadWarnings(await read())} />;
}

/** The warnings band for a Work route, settled by the same request-cached
 * read its body renders. */
export function WorkReadWarnings({ read }: { read: ReadWork }) {
  return (
    <Suspense fallback={null}>
      <WorkReadVerdict read={read} />
    </Suspense>
  );
}
