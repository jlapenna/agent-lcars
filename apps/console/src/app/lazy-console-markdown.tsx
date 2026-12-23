'use client';

import { Loader } from '@mantine/core';
import dynamic from 'next/dynamic';

// Fetch the shared renderer only when a client-loaded preview has a body.
export const LazyConsoleMarkdown = dynamic(
  // eslint-disable-next-line no-restricted-syntax -- #2201 browser-only on-demand preview chunk, matching QuickTaskDialog; no server dynamic dependency or new renderer.
  () => import('./console-markdown').then((module) => module.ConsoleMarkdown),
  { ssr: false, loading: () => <Loader size="xs" /> },
);
