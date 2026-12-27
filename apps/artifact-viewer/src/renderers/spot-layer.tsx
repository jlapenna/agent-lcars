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
  onSpot,
}: {
  pinning: boolean;
  spot?: Spot | null;
  onSpot: (spot: Spot) => void;
}) {
  return (
    <>
      {spot && (
        <span
          className="marker"
          style={{ left: `${spot.x * 100}%`, top: `${spot.y * 100}%` }}
        />
      )}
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
