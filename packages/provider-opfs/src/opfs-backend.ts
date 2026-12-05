/**
 * Origin Private File System handle wrappers, capability detection, operation-scoped locking, and byte-range blob I/O.
 *
 * Inside a Dedicated Worker where `FileSystemFileHandle.createSyncAccessHandle()` exists, reads, byte-range writes and truncations use `SyncAccessHandle` inside the operation lock and close immediately afterwards so exclusive OPFS file locks never starve other callers. On the main thread or browsers without `createSyncAccessHandle`, operations fall back to async `FileSystemFileHandle` (`getFile()` and `createWritable({ keepExistingData: true })`).
 */
import { providerError } from "providers-contract/errors.ts";

/** How blob operations currently access OPFS file handles. */
export type OpfsAccessMode = "sync-access" | "async";

/** Caller preference for choosing between `SyncAccessHandle` and async file handles. */
export type OpfsAccessPreference = "auto" | OpfsAccessMode;

/** Minimal `FileSystemSyncAccessHandle` interface available in Dedicated Workers. */
export interface OpfsSyncAccessHandle {
  getSize: () => number;
  read: (buffer: ArrayBufferView, options?: Readonly<{ at?: number }>) => number;
  write: (buffer: ArrayBufferView, options?: Readonly<{ at?: number }>) => number;
  truncate: (newSize: number) => void;
  flush: () => void;
  close: () => void;
}

/** Chunk input accepted by `FileSystemWritableFileStream.write`. */
export type OpfsWriteChunk =
  | Uint8Array<ArrayBuffer>
  | Readonly<{ type: "write"; position?: number; data: Uint8Array<ArrayBuffer> }>;

/** Minimal `FileSystemWritableFileStream` interface used by the async fallback. */
export interface OpfsWritableFileStream {
  write: (data: OpfsWriteChunk) => Promise<void>;
  truncate?: (size: number) => Promise<void>;
  close: () => Promise<void>;
}

/** Minimal `FileSystemFileHandle` subset needed by the OPFS backend. */
export interface OpfsFileHandle {
  readonly kind: "file";
  readonly name: string;
  getFile: () => Promise<Blob>;
  createWritable: (
    options?: Readonly<{ keepExistingData?: boolean }>,
  ) => Promise<OpfsWritableFileStream>;
  createSyncAccessHandle?: () => Promise<OpfsSyncAccessHandle>;
}

/** Minimal `FileSystemDirectoryHandle` subset needed by the OPFS backend. */
export interface OpfsDirectoryHandle {
  readonly kind: "directory";
  readonly name: string;
  getDirectoryHandle: (
    name: string,
    options?: Readonly<{ create?: boolean }>,
  ) => Promise<OpfsDirectoryHandle>;
  getFileHandle: (
    name: string,
    options?: Readonly<{ create?: boolean }>,
  ) => Promise<OpfsFileHandle>;
  removeEntry: (name: string, options?: Readonly<{ recursive?: boolean }>) => Promise<void>;
}

/** Minimal Web Locks subset. */
export interface OpfsLockManager {
  request: <T>(
    name: string,
    options: Readonly<{ mode?: "exclusive" | "shared" }>,
    callback: () => Promise<T>,
  ) => Promise<T>;
}

/** Minimal `navigator.storage` subset. */
export interface OpfsStorageManager {
  readonly getDirectory?: () => Promise<OpfsDirectoryHandle>;
  readonly estimate?: () => Promise<Readonly<{ quota?: number; usage?: number }>>;
}

/** Channel abstraction used to broadcast session mutations across tabs and workers. */
export interface OpfsBroadcastChannel {
  readonly postMessage: (message: unknown) => void;
  readonly addEventListener: (
    type: "message",
    listener: (event: Readonly<{ data?: unknown }>) => void,
  ) => void;
  readonly removeEventListener: (
    type: "message",
    listener: (event: Readonly<{ data?: unknown }>) => void,
  ) => void;
  readonly close: () => void;
}

