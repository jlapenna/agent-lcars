import { createHash } from 'node:crypto';
import * as os from 'node:os';
import * as path from 'node:path';
import { parseArgs } from 'node:util';

import {
  type ArtifactSource,
  artifactUpsertInputSchema,
  artifactUrlValidationError,
  DEFAULT_ARTIFACT_LIST_LIMIT,
} from '@agent-lcars/work';

import { appendHookLog } from '../hook/hook-log';
import {
  defaultSessionEventsCommandDeps,
  executeSessionEventsCommand,
} from '../session-events-command';
import { type GarageAdapterDeps, publishGarage } from './garage-adapter';
import {
  fetchOutlineFeedback,
  outlineDocumentUuid,
  publishOutline,
  resolveOutlineApiKey,
  resolveOutlineDocId,
} from './outline-adapter';
import {
  openOvisPanel,
  ovisPanelNote,
  type OvisPanelOutcome,
} from './ovis-panel';
import {
  listPublic,
  type PublicAdapterDeps,
  publishPublic,
  unpublishPublic,
} from './public-adapter';
import {
  type ArtifactTransport,
  createArtifactTransport,
  listEveryArtifact,
} from './transport';

export const ARTIFACT_CLI_USAGE = [
  'usage:',
  '  lcars artifact publish outline (--title "<text>" | --doc <id-or-url>) [--replace [--force-replace] | --append] [--summary "<text>" | --summary-file <path>] [--collection <name>] [--viewer <slug>] [--watch | --no-watch] [--no-open] [--json] [FILE...]',
  '  lcars artifact publish garage --prefix <prefix> [--bucket <name>] [--rclone-config <path>] [--title "<text>"] [--json] <FILE_OR_DIR...>',
  '  lcars artifact publish public (--title "<text>" | --name <name>) [--from <id-or-uri>] [--replace] [--rclone-config <path>] [--json] <FILE_OR_DIR...>',
  '  lcars artifact unpublish <name-or-url> [--rclone-config <path>]',
  '  lcars artifact feedback <id-url-or-uri> [--since <cursor>] [--json]',
  '  lcars artifact register <url-or-uri> --title "<text>" --provider <name> [--viewer <name>] [--display-name "<label>"] [--external-id "<id>"] [--revision <value>] [--source <register|hook-passive>] [--watch <key-or-uri>] [--no-watch] [--no-open] [--json]',
  '  lcars artifact list [--session <id> [--host <host>] | --work <id> | --job <occurrence-id>] [--limit <n>] [--json]',
  '  lcars artifact list --all [--feedback new] [--provider <name>] [--public-only] [--limit <n>] [--cursor <cursor>] [--json]',
  '  lcars artifact list --public [--rclone-config <path>] [--json]',
  '  lcars artifact get <id> [--json]',
  'publish public puts files on the internet for anyone to read; use it only when your user asked for that item to be public.',
  'Inside a dispatched run, register and list always work. publish outline and feedback need OUTLINE_AGENT_API_KEY, and publish garage needs the garage-rclone file; a job has them only if its recipe grants them.',
].join('\n');

export interface ArtifactCommandDeps {
  readonly env: NodeJS.ProcessEnv;
  readonly homeDir?: string;
  readonly stdout: (line: string) => void;
  readonly stderr: (line: string) => void;
  readonly fetchImpl?: typeof fetch;
  readonly transport?: ArtifactTransport;
  readonly readSecret?: (name: string) => string | undefined;
  readonly watchKey?: (key: string) => Promise<{ ok: boolean; error?: string }>;
  /** Shows a viewer beside this session in the host's Ovis (§5.5). */
  readonly openOvisPanel?: (viewerUrl: string) => Promise<OvisPanelOutcome>;
  readonly runRclone?: GarageAdapterDeps['runRclone'];
}

export function defaultArtifactCommandDeps(
  env: NodeJS.ProcessEnv = process.env,
): ArtifactCommandDeps {
  return {
    env,
    stdout: (line) => process.stdout.write(`${line}\n`),
    stderr: (line) => process.stderr.write(`${line}\n`),
    watchKey: async (key) => {
      const errLines: string[] = [];
      const baseDeps = defaultSessionEventsCommandDeps(env);
      const code = await executeSessionEventsCommand(['watch', key], {
        ...baseDeps,
        stdout: () => undefined,
        stderr: (line) => errLines.push(line),
      });
      return code === 0
        ? { ok: true }
        : { ok: false, error: errLines.join('; ') || `exit ${code}` };
    },
    openOvisPanel: (viewerUrl) => openOvisPanel(viewerUrl, { env }),
  };
}

