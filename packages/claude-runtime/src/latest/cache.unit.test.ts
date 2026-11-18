import { describe, expect, it } from "vitest";
import { createMemoryCache, createOpfsCache, openOpfsCache } from "./cache.ts";
import type { DirectoryHandleLike } from "./cache.ts";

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
