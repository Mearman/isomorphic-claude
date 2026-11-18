import { afterEach, describe, expect, it } from "vitest";
import { startFakeRegistry } from "../testing/fake-registry.ts";
import type { FakeRegistry, RegistryFault } from "../testing/fake-registry.ts";
import { DownloadError, MIN_EXECUTABLE_BYTES, downloadExecutable } from "./download.ts";
import { IntegrityMismatchError } from "./integrity.ts";
import { fetchRelease } from "./registry.ts";
import { TarCorruptError } from "./tarball.ts";

const started: FakeRegistry[] = [];

/** Options of `download`. */
interface DownloadCase {
  readonly registry?: Parameters<typeof startFakeRegistry>[0];
  readonly onProgress?: (read: number, total: number | undefined) => void;
}

/** Starts a fake registry, resolves its release and downloads the executable. */
async function download(fault: RegistryFault, options: DownloadCase = {}): Promise<Uint8Array> {
  const fake = await startFakeRegistry({ ...options.registry, fault });
  started.push(fake);
  const release = await fetchRelease({ fetch, registry: fake.url });

  return downloadExecutable({
    fetch,
    release,
    ...(options.onProgress === undefined ? {} : { onProgress: options.onProgress }),
  });
}

afterEach(async () => {
  await Promise.all(started.splice(0).map(async (fake) => fake.close()));
});

describe("downloadExecutable", () => {
  it("returns the executable's bytes, verified against the integrity", async () => {
    const bytes = await download("none");
    expect(bytes.length).toBeGreaterThan(0);
    expect(started[0]?.executableBytes).toBe(bytes.length);
  });

  it("reports progress against the Content-Length", async () => {
    const seen: [number, number | undefined][] = [];
    await download("none", {
      onProgress: (read, total) => {
        seen.push([read, total]);
      },
    });
    const last = seen.at(-1);
    expect(last?.[0]).toBe(last?.[1]);
    expect(last?.[1]).toBeGreaterThan(0);
  });

  it("finds the executable by size when the manifest names no bin", async () => {
    const bytes = await download("none", {
      registry: { omitBin: true, executablePaddingBytes: MIN_EXECUTABLE_BYTES },
    });
    expect(bytes.length).toBeGreaterThanOrEqual(MIN_EXECUTABLE_BYTES);
  });

  it("fails with IntegrityMismatchError when the integrity is of other bytes", async () => {
    await expect(download("wrong-integrity")).rejects.toThrow(IntegrityMismatchError);
  });

  it("fails on a truncated tarball", async () => {
    await expect(download("tarball-truncated")).rejects.toThrow(
      /integrity|ends inside|damaged|no entry/,
    );
  });

  it("fails on a corrupt tarball", async () => {
    await expect(download("tarball-corrupt")).rejects.toThrow(
      /integrity|damaged|checksum|no entry|ends inside/,
    );
  });

  it("fails on a damaged body even without an integrity to check", async () => {
    const fake = await startFakeRegistry({ fault: "tarball-corrupt" });
    started.push(fake);
    const release = await fetchRelease({ fetch, registry: fake.url });
    const withoutIntegrity = {
      version: release.version,
      platformPackage: release.platformPackage,
      tarballUrl: release.tarballUrl,
      executablePath: "package/claude",
    };
    await expect(downloadExecutable({ fetch, release: withoutIntegrity })).rejects.toThrow(
      TarCorruptError,
    );
  });

  it("fails with DownloadError on a status outside 2xx", async () => {
    const release = {
      version: "1.0.0",
      platformPackage: "p",
      tarballUrl: "http://registry.test/t.tgz",
    };
    await expect(
      downloadExecutable({
        release,
        fetch: async () => Promise.resolve(new Response("no", { status: 503 })),
      }),
    ).rejects.toThrow(DownloadError);
  });

  it("fails with DownloadError when the request fails", async () => {
    const release = {
      version: "1.0.0",
      platformPackage: "p",
      tarballUrl: "http://registry.test/t.tgz",
    };
    await expect(
      downloadExecutable({ release, fetch: async () => Promise.reject(new TypeError("offline")) }),
    ).rejects.toThrow(/offline/);
  });
});
