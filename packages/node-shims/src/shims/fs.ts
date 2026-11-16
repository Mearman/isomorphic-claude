/**
 * Node's `fs` over an in-memory POSIX tree, for the browser. The tree is seeded from `globalThis.__VFS` (path to string or bytes) and can be snapshotted to OPFS by the host page through `globalThis.__VFS_DUMP`. Only what the extracted CLI and its tools call is implemented, with Node's error codes and Stats shapes so callers' error handling behaves as on a real file system. The tree and the synchronous core are in `fs/`; this module adds the callback and promise forms, streams and the default export.
 */
import { Buffer } from "buffer";
import path from "path-browserify";
import EventEmitter from "./events.ts";
import { hostLog } from "./host-log.ts";
import { closeDescriptor, fdGet, fdRead, fdWrite, openDescriptor } from "./fs/descriptors.ts";
import { callbackForm, promiseForm, settleLater, splitCallback } from "./fs/forms.ts";
import type { Callback } from "./fs/forms.ts";
import { FileHandle, ReadStream, WriteStream } from "./fs/handles.ts";
import type {
  DirNode,
  Encoding,
  FileNode,
  MkdirOptions,
  PathLike,
  ReadOptions,
  RemoveOptions,
  TreeNode,
  WriteData,
  WriteOptions,
} from "./fs/tree.ts";
import {
  abs,
  isFsError,
  isQuietMiss,
  locate,
  locateParent,
  mkErr,
  now,
  optionEncoding,
  output,
  rethrow,
  root,
  fsConstants,
  S_IFDIR,
  S_IFLNK,
  S_IFREG,
  stamp,
  toBytes,
  BLOCK_SIZE,
  OWNER_ID,
  SECTOR_SIZE,
} from "./fs/tree.ts";

declare global {
  /** The files the host page seeds the tree with, by absolute path. */
  var __VFS: Record<string, string | Uint8Array> | undefined;
  /** Returns every file of the tree by absolute path; installed when this module loads. */
  var __VFS_DUMP: (() => Record<string, Uint8Array>) | undefined;
}

/** Node's `fs.Stats`: sizes, times and the `is*` predicates of one node. Also used as the directory entry returned by `readdir` with file types. */
export class Stats {
  static ino = 1;

  dev = 1;

  ino: number;

  nlink = 1;

  uid = OWNER_ID;

  gid = OWNER_ID;

  rdev = 0;

  blksize = BLOCK_SIZE;

  mode: number;

  size: number;

  blocks: number;

  atimeMs: number;

  mtimeMs: number;

  ctimeMs: number;

  birthtimeMs: number;

  atime: Date;

  mtime: Date;

  ctime: Date;

  birthtime: Date;

  _t: TreeNode["type"];

  declare name?: string;

  declare parentPath?: string;

  declare path?: string;

  constructor(node: TreeNode) {
    this.ino = inodeOf(node);
    this.mode =
      (node.type === "dir" ? S_IFDIR : node.type === "link" ? S_IFLNK : S_IFREG) | node.mode;
    this.size =
      node.type === "file"
        ? node.data.length
        : node.type === "link"
          ? node.target.length
          : BLOCK_SIZE;
    this.blocks = Math.ceil(this.size / SECTOR_SIZE);
    this.atimeMs = node.atimeMs;
    this.mtimeMs = node.mtimeMs;
    this.ctimeMs = node.ctimeMs;
    this.birthtimeMs = node.birthtimeMs;
    this.atime = new Date(node.atimeMs);
    this.mtime = new Date(node.mtimeMs);
    this.ctime = new Date(node.ctimeMs);
    this.birthtime = new Date(node.birthtimeMs);
    this._t = node.type;
  }

  isFile(): boolean {
    return this._t === "file";
  }

  isDirectory(): boolean {
    return this._t === "dir";
  }

  isSymbolicLink(): boolean {
    return this._t === "link";
  }

