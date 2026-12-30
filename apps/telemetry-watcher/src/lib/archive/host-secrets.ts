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

const MIN_SECRET_LENGTH = 8;

/** Where the events key is unless the environment names another file. */
export const EVENTS_KEY = 'events-key.json';

/** What to remove for one configured value: nothing for a plain address,
 * a variable or a path on this host, and also the parts of an address or a
 * header that can appear alone. */
function secretParts(value: string): string[] {
  if (/^(?:[a-z]+\s+)?(?:\$\{[^}]*|\{env:[^{}]*)\}$/iu.test(value)) return [];
  if (path.isAbsolute(value) && fs.existsSync(value)) return [];
  const [, scheme, credential] = /^([a-z]+)\s+(\S+)$/iu.exec(value) ?? [];
  if (scheme && credential) {
    // Whole as well, for it may be a password of two words.
    const parts = [value, ...secretParts(credential)];
    if (scheme.toLowerCase() !== 'basic') return parts;
    const pair = Buffer.from(credential, 'base64').toString();
    return [...parts, pair, pair.slice(pair.indexOf(':') + 1)];
  }
  const start = /^[a-z][a-z\d+.-]*:\/\//iu.exec(value)?.[0].length;
  if (start === undefined) return [value];
  // Split by hand, so the parts are as written and a malformed address counts.
  const [beforeFragment, fragment] = splitAt(value.slice(start), '#');
  const [beforeQuery, query] = splitAt(beforeFragment, '?');
  const [host, pathname] = splitAt(beforeQuery, '/');
  const user = host.slice(0, Math.max(0, host.lastIndexOf('@')));
  const colon = user.indexOf(':');
  const parts = [
    // Some services take the key as the user name.
    ...(colon === -1
      ? [user]
      : [user.slice(colon + 1), ...namedSecret('', user.slice(0, colon))]),
    ...query.split('&').flatMap((pair) => {
      const [name, item] = splitAt(pair, '=');
      return namedSecret(name, decoded(item)).length > 0 ? [item] : [];
    }),
    ...namedSecret('', fragment),
    ...pathname
      .split('/')
      .filter((segment) => /^(?=.*\d)[\w:.~%-]{20,}$/u.test(segment)),
  ].filter(Boolean);
  return parts.length === 0 ? [] : [value, ...parts, ...parts.map(decoded)];
}

