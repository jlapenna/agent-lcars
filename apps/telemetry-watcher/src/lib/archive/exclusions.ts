import * as fs from 'node:fs';
import * as path from 'node:path';

import { asRecord } from '@agent-lcars/telemetry';

import { writeJsonAtomic } from '../atomic-file';
import { isInsideGitCheckout, resolveGitRepo } from '../git-repo';
import { HOOK_CONFIG_DIRECTORY } from '../hook/hook-config';
import { matchesRepoAllowlist } from '../hook/repo-allowlist';

export const SESSION_EXCLUDE_USAGE =
  'usage: lcars session exclude [<owner>/<name> | <directory>]\n       lcars session include <owner>/<name> | <directory>';

const REPO_PATTERN = /^(?:\*|[A-Za-z0-9_.-]+)\/(?:\*|[A-Za-z0-9_.-]+)$/;

/** What the operator keeps out of the session archive on this host. */
export interface ArchiveExclusions {
  readonly repos: readonly string[];
  /** Absolute; each covers everything under it. */
  readonly directories: readonly string[];
}

export function archiveExclusionsPath(home: string): string {
  return path.join(home, HOOK_CONFIG_DIRECTORY, 'archive-exclusions.json');
}

/** No file means nothing is excluded. Throws on one that cannot be read or
 * understood, so a damaged file never lets an excluded session through. */
export function readArchiveExclusions(filePath: string): ArchiveExclusions {
  let contents: string;
  try {
    contents = fs.readFileSync(filePath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT')
      return { repos: [], directories: [] };
    throw new Error('archive exclusions cannot be read', { cause: error });
  }
  let record: Record<string, unknown> | undefined;
  try {
    record = asRecord(JSON.parse(contents));
  } catch {
    // Reported below.
  }
  const list = (value: unknown, valid: (entry: string) => boolean) =>
    Array.isArray(value) &&
    value.every((entry) => typeof entry === 'string' && valid(entry))
      ? (value as string[])
      : undefined;
  const repos = list(record?.['repos'], (entry) => REPO_PATTERN.test(entry));
  const directories = list(record?.['directories'], path.isAbsolute);
  if (record?.['version'] !== 1 || !repos || !directories)
    throw new Error('archive exclusions are damaged');
  return { repos, directories };
}

function realPath(directory: string): string | undefined {
  try {
    return fs.realpathSync(directory);
  } catch {
    return undefined;
  }
}

/** The real path, or what it was if only its last parts are gone, such as a
 * removed folder below a symbolic link. */
function realPathOfRemoved(directory: string): string {
  const parent = path.dirname(directory);
  return (
    realPath(directory) ??
    (parent === directory
      ? directory
      : path.join(realPathOfRemoved(parent), path.basename(directory)))
  );
}

function isWithin(directory: string, root: string): boolean {
  const relative = path.relative(root, directory);
  return (
    relative === '' ||
    (relative !== '..' &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative))
  );
}

const spellings = (directory: string) => {
  const resolved = path.resolve(directory);
  return [resolved, realPathOfRemoved(resolved)];
};

export type ExclusionVerdict = 'allowed' | 'excluded' | 'held_back';

/** Whether a session that ran in these directories may be uploaded. Excluding
 * the home directory excludes every session on the host. */
export async function checkExclusions(
  cwds: readonly string[],
  exclusions: ArchiveExclusions,
  home: string,
  resolveRepo: typeof resolveGitRepo = resolveGitRepo,
): Promise<ExclusionVerdict> {
  const { repos, directories } = exclusions;
  if (repos.length === 0 && directories.length === 0) return 'allowed';
  const roots = directories.flatMap(spellings);
  if (
    [home, ...cwds].some((cwd) =>
      spellings(cwd).some((spelling) =>
        roots.some((root) => isWithin(spelling, root)),
      ),
    )
  )
    return 'excluded';
  let known = cwds.length > 0 && cwds.every((cwd) => path.isAbsolute(cwd));
  if (repos.length === 0) return known ? 'allowed' : 'held_back';
  for (const cwd of cwds) {
    const repo = await resolveRepo(cwd);
    if (repo && matchesRepoAllowlist(repo, repos)) return 'excluded';
    if (!repo && (!realPath(cwd) || isInsideGitCheckout(cwd))) known = false;
  }
  return known ? 'allowed' : 'held_back';
}

export interface ExclusionCommandDeps {
  readonly filePath: string;
  readonly home: string;
  readonly cwd: string;
  readonly out: (line: string) => void;
  readonly err: (line: string) => void;
}

/** `lcars session exclude` and `include`. */
export function executeExclusionCommand(
  verb: 'exclude' | 'include',
  args: readonly string[],
  deps: ExclusionCommandDeps,
): number {
  const [target, ...rest] = args;
  if (rest.length > 0 || target?.startsWith('-')) {
    deps.err(SESSION_EXCLUDE_USAGE);
    return 2;
  }
  let current: ArchiveExclusions;
  try {
    current = readArchiveExclusions(deps.filePath);
  } catch (error) {
    deps.err(
      `${(error as Error).message}: ${deps.filePath}. Nothing is uploaded until it is repaired or removed.`,
    );
    return 1;
  }
  if (target === undefined) {
    if (verb === 'include') {
      deps.err(SESSION_EXCLUDE_USAGE);
      return 2;
    }
    const all = [...current.repos, ...current.directories];
    deps.out(all.length > 0 ? all.join('\n') : 'Nothing is excluded.');
    return 0;
  }
  let key: keyof ArchiveExclusions;
  let entry: string;
  if (/^(?:\/|~(?:\/|$)|\.)/u.test(target)) {
    key = 'directories';
    entry = path.resolve(deps.cwd, target.replace(/^~/u, deps.home));
  } else if (REPO_PATTERN.test(target)) {
    key = 'repos';
    entry = target;
  } else {
    deps.err(SESSION_EXCLUDE_USAGE);
    return 2;
  }
  const same = (other: string) =>
    key === 'repos'
      ? other.toLowerCase() === entry.toLowerCase()
      : other === entry;
  const found = current[key].some(same);
  if (verb === 'include' && !found) {
    deps.err(`Not excluded: ${entry}`);
    return 1;
  }
  if (found !== (verb === 'exclude')) {
    writeJsonAtomic(deps.filePath, {
      version: 1,
      ...current,
      [key]:
        verb === 'exclude'
          ? [...current[key], entry]
          : current[key].filter((other) => !same(other)),
    });
  }
  deps.out(
    verb === 'exclude'
      ? `Excluded ${entry} from the session archive on this host. Copies already archived stay until they expire.`
      : `No longer excluded: ${entry}`,
  );
  return 0;
}
