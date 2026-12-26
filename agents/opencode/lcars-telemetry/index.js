/**
 * Reports this OpenCode session to Agent LCARS through the `lcars hook
 * opencode` client (docs/hooks-telemetry-design.md). On start, prompt, tool,
 * and idle events it hands the client an export-shaped snapshot of the session
 * (`{ info, messages }`), which the shared OpenCode reducer turns into a
 * summary-only event; message bodies never leave this host. The snapshot is a
 * private temp file that the detached client deletes once it has read it, so a
 * report survives OpenCode exiting; a sweep at startup removes any snapshot an
 * interrupted client left behind. session.deleted arrives after OpenCode
 * removed the session, so its SessionEnd is lifecycle-only (no snapshot, no
 * summary). A permission request or a question, and its answer, are
 * lifecycle-only too, and are reported for the root session, whose terminal
 * shows them; the client reads what is asked from the request's own fields.
 *
 * OpenCode gives a plugin only the messages since the last compaction. The
 * plugin saves what the reducer needs of the older ones when a compaction
 * starts, and puts them in front of every later snapshot.
 *
 * Work happens off the session's critical path: every report is
 * fire-and-forget, writes are asynchronous, and any failure is swallowed.
 * The cleanup `setup()` returns waits (bounded) for reports in flight so the
 * final Stop reaches the client. Reports for one session never overlap (a
 * report arriving mid-flight runs once the current one finishes, keeping only
 * the latest), tool reports are throttled per session, and subagent sessions
 * are never snapshotted. On a dispatched runner the plugin stays inert unless
 * that runner enabled hook telemetry (it exports
 * LCARS_TELEMETRY_CREDENTIALS_FILE).
 *
 * LCARS_INTEGRATION_ID=opencode
 * LCARS_INTEGRATION_VERSION=11
 */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import {
  attachNotices,
  detachNotices,
  noticesAttached,
  settleNotices,
} from './notices.js';

const TOOL_REPORT_INTERVAL_MS = 15000;
const SNAPSHOT_PREFIX = 'lcars-opencode-';
const STALE_SNAPSHOT_MS = 10 * 60 * 1000;
// Upper bound on how long shutdown waits for in-flight reports.
const DISPOSE_WAIT_MS = 5000;
// OpenCode sets the plugin up once per directory it has open and sends every
// copy the events of every session. The first copy in this list reports them;
// the others only keep up, and the next one takes over when it is disposed.
const COPIES = Symbol.for('agent-lcars.telemetry-copies');
// A copy leaves the sessions it knows here for the one that takes over: the
// next in the list, or a changed plugin that OpenCode sets up again in the same
// process. That copy may not know an idle session until its next turn.
const HANDOFF = Symbol.for('agent-lcars.notice-sessions');
const HANDOFF_MS = 10000;
// Settles, per session, once the client has recorded its first report. The
// client drops a wait for a session it has no state for. Copies share it: the
// client of one that was disposed may still be running.
const FIRST_REPORTS = Symbol.for('agent-lcars.first-reports');
// Lifecycle events outrank tool events when a report is queued behind one
// already in flight.
const PRIORITY = {
  PostToolUse: 0,
  UserPromptSubmit: 1,
  SessionStart: 1,
  Stop: 2,
  // An idle event follows a failed turn and must not replace it.
  StopFailure: 3,
  SessionEnd: 4,
};

function isTelemetryDisabledOnRunner() {
  return Boolean(
    process.env.LCARS_RUN_ID && !process.env.LCARS_TELEMETRY_CREDENTIALS_FILE,
  );
}

function lcarsBinary() {
  const local = join(homedir(), '.local', 'bin', 'lcars');
  return existsSync(local) ? local : 'lcars';
}

/** Hands the payload to a detached client that outlives this process and
 *  owns (deletes) the snapshot. Resolves once stdin is written; false when
 *  the client could not be started. `onExit` runs once a started client has
 *  finished. */
