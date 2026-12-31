import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as readline from 'node:readline';

import { HARNESS_TRANSCRIPT } from '@agent-lcars/telemetry';
import { Duration, PubSub } from '@google-cloud/pubsub';

import { canArchive } from '../archive/archive-host';
import {
  callHerdrCore,
  herdrCoreSocketPath,
  processStartIdentity,
} from '../hook/herdr-pane';
import {
  flusherBundlePath,
  HOOK_CLIENT_VERSION,
  spawnFlusher,
} from '../hook/hook-command';
import {
  DEFAULT_TELEMETRY_PROJECT_ID,
  loadHookClientConfig,
} from '../hook/hook-config';
import {
  listHookSessionStates,
  readHookSessionState,
} from '../hook/hook-state';
import { recordPaneChange } from '../hook/pane-event';
import {
  sessionMessagesAccepted,
  sessionMessagesPath,
} from '../session-messages-switch';
import { SESSION_STATE_DIRECTORY } from '../session-title-paths';
import { SHARER_TICK_MS } from '../transcript-sharer';
import {
  readTranscriptSharingConsent,
  transcriptSharingPath,
} from '../transcript-sharing-consent';
import { archiveRequestHandler } from './archive-request-handler';
import { bundleReplaced } from './bundle-watch';
import type { ChildAgent } from './child-supervisor';
import {
  codexDaemonSocket,
  sendCodexNotice,
  steerThroughDaemon,
  submitCodexNotice,
} from './codex-notice';
import { codexTerminalTargets } from './codex-target';
import { fileDeliveredStore } from './delivered-store';
import {
  DeliveryAgent,
  type DeliveryLog,
  type InboundDelivery,
} from './delivery-agent';
import {
  githubReader,
  openGithubPreviewListener,
} from './github-stream-process';
import { fileGithubStreamCheckpoints } from './github-stream-state';
import { GithubStreams } from './github-streams';
import {
  defaultRunFile,
  herdrCoreSend,
  resolveHcBinary,
} from './herdr-core-send';
import { HookNotices } from './hook-notices';
import { eventsSocketPath } from './local-protocol';
import {
  type EventsSocketServer,
  handleLocalRequest,
  serveEventsSocket,
  type UnsubscribeHook,
} from './local-socket-server';
import { DeliveryMetrics } from './metrics';
import { NativeChannels } from './native-channels';
import {
  type NoticesServer,
  noticesSocketPath,
  serveNotices,
} from './notices-server';
import {
  isOperatorMessageEntry,
  OPERATOR_MESSAGES_FILE,
  OperatorMessageHandler,
} from './operator-message-handler';
import { outlineSourceApi } from './outline-client';
import { outlineJobHandler } from './outline-job-handler';
import { openOutlineJobInbox } from './outline-job-inbox';
import { OutlineSource } from './outline-source';
import { fileOutlineTextHashes } from './outline-source-state';
import { SessionArchiveSupervisor } from './session-archive-supervisor';
import {
  fileSessionAttentionStore,
  SESSION_ATTENTION_FILE,
  SessionAttentionReporter,
} from './session-attention-reporter';
import {
  listRecentHookSessions,
  SESSION_REPORT_TICK_MS,
  SESSION_REPORTS_FILE,
  SessionReporter,
} from './session-reporter';
import {
  serviceAccountIdTokens,
  type SubscriptionForwarder,
  workApiSubscriptionForwarder,
} from './subscribe-forwarder';
import { fileSubscriptionLedger } from './subscription-ledger';
import { terminalStatusRecorder } from './terminal-status';
import { checkTerminalTarget } from './terminal-target';
import { openTimedJsonMap } from './timed-json-map';
import { TranscriptSharingSupervisor } from './transcript-sharing-supervisor';

