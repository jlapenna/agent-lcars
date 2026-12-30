import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { afterEach, beforeEach, expect, it } from 'vitest';

import { secretByteRedactor } from '../runner-secrets';
import { loadHostSecrets } from './host-secrets';

let home: string;
beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'secrets-'));
});
afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

function write(file: string, contents: string): void {
  const target = path.join(home, file);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, contents);
}
const load = (env: NodeJS.ProcessEnv = {}) =>
  loadHostSecrets(
    { LCARS_EVENTS_CREDENTIALS_FILE: path.join(home, 'events.json'), ...env },
    home,
  );

it('collects credential values and leaves names and addresses alone', () => {
  write(
    'events.json',
    JSON.stringify({
      client_email: 'agent-events-x@example.iam.gserviceaccount.com',
      private_key: 'PEM-PRIVATE-KEY',
      token_uri: 'https://oauth2.googleapis.com/token',
    }),
  );
  write(
    '.claude/.credentials.json',
    JSON.stringify({
      claudeAiOauth: {
        accessToken: 'claude-access-token-1',
        scopes: ['user:sessions:claude_code'],
      },
    }),
  );
  write(
    '.config/gh/hosts.yml',
    'github.com:\n    oauth_token: gh-token-value\n    user: someone\n',
  );
  expect(load().sort()).toEqual([
    'PEM-PRIVATE-KEY',
    'claude-access-token-1',
    'gh-token-value',
  ]);
});

it('covers every LCARS key, not only the one that uploads', () => {
  const key = (value: string) => JSON.stringify({ private_key: value });
  write('events.json', key('EVENTS-KEY'));
  write('archive.json', key('ARCHIVE-KEY'));
  write('.config/agent-lcars/writer-key.json', key('WRITER-KEY'));
  write('.config/agent-lcars/events-key.json', key('DEFAULT-EVENTS-KEY'));
  expect(
    load({
      LCARS_ARCHIVE_CREDENTIALS_FILE: path.join(home, 'archive.json'),
      AGENT_TELEMETRY_WRITER_KEY_JSON: key('INLINE-KEY'),
    }).sort(),
  ).toEqual([
    'ARCHIVE-KEY',
    'DEFAULT-EVENTS-KEY',
    'EVENTS-KEY',
    'INLINE-KEY',
    'WRITER-KEY',
  ]);
});

it('finds the secret inside an address or a header', () => {
  const secrets = (value: string) => {
    write('.openclaw/.env', `SOME_VALUE='${value}'\nA_TOKEN='${value}'\n`);
    return load();
  };
  expect(secrets('https://plain.test/path?mode=read-only-mode')).toEqual([]);
  // A short or malformed one still removes the whole address.
  expect(secrets('redis://:abc@cache.test')).toEqual([
    'redis://:abc@cache.test',
  ]);
  expect(secrets('postgres://u:pass%zzword@db:notaport/x')).toContain(
    'pass%zzword',
  );
  expect(secrets('https://x.test/?token=with+plus%2Fslash')).toEqual(
    expect.arrayContaining(['with+plus%2Fslash', 'with+plus/slash']),
  );
  expect(secrets('https://api.test/bot123456:ABC-DEF_ghijkl/send')).toContain(
    'bot123456:ABC-DEF_ghijkl',
  );
  const basic = Buffer.from('user:basic-password').toString('base64');
  expect(secrets(`Basic ${basic}`)).toEqual(
    expect.arrayContaining([basic, 'basic-password']),
  );
  expect(secrets('ApiKey custom-scheme-key')).toEqual([
    'ApiKey custom-scheme-key',
    'custom-scheme-key',
  ]);
  // A password that looks like a header, or like a scope name.
  expect(secrets('orchard breeze')).toEqual(['orchard breeze']);
  expect(secrets('admin:orchard')).toEqual(['admin:orchard']);
});