function runHook(payload, onExit = () => undefined) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(lcarsBinary(), ['hook', 'opencode'], {
        detached: true,
        stdio: ['pipe', 'ignore', 'ignore'],
      });
    } catch {
      resolve(false);
      return;
    }
    child.on('error', () => {
      onExit();
      resolve(false);
    });
    child.on('exit', () => onExit());
    child.stdin.on('error', () => undefined);
    child.stdin.end(payload, () => {
      child.unref();
      resolve(true);
    });
  });
}

/** `lcars runner resume` writes the same file for a session it imports. */
function historyFile(sessionID) {
  return join(
    homedir(),
    '.local/state/agent-lcars/opencode-history',
    `${sessionID}.json`,
  );
}

/** What the OpenCode reducer reads of a message, without its text. */
function outline({ id, type, time, model, tokens, cost, content }) {
  const tools = (Array.isArray(content) ? content : [])
    .filter((part) => part?.type === 'tool')
    .map(({ type, name, tool, time, input, state }) => {
      const isPlan = (name ?? tool)?.toLowerCase() === 'todowrite';
      return {
        type,
        name,
        tool,
        time,
        ...(isPlan && { input }),
        state: { time: state?.time, ...(isPlan && { input: state?.input }) },
      };
    });
  return { id, type, time, model, tokens, cost, content: tools };
}

/** Keeps the messages of each session that a compaction dropped. */
function createHistory() {
  const seen = new Map();

  async function load(sessionID) {
    try {
      const saved = await readFile(historyFile(sessionID), 'utf8');
      return JSON.parse(saved).messages.map(outline);
    } catch {
      return [];
    }
  }

  return {
    /** The whole session: what was dropped, then the current messages. */
    async complete(sessionID, current) {
      let messages = current;
      if (current.some((message) => message?.type === 'compaction')) {
        const earlier = seen.get(sessionID) ?? (await load(sessionID));
        const ids = new Set(current.map(({ id }) => id));
        const overlap = earlier.findIndex(({ id }) => ids.has(id));
        messages = [
          ...(overlap < 0 ? earlier : earlier.slice(0, overlap)),
          ...current,
        ];
      }
      seen.set(sessionID, messages.map(outline));
      return messages;
    },
    async save(sessionID) {
      const file = historyFile(sessionID);
      const draft = `${file}.${process.pid}`;
      await mkdir(dirname(file), { recursive: true, mode: 0o700 });
      await writeFile(
        draft,
        JSON.stringify({ messages: seen.get(sessionID) }),
        {
          mode: 0o600,
        },
      );
      await rename(draft, file);
    },
    async forget(sessionID) {
      seen.delete(sessionID);
      await rm(historyFile(sessionID), { force: true });
    },
  };
}

async function sweepStaleSnapshots() {
  const root = tmpdir();
  const cutoff = Date.now() - STALE_SNAPSHOT_MS;
  for (const name of await readdir(root)) {
    if (!name.startsWith(SNAPSHOT_PREFIX)) continue;
    const dir = join(root, name);
    try {
      if ((await stat(dir)).mtimeMs < cutoff) {
        await rm(dir, { recursive: true, force: true });
      }
    } catch {
      // Another process removed it, or it is not ours to remove.
    }
  }
}