  isFIFO(): boolean {
    return false;
  }

  isSocket(): boolean {
    return false;
  }

  isBlockDevice(): boolean {
    return false;
  }

  isCharacterDevice(): boolean {
    return false;
  }
}

const inodes = new WeakMap<TreeNode, number>();

/** The inode number of a node: allocated the first time the node is stat-ed, then stable. */
function inodeOf(node: TreeNode): number {
  const known = inodes.get(node);
  if (known !== undefined) return known;
  const allocated = ++Stats.ino;
  inodes.set(node, allocated);

  return allocated;
}

/** Directory entries are the same class as Stats, with `name` and `parentPath` set. */
export const Dirent = Stats;

const DEFAULT_DIR_MODE = 0o777;
const DEFAULT_FILE_MODE = 0o666;
const UMASK = 0o022;
const LINK_MODE = 0o777;
const OCTAL = 8;
const MS_PER_SECOND = 1000;
const RANDOM_RADIX = 36;
const RANDOM_START = 2;
const RANDOM_END = 8;
const O_ACCMODE = 0o3;

/** Creates the files of `files` (absolute path to text or bytes) and their parent directories. */
export function seed(files: Record<string, string | Uint8Array>): void {
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, content);
  }
}

/** Every file of the tree, by absolute path. Directories and symlinks are not listed. */
export function dump(): Record<string, Uint8Array> {
  const files: Record<string, Uint8Array> = {};
  const visit = (directory: DirNode, prefix: string): void => {
    for (const [name, child] of directory.children) {
      const full = `${prefix === "/" ? "" : prefix}/${name}`;
      if (child.type === "dir") visit(child, full);
      else if (child.type === "file") files[full] = child.data;
    }
  };
  visit(root, "/");

  return files;
}

/** Stats of the node a path names, following symlinks; with `throwIfNoEntry: false` a missing path gives `undefined`. */
export function statSync(
  target: PathLike,
  options: Readonly<{ throwIfNoEntry: false }>,
): Stats | undefined;
export function statSync(target: PathLike, options?: { throwIfNoEntry?: boolean }): Stats;
export function statSync(
  target: PathLike,
  options?: { throwIfNoEntry?: boolean },
): Stats | undefined {
  try {
    return new Stats(locate(target).node);
  } catch (error) {
    if (isQuietMiss(error, options)) return undefined;

    return rethrow(error, "stat", target);
  }
}

/** Stats of the node a path names without following a final symlink. */
export function lstatSync(
  target: PathLike,
  options: Readonly<{ throwIfNoEntry: false }>,
): Stats | undefined;
export function lstatSync(target: PathLike, options?: { throwIfNoEntry?: boolean }): Stats;
export function lstatSync(
  target: PathLike,
  options?: { throwIfNoEntry?: boolean },
): Stats | undefined {
  try {
    return new Stats(locate(target, false).node);
  } catch (error) {
    if (isQuietMiss(error, options)) return undefined;

    return rethrow(error, "lstat", target);
  }
}

/** Whether a path resolves to a node. */
export function existsSync(target: PathLike): boolean {
  try {
    locate(target);

    return true;
  } catch {
    return false;
  }
}

/** Throws unless a path resolves to a node; the permission mode is not checked. */
export function accessSync(target: PathLike): void {
  try {
    locate(target);
  } catch (error) {
    rethrow(error, "access", target);
  }
}

/** The absolute path with every symlink resolved. Its `native` property is itself: there is no native variant. */
export function realpathSync(target: PathLike): string {
  try {
    return locate(target).full;
  } catch (error) {
    return rethrow(error, "realpath", target);
  }
}
realpathSync.native = realpathSync;

