import { extractBunGraph, type BunGraph } from "claude-runtime/build/bun-extract.ts";
import { collectEmbeddedAssets } from "claude-runtime/build/embedded-assets.ts";
import { declaredVersion } from "claude-runtime/latest/browser-build.ts";
import {
  createMemoryCache,
  createMemoryDownloadCache,
  downloadCacheKey,
  openOpfsCache,
  openOpfsDownloadCache,
} from "claude-runtime/latest/cache.ts";
import type { BundleCache, DownloadCache } from "claude-runtime/latest/cache.ts";
import { StageError, messageOf } from "claude-runtime/latest/errors.ts";
import { loadClaudeCode } from "claude-runtime/latest/orchestrator.ts";
import type { LoadProgress, LoadResult } from "claude-runtime/latest/orchestrator.ts";
import { packLayout } from "claude-runtime/latest/pack.ts";
import { listReleases } from "claude-runtime/latest/registry.ts";
import type { ListedRelease, PlatformOption } from "claude-runtime/latest/registry.ts";
import { createLatestSteps } from "claude-runtime/latest/steps.ts";
import { ensureChunkServiceWorker, pageBaseUrl, registerBunfsWithWorker } from "../isolation.ts";
import { pageEsbuild, pageShimKey } from "./esbuild.ts";
import { createSmokeRun } from "claude-runtime/host/smoke-frame.ts";

/** What the loader is asked for. */
export interface CodeRequest {
  /** The version to load: a published version or a dist-tag such as `latest`. */
  readonly version: string;
  /** The registry's base URL. */
  readonly registry: string;
  /** The platform package to take the code from. */
  readonly platform: PlatformOption;
}

/** Loads one Claude Code version for a request, reporting progress; it resolves with the bundle that passed its smoke test and rejects with the stage that failed. */
export type CodeLoader = (
  request: CodeRequest,
  onProgress: (progress: LoadProgress) => void,
) => Promise<LoadResult>;

/** Lists the releases of a registry that have a package for a platform, newest first. */
export type ReleaseLister = (
  request: Pick<CodeRequest, "registry" | "platform">,
) => Promise<ListedRelease[]>;

const TRAILING_SLASHES = /\/+$/;
const BYTES_PER_MEGABYTE = 1_000_000;
const MEGABYTE_DIGITS = 1;
const MULTI_CHUNK_MODULE_THRESHOLD = 32;
const BUNFS_ENTRY_PATTERN = /__bunfs__\/([^/]+)\/__entry__\.js/u;

/** Ensures cached native ESM stub bundles still have their backing binary and an active Service Worker before reusing them. */
function wrapBundleCache(
  inner: Readonly<BundleCache>,
  downloads: Readonly<DownloadCache>,
): BundleCache {
  return {
    get: async (version) => {
      const cached = await inner.get(version);
      if (cached === undefined) return undefined;
      const match = BUNFS_ENTRY_PATTERN.exec(cached.bundle);
      const key = match?.[1];
      if (key === undefined) return cached;

      const [worker, binary] = await Promise.all([ensureChunkServiceWorker(), downloads.get(key)]);
      if (worker === null || binary === undefined) return undefined;
      try {
        await registerBunfsWithWorker(worker, { key });
      } catch {
        try {
          await registerBunfsWithWorker(worker, { key, binary });
        } catch {
          return undefined;
        }
      }

      return cached;
    },
    put: async (version, built) => inner.put(version, built),
  };
}

/** The cache in the origin's private file system, or one in memory when the browser has none or refuses it. */
async function openCache(): Promise<BundleCache> {
  try {
    return await openOpfsCache(navigator.storage, await pageShimKey());
  } catch {
    return createMemoryCache();
  }
}

/** The pre-patching binary download cache in OPFS, or one in memory when OPFS is unavailable. */
async function openDownloads(): Promise<DownloadCache> {
  try {
    return await openOpfsDownloadCache(navigator.storage);
  } catch {
    return createMemoryDownloadCache();
  }
}

