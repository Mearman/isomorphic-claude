import wasmUrl from "esbuild-wasm/esbuild.wasm?url";
import type { EsbuildBuild } from "isomorphic-claude-code/build/bundle.ts";
import { shimPackSchema } from "isomorphic-claude-code/build/pack-types.ts";
import { withShimPack } from "isomorphic-claude-code/latest/pack.ts";

let ready: Promise<EsbuildBuild> | undefined;

/** Starts esbuild-wasm from the page's own origin and reads the pack of shims, once. */
async function start(): Promise<EsbuildBuild> {
  const [esbuild, pack] = await Promise.all([
    import("esbuild-wasm/esm/browser.js"),
    import("virtual:shim-pack").then((module) => shimPackSchema.parse(module.default)),
  ]);
  await esbuild.initialize({ wasmURL: wasmUrl });

  return withShimPack(esbuild.build, pack);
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
