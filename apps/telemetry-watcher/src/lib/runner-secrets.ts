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

/** Every string and number in a JSON credential, with its field name, or
 * nothing when the value is not a JSON object or array. */
function jsonFields(value: string): [string, string][] | undefined {
  const fields: [string, string][] = [];
  const walk = (name: string, item: unknown): void => {
    if (typeof item === 'string' || typeof item === 'number')
      fields.push([name, String(item)]);
    else if (Array.isArray(item)) for (const entry of item) walk(name, entry);
    else if (item !== null && typeof item === 'object')
      for (const [key, entry] of Object.entries(item)) walk(key, entry);
  };
  try {
    const parsed: unknown = JSON.parse(value);
    if (parsed === null || typeof parsed !== 'object') return undefined;
    walk('', parsed);
    return fields;
  } catch {
    return undefined;
  }
}

/** Every value a reader of an rclone or dotenv line may take from it: with or
 * without its quotes and a trailing comment. Empty when all of those are
 * empty, `true` or `false`. */
function readings(raw: string): string[] {
  const comment = raw.search(/\s[#;]/u);
  const uncommented = comment < 0 ? raw : raw.slice(0, comment).trim();
  // Covers triple and joined quotes as well.
  const values = [uncommented.replaceAll(/["']/gu, '')];
  const quote = raw[0];
  if (quote === '"' || quote === "'") {
    const first = raw.indexOf(quote, 1);
    if (first > 0)
      values.push(raw.slice(1, first), raw.slice(1, raw.lastIndexOf(quote)));
  } else values.push(uncommented, raw);
  const usable = values.filter(
    (value) => !/^(?:true|false)?$/iu.test(value.replaceAll(/["'\s]/gu, '')),
  );
  return usable.length > 0 ? [raw, ...usable] : [];
}

function textField(line: string): { name: string; raw: string } | undefined {
  const field = /^(?:export\s+)?([\w.-]+)\s*[=:](.*)$/u.exec(line);
  const raw = field?.[2]?.trim() ?? '';
  // An empty or `=` right side may be base64 padding.
  return field && !/^=*$/u.test(raw)
    ? { name: (field[1] ?? '').toLowerCase(), raw }
    : undefined;
}

/** The parts of a text credential a tool could print alone: the value of each
 * `name=value` or `name: value` line, and every other line whole. */
function textParts(value: string): string[] {
  const parts: string[] = [];
  const lines = value
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '');
  for (const [index, line] of lines.entries()) {
    if (/^-----(?:BEGIN|END) [A-Z0-9 ]+-----$/u.test(line)) continue;
    if (/^[#;]|^\[.*\]$/u.test(line)) {
      // Usually a comment or a section name, so a short one is no secret.
      const old = textField(line.replace(/^[#;]+/u, '').trim());
      parts.push(
        ...[line, ...(old ? readings(old.raw) : [])].filter(
          (part) => part.length >= MIN_SECRET_LENGTH,
        ),
      );
      continue;
    }
    const field = textField(line);
    if (field) {
      if (!PLAIN_FIELDS.has(field.name)) parts.push(...readings(field.raw));
      continue;
    }
    // The last line of a key's base64 can be a few characters.
    const endsKey =
      index > 1 && lines[index + 1]?.startsWith('-----END ') === true;
    if (!endsKey || line.length >= MIN_SECRET_LENGTH) parts.push(line);
  }
  return parts;
}

/** A value known to be a secret: whole, and each part a tool could print
 * alone. Throws when a part is too short to replace safely, such as a
 * six-digit PIN: the caller must then archive nothing. */
function deliveredSecrets(value: string): string[] {
  const whole = value.trim();
  if (whole === '') return [];
  const parts =
    jsonFields(whole)?.flatMap(([name, part]) => {
      if (part.trim() === '' || PLAIN_FIELDS.has(name.toLowerCase())) return [];
      if (/^(?:true|false)$/iu.test(part)) return [];
      return part.includes('\n') ? [part, ...textParts(part)] : [part];
    }) ?? textParts(whole);
  if ([whole, ...parts].some((part) => part.trim().length < MIN_SECRET_LENGTH))
    throw new Error('A delivered secret is too short to remove safely');
  return [value, ...parts];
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
