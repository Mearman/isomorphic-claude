/**
 * The contract's `fs` capability over IndexedDB, with the semantics of the in-memory file system: the same POSIX errors, symlink handling and descriptor behaviour. Every operation is one transaction (`store.ts`), so it is atomic and isolated from the operations of every other tab with the same database open.
 */
import { providerError } from "providers-contract/errors.ts";
import type { StatData } from "providers-contract/operations.ts";
import { resolveFrom, segmentsOf } from "providers-contract/paths.ts";
import { Watches } from "providers-contract/watches.ts";
import type { WatchEvent } from "providers-contract/watches.ts";
import type { AsyncFileSystem, RequestOf } from "providers-contract/provider.ts";
import { ROOT_ID, inTransaction } from "./store.ts";
import type { NodeRecord, Txn } from "./store.ts";

const DIRECTORY_MODE = 0o777;
const FILE_MODE = 0o666;
const LINK_MODE = 0o777;
const UMASK = 0o022;
const MAX_LINKS = 40;
const FIRST_DESCRIPTOR = 3;
const TEMP_SUFFIX_LENGTH = 6;
const RADIX = 36;
const OWNER_ID = 1000;
/** The block size, and the blocks and file slots the file system reports having: a plausible disk, not a limit. */
const BLOCK_SIZE = 4096;
const TOTAL_BLOCKS = 2_000_000;
const TOTAL_FILES = 1_000_000;
const DIRECTORY_SIZE = 4096;

/** A node and its path with every symlink resolved. */
interface Located {
  node: NodeRecord;
  full: string;
}

/** The directory holding the last segment of a path, that segment and the path with symlinks in the parent resolved. */
interface Parented {
  dir: NodeRecord;
  name: string;
  full: string;
}

/** An open file: the node it refers to, where the next read or write happens, and what it may do. */
interface OpenFile {
  id: number;
  path: string;
  position: number;
  readable: boolean;
  writable: boolean;
  append: boolean;
}

/** What a commit changed, for the tabs that watch. */
export interface Change {
  /** The operation, named as the contract names it. */
  operation: string;
  /** The absolute paths it was given. */
  paths: readonly string[];
  /** Whether the operation made a file that was not there: a write that does is both a `rename` and a `change` to a watch. */
  created?: boolean;
}

/** The events a watch sees for a committed change. */
function eventsOf(change: Readonly<Change>): { event: WatchEvent; path: string }[] {
  const [first = "", second] = change.paths;
  const entry = (path: string): { event: WatchEvent; path: string } => ({ event: "rename", path });
  const modified = (path: string): { event: WatchEvent; path: string } => ({
    event: "change",
    path,
  });
  switch (change.operation) {
    case "writeFile":
    case "open":
      return change.created === true ? [entry(first), modified(first)] : [modified(first)];
    case "copyFile":
      return change.created === true
        ? [entry(second ?? first), modified(second ?? first)]
        : [modified(second ?? first)];
    case "mkdir":
    case "rmdir":
    case "unlink":
    case "rm":
    case "symlink":
      return [entry(first)];
    case "link":
      return [entry(second ?? first)];
    case "rename":
      return change.paths.map(entry);
    default:
      return change.paths.map(modified);
  }
}

/** The file system and what only this provider offers beside the contract. */
export interface IdbFileSystem extends AsyncFileSystem {
  /** Calls `listener` after each operation that changed the file system and committed, in this connection and, through the broadcast, in every other one. Returns the way to stop. The contract's polled `watch` is built on it. */
  onChange: (listener: (change: Readonly<Change>) => void) => () => void;
  /** Ends the connection: later calls reject, and descriptors open in it are dropped. (`close` is the contract's, for a descriptor.) */
  disconnect: () => void;
}

/** What `store` writes: the path, the bytes, how to write them and the mode of a new file. */
interface StoreRequest {
  path: string;
  data: Uint8Array;
  flag: "w" | "a" | "wx";
  mode: number;
}

