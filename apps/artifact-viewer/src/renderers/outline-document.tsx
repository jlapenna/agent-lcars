import type { EmbedProps } from '../renderer-props';

/** Outline's own page, with its own editor and comments. */
export default function OutlineDocumentRenderer({ document }: EmbedProps) {
  return (
    <iframe
      title={document.title}
      src={document.url}
      className="absolute inset-0 size-full border-0"
    />
  );
}
