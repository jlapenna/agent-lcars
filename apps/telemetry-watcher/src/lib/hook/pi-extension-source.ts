// Installed verbatim. Pi loads this file in its own extension runtime.
export const PI_EXTENSION = String.raw`// LCARS_INTEGRATION_VERSION=2
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export default function (pi) {
  const local = join(homedir(), '.local', 'bin', 'lcars');
  const binary = existsSync(local) ? local : 'lcars';
  let pending = Promise.resolve();
  let lastTool = 0;
  let failed = false;
  let openPrompts = 0;
  function submit(event, ctx, extra = {}) {
    const body = JSON.stringify({
      hook_event_name: event,
      session_id: ctx.sessionManager.getSessionId(),
      transcript_path: ctx.sessionManager.getSessionFile(),
      cwd: ctx.cwd,
      model: ctx.model?.id,
      occurred_at: new Date().toISOString(),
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
  pi.on('agent_start', (_, ctx) => {
    failed = false;
    openPrompts = 0;
    submit('UserPromptSubmit', ctx);
  });
  pi.on('tool_execution_end', (_, ctx) => {
    // Another tool finishing beside an open prompt does not answer it.
    if (openPrompts > 0 || Date.now() - lastTool < 15000) return;
    lastTool = Date.now();
    submit('PostToolUse', ctx);
  });
  // Only the prompt's kind is read; its title and options stay here.
  pi.on('ui_prompt_start', (event, ctx) => {
    openPrompts++;
    if (event.kind === 'confirm') submit('PermissionRequest', ctx);
    else submit('Elicitation', ctx);
  });
  pi.on('ui_prompt_end', (_, ctx) => {
    openPrompts = Math.max(0, openPrompts - 1);
    if (openPrompts === 0) submit('ElicitationResult', ctx);
  });
  pi.on('agent_before_settle', (event) => { failed = event.outcome === 'error'; });
  pi.on('agent_settled', (_, ctx) => {
    if (failed) submit('StopFailure', ctx);
    else submit('Stop', ctx);
  });
  pi.on('session_shutdown', async (event, ctx) => {
    submit('SessionEnd', ctx, {reason: event.reason});
    let timer;
    await Promise.race([pending, new Promise(resolve => { timer = setTimeout(resolve, 5000); })]);
    clearTimeout(timer);
  });
}
`;
