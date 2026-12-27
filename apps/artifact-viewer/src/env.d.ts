/// <reference types="vite/client" />

/** The parts of occt-import-js the model renderer uses; it ships no types. */
declare module 'occt-import-js' {
  interface OcctMesh {
    attributes: {
      position: { array: number[] };
      normal?: { array: number[] };
    };
    index: { array: number[] };
  }
  interface Occt {
    ReadStepFile(
      content: Uint8Array,
      params: null,
    ): { success: boolean; meshes: OcctMesh[] };
  }
  export default function occtimportjs(options: {
    wasmBinary: ArrayBuffer;
  }): Promise<Occt>;
}
