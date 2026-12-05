/**
 * In-memory fake OPFS directory hierarchy, exclusive `SyncAccessHandle` simulation, async writable fallback, Web Locks, and BroadcastChannel hub for testing `provider-opfs`.
 */
import type {
  OpfsBroadcastChannel,
  OpfsDirectoryHandle,
  OpfsEnvironment,
  OpfsFileHandle,
  OpfsLockManager,
  OpfsSyncAccessHandle,
  OpfsWritableFileStream,
  OpfsWriteChunk,
} from "../opfs-backend.ts";

const KIB = 1024;
const DEFAULT_QUOTA_BYTES = KIB * KIB * KIB;

interface FakeDirNode {
  readonly kind: "directory";
  readonly entries: Map<string, FakeDirNode | FakeFileNode>;
}

class FakeFileNode {
  readonly kind = "file" as const;

  data: Uint8Array<ArrayBuffer> = new Uint8Array(0);

  syncLocked = false;

  setData(next: Uint8Array<ArrayBuffer>): void {
    this.data = next;
  }

  setLocked(locked: boolean): void {
    this.syncLocked = locked;
  }
}

/** Options configuring a fake OPFS instance. */
export interface FakeOpfsOptions {
  readonly syncAccess?: boolean;
  readonly quota?: number;
}

/** Test-observable OPFS environment recording lock and handle usage. */
export interface FakeOpfsCluster {
  readonly environment: (overrides?: Readonly<{ syncAccess?: boolean }>) => OpfsEnvironment;
  readonly stats: () => Readonly<{
    activeLocks: number;
    maxConcurrentLocks: number;
    lockAcquisitions: number;
    openSyncHandles: number;
    syncHandleOpens: number;
    writableOpens: number;
  }>;
  readonly fileCount: () => number;
}

function domError(name: string, message: string): Error {
  const err = new Error(message);
  err.name = name;

  return err;
}

function writeSlice(
  current: Uint8Array,
  position: number,
  payload: Uint8Array,
): Uint8Array<ArrayBuffer> {
  const next = new Uint8Array(Math.max(current.byteLength, position + payload.byteLength));
  next.set(current);
  next.set(payload, position);

  return next;
}

function truncateBytes(current: Uint8Array, size: number): Uint8Array<ArrayBuffer> {
  const next = new Uint8Array(size);
  next.set(current.subarray(0, size));

  return next;
}

