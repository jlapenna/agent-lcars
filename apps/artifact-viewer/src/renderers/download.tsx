import type { RendererProps } from '../renderer-props';

export default function DownloadRenderer({ file }: RendererProps) {
  return (
    <div className="p-4">
      <p className="text-ink-dim">
        This kind of file cannot be shown here. Comment on it in its Outline
        document.
      </p>
      <a
        className="button-primary mt-3 max-w-full"
        href={file.src}
        download={file.name}
      >
        <span className="truncate">Download {file.name}</span>
      </a>
    </div>
  );
}