/** Creates a directory; with `recursive`, also its missing parents, and returns the first directory created. */
export function mkdirSync(target: PathLike, options?: MkdirOptions | number): string | undefined {
  const recursive = typeof options === "object" && options.recursive === true;
  const mode = (typeof options === "number" ? options : options?.mode) ?? DEFAULT_DIR_MODE;
  const parts = abs(target).split("/").filter(Boolean);
  let node: DirNode = root;
  let made: string | undefined;
  for (const [index, name] of parts.entries()) {
    const isLast = index === parts.length - 1;
    let child: TreeNode | undefined = node.children.get(name);
    if (child?.type === "link") child = locate(`/${parts.slice(0, index + 1).join("/")}`).node;
    if (!child) {
      if (!recursive && !isLast) throw mkErr("ENOENT", "mkdir", String(target));
      child = { type: "dir", mode: mode & ~UMASK, ...stamp(), children: new Map() };
      node.children.set(name, child);
      node.mtimeMs = now();
      made ??= `/${parts.slice(0, index + 1).join("/")}`;
    } else if (isLast && !recursive) throw mkErr("EEXIST", "mkdir", String(target));
    else if (child.type !== "dir")
      throw mkErr(isLast ? "EEXIST" : "ENOTDIR", "mkdir", String(target));
    node = child;
  }

  return recursive ? made : undefined;
}

/** Removes a directory; it must be empty unless `recursive` is set. */
export function rmdirSync(target: PathLike, options?: RemoveOptions): void {
  const { dir, name } = locateParent(target);
  const child = dir.children.get(name);
  if (!child) throw mkErr("ENOENT", "rmdir", String(target));
  if (child.type !== "dir") throw mkErr("ENOTDIR", "rmdir", String(target));
  if (child.children.size && options?.recursive !== true)
    throw mkErr("ENOTEMPTY", "rmdir", String(target));
  dir.children.delete(name);
}

/** Removes a file or symlink; a directory fails with EISDIR. */
export function unlinkSync(target: PathLike): void {
  const { dir, name } = locateParent(target);
  const child = dir.children.get(name);
  if (!child) throw mkErr("ENOENT", "unlink", String(target));
  if (child.type === "dir") throw mkErr("EISDIR", "unlink", String(target));
  dir.children.delete(name);
  dir.mtimeMs = now();
}

/** Removes a file, or a directory with `recursive`; with `force` any failure to find the path is ignored. */
export function rmSync(target: PathLike, options: Readonly<RemoveOptions> = {}): void {
  let stats: Stats;
  try {
    stats = lstatSync(target);
  } catch (error) {
    if (options.force === true) return;
    throw error;
  }
  if (stats.isDirectory()) {
    if (options.recursive !== true) throw mkErr("EISDIR", "rm", String(target));
    const { dir, name } = locateParent(target);
    dir.children.delete(name);
  } else unlinkSync(target);
}

