import * as os from 'node:os';

import { resolveGitRepo } from '../git-repo';
import { archiveHost } from './archive-host';
import { ARCHIVE_STATUS_MSG } from './archive-status';
import {
  ARCHIVE_PASS_MS,
  archiveStagingDirectory,
  SessionArchiver,
} from './archiver';
import { firestoreArchiveEntries } from './entry';
import {
  archiveExclusionsPath,
  checkExclusions,
  readArchiveExclusions,
} from './exclusions';
import { archiveBucketFiles } from './files';
import { loadHostSecrets } from './host-secrets';
import { ArchiveLedger, archiveLedgerPath } from './ledger';
import { ARCHIVE_START, uploadingAgents } from './rollout';
import { sessionSources } from './sources';

/** `lcars-hook-flush.cjs archive-sessions`: run by the events agent. Prints one
 * JSON line per event for it, until `signal` aborts. */
export async function runSessionArchiver(
  signal: AbortSignal,
  sleep: (ms: number) => Promise<void>,
): Promise<void> {
  const { env } = process;
  const home = os.homedir();
  const host = archiveHost(env, home);
  if (!host.writer) throw new Error('archive-not-configured');
  const print = (record: Record<string, unknown>) => {
    process.stdout.write(`${JSON.stringify(record)}\n`);
  };
  const archiver = new SessionArchiver({
    host: host.name,
    bucket: host.bucket,
    agents: uploadingAgents(host.name),
    sources: sessionSources(env, home),
    startedAfter: ARCHIVE_START,
    stagingDirectory: archiveStagingDirectory(home),
    ledger: new ArchiveLedger(archiveLedgerPath(home)),
    files: archiveBucketFiles({
      projectId: host.writer.projectId,
      keyFilename: host.uploadKeyFile,
      bucket: host.bucket,
    }),
    entries: firestoreArchiveEntries(host.writer),
    readExclusions: () => readArchiveExclusions(archiveExclusionsPath(home)),
    loadSecrets: () => loadHostSecrets(env, home),
    checkExclusions: (cwds, exclusions) =>
      checkExclusions(cwds, exclusions, home),
    resolveRepo: (cwd) => resolveGitRepo(cwd, host.repos),
    now: Date.now,
    log: print,
    signal,
  });
  while (!signal.aborted) {
    print({ msg: ARCHIVE_STATUS_MSG, ...(await archiver.pass()) });
    await sleep(ARCHIVE_PASS_MS);
  }
}
