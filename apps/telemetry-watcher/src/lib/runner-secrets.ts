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

function jsonStringLeaves(
  value: unknown,
  out: string[],
  minimum: number,
): void {
  if (typeof value === 'string') {
    if (value.length >= minimum) out.push(value);
  } else if (Array.isArray(value)) {
    for (const item of value) jsonStringLeaves(item, out, minimum);
  } else if (value !== null && typeof value === 'object') {
    for (const item of Object.values(value))
      jsonStringLeaves(item, out, minimum);
  }
}

/** The values in one credential file: its longer JSON strings, or all of it. */
export function secretsInFile(
  contents: string,
  minimum = MIN_JSON_LEAF_LENGTH,
): string[] {
  const trimmed = contents.trim();
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (parsed !== null && typeof parsed === 'object') {
      const leaves: string[] = [];
      jsonStringLeaves(parsed, leaves, minimum);
      return leaves;
    }
  } catch {
    // Not JSON: the whole file is one credential.
  }
  return [trimmed];
}

/**
 * Reads the exact value of every credential this runner Pod holds, so the
 * transcripts and exports it archives never carry one (jlapenna/homelab#4683).
 * Values are returned to the caller only; nothing here logs them. An
 * unreadable listed file is skipped: the runner lists only files it can read,
 * and a file that vanished since holds nothing left to leak from this run.
 *
 * `LCARS_REDACT_VALUES_FILE` is a JSON array of delivered values. Each one is
 * known to be a secret, so it is taken whole as well as by its contents, and
 * a file that cannot be read fails the pass: nothing may be archived without
 * it. So does a value too short to replace safely, such as a six-digit PIN.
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
    let values: unknown;
    try {
      values = JSON.parse(readFile(valuesFile));
    } catch {
      // Not the parser's own message, which can quote the contents.
    }
    if (!Array.isArray(values))
      throw new Error('Delivered secret values are unreadable');
    for (const value of values) {
      if (typeof value !== 'string' || value.trim() === '') continue;
      if (value.trim().length < MIN_SECRET_LENGTH)
        throw new Error('A delivered secret is too short to remove safely');
      secrets.push(value, ...secretsInFile(value, MIN_SECRET_LENGTH));
    }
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
