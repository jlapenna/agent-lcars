import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { afterEach, beforeEach, expect, it } from 'vitest';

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

it('stops on a file it cannot understand, without quoting it', () => {
  write('events.json', '{"private_key": "PEM-PRIVATE');
  expect(() => load()).toThrow(/^sign-in file cannot be read: events\.json$/u);
});
