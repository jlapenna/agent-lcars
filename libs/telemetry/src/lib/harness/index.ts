import { type AgentPipeline } from '@agent-lcars/dispatch-contracts';

import { HARNESS_ATTENTION } from './attention';
import { HARNESS_CHANNEL } from './channel';
import { HARNESS_CLI } from './cli';
import { HARNESS_CONTEXT } from './context';
import { HARNESS_INTEGRATION } from './integration';
import { HARNESS_LIFECYCLE } from './lifecycle';
import { HARNESS_SUBAGENTS } from './subagents';
import { HARNESS_TERMINAL } from './terminal';
import { HARNESS_TRANSCRIPT } from './transcript';

export * from './attention';
export * from './channel';
export * from './cli';
export * from './context';
export * from './harness-gap';
export * from './host-harness';
export * from './integration';
export * from './lifecycle';
export * from './subagents';
export * from './terminal';
export * from './transcript';

/**
 * How the harnesses differ, one table per topic
 * (docs/hooks-telemetry-design.md §3.1). To add a capability, add a facet file
 * and one line here, in alphabetical order; every facet must cover every
 * pipeline, and every host harness unless it describes starting one.
 */
export const HARNESS_CAPABILITIES = {
  attention: HARNESS_ATTENTION,
  channel: HARNESS_CHANNEL,
  cli: HARNESS_CLI,
  context: HARNESS_CONTEXT,
  integration: HARNESS_INTEGRATION,
  lifecycle: HARNESS_LIFECYCLE,
  subagents: HARNESS_SUBAGENTS,
  terminal: HARNESS_TERMINAL,
  transcript: HARNESS_TRANSCRIPT,
} as const satisfies Record<string, Readonly<Record<AgentPipeline, object>>>;