function parseFlags(
  argv: readonly string[],
  options: { readonly watchTakesValue?: boolean } = {},
): {
  readonly flags: Map<string, string | boolean>;
  readonly positional: string[];
} {
  const flags = new Map<string, string | boolean>();
  const positional: string[] = [];
  const valueFlags = new Set([
    '--title',
    '--name',
    '--doc',
    '--summary',
    '--summary-file',
    '--collection',
    '--viewer',
    '--bucket',
    '--prefix',
    '--rclone-config',
    '--since',
    '--provider',
    '--display-name',
    '--external-id',
    '--revision',
    '--source',
    '--session',
    '--host',
    '--work',
    '--job',
    '--limit',
    '--feedback',
    '--cursor',
  ]);
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--') {
      positional.push(...argv.slice(i + 1));
      break;
    }
    if (arg === '--watch') {
      if (options.watchTakesValue) {
        const next = argv[i + 1];
        if (next === undefined || next.startsWith('--')) {
          throw new Error('Missing value for --watch');
        }
        flags.set('--watch', next);
        i += 1;
      } else {
        flags.set('--watch', true);
      }
      continue;
    }
    if (valueFlags.has(arg)) {
      const next = argv[i + 1];
      if (next === undefined) {
        throw new Error(`Missing value for ${arg}`);
      }
      flags.set(arg, next);
      i += 1;
      continue;
    }
    if (arg.startsWith('--')) {
      flags.set(arg, true);
      continue;
    }
    positional.push(arg);
  }
  return { flags, positional };
}

/** These commands change what the internet can read, so they parse strictly:
 * a skipped or misread option must never turn into a file to publish. */
const PUBLIC_PUBLISH_OPTIONS = {
  title: { type: 'string' },
  name: { type: 'string' },
  replace: { type: 'boolean' },
  from: { type: 'string' },
  'rclone-config': { type: 'string' },
  json: { type: 'boolean' },
} as const;
const UNPUBLISH_OPTIONS = { 'rclone-config': { type: 'string' } } as const;

function strFlag(
  flags: Map<string, string | boolean>,
  name: string,
): string | undefined {
  const v = flags.get(name);
  return typeof v === 'string' ? v : undefined;
}

/**
 * Best effort by contract: no outcome changes the command's result. Only a
 * viewer that passes the provider's §3.3 URL hygiene is ever sent, whether
 * or not its pointer was registered.
 */
