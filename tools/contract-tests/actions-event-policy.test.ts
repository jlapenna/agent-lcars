import { readFile, readdir } from 'node:fs/promises';

import { describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';

const workflowPath = '.github/workflows/agent-automerge.yml';

const triggers = async (file: string) => {
  const workflow = parseYaml(await readFile(file, 'utf8')) as {
    on?: Record<string, unknown>;
  };
  return Object.keys(workflow.on ?? {}).sort();
};

describe('GitHub Actions event policy', () => {
  it('admits exactly the events the auto-merge workflow declares', async () => {
    const policy = JSON.parse(
      await readFile('infra/github-actions-policy/policy.json', 'utf8'),
    ) as {
      enforcement: string;
      conditions: { workflow_path: { include: string[] } };
      rules: { type: string; parameters: { allowed_events: string[] } }[];
    };
    expect(policy.enforcement).toBe('active');
    expect(policy.conditions.workflow_path.include).toEqual([workflowPath]);
    expect(policy.rules).toHaveLength(1);
    expect(policy.rules[0].type).toBe('restrict_action_events');
    expect([...policy.rules[0].parameters.allowed_events].sort()).toEqual(
      await triggers(workflowPath),
    );
  });

  it('keeps pull_request_target to the one workflow the policy admits', async () => {
    const dir = '.github/workflows';
    const users: string[] = [];
    for (const name of await readdir(dir)) {
      if (!/\.ya?ml$/.test(name)) continue;
      if ((await triggers(`${dir}/${name}`)).includes('pull_request_target')) {
        users.push(`${dir}/${name}`);
      }
    }
    expect(users).toEqual([workflowPath]);
  });
});
