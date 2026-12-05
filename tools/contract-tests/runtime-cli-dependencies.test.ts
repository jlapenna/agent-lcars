import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const image = 'apps/runner-autoscaler/runner-image/';
const read = (path: string) => readFileSync(resolve(path), 'utf8');
const json = (path: string) => JSON.parse(read(path));
const config = json('renovate.json');
const releases = json(image + 'runtime-releases.json').releases as Array<{
  repository: string;
  version: string;
  architecture: string;
  asset: string;
  sha256: string;
}>;

function extracted(path: string) {
  return config.customManagers.flatMap(
    (manager: {
      managerFilePatterns: string[];
      matchStrings: string[];
      depNameTemplate?: string;
    }) => {
      if (
        !manager.managerFilePatterns.some((pattern) =>
          new RegExp(pattern.slice(1, -1)).test(path),
        )
      )
        return [];
      return manager.matchStrings.flatMap((pattern) =>
        [...read(path).matchAll(new RegExp(pattern, 'g'))].map((match) => ({
          depName: manager.depNameTemplate,
          ...match.groups,
        })),
      );
    },
  );
}

function openCodeTag(): string {
  const versions = new Set(
    releases
      .filter((release) => release.repository === 'anomalyco/opencode')
      .map((release) => release.version),
  );
  expect(versions.size).toBe(1);
  return [...versions][0];
}

describe('native runtime dependency declarations', () => {
  it.each([
    'anomalyco/opencode',
    'google-antigravity/antigravity-cli',
    'aaif-goose/goose',
    'twpayne/chezmoi',
  ])(
    'locks %s on both platforms in runtime-releases.json alone, where the updater moves it',
    (repository) => {
      const platforms = releases.filter(
        (release) => release.repository === repository,
      );
      expect(platforms.map((release) => release.architecture).sort()).toEqual([
        'amd64',
        'arm64',
      ]);
      expect(new Set(platforms.map((release) => release.version)).size).toBe(1);
      const locks = extracted(image + 'runtime-releases.json');
      for (const release of platforms) {
        expect(release.sha256).toMatch(/^[a-f0-9]{64}$/);
        expect(locks).toContainEqual({
          depName: repository,
          currentValue: release.version,
          currentDigest: release.sha256,
        });
      }
      // No second file records the version: every custom manager that
      // reports this tool reads the lock.
      for (const manager of config.customManagers) {
        if (manager.depNameTemplate === repository) {
          throw new Error(`${repository} has a second version selector`);
        }
      }
    },
  );

  it.each([
    ['gitleaks/gitleaks', 'repo-checks.env', /GITLEAKS_VERSION=([0-9.]+)/],
    ['koalaman/shellcheck', 'repo-checks.env', /SHELLCHECK_VERSION=([0-9.]+)/],
  ])(
    'tracks %s from its version selector and both platform locks with the updater',
    (repository, selector, pattern) => {
      const version = pattern.exec(read(image + selector))![1];
      expect(extracted(image + selector)).toContainEqual({
        depName: repository,
        currentValue: version,
      });
      const platforms = releases.filter(
        (release) => release.repository === repository,
      );
      expect(platforms.map((release) => release.architecture).sort()).toEqual([
        'amd64',
        'arm64',
      ]);
      const locks = extracted(image + 'runtime-releases.json');
      for (const release of platforms) {
        expect(release.version.replace(/^v/, '')).toBe(
          version.replace(/^v/, ''),
        );
        expect(locks).toContainEqual({
          depName: release.repository,
          currentValue: release.version,
          currentDigest: release.sha256,
        });
      }
    },
  );

  it('keeps the npm CLI manifest and lock usable on both fleet architectures', () => {
    const manifest = json(image + 'runtime-clis/package.json');
    const lock = json(image + 'runtime-clis/package-lock.json');
    expect(lock.packages[''].dependencies).toEqual(manifest.dependencies);
    for (const name of ['@openai/codex', '@anthropic-ai/claude-code']) {
      expect(lock.packages['node_modules/' + name].version).toBe(
        manifest.dependencies[name],
      );
      for (const architecture of ['x64', 'arm64']) {
        const binary =
          lock.packages['node_modules/' + name + '-linux-' + architecture];
        expect(binary.cpu).toContain(architecture);
        expect(binary.os).toContain('linux');
        expect(binary.integrity).toMatch(/^sha512-/);
      }
    }
  });

  it('pins @opencode/plugin in agents/opencode to the locked OpenCode release with SHA-512 integrity', () => {
    const expectedVersion = openCodeTag().replace(/^v/, '');
    const manifest = json('agents/opencode/package.json');
    const lock = json('agents/opencode/package-lock.json');
    expect(manifest.dependencies).toEqual({
      '@opencode/plugin': expectedVersion,
    });
    expect(lock.packages[''].dependencies).toEqual(manifest.dependencies);
    const entry = lock.packages['node_modules/@opencode/plugin'];
    expect(entry.version).toBe(expectedVersion);
    expect(entry.integrity).toMatch(/^sha512-/);
  });

  it('lands OpenCode updates unattended, in one pull request holding every pin', () => {
    type Rule = {
      groupSlug?: string;
      matchManagers?: string[];
      matchDepNames?: string[];
      minimumGroupSize?: number;
      minimumReleaseAge?: string;
      overrideDatasource?: string;
      overridePackageName?: string;
      extractVersion?: string;
      automerge?: boolean;
      draftPR?: boolean;
    };
    const openCode = ['anomalyco/opencode', '@opencode/plugin'];
    const rules = (config.packageRules as Rule[]).filter((rule) =>
      rule.matchDepNames?.some((name) => openCode.includes(name)),
    );
    // No rule may hold OpenCode back as a draft or turn its automerge off,
    // which is what parked #3801 on the maintainer.
    for (const rule of rules) {
      expect(rule.automerge).toBeUndefined();
      expect(rule.draftPR).toBeUndefined();
    }
    expect(rules).toHaveLength(2);
    const [group, plugin] = rules;
    expect(group.groupSlug).toBe('opencode-runtime');
    expect(group.matchDepNames).toEqual(openCode);
    // The shared preset ages npm packages a day; the release waits as long.
    expect(group.minimumReleaseAge).toBe('1 day');
    // The plugin reads its versions from the releases the platform locks
    // read, so one lookup decides every pin. Read from npm, it matured
    // minutes before the release and Renovate planned it alone.
    expect(plugin).toMatchObject({
      matchManagers: ['npm'],
      matchDepNames: ['@opencode/plugin'],
      overrideDatasource: 'github-releases',
      overridePackageName: 'anomalyco/opencode',
    });
    expect(
      openCodeTag().match(new RegExp(plugin.extractVersion!))?.groups?.version,
    ).toBe(
      json('agents/opencode/package.json').dependencies['@opencode/plugin'],
    );
    // Renovate creates the branch only when it holds this many updates, and it
    // counts each pinned occurrence: every platform lock and the plugin.
    // Fewer would open a pull request that fails the pin test above; more
    // would never open one.
    const platformLocks = releases.filter(
      (release) => release.repository === 'anomalyco/opencode',
    );
    expect(group.minimumGroupSize).toBe(platformLocks.length + 1);
  });
});