export const EVENTS_AGENT_USAGE = `Usage: lcars events agent
       lcars events ensure   (start this host's agent service if it is stopped)

Runs this host's event delivery agent (#3538): pulls the host's Pub/Sub
subscription agent-events-<host>. A Claude Code, OpenCode or Pi session
attached over notices.sock gets a notice through its harness's own input API.
For any other session it waits until the session's herdr-core terminal still
runs that session and can receive a notice. At a prompt it submits the
notice and confirms a turn started. During a running Claude Code or Codex
turn it offers notices to a PostToolUse hook and acknowledges after that
hook writes its context response. It serves
\`lcars watch|watches|unwatch\` on a Unix socket only
this user can open, forwarding each request to the LCARS Work API as this
host's agent-events identity, and reports this host's sessions going idle
or ending to LCARS as lcars:session events. A long-running user service; it
serves Prometheus metrics on loopback.

Environment:
  LCARS_EVENTS_CREDENTIALS_FILE  the host's agent-events service-account key
                                 (default ~/.config/agent-lcars/events-key.json;
                                 without one the agent stays idle)
  LCARS_EVENTS_PROJECT_ID        Google Cloud project (default agent-lcars)
  LCARS_EVENTS_SUBSCRIPTION      subscription (default agent-events-<host>)
  LCARS_EVENTS_METRICS_PORT      loopback metrics port (default 9478)
  LCARS_EVENTS_SOCKET            local subscribe socket
                                 (default $XDG_RUNTIME_DIR/agent-lcars/events.sock)
  LCARS_CONSOLE_URL, LCARS_URL   the LCARS console (default https://lcars.jlapenna.net)
  LCARS_AUDIENCE                 Work API ID-token audience (default agent-lcars-work)
  AGENT_TELEMETRY_HOST           host name, as the telemetry hook reports it
  LCARS_OUTLINE_API_KEY          pike only: existing Agents account API key
  LCARS_OUTLINE_AGENT_USER_ID    pike only: expected Agents account UUID
  HC                             the herdr-core client (default ~/.local/bin/hc)`;

/** The host's key, installed the way the telemetry writer key is. */
export const EVENTS_KEY_FILE = path.join(
  '.config',
  'agent-lcars',
  'events-key.json',
);
export const DEFAULT_METRICS_PORT = 9478;
export const DEFAULT_CONSOLE_ORIGIN = 'https://lcars.jlapenna.net';
export const DEFAULT_WORK_AUDIENCE = 'agent-lcars-work';
const EVENTS_STATE_SUBDIRECTORY = 'events-agent';

export interface EventsAgentConfig {
  readonly host: string;
  readonly projectId: string;
  readonly subscription: string;
  /** Absent: no credential, so the agent is configured off and idles. */
  readonly credentialsFile?: string;
  /** Where the hook keeps session state; the agent reads it. */
  readonly stateDirectory: string;
  readonly metricsPort: number;
  readonly hc: string;
  /** Absent: the user has no runtime directory, so no local socket. */
  readonly socketPath?: string;
  /** The console the Work API is served from. */
  readonly consoleOrigin: string;
  /** The Work API's Google ID-token audience. */
  readonly audience: string;
}

export type EventsAgentConfigResult =
  | { readonly ok: true; readonly config: EventsAgentConfig }
  | { readonly ok: false; readonly error: string };

export function loadEventsAgentConfig(
  env: NodeJS.ProcessEnv,
  home: string,
  exists: (filePath: string) => boolean = (filePath) => fs.existsSync(filePath),
  hostname: () => string = os.hostname,
  uid: number | null = process.getuid?.() ?? null,
): EventsAgentConfigResult {
  const host = loadHookClientConfig({
    env,
    homeDirectory: home,
    hostname,
  }).host;
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/u.test(host)) {
    return {
      ok: false,
      error: `host ${JSON.stringify(host)} is not a delivery host name`,
    };
  }
  const rawPort = env['LCARS_EVENTS_METRICS_PORT']?.trim();
  const metricsPort = rawPort ? Number(rawPort) : DEFAULT_METRICS_PORT;
  if (
    !Number.isSafeInteger(metricsPort) ||
    metricsPort < 1 ||
    metricsPort > 65_535
  ) {
    return { ok: false, error: 'LCARS_EVENTS_METRICS_PORT must be a TCP port' };
  }
  const configuredKey = env['LCARS_EVENTS_CREDENTIALS_FILE']?.trim();
  const defaultKey = path.join(home, EVENTS_KEY_FILE);
  const credentialsFile = configuredKey
    ? exists(configuredKey)
      ? configuredKey
      : undefined
    : exists(defaultKey)
      ? defaultKey
      : undefined;
  const socketPath = eventsSocketPath(env, uid);
  return {
    ok: true,
    config: {
      host,
      projectId:
        env['LCARS_EVENTS_PROJECT_ID']?.trim() || DEFAULT_TELEMETRY_PROJECT_ID,
      subscription:
        env['LCARS_EVENTS_SUBSCRIPTION']?.trim() || `agent-events-${host}`,
      ...(credentialsFile && { credentialsFile }),
      stateDirectory: path.join(home, SESSION_STATE_DIRECTORY),
      metricsPort,
      hc: resolveHcBinary(env, home),
      ...(socketPath && { socketPath }),
      consoleOrigin:
        env['LCARS_CONSOLE_URL']?.trim() ||
        env['LCARS_URL']?.trim() ||
        DEFAULT_CONSOLE_ORIGIN,
      audience: env['LCARS_AUDIENCE']?.trim() || DEFAULT_WORK_AUDIENCE,
    },
  };
}

