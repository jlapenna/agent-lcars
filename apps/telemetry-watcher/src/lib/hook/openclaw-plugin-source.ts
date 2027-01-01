import { OPENCODE_NOTICES_MODULE } from './opencode-plugin-source';

const PLUGIN = String.raw`// LCARS_INTEGRATION_VERSION=1
// Written by: lcars integration install openclaw
// Contract: docs/hooks-telemetry-design.md section 5.6 in jlapenna/agent-lcars.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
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
    // By conversation, { agentId, sessionKey, generation, id, ended }. Outlives
    // the Gateway, after which an idle conversation has no event, and a reset,
    // so that the next conversation never gets the LCARS session ID of this one.
    let opened;
    const remembered = () => (opened ??= state.openKeyedStoreV2({
      namespace: 'conversations', maxEntries: 500, defaultTtlMs: REMEMBER_MS,
    }));
    const live = new Map();
    const running = new Map();
    const lastTool = new Map();
    const reports = new Map();

    const followed = ({ agentId, sessionId, sessionKey }) =>
      Boolean(sessionId && sessionKey) && agents.has(agentId) &&
      !sessionKey.includes(':subagent:');
    const keyOf = ({ agentId, sessionKey }) => agentId + ' ' + sessionKey;
    const idOf = ctx => live.get(keyOf(ctx))?.id ?? ctx.sessionId;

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
    // A session key outlives a reset, and /new can keep even the session ID.
    const capture = ({ agentId, sessionKey }) =>
      system.captureSessionGeneration({ agentId, sessionKey });
    const same = (a, b) => Boolean(a && b) && a.sessionId === b.sessionId &&
      (a.lifecycleRevision ?? null) === (b.lifecycleRevision ?? null);

    function attach(key, activity) {
      const { id, agentId, sessionKey } = live.get(key);
      attachNotices('openclaw', id, activity, async ({ ids, text }) => {
        // The target first: a reset after it makes OpenClaw refuse the notice.
        const expectedTarget = await system
          .captureSessionEventTarget(agentId, sessionKey).catch(() => undefined);
        const generation = await capture({ agentId, sessionKey });
        const conversation = live.get(key);
        const current = conversation?.id === id && same(conversation.generation, generation);
        if (!current || !expectedTarget) {
          settleNotices(id, ids, false);
          if (!current && conversation?.id === id) await end(key, 'reset');
          return;
        }
        const receipt = system.enqueueSessionEvent(text, { agentId, sessionKey, expectedTarget });
        settleNotices(id, ids, (await receipt.accepted).ok);
      });
    }
    async function end(key, reason) {
      const conversation = live.get(key);
      if (!conversation) return;
      const { id } = conversation;
      live.delete(key);
      running.delete(key);
      lastTool.delete(key);
      detachNotices(id);
      submit('SessionEnd', id, { reason });
      await remembered().register(key, { ...conversation, ended: true });
    }

    api.registerService({
      id: 'lcars-notices',
      async start() {
        for (const { key, value } of await remembered().entries()) {
          if (value.ended || !agents.has(value.agentId) || live.has(key)) continue;
          const generation = await capture(value);
          if (live.has(key)) continue;
          live.set(key, value);
          // The plugin may have been off when the conversation was reset.
          if (same(value.generation, generation)) attach(key, 'idle');
          else await end(key, 'reset');
        }
      },
      stop() {
        for (const { id } of live.values()) detachNotices(id);
        live.clear();
      },
    });
    // Fires for each model call; the first one starts the turn.
    api.on('model_call_started', async ({ runId }, ctx) => {
      const key = keyOf(ctx);
      if (!followed(ctx) || running.get(key) === runId) return;
      running.set(key, runId);
      const { agentId, sessionId, sessionKey } = ctx;
      const generation = await capture(ctx);
      if (!generation) return submit('UserPromptSubmit', idOf(ctx));
      let conversation = live.get(key) ?? await remembered().lookup(key);
      if (!conversation || conversation.ended || !same(conversation.generation, generation)) {
        const last = conversation?.generation.sessionId;
        await end(key, 'reset');
        // A notice for the conversation before /new may still be on its way.
        const id = last === generation.sessionId
          ? sessionId + '-' + randomUUID().slice(0, 8) : sessionId;
        conversation = { agentId, sessionKey, generation, id };
        running.set(key, runId);
        submit('SessionStart', id);
      }
      live.set(key, conversation);
      submit('UserPromptSubmit', conversation.id);
      attach(key, 'working');
      await remembered().register(key, conversation);
    });
    api.on('after_tool_call', (_, ctx) => {
      if (!followed(ctx)) return;
      const now = Date.now();
      if (now - (lastTool.get(keyOf(ctx)) ?? 0) < TOOL_REPORT_INTERVAL_MS) return;
      lastTool.set(keyOf(ctx), now);
      submit('PostToolUse', idOf(ctx));
    });
    api.on('agent_end', (event, ctx) => {
      if (!followed(ctx)) return;
      const key = keyOf(ctx);
      running.delete(key);
      if (live.has(key)) attach(key, 'idle');
      if (event.error) submit('StopFailure', idOf(ctx));
      else submit('Stop', idOf(ctx));
    });
    api.on('session_end', async ({ reason }, ctx) => {
      // The conversation goes on after these, and so do its watches.
      if (!followed(ctx) || ['shutdown', 'restart'].includes(reason)) return;
      const key = keyOf(ctx);
      const conversation = live.get(key);
      if (conversation?.generation.sessionId !== ctx.sessionId) return;
      if (reason !== 'compaction') return end(key, reason);
      // Compaction can give the conversation a new OpenClaw session ID.
      const generation = await capture(ctx);
      if (!generation || generation.sessionId === ctx.sessionId) return;
      const moved = { ...conversation, generation };
      live.set(key, moved);
      await remembered().register(key, moved);
    });
    // Only a command on this host can reach its LCARS events agent.
    api.on('resolve_exec_env', (event, ctx) =>
      event.host === 'gateway' && followed(ctx)
        ? { OPENCLAW_SESSION_ID: idOf(ctx) }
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