function createTelemetryReporter({
  fallbackDirectory,
  loadSession,
  loadDirectory,
  leads,
}) {
  sweepStaleSnapshots().catch(() => undefined);
  const lastToolReport = new Map();
  const childSessions = new Set();
  const inFlight = new Set();
  const queued = new Map();
  // Running report() calls; dispose/cleanup waits for them.
  const pending = new Set();
  // session.deleted fires after OpenCode removed the session and its
  // messages, so its end report is lifecycle-only, built from the event.
  const deletedInfo = new Map();
  // Where each session works. The deleted event does not say.
  const directories = new Map();
  const firstReports = (globalThis[FIRST_REPORTS] ??= new Map());

  /** Whether a client took the report; `onExit` runs once it is done. */
  async function snapshotAndReport(
    hookEventName,
    sessionID,
    occurredAt,
    onExit,
  ) {
    if (hookEventName === 'SessionEnd' && deletedInfo.has(sessionID)) {
      const info = deletedInfo.get(sessionID);
      deletedInfo.delete(sessionID);
      const cwd =
        info?.directory ??
        info?.location?.directory ??
        directories.get(sessionID) ??
        fallbackDirectory;
      directories.delete(sessionID);
      // No transcript: the client ships an end event without a summary.
      await runHook(
        JSON.stringify({
          hook_event_name: 'SessionEnd',
          session_id: sessionID,
          cwd,
        }),
        onExit,
      ).catch(() => undefined);
      return true;
    }
    let scratch;
    try {
      const loaded = await loadSession(sessionID);
      if (!loaded) return false;
      const { info, messages } = loaded;
      if (!info) return false;
      if (info.parentID) {
        // The client skips subagents; do not pay for their history.
        childSessions.add(sessionID);
        return false;
      }
      if (!Array.isArray(messages)) return false;
      scratch = await mkdtemp(join(tmpdir(), SNAPSHOT_PREFIX));
      const snapshot = join(scratch, 'export.json');
      await writeFile(snapshot, JSON.stringify({ info, messages }), {
        mode: 0o600,
      });
      const cwd =
        info.directory ?? info.location?.directory ?? fallbackDirectory;
      const started = await runHook(
        JSON.stringify({
          hook_event_name: hookEventName,
          session_id: sessionID,
          cwd,
          transcript_path: snapshot,
          occurred_at: occurredAt,
        }),
        onExit,
      );
      if (started) scratch = undefined;
      return started;
    } catch {
      // Telemetry must never disturb the session.
      return false;
    } finally {
      if (scratch) {
        await rm(scratch, { recursive: true, force: true }).catch(
          () => undefined,
        );
      }
    }
  }

  async function report(hookEventName, sessionID) {
    if (typeof sessionID !== 'string' || sessionID.length === 0) return;
    if (childSessions.has(sessionID)) return;
    const occurredAt = new Date().toISOString();
    if (hookEventName === 'PostToolUse') {
      const now = Date.now();
      if (
        now - (lastToolReport.get(sessionID) ?? 0) <
        TOOL_REPORT_INTERVAL_MS
      ) {
        return;
      }
      lastToolReport.set(sessionID, now);
    }
    if (inFlight.has(sessionID)) {
      const existing = queued.get(sessionID);
      if (!existing || PRIORITY[hookEventName] >= PRIORITY[existing.name]) {
        queued.set(sessionID, { name: hookEventName, occurredAt });
      }
      return;
    }
    inFlight.add(sessionID);
    let recorded = () => undefined;
    let taken = firstReports.has(sessionID);
    if (!taken) {
      firstReports.set(
        sessionID,
        new Promise((resolve) => {
          recorded = resolve;
        }),
      );
    }
    try {
      let next = { name: hookEventName, occurredAt };
      while (next) {
        queued.delete(sessionID);
        const started = await snapshotAndReport(
          next.name,
          sessionID,
          next.occurredAt,
          recorded,
        );
        taken ||= started;
        next = queued.get(sessionID);
      }
    } finally {
      inFlight.delete(sessionID);
      if (!taken) {
        // No client took it: the next report is the first.
        firstReports.delete(sessionID);
        recorded();
      }
    }
  }

  function hold(work) {
    const running = work.catch(() => undefined);
    pending.add(running);
    void running.finally(() => pending.delete(running));
  }

  function track(hookEventName, sessionID) {
    if (!leads()) return;
    hold(report(hookEventName, sessionID));
  }

  /**
   * Reports a prompt or its answer for a root session. A prompt's `request`
   * holds the session that asks (the root or its subagent), a promise of the
   * directory it asked from, and what it asked.
   */
  function reportWait(hookEventName, sessionID, request) {
    if (!leads()) return;
    const occurredAt = new Date().toISOString();
    const send = async () => {
      await firstReports.get(sessionID);
      // The client places a session by its directory, so one whose own
      // directory is unknown is not reported.
      const subagent = request && request.asker !== sessionID;
      const cwd = await (request?.directory ?? loadDirectory(sessionID));
      if (!cwd && !subagent) return;
      await runHook(
        JSON.stringify({
          hook_event_name: hookEventName,
          session_id: sessionID,
          ...request?.asked,
          // The client leaves out what a subagent asks when it works outside
          // the allowlist, so it needs the subagent's directory, or none.
          cwd,
          ...(subagent && { agent_id: request.asker }),
          occurred_at: occurredAt,
        }),
      );
    };
    hold(send());
  }

  async function drain() {
    let timer;
    await Promise.race([
      Promise.allSettled([...pending]),
      new Promise((resolve) => {
        timer = setTimeout(resolve, DISPOSE_WAIT_MS);
      }),
    ]);
    clearTimeout(timer);
  }

  return {
    childSessions,
    deletedInfo,
    directories,
    track,
    reportWait,
    hold,
    drain,
  };
}

