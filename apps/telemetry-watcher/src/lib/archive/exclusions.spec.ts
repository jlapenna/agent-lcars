import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  archiveExclusionsPath,
  checkExclusions,
  executeExclusionCommand,
  readArchiveExclusions,
} from './exclusions';

let root: string;
beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'exclude-')));
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

const directory = (name: string) => {
  const target = path.join(root, name);
  fs.mkdirSync(target, { recursive: true });
  return target;
};
const repo = async (cwd: string) =>
  cwd.includes('private') ? { owner: 'O', name: 'Private' } : undefined;

const HOME = '/home/someone';

describe('checkExclusions', () => {
  it('excludes the whole host with its home directory', async () => {
    const check = (excluded: string, ...cwds: string[]) =>
      checkExclusions(cwds, { repos: [], directories: [excluded] }, HOME);
    expect(await check(HOME, directory('elsewhere'))).toBe('excluded');
    expect(await check('/', directory('elsewhere'))).toBe('excluded');
    expect(await check(HOME)).toBe('excluded');
    expect(await check(`${HOME}/work`, directory('elsewhere'))).toBe('allowed');
  });

  it('covers everything under a directory, and nothing beside it', async () => {
    const exclusions = { repos: [], directories: [directory('a')] };
    const check = (...cwds: string[]) =>
      checkExclusions(cwds, exclusions, HOME);
    expect(await check(directory('b'), directory('a/deep'))).toBe('excluded');
    expect(await check(path.join(root, 'a/gone'))).toBe('excluded');
    expect(await check(directory('ab'), directory('..a'))).toBe('allowed');
  });

  it('follows a symbolic link on either side', async () => {
    fs.symlinkSync(directory('real'), path.join(root, 'link'));
    const link = path.join(root, 'link');
    const real = path.join(root, 'real');
    expect(
      await checkExclusions([link], { repos: [], directories: [real] }, HOME),
    ).toBe('excluded');
    expect(
      await checkExclusions(
        [path.join(link, 'removed/deep')],
        {
          repos: [],
          directories: [real],
        },
        HOME,
      ),
    ).toBe('excluded');
    expect(
      await checkExclusions([real], { repos: [], directories: [link] }, HOME),
    ).toBe('excluded');
  });

  it('matches a repository, and holds back what it cannot identify', async () => {
    const exclusions = { repos: ['o/private'], directories: [] };
    const check = (...cwds: string[]) =>
      checkExclusions(cwds, exclusions, HOME, repo);
    expect(await check(directory('plain'), directory('private'))).toBe(
      'excluded',
    );
    expect(await check(directory('plain'))).toBe('allowed');
    expect(await check(path.join(root, 'removed-worktree'))).toBe('held_back');
    directory('broken/.git');
    expect(await check(path.join(root, 'broken'))).toBe('held_back');
    expect(await check()).toBe('held_back');
  });

  it('allows a session without a directory when nothing is excluded', async () => {
    expect(
      await checkExclusions([], { repos: [], directories: [] }, HOME),
    ).toBe('allowed');
  });
});

describe('executeExclusionCommand', () => {
  it('adds, lists and removes exclusions', () => {
    const filePath = archiveExclusionsPath(root);
    const out: string[] = [];
    const run = (verb: 'exclude' | 'include', ...args: string[]) =>
      executeExclusionCommand(verb, args, {
        filePath,
        home: root,
        cwd: path.join(root, 'here'),
        out: (text) => out.push(text),
        err: (text) => out.push(text),
      });
    expect(run('exclude', 'O/Private')).toBe(0);
    expect(run('exclude', 'o/private')).toBe(0);
    expect(run('exclude', './sub')).toBe(0);
    expect(run('exclude', '~')).toBe(0);
    expect(readArchiveExclusions(filePath)).toEqual({
      repos: ['O/Private'],
      directories: [path.join(root, 'here/sub'), root],
    });
    out.length = 0;
    expect(run('exclude')).toBe(0);
    expect(out).toEqual([`O/Private\n${path.join(root, 'here/sub')}\n${root}`]);
    expect(run('include', 'o/private')).toBe(0);
    expect(run('include', 'o/private')).toBe(1);
    expect(run('exclude', 'name')).toBe(2);
    expect(run('include')).toBe(2);
    fs.writeFileSync(filePath, '{');
    expect(run('exclude', 'a/b')).toBe(1);
    expect(fs.readFileSync(filePath, 'utf8')).toBe('{');
  });
});
