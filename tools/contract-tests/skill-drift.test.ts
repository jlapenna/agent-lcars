import { execFileSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { runInNewContext } from 'node:vm';

import { expect, it } from 'vitest';

const workflow = readFileSync(
  join(import.meta.dirname, '../../.lcars/jobs/skill-drift/workflow.js'),
  'utf8',
);

// Run the job body with local stand-ins for the workflow host and its agents.
async function checkedSkills(only: string, cwd?: string) {
  const checked: string[] = [];
  await runInNewContext(
    `(async () => { ${workflow.replace(/^export /, '')} })()`,
    {
      args: { only },
      phase: () => undefined,
      parallel: (tasks: (() => unknown)[]) =>
        Promise.all(tasks.map((run) => run())),
      agent(prompt: string, { label }: { label: string }) {
        if (label === 'confirm') return 'Confirmed';
        if (label === 'list') {
          if (!cwd) throw new Error('Unexpected discovery for named skills');
          const command = prompt.split('`')[1];
          if (!command) throw new Error('Missing discovery command');
          const paths = execFileSync('sh', ['-c', command], {
            cwd,
            encoding: 'utf8',
            env: { PATH: process.env.PATH },
          });
          return {
            skills: paths
              .trim()
              .split('\n')
              .map((path) => basename(dirname(path))),
          };
        }
        checked.push(label);
        return 'No findings';
      },
    },
  );
  return checked.sort();
}

it('checks both ordinary and symlinked skill directories by default', async ({
  onTestFinished,
}) => {
  const cwd = mkdtempSync(join(tmpdir(), 'skill-drift-'));
  onTestFinished(() => rmSync(cwd, { recursive: true, force: true }));
  const skills = join(cwd, '.agents/skills');
  mkdirSync(join(skills, 'local'), { recursive: true });
  writeFileSync(join(skills, 'local/SKILL.md'), '');
  mkdirSync(join(cwd, 'shared'));
  writeFileSync(join(cwd, 'shared/SKILL.md'), '');
  symlinkSync('../../shared', join(skills, 'linked'), 'dir');

  // The index tracks the link itself, not the SKILL.md reached through it.
  const options = { cwd, env: { PATH: process.env.PATH } };
  execFileSync('git', ['init', '-q'], options);
  execFileSync('git', ['add', '.'], options);
  expect(await checkedSkills('', cwd)).toEqual(['linked', 'local']);
});

it('checks each named skill once even when a name is repeated', async () => {
  expect(await checkedSkills('alpha beta alpha')).toEqual(['alpha', 'beta']);
});
