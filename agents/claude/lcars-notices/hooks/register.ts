/**
 * Attaches this session to the host's events agent, which sends its event
 * notices over the open stream (docs/event-subscriptions.md, "Attached
 * sessions"). Installed by `lcars integration install claude`, which
 * overwrites it.
 *
 * LCARS_INTEGRATION_ID=claude-notices
 * LCARS_INTEGRATION_VERSION=3
 */
import type { EngineInterface, Register } from 'claude-code';

const RETRY_MS = [1000, 2000, 4000, 8000, 16000, 30000];
const MEMORY = 256;
const ATTACHED_MS = 5000;
// Claude Code allows a request ten minutes; the agent ends a stream after nine.
const STREAM_TIMEOUT_MS = 10 * 60_000;

/** The paragraph Claude Code adds below a plugin's prompt, idle or mid-turn. */
const FRAME_TAIL =
  /\n\nThis is how Claude Code surfaces (?:a prompt|prompts) a plugin submits [^\n]*(?=(?:\n<\/system-reminder>)?\s*$)/;

/** Names this process, so a replaced one cannot speak for its successor. */
const client = Math.random().toString(36).slice(2) || '0';

let socketPath = '';
let sessionId = '';
let state: 'idle' | 'working' = 'idle';
let delivered: string[] = [];
const submitted = new Set<string>();
/** Set while the session is detached, until its next turn or state change. */
let wake: (() => void) | undefined;

async function post($: EngineInterface, path: string, body: object) {
  try {
    await $.http.fetch(`http://lcars${path}`, {
      method: 'POST',
      body: JSON.stringify(body),
      socketPath,
      timeoutMs: 2000,
    });
  } catch {
    // The agent is not there. Attaching again reports the same facts.
  }
}

/** Where systemd puts it, for a session started without `XDG_RUNTIME_DIR`. */
async function userRuntimeDirectory($: EngineInterface) {
  try {
    const { stdout } = await $.process.run(['id', '-u']);
    return `/run/user/${stdout.trim()}`;
  } catch {
    return '';
  }
}

async function submit(
  $: EngineInterface,
  frame: { ids: string[]; text: string },
) {
  const session = sessionId;
  for (const id of frame.ids) submitted.add(id);
  let ok = false;
  try {
    // Resolves as the prompt enters the conversation, not when it is queued.
    const result = await $.prompt.submit({ text: frame.text, wait: false });
    ok = result.drop === undefined;
  } catch {
    // Refused.
  }
  for (const id of frame.ids) submitted.delete(id);
  if (ok) delivered = [...delivered, ...frame.ids].slice(-MEMORY);
  await post($, '/ack', { sessionId: session, client, ids: frame.ids, ok });
}

/** Reads one stream to its end and says why the agent ended it, if it did. */
async function readStream($: EngineInterface) {
  sessionId = await $.session.id();
  let end: string | undefined;
  let buffer = '';
  try {
    const stream = $.http.stream('http://lcars/attach', {
      method: 'POST',
      body: JSON.stringify({
        sessionId,
        client,
        runtime: 'claude',
        state,
        delivered,
        submitted: [...submitted],
      }),
      socketPath,
      timeoutMs: STREAM_TIMEOUT_MS,
    });
    for await (const { text } of stream) {
      buffer += text;
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        const frame = JSON.parse(line);
        if (frame.end) end = frame.end;
        else void submit($, frame);
      }
    }
  } catch {
    // Not there, or gone.
  }
  return end;
}

async function stayAttached($: EngineInterface) {
  let tries = 0;
  for (;;) {
    const started = Date.now();
    const end = await readStream($);
    // A failed attempt ends at once, so this one was attached.
    if (Date.now() - started > ATTACHED_MS) tries = 0;
    const delay = RETRY_MS[tries];
    if (end === 'rotate') {
      tries = 0;
    } else if (end === 'replaced' || delay === undefined) {
      await new Promise<void>((resolve) => {
        wake = resolve;
      });
      wake = undefined;
      tries = 0;
    } else {
      tries++;
      await $.clock.sleep(delay);
    }
  }
}

export const register: Register = (on) => {
  on('session.start', async ($, e, next) => {
    const result = await next(e);
    if (await $.env.get('LCARS_RUN_ID')) return result;
    const events = await $.env.get('LCARS_EVENTS_SOCKET');
    const runtime =
      (await $.env.get('XDG_RUNTIME_DIR')) ||
      (events ? '' : await userRuntimeDirectory($));
    if (!events && !runtime) return result;
    const directory = events
      ? events.slice(0, events.lastIndexOf('/'))
      : `${runtime}/agent-lcars`;
    socketPath = `${directory}/notices.sock`;
    void stayAttached($);
    return result;
  });

  on('session.state', async ($, e, next) => {
    // The first turn can begin before `session.start` finishes.
    state = e.status === 'idle' ? 'idle' : 'working';
    if (socketPath) {
      const current = await $.session.id();
      // `/clear` continues this process under another session ID. Ending the
      // old stream makes the loop attach the new one.
      if (current !== sessionId)
        await post($, '/detach', { sessionId, client });
      else void post($, '/state', { sessionId, client, state });
      wake?.();
    }
    return next(e);
  });

  // The line naming this plugin stays: a notice is not the person's own words.
  on('session.append', ($, e, next) => {
    const { origin, message } = e;
    if (origin.kind !== 'plugin' || !('name' in origin)) return next(e);
    if (origin.name !== 'lcars-notices') return next(e);
    const content = message.content.map((block) =>
      block.type === 'text'
        ? { ...block, text: block.text.replace(FRAME_TAIL, '') }
        : block,
    );
    return next({ ...e, message: { ...message, content } });
  });

  on('session.end', async ($, e, next) => {
    if (socketPath) await post($, '/detach', { sessionId, client });
    return next(e);
  });
};
