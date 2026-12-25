import { isDispatchPipeline } from '@agent-lcars/dispatch-contracts';

/** Whether new runs of `pipeline` use its driver instead of the one-shot CLI
 * (docs/lifecycle-systems.md#rollout). */
export function isRunnerDriveArmed(
  pipeline: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  return (
    isDispatchPipeline(pipeline) &&
    env[`AGENT_LCARS_RUNNER_DRIVE_${pipeline.toUpperCase()}_ARMED`] === 'true'
  );
}
