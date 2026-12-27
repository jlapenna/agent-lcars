import { useState } from 'react';

import { makeAnchor } from '../anchors';
import type { RendererProps } from '../renderer-props';
import { SpotLayer } from './spot-layer';

export default function ImageRenderer({
  file,
  mark,
  pinning,
  onPin,
}: RendererProps) {
  const [size, setSize] = useState<{ width: number; height: number }>();
  const [failed, setFailed] = useState(false);
  if (failed) throw new Error('Outline did not return a readable image.');

  const at = mark?.anchor.kind === 'image' ? mark.anchor.details : undefined;
  const spot =
    size && typeof at?.x === 'number' && typeof at.y === 'number'
      ? { x: at.x / size.width, y: at.y / size.height }
      : null;

  return (
    <div className="absolute inset-0 grid place-items-center overflow-auto">
      <div className="relative">
        <img
          src={file.src}
          alt={file.name}
          className="block max-w-full"
          onLoad={({ currentTarget: image }) =>
            setSize({ width: image.naturalWidth, height: image.naturalHeight })
          }
          onError={() => setFailed(true)}
        />
        {size && (
          <SpotLayer
            pinning={pinning}
            spot={spot}
            mark={mark}
            onSpot={(pressed) => {
              const px = Math.round(pressed.x * size.width);
              const py = Math.round(pressed.y * size.height);
              onPin(
                makeAnchor('image', `pixel ${px}, ${py}`, { x: px, y: py }),
              );
            }}
          />
        )}
      </div>
    </div>
  );
}