/**
 * Runs a load under a lock shared by every tab of the origin, so tabs asking for the same version take turns: the first downloads and builds, the others then find its bundle in the cache instead of each building one at once (a build holds a full Claude Code bundle in memory). Without the Web Locks API the load runs unguarded.
 * @param name - The lock name, one per version and shim build.
 * @param load - The load to run while holding the lock.
 * @returns What the load resolves with; its rejection is passed on and releases the lock.
 */
async function exclusively<T>(name: string, load: () => Promise<T>): Promise<T> {
  if (typeof navigator === "undefined" || !("locks" in navigator)) {
    return load();
  }

  return navigator.locks.request(name, load);
}

/**
 * The page's loader: the registry through `fetch`, the bundle built with esbuild-wasm over the pack of shims, the cache in OPFS (keyed by version and the shim build) and the smoke test in a throwaway runner frame.
 * @returns The loader. The cache is opened once, on the first request.
 */
export function createPageLoader(): CodeLoader {
  let cache: Promise<BundleCache> | undefined;
  let downloads: Promise<DownloadCache> | undefined;

  return async (request, onProgress) => {
    cache ??= openCache();
    downloads ??= openDownloads();
    const baseSteps = createLatestSteps({
      registry: {
        fetch: async (input, init) => fetch(input, init),
        registry: request.registry.trim().replace(TRAILING_SLASHES, ""),
        platform: request.platform,
        version: request.version,
      },
      esbuild: async (options, onDetail) => (await pageEsbuild(onDetail))(options),
      layout: packLayout(),
      run: createSmokeRun,
    });

    const [opened, openedDownloads] = await Promise.all([cache, downloads]);
    const steps: typeof baseSteps = {
      ...baseSteps,
      build: async (binary, release, onStage, onDetail) => {
        onStage("extract");
        const sizeMb = (binary.byteLength / BYTES_PER_MEGABYTE).toFixed(MEGABYTE_DIGITS);
        onDetail?.(`parsing binary (${sizeMb} MB)`);
        await new Promise<void>((resolve) => {
          setTimeout(resolve, 0);
        });
        let graph: BunGraph;
        try {
          graph = extractBunGraph(binary);
        } catch (error) {
          throw new StageError("extract", messageOf(error), { cause: error });
        }
        onDetail?.(`extracted ${String(graph.modules.length)} modules`);
        const version = declaredVersion(graph) ?? release.version;
        const esmCount = graph.modules.filter((mod) => mod.format === "esm").length;
        if (esmCount > MULTI_CHUNK_MODULE_THRESHOLD) {
          const worker = await ensureChunkServiceWorker();
          if (worker !== null) {
            onStage("bundle");
            onDetail?.(`mounting ${String(esmCount)} browser ESM modules`);
            const key = downloadCacheKey(release);
            try {
              await registerBunfsWithWorker(worker, { key });
            } catch {
              await registerBunfsWithWorker(worker, { key, binary });
            }
            onDetail?.(`mounted ${String(esmCount)} browser ESM modules`);
            const { assets, binaryAssets } = collectEmbeddedAssets(graph.modules);
            const entryUrl = new URL(`__bunfs__/${key}/__entry__.js`, pageBaseUrl()).href;

            return {
              bundle: `await import(${JSON.stringify(entryUrl)});\n`,
              assets,
              ...(binaryAssets === undefined ? {} : { binaryAssets }),
              version,
              missing: [],
            };
          }
        }

        return baseSteps.build(binary, release, onStage, onDetail);
      },
    };
    const lockName = `claude-code-load-${await pageShimKey()}-${request.version}`;

    return exclusively(lockName, async () =>
      loadClaudeCode({
        steps,
        cache: wrapBundleCache(opened, openedDownloads),
        downloadCache: openedDownloads,
        onProgress,
      }),
    );
  };
}

/**
 * The page's release lister: the registry's packument through `fetch`.
 * @returns The lister.
 */
export function createPageLister(): ReleaseLister {
  return async (request) =>
    listReleases({
      fetch: async (input, init) => fetch(input, init),
      registry: request.registry.trim().replace(TRAILING_SLASHES, ""),
      platform: request.platform,
    });
}
