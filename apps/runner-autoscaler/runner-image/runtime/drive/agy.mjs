/** How agy shows a failed model call, which is otherwise a completed turn. */
const ERROR_TEXT = /^\s*⚠ (.+?)\s*$/su;

/**
 * `agy acp`, the Agent Client Protocol over stdio. A message sent during a
 * turn takes the turn over: the earlier prompt returns at once and the answer
 * belongs to the newest one, so the round ends when every prompt returned.
 */
export const agy = {
  args: ['acp', '--dangerously-skip-permissions'],
  connect({ write, end, onAccepted, onFailure, onSession, options }) {
    const calls = new Map();
    const waiting = [];
    /** Messages sent as prompts and not yet known to have been taken. */
    const steers = new Set();
    let open = true;
    let session;
    let prompted = false;
    let interrupted = false;
    let running = 0;
    let stopReason;
    let failed = false;
    let step;
    let message = '';
    let errorText;

    const send = (record) => write({ jsonrpc: '2.0', ...record });
    const call = (method, params) =>
      new Promise((resolve, reject) => {
        const id = calls.size + 1;
        calls.set(id, { resolve, reject });
        send({ id, method, params });
      });
    const close = () => {
      if (!open) return;
      open = false;
      end();
    };
    const fail = (text) => {
      failed = true;
      onFailure(text);
    };
    const accept = (steer) => {
      if (steers.delete(steer)) onAccepted(steer.id);
    };
    const cancel = () =>
      send({ method: 'session/cancel', params: { sessionId: session } });

    const prompt = async (text, steer) => {
      if (steer) steers.add(steer);
      running += 1;
      try {
        const result = await call('session/prompt', {
          sessionId: session,
          prompt: [{ type: 'text', text }],
        });
        ({ stopReason } = result);
        if (stopReason !== 'cancelled') {
          if (steer) accept(steer);
          // The next message in line is what ended this prompt early.
          if (running > 1) accept(steers.values().next().value);
        }
      } catch (error) {
        // A refused message waits for the next run; the turn itself goes on.
        if (steer) steers.delete(steer);
        else fail(error.message);
      }
      running -= 1;
      if (running > 0) return;
      if (errorText !== undefined)
        // The form the runner reads a quota stop and its reset from.
        fail(
          errorText.includes('RESOURCE_EXHAUSTED')
            ? `RESOURCE_EXHAUSTED: ${errorText}`
            : errorText,
        );
      else if (!failed && !['end_turn', 'cancelled'].includes(stopReason))
        fail(`Antigravity stopped: ${stopReason}`);
      close();
    };

    const start = async (text) => {
      await call('initialize', { protocolVersion: 1, clientCapabilities: {} });
      const settings = { cwd: process.cwd(), mcpServers: [] };
      const opened = options.resume
        ? // Unlike `session/load`, this does not replay the conversation.
          await call('session/resume', {
            sessionId: options.resume,
            ...settings,
          })
        : await call('session/new', settings);
      session = options.resume || opened.sessionId;
      onSession(session);
      if (options.effort)
        // ACP has no `--effort`; each effort is a model of its own.
        await call('session/set_model', {
          sessionId: session,
          modelId: opened.models.currentModelId.replace(
            /-[a-z]+$/u,
            `-${options.effort}`,
          ),
        });
      if (interrupted) return close();
      void prompt(text);
      prompted = true;
      for (const steer of waiting.splice(0)) void prompt(steer.text, steer);
    };

    return {
      prompt: (text) =>
        start(text).catch((error) => {
          fail(error.message);
          close();
        }),
      steer(id, text) {
        if (!open) return;
        const steer = { id, text };
        if (prompted) void prompt(text, steer);
        else waiting.push(steer);
      },
      interrupt() {
        interrupted = true;
        if (open && prompted) cancel();
      },
      receive({ id, method, params, result, error }) {
        if (method === undefined) {
          if (error) calls.get(id)?.reject(error);
          else calls.get(id)?.resolve(result ?? {});
          return;
        }
        if (method === 'session/request_permission') {
          const allow = params.options.find(({ kind }) =>
            kind.startsWith('allow'),
          );
          send({
            id,
            result: {
              outcome: allow
                ? { outcome: 'selected', optionId: allow.optionId }
                : { outcome: 'cancelled' },
            },
          });
          return;
        }
        if (id !== undefined) {
          send({ id, error: { code: -32601, message: 'Not supported' } });
          return;
        }
        const update = params?.update;
        if (method !== 'session/update' || params.sessionId !== session) return;
        if (update.sessionUpdate === 'agent_message_chunk') {
          if (update.messageId !== step) message = '';
          step = update.messageId;
          const text = update.content.text ?? '';
          message += text;
          // One chunk of its own, also after a partly streamed answer.
          errorText = ERROR_TEXT.exec(text)?.[1] ?? errorText;
        }
        // Text the model wrote is always followed by its usage; agy's own
        // error text never is, so quoting an error cannot fail the round.
        if (update._meta?.antigravity?.turnUsage) errorText = undefined;
      },
      close,
      outcome: () => {
        const completed = stopReason === 'end_turn' && !failed;
        return { completed, message: completed ? message.trim() : '' };
      },
    };
  },
};