/** What a connection is made of. */
export interface IdbFileSystemOptions {
  database: IDBDatabase;
  /** The key range constructor of the database's environment. */
  keyRange: typeof IDBKeyRange;
  /** Sends a change to the other connections of the same session. */
  announce: (change: Readonly<Change>) => void;
  /** Called with each change another connection announced; returns the way to stop. */
  listen: (onChange: (change: Readonly<Change>) => void) => () => void;
}

const describe = (node: Readonly<NodeRecord>): StatData => ({
  type: node.type,
  mode: node.mode,
  size:
    node.type === "file"
      ? node.size
      : node.type === "symlink"
        ? node.target.length
        : DIRECTORY_SIZE,
  uid: OWNER_ID,
  gid: OWNER_ID,
  ino: node.id,
  nlink: node.type === "directory" ? 2 : node.nlink,
  atimeMs: node.atimeMs,
  mtimeMs: node.mtimeMs,
  ctimeMs: node.ctimeMs,
  birthtimeMs: node.birthtimeMs,
});

/** What a set of Node open flags allows. */
function accessOf(flags: RequestOf<"fs", "open">["flags"]) {
  const plus = flags.includes("+");

  return {
    readable: flags.startsWith("r") || plus,
    writable: !flags.startsWith("r") || plus,
    append: flags.startsWith("a"),
    create: !flags.startsWith("r"),
    truncate: flags.startsWith("w"),
    exclusive: flags.includes("x"),
  };
}

/** Bytes after `data` has been changed to `length`: cut short, or extended with zero bytes. */
function resized(data: Uint8Array, length: number): Uint8Array {
  const next = new Uint8Array(length);
  next.set(data.subarray(0, length));

  return next;
}

/** The nodes of a new node of `type` with the times of now. */
function fresh(id: number, type: NodeRecord["type"], mode: number): NodeRecord {
  const now = Date.now();

  return {
    id,
    type,
    mode,
    atimeMs: now,
    mtimeMs: now,
    ctimeMs: now,
    birthtimeMs: now,
    size: 0,
    target: "",
    nlink: 1,
  };
}

