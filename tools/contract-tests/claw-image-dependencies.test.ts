import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const image = 'apps/runner-autoscaler/claw-image/';
const json = (path: string) =>
  JSON.parse(readFileSync(resolve(image + path), 'utf8'));

// PR checks never build the claw image, whose `npm ci` refuses a lock that
// disagrees with the manifest. #4054 bumped package.json while Renovate failed
// to regenerate the lock, and Verify passed.
describe('claw image npm dependencies', () => {
  it('locks exactly the versions the manifest pins', () => {
    const manifest = json('package.json');
    const lock = json('package-lock.json');
    expect(lock.packages[''].dependencies).toEqual(manifest.dependencies);
    for (const [name, version] of Object.entries(manifest.dependencies)) {
      expect(lock.packages['node_modules/' + name]?.version).toBe(version);
    }
  });
});
