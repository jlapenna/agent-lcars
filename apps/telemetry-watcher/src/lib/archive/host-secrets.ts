import * as fs from 'node:fs';
import * as path from 'node:path';
import { parseEnv } from 'node:util';

import { asRecord } from '@agent-lcars/telemetry';

import {
  HOOK_CONFIG_DIRECTORY,
  HOOK_WRITER_KEY_FILE,
} from '../hook/hook-config';
import { openclawSignIns, openclawStateDirectory } from '../openclaw-sessions';
import {
  hostOpenCodeDatabase,
  openCodeSignIns,
} from '../opencode-export-capture';
import { secretsInFile } from '../runner-secrets';

/** Where the events key is unless the environment names another file. */
export const EVENTS_KEY = 'events-key.json';

/** Values the sign-in files hold beside their secrets: addresses, and scope
 * or server names such as `user:sessions:claude_code`. */
const NOT_A_SECRET = /^(?:https?:\/\/.*|[a-z_-]+(?::[a-z_-]+)+)$/su;

/** The private key alone: the rest of a service-account file is public. */
function privateKeys(contents: string): string[] {
  const key = asRecord(JSON.parse(contents));
  return [key?.['private_key'], key?.['private_key_id']].filter(
    (value) => typeof value === 'string',
  );
}

const signIn = (contents: string) =>
  secretsInFile(contents).filter((value) => !NOT_A_SECRET.test(value));

/** Values in a dotenv file. */
const dotenvValues = (contents: string) =>
  Object.values(parseEnv(contents)).filter(
    (value): value is string => !!value && !NOT_A_SECRET.test(value),
  );

/** Values OpenClaw's configuration, which allows comments, holds in place of a
 * reference to `.env`. */
const configuredKeys = (contents: string) =>
  [
    ...contents.matchAll(
      /(?:token|secret|password|api_?key)["']?\s*:\s*(?:"([^"\n]+)"|'([^'\n]+)')/giu,
    ),
  ]
    .flatMap((match) => match[1] ?? match[2] ?? [])
    .filter((value) => !value.startsWith('${'));

const ghTokens = (contents: string) =>
  [...contents.matchAll(/^\s*oauth_token:\s*["']?([^\s"']+)/gmu)].flatMap(
    (match) => match[1] ?? [],
  );

/** `undefined` when the file exists but cannot be read. The cause is dropped,
 * because a parse error can quote the file. */
function readSecrets(
  file: string,
  read: (contents: string) => string[],
): string[] | undefined {
  try {
    return read(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? [] : undefined;
  }
}

/** Every credential value this host's agents are signed in with, whichever of
 * the LCARS keys is in use. Throws if a file that exists cannot be read or
 * understood. */
export function loadHostSecrets(
  env: NodeJS.ProcessEnv,
  home: string,
): string[] {
  const openclaw = openclawStateDirectory(env, home);
  const files: [string, (contents: string) => string[]][] = [
    ...[
      path.join(home, HOOK_CONFIG_DIRECTORY, HOOK_WRITER_KEY_FILE),
      path.join(home, HOOK_CONFIG_DIRECTORY, EVENTS_KEY),
      env['LCARS_EVENTS_CREDENTIALS_FILE']?.trim(),
      env['LCARS_ARCHIVE_CREDENTIALS_FILE']?.trim(),
      env['GOOGLE_APPLICATION_CREDENTIALS']?.trim(),
    ].flatMap((file): [string, typeof privateKeys][] =>
      file ? [[file, privateKeys]] : [],
    ),
    [
      path.join(
        env['CLAUDE_CONFIG_DIR'] || path.join(home, '.claude'),
        '.credentials.json',
      ),
      signIn,
    ],
    [
      path.join(env['CODEX_HOME'] || path.join(home, '.codex'), 'auth.json'),
      signIn,
    ],
    [path.join(home, '.local/share/opencode/auth.json'), signIn],
    [
      path.join(home, '.gemini/antigravity-cli/antigravity-oauth-token'),
      signIn,
    ],
    [path.join(home, '.gemini/oauth_creds.json'), signIn],
    [path.join(home, '.pi/agent/auth.json'), signIn],
    [path.join(home, '.config/gh/hosts.yml'), ghTokens],
    [path.join(openclaw, '.env'), dotenvValues],
    [path.join(openclaw, 'openclaw.json'), configuredKeys],
    [
      path.join(openclaw, 'credentials/browser-extension-relay.secret'),
      secretsInFile,
    ],
  ];
  const secrets = new Set<string>();
  const inlineKey = env['AGENT_TELEMETRY_WRITER_KEY_JSON'];
  if (inlineKey) for (const key of privateKeys(inlineKey)) secrets.add(key);
  for (const [file, read] of files) {
    const values = readSecrets(file, read);
    if (!values)
      throw new Error(`sign-in file cannot be read: ${path.basename(file)}`);
    for (const value of values) if (value.length >= 8) secrets.add(value);
  }
  for (const [name, read] of [
    ['OpenClaw', () => openclawSignIns(openclaw)],
    [
      'OpenCode',
      () => openCodeSignIns(hostOpenCodeDatabase(env, home)).flatMap(signIn),
    ],
  ] as const) {
    let values: string[];
    try {
      values = read();
    } catch {
      throw new Error(`sign-in file cannot be read: ${name} database`);
    }
    for (const value of values)
      if (value.length >= 8 && !NOT_A_SECRET.test(value)) secrets.add(value);
  }
  return [...secrets];
}
