import * as path from 'node:path';

import { MAX_ARTIFACT_LIST_LIMIT } from '@agent-lcars/work';
import { z } from 'zod';

import {
  ARTIFACT_CLI_USAGE,
  defaultArtifactCommandDeps,
  executeArtifactCommand,
} from '../artifact/artifact-command';
import { provisionedRcloneConfig } from '../artifact/garage-adapter';
import { createArtifactTransport } from '../artifact/transport';
import {
  defaultSessionEventsCommandDeps,
  dispatchedRun,
  executeSessionEventsCommand,
  sessionEventsUsage,
} from '../session-events-command';
import { executeSessionTitleAnnotationCommand } from '../session-title-annotation-command';
import {
  defaultWorkCommandDeps,
  executeWorkCommand,
  WORK_CLI_USAGE,
} from '../work-command';

/** What one `lcars` command printed, and its exit code. */
export interface CommandOutcome {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

export type LcarsCommandRunner = (
  argv: readonly string[],
  env: NodeJS.ProcessEnv,
) => Promise<CommandOutcome>;

/** Runs one `lcars` command's own function in process and collects what it
 *  prints: the server's stdout carries the protocol. */
export const runLcarsCommand: LcarsCommandRunner = async (argv, env) => {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const usage = new Set([
    ARTIFACT_CLI_USAGE,
    WORK_CLI_USAGE,
    sessionEventsUsage(),
  ]);
  const io = {
    stdout: (line: string) => void stdout.push(line),
    stderr: (line: string) => {
      if (!usage.has(line)) stderr.push(line);
    },
  };
  let exitCode: number;
  switch (argv[0]) {
    case 'artifact':
      exitCode = await executeArtifactCommand(argv.slice(1), {
        ...defaultArtifactCommandDeps(env),
        ...io,
      });
      break;
    case 'work': {
      const result = await executeWorkCommand(argv.slice(1), {
        ...defaultWorkCommandDeps(env),
        ...io,
      });
      exitCode = result.ok ? 0 : 1;
      break;
    }
    case 'session': {
      const result = executeSessionTitleAnnotationCommand(argv, {
        env,
        homeDirectory: env['HOME'],
      });
      exitCode = result.ok ? 0 : 1;
      if (result.error) io.stderr(`session command failed: ${result.error}`);
      break;
    }
    default:
      exitCode = await executeSessionEventsCommand(argv, {
        ...defaultSessionEventsCommandDeps(env),
        ...io,
      });
  }
  return { exitCode, stdout: stdout.join('\n'), stderr: stderr.join('\n') };
};

interface LcarsTool<Shape extends z.ZodRawShape = z.ZodRawShape> {
  readonly name: string;
  readonly description: string;
  readonly readOnly: boolean;
  /** Whether a dispatched run with this environment can use the tool
   *  (docs/mcp-server.md §3, "Dispatched runs"). */
  readonly inRun: (env: NodeJS.ProcessEnv) => boolean;
  readonly input: z.ZodObject<Shape>;
  readonly argv: (input: z.infer<z.ZodObject<Shape>>) => string[];
}

function tool<Shape extends z.ZodRawShape>(
  definition: LcarsTool<Shape>,
): LcarsTool {
  return definition as unknown as LcarsTool;
}

/** `--name value`, or nothing when the value is absent. */
function option(name: string, value: string | undefined): string[] {
  return value === undefined ? [] : [name, value];
}

function toggle(name: string, on: boolean | undefined): string[] {
  return on ? [name] : [];
}

type RunCondition = LcarsTool['inRun'];

const needsNoCredential: RunCondition = () => true;
/** LCARS lets only a run of native Work watch events. */
const inNativeWork: RunCondition = (env) =>
  dispatchedRun(env)?.runId.startsWith('work:') ?? false;
const recordsArtifacts: RunCondition = (env) =>
  createArtifactTransport({ env }).mode === 'run';
const holdsOutlineKey: RunCondition = (env) =>
  Boolean(env['OUTLINE_AGENT_API_KEY']?.trim());
const holdsGarageConfig: RunCondition = (env) =>
  provisionedRcloneConfig(env) !== undefined;
const holdsOperatorCredential: RunCondition = (env) =>
  Boolean(env['LCARS_TOKEN'] || env['LCARS_SERVICE_ACCOUNT']);

const text = z.string().min(1);
const absolutePath = text
  .refine((file) => path.isAbsolute(file), 'must be an absolute path')
  .describe('Absolute path');
// `lcars session title` has no separator that ends its flags.
const sessionText = text
  .refine((value) => !value.startsWith('--'), 'must not start with "--"')
  .nullable()
  .describe('null clears it');
const artifactReference = text.describe(
  'Outline document ID or URL, or lcars://artifact/… URI',
);

export const LCARS_TOOLS: readonly LcarsTool[] = [
  tool({
    name: 'watch',
    description:
      'Wait for something without polling: subscribe this session to events on a pull request, issue, Actions run, session, Work item, Outline document or registered hook. By default it delivers only what needs action and ends when the object is finished. When waiting is all that remains, end your turn; the notice starts the next one.',
    readOnly: false,
    inRun: inNativeWork,
    input: z.strictObject({
      key: text.describe(
        'GitHub URL, key such as github:pr:owner/repo#71, or lcars:// URI',
      ),
      kinds: z
        .array(text)
        .min(1)
        .optional()
        .describe(
          'Selectors such as review or checks-finished:failed; ["all"] for every kind. Default: attention',
        ),
      until: text.optional().describe('End after the first match, e.g. merged'),
      excludeSelf: z
        .boolean()
        .optional()
        .describe('Skip actions attributed to this exact session'),
      excludeActors: z
        .array(text)
        .min(1)
        .optional()
        .describe('Skip events these logins caused; "me" is the gh login'),
      deliver: z
        .enum(['running', 'idle'])
        .optional()
        .describe('idle waits for the prompt. Default: running'),
    }),
    argv: (input) => [
      'watch',
      '--json',
      ...(input.kinds ? [`--kinds=${input.kinds.join(',')}`] : []),
      ...(input.until ? [`--until=${input.until}`] : []),
      ...toggle('--exclude-self', input.excludeSelf),
      ...(input.excludeActors
        ? [`--exclude-actors=${input.excludeActors.join(',')}`]
        : []),
      ...(input.deliver ? [`--deliver=${input.deliver}`] : []),
      '--',
      input.key,
    ],
  }),
  tool({
    name: 'list_watches',
    description: "List this session's event watches.",
    readOnly: true,
    inRun: inNativeWork,
    input: z.strictObject({
      all: z
        .boolean()
        .optional()
        .describe("Every session's watches on this host"),
    }),
    argv: (input) => ['watches', '--json', ...toggle('--all', input.all)],
  }),
  tool({
    name: 'unwatch',
    description: 'Stop one event watch by its subscription ID.',
    readOnly: false,
    inRun: inNativeWork,
    input: z.strictObject({ id: text }),
    argv: (input) => ['unwatch', '--json', '--', input.id],
  }),
  tool({
    name: 'publish_artifact',
    description:
      'Publish files or a report to Outline so the user can open and comment on them, and register it with this session. Returns the URL to give the user. Pass doc instead of title to update an existing document.',
    readOnly: false,
    inRun: holdsOutlineKey,
    input: z.strictObject({
      title: text.optional().describe('Required for a new document'),
      doc: text.optional().describe('Existing document ID or URL to update'),
      summary: text.optional().describe('Markdown body'),
      files: z.array(absolutePath).optional(),
      mode: z
        .enum(['replace', 'append'])
        .optional()
        .describe(
          'How to update doc. replace refuses to overwrite edits by a person',
        ),
      collection: text.optional().describe('Outline collection name'),
      viewer: text.optional().describe('Specialized viewer slug'),
      watch: z
        .boolean()
        .optional()
        .describe('Whether to watch for comments. Default: when supported'),
    }),
    argv: (input) => [
      ...['artifact', 'publish', 'outline', '--json'],
      ...option('--title', input.title),
      ...option('--doc', input.doc),
      ...option('--summary', input.summary),
      ...(input.mode ? [`--${input.mode}`] : []),
      ...option('--collection', input.collection),
      ...option('--viewer', input.viewer),
      ...(input.watch === undefined
        ? []
        : [input.watch ? '--watch' : '--no-watch']),
      '--',
      ...(input.files ?? []),
    ],
  }),
  tool({
    name: 'publish_blob',
    description:
      'Upload large private files or archives that nobody needs to review to Garage storage. Works only in a job provisioned with Garage access; elsewhere run `lcars artifact publish garage --rclone-config <path>`.',
    readOnly: false,
    inRun: holdsGarageConfig,
    input: z.strictObject({
      prefix: text,
      files: z.array(absolutePath).min(1),
      bucket: text.optional(),
      title: text.optional(),
    }),
    argv: (input) => [
      ...['artifact', 'publish', 'garage', '--json'],
      ...option('--prefix', input.prefix),
      ...option('--bucket', input.bucket),
      ...option('--title', input.title),
      '--',
      ...input.files,
    ],
  }),
  tool({
    name: 'register_artifact',
    description:
      'Attach an existing viewer or editor URL to this session without uploading anything.',
    readOnly: false,
    inRun: recordsArtifacts,
    input: z.strictObject({
      target: text.describe('Viewer URL or lcars://artifact/… URI'),
      title: text,
      provider: text.describe('Provider slug, e.g. x1c'),
      viewer: text.optional(),
      displayName: text.optional(),
      externalId: text.optional(),
      watch: text.optional().describe('Event key to watch, if any'),
    }),
    argv: (input) => [
      ...['artifact', 'register', '--json'],
      ...option('--title', input.title),
      ...option('--provider', input.provider),
      ...option('--viewer', input.viewer),
      ...option('--display-name', input.displayName),
      ...option('--external-id', input.externalId),
      ...option('--watch', input.watch),
      '--',
      input.target,
    ],
  }),
  tool({
    name: 'get_artifact_feedback',
    description:
      'Read the comments, anchors and edits people left on a published Outline artifact.',
    readOnly: true,
    inRun: holdsOutlineKey,
    input: z.strictObject({
      artifact: artifactReference,
      since: text.optional().describe('Cursor from the previous read'),
    }),
    argv: (input) => [
      ...['artifact', 'feedback'],
      ...option('--since', input.since),
      '--',
      input.artifact,
    ],
  }),
  tool({
    name: 'list_artifacts',
    description: 'List the artifacts registered by this session or run.',
    readOnly: true,
    inRun: recordsArtifacts,
    input: z.strictObject({
      limit: z.number().int().min(1).max(MAX_ARTIFACT_LIST_LIMIT).optional(),
    }),
    argv: (input) => [
      ...['artifact', 'list', '--json'],
      ...option('--limit', input.limit?.toString()),
    ],
  }),
  tool({
    name: 'set_session_title',
    description:
      "Set or clear this session's title in the LCARS console. Use when the user asks for console visibility.",
    readOnly: false,
    inRun: needsNoCredential,
    input: z.strictObject({
      title: sessionText,
    }),
    argv: (input) => ['session', 'title', input.title ?? '--clear'],
  }),
  tool({
    name: 'set_session_status',
    description:
      'Set or clear what the LCARS console shows this session doing now. Use when the user asks for console visibility or the dispatch protocol calls for it.',
    readOnly: false,
    inRun: needsNoCredential,
    input: z.strictObject({
      status: sessionText,
    }),
    argv: (input) => ['session', 'status', input.status ?? '--clear'],
  }),
  tool({
    name: 'get_work_owner',
    description:
      'Check who owns a GitHub issue or pull request, or a Linear issue, before implementing it. An error or incomplete answer means unknown, never free.',
    readOnly: true,
    inRun: holdsOperatorCredential,
    input: z.strictObject({
      reference: z
        .string()
        .regex(
          /^(?:[^#\s/]+\/[^#\s/]+#\d+|linear:\S+)$/u,
          'must be owner/repo#123 or linear:TEAM-123',
        )
        .describe('owner/repo#123 or linear:TEAM-123'),
    }),
    argv: (input) => ['work', 'owner', '--json', input.reference],
  }),
];

/** The tools this process can offer: all of them on a workstation, and in a
 *  dispatched run only those that work with what the run holds. */
export function offeredTools(env: NodeJS.ProcessEnv): readonly LcarsTool[] {
  return env['LCARS_RUN_ID']
    ? LCARS_TOOLS.filter((candidate) => candidate.inRun(env))
    : LCARS_TOOLS;
}
