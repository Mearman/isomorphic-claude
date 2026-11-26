/**
 * The in-memory file system as the contract's `fs` capability, in its sync form. Every operation takes absolute paths, fails with a `ProviderError` carrying the POSIX code a real file system would give, and has no state beyond its tree and its descriptor table.
 */
import { providerError } from "providers-contract/errors.ts";
import type { StatData } from "providers-contract/operations.ts";
import type { RequestOf, SyncFileSystem } from "providers-contract/provider.ts";
import { resolveFrom, segmentsOf } from "providers-contract/paths.ts";
import { Watches } from "providers-contract/watches.ts";
import type { WatchEvent } from "providers-contract/watches.ts";
import { SHIM_MARKER, SHIM_PROGRAM_MODE } from "./shim-program.ts";
import { DIRECTORY_MODE, FILE_MODE, Tree, UMASK } from "./tree.ts";
import type { DirNode, FileNode, Located, TreeNode } from "./tree.ts";

const FIRST_DESCRIPTOR = 3;
const TEMP_SUFFIX_LENGTH = 6;
const RADIX = 36;
const OWNER_ID = 1000;
/** The block size, and the blocks and file slots the in-memory file system reports having: a plausible disk, not a limit. */
const BLOCK_SIZE = 4096;
const TOTAL_BLOCKS = 2_000_000;
const TOTAL_FILES = 1_000_000;

/** The bytes the files below a directory hold. */
function totalBytes(node: TreeNode): number {
  if (node.type === "file") return node.data.length;
  if (node.type !== "directory") return 0;

  return [...node.children.values()].reduce((sum, child) => sum + totalBytes(child), 0);
}

/** The nodes in a tree, the directory itself included. */
function countNodes(node: TreeNode): number {
  if (node.type !== "directory") return 1;

  return 1 + [...node.children.values()].reduce((sum, child) => sum + countNodes(child), 0);
}

/** The size POSIX reports for a directory: one block. */
const DIRECTORY_SIZE = 4096;

/** An open file: what it refers to, where the next read or write happens, and what it may do. */
interface OpenFile {
  node: FileNode | DirNode;
  path: string;
  position: number;
  readable: boolean;
  writable: boolean;
  append: boolean;
}

/** The file system and what only the memory provider offers beside the contract. */
export interface MemoryFileSystem extends SyncFileSystem {
  /** Creates each file of `files` (absolute path to text or bytes) and the directories above it; a file holding the shim marker is made executable (see `shim-program.ts`). */
  seed: (files: Readonly<Record<string, string | Uint8Array>>) => void;
  /** Every regular file of the tree, by absolute path. */
  dump: () => Record<string, Uint8Array>;
}

/** The type the contract reports for a node. */
const typeOf = (node: TreeNode): StatData["type"] => node.type;

/** The size a node reports: a file's bytes, a link's target text, a directory's block. */
function sizeOf(node: TreeNode): number {
  if (node.type === "file") return node.data.length;

  return node.type === "symlink" ? node.target.length : DIRECTORY_SIZE;
}

/** The contract's description of a node. */
function describe(node: TreeNode): StatData {
  return {
    type: typeOf(node),
    mode: node.mode,
    size: sizeOf(node),
    uid: OWNER_ID,
    gid: OWNER_ID,
    ino: node.ino,
    nlink: node.type === "directory" ? 2 : node.type === "file" ? node.nlink : 1,
    atimeMs: node.atimeMs,
    mtimeMs: node.mtimeMs,
    ctimeMs: node.ctimeMs,
    birthtimeMs: node.birthtimeMs,
  };
}