export interface PullHandlers {
  readonly onMessage: (message: InboundDelivery) => void;
  /** The stream closed for good; the agent opens a new one. */
  readonly onError: (error: Error) => void;
  /** A stream ended and the client is reopening it. */
  readonly onStreamRetry: () => void;
}

export interface PullSubscriber {
  close(): Promise<void>;
}

export type OpenPullSubscriber = (
  config: EventsAgentConfig,
  handlers: PullHandlers,
) => PullSubscriber;

/** Holds a streaming pull of the host's subscription with
 * `@google-cloud/pubsub`. The `lcars` bundle imports this module
 * only for `lcars events`, so other commands never evaluate the client. */
export const openPubSubSubscriber: OpenPullSubscriber = (config, handlers) => {
  const pubsub = new PubSub({
    projectId: config.projectId,
    keyFilename: config.credentialsFile,
  });
  const subscription = pubsub.subscription(config.subscription, {
    flowControl: { maxMessages: 64, allowExcessMessages: false },
    // Longer than a delivery is held while its session is busy.
    maxExtensionTime: Duration.from({ minutes: 30 }),
  });
  subscription.on('message', (message) => {
    handlers.onMessage({
      attributes: message.attributes,
      data: message.data,
      publishTime: new Date(message.publishTime.getTime()),
      ack: async () => {
        await message.ackWithResponse();
      },
      nack: async () => {
        await message.nackWithResponse();
      },
    });
  });
  subscription.on('error', (error) => handlers.onError(error));
  subscription.on('debug', (debug) => {
    if (/has ended with status/u.test(debug.message)) handlers.onStreamRetry();
  });
  return {
    close: async () => {
      await subscription.close();
      await pubsub.close();
    },
  };
};

export interface EventsAgentRuntime {
  readonly openSubscriber: OpenPullSubscriber;
  readonly agent: Pick<DeliveryAgent, 'handle'>;
  readonly metrics: DeliveryMetrics;
  readonly log: DeliveryLog;
  readonly now: () => number;
  readonly setInterval: (fn: () => void, ms: number) => () => void;
  readonly setTimeout: (fn: () => void, ms: number) => () => void;
}

export const HEALTH_TICK_MS = 30_000;
const REOPEN_INITIAL_MS = 5_000;
const REOPEN_MAX_MS = 5 * 60_000;

/**
 * Keeps a streaming pull open and feeds each message to the delivery agent.
 * A stream that closes with an error is reopened with backoff. The last
 * successful pull advances on every message, and on every health tick the
 * stream stayed open without a failure, so an idle subscription still shows
 * a healthy pull. Resolves a stop function.
 */
