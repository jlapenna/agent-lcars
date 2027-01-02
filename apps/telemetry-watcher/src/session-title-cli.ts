import { spawnSync } from 'node:child_process';
import * as os from 'node:os';

import { executeCoverageCommand } from './lib/archive/coverage';
import {
  archiveExclusionsPath,
  executeExclusionCommand,
} from './lib/archive/exclusions';
import type { MarkResult } from './lib/archive/mark-deleted';
import {
  executeArchivedSessionsCommand,
  executeSessionListCommand,
  executeSessionSearchCommand,
} from './lib/archived-sessions-command';
import {
  defaultArtifactCommandDeps,
  executeArtifactCommand,
} from './lib/artifact/artifact-command';
import { executeCommentCommand } from './lib/comment-command';
import { executeEventsEnsureCommand } from './lib/events/start-service';
import {
  defaultHookCommandDependencies,
  executeHookCommand,
  flusherBundlePath,
} from './lib/hook/hook-command';
import { loadHookClientConfig } from './lib/hook/hook-config';
import { executeIntegrationCommand } from './lib/hook/integration';
import {
  defaultInvestigateCommandDeps,
  executeInvestigateCommand,
} from './lib/investigate-command';
import {
  executeOpenclawCommand,
  openclawStateDirectory,
} from './lib/openclaw-sessions';
import {
  defaultSessionEventsCommandDeps,
  executeSessionEventsCommand,
  retiredSessionForm,
  WATCH_COMMANDS,
} from './lib/session-events-command';
import {
  executeSessionMessagesCommand,
  sessionMessagesPath,
} from './lib/session-messages-switch';
import { executeSessionTitleAnnotationCommand } from './lib/session-title-annotation-command';
import {
  executeSessionShareCommand,
  transcriptSharingPath,
} from './lib/transcript-sharing-consent';
import { defaultWorkCommandDeps, executeWorkCommand } from './lib/work-command';

