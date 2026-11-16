/**
 * Loads the newest Claude Code with a guaranteed fallback: resolve the release, download the executable, extract and bundle it, smoke test the bundle and use it only if every stage passed, caching the built bundle by version. Any failure becomes the build-time bundle, with the stage and message that caused it.
 */
import type { BundleCache } from "./cache.ts";
import { StageError, messageOf } from "./errors.ts";
import type { LatestStage } from "./errors.ts";
import type { BrowserBuild, BuildStage } from "./browser-build.ts";
import type { LatestRelease } from "./registry.ts";

/** A bundle ready to run, from the build step or the latest one. */
export interface Loaded {
  /** The Claude Code version. */
  readonly version: string;
  /** The bundle: one ES module. */
  readonly bundle: string;
  /** Bun's embedded text assets, keyed by their `/$bunfs/` id. */
  readonly assets: Readonly<Record<string, string>>;
}

/** Why the latest bundle was not used. */
export interface FallbackReason {
  /** The stage that failed. */
  readonly stage: LatestStage;
  /** The error's name and message. */
  readonly message: string;
}

/** The outcome of `loadClaudeCode`. */
export type LoadResult =
  | (Loaded & {
      readonly source: "latest";
      /** True when the bundle came from the cache. */
      readonly fromCache: boolean;
      /** Set when the cache could not be read or written; the bundle is used regardless. */
      readonly cacheWarning?: string;
    })
  | (Loaded & {
      readonly source: "build";
      /** Why the latest bundle was not used; absent when latest mode was off. */
      readonly reason?: FallbackReason;
    });

/** What the orchestrator reports as it goes. */
export type LoadProgress =
  | { readonly kind: "stage"; readonly stage: LatestStage; readonly phase: "start" | "done" }
  | {
      readonly kind: "download";
      readonly read: number;
      readonly total: number | undefined;
    }
  | { readonly kind: "cache"; readonly hit: boolean; readonly version: string }
  | { readonly kind: "failed"; readonly reason: FallbackReason }
  | { readonly kind: "fallback" };

/** The work of each stage, injected so the page, the tests and `createLatestSteps` can each supply theirs. */
export interface LoadSteps {
  /** Finds the newest release. */
  readonly resolve: () => Promise<LatestRelease>;
  /** Downloads the release and returns the executable's bytes. */
  readonly download: (
    release: LatestRelease,
    onProgress: (read: number, total: number | undefined) => void,
  ) => Promise<Uint8Array>;
  /** Extracts and bundles the executable; failures are `StageError`s naming `extract` or `bundle`. */
  readonly build: (
    binary: Uint8Array,
    release: LatestRelease,
    onStage: (stage: BuildStage) => void,
  ) => Promise<BrowserBuild>;
  /** Smoke tests a bundle; rejects when it should not be used. */
  readonly smoke: (candidate: Loaded) => Promise<unknown>;
}

/** Options of `loadClaudeCode`. */
export interface LoadOptions {
  /** Whether latest mode is on; off returns the fallback at once, with no reason. */
  readonly latest: boolean;
  /** Loads the build-time bundle. Its own failure is not caught: there is nothing left to fall back to. */
  readonly fallback: () => Promise<Loaded>;
  /** The stages' work. */
  readonly steps: LoadSteps;
  /** The cache of built bundles; without one nothing is cached. */
  readonly cache?: BundleCache;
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
    await cache.put(built.version, { bundle: built.bundle, assets: built.assets });

    return undefined;
  } catch (error) {
    return `the cache could not be written: ${messageOf(error)}`;
  }
}

/** Resolves, downloads and builds the latest bundle unless the cache has it. */
async function obtain(
  options: LoadOptions,
  report: (progress: LoadProgress) => void,
): Promise<{ loaded: Loaded; fromCache: boolean; warning: string | undefined }> {
  const { steps, cache } = options;
  const release = await stage("packument", report, steps.resolve);
  const { hit, warning } = await readCache(cache, release.version);
  report({ kind: "cache", hit: hit !== undefined, version: release.version });
  if (hit !== undefined) {
    return { loaded: hit, fromCache: true, warning };
  }
  const binary = await stage("download", report, async () =>
    steps.download(release, (read, total) => {
      report({ kind: "download", read, total });
    }),
  );
  const built = await steps
    .build(binary, release, (name) => {
      if (name === "bundle") {
        report({ kind: "stage", stage: "extract", phase: "done" });
      }
      report({ kind: "stage", stage: name, phase: "start" });
    })
    .catch((error: unknown) => {
      throw error instanceof StageError
        ? error
        : new StageError("bundle", messageOf(error), { cause: error });
    });
  report({ kind: "stage", stage: "bundle", phase: "done" });

  return {
    loaded: { version: built.version, bundle: built.bundle, assets: built.assets },
    fromCache: false,
    warning,
  };
}

/**
 * Loads the newest Claude Code, or the build-time bundle when anything goes wrong.
 * @param options - Whether latest mode is on, the fallback loader, the stages' work, an optional cache and a progress callback.
 * @returns `source: "latest"` with the bundle that passed its smoke test, or `source: "build"` with the fallback's bundle and, when latest mode was on, the stage and message of the failure. Never rejects because of a latest-mode failure; rejects only if `fallback` does.
 */
export async function loadClaudeCode(options: LoadOptions): Promise<LoadResult> {
  const report = options.onProgress ?? (() => undefined);
  if (!options.latest) {
    return { source: "build", ...(await options.fallback()) };
  }
  try {
    const { loaded, fromCache, warning } = await obtain(options, report);
    await stage("smoke", report, async () => options.steps.smoke(loaded));
    const writeWarning = fromCache ? undefined : await writeCache(options.cache, loaded);
    const cacheWarning = writeWarning ?? warning;

    return {
      source: "latest",
      ...loaded,
      fromCache,
      ...(cacheWarning === undefined ? {} : { cacheWarning }),
    };
  } catch (error) {
    const reason: FallbackReason =
      error instanceof StageError
        ? { stage: error.stage, message: error.message }
        : { stage: "packument", message: messageOf(error) };
    report({ kind: "failed", reason });
    report({ kind: "fallback" });

    return { source: "build", ...(await options.fallback()), reason };
  }
}