export function startPulling(
  config: EventsAgentConfig,
  runtime: EventsAgentRuntime,
): () => Promise<void> {
  const { metrics, log } = runtime;
  let subscriber: PullSubscriber | undefined;
  let stopped = false;
  let troubledSinceTick = false;
  let reopenDelay = REOPEN_INITIAL_MS;
  let cancelReopen: (() => void) | undefined;
  const markPulled = () => {
    metrics.lastSuccessfulPull = Math.floor(runtime.now() / 1000);
  };

  const open = () => {
    cancelReopen = undefined;
    if (stopped) return;
    troubledSinceTick = false;
    const current = runtime.openSubscriber(config, {
      onMessage: (message) => {
        if (current !== subscriber) return;
        markPulled();
        reopenDelay = REOPEN_INITIAL_MS;
        void runtime.agent.handle(message).catch((error: unknown) => {
          log({
            level: 'error',
            msg: 'delivery crashed',
            error: error instanceof Error ? error.name : 'error',
          });
        });
      },
      onError: (error) => {
        if (current !== subscriber) return;
        subscriber = undefined;
        metrics.streamOpen = 0;
        metrics.streamErrors += 1;
        troubledSinceTick = true;
        log({
          level: 'error',
          msg: 'streaming pull failed; reopening',
          error: error.name,
          code: (error as { code?: unknown }).code,
          reopenInMs: reopenDelay,
        });
        void current.close().catch(() => undefined);
        cancelReopen = runtime.setTimeout(open, reopenDelay);
        reopenDelay = Math.min(reopenDelay * 2, REOPEN_MAX_MS);
      },
      onStreamRetry: () => {
        if (current === subscriber) troubledSinceTick = true;
      },
    });
    subscriber = current;
    metrics.streamOpen = 1;
    log({
      level: 'info',
      msg: 'streaming pull open',
      subscription: config.subscription,
    });
  };

  const cancelTick = runtime.setInterval(() => {
    if (subscriber && !troubledSinceTick) {
      markPulled();
      reopenDelay = REOPEN_INITIAL_MS;
    }
    troubledSinceTick = false;
  }, HEALTH_TICK_MS);
  open();

  return async () => {
    stopped = true;
    cancelTick();
    cancelReopen?.();
    const current = subscriber;
    subscriber = undefined;
    metrics.streamOpen = 0;
    await current?.close();
  };
}

export function jsonLineLog(write: (line: string) => void): DeliveryLog {
  return (record) => {
    write(`${JSON.stringify({ time: new Date().toISOString(), ...record })}\n`);
  };
}

export interface EventsAgentProcess {
  readonly env: NodeJS.ProcessEnv;
  readonly home: string;
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
  readonly serveMetrics: (
    metrics: DeliveryMetrics,
    port: number,
  ) => Promise<{ close(): void }>;
  /** Resolves when the process is asked to stop. */
  readonly stopSignal: () => Promise<void>;
  /** The program file; the agent stops when it is replaced, and its service
   * starts the new one. */
  readonly bundlePath?: string;
  readonly openSubscriber?: OpenPullSubscriber;
  readonly serveSocket?: typeof serveEventsSocket;
  readonly createForwarder?: (
    config: EventsAgentConfig & { readonly credentialsFile: string },
  ) => SubscriptionForwarder;
  /** Starts the transcript sharer; the flusher bundle beside this one by
   * default. */
  readonly startSharer?: () => ChildAgent;
  readonly startArchiver?: () => ChildAgent;
}

/** `lcars-hook-flush.cjs share` as a child that stops with this agent. */
/** Caps the archiver's heap: it shares the service's memory limit. */
const ARCHIVER_HEAP = '--max-old-space-size=256';

function spawnFlusherMode(mode: string, ...nodeArgs: string[]): ChildAgent {
  const child = spawn(
    process.execPath,
    [...nodeArgs, flusherBundlePath(), mode],
    {
      stdio: ['pipe', 'pipe', 'inherit'],
    },
  );
  const lines = readline.createInterface({ input: child.stdout });
  // It may exit before a line reaches it.
  child.stdin.on('error', () => undefined);
  return {
    send: (line) => void child.stdin.write(`${line}\n`),
    onLine: (listener) => lines.on('line', listener),
    onExit: (listener) => {
      // `close`, not `exit`: every line it printed has been read by then.
      child.once('close', listener);
      child.once('error', listener);
    },
    stop: () => child.kill('SIGTERM'),
  };
}

