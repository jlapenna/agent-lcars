import * as os from 'node:os';

import { executeEventsAgentCommand } from './events-agent-command';
import { serveMetrics } from './metrics';

/** `lcars events agent`, the host's long-running event delivery agent. */
export async function runEventsAgent(argv: string[]): Promise<never> {
  try {
    process.exitCode = await executeEventsAgentCommand(argv, {
      env: process.env,
      home: os.homedir(),
      stdout: (text) => process.stdout.write(text),
      stderr: (text) => process.stderr.write(text),
      serveMetrics,
      ...(process.argv[1] && { bundlePath: process.argv[1] }),
      stopSignal: () =>
        new Promise((resolve) => {
          process.once('SIGTERM', () => resolve());
          process.once('SIGINT', () => resolve());
        }),
    });
  } catch (error) {
    process.stderr.write(
      `lcars events agent: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exitCode = 1;
  }
  // Pub/Sub's channels can hold the event loop open after close.
  process.exit();
}
