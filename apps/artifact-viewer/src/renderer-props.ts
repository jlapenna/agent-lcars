import type { Anchor } from './anchors';
import type { AttachmentFile, OutlineDocument } from './outline-api';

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