export const spawnTranscriptSharer = () => spawnFlusherMode('share');
export const spawnSessionArchiver = () =>
  spawnFlusherMode('archive-sessions', ARCHIVER_HEAP);

export const workApiForwarderFor = (
  config: EventsAgentConfig & { readonly credentialsFile: string },
): SubscriptionForwarder =>
  workApiSubscriptionForwarder({
    origin: config.consoleOrigin,
    fetch: globalThis.fetch,
    idToken: serviceAccountIdTokens(config.credentialsFile, config.audience),
  });

/** Serves the local socket, counting and logging each request by outcome. */
async function openLocalSocket(
  config: EventsAgentConfig,
  forwarder: SubscriptionForwarder | undefined,
  serve: typeof serveEventsSocket,
  metrics: DeliveryMetrics,
  log: DeliveryLog,
  onUnsubscribe?: UnsubscribeHook,
  hooks?: HookNotices,
): Promise<EventsSocketServer | undefined> {
  if (!config.socketPath) {
    log({
      level: 'warn',
      msg: 'no runtime directory; lcars watch is unavailable',
    });
    return undefined;
  }
  return serve(
    config.socketPath,
    async (raw) => {
      const { request, response } = await handleLocalRequest(
        raw,
        forwarder,
        onUnsubscribe,
        hooks,
      );
      const op = request?.op ?? 'invalid';
      const outcome = response.ok ? 'ok' : response.error;
      metrics.countLocalRequest(op, outcome);
      if (request?.op === 'hook-notice' && response.ok) return response;
      log({
        level: response.ok ? 'info' : 'warn',
        msg: 'local request',
        op,
        outcome,
        ...(request && 'sessionId' in request && request.sessionId
          ? { sessionId: request.sessionId }
          : {}),
      });
      return response;
    },
    log,
  );
}

