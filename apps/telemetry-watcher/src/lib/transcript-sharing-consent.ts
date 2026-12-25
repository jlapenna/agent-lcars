import * as fs from 'node:fs';
import * as path from 'node:path';

import { asRecord } from '@agent-lcars/telemetry';

import { writeJsonAtomic } from './atomic-file';
import { HOOK_CONFIG_DIRECTORY } from './hook/hook-config';
import { matchesRepoAllowlist } from './hook/repo-allowlist';

export const TRANSCRIPT_SHARING_FILE = 'transcript-sharing.json';
export const SESSION_SHARE_USAGE =
  'usage: lcars session share on [<owner>/<name> ...] | off | status';

const ALL_REPOSITORIES = '*';
const REPO_SLUG = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

/** The operator's standing consent to share this host's session transcripts.
 * It lives in an owner-only file on the host and is never uploaded. */
export interface TranscriptSharingConsent {
  /** `['*']` for every allowlisted repository, or the ones named. */
  readonly repos: readonly string[];
  readonly grantedAt: string;
}

export function transcriptSharingPath(homeDirectory: string): string {
  return path.join(
    homeDirectory,
    HOOK_CONFIG_DIRECTORY,
    TRANSCRIPT_SHARING_FILE,
  );
}

/** A missing, unreadable or malformed file is no consent. */
export function readTranscriptSharingConsent(
  filePath: string,
): TranscriptSharingConsent | undefined {
  let record: Record<string, unknown> | undefined;
  try {
    record = asRecord(JSON.parse(fs.readFileSync(filePath, 'utf8')));
  } catch {
    return undefined;
  }
  const repos = record?.['repos'];
  const grantedAt = record?.['grantedAt'];
  if (
    record?.['version'] !== 1 ||
    !Array.isArray(repos) ||
    repos.length === 0 ||
    typeof grantedAt !== 'string' ||
    !Number.isFinite(Date.parse(grantedAt))
  )
    return undefined;
  const all = repos.length === 1 && repos[0] === ALL_REPOSITORIES;
  if (
    !all &&
    !repos.every(
      (repo): repo is string =>
        typeof repo === 'string' && REPO_SLUG.test(repo),
    )
  )
    return undefined;
  return { repos: repos as string[], grantedAt };
}

/** Whether the consent covers a session in this repository. The telemetry
 * allowlist is checked separately and must hold as well. */
export function consentCovers(
  consent: TranscriptSharingConsent,
  repo: { owner: string; name: string },
): boolean {
  return (
    consent.repos[0] === ALL_REPOSITORIES ||
    matchesRepoAllowlist(repo, consent.repos)
  );
}

export interface SessionShareCommandDeps {
  readonly filePath: string;
  /** The telemetry allowlist: consent can only narrow it. */
  readonly allowlist: readonly string[];
  readonly now: () => Date;
  readonly out: (line: string) => void;
  readonly err: (line: string) => void;
}

function describe(consent: TranscriptSharingConsent): string {
  const scope =
    consent.repos[0] === ALL_REPOSITORIES
      ? 'every allowlisted repository'
      : consent.repos.join(', ');
  return `Sharing session transcripts for ${scope} (granted ${consent.grantedAt}).`;
}

/** `lcars session share on [<owner>/<name> ...] | off | status`. */
export function executeSessionShareCommand(
  args: readonly string[],
  deps: SessionShareCommandDeps,
): number {
  const [verb, ...rest] = args;
  if (verb === 'status' && rest.length === 0) {
    const consent = readTranscriptSharingConsent(deps.filePath);
    deps.out(
      consent ? describe(consent) : 'Session transcripts are not shared.',
    );
    return 0;
  }
  if (verb === 'off' && rest.length === 0) {
    fs.rmSync(deps.filePath, { force: true });
    deps.out(
      'Standing consent withdrawn. Live windows are removed within about ten seconds; revoke an archived snapshot with `lcars session archive --revoke`.',
    );
    return 0;
  }
  if (verb !== 'on') {
    deps.err(SESSION_SHARE_USAGE);
    return 2;
  }
  if (deps.allowlist.length === 0) {
    deps.err(
      'No repository is on the telemetry allowlist, so there is nothing to share.',
    );
    return 1;
  }
  const unlisted = rest.filter((slug) => {
    if (!REPO_SLUG.test(slug)) return true;
    const [owner, name] = slug.split('/');
    return !matchesRepoAllowlist({ owner, name }, deps.allowlist);
  });
  if (unlisted.length > 0) {
    deps.err(`Not on the telemetry allowlist: ${unlisted.join(', ')}`);
    return 1;
  }
  const consent: TranscriptSharingConsent = {
    repos: rest.length > 0 ? rest : [ALL_REPOSITORIES],
    grantedAt: deps.now().toISOString(),
  };
  fs.mkdirSync(path.dirname(deps.filePath), { recursive: true });
  writeJsonAtomic(deps.filePath, { version: 1, ...consent });
  deps.out(describe(consent));
  deps.out(
    'A transcript holds everything a session printed, tool output included, unredacted. Stop with `lcars session share off`.',
  );
  return 0;
}
