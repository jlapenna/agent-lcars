import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

test('linked setup preserves sibling hooks and scopes the agent identity', () => {
  const temporary = mkdtempSync(join(tmpdir(), 'lcars-worktree-setup-'));
  try {
    const bin = join(temporary, 'bin');
    mkdirSync(bin);
    writeFileSync(
      join(bin, 'pnpm'),
      '#!/bin/sh\necho "$PWD" >> "$PNPM_LOG"\n',
      { mode: 0o700 },
    );
    writeFileSync(join(bin, 'git-lfs'), '#!/bin/sh\ntest "$1" = version\n', {
      mode: 0o700,
    });
    const pnpmLog = join(temporary, 'pnpm.log');
    // Only setup's Git behavior is under test. No package downloads, user
    // configuration, Git LFS binary or network repositories are used.
    const env = {
      PATH: bin + ':' + process.env.PATH,
      HOME: process.env.HOME,
      PNPM_LOG: pnpmLog,
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_AUTHOR_NAME: 'fixture',
      GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
      GIT_COMMITTER_NAME: 'fixture',
      GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
      CODEX_THREAD_ID: 'fixture',
    };
    const command = (binary, args, cwd, expected = 0) => {
      const result = spawnSync(binary, args, {
        cwd,
        env,
        encoding: 'utf8',
        timeout: 15000,
      });
      assert.equal(result.error, undefined);
      assert.equal(result.status, expected, result.stderr);
      // Git sends hook output to stderr.
      return (result.stdout + result.stderr).trim();
    };
    const git = (cwd, ...args) => command('git', args, cwd);

    const primary = join(temporary, 'primary');
    mkdirSync(join(primary, 'tools'), { recursive: true });
    git(primary, 'init', '-q', '--initial-branch=main');
    for (const name of [
      'setup-worktree.sh',
      'setup-git-hooks.sh',
      'assert-git-hooks-installed.sh',
    ]) {
      copyFileSync(
        new URL(`./${name}`, import.meta.url),
        join(primary, 'tools', name),
      );
    }
    writeFileSync(
      join(primary, 'tools/setup-nx-native-file-cache.sh'),
      '#!/bin/sh\nexit 0\n',
      {
        mode: 0o700,
      },
    );
    const legacyHooks = join(primary, '.git/repo-tools-husky');
    const trackedHooks = join(primary, '.githooks');
    for (const [directory, layout] of [
      [legacyHooks, 'legacy'],
      [trackedHooks, 'tracked'],
    ]) {
      mkdirSync(directory);
      for (const hook of ['pre-commit', 'pre-push']) {
        writeFileSync(
          join(directory, hook),
          `#!/bin/sh\necho ${layout}-${hook}\n`,
          {
            mode: 0o700,
          },
        );
      }
    }
    git(primary, 'config', '--local', 'core.hooksPath', legacyHooks);
    git(primary, 'add', '.');
    git(primary, 'commit', '-qm', 'fixture');

    command(
      '/bin/bash',
      [join(primary, 'tools/setup-worktree.sh')],
      primary,
      1,
    );
    command(
      'git',
      ['config', '--local', '--get', 'extensions.worktreeConfig'],
      primary,
      1,
    );

    const legacy = join(temporary, 'legacy');
    git(primary, 'worktree', 'add', '-q', '--detach', legacy);
    const linked = join(temporary, 'linked');
    git(primary, 'worktree', 'add', '-q', '-b', 'linked', linked);
    command('./tools/setup-git-hooks.sh', [], linked);
    for (const hook of ['pre-commit', 'pre-push']) {
      assert.equal(git(primary, 'hook', 'run', hook), `legacy-${hook}`);
      assert.equal(git(legacy, 'hook', 'run', hook), `legacy-${hook}`);
      assert.equal(git(linked, 'hook', 'run', hook), `tracked-${hook}`);
    }

    // Old Husky setup writes to the shared config again.
    git(legacy, 'config', '--local', 'core.hooksPath', legacyHooks);
    for (const hook of ['pre-commit', 'pre-push']) {
      assert.equal(git(linked, 'hook', 'run', hook), `tracked-${hook}`);
    }
    command('/bin/bash', [join(linked, 'tools/setup-worktree.sh')], linked);
    command('/bin/bash', ['-c', `grep -qx '${linked}' '${pnpmLog}'`], linked);
    assert.equal(
      git(linked, 'config', '--worktree', '--get', 'user.name'),
      'agent-lcars-bot',
    );
    command('git', ['config', '--local', '--get', 'user.name'], primary, 1);
    assert.equal(git(primary, 'status', '--porcelain'), '');
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
});
