import {
  isSafeIdentifier,
  parseClaudeSubagentPath,
  type SessionAgent,
} from '@agent-lcars/telemetry';
import * as fs from 'fs';
import * as path from 'path';

const UUID = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';
const CODEX_FILE_RE = new RegExp(`(?:^|-)(${UUID})\\.jsonl$`, 'iu');
const PI_FILE_RE = /_([^_/]+)\.jsonl$/u;
const ANTIGRAVITY_FILE_RE =
  /\/([^/]+)\/\.system_generated\/logs\/transcript\.jsonl$/u;

/**
 * The session a transcript file belongs to, from its name alone, for a file
 * whose contents cannot be reduced. `undefined` when the name is not that
 * agent's main transcript, such as one of Antigravity's chunk files.
 */
export function sessionIdFromTranscriptPath(
  agent: SessionAgent,
  file: string,
): string | undefined {
  const name = path.basename(file);
  let id: string | undefined;
  if (agent === 'claude-code') {
    id =
      parseClaudeSubagentPath(file)?.sessionId ??
      (name.startsWith('agent-') ? undefined : path.basename(name, '.jsonl'));
  } else if (agent === 'opencode' || agent === 'goose') {
    id = path.basename(name, '.jsonl');
  } else if (agent === 'codex') {
    id = CODEX_FILE_RE.exec(name)?.[1];
  } else if (agent === 'pi') {
    id = PI_FILE_RE.exec(name)?.[1];
  } else if (agent === 'antigravity') {
    id = ANTIGRAVITY_FILE_RE.exec(file)?.[1];
  }
  return id !== undefined && isSafeIdentifier(id) ? id : undefined;
}

export interface CompanionFile {
  file: string;
  /** Path under the session's folder in the archive. */
  name: string;
}

/** Claude Code's `<session>/tool-results/` files, which hold tool output too
 * long for the transcript. Only a session's main transcript has them. */
export function discoverToolResults(transcriptFile: string): CompanionFile[] {
  if (parseClaudeSubagentPath(transcriptFile)) return [];
  const dir = path.join(
    path.dirname(transcriptFile),
    path.basename(transcriptFile, '.jsonl'),
    'tool-results',
  );
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .filter((entry) => entry.isFile())
    .map((entry) => ({
      file: path.join(dir, entry.name),
      name: `tool-results/${entry.name}`,
    }));
}
