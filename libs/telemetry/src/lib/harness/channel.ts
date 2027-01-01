import { type AgentPipeline } from '@agent-lcars/dispatch-contracts';

import { type HarnessGap } from './harness-gap';
import { type HostHarness } from './host-harness';

/** How a message enters a session that a person started. */
export interface InteractiveChannel {
  /**
   * Where the message is handed over:
   * - `in-process`: code the harness loads submits it.
   * - `app-server`: Codex's daemon, or a second app server that shares the
   *   thread store.
   * - `agentapi`: Antigravity's own command, which works only with the
   *   environment that Antigravity gives a tool command.
   */
  readonly transport: 'in-process' | 'app-server' | 'agentapi';
  /** The call that adds a message to a running turn. */
  readonly steer: string | HarnessGap;
  /** The call that starts a turn in a session waiting at its prompt. */
  readonly wake: string;
  /** The harness records an ID the caller chose, so a repeat is detectable. */
  readonly echoesMessageId: boolean;
}

/** How the runner's driver talks to a session it started
 * (docs/lifecycle/provider-drive.md#provider-drive). */
export interface DriveChannel {
  /** The command whose protocol the driver speaks. */
  readonly mode: string;
  /** The message that adds input to a running turn. */
  readonly steer: string;
  /** The message that ends a running turn. */
  readonly interrupt: string;
  /** The harness records an ID the caller chose, so a repeat is detectable. */
  readonly echoesMessageId: boolean;
}

export interface HarnessChannel {
  readonly interactive: InteractiveChannel;
  readonly drive: DriveChannel;
}

/**
 * Exercised on 2026-12-25 with claude 2.1.358, codex 0.180.0, opencode 2.6.7,
 * agy 1.6.4 and pi 1.11.0. OpenClaw 2026.12.11 is read from its plugin SDK.
 */
export const HARNESS_CHANNEL: Readonly<
  Record<AgentPipeline, HarnessChannel> &
    Record<HostHarness, Pick<HarnessChannel, 'interactive'>>
> = {
  claude: {
    interactive: {
      transport: 'in-process',
      steer: '$.prompt.submit({ text, wait: false })',
      wake: '$.prompt.submit({ text, wait: false })',
      echoesMessageId: false,
    },
    drive: {
      mode: 'claude --print --input-format stream-json --output-format stream-json',
      steer: 'user message with a uuid',
      interrupt: 'control_request interrupt',
      echoesMessageId: true,
    },
  },
  codex: {
    interactive: {
      transport: 'app-server',
      // Only in the app server that holds the thread: the host's daemon,
      // when it runs one. A terminal client without it holds its own.
      steer: 'turn/steer',
      wake: 'thread/queue/add',
      echoesMessageId: true,
    },
    drive: {
      mode: 'codex app-server',
      steer: 'turn/steer',
      interrupt: 'turn/interrupt',
      echoesMessageId: true,
    },
  },
  opencode: {
    interactive: {
      transport: 'in-process',
      steer: "ctx.session.synthetic({ id, delivery: 'steer' })",
      wake: "ctx.session.synthetic({ id, delivery: 'steer' })",
      echoesMessageId: true,
    },
    drive: {
      mode: 'opencode serve',
      steer: 'POST /api/session/{id}/prompt with delivery steer',
      interrupt: 'POST /api/session/{id}/interrupt',
      echoesMessageId: true,
    },
  },
  agy: {
    interactive: {
      transport: 'agentapi',
      steer: {
        gap: 'agy 1.6.4: agentapi send-message was exercised only on an idle conversation. A running turn takes context from the PreInvocation hook. session/prompt over agy acp runs in its own process, and a session open in a terminal never learns of that turn.',
      },
      wake: 'agentapi send-message',
      echoesMessageId: false,
    },
    drive: {
      mode: 'agy acp',
      steer: 'session/prompt',
      interrupt: 'session/cancel',
      echoesMessageId: false,
    },
  },
  pi: {
    interactive: {
      transport: 'in-process',
      steer:
        "pi.sendMessage(message, { deliverAs: 'steer', triggerTurn: true })",
      wake: 'pi.sendMessage(message, { triggerTurn: true })',
      echoesMessageId: false,
    },
    drive: {
      mode: 'pi --mode rpc',
      steer: 'steer',
      interrupt: 'abort',
      echoesMessageId: false,
    },
  },
  openclaw: {
    interactive: {
      transport: 'in-process',
      steer: {
        gap: 'OpenClaw 2026.12.11: enqueueSessionEvent waits in the session queue behind a running turn.',
      },
      wake: 'api.runtime.system.enqueueSessionEvent(text, { agentId, sessionKey, expectedTarget })',
      echoesMessageId: false,
    },
  },
};
