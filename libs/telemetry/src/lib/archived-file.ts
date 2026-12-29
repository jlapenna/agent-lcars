import { isClaudeSubagentSessionId, parseClaudeSubagentPath } from './reducer';
import { isSessionAgent } from './types';

/** Whether an object in the archive bucket belongs to this session or to one of
 * its subagents (the paths in libs/telemetry/README.md). */
export function isArchivedFileOf(sessionId: string, name: string): boolean {
  const [kind, place, agent, owner = '', ...rest] = name.split('/');
  if (!place || !isSessionAgent(agent)) return false;
  const isOurs = (id: string) =>
    id === sessionId ||
    (isClaudeSubagentSessionId(id) &&
      id.startsWith(`${sessionId}--subagent--`));
  if (kind === 'runs') {
    // A run keeps all its subagents' transcripts in one folder.
    const isSubagents = owner === 'subagents';
    if (rest.length > 0 && !isSubagents) return isOurs(owner);
    const file = isSubagents ? rest.join('/') : owner;
    return isOurs(file.replace(/(?:\.jsonl|\.export\.json)$/u, ''));
  }
  if (kind !== 'hosts' || rest.length === 0) return false;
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
