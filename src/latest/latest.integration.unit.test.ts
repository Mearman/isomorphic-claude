import { build } from "esbuild";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { startFakeRegistry } from "../testing/fake-registry.ts";
import type { FakeRegistry, RegistryFault } from "../testing/fake-registry.ts";
import { createBuildFixture } from "../testing/latest-fixtures.ts";
import { createMemoryCache } from "./cache.ts";
import type { BundleCache } from "./cache.ts";
import type { LatestStage } from "./errors.ts";
import { loadClaudeCode } from "./orchestrator.ts";
import type { LoadProgress, LoadResult, Loaded } from "./orchestrator.ts";
import { createLatestSteps } from "./steps.ts";

const fixture = createBuildFixture();
const BUILD_TIME: Loaded = { version: "1.0.0", bundle: "build-time", assets: {} };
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
  readonly cache?: BundleCache;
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
  let latestBundle = "";
  const steps = createLatestSteps({
    registry: { fetch, registry: registry.url },
    esbuild: build,
    layout: fixture.layout,
    // The smoke test boots whatever bundle the build step produced: the orchestrator hands it over through the candidate.
    run: async (args, context) => {
      smokeRuns += 1;

      return fixture.run(latestBundle)(args, context);
    },
  });
  const smoke = steps.smoke;

  return loadClaudeCode({
    latest: true,
    fallback: async () => Promise.resolve(BUILD_TIME),
    steps: {
      ...steps,
      smoke: async (candidate) => {
        latestBundle = candidate.bundle;

        return smoke(candidate);
      },
    },
    ...(options.cache === undefined ? {} : { cache: options.cache }),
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
  it("downloads, bundles, smoke tests and returns the latest bundle", async () => {
    const progress: LoadProgress[] = [];
    const result = await load("none", { progress });
    expect(result).toMatchObject({ source: "latest", version: "9.9.9", fromCache: false });
    expect(result.source === "latest" && result.bundle.length).toBeGreaterThan(0);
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
  ])("falls back to the build-time bundle naming the stage for %s", async (fault, stage) => {
    const result = await load(fault);
    expect(result).toMatchObject({ source: "build", ...BUILD_TIME, reason: { stage } });
    expect(result.source === "build" && result.reason?.message.length).toBeGreaterThan(0);
  });

  it("falls back at the bundle stage when the program imports what the executable lacks", async () => {
    const fake = await startFakeRegistry({
      modules: [
        {
          name: "/$bunfs/root/cli",
          contents: 'import "./absent.js"; const b = { VERSION:"9.9.9" };',
        },
      ],
    });
    started.push(fake);
    expect(await load("none", { registry: fake })).toMatchObject({
      source: "build",
      reason: { stage: "bundle" },
    });
  });

  it("does not cache a bundle that fails to boot", async () => {
    const cache = createMemoryCache();
    await load("bundle-fails-to-boot", { cache });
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
    expect(second).toMatchObject({ source: "latest", fromCache: true, version: "9.9.9" });
    expect(tarballRequests()).toBe(1);
    expect(smokeRuns).toBe(before + 1);
  });
});
