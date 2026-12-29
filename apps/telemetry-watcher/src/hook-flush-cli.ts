import * as os from 'node:os';
import * as path from 'node:path';

import { markDeletedWith } from './lib/archive/mark-deleted';
import {
  CLI_ARCHIVE_USAGE,
  defaultCliArchiveDependencies,
  executeCliArchiveCommand,
} from './lib/cli-archive-command';
import { transcriptChanges } from './lib/cli-transcript-follow';
import { listRecentHookSessions } from './lib/events/session-reporter';
import { defaultFlushDependencies, runFlush } from './lib/hook/flush-command';
import { loadHookClientConfig } from './lib/hook/hook-config';
import { readHookSessionState, readSessionScope } from './lib/hook/hook-state';
import { SESSION_STATE_DIRECTORY } from './lib/session-title-paths';
import {
  runTranscriptSharer,
  type SharerLogEntry,
  STANDING_UPLOAD_COOLDOWN_MS,
  TranscriptSharer,
} from './lib/transcript-sharer';
import {
  readTranscriptSharingConsent,
  transcriptSharingPath,
} from './lib/transcript-sharing-consent';

const PARENT_CHECK_MS = 10_000;

/** Runs until asked to stop, or until its parent is gone: a child must not go
 * on under nobody. */
function childLifetime() {
  const parent = process.ppid;
  const abort = new AbortController();
  const stop = () => abort.abort();
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  const { signal } = abort;
  const pause = (ms: number) =>
    new Promise<void>((resolve) => {
      if (process.ppid !== parent) abort.abort();
      if (signal.aborted) return resolve();
      const timer = setTimeout(done, ms);
      function done() {
        clearTimeout(timer);
        signal.removeEventListener('abort', done);
        resolve();
      }
      signal.addEventListener('abort', done);
    });
  return { signal, sleep: pause };
}

/** `lcars-hook-flush.cjs share`: run by the events agent while the operator's
 * standing consent is in force. Prints one JSON line per event for it. */
async function share(): Promise<void> {
  const home = os.homedir();
  const consentFile = transcriptSharingPath(home);
  const stateDirectory = path.join(home, SESSION_STATE_DIRECTORY);
  const { signal, sleep } = childLifetime();
  const sharer = new TranscriptSharer({
    readConsent: () => readTranscriptSharingConsent(consentFile),
    allowlist: () => loadHookClientConfig({ homeDirectory: home }).repos,
    listSessions: () => listRecentHookSessions(stateDirectory, Date.now()),
    readSession: (id) => readHookSessionState(stateDirectory, id),
    sessionScope: (id) => readSessionScope(stateDirectory, id),
    archive: defaultCliArchiveDependencies(),
    run: executeCliArchiveCommand,
    changes: (file, signal) =>
      transcriptChanges(file, {
        signal,
        cooldownMs: STANDING_UPLOAD_COOLDOWN_MS,
      }),
    now: Date.now,
    log: (entry: SharerLogEntry) => {
      process.stdout.write(`${JSON.stringify(entry)}\n`);
    },
  });
  await runTranscriptSharer({
    sharer,
    signal,
    sleep,
  });
}

// `lcars-hook-flush.cjs`: spawned by `lcars hook <runtime>` and `lcars hook
// flush`. Never fails its caller; outcomes are recorded in hook.log.
void (async () => {
  if (process.argv[2] === 'archive-sessions') {
    try {
      // eslint-disable-next-line no-restricted-syntax -- loaded on demand: a hook flush must not evaluate the archiver.
      const { runSessionArchiver } = await import('./lib/archive/run-archiver');
      const { signal, sleep } = childLifetime();
      await runSessionArchiver(signal, async (ms) => {
        // Short sleeps, so that a lost parent is noticed.
        for (
          let left = ms;
          left > 0 && !signal.aborted;
          left -= PARENT_CHECK_MS
        )
          await sleep(Math.min(left, PARENT_CHECK_MS));
      });
      process.exitCode = 0;
    } catch {
      process.stderr.write('Session archiver unavailable.\n');
      process.exitCode = 1;
    }
    return;
  }
  if (process.argv[2] === 'mark-deleted') {
    try {
      const { writer } = loadHookClientConfig({ homeDirectory: os.homedir() });
      const sessionId = process.argv[3];
      if (!writer || !sessionId) throw new Error('no telemetry key');
      const result = await markDeletedWith(writer, sessionId);
      process.stdout.write(`${JSON.stringify(result)}\n`);
      process.exitCode = 0;
    } catch {
      process.exitCode = 1;
    }
    return;
  }
  if (process.argv[2] === 'share') {
    try {
      await share();
      process.exitCode = 0;
    } catch {
      process.stderr.write(
        'Transcript sharing unavailable; configure the existing telemetry writer.\n',
      );
      process.exitCode = 1;
    }
    return;
  }
  if (process.argv[2] === 'archive') {
    if (process.argv.length === 3 || process.argv[3] === '--help') {
      process.stderr.write(`${CLI_ARCHIVE_USAGE}\n`);
      return;
    }
    try {
      const result = await executeCliArchiveCommand(
        process.argv.slice(3),
        defaultCliArchiveDependencies(),
      );
      process.stderr.write(`${result.message}\n`);
      process.exitCode = result.ok ? 0 : 1;
    } catch {
      process.stderr.write(
        'CLI archive unavailable; configure the existing telemetry writer.\n',
      );
      process.exitCode = 1;
    }
    return;
  }
  try {
    await runFlush(defaultFlushDependencies());
  } catch {
    // runFlush already logs; nothing useful to add here.
  }
  process.exitCode = 0;
})();
