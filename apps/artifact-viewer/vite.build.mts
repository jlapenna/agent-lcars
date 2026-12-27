import path from 'node:path';

import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';
import { viteStaticCopy } from 'vite-plugin-static-copy';

const repoRoot = path.resolve(import.meta.dirname, '../..');
const packageFolder = (name: string) =>
  path.join(repoRoot, 'node_modules', name);

export default defineConfig({
  root: import.meta.dirname,
  // Relative, so the page works wherever the edge mounts it.
  base: './',
  plugins: [
    react(),
    tailwindcss(),
    viteStaticCopy({
      targets: [
        // PDF.js reads these by name at run time.
        ...['cmaps', 'standard_fonts', 'wasm', 'iccs'].map((folder) => ({
          src: `${packageFolder('pdfjs-dist')}/${folder}/*`,
          dest: `pdfjs/${folder}`,
          rename: { stripBase: true as const },
        })),
        {
          src: `${packageFolder('occt-import-js')}/dist/license.*.txt`,
          dest: 'licenses',
          rename: { stripBase: true as const },
        },
      ],
    }),
  ],
  worker: { format: 'es' },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    // Never inline as data: URLs, which the page's CSP does not allow.
    assetsInlineLimit: 0,
  },
});