/** A connection to a session's file system. */
export function createIdbFileSystem(settings: Readonly<IdbFileSystemOptions>): IdbFileSystem {
  const { database, keyRange, announce, listen } = settings;
  const descriptors = new Map<number, OpenFile>();
  /** Open descriptors per node, and the nodes removed from the tree while one was still open: their records go with the last close. */
  const references = new Map<number, number>();
  const orphans = new Set<number>();
  const listeners = new Set<(change: Readonly<Change>) => void>();
  let nextDescriptor = FIRST_DESCRIPTOR;
  let closed = false;

  const watches = new Watches();
  /** Tells this connection's listeners and its open watches about a committed change, its own or another connection's. */
  const notify = (change: Readonly<Change>): void => {
    for (const listener of listeners) listener(change);
    for (const { event, path } of eventsOf(change)) watches.deliver(event, path);
  };
  const stopListening = listen(notify);

  const read = async <T>(work: (txn: Txn) => Promise<T>): Promise<T> => {
    if (closed) throw providerError("EIO", "closed");

    return inTransaction(database, "readonly", keyRange, work);
  };

  const write = async <T>(change: Readonly<Change>, work: (txn: Txn) => Promise<T>): Promise<T> => {
    if (closed) throw providerError("EIO", "closed");
    const result = await inTransaction(database, "readwrite", keyRange, work);
    notify(change);
    announce(change);

    return result;
  };

  /** A write whose operation returns nothing. */
  const mutate = async (
    change: Readonly<Change>,
    work: (txn: Txn) => Promise<void>,
  ): Promise<undefined> => {
    await write(change, work);

    return undefined;
  };

  const touch = (txn: Txn, node: Readonly<NodeRecord>): void => {
    const now = Date.now();
    txn.putNode({ ...node, mtimeMs: now, ctimeMs: now });
  };

  const getNode = async (txn: Txn, id: number, syscall: string, path: string) => {
    const node = await txn.node(id);
    if (node === undefined) throw providerError("ENOENT", syscall, { path });

    return node;
  };

  /** The options of a lookup: whether a symlink in the last segment is followed, and how many links the lookup has followed already. */
  interface LocateOptions {
    follow?: boolean;
    links?: number;
  }

  /** Resolves an absolute path to its node, following symlinks in every segment and in the last one unless `follow` is false. */
  const locate = async (
    txn: Txn,
    absolute: string,
    syscall: string,
    options: Readonly<LocateOptions> = {},
  ): Promise<Located> => {
    const { follow = true, links = 0 } = options;
    if (links > MAX_LINKS) throw providerError("ELOOP", syscall, { path: absolute });
    const parts = segmentsOf(absolute);
    const last = parts.length - 1;
    const step = async (
      node: Readonly<NodeRecord>,
      index: number,
      full: string,
    ): Promise<Located> => {
      if (index === parts.length) return { node, full: full || "/" };
      if (node.type !== "directory") throw providerError("ENOTDIR", syscall, { path: absolute });
      const name = parts[index] ?? "";
      const here = `${full}/${name}`;
      const childId = await txn.child(node.id, name);
      if (childId === undefined) throw providerError("ENOENT", syscall, { path: absolute });
      const child = await getNode(txn, childId, syscall, absolute);
      if (child.type === "symlink" && (follow || index < last)) {
        const rest = index < last ? `/${parts.slice(index + 1).join("/")}` : "";
        const base = here.slice(0, here.lastIndexOf("/")) || "/";

        return locate(txn, `${resolveFrom(base, child.target)}${rest}`, syscall, {
          follow,
          links: links + 1,
        });
      }

      return step(child, index + 1, here);
    };

    return step(await getNode(txn, ROOT_ID, syscall, absolute), 0, "");
  };

  /** Resolves the directory that holds the last segment of an absolute path, following symlinks in the segments before it. */
  const locateParent = async (
    txn: Txn,
    absolute: string,
    syscall: string,
    links = 0,
  ): Promise<Parented> => {
    if (links > MAX_LINKS) throw providerError("ELOOP", syscall, { path: absolute });
    const parts = segmentsOf(absolute);
    const last = parts.length - 1;
    const step = async (
      node: Readonly<NodeRecord>,
      index: number,
      full: string,
    ): Promise<Parented> => {
      if (index > last) return { dir: node, name: "", full };
      const name = parts[index] ?? "";
      const here = `${full}/${name}`;
      if (index === last) return { dir: node, name, full: here };
      const childId = await txn.child(node.id, name);
      if (childId === undefined) throw providerError("ENOENT", syscall, { path: absolute });
      const child = await getNode(txn, childId, syscall, absolute);
      if (child.type === "symlink") {
        const rest = parts.slice(index + 1).join("/");
        const base = here.slice(0, here.lastIndexOf("/")) || "/";

        return locateParent(txn, `${resolveFrom(base, child.target)}/${rest}`, syscall, links + 1);
      }
      if (child.type !== "directory") throw providerError("ENOTDIR", syscall, { path: absolute });

      return step(child, index + 1, here);
    };

    return step(await getNode(txn, ROOT_ID, syscall, absolute), 0, "");
  };

  const fileAt = async (txn: Txn, path: string, syscall: string) => {
    const { node, full } = await locate(txn, path, syscall);
    if (node.type === "directory") throw providerError("EISDIR", syscall, { path });
    if (node.type !== "file") throw providerError("EINVAL", syscall, { path });

    return { node, full };
  };

  /** Removes a node and, for a directory, everything below it. A file some descriptor of this connection still has open keeps its record until the last close. */
  const destroy = async (txn: Txn, node: Readonly<NodeRecord>): Promise<void> => {
    if (node.type === "directory") {
      await Promise.all(
        (await txn.children(node.id)).map(async (entry) => {
          const child = await txn.node(entry.id);
          txn.unlink(node.id, entry.name);
          if (child !== undefined) await destroy(txn, child);
        }),
      );
    }
    if (node.type === "file" && node.nlink > 1) {
      txn.putNode({ ...node, nlink: node.nlink - 1 });

      return;
    }
    if ((references.get(node.id) ?? 0) > 0) orphans.add(node.id);
    else txn.deleteNode(node.id);
  };

  /** Creates a file at `path` holding `data`, or replaces the contents of the one there. */
  /** Writes the file; returns whether it made one that was not there. */
  const store = async (txn: Txn, request: Readonly<StoreRequest>): Promise<boolean> => {
    const { path, data, flag, mode } = request;
    const { dir, name, full } = await locateParent(txn, path, "open");
    if (name === "") throw providerError("EISDIR", "open", { path });
    const existingId = await txn.child(dir.id, name);
    let existing = existingId === undefined ? undefined : await txn.node(existingId);
    if (existing?.type === "symlink") existing = (await locate(txn, path, "open")).node;
    if (existing?.type === "directory") throw providerError("EISDIR", "open", { path });
    if (existing !== undefined && flag === "wx") throw providerError("EEXIST", "open", { path });
    if (existing === undefined) {
      const id = await txn.newId();
      const node = fresh(id, "file", mode & ~UMASK);
      node.size = data.length;
      txn.putNode(node);
      txn.putData(id, Uint8Array.from(data));
      txn.link(dir.id, name, id);
      touch(txn, dir);

      return true;
    }
    if (existing.type !== "file") throw providerError("EINVAL", "open", { path: full });
    if (flag === "a") {
      const previous = await txn.data(existing.id);
      const merged = new Uint8Array(previous.length + data.length);
      merged.set(previous);
      merged.set(data, previous.length);
      txn.putData(existing.id, merged);
      existing.size = merged.length;
    } else {
      txn.putData(existing.id, Uint8Array.from(data));
      existing.size = data.length;
    }
    touch(txn, existing);

    return false;
  };

  const descriptor = (fd: number, syscall: string): OpenFile => {
    const file = descriptors.get(fd);
    if (file === undefined) throw providerError("EBADF", syscall, { path: String(fd) });

    return file;
  };

  /** The node a descriptor refers to; a node another connection removed is a bad descriptor. */
  const nodeOf = async (txn: Txn, file: Readonly<OpenFile>, syscall: string) => {
    const node = await txn.node(file.id);
    if (node === undefined) throw providerError("EBADF", syscall, { path: file.path });

    return node;
  };

  const operations: AsyncFileSystem & Pick<IdbFileSystem, "onChange"> = {
    stat: async ({ path, follow }) =>
      read(async (txn) =>
        describe((await locate(txn, path, follow ? "stat" : "lstat", { follow })).node),
      ),

    readFile: async ({ path }) =>
      read(async (txn) => {
        const { node } = await fileAt(txn, path, "open");

        return txn.data(node.id);
      }),

    writeFile: async ({ path, data, flag, mode }) => {
      const change: Change = { operation: "writeFile", paths: [path] };

      return mutate(change, async (txn) => {
        change.created = await store(txn, { path, data, flag, mode: mode ?? FILE_MODE });
      });
    },

    readdir: async ({ path }) =>
      read(async (txn) => {
        const { node } = await locate(txn, path, "scandir");
        if (node.type !== "directory") throw providerError("ENOTDIR", "scandir", { path });
        const entries = await txn.children(node.id);
        const described = await Promise.all(
          entries.map(async ({ name, id }) => ({
            name,
            type: (await txn.node(id))?.type ?? "file",
          })),
        );

        return described.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      }),

    mkdir: async ({ path, recursive, mode }) =>
      write({ operation: "mkdir", paths: [path] }, async (txn) => {
        const parts = segmentsOf(path);
        const permissions = mode ?? DIRECTORY_MODE;
        const walk = async (
          current: Readonly<NodeRecord>,
          index: number,
          made: string | undefined,
        ): Promise<string | undefined> => {
          if (index >= parts.length) return recursive ? made : undefined;
          const name = parts[index] ?? "";
          const isLast = index === parts.length - 1;
          const childId = await txn.child(current.id, name);
          let child = childId === undefined ? undefined : await txn.node(childId);
          let created = made;
          if (child?.type === "symlink") {
            child = (await locate(txn, `/${parts.slice(0, index + 1).join("/")}`, "mkdir")).node;
          }
          if (child === undefined) {
            if (!recursive && !isLast) throw providerError("ENOENT", "mkdir", { path });
            const id = await txn.newId();
            child = fresh(id, "directory", permissions & ~UMASK);
            txn.putNode(child);
            txn.link(current.id, name, id);
            touch(txn, current);
            created ??= `/${parts.slice(0, index + 1).join("/")}`;
          } else if (isLast && !recursive) throw providerError("EEXIST", "mkdir", { path });
          else if (child.type !== "directory") {
            throw providerError(isLast ? "EEXIST" : "ENOTDIR", "mkdir", { path });
          }

          return walk(child, index + 1, created);
        };

        return walk(await getNode(txn, ROOT_ID, "mkdir", path), 0, undefined);
      }),

    rmdir: async ({ path }) =>
      mutate({ operation: "rmdir", paths: [path] }, async (txn) => {
        const { dir, name } = await locateParent(txn, path, "rmdir");
        const childId = await txn.child(dir.id, name);
        const child = childId === undefined ? undefined : await txn.node(childId);
        if (child === undefined) throw providerError("ENOENT", "rmdir", { path });
        if (child.type !== "directory") throw providerError("ENOTDIR", "rmdir", { path });
        if ((await txn.children(child.id)).length > 0) {
          throw providerError("ENOTEMPTY", "rmdir", { path });
        }
        txn.unlink(dir.id, name);
        txn.deleteNode(child.id);
        touch(txn, dir);
      }),

    unlink: async ({ path }) =>
      mutate({ operation: "unlink", paths: [path] }, async (txn) => {
        const { dir, name } = await locateParent(txn, path, "unlink");
        const childId = await txn.child(dir.id, name);
        const child = childId === undefined ? undefined : await txn.node(childId);
        if (child === undefined) throw providerError("ENOENT", "unlink", { path });
        if (child.type === "directory") throw providerError("EISDIR", "unlink", { path });
        txn.unlink(dir.id, name);
        await destroy(txn, child);
        touch(txn, dir);
      }),

    rm: async ({ path, recursive, force }) =>
      mutate({ operation: "rm", paths: [path] }, async (txn) => {
        let found: Located;
        try {
          found = await locate(txn, path, "rm", { follow: false });
        } catch (error) {
          if (force) return;
          throw error;
        }
        if (found.node.type === "directory" && !recursive) {
          throw providerError("EISDIR", "rm", { path });
        }
        const { dir, name } = await locateParent(txn, path, "rm");
        txn.unlink(dir.id, name);
        await destroy(txn, found.node);
        touch(txn, dir);
      }),

    rename: async ({ from, to }) =>
      mutate({ operation: "rename", paths: [from, to] }, async (txn) => {
        const source = await locateParent(txn, from, "rename");
        const nodeId = await txn.child(source.dir.id, source.name);
        const node = nodeId === undefined ? undefined : await txn.node(nodeId);
        if (node === undefined) throw providerError("ENOENT", "rename", { path: from, dest: to });
        const destination = await locateParent(txn, to, "rename");
        if (node.type === "directory" && `${destination.full}/`.startsWith(`${source.full}/`)) {
          throw providerError("EINVAL", "rename", { path: from, dest: to });
        }
        const replacedId = await txn.child(destination.dir.id, destination.name);
        const replaced = replacedId === undefined ? undefined : await txn.node(replacedId);
        if (replaced?.type === "directory" && node.type !== "directory") {
          throw providerError("EISDIR", "rename", { path: from, dest: to });
        }
        if (replaced?.type === "directory" && (await txn.children(replaced.id)).length > 0) {
          throw providerError("ENOTEMPTY", "rename", { path: from, dest: to });
        }
        txn.unlink(source.dir.id, source.name);
        if (replaced !== undefined && replaced.id !== node.id) await destroy(txn, replaced);
        txn.link(destination.dir.id, destination.name, node.id);
        touch(txn, source.dir);
        if (destination.dir.id !== source.dir.id) touch(txn, destination.dir);
      }),

    copyFile: async ({ from, to }) => {
      const change: Change = { operation: "copyFile", paths: [from, to] };

      return mutate(change, async (txn) => {
        const { node } = await fileAt(txn, from, "copyfile");
        change.created = await store(txn, {
          path: to,
          data: await txn.data(node.id),
          flag: "w",
          mode: node.mode,
        });
      });
    },

    symlink: async ({ target, path }) =>
      mutate({ operation: "symlink", paths: [path] }, async (txn) => {
        const { dir, name } = await locateParent(txn, path, "symlink");
        if ((await txn.child(dir.id, name)) !== undefined) {
          throw providerError("EEXIST", "symlink", { path });
        }
        const id = await txn.newId();
        const node = fresh(id, "symlink", LINK_MODE);
        node.target = target;
        txn.putNode(node);
        txn.link(dir.id, name, id);
        touch(txn, dir);
      }),

    readlink: async ({ path }) =>
      read(async (txn) => {
        const { node } = await locate(txn, path, "readlink", { follow: false });
        if (node.type !== "symlink") throw providerError("EINVAL", "readlink", { path });

        return node.target;
      }),

    realpath: async ({ path }) => read(async (txn) => (await locate(txn, path, "realpath")).full),

    chmod: async ({ path, mode }) =>
      mutate({ operation: "chmod", paths: [path] }, async (txn) => {
        const { node } = await locate(txn, path, "chmod");
        node.mode = mode;
        node.ctimeMs = Date.now();
        txn.putNode(node);
      }),

    utimes: async ({ path, atimeMs, mtimeMs }) =>
      mutate({ operation: "utimes", paths: [path] }, async (txn) => {
        const { node } = await locate(txn, path, "utime");
        node.atimeMs = atimeMs;
        node.mtimeMs = mtimeMs;
        txn.putNode(node);
      }),

    link: async ({ existing, path }) =>
      mutate({ operation: "link", paths: [existing, path] }, async (txn) => {
        const { node } = await locate(txn, existing, "link", { follow: false });
        if (node.type === "directory") {
          throw providerError("EPERM", "link", { path: existing, dest: path });
        }
        const { dir, name } = await locateParent(txn, path, "link");
        if ((await txn.child(dir.id, name)) !== undefined) {
          throw providerError("EEXIST", "link", { path: existing, dest: path });
        }
        txn.link(dir.id, name, node.id);
        txn.putNode({ ...node, nlink: node.nlink + 1 });
        touch(txn, dir);
      }),

    lutimes: async ({ path, atimeMs, mtimeMs }) =>
      mutate({ operation: "lutimes", paths: [path] }, async (txn) => {
        const { node } = await locate(txn, path, "lutime", { follow: false });
        txn.putNode({ ...node, atimeMs, mtimeMs });
      }),

    statfs: async ({ path }) =>
      read(async (txn) => {
        await locate(txn, path, "statfs");
        const nodes = await txn.allNodes();
        const used = Math.ceil(
          nodes.reduce((sum, node) => sum + (node.type === "file" ? node.size : 0), 0) / BLOCK_SIZE,
        );

        return {
          blockSize: BLOCK_SIZE,
          blocks: TOTAL_BLOCKS,
          blocksFree: Math.max(0, TOTAL_BLOCKS - used),
          blocksAvailable: Math.max(0, TOTAL_BLOCKS - used),
          files: TOTAL_FILES,
          filesFree: Math.max(0, TOTAL_FILES - nodes.length),
        };
      }),
    watch: async ({ path, recursive }) => {
      await read(async (txn) => locate(txn, path, "watch"));

      return {
        id: watches.start((await read(async (txn) => locate(txn, path, "watch"))).full, recursive),
      };
    },

    changes: async ({ id, cursor }) => Promise.resolve(watches.read(id, cursor)),

    unwatch: async ({ id }) => {
      watches.end(id);

      return Promise.resolve(undefined);
    },

    truncate: async ({ path, length }) =>
      mutate({ operation: "truncate", paths: [path] }, async (txn) => {
        const { node } = await fileAt(txn, path, "open");
        txn.putData(node.id, resized(await txn.data(node.id), length));
        node.size = length;
        touch(txn, node);
      }),

    mkdtemp: async ({ prefix }) => {
      const suffix = Math.random()
        .toString(RADIX)
        .slice(2, 2 + TEMP_SUFFIX_LENGTH)
        .padEnd(TEMP_SUFFIX_LENGTH, "0");
      const path = resolveFrom("/", prefix + suffix);
      await operations.mkdir({ path, recursive: true });

      return path;
    },

    open: async ({ path, flags, mode }) => {
      const access = accessOf(flags);
      const change: Change = { operation: "open", paths: [path] };
      const opened = await write(change, async (txn) => {
        let located: Located | undefined;
        try {
          located = await locate(txn, path, "open");
        } catch (error) {
          if (!access.create) throw error;
        }
        if (located !== undefined && access.exclusive && access.create) {
          throw providerError("EEXIST", "open", { path });
        }
        if (located === undefined) {
          change.created = await store(txn, {
            path,
            data: new Uint8Array(0),
            flag: "w",
            mode: mode ?? FILE_MODE,
          });
          located = await locate(txn, path, "open");
        } else if (located.node.type === "file" && access.truncate) {
          txn.putData(located.node.id, new Uint8Array(0));
          located.node.size = 0;
          touch(txn, located.node);
        }
        if (located.node.type === "symlink") throw providerError("EINVAL", "open", { path });
        if (located.node.type === "directory" && access.writable) {
          throw providerError("EISDIR", "open", { path });
        }

        return located.node.id;
      });
      const fd = nextDescriptor++;
      descriptors.set(fd, {
        id: opened,
        path,
        position: 0,
        readable: access.readable,
        writable: access.writable,
        append: access.append,
      });
      references.set(opened, (references.get(opened) ?? 0) + 1);

      return fd;
    },

    close: async ({ fd }) => {
      const file = descriptor(fd, "close");
      descriptors.delete(fd);
      const left = (references.get(file.id) ?? 1) - 1;
      if (left > 0) {
        references.set(file.id, left);

        return;
      }
      references.delete(file.id);
      if (orphans.delete(file.id)) {
        await inTransaction(database, "readwrite", keyRange, async (txn) => {
          txn.deleteNode(file.id);

          return Promise.resolve();
        });
      }
    },

    read: async ({ fd, length, position }) => {
      const file = descriptor(fd, "read");
      if (!file.readable) throw providerError("EBADF", "read", { path: file.path });

      return read(async (txn) => {
        const node = await nodeOf(txn, file, "read");
        if (node.type === "directory") throw providerError("EISDIR", "read", { path: file.path });
        const at = position ?? file.position;
        const chunk = (await txn.data(node.id)).slice(at, at + length);
        if (position === null) file.position += chunk.length;

        return chunk;
      });
    },

    write: async ({ fd, data, position }) => {
      const file = descriptor(fd, "write");
      if (!file.writable) throw providerError("EBADF", "write", { path: file.path });

      return write({ operation: "write", paths: [file.path] }, async (txn) => {
        const node = await nodeOf(txn, file, "write");
        if (node.type !== "file") throw providerError("EISDIR", "write", { path: file.path });
        const previous = await txn.data(node.id);
        const at = file.append ? previous.length : (position ?? file.position);
        const merged = new Uint8Array(Math.max(previous.length, at + data.length));
        merged.set(previous);
        merged.set(data, at);
        txn.putData(node.id, merged);
        node.size = merged.length;
        touch(txn, node);
        if (position === null || file.append) file.position = at + data.length;

        return data.length;
      });
    },

    fstat: async ({ fd }) => {
      const file = descriptor(fd, "fstat");

      return read(async (txn) => describe(await nodeOf(txn, file, "fstat")));
    },

    ftruncate: async ({ fd, length }) => {
      const file = descriptor(fd, "ftruncate");

      return mutate({ operation: "ftruncate", paths: [file.path] }, async (txn) => {
        const node = await nodeOf(txn, file, "ftruncate");
        if (node.type !== "file") throw providerError("EISDIR", "ftruncate", { path: file.path });
        txn.putData(node.id, resized(await txn.data(node.id), length));
        node.size = length;
        touch(txn, node);
      });
    },

    onChange: (listener) => {
      listeners.add(listener);

      return () => {
        listeners.delete(listener);
      };
    },
  };

  return {
    ...operations,
    disconnect: () => {
      closed = true;
      watches.endAll();
      stopListening();
      descriptors.clear();
      references.clear();
    },
  };
}
