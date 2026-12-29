import { readFileSync } from 'node:fs';

import { expect, it } from 'vitest';
import { parse } from 'yaml';

const read = (path: string) => readFileSync(path, 'utf8');

it('provisions every bound issue label and keeps the local planner on the no-tool default profile', () => {
  const { env } = parse(read('apps/console/apphosting.yaml'));
  const watched: Array<{
    owner: string;
    name: string;
    issueProfiles?: Record<string, string>;
  }> = JSON.parse(
    env.find(
      ({ variable }: { variable: string }) =>
        variable === 'AGENT_LCARS_WATCHED_REPOS',
    ).value,
  );
  const manifest = JSON.parse(read('config/github-labels.json'));
  for (const { owner, name, issueProfiles } of watched) {
    for (const label of Object.keys(issueProfiles ?? {})) {
      expect(manifest.labels[label]).toBeDefined();
      expect(manifest.repositories[`${owner}/${name}`].labels).toContain(label);
    }
  }
  const home = watched.find(
    ({ owner, name }) => owner === 'jlapenna' && name === 'agent-lcars',
  );
  const planner = home?.issueProfiles?.['agent-profile:planner'];
  expect(planner).toBe('planner');
  const directory = `.lcars/agents/${planner}`;
  const agent = parse(read(`${directory}/agent.yaml`));
  expect(agent.profile ?? 'default').toBe('default');
  expect(agent.harness ?? 'openclaw').toBe('openclaw');
  const { tools } = JSON.parse(read(`${directory}/config.json`));
  expect(tools.profile).toBe('minimal');
  expect(tools.elevated.enabled).toBe(false);
  expect(tools.deny).toEqual(
    expect.arrayContaining([
      'exec',
      'group:fs',
      'message',
      'sessions_spawn',
      'session_status',
      'web_fetch',
    ]),
  );
  expect(
    JSON.parse(read(`${directory}/approvals.json`)).agents.main,
  ).toMatchObject({
    security: 'allowlist',
    allowlist: [],
    autoAllowSkills: false,
    askFallback: 'deny',
  });
});
