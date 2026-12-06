import { describe, expect, it } from "vitest";
import {
  CACHE_DIRECTORY,
  clearOpfsCaches,
  createMemoryCache,
  createMemoryDownloadCache,
  createOpfsCache,
  createOpfsDownloadCache,
  DOWNLOAD_CACHE_DIRECTORY,
  downloadCacheKey,
  inspectOpfsCaches,
  openOpfsCache,
  openOpfsDownloadCache,
} from "./cache.ts";
import type {
  BinaryDirectoryHandleLike,
  CacheDirectoryHandleLike,
  DirectoryHandleLike,
  StorageLike,
} from "./cache.ts";

/** A shim key of the shape the page computes: sixteen hex digits. */
const SHIM = "0123456789abcdef";

const VALUE = { bundle: "export {};", assets: { "/$bunfs/root/a.txt": "text" } };

/** A fake OPFS directory: files in a map, `NotFoundError` for a missing one, like the browser's. */
function fakeDirectory(files = new Map<string, string>()): DirectoryHandleLike & {
  files: Map<string, string>;
} {
  return {
    files,
    keys: () =>
      (async function* names() {
        await Promise.resolve();
        yield* [...files.keys()];
      })(),
    removeEntry: async (name) => {
      files.delete(name);

      return Promise.resolve();
    },
    getFileHandle: async (name, options) => {
      if (!files.has(name) && options?.create !== true) {
        const error = new Error("not found");
        error.name = "NotFoundError";

        return Promise.reject(error);
      }

      return Promise.resolve({
        getFile: async () =>
          Promise.resolve({ text: async () => Promise.resolve(files.get(name) ?? "") }),
        createWritable: async () =>
          Promise.resolve({
            write: async (data: string) => {
              files.set(`${name}.pending`, data);

              return Promise.resolve();
            },
            close: async () => {
              files.set(name, files.get(`${name}.pending`) ?? "");
              files.delete(`${name}.pending`);

              return Promise.resolve();
            },
          }),
      });
    },
  };
}

describe("createMemoryCache", () => {
  it("returns undefined for an absent version and what was stored otherwise", async () => {
    const cache = createMemoryCache();
    expect(await cache.get("1.0.0")).toBeUndefined();
    await cache.put("1.0.0", VALUE);
    expect(await cache.get("1.0.0")).toEqual(VALUE);
    expect(await cache.get("1.0.1")).toBeUndefined();
  });
});

describe("createOpfsCache", () => {
  it("stores one file per version and reads it back", async () => {
    const directory = fakeDirectory();
    const cache = createOpfsCache(directory, SHIM);
    expect(await cache.get("1.2.3")).toBeUndefined();
    await cache.put("1.2.3", VALUE);
    expect([...directory.files.keys()]).toEqual([`1.2.3-${SHIM}.json`]);
    expect(await cache.get("1.2.3")).toEqual(VALUE);
  });

  it("rejects a version that could name a path", async () => {
    const cache = createOpfsCache(fakeDirectory(), SHIM);
    await expect(cache.get("../escape")).rejects.toThrow();
    await expect(cache.put("a/b", VALUE)).rejects.toThrow();
  });

  it("rejects, rather than returning, a damaged entry", async () => {
    const cache = createOpfsCache(
      fakeDirectory(new Map([[`1.0.0-${SHIM}.json`, '{"bundle":3}']])),
      SHIM,
    );
    await expect(cache.get("1.0.0")).rejects.toThrow();
  });

  it("propagates a storage failure other than a missing file", async () => {
    const cache = createOpfsCache(
      {
        keys: () =>
          (async function* none() {
            await Promise.resolve();
            yield* [] as string[];
          })(),
        removeEntry: async () => Promise.resolve(),
        getFileHandle: async () => Promise.reject(new Error("quota exceeded")),
      },
      SHIM,
    );
    await expect(cache.get("1.0.0")).rejects.toThrow("quota exceeded");
  });

  it("opens its directory under the origin's private file system", async () => {
    const opened: string[] = [];
    const directory = fakeDirectory();
    const cache = await openOpfsCache(
      {
        getDirectory: async () =>
          Promise.resolve({
            getDirectoryHandle: async (name) => {
              opened.push(name);

              return Promise.resolve(directory);
            },
          }),
      },
      SHIM,
    );
    await cache.put("1.0.0", VALUE);
    expect(opened).toEqual(["claude-code-latest"]);
    expect(directory.files.has(`1.0.0-${SHIM}.json`)).toBe(true);
  });

  it("does not serve a bundle built with other shims, and removes it when it stores a new one", async () => {
    const OTHER = "fedcba9876543210";
    const directory = fakeDirectory();
    await createOpfsCache(directory, OTHER).put("1.0.0", VALUE);
    const cache = createOpfsCache(directory, SHIM);
    expect(await cache.get("1.0.0")).toBeUndefined();
    await cache.put("1.0.0", VALUE);
    await cache.put("1.0.1", VALUE);
    expect([...directory.files.keys()].toSorted()).toEqual([
      `1.0.0-${SHIM}.json`,
      `1.0.1-${SHIM}.json`,
    ]);
  });

  it("rejects a shim key that could name a path", () => {
    expect(() => createOpfsCache(fakeDirectory(), "../x")).toThrow();
  });
});

