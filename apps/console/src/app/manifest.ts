import type { MetadataRoute } from 'next';

import { APP_GROUND } from '../lib/app-ground';

// Change the URL when the PNG changes so installed Chrome apps fetch it.
// manifest.test.ts checks each version against the file's SHA-256 prefix.
const icon192 = '/icon-192.png?v=f474f115';
const icon512 = '/icon-512.png?v=19b4edce';

/**
 * Web app manifest that makes the console installable from Chrome (Android
 * "Install app" / WebAPK). Served at /manifest.webmanifest, which the auth
 * proxy leaves public: browsers fetch it without credentials. Icons are
 * rendered from design/assets/icons/app-icon.svg, whose glyph stays inside
 * the maskable safe zone, so the same files serve both purposes.
 */
export default function manifest(): MetadataRoute.Manifest {
  return {
    id: '/',
    name: 'Agent LCARS',
    short_name: 'LCARS',
    description: 'Agent LCARS fleet console',
    start_url: '/work',
    scope: '/',
    display: 'standalone',
    orientation: 'any',
    background_color: APP_GROUND,
    theme_color: APP_GROUND,
    icons: [
      {
        src: icon192,
        sizes: '192x192',
        type: 'image/png',
        purpose: 'any',
      },
      {
        src: icon512,
        sizes: '512x512',
        type: 'image/png',
        purpose: 'any',
      },
      {
        src: icon192,
        sizes: '192x192',
        type: 'image/png',
        purpose: 'maskable',
      },
      {
        src: icon512,
        sizes: '512x512',
        type: 'image/png',
        purpose: 'maskable',
      },
    ],
  };
}
