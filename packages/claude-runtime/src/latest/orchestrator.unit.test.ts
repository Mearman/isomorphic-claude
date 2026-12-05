import { describe, expect, it } from "vitest";
import { createMemoryCache, createMemoryDownloadCache } from "./cache.ts";
import type { BundleCache } from "./cache.ts";
import { StageError } from "./errors.ts";
import { loadClaudeCode } from "./orchestrator.ts";
import type { LoadProgress, LoadSteps } from "./orchestrator.ts";

const RELEASE = { version: "2.0.0", platformPackage: "p", tarballUrl: "http://x/t.tgz" };

/** Steps that succeed, each overridable and counted. */
function steps(overrides: Partial<LoadSteps> = {}): LoadSteps & { calls: string[] } {
  const calls: string[] = [];
  const base: LoadSteps = {
    resolve: async () => {
      calls.push("resolve");

      return Promise.resolve(RELEASE);
    },
    download: async (_release, onProgress) => {
      calls.push("download");
      onProgress(5, 10);

      return Promise.resolve(new Uint8Array(1));
    },
    build: async (_binary, release, onStage) => {
      calls.push("build");
      onStage("extract");
      onStage("bundle");

      return Promise.resolve({
        bundle: "latest-bundle",
        assets: { a: "b" },
        version: release.version,
        missing: [],
      });
    },
    smoke: async () => {
      calls.push("smoke");

      return Promise.resolve("2.0.0");
    },
  };

  return { ...base, ...overrides, ...{ calls } };
}