/** `lcars events agent`. Resolves an exit code once stopped. */
export async function executeEventsAgentCommand(
  argv: readonly string[],
  proc: EventsAgentProcess,
): Promise<number> {
  if (
    argv[0] !== 'events' ||
    argv[1] !== 'agent' ||
    argv.length > 3 ||
    (argv.length === 3 && argv[2] !== '--help')
  ) {
    proc.stderr(`${EVENTS_AGENT_USAGE}\n`);
    return 2;
  }
  if (argv[2] === '--help') {
    proc.stdout(`${EVENTS_AGENT_USAGE}\n`);
    return 0;
  }
  const loaded = loadEventsAgentConfig(proc.env, proc.home);
  if (!loaded.ok) {
    proc.stderr(`lcars events agent: ${loaded.error}\n`);
    return 2;
  }
  const { config } = loaded;
  const replaced = proc.bundlePath
    ? bundleReplaced(proc.bundlePath)
    : undefined;
  const log = jsonLineLog(proc.stdout);
  const metrics = new DeliveryMetrics();
  const server = await proc.serveMetrics(metrics, config.metricsPort);
  log({
    level: 'info',
    msg: 'events agent started',
    host: config.host,
    subscription: config.subscription,
    configured: config.credentialsFile !== undefined,
    metricsPort: config.metricsPort,
  });

  const { credentialsFile } = config;
  const baseForwarder = credentialsFile
    ? (proc.createForwarder ?? workApiForwarderFor)({
        ...config,
        credentialsFile,
      })
    : undefined;
  const githubStreams = baseForwarder
    ? new GithubStreams({
        forwarder: baseForwarder,
        api: githubReader(),
        checkpoints: fileGithubStreamCheckpoints(
          path.join(config.stateDirectory, EVENTS_STATE_SUBDIRECTORY),
        ),
        open: openGithubPreviewListener,
        metrics,
        log,
        now: Date.now,
      })
    : undefined;
  const forwarder = githubStreams?.forwarder ?? baseForwarder;
  if (githubStreams) {
    // One startup restore; failed registrations remain visible and retry on
    // their source. A failed list is reported and retried with bounded backoff.
    void githubStreams.restore().catch(() =>
      log({
        level: 'error',
        msg: 'could not restore GitHub stream registrations',
        component: 'github-stream',
      }),
    );
  }
  const hooks = new HookNotices();
  let activeAgent: DeliveryAgent | undefined;
  let socket: EventsSocketServer | undefined;
  try {
    socket = await openLocalSocket(
      config,
      forwarder,
      proc.serveSocket ?? serveEventsSocket,
      metrics,
      log,
      {
        latest: (id) => activeAgent?.lastSubscriptionRecord(id),
        cancel: (id, createdAt) =>
          activeAgent?.cancelSubscription(id, createdAt),
      },
      hooks,
    );
  } catch (error) {
    log({
      level: 'error',
      msg: 'could not open the local subscribe socket',
      error: error instanceof Error ? error.message : String(error),
    });
    await githubStreams?.stop();
    server.close();
    return 1;
  }

  const archiving = new SessionArchiveSupervisor({
    wanted: () => canArchive(proc.env, proc.home),
    start: proc.startArchiver ?? spawnSessionArchiver,
    metrics,
    log,
    now: Date.now,
  });
  let stop: (() => Promise<void>) | undefined;
  let notices: NoticesServer | undefined;
  let stopReporting: (() => void) | undefined;
  let stopOutline: (() => Promise<void>) | undefined;
  if (config.credentialsFile && forwarder) {
    metrics.configured = 1;
    const socketPath = herdrCoreSocketPath(proc.env, proc.home);
    const eventsState = path.join(
      config.stateDirectory,
      EVENTS_STATE_SUBDIRECTORY,
    );
    const findCodex = codexTerminalTargets(socketPath);
    const reporterCodex = codexTerminalTargets(socketPath, 1000);
    const readSession = (id: string) =>
      readHookSessionState(config.stateDirectory, id);
    const listSessions = () => listHookSessionStates(config.stateDirectory);
    const localCodex = path.join(proc.home, '.local', 'bin', 'codex');
    const codex = fs.existsSync(localCodex) ? localCodex : 'codex';
    const checkTarget = (sessionId: string, lookup = findCodex) =>
      checkTerminalTarget(
        {
          readSession,
          listSessions,
          findCodex: lookup,
          getTerminal: (address) =>
            callHerdrCore(socketPath, 'terminal.get', { terminal: address }),
          processStart: (pid) => processStartIdentity(pid),
        },
        sessionId,
      );
    const outlineKey = proc.env['LCARS_OUTLINE_API_KEY'];
    const outlineUserId = proc.env['LCARS_OUTLINE_AGENT_USER_ID'];
    let outline: Parameters<typeof outlineJobHandler>[0]['outline'];
    if (config.host === 'pike' && outlineKey && outlineUserId) {
      // A corrupt inbox or hash state disables Outline intake on this host.
      // Ordinary terminal notices can still progress.
      try {
        const report = forwarder.reportOutline;
        const observe = forwarder.observeOutline;
        const source = new OutlineSource({
          api: outlineSourceApi(outlineKey),
          agentUserId: outlineUserId,
          hashes: fileOutlineTextHashes(eventsState),
          sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
          report: async (input) => {
            const result = await report(input);
            if (!result.ok) {
              log({
                component: 'outline-source',
                stage: 'report',
                outcome: result.error,
              });
              throw new Error('Outline source report failed');
            }
            log({
              component: 'outline-source',
              stage: 'authorize',
              outcome: input.outcome,
              noticeId: input.noticeId,
              agentCreated: input.agentCreated,
              queued: result.value.delivered,
            });
          },
          observe: async (id, created) => {
            if (!(await observe(id, created)).ok)
              throw new Error('Outline observation report failed');
            log({
              component: 'outline-source',
              stage: 'observe',
              outcome: created ? 'agent-created' : 'foreign-document',
              documentId: id,
            });
          },
        });
        outline = { source, inbox: openOutlineJobInbox(eventsState) };
        metrics.outlineConfigured = 1;
      } catch {
        metrics.outlineSourcesFailed = 1;
        log({
          component: 'outline-source',
          stage: 'restore',
          outcome: 'failed',
        });
      }
    }
    const native = new NativeChannels({
      now: Date.now,
      setTimeout: (fn, ms) => {
        const handle = setTimeout(fn, ms);
        return () => clearTimeout(handle);
      },
    });
    metrics.attachedSessions = () => native.counts();
    if (config.socketPath) {
      try {
        notices = await serveNotices(
          noticesSocketPath(config.socketPath),
          native,
          log,
        );
        metrics.noticesSocketUp = 1;
      } catch (error) {
        // Every session then gets its notices as an unattached one does.
        log({
          level: 'error',
          msg: 'could not open the notices socket',
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    const agent = new DeliveryAgent({
      host: config.host,
      checkTarget,
      hooks,
      native: {
        submit: native.submit.bind(native),
        target: (sessionId) => {
          const session = readSession(sessionId);
          // The target check refuses an ended session.
          return session?.lastKind === 'end'
            ? undefined
            : native.target(sessionId, session?.runtime);
        },
      },
      sendCodex: (id, ids, since, render) =>
        sendCodexNotice(codex, id, ids, since, render),
      steerCodex: (id, ids, since, render) =>
        steerThroughDaemon(
          codexDaemonSocket(proc.env, proc.home),
          id,
          ids,
          since,
          render,
        ),
      send: (address, text, condition) =>
        herdrCoreSend(defaultRunFile, config.hc, address, text, condition),
      codexSubmissions: fileDeliveredStore(
        eventsState,
        Date.now,
        'codex-submissions.json',
      ),
      delivered: fileDeliveredStore(eventsState),
      subscriptions: fileSubscriptionLedger(eventsState),
      onUndeliverable: async (delivery) => {
        // Only Outline has a fallback; the delivery agent logs the rest.
        if (!delivery.event.key.startsWith('outline:doc:')) return;
        if (
          !forwarder.fallbackOutline ||
          !(await forwarder.fallbackOutline(delivery.deliveryId)).ok
        )
          throw new Error('Outline fallback could not be queued');
      },
      metrics,
      log,
      now: Date.now,
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    });
    activeAgent = agent;
    const messagesFile = sessionMessagesPath(proc.home);
    const messagesAccepted = () => sessionMessagesAccepted(messagesFile);
    metrics.operatorMessagesAccepted = messagesAccepted;
    const operatorMessages = new OperatorMessageHandler({
      host: config.host,
      accepted: messagesAccepted,
      checkTarget,
      send: (address, text, condition) =>
        herdrCoreSend(defaultRunFile, config.hc, address, text, condition),
      sendCodex: (id, ids, since, render) =>
        submitCodexNotice(codex, id, ids, since, render),
      ...(forwarder.reportSessionMessage && {
        report: forwarder.reportSessionMessage,
      }),
      ledger: openTimedJsonMap({
        filePath: path.join(eventsState, OPERATOR_MESSAGES_FILE),
        field: 'messages',
        isValid: isOperatorMessageEntry,
        at: (entry) => entry.at,
      }),
      metrics,
      log,
      now: Date.now,
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      next: (message) => agent.handle(message),
    });
    const archiveRequests = archiveRequestHandler({
      host: config.host,
      request: (request) => archiving.request(request),
      log,
      now: Date.now,
      next: operatorMessages.handle,
    });
    const handler = outlineJobHandler({
      host: config.host,
      ...(outline ? { outline } : {}),
      delivered: fileDeliveredStore(
        eventsState,
        Date.now,
        'outline-processed.json',
      ),
      metrics,
      log,
      now: Date.now,
      deliver: archiveRequests,
    });
    if (outline) {
      handler.pump();
      const timer = setInterval(handler.pump, 1_000);
      stopOutline = async () => {
        clearInterval(timer);
        await handler.stop();
      };
    }
    stop = startPulling(config, {
      openSubscriber: proc.openSubscriber ?? openPubSubSubscriber,
      agent: handler,
      metrics,
      log,
      now: Date.now,
      setInterval: (fn, ms) => {
        const handle = setInterval(fn, ms);
        return () => clearInterval(handle);
      },
      setTimeout: (fn, ms) => {
        const handle = setTimeout(fn, ms);
        return () => clearTimeout(handle);
      },
    });
    // Both reporters look at the same sessions in one tick; each terminal
    // is checked once.
    const tickChecks = new Map<string, ReturnType<typeof checkTarget>>();
    const checkOncePerTick = (id: string) => {
      let check = tickChecks.get(id);
      if (!check) {
        check = checkTarget(id, reporterCodex);
        tickChecks.set(id, check);
      }
      return check;
    };
    const reportAttention = forwarder.reportSessionAttention;
    const attention =
      reportAttention &&
      new SessionAttentionReporter({
        listSessions: () =>
          listRecentHookSessions(config.stateDirectory, Date.now()),
        readSession,
        checkTarget: checkOncePerTick,
        getTerminal: (address) =>
          callHerdrCore(socketPath, 'terminal.get', { terminal: address }),
        onLook: terminalStatusRecorder({
          record: async ({ sessionId, runtime }, change, occurredAt) => {
            if (!runtime) return false;
            const recorded = await recordPaneChange(
              {
                stateDirectory: config.stateDirectory,
                host: config.host,
                clientVersion: HOOK_CLIENT_VERSION,
                randomId: () => crypto.randomUUID(),
              },
              { sessionId, agent: HARNESS_TRANSCRIPT[runtime].agent },
              change,
              occurredAt,
            );
            if (
              recorded &&
              loadHookClientConfig({ homeDirectory: proc.home, env: proc.env })
                .writer
            )
              spawnFlusher(proc.env);
            return recorded;
          },
          metrics,
          log,
          now: Date.now,
        }),
        report: reportAttention,
        store: fileSessionAttentionStore(
          path.join(eventsState, SESSION_ATTENTION_FILE),
        ),
        metrics,
        log,
        now: Date.now,
      });
    const reporter = new SessionReporter({
      listSessions: () =>
        listRecentHookSessions(config.stateDirectory, Date.now()),
      checkTarget: checkOncePerTick,
      report: (sessionId, kind, occurredAt) =>
        forwarder.reportSession(sessionId, kind, occurredAt),
      reported: fileDeliveredStore(eventsState, Date.now, SESSION_REPORTS_FILE),
      metrics,
      log,
      now: Date.now,
    });
    const reportTimer = setInterval(() => {
      tickChecks.clear();
      const crashed = (msg: string) => (error: unknown) => {
        log({
          level: 'error',
          msg,
          error: error instanceof Error ? error.name : 'error',
        });
      };
      void reporter.tick().catch(crashed('session report tick crashed'));
      void attention?.tick().catch(crashed('session attention tick crashed'));
      void operatorMessages
        .tick()
        .catch(crashed('operator message report tick crashed'));
    }, SESSION_REPORT_TICK_MS);
    stopReporting = () => clearInterval(reportTimer);
  } else {
    log({
      level: 'info',
      msg: 'no agent-events credential on this host; idle',
    });
  }

  // Standing transcript consent needs no agent-events credential: the sharer
  // writes with the host's telemetry writer.
  const consentFile = transcriptSharingPath(proc.home);
  const sharing = new TranscriptSharingSupervisor({
    consentStands: () =>
      readTranscriptSharingConsent(consentFile) !== undefined,
    start: proc.startSharer ?? spawnTranscriptSharer,
    metrics,
    log,
    now: Date.now,
  });
  const tickChildren = () => {
    sharing.tick();
    archiving.tick();
  };
  tickChildren();
  const childTimer = setInterval(tickChildren, SHARER_TICK_MS);

  let upgradeTimer: NodeJS.Timeout | undefined;
  const upgraded = new Promise<'upgraded'>((resolve) => {
    if (!replaced) return;
    upgradeTimer = setInterval(() => {
      if (replaced()) resolve('upgraded');
    }, HEALTH_TICK_MS);
  });
  const reason = await Promise.race([
    proc.stopSignal().then(() => 'signal' as const),
    upgraded,
  ]);
  clearInterval(upgradeTimer);
  log({ level: 'info', msg: 'events agent stopping', reason });
  clearInterval(childTimer);
  sharing.stop();
  archiving.stop();
  stopReporting?.();
  await githubStreams?.stop();
  await stop?.();
  await stopOutline?.();
  await notices?.close();
  await socket?.close();
  server.close();
  return 0;
}
