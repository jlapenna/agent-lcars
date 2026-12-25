import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  executeSessionMessagesCommand,
  sessionMessagesAccepted,
  sessionMessagesPath,
} from './session-messages-switch';

const homes: string[] = [];
function setup() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'lcars-messages-'));
  homes.push(home);
  const out: string[] = [];
  const err: string[] = [];
  const filePath = sessionMessagesPath(home);
  const run = (...args: string[]) =>
    executeSessionMessagesCommand(args, {
      filePath,
      now: () => new Date('2026-12-25T12:00:00.000Z'),
      out: (text) => out.push(text),
      err: (text) => err.push(text),
    });
  return { filePath, out, err, run };
}
afterEach(() => {
  for (const home of homes.splice(0))
    fs.rmSync(home, { recursive: true, force: true });
});

describe('lcars session messages', () => {
  it('is off until the operator turns it on, and off again on request', () => {
    const t = setup();
    expect(sessionMessagesAccepted(t.filePath)).toBe(false);
    expect(t.run('status')).toBe(0);
    expect(t.out.at(-1)).toContain('are off');

    expect(t.run('on')).toBe(0);
    expect(sessionMessagesAccepted(t.filePath)).toBe(true);
    expect(fs.statSync(t.filePath).mode & 0o777).toBe(0o600);
    expect(JSON.parse(fs.readFileSync(t.filePath, 'utf8'))).toEqual({
      version: 1,
      accept: true,
      grantedAt: '2026-12-25T12:00:00.000Z',
    });
    expect(t.run('status')).toBe(0);
    expect(t.out.at(-1)).toContain('are on');

    expect(t.run('off')).toBe(0);
    expect(sessionMessagesAccepted(t.filePath)).toBe(false);
    expect(t.run('off')).toBe(0);
  });

  it.each([
    ['not JSON', 'on'],
    ['another version', JSON.stringify({ version: 2, accept: true })],
    ['no grant', JSON.stringify({ version: 1 })],
    ['a truthy string', JSON.stringify({ version: 1, accept: 'true' })],
    ['an array', '[]'],
  ])('reads a file with %s as off', (_name, content) => {
    const t = setup();
    fs.mkdirSync(path.dirname(t.filePath), { recursive: true });
    fs.writeFileSync(t.filePath, content);
    expect(sessionMessagesAccepted(t.filePath)).toBe(false);
  });

  it('prints usage and exits 2 for anything else', () => {
    const t = setup();
    expect(t.run()).toBe(2);
    expect(t.run('on', 'now')).toBe(2);
    expect(t.run('maybe')).toBe(2);
    expect(t.err).toHaveLength(3);
    expect(sessionMessagesAccepted(t.filePath)).toBe(false);
    expect(t.run('--help')).toBe(0);
  });
});
