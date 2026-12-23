import { Suspense } from 'react';

import { DataWarnings } from '../console-header';

interface WorkReadError {
  code: string;
  message: string;
}

type WorkRead = { error: WorkReadError } | { stoppedOn?: WorkReadError };

/** The band's verdict on a Work API read: a failed or partial read is a
 * warning; no read (invalid filters) or a login without the Work grant says
 * nothing either way. */
export function workReadWarnings(read: WorkRead | undefined): {
  warnings: string[];
  sourcesChecked: boolean;
} {
  if (read === undefined) return { warnings: [], sourcesChecked: false };
  if ('error' in read) {
    return read.error.code === 'UNAUTHORIZED'
      ? { warnings: [], sourcesChecked: false }
      : {
          warnings: [`Work API unavailable: ${read.error.message}`],
          sourcesChecked: true,
        };
  }
  return {
    warnings: read.stoppedOn
      ? [`Work API stopped reading older work: ${read.stoppedOn.message}`]
      : [],
    sourcesChecked: true,
  };
}

async function WorkReadVerdict({
  read,
  onlyProblems,
}: {
  onlyProblems?: boolean;
  read: () => Promise<WorkRead | undefined>;
}) {
  const verdict = workReadWarnings(await read());
  if (onlyProblems && !verdict.warnings.length) return null;
  return <DataWarnings {...verdict} />;
}

/** The warnings band for a Work route, settled by the same request-cached
 * read its body renders; until then it claims nothing about the sources. */
export function WorkReadWarnings({
  read,
  onlyProblems,
}: {
  onlyProblems?: boolean;
  read: () => Promise<WorkRead | undefined>;
}) {
  return (
    <Suspense
      fallback={
        onlyProblems ? null : (
          <DataWarnings warnings={[]} sourcesChecked={false} />
        )
      }
    >
      <WorkReadVerdict read={read} onlyProblems={onlyProblems} />
    </Suspense>
  );
}
