import { build } from "esbuild";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { startFakeRegistry } from "../testing/fake-registry.ts";
import type { FakeRegistry, RegistryFault } from "../testing/fake-registry.ts";
import { createBuildFixture } from "../testing/latest-fixtures.ts";
import { createMemoryCache, createMemoryDownloadCache } from "./cache.ts";
import type { BundleCache, DownloadCache } from "./cache.ts";
import type { LatestStage } from "./errors.ts";
import { loadClaudeCode } from "./orchestrator.ts";
import type { LoadProgress, LoadResult } from "./orchestrator.ts";
import { createLatestSteps } from "./steps.ts";

const fixture = createBuildFixture();
const started: FakeRegistry[] = [];
let smokeRuns = 0;

afterEach(async () => {
  await Promise.all(started.splice(0).map(async (fake) => fake.close()));
});

afterAll(() => {
  fixture.cleanup();
});

/** What `load` is given besides the fault. */
interface LoadCase {
  /** A registry already started, so a test can inspect it or give it modules. */
  readonly registry?: FakeRegistry;
  /** The version to load; the registry's `latest` when absent. */
  readonly version?: string;
  readonly cache?: BundleCache;
  readonly downloadCache?: DownloadCache;
  readonly progress?: LoadProgress[];
}

/** Starts a fake registry unless one is given and registers it for cleanup. */
async function registryFor(
  fault: RegistryFault,
  given: FakeRegistry | undefined,
): Promise<FakeRegistry> {
  if (given !== undefined) {
    return given;
  }
  const fake = await startFakeRegistry({ fault });
  started.push(fake);

  return fake;
}

/** Loads the latest Claude Code from a fake registry with the given fault, booting bundles for real in this process. */
async function load(fault: RegistryFault, options: LoadCase = {}): Promise<LoadResult> {
  const registry = await registryFor(fault, options.registry);
  const steps = createLatestSteps({
    registry: {
      fetch,
      registry: registry.url,
      ...(options.version === undefined ? {} : { version: options.version }),
    },
    esbuild: build,
    layout: fixture.layout,
    run: (candidate) => async (args, context) => {
      smokeRuns += 1;

      return fixture.run(candidate.bundle)(args, context);
    },
  });

  return loadClaudeCode({
    steps,
    ...(options.cache === undefined ? {} : { cache: options.cache }),
    ...(options.downloadCache === undefined ? {} : { downloadCache: options.downloadCache }),
    ...(options.progress === undefined
      ? {}
      : {
          onProgress: (p: LoadProgress) => {
            options.progress?.push(p);
          },
        }),
  });
}

describe("loadClaudeCode against the fake registry", () => {
  it("downloads, bundles, smoke tests and returns the bundle", async () => {
    const progress: LoadProgress[] = [];
    const result = await load("none", { progress });
    expect(result).toMatchObject({ version: "9.9.9", fromCache: false });
    expect(result.bundle.length).toBeGreaterThan(0);
    expect(progress.some((p) => p.kind === "download" && p.total !== undefined)).toBe(true);
  });

  it.each<[RegistryFault, LatestStage]>([
    ["packument-404", "packument"],
    ["packument-malformed", "packument"],
    ["no-latest-tag", "packument"],
    ["no-platform-package", "packument"],
    ["tarball-truncated", "download"],
    ["tarball-corrupt", "download"],
    ["wrong-integrity", "download"],
    ["unrecognised-layout", "extract"],
    ["bundle-fails-to-boot", "smoke"],
  ])("rejects naming the stage for %s", async (fault, stage) => {
    const error: unknown = await load(fault).then(
      () => undefined,
      (caught: unknown) => caught,
    );
    expect(error).toMatchObject({ stage });
    expect(error instanceof Error && error.message.length).toBeGreaterThan(0);
  });

  it("rejects at the bundle stage when the program imports what the executable lacks", async () => {
    const fake = await startFakeRegistry({
      modules: [
        {
          name: "/$bunfs/root/cli",
          contents: 'import "./absent.js"; const b = { VERSION:"9.9.9" };',
        },
      ],
    });
    started.push(fake);
    await expect(load("none", { registry: fake })).rejects.toMatchObject({ stage: "bundle" });
  });

  it("does not cache a bundle that fails to boot", async () => {
    const cache = createMemoryCache();
    await load("bundle-fails-to-boot", { cache }).catch(() => undefined);
    expect(await cache.get("9.9.9")).toBeUndefined();
  });

  it("serves a second load from the cache: no tarball request, still a smoke test", async () => {
    const fake = await startFakeRegistry({});
    started.push(fake);
    const cache = createMemoryCache();
    await load("none", { registry: fake, cache });
    const tarballRequests = (): number =>
      fake.requests.filter((request) => request.path.endsWith(".tgz")).length;
    expect(tarballRequests()).toBe(1);
    const before = smokeRuns;
    const second = await load("none", { registry: fake, cache });
    expect(second).toMatchObject({ fromCache: true, version: "9.9.9" });
    expect(tarballRequests()).toBe(1);
    expect(smokeRuns).toBe(before + 1);
  });

  it("loads the version asked for, and caches each version on its own", async () => {
    const fake = await startFakeRegistry({ version: "9.9.9", otherVersions: ["9.8.0"] });
    started.push(fake);
    const cache = createMemoryCache();
    const older = await load("none", { registry: fake, cache, version: "9.8.0" });
    expect(older).toMatchObject({ version: "9.8.0", fromCache: false });
    const newest = await load("none", { registry: fake, cache });
    expect(newest).toMatchObject({ version: "9.9.9", fromCache: false });
    expect(await load("none", { registry: fake, cache, version: "9.8.0" })).toMatchObject({
      version: "9.8.0",
      fromCache: true,
    });
  });

  it("reuses the pre-patching download cache without re-fetching the tarball when bundle cache misses", async () => {
    const fake = await startFakeRegistry({});
    started.push(fake);
    const downloadCache = createMemoryDownloadCache();
    await load("none", { registry: fake, cache: createMemoryCache(), downloadCache });
    const tarballRequests = (): number =>
      fake.requests.filter((request) => request.path.endsWith(".tgz")).length;
    expect(tarballRequests()).toBe(1);

    const progress: LoadProgress[] = [];
    const rebuilt = await load("none", {
      registry: fake,
      cache: createMemoryCache(),
      downloadCache,
      progress,
    });
    expect(rebuilt).toMatchObject({ version: "9.9.9", fromCache: false });
    expect(tarballRequests()).toBe(1);
    expect(progress).toContainEqual({ kind: "download-cache", hit: true, version: "9.9.9" });
  });
});
