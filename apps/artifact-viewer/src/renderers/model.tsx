import { use, useEffect, useRef, useState } from 'react';
import type { Group } from 'three';

import { makeAnchor } from '../anchors';
import type { AttachmentFile } from '../outline-api';
import type { RendererProps } from '../renderer-props';
import { loadModel, type ModelView, showModel } from './model-view';
import { SpotLayer } from './spot-layer';

const loaded = new WeakMap<AttachmentFile, Promise<Group>>();
function modelOf(file: AttachmentFile): Promise<Group> {
  let model = loaded.get(file);
  if (!model) {
    model = file.bytes().then((bytes) => loadModel(bytes, file.ext));
    loaded.set(file, model);
  }
  return model;
}

const isPosition = (value: unknown): value is [number, number, number] =>
  Array.isArray(value) &&
  value.length === 3 &&
  value.every((part) => typeof part === 'number');

export default function ModelRenderer({
  file,
  mark,
  pinning,
  onPin,
}: RendererProps) {
  const group = use(modelOf(file));
  const stage = useRef<HTMLDivElement>(null);
  const [view, setView] = useState<ModelView | null>(null);
  const [missed, setMissed] = useState(false);

  useEffect(() => {
    if (!stage.current) return;
    const shown = showModel(stage.current, group);
    setView(shown);
    return () => shown.dispose();
  }, [group]);

  useEffect(() => {
    const position =
      mark?.anchor.kind === 'model3d' ? mark.anchor.details?.position : null;
    view?.mark(isPosition(position) ? position : null, mark?.reveal ?? false);
  }, [view, mark]);

  return (
    <div className="absolute inset-0 flex flex-col">
      <p className="px-4 py-2 text-ink-dim" role="status">
        {pinning && missed
          ? 'That was beside the model. Press its surface.'
          : view &&
            `${view.size.map((side) => side.toFixed(1)).join(' × ')} in the model's units. Drag to turn it.`}
      </p>
      <div className="relative min-h-0 flex-1 overflow-hidden">
        <div ref={stage} className="absolute inset-0" />
        <SpotLayer
          pinning={pinning}
          onSpot={(spot) => {
            const hit = view?.pick(spot);
            setMissed(!hit);
            if (hit) {
              onPin(
                makeAnchor('model3d', hit.label, { position: hit.position }),
              );
            }
          }}
        />
      </div>
    </div>
  );
}
