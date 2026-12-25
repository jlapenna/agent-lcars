import { type AgentPipeline } from '@agent-lcars/dispatch-contracts';

import { type HarnessGap } from './harness-gap';

/** How a message enters a session that a person started. */
export interface InteractiveChannel {
  /**
   * Where the message is handed over:
   * - `in-process`: code the harness loads submits it.
   * - `app-server`: a second Codex app server shares the thread store.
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

export interface HarnessChannel {
  readonly interactive: InteractiveChannel;
}

/**
 * Exercised on 2026-12-25 with claude 2.1.358, codex 0.180.0, opencode 2.6.7
 * and agy 1.6.4. The Pi entry follows the 1.11.0 extension API and has not
 * been exercised in a session yet.
 */
export const HARNESS_CHANNEL: Readonly<Record<AgentPipeline, HarnessChannel>> =
  {
    claude: {
      interactive: {
        transport: 'in-process',
        steer: '$.prompt.submit({ text, wait: false })',
        wake: '$.prompt.submit({ text, wait: false })',
        echoesMessageId: false,
      },
    },
    codex: {
      interactive: {
        transport: 'app-server',
        steer: {
          gap: 'codex 0.180.0: turn/steer works only in the app server that holds the thread, and the terminal client holds its own.',
        },
        wake: 'thread/queue/add',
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
    },
    agy: {
      interactive: {
        transport: 'agentapi',
        steer: {
          gap: 'agy 1.6.4: agentapi send-message was exercised only on an idle conversation. A running turn takes context from the PreInvocation hook.',
        },
        wake: 'agentapi send-message',
        echoesMessageId: false,
      },
    },
    pi: {
      interactive: {
        transport: 'in-process',
        steer: "pi.sendUserMessage(text, { deliverAs: 'steer' })",
        wake: 'pi.sendUserMessage(text)',
        echoesMessageId: false,
      },
    },
  };
