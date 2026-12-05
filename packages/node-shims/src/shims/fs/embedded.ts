/**
 * Read-only resolution of embedded `/$bunfs/` files and binaries exposed on `globalThis.__ASSETS` and `globalThis.__BINARY_ASSETS` so `node:fs` and `Bun.file` read embedded resources without hitting the session file system.
 */
import { Buffer } from "buffer";
import type { StatData } from "providers-contract/operations.ts";
import { OWNER_ID, S_IFDIR, S_IFREG } from "./node-api.ts";

declare global {
  /** Bun's embedded text assets keyed by their `/$bunfs/` path. */
  var __ASSETS: unknown;
  /** Base64-encoded embedded binary assets (such as `.zst` resources) keyed by their `/$bunfs/` path. */
  var __BINARY_ASSETS: unknown;
}

export const BUNFS_ROOT = "/$bunfs";
export const BUNFS_PREFIX = "/$bunfs/";

const READ_ONLY_FILE_MODE = 0o444;
const READ_ONLY_DIR_MODE = 0o555;
const EMBEDDED_INO = 1;
const EMBEDDED_NLINK = 1;
const ZERO_SIZE = 0;
const EPOCH_MS = 0;

const decodedCache = new WeakMap<object, Map<string, Uint8Array>>();

/** Narrows an unknown global to a non-array object suitable for `Object.hasOwn` and `Reflect.get`. */
function isAssetObject(value: unknown): value is object {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Whether any own string entry in `record` lives under `dirPrefix`. */
function hasChildInRecord(record: object | undefined, dirPrefix: string): boolean {
  if (record === undefined) return false;
  for (const key of Object.keys(record)) {
    if (key.startsWith(dirPrefix) && typeof Reflect.get(record, key) === "string") return true;
  }

  return false;
}

/**
 * Reads an embedded `/$bunfs/` file from `globalThis.__ASSETS` (UTF-8 text) or `globalThis.__BINARY_ASSETS` (base64 bytes).
 */
export function readEmbeddedFile(filePath: string): Uint8Array | undefined {
  if (!filePath.startsWith(BUNFS_PREFIX)) return undefined;

  if (isAssetObject(globalThis.__ASSETS) && Object.hasOwn(globalThis.__ASSETS, filePath)) {
    const text: unknown = Reflect.get(globalThis.__ASSETS, filePath);
    if (typeof text === "string") return Buffer.from(text, "utf8");
  }

  if (
    isAssetObject(globalThis.__BINARY_ASSETS) &&
    Object.hasOwn(globalThis.__BINARY_ASSETS, filePath)
  ) {
    const container = globalThis.__BINARY_ASSETS;
    const encoded: unknown = Reflect.get(container, filePath);
    if (typeof encoded === "string") {
      let byPath = decodedCache.get(container);
      if (byPath === undefined) {
        byPath = new Map<string, Uint8Array>();
        decodedCache.set(container, byPath);
      }
      let decoded = byPath.get(filePath);
      if (decoded === undefined) {
        decoded = Buffer.from(encoded, "base64");
        byPath.set(filePath, decoded);
      }

      return decoded;
    }
  }

  return undefined;
}

/**
 * Synthesises read-only POSIX stat metadata for an embedded `/$bunfs/` file or parent directory.
 */
export function statEmbeddedPath(filePath: string): StatData | undefined {
  if (filePath !== BUNFS_ROOT && !filePath.startsWith(BUNFS_PREFIX)) return undefined;

  const fileBytes = readEmbeddedFile(filePath);
  if (fileBytes !== undefined) {
    return {
      type: "file",
      mode: S_IFREG | READ_ONLY_FILE_MODE,
      size: fileBytes.byteLength,
      uid: OWNER_ID,
      gid: OWNER_ID,
      ino: EMBEDDED_INO,
      nlink: EMBEDDED_NLINK,
      atimeMs: EPOCH_MS,
      mtimeMs: EPOCH_MS,
      ctimeMs: EPOCH_MS,
      birthtimeMs: EPOCH_MS,
    };
  }

  const dirPrefix = filePath.endsWith("/") ? filePath : `${filePath}/`;
  const textAssets = isAssetObject(globalThis.__ASSETS) ? globalThis.__ASSETS : undefined;
  const binaryAssets = isAssetObject(globalThis.__BINARY_ASSETS)
    ? globalThis.__BINARY_ASSETS
    : undefined;
  if (hasChildInRecord(textAssets, dirPrefix) || hasChildInRecord(binaryAssets, dirPrefix)) {
    return {
      type: "directory",
      mode: S_IFDIR | READ_ONLY_DIR_MODE,
      size: ZERO_SIZE,
      uid: OWNER_ID,
      gid: OWNER_ID,
      ino: EMBEDDED_INO,
      nlink: EMBEDDED_NLINK,
      atimeMs: EPOCH_MS,
      mtimeMs: EPOCH_MS,
      ctimeMs: EPOCH_MS,
      birthtimeMs: EPOCH_MS,
    };
  }

  return undefined;
}