it("reads the files OpenClaw's services load as systemd does", () => {
  write(
    '.openclaw/gateway.systemd.env',
    String.raw`# A_KEY=commented-out
OPENCLAW_LOG_LEVEL=information
A_TOKEN=abc\#defghijk
B_TOKEN=plain-token#rest
C_TOKEN="gateway-key"
D_TOKEN='single \ quoted'
E_TOKEN="with \"quotes\" and \$ and \d"
F_TOKEN=continued-\
on-the-next-line
G_TOKEN="joined-"'parts'
H_TOKEN=ends-continued\

I_TOKEN=ends-in-spaces  
`,
  );
  write('.openclaw/node.systemd.env', 'NODE_TOKEN=node-token\n');
  const secrets = load();
  expect(
    secrets.filter((secret) => !/^\w+_TOKEN=/u.test(secret)).sort(),
  ).toEqual(
    [
      'ends-continued',
      'ends-in-spaces',
      'abc#defghijk',
      'plain-token#rest',
      'gateway-key',
      String.raw`single \ quoted`,
      String.raw`with "quotes" and $ and \d`,
      'continued-on-the-next-line',
      'joined-parts',
      'node-token',
    ].sort(),
  );
  const redact = (value: unknown): unknown =>
    JSON.parse(
      secretByteRedactor(secrets)(
        Buffer.from(JSON.stringify(value)),
      ).toString(),
    );
  expect(redact({ text: 'gateway-key', other: 'abc#defghijk' })).toEqual({
    text: '[REDACTED]',
    other: '[REDACTED]',
  });
  const printed = fs.readFileSync(
    path.join(home, '.openclaw/gateway.systemd.env'),
    'utf8',
  );
  expect(redact({ printed })).toEqual({
    printed: expect.stringMatching(
      /^# A_KEY=commented-out\nOPENCLAW_LOG_LEVEL=information\n(?:\[REDACTED\]\s*){9}$/u,
    ),
  });

  write('.openclaw/node.systemd.env', 'NODE_TOKEN="node-token\n');
  expect(() => load()).toThrow('sign-in file cannot be read: node.systemd.env');
});

it('judges a setting by its name and the names above it', () => {
  write('.openclaw/.env', 'MAIL_PASS=short-pw\nAPI_KEY_2=numbered-key\n');
  write(
    '.openclaw/openclaw.json',
    JSON.stringify({
      credentials: { login: 'nested-value', mode: 'oauth-personal' },
      secret: { source: 'env', provider: 'default', id: 'NAMED_ELSEWHERE' },
      token: { source: 'plain', id: 'x', value: 'not-a-reference' },
    }),
  );
  expect(load().sort()).toEqual([
    'nested-value',
    'not-a-reference',
    'numbered-key',
    'short-pw',
  ]);
  write('.codex/auth.json', '{"token": "cut off');
  expect(() => load()).toThrow('sign-in file cannot be read: auth.json');
});

it('covers what OpenCode, Antigravity and Pi keep in their settings', () => {
  write('.config/opencode/service.json', '{"password":"service-password"}');
  write('.config/opencode/key', 'key-from-a-file\n');
  write(
    '.config/opencode/prompt.txt',
    'You are a careful reviewer.\nSee https://example.com/guide.',
  );
  write('.config/opencode/pem', 'BEGIN KEY\nsecond line');
  write('.config/opencode/header', 'Bearer header-from-a-file');
  write('xdg/opencode/service.json', '{"password":"other-service-password"}');
  write(
    '.config/opencode/opencode.jsonc',
    `{
      // comment
      "provider": { "a": { "options": {
        "apiKey": "{file:~/.config/opencode/key}",
        "baseURL": "https://llm.example/v1"
      } } },
      "agent": { "r": { "prompt": "{file:./prompt.txt}" } },
      "mcp": { "m": { "headers": {
        "Authorization": "Bearer {env:SOME_KEY}",
        "X-Api-Key": "written-out-key",
        "X-Auth-Token": "{file:header}"
      } }, "n": {
        "privateKey": "{file:pem}",
        "environment": { "PLAIN": "random0value1under2it" }
      } }
    }`,
  );
  write(
    '.gemini/config/mcp_config.json',
    '{"mcpServers":{"o":{"headers":{"Authorization":"Bearer outline-key"}}}}',
  );
  write(
    '.pi/agent/models.json',
    JSON.stringify({
      providers: {
        a: {
          apiKey: '!secrets get SOME_KEY',
          compat: { maxTokensField: 'max_tokens' },
        },
        b: { apiKey: 'SOME_API_KEY' },
        c: { apiKey: 'pi-literal-key' },
        d: { apiKey: 'UPPERCASEKEY1234' },
      },
    }),
  );
  write('extra/opencode.json', '{"provider":{"apiKey":"extra-settings-key"}}');
  expect(
    load({
      OPENCODE_CONFIG_DIR: path.join(home, 'extra'),
      XDG_CONFIG_HOME: path.join(home, 'xdg'),
    }).sort(),
  ).toEqual([
    'BEGIN KEY\nsecond line',
    'Bearer header-from-a-file',
    'Bearer outline-key',
    'UPPERCASEKEY1234',
    'extra-settings-key',
    'header-from-a-file',
    'key-from-a-file',
    'other-service-password',
    'outline-key',
    'pi-literal-key',
    'random0value1under2it',
    'service-password',
    'written-out-key',
  ]);
});

it('takes a credential written as JSON for a secret, not for a reference', () => {
  const json = '{"client_id":"app","client_secret":"example-password"}';
  write('.openclaw/.env', `SERVICE_SECRET='${json}'\nOTHER_KEY='\${NAME}'\n`);
  expect(load()).toEqual([json]);
});