/** What a set of Node open flags allows. */
function accessOf(flags: RequestOf<"fs", "open">["flags"]): {
  readable: boolean;
  writable: boolean;
  append: boolean;
  create: boolean;
  truncate: boolean;
  exclusive: boolean;
} {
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

/** A new, empty in-memory file system. */
export function createMemoryFileSystem(): MemoryFileSystem {
  const tree = new Tree();
  const descriptors = new Map<number, OpenFile>();
  let nextDescriptor = FIRST_DESCRIPTOR;

  const watches = new Watches();
  /** Tells the open watches about a path. */
  const emit = (event: WatchEvent, path: string): void => {
    watches.deliver(event, path);
  };
  /** Tells them about a file written at `path`: both events when it was just made. */
  const emitWrite = (path: string, created: boolean): void => {
    if (created) emit("rename", path);
    emit("change", path);
  };
  /** Whether something is at `path` (a symlink counts as itself). */
  const present = (path: string): boolean => {
    try {
      tree.locate(path, "stat", { follow: false });

      return true;
    } catch {
      return false;
    }
  };

  const touch = (node: TreeNode): void => {
    node.mtimeMs = tree.now();
    node.ctimeMs = node.mtimeMs;
  };

  /** The file a path names, for reading or writing: a directory is EISDIR, reported under `syscall`. */
  const fileAt = (path: string, syscall: string): { node: FileNode; full: string } => {
    const { node, full } = tree.locate(path, syscall);
    if (node.type === "directory") throw providerError("EISDIR", syscall, { path });
    if (node.type !== "file") throw providerError("EINVAL", syscall, { path });

    return { node, full };
  };

  const descriptor = (fd: number, syscall: string): OpenFile => {
    const file = descriptors.get(fd);
    if (file === undefined) throw providerError("EBADF", syscall, { path: String(fd) });

    return file;
  };

  /** Creates a file at `path` holding `data`, or replaces the contents of the one there. */
  const store = (path: string, data: Uint8Array, flag: "w" | "a" | "wx", mode: number): void => {
    const { dir, name, full } = tree.locateParent(path, "open");
    if (name === "") throw providerError("EISDIR", "open", { path });
    let existing: TreeNode | undefined = dir.children.get(name);
    if (existing?.type === "symlink") existing = tree.locate(path, "open").node;
    if (existing?.type === "directory") throw providerError("EISDIR", "open", { path });
    if (existing !== undefined && flag === "wx") throw providerError("EEXIST", "open", { path });
    if (existing === undefined) {
      dir.children.set(name, tree.file(mode & ~UMASK, Uint8Array.from(data)));
      touch(dir);

      return;
    }
    if (existing.type !== "file") throw providerError("EINVAL", "open", { path: full });
    if (flag === "a") {
      const merged = new Uint8Array(existing.data.length + data.length);
      merged.set(existing.data);
      merged.set(data, existing.data.length);
      existing.data = merged;
    } else existing.data = Uint8Array.from(data);
    touch(existing);
  };

  /** Counts a name of a file as gone. */
  const forget = (node: TreeNode): void => {
    if (node.type === "file") node.nlink -= 1;
  };

  /** Removes `path` from its directory, whatever it is. */
  const detach = (path: string, syscall: string): TreeNode => {
    const { dir, name } = tree.locateParent(path, syscall);
    const child = dir.children.get(name);
    if (child === undefined) throw providerError("ENOENT", syscall, { path });
    dir.children.delete(name);
    forget(child);
    touch(dir);

    return child;
  };

  const mkdirOne = (parts: readonly string[], index: number, mode: number): DirNode => {
    const path = `/${parts.slice(0, index + 1).join("/")}`;
    const { dir, name } = tree.locateParent(path, "mkdir");
    const created = tree.directory(mode & ~UMASK);
    dir.children.set(name, created);
    touch(dir);
    emit("rename", path);

    return created;
  };

  const fileSystem: MemoryFileSystem = {
    stat: ({ path, follow }) =>
      describe(tree.locate(path, follow ? "stat" : "lstat", { follow }).node),

    readFile: ({ path }) => {
      const { node } = fileAt(path, "open");
      node.atimeMs = tree.now();

      return Uint8Array.from(node.data);
    },

    writeFile: ({ path, data, flag, mode }) => {
      const created = !present(path);
      store(path, data, flag, mode ?? FILE_MODE);
      emitWrite(path, created);
    },

    readdir: ({ path }) => {
      const { node } = tree.locate(path, "scandir");
      if (node.type !== "directory") throw providerError("ENOTDIR", "scandir", { path });

      return [...node.children.entries()]
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([name, child]) => ({ name, type: typeOf(child) }));
    },

    mkdir: ({ path, recursive, mode }) => {
      const parts = segmentsOf(path);
      const permissions = mode ?? DIRECTORY_MODE;
      let made: string | undefined;
      let current: DirNode = tree.root;
      for (const [index, name] of parts.entries()) {
        const isLast = index === parts.length - 1;
        let child: TreeNode | undefined = current.children.get(name);
        if (child?.type === "symlink") {
          child = tree.locate(`/${parts.slice(0, index + 1).join("/")}`, "mkdir").node;
        }
        if (child === undefined) {
          if (!recursive && !isLast) throw providerError("ENOENT", "mkdir", { path });
          child = mkdirOne(parts, index, permissions);
          made ??= `/${parts.slice(0, index + 1).join("/")}`;
        } else if (isLast && !recursive) throw providerError("EEXIST", "mkdir", { path });
        else if (child.type !== "directory") {
          throw providerError(isLast ? "EEXIST" : "ENOTDIR", "mkdir", { path });
        }
        current = child;
      }

      return recursive ? made : undefined;
    },

    rmdir: ({ path }) => {
      const { dir, name } = tree.locateParent(path, "rmdir");
      const child = dir.children.get(name);
      if (child === undefined) throw providerError("ENOENT", "rmdir", { path });
      if (child.type !== "directory") throw providerError("ENOTDIR", "rmdir", { path });
      if (child.children.size > 0) throw providerError("ENOTEMPTY", "rmdir", { path });
      dir.children.delete(name);
      touch(dir);
      emit("rename", path);
    },

    unlink: ({ path }) => {
      const { dir, name } = tree.locateParent(path, "unlink");
      const child = dir.children.get(name);
      if (child === undefined) throw providerError("ENOENT", "unlink", { path });
      if (child.type === "directory") throw providerError("EISDIR", "unlink", { path });
      dir.children.delete(name);
      forget(child);
      touch(dir);
      emit("rename", path);
    },

    rm: ({ path, recursive, force }) => {
      let found: Located;
      try {
        found = tree.locate(path, "rm", { follow: false });
      } catch (error) {
        if (force) return;
        throw error;
      }
      if (found.node.type === "directory" && !recursive)
        throw providerError("EISDIR", "rm", { path });
      detach(path, "rm");
      emit("rename", path);
    },

    rename: ({ from, to }) => {
      const source = tree.locateParent(from, "rename");
      const node = source.dir.children.get(source.name);
      if (node === undefined) throw providerError("ENOENT", "rename", { path: from, dest: to });
      const destination = tree.locateParent(to, "rename");
      if (node.type === "directory" && `${destination.full}/`.startsWith(`${source.full}/`)) {
        throw providerError("EINVAL", "rename", { path: from, dest: to });
      }
      const replaced = destination.dir.children.get(destination.name);
      if (replaced?.type === "directory" && node.type !== "directory") {
        throw providerError("EISDIR", "rename", { path: from, dest: to });
      }
      if (replaced?.type === "directory" && replaced.children.size > 0) {
        throw providerError("ENOTEMPTY", "rename", { path: from, dest: to });
      }
      source.dir.children.delete(source.name);
      if (replaced !== undefined && replaced !== node) forget(replaced);
      destination.dir.children.set(destination.name, node);
      touch(source.dir);
      touch(destination.dir);
      emit("rename", from);
      emit("rename", to);
    },

    copyFile: ({ from, to }) => {
      const { node } = fileAt(from, "copyfile");
      const created = !present(to);
      store(to, node.data, "w", node.mode);
      emitWrite(to, created);
    },

    symlink: ({ target, path }) => {
      const { dir, name } = tree.locateParent(path, "symlink");
      if (dir.children.has(name)) throw providerError("EEXIST", "symlink", { path });
      dir.children.set(name, tree.link(target));
      touch(dir);
      emit("rename", path);
    },

    readlink: ({ path }) => {
      const { node } = tree.locate(path, "readlink", { follow: false });
      if (node.type !== "symlink") throw providerError("EINVAL", "readlink", { path });

      return node.target;
    },

    realpath: ({ path }) => tree.locate(path, "realpath").full,

    chmod: ({ path, mode }) => {
      const { node } = tree.locate(path, "chmod");
      node.mode = mode;
      node.ctimeMs = tree.now();
      emit("change", path);
    },

    utimes: ({ path, atimeMs, mtimeMs }) => {
      const { node } = tree.locate(path, "utime");
      node.atimeMs = atimeMs;
      node.mtimeMs = mtimeMs;
      emit("change", path);
    },

    link: ({ existing, path }) => {
      const { node } = tree.locate(existing, "link", { follow: false });
      if (node.type === "directory")
        throw providerError("EPERM", "link", { path: existing, dest: path });
      const { dir, name } = tree.locateParent(path, "link");
      if (dir.children.has(name))
        throw providerError("EEXIST", "link", { path: existing, dest: path });
      dir.children.set(name, node);
      if (node.type === "file") node.nlink += 1;
      touch(dir);
      emit("rename", path);
    },

    lutimes: ({ path, atimeMs, mtimeMs }) => {
      const { node } = tree.locate(path, "lutime", { follow: false });
      node.atimeMs = atimeMs;
      node.mtimeMs = mtimeMs;
      emit("change", path);
    },

    statfs: ({ path }) => {
      tree.locate(path, "statfs");
      const used = Math.ceil(totalBytes(tree.root) / BLOCK_SIZE);

      return {
        blockSize: BLOCK_SIZE,
        blocks: TOTAL_BLOCKS,
        blocksFree: Math.max(0, TOTAL_BLOCKS - used),
        blocksAvailable: Math.max(0, TOTAL_BLOCKS - used),
        files: TOTAL_FILES,
        filesFree: Math.max(0, TOTAL_FILES - countNodes(tree.root)),
      };
    },

    truncate: ({ path, length }) => {
      const { node } = fileAt(path, "open");
      node.data = resized(node.data, length);
      touch(node);
      emit("change", path);
    },

    mkdtemp: ({ prefix }) => {
      const suffix = Math.random()
        .toString(RADIX)
        .slice(2, 2 + TEMP_SUFFIX_LENGTH)
        .padEnd(TEMP_SUFFIX_LENGTH, "0");
      const path = resolveFrom("/", prefix + suffix);
      fileSystem.mkdir({ path, recursive: true });

      return path;
    },

    open: ({ path, flags, mode }) => {
      const access = accessOf(flags);
      let located: Located | undefined;
      try {
        located = tree.locate(path, "open");
      } catch (error) {
        if (!access.create) throw error;
      }
      if (located !== undefined && access.exclusive && access.create) {
        throw providerError("EEXIST", "open", { path });
      }
      if (located === undefined) {
        store(path, new Uint8Array(0), "w", mode ?? FILE_MODE);
        located = tree.locate(path, "open");
        emitWrite(path, true);
      } else if (located.node.type === "file" && access.truncate) {
        located.node.data = new Uint8Array(0);
        touch(located.node);
        emit("change", path);
      }
      if (located.node.type === "symlink") throw providerError("EINVAL", "open", { path });
      if (located.node.type === "directory" && access.writable) {
        throw providerError("EISDIR", "open", { path });
      }
      const fd = nextDescriptor++;
      descriptors.set(fd, {
        node: located.node,
        path,
        position: 0,
        readable: access.readable,
        writable: access.writable,
        append: access.append,
      });

      return fd;
    },

    close: ({ fd }) => {
      descriptor(fd, "close");
      descriptors.delete(fd);
    },

    read: ({ fd, length, position }) => {
      const file = descriptor(fd, "read");
      if (!file.readable) throw providerError("EBADF", "read", { path: file.path });
      if (file.node.type === "directory")
        throw providerError("EISDIR", "read", { path: file.path });
      const at = position ?? file.position;
      const chunk = file.node.data.slice(at, at + length);
      if (position === null) file.position += chunk.length;
      file.node.atimeMs = tree.now();

      return chunk;
    },

    write: ({ fd, data, position }) => {
      const file = descriptor(fd, "write");
      if (!file.writable) throw providerError("EBADF", "write", { path: file.path });
      if (file.node.type !== "file") throw providerError("EISDIR", "write", { path: file.path });
      const previous = file.node.data;
      const at = file.append ? previous.length : (position ?? file.position);
      const merged = new Uint8Array(Math.max(previous.length, at + data.length));
      merged.set(previous);
      merged.set(data, at);
      file.node.data = merged;
      if (position === null || file.append) file.position = at + data.length;
      touch(file.node);
      emit("change", file.path);

      return data.length;
    },

    fstat: ({ fd }) => describe(descriptor(fd, "fstat").node),

    ftruncate: ({ fd, length }) => {
      const file = descriptor(fd, "ftruncate");
      if (file.node.type !== "file")
        throw providerError("EISDIR", "ftruncate", { path: file.path });
      file.node.data = resized(file.node.data, length);
      touch(file.node);
      emit("change", file.path);
    },

    watch: ({ path, recursive }) => ({
      id: watches.start(tree.locate(path, "watch").full, recursive),
    }),

    changes: ({ id, cursor }) => watches.read(id, cursor),

    unwatch: ({ id }) => {
      watches.end(id);
    },

    seed: (files) => {
      for (const [path, content] of Object.entries(files)) {
        const directory = path.slice(0, path.lastIndexOf("/")) || "/";
        fileSystem.mkdir({ path: directory, recursive: true });
        fileSystem.writeFile({
          path,
          data:
            typeof content === "string"
              ? new TextEncoder().encode(content)
              : Uint8Array.from(content),
          flag: "w",
        });
        if (content === SHIM_MARKER) fileSystem.chmod({ path, mode: SHIM_PROGRAM_MODE });
      }
    },

    dump: () => {
      const files: Record<string, Uint8Array> = {};
      const visit = (directory: DirNode, prefix: string): void => {
        for (const [name, child] of directory.children) {
          const full = `${prefix === "/" ? "" : prefix}/${name}`;
          if (child.type === "directory") visit(child, full);
          else if (child.type === "file") files[full] = child.data;
        }
      };
      visit(tree.root, "/");

      return files;
    },
  };

  return fileSystem;
}
