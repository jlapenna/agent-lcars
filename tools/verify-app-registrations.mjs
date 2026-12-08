#!/usr/bin/env node

// Assert the fleet and reviewer GitHub Apps against the expected state in
// tools/iam-contract/model.json (#3901): each App's registration, its
// installations, what each installation was actually granted, and that every
// fleet repository is covered. Read-only; prints one JSON finding per line and
// exits non-zero on any drift. Run without `pnpm install`.

import { readFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

import { createAppJwt } from './configure-github-app-webhook.mjs';

// Model `key` of each App asserted here, and the environment variable holding
// its private key. The autoscaler App is asserted by Homelab, which holds its
// key.
export const AUDITED_APPS = {
  fleet: 'FLEET_APP_PRIVATE_KEY',
  reviewer: 'REVIEWER_APP_PRIVATE_KEY',
};

const MODEL_PATH = fileURLToPath(
  new URL('./iam-contract/model.json', import.meta.url),
);

export function createGitHub(fetchImpl = fetch) {
  return async (path, token, method = 'GET', body) => {
    const response = await fetchImpl(`https://api.github.com${path}`, {
      method,
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${token}`,
        'X-GitHub-Api-Version': '2022-11-28',
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(30_000),
    });
    if (response.status === 404) return undefined;
    // Never include response bodies or tokens.
    if (!response.ok)
      throw new Error(`GitHub ${method} ${path} failed: ${response.status}`);
    return response.status === 204 ? null : response.json();
  };
}

async function pages(github, path, token, key) {
  const rows = [];
  for (let page = 1; ; page++) {
    const result = await github(`${path}?per_page=100&page=${page}`, token);
    const batch = key ? result?.[key] : result;
    if (!Array.isArray(batch)) throw new Error(`Unexpected list from ${path}`);
    rows.push(...batch);
    if (batch.length < 100) return rows;
  }
}

function sorted(values) {
  return [...values].sort();
}

async function selectedRepositories(github, jwt, installationId) {
  const minted = await github(
    `/app/installations/${installationId}/access_tokens`,
    jwt,
    'POST',
    { permissions: { metadata: 'read' } },
  );
  try {
    const listed = await pages(
      github,
      '/installation/repositories',
      minted.token,
      'repositories',
    );
    return sorted(listed.map((repository) => repository.full_name));
  } finally {
    await github('/installation/token', minted.token, 'DELETE');
  }
}

export async function auditApp({ expected, jwt, fleetRepositories, github }) {
  const findings = [];
  const label = `github-app ${expected.slug}`;
  const compare = (check, want, got) => {
    if (!isDeepStrictEqual(want, got))
      findings.push({
        check: `${label} ${check}`,
        expected: want,
        actual: got,
      });
  };

  const app = await github('/app', jwt);
  compare('slug', expected.slug, app.slug);
  compare('client id', expected.clientId, app.client_id);
  compare('owner', expected.owner, {
    login: app.owner?.login,
    type: app.owner?.type,
  });
  compare('permissions', expected.permissions, app.permissions);

  const live = await pages(github, '/app/installations', jwt);
  compare(
    'installation ids',
    sorted(expected.installations.map((item) => item.id)),
    sorted(live.map((item) => item.id)),
  );
  for (const want of expected.installations) {
    const got = live.find((item) => item.id === want.id);
    if (!got) continue;
    const prefix = `installation ${want.id} (${want.account})`;
    compare(`${prefix} account`, want.account, got.account?.login);
    compare(
      `${prefix} repository_selection`,
      want.repositorySelection,
      got.repository_selection,
    );
    // What the installation holds. It trails the registration until the
    // account owner accepts a permission change.
    compare(`${prefix} permissions`, expected.permissions, got.permissions);
    // Under "all" the account decides membership, so only a "selected" list
    // records a choice.
    if (want.repositorySelection === 'selected')
      compare(
        `${prefix} repositories`,
        sorted(want.repositories ?? []),
        await selectedRepositories(github, jwt, want.id),
      );
  }

  const covered = [];
  for (const repository of fleetRepositories)
    if (await github(`/repos/${repository}/installation`, jwt))
      covered.push(repository);
  return { findings, covered };
}

export async function auditApps({ model, privateKeys, github, now }) {
  const findings = [];
  const covered = new Set();
  for (const key of Object.keys(AUDITED_APPS)) {
    const expected = model.githubApps.find((app) => app.key === key);
    if (!expected) throw new Error(`The model has no App with key ${key}`);
    const result = await auditApp({
      expected,
      jwt: createAppJwt(expected.clientId, privateKeys[key], now),
      fleetRepositories: model.fleetRepositories,
      github,
    });
    findings.push(...result.findings);
    for (const repository of result.covered) covered.add(repository);
  }
  // "Added to Terraform and the WIF pool, but not to the App" (#1380).
  for (const repository of model.fleetRepositories)
    if (!covered.has(repository))
      findings.push({
        check: `fleet coverage ${repository}`,
        expected: 'covered by an installation of an audited App',
        actual: 'not installed on this repository',
      });
  return findings;
}

async function main() {
  const privateKeys = {};
  for (const [key, variable] of Object.entries(AUDITED_APPS)) {
    privateKeys[key] = process.env[variable];
    if (!privateKeys[key]) throw new Error(`${variable} is required`);
  }
  const findings = await auditApps({
    model: JSON.parse(readFileSync(MODEL_PATH, 'utf8')),
    privateKeys,
    github: createGitHub(),
  });
  for (const finding of findings) console.log(JSON.stringify(finding));
  if (findings.length > 0) {
    console.error(
      `${findings.length} App registration finding(s): fix the App or installation in GitHub, or update tools/iam-contract/model.json.`,
    );
    process.exitCode = 1;
  } else {
    console.log('GitHub App registrations match the model.');
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  main().catch((error) => {
    console.error(
      `App registration audit could not complete: ${error.message}`,
    );
    process.exitCode = 1;
  });
}
