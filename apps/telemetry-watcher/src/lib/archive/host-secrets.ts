import * as fs from 'node:fs';
import * as path from 'node:path';
import { parseEnv } from 'node:util';

import { asRecord } from '@agent-lcars/telemetry';
import JSON5 from 'json5';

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

const MIN_SECRET_LENGTH = 8;

/** Where the events key is unless the environment names another file. */
export const EVENTS_KEY = 'events-key.json';

/** Scope or server names such as `user:sessions:claude_code`. */
const SCOPE_NAME = /^[a-z_-]+(?::[a-z_-]+)+$/su;

/** What to remove for one configured value: nothing for a plain address, a
 * scope name or a path on this host, and the parts of an address or a header
 * that carry the secret. */
function secretParts(value: string): string[] {
  if (SCOPE_NAME.test(value) || value.startsWith('${')) return [];
  if (path.isAbsolute(value) && fs.existsSync(value)) return [];
  const header = /^(?:bearer|basic|token)\s+(\S.*)$/iu.exec(value)?.[1];
  if (header) return [header];
  if (!/^[a-z][a-z\d+.-]*:\/\//iu.test(value) || !URL.canParse(value))
    return [value];
  const url = new URL(value);
  const parts = [
    url.password,
    // Some services take the key as the user name.
    ...(url.password ? [] : [url.username]),
    ...[...url.searchParams.values()].map(encodeURIComponent),
    url.hash.slice(1),
    ...url.pathname
      .split('/')
      .filter((segment) => /^(?=.*\d)[\w-]{20,}$/u.test(segment)),
  ].filter((part) => part.length >= MIN_SECRET_LENGTH);
  if (parts.length === 0) return [];
  return [value, ...parts, ...parts.map(decoded)];
}

function decoded(part: string): string {
  try {
    return decodeURIComponent(part);
  } catch {
    return part;
  }
}

/** The private key alone: the rest of a service-account file is public. */
function privateKeys(contents: string): string[] {
  const key = asRecord(JSON.parse(contents));
  return [key?.['private_key'], key?.['private_key_id']].filter(
    (value) => typeof value === 'string',
  );
}

const signIn = (contents: string) =>
  secretsInFile(contents).flatMap(secretParts);

const dotenvValues = (contents: string) =>
  Object.values(parseEnv(contents)).flatMap((value) =>
    value ? secretParts(value) : [],
  );

const SECRET_NAME =
  /(?:token|secret|password|passwd|key|authorization|credentials?|cookie)$/iu;

/** Secrets written into OpenClaw's settings, rather than named there and kept
 * in `.env`: under a telling name, or any request header or environment
 * variable. */
function configuredSecrets(contents: string): string[] {
  const walk = (value: unknown, secret: boolean): string[] => {
    if (typeof value === 'string') return secret ? secretParts(value) : [];
    if (typeof value !== 'object' || value === null) return [];
    if (Array.isArray(value))
      return value.flatMap((item) => walk(item, secret));
    return Object.entries(value).flatMap(([name, item]) => {
      // `{ source, provider, id }` names a secret kept elsewhere.
      if (secret && 'source' in value && 'id' in value) return [];
      const telling = SECRET_NAME.test(name) && !/sessionKey$/iu.test(name);
      return walk(item, secret || telling || /^(?:headers|env)$/u.test(name));
    });
  };
  return walk(JSON5.parse(contents), false);
}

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
  const opencode = hostOpenCodeDatabase(env, home);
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
    [path.join(path.dirname(opencode), 'auth.json'), signIn],
    [
      path.join(home, '.gemini/antigravity-cli/antigravity-oauth-token'),
      signIn,
    ],
    [path.join(home, '.gemini/oauth_creds.json'), signIn],
    [path.join(home, '.pi/agent/auth.json'), signIn],
    [path.join(home, '.config/gh/hosts.yml'), ghTokens],
    [path.join(openclaw, '.env'), dotenvValues],
    [path.join(openclaw, 'openclaw.json'), configuredSecrets],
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
    for (const value of values)
      if (value.length >= MIN_SECRET_LENGTH) secrets.add(value);
  }
  for (const [name, read] of [
    ['OpenClaw', () => openclawSignIns(openclaw).flatMap(secretParts)],
    ['OpenCode', () => openCodeSignIns(opencode).flatMap(signIn)],
  ] as const) {
    let values: string[];
    try {
      values = read();
    } catch {
      throw new Error(`sign-in file cannot be read: ${name} database`);
    }
    for (const value of values)
      if (value.length >= MIN_SECRET_LENGTH) secrets.add(value);
  }
  return [...secrets];
}
