import * as fs from 'fs';

/**
 * Credentials a runner Pod holds in its environment. `direct-runner.sh`
 * names its credential files in `LCARS_REDACT_SECRET_FILES` (see its
 * `runner_secret_files`); these are the values that live only in variables.
 */
const SECRET_ENV_NAMES = [
  'LCARS_RUN_TOKEN',
  'CHECKOUT_TOKEN',
  'GITHUB_TOKEN',
  'GH_TOKEN',
  'OPENCODE_LLM_API_KEY',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'HINDSIGHT_API_TOKEN',
] as const;

/** Shorter values are too likely to occur by chance to replace safely. */
const MIN_SECRET_LENGTH = 8;
/** A JSON credential file also holds ids and enum values; only longer
 * string leaves are treated as secrets, matching `redact_runner_secrets`. */
const MIN_JSON_LEAF_LENGTH = 16;
/** GitHub tokens the runner minted earlier in the run and has since rotated
 * out of its credential files. */
const GITHUB_TOKEN_PATTERN = /(?:gh[opsur]_|github_pat_)[A-Za-z0-9_]{16,}/gu;

export const REDACTED = '[REDACTED]';

function jsonStringLeaves(value: unknown, out: string[]): void {
  if (typeof value === 'string') {
    if (value.length >= MIN_JSON_LEAF_LENGTH) out.push(value);
  } else if (Array.isArray(value)) {
    for (const item of value) jsonStringLeaves(item, out);
  } else if (value !== null && typeof value === 'object') {
    for (const item of Object.values(value)) jsonStringLeaves(item, out);
  }
}

/** The values in one credential file: its longer JSON strings, or all of it. */
export function secretsInFile(contents: string): string[] {
  const trimmed = contents.trim();
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (parsed !== null && typeof parsed === 'object') {
      const leaves: string[] = [];
      jsonStringLeaves(parsed, leaves);
      return leaves;
    }
  } catch {
    // Not JSON: the whole file is one credential.
  }
  return [trimmed];
}

/** Fields of a credential file that name a service, not a secret. */
const PLAIN_FIELDS = new Set(['type', 'provider', 'region']);

const UNSUPPORTED = 'A delivered secret has an unsupported format';

/** The string and number fields of a JSON object or array, or nothing when
 * the value is not one. */
function jsonFields(value: string): [string, string][] | undefined {
  if (!/^[[{]/u.test(value)) return undefined;
  const fields: [string, string][] = [];
  const walk = (name: string, item: unknown): void => {
    if (typeof item === 'string') fields.push([name, item]);
    else if (typeof item === 'number') {
      // Any other number was rounded, so its own digits are unknown here.
      if (!Number.isSafeInteger(item)) throw new Error(UNSUPPORTED);
      fields.push([name, String(item)]);
    } else if (Array.isArray(item)) for (const entry of item) walk(name, entry);
    else if (item !== null && typeof item === 'object')
      for (const [key, entry] of Object.entries(item)) walk(key, entry);
  };
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return undefined;
  }
  walk('', parsed);
  return fields;
}

/** The base64 lines of one PEM key, or nothing when the value is not one. */
function pemLines(lines: string[]): string[] | undefined {
  const body = lines.slice(1, -1);
  if (
    !/^-----BEGIN [A-Z0-9 ]+-----$/u.test(lines[0] ?? '') ||
    !/^-----END [A-Z0-9 ]+-----$/u.test(lines.at(-1) ?? '') ||
    !body.every((line) => /^[\w+/=-]+$/u.test(line))
  )
    return undefined;
  // The last line can be a few characters, which reveal nothing.
  return body.filter(
    (line, index) =>
      index < body.length - 1 || line.length >= MIN_SECRET_LENGTH,
  );
}

/** The fields of an rclone or dotenv file. Every reader must take the same
 * value from a line, so one with a comment, an inner quote, a space or
 * another structure inside is unsupported. */
function textFields(lines: string[]): [string, string][] {
  const fields: [string, string][] = [];
  for (const line of lines) {
    if (/^\[[\w.-]+\]$/u.test(line)) continue;
    const field = /^(?:export\s+)?([\w.-]+)\s*[=:](.*)$/u.exec(line);
    if (!field) throw new Error(UNSUPPORTED);
    const raw = (field[2] ?? '').trim();
    const quoted = /^"([^"]*)"$|^'([^']*)'$/u.exec(raw);
    const value = quoted ? (quoted[1] ?? quoted[2] ?? '') : raw;
    const path = value.replace(/^https?:\/\/[\w.-]+(?::\d+)?/u, '');
    if (!/^[\w./+@~%=-]*$/u.test(path)) throw new Error(UNSUPPORTED);
    fields.push([field[1] ?? '', value]);
  }
  if (fields.length === 0) throw new Error(UNSUPPORTED);
  return fields;
}

/** A value known to be a secret: whole, and each part a tool could print
 * alone. It must be one plain token, JSON, a PEM key or a plain rclone or
 * dotenv file. Throws for any other form and for a part too short to replace
 * safely, such as a six-digit PIN: the caller must then archive nothing. */
