import * as fs from 'node:fs';
import * as path from 'node:path';

import { execFile } from 'child_process';

import { canonicalRepoSpelling } from './hook/repo-allowlist';

function runGit(cwd: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      'git',
      ['-C', cwd, ...args],
      { encoding: 'utf8' },
      (error, stdout) => {
        if (error) reject(error);
        else resolve(stdout);
      },
    );
  });
}

/**
 * Parses `owner/name` out of a GitHub `origin` remote URL, in any form
 * `git remote get-url` commonly reports:
 *  - SCP-like SSH: `git@github.com:owner/name.git` (or without `.git`)
 *  - Full SSH URL: `ssh://git@github.com/owner/name.git` (or without `.git`)
 *  - HTTPS: `https://github.com/owner/name.git` or `.../owner/name`
 *    (tolerating an optional `user@` prefix)
 * Returns `undefined` for anything else (e.g. a non-GitHub host), so a
 * caller never has to distinguish "not GitHub" from "couldn't parse".
 */
function parseGitHubRemote(
  remoteUrl: string,
): { owner: string; name: string } | undefined {
  const scpMatch = remoteUrl.match(
    /^git@github\.com:([^/]+)\/([^/]+?)(?:\.git)?$/,
  );
  if (scpMatch) {
    return { owner: scpMatch[1], name: scpMatch[2] };
  }
  const sshUrlMatch = remoteUrl.match(
    /^ssh:\/\/(?:[^@/]+@)?github\.com\/([^/]+)\/([^/]+?)(?:\.git)?$/,
  );
  if (sshUrlMatch) {
    return { owner: sshUrlMatch[1], name: sshUrlMatch[2] };
  }
  const httpsMatch = remoteUrl.match(
    /^https:\/\/(?:[^@/]+@)?github\.com\/([^/]+)\/([^/]+?)(?:\.git)?$/,
  );
  if (httpsMatch) {
    return { owner: httpsMatch[1], name: httpsMatch[2] };
  }
  return undefined;
}

/**
 * Resolves the `owner/name` of `cwd`'s GitHub `origin` remote, via
 * `git -C <cwd> remote get-url origin`. Fails soft (returns `undefined`)
 * for a non-git dir, a missing `origin` remote, a non-GitHub remote, or any
 * other `git` failure — same shape as `resolveGitBranch`'s error handling,
 * so a resolution hiccup degrades to an unrepoed doc rather than crashing a
 * tick. Async for the same reason as `resolveGitBranch`.
 *
 * The result is the spelling a session is stored under, so it is
 * canonicalized here, at write time (#2583): when `watchedRepos` (the hook
 * client's `owner/name` allowlist patterns) matches, the remote's capitals
 * are replaced by the allowlist's canonical spelling (see
 * `canonicalRepoSpelling`); an unwatched repository keeps the remote's own
 * spelling. Only the hook client passes `watchedRepos`: the runner's finalize pass resolves a checkout
 * cloned from its canonical `GITHUB_REPOSITORY`.
 */
export async function resolveGitRepo(
  cwd: string,
  watchedRepos: readonly string[] = [],
): Promise<{ owner: string; name: string } | undefined> {
  try {
    const stdout = await runGit(cwd, ['remote', 'get-url', 'origin']);
    const repo = parseGitHubRemote(stdout.trim());
    if (!repo) return undefined;
    return canonicalRepoSpelling(repo, watchedRepos);
  } catch {
    return undefined;
  }
}

/**
 * Whether `cwd` or any ancestor holds a `.git` entry (a directory, or the
 * file a linked worktree or submodule uses). Read from the filesystem rather
 * than `git`, so a checkout git refuses to read (dubious ownership, a broken
 * config) still counts as one and is never mistaken for a plain directory.
 */
export function isInsideGitCheckout(cwd: string): boolean {
  let dir = path.resolve(cwd);
  for (;;) {
    if (fs.existsSync(path.join(dir, '.git'))) return true;
    const parent = path.dirname(dir);
    if (parent === dir) return false;
    dir = parent;
  }
}