/** A fake OPFS directory for raw binary executables and their JSON index. */
function fakeBinaryDirectory(
  initial = new Map<string, Uint8Array>(),
): BinaryDirectoryHandleLike & { files: Map<string, Uint8Array> } {
  const files = new Map(initial);

  return {
    files,
    keys: () =>
      (async function* names() {
        await Promise.resolve();
        yield* [...files.keys()];
      })(),
    removeEntry: async (name) => {
      files.delete(name);

      return Promise.resolve();
    },
    getFileHandle: async (name, options) => {
      if (!files.has(name) && options?.create !== true) {
        const error = new Error("not found");
        error.name = "NotFoundError";

        return Promise.reject(error);
      }

      return Promise.resolve({
        getFile: async () =>
          Promise.resolve({
            arrayBuffer: async () => {
              const stored = files.get(name) ?? new Uint8Array();
              const copy = new Uint8Array(stored.byteLength);
              copy.set(stored);

              return Promise.resolve(copy.buffer);
            },
            text: async () =>
              Promise.resolve(new TextDecoder().decode(files.get(name) ?? new Uint8Array())),
          }),
        createWritable: async () =>
          Promise.resolve({
            write: async (data: Uint8Array<ArrayBuffer> | string) => {
              const bytes =
                typeof data === "string" ? new TextEncoder().encode(data) : new Uint8Array(data);
              files.set(`${name}.pending`, bytes);

              return Promise.resolve();
            },
            close: async () => {
              files.set(name, files.get(`${name}.pending`) ?? new Uint8Array());
              files.delete(`${name}.pending`);

              return Promise.resolve();
            },
          }),
      });
    },
  };
}

describe("downloadCacheKey", () => {
  it("builds a path-safe key incorporating package, version, and integrity", () => {
    const key = downloadCacheKey({
      platformPackage: "@anthropic-ai/claude-code-linux-x64",
      version: "2.1.336",
      integrity: "sha512-abc+def/ghi==",
    });
    expect(key).toMatch(/^[A-Za-z0-9._-]+$/u);
    expect(key).not.toContain("..");
    expect(key).not.toContain("/");
    expect(key).toContain("2.1.336");
  });

  it("changes when integrity changes", () => {
    const first = downloadCacheKey({
      platformPackage: "@anthropic-ai/claude-code-linux-x64",
      version: "2.1.336",
      integrity: "sha512-aaaa",
    });
    const second = downloadCacheKey({
      platformPackage: "@anthropic-ai/claude-code-linux-x64",
      version: "2.1.336",
      integrity: "sha512-bbbb",
    });
    expect(first).not.toBe(second);
  });
});

describe("createMemoryDownloadCache", () => {
  it("stores binary entries and evicts the oldest past the retention cap", async () => {
    const cache = createMemoryDownloadCache(2);
    await cache.put("k1", new Uint8Array([1, 2]));
    await cache.put("k2", new Uint8Array([3, 4]));
    await cache.put("k3", new Uint8Array([5, 6]));

    expect(await cache.get("k1")).toBeUndefined();
    expect(await cache.get("k2")).toEqual(new Uint8Array([3, 4]));
    expect(await cache.get("k3")).toEqual(new Uint8Array([5, 6]));
  });
});

describe("createOpfsDownloadCache", () => {
  it("stores verified executables as .bin files and prunes stale entries past maxEntries", async () => {
    const directory = fakeBinaryDirectory();
    const cache = createOpfsDownloadCache(directory, 2);

    expect(await cache.get("rel-1")).toBeUndefined();
    await cache.put("rel-1", new Uint8Array([10, 20]));
    await cache.put("rel-2", new Uint8Array([30, 40]));
    await cache.put("rel-3", new Uint8Array([50, 60]));

    expect(await cache.get("rel-1")).toBeUndefined();
    expect(await cache.get("rel-2")).toEqual(new Uint8Array([30, 40]));
    expect(await cache.get("rel-3")).toEqual(new Uint8Array([50, 60]));
    expect([...directory.files.keys()].toSorted()).toEqual([
      "index.json",
      "rel-2.bin",
      "rel-3.bin",
    ]);
  });

  it("evicts older binaries when maxBytes is exceeded while always keeping the newest entry", async () => {
    const directory = fakeBinaryDirectory();
    const cache = createOpfsDownloadCache(directory, { maxEntries: 5, maxBytes: 4 });

    await cache.put("rel-1", new Uint8Array([1, 2, 3]));
    await cache.put("rel-2", new Uint8Array([4, 5, 6]));

    expect(await cache.get("rel-1")).toBeUndefined();
    expect(await cache.get("rel-2")).toEqual(new Uint8Array([4, 5, 6]));

    // Even when a single newest binary exceeds maxBytes, it stays cached alone.
    await cache.put("rel-3", new Uint8Array([7, 8, 9, 10, 11]));
    expect(await cache.get("rel-2")).toBeUndefined();
    expect(await cache.get("rel-3")).toEqual(new Uint8Array([7, 8, 9, 10, 11]));
  });

  it("rejects a traversal key", async () => {
    const cache = createOpfsDownloadCache(fakeBinaryDirectory());
    await expect(cache.get("../secret")).rejects.toThrow();
    await expect(cache.put("a/b", new Uint8Array([1]))).rejects.toThrow();
  });

  it("opens its own directory independent of shim hash", async () => {
    const opened: string[] = [];
    const directory = fakeBinaryDirectory();
    const cache = await openOpfsDownloadCache({
      getDirectory: async () =>
        Promise.resolve({
          getDirectoryHandle: async (name) => {
            opened.push(name);

            return Promise.resolve(directory);
          },
        }),
    });
    await cache.put("rel-1", new Uint8Array([9]));
    expect(opened).toEqual(["claude-code-downloads"]);
    expect(directory.files.has("rel-1.bin")).toBe(true);
  });
});