it('stops on a file it cannot understand, without quoting it', () => {
  write('events.json', '{"private_key": "PEM-PRIVATE');
  expect(() => load()).toThrow(/^sign-in file cannot be read: events\.json$/u);
});

it('covers what OpenClaw and OpenCode keep in their settings and databases', () => {
  write(
    '.openclaw/.env',
    'LITELLM_KEY="ENV-VALUE"\n# note\nBASE_URL=https://example.test\n' +
      'HOOK_URL=https://hooks.test/services/T0123456789ABCDEFGHIJ?key=QUERY-KEY&next=https%3A%2F%2Fplain.test\n' +
      'DATABASE=postgres://user:DB%2FPASSWORD@db.test/x\n',
  );
  write(
    '.openclaw/openclaw.json',
    `{ // comments are allowed
      hooks: { token: 'HOOK-TOKEN' },
      "apiKey": "LITERAL-KEY", "botToken": { "source": "env", "id": "BOT_TOKEN" },
      "password": "\${FROM_ENV}", "maxTokens": 8192, "defaultSessionKey": "hook-session",
      proxy: 'http://user:PROXY-PASSWORD@proxy.test', docs: 'https://docs.test/a?b=c',
      servers: [{ headers: { Authorization: 'Bearer HEADER-TOKEN' }, env: { PLAIN: 'ENV-IN-CONFIG-0123', MODE: 'a-long-setting-in-words', TOKEN: 'Bearer \${FROM_ENV}', DIR: '${home}' } }] }`,
  );
  const database = (file: string, statements: string) => {
    write(file, '');
    const opened = new DatabaseSync(path.join(home, file));
    opened.exec(statements);
    opened.close();
  };
  database(
    '.openclaw/agents/main/agent/openclaw-agent.sqlite',
    `CREATE TABLE auth_profile_store (store_json TEXT);
     INSERT INTO auth_profile_store VALUES ('${JSON.stringify({
       profiles: {
         a: { type: 'api_key', provider: 'provider-name', key: 'PROFILE-KEY' },
         c: {
           type: 'oauth',
           email: 'joe@example.test',
           idToken: 'NEW-FIELD',
           note: 'some words about it',
         },
         b: { keyRef: { source: 'env', id: 'LITELLM_KEY_NAME' } },
       },
     })}');`,
  );
  database(
    '.local/share/opencode/opencode.db',
    `CREATE TABLE credential (value TEXT);
     INSERT INTO credential VALUES ('{"type":"api","key":"OPENCODE-KEY-0123456789"}');`,
  );
  write(
    'data/opencode/auth.json',
    JSON.stringify({ x: { key: 'MOVED-OPENCODE-KEY-0123' } }),
  );
  expect(load().sort()).toEqual([
    'Bearer HEADER-TOKEN',
    'DB%2FPASSWORD',
    'DB/PASSWORD',
    'ENV-IN-CONFIG-0123',
    'ENV-VALUE',
    'HEADER-TOKEN',
    'HOOK-TOKEN',
    'LITERAL-KEY',
    'NEW-FIELD',
    'OPENCODE-KEY-0123456789',
    'PROFILE-KEY',
    'PROXY-PASSWORD',
    'QUERY-KEY',
    'T0123456789ABCDEFGHIJ',
    'http://user:PROXY-PASSWORD@proxy.test',
    'https://hooks.test/services/T0123456789ABCDEFGHIJ?key=QUERY-KEY&next=https%3A%2F%2Fplain.test',
    'postgres://user:DB%2FPASSWORD@db.test/x',
  ]);
  expect(load({ XDG_DATA_HOME: path.join(home, 'data') })).toContain(
    'MOVED-OPENCODE-KEY-0123',
  );

  const agent = path.join(home, '.openclaw/agents/main');
  fs.chmodSync(agent, 0);
  expect(() => load()).toThrow(
    'sign-in file cannot be read: OpenClaw database',
  );
  fs.chmodSync(agent, 0o700);
  write('.local/share/opencode/opencode.db', 'damaged '.repeat(200));
  expect(() => load()).toThrow(
    'sign-in file cannot be read: OpenCode database',
  );
});

it('stops when the OpenCode database path cannot be inspected', () => {
  const directory = path.join(home, '.local/share/opencode');
  fs.mkdirSync(directory, { recursive: true });
  // A symlink loop makes stat fail even for a privileged test runner.
  fs.symlinkSync('opencode.db', path.join(directory, 'opencode.db'));
  expect(() => load()).toThrow(
    'sign-in file cannot be read: OpenCode database',
  );
});
