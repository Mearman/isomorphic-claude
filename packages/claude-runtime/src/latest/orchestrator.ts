/**
 * Loads one Claude Code release: resolve it, download the executable, extract and bundle it with the shims, smoke test the bundle and use it only if every stage passed, caching the built bundle by version. A failure rejects with the stage and message that caused it; there is nothing to fall back to.
 */
import { downloadCacheKey, type BundleCache, type DownloadCache } from "./cache.ts";
import { StageError, messageOf } from "./errors.ts";
import type { LatestStage } from "./errors.ts";
import type { BrowserBuild, BuildStage } from "./browser-build.ts";
import type { Release } from "./registry.ts";

/** A bundle ready to run. */
export interface Loaded {
  /** The Claude Code version. */
  readonly version: string;
  /** The bundle: one ES module. */
  readonly bundle: string;
  /** Bun's embedded text assets, keyed by their `/$bunfs/` id. */
  readonly assets: Readonly<Record<string, string>>;
  /** Optional base64-encoded embedded binary assets (such as `.zst`), keyed by `/$bunfs/` id. */
  readonly binaryAssets?: Readonly<Record<string, string>>;
}

/** Why a load failed. */
export interface LoadFailure {
  /** The stage that failed. */
  readonly stage: LatestStage;
  /** The error's name and message. */
  readonly message: string;
}

/** The outcome of `loadClaudeCode`. */
export type LoadResult = Loaded & {
  /** True when the bundle came from the cache. */
  readonly fromCache: boolean;
  /** Set when the cache could not be read or written; the bundle is used regardless. */
  readonly cacheWarning?: string;
};

/** What the orchestrator reports as it goes. */
export type LoadProgress =
  | { readonly kind: "stage"; readonly stage: LatestStage; readonly phase: "start" | "done" }
  | {
      readonly kind: "download";
      readonly read: number;
      readonly total: number | undefined;
    }
  | { readonly kind: "detail"; readonly stage: LatestStage; readonly detail: string }
  | { readonly kind: "cache"; readonly hit: boolean; readonly version: string }
  | { readonly kind: "download-cache"; readonly hit: boolean; readonly version: string }
  | { readonly kind: "failed"; readonly reason: LoadFailure };

/** The work of each stage, injected so the page, the tests and `createLatestSteps` can each supply theirs. */
export interface LoadSteps {
  /** Finds the release to load. */
  readonly resolve: () => Promise<Release>;
  /** Downloads the release and returns the executable's bytes. */
  readonly download: (
    release: Release,
    onProgress: (read: number, total: number | undefined) => void,
  ) => Promise<Uint8Array>;
  /** Extracts and bundles the executable; failures are `StageError`s naming `extract` or `bundle`. */
  readonly build: (
    binary: Uint8Array,
    release: Release,
    onStage: (stage: BuildStage) => void,
    onDetail?: (detail: string) => void,
  ) => Promise<BrowserBuild>;
  /** Smoke tests a bundle; rejects when it should not be used. */
  readonly smoke: (candidate: Loaded) => Promise<unknown>;
}

/** Options of `loadClaudeCode`. */
export interface LoadOptions {
  /** The stages' work. */
  readonly steps: LoadSteps;
  /** The cache of built bundles; without one nothing is cached. */
  readonly cache?: BundleCache;
  /** Optional cache of verified downloaded executables before patching; without one each uncached build downloads again. */
  readonly downloadCache?: DownloadCache;
  /** Receives progress. */
  readonly onProgress?: (progress: LoadProgress) => void;
}

/** Runs a stage, reporting it and naming any failure with the stage; a `StageError` keeps the stage it already has. */
async function stage<T>(
  name: LatestStage,
  report: (progress: LoadProgress) => void,
  work: () => Promise<T>,
): Promise<T> {
  report({ kind: "stage", stage: name, phase: "start" });
  try {
    const result = await work();
    report({ kind: "stage", stage: name, phase: "done" });

    return result;
  } catch (error) {
    if (error instanceof StageError) {
      throw error;
    }
    const label = error instanceof Error && error.name !== "Error" ? `${error.name}: ` : "";
    throw new StageError(name, `${label}${messageOf(error)}`, { cause: error });
  }
}

/** Reads the cache; an unreadable cache is a miss, with a warning. */
async function readCache(
  cache: BundleCache | undefined,
  version: string,
): Promise<{ hit: Loaded | undefined; warning?: string }> {
  if (cache === undefined) {
    return { hit: undefined };
  }
  try {
    const cached = await cache.get(version);

    return { hit: cached === undefined ? undefined : { version, ...cached } };
  } catch (error) {
    return { hit: undefined, warning: `the cache could not be read: ${messageOf(error)}` };
  }
}

/** Writes the cache; a refused write is a warning, never a failure. */
async function writeCache(
  cache: BundleCache | undefined,
  built: Loaded,
): Promise<string | undefined> {
  if (cache === undefined) {
    return undefined;
  }
  try {
    await cache.put(built.version, {
      bundle: built.bundle,
      assets: built.assets,
      ...(built.binaryAssets === undefined ? {} : { binaryAssets: built.binaryAssets }),
    });

    return undefined;
  } catch (error) {
    return `the cache could not be written: ${messageOf(error)}`;
  }
}

