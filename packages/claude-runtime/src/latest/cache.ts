/**
 * Caches built bundles (keyed by version and shim hash) and verified downloaded executables (keyed by platform package, version, and integrity) in OPFS or memory.
 */
import { z } from "zod";
import type { Release } from "./registry.ts";

/** A built bundle, as cached. */
export interface CachedBundle {
  /** The bundle: one ES module. */
  readonly bundle: string;
  /** Bun's embedded text assets, keyed by their `/$bunfs/` id. */
  readonly assets: Readonly<Record<string, string>>;
  /** Optional base64-encoded embedded binary assets (such as `.zst`), keyed by `/$bunfs/` id. */
  readonly binaryAssets?: Readonly<Record<string, string>>;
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

/** Subset of a file handle's `getFile()` payload read when measuring cached OPFS entries. */
export interface CacheInspectFileLike {
  readonly size?: number;
  readonly arrayBuffer?: () => Promise<ArrayBuffer>;
  readonly text?: () => Promise<string>;
}

/** Subset of `FileSystemFileHandle` used to inspect OPFS cache entries. */
export interface CacheInspectFileHandleLike {
  getFile: () => Promise<CacheInspectFileLike>;
}

/** Subset of `FileSystemDirectoryHandle` used to inspect or clear one OPFS cache directory. */
export interface CacheDirectoryHandleLike {
  keys: () => AsyncIterable<string>;
  removeEntry: (name: string) => Promise<void>;
  getFileHandle: (
    name: string,
    options?: { create?: boolean },
  ) => Promise<CacheInspectFileHandleLike>;
}

/** Subset of the OPFS root directory handle used to open cache subdirectories. */
export interface RootDirectoryHandleLike {
  getDirectoryHandle: (
    name: string,
    options: Readonly<{ create: boolean }>,
  ) => Promise<CacheDirectoryHandleLike>;
}

/** Subset of `navigator.storage` accepted by {@link inspectOpfsCaches} and {@link clearOpfsCaches}. */
export interface StorageLike {
  getDirectory: () => Promise<RootDirectoryHandleLike>;
}

/** Byte and entry counts across the OPFS download and bundle caches. */
export interface OpfsCacheSummary {
  readonly downloadCount: number;
  readonly downloadBytes: number;
  readonly bundleCount: number;
  readonly bundleBytes: number;
  readonly totalBytes: number;
}

/** A version string that cannot name anything outside the cache directory. */
const Version = z.string().regex(/^[\w.+-]+$/, "not a version string");

/** The key of one build of the shims and the bundler: sixteen hex digits, so it cannot name a path. */
const ShimKey = z.string().regex(/^[0-9a-f]{16}$/, "not a shim key");

const Stored = z.object({
  bundle: z.string(),
  assets: z.record(z.string(), z.string()),
  binaryAssets: z.record(z.string(), z.string()).optional(),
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

      const parsed = Stored.parse(JSON.parse(text));

      return {
        bundle: parsed.bundle,
        assets: parsed.assets,
        ...(parsed.binaryAssets === undefined ? {} : { binaryAssets: parsed.binaryAssets }),
      };
    },
    async put(version, value) {
      const handle = await directory.getFileHandle(fileName(version, key), { create: true });
      const writable = await handle.createWritable();
      await writable.write(
        JSON.stringify({
          bundle: value.bundle,
          assets: value.assets,
          ...(value.binaryAssets === undefined ? {} : { binaryAssets: value.binaryAssets }),
        }),
      );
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

/** A cache of downloaded, integrity-verified Claude Code executables before patching/bundling. */
export interface DownloadCache {
  /** Returns the cached executable bytes for `key`, or undefined when absent. */
  get: (key: string) => Promise<Uint8Array | undefined>;
  /** Stores the verified executable bytes under `key`, pruning older entries past the retention limit. */
  put: (key: string, bytes: Uint8Array) => Promise<void>;
}

/** The subset of a file handle's writer that the binary OPFS download cache uses. */
export interface BinaryWritableLike {
  write: (data: Uint8Array<ArrayBuffer> | string) => Promise<void>;
  close: () => Promise<void>;
}

/** The subset of `FileSystemFileHandle` that the binary OPFS download cache uses. */
export interface BinaryFileHandleLike {
  getFile: () => Promise<{ arrayBuffer: () => Promise<ArrayBuffer>; text: () => Promise<string> }>;
  createWritable: () => Promise<BinaryWritableLike>;
}

/** The subset of `FileSystemDirectoryHandle` that the binary OPFS download cache uses. */
export interface BinaryDirectoryHandleLike {
  keys: () => AsyncIterable<string>;
  removeEntry: (name: string) => Promise<void>;
  getFileHandle: (name: string, options?: { create?: boolean }) => Promise<BinaryFileHandleLike>;
}

/** The directory under the origin's private file system that holds cached raw executables before patching. */
export const DOWNLOAD_CACHE_DIRECTORY = "claude-code-downloads";

/** Default number of recent verified downloads retained in OPFS so storage stays bounded. */
export const DEFAULT_MAX_CACHED_DOWNLOADS = 2;

/** Default total size cap in bytes for cached pre-patching executables in OPFS; the newest entry is always kept. */
export const DEFAULT_MAX_CACHED_DOWNLOAD_BYTES = 500_000_000;

/** Retention options for a binary download cache. */
export interface DownloadCacheLimits {
  /** Maximum number of recent binaries retained; defaults to `DEFAULT_MAX_CACHED_DOWNLOADS`. */
  readonly maxEntries?: number;
  /** Maximum total bytes retained before older entries are pruned (newest entry always kept); defaults to `DEFAULT_MAX_CACHED_DOWNLOAD_BYTES`. */
  readonly maxBytes?: number;
}

const DOWNLOAD_INDEX_FILE = "index.json";
const DOWNLOAD_EXTENSION = ".bin";
const MAX_INTEGRITY_TAG_LENGTH = 32;
const DownloadKey = z
  .string()
  .min(1)
  .regex(/^[A-Za-z0-9._-]+$/, "not a download cache key")
  .refine((value) => !value.includes(".."), "path traversal not allowed");
const DownloadIndexEntrySchema = z.object({
  key: DownloadKey,
  size: z.number().int().nonnegative(),
});
type DownloadIndexEntry = z.output<typeof DownloadIndexEntrySchema>;
const DownloadIndexSchema = z.array(DownloadIndexEntrySchema);

/** Selects which download entries stay cached (newest first, always keeping the newest 1 when `maxEntries > 0`). */
function retainDownloadEntries(
  entries: readonly DownloadIndexEntry[],
  limits: Readonly<DownloadCacheLimits> = {},
): { kept: DownloadIndexEntry[]; evicted: DownloadIndexEntry[] } {
  const maxEntries = Math.max(0, limits.maxEntries ?? DEFAULT_MAX_CACHED_DOWNLOADS);
  const maxBytes = Math.max(0, limits.maxBytes ?? DEFAULT_MAX_CACHED_DOWNLOAD_BYTES);
  if (maxEntries === 0 || entries.length === 0) {
    return { kept: [], evicted: [...entries] };
  }
  const kept: DownloadIndexEntry[] = [];
  const evicted: DownloadIndexEntry[] = [];
  let totalBytes = 0;
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    if (entry === undefined) continue;
    const isNewest = kept.length === 0;
    const withinLimits = kept.length < maxEntries && totalBytes + entry.size <= maxBytes;
    if (isNewest || withinLimits) {
      kept.unshift(entry);
      totalBytes += entry.size;
    } else {
      evicted.unshift(entry);
    }
  }

  return { kept, evicted };
}

/** Builds a safe, collision-resistant cache key for a downloaded release executable. */
export function downloadCacheKey(
  release: Readonly<Pick<Release, "version" | "platformPackage" | "integrity">>,
): string {
  const pkg = release.platformPackage.replace(/[^A-Za-z0-9._-]+/gu, "-").replace(/^-+|-+$/gu, "");
  const ver = Version.parse(release.version);
  const integrityTag =
    release.integrity === undefined
      ? "unverified"
      : release.integrity
          .replace(/[^A-Za-z0-9_-]+/gu, "-")
          .replace(/^-+|-+$/gu, "")
          .slice(0, MAX_INTEGRITY_TAG_LENGTH) || "unverified";

  return DownloadKey.parse(`${pkg}-${ver}-${integrityTag}`);
}

/** An in-memory download cache retaining up to `limits.maxEntries` and `limits.maxBytes` (newest entry always kept). */
export function createMemoryDownloadCache(
  limits: Readonly<DownloadCacheLimits> | number = {},
): DownloadCache {
  const resolved: Readonly<DownloadCacheLimits> =
    typeof limits === "number" ? { maxEntries: limits } : limits;
  const entries = new Map<string, Uint8Array>();

  return {
    get: async (key) => {
      const parsed = DownloadKey.parse(key);
      const found = entries.get(parsed);

      return Promise.resolve(found === undefined ? undefined : new Uint8Array(found));
    },
    put: async (key, bytes) => {
      const parsed = DownloadKey.parse(key);
      entries.delete(parsed);
      entries.set(parsed, new Uint8Array(bytes));
      const list = [...entries.entries()].map(([entryKey, data]) => ({
        key: entryKey,
        size: data.byteLength,
      }));
      const { evicted } = retainDownloadEntries(list, resolved);
      for (const old of evicted) {
        entries.delete(old.key);
      }

      return Promise.resolve();
    },
  };
}

/** Reads the download cache recency index from OPFS, returning empty when missing or corrupt. */
async function readDownloadIndex(
  directory: Readonly<BinaryDirectoryHandleLike>,
): Promise<DownloadIndexEntry[]> {
  try {
    const handle = await directory.getFileHandle(DOWNLOAD_INDEX_FILE);
    const text = await (await handle.getFile()).text();

    return DownloadIndexSchema.parse(JSON.parse(text));
  } catch {
    return [];
  }
}

/** Whether `error` is an OPFS missing-entry error (`NotFoundError`). */
function isNotFoundError(error: unknown): boolean {
  return (
    (error instanceof Error && error.name === "NotFoundError") ||
    (typeof error === "object" && error !== null && Reflect.get(error, "name") === "NotFoundError")
  );
}

/** Removes an OPFS file, ignoring a missing entry when it was already deleted. */
async function removeIfPresent(
  directory: Readonly<Pick<CacheDirectoryHandleLike, "removeEntry">>,
  name: string,
): Promise<void> {
  try {
    await directory.removeEntry(name);
  } catch (error) {
    if (isNotFoundError(error)) return;
    throw error;
  }
}

/**
 * A download cache stored in an OPFS directory as raw `<key>.bin` executables with recency tracking in `index.json`.
 * Entries are keyed independently of the shim build hash so app or shim updates do not re-download the binary.
 */
export function createOpfsDownloadCache(
  directory: Readonly<BinaryDirectoryHandleLike>,
  limits: Readonly<DownloadCacheLimits> | number = {},
): DownloadCache {
  const resolved: Readonly<DownloadCacheLimits> =
    typeof limits === "number" ? { maxEntries: limits } : limits;

  return {
    async get(key) {
      const parsed = DownloadKey.parse(key);
      try {
        const handle = await directory.getFileHandle(`${parsed}${DOWNLOAD_EXTENSION}`);
        const buffer = await (await handle.getFile()).arrayBuffer();

        return new Uint8Array(buffer);
      } catch (error) {
        if (error instanceof Error && error.name === "NotFoundError") {
          return undefined;
        }
        throw error;
      }
    },
    async put(key, bytes) {
      const parsed = DownloadKey.parse(key);
      const handle = await directory.getFileHandle(`${parsed}${DOWNLOAD_EXTENSION}`, {
        create: true,
      });
      const writable = await handle.createWritable();
      await writable.write(new Uint8Array(bytes));
      await writable.close();

      const prior = await readDownloadIndex(directory);
      const updated = [
        ...prior.filter((item) => item.key !== parsed),
        { key: parsed, size: bytes.byteLength },
      ];
      const { kept, evicted } = retainDownloadEntries(updated, resolved);

      const indexHandle = await directory.getFileHandle(DOWNLOAD_INDEX_FILE, { create: true });
      const indexWritable = await indexHandle.createWritable();
      await indexWritable.write(JSON.stringify(kept));
      await indexWritable.close();

      const keptFiles = new Set(kept.map((item) => `${item.key}${DOWNLOAD_EXTENSION}`));
      const staleFiles = new Set(evicted.map((item) => `${item.key}${DOWNLOAD_EXTENSION}`));
      for await (const existing of directory.keys()) {
        if (existing.endsWith(DOWNLOAD_EXTENSION) && !keptFiles.has(existing)) {
          staleFiles.add(existing);
        }
      }
      await Promise.all([...staleFiles].map(async (name) => removeIfPresent(directory, name)));
    },
  };
}

/** Opens the page's OPFS download cache under `DOWNLOAD_CACHE_DIRECTORY`. */
export async function openOpfsDownloadCache(
  storage: Readonly<{
    getDirectory: () => Promise<{
      getDirectoryHandle: (
        name: string,
        options: Readonly<{ create: boolean }>,
      ) => Promise<BinaryDirectoryHandleLike>;
    }>;
  }>,
  limits: Readonly<DownloadCacheLimits> | number = {},
): Promise<DownloadCache> {
  const root = await storage.getDirectory();

  return createOpfsDownloadCache(
    await root.getDirectoryHandle(DOWNLOAD_CACHE_DIRECTORY, { create: true }),
    limits,
  );
}

/** Opens an existing OPFS cache subdirectory without creating it, returning `undefined` when absent. */
async function openExistingDirectory(
  root: Readonly<RootDirectoryHandleLike>,
  directoryName: string,
): Promise<CacheDirectoryHandleLike | undefined> {
  try {
    return await root.getDirectoryHandle(directoryName, { create: false });
  } catch (error) {
    if (isNotFoundError(error)) return undefined;
    throw error;
  }
}

/** Measures the byte length of one OPFS file entry, returning `null` if it disappeared concurrently. */
async function readEntrySize(
  directory: Readonly<CacheDirectoryHandleLike>,
  name: string,
): Promise<number | null> {
  let handle: CacheInspectFileHandleLike;
  try {
    handle = await directory.getFileHandle(name);
  } catch (error) {
    if (isNotFoundError(error)) return null;
    throw error;
  }
  const file = await handle.getFile();
  if (typeof file.size === "number") return file.size;
  if (typeof file.arrayBuffer === "function") {
    return (await file.arrayBuffer()).byteLength;
  }
  if (typeof file.text === "function") {
    return new TextEncoder().encode(await file.text()).byteLength;
  }

  return 0;
}

/** Counts and totals entries inside one OPFS cache subdirectory matching `includeEntry`. */
async function inspectCacheDirectory(
  root: Readonly<RootDirectoryHandleLike>,
  directoryName: string,
  includeEntry: (name: string) => boolean,
): Promise<{ readonly count: number; readonly bytes: number }> {
  const directory = await openExistingDirectory(root, directoryName);
  if (directory === undefined) return { count: 0, bytes: 0 };
  const sizes: number[] = [];
  for await (const name of directory.keys()) {
    if (!includeEntry(name)) continue;
    const size = await readEntrySize(directory, name);
    if (size !== null) sizes.push(size);
  }

  return {
    count: sizes.length,
    bytes: sizes.reduce((sum, size) => sum + size, 0),
  };
}

/** Removes every entry inside one OPFS cache subdirectory when that directory exists. */
async function clearCacheDirectory(
  root: Readonly<RootDirectoryHandleLike>,
  directoryName: string,
): Promise<void> {
  const directory = await openExistingDirectory(root, directoryName);
  if (directory === undefined) return;
  const names: string[] = [];
  for await (const name of directory.keys()) {
    names.push(name);
  }
  await Promise.all(names.map(async (name) => removeIfPresent(directory, name)));
}

/** Reports entry counts and byte sizes held in the OPFS download and bundle caches without creating missing directories or touching other OPFS folders. */
export async function inspectOpfsCaches(storage: Readonly<StorageLike>): Promise<OpfsCacheSummary> {
  const root = await storage.getDirectory();
  const [downloads, bundles] = await Promise.all([
    inspectCacheDirectory(root, DOWNLOAD_CACHE_DIRECTORY, (name) => name !== DOWNLOAD_INDEX_FILE),
    inspectCacheDirectory(root, CACHE_DIRECTORY, () => true),
  ]);

  return {
    downloadCount: downloads.count,
    downloadBytes: downloads.bytes,
    bundleCount: bundles.count,
    bundleBytes: bundles.bytes,
    totalBytes: downloads.bytes + bundles.bytes,
  };
}

/** Removes all cached downloaded executables and built bundles from OPFS while leaving unrelated OPFS directories (such as sessions) untouched. */
export async function clearOpfsCaches(storage: Readonly<StorageLike>): Promise<void> {
  const root = await storage.getDirectory();
  await Promise.all([
    clearCacheDirectory(root, DOWNLOAD_CACHE_DIRECTORY),
    clearCacheDirectory(root, CACHE_DIRECTORY),
  ]);
}
