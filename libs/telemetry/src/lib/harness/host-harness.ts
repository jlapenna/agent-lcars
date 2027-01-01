import {
  type AgentPipeline,
  DISPATCH_PIPELINES,
} from '@agent-lcars/dispatch-contracts';

/** A harness whose sessions LCARS hooks on a workstation. OpenClaw is not a
 * dispatch pipeline: a person's Gateway runs it, never an LCARS run. */
export type HostHarness = AgentPipeline | 'openclaw';

export const HOST_HARNESSES: readonly HostHarness[] = [
  ...DISPATCH_PIPELINES,
  'openclaw',
];