/** The text before and after the first `mark`. */
function splitAt(text: string, mark: string): [string, string] {
  const at = text.indexOf(mark);
  return at === -1 ? [text, ''] : [text.slice(0, at), text.slice(at + 1)];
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

const SECRET_NAME =
  /(?:token|secret|pass|password|passwd|passphrase|key|authorization|credential|cookie|signature|pat)s?_?\d*$/iu;
const NOT_A_SECRET_NAME = /(?:session_?key|compat)$/iu;
/** What a record under a telling name holds beside its secrets. */
const PUBLIC_NAME =
  /(?:type|provider|email|mode|method|name|scopes?|url|expiry|expires\w*)$/iu;

const isTelling = (name: string) =>
  SECRET_NAME.test(name) && !NOT_A_SECRET_NAME.test(name);

/** A value whose name does not tell counts only if it looks random or is an
 * address that carries a secret: removing an ordinary word or a user's name
 * would damage every transcript. */
function namedSecret(name: string, value: string): string[] {
  return isTelling(name) ||
    /:\/\//u.test(value) ||
    /^(?=.*\d)\S{16,}$/u.test(value)
    ? secretParts(value)
    : [];
}

/** `{ source, provider, id }` names a secret kept elsewhere. */
const isReference = (value: object) =>
  'source' in value &&
  'id' in value &&
  Object.keys(value).every((key) => /^(?:source|provider|id)$/u.test(key));

/** The secrets among a parsed document's strings, by their names. `inside`
 * limits values with no telling name to those below the names it matches. */
function documentSecrets(document: unknown, inside?: RegExp): string[] {
  const walk = (value: unknown, name: string, open: boolean): string[] => {
    if (typeof value === 'string')
      return open || isTelling(name) || value.includes('://')
        ? namedSecret(name, value)
        : [];
    if (typeof value !== 'object' || value === null || isReference(value))
      return [];
    if (Array.isArray(value))
      return value.flatMap((item) => walk(item, name, open));
    return Object.entries(value).flatMap(([key, item]) =>
      walk(
        item,
        // A telling name covers what is below it.
        isTelling(name) && !PUBLIC_NAME.test(key) ? name : key,
        open || !!inside?.test(key),
      ),
    );
  };
  return walk(document, '', inside === undefined);
}

/** A sign-in file: a JSON document, or one bare credential. */
function signIn(contents: string): string[] {
  const text = contents.trim();
  return /^[[{]/u.test(text)
    ? documentSecrets(JSON.parse(text))
    : secretParts(text);
}

const dotenvSecrets = (contents: string) =>
  Object.entries(parseEnv(contents)).flatMap(([name, value]) =>
    value ? namedSecret(name, value) : [],
  );

const QUOTED = /'([^']*)'[^\S\n]*|"((?:\\[^]|[^"\\])*)"[^\S\n]*/gu;
const UNIT_ASSIGNMENT = new RegExp(
  String.raw`^[^\S\n]*(\w+)[^\S\n]*=[^\S\n]*((?:${QUOTED.source})*)((?:\\[^]|[^\\\n])*)`,
  'gmu',
);

/** systemd's `EnvironmentFile=` rules differ from `.env` files in quotes,
 * backslashes, continued lines and `#`, which starts a comment only at the
 * start of a line. */
const unitEnvironmentSecrets = (contents: string) =>
  [...contents.matchAll(UNIT_ASSIGNMENT)].flatMap((match) => {
    const [, name = '', quoted = ''] = match;
    // Without the spaces at its end, unless they are escaped.
    const [plain = ''] =
      /^(?:\\[^]|[^\\\s]|\s+(?!\s|$))*/u.exec(match.at(-1) ?? '') ?? [];
    if (/^['"]/u.test(plain)) throw new Error('a quote is not closed');
    const value =
      [...quoted.matchAll(QUOTED)]
        .map(
          ([, single, double = '']) =>
            single ??
            double.replaceAll(/\\([\\"`$\n])/gu, (_, escaped: string) =>
              escaped === '\n' ? '' : escaped,
            ),
        )
        .join('') +
      plain.replaceAll(/\\([^])/gu, (_, escaped: string) =>
        escaped === '\n' ? '' : escaped,
      );
    const secrets = namedSecret(name, value);
    // The assignment as written too, for a session that printed the file.
    return secrets.length > 0 ? [...secrets, match[0].trim()] : [];
  });

/** Secrets written into an agent's settings, rather than named there and kept
 * elsewhere. `resolve` replaces a setting before it is judged. */
const configuredSecrets = (
  contents: string,
  resolve = (_name: string, value: string) => value,
) =>
  documentSecrets(
    JSON5.parse(contents, (name, value: unknown) =>
      typeof value === 'string' ? resolve(name, value) : value,
    ),
    /^(?:headers|env|environment)$/u,
  );

/** Pi's settings may instead give a command to run or a variable's name. */
const piSecrets = (contents: string) =>
  configuredSecrets(contents, (_name, value) =>
    /^(?:!.*|[A-Z][A-Z\d]*_[A-Z\d_]*)$/su.test(value) ? '' : value,
  );

/** OpenCode's settings can also name a file to insert, which may be a prompt:
 * several lines count only under a telling name. */
const openCodeSecrets =
  (directory: string, home: string) =>
  (contents: string): string[] => {
    const words: string[] = [];
    const settings = configuredSecrets(contents, (name, value) =>
      value.replaceAll(/\{file:([^}]+)\}/gu, (_match, named: string) => {
        const file = named.trim().replace(/^~(?=\/)/u, home);
        const read = readSecrets(path.resolve(directory, file), (text) => [
          text.trim(),
        ]);
        if (!read) throw new Error('a file it names cannot be read');
        const [text = ''] = read;
        if (/^\S+$/u.test(text)) words.push(text);
        return isTelling(name) || !text.includes('\n') ? text : '';
      }),
    );
    return [...words, ...settings];
  };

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
  const openCodeDirectories = [
    path.join(home, '.config/opencode'),
    path.join(env['XDG_CONFIG_HOME'] || path.join(home, '.config'), 'opencode'),
    env['OPENCODE_CONFIG_DIR'],
  ].flatMap((directory) => directory || []);
  const openCodeSettings = openCodeDirectories.flatMap((directory) =>
    ['config.json', 'opencode.json', 'opencode.jsonc'].map((name) =>
      path.join(directory, name),
    ),
  );
  if (env['OPENCODE_CONFIG']) openCodeSettings.push(env['OPENCODE_CONFIG']);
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
    [path.join(home, '.gemini/config/mcp_config.json'), configuredSecrets],
    [path.join(home, '.pi/agent/auth.json'), signIn],
    [path.join(home, '.pi/agent/models.json'), piSecrets],
    ...openCodeDirectories.map((directory): [string, typeof signIn] => [
      path.join(directory, 'service.json'),
      signIn,
    ]),
    ...openCodeSettings.map((file): [string, typeof signIn] => [
      file,
      openCodeSecrets(path.dirname(file), home),
    ]),
    [path.join(home, '.config/gh/hosts.yml'), ghTokens],
    [path.join(openclaw, '.env'), dotenvSecrets],
    [path.join(openclaw, 'gateway.systemd.env'), unitEnvironmentSecrets],
    [path.join(openclaw, 'node.systemd.env'), unitEnvironmentSecrets],
    [path.join(openclaw, 'openclaw.json'), configuredSecrets],
    [path.join(openclaw, 'credentials/browser-extension-relay.secret'), signIn],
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
    ['OpenClaw', () => openclawSignIns(openclaw).flatMap(signIn)],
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
