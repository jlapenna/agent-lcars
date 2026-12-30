import fs from 'node:fs';
import path from 'node:path';

import { assert, describe, expect, it } from 'vitest';

// This repo owns the MODEL of the fleet's identity state. Comparing it to
// live GitHub and GCP is drift detection, which is monitoring, and monitoring
// lives in one place in this fleet: jlapenna/homelab's observability layer
// (bin/emit-iam-contract-metrics.py reads this file from main and publishes
// node_homelab_iam_contract_* for node-exporter).
//
// What belongs here is the offline half - the model must stay internally
// coherent and tied to the Terraform it describes, which needs no credentials
// and is a real test (jlapenna/agent-lcars#1376).

const repoRoot = path.resolve(import.meta.dirname, '../..');
const modelPath = path.join(repoRoot, 'tools/iam-contract/model.json');

type Provider = {
  attributeCondition?: string | null;
};
type Pool = {
  providers?: Record<string, Provider>;
  providersListable?: boolean;
};
type Installation = {
  id: number;
  account: string;
  repositorySelection?: string;
  repositories?: string[];
};
type Model = {
  fleetRepositories: string[];
  githubApps: {
    slug: string;
    clientId: string;
    permissions?: Record<string, string>;
    installations: Installation[];
  }[];
  gcpProjects: Record<
    string,
    {
      pools: Record<string, Pool>;
      userManagedKeyAllowlist?: { serviceAccount: string; reason: string }[];
    }
  >;
  secretIamPolicies: {
    project: string;
    secret: string;
    bindings: Record<string, string[]>;
  }[];
  serviceAccountIamPolicies?: {
    project: string;
    serviceAccount: string;
    rationale: string;
    bindings: Record<string, string[]>;
  }[];
};

const model = JSON.parse(fs.readFileSync(modelPath, 'utf8')) as Model;

/**
 * Reproduce `local.github_repositories` from infra/terraform without running
 * Terraform: the shared `github` pool's condition is generated from it, so a
 * repo added to one and not the other is exactly the drift this catches.
 */
function terraformFleetRepositories(): string[] {
  const variables = fs.readFileSync(
    path.join(repoRoot, 'infra/terraform/variables.tf'),
    'utf8',
  );
  const scalar = (name: string): string => {
    const match = variables.match(
      new RegExp(`variable "${name}" \\{[^}]*?default\\s*=\\s*"([^"]+)"`, 's'),
    );
    if (!match) throw new Error(`no default for variable ${name}`);
    return match[1];
  };
  const additionalBlock = variables.match(
    /variable "additional_fleet_repositories" \{.*?default\s*=\s*\[(.*?)\]/s,
  );
  if (!additionalBlock) {
    throw new Error('no default for variable additional_fleet_repositories');
  }
  const additional = [...additionalBlock[1].matchAll(/"([^"]+)"/g)].map(
    (match) => match[1],
  );
  return [
    `${scalar('github_owner')}/${scalar('github_repository')}`,
    scalar('sprinkles_repository'),
    scalar('homelab_repository'),
    ...additional,
  ];
}

