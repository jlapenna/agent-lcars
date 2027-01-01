import { OPENCODE_NOTICES_MODULE } from './opencode-plugin-source';

const PLUGIN = String.raw`// LCARS_INTEGRATION_VERSION=1
// Written by: lcars integration install openclaw
// Contract: docs/hooks-telemetry-design.md section 5.6 in jlapenna/agent-lcars.
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const TOOL_REPORT_INTERVAL_MS = 15000;
const REMEMBER_MS = 30 * 24 * 60 * 60 * 1000;

export default {
  id: 'lcars-telemetry',
  name: 'LCARS telemetry',
  description: 'Reports chosen agents to LCARS and delivers their event notices.',
  register(api) {
    if (api.registrationMode && api.registrationMode !== 'full') return;
    const agents = new Set(api.pluginConfig?.agents ?? []);
    if (agents.size === 0) return;
    const local = join(homedir(), '.local', 'bin', 'lcars');
    const binary = existsSync(local) ? local : 'lcars';
    const { system, state } = api.runtime;
    // Survives a Gateway restart, after which an idle session has no event.
    let opened;
    const remembered = () => (opened ??= state.openKeyedStoreV2({
      namespace: 'sessions', maxEntries: 500, defaultTtlMs: REMEMBER_MS,
    }));
    // Session ID to { agentId, sessionKey, generation }, for attached sessions.
    const sessions = new Map();
    const running = new Set();
    const lastTool = new Map();
    const reports = new Map();

    const followed = ({ agentId, sessionId, sessionKey }) =>
      Boolean(sessionId && sessionKey) && agents.has(agentId) &&
      !sessionKey.includes(':subagent:');

    // In order within a session; one session never waits for another.
    function submit(event, sessionId, extra = {}) {
      const body = JSON.stringify({
        hook_event_name: event,
        session_id: sessionId,
        occurred_at: new Date().toISOString(),
        ...extra,
      });
      const report = (reports.get(sessionId) ?? Promise.resolve()).then(() => new Promise(resolve => {
        const child = spawn(binary, ['hook', 'openclaw'], {
          stdio: ['pipe', 'ignore', 'ignore'], timeout: 5000, killSignal: 'SIGKILL',
        });
        child.once('error', resolve);
        child.once('close', resolve);
        child.stdin.on('error', () => {});
        child.stdin.end(body);
      })).catch(() => {}).then(() => {
        if (reports.get(sessionId) === report) reports.delete(sessionId);
      });
      reports.set(sessionId, report);
    }
    // A session key outlives a reset, and /clear keeps even the session ID.
    const capture = ({ agentId, sessionKey }) =>
      system.captureSessionGeneration({ agentId, sessionKey });
    const same = (a, b) => Boolean(a && b) && a.sessionId === b.sessionId &&
      (a.lifecycleRevision ?? null) === (b.lifecycleRevision ?? null);

    const ofConversation = ({ agentId, sessionKey }) => [...sessions].filter(
      ([, session]) => session.agentId === agentId && session.sessionKey === sessionKey);

    function attach(sessionId, activity) {
      attachNotices('openclaw', sessionId, activity, async ({ ids, text }) => {
        const session = sessions.get(sessionId);
        if (!session) return settleNotices(sessionId, ids, false);
        const { agentId, sessionKey } = session;
        // The target first: a reset after it makes OpenClaw refuse the notice.
        const expectedTarget = await system
          .captureSessionEventTarget(agentId, sessionKey).catch(() => undefined);
        const current = same(session.generation, await capture(session));
        if (!current || !expectedTarget) {
          settleNotices(sessionId, ids, false);
          if (!current) await end(sessionId, 'reset');
          return;
        }
        const receipt = system.enqueueSessionEvent(text, { agentId, sessionKey, expectedTarget });
        settleNotices(sessionId, ids, (await receipt.accepted).ok);
      });
    }
    async function end(sessionId, reason) {
      sessions.delete(sessionId);
      running.delete(sessionId);
      lastTool.delete(sessionId);
      detachNotices(sessionId);
      submit('SessionEnd', sessionId, { reason });
      await remembered().delete(sessionId);
    }

    api.registerService({
      id: 'lcars-notices',
      async start() {
        for (const { key, value } of await remembered().entries()) {
          if (!followed({ ...value, sessionId: key }) || sessions.has(key)) continue;
          // The plugin may have been off when the conversation was reset.
          if (!same(value.generation, await capture(value))) await end(key, 'reset');
          else if (!sessions.has(key)) {
            sessions.set(key, value);
            attach(key, 'idle');
          }
        }
      },
      stop() {
        for (const sessionId of sessions.keys()) detachNotices(sessionId);
        sessions.clear();
      },
    });
    api.on('session_start', (_, ctx) => {
      if (followed(ctx)) submit('SessionStart', ctx.sessionId);
    });
    // Fires for each model call; the first one starts the turn.
    api.on('model_call_started', async (_, ctx) => {
      if (!followed(ctx) || running.has(ctx.sessionId)) return;
      const { agentId, sessionId, sessionKey } = ctx;
      running.add(sessionId);
      const generation = await capture(ctx);
      const known = await remembered().lookup(sessionId);
      if (known && !same(known.generation, generation)) await end(sessionId, 'reset');
      for (const [id, session] of ofConversation(ctx)) {
        if (!same(session.generation, generation)) await end(id, 'reset');
      }
      running.add(sessionId);
      submit('UserPromptSubmit', sessionId);
      if (!generation) return;
      const session = { agentId, sessionKey, generation };
      sessions.set(sessionId, session);
      attach(sessionId, running.has(sessionId) ? 'working' : 'idle');
      await remembered().register(sessionId, session);
    });
    api.on('after_tool_call', (_, ctx) => {
      if (!followed(ctx)) return;
      const now = Date.now();
      if (now - (lastTool.get(ctx.sessionId) ?? 0) < TOOL_REPORT_INTERVAL_MS) return;
      lastTool.set(ctx.sessionId, now);
      submit('PostToolUse', ctx.sessionId);
    });
    api.on('agent_end', (event, ctx) => {
      if (!followed(ctx)) return;
      const { sessionId } = ctx;
      running.delete(sessionId);
      if (sessions.has(sessionId)) attach(sessionId, 'idle');
      if (event.error) submit('StopFailure', sessionId);
      else submit('Stop', sessionId);
    });
    api.on('session_end', async ({ reason }, ctx) => {
      // The conversation goes on after these, and so do its watches.
      if (!followed(ctx) || ['shutdown', 'restart'].includes(reason)) return;
      // Also the IDs this conversation had before a compaction.
      const ended = ofConversation(ctx)
        .filter(([, session]) => session.generation.sessionId === ctx.sessionId);
      if (reason !== 'compaction') {
        for (const id of new Set([ctx.sessionId, ...ended.map(([id]) => id)])) await end(id, reason);
        return;
      }
      // Compaction can move the conversation to a new session ID.
      const generation = await capture(ctx);
      if (!generation || generation.sessionId === ctx.sessionId) return;
      for (const [id, session] of ended) {
        const moved = { ...session, generation };
        sessions.set(id, moved);
        await remembered().register(id, moved);
      }
    });
    // Only a command on this host can reach its LCARS events agent.
    api.on('resolve_exec_env', (event, ctx) =>
      event.host === 'gateway' && followed(ctx)
        ? { OPENCLAW_SESSION_ID: ctx.sessionId }
        : undefined);
  },
};
`;

/** What `lcars integration install openclaw` writes, by file name. */
export const OPENCLAW_PLUGIN_FILES = {
  'package.json': `${JSON.stringify(
    {
      name: '@agent-lcars/openclaw-lcars-telemetry',
      version: '1.0.0',
      private: true,
      type: 'module',
      openclaw: { extensions: ['./index.js'] },
    },
    null,
    2,
  )}\n`,
  'openclaw.plugin.json': `${JSON.stringify(
    {
      id: 'lcars-telemetry',
      name: 'LCARS telemetry',
      description:
        'Reports chosen agents to LCARS and delivers their event notices.',
      activation: { onStartup: true },
      configSchema: {
        type: 'object',
        additionalProperties: false,
        properties: { agents: { type: 'array', items: { type: 'string' } } },
      },
    },
    null,
    2,
  )}\n`,
  // Last, so the plugin never loads beside a missing manifest. It carries the
  // shared attach client, like the Pi extension.
  'index.js': `${PLUGIN}\n${OPENCODE_NOTICES_MODULE}`,
} as const;
