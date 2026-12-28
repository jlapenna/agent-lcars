'use client';

import { type ReactNode, useEffect, useRef, useState } from 'react';

/** Pin a compact status panel, but let a taller update scroll with the page. */
export function TaskStatus({ children }: { children: ReactNode }) {
  const panel = useRef<HTMLElement>(null);
  const [fits, setFits] = useState(false);
  useEffect(() => {
    const element = panel.current;
    if (!element) return;
    function measure() {
      if (element)
        setFits(
          element.getBoundingClientRect().height <= window.innerHeight - 32,
        );
    }
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    window.addEventListener('resize', measure);
    measure();
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', measure);
    };
  }, []);
  return (
    <aside
      ref={panel}
      className="desk-status"
      aria-label="Current status and actions"
      data-sticky={fits}
      id="task-status"
    >
      {children}
    </aside>
  );
}
