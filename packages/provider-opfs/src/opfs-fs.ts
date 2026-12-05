/**
 * Async contract file system (`fs`) backed by Origin Private File System directories and byte-range blobs.
 */
import { providerError } from "providers-contract/errors.ts";
import { resolveFrom } from "providers-contract/paths.ts";
import type { AsyncCapability } from "providers-contract/provider.ts";
import { Watches, type WatchEvent, type WatchedChange } from "providers-contract/watches.ts";
import {
  createOpfsBlobStore,
  type OpfsAccessMode,
  type OpfsAccessPreference,
  type OpfsBlobStore,
  type OpfsBroadcastChannel,
  type OpfsDirectoryHandle,
  type OpfsEnvironment,
  type OpfsLock,
} from "./opfs-backend.ts";
import {
  accessOfFlags,
  BLOCK_SIZE,
  createEmptyMetaState,
  DEFAULT_BLOCKS,
  DEFAULT_FILES,
  describeInode,
  DIRECTORY_MODE,
  FILE_MODE,
  MetaTree,
  parseMetaState,
  UMASK,
  type StoredInode,
} from "./opfs-tree.ts";

const META_FILE = "meta.json";
const BLOBS_DIR = "blobs";
const FIRST_DESCRIPTOR = 3;
const TEMP_SUFFIX_LENGTH = 6;
const RADIX = 36;
const RANDOM_SLICE_START = 2;

/** Change notification compatible with `apps/browser`'s `PageSession`. */
export interface OpfsFsChange {
  readonly paths: readonly string[];
}

/** A contract `fs` implementation plus live local change subscriptions, mode inspection, and explicit handle/channel cleanup. */
export interface OpfsFileSystem extends AsyncCapability<"fs"> {
  /** Calls `listener` whenever paths change locally or via `BroadcastChannel`. */
  readonly onChange: (listener: (change: OpfsFsChange) => void) => () => void;
  /** The active OPFS blob access mode (`"sync-access"` or `"async"`). */
  readonly accessMode: () => OpfsAccessMode;
  /** Releases channel listeners held by this file-system instance. */
  readonly closeChannel: () => void;
}

/** Options for constructing an {@link OpfsFileSystem} on an existing session directory handle. */
export interface OpfsFileSystemOptions {
  readonly sessionId: string;
  readonly sessionDir: OpfsDirectoryHandle;
  readonly lock: OpfsLock;
  readonly channel?: OpfsBroadcastChannel;
  readonly preference?: OpfsAccessPreference;
  readonly environment?: OpfsEnvironment;
}

interface OpenDescriptor {
  readonly ino: number;
  readonly path: string;
  position: number;
  readonly readable: boolean;
  readonly writable: boolean;
  readonly append: boolean;
}