/** Reads the pre-patching download cache; an unreadable cache is a miss, with a warning. */
async function readDownloadCache(
  cache: Readonly<DownloadCache>,
  key: string,
): Promise<{ binary: Uint8Array | undefined; warning?: string }> {
  try {
    return { binary: await cache.get(key) };
  } catch (error) {
    return {
      binary: undefined,
      warning: `the download cache could not be read: ${messageOf(error)}`,
    };
  }
}

/** Writes the pre-patching download cache; a refused write is a warning, never a failure. */
async function writeDownloadCache(
  cache: Readonly<DownloadCache>,
  key: string,
  bytes: Uint8Array,
): Promise<string | undefined> {
  try {
    await cache.put(key, bytes);

    return undefined;
  } catch (error) {
    return `the download cache could not be written: ${messageOf(error)}`;
  }
}

/** Resolves the verified executable from `downloadCache` or by downloading, caching it before patching. */
async function obtainBinary(
  options: LoadOptions,
  release: Release,
  report: (progress: LoadProgress) => void,
): Promise<{ binary: Uint8Array; warning: string | undefined }> {
  const { steps, downloadCache } = options;
  if (downloadCache === undefined) {
    const downloaded = await stage("download", report, async () =>
      steps.download(release, (read, total) => {
        report({ kind: "download", read, total });
      }),
    );

    return { binary: downloaded, warning: undefined };
  }
  const key = downloadCacheKey(release);
  const { binary: cached, warning: readWarning } = await readDownloadCache(downloadCache, key);
  report({ kind: "download-cache", hit: cached !== undefined, version: release.version });
  if (cached !== undefined) {
    report({ kind: "stage", stage: "download", phase: "start" });
    report({ kind: "detail", stage: "download", detail: "loaded from browser cache" });
    report({ kind: "stage", stage: "download", phase: "done" });

    return { binary: cached, warning: readWarning };
  }
  let writeWarning: string | undefined;
  const binary = await stage("download", report, async () => {
    const downloaded = await steps.download(release, (read, total) => {
      report({ kind: "download", read, total });
    });
    report({ kind: "detail", stage: "download", detail: "saving download to cache" });
    writeWarning = await writeDownloadCache(downloadCache, key, downloaded);

    return downloaded;
  });

  return { binary, warning: writeWarning ?? readWarning };
}

/** Resolves, downloads and builds the latest bundle unless the cache has it. */
async function obtain(
  options: LoadOptions,
  report: (progress: LoadProgress) => void,
): Promise<{
  loaded: Loaded;
  fromCache: boolean;
  warning: string | undefined;
  missing: readonly string[];
}> {
  const { steps, cache } = options;
  const release = await stage("packument", report, steps.resolve);
  const { hit, warning: bundleReadWarning } = await readCache(cache, release.version);
  report({ kind: "cache", hit: hit !== undefined, version: release.version });
  if (hit !== undefined) {
    return { loaded: hit, fromCache: true, warning: bundleReadWarning, missing: [] };
  }
  const { binary, warning: downloadCacheWarning } = await obtainBinary(options, release, report);
  let buildStage: BuildStage = "extract";
  const built = await steps
    .build(
      binary,
      release,
      (name) => {
        buildStage = name;
        if (name === "bundle") {
          report({ kind: "stage", stage: "extract", phase: "done" });
        }
        report({ kind: "stage", stage: name, phase: "start" });
      },
      (detail) => {
        report({ kind: "detail", stage: buildStage, detail });
      },
    )
    .catch((error: unknown) => {
      throw error instanceof StageError
        ? error
        : new StageError("bundle", messageOf(error), { cause: error });
    });
  report({ kind: "stage", stage: "bundle", phase: "done" });

  return {
    loaded: {
      version: built.version,
      bundle: built.bundle,
      assets: built.assets,
      ...(built.binaryAssets === undefined ? {} : { binaryAssets: built.binaryAssets }),
    },
    fromCache: false,
    warning: bundleReadWarning ?? downloadCacheWarning,
    missing: built.missing,
  };
}

/**
 * Loads one Claude Code release with the shims applied.
 * @param options - The stages' work, an optional cache and a progress callback.
 * @returns The bundle that passed its smoke test, whether it came from the cache, and a warning when the cache could not be read or written.
 * @throws `StageError` naming the stage that failed. It is reported as a `failed` progress first.
 */
export async function loadClaudeCode(options: LoadOptions): Promise<LoadResult> {
  const report = options.onProgress ?? (() => undefined);
  try {
    const { loaded, fromCache, warning, missing } = await obtain(options, report);
    try {
      await stage("smoke", report, async () => options.steps.smoke(loaded));
    } catch (error) {
      if (missing.length > 0) {
        const baseMessage = error instanceof StageError ? error.message : messageOf(error);
        throw new StageError(
          "smoke",
          `${baseMessage} (missing browser shims: ${missing.join(", ")})`,
          {
            cause: error,
          },
        );
      }
      throw error;
    }
    if (!fromCache && options.cache !== undefined) {
      report({ kind: "detail", stage: "smoke", detail: "saving bundle to cache" });
    }
    const writeWarning = fromCache ? undefined : await writeCache(options.cache, loaded);
    const cacheWarning = writeWarning ?? warning;

    return { ...loaded, fromCache, ...(cacheWarning === undefined ? {} : { cacheWarning }) };
  } catch (error) {
    const failure =
      error instanceof StageError
        ? error
        : new StageError("packument", messageOf(error), { cause: error });
    report({ kind: "failed", reason: { stage: failure.stage, message: failure.message } });

    throw failure;
  }
}
