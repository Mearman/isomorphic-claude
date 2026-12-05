/**
 * Shared classifier and collector for `/$bunfs/` embedded assets across the esbuild bundler and the Service Worker native ESM loader. Browser-safe: uses `TextDecoder` and `btoa` only.
 */
import type { BunModule } from "./bun-extract.ts";

/** Embedded text asset file suffixes served as JS string modules or exposed on `globalThis.__ASSETS`. */
export const TEXT_ASSET_PATTERN = /\.(?:txt|md)$/u;

/** Embedded binary asset file suffixes served as `Uint8Array` modules when statically imported. */
export const BINARY_ASSET_PATTERN = /\.(?:zst|node|asset)$/u;

/** Native shared library suffixes skipped when collecting browser-accessible embedded assets. */
export const NATIVE_BINARY_PATTERN = /\.(?:node|so|dylib|dll)$/u;

/** Embedded non-chunk text formats exposed directly as UTF-8 strings on `globalThis.__ASSETS`. */
export const PLAIN_TEXT_EMBEDDED_PATTERN =
  /\.(?:js|mjs|cjs|json|css|html|svg|sh|py|ts|tsx|yml|yaml|xml|csv)$/u;

const BASE64_CHUNK_BYTES = 0x8000;

/** Encodes raw bytes to base64 without referencing Node's `Buffer`. */
export function toBase64(bytes: Uint8Array): string {
  const chunks: string[] = [];
  for (let offset = 0; offset < bytes.length; offset += BASE64_CHUNK_BYTES) {
    const slice = bytes.subarray(offset, offset + BASE64_CHUNK_BYTES);
    chunks.push(String.fromCharCode(...slice));
  }

  return btoa(chunks.join(""));
}

/**
 * Partition embedded `/$bunfs/` assets into UTF-8 text strings (`__ASSETS`) and optional base64 binaries (`__BINARY_ASSETS`), skipping ESM/CJS code chunks and native `.node`/shared-library binaries.
 */
export function collectEmbeddedAssets(modules: readonly BunModule[]): {
  readonly assets: Record<string, string>;
  readonly binaryAssets?: Record<string, string>;
} {
  const assets: Record<string, string> = {};
  const binaryAssets: Record<string, string> = {};
  let hasBinary = false;
  const decoder = new TextDecoder();

  for (const mod of modules) {
    if (TEXT_ASSET_PATTERN.test(mod.name)) {
      assets[mod.name] = decoder.decode(mod.bytes);
      continue;
    }
    if (mod.format !== "none") continue;
    if (NATIVE_BINARY_PATTERN.test(mod.name)) continue;
    if (PLAIN_TEXT_EMBEDDED_PATTERN.test(mod.name)) {
      assets[mod.name] = decoder.decode(mod.bytes);
      continue;
    }
    binaryAssets[mod.name] = toBase64(mod.bytes);
    hasBinary = true;
  }

  return hasBinary ? { assets, binaryAssets } : { assets };
}
