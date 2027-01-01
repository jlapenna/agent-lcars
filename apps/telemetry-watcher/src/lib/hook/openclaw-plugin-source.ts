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
    const attached = new Set();
    const running = new Set();
    const lastTool = new Map();
    let pending = Promise.resolve();

    const followed = ({ agentId, sessionId, sessionKey }) =>
      Boolean(sessionId && sessionKey) && agents.has(agentId) &&
      !sessionKey.includes(':subagent:');

    function submit(event, sessionId, extra = {}) {
      const body = JSON.stringify({
        hook_event_name: event,
        session_id: sessionId,
        occurred_at: new Date().toISOString(),
        ...extra,
      });
      pending = pending.then(() => new Promise(resolve => {
        const child = spawn(binary, ['hook', 'openclaw'], {
          stdio: ['pipe', 'ignore', 'ignore'], timeout: 5000, killSignal: 'SIGKILL',
        });
        child.once('error', resolve);
        child.once('close', resolve);
        child.stdin.on('error', () => {});
        child.stdin.end(body);
      })).catch(() => {});
    }
    function attach({ agentId, sessionId, sessionKey }, activity) {
      attached.add(sessionId);
      attachNotices('openclaw', sessionId, activity, async ({ ids, text }) => {
        const expectedTarget = await system.captureSessionEventTarget(agentId, sessionKey);
        const receipt = system.enqueueSessionEvent(text, { agentId, sessionKey, expectedTarget });
        settleNotices(sessionId, ids, (await receipt.accepted).ok);
      });
    }

    api.registerService({
      id: 'lcars-notices',
      async start() {
        for (const { key, value } of await remembered().entries()) {
          const session = { ...value, sessionId: key };
          if (followed(session) && !attached.has(key)) attach(session, 'idle');
        }
      },
      stop() {
        for (const sessionId of attached) detachNotices(sessionId);
        attached.clear();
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
      attach(ctx, 'working');
      submit('UserPromptSubmit', sessionId);
      await remembered().register(sessionId, { agentId, sessionKey });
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
      running.delete(ctx.sessionId);
      attach(ctx, 'idle');
      if (event.error) submit('StopFailure', ctx.sessionId);
      else submit('Stop', ctx.sessionId);
    });
    api.on('session_end', async ({ reason }, ctx) => {
      // The conversation goes on after these, and so do its watches.
      if (!followed(ctx) || ['shutdown', 'restart', 'compaction'].includes(reason)) return;
      const { sessionId } = ctx;
      running.delete(sessionId);
      lastTool.delete(sessionId);
      attached.delete(sessionId);
      detachNotices(sessionId);
      submit('SessionEnd', sessionId, { reason });
      await remembered().delete(sessionId);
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
