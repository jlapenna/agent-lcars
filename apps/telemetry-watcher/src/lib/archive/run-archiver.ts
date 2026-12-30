import * as os from 'node:os';
import * as readline from 'node:readline';

import { resolveGitRepo } from '../git-repo';
import { archiveHost } from './archive-host';
import { ArchiveRequests } from './archive-requests';
import { ARCHIVE_STATUS_MSG } from './archive-status';
import {
  ARCHIVE_PASS_MS,
  ARCHIVE_RETRY_MS,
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
const PARENT_CHECK_MS = 10_000;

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
  const requests = new ArchiveRequests(Date.now);
  const input = readline.createInterface({ input: process.stdin });
  input.on('line', (line) => requests.add(line));
  let nextPassAt = 0;
  while (!signal.aborted) {
    const startedAt = Date.now();
    const asked = requests.due();
    if (asked.size === 0 && startedAt < nextPassAt) {
      // Short sleeps, so that a lost parent is noticed.
      await requests.wait(
        Math.min(nextPassAt - startedAt, PARENT_CHECK_MS),
        sleep,
      );
      continue;
    }
    const status = await archiver.pass(asked.size > 0 ? asked : undefined);
    print({ msg: ARCHIVE_STATUS_MSG, ...status });
    if (asked.size > 0) requests.tried(asked, startedAt, archiver.moved);
    else nextPassAt = Date.now() + ARCHIVE_PASS_MS;
    if (status.state === 'failed')
      nextPassAt = Math.min(nextPassAt, Date.now() + ARCHIVE_RETRY_MS);
  }
  input.close();
  // An open standard input would keep the process alive.
  process.stdin.destroy();
}
