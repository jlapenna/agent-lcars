import { OPENCODE_NOTICES_MODULE } from './opencode-plugin-source';

const EXTENSION = String.raw`// LCARS_INTEGRATION_VERSION=5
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
  function attach(ctx, state) {
    const id = ctx.sessionManager.getSessionId();
    attachNotices('pi', id, state, ({ ids, text }) => pi.sendMessage(
      { customType: 'lcars-notice', content: text, display: true, details: { ids } },
      { triggerTurn: true, deliverAs: 'steer' },
    ));
  }
  pi.on('session_start', (event, ctx) => {
    lastTool = 0;
    attach(ctx, 'idle');
    submit('SessionStart', ctx, {source: event.reason});
  });
  pi.on('message_start', ({ message }, ctx) => {
    if (message.role !== 'custom' || message.customType !== 'lcars-notice') return;
    settleNotices(ctx.sessionManager.getSessionId(), message.details.ids, true);
  });
  pi.on('agent_start', (_, ctx) => {
    failed = false;
    openPrompts = 0;
    attach(ctx, 'working');
    submit('UserPromptSubmit', ctx);
  });
  pi.on('tool_execution_end', (_, ctx) => {
    // Another tool finishing beside an open prompt does not answer it.
    if (openPrompts > 0 || Date.now() - lastTool < 15000) return;
    lastTool = Date.now();
    submit('PostToolUse', ctx);
  });
  // The title is all Pi says about what is asked.
  pi.on('ui_prompt_start', (event, ctx) => {
    openPrompts++;
    const asked = {message: event.title};
    if (event.kind === 'confirm') submit('PermissionRequest', ctx, asked);
    else submit('Elicitation', ctx, asked);
  });
  pi.on('ui_prompt_end', (_, ctx) => {
    openPrompts = Math.max(0, openPrompts - 1);
    if (openPrompts === 0) submit('ElicitationResult', ctx);
  });
  pi.on('agent_before_settle', (event) => { failed = event.outcome === 'error'; });
  pi.on('agent_settled', (_, ctx) => {
    attach(ctx, 'idle');
    if (failed) submit('StopFailure', ctx);
    else submit('Stop', ctx);
  });
  pi.on('session_shutdown', async (event, ctx) => {
    detachNotices(ctx.sessionManager.getSessionId());
    submit('SessionEnd', ctx, {reason: event.reason});
    let timer;
    await Promise.race([pending, new Promise(resolve => { timer = setTimeout(resolve, 5000); })]);
    clearTimeout(timer);
  });
}
`;

/** Installed verbatim. Pi loads this one file in its own extension runtime,
 *  so the shared attach client is appended to it. */
export const PI_EXTENSION = `${EXTENSION}\n${OPENCODE_NOTICES_MODULE}`;