interface PendingBroadcast {
  readonly type: "changes";
  readonly senderId: string;
  readonly changes: readonly WatchedChange[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isWatchedChange(value: unknown): value is WatchedChange {
  return (
    isRecord(value) &&
    (value["event"] === "change" || value["event"] === "rename") &&
    typeof value["path"] === "string"
  );
}

function parseBroadcast(data: unknown): PendingBroadcast | undefined {
  if (!isRecord(data) || data["type"] !== "changes" || typeof data["senderId"] !== "string") {
    return undefined;
  }
  const rawChanges = data["changes"];
  if (!Array.isArray(rawChanges) || !rawChanges.every(isWatchedChange)) return undefined;

  return { type: "changes", senderId: data["senderId"], changes: rawChanges };
}

/** Creates an `OpfsFileSystem` instance over an OPFS session directory handle. */
export async function createOpfsFileSystem(
  options: Readonly<OpfsFileSystemOptions>,
): Promise<OpfsFileSystem> {
  const blobsDir = await options.sessionDir.getDirectoryHandle(BLOBS_DIR, { create: true });
  const metaStore: OpfsBlobStore = createOpfsBlobStore(options.sessionDir, {
    ...(options.preference === undefined ? {} : { preference: options.preference }),
    ...(options.environment === undefined ? {} : { environment: options.environment }),
  });
  const blobStore: OpfsBlobStore = createOpfsBlobStore(blobsDir, {
    ...(options.preference === undefined ? {} : { preference: options.preference }),
    ...(options.environment === undefined ? {} : { environment: options.environment }),
  });

  const watches = new Watches();
  const changeListeners = new Set<(change: OpfsFsChange) => void>();
  const descriptors = new Map<number, OpenDescriptor>();
  const openFdCounts = new Map<number, number>();
  let nextDescriptor = FIRST_DESCRIPTOR;
  const senderId = `${Date.now().toString(RADIX)}-${Math.random().toString(RADIX).slice(RANDOM_SLICE_START)}`;

  const isPinned = (ino: number): boolean => (openFdCounts.get(ino) ?? 0) > 0;

  const pinInode = (ino: number): void => {
    openFdCounts.set(ino, (openFdCounts.get(ino) ?? 0) + 1);
  };

  const unpinInode = (ino: number): boolean => {
    const remaining = (openFdCounts.get(ino) ?? 0) - 1;
    if (remaining <= 0) {
      openFdCounts.delete(ino);

      return true;
    }
    openFdCounts.set(ino, remaining);

    return false;
  };

  const notifyLocal = (changes: readonly WatchedChange[]): void => {
    if (changes.length === 0) return;
    const uniquePaths: string[] = [];
    const seen = new Set<string>();
    for (const change of changes) {
      watches.deliver(change.event, change.path);
      if (!seen.has(change.path)) {
        seen.add(change.path);
        uniquePaths.push(change.path);
      }
    }
    for (const listener of changeListeners) {
      listener({ paths: uniquePaths });
    }
  };

  const onChannelMessage = (event: Readonly<{ data?: unknown }>): void => {
    const msg = parseBroadcast(event.data);
    if (msg === undefined || msg.senderId === senderId) return;
    notifyLocal(msg.changes);
  };

  options.channel?.addEventListener("message", onChannelMessage);

  const loadTree = async (): Promise<{ readonly tree: MetaTree; readonly existed: boolean }> => {
    const raw = await metaStore.readAll(META_FILE);

    return raw === undefined
      ? { tree: new MetaTree(createEmptyMetaState()), existed: false }
      : { tree: new MetaTree(parseMetaState(raw)), existed: true };
  };

  const withTree = async <T>(
    task: (
      context: Readonly<{
        tree: MetaTree;
        emit: (event: WatchEvent, path: string) => void;
        addDeadBlobs: (blobs: readonly string[]) => void;
        markDirty: () => void;
      }>,
    ) => Promise<T> | T,
  ): Promise<T> =>
    options.lock.run(async () => {
      const { tree, existed } = await loadTree();
      const pendingChanges: WatchedChange[] = [];
      const deadBlobs: string[] = [];
      let dirty = !existed;
      const result = await task({
        tree,
        emit: (event, path) => {
          pendingChanges.push({ event, path });
        },
        addDeadBlobs: (blobs) => {
          deadBlobs.push(...blobs);
        },
        markDirty: () => {
          dirty = true;
        },
      });
      if (dirty) {
        await metaStore.writeAll(META_FILE, tree.encode());
      }
      if (deadBlobs.length > 0) {
        await Promise.all(deadBlobs.map(async (blobId) => blobStore.remove(blobId)));
      }
      if (pendingChanges.length > 0) {
        notifyLocal(pendingChanges);
        options.channel?.postMessage({
          type: "changes",
          senderId,
          changes: pendingChanges,
        } satisfies PendingBroadcast);
      }

      return result;
    });

  const requireDescriptor = (fd: number, syscall: string): OpenDescriptor => {
    const entry = descriptors.get(fd);
    if (entry === undefined) throw providerError("EBADF", syscall, { path: String(fd) });

    return entry;
  };

  const upsertFile = async (
    params: Readonly<{
      tree: MetaTree;
      path: string;
      data: Uint8Array;
      flag: "w" | "a" | "wx";
      mode: number;
      emit: (event: WatchEvent, path: string) => void;
      markDirty: () => void;
    }>,
  ): Promise<void> => {
    const { tree, path, data, flag, mode, emit, markDirty } = params;
    const { dir, name, full, target, targetPath, existedBefore } = tree.followWriteTarget(
      path,
      "open",
    );
    if (target?.type === "directory") throw providerError("EISDIR", "open", { path });
    if (target !== undefined && flag === "wx") throw providerError("EEXIST", "open", { path });

    if (target === undefined) {
      const parentOfTarget =
        targetPath === full ? { dir, name } : tree.locateParent(targetPath, "open");
      const created = tree.allocateFile({ mode: mode & ~UMASK, size: data.byteLength });
      await blobStore.writeAll(created.blobId, data);
      tree.attachNewFile(parentOfTarget.dir.ino, parentOfTarget.name, created);
      markDirty();
      emit("rename", path);
      emit("change", path);

      return;
    }

    if (target.type !== "file") throw providerError("EINVAL", "open", { path: full });
    if (flag === "a") {
      await blobStore.writeRange({ name: target.blobId, position: target.size, data });
      tree.setFileSize(target.ino, target.size + data.byteLength);
    } else {
      await blobStore.writeAll(target.blobId, data);
      tree.setFileSize(target.ino, data.byteLength);
    }
    markDirty();
    if (!existedBefore) emit("rename", path);
    emit("change", path);
  };

  return {
    onChange: (listener) => {
      changeListeners.add(listener);

      return () => {
        changeListeners.delete(listener);
      };
    },

    accessMode: () => blobStore.mode(),

    closeChannel: () => {
      options.channel?.removeEventListener("message", onChannelMessage);
      options.channel?.close();
    },

    stat: async ({ path, follow }) =>
      withTree(({ tree }) =>
        describeInode(tree.locate(path, follow ? "stat" : "lstat", { follow }).node),
      ),

    readFile: async ({ path }) =>
      withTree(async ({ tree, markDirty }) => {
        const { node } = tree.requireFile(path, "open");
        const data = (await blobStore.readAll(node.blobId)) ?? new Uint8Array(0);
        tree.touchAccess(node.ino);
        markDirty();

        return data;
      }),

    writeFile: async ({ path, data, flag, mode }) => {
      await withTree(async ({ tree, emit, markDirty }) => {
        await upsertFile({ tree, path, data, flag, mode: mode ?? FILE_MODE, emit, markDirty });
      });
    },

    readdir: async ({ path }) =>
      withTree(({ tree }) => {
        const { node } = tree.locate(path, "scandir");
        if (node.type !== "directory") throw providerError("ENOTDIR", "scandir", { path });

        return Object.entries(node.children)
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
          .flatMap(([name, id]) => {
            const child = tree.inode(id);

            return child === undefined ? [] : [{ name, type: child.type }];
          });
      }),

    mkdir: async ({ path, recursive, mode }) =>
      withTree(({ tree, emit, markDirty }) =>
        tree.mkdirAlong(path, mode ?? DIRECTORY_MODE, {
          recursive,
          syscall: "mkdir",
          emit,
          markDirty,
        }),
      ),

    rmdir: async ({ path }) => {
      await withTree(({ tree, emit, markDirty }) => {
        const { dir, name } = tree.locateParent(path, "rmdir");
        if (name === "") throw providerError("EBUSY", "rmdir", { path });
        const child = tree.child(dir, name);
        if (child === undefined) throw providerError("ENOENT", "rmdir", { path });
        if (child.type !== "directory") throw providerError("ENOTDIR", "rmdir", { path });
        if (Object.keys(child.children).length > 0) {
          throw providerError("ENOTEMPTY", "rmdir", { path });
        }
        tree.unlinkEntry(dir.ino, name);
        tree.deleteInode(child.ino);
        markDirty();
        emit("rename", path);
      });
    },

    unlink: async ({ path }) => {
      await withTree(({ tree, emit, addDeadBlobs, markDirty }) => {
        const { dir, name } = tree.locateParent(path, "unlink");
        if (name === "") throw providerError("EISDIR", "unlink", { path });
        const child = tree.child(dir, name);
        if (child === undefined) throw providerError("ENOENT", "unlink", { path });
        if (child.type === "directory") throw providerError("EISDIR", "unlink", { path });
        tree.unlinkEntry(dir.ino, name);
        addDeadBlobs(tree.detachSubtree(child.ino, isPinned));
        markDirty();
        emit("rename", path);
      });
    },

    rm: async ({ path, recursive, force }) => {
      await withTree(({ tree, emit, addDeadBlobs, markDirty }) => {
        let found: StoredInode;
        try {
          found = tree.locate(path, "rm", { follow: false }).node;
        } catch (error) {
          if (force) return;
          throw error;
        }
        const { dir, name } = tree.locateParent(path, "rm");
        if (name === "") throw providerError("EBUSY", "rm", { path });
        if (found.type === "directory" && !recursive) {
          throw providerError("EISDIR", "rm", { path });
        }
        tree.unlinkEntry(dir.ino, name);
        addDeadBlobs(tree.detachSubtree(found.ino, isPinned));
        markDirty();
        emit("rename", path);
      });
    },

    rename: async ({ from, to }) => {
      await withTree(({ tree, emit, addDeadBlobs, markDirty }) => {
        if (from === "/" || to === "/") {
          throw providerError("EBUSY", "rename", { path: from, dest: to });
        }
        const source = tree.locateParent(from, "rename");
        const node = tree.child(source.dir, source.name);
        if (node === undefined) throw providerError("ENOENT", "rename", { path: from, dest: to });
        const destination = tree.locateParent(to, "rename");
        if (source.dir.ino === destination.dir.ino && source.name === destination.name) return;
        if (node.type === "directory" && `${destination.full}/`.startsWith(`${source.full}/`)) {
          throw providerError("EINVAL", "rename", { path: from, dest: to });
        }
        const replaced = tree.child(destination.dir, destination.name);
        if (node.type === "directory" && replaced !== undefined && replaced.type !== "directory") {
          throw providerError("ENOTDIR", "rename", { path: from, dest: to });
        }
        if (replaced?.type === "directory" && node.type !== "directory") {
          throw providerError("EISDIR", "rename", { path: from, dest: to });
        }
        if (replaced?.type === "directory" && Object.keys(replaced.children).length > 0) {
          throw providerError("ENOTEMPTY", "rename", { path: from, dest: to });
        }
        tree.unlinkEntry(source.dir.ino, source.name);
        if (replaced !== undefined && replaced.ino !== node.ino) {
          addDeadBlobs(tree.detachSubtree(replaced.ino, isPinned));
        }
        tree.linkEntry(destination.dir.ino, destination.name, node.ino);
        markDirty();
        emit("rename", from);
        emit("rename", to);
      });
    },

    copyFile: async ({ from, to }) => {
      await withTree(async ({ tree, emit, markDirty }) => {
        const { node } = tree.requireFile(from, "copyfile");
        const { dir, name, full, target, targetPath, existedBefore } = tree.followWriteTarget(
          to,
          "copyfile",
        );
        if (target?.type === "directory") throw providerError("EISDIR", "copyfile", { path: to });
        if (target === undefined) {
          const parentOfDest =
            targetPath === full ? { dir, name } : tree.locateParent(targetPath, "copyfile");
          const created = tree.allocateFile({ mode: node.mode, size: node.size });
          await blobStore.copy({ source: node.blobId, dest: created.blobId });
          tree.attachNewFile(parentOfDest.dir.ino, parentOfDest.name, created);
          markDirty();
          emit("rename", to);
          emit("change", to);

          return;
        }
        if (target.type !== "file") throw providerError("EINVAL", "copyfile", { path: targetPath });
        if (target.blobId !== node.blobId) {
          await blobStore.copy({ source: node.blobId, dest: target.blobId });
          tree.setFileSize(target.ino, node.size);
        } else {
          tree.touch(target.ino);
        }
        markDirty();
        if (!existedBefore) emit("rename", to);
        emit("change", to);
      });
    },

    symlink: async ({ target, path }) => {
      await withTree(({ tree, emit, markDirty }) => {
        const { dir, name } = tree.locateParent(path, "symlink");
        if (name === "" || tree.child(dir, name) !== undefined) {
          throw providerError("EEXIST", "symlink", { path });
        }
        tree.createSymlink(dir.ino, name, target);
        markDirty();
        emit("rename", path);
      });
    },

    readlink: async ({ path }) =>
      withTree(({ tree }) => {
        const { node } = tree.locate(path, "readlink", { follow: false });
        if (node.type !== "symlink") throw providerError("EINVAL", "readlink", { path });

        return node.target;
      }),

    realpath: async ({ path }) => withTree(({ tree }) => tree.locate(path, "realpath").full),

    chmod: async ({ path, mode }) => {
      await withTree(({ tree, emit, markDirty }) => {
        const { node } = tree.locate(path, "chmod");
        tree.setMode(node.ino, mode);
        markDirty();
        emit("change", path);
      });
    },

    utimes: async ({ path, atimeMs, mtimeMs }) => {
      await withTree(({ tree, emit, markDirty }) => {
        const { node } = tree.locate(path, "utime");
        tree.setTimes(node.ino, { atimeMs, mtimeMs });
        markDirty();
        emit("change", path);
      });
    },

    link: async ({ existing, path }) => {
      await withTree(({ tree, emit, markDirty }) => {
        const { node } = tree.locate(existing, "link", { follow: false });
        if (node.type === "directory") {
          throw providerError("EPERM", "link", { path: existing, dest: path });
        }
        const { dir, name } = tree.locateParent(path, "link");
        if (name === "" || tree.child(dir, name) !== undefined) {
          throw providerError("EEXIST", "link", { path: existing, dest: path });
        }
        tree.linkEntry(dir.ino, name, node.ino);
        tree.incrementLink(node.ino);
        markDirty();
        emit("rename", path);
      });
    },

    lutimes: async ({ path, atimeMs, mtimeMs }) => {
      await withTree(({ tree, emit, markDirty }) => {
        const { node } = tree.locate(path, "lutime", { follow: false });
        tree.setTimes(node.ino, { atimeMs, mtimeMs });
        markDirty();
        emit("change", path);
      });
    },

    statfs: async ({ path }) =>
      withTree(async ({ tree }) => {
        tree.locate(path, "statfs");
        const { bytes, nodes } = tree.measure();
        const estimate = await blobStore.estimateSpace();
        const totalBlocks =
          estimate?.quota === undefined
            ? DEFAULT_BLOCKS
            : Math.max(Math.ceil(estimate.quota / BLOCK_SIZE), 1);
        const usedBlocks =
          estimate?.usage === undefined
            ? Math.ceil(bytes / BLOCK_SIZE)
            : Math.ceil(estimate.usage / BLOCK_SIZE);

        return {
          blockSize: BLOCK_SIZE,
          blocks: totalBlocks,
          blocksFree: Math.max(0, totalBlocks - usedBlocks),
          blocksAvailable: Math.max(0, totalBlocks - usedBlocks),
          files: DEFAULT_FILES,
          filesFree: Math.max(0, DEFAULT_FILES - nodes),
        };
      }),

    truncate: async ({ path, length }) => {
      await withTree(async ({ tree, emit, markDirty }) => {
        const { node } = tree.requireFile(path, "open");
        await blobStore.truncate({ name: node.blobId, length });
        tree.setFileSize(node.ino, length);
        markDirty();
        emit("change", path);
      });
    },

    mkdtemp: async ({ prefix }) =>
      withTree(({ tree, emit, markDirty }) => {
        const suffix = Math.random()
          .toString(RADIX)
          .slice(RANDOM_SLICE_START, RANDOM_SLICE_START + TEMP_SUFFIX_LENGTH)
          .padEnd(TEMP_SUFFIX_LENGTH, "0");
        const createdPath = resolveFrom("/", prefix + suffix);
        tree.mkdirAlong(createdPath, DIRECTORY_MODE, {
          recursive: true,
          syscall: "mkdtemp",
          emit,
          markDirty,
        });

        return createdPath;
      }),

    open: async ({ path, flags, mode }) =>
      withTree(async ({ tree, emit, markDirty }) => {
        const access = accessOfFlags(flags);
        let located: { readonly node: StoredInode; readonly full: string } | undefined;
        try {
          located = tree.locate(path, "open");
        } catch (error) {
          if (!access.create) throw error;
        }
        if (located !== undefined && access.exclusive && access.create) {
          throw providerError("EEXIST", "open", { path });
        }
        if (located === undefined) {
          await upsertFile({
            tree,
            path,
            data: new Uint8Array(0),
            flag: "w",
            mode: mode ?? FILE_MODE,
            emit,
            markDirty,
          });
          located = tree.locate(path, "open");
        } else if (located.node.type === "file" && access.truncate) {
          await blobStore.truncate({ name: located.node.blobId, length: 0 });
          tree.setFileSize(located.node.ino, 0);
          markDirty();
          emit("change", path);
        }
        if (located.node.type === "symlink") throw providerError("EINVAL", "open", { path });
        if (located.node.type === "directory" && access.writable) {
          throw providerError("EISDIR", "open", { path });
        }
        const fd = nextDescriptor++;
        pinInode(located.node.ino);
        descriptors.set(fd, {
          ino: located.node.ino,
          path,
          position: 0,
          readable: access.readable,
          writable: access.writable,
          append: access.append,
        });

        return fd;
      }),

    close: async ({ fd }) => {
      await withTree(({ tree, addDeadBlobs, markDirty }) => {
        const entry = requireDescriptor(fd, "close");
        descriptors.delete(fd);
        if (unpinInode(entry.ino)) {
          const inode = tree.inode(entry.ino);
          if (inode?.type === "file" && inode.nlink <= 0) {
            tree.deleteInode(inode.ino);
            addDeadBlobs([inode.blobId]);
            markDirty();
          }
        }
      });
    },

    read: async ({ fd, length, position }) =>
      withTree(async ({ tree, markDirty }) => {
        const entry = requireDescriptor(fd, "read");
        if (!entry.readable) throw providerError("EBADF", "read", { path: entry.path });
        const node = tree.inode(entry.ino);
        if (node === undefined) throw providerError("EBADF", "read", { path: entry.path });
        if (node.type === "directory") throw providerError("EISDIR", "read", { path: entry.path });
        if (node.type !== "file") throw providerError("EINVAL", "read", { path: entry.path });
        const at = position ?? entry.position;
        const chunk = await blobStore.readRange({ name: node.blobId, position: at, length });
        if (position === null) entry.position += chunk.byteLength;
        tree.touchAccess(node.ino);
        markDirty();

        return chunk;
      }),

    write: async ({ fd, data, position }) =>
      withTree(async ({ tree, emit, markDirty }) => {
        const entry = requireDescriptor(fd, "write");
        if (!entry.writable) throw providerError("EBADF", "write", { path: entry.path });
        const node = tree.inode(entry.ino);
        if (node === undefined) throw providerError("EBADF", "write", { path: entry.path });
        if (node.type !== "file") throw providerError("EISDIR", "write", { path: entry.path });
        const at = entry.append ? node.size : (position ?? entry.position);
        const written = await blobStore.writeRange({ name: node.blobId, position: at, data });
        tree.setFileSize(node.ino, Math.max(node.size, at + written));
        if (position === null || entry.append) entry.position = at + written;
        markDirty();
        emit("change", entry.path);

        return written;
      }),

    fstat: async ({ fd }) =>
      withTree(({ tree }) => {
        const entry = requireDescriptor(fd, "fstat");
        const node = tree.inode(entry.ino);
        if (node === undefined) throw providerError("EBADF", "fstat", { path: entry.path });

        return describeInode(node);
      }),

    ftruncate: async ({ fd, length }) => {
      await withTree(async ({ tree, emit, markDirty }) => {
        const entry = requireDescriptor(fd, "ftruncate");
        if (!entry.writable) throw providerError("EBADF", "ftruncate", { path: entry.path });
        const node = tree.inode(entry.ino);
        if (node === undefined) throw providerError("EBADF", "ftruncate", { path: entry.path });
        if (node.type !== "file") throw providerError("EISDIR", "ftruncate", { path: entry.path });
        await blobStore.truncate({ name: node.blobId, length });
        tree.setFileSize(node.ino, length);
        markDirty();
        emit("change", entry.path);
      });
    },

    watch: async ({ path, recursive }) =>
      withTree(({ tree }) => ({
        id: watches.start(tree.locate(path, "watch").full, recursive),
      })),

    changes: async ({ id, cursor }) => {
      await Promise.resolve();

      return watches.read(id, cursor);
    },

    unwatch: async ({ id }) => {
      await Promise.resolve();
      watches.end(id);

      return undefined;
    },
  };
}
