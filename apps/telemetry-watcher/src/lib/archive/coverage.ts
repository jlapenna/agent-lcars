import { ARCHIVE_START } from './archive-start';
import { archiveExclusionsPath, readArchiveExclusions } from './exclusions';
import { ArchiveLedger, archiveLedgerPath } from './ledger';
import type { SourceSession } from './source-session';
import { sessionSources } from './sources';

export const SESSION_COVERAGE_USAGE = 'usage: lcars session coverage';

export interface CoverageDeps {
  readonly env: NodeJS.ProcessEnv;
  readonly home: string;
  readonly now: () => number;
  readonly out: (line: string) => void;
  readonly err: (line: string) => void;
}

const hours = (ms: number) => `${Math.floor(ms / (60 * 60 * 1000))} h`;

/** `lcars session coverage`: reads this host's sessions and uploads nothing. */
export function executeCoverageCommand(
  args: readonly string[],
  deps: CoverageDeps,
): number {
  if (args.length > 0) {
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
  const ledger = new ArchiveLedger(archiveLedgerPath(home));
  const now = deps.now();

  for (const source of sessionSources(env, home)) {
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
      if (session.changedAt < ARCHIVE_START.getTime()) continue;
      const standing = ledger.look(session, JSON.stringify(exclusions), now);
      if (standing.state === 'uploaded') add(session, 'archived');
      else if (standing.state === 'gap') add(session, standing.reason);
      else if (standing.state === 'due' || standing.state === 'waiting')
        add(
          session,
          standing.state,
          `, changed ${hours(now - standing.since)} ago`,
        );
    }
    const summary = [...counts].map(([state, n]) => `${n} ${state}`).join(', ');
    out(
      `${source.agent}: ${summary || 'no sessions'} since ${ARCHIVE_START.toISOString()}`,
    );
    for (const line of lines) out(line);
  }
  return 0;
}
