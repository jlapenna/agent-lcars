import { useEffect, useRef } from 'react';

import type { Mark } from '../renderer-props';

/** A position as fractions of the pinned area's width and height. */
export interface Spot {
  x: number;
  y: number;
}

/**
 * Lies over an image, page or model. While pinning it takes the next press;
 * otherwise it only shows the marked spot and lets every gesture through.
 */
export function SpotLayer({
  pinning,
  spot,
  mark,
  onSpot,
}: {
  pinning: boolean;
  spot?: Spot | null;
  /** Whose spot this is; a mark to reveal is scrolled to. */
  mark?: Mark | null;
  onSpot: (spot: Spot) => void;
}) {
  return (
    <>
      {spot && <Marker spot={spot} mark={mark} />}
      {pinning && (
        <button
          type="button"
          className="absolute inset-0 cursor-crosshair"
          aria-label="Pin here. Enter pins the middle."
          onClick={(event) => {
            const box = event.currentTarget.getBoundingClientRect();
            const fromKeyboard = event.detail === 0;
            onSpot({
              x: fromKeyboard ? 0.5 : (event.clientX - box.left) / box.width,
              y: fromKeyboard ? 0.5 : (event.clientY - box.top) / box.height,
            });
          }}
        />
      )}
    </>
  );
}

function Marker({ spot, mark }: { spot: Spot; mark?: Mark | null }) {
  const element = useRef<HTMLSpanElement>(null);
  // Each recall is a new mark, so choosing the same comment scrolls again.
  useEffect(() => {
    if (!mark?.reveal) return;
    element.current?.scrollIntoView({ block: 'center', inline: 'center' });
  }, [mark]);
  return (
    <span
      ref={element}
      className="marker"
      style={{ left: `${spot.x * 100}%`, top: `${spot.y * 100}%` }}
    />
  );
}
