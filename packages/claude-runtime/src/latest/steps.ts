/**
 * The real stages of latest mode, wired from the registry, download, build and smoke modules.
 */
import { buildInBrowser } from "./browser-build.ts";
import type { BrowserBuildOptions } from "./browser-build.ts";
import { downloadExecutable } from "./download.ts";
import type { Loaded, LoadSteps } from "./orchestrator.ts";
import { fetchRelease } from "./registry.ts";
import type { FetchReleaseOptions } from "./registry.ts";
import { smokeTest } from "./smoke.ts";
import type { SmokeRun } from "./smoke.ts";

/** Options of `createLatestSteps`. */
export interface LatestStepsOptions {
  /** The registry, platform and `fetch`, as `fetchRelease` takes them. */
  readonly registry: FetchReleaseOptions;
  /** esbuild's `build`, as `buildInBrowser` takes it, with an optional `onDetail` callback for lazy startup progress. */
  readonly esbuild: (
    options: Parameters<BrowserBuildOptions["esbuild"]>[0],
    onDetail?: (detail: string) => void,
  ) => ReturnType<BrowserBuildOptions["esbuild"]>;
  /** Where the shims, entry and polyfills are, as `buildInBrowser` takes them. */
  readonly layout: BrowserBuildOptions["layout"];
  /** Makes the `SmokeRun` that boots a candidate bundle in a throwaway frame: the run needs the candidate's text, which `smokeTest` itself does not carry. */
  readonly run: (candidate: Loaded) => SmokeRun;
  /** The smoke test's time limit in milliseconds. */
  readonly smokeTimeoutMs?: number;
}

/**
 * Wires the real stage implementations for `loadClaudeCode`.
 * @param options - The registry, esbuild, the layout and the page's smoke `run`.
 * @returns The stages.
 */
export function createLatestSteps(options: LatestStepsOptions): LoadSteps {
  return {
    resolve: async () => fetchRelease(options.registry),
    download: async (release, onProgress) =>
      downloadExecutable({ fetch: options.registry.fetch, release, onProgress }),
    build: async (binary, release, onStage, onDetail) =>
      buildInBrowser({
        binary,
        esbuild: async (buildOptions) =>
          onDetail === undefined
            ? options.esbuild(buildOptions)
            : options.esbuild(buildOptions, onDetail),
        layout: options.layout,
        expectedVersion: release.version,
        onStage,
        ...(onDetail === undefined ? {} : { onDetail }),
      }),
    smoke: async (candidate) =>
      smokeTest({
        run: options.run(candidate),
        expectedVersion: candidate.version,
        ...(options.smokeTimeoutMs === undefined ? {} : { timeoutMs: options.smokeTimeoutMs }),
      }),
  };
}
