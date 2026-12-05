declare module "*_rg.wasm.mjs" {
  export function getCompressedBytes(): Uint8Array;
}

declare module "brotli/decompress.js" {
  export default function decompress(buffer: Uint8Array, outputSize?: number): Uint8Array;
}