describe('IAM contract model', () => {
  it('lists exactly the fleet repositories Terraform builds the shared pool from', () => {
    expect([...model.fleetRepositories].sort()).toEqual(
      [...terraformFleetRepositories()].sort(),
    );
  });

  it("pins the shared github pool's condition to that same generated string", () => {
    const condition =
      model.gcpProjects['agent-lcars'].pools['github'].providers?.['github']
        ?.attributeCondition;
    const generated = `assertion.repository in [${terraformFleetRepositories()
      .map((repository) => `'${repository}'`)
      .join(', ')}]`;
    expect(condition).toBe(generated);
  });

  it('gives every key exemption a reason', () => {
    for (const project of Object.values(model.gcpProjects)) {
      for (const entry of project.userManagedKeyAllowlist ?? []) {
        expect(entry.serviceAccount).toMatch(/@.+\.iam\.gserviceaccount\.com$/);
        expect(entry.reason).not.toHaveLength(0);
      }
    }
  });

  it('maps the allowlisted telemetry keys to distinct sources and privileges in the rotation guide', () => {
    const keys = model.gcpProjects['agent-lcars'].userManagedKeyAllowlist ?? [];
    const inventory = fs.readFileSync(
      path.join(repoRoot, 'docs/fleet-credentials.md'),
      'utf8',
    );
    // Keep evidence in the same inventory entry. Other credentials also use
    // homegit and the same key administration role.
    const section = inventory
      .split(/^## /m)
      .find((entry) => entry.split('\n', 1)[0].includes('host-telemetry'));
    assert.isDefined(section, 'Missing workstation telemetry key inventory');
    const rows = section
      .split('\n')
      .filter((line) => line.startsWith('|'))
      .map((line) =>
        line
          .split('|')
          .slice(1, -1)
          .map((cell) => cell.trim()),
      );
    const column = (account: string) => {
      expect(keys.map((key) => key.serviceAccount)).toContain(
        account + '@agent-lcars.iam.gserviceaccount.com',
      );
      const index = rows[0].indexOf('`' + account + '`');
      expect(index, account).toBeGreaterThan(0);
      return Object.fromEntries<string>(
        rows.map((row) => [row[0], row[index]]),
      );
    };

    const host = column('host-telemetry');
    expect(host['Canonical source']).toContain(
      'AGENT_TELEMETRY_WRITER_KEY_JSON_B64',
    );
    expect(host.Delivery).toContain('homegit publish');
    expect(host.Delivery).toContain('~/.config/agent-lcars/writer-key.json');
    expect(host.Authority).toMatch(/no Work grant/i);
    const runner = column('telemetry-writer');
    expect(runner['Canonical source']).toContain('agent_lcars_writer_key_json');
    expect(runner.Authority).toContain('work.executor');
    expect(section).toContain('roles/iam.serviceAccountKeyAdmin');
    expect(section).toContain('maintainer');
    expect(section).toContain('gcloud iam service-accounts keys delete');
  });

  it("pins the work-reader's impersonation set to the binding Terraform declares", () => {
    // The model names who may mint the read-only Work identity's tokens; the
    // Terraform resource is what makes it true. A second member added to
    // either side alone is the widening this guards against (#2502).
    const main = fs.readFileSync(
      path.join(repoRoot, 'infra/terraform/main.tf'),
      'utf8',
    );
    const block = main.match(
      /resource "google_service_account_iam_member" "work_reader_token_creator" \{(.*?)\n\}/s,
    );
    if (!block) throw new Error('no work_reader_token_creator resource');
    const attribute = (name: string): string | undefined =>
      block[1].match(new RegExp(`\\b${name}\\s*=\\s*"([^"]+)"`))?.[1];
    const accountId = main.match(
      /resource "google_service_account" "work_reader" \{[^}]*?account_id\s*=\s*"([^"]+)"/s,
    )?.[1];

    const policies = (model.serviceAccountIamPolicies ?? []).filter((entry) =>
      entry.serviceAccount.startsWith('work-reader@'),
    );
    expect(policies).toEqual([
      {
        project: 'agent-lcars',
        serviceAccount: `${accountId}@agent-lcars.iam.gserviceaccount.com`,
        rationale: expect.stringMatching(/\S/),
        bindings: { [attribute('role') ?? '']: [attribute('member')] },
      },
    ]);
    // Nothing else in any Terraform file refers to this account: no second
    // impersonation binding (by .name, .id or .email), no project role for
    // it (.member/.email), and no hard-coded address.
    const terraformDir = path.join(repoRoot, 'infra/terraform');
    const everyFile = fs
      .readdirSync(terraformDir)
      .filter((file) => file.endsWith('.tf'))
      .map((file) => fs.readFileSync(path.join(terraformDir, file), 'utf8'))
      .join('\n');
    expect(
      everyFile.match(/google_service_account\.work_reader\.\w+/g) ?? [],
    ).toEqual(['google_service_account.work_reader.name']);
    expect(everyFile).not.toMatch(/work-reader@/);
  });

  it('keeps claude-token-reader off GitHub WIF and narrows telemetry_writer WIF to agent-lcars', () => {
    const terraformDir = path.join(repoRoot, 'infra/terraform');
    const everyFile = fs
      .readdirSync(terraformDir)
      .filter((file) => file.endsWith('.tf'))
      .map((file) => fs.readFileSync(path.join(terraformDir, file), 'utf8'))
      .join('\n');

    expect(
      everyFile.match(/google_service_account\.claude_token_reader\.\w+/g) ??
        [],
    ).toEqual(['google_service_account.claude_token_reader.email']);
    expect(everyFile).not.toMatch(/claude-token-reader@/);

    // No workflow may act as the runners' telemetry identity.
    expect(everyFile).not.toMatch(
      /google_service_account\.telemetry_writer\.name/,
    );
  });
});
