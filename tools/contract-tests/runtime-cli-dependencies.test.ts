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

describe('native runtime dependency declarations', () => {
  it.each([
    ['anomalyco/opencode', 'opencode-version'],
    ['google-antigravity/antigravity-cli', 'agy-version'],
  ])(
    'registers %s and both platform locks with the updater',
    (repository, selector) => {
      const version = read(image + selector).trim();
      const platforms = releases.filter(
        (release) => release.repository === repository,
      );
      expect(platforms.map((release) => release.architecture).sort()).toEqual([
        'amd64',
        'arm64',
      ]);
      expect(
        platforms.every(
          (release) =>
            release.version === version &&
            /^[a-f0-9]{64}$/.test(release.sha256),
        ),
      ).toBe(true);
      expect(extracted(image + selector)).toEqual([
        { depName: repository, currentValue: version },
      ]);
      const locks = extracted(image + 'runtime-releases.json');
      for (const release of platforms) {
        expect(locks).toContainEqual({
          depName: repository,
          currentValue: version,
          currentDigest: release.sha256,
        });
      }
    },
  );

  it.each([
    ['aaif-goose/goose', 'goose-version', /(v[0-9.]+)/],
    ['twpayne/chezmoi', 'chezmoi-version', /([0-9.]+)/],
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

  it('pins @opencode/plugin in agents/opencode to the reviewed opencode-version with SHA-512 integrity', () => {
    const expectedVersion = read(image + 'opencode-version')
      .trim()
      .replace(/^v/, '');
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
    // The plugin reads its versions from the release the selector and the
    // platform locks read, so one lookup decides all four pins. Read from npm,
    // it matured minutes before the release and Renovate planned it alone.
    const selector = config.customManagers.find(
      (manager: { depNameTemplate?: string }) =>
        manager.depNameTemplate === 'anomalyco/opencode',
    );
    expect(plugin).toMatchObject({
      matchManagers: ['npm'],
      matchDepNames: ['@opencode/plugin'],
      overrideDatasource: selector.datasourceTemplate,
      overridePackageName: selector.depNameTemplate,
    });
    const tag = read(image + 'opencode-version').trim();
    expect(tag.match(new RegExp(plugin.extractVersion!))?.groups?.version).toBe(
      json('agents/opencode/package.json').dependencies['@opencode/plugin'],
    );
    // Renovate creates the branch only when it holds this many updates, and it
    // counts each pinned occurrence: the selector, every platform lock and the
    // plugin. Fewer would open a pull request that fails the pin test above;
    // more would never open one.
    const platformLocks = releases.filter(
      (release) => release.repository === 'anomalyco/opencode',
    );
    expect(group.minimumGroupSize).toBe(1 + platformLocks.length + 1);
  });
});
