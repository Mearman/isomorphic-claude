import { z } from "zod";
import { openOpfsCache, createMemoryCache } from "isomorphic-claude-code/latest/cache.ts";
import type { BundleCache } from "isomorphic-claude-code/latest/cache.ts";
import { loadClaudeCode } from "isomorphic-claude-code/latest/orchestrator.ts";
import type {
  LoadProgress,
  LoadResult,
  Loaded,
} from "isomorphic-claude-code/latest/orchestrator.ts";
import { packLayout } from "isomorphic-claude-code/latest/pack.ts";
import type { PlatformOption } from "isomorphic-claude-code/latest/registry.ts";
import { createLatestSteps } from "isomorphic-claude-code/latest/steps.ts";
import { pageEsbuild } from "./esbuild.ts";
import { createSmokeRun } from "isomorphic-claude-code/host/smoke-frame.ts";

/** What the loader is asked for. */
export interface LatestRequest {
  /** The registry's base URL. */
  readonly registry: string;
  /** The platform package to take the code from. */
  readonly platform: PlatformOption;
}

/** Loads the newest Claude Code for a request, reporting progress; it resolves with the latest bundle or the build-time one and why, and never rejects for a failure of latest mode. */
export type LatestLoader = (
  request: LatestRequest,
  onProgress: (progress: LoadProgress) => void,
) => Promise<LoadResult>;

const TRAILING_SLASHES = /\/+$/;

const versionSchema = z.object({ version: z.string() });

/** Reads a build-time file the server serves, naming the file when it is missing. */
async function readServed(path: string): Promise<Response> {
  const response = await fetch(path);
  if (!response.ok) {
    throw new Error(`${path} answered ${String(response.status)}`);
  }

  return response;
}

/** The build-time bundle's version and assets, read from the files the server serves. The bundle's text is left empty: a message that runs on the build-time bundle has its frame import it from the server, so reading tens of megabytes into the page to hand them nowhere would only delay the run. */
async function loadBuildTime(): Promise<Loaded> {
  const [version, assets] = await Promise.all([
    readServed("/version.json").then(async (response) =>
      versionSchema.parse(await response.json()),
    ),
    readServed("/assets.json").then(async (response) =>
      z.record(z.string(), z.string()).parse(await response.json()),
    ),
  ]);

  return { version: version.version, bundle: "", assets };
}

/** The cache in the origin's private file system, or one in memory when the browser has none or refuses it. */
async function openCache(): Promise<BundleCache> {
  try {
    return await openOpfsCache(navigator.storage);
  } catch {
    return createMemoryCache();
  }
}

/**
 * The page's loader: the registry through `fetch`, the bundle built with esbuild-wasm over the pack of shims, the cache in OPFS and the smoke test in a throwaway runner frame.
 * @returns The loader. The cache is opened once, on the first request.
 */
export function createPageLoader(): LatestLoader {
  let cache: Promise<BundleCache> | undefined;

  return async (request, onProgress) => {
    cache ??= openCache();
    const steps = createLatestSteps({
      registry: {
        fetch: async (input, init) => fetch(input, init),
        registry: request.registry.trim().replace(TRAILING_SLASHES, ""),
        platform: request.platform,
      },
      esbuild: async (options) => (await pageEsbuild())(options),
      layout: packLayout(),
      run: createSmokeRun,
    });

    return loadClaudeCode({
      latest: true,
      fallback: loadBuildTime,
      steps,
      cache: await cache,
      onProgress,
    });
  };
}
