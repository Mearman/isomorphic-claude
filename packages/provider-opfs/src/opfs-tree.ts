/**
 * POSIX metadata state, inode lookups with symlink resolution, and mutation wrapper for the OPFS file system.
 */
import { isProviderError, providerError } from "providers-contract/errors.ts";
import type { StatData } from "providers-contract/operations.ts";
import { resolveFrom, segmentsOf } from "providers-contract/paths.ts";
import type { RequestOf } from "providers-contract/provider.ts";

/** Permission bits of a new directory before applying the umask. */
export const DIRECTORY_MODE = 0o777;
/** Permission bits of a new regular file before applying the umask. */
export const FILE_MODE = 0o666;
/** Permission bits of a symlink. */
export const LINK_MODE = 0o777;
/** Default process umask cleared on newly created files and directories. */
export const UMASK = 0o022;
/** POSIX reported block size and directory byte size. */
export const BLOCK_SIZE = 4096;
/** Default synthetic capacity when `navigator.storage.estimate()` is absent. */
export const DEFAULT_BLOCKS = 2_000_000;
export const DEFAULT_FILES = 1_000_000;
const OWNER_ID = 1000;
const DIR_NLINK = 2;
const SINGLE_NLINK = 1;
const MAX_LINKS = 40;
const INITIAL_INO = 1;
const INITIAL_NEXT_INO = 2;
const INITIAL_NEXT_BLOB = 1;
const INITIAL_REVISION = 1;

/** Timestamps common to every inode record. */
export interface StoredTimes {
  atimeMs: number;
  mtimeMs: number;
  ctimeMs: number;
  birthtimeMs: number;
}

interface StoredNodeBase extends StoredTimes {
  readonly ino: number;
  readonly type: "directory" | "file" | "symlink";
  mode: number;
  readonly uid: number;
  readonly gid: number;
}

/** Directory inode record stored in `meta.json`. */
export interface StoredDirInode extends StoredNodeBase {
  readonly type: "directory";
  readonly children: Record<string, number>;
}

/** Regular file inode record referencing an OPFS blob file under `blobs/`. */
export interface StoredFileInode extends StoredNodeBase {
  readonly type: "file";
  nlink: number;
  size: number;
  blobId: string;
}

/** Symbolic link inode record storing its raw link target. */
export interface StoredSymlinkInode extends StoredNodeBase {
  readonly type: "symlink";
  readonly target: string;
}

/** Any inode persisted in `meta.json`. */
export type StoredInode = StoredDirInode | StoredFileInode | StoredSymlinkInode;

/** Serialised file system tree metadata for one OPFS session. */
export interface MetaState {
  revision: number;
  nextIno: number;
  nextBlobId: number;
  readonly rootIno: number;
  readonly inodes: Record<string, StoredInode>;
}

/** Result of resolving a path inside `MetaState`. */
export interface LocatedInode {
  readonly node: StoredInode;
  readonly full: string;
}

/** Result of resolving the parent directory holding the final path segment. */
export interface ParentDir {
  readonly dir: StoredDirInode;
  readonly name: string;
  readonly full: string;
}

/** Permissions derived from Node open flags. */
export interface OpenAccess {
  readonly readable: boolean;
  readonly writable: boolean;
  readonly append: boolean;
  readonly create: boolean;
  readonly truncate: boolean;
  readonly exclusive: boolean;
}

/** Current timestamp record. */
export function nowStamp(now = Date.now()): StoredTimes {
  return { atimeMs: now, mtimeMs: now, ctimeMs: now, birthtimeMs: now };
}

/** Creates an empty session metadata tree containing only root `/`. */
export function createEmptyMetaState(now = Date.now()): MetaState {
  const root: StoredDirInode = {
    ino: INITIAL_INO,
    type: "directory",
    mode: DIRECTORY_MODE & ~UMASK,
    uid: OWNER_ID,
    gid: OWNER_ID,
    ...nowStamp(now),
    children: {},
  };

  return {
    revision: INITIAL_REVISION,
    nextIno: INITIAL_NEXT_INO,
    nextBlobId: INITIAL_NEXT_BLOB,
    rootIno: INITIAL_INO,
    inodes: { [String(INITIAL_INO)]: root },
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function hasTimes(raw: Readonly<Record<string, unknown>>): boolean {
  return (
    typeof raw["atimeMs"] === "number" &&
    typeof raw["mtimeMs"] === "number" &&
    typeof raw["ctimeMs"] === "number" &&
    typeof raw["birthtimeMs"] === "number"
  );
}

function parseChildren(raw: unknown): Record<string, number> | undefined {
  if (!isRecord(raw)) return undefined;
  const children: Record<string, number> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value !== "number") return undefined;
    children[key] = value;
  }

  return children;
}