async function showBesideSession(
  deps: ArtifactCommandDeps,
  flags: Map<string, string | boolean>,
  viewerUrl: string | undefined,
  provider: string,
): Promise<void> {
  if (
    !viewerUrl ||
    flags.get('--no-open') === true ||
    !deps.openOvisPanel ||
    artifactUrlValidationError(viewerUrl, provider) !== undefined
  ) {
    return;
  }
  let note: string | undefined;
  try {
    note = ovisPanelNote(await deps.openOvisPanel(viewerUrl));
  } catch {
    return;
  }
  if (note) deps.stderr(note);
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

/** The document's UUID, so a registered Outline URL and a published document
 * are one artifact and can be watched. */
async function outlineDocumentId(
  deps: ArtifactCommandDeps,
  target: string,
): Promise<string | undefined> {
  const uuid = outlineDocumentUuid(target);
  if (uuid) return uuid;
  try {
    return await resolveOutlineDocId(
      (deps.env['OUTLINE_URL'] ?? 'https://outline.lan.jlapenna.net').replace(
        /\/+$/u,
        '',
      ),
      await resolveOutlineApiKey(deps.env, deps.readSecret),
      target,
      deps.fetchImpl ?? fetch,
    );
  } catch {
    return undefined;
  }
}

function hookLogSessionTag(env: NodeJS.ProcessEnv): string | undefined {
  const raw = env['LCARS_HOOK_LOG_SESSION']?.trim();
  if (!raw) return undefined;
  const safe = raw.replace(/[^A-Za-z0-9_-]/gu, '').slice(0, 16);
  return safe.length > 0 ? safe : undefined;
}

function hookLogStateDirectory(deps: ArtifactCommandDeps): string {
  const home = deps.homeDir ?? deps.env['HOME'] ?? os.homedir();
  return path.join(home, '.local', 'state', 'agent-lcars');
}

function classifyPublishFailure(error: unknown): string {
  const msg = error instanceof Error ? error.message : String(error);
  const httpMatch = /\bHTTP\s+(\d{3})\b/iu.exec(msg);
  if (httpMatch) return `http_${httpMatch[1]}`;
  if (/OUTLINE_AGENT_API_KEY|missing.*key|secret/iu.test(msg)) {
    return 'missing_credential';
  }
  if (/ENOENT|no such file/iu.test(msg)) return 'file_not_found';
  if (/ECONNREFUSED|ENOTFOUND|ETIMEDOUT|fetch failed|network/iu.test(msg)) {
    return 'network_error';
  }
  return 'error';
}

export async function executeArtifactCommand(
  argv: readonly string[],
  deps: ArtifactCommandDeps,
): Promise<number> {
  if (
    argv.length === 0 ||
    argv[0] === '--help' ||
    argv[0] === '-h' ||
    argv[0] === 'help'
  ) {
    deps.stderr(ARTIFACT_CLI_USAGE);
    return argv.length === 0 ? 2 : 0;
  }

  const sub = argv[0];
  const transport =
    deps.transport ??
    createArtifactTransport({ env: deps.env, fetchImpl: deps.fetchImpl });

  const publicDeps: PublicAdapterDeps = {
    env: deps.env,
    homeDir: deps.homeDir,
    transport,
    runRclone: deps.runRclone,
  };

  try {
    if (sub === 'publish') {
      const provider = argv[1];
      if (!provider || provider === '--help' || provider === '-h') {
        deps.stderr(ARTIFACT_CLI_USAGE);
        return provider ? 0 : 2;
      }
      const { flags, positional } = parseFlags(argv.slice(2));
      const asJson = flags.get('--json') === true;

      if (provider === 'outline') {
        const hookSession = hookLogSessionTag(deps.env);
        try {
          const result = await publishOutline(
            {
              title: strFlag(flags, '--title'),
              doc: strFlag(flags, '--doc'),
              replace: flags.get('--replace') === true,
              forceReplace: flags.get('--force-replace') === true,
              summary: strFlag(flags, '--summary'),
              summaryFile: strFlag(flags, '--summary-file'),
              collection: strFlag(flags, '--collection'),
              viewer: strFlag(flags, '--viewer'),
              watch: flags.has('--watch'),
              noWatch: flags.get('--no-watch') === true,
              files: positional,
            },
            {
              env: deps.env,
              fetchImpl: deps.fetchImpl,
              transport,
              readSecret: deps.readSecret,
              watchDoc: deps.watchKey,
            },
          );
          if (hookSession) {
            appendHookLog(
              hookLogStateDirectory(deps),
              `${new Date().toISOString()} artifact delivered-publish ok session=${hookSession} files=${positional.length}`,
            );
          }
          if (result.watchWarning) deps.stderr(result.watchWarning);
          await showBesideSession(deps, flags, result.url, 'outline');
          deps.stdout(asJson ? JSON.stringify(result) : result.url);
          return 0;
        } catch (error) {
          if (hookSession) {
            appendHookLog(
              hookLogStateDirectory(deps),
              `${new Date().toISOString()} artifact delivered-publish failed session=${hookSession} files=${positional.length} reason=${classifyPublishFailure(error)}`,
            );
          }
          throw error;
        }
      }

      if (provider === 'garage') {
        const result = await publishGarage(
          {
            bucket: strFlag(flags, '--bucket'),
            prefix: strFlag(flags, '--prefix'),
            rcloneConfig: strFlag(flags, '--rclone-config'),
            title: strFlag(flags, '--title'),
            sources: positional,
          },
          {
            env: deps.env,
            transport,
            runRclone: deps.runRclone,
          },
        );
        if (result.warning) deps.stderr(result.warning);
        deps.stdout(asJson ? JSON.stringify(result) : result.uri);
        return 0;
      }

      if (provider === 'public') {
        const { values, positionals } = parseArgs({
          args: argv.slice(2),
          options: PUBLIC_PUBLISH_OPTIONS,
          allowPositionals: true,
        });
        const result = await publishPublic(
          {
            title: values.title,
            name: values.name,
            replace: values.replace === true,
            from: values.from,
            rcloneConfig: values['rclone-config'],
            sources: positionals,
          },
          publicDeps,
        );
        if (result.warning) deps.stderr(result.warning);
        if (values.json) {
          deps.stdout(JSON.stringify(result));
        } else {
          for (const url of result.urls) deps.stdout(url);
        }
        return 0;
      }

      deps.stderr(
        `Unknown artifact provider "${provider}". Built-in providers: outline, garage, public. Use \`lcars artifact register\` for external services.`,
      );
      return 2;
    }

    if (sub === 'unpublish') {
      const { values, positionals } = parseArgs({
        args: argv.slice(1),
        options: UNPUBLISH_OPTIONS,
        allowPositionals: true,
      });
      const target = positionals[0];
      if (!target || positionals.length > 1) {
        deps.stderr(ARTIFACT_CLI_USAGE);
        return 2;
      }
      const { name, deleted, warning } = await unpublishPublic(
        target,
        values['rclone-config'],
        publicDeps,
      );
      if (warning) deps.stderr(warning);
      deps.stdout(
        deleted
          ? `Unpublished ${name}`
          : `Nothing was published as ${name}; cleared its LCARS record`,
      );
      return 0;
    }

    if (sub === 'feedback') {
      const { flags, positional } = parseFlags(argv.slice(1));
      const target = positional[0];
      if (!target) {
        deps.stderr(ARTIFACT_CLI_USAGE);
        return 2;
      }
      const envelope = await fetchOutlineFeedback(
        target,
        { since: strFlag(flags, '--since') },
        {
          env: deps.env,
          fetchImpl: deps.fetchImpl,
          transport,
          readSecret: deps.readSecret,
        },
      );
      deps.stdout(JSON.stringify(envelope, null, 2));
      return 0;
    }

    if (sub === 'register') {
      const { flags, positional } = parseFlags(argv.slice(1), {
        watchTakesValue: true,
      });
      const target = positional[0];
      const title = strFlag(flags, '--title');
      const provider = strFlag(flags, '--provider');
      if (!target || !title || !provider) {
        deps.stderr(ARTIFACT_CLI_USAGE);
        return 2;
      }
      const isUri = target.startsWith('lcars://artifact/');
      const viewerUrl = isUri ? undefined : target;
      const rawSource = strFlag(flags, '--source') ?? 'register';
      const source: ArtifactSource =
        rawSource === 'hook-passive' ? 'hook-passive' : 'register';
      const noWatch = flags.get('--no-watch') === true;
      let externalId =
        strFlag(flags, '--external-id') ??
        (isUri
          ? target.slice(`lcars://artifact/${provider}/`.length)
          : undefined);
      if (externalId === undefined && provider === 'outline') {
        externalId = await outlineDocumentId(deps, target);
      }
      externalId ??= createHash('sha256')
        .update(target)
        .digest('hex')
        .slice(0, 32);
      const uri = isUri ? target : `lcars://artifact/${provider}/${externalId}`;
      const explicitWatchKey = strFlag(flags, '--watch');
      const outlineWatchKey =
        provider === 'outline' && UUID.test(externalId)
          ? `outline:doc:${externalId.toLowerCase()}`
          : undefined;
      const watchKey = explicitWatchKey ?? outlineWatchKey;
      const viewer = strFlag(flags, '--viewer');
      const displayName = strFlag(flags, '--display-name');
      const revision = strFlag(flags, '--revision');

      const parsedInput = artifactUpsertInputSchema.safeParse({
        uri,
        provider,
        ...(viewer ? { viewer } : {}),
        ...(displayName ? { displayName } : {}),
        externalId,
        title,
        ...(revision !== undefined ? { remoteRevision: revision } : {}),
        ...(viewerUrl ? { viewerUrl } : {}),
        ...(watchKey ? { watchKey } : {}),
        totalFiles: 0,
        files: [],
        source,
        ...(noWatch
          ? { watch: false }
          : explicitWatchKey
            ? { watch: true }
            : {}),
      });
      if (!parsedInput.success) {
        deps.stderr(
          `Invalid artifact register input: ${parsedInput.error.issues[0]?.message ?? 'validation failed'}`,
        );
        return 2;
      }

      const upserted = await transport.upsert(parsedInput.data);
      if (!upserted.ok) {
        deps.stderr(upserted.error);
        return 1;
      }
      // Passive capture changes no watch. Without --watch, a repository job
      // run does not watch either, as with `publish outline`.
      const shouldWatch =
        source !== 'hook-passive' &&
        !noWatch &&
        (explicitWatchKey !== undefined || !upserted.artifact.jobOccurrence);
      // The server moves the watch on the stored key, which this call may
      // not have named.
      const movedKey = upserted.artifact.watchKey;
      if (movedKey && shouldWatch && deps.watchKey) {
        if (!upserted.canWatch) {
          deps.stderr(
            'This run cannot be woken by LCARS events; artifact was registered without a watch.',
          );
        } else {
          const watched = await deps.watchKey(movedKey);
          if (!watched.ok) {
            deps.stderr(
              `Artifact registered, but watch registration failed: ${watched.error ?? 'unknown error'}`,
            );
          }
        }
      } else if (
        provider === 'outline' &&
        !watchKey &&
        !noWatch &&
        source !== 'hook-passive'
      ) {
        deps.stderr(
          'Artifact registered without a watch: the Outline document UUID could not be resolved (pass --external-id <uuid>).',
        );
      }
      await showBesideSession(
        deps,
        flags,
        upserted.artifact.viewerUrl,
        upserted.artifact.provider,
      );
      if (flags.get('--json') === true) {
        deps.stdout(JSON.stringify(upserted.artifact));
      } else {
        deps.stdout(upserted.artifact.viewerUrl ?? upserted.artifact.uri);
      }
      return 0;
    }

    if (sub === 'list') {
      const { flags } = parseFlags(argv.slice(1));
      if (flags.get('--public') === true) {
        const urls = await listPublic(
          strFlag(flags, '--rclone-config'),
          publicDeps,
        );
        if (flags.get('--json') === true) {
          deps.stdout(JSON.stringify({ urls }));
        } else {
          deps.stdout(urls.join('\n') || 'Nothing is public.');
        }
        return 0;
      }
      const rawLimit = strFlag(flags, '--limit');
      const limit = rawLimit ? Number(rawLimit) : DEFAULT_ARTIFACT_LIST_LIMIT;
      if (!Number.isInteger(limit) || limit < 1) {
        deps.stderr(
          `Invalid --limit value "${rawLimit}": expected a positive integer`,
        );
        return 2;
      }
      if (flags.get('--all') === true) {
        const feedback = strFlag(flags, '--feedback');
        if (feedback !== undefined && feedback !== 'new') {
          deps.stderr(`Invalid --feedback value "${feedback}": expected new`);
          return 2;
        }
        const page = await listEveryArtifact(deps, {
          feedback,
          provider: strFlag(flags, '--provider'),
          publicOnly: flags.get('--public-only') === true,
          limit,
          cursor: strFlag(flags, '--cursor'),
        });
        if (!page.ok) {
          deps.stderr(page.error);
          return 1;
        }
        if (flags.get('--json') === true) {
          deps.stdout(
            JSON.stringify({ artifacts: page.artifacts, next: page.next }),
          );
          return 0;
        }
        if (page.artifacts.length === 0) deps.stdout('No artifacts.');
        for (const a of page.artifacts) {
          deps.stdout(
            `${a.id}  [${a.provider}]  v${a.revision}  feedback=${a.feedback}  listening=${a.listening}  ${a.title}  ${a.viewerUrl ?? a.uri}`,
          );
        }
        if (page.next) deps.stdout(`next: --cursor ${page.next}`);
        return 0;
      }
      const res = await transport.list({
        sessionId: strFlag(flags, '--session'),
        host: strFlag(flags, '--host'),
        workId: strFlag(flags, '--work'),
        jobOccurrence: strFlag(flags, '--job'),
        limit,
      });
      if (!res.ok) {
        deps.stderr(res.error);
        return 1;
      }
      if (flags.get('--json') === true) {
        deps.stdout(JSON.stringify({ artifacts: res.artifacts }));
      } else if (res.artifacts.length === 0) {
        deps.stdout('No artifacts registered.');
      } else {
        for (const a of res.artifacts) {
          const badge = a.displayName ?? a.viewer ?? a.provider;
          deps.stdout(
            `${a.id}  [${badge}]  v${a.revision}  ${a.title}  ${a.viewerUrl ?? a.uri}`,
          );
        }
      }
      return 0;
    }

    if (sub === 'get') {
      const { flags, positional } = parseFlags(argv.slice(1));
      const id = positional[0];
      if (!id) {
        deps.stderr(ARTIFACT_CLI_USAGE);
        return 2;
      }
      const res = await transport.get(id);
      if (!res.ok) {
        deps.stderr(res.error);
        return 1;
      }
      if (!res.artifact) {
        deps.stderr(`Artifact ${id} not found`);
        return 1;
      }
      deps.stdout(
        flags.get('--json') === true
          ? JSON.stringify(res.artifact)
          : JSON.stringify(res.artifact, null, 2),
      );
      return 0;
    }

    deps.stderr(ARTIFACT_CLI_USAGE);
    return 2;
  } catch (error) {
    deps.stderr(error instanceof Error ? error.message : String(error));
    return 1;
  }
}
