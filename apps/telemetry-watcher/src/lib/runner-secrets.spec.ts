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

  describe('values a Goose job kept in memory', () => {
    const load = (contents: unknown) =>
      loadRunnerSecrets({ LCARS_REDACT_VALUES_FILE: '/values' }, () =>
        typeof contents === 'string' ? contents : JSON.stringify(contents),
      );
    const delivered = (...values: string[]) =>
      load({ held: [], delivered: values });

    it('takes a delivered value whole, and each field and line of it', () => {
      const json = JSON.stringify({ password: 'json-secret1', type: 's3' });
      const rclone =
        '[garage]\ntype = s3\nprovider = Other\nenv_auth = false\nsecret_access_key = garage-key-1\n';
      const pem =
        '-----BEGIN KEY-----\nMIIBase64LineOfTheKey==\n-----END KEY-----\n';
      expect(delivered('twelve-chars', json, rclone, pem)).toEqual(
        expect.arrayContaining([
          'twelve-chars',
          json,
          'json-secret1',
          rclone,
          'garage-key-1',
          pem,
          'MIIBase64LineOfTheKey==',
        ]),
      );
    });

    it.each([
      ['a single field', 'PASSWORD=dotenv-secret', 'dotenv-secret'],
      ['a quoted value', "export A='quoted-secret'", 'quoted-secret'],
      [
        'a key inside JSON',
        '{"key":"-----BEGIN KEY-----\\nMIIBase64Line\\nab==\\n-----END KEY-----"}',
        'MIIBase64Line',
      ],
      [
        'JSON inside JSON',
        '{"a":"{\\"b\\":\\"inner-secret\\"}"}',
        'inner-secret',
      ],
    ])('takes %s alone', (_, value, secret) => {
      expect(delivered(value)).toContain(secret);
    });

    it.each(['dG9rZW4tdmFsdWU=', 'sk-a_plain/token.1'])(
      'takes the plain token %s whole',
      (value) => {
        expect(delivered(value)).toEqual([value]);
      },
    );

    it('ignores empty and boolean fields', () => {
      const file = '[s3]\nA=""\nB="true"\nenv_auth = false\nKEY=long-secret\n';
      expect(delivered(file)).toEqual([file, 'long-secret']);
    });

    it.each([
      '123456',
      '{"password":"s3cr3t"}',
      '{"nested":[{"pin":123456}]}',
      'PASSWORD=s3cr3t',
      'user = somebody\npassword = "s3cr3t"\n',
    ])('refuses %s, which it could not remove safely', (value) => {
      expect(() => delivered(value)).toThrow(
        'A delivered secret is too short to remove safely',
      );
    });

    // A reader could take another value from each of these than we would.
    it.each([
      'PASSWORD=s3cr3t#production',
      'PASSWORD=long-secret # shared',
      'PASSWORD="""long-secret"""',
      `PASSWORD='long-one'"-secret"`,
      'PASSWORD="long\\u002dsecret"',
      '# PASSWORD=old-secret\nPASSWORD=long-secret',
      '[drive]\ntype = drive\ntoken = {"refresh_token":"example-refresh-token"}',
      '{"recoveryCode":1234567890123456789}',
      '{"ratio":12345678.25}',
      'some words\nlong-secret',
      '//registry.example/:_authToken=long-secret',
      'machine host login someone password long-secret',
      '"long-secret"',
      '[box-secret]',
      '# long-secret',
      '{"cut":"off-secret"\n}}',
      'postgres://someone:s3cr3t@database/name',
      '{"url":"https://someone:s3cr3t@host.example"}',
    ])('refuses the unsupported form %s', (value) => {
      expect(() => delivered(value)).toThrow(
        'A delivered secret has an unsupported format',
      );
    });

    it('reads a held file as any other credential file', () => {
      expect(
        load({
          held: ['{"KEY":"sk-the-original-key","MODE":"short"}', 'old-token'],
          delivered: [],
        }),
      ).toEqual(['sk-the-original-key', 'old-token']);
    });

    it('requires the file, and never quotes it', () => {
      for (const contents of ['["cut-off-secret', '["a-list"]', '{"held":[]}'])
        expect(() => load(contents)).toThrow(
          'Delivered secret values are unreadable',
        );
    });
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