/** The sorted entry names of a directory, or with `withFileTypes` an entry object (Stats with `name` and `parentPath`) for each. */
export function readdirSync(target: PathLike, options: Readonly<{ withFileTypes: true }>): Stats[];
export function readdirSync(
  target: PathLike,
  options?: { withFileTypes?: boolean } | string | null,
): string[];
export function readdirSync(
  target: PathLike,
  options?: { withFileTypes?: boolean } | string | null,
): string[] | Stats[] {
  const { node } = locate(target);
  if (node.type !== "dir") throw mkErr("ENOTDIR", "scandir", String(target));
  const entries = [...node.children.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  if (typeof options === "object" && options?.withFileTypes === true) {
    return entries.map(([name, child]) => {
      const entry = new Stats(child);
      entry.name = name;
      entry.parentPath = abs(target);
      entry.path = entry.parentPath;

      return entry;
    });
  }

  return entries.map(([name]) => name);
}

/** The contents of a file (or an open descriptor), as a Buffer or as text in the requested encoding. */
export function readFileSync(
  target: PathLike | number,
  options: Encoding | { encoding: Encoding },
): string;
export function readFileSync(target: PathLike | number, options?: ReadOptions): Buffer | string;
export function readFileSync(target: PathLike | number, options?: ReadOptions): Buffer | string {
  if (typeof target === "number") return output(fdRead(target), optionEncoding(options));
  let node: FileNode | DirNode;
  try {
    ({ node } = locate(target));
  } catch (error) {
    if (isFsError(error)) error.reword(", stat ", ", open ");

    return rethrow(error, "open", target);
  }
  if (node.type === "dir") throw mkErr("EISDIR", "read", String(target));
  node.atimeMs = now();

  return output(node.data, optionEncoding(options));
}

/** Writes data to a file (or open descriptor), replacing it, or appending with flag "a". */
export function writeFileSync(
  target: PathLike | number,
  data: WriteData,
  options?: WriteOptions | string | null,
): void {
  const settings = typeof options === "object" ? options : null;
  if (typeof target !== "number") hostLog(`writeFile ${String(target)}`);
  const flag = settings?.flag ?? "w";
  if (typeof target === "number") {
    fdWrite(target, toBytes(data));

    return;
  }
  const { dir, name } = locateParent(target);
  let existing: TreeNode | undefined = dir.children.get(name);
  if (existing?.type === "link") existing = locate(target).node;
  const bytes = toBytes(data);
  if (existing?.type === "dir") throw mkErr("EISDIR", "open", String(target));
  let file: FileNode;
  if (existing?.type === "file") {
    file = existing;
    if (flag.startsWith("a")) {
      const merged = new Uint8Array(file.data.length + bytes.length);
      merged.set(file.data);
      merged.set(bytes, file.data.length);
      file.data = merged;
    } else file.data = Uint8Array.from(bytes);
  } else {
    file = {
      type: "file",
      mode: (settings?.mode ?? DEFAULT_FILE_MODE) & ~UMASK,
      data: Uint8Array.from(bytes),
      ...stamp(),
    };
    dir.children.set(name, file);
  }
  file.mtimeMs = now();
  dir.mtimeMs = now();
}

/** Appends data to a file, creating it when missing. */
export function appendFileSync(
  target: PathLike | number,
  data: WriteData,
  options?: WriteOptions | string | null,
): void {
  writeFileSync(target, data, { ...(typeof options === "object" ? options : {}), flag: "a" });
}

/** Moves a node to a new path, replacing whatever is there; the destination's directory is not checked for being a directory beyond resolving it. */
export function renameSync(from: PathLike, to: PathLike): void {
  const source = locateParent(from);
  const node = source.dir.children.get(source.name);
  if (!node) throw mkErr("ENOENT", "rename", String(from), String(to));
  const destination = locateParent(to);
  source.dir.children.delete(source.name);
  destination.dir.children.set(destination.name, node);
}

/** Copies a file's contents to another path. */
export function copyFileSync(from: PathLike, to: PathLike): void {
  writeFileSync(to, readFileSync(from));
}

/** Sets a node's access and modification times, in seconds or as dates. */
export function utimesSync(target: PathLike, atime: number | Date, mtime: number | Date): void {
  const { node } = locate(target);
  const millis = (value: number | Date): number =>
    value instanceof Date ? value.getTime() : value * MS_PER_SECOND;
  node.atimeMs = millis(atime);
  node.mtimeMs = millis(mtime);
}

/** Sets a node's permission bits, from a number or an octal string. */
export function chmodSync(target: PathLike, mode: number | string): void {
  locate(target).node.mode = typeof mode === "string" ? parseInt(mode, OCTAL) : mode;
}

/** Accepts and ignores an ownership change: every node belongs to one user. */
export function chownSync(): void {
  // Nothing to change: there is one owner.
}

/** Creates a symlink at `target` pointing to `linkTarget`. */
export function symlinkSync(linkTarget: PathLike, target: PathLike): void {
  const { dir, name } = locateParent(target);
  if (dir.children.has(name)) throw mkErr("EEXIST", "symlink", String(target));
  dir.children.set(name, { type: "link", target: String(linkTarget), mode: LINK_MODE, ...stamp() });
}

/** The target a symlink points to. */
export function readlinkSync(target: PathLike): string {
  const { node } = locate(target, false);
  if (node.type !== "link") throw mkErr("EINVAL", "readlink", String(target));

  return node.target;
}

/** Creates a directory named by a prefix and six random characters, and returns its path. */
export function mkdtempSync(prefix: string): string {
  const created = prefix + Math.random().toString(RANDOM_RADIX).slice(RANDOM_START, RANDOM_END);
  mkdirSync(created, { recursive: true });

  return created;
}

/** Opens a file and returns its descriptor. A directory opens for reading, as on POSIX, and reading it fails. */
export function openSync(target: PathLike, flags: string | number = "r", mode?: number): number {
  hostLog(`open ${String(target)} ${String(flags)}`);
  const access = typeof flags === "number" ? (flags & O_ACCMODE ? "w" : "r") : flags;
  if (access.startsWith("r")) {
    const { node } = locate(target);

    return openDescriptor({ node, pos: 0, append: false, path: String(target) });
  } else {
    if (access.startsWith("w") || !existsSync(target)) writeFileSync(target, "", { mode });

    return openDescriptor({
      node: locate(target).node,
      pos: 0,
      append: access.startsWith("a"),
      path: String(target),
    });
  }
}

/** Releases a descriptor. */
export function closeSync(fd: number): void {
  closeDescriptor(fd);
}

/** Stats of the node an open descriptor refers to. */
export function fstatSync(fd: number): Stats {
  return new Stats(fdGet(fd).node);
}

/** Reads up to `length` bytes into `buffer` at `offset`, from `position` or the descriptor's own position; returns the count read. */
export function readSync(
  fd: number,
  buffer: Uint8Array,
  offset = 0,
  length = buffer.length - offset,
  position: number | null = null,
): number {
  const bytes = fdRead(fd);
  const file = fdGet(fd);
  const at = position ?? file.pos;
  const count = Math.max(0, Math.min(length, bytes.length - at));
  buffer.set(bytes.subarray(at, at + count), offset);
  if (position === null) file.pos += count;

  return count;
}

/** Writes bytes (or a string) to a descriptor and returns the byte count. With a byte buffer, `offset` and `length` select the part written. */
export function writeSync(
  fd: number,
  data: string | Uint8Array,
  offset?: number,
  length?: number,
): number {
  const bytes = toBytes(
    typeof data === "string" || typeof offset !== "number"
      ? data
      : data.subarray(offset, offset + (length ?? data.length - offset)),
  );
  fdWrite(fd, bytes);

  return bytes.length;
}

/** Truncates the descriptor's file to `length` bytes. */
export function ftruncateSync(fd: number, length = 0): void {
  const file = fdGet(fd);
  if (file.node.type === "dir") throw mkErr("EISDIR", "ftruncate", file.path);
  file.node.data = file.node.data.slice(0, length);
}

/** Accepts and ignores a flush: nothing is buffered. */
export function fsyncSync(): void {
  // Nothing to flush.
}

/** Accepts and ignores a descriptor permission change. */
export const fchmodSync = (): void => undefined;

/** Accepts and ignores a descriptor ownership change. */
export const fchownSync = (): void => undefined;

export const stat = callbackForm(statSync);
export const lstat = callbackForm(lstatSync);
export const access = callbackForm(accessSync);
export const mkdir = callbackForm(mkdirSync);
export const rmdir = callbackForm(rmdirSync);
export const unlink = callbackForm(unlinkSync);
export const rm = callbackForm(rmSync);
export const readdir = callbackForm(readdirSync);
export const readFile = callbackForm(readFileSync);
export const writeFile = callbackForm(writeFileSync);
export const appendFile = callbackForm(appendFileSync);
export const rename = callbackForm(renameSync);
export const copyFile = callbackForm(copyFileSync);
export const utimes = callbackForm(utimesSync);
export const chmod = callbackForm(chmodSync);
export const chown = callbackForm(chownSync);
export const symlink = callbackForm(symlinkSync);
export const readlink = callbackForm(readlinkSync);
export const mkdtemp = callbackForm(mkdtempSync);
export const open = callbackForm(openSync);
export const close = callbackForm(closeSync);
export const fstat = callbackForm(fstatSync);

/** The callback form of `realpathSync`; its `native` property is a second, equivalent callback form. */
export const realpath = (
  ...args: Parameters<ReturnType<typeof callbackForm<[PathLike], string>>>
): void => {
  callbackForm(realpathSync)(...args);
};
realpath.native = callbackForm(realpathSync);

/** Calls back with success on the next tick, for the descriptor operations that change nothing. */
function acknowledge(args: readonly unknown[], name: string): void {
  const { done } = splitCallback(args, name);
  settleLater(() => undefined, done);
}

/** Accepts and ignores a descriptor permission change, then calls back. */
export function fchmod(fd: number, mode: number, done: Callback<undefined>): void;
export function fchmod(...args: readonly unknown[]): void {
  acknowledge(args, "fchmod");
}

/** Accepts and ignores a descriptor ownership change, then calls back. */
export function fchown(fd: number, uid: number, gid: number, done: Callback<undefined>): void;
export function fchown(...args: readonly unknown[]): void {
  acknowledge(args, "fchown");
}

/** Accepts and ignores a flush, then calls back. */
export function fsync(fd: number, done: Callback<undefined>): void;
export function fsync(...args: readonly unknown[]): void {
  acknowledge(args, "fsync");
}

/** The callback form of `existsSync`: the callback receives only the boolean, as in Node. */
export const exists = (target: PathLike, done: (found: boolean) => void): void => {
  globalThis.process.nextTick(() => {
    done(existsSync(target));
  });
};

/** The callback form of `readSync`; the callback receives the count and the buffer. */
export function read(
  fd: number,
  buffer: Uint8Array,
  offset: number | undefined,
  length: number | undefined,
  position: number | null,
  done: (error: Error | null, bytesRead?: number, buffer?: Uint8Array) => void,
): void;
export function read(...args: readonly unknown[]): void {
  const { done, rest } = splitCallback(args, "read");
  const [fd, buffer, offset, length, position] = rest;
  settleLater(
    () =>
      readSync(
        Number(fd),
        buffer instanceof Uint8Array ? buffer : new Uint8Array(0),
        typeof offset === "number" ? offset : undefined,
        typeof length === "number" ? length : undefined,
        typeof position === "number" ? position : null,
      ),
    done,
    [buffer],
  );
}

/** The callback form of `writeSync`; the callback receives the count and the data. */
export function write(
  fd: number,
  data: string | Uint8Array,
  done: (error: Error | null, bytesWritten?: number, data?: string | Uint8Array) => void,
): void;
export function write(
  fd: number,
  data: string | Uint8Array,
  offset: number,
  length: number | undefined,
  done: (error: Error | null, bytesWritten?: number, data?: string | Uint8Array) => void,
): void;
export function write(fd: number, data: string | Uint8Array, ...args: readonly unknown[]): void {
  const { done, rest } = splitCallback(args, "write");
  const [offset, length] = rest;
  settleLater(
    () =>
      writeSync(
        fd,
        data,
        typeof offset === "number" ? offset : undefined,
        typeof length === "number" ? length : undefined,
      ),
    done,
    [data],
  );
}

const handleOps = {
  fstat: fstatSync,
  read: readSync,
  write: writeSync,
  truncate: ftruncateSync,
  close: closeSync,
};

/** The promise forms of the file system functions. */
export const promises = {
  stat: promiseForm(statSync),
  lstat: promiseForm(lstatSync),
  access: promiseForm(accessSync),
  realpath: promiseForm(realpathSync),
  mkdir: promiseForm(mkdirSync),
  rmdir: promiseForm(rmdirSync),
  unlink: promiseForm(unlinkSync),
  rm: promiseForm(rmSync),
  readdir: promiseForm(readdirSync),
  /** Reads a file by path, or the whole content behind a file handle. */
  readFile: async (
    target: PathLike | FileHandle<Stats>,
    options?: ReadOptions,
  ): Promise<Buffer | string> =>
    promiseForm(readFileSync)(target instanceof FileHandle ? target.fd : target, options),
  writeFile: promiseForm(writeFileSync),
  appendFile: promiseForm(appendFileSync),
  rename: promiseForm(renameSync),
  copyFile: promiseForm(copyFileSync),
  utimes: promiseForm(utimesSync),
  chmod: promiseForm(chmodSync),
  chown: promiseForm(chownSync),
  symlink: promiseForm(symlinkSync),
  readlink: promiseForm(readlinkSync),
  mkdtemp: promiseForm(mkdtempSync),
  open: async (
    target: PathLike,
    flags?: string | number,
    mode?: number,
  ): Promise<FileHandle<Stats>> =>
    Promise.resolve(new FileHandle(openSync(target, flags, mode), handleOps)),
  constants: { F_OK: 0, R_OK: fsConstants.R_OK, W_OK: fsConstants.W_OK, X_OK: fsConstants.X_OK },
};

/** Reads a whole file now and returns a stream that emits it on the next tick. The options are accepted and ignored. */
export function createReadStream(target: PathLike, options?: unknown): ReadStream;
export function createReadStream(target: PathLike): ReadStream {
  return new ReadStream(Buffer.from(readFileSync(target)));
}

/** Truncates the file now and returns a stream whose writes append to it. */
export function createWriteStream(target: PathLike, options?: WriteOptions | string): WriteStream {
  writeFileSync(target, "", options);

  return new WriteStream((data) => {
    appendFileSync(target, data);
  });
}

/** An emitter that never fires: changes to the tree are not observed. */
class Watcher extends EventEmitter {
  /** Nothing to release. */
  close = (): void => undefined;
}

/** Returns a watcher that never fires. */
export function watch(): Watcher {
  return new Watcher();
}

/** Accepts and ignores a request to poll a file. */
export function watchFile(): void {
  // Changes are not observed.
}

/** Accepts and ignores a request to stop polling a file. */
export function unwatchFile(): void {
  // Changes are not observed.
}

/** The numeric constants of Node's `fs.constants` that the CLI reads. */
export const constants = fsConstants;

export default {
  statSync,
  lstatSync,
  existsSync,
  accessSync,
  realpathSync,
  mkdirSync,
  rmdirSync,
  unlinkSync,
  rmSync,
  readdirSync,
  readFileSync,
  writeFileSync,
  appendFileSync,
  renameSync,
  copyFileSync,
  utimesSync,
  chmodSync,
  chownSync,
  symlinkSync,
  readlinkSync,
  mkdtempSync,
  openSync,
  closeSync,
  fstatSync,
  readSync,
  writeSync,
  ftruncateSync,
  fsyncSync,
  stat,
  lstat,
  access,
  mkdir,
  rmdir,
  unlink,
  rm,
  readdir,
  readFile,
  writeFile,
  appendFile,
  rename,
  copyFile,
  utimes,
  chmod,
  chown,
  symlink,
  readlink,
  mkdtemp,
  open,
  close,
  fstat,
  realpath,
  exists,
  read,
  write,
  fchmodSync,
  fchownSync,
  fchmod,
  fchown,
  fsync,
  promises,
  createReadStream,
  createWriteStream,
  watch,
  watchFile,
  unwatchFile,
  constants,
  Stats,
  Dirent,
  seed,
  dump,
};

if (globalThis.__VFS) seed(globalThis.__VFS);
globalThis.__VFS_DUMP = dump;
