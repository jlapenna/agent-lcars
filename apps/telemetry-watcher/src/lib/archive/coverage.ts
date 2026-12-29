import * as fs from 'node:fs';
import { parseArgs } from 'node:util';

import type { SessionAgent } from '@agent-lcars/telemetry';

import { archiveHost } from './archive-host';
import {
  archiveExclusionsPath,
  checkExclusions,
  readArchiveExclusions,
} from './exclusions';
import { ArchiveLedger, archiveLedgerPath } from './ledger';
import { readSession, StartedTooEarly } from './read-session';
import { ARCHIVE_START, uploadingAgents } from './rollout';
import { SessionGap } from './session-gap';
import type { SourceSession } from './source-session';
import { sessionSources } from './sources';

export const SESSION_COVERAGE_USAGE =
  'usage: lcars session coverage [--since <date>]';

export interface CoverageDeps {
  readonly env: NodeJS.ProcessEnv;
  readonly home: string;
  readonly now: () => number;
  readonly out: (line: string) => void;
  readonly err: (line: string) => void;
  readonly uploading?: (host: string) => readonly SessionAgent[];
}

const hours = (ms: number) => `${Math.floor(ms / (60 * 60 * 1000))} h`;

/** `lcars session coverage`: reads this host's sessions and uploads nothing. */
export async function executeCoverageCommand(
  args: readonly string[],
  deps: CoverageDeps,
): Promise<number> {
  let since: string | undefined;
  try {
    since = parseArgs({
      args: [...args],
      options: { since: { type: 'string' } },
    }).values.since;
  } catch {
    deps.err(SESSION_COVERAGE_USAGE);
    return 2;
  }
  const dryRunStart = since === undefined ? ARCHIVE_START : new Date(since);
  if (!Number.isFinite(dryRunStart.getTime())) {
    deps.err(SESSION_COVERAGE_USAGE);
    return 2;
  }
  const { env, home, out } = deps;
  let exclusions;
  try {
    exclusions = readArchiveExclusions(archiveExclusionsPath(home));
  } catch (error) {
    deps.err(`${(error as Error).message}; nothing is uploaded.`);
    return 1;
  }
  const host = archiveHost(env, home);
  const uploading = (deps.uploading ?? uploadingAgents)(host.name);
  const ledger = new ArchiveLedger(archiveLedgerPath(home));
  const now = deps.now();

  for (const source of sessionSources(env, home)) {
    const enabled = uploading.includes(source.agent);
    const start = enabled ? ARCHIVE_START : dryRunStart;
    const counts = new Map<string, number>();
    const lines: string[] = [];
    const add = (session: SourceSession, state: string, detail = '') => {
      counts.set(state, (counts.get(state) ?? 0) + 1);
      if (state !== 'archived')
        lines.push(`  ${session.sessionId}  ${state}${detail}`);
    };
    let sessions: SourceSession[];
    try {
      sessions = source.list();
    } catch (error) {
      deps.err(
        `${source.agent}: cannot be read (${(error as NodeJS.ErrnoException).code ?? 'error'})`,
      );
      continue;
    }
    for (const session of sessions) {
      if (session.changedAt < start.getTime()) continue;
      if (enabled) {
        const standing = ledger.look(session, JSON.stringify(exclusions), now);
        if (standing.state === 'uploaded') add(session, 'archived');
        else if (standing.state === 'gap') add(session, standing.reason);
        else if (standing.state === 'due' || standing.state === 'waiting')
          add(
            session,
            standing.state,
            `, changed ${hours(now - standing.since)} ago`,
          );
        continue;
      }
      try {
        const { cwds } = await readSession(session, {
          redact: (contents) => Buffer.from(contents),
          redactDatabase: () => undefined,
          startedAfter: start,
        });
        const verdict = await checkExclusions(cwds, exclusions, home);
        add(session, verdict === 'allowed' ? 'would upload' : verdict);
      } catch (error) {
        if (error instanceof SessionGap) add(session, error.reason);
        else if (
          !(error instanceof StartedTooEarly) &&
          fs.existsSync(session.main.path)
        )
          throw error;
      }
    }
    const summary = [...counts].map(([state, n]) => `${n} ${state}`).join(', ');
    out(
      `${source.agent}${enabled ? '' : ' (not enabled yet)'}: ${summary || 'no sessions'} since ${start.toISOString()}`,
    );
    for (const line of lines) out(line);
  }
  return 0;
}
