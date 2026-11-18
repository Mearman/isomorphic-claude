/**
 * A cache of built bundles by Claude Code version, so a later visit skips the download and the bundling: in memory for tests, in the origin private file system (OPFS) for the page.
 */
import { z } from "zod";

/** A built bundle, as cached. */
export interface CachedBundle {
  /** The bundle: one ES module. */
  readonly bundle: string;
  /** Bun's embedded text assets, keyed by their `/$bunfs/` id. */
  readonly assets: Readonly<Record<string, string>>;
}

/** A cache of built bundles by version. */
export interface BundleCache {
  /** The bundle cached for a version, or undefined when there is none. */
  get: (version: string) => Promise<CachedBundle | undefined>;
  /** Stores the bundle built for a version, replacing any earlier one. */
  put: (version: string, value: CachedBundle) => Promise<void>;
}

/** The subset of a file handle's writer the OPFS cache uses. */
export interface WritableLike {
  write: (data: string) => Promise<void>;
  close: () => Promise<void>;
}

/** The subset of `FileSystemFileHandle` the OPFS cache uses. */
export interface FileHandleLike {
  getFile: () => Promise<{ text: () => Promise<string> }>;
  createWritable: () => Promise<WritableLike>;
}

/** The subset of `FileSystemDirectoryHandle` the OPFS cache uses, which a test can fake. */
export interface DirectoryHandleLike {
  keys: () => AsyncIterable<string>;
  removeEntry: (name: string) => Promise<void>;
  getFileHandle: (name: string, options?: { create?: boolean }) => Promise<FileHandleLike>;
}

/** A version string that cannot name anything outside the cache directory. */
const Version = z.string().regex(/^[\w.+-]+$/, "not a version string");

/** The key of one build of the shims and the bundler: sixteen hex digits, so it cannot name a path. */
const ShimKey = z.string().regex(/^[0-9a-f]{16}$/, "not a shim key");

const Stored = z.object({
  bundle: z.string(),
  assets: z.record(z.string(), z.string()),
});

/** The directory under the origin's private file system that holds the cache's files. */
export const CACHE_DIRECTORY = "claude-code-latest";

/** The file name of a version's entry for one build of the shims. */
function fileName(version: string, shimKey: string): string {
  return `${Version.parse(version)}-${shimKey}.json`;
}

/**
 * An in-memory cache, for tests and for pages without OPFS.
 * @returns An empty cache.
 */
export function createMemoryCache(): BundleCache {
  const entries = new Map<string, CachedBundle>();

  return {
    get: async (version) => Promise.resolve(entries.get(version)),
    put: async (version, value) => {
      entries.set(version, value);

      return Promise.resolve();
    },
  };
}

/**
 * A cache stored as one JSON file per version and shim key in an OPFS directory. A bundle is the version's code with the shims applied, so one built with other shims is never returned, and storing a bundle removes the entries of other shim keys.
 * @param directory - The directory handle, such as `await navigator.storage.getDirectory()` or a subdirectory of it.
 * @param shimKey - The key of the shims and bundler the page was built with: sixteen hex digits.
 * @returns The cache. `get` resolves undefined when the version has no file for this key and rejects when its file is damaged; `put` rejects when the storage refuses the write (a quota error).
 */
export function createOpfsCache(
  directory: Readonly<DirectoryHandleLike>,
  shimKey: string,
): BundleCache {
  const key = ShimKey.parse(shimKey);
  const suffix = `-${key}.json`;

  return {
    async get(version) {
      const name = fileName(version, key);
      let text: string;
      try {
        const handle = await directory.getFileHandle(name);
        text = await (await handle.getFile()).text();
      } catch (error) {
        if (error instanceof Error && error.name === "NotFoundError") {
          return undefined;
        }
        throw error;
      }

      return Stored.parse(JSON.parse(text));
    },
    async put(version, value) {
      const handle = await directory.getFileHandle(fileName(version, key), { create: true });
      const writable = await handle.createWritable();
      await writable.write(JSON.stringify({ bundle: value.bundle, assets: value.assets }));
      await writable.close();
      const stale: string[] = [];
      for await (const name of directory.keys()) {
        if (name.endsWith(".json") && !name.endsWith(suffix)) {
          stale.push(name);
        }
      }
      await Promise.all(stale.map(async (name) => directory.removeEntry(name)));
    },
  };
}

/**
 * Opens the page's OPFS cache.
 * @param storage - `navigator.storage`.
 * @param shimKey - The key of the shims and bundler the page was built with, as `createOpfsCache` takes it.
 * @returns A cache in the `CACHE_DIRECTORY` of the origin's private file system.
 */
export async function openOpfsCache(
  storage: Readonly<{
    getDirectory: () => Promise<{
      getDirectoryHandle: (
        name: string,
        options: Readonly<{ create: boolean }>,
      ) => Promise<DirectoryHandleLike>;
    }>;
  }>,
  shimKey: string,
): Promise<BundleCache> {
  const root = await storage.getDirectory();

  return createOpfsCache(await root.getDirectoryHandle(CACHE_DIRECTORY, { create: true }), shimKey);
}
