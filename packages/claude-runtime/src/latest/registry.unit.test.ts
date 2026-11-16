import { afterEach, describe, expect, it } from "vitest";
import { startFakeRegistry } from "../testing/fake-registry.ts";
import type { FakeRegistry, RegistryFault } from "../testing/fake-registry.ts";
import {
  NoLatestTagError,
  NoPlatformPackageError,
  PLATFORMS,
  PackumentMalformedError,
  PackumentUnreachableError,
  fetchLatest,
} from "./registry.ts";
import type { FetchLike, PlatformOption } from "./registry.ts";

const started: FakeRegistry[] = [];

/** Starts the fake registry and remembers it for cleanup. */
async function start(
  fault: RegistryFault,
  platform: PlatformOption = "linux-x64",
): Promise<FakeRegistry> {
  const fake = await startFakeRegistry({ fault, platform });
  started.push(fake);

  return fake;
}

afterEach(async () => {
  await Promise.all(started.splice(0).map(async (fake) => fake.close()));
});

/** A fetch that answers every URL with the given JSON text and status. */
function answering(status: number, body: string): FetchLike {
  return async () => Promise.resolve(new Response(body, { status }));
}

describe("fetchLatest", () => {
  it.each(PLATFORMS)("finds the latest release and its tarball for %s", async (platform) => {
    const fake = await start("none", platform);
    const release = await fetchLatest({ fetch, registry: fake.url, platform });
    expect(release).toEqual({
      version: fake.version,
      platformPackage: `@anthropic-ai/claude-code-${platform}`,
      tarballUrl: `${fake.url}/@anthropic-ai/claude-code-${platform}/-/claude-code-${platform}-${fake.version}.tgz`,
      integrity: fake.integrity,
      executablePath: "package/claude",
    });
  });

  it("chooses the platform from its options, linux-x64 by default", async () => {
    const fake = await start("none");
    const release = await fetchLatest({ fetch, registry: fake.url });
    expect(release.platformPackage).toBe("@anthropic-ai/claude-code-linux-x64");
  });

  it("leaves out the integrity and the executable path the registry does not give", async () => {
    const release = await fetchLatest({
      registry: "http://registry.test",
      fetch: async (url) =>
        Promise.resolve(
          Response.json(
            url.endsWith("claude-code")
              ? {
                  "dist-tags": { latest: "1.0.0" },
                  versions: {
                    "1.0.0": {
                      optionalDependencies: { "@anthropic-ai/claude-code-linux-x64": "1.0.0" },
                    },
                  },
                }
              : { version: "1.0.0", dist: { tarball: "http://registry.test/t.tgz" } },
          ),
        ),
    });
    expect(release).toEqual({
      version: "1.0.0",
      platformPackage: "@anthropic-ai/claude-code-linux-x64",
      tarballUrl: "http://registry.test/t.tgz",
    });
  });

  it("fails with PackumentUnreachableError on a 404, naming the status", async () => {
    const fake = await start("packument-404");
    const failure = await fetchLatest({ fetch, registry: fake.url }).catch(
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(PackumentUnreachableError);
    expect(failure).toMatchObject({ status: 404 });
  });

  it("fails with PackumentUnreachableError when the request itself fails", async () => {
    const failure = await fetchLatest({
      fetch: async () => Promise.reject(new TypeError("fetch failed")),
    }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(PackumentUnreachableError);
    expect(failure).toMatchObject({ status: undefined });
    expect(failure instanceof Error ? failure.message : "").toContain("fetch failed");
  });

  it("fails with PackumentMalformedError when the document has the wrong shape", async () => {
    const fake = await start("packument-malformed");
    await expect(fetchLatest({ fetch, registry: fake.url })).rejects.toThrow(
      PackumentMalformedError,
    );
  });

  it("fails with PackumentMalformedError when the body is not JSON", async () => {
    await expect(fetchLatest({ fetch: answering(200, "<html>") })).rejects.toThrow(
      PackumentMalformedError,
    );
  });

  it("fails with NoLatestTagError when there is no latest dist-tag", async () => {
    const fake = await start("no-latest-tag");
    await expect(fetchLatest({ fetch, registry: fake.url })).rejects.toThrow(NoLatestTagError);
  });

  it("fails with NoPlatformPackageError when the release lacks the platform", async () => {
    const fake = await start("no-platform-package");
    await expect(fetchLatest({ fetch, registry: fake.url })).rejects.toThrow(
      NoPlatformPackageError,
    );
  });

  it("fails with NoPlatformPackageError when the registry has no manifest for the package", async () => {
    const fake = await start("none", "darwin-arm64");
    // The release lists linux-x64 only; asking for another platform finds no package.
    await expect(
      fetchLatest({ fetch, registry: fake.url, platform: "linux-arm64" }),
    ).rejects.toThrow(NoPlatformPackageError);
  });

  it("fails with NoPlatformPackageError when a listed package answers 404", async () => {
    const failure = await fetchLatest({
      registry: "http://registry.test",
      fetch: async (url) =>
        Promise.resolve(
          url.endsWith("claude-code")
            ? Response.json({
                "dist-tags": { latest: "1.0.0" },
                versions: {
                  "1.0.0": {
                    optionalDependencies: { "@anthropic-ai/claude-code-linux-x64": "1.0.0" },
                  },
                },
              })
            : new Response("{}", { status: 404 }),
        ),
    }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(NoPlatformPackageError);
  });
});