describe("loadClaudeCode", () => {
  it("runs the stages in order and returns the bundle", async () => {
    const s = steps();
    const progress: LoadProgress[] = [];
    const result = await loadClaudeCode({
      steps: s,
      onProgress: (p) => {
        progress.push(p);
      },
    });
    expect(result).toEqual({
      version: "2.0.0",
      bundle: "latest-bundle",
      assets: { a: "b" },
      fromCache: false,
    });
    expect(s.calls).toEqual(["resolve", "download", "build", "smoke"]);
    expect(progress.filter((p) => p.kind === "stage")).toEqual([
      { kind: "stage", stage: "packument", phase: "start" },
      { kind: "stage", stage: "packument", phase: "done" },
      { kind: "stage", stage: "download", phase: "start" },
      { kind: "stage", stage: "download", phase: "done" },
      { kind: "stage", stage: "extract", phase: "start" },
      { kind: "stage", stage: "extract", phase: "done" },
      { kind: "stage", stage: "bundle", phase: "start" },
      { kind: "stage", stage: "bundle", phase: "done" },
      { kind: "stage", stage: "smoke", phase: "start" },
      { kind: "stage", stage: "smoke", phase: "done" },
    ]);
    expect(progress).toContainEqual({ kind: "download", read: 5, total: 10 });
  });

  it.each([
    ["packument", { resolve: async () => Promise.reject(new Error("offline")) }],
    ["download", { download: async () => Promise.reject(new Error("reset")) }],
    ["extract", { build: async () => Promise.reject(new StageError("extract", "bad layout")) }],
    ["bundle", { build: async () => Promise.reject(new StageError("bundle", "bad import")) }],
    ["bundle", { build: async () => Promise.reject(new Error("unnamed failure")) }],
    ["smoke", { smoke: async () => Promise.reject(new Error("exit 1")) }],
  ] as const)("rejects naming the %s stage when it fails", async (stage, overrides) => {
    const progress: LoadProgress[] = [];
    await expect(
      loadClaudeCode({
        steps: steps(overrides),
        onProgress: (p) => {
          progress.push(p);
        },
      }),
    ).rejects.toMatchObject({ stage });
    expect(progress.at(-1)).toMatchObject({ kind: "failed", reason: { stage } });
  });

  it("names the error class and message in the failure", async () => {
    class OddError extends Error {
      override name = "OddError";
    }
    await expect(
      loadClaudeCode({
        steps: steps({ download: async () => Promise.reject(new OddError("the detail")) }),
      }),
    ).rejects.toMatchObject({ stage: "download", message: "OddError: the detail" });
  });

  it("does not run later stages after a failure", async () => {
    const s = steps({ download: async () => Promise.reject(new Error("x")) });
    await expect(loadClaudeCode({ steps: s })).rejects.toThrow();
    expect(s.calls).toEqual(["resolve"]);
  });

  it("caches a bundle that passed its smoke test and skips download and bundling on a hit, still smoke testing", async () => {
    const cache = createMemoryCache();
    await loadClaudeCode({ steps: steps(), cache });
    expect(await cache.get("2.0.0")).toEqual({ bundle: "latest-bundle", assets: { a: "b" } });
    const second = steps();
    const progress: LoadProgress[] = [];
    const result = await loadClaudeCode({
      steps: second,
      cache,
      onProgress: (p) => {
        progress.push(p);
      },
    });
    expect(result).toMatchObject({ fromCache: true, bundle: "latest-bundle" });
    expect(second.calls).toEqual(["resolve", "smoke"]);
    expect(progress).toContainEqual({ kind: "cache", hit: true, version: "2.0.0" });
  });

  it("rejects when a cached bundle fails its smoke test", async () => {
    const cache = createMemoryCache();
    await cache.put("2.0.0", { bundle: "stale", assets: {} });
    await expect(
      loadClaudeCode({
        steps: steps({ smoke: async () => Promise.reject(new Error("crashes")) }),
        cache,
      }),
    ).rejects.toMatchObject({ stage: "smoke" });
  });

  it("does not cache a bundle that failed its smoke test", async () => {
    const cache = createMemoryCache();
    await loadClaudeCode({
      steps: steps({ smoke: async () => Promise.reject(new Error("crashes")) }),
      cache,
    }).catch(() => undefined);
    expect(await cache.get("2.0.0")).toBeUndefined();
  });

  it("uses the bundle and warns when the cache cannot be written or read", async () => {
    const broken: BundleCache = {
      get: async () => Promise.reject(new Error("storage disabled")),
      put: async () => Promise.reject(new Error("quota exceeded")),
    };
    const result = await loadClaudeCode({ steps: steps(), cache: broken });
    expect(result).toMatchObject({
      fromCache: false,
      cacheWarning: "the cache could not be written: quota exceeded",
    });
  });

  it("forwards build details under the current stage and reports saving to cache", async () => {
    const cache = createMemoryCache();
    const progress: LoadProgress[] = [];
    const s = steps({
      build: async (_binary, release, onStage, onDetail) => {
        onStage("extract");
        onDetail?.("parsing binary (0.1 MB)");
        onStage("bundle");
        onDetail?.("linking bundle");

        return Promise.resolve({
          bundle: "latest-bundle",
          assets: {},
          version: release.version,
          missing: [],
        });
      },
    });

    await loadClaudeCode({
      steps: s,
      cache,
      onProgress: (p) => {
        progress.push(p);
      },
    });

    expect(progress.filter((p) => p.kind === "detail")).toEqual([
      { kind: "detail", stage: "extract", detail: "parsing binary (0.1 MB)" },
      { kind: "detail", stage: "bundle", detail: "linking bundle" },
      { kind: "detail", stage: "smoke", detail: "saving bundle to cache" },
    ]);

    const cachedProgress: LoadProgress[] = [];
    await loadClaudeCode({
      steps: steps(),
      cache,
      onProgress: (p) => {
        cachedProgress.push(p);
      },
    });
    expect(cachedProgress.filter((p) => p.kind === "detail")).toEqual([]);
  });

  it("includes missing browser shims in the smoke failure message when present", async () => {
    await expect(
      loadClaudeCode({
        steps: steps({
          build: async (_binary, release) =>
            Promise.resolve({
              bundle: "broken-bundle",
              assets: {},
              version: release.version,
              missing: ["node:inspector", "bun:sqlite"],
            }),
          smoke: async () => Promise.reject(new Error("TypeError: undefined is not a function")),
        }),
      }),
    ).rejects.toMatchObject({
      stage: "smoke",
      message:
        "TypeError: undefined is not a function (missing browser shims: node:inspector, bun:sqlite)",
    });
  });

  it("caches downloaded binaries before build and reuses them across retries and new shim builds", async () => {
    const downloadCache = createMemoryDownloadCache();
    const firstBundleCache = createMemoryCache();
    const secondBundleCache = createMemoryCache();

    // First attempt saves download before a smoke failure so retry skips the network download.
    await expect(
      loadClaudeCode({
        steps: steps({
          smoke: async () => Promise.reject(new Error("smoke failure")),
        }),
        cache: firstBundleCache,
        downloadCache,
      }),
    ).rejects.toMatchObject({ stage: "smoke" });

    // Simulate a new app/shim release (empty secondBundleCache) reusing the same downloadCache.
    const retrySteps = steps();
    const retryProgress: LoadProgress[] = [];
    const result = await loadClaudeCode({
      steps: retrySteps,
      cache: secondBundleCache,
      downloadCache,
      onProgress: (p) => {
        retryProgress.push(p);
      },
    });

    expect(result).toMatchObject({ fromCache: false, bundle: "latest-bundle" });
    expect(retrySteps.calls).toEqual(["resolve", "build", "smoke"]);
    expect(retryProgress).toContainEqual({
      kind: "download-cache",
      hit: true,
      version: "2.0.0",
    });
    expect(retryProgress).toContainEqual({
      kind: "detail",
      stage: "download",
      detail: "loaded from browser cache",
    });
  });
});
