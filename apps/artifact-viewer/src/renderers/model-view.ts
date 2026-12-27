import occtWasmUrl from 'occt-import-js/dist/occt-import-js.wasm?url';
import {
  Box3,
  BufferAttribute,
  BufferGeometry,
  DirectionalLight,
  Group,
  HemisphereLight,
  Mesh,
  MeshBasicMaterial,
  MeshStandardMaterial,
  PerspectiveCamera,
  Raycaster,
  Scene,
  SphereGeometry,
  Vector2,
  Vector3,
  WebGLRenderer,
} from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';

import type { Spot } from './spot-layer';
import type { StepReply, StepRequest } from './step.worker';

type Position = [number, number, number];

export interface ModelView {
  /** The model's extent, in its own units. */
  size: Position;
  /** The surface under a spot, or `null` where there is only background. */
  pick: (spot: Spot) => { position: Position; label: string } | null;
  /** `reveal` also brings the marker to the middle of the view. */
  mark: (position: Position | null, reveal: boolean) => void;
  dispose: () => void;
}

async function readStep(file: ArrayBuffer): Promise<BufferGeometry[]> {
  const wasm = await fetch(occtWasmUrl).then((response) => {
    if (!response.ok) throw new Error('The STEP converter did not load.');
    return response.arrayBuffer();
  });
  const worker = new Worker(new URL('./step.worker.ts', import.meta.url), {
    type: 'module',
  });
  const reply = await new Promise<StepReply>((resolve, reject) => {
    worker.onmessage = ({ data }: MessageEvent<StepReply>) => resolve(data);
    worker.onerror = () => reject(new Error('The STEP converter stopped.'));
    worker.postMessage({ file, wasm } satisfies StepRequest);
  }).finally(() => worker.terminate());
  if (!reply.ok) throw new Error(reply.message);
  return reply.meshes.map(({ position, normal, index }) => {
    const geometry = new BufferGeometry();
    geometry.setAttribute('position', new BufferAttribute(position, 3));
    geometry.setIndex(new BufferAttribute(index, 1));
    if (normal) geometry.setAttribute('normal', new BufferAttribute(normal, 3));
    else geometry.computeVertexNormals();
    return geometry;
  });
}

export async function loadModel(
  bytes: ArrayBuffer,
  ext: string,
): Promise<Group> {
  const material = new MeshStandardMaterial({
    color: 0x8aa4c8,
    metalness: 0.1,
    roughness: 0.6,
  });
  const group = new Group();
  if (ext === 'stl') {
    const { STLLoader } = await import('three/addons/loaders/STLLoader.js');
    const geometry = new STLLoader().parse(bytes);
    // Many exporters leave the file's normals empty, which would draw black.
    geometry.computeVertexNormals();
    group.add(new Mesh(geometry, material));
  } else if (ext === '3mf') {
    const { ThreeMFLoader } = await import('three/addons/loaders/3MFLoader.js');
    const model = new ThreeMFLoader().parse(bytes);
    model.traverse((part) => {
      if (part instanceof Mesh) part.material = material;
    });
    group.add(model);
  } else {
    for (const geometry of await readStep(bytes)) {
      group.add(new Mesh(geometry, material));
    }
  }
  if (new Box3().setFromObject(group).isEmpty()) {
    throw new Error('This model has no surfaces to show.');
  }
  return group;
}

const describe = (at: Vector3) =>
  `(${at
    .toArray()
    .map((value) => value.toFixed(2))
    .join(', ')})`;

export function showModel(stage: HTMLElement, group: Group): ModelView {
  const box = new Box3().setFromObject(group);
  const extent = box.getSize(new Vector3());
  const center = box.getCenter(new Vector3());
  const reach = extent.length();

  const pin = new Mesh(
    new SphereGeometry(reach / 80),
    // Drawn over the model, so a pin on its far side still shows.
    new MeshBasicMaterial({
      color: 0xd9304f,
      depthTest: false,
      transparent: true,
    }),
  );
  pin.renderOrder = 1;
  pin.visible = false;
  const light = new DirectionalLight(0xffffff, 1.6);
  light.position.set(1, 2, 3);
  const scene = new Scene();
  scene.add(group, pin, light, new HemisphereLight(0xffffff, 0x667788, 2.2));

  const camera = new PerspectiveCamera(40, 1, reach / 100, reach * 20);
  // Far enough back that a tall phone's narrow view still holds the model.
  const { clientWidth, clientHeight } = stage;
  const narrow = Math.min(1, clientWidth / Math.max(1, clientHeight)) || 1;
  camera.position
    .set(1, 0.8, 1.2)
    .normalize()
    .multiplyScalar((reach * 1.4) / narrow)
    .add(center);

  // Transparent, so the page's own light or dark ground shows behind it.
  const renderer = new WebGLRenderer({ antialias: true, alpha: true });
  renderer.setPixelRatio(Math.min(devicePixelRatio || 1, 2));
  const canvas = renderer.domElement;
  stage.append(canvas);

  // Drawn when something changes, not on every frame: a phone stays cool.
  const draw = () => renderer.render(scene, camera);
  const controls = new OrbitControls(camera, canvas);
  controls.target.copy(center);
  controls.update();
  controls.addEventListener('change', draw);

  const resize = new ResizeObserver(() => {
    const { clientWidth: width, clientHeight: height } = stage;
    if (!width || !height) return;
    renderer.setSize(width, height);
    camera.aspect = width / height;
    camera.updateProjectionMatrix();
    draw();
  });
  resize.observe(stage);

  return {
    size: extent.toArray(),
    pick({ x, y }) {
      const ray = new Raycaster();
      ray.setFromCamera(new Vector2(x * 2 - 1, 1 - y * 2), camera);
      const [hit] = ray.intersectObject(group, true);
      if (!hit) return null;
      return {
        position: hit.point
          .toArray()
          .map((value) => Number(value.toFixed(3))) as Position,
        label: `surface point ${describe(hit.point)} · camera at ${describe(camera.position)} looking at ${describe(controls.target)}`,
      };
    },
    mark(position, reveal) {
      pin.visible = position !== null;
      if (position) {
        pin.position.set(...position);
        if (reveal) {
          camera.position.add(pin.position).sub(controls.target);
          controls.target.copy(pin.position);
          controls.update();
        }
      }
      draw();
    },
    dispose() {
      resize.disconnect();
      controls.dispose();
      renderer.dispose();
      canvas.remove();
    },
  };
}
