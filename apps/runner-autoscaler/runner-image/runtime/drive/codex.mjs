/**
 * `codex app-server` over stdio. One turn on one thread is the round, exactly
 * as `codex exec` runs it: full access, no approvals, and the turn's last
 * agent message as the result.
 */
export const codex = {
  args: ['app-server', '--listen', 'stdio://'],
  connect({ write, end, onAccepted, onSession, options }) {
    const calls = new Map();
    const waiting = [];
    const failures = [];
    let open = true;
    let thread;
    let turn;
    let interrupted = false;
    let status;
    let message = '';

    const call = (method, params) =>
      new Promise((resolve, reject) => {
        const id = calls.size + 1;
        calls.set(id, { resolve, reject });
        write({ id, method, params });
      });
    const close = () => {
      if (!open) return;
      open = false;
      end();
    };
    const fail = (error) => {
      failures.push(error.message);
      close();
    };
    const interrupt = () =>
      // A refusal means that the turn is already over.
      call('turn/interrupt', { threadId: thread, turnId: turn }).catch(
        () => undefined,
      );
    const steer = ({ id, text }) =>
      call('turn/steer', {
        threadId: thread,
        expectedTurnId: turn,
        clientUserMessageId: id,
        input: [{ type: 'text', text }],
      }).then(
        () => onAccepted(id),
        // The turn ended first, so the message keeps waiting for the next run.
        () => undefined,
      );

    return {
      async prompt(text) {
        try {
          await call('initialize', {
            clientInfo: { name: 'agent_lcars', version: '1' },
            capabilities: { experimentalApi: true },
          });
          write({ method: 'initialized' });
          const settings = {
            cwd: process.cwd(),
            approvalPolicy: 'never',
            sandbox: 'danger-full-access',
            // `--dangerously-bypass-hook-trust` has no effect on app-server.
            ...(options.bypassHookTrust
              ? { config: { bypass_hook_trust: true } }
              : {}),
          };
          const started = options.resume
            ? await call('thread/resume', {
                threadId: options.resume,
                excludeTurns: true,
                ...settings,
              })
            : await call('thread/start', settings);
          thread = started.thread.id;
          onSession(thread);
          await call('turn/start', {
            threadId: thread,
            input: [{ type: 'text', text }],
          });
        } catch (error) {
          fail(error);
        }
      },
      steer(id, text) {
        if (!open) return;
        if (turn === undefined) waiting.push({ id, text });
        else void steer({ id, text });
      },
      interrupt() {
        interrupted = true;
        if (open && turn !== undefined) void interrupt();
      },
      receive({ id, method, params, result, error }) {
        if (method === undefined) {
          if (error) calls.get(id)?.reject(error);
          else calls.get(id)?.resolve(result);
          return;
        }
        if (id !== undefined) {
          // Nobody can answer an approval or a question; refusing one ends it.
          write({ id, error: { code: -32601, message: 'Not supported' } });
          return;
        }
        // Subagents run on threads of their own.
        if (params?.threadId !== thread) return;
        if (method === 'turn/started' && turn === undefined) {
          turn = params.turn.id;
          if (interrupted) void interrupt();
          for (const message of waiting.splice(0)) void steer(message);
        }
        if (method === 'item/completed' && params.item.type === 'agentMessage')
          message = params.item.text;
        if (method === 'error') failures.push(params.error.message);
        if (method === 'turn/completed' && params.turn.id === turn) {
          status = params.turn.status;
          if (params.turn.error) failures.push(params.turn.error.message);
          close();
        }
      },
      close,
      outcome: () => ({
        completed: status === 'completed',
        message: status === 'completed' ? message : '',
        // One line per event, so a reset is read from the event reporting it.
        failure: failures
          .map((line) => line.replace(/[\r\n]+/gu, ' '))
          .join('\n'),
      }),
    };
  },
};
