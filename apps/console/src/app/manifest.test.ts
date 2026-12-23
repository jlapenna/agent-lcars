import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import manifest from './manifest';

const publicDir = join(__dirname, '..', '..', 'public');

/** Width and height from a PNG's IHDR chunk. */
function pngSize(bytes: Buffer): string {
  expect(bytes.subarray(1, 4).toString('ascii')).toBe('PNG');
  return `${bytes.readUInt32BE(16)}x${bytes.readUInt32BE(20)}`;
}

describe('web app manifest', () => {
  const m = manifest();

  it('meets Chrome installability: names, standalone display, Work start URL', () => {
    expect(m.name).toBe('Agent LCARS');
    expect(m.short_name).toBeTruthy();
    expect(m.display).toBe('standalone');
    expect(m.start_url).toBe('/work');
    expect(m.scope).toBe('/');
  });

  it('versions the regular and maskable icons by content and declares their actual sizes', () => {
    for (const purpose of ['any', 'maskable']) {
      const sizes = m.icons
        ?.filter((icon) => icon.purpose === purpose)
        .map((icon) => icon.sizes);
      expect(sizes).toEqual(['192x192', '512x512']);
    }
    for (const icon of m.icons ?? []) {
      const url = new URL(icon.src, 'https://console.example');
      expect(url.origin).toBe('https://console.example');
      const bytes = readFileSync(join(publicDir, url.pathname));
      expect(pngSize(bytes)).toBe(icon.sizes);
      // Chrome skips icon downloads when the manifest URL for an icon stays the same.
      const version = createHash('sha256')
        .update(bytes)
        .digest('hex')
        .slice(0, 8);
      expect(url.searchParams.get('v')).toBe(version);
    }
  });

  it('provides the apple touch icon referenced by the layout metadata', () => {
    const bytes = readFileSync(join(publicDir, 'apple-touch-icon.png'));
    expect(pngSize(bytes)).toBe('180x180');
  });
});