/** Creates an isolated fake OPFS cluster that multiple `openSession` callers and worker endpoints can share. */
export function createFakeOpfsCluster(options: Readonly<FakeOpfsOptions> = {}): FakeOpfsCluster {
  const rootNode: FakeDirNode = { kind: "directory", entries: new Map() };
  const channels = new Map<string, Set<(event: Readonly<{ data?: unknown }>) => void>>();
  const lockQueues = new Map<string, Promise<void>>();

  let activeLocks = 0;
  let maxConcurrentLocks = 0;
  let lockAcquisitions = 0;
  let openSyncHandles = 0;
  let syncHandleOpens = 0;
  let writableOpens = 0;

  const lockManager: OpfsLockManager = {
    request: async <T>(
      name: string,
      _opts: Readonly<{ mode?: "exclusive" | "shared" }>,
      callback: () => Promise<T>,
    ): Promise<T> => {
      const previous = lockQueues.get(name) ?? Promise.resolve();
      const run = previous.then(async () => {
        lockAcquisitions += 1;
        activeLocks += 1;
        maxConcurrentLocks = Math.max(maxConcurrentLocks, activeLocks);
        try {
          return await callback();
        } finally {
          activeLocks -= 1;
        }
      });
      lockQueues.set(
        name,
        run.then(
          () => undefined,
          () => undefined,
        ),
      );

      return run;
    },
  };

  const broadcast = (name: string): OpfsBroadcastChannel => {
    let listeners = channels.get(name);
    if (listeners === undefined) {
      listeners = new Set();
      channels.set(name, listeners);
    }
    const own = new Set<(event: Readonly<{ data?: unknown }>) => void>();

    return {
      postMessage: (message) => {
        for (const listener of [...(channels.get(name) ?? [])]) {
          if (!own.has(listener)) {
            queueMicrotask(() => {
              listener({ data: structuredClone(message) });
            });
          }
        }
      },
      addEventListener: (_type, listener) => {
        own.add(listener);
        channels.get(name)?.add(listener);
      },
      removeEventListener: (_type, listener) => {
        own.delete(listener);
        channels.get(name)?.delete(listener);
      },
      close: () => {
        for (const listener of own) {
          channels.get(name)?.delete(listener);
        }
        own.clear();
      },
    };
  };

  const makeFileHandle = (
    name: string,
    node: FakeFileNode,
    allowSync: boolean,
  ): OpfsFileHandle => ({
    kind: "file",
    name,
    getFile: async () => {
      await Promise.resolve();

      return new Blob([new Uint8Array(node.data)]);
    },
    createWritable: async (opts) => {
      await Promise.resolve();
      if (node.syncLocked) {
        throw domError("NoModificationAllowedError", "file locked by SyncAccessHandle");
      }
      writableOpens += 1;
      let staging = opts?.keepExistingData === true ? new Uint8Array(node.data) : new Uint8Array(0);
      let closed = false;

      const writable: OpfsWritableFileStream = {
        write: async (chunk: OpfsWriteChunk) => {
          await Promise.resolve();
          if (closed) throw domError("InvalidStateError", "stream is closed");
          if (chunk instanceof Uint8Array) {
            staging = writeSlice(staging, 0, chunk);

            return;
          }
          staging = writeSlice(staging, chunk.position ?? 0, chunk.data);
        },
        truncate: async (size) => {
          await Promise.resolve();
          if (closed) throw domError("InvalidStateError", "stream is closed");
          staging = truncateBytes(staging, size);
        },
        close: async () => {
          await Promise.resolve();
          if (closed) return;
          closed = true;
          node.setData(staging);
        },
      };

      return writable;
    },
    ...(allowSync
      ? {
          createSyncAccessHandle: async (): Promise<OpfsSyncAccessHandle> => {
            await Promise.resolve();
            if (node.syncLocked) {
              throw domError("NoModificationAllowedError", "SyncAccessHandle already open");
            }
            node.setLocked(true);
            openSyncHandles += 1;
            syncHandleOpens += 1;
            let working = new Uint8Array(node.data);
            let closed = false;

            const ensureOpen = (): void => {
              if (closed) throw domError("InvalidStateError", "SyncAccessHandle is closed");
            };

            return {
              getSize: () => {
                ensureOpen();

                return working.byteLength;
              },
              read: (buffer, readOpts) => {
                ensureOpen();
                const at = readOpts?.at ?? 0;
                const view = new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
                if (at >= working.byteLength) return 0;
                const chunk = working.subarray(at, at + view.byteLength);
                view.set(chunk);

                return chunk.byteLength;
              },
              write: (buffer, writeOpts) => {
                ensureOpen();
                const at = writeOpts?.at ?? 0;
                const view = new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
                working = new Uint8Array(writeSlice(working, at, view));
                node.setData(working);

                return view.byteLength;
              },
              truncate: (newSize) => {
                ensureOpen();
                working = new Uint8Array(truncateBytes(working, newSize));
                node.setData(working);
              },
              flush: () => {
                ensureOpen();
                node.setData(new Uint8Array(working));
              },
              close: () => {
                if (closed) return;
                closed = true;
                node.setLocked(false);
                openSyncHandles -= 1;
              },
            };
          },
        }
      : {}),
  });

  const makeDirHandle = (
    name: string,
    node: Readonly<FakeDirNode>,
    allowSync: boolean,
  ): OpfsDirectoryHandle => ({
    kind: "directory",
    name,
    getDirectoryHandle: async (entryName, opts) => {
      await Promise.resolve();
      const existing = node.entries.get(entryName);
      if (existing === undefined) {
        if (opts?.create !== true) throw domError("NotFoundError", `${entryName} not found`);
        const created: FakeDirNode = { kind: "directory", entries: new Map() };
        node.entries.set(entryName, created);

        return makeDirHandle(entryName, created, allowSync);
      }
      if (existing.kind !== "directory") {
        throw domError("TypeMismatchError", `${entryName} is not a directory`);
      }

      return makeDirHandle(entryName, existing, allowSync);
    },
    getFileHandle: async (entryName, opts) => {
      await Promise.resolve();
      const existing = node.entries.get(entryName);
      if (existing === undefined) {
        if (opts?.create !== true) throw domError("NotFoundError", `${entryName} not found`);
        const created = new FakeFileNode();
        node.entries.set(entryName, created);

        return makeFileHandle(entryName, created, allowSync);
      }
      if (existing.kind !== "file") {
        throw domError("TypeMismatchError", `${entryName} is not a file`);
      }

      return makeFileHandle(entryName, existing, allowSync);
    },
    removeEntry: async (entryName, opts) => {
      await Promise.resolve();
      const existing = node.entries.get(entryName);
      if (existing === undefined) throw domError("NotFoundError", `${entryName} not found`);
      if (existing.kind === "directory" && existing.entries.size > 0 && opts?.recursive !== true) {
        throw domError("InvalidModificationError", `${entryName} is not empty`);
      }
      node.entries.delete(entryName);
    },
  });

  const totalBytes = (dir: Readonly<FakeDirNode>): number => {
    let sum = 0;
    for (const entry of dir.entries.values()) {
      sum += entry.kind === "file" ? entry.data.byteLength : totalBytes(entry);
    }

    return sum;
  };

  const countFiles = (dir: Readonly<FakeDirNode>): number => {
    let count = 0;
    for (const entry of dir.entries.values()) {
      count += entry.kind === "file" ? 1 : countFiles(entry);
    }

    return count;
  };

  return {
    environment: (overrides = {}) => {
      const allowSync = overrides.syncAccess ?? options.syncAccess ?? true;

      return {
        storage: {
          getDirectory: async () => {
            await Promise.resolve();

            return makeDirHandle("", rootNode, allowSync);
          },
          estimate: async () => {
            await Promise.resolve();

            return {
              quota: options.quota ?? DEFAULT_QUOTA_BYTES,
              usage: totalBytes(rootNode),
            };
          },
        },
        locks: lockManager,
        broadcast,
      };
    },
    stats: () => ({
      activeLocks,
      maxConcurrentLocks,
      lockAcquisitions,
      openSyncHandles,
      syncHandleOpens,
      writableOpens,
    }),
    fileCount: () => countFiles(rootNode),
  };
}