/** Injected browser capabilities so unit tests can substitute fake OPFS handles, Web Locks and channels without modifying globals. */
export interface OpfsEnvironment {
  readonly root?: OpfsDirectoryHandle;
  readonly storage?: OpfsStorageManager;
  readonly locks?: OpfsLockManager;
  readonly broadcast?: (name: string) => OpfsBroadcastChannel;
  readonly preference?: OpfsAccessPreference;
}

/** Exclusive operation serializer for one session or registry key. */
export interface OpfsLock {
  readonly run: <T>(task: () => Promise<T>) => Promise<T>;
}

/** Byte store backed by files inside an OPFS directory handle. */
export interface OpfsBlobStore {
  readonly mode: () => OpfsAccessMode;
  readonly readAll: (name: string) => Promise<Uint8Array<ArrayBuffer> | undefined>;
  readonly writeAll: (name: string, data: Uint8Array) => Promise<void>;
  readonly readRange: (
    options: Readonly<{ name: string; position: number; length: number }>,
  ) => Promise<Uint8Array<ArrayBuffer>>;
  readonly writeRange: (
    options: Readonly<{ name: string; position: number; data: Uint8Array }>,
  ) => Promise<number>;
  readonly truncate: (options: Readonly<{ name: string; length: number }>) => Promise<void>;
  readonly copy: (options: Readonly<{ source: string; dest: string }>) => Promise<void>;
  readonly remove: (name: string) => Promise<void>;
  readonly estimateSpace: () => Promise<Readonly<{ quota?: number; usage?: number }> | undefined>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isDirectoryHandle(value: unknown): value is OpfsDirectoryHandle {
  return (
    isRecord(value) &&
    value["kind"] === "directory" &&
    typeof value["name"] === "string" &&
    typeof value["getDirectoryHandle"] === "function" &&
    typeof value["getFileHandle"] === "function" &&
    typeof value["removeEntry"] === "function"
  );
}

function isSyncAccessHandle(value: unknown): value is OpfsSyncAccessHandle {
  return (
    isRecord(value) &&
    typeof value["getSize"] === "function" &&
    typeof value["read"] === "function" &&
    typeof value["write"] === "function" &&
    typeof value["truncate"] === "function" &&
    typeof value["flush"] === "function" &&
    typeof value["close"] === "function"
  );
}

function errorNameOf(error: unknown): string | undefined {
  return isRecord(error) && typeof error["name"] === "string" ? error["name"] : undefined;
}

/** Whether `error` represents a missing OPFS entry. */
export function isNotFoundError(error: unknown): boolean {
  return errorNameOf(error) === "NotFoundError";
}

/** Copies `data` into a standalone `ArrayBuffer`-backed `Uint8Array` so Web APIs and workers never receive a shared buffer view. */
export function ownedBytes(data: Uint8Array): Uint8Array<ArrayBuffer> {
  const copy = new Uint8Array(data.byteLength);
  copy.set(data);

  return copy;
}

function navigatorRecord(): Record<string, unknown> | undefined {
  const nav: unknown = Reflect.get(globalThis, "navigator");

  return isRecord(nav) ? nav : undefined;
}

function defaultStorageManager(): OpfsStorageManager | undefined {
  const nav = navigatorRecord();
  if (nav === undefined) return undefined;
  const storage: unknown = nav["storage"];
  if (!isRecord(storage)) return undefined;
  const getDir: unknown = storage["getDirectory"];
  const estimate: unknown = storage["estimate"];

  return {
    ...(typeof getDir === "function"
      ? {
          getDirectory: async (): Promise<OpfsDirectoryHandle> => {
            const result: unknown = await Reflect.apply(getDir, storage, []);
            if (!isDirectoryHandle(result)) {
              throw providerError("EIO", "opfs", { path: "/" });
            }

            return result;
          },
        }
      : {}),
    ...(typeof estimate === "function"
      ? {
          estimate: async (): Promise<Readonly<{ quota?: number; usage?: number }>> => {
            const result: unknown = await Reflect.apply(estimate, storage, []);
            if (!isRecord(result)) return {};

            return {
              ...(typeof result["quota"] === "number" ? { quota: result["quota"] } : {}),
              ...(typeof result["usage"] === "number" ? { usage: result["usage"] } : {}),
            };
          },
        }
      : {}),
  };
}

function defaultLockManager(): OpfsLockManager | undefined {
  const nav = navigatorRecord();
  if (nav === undefined) return undefined;
  const locks: unknown = nav["locks"];
  if (!isRecord(locks) || typeof locks["request"] !== "function") return undefined;
  const requestFn = locks["request"];

  return {
    request: async <T>(
      name: string,
      options: Readonly<{ mode?: "exclusive" | "shared" }>,
      callback: () => Promise<T>,
    ): Promise<T> => {
      let box: readonly [T] | undefined;
      await Reflect.apply(requestFn, locks, [
        name,
        options,
        async () => {
          box = [await callback()];
        },
      ]);
      if (box === undefined) {
        throw providerError("EIO", "lock");
      }

      return box[0];
    },
  };
}

/** Opens the host's BroadcastChannel when available. */
export function openBroadcastChannel(
  name: string,
  environment?: Readonly<OpfsEnvironment>,
): OpfsBroadcastChannel | undefined {
  if (environment?.broadcast !== undefined) {
    return environment.broadcast(name);
  }
  const ctor: unknown = Reflect.get(globalThis, "BroadcastChannel");
  if (typeof ctor !== "function") return undefined;
  try {
    const channel: unknown = Reflect.construct(ctor, [name]);
    if (
      isRecord(channel) &&
      typeof channel["postMessage"] === "function" &&
      typeof channel["addEventListener"] === "function" &&
      typeof channel["removeEventListener"] === "function" &&
      typeof channel["close"] === "function"
    ) {
      const post = channel["postMessage"];
      const add = channel["addEventListener"];
      const remove = channel["removeEventListener"];
      const close = channel["close"];

      return {
        postMessage: (message) => {
          Reflect.apply(post, channel, [message]);
        },
        addEventListener: (type, listener) => {
          Reflect.apply(add, channel, [type, listener]);
        },
        removeEventListener: (type, listener) => {
          Reflect.apply(remove, channel, [type, listener]);
        },
        close: () => {
          Reflect.apply(close, channel, []);
        },
      };
    }
  } catch {
    return undefined;
  }

  return undefined;
}

/** Whether the Origin Private File System API appears present in the current runtime. */
export function hasOpfs(environment?: Readonly<OpfsEnvironment>): boolean {
  if (environment?.root !== undefined) return true;
  const storage = environment?.storage ?? defaultStorageManager();

  return typeof storage?.getDirectory === "function";
}

/** Probes whether OPFS can actually open its root directory in this origin and context. */
export async function supportsOpfs(environment?: Readonly<OpfsEnvironment>): Promise<boolean> {
  if (environment?.root !== undefined) return true;
  const storage = environment?.storage ?? defaultStorageManager();
  if (typeof storage?.getDirectory !== "function") return false;
  try {
    await storage.getDirectory();

    return true;
  } catch {
    return false;
  }
}

/** Whether synchronous `FileSystemSyncAccessHandle` access appears available (explicitly on `fileHandle`, or globally in a Dedicated Worker). */
export function supportsSyncAccessHandle(fileHandle?: unknown): boolean {
  if (fileHandle !== undefined) {
    return isRecord(fileHandle) && typeof fileHandle["createSyncAccessHandle"] === "function";
  }
  const ctor: unknown = Reflect.get(globalThis, "FileSystemFileHandle");
  if (typeof ctor === "function" && isRecord(ctor.prototype)) {
    if (typeof ctor.prototype["createSyncAccessHandle"] === "function") return true;
  }
  const syncCtor: unknown = Reflect.get(globalThis, "FileSystemSyncAccessHandle");

  return typeof syncCtor === "function" && typeof Reflect.get(globalThis, "window") === "undefined";
}

/** Resolves the OPFS root directory handle from `environment` or `navigator.storage`. */
export async function getOpfsRoot(
  environment?: Readonly<OpfsEnvironment>,
): Promise<OpfsDirectoryHandle> {
  if (environment?.root !== undefined) return environment.root;
  const storage = environment?.storage ?? defaultStorageManager();
  if (typeof storage?.getDirectory !== "function") {
    throw providerError("ENOSYS", "opfs");
  }

  return storage.getDirectory();
}

/** Creates a directory hierarchy under `root` and returns the deepest directory handle. */
export async function ensureDirectory(
  root: Readonly<OpfsDirectoryHandle>,
  segments: readonly string[],
): Promise<OpfsDirectoryHandle> {
  const [head, ...tail] = segments;
  if (head === undefined) return root;
  const next = await root.getDirectoryHandle(head, { create: true });

  return ensureDirectory(next, tail);
}

/** Walks an existing directory chain under `root`, returning `undefined` when any segment is absent. */
export async function findDirectory(
  root: Readonly<OpfsDirectoryHandle>,
  segments: readonly string[],
): Promise<OpfsDirectoryHandle | undefined> {
  const [head, ...tail] = segments;
  if (head === undefined) return root;
  try {
    const next = await root.getDirectoryHandle(head, { create: false });

    return await findDirectory(next, tail);
  } catch (error) {
    if (isNotFoundError(error)) return undefined;
    throw error;
  }
}

/** Creates an operation-scoped lock chaining an in-process queue with `navigator.locks` when present. */
export function createSessionLock(
  lockName: string,
  environment?: Readonly<OpfsEnvironment>,
): OpfsLock {
  const locks = environment?.locks ?? defaultLockManager();
  let queue: Promise<void> = Promise.resolve();

  return {
    run: async <T>(task: () => Promise<T>): Promise<T> => {
      const execute = async (): Promise<T> =>
        locks === undefined ? task() : locks.request(lockName, { mode: "exclusive" }, task);
      const next = queue.then(execute, execute);
      queue = next.then(
        () => undefined,
        () => undefined,
      );

      return next;
    },
  };
}

async function openSyncHandle(
  handle: Readonly<OpfsFileHandle>,
): Promise<OpfsSyncAccessHandle | undefined> {
  const fn: unknown = Reflect.get(handle, "createSyncAccessHandle");
  if (typeof fn !== "function") return undefined;
  const opened: unknown = await Reflect.apply(fn, handle, []);
  if (!isSyncAccessHandle(opened)) return undefined;

  return opened;
}

/** Creates a byte-range blob store backed by `dir`, automatically using `SyncAccessHandle` where supported and falling back to async file handles otherwise. */
export function createOpfsBlobStore(
  dir: Readonly<OpfsDirectoryHandle>,
  options: Readonly<{ preference?: OpfsAccessPreference; environment?: OpfsEnvironment }> = {},
): OpfsBlobStore {
  const preference = options.preference ?? options.environment?.preference ?? "auto";
  const storage = options.environment?.storage ?? defaultStorageManager();
  let detectedMode: OpfsAccessMode | undefined =
    preference === "async" ? "async" : preference === "sync-access" ? "sync-access" : undefined;

  const setDetectedMode = (mode: OpfsAccessMode): void => {
    detectedMode = mode;
  };

  const tryOpenSync = async (
    handle: Readonly<OpfsFileHandle>,
  ): Promise<OpfsSyncAccessHandle | undefined> => {
    if (detectedMode === "async") return undefined;
    try {
      const sync = await openSyncHandle(handle);
      if (sync !== undefined) {
        setDetectedMode("sync-access");

        return sync;
      }
    } catch (error) {
      if (preference === "sync-access") throw error;
    }
    if (preference === "sync-access") {
      throw providerError("ENOSYS", "createSyncAccessHandle");
    }
    setDetectedMode("async");

    return undefined;
  };

  const withSyncOrAsync = async <T>(
    handle: Readonly<OpfsFileHandle>,
    syncRun: (sync: Readonly<OpfsSyncAccessHandle>) => T,
    asyncRun: () => Promise<T>,
  ): Promise<T> => {
    const sync = await tryOpenSync(handle);
    if (sync !== undefined) {
      try {
        return syncRun(sync);
      } finally {
        sync.close();
      }
    }

    return asyncRun();
  };

  const getFileOrUndefined = async (name: string): Promise<OpfsFileHandle | undefined> => {
    try {
      return await dir.getFileHandle(name, { create: false });
    } catch (error) {
      if (isNotFoundError(error)) return undefined;
      throw error;
    }
  };

  const store: OpfsBlobStore = {
    mode: () => detectedMode ?? (preference === "sync-access" ? "sync-access" : "async"),

    readAll: async (name) => {
      const handle = await getFileOrUndefined(name);
      if (handle === undefined) return undefined;

      return withSyncOrAsync(
        handle,
        (sync) => {
          const size = sync.getSize();
          if (size === 0) return new Uint8Array(0);
          const buffer = new Uint8Array(size);
          const read = sync.read(buffer, { at: 0 });

          return read === size ? buffer : buffer.subarray(0, read);
        },
        async () => {
          const file = await handle.getFile();

          return new Uint8Array(await file.arrayBuffer());
        },
      );
    },

    writeAll: async (name, data) => {
      const handle = await dir.getFileHandle(name, { create: true });
      const payload = ownedBytes(data);
      await withSyncOrAsync(
        handle,
        (sync) => {
          sync.truncate(0);
          if (payload.byteLength > 0) {
            sync.write(payload, { at: 0 });
          }
          sync.flush();
        },
        async () => {
          const writable = await handle.createWritable({ keepExistingData: false });
          if (payload.byteLength > 0) {
            await writable.write(payload);
          }
          await writable.close();
        },
      );
    },

    readRange: async ({ name, position, length }) => {
      if (length <= 0) return new Uint8Array(0);
      const handle = await getFileOrUndefined(name);
      if (handle === undefined) return new Uint8Array(0);

      return withSyncOrAsync(
        handle,
        (sync) => {
          const size = sync.getSize();
          if (position >= size) return new Uint8Array(0);
          const available = Math.min(length, size - position);
          const buffer = new Uint8Array(available);
          const read = sync.read(buffer, { at: position });

          return read === available ? buffer : buffer.subarray(0, read);
        },
        async () => {
          const file = await handle.getFile();
          if (position >= file.size) return new Uint8Array(0);
          const end = Math.min(file.size, position + length);

          return new Uint8Array(await file.slice(position, end).arrayBuffer());
        },
      );
    },

    writeRange: async ({ name, position, data }) => {
      const handle = await dir.getFileHandle(name, { create: true });
      const payload = ownedBytes(data);

      return withSyncOrAsync(
        handle,
        (sync) => {
          const currentSize = sync.getSize();
          if (position > currentSize) {
            sync.truncate(position);
          }
          if (payload.byteLength > 0) {
            sync.write(payload, { at: position });
          }
          sync.flush();

          return payload.byteLength;
        },
        async () => {
          const existing = await handle.getFile();
          const currentSize = existing.size;
          const writable = await handle.createWritable({ keepExistingData: true });
          if (position > currentSize) {
            await writable.write({
              type: "write",
              position: currentSize,
              data: new Uint8Array(position - currentSize),
            });
          }
          if (payload.byteLength > 0) {
            await writable.write({ type: "write", position, data: payload });
          }
          await writable.close();

          return payload.byteLength;
        },
      );
    },

    truncate: async ({ name, length }) => {
      const handle = await dir.getFileHandle(name, { create: true });
      await withSyncOrAsync(
        handle,
        (sync) => {
          sync.truncate(length);
          sync.flush();
        },
        async () => {
          const existing = await handle.getFile();
          const writable = await handle.createWritable({ keepExistingData: true });
          if (typeof writable.truncate === "function") {
            await writable.truncate(length);
          } else {
            const current = new Uint8Array(await existing.arrayBuffer());
            const resized = new Uint8Array(length);
            resized.set(current.subarray(0, length));
            await writable.write(resized);
          }
          await writable.close();
        },
      );
    },

    copy: async ({ source, dest }) => {
      const bytes = (await store.readAll(source)) ?? new Uint8Array(0);
      await store.writeAll(dest, bytes);
    },

    remove: async (name) => {
      try {
        await dir.removeEntry(name, { recursive: false });
      } catch (error) {
        if (!isNotFoundError(error)) throw error;
      }
    },

    estimateSpace: async () => (storage?.estimate === undefined ? undefined : storage.estimate()),
  };

  return store;
}
