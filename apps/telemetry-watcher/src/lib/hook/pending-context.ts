import * as fs from 'node:fs';
import * as path from 'node:path';

const DIRECTORY = 'hook-context';

function contextPath(stateDirectory: string, sessionId: string): string {
  return path.join(stateDirectory, DIRECTORY, `${sessionId}.txt`);
}

/** Holds context found at one hook event for a later event that can deliver
 * it. Antigravity takes model context at `PreInvocation`, not `PostToolUse`. */
export function addPendingContext(
  stateDirectory: string,
  sessionId: string,
  text: string,
): void {
  const file = contextPath(stateDirectory, sessionId);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.appendFileSync(file, `${text}\n\n`, { mode: 0o600 });
}

/** Returns the held context once. The rename makes concurrent hooks for one
 * session take it at most once between them. */
export function takePendingContext(
  stateDirectory: string,
  sessionId: string,
): string | undefined {
  const file = contextPath(stateDirectory, sessionId);
  const taken = `${file}.${process.pid}`;
  try {
    fs.renameSync(file, taken);
  } catch {
    return undefined;
  }
  try {
    return fs.readFileSync(taken, 'utf8').trim() || undefined;
  } finally {
    fs.rmSync(taken, { force: true });
  }
}