// The bundle target (`session-title-cli`) builds CJS, which cannot execute a
// top-level `await` -- the `work` dispatch is async (it calls the LCARS API
// and, for status --watch, polls), so it runs inside an IIFE instead.
void (async () => {
  const argv = process.argv.slice(2);
  if (argv[0] === 'events' && argv[1] === 'ensure' && argv.length === 2) {
    process.exitCode = await executeEventsEnsureCommand({
      env: process.env,
      stdout: (line) => process.stdout.write(`${line}\n`),
      stderr: (line) => process.stderr.write(`${line}\n`),
    });
    return;
  }
  if (argv[0] === 'events') {
    // eslint-disable-next-line no-restricted-syntax -- loaded on demand: other `lcars` commands must not evaluate the Pub/Sub client.
    const { runEventsAgent } = await import('./lib/events/run-events-agent');
    await runEventsAgent(argv);
  }
  if (argv[0] === 'artifact') {
    process.exitCode = await executeArtifactCommand(
      argv.slice(1),
      defaultArtifactCommandDeps(process.env),
    );
    return;
  }
  if (argv[0] === 'comment') {
    process.exitCode = await executeCommentCommand(
      argv.slice(1),
      defaultSessionEventsCommandDeps(process.env),
    );
    return;
  }
  if (argv[0] === 'session' && argv[1] === 'share') {
    const home = os.homedir();
    process.exitCode = executeSessionShareCommand(argv.slice(2), {
      filePath: transcriptSharingPath(home),
      allowlist: loadHookClientConfig({ homeDirectory: home }).repos,
      now: () => new Date(),
      out: (line) => process.stdout.write(`${line}\n`),
      err: (line) => process.stderr.write(`${line}\n`),
    });
    return;
  }
  if (
    argv[0] === 'session' &&
    (argv[1] === 'exclude' || argv[1] === 'include')
  ) {
    const home = os.homedir();
    process.exitCode = executeExclusionCommand(argv[1], argv.slice(2), {
      filePath: archiveExclusionsPath(home),
      home,
      cwd: process.cwd(),
      out: (line) => process.stdout.write(`${line}\n`),
      err: (line) => process.stderr.write(`${line}\n`),
    });
    return;
  }
  if (argv[0] === 'session' && argv[1] === 'coverage') {
    process.exitCode = executeCoverageCommand(argv.slice(2), {
      env: process.env,
      home: os.homedir(),
      now: Date.now,
      out: (line) => process.stdout.write(`${line}\n`),
      err: (line) => process.stderr.write(`${line}\n`),
    });
    return;
  }
  if (argv[0] === 'session' && (argv[1] === 'list' || argv[1] === 'search')) {
    const execute =
      argv[1] === 'list'
        ? executeSessionListCommand
        : executeSessionSearchCommand;
    process.exitCode = await execute(argv.slice(2), {
      ...defaultWorkCommandDeps(process.env),
      output: process.stdout,
      err: (line) => process.stderr.write(`${line}\n`),
    });
    return;
  }
  if (argv[0] === 'session' && (argv[1] === 'show' || argv[1] === 'delete')) {
    process.exitCode = await executeArchivedSessionsCommand(
      argv[1],
      argv.slice(2),
      {
        ...defaultWorkCommandDeps(process.env),
        mark: (sessionId) => {
          const { status, stdout } = spawnSync(
            process.execPath,
            [flusherBundlePath(), 'mark-deleted', sessionId],
            { encoding: 'utf8', timeout: 60_000 },
          );
          if (status !== 0)
            throw new Error(
              'The session could not be marked as deleted. This needs a host with the LCARS telemetry key.',
            );
          return JSON.parse(stdout) as MarkResult;
        },
        output: process.stdout,
        err: (line) => process.stderr.write(`${line}\n`),
      },
    );
    return;
  }
  if (argv[0] === 'session' && argv[1] === 'messages') {
    process.exitCode = executeSessionMessagesCommand(argv.slice(2), {
      filePath: sessionMessagesPath(os.homedir()),
      now: () => new Date(),
      out: (text) => process.stdout.write(text),
      err: (text) => process.stderr.write(text),
    });
    return;
  }
  if (argv[0] === 'session' && argv[1] === 'openclaw') {
    // `read | head` closes the pipe early.
    process.stdout.on('error', (error: NodeJS.ErrnoException) => {
      if (error.code !== 'EPIPE') throw error;
    });
    process.exitCode = executeOpenclawCommand(argv.slice(2), {
      stateDirectory: openclawStateDirectory(process.env, os.homedir()),
      out: (text) => process.stdout.write(text),
      err: (text) => process.stderr.write(text),
    });
    return;
  }
  if (argv[0] === 'session' && argv[1] === 'archive') {
    // Keep storage credentials and clients in the existing flusher bundle.
    const child = spawnSync(
      process.execPath,
      [flusherBundlePath(), 'archive', ...argv.slice(2)],
      {
        stdio: 'inherit',
        timeout: argv[4] === '--follow' ? 0 : 120_000,
      },
    );
    process.exitCode = child.status === 0 ? 0 : 1;
    return;
  }
  if ((WATCH_COMMANDS as readonly string[]).includes(argv[0] ?? '')) {
    // Talks to this host's events agent over its local socket; the agent
    // holds the host's credential and forwards to LCARS.
    process.exitCode = await executeSessionEventsCommand(
      argv,
      defaultSessionEventsCommandDeps(process.env),
    );
    return;
  }
  const retired =
    argv[0] === 'session' ? retiredSessionForm(argv[1] ?? '') : undefined;
  if (retired !== undefined) {
    process.stderr.write(`${retired}\n`);
    process.exitCode = 2;
    return;
  }
  if (argv[0] === 'investigate') {
    const result = await executeInvestigateCommand(
      argv.slice(1),
      defaultInvestigateCommandDeps(process.env),
    );
    process.exitCode = result.ok ? 0 : 1;
    return;
  }
  if (argv[0] === 'hook') {
    // Runtime hook entry (docs/hooks-telemetry-design.md). Exit 0 whatever
    // happened: a hook that fails or prints would degrade the agent, and
    // `hook-command.ts` already recorded the decision in hook.log.
    await executeHookCommand(argv.slice(1), defaultHookCommandDependencies());
    process.exitCode = 0;
    return;
  }
  if (argv[0] === 'integration') {
    // Operator command: installs/removes the runtime hook entries and the
    // launcher stub they call (docs/hooks-telemetry-design.md §4.7).
    process.exitCode = executeIntegrationCommand(argv.slice(1));
    return;
  }
  if (argv[0] === 'work') {
    // `executeWorkCommand` already writes its own usage/error lines to
    // stderr through `WorkCommandDeps.stderr` -- printing `result.usage`
    // again here would just duplicate that line.
    const result = await executeWorkCommand(
      argv.slice(1),
      defaultWorkCommandDeps(process.env),
    );
    process.exitCode = result.ok ? 0 : 1;
    return;
  }

  const result = executeSessionTitleAnnotationCommand(argv);
  if (result.usage) {
    // Covers both an explicit --help/-h/no-argv request and every
    // invalid-command result -- an agent that ran this CLI wrong learns the
    // whole surface right here instead of having to go find docs.
    process.stderr.write(`${result.usage}\n`);
  }
  if (!result.ok) {
    // Keep failures useful to a shell while never disclosing titles, paths,
    // session ids, or platform/filesystem details.
    process.stderr.write('session title command failed\n');
    process.exitCode = 1;
  }
})();
