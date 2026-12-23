// Installed verbatim. Pi loads this file in its own extension runtime.
export const PI_EXTENSION = String.raw`// LCARS_INTEGRATION_VERSION=1
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export default function (pi) {
  const local = join(homedir(), '.local', 'bin', 'lcars');
  const binary = existsSync(local) ? local : 'lcars';
  let pending = Promise.resolve();
  let lastTool = 0;
  function submit(event, ctx, extra = {}) {
    const body = JSON.stringify({
      hook_event_name: event,
      session_id: ctx.sessionManager.getSessionId(),
      transcript_path: ctx.sessionManager.getSessionFile(),
      cwd: ctx.cwd,
      model: ctx.model?.id,
      ...extra,
    });
    pending = pending.then(() => new Promise(resolve => {
      const child = spawn(binary, ['hook', 'pi'], {
        stdio: ['pipe', 'ignore', 'ignore'], timeout: 3000, killSignal: 'SIGKILL',
      });
      child.once('error', resolve);
      child.once('close', resolve);
      child.stdin.on('error', () => {});
      child.stdin.end(body);
    })).catch(() => {});
  }
  pi.on('session_start', (event, ctx) => {
    lastTool = 0;
    submit('SessionStart', ctx, {source: event.reason});
  });
  pi.on('agent_start', (_, ctx) => { submit('UserPromptSubmit', ctx); });
  pi.on('tool_execution_end', (_, ctx) => {
    if (Date.now() - lastTool < 15000) return;
    lastTool = Date.now();
    submit('PostToolUse', ctx);
  });
  pi.on('agent_settled', (_, ctx) => { submit('Stop', ctx); });
  pi.on('session_shutdown', async (event, ctx) => {
    submit('SessionEnd', ctx, {reason: event.reason});
    let timer;
    await Promise.race([pending, new Promise(resolve => { timer = setTimeout(resolve, 5000); })]);
    clearTimeout(timer);
  });
}
`;
