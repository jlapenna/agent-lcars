import { describe, expect, it } from 'vitest';

import {
  loadRunnerSecrets,
  REDACTED,
  redactSecretBytes,
  redactSecrets,
} from './runner-secrets';

describe('loadRunnerSecrets', () => {
  const files: Record<string, string> = {
    '/run/hindsight/hindsight-api-token': 'hindsight-token-value\n',
    '/run/secrets/telemetry-writer.json': JSON.stringify({
      type: 'service_account',
      private_key:
        '-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----\n',
    }),
    '/home/runner/.codex/auth.json': JSON.stringify({
      tokens: { access_token: 'codex-access-token-value', short: 'abc' },
    }),
  };
  const read = (p: string): string => {
    const contents = files[p];
    if (contents === undefined) throw new Error(`ENOENT ${p}`);
    return contents;
  };

  it('reads env-held values and every listed credential file', () => {
    const secrets = loadRunnerSecrets(
      {
        LCARS_RUN_TOKEN: 'run-token-value',
        HINDSIGHT_API_TOKEN: 'short',
        UNRELATED: 'not-a-secret-value',
        LCARS_REDACT_SECRET_FILES: [...Object.keys(files), '/missing'].join(
          '\n',
        ),
      },
      read,
    );
    expect(secrets).toEqual(
      expect.arrayContaining([
        'run-token-value',
        'hindsight-token-value',
        '-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----\n',
        'codex-access-token-value',
      ]),
    );
    // Too short to replace safely, and values the runner never listed.
    expect(secrets).not.toContain('short');
    expect(secrets).not.toContain('abc');
    expect(secrets).not.toContain('not-a-secret-value');
  });

  it('takes every delivered value whole and by its contents, and requires them', () => {
    const delivered = [
      'twelve-chars',
      JSON.stringify({ password: 'json-secret1' }),
    ];
    const load = (contents: string) =>
      loadRunnerSecrets(
        { LCARS_REDACT_VALUES_FILE: '/values' },
        () => contents,
      );
    expect(load(JSON.stringify(delivered))).toEqual([
      'twelve-chars',
      delivered[1],
      'json-secret1',
    ]);
    expect(() => load('["123456"]')).toThrow(
      'A delivered secret is too short to remove safely',
    );
    expect(() => load('["cut-off-secret')).toThrow(
      'Delivered secret values are unreadable',
    );
  });

  it('holds nothing when the runner lists no files and sets no secret env', () => {
    expect(loadRunnerSecrets({}, read)).toEqual([]);
  });
});

describe('redactSecrets', () => {
  it('replaces raw and JSON-escaped occurrences and keeps JSON valid', () => {
    const key = '-----BEGIN KEY-----\nsecret/body\n-----END KEY-----';
    const doc = JSON.stringify({
      config: { apiToken: 'hindsight-token-value' },
      output: `cat key.pem\n${key}`,
    });
    const redacted = redactSecrets(doc, ['hindsight-token-value', key]);
    expect(redacted).not.toContain('hindsight-token-value');
    expect(redacted).not.toContain('secret/body');
    expect(JSON.parse(redacted)).toEqual({
      config: { apiToken: REDACTED },
      output: `cat key.pem\n${REDACTED}`,
    });
  });

  it('replaces a credential file a tool printed into a JSON transcript line', () => {
    const pem =
      '-----BEGIN PRIVATE KEY-----\nMIIE\n-----END PRIVATE KEY-----\n';
    const printedFile = JSON.stringify({ private_key: pem });
    const line = JSON.stringify({ output: printedFile });
    const redacted = redactSecrets(line, [pem]);
    expect(redacted).not.toContain('MIIE');
    const output = (JSON.parse(redacted) as { output: string }).output;
    expect(JSON.parse(output)).toEqual({ private_key: REDACTED });
    // One more level of nesting is covered too.
    const nested = JSON.stringify({ line });
    expect(redactSecrets(nested, [pem])).not.toContain('MIIE');
  });

  it('replaces a PEM key printed without its trailing newline', () => {
    const pem =
      '-----BEGIN PRIVATE KEY-----\nMIIE\n-----END PRIVATE KEY-----\n';
    const line = JSON.stringify({ output: `key=${pem.trimEnd()}` });
    const redacted = redactSecrets(line, [pem]);
    expect(redacted).not.toContain('MIIE');
    expect(JSON.parse(redacted)).toEqual({ output: `key=${REDACTED}` });
  });

  it('replaces a secret that contains another one whole', () => {
    expect(
      redactSecrets('x=abcdefgh12345678', ['abcdefgh', 'abcdefgh12345678']),
    ).toBe(`x=${REDACTED}`);
  });

  it('redacts GitHub token shapes the runner may have rotated away', () => {
    expect(redactSecrets('GH_TOKEN=ghs_ABCDEFGHIJKLMNOPQRSTuvwx', [])).toBe(
      `GH_TOKEN=${REDACTED}`,
    );
  });

  it('leaves text without secrets unchanged', () => {
    expect(redactSecrets('plain text', ['hindsight-token-value'])).toBe(
      'plain text',
    );
  });
});

describe('redactSecretBytes', () => {
  it('finds a non-ASCII secret and keeps bytes that are not text', () => {
    const secret = 'pässwörd-value';
    const contents = Buffer.concat([
      Buffer.from([0xff, 0x00]),
      Buffer.from(`é ${secret} é`),
    ]);
    expect(redactSecretBytes(contents, [secret])).toEqual(
      Buffer.concat([
        Buffer.from([0xff, 0x00]),
        Buffer.from(`é ${REDACTED} é`),
      ]),
    );
  });
});
