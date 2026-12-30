'use client';

import { type ReactNode, useEffect, useRef, useState } from 'react';

/** Keep the semantic code/table viewport reachable only while it overflows. */
export function MarkdownScrollport({
  as: Element = 'div',
  label,
  className,
  children,
}: {
  as?: 'div' | 'pre';
  label: string;
  className?: string;
  children: ReactNode;
}) {
  const viewport = useRef<HTMLElement | null>(null);
  const [overflows, setOverflows] = useState(false);
  useEffect(() => {
    const element = viewport.current;
    if (!element) return;
    const measure = () =>
      setOverflows(
        element.clientWidth > 0 &&
          element.scrollWidth > element.clientWidth + 1,
      );
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    for (const child of element.children) observer.observe(child);
    document.fonts?.addEventListener('loadingdone', measure);
    measure();
    return () => {
      observer.disconnect();
      document.fonts?.removeEventListener('loadingdone', measure);
    };
  }, [children]);
  return (
    <Element
      ref={(element: HTMLElement | null) => {
        viewport.current = element;
      }}
      className={className}
      role="region"
      aria-label={label}
      tabIndex={overflows ? 0 : undefined}
      title={overflows ? 'Scroll sideways to read all content' : undefined}
    >
      {children}
    </Element>
  );
}
