import occtimportjs from 'occt-import-js';

/**
 * Converts STEP geometry to triangles. The converter's glue code builds
 * functions from strings, which the page's policy forbids, so it runs here
 * under a policy that allows that and nothing else: no network, no imports
 * (`../../Caddyfile`). It receives everything it needs in one message.
 */
export interface StepRequest {
  file: ArrayBuffer;
  wasm: ArrayBuffer;
}
export type StepReply =
  { ok: true; meshes: StepMesh[] } | { ok: false; message: string };
export interface StepMesh {
  position: Float32Array;
  normal?: Float32Array;
  index: Uint32Array;
}

async function convert({ file, wasm }: StepRequest): Promise<StepReply> {
  const occt = await occtimportjs({ wasmBinary: wasm });
  const result = occt.ReadStepFile(new Uint8Array(file), null);
  if (!result.success) {
    return { ok: false, message: 'This STEP file could not be read.' };
  }
  return {
    ok: true,
    meshes: result.meshes.map(({ attributes, index }) => ({
      position: new Float32Array(attributes.position.array),
      normal: attributes.normal && new Float32Array(attributes.normal.array),
      index: new Uint32Array(index.array),
    })),
  };
}

self.onmessage = ({ data }: MessageEvent<StepRequest>) => {
  convert(data)
    .catch((cause: unknown): StepReply => ({
      ok: false,
      message: cause instanceof Error ? cause.message : String(cause),
    }))
    .then((reply) => self.postMessage(reply));
};
