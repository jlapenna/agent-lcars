import { type RefCallback, useCallback, useState } from 'react';

/** An element's content-box size, kept current as its container changes. */
export function useSize<T extends Element>(): [
  { width: number; height: number } | null,
  RefCallback<T>,
] {
  const [size, setSize] = useState<{ width: number; height: number } | null>(
    null,
  );
  const ref = useCallback((element: T | null) => {
    if (!element) return;
    const observer = new ResizeObserver(() => {
      setSize({ width: element.clientWidth, height: element.clientHeight });
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  return [size, ref];
}
