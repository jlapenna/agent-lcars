#!/usr/bin/env node

// Assert the reviewer GitHub App against the expected state in
// tools/iam-contract/model.json (#3901): its registration, its installations
// and what each installation was actually granted. Read-only; prints one JSON
// finding per line and exits non-zero on any drift. Run without `pnpm install`.
//
// Homelab's IAM-contract collector asserts the fleet and autoscaler Apps, whose
// keys are deployed on its controller, and fleet coverage.

import { readFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

import { createAppJwt } from './configure-github-app-webhook.mjs';

// Model `key` of the App asserted here, and the environment variable holding
// its private key.
const APP_KEY = 'reviewer';
const PRIVATE_KEY_VARIABLE = 'REVIEWER_APP_PRIVATE_KEY';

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

export async function auditApp({ expected, jwt, github }) {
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

  return findings;
}

async function main() {
  const privateKey = process.env[PRIVATE_KEY_VARIABLE];
  if (!privateKey) throw new Error(`${PRIVATE_KEY_VARIABLE} is required`);
  const model = JSON.parse(readFileSync(MODEL_PATH, 'utf8'));
  const expected = model.githubApps.find((app) => app.key === APP_KEY);
  if (!expected) throw new Error(`The model has no App with key ${APP_KEY}`);
  const findings = await auditApp({
    expected,
    jwt: createAppJwt(expected.clientId, privateKey),
    github: createGitHub(),
  });
  for (const finding of findings) console.log(JSON.stringify(finding));
  if (findings.length > 0) {
    console.error(
      `${findings.length} App registration finding(s): fix the App or installation in GitHub, or update tools/iam-contract/model.json.`,
    );
    process.exitCode = 1;
  } else {
    console.log(`GitHub App ${expected.slug} matches the model.`);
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
