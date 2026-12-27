import { use, useEffect, useRef } from 'react';

import { SANDBOX_URL } from '../deployment';
import type { RendererProps } from '../renderer-props';

/**
 * An untrusted page, isolated as docs/artifacts.md §6.5 describes. The frame
 * must never gain `allow-same-origin`.
 */
export default function HtmlRenderer({ file }: RendererProps) {
  const html = use(file.text());
  const frame = useRef<HTMLIFrameElement>(null);
  useEffect(() => {
    const target = frame.current?.contentWindow;
    if (!target) return;
    const onReady = (event: MessageEvent) => {
      const data = event.data as { type?: unknown } | null;
      if (event.source !== target || data?.type !== 'sandbox-ready') return;
      window.removeEventListener('message', onReady);
      // The frame's origin is opaque, so no concrete target origin matches
      // it. The sandbox page checks who sent this and takes one message.
      target.postMessage({ type: 'render-html', html }, '*');
    };
    window.addEventListener('message', onReady);
    return () => window.removeEventListener('message', onReady);
  }, [html]);
  return (
    <iframe
      ref={frame}
      title={file.name}
      sandbox="allow-scripts allow-forms"
      src={SANDBOX_URL}
      className="absolute inset-0 size-full border-0 bg-white"
    />
  );
}
