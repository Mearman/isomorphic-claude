import { build, initialize } from "esbuild-wasm/esm/browser.js";
import wasmUrl from "esbuild-wasm/esbuild.wasm?url";
import type { EsbuildBuild } from "../../build/bundle.ts";
import { shimPackSchema, withShimPack } from "../../latest/pack.ts";

let ready: Promise<EsbuildBuild> | undefined;

/** Starts esbuild-wasm from the page's own origin and reads the pack of shims, once. */
async function start(): Promise<EsbuildBuild> {
  const [, pack] = await Promise.all([
    initialize({ wasmURL: wasmUrl }),
    import("virtual:shim-pack").then((module) => shimPackSchema.parse(module.default)),
  ]);

  return withShimPack(build, pack);
}

/**
 * The page's in-browser bundler: esbuild-wasm, started on first use with its wasm file served from the page's own origin, reading the shims and their packages from the pack the page was built with.
 * @returns esbuild's `build`, over the pack. A failure to start is not remembered, so a later call tries again.
 */
export async function pageEsbuild(): Promise<EsbuildBuild> {
  ready ??= start().catch((error: unknown) => {
    ready = undefined;
    throw error;
  });

  return ready;
}
