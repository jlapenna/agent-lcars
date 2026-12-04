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

test('shared hooks survive the tracked hook migration and setup keeps identity local', () => {
  const temporary = mkdtempSync(join(tmpdir(), 'lcars-worktree-setup-'));
  try {
    const bin = join(temporary, 'bin');
    mkdirSync(bin);
    writeFileSync(
      join(bin, 'pnpm'),
      `#!/bin/sh
set -e
if [ "$*" = 'exec repo-install-husky-hooks' ]; then
  hooks="$(git rev-parse --path-format=absolute --git-common-dir)/repo-tools-husky"
  mkdir -p "$hooks"
  touch "$hooks/h"
  for hook in pre-commit pre-push run-hook; do
    cp "$(dirname "$0")/husky-dispatch" "$hooks/$hook"
  done
  git config --local core.hooksPath "$hooks"
else
  echo "$PWD" >> "$PNPM_LOG"
fi
`,
      { mode: 0o700 },
    );
    writeFileSync(join(bin, 'git-lfs'), '#!/bin/sh\ntest "$1" = version\n', {
      mode: 0o700,
    });
    // Husky exits successfully when the checked-out entry point is missing.
    writeFileSync(
      join(bin, 'husky-dispatch'),
      `#!/bin/sh
hook=".husky/\${0##*/}"
[ -f "$hook" ] || exit 0
exec sh "$hook" "$@"
`,
      { mode: 0o700 },
    );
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
    const hooks = ['pre-commit', 'pre-push'];
    mkdirSync(join(primary, '.husky'));
    for (const hook of hooks) {
      writeFileSync(
        join(primary, '.husky', hook),
        `#!/bin/sh\necho legacy-${hook}\n`,
        { mode: 0o700 },
      );
    }
    git(primary, 'add', '.');
    git(primary, 'commit', '-qm', 'legacy revision');
    command('./tools/setup-git-hooks.sh', [], primary);

    command('/bin/bash', ['tools/setup-worktree.sh'], primary, 1);
    const legacy = join(temporary, 'legacy');
    git(primary, 'worktree', 'add', '-q', '--detach', legacy);

    mkdirSync(join(primary, '.githooks'));
    for (const hook of hooks) {
      copyFileSync(
        new URL(`../.husky/${hook}`, import.meta.url),
        join(primary, '.husky', hook),
      );
      writeFileSync(
        join(primary, '.githooks', hook),
        `#!/bin/sh\necho tracked-${hook}\n`,
        { mode: 0o700 },
      );
    }
    git(primary, 'add', '.');
    git(primary, 'commit', '-qm', 'migrated revision');

    const frozen = join(temporary, 'frozen');
    git(primary, 'worktree', 'add', '-q', '--detach', frozen);
    const assertHooks = (cwd, layout) => {
      for (const hook of hooks) {
        assert.equal(git(cwd, 'hook', 'run', hook), `${layout}-${hook}`);
      }
    };
    assertHooks(primary, 'tracked');
    assertHooks(frozen, 'tracked');

    const fresh = join(temporary, 'fresh');
    git(primary, 'clone', '-q', primary, fresh);
    const linked = join(temporary, 'linked');
    git(fresh, 'worktree', 'add', '-q', '-b', 'linked', linked);
    command('/bin/bash', ['tools/setup-worktree.sh'], linked);
    command('/bin/bash', ['-c', `grep -qx '${linked}' '${pnpmLog}'`], linked);
    assertHooks(fresh, 'tracked');
    assertHooks(linked, 'tracked');
    assert.equal(
      git(linked, 'config', '--worktree', '--name-only', '--list'),
      'user.name\nuser.email',
    );

    // An older checkout can reinstall the bootstrap shared by its siblings.
    command('./tools/setup-git-hooks.sh', [], legacy);
    assertHooks(legacy, 'legacy');
    assertHooks(primary, 'tracked');
    assertHooks(frozen, 'tracked');
    assert.equal(
      git(linked, 'config', '--worktree', '--get', 'user.name'),
      'agent-lcars-bot',
    );
    command('git', ['config', '--local', '--get', 'user.name'], fresh, 1);
    assert.equal(git(primary, 'status', '--porcelain'), '');
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
});