function parseInode(raw: unknown): StoredInode | undefined {
  if (
    !isRecord(raw) ||
    typeof raw["ino"] !== "number" ||
    typeof raw["mode"] !== "number" ||
    typeof raw["uid"] !== "number" ||
    typeof raw["gid"] !== "number" ||
    !hasTimes(raw)
  ) {
    return undefined;
  }
  const base = {
    ino: raw["ino"],
    mode: raw["mode"],
    uid: raw["uid"],
    gid: raw["gid"],
    atimeMs: Number(raw["atimeMs"]),
    mtimeMs: Number(raw["mtimeMs"]),
    ctimeMs: Number(raw["ctimeMs"]),
    birthtimeMs: Number(raw["birthtimeMs"]),
  };
  if (raw["type"] === "directory") {
    const children = parseChildren(raw["children"]);

    return children === undefined ? undefined : { ...base, type: "directory", children };
  }
  if (
    raw["type"] === "file" &&
    typeof raw["nlink"] === "number" &&
    typeof raw["size"] === "number" &&
    typeof raw["blobId"] === "string"
  ) {
    return {
      ...base,
      type: "file",
      nlink: raw["nlink"],
      size: raw["size"],
      blobId: raw["blobId"],
    };
  }
  if (raw["type"] === "symlink" && typeof raw["target"] === "string") {
    return { ...base, type: "symlink", target: raw["target"] };
  }

  return undefined;
}

/** Validates and parses UTF-8 JSON metadata read from OPFS. */
export function parseMetaState(bytes: Uint8Array): MetaState {
  const raw: unknown = JSON.parse(new TextDecoder().decode(bytes));
  if (
    !isRecord(raw) ||
    typeof raw["revision"] !== "number" ||
    typeof raw["nextIno"] !== "number" ||
    typeof raw["nextBlobId"] !== "number" ||
    typeof raw["rootIno"] !== "number" ||
    !isRecord(raw["inodes"])
  ) {
    throw providerError("EIO", "meta");
  }
  const inodes: Record<string, StoredInode> = {};
  for (const [key, value] of Object.entries(raw["inodes"])) {
    const parsed = parseInode(value);
    if (parsed === undefined) throw providerError("EIO", "meta");
    inodes[key] = parsed;
  }
  if (inodes[String(raw["rootIno"])]?.type !== "directory") {
    throw providerError("EIO", "meta");
  }

  return {
    revision: raw["revision"],
    nextIno: raw["nextIno"],
    nextBlobId: raw["nextBlobId"],
    rootIno: raw["rootIno"],
    inodes,
  };
}

/** Converts a `StoredInode` into the contract's `StatData`. */
export function describeInode(node: Readonly<StoredInode>): StatData {
  return {
    type: node.type,
    mode: node.mode,
    size:
      node.type === "file" ? node.size : node.type === "symlink" ? node.target.length : BLOCK_SIZE,
    uid: node.uid,
    gid: node.gid,
    ino: node.ino,
    nlink: node.type === "directory" ? DIR_NLINK : node.type === "file" ? node.nlink : SINGLE_NLINK,
    atimeMs: node.atimeMs,
    mtimeMs: node.mtimeMs,
    ctimeMs: node.ctimeMs,
    birthtimeMs: node.birthtimeMs,
  };
}