export default {
  id: 'lcars-telemetry',
  async setup(ctx) {
    if (isTelemetryDisabledOnRunner()) {
      return undefined;
    }

    const startedSessions = new Set();
    const reportedPrompts = new Set();
    const fallbackDirectory = ctx.location?.directory;
    const loadDirectory = async (sessionID) => {
      const info = await ctx.session.get({ sessionID });
      return info?.directory ?? info?.location?.directory;
    };
    const history = createHistory();
    const readMessages = async (sessionID) =>
      history.complete(sessionID, await ctx.session.context({ sessionID }));
    const copies = (globalThis[COPIES] ??= []);
    const leads = () => copies[0] === takeOver;
    const {
      childSessions,
      deletedInfo,
      directories,
      track,
      reportWait,
      hold,
      drain,
    } = createTelemetryReporter({
      fallbackDirectory,
      leads,
      loadSession: async (sessionID) => {
        const info = await ctx.session.get({ sessionID });
        if (!info) return undefined;
        if (info.parentID) return { info, messages: [] };
        return { info, messages: await readMessages(sessionID) };
      },
      loadDirectory,
    });

    function ensureStarted(sessionID) {
      if (
        typeof sessionID !== 'string' ||
        sessionID.length === 0 ||
        childSessions.has(sessionID) ||
        startedSessions.has(sessionID)
      ) {
        return;
      }
      startedSessions.add(sessionID);
      track('SessionStart', sessionID);
    }

    const parents = new Map();
    // Requests waiting on a person, by root session, oldest first. The session
    // works again only once none is left.
    const waiting = new Map();

    function rootOf(sessionID) {
      let root = sessionID;
      for (let depth = 0; parents.has(root) && depth < 32; depth++)
        root = parents.get(root);
      return root;
    }

    function openWait(hookEventName, sessionID, requestID, asked) {
      if (typeof sessionID !== 'string' || !requestID) return;
      const root = rootOf(sessionID);
      const open = waiting.get(root) ?? new Map();
      const request = {
        hookEventName,
        asker: sessionID,
        // Looked up once: a session moved later still asked from here.
        directory: loadDirectory(sessionID).catch(() => undefined),
        asked,
      };
      open.set(requestID, request);
      waiting.set(root, open);
      reportWait(hookEventName, root, request);
    }

    function closeWait(sessionID, requestID) {
      if (typeof sessionID !== 'string') return;
      const root = rootOf(sessionID);
      const open = waiting.get(root);
      const shown = [...(open?.keys() ?? [])].at(-1);
      if (!open?.delete(requestID)) return;
      const next = [...open.values()].at(-1);
      if (next) {
        // The request reported last was answered; show one that still waits.
        if (shown === requestID) reportWait(next.hookEventName, root, next);
        return;
      }
      waiting.delete(root);
      reportWait('ElicitationResult', root);
    }

    // Notices OpenCode holds in a session's inbox, by inbox item.
    const queuedNotices = new Map();

    async function submitNotice(sessionID, { ids, text }) {
      const item = await ctx.session.synthetic({
        sessionID,
        text,
        description: 'LCARS notice',
        delivery: 'steer',
      });
      // The delivered event can come before this call returns.
      if (reportedPrompts.has(item.id)) settleNotices(sessionID, ids, true);
      else queuedNotices.set(item.id, ids);
    }

    // What each session is doing now; a lookup below can answer out of order.
    const sessionStates = new Map();

    /** Attaches a top-level session for event notices, or updates its state. */
    async function reportState(sessionID) {
      if (!noticesAttached(sessionID)) {
        const info = await ctx.session.get({ sessionID });
        if (!info || info.parentID) return;
        // Deleted, or the plugin was disposed, during the lookup.
        if (!sessionStates.has(sessionID) || ac.signal.aborted) return;
        // An idle session has no other event to tell it.
        const directory = info.directory ?? info.location?.directory;
        if (directory) directories.set(sessionID, directory);
      }
      attachNotices(
        'opencode',
        sessionID,
        sessionStates.get(sessionID),
        (frame) => submitNotice(sessionID, frame),
      );
    }
    function trackState(sessionID, state) {
      if (process.env.LCARS_RUN_ID) return;
      if (typeof sessionID !== 'string' || childSessions.has(sessionID)) return;
      sessionStates.set(sessionID, state);
      if (!leads()) return;
      reportState(sessionID).catch(() => undefined);
    }

    // The success event names neither the tool nor its input.
    const toolCalls = new Map();

    /** Adds what `lcars hook notice` prints for a completed tool to the
     *  running turn. The client admits a session by its directory, so one
     *  whose own directory is unknown gets nothing. */
    async function addToolContext(sessionID, call, content) {
      if (!leads()) return;
      if (process.env.LCARS_RUN_ID || childSessions.has(sessionID)) return;
      const info = await ctx.session.get({ sessionID });
      const cwd = info?.directory ?? info?.location?.directory;
      if (!cwd || info.parentID) return;
      const payload = JSON.stringify({
        hook_event_name: 'PostToolUse',
        session_id: sessionID,
        cwd,
        tool_name: call.name,
        tool_input: call.input,
        tool_response: (Array.isArray(content) ? content : [])
          .filter((part) => part?.type === 'text')
          .map((part) => part.text)
          .join('\n'),
      });
      const child = spawn(lcarsBinary(), ['hook', 'notice'], {
        stdio: ['pipe', 'pipe', 'ignore'],
      });
      let out = '';
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk) => {
        out += chunk;
      });
      child.on('close', () => {
        if (!out.trim()) return;
        void (async () => {
          const text = JSON.parse(out).hookSpecificOutput.additionalContext;
          await ctx.session.synthetic({
            sessionID,
            text,
            description: 'LCARS notice',
            delivery: 'steer',
          });
        })().catch(() => undefined);
      });
      child.on('error', () => undefined);
      child.stdin.on('error', () => undefined);
      child.stdin.end(payload);
    }

    const ac = new AbortController();
    const handleEvent = (event) => {
      const data = event?.data ?? {};
      const sessionID = data.sessionID ?? data.info?.id ?? data.id;
      // A move names the new directory in its data.
      const directory = data.location?.directory ?? event?.location?.directory;
      if (typeof data.sessionID === 'string' && directory)
        directories.set(sessionID, directory);
      switch (event?.type) {
        case 'session.created': {
          const parentID = data.parentID ?? data.info?.parentID;
          if (parentID) {
            if (typeof sessionID === 'string') {
              childSessions.add(sessionID);
              parents.set(sessionID, parentID);
            }
            return;
          }
          ensureStarted(sessionID);
          trackState(sessionID, 'idle');
          return;
        }
        case 'session.execution.started':
          ensureStarted(sessionID);
          trackState(sessionID, 'working');
          return;
        case 'session.inbox.delivered': {
          const notices = queuedNotices.get(data.inboxID);
          if (notices) {
            queuedNotices.delete(data.inboxID);
            settleNotices(sessionID, notices, true);
          }
          const promptKey = data.inboxID ?? `${sessionID}:prompt`;
          if (!reportedPrompts.has(promptKey)) {
            reportedPrompts.add(promptKey);
            ensureStarted(sessionID);
            track('UserPromptSubmit', sessionID);
          }
          return;
        }
        case 'session.tool.input.started':
          toolCalls.set(data.id, { name: data.name });
          return;
        case 'session.tool.called': {
          const call = toolCalls.get(data.id);
          if (call) call.input = data.input;
          return;
        }
        case 'session.tool.failed':
          toolCalls.delete(data.id);
          return;
        case 'session.tool.success': {
          const call = toolCalls.get(data.id);
          toolCalls.delete(data.id);
          ensureStarted(sessionID);
          // Another tool finishing beside an open prompt does not answer it.
          if (!waiting.has(rootOf(sessionID))) track('PostToolUse', sessionID);
          if (call) {
            addToolContext(sessionID, call, data.content).catch(
              () => undefined,
            );
          }
          return;
        }
        case 'permission.asked':
          openWait('PermissionRequest', data.sessionID, data.id, {
            tool_name: data.action,
            tool_input: { resources: data.resources },
            message: data.message,
          });
          return;
        case 'permission.replied':
          closeWait(data.sessionID, data.requestID);
          return;
        // The question tool asks through a form.
        case 'form.created':
          openWait('Elicitation', data.form?.sessionID, data.form?.id, {
            form: { title: data.form?.title, fields: data.form?.fields },
          });
          return;
        case 'form.replied':
        case 'form.cancelled':
          closeWait(data.sessionID, data.id);
          return;
        case 'session.execution.failed':
          ensureStarted(sessionID);
          waiting.delete(sessionID);
          track('StopFailure', sessionID);
          trackState(sessionID, 'idle');
          return;
        case 'session.idle':
        case 'session.execution.succeeded':
        case 'session.execution.interrupted':
          ensureStarted(sessionID);
          waiting.delete(sessionID);
          track('Stop', sessionID);
          trackState(sessionID, 'idle');
          return;
        case 'session.compaction.started':
          // The compaction runs beside the turn, so its messages are still here.
          if (!leads() || childSessions.has(sessionID)) return;
          hold(readMessages(sessionID).then(() => history.save(sessionID)));
          return;
        case 'session.deleted': {
          const parentID = data.parentID ?? data.info?.parentID;
          if (parentID) {
            if (typeof sessionID === 'string') childSessions.add(sessionID);
            return;
          }
          if (!leads()) directories.delete(sessionID);
          else if (typeof sessionID === 'string') {
            deletedInfo.set(sessionID, data.info ?? data);
            hold(history.forget(sessionID));
          }
          sessionStates.delete(sessionID);
          detachNotices(sessionID);
          track('SessionEnd', sessionID);
          return;
        }
        default:
          return;
      }
    };

    let eventLoop;
    if (typeof ctx.event?.subscribe === 'function') {
      eventLoop = (async () => {
        try {
          for await (const event of ctx.event.subscribe({
            signal: ac.signal,
          })) {
            handleEvent(event);
          }
        } catch {
          // Subscription closed on abort/shutdown.
        }
      })();
    }

    /** Starts reporting, with the sessions the last reporting copy knew. */
    function takeOver() {
      const left = globalThis[HANDOFF];
      if (!left) return;
      delete globalThis[HANDOFF];
      for (const [sessionID, was] of left) {
        if (Date.now() - was.at >= HANDOFF_MS) continue;
        trackState(sessionID, sessionStates.get(sessionID) ?? was.state);
      }
    }
    copies.push(takeOver);
    if (leads()) takeOver();

    return async () => {
      // Let queued microtasks on the event iterable deliver final execution
      // events before aborting the subscription and draining in-flight hooks.
      await Promise.resolve();
      await Promise.resolve();
      ac.abort();
      const led = leads();
      copies.splice(copies.indexOf(takeOver), 1);
      if (led) {
        const left = (globalThis[HANDOFF] ??= new Map());
        // Also those whose lookup is still running, so not attached yet.
        for (const [sessionID, state] of sessionStates) {
          detachNotices(sessionID);
          left.set(sessionID, { state, at: Date.now() });
        }
        copies[0]?.();
      }
      if (eventLoop) await eventLoop.catch(() => undefined);
      await drain();
    };
  },
};
