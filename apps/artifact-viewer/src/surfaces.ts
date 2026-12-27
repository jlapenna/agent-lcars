import { type ComponentType, lazy } from 'react';

import type { Anchor } from './anchors';
import type { AttachmentFile, OutlineDocument } from './outline-api';
import { extensionOf } from './params';

/**
 * Who takes comments on what a surface shows (docs/artifacts.md §6.2). This
 * property alone decides whether the viewer shows any comment interface.
 *
 * - `pinned`: LCARS renders the file and pins comments on it.
 * - `own`: the embedded page has its own comments; LCARS adds none.
 * - `document`: comments belong on the Outline document the file came from.
 */
export type CommentOwner = 'pinned' | 'own' | 'document';

/** The place to mark on the file. A new object marks it again. */
export interface Mark {
  anchor: Anchor;
  /** Bring it into view: the reader chose it from the comments. */
  reveal: boolean;
}

export interface RendererProps {
  file: AttachmentFile;
  mark: Mark | null;
  /** The reader chose "Pin a spot": the next press on the file is a pin. */
  pinning: boolean;
  onPin: (anchor: Anchor) => void;
}

export interface EmbedProps {
  document: OutlineDocument;
}

interface SurfaceBase {
  label: string;
  comments: CommentOwner;
}

export interface FileSurface extends SurfaceBase {
  extensions: readonly string[];
  /** `spot`: pins after "Pin a spot". `item`: any press on a row pins it. */
  pins?: 'spot' | 'item';
  Component: ComponentType<RendererProps>;
}

export interface EmbedSurface extends SurfaceBase {
  Component: ComponentType<EmbedProps>;
}

const FILE_SURFACES: readonly FileSurface[] = [
  {
    label: 'Web page',
    comments: 'document',
    extensions: ['html', 'htm'],
    Component: lazy(() => import('./renderers/html')),
  },
  {
    label: 'Image',
    comments: 'pinned',
    pins: 'spot',
    extensions: ['png', 'jpg', 'jpeg', 'webp', 'gif', 'svg'],
    Component: lazy(() => import('./renderers/image')),
  },
  {
    label: 'PDF',
    comments: 'pinned',
    pins: 'spot',
    extensions: ['pdf'],
    Component: lazy(() => import('./renderers/pdf')),
  },
  {
    label: '3D model',
    comments: 'pinned',
    pins: 'spot',
    extensions: ['stl', '3mf', 'step', 'stp'],
    Component: lazy(() => import('./renderers/model')),
  },
  {
    label: 'Table',
    comments: 'pinned',
    pins: 'item',
    extensions: ['csv', 'tsv', 'jsonl', 'ndjson'],
    Component: lazy(() => import('./renderers/table')),
  },
  {
    label: 'JSON',
    comments: 'pinned',
    pins: 'item',
    extensions: ['json'],
    Component: lazy(() => import('./renderers/json')),
  },
  {
    label: 'Text',
    comments: 'pinned',
    pins: 'item',
    extensions: [
      ...['txt', 'log', 'md', 'diff', 'patch', 'yaml', 'yml', 'toml', 'ini'],
      ...['env', 'sql', 'py', 'ts', 'tsx', 'js', 'jsx', 'go', 'rs', 'sh'],
      ...['xml', 'css'],
    ],
    Component: lazy(() => import('./renderers/text')),
  },
];

const DOWNLOAD: FileSurface = {
  label: 'File',
  comments: 'document',
  extensions: [],
  Component: lazy(() => import('./renderers/download')),
};

/** Outline has threaded comments of its own, so it is always shown alone. */
export const OUTLINE_DOCUMENT: EmbedSurface = {
  label: 'Outline document',
  comments: 'own',
  Component: lazy(() => import('./renderers/outline-document')),
};

export function surfaceForFile(name: string): FileSurface {
  const ext = extensionOf(name);
  return (
    FILE_SURFACES.find((surface) => surface.extensions.includes(ext)) ??
    DOWNLOAD
  );
}

export const showsCommentUi = (surface: SurfaceBase) =>
  surface.comments === 'pinned';