function deliveredSecrets(value: string): string[] {
  const whole = value.trim();
  if (whole === '') return [];
  if (whole.length < MIN_SECRET_LENGTH)
    throw new Error('A delivered secret is too short to remove safely');
  // A password inside a URL can be printed without the URL.
  if (/:\/\/[^\s/]*@/u.test(whole)) throw new Error(UNSUPPORTED);
  const lines = whole
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '');
  const json = jsonFields(whole);
  const pem = json ? undefined : pemLines(lines);
  if (pem) return [value, ...pem];
  // One token without any structure, base64 padding aside.
  if (/^[\w./+@~%-]+={0,2}$/u.test(whole)) return [value];
  const fields = json ?? textFields(lines);
  return [
    value,
    ...fields.flatMap(([name, part]) =>
      part.trim() === '' ||
      /^(?:true|false)$/iu.test(part) ||
      PLAIN_FIELDS.has(name.toLowerCase())
        ? []
        : json
          ? deliveredSecrets(part)
          : [part],
    ),
  ].map((part) => {
    if (part.trim().length < MIN_SECRET_LENGTH)
      throw new Error('A delivered secret is too short to remove safely');
    return part;
  });
}

/**
 * Reads the exact value of every credential this runner Pod holds, so the
 * transcripts and exports it archives never carry one (jlapenna/homelab#4683).
 * Values are returned to the caller only; nothing here logs them. An
 * unreadable listed file is skipped: the runner lists only files it can read,
 * and a file that vanished since holds nothing left to leak from this run.
 *
 * `LCARS_REDACT_VALUES_FILE` holds what a Goose job kept in memory: `held`,
 * the listed files as they were when the job started, and `delivered`, the
 * job's own secrets. A file that cannot be read, or a delivered secret too
 * short to remove, fails the pass: nothing may be archived without it.
 */
export function loadRunnerSecrets(
  env: NodeJS.ProcessEnv = process.env,
  readFile: (filePath: string) => string = (p) => fs.readFileSync(p, 'utf8'),
): string[] {
  const secrets: string[] = [];
  for (const name of SECRET_ENV_NAMES) {
    const value = env[name]?.trim();
    if (value) secrets.push(value);
  }
  const files = (env['LCARS_REDACT_SECRET_FILES'] ?? '')
    .split('\n')
    .filter((file) => file !== '');
  for (const file of files) {
    try {
      secrets.push(...secretsInFile(readFile(file)));
    } catch {
      continue;
    }
  }
  const valuesFile = env['LCARS_REDACT_VALUES_FILE'];
  if (valuesFile) {
    let values: { held?: unknown; delivered?: unknown } = {};
    try {
      values = JSON.parse(readFile(valuesFile));
    } catch {
      // Not the parser's own message, which can quote the contents.
    }
    const { held, delivered } = values;
    const strings = (list: unknown): list is string[] =>
      Array.isArray(list) && list.every((item) => typeof item === 'string');
    if (!strings(held) || !strings(delivered))
      throw new Error('Delivered secret values are unreadable');
    secrets.push(
      ...held.flatMap(secretsInFile),
      ...delivered.flatMap(deliveredSecrets),
    );
  }
  return [...new Set(secrets)].filter(
    (secret) => secret.length >= MIN_SECRET_LENGTH,
  );
}

/** A credential file printed by a tool is itself JSON (one escaping), and
 * the transcript or export line that records the tool output escapes it
 * again; a third level covers output nested once more. */
const JSON_ESCAPE_DEPTH = 3;

/** Every spelling of each secret to look for, longest first, so a secret that
 * contains another is replaced whole. */
function secretNeedles(secrets: readonly string[]): string[] {
  const needles = new Set<string>();
  // A shell capture strips a value's trailing newline (a PEM key's, for
  // one), so the trimmed value is a needle too.
  const values = new Set<string>();
  for (const secret of secrets) {
    values.add(secret);
    const trimmed = secret.trim();
    if (trimmed.length >= MIN_SECRET_LENGTH) values.add(trimmed);
  }
  for (const value of values) {
    let form = value;
    needles.add(form);
    for (let depth = 0; depth < JSON_ESCAPE_DEPTH; depth++) {
      form = JSON.stringify(form).slice(1, -1);
      needles.add(form);
    }
  }
  return [...needles].sort((a, b) => b.length - a.length);
}

function replaceNeedles(
  text: string,
  needles: readonly string[],
  mask: (match: string) => string,
): string {
  let redacted = text;
  for (const needle of needles) {
    if (redacted.includes(needle))
      redacted = redacted.split(needle).join(mask(needle));
  }
  return redacted.replace(GITHUB_TOKEN_PATTERN, (match) => mask(match));
}

/**
 * Replaces every occurrence of each secret, with or without surrounding
 * whitespace, raw or JSON-string-escaped up to
 * {@link JSON_ESCAPE_DEPTH} times, and every GitHub token shape, with
 * {@link REDACTED}. Replacing inside a JSON string keeps the document valid,
 * so an OpenCode resume export still parses after redaction. `mask` replaces
 * a match with something else, for a format that fixes a value's length.
 */
export function redactSecrets(
  text: string,
  secrets: readonly string[],
  mask: (match: string) => string = () => REDACTED,
): string {
  return replaceNeedles(text, secretNeedles(secrets), mask);
}

/** {@link redactSecrets} for bytes of any encoding, which it leaves intact:
 * one character stands for one byte, in the contents and the secrets alike.
 * Made once and used for many pieces, such as a transcript's lines. */
export function secretByteRedactor(
  secrets: readonly string[],
  mask: (match: string) => string = () => REDACTED,
): (contents: Uint8Array) => Buffer {
  const needles = secretNeedles(
    secrets.map((secret) => Buffer.from(secret).toString('latin1')),
  );
  return (contents) =>
    Buffer.from(
      replaceNeedles(Buffer.from(contents).toString('latin1'), needles, mask),
      'latin1',
    );
}

export function redactSecretBytes(
  contents: Uint8Array,
  secrets: readonly string[],
  mask?: (match: string) => string,
): Buffer {
  return secretByteRedactor(secrets, mask)(contents);
}
