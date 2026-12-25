import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { afterEach, expect, it, vi } from 'vitest';

import { readSessionScope, recordSessionScope } from './hook-state';

/** What another hook of the same session writes first, if anything. */
const rival = vi.hoisted(() => ({ content: undefined as string | undefined }));
vi.mock('node:fs', async (original) => {
  const actual = await original<typeof import('node:fs')>();
  return {
    ...actual,
    // The record appears between this hook's look and its own link.
    linkSync: (from: fs.PathLike, to: fs.PathLike) => {
      if (rival.content !== undefined)
        actual.writeFileSync(to, rival.content, { mode: 0o600 });
      actual.linkSync(from, to);
    },
  };
});

const dirs: string[] = [];
afterEach(() => {
  rival.content = undefined;
  for (const dir of dirs.splice(0))
    fs.rmSync(dir, { recursive: true, force: true });
});
const tempState = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lcars-state-'));
  dirs.push(dir);
  return dir;
};
const widget = { owner: 'acme', name: 'widget' };

it('keeps both records when two hooks begin a session at once', () => {
  const dir = tempState();
  rival.content = 'acme/other\n';
  expect(recordSessionScope(dir, 's1', [widget], true)).toBe(true);
  expect(readSessionScope(dir, 's1')).toEqual({
    leftScope: false,
    repos: ['acme/other', 'acme/widget'],
  });
  expect(fs.readdirSync(path.join(dir, 'hook-sessions'))).toEqual(['s1.scope']);
});

it('marks the session when the other hook was killed mid-write', () => {
  const dir = tempState();
  rival.content = '';
  expect(recordSessionScope(dir, 's1', [widget], true)).toBe(true);
  expect(readSessionScope(dir, 's1')).toEqual({ leftScope: true, repos: [] });
});