describe("inspectOpfsCaches and clearOpfsCaches", () => {
  function fakeOpfsRoot(directories: Map<string, CacheDirectoryHandleLike>): StorageLike {
    return {
      getDirectory: async () =>
        Promise.resolve({
          getDirectoryHandle: async (name, options) => {
            const existing = directories.get(name);
            if (existing !== undefined) return Promise.resolve(existing);
            if (!options.create) {
              const error = new Error(`missing directory: ${name}`);
              error.name = "NotFoundError";

              return Promise.reject(error);
            }
            const created = fakeBinaryDirectory();
            directories.set(name, created);

            return Promise.resolve(created);
          },
        }),
    };
  }

  it("returns zeroes and never creates directories when cache directories are absent", async () => {
    const directories = new Map<string, CacheDirectoryHandleLike>();
    const storage = fakeOpfsRoot(directories);

    expect(await inspectOpfsCaches(storage)).toEqual({
      downloadCount: 0,
      downloadBytes: 0,
      bundleCount: 0,
      bundleBytes: 0,
      totalBytes: 0,
    });
    await expect(clearOpfsCaches(storage)).resolves.toBeUndefined();
    expect(directories.size).toBe(0);
  });

  it("inspects and clears only the download and bundle caches while preserving unrelated OPFS directories", async () => {
    const downloadDir = fakeBinaryDirectory();
    const bundleDir = fakeDirectory();
    const sessionDir = fakeDirectory(new Map([["/work/keep.txt", "important"]]));
    const directories = new Map<string, CacheDirectoryHandleLike>([
      [DOWNLOAD_CACHE_DIRECTORY, downloadDir],
      [CACHE_DIRECTORY, bundleDir],
      ["session-data", sessionDir],
    ]);
    const storage = fakeOpfsRoot(directories);

    await createOpfsDownloadCache(downloadDir, 4).put("rel-a", new Uint8Array([1, 2, 3, 4]));
    await createOpfsDownloadCache(downloadDir, 4).put("rel-b", new Uint8Array([5, 6]));
    await createOpfsCache(bundleDir, SHIM).put("1.0.0", VALUE);

    const expectedBundleBytes = new TextEncoder().encode(JSON.stringify(VALUE)).byteLength;
    expect(await inspectOpfsCaches(storage)).toEqual({
      downloadCount: 2,
      downloadBytes: 6,
      bundleCount: 1,
      bundleBytes: expectedBundleBytes,
      totalBytes: 6 + expectedBundleBytes,
    });

    await clearOpfsCaches(storage);

    expect(downloadDir.files.size).toBe(0);
    expect(bundleDir.files.size).toBe(0);
    expect(sessionDir.files.get("/work/keep.txt")).toBe("important");
    expect(await inspectOpfsCaches(storage)).toEqual({
      downloadCount: 0,
      downloadBytes: 0,
      bundleCount: 0,
      bundleBytes: 0,
      totalBytes: 0,
    });
  });

  it("uses File.size directly when present on an OPFS file handle", async () => {
    const sizedDir: CacheDirectoryHandleLike = {
      keys: () =>
        (async function* names() {
          await Promise.resolve();
          yield "rel-big.bin";
        })(),
      removeEntry: async () => Promise.resolve(),
      getFileHandle: async () =>
        Promise.resolve({
          getFile: async () => Promise.resolve({ size: 123_456_789 }),
        }),
    };
    const storage = fakeOpfsRoot(new Map([[DOWNLOAD_CACHE_DIRECTORY, sizedDir]]));

    expect(await inspectOpfsCaches(storage)).toEqual({
      downloadCount: 1,
      downloadBytes: 123_456_789,
      bundleCount: 0,
      bundleBytes: 0,
      totalBytes: 123_456_789,
    });
  });
});
