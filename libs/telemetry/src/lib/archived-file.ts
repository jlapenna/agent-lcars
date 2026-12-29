import { isClaudeSubagentSessionId, parseClaudeSubagentPath } from './reducer';
import { isSessionAgent, type SessionAgent } from './types';

/** An archive object's name in its parts: `hosts/<host>/<agent>/<path>` or
 * `runs/<run>/<agent>/<path>`. A run ID holds slashes, as in
 * `owner/repo#12/r1`, but none of its later segments is an agent's name. */
export function parseArchiveName(name: string):
  | {
      kind: 'hosts' | 'runs';
      place: string;
      agent: SessionAgent;
      /** What follows the agent, split at each slash. */
      path: string[];
    }
  | undefined {
  const [kind, ...segments] = name.split('/');
  if (kind !== 'hosts' && kind !== 'runs') return undefined;
  const at =
    kind === 'hosts'
      ? 1
      : segments.findIndex((part, index) => index > 0 && isSessionAgent(part));
  const agent = segments[at];
  const place = segments.slice(0, at);
  if (!isSessionAgent(agent) || place.length === 0 || place.includes(''))
    return undefined;
  return { kind, place: place.join('/'), agent, path: segments.slice(at + 1) };
}

/** Whether an object in the archive bucket belongs to this session or to one of
 * its subagents (the paths in libs/telemetry/README.md). */
export function isArchivedFileOf(sessionId: string, name: string): boolean {
  const parsed = parseArchiveName(name);
  if (!parsed) return false;
  const [owner = '', ...rest] = parsed.path;
  const isOurs = (id: string) =>
    id === sessionId ||
    (isClaudeSubagentSessionId(id) &&
      id.startsWith(`${sessionId}--subagent--`));
  if (parsed.kind === 'runs') {
    // A run keeps all its subagents' transcripts in one folder.
    const isSubagents = owner === 'subagents';
    if (rest.length > 0 && !isSubagents) return isOurs(owner);
    const file = isSubagents ? rest.join('/') : owner;
    return isOurs(file.replace(/(?:\.jsonl|\.export\.json)$/u, ''));
  }
  if (rest.length === 0) return false;
  if (isOurs(owner)) return true;
  // A host keeps a subagent's files in its parent's folder, with a log of model
  // calls that all its subagents share.
  const [parent, child] = sessionId.split('--subagent--');
  if (!child || owner !== parent || rest[0] !== 'subagents') return false;
  if (rest[1] === 'model-calls') return rest.length > 2;
  const file = rest.at(-1);
  if (file !== `agent-${child}.jsonl` && file !== `agent-${child}.meta.json`)
    return false;
  return (
    parseClaudeSubagentPath(name.replace(/\.meta\.json$/u, '.jsonl'))
      ?.sessionId === sessionId
  );
}
