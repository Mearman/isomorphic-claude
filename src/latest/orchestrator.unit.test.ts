import { describe, expect, it } from "vitest";
import { createMemoryCache } from "./cache.ts";
import type { BundleCache } from "./cache.ts";
import { StageError } from "./errors.ts";
import { loadClaudeCode } from "./orchestrator.ts";
import type { LoadProgress, LoadSteps, Loaded } from "./orchestrator.ts";

const RELEASE = { version: "2.0.0", platformPackage: "p", tarballUrl: "http://x/t.tgz" };
const BUILD_TIME: Loaded = { version: "1.0.0", bundle: "build-time", assets: {} };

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
  it("returns the fallback with no reason and runs nothing when latest is off", async () => {
    const s = steps();
    const result = await loadClaudeCode({
      latest: false,
      fallback: async () => Promise.resolve(BUILD_TIME),
      steps: s,
    });
    expect(result).toEqual({ source: "build", ...BUILD_TIME });
    expect(s.calls).toEqual([]);
  });

  it("runs the stages in order and returns the latest bundle", async () => {
    const s = steps();
    const progress: LoadProgress[] = [];
    const result = await loadClaudeCode({
      latest: true,
      fallback: async () => Promise.resolve(BUILD_TIME),
      steps: s,
      onProgress: (p) => {
        progress.push(p);
      },
    });
    expect(result).toEqual({
      source: "latest",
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
  ] as const)("falls back naming the %s stage when it fails", async (stage, overrides) => {
    const progress: LoadProgress[] = [];
    const result = await loadClaudeCode({
      latest: true,
      fallback: async () => Promise.resolve(BUILD_TIME),
      steps: steps(overrides),
      onProgress: (p) => {
        progress.push(p);
      },
    });
    expect(result).toMatchObject({ source: "build", ...BUILD_TIME, reason: { stage } });
    expect(progress.map((p) => p.kind).slice(-2)).toEqual(["failed", "fallback"]);
  });

  it("names the error class and message in the reason", async () => {
    class OddError extends Error {
      override name = "OddError";
    }
    const result = await loadClaudeCode({
      latest: true,
      fallback: async () => Promise.resolve(BUILD_TIME),
      steps: steps({ download: async () => Promise.reject(new OddError("the detail")) }),
    });
    expect(result).toMatchObject({
      reason: { stage: "download", message: "OddError: the detail" },
    });
  });

  it("does not run later stages after a failure", async () => {
    const s = steps({ download: async () => Promise.reject(new Error("x")) });
    await loadClaudeCode({
      latest: true,
      fallback: async () => Promise.resolve(BUILD_TIME),
      steps: s,
    });
    expect(s.calls).toEqual(["resolve"]);
  });

  it("caches a bundle that passed its smoke test and skips download and bundling on a hit, still smoke testing", async () => {
    const cache = createMemoryCache();
    const first = steps();
    await loadClaudeCode({
      latest: true,
      fallback: async () => Promise.resolve(BUILD_TIME),
      steps: first,
      cache,
    });
    expect(await cache.get("2.0.0")).toEqual({ bundle: "latest-bundle", assets: { a: "b" } });
    const second = steps();
    const progress: LoadProgress[] = [];
    const result = await loadClaudeCode({
      latest: true,
      fallback: async () => Promise.resolve(BUILD_TIME),
      steps: second,
      cache,
      onProgress: (p) => {
        progress.push(p);
      },
    });
    expect(result).toMatchObject({ source: "latest", fromCache: true, bundle: "latest-bundle" });
    expect(second.calls).toEqual(["resolve", "smoke"]);
    expect(progress).toContainEqual({ kind: "cache", hit: true, version: "2.0.0" });
  });

  it("falls back when a cached bundle fails its smoke test", async () => {
    const cache = createMemoryCache();
    await cache.put("2.0.0", { bundle: "stale", assets: {} });
    const result = await loadClaudeCode({
      latest: true,
      fallback: async () => Promise.resolve(BUILD_TIME),
      steps: steps({ smoke: async () => Promise.reject(new Error("crashes")) }),
      cache,
    });
    expect(result).toMatchObject({ source: "build", reason: { stage: "smoke" } });
  });

  it("does not cache a bundle that failed its smoke test", async () => {
    const cache = createMemoryCache();
    await loadClaudeCode({
      latest: true,
      fallback: async () => Promise.resolve(BUILD_TIME),
      steps: steps({ smoke: async () => Promise.reject(new Error("crashes")) }),
      cache,
    });
    expect(await cache.get("2.0.0")).toBeUndefined();
  });

  it("uses the bundle and warns when the cache cannot be written or read", async () => {
    const broken: BundleCache = {
      get: async () => Promise.reject(new Error("storage disabled")),
      put: async () => Promise.reject(new Error("quota exceeded")),
    };
    const result = await loadClaudeCode({
      latest: true,
      fallback: async () => Promise.resolve(BUILD_TIME),
      steps: steps(),
      cache: broken,
    });
    expect(result).toMatchObject({
      source: "latest",
      fromCache: false,
      cacheWarning: "the cache could not be written: quota exceeded",
    });
  });

  it("rejects only when the fallback itself rejects", async () => {
    await expect(
      loadClaudeCode({
        latest: true,
        fallback: async () => Promise.reject(new Error("no build-time bundle")),
        steps: steps({ resolve: async () => Promise.reject(new Error("offline")) }),
      }),
    ).rejects.toThrow("no build-time bundle");
  });
});
