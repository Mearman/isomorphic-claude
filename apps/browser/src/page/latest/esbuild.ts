import wasmUrl from "esbuild-wasm/esbuild.wasm?url";
import type { EsbuildBuild } from "claude-runtime/build/bundle.ts";
import { shimPackSchema } from "claude-runtime/build/pack-types.ts";
import { withShimPack } from "claude-runtime/latest/pack.ts";

let ready: Promise<EsbuildBuild> | undefined;

/** The key of the shims and bundler this page was built with: a bundle cached under another key was built by different code. */
export async function pageShimKey(): Promise<string> {
  return (await import("virtual:shim-pack")).shimKey;
}

/** Starts esbuild-wasm from the page's own origin and reads the pack of shims, once. */
async function start(): Promise<EsbuildBuild> {
  const [esbuild, pack] = await Promise.all([
    import("esbuild-wasm/esm/browser.js"),
    import("virtual:shim-pack").then((module) => shimPackSchema.parse(module.default)),
  ]);
  await esbuild.initialize({ wasmURL: wasmUrl });
  const build = withShimPack(esbuild.build, pack);

  // esbuild-wasm keeps the heap of the largest build it ran for as long as its worker lives, which for the whole Claude Code bundle is gigabytes of the renderer: stopping the worker once a build is done gives that memory back, and the next build starts it again.
  return async (options) => {
    try {
      return await build(options);
    } finally {
      ready = undefined;
      await esbuild.stop();
    }
  };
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
