import * as fs from 'node:fs';
import * as path from 'node:path';

import { writeJsonAtomic } from './atomic-file';
import { HOOK_CONFIG_DIRECTORY } from './hook/hook-config';

/**
 * Whether this host types messages an admin sends from the Console into
 * its sessions' terminals (docs/lifecycle-systems.md, "Operator messages to
 * local sessions"). Off unless the host's operator turned it on here: the
 * Console cannot change it. The switch is an owner-only file that is never
 * uploaded.
 */
export const SESSION_MESSAGES_FILE = 'session-messages.json';

export const SESSION_MESSAGES_USAGE = `usage: lcars session messages on | off | status

Whether this host types messages an admin sends from the LCARS Console into
its sessions' terminals. Off by default.

  on      accept them: each is typed into the session's terminal as its next
          turn, exactly as if you had typed it there
  off     refuse them; the Console is told this host has them off
  status  show which
`;

export function sessionMessagesPath(home: string): string {
  return path.join(home, HOOK_CONFIG_DIRECTORY, SESSION_MESSAGES_FILE);
}

/** Read on every message, so turning it off takes effect at once. Anything
 * but a well-formed grant is off. */
export function sessionMessagesAccepted(filePath: string): boolean {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return (
      typeof parsed === 'object' &&
      parsed !== null &&
      (parsed as Record<string, unknown>)['version'] === 1 &&
      (parsed as Record<string, unknown>)['accept'] === true
    );
  } catch {
    return false;
  }
}

export interface SessionMessagesCommandDeps {
  readonly filePath: string;
  readonly now: () => Date;
  readonly out: (text: string) => void;
  readonly err: (text: string) => void;
}

export function executeSessionMessagesCommand(
  args: readonly string[],
  deps: SessionMessagesCommandDeps,
): number {
  if (args.length !== 1) {
    deps.err(SESSION_MESSAGES_USAGE);
    return 2;
  }
  switch (args[0]) {
    case 'on':
      fs.mkdirSync(path.dirname(deps.filePath), {
        recursive: true,
        mode: 0o700,
      });
      writeJsonAtomic(deps.filePath, {
        version: 1,
        accept: true,
        grantedAt: deps.now().toISOString(),
      });
      deps.out(
        'Messages from the LCARS Console are on for this host. An admin can now type into its sessions.\n',
      );
      return 0;
    case 'off':
      fs.rmSync(deps.filePath, { force: true });
      deps.out('Messages from the LCARS Console are off for this host.\n');
      return 0;
    case 'status':
      deps.out(
        `Messages from the LCARS Console are ${sessionMessagesAccepted(deps.filePath) ? 'on' : 'off'} for this host.\n`,
      );
      return 0;
    case '--help':
    case '-h':
      deps.out(SESSION_MESSAGES_USAGE);
      return 0;
    default:
      deps.err(SESSION_MESSAGES_USAGE);
      return 2;
  }
}