/** Decodes Node `open` flags into read/write/create permissions. */
export function accessOfFlags(flags: RequestOf<"fs", "open">["flags"]): OpenAccess {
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

/** Mutable wrapper owning one loaded `MetaState` snapshot so all tree edits flow through methods without mutating function parameters. */
export class MetaTree {
  readonly state: MetaState;

  constructor(state: MetaState) {
    this.state = state;
  }

  encode(): Uint8Array {
    this.state.revision += 1;

    return new TextEncoder().encode(JSON.stringify(this.state));
  }

  inode(ino: number): StoredInode | undefined {
    return this.state.inodes[String(ino)];
  }

  rootDir(syscall: string, path = "/"): StoredDirInode {
    const root = this.inode(this.state.rootIno);
    if (root?.type !== "directory") throw providerError("EIO", syscall, { path });

    return root;
  }

  child(dir: Readonly<StoredDirInode>, name: string): StoredInode | undefined {
    const id = dir.children[name];

    return id === undefined ? undefined : this.inode(id);
  }

  touch(ino: number, now = Date.now()): void {
    const node = this.inode(ino);
    if (node === undefined) return;
    node.mtimeMs = now;
    node.ctimeMs = now;
  }

  touchAccess(ino: number, now = Date.now()): void {
    const node = this.inode(ino);
    if (node !== undefined) node.atimeMs = now;
  }

  setMode(ino: number, mode: number, now = Date.now()): void {
    const node = this.inode(ino);
    if (node === undefined) return;
    node.mode = mode;
    node.ctimeMs = now;
  }

  setTimes(ino: number, times: Readonly<{ atimeMs: number; mtimeMs: number }>): void {
    const node = this.inode(ino);
    if (node === undefined) return;
    node.atimeMs = times.atimeMs;
    node.mtimeMs = times.mtimeMs;
  }

  setFileSize(ino: number, size: number, now = Date.now()): void {
    const node = this.inode(ino);
    if (node?.type !== "file") return;
    node.size = size;
    node.mtimeMs = now;
    node.ctimeMs = now;
  }

  incrementLink(ino: number): void {
    const node = this.inode(ino);
    if (node?.type === "file") node.nlink += 1;
  }

  createDirectory(parentIno: number, name: string, mode: number): StoredDirInode {
    const ino = this.state.nextIno++;
    const dir: StoredDirInode = {
      ino,
      type: "directory",
      mode,
      uid: OWNER_ID,
      gid: OWNER_ID,
      ...nowStamp(),
      children: {},
    };
    this.state.inodes[String(ino)] = dir;
    this.linkEntry(parentIno, name, ino);

    return dir;
  }

  allocateFile(options: Readonly<{ mode: number; size: number }>): StoredFileInode {
    const ino = this.state.nextIno++;
    const blobId = `b${String(this.state.nextBlobId++)}`;

    return {
      ino,
      type: "file",
      mode: options.mode,
      uid: OWNER_ID,
      gid: OWNER_ID,
      ...nowStamp(),
      nlink: 1,
      size: options.size,
      blobId,
    };
  }

  attachNewFile(parentIno: number, name: string, file: Readonly<StoredFileInode>): void {
    this.state.inodes[String(file.ino)] = { ...file };
    this.linkEntry(parentIno, name, file.ino);
  }

  createSymlink(parentIno: number, name: string, target: string): StoredSymlinkInode {
    const ino = this.state.nextIno++;
    const node: StoredSymlinkInode = {
      ino,
      type: "symlink",
      mode: LINK_MODE,
      uid: OWNER_ID,
      gid: OWNER_ID,
      ...nowStamp(),
      target,
    };
    this.state.inodes[String(ino)] = node;
    this.linkEntry(parentIno, name, ino);

    return node;
  }

  linkEntry(parentIno: number, name: string, childIno: number): void {
    const parent = this.inode(parentIno);
    if (parent?.type !== "directory") return;
    parent.children[name] = childIno;
    this.touch(parentIno);
  }

  unlinkEntry(parentIno: number, name: string): void {
    const parent = this.inode(parentIno);
    if (parent?.type !== "directory") return;
    Reflect.deleteProperty(parent.children, name);
    this.touch(parentIno);
  }

  deleteInode(ino: number): void {
    Reflect.deleteProperty(this.state.inodes, String(ino));
  }

  detachSubtree(ino: number, isPinned: (id: number) => boolean): string[] {
    const node = this.inode(ino);
    if (node === undefined) return [];
    const deadBlobs: string[] = [];
    if (node.type === "directory") {
      for (const childId of Object.values(node.children)) {
        deadBlobs.push(...this.detachSubtree(childId, isPinned));
      }
      this.deleteInode(ino);

      return deadBlobs;
    }
    if (node.type === "file") {
      node.nlink -= 1;
      if (node.nlink <= 0 && !isPinned(ino)) {
        this.deleteInode(ino);
        deadBlobs.push(node.blobId);
      }

      return deadBlobs;
    }
    this.deleteInode(ino);

    return deadBlobs;
  }

  locate(
    absolute: string,
    syscall: string,
    options: Readonly<{ follow?: boolean; links?: number }> = {},
  ): LocatedInode {
    const { follow = true, links = 0 } = options;
    if (links > MAX_LINKS) throw providerError("ELOOP", syscall, { path: absolute });
    const parts = segmentsOf(absolute);
    let node: StoredInode = this.rootDir(syscall, absolute);
    let full = "";
    const last = parts.length - 1;
    for (const [index, name] of parts.entries()) {
      if (node.type !== "directory") throw providerError("ENOTDIR", syscall, { path: absolute });
      full += `/${name}`;
      const child = this.child(node, name);
      if (child === undefined) throw providerError("ENOENT", syscall, { path: absolute });
      node = child;
      if (node.type === "symlink" && (follow || index < last)) {
        const rest = index < last ? `/${parts.slice(index + 1).join("/")}` : "";
        const base = full.slice(0, full.lastIndexOf("/")) || "/";

        return this.locate(`${resolveFrom(base, node.target)}${rest}`, syscall, {
          follow,
          links: links + 1,
        });
      }
    }

    return { node, full: full || "/" };
  }

  locateParent(absolute: string, syscall: string, links = 0): ParentDir {
    if (links > MAX_LINKS) throw providerError("ELOOP", syscall, { path: absolute });
    const parts = segmentsOf(absolute);
    let node = this.rootDir(syscall, absolute);
    let full = "";
    const last = parts.length - 1;
    for (const [index, name] of parts.entries()) {
      full += `/${name}`;
      if (index === last) return { dir: node, name, full };
      const child = this.child(node, name);
      if (child === undefined) throw providerError("ENOENT", syscall, { path: absolute });
      if (child.type === "symlink") {
        const rest = parts.slice(index + 1).join("/");
        const base = full.slice(0, full.lastIndexOf("/")) || "/";

        return this.locateParent(`${resolveFrom(base, child.target)}/${rest}`, syscall, links + 1);
      }
      if (child.type !== "directory") throw providerError("ENOTDIR", syscall, { path: absolute });
      node = child;
    }

    return { dir: node, name: "", full: full || "/" };
  }

  measure(): { readonly bytes: number; readonly nodes: number } {
    let bytes = 0;
    let nodes = 0;
    for (const inode of Object.values(this.state.inodes)) {
      if (inode.type === "file" && inode.nlink > 0) {
        bytes += inode.size;
        nodes += 1;
      } else if (inode.type !== "file") {
        nodes += 1;
      }
    }

    return { bytes, nodes };
  }

  requireFile(
    path: string,
    syscall: string,
  ): { readonly node: StoredFileInode; readonly full: string } {
    const { node, full } = this.locate(path, syscall);
    if (node.type === "directory") throw providerError("EISDIR", syscall, { path });
    if (node.type !== "file") throw providerError("EINVAL", syscall, { path });

    return { node, full };
  }

  followWriteTarget(
    path: string,
    syscall: string,
  ): {
    readonly dir: StoredDirInode;
    readonly name: string;
    readonly full: string;
    readonly target: StoredInode | undefined;
    readonly targetPath: string;
    readonly existedBefore: boolean;
  } {
    const { dir, name, full } = this.locateParent(path, syscall);
    if (name === "") throw providerError("EISDIR", syscall, { path });
    const child = this.child(dir, name);
    if (child?.type !== "symlink") {
      return {
        dir,
        name,
        full,
        target: child,
        targetPath: full,
        existedBefore: child !== undefined,
      };
    }
    try {
      const resolved = this.locate(path, syscall);

      return {
        dir,
        name,
        full,
        target: resolved.node,
        targetPath: resolved.full,
        existedBefore: true,
      };
    } catch (error) {
      if (isProviderError(error) && error.data.code === "ENOENT") {
        return {
          dir,
          name,
          full,
          target: undefined,
          targetPath: full,
          existedBefore: false,
        };
      }
      throw error;
    }
  }

  mkdirAlong(
    path: string,
    mode: number,
    options: Readonly<{
      recursive: boolean;
      syscall: string;
      emit: (event: "rename", path: string) => void;
      markDirty: () => void;
    }>,
  ): string | undefined {
    const parts = segmentsOf(path);
    const { recursive, syscall, emit, markDirty } = options;
    if (parts.length === 0) {
      if (!recursive) throw providerError("EEXIST", syscall, { path });

      return undefined;
    }
    let made: string | undefined;
    let current = this.rootDir(syscall, path);
    for (const [index, name] of parts.entries()) {
      const isLast = index === parts.length - 1;
      let child = this.child(current, name);
      if (child?.type === "symlink") {
        child = this.locate(`/${parts.slice(0, index + 1).join("/")}`, syscall).node;
      }
      if (child === undefined) {
        if (!recursive && !isLast) throw providerError("ENOENT", syscall, { path });
        const createdPath = `/${parts.slice(0, index + 1).join("/")}`;
        const created = this.createDirectory(current.ino, name, mode & ~UMASK);
        markDirty();
        emit("rename", createdPath);
        child = created;
        made ??= createdPath;
      } else if (isLast && !recursive) {
        throw providerError("EEXIST", syscall, { path });
      } else if (child.type !== "directory") {
        throw providerError(isLast ? "EEXIST" : "ENOTDIR", syscall, { path });
      }
      current = child;
    }

    return recursive ? made : undefined;
  }
}
